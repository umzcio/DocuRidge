'use server';

import { headers } from 'next/headers';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { hashToken, verifyToken } from '@/lib/auth/tokens';
import { ARGON2_BUSY_MESSAGE, Argon2BusyError, hashPassword } from '@/lib/auth/argon';
import { revokeAllSessionsForUser, captureClientContext } from '@/lib/auth/session';
import { recordUserSecurityEvent } from '@/lib/audit/user-security';
import { childLogger } from '@/lib/logger';
import { passwordSchema } from '@/lib/auth/passwords';
import { checkRateLimit } from '@/lib/ratelimit';
import { clientLimitKey } from '@/lib/util';
import { trustBrowser } from '@/lib/auth/trusted-browser';

export interface ResetCompleteState {
  ok: boolean;
  message?: string;
  error?: string;
  fieldErrors?: { password?: string };
}

const INVALID_LINK = 'This reset link is invalid or has expired.';

/** Give back a claimed link whose password was not written (only the claim made at `claimedAt`). Never throws. */
async function releaseClaim(tokenHash: string, claimedAt: Date): Promise<void> {
  try {
    await prisma.passwordResetToken.updateMany({ where: { tokenHash, consumedAt: claimedAt }, data: { consumedAt: null } });
  } catch (err) {
    childLogger({ action: 'password_reset_complete' }).error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'could not give back a reset link that was not used',
    );
  }
}

export async function completeResetAction(
  _prev: ResetCompleteState,
  formData: FormData,
): Promise<ResetCompleteState> {
  const log = childLogger({ action: 'password_reset_complete' });
  const headerStore = await headers();
  const { ipAddress, userAgent } = captureClientContext(headerStore);

  // Per client like the other auth forms: each completion that gets past the
  // checks below is an Argon2 hash.
  const rl = await checkRateLimit(clientLimitKey(ipAddress), 'password_reset_complete');
  if (!rl.allowed) {
    return { ok: false, error: 'Too many reset attempts. Try again later.' };
  }

  const parsed = z
    .object({ token: z.string().min(1), password: passwordSchema() })
    .safeParse({ token: formData.get('token'), password: formData.get('password') });
  if (!parsed.success) {
    const fieldErrors: ResetCompleteState['fieldErrors'] = {};
    for (const issue of parsed.error.errors) {
      if (issue.path[0] === 'password') fieldErrors.password = issue.message;
    }
    return { ok: false, fieldErrors, error: !fieldErrors.password ? 'Invalid request.' : undefined };
  }

  const verified = await verifyToken(parsed.data.token, 'password_reset');
  if (!verified) {
    return { ok: false, error: INVALID_LINK };
  }
  const tokenHash = await hashToken(parsed.data.token);

  // Claim the link before hashing: one conditional UPDATE, so of any number
  // of submissions of one link exactly one gets past here, and the rest are
  // answered as a used link without spending Argon2 work. The check used to
  // be a read before the hash and the consuming write after it, so every
  // submission that arrived while the first was still hashing (or waiting
  // for its turn) hashed too, and one link could queue unbounded work ahead
  // of every sign-in.
  const claimedAt = new Date();
  const claim = await prisma.passwordResetToken.updateMany({
    where: { tokenHash, userId: verified.userId, consumedAt: null, expiresAt: { gt: claimedAt } },
    data: { consumedAt: claimedAt },
  });
  if (claim.count !== 1) {
    return { ok: false, error: INVALID_LINK };
  }

  // Until the password is written the link is given back on any failure, so
  // a refusal because the server is busy (or an error) leaves the owner a
  // link that still works rather than one spent on nothing.
  let passwordHash: string;
  try {
    passwordHash = await hashPassword(parsed.data.password, { entry: 'reset', client: clientLimitKey(ipAddress) });
  } catch (err) {
    await releaseClaim(tokenHash, claimedAt);
    if (err instanceof Argon2BusyError) return { ok: false, error: ARGON2_BUSY_MESSAGE };
    throw err;
  }
  const now = new Date();
  // Using the reset link proves control of the mailbox, so it also verifies
  // the address and kills any verification link issued before it. The
  // lockout count is cleared and every session revoked in the same
  // transaction as the password: until 2026-12 both ran after it, so a
  // failure between them left the password changed, the link spent and every
  // session standing. Sessions are also tied to the password they were made
  // under (session.ts), which ends one a sign-in creates after this commits.
  try {
    await prisma.$transaction([
      prisma.user.update({
        where: { id: verified.userId },
        data: { passwordHash, mustResetPassword: false, failedAttempts: 0, lockedUntil: null, firstFailedAttemptAt: null },
      }),
      prisma.user.updateMany({
        where: { id: verified.userId, emailVerifiedAt: null },
        data: { emailVerifiedAt: now },
      }),
      prisma.emailVerificationToken.updateMany({
        where: { userId: verified.userId, consumedAt: null },
        data: { consumedAt: now },
      }),
      revokeAllSessionsForUser(verified.userId, now),
    ]);
  } catch (err) {
    await releaseClaim(tokenHash, claimedAt);
    throw err;
  }
  // Completing a reset proves the mailbox: this browser is the owner's from
  // now on, and signs in past an account-wide lock that strangers set
  // (trusted-browser.ts), however soon they set it again.
  await trustBrowser(verified.userId, passwordHash);
  await recordUserSecurityEvent({
    userId: verified.userId,
    type: 'password_reset_completed',
    ipAddress,
    userAgent,
  });
  log.info({ userId: verified.userId }, 'password reset completed');

  return {
    ok: true,
    message: 'Password updated.',
  };
}
