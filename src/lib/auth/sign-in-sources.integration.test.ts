import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Wrong passwords from strangers who know an address must not keep its owner
 * from signing in with the right one, while guessing stays bounded. Against
 * Postgres, with real Argon2, the real rate limiter and real cookies per
 * browser: each "browser" below is a cookie jar and a client address.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/auth/sign-in-sources.integration.test.ts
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

/** The browser making the next request: its address and its cookie jar. */
const browser = vi.hoisted(() => ({ current: { ip: '198.51.100.1', jar: new Map<string, string>() } }));

vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'x-forwarded-for': browser.current.ip, 'user-agent': 'vitest' }),
  cookies: async () => ({
    get: (name: string) => (browser.current.jar.has(name) ? { name, value: browser.current.jar.get(name)! } : undefined),
    set: (name: string, value: string) => void browser.current.jar.set(name, value),
    delete: (name: string) => void browser.current.jar.delete(name),
  }),
}));
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
}));

import { prisma } from '../prisma';
import { getEnv } from '../env';
import { hashPassword } from './argon';
import { accountLockout, reserveAccountAttempt, reserveLoginAttempt } from './lockout';
import { mintToken } from './tokens';
import { loginAction } from '@/app/(auth)/login/actions';
import { completeResetAction } from '@/app/(auth)/reset/[token]/actions';

const run = randomUUID().slice(0, 8);
const PASSWORD = 'Copper-Kettle-Meadow-31';
const SIGNED_IN = 'REDIRECT:/dashboard';
let orgId = '';
let hash = '';
let nextHost = 1;
/** Addresses of this run's own, so a run in the same minute as another meets none of its rate-limit buckets. */
const net = `10.${1 + Math.floor(Math.random() * 250)}`;

/** A browser of its own: a fresh cookie jar on an address no other browser uses. */
function newBrowser() {
  nextHost += 1;
  return { ip: `${net}.${Math.floor(nextHost / 250)}.${nextHost % 250}`, jar: new Map<string, string>() };
}

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.set(k, v);
  return data;
};

const outcome = (p: Promise<unknown>) =>
  p.then(
    (r) => r,
    (e: unknown) => (e instanceof Error && e.message.startsWith('REDIRECT:') ? e.message : Promise.reject(e)),
  );

async function signIn(from: ReturnType<typeof newBrowser>, email: string, password: string) {
  browser.current = from;
  return outcome(loginAction({ ok: false }, form({ email, password })));
}

async function makeUser(label: string) {
  const user = await prisma.user.create({
    data: { email: `${label}-${run}-${randomUUID().slice(0, 6)}@example.com`, name: label, passwordHash: hash, emailVerifiedAt: new Date() },
  });
  await prisma.orgMember.create({ data: { orgId, userId: user.id, role: 'ADMIN' } });
  return user;
}

/** Start in a fresh minute when the current one is nearly over, so per-minute buckets do not roll over mid-test. */
async function freshMinute() {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 15_000) await new Promise((r) => setTimeout(r, left + 50));
}

describe.skipIf(!TEST_DATABASE_URL)('sign-in when strangers send wrong passwords for the address, against Postgres', () => {
  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `sign-in-sources ${run}`, slug: `sign-in-sources-${run}` } });
    orgId = org.id;
    hash = await hashPassword(PASSWORD);
  });
  beforeEach(async () => {
    await freshMinute();
  }, 20_000);
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('the cap of wrong passwords from one client locks that client out, not the owner signing in from another', async () => {
    const { LOCKOUT_MAX_ATTEMPTS } = getEnv();
    const owner = await makeUser('one-stranger');
    const stranger = newBrowser();
    for (let i = 0; i < LOCKOUT_MAX_ATTEMPTS; i++) {
      expect(await signIn(stranger, owner.email, `wrong-guess-${i}-xyz`)).toEqual({ ok: false, error: 'Email or password is incorrect.' });
    }
    // The stranger's client is out, even with the right password.
    expect(await signIn(stranger, owner.email, PASSWORD)).not.toBe(SIGNED_IN);
    // The owner, from a browser that has never signed in here, is not.
    expect(await signIn(newBrowser(), owner.email, PASSWORD)).toBe(SIGNED_IN);
    const events = await prisma.userSecurityAuditEvent.findMany({ where: { userId: owner.id, type: 'lockout_triggered' } });
    expect(events.map((e) => (e.data as { scope?: string } | null)?.scope)).toEqual(['source']);
  });

  it('of a concurrent burst from one source, exactly the cap get a check, on the source and on the account', async () => {
    const { LOCKOUT_MAX_ATTEMPTS } = getEnv();
    const owner = await makeUser('source-burst');
    const results = await Promise.all(
      Array.from({ length: 3 * LOCKOUT_MAX_ATTEMPTS }, () => reserveLoginAttempt(owner.id, { kind: 'client', key: 'ip:192.0.2.77' })),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(LOCKOUT_MAX_ATTEMPTS);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: owner.id } })).failedAttempts).toBe(LOCKOUT_MAX_ATTEMPTS);
    const counted = await prisma.rateLimit.findMany({ where: { key: `${owner.id}|ip:192.0.2.77`, action: 'login_source' } });
    // Refused attempts were taken back off: only the ones that got a check stay counted.
    expect(counted.reduce((n, r) => n + r.count, 0)).toBe(LOCKOUT_MAX_ATTEMPTS);
  });

  it('one client cannot reach the account-wide lock by sending its cap at the end of one bucket and again at the start of the next', async () => {
    const { LOCKOUT_MAX_ATTEMPTS, LOCKOUT_WINDOW_MINUTES } = getEnv();
    const owner = await makeUser('bucket-edge');
    const stranger = newBrowser();
    // As if the stranger had sent the cap just before this bucket began: counted on the account and in the previous bucket.
    const length = Math.min(LOCKOUT_WINDOW_MINUTES, 30) * 60_000;
    const previous = new Date(Math.floor(Date.now() / length) * length - length);
    await prisma.rateLimit.create({
      data: { key: `${owner.id}|ip:${stranger.ip}`, action: 'login_source', bucket: previous, count: LOCKOUT_MAX_ATTEMPTS },
    });
    await prisma.$executeRaw`
      UPDATE "user" SET "failedAttempts" = ${LOCKOUT_MAX_ATTEMPTS}::int,
        "firstFailedAttemptAt" = (now() AT TIME ZONE 'UTC')::timestamp(3) - interval '1 minute'
      WHERE id = ${owner.id}`;
    for (let i = 0; i < LOCKOUT_MAX_ATTEMPTS; i++) await signIn(stranger, owner.email, `wrong-guess-${i}-xyz`);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: owner.id } });
    expect(row.failedAttempts).toBe(LOCKOUT_MAX_ATTEMPTS);
    expect(row.lockedUntil).toBeNull();
    expect(await signIn(newBrowser(), owner.email, PASSWORD)).toBe(SIGNED_IN);
  });

  it('one client sending its per-minute maximum for an address leaves another client in that minute checked against its password', async () => {
    const { RL_LOGIN_PER_MIN } = getEnv();
    const owner = await makeUser('one-client-flood');
    const flooder = newBrowser();
    for (let i = 0; i < RL_LOGIN_PER_MIN; i++) await signIn(flooder, owner.email, `wrong-guess-${i}-xyz`);
    // The flooder's next request in the minute is refused by the per-client limit.
    expect(await signIn(flooder, owner.email, PASSWORD)).toEqual({ ok: false, error: 'Too many attempts. Try again in a minute.' });
    const other = newBrowser();
    expect(await signIn(other, owner.email, 'not-the-password-123')).toEqual({ ok: false, error: 'Email or password is incorrect.' });
    expect(await signIn(other, owner.email, PASSWORD)).toBe(SIGNED_IN);
  });

  it('strangers from many clients lock the account, but not out of the owner\'s own browser, and a reset gets a new browser past it', async () => {
    const { max } = accountLockout(getEnv());
    const owner = await makeUser('many-strangers');
    // The owner has signed in from their own browser before.
    const ownBrowser = newBrowser();
    expect(await signIn(ownBrowser, owner.email, PASSWORD)).toBe(SIGNED_IN);

    // Strangers from enough clients spend the account-wide lock (the per-account
    // request limit spreads that over a few minutes; its count is what matters here).
    const strangers = async () => {
      for (let i = 0; i < max; i++) expect(await reserveAccountAttempt(owner.id)).toMatchObject({ allowed: true });
    };
    await strangers();
    const locked = await prisma.user.findUniqueOrThrow({ where: { id: owner.id } });
    expect(locked.lockedUntil).not.toBeNull();
    expect(locked.failedAttempts).toBe(max);

    // A browser the owner has never used is held to the account-wide lock...
    const newOne = newBrowser();
    expect(await signIn(newOne, owner.email, PASSWORD)).not.toBe(SIGNED_IN);
    // ...but the owner's own browser signs in, and leaves the strangers' count standing.
    expect(await signIn(ownBrowser, owner.email, PASSWORD)).toBe(SIGNED_IN);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: owner.id } })).lockedUntil).toEqual(locked.lockedUntil);

    // From the new browser, the owner resets the password through the mail (a step only the owner can complete)...
    const minted = await mintToken({ userId: owner.id, purpose: 'password_reset', ttlSeconds: 3_600 });
    await prisma.passwordResetToken.create({ data: { userId: owner.id, tokenHash: minted.tokenHash, expiresAt: minted.expiresAt } });
    browser.current = newOne;
    const NEW_PASSWORD = 'Granite-Lantern-Orchard-58';
    expect(await completeResetAction({ ok: false }, form({ token: minted.token, password: NEW_PASSWORD }))).toMatchObject({ ok: true });
    // ...the strangers lock the account again at once...
    await strangers();
    expect((await prisma.user.findUniqueOrThrow({ where: { id: owner.id } })).lockedUntil).not.toBeNull();
    // ...and the browser that completed the reset still signs in.
    expect(await signIn(newOne, owner.email, NEW_PASSWORD)).toBe(SIGNED_IN);
    // The old browser's mark was made under the old password and is void: it is a stranger now.
    expect(await signIn(ownBrowser, owner.email, NEW_PASSWORD)).not.toBe(SIGNED_IN);
  });

  it('a browser marked as the owner\'s gets no more than the cap of checks of its own, and none on the account-wide count', async () => {
    const { LOCKOUT_MAX_ATTEMPTS } = getEnv();
    const owner = await makeUser('stolen-mark');
    const shared = newBrowser();
    expect(await signIn(shared, owner.email, PASSWORD)).toBe(SIGNED_IN);
    // Someone else at the same browser, guessing.
    for (let i = 0; i < LOCKOUT_MAX_ATTEMPTS; i++) await signIn(shared, owner.email, `wrong-guess-${i}-xyz`);
    expect(await signIn(shared, owner.email, PASSWORD)).not.toBe(SIGNED_IN);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: owner.id } });
    expect(row.failedAttempts).toBe(0);
    expect(row.lockedUntil).toBeNull();
    // Any other browser of the owner's is unaffected.
    expect(await signIn(newBrowser(), owner.email, PASSWORD)).toBe(SIGNED_IN);
  });

  it('a forged or another account\'s mark is no mark: that browser is counted as a client', async () => {
    const owner = await makeUser('forged-mark');
    const other = await makeUser('forged-other');
    const b = newBrowser();
    expect(await signIn(b, other.email, PASSWORD)).toBe(SIGNED_IN);
    const otherMark = b.jar.get('docuridge_trusted_browser')!;
    const [id, , mac] = otherMark.split('.');
    b.jar.set('docuridge_trusted_browser', `${id}.${owner.id}.${mac}`);
    await signIn(b, owner.email, 'wrong-guess-xyz-1');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: owner.id } })).failedAttempts).toBe(1);
  });
});
