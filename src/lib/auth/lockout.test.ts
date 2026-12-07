import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  executeRaw: vi.fn(),
  update: vi.fn(),
  transaction: vi.fn(),
  rlUpsert: vi.fn(),
  rlUpdateMany: vi.fn(),
  rlDeleteMany: vi.fn(),
  rlFindUnique: vi.fn(),
}));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    $transaction: mocks.transaction,
    user: { update: mocks.update },
    rateLimit: { upsert: mocks.rlUpsert, updateMany: mocks.rlUpdateMany, deleteMany: mocks.rlDeleteMany, findUnique: mocks.rlFindUnique },
  },
}));
vi.mock('@/lib/env', () => ({
  getEnv: () => ({ LOCKOUT_MAX_ATTEMPTS: 5, LOCKOUT_WINDOW_MINUTES: 15, LOCKOUT_DURATION_MINUTES: 30 }),
}));

import {
  LOGIN_ATTEMPT_LOCK_TIMEOUT_MS,
  LoginAttemptBusyError,
  clearFailedAttempts,
  giveBackAccountAttempt,
  giveBackLoginAttempt,
  reserveAccountAttempt,
  reserveLoginAttempt,
} from './lockout';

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

describe('reserveAccountAttempt', () => {
  it('reserves the attempt with one conditional UPDATE … RETURNING, never a read-then-write', async () => {
    mocks.queryRaw.mockResolvedValue([{ attempts: 1, lockedUntil: null }]);
    await reserveAccountAttempt('user-1');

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
    await reserveAccountAttempt('user-1');
    expect(executed()[0]).toEqual({ text: "SELECT set_config('lock_timeout', ?, true)", values: [`${LOGIN_ATTEMPT_LOCK_TIMEOUT_MS}ms`] });
    // Set before the UPDATE runs.
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(mocks.queryRaw.mock.invocationCallOrder[0]!);
  });

  it('takes the row before it reads the clock, and decides on the time read then, not on when the transaction began', async () => {
    mocks.queryRaw.mockResolvedValue([{ attempts: 1, lockedUntil: null, series: 's' }]);
    await reserveAccountAttempt('user-1');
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
    await expect(reserveAccountAttempt('user-1')).rejects.toBeInstanceOf(LoginAttemptBusyError);
  });

  it('passes any other database error on as it is', async () => {
    const err = new Error('connection reset');
    mocks.queryRaw.mockRejectedValue(err);
    await expect(reserveAccountAttempt('user-1')).rejects.toBe(err);
  });

  it('passes the user id and the account-wide cap (two sources\' worth), window and duration (twice the configured) as bound parameters', async () => {
    mocks.queryRaw.mockResolvedValue([{ attempts: 1, lockedUntil: null }]);
    await reserveAccountAttempt('user-1');

    const { values } = capturedSql();
    expect(values).toEqual(expect.arrayContaining(['user-1', 10, 15, 60]));
  });

  it('allows the attempt and reports the running count when a row was reserved', async () => {
    mocks.queryRaw.mockResolvedValue([{ attempts: 3, lockedUntil: null, series: '2026-10-23 12:00:00' }]);
    await expect(reserveAccountAttempt('user-1')).resolves.toEqual({
      allowed: true,
      attempts: 3,
      lockedUntil: null,
      series: '2026-10-23 12:00:00',
    });
  });

  it('reports the lock this reservation set when it reached the cap', async () => {
    const until = new Date('2026-10-23T12:30:00.000Z');
    mocks.queryRaw.mockResolvedValue([{ attempts: 5, lockedUntil: until, series: '2026-10-23 12:00:00' }]);
    await expect(reserveAccountAttempt('user-1')).resolves.toEqual({
      allowed: true,
      attempts: 5,
      lockedUntil: until,
      series: '2026-10-23 12:00:00',
    });
  });

  it('refuses when the conditional UPDATE matched no row (account locked)', async () => {
    mocks.queryRaw.mockResolvedValue([]);
    await expect(reserveAccountAttempt('user-1')).resolves.toEqual({ allowed: false });
  });
});

describe('giveBackAccountAttempt', () => {
  const reservation = { allowed: true as const, attempts: 2, lockedUntil: null, series: '2026-10-23 12:00:00' };

  it('takes back one attempt of the same series only, with one conditional UPDATE under the same lock wait', async () => {
    await giveBackAccountAttempt('user-1', reservation);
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
    await giveBackAccountAttempt('user-1', { ...reservation, attempts: 5, lockedUntil: until });
    expect(executed()[1]?.values).toContain('2026-10-23T12:30:00.123Z');
  });

  it('never throws: an attempt that cannot be given back stays counted', async () => {
    mocks.executeRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      if (strings.join('').includes('UPDATE')) throw new Error('lock timeout');
    });
    await expect(giveBackAccountAttempt('user-1', reservation)).resolves.toBeUndefined();
  });
});

describe('reserveLoginAttempt (per source, then account-wide)', () => {
  const client = { kind: 'client' as const, key: 'ip:203.0.113.1' };
  const trusted = { kind: 'browser' as const, id: 'browser-1' };
  const countIs = (count: number) => mocks.rlUpsert.mockResolvedValue({ count });

  it('counts the source first, per account and source, in a LOCKOUT_WINDOW_MINUTES bucket', async () => {
    countIs(1);
    mocks.queryRaw.mockResolvedValue([{ attempts: 1, lockedUntil: null, series: 's' }]);
    const r = await reserveLoginAttempt('user-1', client);
    const args = mocks.rlUpsert.mock.calls[0]![0] as { where: { key_action_bucket: { key: string; action: string; bucket: Date } } };
    expect(args.where.key_action_bucket.key).toBe('user-1|ip:203.0.113.1');
    expect(args.where.key_action_bucket.action).toBe('login_source');
    expect(args.where.key_action_bucket.bucket.getTime() % (15 * 60_000)).toBe(0);
    expect(mocks.rlUpsert.mock.invocationCallOrder[0]).toBeLessThan(mocks.transaction.mock.invocationCallOrder[0]!);
    expect(r).toMatchObject({ allowed: true, source: { attempts: 1, lockedUntil: null }, account: { attempts: 1, series: 's' } });
  });

  it('refuses a source past LOCKOUT_MAX_ATTEMPTS in this and the previous bucket, without touching the account row, and leaves the refusal uncounted', async () => {
    countIs(6);
    expect(await reserveLoginAttempt('user-1', client)).toEqual({ allowed: false });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.rlUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { count: { decrement: 1 } } }));

    vi.clearAllMocks();
    countIs(2);
    mocks.rlFindUnique.mockResolvedValue({ count: 4 });
    expect(await reserveLoginAttempt('user-1', client)).toEqual({ allowed: false });
    const prev = mocks.rlFindUnique.mock.calls[0]![0] as { where: { key_action_bucket: { bucket: Date } } };
    const cur = mocks.rlUpsert.mock.calls[0]![0] as { where: { key_action_bucket: { bucket: Date } } };
    expect(cur.where.key_action_bucket.bucket.getTime() - prev.where.key_action_bucket.bucket.getTime()).toBe(15 * 60_000);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('reports when the source\'s lock ends when this attempt took its last check: after the next bucket, or this one if the previous held some', async () => {
    mocks.queryRaw.mockResolvedValue([{ attempts: 5, lockedUntil: null, series: 's' }]);
    countIs(5);
    let r = await reserveLoginAttempt('user-1', client);
    if (!r.allowed) throw new Error('expected an attempt');
    expect(r.source.lockedUntil!.getTime() - r.source.bucket.getTime()).toBe(30 * 60_000);
    countIs(3);
    mocks.rlFindUnique.mockResolvedValue({ count: 2 });
    r = await reserveLoginAttempt('user-1', client);
    if (!r.allowed) throw new Error('expected an attempt');
    expect(r.source.lockedUntil!.getTime() - r.source.bucket.getTime()).toBe(15 * 60_000);
  });

  it('takes the attempt back off the source when the account-wide lock refuses it, or the row is busy', async () => {
    countIs(2);
    mocks.queryRaw.mockResolvedValueOnce([]);
    expect(await reserveLoginAttempt('user-1', client)).toEqual({ allowed: false });
    expect(mocks.rlUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { count: { decrement: 1 } } }));
    mocks.queryRaw.mockRejectedValueOnce(Object.assign(new Error('lock timeout'), { code: 'P2028' }));
    await expect(reserveLoginAttempt('user-1', client)).rejects.toBeInstanceOf(LoginAttemptBusyError);
    expect(mocks.rlUpdateMany).toHaveBeenCalledTimes(2);
  });

  it('counts a trusted browser on its own lock only, never on the account row', async () => {
    countIs(1);
    const r = await reserveLoginAttempt('user-1', trusted);
    expect(r).toMatchObject({ allowed: true, account: null });
    expect((mocks.rlUpsert.mock.calls[0]![0] as { create: { key: string } }).create.key).toBe('user-1|browser:browser-1');
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('gives back on the source and on the account row when it was counted there', async () => {
    const source = { key: 'user-1|ip:203.0.113.1', bucket: new Date(0), attempts: 2, lockedUntil: null };
    await giveBackLoginAttempt('user-1', { allowed: true, source, account: null });
    expect(mocks.rlUpdateMany).toHaveBeenCalledWith({
      where: { key: source.key, action: 'login_source', bucket: source.bucket, count: { gt: 0 } },
      data: { count: { decrement: 1 } },
    });
    expect(mocks.transaction).not.toHaveBeenCalled();
    await giveBackLoginAttempt('user-1', { allowed: true, source, account: { allowed: true, attempts: 2, lockedUntil: null, series: 's' } });
    expect(mocks.transaction).toHaveBeenCalledOnce();
  });

  it('on the correct password clears the source, and the account-wide count only for a client, never for a trusted browser', async () => {
    await clearFailedAttempts('user-1', trusted);
    expect(mocks.rlDeleteMany).toHaveBeenCalledWith({ where: { key: 'user-1|browser:browser-1', action: 'login_source' } });
    expect(mocks.update).not.toHaveBeenCalled();
    await clearFailedAttempts('user-1', client);
    expect(mocks.update).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: { failedAttempts: 0, lockedUntil: null, firstFailedAttemptAt: null },
    });
  });
});
