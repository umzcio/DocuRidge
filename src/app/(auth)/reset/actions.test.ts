import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  deferred: [] as Array<() => unknown>,
  findUnique: vi.fn(),
  tokenCreate: vi.fn(),
  mintToken: vi.fn(),
  sendMail: vi.fn(),
  checkRateLimit: vi.fn(),
  recordUserSecurityEvent: vi.fn(),
  ip: { current: '203.0.113.1' },
}));

vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/server', () => ({
  after: (task: () => unknown) => {
    mocks.deferred.push(task);
  },
}));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    user: { findUnique: mocks.findUnique },
    passwordResetToken: { create: mocks.tokenCreate },
  },
}));
vi.mock('@/lib/auth/tokens', () => ({ mintToken: mocks.mintToken }));
vi.mock('@/lib/mail', () => ({ sendMail: mocks.sendMail }));
vi.mock('@/lib/auth/session', () => ({
  captureClientContext: () => ({ ipAddress: mocks.ip.current, userAgent: 'vitest' }),
}));
vi.mock('@/lib/ratelimit', () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock('@/lib/audit/user-security', () => ({ recordUserSecurityEvent: mocks.recordUserSecurityEvent }));
vi.mock('@/lib/logger', () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/lib/env', () => ({ getEnv: () => ({ PUBLIC_URL: 'https://docuridge.example.com/DocuRidge' }) }));

import { requestResetAction } from './actions';

const known = { id: 'user-1', name: 'Known', deletedAt: null, memberships: [{ orgId: 'org-1' }] };

function form(email: string): FormData {
  const data = new FormData();
  data.set('email', email);
  return data;
}

async function runDeferred() {
  for (const task of mocks.deferred.splice(0)) await task();
}

/** Stand-in for the bucket table, counting per key and action. */
function perKeyBuckets(limits: Record<string, number>) {
  const counts = new Map<string, number>();
  return async (key: string, action: string) => {
    const count = (counts.get(`${action}:${key}`) ?? 0) + 1;
    counts.set(`${action}:${key}`, count);
    const limit = limits[action] ?? Infinity;
    return { allowed: count <= limit, count, limit, retryAfterSeconds: 60 };
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.ip.current = '203.0.113.1';
  mocks.deferred.length = 0;
  mocks.checkRateLimit.mockResolvedValue({ allowed: true, count: 1, limit: 3, retryAfterSeconds: 60 });
  mocks.mintToken.mockResolvedValue({ token: 'tok', tokenHash: 'hash', expiresAt: new Date() });
  mocks.sendMail.mockResolvedValue({ delivered: true, refusedByAllowlist: false });
});

describe('requestResetAction account-existence oracle', () => {
  it('responds identically for a known and an unknown address before any account work', async () => {
    mocks.findUnique.mockResolvedValueOnce(known).mockResolvedValueOnce(null);

    const forKnown = await requestResetAction({ ok: false }, form('known@example.com'));
    const forUnknown = await requestResetAction({ ok: false }, form('nobody@example.com'));

    expect(forKnown).toEqual(forUnknown);
    expect(mocks.findUnique).not.toHaveBeenCalled();
    expect(mocks.mintToken).not.toHaveBeenCalled();
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.deferred).toHaveLength(2);
  });

  it('mints, stores and mails a reset link for a known address after responding', async () => {
    mocks.findUnique.mockResolvedValue(known);
    await requestResetAction({ ok: false }, form('Known@Example.com'));
    await runDeferred();

    expect(mocks.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { email: 'known@example.com' } }),
    );
    expect(mocks.tokenCreate).toHaveBeenCalledOnce();
    expect(mocks.sendMail).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'known@example.com', orgId: 'org-1' }),
    );
  });

  it('does nothing for an unknown or deleted address', async () => {
    mocks.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...known, deletedAt: new Date() });
    await requestResetAction({ ok: false }, form('nobody@example.com'));
    await requestResetAction({ ok: false }, form('deleted@example.com'));
    await runDeferred();

    expect(mocks.mintToken).not.toHaveBeenCalled();
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it('keeps a mail failure out of the response', async () => {
    mocks.findUnique.mockResolvedValue(known);
    mocks.sendMail.mockRejectedValue(new Error('smtp down'));
    const result = await requestResetAction({ ok: false }, form('known@example.com'));
    await expect(runDeferred()).resolves.toBeUndefined();
    expect(result.ok).toBe(true);
  });
});

describe('requestResetAction: what one client, and one account, can be sent', () => {
  it('counts every address of one IPv6 /64 as one client, and other /64s and IPv4 addresses apart', async () => {
    mocks.checkRateLimit.mockImplementation(perKeyBuckets({ password_reset: 3 }));
    const answers = [];
    for (const address of ['2001:db8:0:1::1', '2001:db8:0:1::2', '2001:DB8:0:1:ffff::9', '2001:db8:0:1:0:0:0:abcd']) {
      mocks.ip.current = address;
      answers.push(await requestResetAction({ ok: false }, form('known@example.com')));
    }
    expect(answers.map((a) => a.ok)).toEqual([true, true, true, false]);
    expect(new Set(mocks.checkRateLimit.mock.calls.map(([key]) => key))).toEqual(new Set(['ip:2001:db8:0:1::/64']));
    // Another /64 and an IPv4 address each have their own bucket; an IPv4 address written as IPv6 is that address.
    mocks.ip.current = '2001:db8:0:2::1';
    expect((await requestResetAction({ ok: false }, form('known@example.com'))).ok).toBe(true);
    mocks.ip.current = '203.0.113.7';
    expect((await requestResetAction({ ok: false }, form('known@example.com'))).ok).toBe(true);
    mocks.ip.current = '::ffff:203.0.113.7';
    await requestResetAction({ ok: false }, form('known@example.com'));
    expect(mocks.checkRateLimit).toHaveBeenLastCalledWith('ip:203.0.113.7', 'password_reset');
  });

  it('mints and mails at most RL_ACCOUNT_MAIL_PER_HOUR reset links an hour for one account, from any number of addresses', async () => {
    mocks.checkRateLimit.mockImplementation(perKeyBuckets({ password_reset: 3, password_reset_mail: 3 }));
    mocks.findUnique.mockResolvedValue(known);
    for (let i = 0; i < 20; i++) {
      mocks.ip.current = `198.51.100.${i + 1}`;
      expect((await requestResetAction({ ok: false }, form('known@example.com'))).ok).toBe(true);
    }
    await runDeferred();
    expect(mocks.mintToken).toHaveBeenCalledTimes(3);
    expect(mocks.tokenCreate).toHaveBeenCalledTimes(3);
    expect(mocks.sendMail).toHaveBeenCalledTimes(3);
    expect(mocks.recordUserSecurityEvent).toHaveBeenCalledTimes(3);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith('user:user-1', 'password_reset_mail');
  });
});
