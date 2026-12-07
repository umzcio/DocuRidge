import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resetUpdateMany: vi.fn(),
  userUpdate: vi.fn(),
  userUpdateMany: vi.fn(),
  verificationUpdateMany: vi.fn(),
  transaction: vi.fn(),
  verifyToken: vi.fn(),
  hashPassword: vi.fn(),
  revokeAllSessionsForUser: vi.fn(),
  recordUserSecurityEvent: vi.fn(),
  checkRateLimit: vi.fn(),
  trustBrowser: vi.fn(),
  Argon2BusyError: class Argon2BusyError extends Error {},
  /** The reset-token row, as the conditional UPDATEs see it. */
  row: { userId: 'user-1', consumedAt: null as Date | null, expiresAt: new Date() },
}));

vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    passwordResetToken: { updateMany: mocks.resetUpdateMany },
    user: { update: mocks.userUpdate, updateMany: mocks.userUpdateMany },
    emailVerificationToken: { updateMany: mocks.verificationUpdateMany },
    $transaction: mocks.transaction,
  },
}));
vi.mock('@/lib/auth/tokens', () => ({
  verifyToken: mocks.verifyToken,
  hashToken: async (t: string) => `hash:${t}`,
}));
vi.mock('@/lib/auth/argon', () => ({
  hashPassword: mocks.hashPassword,
  Argon2BusyError: mocks.Argon2BusyError,
  ARGON2_BUSY_MESSAGE: 'DocuRidge is busy. Try again in a moment.',
}));
vi.mock('@/lib/ratelimit', () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock('@/lib/auth/trusted-browser', () => ({ trustBrowser: mocks.trustBrowser }));
vi.mock('@/lib/auth/session', () => ({
  revokeAllSessionsForUser: mocks.revokeAllSessionsForUser,
  captureClientContext: () => ({ ipAddress: '203.0.113.1', userAgent: 'vitest' }),
}));
vi.mock('@/lib/audit/user-security', () => ({ recordUserSecurityEvent: mocks.recordUserSecurityEvent }));
vi.mock('@/lib/logger', () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/lib/env', () => ({ getEnv: () => ({ PASSWORD_MIN_LENGTH: 12 }) }));

import { completeResetAction } from './actions';

function form(token: string): FormData {
  const data = new FormData();
  data.set('token', token);
  data.set('password', 'Owner-Chosen-Phrase-7');
  return data;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.verifyToken.mockResolvedValue({ userId: 'user-1', purpose: 'password_reset', jti: 'j' });
  mocks.row = { userId: 'user-1', consumedAt: null, expiresAt: new Date(Date.now() + 60_000) };
  // The conditional UPDATE, atomically: Postgres re-checks the WHERE against the row each one finally sees.
  mocks.resetUpdateMany.mockImplementation(
    async ({ where, data }: { where: { tokenHash: string; userId?: string; consumedAt: Date | null; expiresAt?: { gt: Date } }; data: { consumedAt: Date | null } }) => {
      const row = mocks.row;
      const matches =
        where.tokenHash === 'hash:reset-token' &&
        (where.userId === undefined || where.userId === row.userId) &&
        (where.consumedAt === null ? row.consumedAt === null : row.consumedAt?.getTime() === where.consumedAt.getTime()) &&
        (!where.expiresAt || row.expiresAt > where.expiresAt.gt);
      if (!matches) return { count: 0 };
      row.consumedAt = data.consumedAt;
      return { count: 1 };
    },
  );
  mocks.checkRateLimit.mockResolvedValue({ allowed: true, count: 1, limit: 10, retryAfterSeconds: 60 });
  mocks.hashPassword.mockResolvedValue('owner-hash');
  for (const m of [mocks.userUpdate, mocks.userUpdateMany, mocks.verificationUpdateMany]) {
    m.mockImplementation((args: unknown) => ({ op: m, args }));
  }
  mocks.revokeAllSessionsForUser.mockImplementation((...args: unknown[]) => ({ op: mocks.revokeAllSessionsForUser, args }));
  mocks.transaction.mockResolvedValue([]);
});

describe('completeResetAction on an unverified account', () => {
  it('sets the password, clears the lockout count, marks the address verified, consumes outstanding verification links and revokes every session in one transaction', async () => {
    const result = await completeResetAction({ ok: false }, form('reset-token'));
    expect(result.ok).toBe(true);

    expect(mocks.transaction).toHaveBeenCalledOnce();
    const ops = mocks.transaction.mock.calls[0]![0] as Array<{ op: unknown; args: unknown }>;
    expect(ops.map((o) => o.args)).toEqual([
      {
        where: { id: 'user-1' },
        data: { passwordHash: 'owner-hash', mustResetPassword: false, failedAttempts: 0, lockedUntil: null, firstFailedAttemptAt: null },
      },
      { where: { id: 'user-1', emailVerifiedAt: null }, data: { emailVerifiedAt: expect.any(Date) } },
      { where: { userId: 'user-1', consumedAt: null }, data: { consumedAt: expect.any(Date) } },
      ['user-1', expect.any(Date)],
    ]);
    expect(ops[1]!.op).toBe(mocks.userUpdateMany);
    expect(ops[2]!.op).toBe(mocks.verificationUpdateMany);
    expect(ops[3]!.op).toBe(mocks.revokeAllSessionsForUser);
    // The link was claimed before the hash, and stays used.
    expect(mocks.row.consumedAt).toBeInstanceOf(Date);
    // The mailbox proven: this browser is the owner's, under the new password.
    expect(mocks.trustBrowser).toHaveBeenCalledWith('user-1', 'owner-hash');
  });

  it('revokes no session apart from the password write: a failed transaction changes neither', async () => {
    mocks.transaction.mockRejectedValueOnce(new Error('database went away'));
    await expect(completeResetAction({ ok: false }, form('reset-token'))).rejects.toThrow('database went away');
    // Revocation is an operation of that transaction, not a statement run after it.
    expect(mocks.revokeAllSessionsForUser).toHaveBeenCalledOnce();
    expect(mocks.transaction.mock.calls[0]![0]).toContainEqual({ op: mocks.revokeAllSessionsForUser, args: ['user-1', expect.any(Date)] });
  });

  it('changes nothing for a consumed reset link', async () => {
    mocks.row.consumedAt = new Date();

    const result = await completeResetAction({ ok: false }, form('reset-token'));
    expect(result.ok).toBe(false);
    expect(mocks.hashPassword).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.userUpdateMany).not.toHaveBeenCalled();
    expect(mocks.verificationUpdateMany).not.toHaveBeenCalled();
  });
});

describe('completeResetAction claims the link before hashing', () => {
  it('of 25 concurrent submissions of one valid link, hashes once and changes the password once; the rest are a used link', async () => {
    // Each hash takes a while, as Argon2 does: the old check passed every submission that came meanwhile.
    mocks.hashPassword.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return 'owner-hash';
    });
    const results = await Promise.all(Array.from({ length: 25 }, () => completeResetAction({ ok: false }, form('reset-token'))));

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const refused = results.filter((r) => !r.ok);
    expect(refused).toHaveLength(24);
    for (const r of refused) expect(r.error).toBe('This reset link is invalid or has expired.');
    expect(mocks.hashPassword).toHaveBeenCalledOnce();
    expect(mocks.transaction).toHaveBeenCalledOnce();
    expect(mocks.revokeAllSessionsForUser).toHaveBeenCalledOnce();
  });

  it('refuses an expired link without hashing', async () => {
    mocks.row.expiresAt = new Date(Date.now() - 1);
    const result = await completeResetAction({ ok: false }, form('reset-token'));
    expect(result.error).toBe('This reset link is invalid or has expired.');
    expect(mocks.hashPassword).not.toHaveBeenCalled();
  });

  it('answers busy when no hash turn comes, and gives the link back so the owner can use it once the crowd has gone', async () => {
    mocks.hashPassword.mockRejectedValueOnce(new mocks.Argon2BusyError('busy'));
    const busy = await completeResetAction({ ok: false }, form('reset-token'));
    expect(busy).toEqual({ ok: false, error: 'DocuRidge is busy. Try again in a moment.' });
    expect(mocks.row.consumedAt).toBeNull();
    expect(mocks.transaction).not.toHaveBeenCalled();

    expect((await completeResetAction({ ok: false }, form('reset-token'))).ok).toBe(true);
    expect(mocks.row.consumedAt).toBeInstanceOf(Date);
  });

  it('gives the link back when writing the password fails, and the error propagates', async () => {
    mocks.transaction.mockRejectedValueOnce(new Error('database went away'));
    await expect(completeResetAction({ ok: false }, form('reset-token'))).rejects.toThrow('database went away');
    expect(mocks.row.consumedAt).toBeNull();
  });

  it('is held to a per-client limit, counted under the address block, before anything is checked or claimed', async () => {
    mocks.checkRateLimit.mockResolvedValue({ allowed: false, count: 11, limit: 10, retryAfterSeconds: 30 });
    const result = await completeResetAction({ ok: false }, form('reset-token'));
    expect(result).toEqual({ ok: false, error: 'Too many reset attempts. Try again later.' });
    expect(mocks.checkRateLimit).toHaveBeenCalledWith('ip:203.0.113.1', 'password_reset_complete');
    expect(mocks.verifyToken).not.toHaveBeenCalled();
    expect(mocks.resetUpdateMany).not.toHaveBeenCalled();
    expect(mocks.hashPassword).not.toHaveBeenCalled();
  });
});
