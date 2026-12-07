import type { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { getEnv, type Env } from '../env';

/**
 * Who a sign-in attempt comes from, as far as the lockout can tell. Each
 * source has a lock of its own for each account, so a stranger who sends
 * wrong passwords for an address locks out their own source, not the owner's.
 */
export type SignInSource =
  /** A client address block (`clientLimitKey`) without the account's trusted-browser cookie. */
  | { kind: 'client'; key: string }
  /** A browser holding the account's trusted-browser cookie (`trusted-browser.ts`): its id. */
  | { kind: 'browser'; id: string };

/** An attempt counted on the account row. `series` names the run of failures it was counted in, for the give-back. */
export type AccountReservation =
  | { allowed: true; attempts: number; lockedUntil: Date | null; series: string }
  | { allowed: false };

/** An attempt counted for its source: the bucket it was counted in, and, if it took the source's last check, when the source's lock ends. */
export interface SourceSlot {
  key: string;
  bucket: Date;
  attempts: number;
  lockedUntil: Date | null;
}

export type LoginAttemptReservation =
  /** `account` is null for a trusted browser, which the account-wide lock does not count. */
  | { allowed: true; source: SourceSlot; account: Extract<AccountReservation, { allowed: true }> | null }
  | { allowed: false };

/**
 * The rate-limit table's action under which per-source attempts are counted.
 * A source gets at most LOCKOUT_MAX_ATTEMPTS checks in any two consecutive
 * buckets of LOCKOUT_WINDOW_MINUTES (at most 30: `src/lib/ratelimit.ts`
 * prunes a bucket an hour after it began, and the one before the current
 * bucket must still be there), and so in any span of one bucket's length.
 */
const SOURCE_ACTION = 'login_source';
const MAX_SOURCE_BUCKET_MINUTES = 30;

function sourceKey(userId: string, source: SignInSource): string {
  return `${userId}|${source.kind === 'client' ? source.key : `browser:${source.id}`}`;
}

function sourceBucketMs(env: Pick<Env, 'LOCKOUT_WINDOW_MINUTES'>): number {
  return Math.min(env.LOCKOUT_WINDOW_MINUTES, MAX_SOURCE_BUCKET_MINUTES) * 60_000;
}

/**
 * The account-wide lock, on the account row, which counts every source
 * without the account's trusted-browser cookie together, in
 * LOCKOUT_WINDOW_MINUTES windows. Its cap is the most one source can get in
 * such a window (with the defaults LOCKOUT_MAX_ATTEMPTS: a window overlaps at
 * most two source buckets) plus LOCKOUT_MAX_ATTEMPTS, so a stranger from one
 * source cannot reach it alone however they time their attempts; and it
 * locks for twice LOCKOUT_DURATION_MINUTES, so all such sources together get
 * no more checks a day than the one per-account lock allowed before 2026-12
 * (with the defaults 10, then 30 minutes locked: 480 a day). Strangers from
 * several sources can still reach it; the owner then signs in from a trusted
 * browser, or resets the password, which makes the browser that completed
 * the reset a trusted one.
 */
export function accountLockout(env: Pick<Env, 'LOCKOUT_MAX_ATTEMPTS' | 'LOCKOUT_WINDOW_MINUTES' | 'LOCKOUT_DURATION_MINUTES'>) {
  // Source buckets a window can overlap; one source gets at most the cap in every two consecutive ones.
  const buckets = Math.ceil((env.LOCKOUT_WINDOW_MINUTES * 60_000) / sourceBucketMs(env)) + 1;
  const oneSource = Math.ceil(buckets / 2) * env.LOCKOUT_MAX_ATTEMPTS;
  return {
    max: oneSource + env.LOCKOUT_MAX_ATTEMPTS,
    windowMinutes: env.LOCKOUT_WINDOW_MINUTES,
    durationMinutes: 2 * env.LOCKOUT_DURATION_MINUTES,
  };
}

/**
 * How long a reservation (or a give-back) waits for another writer of the
 * account row before it gives up. The writes that touch the row are single
 * statements or short transactions, so a wait longer than this means
 * something holds the row on purpose or the database is in trouble; either
 * way the sign-in is answered busy rather than kept waiting with a
 * connection.
 */
export const LOGIN_ATTEMPT_LOCK_TIMEOUT_MS = 1_000;

/**
 * The account row could not be written within LOGIN_ATTEMPT_LOCK_TIMEOUT_MS
 * (or no connection came in time). Nothing was counted: answer busy, as for
 * a refused Argon2 turn, never as a wrong password.
 */
export class LoginAttemptBusyError extends Error {
  constructor() {
    super('The account is busy');
    this.name = 'LoginAttemptBusyError';
  }
}

/** Postgres lock_not_available (55P03) or Prisma's transaction start/time limit (P2028): nothing committed. */
function isBusy(err: unknown): boolean {
  const e = err as { code?: unknown; meta?: { code?: unknown } } | null;
  if (e?.code === 'P2028' || e?.meta?.code === '55P03') return true;
  return err instanceof Error && /\b55P03\b|lock timeout/.test(err.message);
}

/**
 * Run `work` in a transaction whose row-lock waits end after
 * LOGIN_ATTEMPT_LOCK_TIMEOUT_MS. A wait that ends rolls the statement back,
 * so a LoginAttemptBusyError means nothing was written.
 */
async function withAccountRow<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  try {
    return await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${LOGIN_ATTEMPT_LOCK_TIMEOUT_MS}ms`}, true)`;
        return work(tx);
      },
      { maxWait: 2 * LOGIN_ATTEMPT_LOCK_TIMEOUT_MS, timeout: 4 * LOGIN_ATTEMPT_LOCK_TIMEOUT_MS },
    );
  } catch (err) {
    if (isBusy(err)) throw new LoginAttemptBusyError();
    throw err;
  }
}

/**
 * Reserve one password comparison on the account-wide count (`accountLockout`;
 * `reserveLoginAttempt` counts the source first), before the comparison
 * runs. The attempt is counted as a failure up front and only cleared by a
 * successful sign-in, so a concurrent burst cannot get more than
 * the account-wide cap of comparisons per lock period: Postgres serialises the
 * UPDATEs on the row and re-checks the WHERE clause against the row each one
 * finally sees, so the request that takes the last slot also writes
 * `lockedUntil` and every later request matches no row.
 *
 * The window is anchored on the first failure of the series, not on
 * `updatedAt`, so unrelated writes to the row cannot extend it. An anchor in
 * the future (clock skew) starts a new series rather than suppressing counting.
 *
 * The time the decision rests on is read while the row is held: the row is
 * locked first (`FOR UPDATE`), and only then is the clock read
 * (`clock_timestamp()`, in the UPDATE), so reservations see times in the
 * order they write the row. Until 2026-12 it used `now()`, the time the
 * transaction began, which is taken before the row lock is waited for:
 * concurrent reservations write in the order they get the row, not the
 * order they began, so one that began earlier and wrote later saw the
 * anchor a later one had written as "in the future", took it for clock
 * skew, restarted the count at 1 and moved the anchor back, and a burst sent
 * as a series opened got more than the cap of password checks.
 *
 * It is made before the caller asks for its Argon2 turn, never inside one
 * (argon.ts): until 2026-12 it ran inside the turn and waited without limit
 * for the row, so anyone who kept their own row locked (a signing that saved
 * their default signature held it for the whole transaction) held every
 * Argon2 slot with two sign-ins and every sign-in on the deployment was
 * answered busy. Now a wait for the row ends after
 * LOGIN_ATTEMPT_LOCK_TIMEOUT_MS with LoginAttemptBusyError, at no cost in
 * attempts. A caller whose turn is then refused gives the attempt back
 * (`giveBackLoginAttempt`, which comes here), so every attempt counted is one verify run.
 */
export async function reserveAccountAttempt(userId: string): Promise<AccountReservation> {
  const limits = accountLockout(getEnv());
  const rows = await withAccountRow(async (tx) => {
    // The row first: the clock below is read only once no other reservation can write it.
    await tx.$executeRaw`SELECT 1 FROM "user" WHERE id = ${userId} FOR UPDATE`;
    return tx.$queryRaw<Array<{ attempts: number; lockedUntil: Date | null; series: string }>>`
    UPDATE "user" AS u
    SET
      "failedAttempts" = CASE
        WHEN u."firstFailedAttemptAt" > p.now - p.win AND u."firstFailedAttemptAt" <= p.now
          THEN u."failedAttempts" + 1
        ELSE 1
      END,
      "firstFailedAttemptAt" = CASE
        WHEN u."firstFailedAttemptAt" > p.now - p.win AND u."firstFailedAttemptAt" <= p.now
          THEN u."firstFailedAttemptAt"
        ELSE p.now
      END,
      "lockedUntil" = CASE
        WHEN (CASE
          WHEN u."firstFailedAttemptAt" > p.now - p.win AND u."firstFailedAttemptAt" <= p.now
            THEN u."failedAttempts" + 1
          ELSE 1
        END) >= p.max
          THEN p.now + p.dur
        ELSE NULL
      END
    FROM (
      SELECT
        (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3) AS now,
        make_interval(mins => ${limits.windowMinutes}::int) AS win,
        make_interval(mins => ${limits.durationMinutes}::int) AS dur,
        ${limits.max}::int AS max
    ) AS p
    WHERE u.id = ${userId}
      AND (u."lockedUntil" IS NULL OR u."lockedUntil" <= p.now)
    RETURNING u."failedAttempts" AS attempts, u."lockedUntil" AS "lockedUntil", u."firstFailedAttemptAt"::text AS series
  `;
  });
  const row = rows[0];
  if (!row) return { allowed: false };
  return { allowed: true, attempts: row.attempts, lockedUntil: row.lockedUntil, series: row.series };
}

/**
 * Give back an attempt whose verify never ran (its Argon2 turn was refused
 * as busy, or failed before it began): the account is left as if it had not
 * been reserved. Only within the series it was counted in: once a sign-in
 * has cleared the count, or a new series has begun, there is nothing of it
 * left to give back. A lock is lifted only when it is the one this
 * reservation set (`lockedUntil` still what the reservation wrote), never
 * one another attempt set: that attempt ran its verify. Deciding by the
 * count instead was wrong when LOCKOUT_DURATION_MINUTES is shorter than
 * LOCKOUT_WINDOW_MINUTES: the first reservation after a lock expires, in the
 * same series, locks again at the cap plus one, and giving it back left the
 * count at the cap and that new lock in place, so an attempt refused as busy
 * cost a whole lockout. Every other reservation keeps its own count, so the
 * series still gets no more than the cap of verifies. Never
 * throws: an attempt that cannot be given back stays counted, which errs
 * toward the lockout.
 */
export async function giveBackAccountAttempt(
  userId: string,
  reservation: Extract<AccountReservation, { allowed: true }>,
): Promise<void> {
  // As the reservation read it back: timestamp(3) in UTC, so equal to the stored value to the millisecond.
  const ownLock = reservation.lockedUntil?.toISOString() ?? null;
  try {
    await withAccountRow((tx) => tx.$executeRaw`
      UPDATE "user"
      SET
        "failedAttempts" = "failedAttempts" - 1,
        "firstFailedAttemptAt" = CASE WHEN "failedAttempts" <= 1 THEN NULL ELSE "firstFailedAttemptAt" END,
        "lockedUntil" = CASE
          WHEN "lockedUntil" = (${ownLock}::text::timestamptz AT TIME ZONE 'UTC')::timestamp(3) THEN NULL
          ELSE "lockedUntil"
        END
      WHERE id = ${userId}
        AND "failedAttempts" >= 1
        AND "firstFailedAttemptAt"::text = ${reservation.series}
    `);
  } catch {
    // Counted, not given back: the lockout errs toward refusing.
  }
}

/**
 * Reserve one password comparison for this account from `source`, before
 * the comparison runs: first on the source's own count for the account,
 * then, for a source without the trusted-browser cookie, on the account-wide
 * count (`reserveAccountAttempt`). Refused when either is spent; an attempt
 * the account-wide count refuses is taken off the source's again (it ran no
 * check).
 *
 * The source's count is a counter in the rate-limit table per account and
 * source, in fixed buckets of LOCKOUT_WINDOW_MINUTES (at most 30): a source
 * gets at most LOCKOUT_MAX_ATTEMPTS checks of an account's password in any
 * two consecutive buckets, so a source that used them all is out for one to
 * two bucket lengths, and the account-wide count (`accountLockout`) bounds
 * all sources but trusted browsers together, out of one source's reach.
 * Until 2026-12 there was only an account-wide count, at
 * LOCKOUT_MAX_ATTEMPTS: anyone who knew an address could keep its owner from
 * signing in with a password, the correct one included, by sending five
 * wrong ones every 15 minutes.
 */
export async function reserveLoginAttempt(userId: string, source: SignInSource): Promise<LoginAttemptReservation> {
  const env = getEnv();
  const key = sourceKey(userId, source);
  const length = sourceBucketMs(env);
  const start = Math.floor(Date.now() / length) * length;
  const bucket = new Date(start);
  // One atomic increment, as checkRateLimit's: of any number at once, each gets a count of its own.
  const counted = await prisma.rateLimit.upsert({
    where: { key_action_bucket: { key, action: SOURCE_ACTION, bucket } },
    update: { count: { increment: 1 } },
    create: { key, action: SOURCE_ACTION, bucket, count: 1 },
    select: { count: true },
  });
  const previous = await prisma.rateLimit.findUnique({
    where: { key_action_bucket: { key, action: SOURCE_ACTION, bucket: new Date(start - length) } },
    select: { count: true },
  });
  const used = counted.count + (previous?.count ?? 0);
  const slot: SourceSlot = { key, bucket, attempts: used, lockedUntil: null };
  if (used > env.LOCKOUT_MAX_ATTEMPTS) {
    // Refused attempts are not left counted: a source that keeps trying while it is out stays out no longer.
    await giveBackSourceAttempt(slot);
    return { allowed: false };
  }
  // Out until the pair of buckets without this one's predecessor is under the cap: the next bucket, or the one after.
  if (used === env.LOCKOUT_MAX_ATTEMPTS) slot.lockedUntil = new Date(start + (counted.count >= env.LOCKOUT_MAX_ATTEMPTS ? 2 : 1) * length);
  if (source.kind === 'browser') return { allowed: true, source: slot, account: null };

  let account: AccountReservation;
  try {
    account = await reserveAccountAttempt(userId);
  } catch (err) {
    await giveBackSourceAttempt(slot);
    throw err;
  }
  if (!account.allowed) {
    await giveBackSourceAttempt(slot);
    return { allowed: false };
  }
  return { allowed: true, source: slot, account };
}

/** Take one attempt back off the source's bucket it was counted in. Never throws: one that stays counted errs toward the lock. */
async function giveBackSourceAttempt(slot: SourceSlot): Promise<void> {
  try {
    await prisma.rateLimit.updateMany({
      where: { key: slot.key, action: SOURCE_ACTION, bucket: slot.bucket, count: { gt: 0 } },
      data: { count: { decrement: 1 } },
    });
  } catch {
    // Counted, not given back.
  }
}

/**
 * Give back an attempt whose verify never ran (its Argon2 turn was refused
 * as busy, or failed before it began): on the source's count, and on the
 * account-wide count if it was counted there (`giveBackAccountAttempt`).
 * Never throws.
 */
export async function giveBackLoginAttempt(
  userId: string,
  reservation: Extract<LoginAttemptReservation, { allowed: true }>,
): Promise<void> {
  await giveBackSourceAttempt(reservation.source);
  if (reservation.account) await giveBackAccountAttempt(userId, reservation.account);
}

/**
 * After the correct password: the source's count for the account is
 * cleared, and so is the account-wide count unless the source was a trusted
 * browser. Those failures came from other sources, which the owner's sign-in
 * from their own browser says nothing about, and clearing them would give a
 * stranger who is guessing a fresh set of checks each time the owner signs in.
 */
export async function clearFailedAttempts(userId: string, source: SignInSource): Promise<void> {
  await prisma.rateLimit.deleteMany({ where: { key: sourceKey(userId, source), action: SOURCE_ACTION } });
  if (source.kind === 'browser') return;
  await prisma.user.update({
    where: { id: userId },
    data: { failedAttempts: 0, lockedUntil: null, firstFailedAttemptAt: null },
  });
}
