import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Sign-in and email verification against Postgres, with real row locks and
 * real Argon2: one whose account row is held by another transaction takes no
 * Argon2 slot while it waits, is answered busy promptly at no cost in
 * attempts, and does not hold back other accounts' sign-ins; and an attempt
 * given back leaves the account as if it had not been reserved.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/auth/sign-in-locks.integration.test.ts
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  if (url) {
    process.env.DATABASE_URL = url;
    process.env.PUBLIC_URL ??= 'https://docs.example.edu/DocuRidge';
    const secret = () => Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    for (const name of ['SESSION_SECRET', 'JWS_SIGNING_TOKEN_SECRET', 'JWS_RESET_TOKEN_SECRET']) process.env[name] ??= secret();
  }
  return url;
});

const jar = vi.hoisted(() => ({ cookies: new Map<string, string>(), ip: { current: '203.0.113.10' } }));

vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'x-forwarded-for': jar.ip.current, 'user-agent': 'vitest' }),
  cookies: async () => ({
    get: (name: string) => (jar.cookies.has(name) ? { name, value: jar.cookies.get(name)! } : undefined),
    set: (name: string, value: string) => void jar.cookies.set(name, value),
    delete: (name: string) => void jar.cookies.delete(name),
  }),
}));
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
}));
// The per-client and per-account buckets are not what is under test.
vi.mock('@/lib/ratelimit', () => ({
  checkRateLimit: async () => ({ allowed: true, count: 1, limit: 10, retryAfterSeconds: 60 }),
}));

import { prisma } from '../prisma';
import { argon2InFlight, hashPassword } from './argon';
import { getEnv } from '../env';
import { LOGIN_ATTEMPT_LOCK_TIMEOUT_MS, accountLockout, giveBackAccountAttempt, reserveAccountAttempt } from './lockout';
import { mintToken } from './tokens';
import { loginAction } from '@/app/(auth)/login/actions';
import { confirmEmailAction } from '@/app/(auth)/verify/actions';

const run = randomUUID().slice(0, 8);
const BUSY = 'DocuRidge is busy. Try again in a moment.';
const OLD_PASSWORD = 'Copper-Kettle-Meadow-31';
let orgId = '';
let oldHash = '';

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.set(k, v);
  return data;
};

async function makeUser(label: string, opts: { verified?: boolean } = {}) {
  const user = await prisma.user.create({
    data: {
      email: `${label}-${run}-${randomUUID().slice(0, 6)}@example.com`,
      name: label,
      passwordHash: oldHash,
      emailVerifiedAt: opts.verified === false ? null : new Date(),
    },
  });
  await prisma.orgMember.create({ data: { orgId, userId: user.id, role: 'ADMIN' } });
  return user;
}

/** Keep the user's row locked, as another transaction writing it would, until `release()`. */
async function lockUserRow(userId: string) {
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let locked!: () => void;
  const isLocked = new Promise<void>((r) => (locked = r));
  const holder = prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM "user" WHERE id = ${userId} FOR UPDATE`;
      locked();
      await released;
    },
    { timeout: 60_000 },
  );
  await isLocked;
  return { release: async () => { release(); await holder; } };
}

/** Settles with the outcome, or with 'still waiting' after `ms`. */
function within<T>(p: Promise<T>, ms: number): Promise<T | 'still waiting'> {
  return Promise.race([p, new Promise<'still waiting'>((r) => setTimeout(() => r('still waiting'), ms))]);
}

const outcome = (p: Promise<unknown>) =>
  p.then(
    (r) => r,
    (e: unknown) => (e instanceof Error && e.message.startsWith('REDIRECT:') ? e.message : Promise.reject(e)),
  );

const signIn = (email: string, password: string) => outcome(loginAction({ ok: false }, form({ email, password })));

describe.skipIf(!TEST_DATABASE_URL)('sign-in against a locked account row, against Postgres', () => {
  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `sign-in-locks ${run}`, slug: `sign-in-locks-${run}` } });
    orgId = org.id;
    oldHash = await hashPassword(OLD_PASSWORD);
  });
  beforeEach(() => {
    jar.cookies.clear();
  });

  it('holds no Argon2 slot for a sign-in waiting on the row, answers it busy at no cost, and does not hold back other accounts', async () => {
    const victim = await makeUser('locked');
    const other = await makeUser('other');
    const lock = await lockUserRow(victim.id);
    try {
      const stalled = [signIn(victim.email, OLD_PASSWORD), signIn(victim.email, 'a-wrong-guess-123')];
      await new Promise((r) => setTimeout(r, 150));
      // Both are waiting on the row, neither on (or in) the Argon2 gate.
      expect(argon2InFlight()).toEqual({ running: 0, waiting: 0 });

      const started = Date.now();
      expect(await within(signIn(other.email, OLD_PASSWORD), 2_000)).toBe('REDIRECT:/dashboard');
      expect(Date.now() - started).toBeLessThan(2_000);

      // Answered busy once the lock wait gives up, without waiting for the row to be released.
      const answers = await within(Promise.all(stalled), LOGIN_ATTEMPT_LOCK_TIMEOUT_MS + 3_000);
      expect(answers).toEqual([{ ok: false, error: BUSY }, { ok: false, error: BUSY }]);
    } finally {
      await lock.release();
    }
    const row = await prisma.user.findUniqueOrThrow({ where: { id: victim.id } });
    expect(row.failedAttempts).toBe(0);
    expect(row.lockedUntil).toBeNull();
    // Once the row is free the owner signs in at once.
    expect(await signIn(victim.email, OLD_PASSWORD)).toBe('REDIRECT:/dashboard');
  });

  it('holds no Argon2 slot for an email verification waiting on the row, and answers it busy at no cost', async () => {
    const registrant = await makeUser('unverified', { verified: false });
    const minted = await mintToken({ userId: registrant.id, purpose: 'email_verification', ttlSeconds: 3_600 });
    await prisma.emailVerificationToken.create({
      data: { userId: registrant.id, tokenHash: minted.tokenHash, expiresAt: minted.expiresAt },
    });
    const lock = await lockUserRow(registrant.id);
    try {
      const stalled = outcome(confirmEmailAction({ ok: false }, form({ token: minted.token, password: OLD_PASSWORD })));
      await new Promise((r) => setTimeout(r, 150));
      expect(argon2InFlight()).toEqual({ running: 0, waiting: 0 });
      expect(await within(stalled, LOGIN_ATTEMPT_LOCK_TIMEOUT_MS + 3_000)).toEqual({ ok: false, error: BUSY });
    } finally {
      await lock.release();
    }
    expect((await prisma.user.findUniqueOrThrow({ where: { id: registrant.id } })).failedAttempts).toBe(0);
    await expect(confirmEmailAction({ ok: false }, form({ token: minted.token, password: OLD_PASSWORD }))).rejects.toThrow(
      'REDIRECT:/login?verified=1',
    );
  });
});

describe.skipIf(!TEST_DATABASE_URL)('giving back a lockout attempt, against Postgres', () => {
  beforeAll(async () => {
    if (!orgId) {
      const org = await prisma.organisation.create({ data: { name: `give-back ${run}`, slug: `give-back-${run}` } });
      orgId = org.id;
      oldHash = await hashPassword(OLD_PASSWORD);
    }
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });
  const row = (id: string) => prisma.user.findUniqueOrThrow({ where: { id } });
  /** The account-wide cap (the account row's lock). */
  const CAP = TEST_DATABASE_URL ? accountLockout(getEnv()).max : 0;
  const reserved = async (id: string) => {
    const r = await reserveAccountAttempt(id);
    if (!r.allowed) throw new Error('expected an attempt');
    return r;
  };

  it('leaves the account as if the attempt had not been reserved', async () => {
    const user = await makeUser('give-back');
    const first = await reserved(user.id);
    const second = await reserved(user.id);
    await giveBackAccountAttempt(user.id, second);
    expect((await row(user.id)).failedAttempts).toBe(1);
    await giveBackAccountAttempt(user.id, first);
    const after = await row(user.id);
    expect(after.failedAttempts).toBe(0);
    expect(after.firstFailedAttemptAt).toBeNull();
  });

  it('lifts the lock the given-back reservation set', async () => {
    const user = await makeUser('give-back-lock');
    const all = [];
    for (let i = 0; i < CAP; i++) all.push(await reserved(user.id));
    expect(all.at(-1)!.lockedUntil).not.toBeNull();
    expect(await reserveAccountAttempt(user.id)).toEqual({ allowed: false });
    await giveBackAccountAttempt(user.id, all.at(-1)!);
    const after = await row(user.id);
    expect(after.failedAttempts).toBe(CAP - 1);
    expect(after.lockedUntil).toBeNull();
    // The freed attempt is one more verify, and then the account is locked again.
    expect((await reserved(user.id)).lockedUntil).not.toBeNull();
  });

  it('keeps a lock another attempt set, whose verify ran, when an earlier reservation is given back', async () => {
    const user = await makeUser('give-back-keeps');
    const all = [];
    for (let i = 0; i < CAP; i++) all.push(await reserved(user.id));
    const lock = (await row(user.id)).lockedUntil;
    expect(lock).not.toBeNull();
    await giveBackAccountAttempt(user.id, all[1]!);
    const after = await row(user.id);
    expect(after.failedAttempts).toBe(CAP - 1);
    expect(after.lockedUntil).toEqual(lock);
    expect(await reserveAccountAttempt(user.id)).toEqual({ allowed: false });
  });

  it('lifts the lock a reservation set after an earlier lock expired within the window (duration shorter than the window)', async () => {
    const user = await makeUser('give-back-relock');
    for (let i = 0; i < CAP; i++) await reserved(user.id);
    // The first lock has run out while the series' window is still open, as
    // when LOCKOUT_DURATION_MINUTES is shorter than LOCKOUT_WINDOW_MINUTES.
    await prisma.$executeRaw`UPDATE "user" SET "lockedUntil" = (now() AT TIME ZONE 'UTC')::timestamp(3) - interval '1 second' WHERE id = ${user.id}`;
    const relock = await reserved(user.id);
    expect(relock.attempts).toBe(CAP + 1);
    expect(relock.lockedUntil).not.toBeNull();
    // Refused as busy: given back, it costs no lockout.
    await giveBackAccountAttempt(user.id, relock);
    const after = await row(user.id);
    expect(after.failedAttempts).toBe(CAP);
    expect(after.lockedUntil).toBeNull();
    expect(await reserveAccountAttempt(user.id)).toMatchObject({ allowed: true, attempts: CAP + 1 });
  });

  it('gives back nothing once a sign-in has cleared the count, or a new series has begun', async () => {
    const user = await makeUser('give-back-cleared');
    const stale = await reserved(user.id);
    await prisma.user.update({ where: { id: user.id }, data: { failedAttempts: 0, firstFailedAttemptAt: null } });
    await giveBackAccountAttempt(user.id, stale);
    expect((await row(user.id)).failedAttempts).toBe(0);
    await reserved(user.id);
    await reserved(user.id);
    await giveBackAccountAttempt(user.id, stale);
    expect((await row(user.id)).failedAttempts).toBe(2);
  });
});
