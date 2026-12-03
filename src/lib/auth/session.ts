import { createHash } from 'node:crypto';
import { cache } from 'react';
import { cookies } from 'next/headers';
import { prisma } from '../prisma';
import { getEnv, getBasePath } from '../env';
import { randomBase64Url, getUserAgent, resolveClientAddress } from '../util';
import { childLogger } from '../logger';
import { shouldWriteHeartbeat } from './heartbeat';
import type { OrgRole, User } from '@prisma/client';

const SESSION_COOKIE = 'docuridge_session';

export interface SessionInfo {
  sessionId: string;
  user: User;
  orgId: string;
  role: OrgRole;
}

/**
 * What ties a session to the password it was created under: SHA-256 (hex) of
 * the account's stored `passwordHash`, of '' for an account with none (SSO).
 * Any password write (a new hash always has a new salt) changes it. The
 * migration that added the column computes the same in SQL; keep the two
 * alike (reset-sessions.integration.test.ts checks).
 */
export function credentialTag(passwordHash: string | null): string {
  return createHash('sha256').update(passwordHash ?? '', 'utf8').digest('hex');
}

/**
 * Create a session for `userId` bound to `orgId`. Sets the cookie scoped to
 * the basePath. Caller is responsible for headers (IP/UA capture).
 *
 * The row is written only if, at that moment, the account is not deleted,
 * its address is verified and, when `verifiedPasswordHash` is given, its
 * stored password is still the one the caller verified; otherwise nothing is
 * written and this returns null. A sign-in verifies a hash it read before it
 * waited for its Argon2 turn, and a reset can replace the password in
 * between: until 2026-12 the session was inserted regardless and outlived
 * the reset's revocation. The session also records the password it was made
 * under (`credentialTag`), which `getSession` compares with the account's,
 * so a reset that commits after this insert ends it too.
 */
export async function createSession(args: {
  userId: string;
  orgId: string;
  ipAddress: string;
  userAgent: string;
  /** The stored hash the password was verified against; omitted for SSO, which verifies no password. */
  verifiedPasswordHash?: string;
}): Promise<string | null> {
  const env = getEnv();
  const sessionId = randomBase64Url(32);
  const expiresAt = new Date(Date.now() + env.SESSION_TTL_HOURS * 60 * 60 * 1000);
  // One statement, so the checks and the insert see the same row. Times are
  // written as UTC, as the Prisma client writes them, whatever the
  // connection's time zone.
  const now = new Date().toISOString();
  const inserted = await prisma.$queryRaw<Array<{ id: string }>>`
    INSERT INTO "session" ("id", "userId", "orgId", "ipAddress", "userAgent", "createdAt", "lastSeenAt", "expiresAt", "credentialTag")
    SELECT
      ${sessionId}, u.id, ${args.orgId}, ${args.ipAddress}, ${args.userAgent},
      (${now}::timestamptz AT TIME ZONE 'UTC')::timestamp(3),
      (${now}::timestamptz AT TIME ZONE 'UTC')::timestamp(3),
      (${expiresAt.toISOString()}::timestamptz AT TIME ZONE 'UTC')::timestamp(3),
      encode(sha256(convert_to(coalesce(u."passwordHash", ''), 'UTF8')), 'hex')
    FROM "user" AS u
    WHERE u.id = ${args.userId}
      AND u."deletedAt" IS NULL
      AND u."emailVerifiedAt" IS NOT NULL
      AND (${args.verifiedPasswordHash ?? null}::text IS NULL OR u."passwordHash" = ${args.verifiedPasswordHash ?? null}::text)
    RETURNING "id"
  `;
  if (inserted.length === 0) return null;
  const cookieStore = await cookies();
  cookieStore.set(SESSION_COOKIE, sessionId, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: getBasePath() || '/',
    expires: expiresAt,
  });
  return sessionId;
}

/**
 * Per-request memo of the session row. React's cache() dedupes within a single
 * server request, so a layout + page + several server actions resolve one
 * session with one query instead of one each.
 */
const loadSessionRow = cache(async (sessionId: string) => {
  return prisma.session.findUnique({
    where: { id: sessionId },
    include: {
      user: {
        include: {
          memberships: { where: { orgId: { not: undefined } } },
        },
      },
    },
  });
});

/**
 * Per-request heartbeat guard. The memoized session row keeps its original
 * lastSeenAt, so without this every getSession() call in a request that is
 * due for a heartbeat would issue its own write.
 */
const writeHeartbeatOnce = cache(async (sessionId: string) => {
  // Best-effort: a missed heartbeat costs nothing, and a failed write must
  // not deny an otherwise valid session.
  await prisma.session
    .update({
      where: { id: sessionId },
      data: { lastSeenAt: new Date() },
    })
    .catch(() => null);
});

/**
 * Resolve the current session, or null if there is none / it's expired /
 * revoked / made under a password the account no longer has (`credentialTag`;
 * an untagged row, which only an older release wrote, counts as that).
 * Memoized per request. `lastSeenAt` is refreshed at most once per
 * SESSION_HEARTBEAT_SECONDS for operator visibility — it does NOT extend the
 * session; `expiresAt` is fixed at creation.
 */
export async function getSession(): Promise<SessionInfo | null> {
  const cookieStore = await cookies();
  const sessionId = cookieStore.get(SESSION_COOKIE)?.value;
  if (!sessionId) return null;

  const session = await loadSessionRow(sessionId);
  if (!session) return null;
  if (session.revokedAt) return null;
  if (session.expiresAt.getTime() < Date.now()) return null;
  if (session.user.deletedAt) return null;
  if (session.credentialTag !== credentialTag(session.user.passwordHash)) return null;

  if (shouldWriteHeartbeat(session.lastSeenAt)) {
    await writeHeartbeatOnce(sessionId);
  }

  // Find the membership matching the session's recorded orgId.
  const membership = session.user.memberships.find((m) => m.orgId === session.orgId);
  if (!membership) return null;

  return {
    sessionId: session.id,
    user: session.user,
    orgId: session.orgId,
    role: membership.role,
  };
}

export async function revokeSession(sessionId: string): Promise<void> {
  await prisma.session.update({
    where: { id: sessionId },
    data: { revokedAt: new Date() },
  });
}

export async function clearSessionCookie(): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.delete(SESSION_COOKIE);
}

/**
 * Revoke all active (non-revoked, non-expired) sessions for a user. Not run
 * on its own: a batch transaction that changes the password takes it with
 * the password write, so no outcome leaves the password changed and the
 * sessions standing (`getSession` refuses them by `credentialTag` as well).
 */
export function revokeAllSessionsForUser(userId: string, at: Date = new Date()) {
  return prisma.session.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: at },
  });
}

/**
 * Convenience: pull IP + UA from request headers for session creation. The
 * User-Agent is cut to a fixed length: it is stored on session and recipient
 * rows and in audit events, and its length is the requester's to choose.
 */
export function captureClientContext(headers: Headers): {
  ipAddress: string;
  userAgent: string;
} {
  const client = resolveClientAddress(headers);
  if (client.hint) warnAboutClientAddress(client.hint);
  return {
    ipAddress: client.address,
    userAgent: getUserAgent(headers),
  };
}

const warnedAboutClientAddress = new Set<string>();

/**
 * Say, once per process and kind, that the proxy's headers and the
 * configuration do not match (`resolveClientAddress`): an operator whose
 * proxy sets a header other than the one that is believed otherwise sees
 * only its symptom, every client sharing one rate limit.
 */
function warnAboutClientAddress(hint: string): void {
  if (warnedAboutClientAddress.has(hint)) return;
  warnedAboutClientAddress.add(hint);
  childLogger({ module: 'client-address' }).warn({ setting: 'CLIENT_IP_HEADER / TRUSTED_PROXY_HOPS' }, hint);
}

export const SESSION_COOKIE_NAME = SESSION_COOKIE;
