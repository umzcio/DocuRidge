import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Sessions and a password reset against Postgres, with real Argon2: a
 * sign-in that verified the old password while a reset completed yields no
 * usable session; the reset's password write and its revocation of every
 * session commit together or not at all; and a session made under a
 * password that has since been replaced is not accepted, revoked or not
 * (including one that existed before the `credentialTag` column did).
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/auth/reset-sessions.integration.test.ts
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

const jar = vi.hoisted(() => ({
  cookies: new Map<string, string>(),
  ip: { current: '203.0.113.10' },
  /** Fail the next security-event write (a failure after the reset's password write). */
  failSecurityEvent: { current: false },
}));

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

vi.mock('../audit/user-security', async (importOriginal) => {
  const real = await importOriginal<typeof import('../audit/user-security')>();
  return {
    ...real,
    recordUserSecurityEvent: async (...args: Parameters<typeof real.recordUserSecurityEvent>) => {
      if (jar.failSecurityEvent.current) {
        jar.failSecurityEvent.current = false;
        throw new Error('injected after the password write');
      }
      return real.recordUserSecurityEvent(...args);
    },
  };
});

import argon2 from 'argon2';
import { prisma } from '../prisma';
import { hashPassword } from './argon';
import { credentialTag, getSession, SESSION_COOKIE_NAME } from './session';
import { mintToken } from './tokens';
import { loginAction } from '@/app/(auth)/login/actions';
import { completeResetAction } from '@/app/(auth)/reset/[token]/actions';

const run = randomUUID().slice(0, 8);
const OLD_PASSWORD = 'Copper-Kettle-Meadow-31';
const NEW_PASSWORD = 'Granite-Lantern-Orbit-77';
let orgId = '';
let oldHash = '';

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.set(k, v);
  return data;
};

async function makeUser(label: string) {
  const user = await prisma.user.create({
    data: {
      email: `${label}-${run}-${randomUUID().slice(0, 6)}@example.com`,
      name: label,
      passwordHash: oldHash,
      emailVerifiedAt: new Date(),
    },
  });
  await prisma.orgMember.create({ data: { orgId, userId: user.id, role: 'ADMIN' } });
  return user;
}

const outcome = (p: Promise<unknown>) =>
  p.then(
    (r) => r,
    (e: unknown) => (e instanceof Error && e.message.startsWith('REDIRECT:') ? e.message : Promise.reject(e)),
  );

const signIn = (email: string, password: string) => outcome(loginAction({ ok: false }, form({ email, password })));

describe.skipIf(!TEST_DATABASE_URL)('sessions and a password reset, against Postgres', () => {
  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `reset-sessions ${run}`, slug: `reset-sessions-${run}` } });
    orgId = org.id;
    oldHash = await hashPassword(OLD_PASSWORD);
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });
  beforeEach(() => {
    jar.cookies.clear();
    vi.restoreAllMocks();
  });

  async function resetLink(userId: string) {
    const minted = await mintToken({ userId, purpose: 'password_reset', ttlSeconds: 3_600 });
    await prisma.passwordResetToken.create({ data: { userId, tokenHash: minted.tokenHash, expiresAt: minted.expiresAt } });
    return minted.token;
  }
  const reset = (token: string) => completeResetAction({ ok: false }, form({ token, password: NEW_PASSWORD }));

  it('gives no usable session to a sign-in that verified the old password while a reset completed', async () => {
    const victim = await makeUser('raced');
    const token = await resetLink(victim.id);
    const realVerify = argon2.verify.bind(argon2);
    let resetDone!: Promise<unknown>;
    // The sign-in has read the old hash and is checking it when the reset completes.
    vi.spyOn(argon2, 'verify').mockImplementationOnce(async (hash, plain, options) => {
      resetDone = reset(token);
      expect(await resetDone).toEqual({ ok: true, message: 'Password updated.' });
      return realVerify(hash, plain, options);
    });

    const answer = await signIn(victim.email, OLD_PASSWORD);
    expect(answer).toEqual({ ok: false, error: 'Email or password is incorrect.' });
    // Whatever the sign-in wrote, nothing it holds is a session.
    expect(await getSession()).toBeNull();
    const live = await prisma.session.findMany({ where: { userId: victim.id, revokedAt: null } });
    for (const s of live) {
      jar.cookies.set(SESSION_COOKIE_NAME, s.id);
      expect(await getSession()).toBeNull();
    }
    // The new password signs in.
    jar.cookies.clear();
    expect(await signIn(victim.email, NEW_PASSWORD)).toBe('REDIRECT:/dashboard');
    expect((await getSession())?.user.id).toBe(victim.id);
  });

  it('leaves no earlier session valid when the reset fails after writing the password', async () => {
    const victim = await makeUser('failing');
    expect(await signIn(victim.email, OLD_PASSWORD)).toBe('REDIRECT:/dashboard');
    const earlier = jar.cookies.get(SESSION_COOKIE_NAME)!;
    expect((await getSession())?.user.id).toBe(victim.id);

    const token = await resetLink(victim.id);
    jar.failSecurityEvent.current = true;
    await expect(reset(token)).rejects.toThrow('injected after the password write');

    const row = await prisma.user.findUniqueOrThrow({ where: { id: victim.id } });
    expect(row.passwordHash).not.toBe(oldHash);
    jar.cookies.set(SESSION_COOKIE_NAME, earlier);
    expect(await getSession()).toBeNull();
    expect((await prisma.session.findUniqueOrThrow({ where: { id: earlier } })).revokedAt).not.toBeNull();
  });

  it('never leaves the password changed with the earlier sessions standing when the revocation itself fails', async () => {
    const victim = await makeUser('revoke-fails');
    expect(await signIn(victim.email, OLD_PASSWORD)).toBe('REDIRECT:/dashboard');
    const earlier = jar.cookies.get(SESSION_COOKIE_NAME)!;
    const token = await resetLink(victim.id);
    // The database refuses to revoke this account's sessions.
    const fn = `fail_revoke_${run.replace(/-/g, '')}`;
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."userId" = '${victim.id}' AND NEW."revokedAt" IS NOT NULL THEN RAISE EXCEPTION 'injected revocation failure'; END IF;
        RETURN NEW;
      END $$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER ${fn} BEFORE UPDATE ON "session" FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    try {
      await expect(reset(token)).rejects.toThrow();
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER ${fn} ON "session"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION ${fn}()`);
    }
    // All or nothing: the old password still stands, so does its session, and the link can be used again.
    expect((await prisma.user.findUniqueOrThrow({ where: { id: victim.id } })).passwordHash).toBe(oldHash);
    jar.cookies.set(SESSION_COOKIE_NAME, earlier);
    expect((await getSession())?.user.id).toBe(victim.id);
    expect(await reset(token)).toEqual({ ok: true, message: 'Password updated.' });
    expect(await getSession()).toBeNull();
  });

  it('keeps sessions that existed before the migration, tied to the password as it was, and refuses untagged ones', async () => {
    const victim = await makeUser('legacy');
    expect(await signIn(victim.email, OLD_PASSWORD)).toBe('REDIRECT:/dashboard');
    const sessionId = jar.cookies.get(SESSION_COOKIE_NAME)!;
    // The tag the app writes is the one the migration computes.
    const app = (await prisma.session.findUniqueOrThrow({ where: { id: sessionId } })).credentialTag;
    expect(app).toBe(credentialTag(oldHash));

    // As an older release left it: no tag. Not accepted as it is.
    await prisma.session.update({ where: { id: sessionId }, data: { credentialTag: null } });
    expect(await getSession()).toBeNull();
    // The migration's backfill (run as deploy runs it, and again: it is idempotent) restores it.
    const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20261202000000_session_credential_tag/migration.sql'), 'utf8');
    for (let i = 0; i < 2; i++) {
      for (const statement of sql.replace(/^--.*$/gm, '').split(';').map((x) => x.trim()).filter(Boolean)) {
        await prisma.$executeRawUnsafe(statement);
      }
    }
    expect((await prisma.session.findUniqueOrThrow({ where: { id: sessionId } })).credentialTag).toBe(app);
    expect((await getSession())?.user.id).toBe(victim.id);
    // And it ends with the next password change.
    await prisma.user.update({ where: { id: victim.id }, data: { passwordHash: await hashPassword(NEW_PASSWORD) } });
    expect(await getSession()).toBeNull();
  });

  it('does not accept a session made under a password that has since been replaced, even unrevoked', async () => {
    const victim = await makeUser('replaced');
    expect(await signIn(victim.email, OLD_PASSWORD)).toBe('REDIRECT:/dashboard');
    expect((await getSession())?.user.id).toBe(victim.id);
    // A password written without revoking anything (a path that forgot to).
    await prisma.user.update({ where: { id: victim.id }, data: { passwordHash: await hashPassword(NEW_PASSWORD) } });
    expect(await getSession()).toBeNull();
  });
});
