import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  deferred: [] as Array<() => unknown>,
  hashPassword: vi.fn(),
  completeRegistration: vi.fn(),
  checkRateLimit: vi.fn(),
  ip: { current: '203.0.113.1' },
  Argon2BusyError: class Argon2BusyError extends Error {},
}));

vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/server', () => ({
  after: (task: () => unknown) => {
    mocks.deferred.push(task);
  },
}));
vi.mock('@/lib/auth/argon', () => ({
  hashPassword: mocks.hashPassword,
  Argon2BusyError: mocks.Argon2BusyError,
  ARGON2_BUSY_MESSAGE: 'DocuRidge is busy. Try again in a moment.',
}));
vi.mock('@/lib/auth/registration', () => ({ completeRegistration: mocks.completeRegistration }));
vi.mock('@/lib/auth/session', () => ({
  captureClientContext: () => ({ ipAddress: mocks.ip.current, userAgent: 'vitest' }),
}));
vi.mock('@/lib/ratelimit', () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock('@/lib/logger', () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/lib/env', () => ({ getEnv: () => ({ PASSWORD_MIN_LENGTH: 12 }) }));

import { registerAction } from './actions';

function form(email: string): FormData {
  const data = new FormData();
  data.set('name', 'Test Person');
  data.set('email', email);
  data.set('password', 'Correct-Horse-Battery-9');
  data.set('orgName', 'Test Co');
  return data;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.ip.current = '203.0.113.1';
  mocks.deferred.length = 0;
  mocks.hashPassword.mockResolvedValue('argon-hash');
  mocks.checkRateLimit.mockResolvedValue({ allowed: true, count: 1, limit: 5, retryAfterSeconds: 60 });
});

describe('registerAction account-existence oracle', () => {
  it('returns the same body whatever the outcome, and does the account work after responding', async () => {
    const outcomes = ['created', 'notified', 'ignored'];
    const responses = [];
    for (const outcome of outcomes) {
      mocks.completeRegistration.mockResolvedValueOnce(outcome);
      responses.push(await registerAction({ ok: false }, form(`${outcome}@example.com`)));
    }

    expect(new Set(responses.map((r) => JSON.stringify(r))).size).toBe(1);
    expect(responses[0]).toEqual({ ok: true, message: expect.stringMatching(/check your email/i) });
    expect(mocks.completeRegistration).not.toHaveBeenCalled();
    expect(mocks.hashPassword).toHaveBeenCalledTimes(outcomes.length);
  });

  it('hands the normalised address and the hash, never the plaintext, to the deferred step', async () => {
    await registerAction({ ok: false }, form('  New.Person@Example.COM '));
    expect(mocks.deferred).toHaveLength(1);
    await mocks.deferred[0]!();

    expect(mocks.completeRegistration).toHaveBeenCalledWith({
      name: 'Test Person',
      email: 'new.person@example.com',
      passwordHash: 'argon-hash',
      orgName: 'Test Co',
      ipAddress: '203.0.113.1',
      userAgent: 'vitest',
    });
  });

  it('keeps a failure in the deferred step out of the response', async () => {
    mocks.completeRegistration.mockRejectedValue(new Error('smtp down'));
    const result = await registerAction({ ok: false }, form('new@example.com'));
    await expect(Promise.resolve(mocks.deferred[0]!())).resolves.not.toThrow();
    expect(result.ok).toBe(true);
  });

  it('rejects invalid input without hashing or scheduling work', async () => {
    const data = form('not-an-email');
    const result = await registerAction({ ok: false }, data);
    expect(result.ok).toBe(false);
    expect(result.fieldErrors?.email).toBeDefined();
    expect(mocks.hashPassword).not.toHaveBeenCalled();
    expect(mocks.deferred).toHaveLength(0);
  });
});

describe('registerAction per-client limit', () => {
  it('counts every address of one IPv6 /64 as one client, and another /64 or IPv4 address apart', async () => {
    const counts = new Map<string, number>();
    mocks.checkRateLimit.mockImplementation(async (key: string) => {
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return { allowed: count <= 5, count, limit: 5, retryAfterSeconds: 60 };
    });
    const results = [];
    for (let i = 1; i <= 6; i++) {
      mocks.ip.current = `2001:db8:abcd:12::${i.toString(16)}:${(i * 7919).toString(16)}`;
      results.push(await registerAction({ ok: false }, form(`person${i}@example.com`)));
    }
    expect(results.map((r) => r.ok)).toEqual([true, true, true, true, true, false]);
    expect(mocks.checkRateLimit).toHaveBeenLastCalledWith('ip:2001:db8:abcd:12::/64', 'register');
    // The sixth was refused before any Argon2 work.
    expect(mocks.hashPassword).toHaveBeenCalledTimes(5);
    mocks.ip.current = '2001:db8:abcd:13::1';
    expect((await registerAction({ ok: false }, form('other@example.com'))).ok).toBe(true);
    mocks.ip.current = '198.51.100.20';
    expect((await registerAction({ ok: false }, form('other2@example.com'))).ok).toBe(true);
  });
});

describe('registerAction when password checks are busy', () => {
  it('answers busy for a new and an existing address alike, and creates nothing', async () => {
    mocks.hashPassword.mockRejectedValue(new mocks.Argon2BusyError('busy'));
    const fresh = await registerAction({ ok: false }, form('new@example.com'));
    const taken = await registerAction({ ok: false }, form('taken@example.com'));
    expect(fresh).toEqual({ ok: false, error: 'DocuRidge is busy. Try again in a moment.' });
    expect(taken).toEqual(fresh);
    expect(mocks.deferred).toHaveLength(0);
    expect(mocks.hashPassword).toHaveBeenCalledWith('Correct-Horse-Battery-9', { entry: 'register', client: 'ip:203.0.113.1' });
  });
});
