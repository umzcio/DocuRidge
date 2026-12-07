'use server';

import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { ARGON2_BUSY_MESSAGE, Argon2BusyError, verifyDummyPassword, verifyPassword } from '@/lib/auth/argon';
import {
  createSession,
  captureClientContext,
} from '@/lib/auth/session';
import {
  reserveLoginAttempt,
  giveBackLoginAttempt,
  clearFailedAttempts,
  LoginAttemptBusyError,
  type LoginAttemptReservation,
  type SignInSource,
} from '@/lib/auth/lockout';
import { trustBrowser, trustedBrowserId } from '@/lib/auth/trusted-browser';
import { recordUserSecurityEvent } from '@/lib/audit/user-security';
import { checkRateLimit, rateLimitHasRoom } from '@/lib/ratelimit';
import { childLogger } from '@/lib/logger';
import { emailSchema } from '@/lib/auth/passwords';
import { clientLimitKey, getClientIp } from '@/lib/util';

export interface LoginActionState {
  ok: boolean;
  error?: string;
  fieldErrors?: { email?: string; password?: string };
}

const InputSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, 'Password is required'),
});

export async function loginAction(
  _prev: LoginActionState,
  formData: FormData,
): Promise<LoginActionState> {
  const log = childLogger({ action: 'login' });
  const headerStore = await headers();
  const { ipAddress, userAgent } = captureClientContext(headerStore);

  // Rate limit by IP first.
  const rl = await checkRateLimit(clientLimitKey(ipAddress), 'login');
  if (!rl.allowed) {
    log.warn({ ipAddress, count: rl.count, limit: rl.limit }, 'login rate-limited');
    return { ok: false, error: 'Too many attempts. Try again in a minute.' };
  }

  const parsed = InputSchema.safeParse({
    email: formData.get('email'),
    password: formData.get('password'),
  });
  if (!parsed.success) {
    return { ok: false, fieldErrors: fieldErrorsFromZod(parsed.error) };
  }

  const { email, password } = parsed.data;
  const client = clientLimitKey(ipAddress);

  // One message for unknown, deleted, password-less, locked and wrong-password
  // alike, each after one Argon2 verify: no oracle for whether the email exists.
  const GENERIC_FAIL = 'Email or password is incorrect.';

  const user = await prisma.user.findUnique({
    where: { email },
    include: { memberships: true },
  });

  // A browser the owner has signed in from (trusted-browser.ts) is counted on
  // a lock of its own, not on the per-account limit or the account-wide lock,
  // which strangers who know the address can spend; anyone else on both.
  // Only the first half of the per-account limit's worth of one client's
  // requests in a minute (`login_account_client`) count on it; the rest are
  // refused once it is spent but do not spend it, so no one client can.
  // Until 2026-12 every request counted, and one client's ten a minute (its
  // own limit) spent the account's ten for everyone.
  const browserId = user && !user.deletedAt && user.passwordHash ? await trustedBrowserId(user.id, user.passwordHash) : null;
  const source: SignInSource = browserId ? { kind: 'browser', id: browserId } : { kind: 'client', key: client };
  if (!browserId) {
    const share = await checkRateLimit(`email:${email}|${client}`, 'login_account_client');
    const allowed = share.allowed
      ? (await checkRateLimit(`email:${email}`, 'login_account')).allowed
      : await rateLimitHasRoom(`email:${email}`, 'login_account');
    if (!allowed) {
      log.warn({ email, ipAddress }, 'login rate-limited for account');
      return { ok: false, error: 'Too many attempts. Try again in a minute.' };
    }
  }

  // The lockout attempt first, then the verify's turn, and the turn holds
  // nothing but the verify (argon.ts): the reservation writes the account
  // row, and a sign-in waiting on that row must not keep an Argon2 slot from
  // everyone else. A reservation that cannot get the row promptly, or whose
  // turn is refused because the server is busy, says nothing about the
  // password and costs the account nothing: the first writes nothing, the
  // second is given back. Unknown and known accounts get the same busy answer.
  const caller = { entry: 'login' as const, client };
  type Checked = { ok: true } | { ok: false; locked?: true; reservation?: Extract<LoginAttemptReservation, { allowed: true }> };
  let checked: Checked;
  let reservation: LoginAttemptReservation | null = null;
  try {
    if (user && !user.deletedAt && user.passwordHash) reservation = await reserveLoginAttempt(user.id, source);
    if (!user || user.deletedAt || !user.passwordHash || !reservation?.allowed) {
      await verifyDummyPassword(password, caller);
      checked = reservation ? { ok: false, locked: true } : { ok: false };
    } else {
      checked = (await verifyPassword(user.passwordHash, password, caller)) ? { ok: true } : { ok: false, reservation };
    }
  } catch (err) {
    if (user && reservation?.allowed) await giveBackLoginAttempt(user.id, reservation);
    if (!(err instanceof Argon2BusyError) && !(err instanceof LoginAttemptBusyError)) throw err;
    log.warn({ ipAddress }, 'login refused — password checks busy');
    return { ok: false, error: ARGON2_BUSY_MESSAGE };
  }

  if (!user || user.deletedAt) {
    log.info({ email, ipAddress }, 'login attempted with unknown email');
    return { ok: false, error: GENERIC_FAIL };
  }

  if (!user.passwordHash) {
    // No password set yet — bootstrap admin pre-setup, or a never-completed
    // password reset.
    log.info({ userId: user.id }, 'login blocked — no password set');
    return { ok: false, error: GENERIC_FAIL };
  }

  if (!checked.ok && checked.locked) {
    log.warn({ userId: user.id }, 'login blocked — account locked');
    await recordUserSecurityEvent({
      userId: user.id,
      type: 'login_failed',
      ipAddress,
      userAgent,
      data: { reason: 'locked' },
    });
    return { ok: false, error: GENERIC_FAIL };
  }

  if (!checked.ok) {
    await recordUserSecurityEvent({
      userId: user.id,
      type: 'login_failed',
      ipAddress,
      userAgent,
      data: { reason: 'bad_password' },
    });
    // The account-wide lock, or this source's own, if this attempt took its last check.
    const reservation = checked.reservation;
    const lock = reservation?.account?.lockedUntil
      ? { scope: 'account', attempts: reservation.account.attempts, until: reservation.account.lockedUntil }
      : reservation?.source.lockedUntil
        ? { scope: 'source', attempts: reservation.source.attempts, until: reservation.source.lockedUntil }
        : null;
    if (lock) {
      await recordUserSecurityEvent({
        userId: user.id,
        type: 'lockout_triggered',
        ipAddress,
        userAgent,
        data: { scope: lock.scope, attempts: lock.attempts, until: lock.until.toISOString() },
      });
    }
    return { ok: false, error: GENERIC_FAIL };
  }

  await clearFailedAttempts(user.id, source);

  // Password OK — now we can safely return the verification-required message
  // because the caller has proved they own the account.
  if (!user.emailVerifiedAt) {
    log.info({ userId: user.id }, 'login blocked — email not verified');
    return {
      ok: false,
      error: 'Please verify your email address before signing in.',
    };
  }

  // Pick the user's first membership as the active org. v1 is single-org per user.
  const membership = user.memberships[0];
  if (!membership) {
    log.error({ userId: user.id }, 'user has no org membership');
    return { ok: false, error: 'Account is not associated with an organisation.' };
  }

  // Only under the password just verified: a reset that replaced it while
  // this sign-in waited for its turn or ran its verify leaves nothing to
  // sign in to (session.ts).
  const sessionId = await createSession({
    userId: user.id,
    orgId: membership.orgId,
    ipAddress,
    userAgent,
    verifiedPasswordHash: user.passwordHash,
  });
  if (!sessionId) {
    log.info({ userId: user.id }, 'login refused — the password changed while it was checked');
    return { ok: false, error: GENERIC_FAIL };
  }
  await trustBrowser(user.id, user.passwordHash);
  await prisma.user.update({
    where: { id: user.id },
    data: { lastSignedInAt: new Date() },
  });
  await recordUserSecurityEvent({
    userId: user.id,
    type: 'login_succeeded',
    ipAddress,
    userAgent,
  });
  log.info({ userId: user.id, orgId: membership.orgId }, 'login succeeded');

  redirect('/dashboard');
}

function fieldErrorsFromZod(err: z.ZodError): { email?: string; password?: string } {
  const out: { email?: string; password?: string } = {};
  for (const issue of err.errors) {
    const key = issue.path[0];
    if (key === 'email' || key === 'password') {
      out[key] = issue.message;
    }
  }
  return out;
}

// Re-export getClientIp so the form can show server-resolved IP debug if needed.
export { getClientIp };
