import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  tokenFindUnique: vi.fn(),
  tokenUpdateMany: vi.fn(),
  userFindUnique: vi.fn(),
  userUpdate: vi.fn(),
  transaction: vi.fn(),
  verifyToken: vi.fn(),
  verifyPassword: vi.fn(),
  reserveLoginAttempt: vi.fn(),
  giveBackLoginAttempt: vi.fn(),
  clearFailedAttempts: vi.fn(),
  trustedBrowserId: vi.fn(),
  trustBrowser: vi.fn(),
  checkRateLimit: vi.fn(),
  recordUserSecurityEvent: vi.fn(),
  /** The Argon2 turn is refused as busy (argon.ts). */
  busy: { current: false },
  Argon2BusyError: class Argon2BusyError extends Error {},
  LoginAttemptBusyError: class LoginAttemptBusyError extends Error {},
  turns: [] as unknown[],
}));

vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
}));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    emailVerificationToken: { findUnique: mocks.tokenFindUnique, updateMany: mocks.tokenUpdateMany },
    user: { findUnique: mocks.userFindUnique, update: mocks.userUpdate },
    $transaction: mocks.transaction,
  },
}));
vi.mock('@/lib/auth/tokens', () => ({
  verifyToken: mocks.verifyToken,
  hashToken: async (t: string) => `hash:${t}`,
}));
vi.mock('@/lib/auth/argon', () => ({
  ARGON2_BUSY_MESSAGE: 'DocuRidge is busy. Try again in a moment.',
  Argon2BusyError: mocks.Argon2BusyError,
  verifyPassword: async (hash: string, plain: string, caller: unknown) => {
    mocks.turns.push(caller);
    if (mocks.busy.current) throw new mocks.Argon2BusyError('busy');
    return mocks.verifyPassword(hash, plain);
  },
}));
vi.mock('@/lib/auth/lockout', () => ({
  reserveLoginAttempt: mocks.reserveLoginAttempt,
  giveBackLoginAttempt: mocks.giveBackLoginAttempt,
  clearFailedAttempts: mocks.clearFailedAttempts,
  LoginAttemptBusyError: mocks.LoginAttemptBusyError,
}));
vi.mock('@/lib/auth/trusted-browser', () => ({
  trustedBrowserId: mocks.trustedBrowserId,
  trustBrowser: mocks.trustBrowser,
}));
vi.mock('@/lib/auth/session', () => ({
  captureClientContext: () => ({ ipAddress: '203.0.113.1', userAgent: 'vitest' }),
}));
vi.mock('@/lib/ratelimit', () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock('@/lib/audit/user-security', () => ({ recordUserSecurityEvent: mocks.recordUserSecurityEvent }));
vi.mock('@/lib/logger', () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { confirmEmailAction } from './actions';

const REGISTRANT_PASSWORD = 'Registrant-Chose-This-1';

function form(token: string, password: string): FormData {
  const data = new FormData();
  data.set('token', token);
  data.set('password', password);
  return data;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.busy.current = false;
  mocks.turns.length = 0;
  mocks.checkRateLimit.mockResolvedValue({ allowed: true, count: 1, limit: 10, retryAfterSeconds: 60 });
  mocks.verifyToken.mockResolvedValue({ userId: 'user-1', purpose: 'email_verification', jti: 'j' });
  mocks.tokenFindUnique.mockResolvedValue({
    userId: 'user-1',
    consumedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
  });
  mocks.userFindUnique.mockResolvedValue({ id: 'user-1', passwordHash: 'registrant-hash', deletedAt: null });
  mocks.reserveLoginAttempt.mockResolvedValue({
    allowed: true,
    source: { key: 'source-1', bucket: new Date(0), attempts: 1, lockedUntil: null },
    account: { allowed: true, attempts: 1, lockedUntil: null, series: 'series-1' },
  });
  mocks.trustedBrowserId.mockResolvedValue(null);
  mocks.verifyPassword.mockImplementation(async (_h: string, plain: string) => plain === REGISTRANT_PASSWORD);
  mocks.tokenUpdateMany.mockImplementation((args: unknown) => ({ op: 'tokens', args }));
  mocks.userUpdate.mockImplementation((args: unknown) => ({ op: 'user', args }));
  mocks.transaction.mockResolvedValue([]);
});

describe('confirmEmailAction', () => {
  it('does not activate the account for someone who does not know the registered password', async () => {
    const result = await confirmEmailAction({ ok: false }, form('verify-token', 'Mailbox-Owner-Guess-2'));

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/reset/i);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it('verifies the address, consumes every outstanding link and sends the user to sign in', async () => {
    await expect(
      confirmEmailAction({ ok: false }, form('verify-token', REGISTRANT_PASSWORD)),
    ).rejects.toThrow('REDIRECT:/login?verified=1');

    const ops = mocks.transaction.mock.calls[0]![0] as Array<{ op: string; args: unknown }>;
    expect(ops).toEqual([
      { op: 'tokens', args: { where: { userId: 'user-1', consumedAt: null }, data: { consumedAt: expect.any(Date) } } },
      { op: 'user', args: { where: { id: 'user-1' }, data: { emailVerifiedAt: expect.any(Date) } } },
    ]);
    expect(mocks.clearFailedAttempts).toHaveBeenCalledWith('user-1', { kind: 'client', key: 'ip:203.0.113.1' });
    // The registration password and the mailbox both proven: this browser is the owner's.
    expect(mocks.trustBrowser).toHaveBeenCalledWith('user-1', 'registrant-hash');
  });

  it('counts the check for a browser the owner has signed in from as that browser\'s own', async () => {
    mocks.trustedBrowserId.mockResolvedValue('browser-1');
    await expect(confirmEmailAction({ ok: false }, form('verify-token', REGISTRANT_PASSWORD))).rejects.toThrow('REDIRECT:/login?verified=1');
    expect(mocks.trustedBrowserId).toHaveBeenCalledWith('user-1', 'registrant-hash');
    expect(mocks.reserveLoginAttempt).toHaveBeenCalledWith('user-1', { kind: 'browser', id: 'browser-1' });
  });

  it('counts the check against the account lockout and refuses without comparing once locked', async () => {
    mocks.reserveLoginAttempt.mockResolvedValue({ allowed: false });

    const result = await confirmEmailAction({ ok: false }, form('verify-token', REGISTRANT_PASSWORD));
    expect(result.ok).toBe(false);
    expect(mocks.verifyPassword).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['a token that fails signature or expiry checks', () => mocks.verifyToken.mockResolvedValue(null)],
    ['a token with no stored row', () => mocks.tokenFindUnique.mockResolvedValue(null)],
    [
      'a consumed token',
      () =>
        mocks.tokenFindUnique.mockResolvedValue({
          userId: 'user-1',
          consumedAt: new Date(),
          expiresAt: new Date(Date.now() + 60_000),
        }),
    ],
    [
      'an expired token row',
      () =>
        mocks.tokenFindUnique.mockResolvedValue({
          userId: 'user-1',
          consumedAt: null,
          expiresAt: new Date(Date.now() - 1),
        }),
    ],
    [
      'a stored row for another user',
      () =>
        mocks.tokenFindUnique.mockResolvedValue({
          userId: 'user-2',
          consumedAt: null,
          expiresAt: new Date(Date.now() + 60_000),
        }),
    ],
    ['a deleted account', () => mocks.userFindUnique.mockResolvedValue({ id: 'user-1', passwordHash: 'h', deletedAt: new Date() })],
  ])('refuses %s without comparing a password', async (_label, arrange) => {
    arrange();
    const result = await confirmEmailAction({ ok: false }, form('verify-token', REGISTRANT_PASSWORD));

    expect(result).toEqual({ ok: false, error: expect.stringMatching(/invalid or has expired/i) });
    expect(mocks.verifyPassword).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('refuses when the per-IP limit is spent', async () => {
    mocks.checkRateLimit.mockResolvedValue({ allowed: false, count: 11, limit: 10, retryAfterSeconds: 30 });
    const result = await confirmEmailAction({ ok: false }, form('verify-token', REGISTRANT_PASSWORD));
    expect(result.error).toMatch(/too many/i);
    expect(mocks.verifyToken).not.toHaveBeenCalled();
  });
});

describe('confirmEmailAction when password checks are busy', () => {
  it('answers busy, gives back the attempt it reserved and consumes nothing', async () => {
    mocks.busy.current = true;
    const result = await confirmEmailAction({ ok: false }, form('verify-token', REGISTRANT_PASSWORD));
    expect(result).toEqual({ ok: false, error: 'DocuRidge is busy. Try again in a moment.' });
    expect(mocks.verifyPassword).not.toHaveBeenCalled();
    expect(mocks.giveBackLoginAttempt).toHaveBeenCalledOnce();
    expect(mocks.giveBackLoginAttempt).toHaveBeenCalledWith('user-1', expect.objectContaining({ allowed: true, account: expect.objectContaining({ series: 'series-1' }) }));
    expect(mocks.transaction).not.toHaveBeenCalled();
    // The same link works once the crowd has gone.
    mocks.busy.current = false;
    await expect(confirmEmailAction({ ok: false }, form('verify-token', REGISTRANT_PASSWORD))).rejects.toThrow('REDIRECT:/login?verified=1');
  });

  it('answers busy at no cost when the account row cannot be had promptly, and takes no turn', async () => {
    mocks.reserveLoginAttempt.mockRejectedValue(new mocks.LoginAttemptBusyError('row busy'));
    const result = await confirmEmailAction({ ok: false }, form('verify-token', REGISTRANT_PASSWORD));
    expect(result).toEqual({ ok: false, error: 'DocuRidge is busy. Try again in a moment.' });
    expect(mocks.turns).toHaveLength(0);
    expect(mocks.giveBackLoginAttempt).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('reserves its attempt before it asks for its turn, as the email-verification form', async () => {
    const order: string[] = [];
    mocks.reserveLoginAttempt.mockImplementation(async () => {
      order.push(`reserve (turns taken: ${mocks.turns.length})`);
      return { allowed: true, attempts: 1, lockedUntil: null, series: 'series-1' };
    });
    await confirmEmailAction({ ok: false }, form('verify-token', 'Mailbox-Owner-Guess-2'));
    expect(order).toEqual(['reserve (turns taken: 0)']);
    expect(mocks.turns).toEqual([{ entry: 'verify_email', client: 'ip:203.0.113.1' }]);
  });
});
