import type { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { getEnv, type Env } from '../env';

export type LoginAttemptReservation =
  /** `series` names the run of failures the attempt was counted in, for `giveBackLoginAttempt`. */
  | { allowed: true; attempts: number; lockedUntil: Date | null; series: string }
  | { allowed: false };

/** The account-wide lock: at most `max` attempts in `windowMinutes`, then locked for `durationMinutes`. */
export function accountLockout(env: Pick<Env, 'LOCKOUT_MAX_ATTEMPTS' | 'LOCKOUT_WINDOW_MINUTES' | 'LOCKOUT_DURATION_MINUTES'>) {
  return { max: env.LOCKOUT_MAX_ATTEMPTS, windowMinutes: env.LOCKOUT_WINDOW_MINUTES, durationMinutes: env.LOCKOUT_DURATION_MINUTES };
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
 * Reserve one password comparison for this account, before the comparison
 * runs. The attempt is counted as a failure up front and only cleared by a
 * successful sign-in, so a concurrent burst cannot get more than
 * LOCKOUT_MAX_ATTEMPTS comparisons per lock period: Postgres serialises the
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
 * (`giveBackLoginAttempt`), so every attempt counted is one verify run.
 */
export async function reserveLoginAttempt(userId: string): Promise<LoginAttemptReservation> {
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
 * series still gets no more than LOCKOUT_MAX_ATTEMPTS verifies. Never
 * throws: an attempt that cannot be given back stays counted, which errs
 * toward the lockout.
 */
export async function giveBackLoginAttempt(
  userId: string,
  reservation: Extract<LoginAttemptReservation, { allowed: true }>,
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

export async function clearFailedAttempts(userId: string): Promise<void> {
  await prisma.user.update({
    where: { id: userId },
    data: { failedAttempts: 0, lockedUntil: null, firstFailedAttemptAt: null },
  });
}
