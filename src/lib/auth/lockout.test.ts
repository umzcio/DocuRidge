import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ queryRaw: vi.fn(), executeRaw: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
vi.mock('@/lib/prisma', () => ({
  prisma: { $transaction: mocks.transaction, user: { update: mocks.update } },
}));
vi.mock('@/lib/env', () => ({
  getEnv: () => ({ LOCKOUT_MAX_ATTEMPTS: 5, LOCKOUT_WINDOW_MINUTES: 15, LOCKOUT_DURATION_MINUTES: 30 }),
}));

import { LOGIN_ATTEMPT_LOCK_TIMEOUT_MS, LoginAttemptBusyError, giveBackLoginAttempt, reserveLoginAttempt } from './lockout';

function capturedSql(): { text: string; values: unknown[] } {
  const [strings, ...values] = mocks.queryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
  return { text: strings.join('?').replace(/\s+/g, ' '), values };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
    fn({ $queryRaw: mocks.queryRaw, $executeRaw: mocks.executeRaw }),
  );
});

/** The SQL of every $executeRaw in the transaction, with its values. */
function executed(): Array<{ text: string; values: unknown[] }> {
  return mocks.executeRaw.mock.calls.map((call) => {
    const [strings, ...values] = call as [TemplateStringsArray, ...unknown[]];
    return { text: strings.join('?').replace(/\s+/g, ' '), values };
  });
}

describe('reserveLoginAttempt', () => {
  it('reserves the attempt with one conditional UPDATE … RETURNING, never a read-then-write', async () => {
    mocks.queryRaw.mockResolvedValue([{ attempts: 1, lockedUntil: null }]);
    await reserveLoginAttempt('user-1');

    expect(mocks.queryRaw).toHaveBeenCalledOnce();
    expect(mocks.update).not.toHaveBeenCalled();
    const { text } = capturedSql();
    expect(text).toMatch(/RETURNING .*"firstFailedAttemptAt"::text AS series/);
    expect(text).toMatch(/^ ?UPDATE "user"/);
    expect(text).toMatch(/RETURNING/);
    expect(text).toMatch(/"lockedUntil" IS NULL OR u\."lockedUntil" <= /);
  });

  it('waits for the account row no longer than LOGIN_ATTEMPT_LOCK_TIMEOUT_MS, set for its own transaction', async () => {
    mocks.queryRaw.mockResolvedValue([{ attempts: 1, lockedUntil: null, series: 's' }]);
    await reserveLoginAttempt('user-1');
    expect(executed()[0]).toEqual({ text: "SELECT set_config('lock_timeout', ?, true)", values: [`${LOGIN_ATTEMPT_LOCK_TIMEOUT_MS}ms`] });
    // Set before the UPDATE runs.
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(mocks.queryRaw.mock.invocationCallOrder[0]!);
  });

  it('takes the row before it reads the clock, and decides on the time read then, not on when the transaction began', async () => {
    mocks.queryRaw.mockResolvedValue([{ attempts: 1, lockedUntil: null, series: 's' }]);
    await reserveLoginAttempt('user-1');
    expect(executed()[1]).toEqual({ text: 'SELECT 1 FROM "user" WHERE id = ? FOR UPDATE', values: ['user-1'] });
    expect(mocks.executeRaw.mock.invocationCallOrder[1]).toBeLessThan(mocks.queryRaw.mock.invocationCallOrder[0]!);
    const { text } = capturedSql();
    expect(text).toMatch(/\(clock_timestamp\(\) AT TIME ZONE 'UTC'\)::timestamp\(3\) AS now/);
    expect(text).not.toMatch(/\bnow\(\)/);
  });

  it.each([
    ['a lock wait that ran out', Object.assign(new Error('Raw query failed. Code: `55P03`. Message: `canceling statement due to lock timeout`'), { code: 'P2010', meta: { code: '55P03' } })],
    ['no connection or transaction in time', Object.assign(new Error('Transaction API error'), { code: 'P2028' })],
  ])('answers busy (LoginAttemptBusyError) on %s: nothing was written', async (_label, err) => {
    mocks.queryRaw.mockRejectedValue(err);
    await expect(reserveLoginAttempt('user-1')).rejects.toBeInstanceOf(LoginAttemptBusyError);
  });

  it('passes any other database error on as it is', async () => {
    const err = new Error('connection reset');
    mocks.queryRaw.mockRejectedValue(err);
    await expect(reserveLoginAttempt('user-1')).rejects.toBe(err);
  });

  it('passes the user id and the configured cap, window and duration as bound parameters', async () => {
    mocks.queryRaw.mockResolvedValue([{ attempts: 1, lockedUntil: null }]);
    await reserveLoginAttempt('user-1');

    const { values } = capturedSql();
    expect(values).toEqual(expect.arrayContaining(['user-1', 5, 15, 30]));
  });

  it('allows the attempt and reports the running count when a row was reserved', async () => {
    mocks.queryRaw.mockResolvedValue([{ attempts: 3, lockedUntil: null, series: '2026-10-23 12:00:00' }]);
    await expect(reserveLoginAttempt('user-1')).resolves.toEqual({
      allowed: true,
      attempts: 3,
      lockedUntil: null,
      series: '2026-10-23 12:00:00',
    });
  });

  it('reports the lock this reservation set when it reached the cap', async () => {
    const until = new Date('2026-10-23T12:30:00.000Z');
    mocks.queryRaw.mockResolvedValue([{ attempts: 5, lockedUntil: until, series: '2026-10-23 12:00:00' }]);
    await expect(reserveLoginAttempt('user-1')).resolves.toEqual({
      allowed: true,
      attempts: 5,
      lockedUntil: until,
      series: '2026-10-23 12:00:00',
    });
  });

  it('refuses when the conditional UPDATE matched no row (account locked)', async () => {
    mocks.queryRaw.mockResolvedValue([]);
    await expect(reserveLoginAttempt('user-1')).resolves.toEqual({ allowed: false });
  });
});

describe('giveBackLoginAttempt', () => {
  const reservation = { allowed: true as const, attempts: 2, lockedUntil: null, series: '2026-10-23 12:00:00' };

  it('takes back one attempt of the same series only, with one conditional UPDATE under the same lock wait', async () => {
    await giveBackLoginAttempt('user-1', reservation);
    const [setTimeout, update] = executed();
    expect(setTimeout?.text).toMatch(/lock_timeout/);
    expect(update?.text).toMatch(/^ ?UPDATE "user" SET "failedAttempts" = "failedAttempts" - 1/);
    expect(update?.text).toMatch(/"firstFailedAttemptAt"::text = \?/);
    // A lock is lifted only when it is the one this reservation set.
    expect(update?.text).toMatch(/WHEN "lockedUntil" = \(\?::text::timestamptz AT TIME ZONE 'UTC'\)::timestamp\(3\) THEN NULL ELSE "lockedUntil"/);
    expect(update?.values).toEqual(expect.arrayContaining(['user-1', reservation.series, null]));
  });

  it('names the lock this reservation set, to the millisecond, when it set one', async () => {
    const until = new Date('2026-10-23T12:30:00.123Z');
    await giveBackLoginAttempt('user-1', { ...reservation, attempts: 5, lockedUntil: until });
    expect(executed()[1]?.values).toContain('2026-10-23T12:30:00.123Z');
  });

  it('never throws: an attempt that cannot be given back stays counted', async () => {
    mocks.executeRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      if (strings.join('').includes('UPDATE')) throw new Error('lock timeout');
    });
    await expect(giveBackLoginAttempt('user-1', reservation)).resolves.toBeUndefined();
  });
});
