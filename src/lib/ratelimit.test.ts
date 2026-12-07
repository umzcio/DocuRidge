import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ rows: new Map<string, number>() }));

// The bucket table: one count per (key, action, bucket), as the upsert keeps it.
vi.mock('./prisma', () => ({
  prisma: {
    rateLimit: {
      upsert: async ({ where }: { where: { key_action_bucket: { key: string; action: string; bucket: Date } } }) => {
        const { key, action, bucket } = where.key_action_bucket;
        const id = `${key}|${action}|${bucket.toISOString()}`;
        const count = (mocks.rows.get(id) ?? 0) + 1;
        mocks.rows.set(id, count);
        return { key, action, bucket, count };
      },
      deleteMany: async () => ({ count: 0 }),
      findUnique: async ({ where }: { where: { key_action_bucket: { key: string; action: string; bucket: Date } } }) => {
        const { key, action, bucket } = where.key_action_bucket;
        const count = mocks.rows.get(`${key}|${action}|${bucket.toISOString()}`);
        return count === undefined ? null : { count };
      },
    },
  },
}));
vi.mock('./env', () => ({
  getEnv: () => ({ RL_PASSWORD_RESET_PER_MIN: 3, RL_ACCOUNT_MAIL_PER_HOUR: 3, RL_LOGIN_ACCOUNT_PER_MIN: 10, RATELIMIT_CLEANUP_INTERVAL_MINUTES: 15 }),
}));

import { checkRateLimit, rateLimitHasRoom } from './ratelimit';

beforeEach(() => {
  mocks.rows.clear();
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('checkRateLimit windows', () => {
  it('counts account mail per clock hour: a new minute does not start a new count', async () => {
    vi.setSystemTime(new Date('2026-11-22T10:00:05Z'));
    const allowed: boolean[] = [];
    for (let minute = 0; minute < 5; minute++) {
      vi.setSystemTime(new Date(`2026-11-22T10:${String(minute * 10).padStart(2, '0')}:05Z`));
      allowed.push((await checkRateLimit('user:u1', 'password_reset_mail')).allowed);
    }
    expect(allowed).toEqual([true, true, true, false, false]);
    // The refusal says when the hour turns over.
    vi.setSystemTime(new Date('2026-11-22T10:59:00Z'));
    expect(await checkRateLimit('user:u1', 'password_reset_mail')).toMatchObject({ allowed: false, retryAfterSeconds: 60 });
    // The next hour starts afresh; another key never shared the count.
    vi.setSystemTime(new Date('2026-11-22T11:00:01Z'));
    expect((await checkRateLimit('user:u1', 'password_reset_mail')).allowed).toBe(true);
    expect((await checkRateLimit('email:other@example.com', 'registration_mail')).allowed).toBe(true);
  });

  it('still counts the per-IP limits per minute', async () => {
    vi.setSystemTime(new Date('2026-11-22T10:00:05Z'));
    for (let i = 0; i < 3; i++) await checkRateLimit('ip:203.0.113.5', 'password_reset');
    expect((await checkRateLimit('ip:203.0.113.5', 'password_reset')).allowed).toBe(false);
    vi.setSystemTime(new Date('2026-11-22T10:01:00Z'));
    expect((await checkRateLimit('ip:203.0.113.5', 'password_reset')).allowed).toBe(true);
  });
});

describe('rateLimitHasRoom', () => {
  it('reads the current bucket without counting in it', async () => {
    vi.setSystemTime(new Date('2026-12-06T10:00:05Z'));
    expect(await rateLimitHasRoom('email:a@example.com', 'login_account')).toBe(true);
    for (let i = 0; i < 9; i++) await checkRateLimit('email:a@example.com', 'login_account');
    expect(await rateLimitHasRoom('email:a@example.com', 'login_account')).toBe(true);
    expect(await rateLimitHasRoom('email:a@example.com', 'login_account')).toBe(true);
    await checkRateLimit('email:a@example.com', 'login_account');
    expect(await rateLimitHasRoom('email:a@example.com', 'login_account')).toBe(false);
    vi.setSystemTime(new Date('2026-12-06T10:01:05Z'));
    expect(await rateLimitHasRoom('email:a@example.com', 'login_account')).toBe(true);
  });

  it('gives one client half of the per-account sign-in allowance', async () => {
    vi.setSystemTime(new Date('2026-12-06T10:00:05Z'));
    const results = [];
    for (let i = 0; i < 6; i++) results.push((await checkRateLimit('email:a@example.com|ip:192.0.2.1', 'login_account_client')).allowed);
    expect(results).toEqual([true, true, true, true, true, false]);
  });
});
