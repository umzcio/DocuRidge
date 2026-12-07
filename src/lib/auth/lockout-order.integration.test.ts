import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Concurrent lockout reservations for one account, against Postgres, with
 * their writes forced into the reverse of the order their transactions began
 * in. The row lock orders the writes, not the starts, so a reservation must
 * decide on a time read while it holds the row: one that decided on its
 * transaction's start time saw the anchor a later-started reservation had
 * written as "in the future", restarted the count at 1 and moved the anchor
 * back, and every reservation of the burst was allowed.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/auth/lockout-order.integration.test.ts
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

import { prisma } from '../prisma';
import { getEnv } from '../env';
import { accountLockout, giveBackAccountAttempt, reserveAccountAttempt, type AccountReservation } from './lockout';

const run = randomUUID().slice(0, 8);

async function makeUser(label: string) {
  return prisma.user.create({
    data: { email: `${label}-${run}-${randomUUID().slice(0, 6)}@example.com`, name: label, emailVerifiedAt: new Date() },
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Gate {
  /** Resolves once the reservation's transaction has begun (its start time is fixed). */
  begun: Promise<void>;
  /** Let the reservation go on to its row write. */
  open: () => void;
}

/**
 * Hold every interactive transaction the lockout opens just after it begins,
 * until its gate is opened, so the test decides the order of the writes.
 * Returns one gate per transaction, in the order they began.
 */
function gateTransactions(): Gate[] {
  const gates: Gate[] = [];
  const original = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
  vi.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, opts?: Record<string, unknown>) => {
    if (typeof fn !== 'function') return original(fn, opts);
    let begun!: () => void;
    let open!: () => void;
    const opened = new Promise<void>((r) => (open = r));
    gates.push({ begun: new Promise<void>((r) => (begun = r)), open });
    return original(
      async (tx: { $queryRaw: (s: TemplateStringsArray) => Promise<unknown> }) => {
        // The first statement: the transaction (and its now()) has begun.
        await tx.$queryRaw`SELECT now()`;
        begun();
        await opened;
        return (fn as (tx: unknown) => Promise<unknown>)(tx);
      },
      { ...opts, timeout: 30_000 },
    );
  }) as typeof prisma.$transaction);
  return gates;
}

const row = (id: string) =>
  prisma.user.findUniqueOrThrow({ where: { id }, select: { failedAttempts: true, firstFailedAttemptAt: true, lockedUntil: true } });

describe.skipIf(!TEST_DATABASE_URL)('lockout reservations written out of start order, against Postgres', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('allows exactly the cap, the last setting the lock, when writes run in the reverse of start order', async () => {
    const { max } = accountLockout(getEnv());
    const user = await makeUser('reverse-order');
    const gates = gateTransactions();
    const n = max + 3;

    // Begin each reservation's transaction in turn, in different milliseconds.
    const pending: Array<Promise<AccountReservation>> = [];
    for (let i = 0; i < n; i++) {
      pending.push(reserveAccountAttempt(user.id));
      while (gates.length <= i) await sleep(1);
      await gates[i]!.begun;
      await sleep(3);
    }

    // Let them write last-begun first, each finishing before the next is let go.
    const results = new Array<AccountReservation>(n);
    let previous = await row(user.id);
    for (let i = n - 1; i >= 0; i--) {
      gates[i]!.open();
      results[i] = await pending[i]!;
      const now = await row(user.id);
      // Within the open window nothing goes back: not the count, not the anchor, not a lock.
      expect(now.failedAttempts).toBeGreaterThanOrEqual(previous.failedAttempts);
      if (previous.firstFailedAttemptAt) expect(now.firstFailedAttemptAt!.getTime()).toBeGreaterThanOrEqual(previous.firstFailedAttemptAt.getTime());
      if (previous.lockedUntil) expect(now.lockedUntil).toEqual(previous.lockedUntil);
      previous = now;
    }

    // In write order: the first `max` allowed, counting 1..max, the last of them setting the lock; the rest refused.
    const inWriteOrder = [...results].reverse();
    const allowed = inWriteOrder.filter((r) => r.allowed);
    expect(allowed).toHaveLength(max);
    expect(allowed.map((r) => (r.allowed ? r.attempts : 0))).toEqual(Array.from({ length: max }, (_, i) => i + 1));
    expect(allowed.slice(0, -1).every((r) => r.allowed && r.lockedUntil === null)).toBe(true);
    expect(allowed.at(-1)!.allowed && allowed.at(-1)!.lockedUntil).toBeInstanceOf(Date);
    expect(inWriteOrder.slice(max).every((r) => !r.allowed)).toBe(true);
    // One series: every allowed reservation names the same anchor.
    expect(new Set(allowed.map((r) => (r.allowed ? r.series : '')))).toHaveProperty('size', 1);

    const after = await row(user.id);
    expect(after.failedAttempts).toBe(max);
    expect(after.lockedUntil).not.toBeNull();
  });

  it('allows exactly the cap when the whole burst begins first and then contends for the row at once', async () => {
    const { max } = accountLockout(getEnv());
    const user = await makeUser('contended');
    const gates = gateTransactions();
    const n = max + 4;
    const pending: Array<Promise<AccountReservation>> = [];
    for (let i = 0; i < n; i++) {
      pending.push(reserveAccountAttempt(user.id));
      while (gates.length <= i) await sleep(1);
      await gates[i]!.begun;
      await sleep(2);
    }
    // Last-begun first, without waiting: the row lock orders them however it does.
    for (let i = n - 1; i >= 0; i--) gates[i]!.open();
    const results = await Promise.all(pending);
    const allowed = results.filter((r) => r.allowed);
    expect(allowed).toHaveLength(max);
    expect(allowed.map((r) => (r.allowed ? r.attempts : 0)).sort((a, b) => a - b)).toEqual(Array.from({ length: max }, (_, i) => i + 1));
    expect(allowed.filter((r) => r.allowed && r.lockedUntil !== null)).toHaveLength(1);
    expect((await row(user.id)).failedAttempts).toBe(max);
  });

  it('still counts after a genuine clock regression: an anchor in the future starts a new series rather than stopping the count', async () => {
    const { max } = accountLockout(getEnv());
    const user = await makeUser('clock-back');
    // As if the clock had stood an hour ahead when the series began, and was then put right.
    await prisma.$executeRaw`
      UPDATE "user" SET "failedAttempts" = 2,
        "firstFailedAttemptAt" = (now() AT TIME ZONE 'UTC')::timestamp(3) + interval '1 hour'
      WHERE id = ${user.id}`;
    const first = await reserveAccountAttempt(user.id);
    expect(first).toMatchObject({ allowed: true, attempts: 1, lockedUntil: null });
    const after = await row(user.id);
    expect(after.firstFailedAttemptAt!.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
    for (let i = 2; i < max; i++) expect(await reserveAccountAttempt(user.id)).toMatchObject({ allowed: true, attempts: i });
    const last = await reserveAccountAttempt(user.id);
    expect(last.allowed && last.lockedUntil).toBeInstanceOf(Date);
    expect(await reserveAccountAttempt(user.id)).toEqual({ allowed: false });
  });

  it('still gives back an attempt whose turn was refused, after the burst', async () => {
    const user = await makeUser('give-back-after');
    const first = await reserveAccountAttempt(user.id);
    const second = await reserveAccountAttempt(user.id);
    if (!first.allowed || !second.allowed) throw new Error('expected attempts');
    expect(second.series).toBe(first.series);
    await giveBackAccountAttempt(user.id, second);
    expect((await row(user.id)).failedAttempts).toBe(1);
  });
});
