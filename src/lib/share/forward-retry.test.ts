import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Each address of a forward has a row saying where its mail stands, and
 * mailing is claimed with one conditional update: a retry submitted twice
 * mails nobody twice, an address already reached is never mailed again, and
 * the state fits whatever the number and length of the addresses.
 * (chain-budget.integration.test.ts runs the claim against Postgres.)
 */
type MailRow = { id: string; orgId: string; envelopeId: string; type: string; toAddress: string; data: Record<string, unknown>; createdAt: Date };

const mocks = vi.hoisted(() => ({
  mails: [] as Array<{ id: string; orgId: string; envelopeId: string; type: string; toAddress: string; data: Record<string, unknown>; createdAt: Date }>,
  share: null as null | Record<string, unknown>,
  shareWhere: null as null | Record<string, unknown>,
  failures: 0,
}));

function matches(row: MailRow, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === 'AND') return (want as Array<Record<string, unknown>>).every((w) => matches(row, w));
    if (key === 'OR') return (want as Array<Record<string, unknown>>).some((w) => matches(row, w));
    if (key === 'data') {
      const cond = want as { path: string[]; equals?: unknown; lt?: number };
      const value = row.data[cond.path[0]!];
      return 'lt' in cond ? typeof value === 'number' && value < cond.lt! : value === cond.equals;
    }
    if (want && typeof want === 'object' && 'in' in want) return (want as { in: unknown[] }).in.includes(row[key as keyof MailRow]);
    return row[key as keyof MailRow] === want;
  });
}

vi.mock('../prisma', () => ({
  prisma: {
    envelopeShare: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        mocks.shareWhere = where;
        return mocks.share;
      },
    },
    auditEvent: { count: async () => mocks.failures },
    emailEvent: {
      createMany: async ({ data }: { data: Array<Omit<MailRow, 'id' | 'createdAt'>> }) => {
        for (const row of data) mocks.mails.push({ ...row, id: `mail${mocks.mails.length}`, createdAt: new Date(mocks.mails.length) });
        return { count: data.length };
      },
      // One statement in Postgres: here, one synchronous pass.
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Partial<MailRow> }) => {
        const hit = mocks.mails.filter((row) => matches(row, where));
        for (const row of hit) Object.assign(row, data);
        return { count: hit.length };
      },
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        mocks.mails.filter((row) => matches(row, where)).map(({ id, toAddress }) => ({ id, toAddress })),
      count: async ({ where }: { where: Record<string, unknown> }) => mocks.mails.filter((row) => matches(row, where)).length,
    },
  },
}));
vi.mock('../env', () => ({ getEnv: () => ({}) }));

import { prisma } from '../prisma';
import {
  FORWARD_CLAIM_STALE_MS,
  claimForwardMails,
  forwardOutcome,
  queueForwardMails,
  retryableForward,
  settleForwardMail,
} from './forward-retry';
import { FORWARD_RETRIES, FORWARD_RETRY_WINDOW_MS } from '../audit/chain-budget';

const now = new Date('2026-01-05T09:00:00.000Z');
const addresses = ['finance@example.com', 'hr@example.com', 'legal@example.com'];
const queue = (shareId = 's1', to: readonly string[] = addresses) =>
  queueForwardMails(prisma as never, { orgId: 'org1', envelopeId: 'env1', shareId, addresses: to });
const claim = (shareId = 's1', at = now) => claimForwardMails({ envelopeId: 'env1', shareId, now: at });
const to = (rows: Array<{ toAddress: string }>) => rows.map((r) => r.toAddress);
const states = () => Object.fromEntries(mocks.mails.map((m) => [m.toAddress, m.type]));

beforeEach(() => {
  mocks.mails.length = 0;
  mocks.share = { id: 's1', token: 'tok', expiresAt: new Date('2026-02-05T09:00:00.000Z'), note: null };
  mocks.failures = 0;
});

describe('claiming a forward\'s mails', () => {
  it('claims every address of a new share once', async () => {
    await queue();
    expect(to(await claim())).toEqual(addresses);
    expect(Object.values(states())).toEqual(['forward.sending', 'forward.sending', 'forward.sending']);
  });

  it('SECURITY: a second request at the same moment claims nothing, so nobody is mailed twice', async () => {
    await queue();
    const [first, second] = await Promise.all([claim(), claim()]);
    expect([...to(first), ...to(second)].sort()).toEqual([...addresses].sort());
    expect(to(second)).toEqual([]);
    // And once the first has settled, there is still nothing for a repeat of the same click.
    for (const mail of first) await settleForwardMail(mail.id, true);
    expect(await claim()).toEqual([]);
  });

  it('SECURITY: a retry mails exactly those not yet reached, however long the list', async () => {
    const many = Array.from({ length: 25 }, (_, i) => `${'x'.repeat(240)}${i}@example.com`);
    await queue('s1', many);
    const first = await claim();
    expect(first).toHaveLength(25);
    for (const [i, mail] of first.entries()) await settleForwardMail(mail.id, i % 5 !== 0);
    const retry = await claim();
    expect(to(retry)).toEqual(many.filter((_, i) => i % 5 === 0));
    for (const mail of retry) await settleForwardMail(mail.id, true);
    expect(await claim()).toEqual([]);
    expect(new Set(Object.values(states()))).toEqual(new Set(['forward.delivered']));
  });

  it('keeps shares apart, and envelopes', async () => {
    await queue('s1');
    await queue('s2', ['other@example.com']);
    expect(to(await claim('s2'))).toEqual(['other@example.com']);
    expect(await claimForwardMails({ envelopeId: 'another-envelope', shareId: 's1', now })).toEqual([]);
    expect(to(await claim('s1'))).toEqual(addresses);
  });

  it('takes over a claim whose request never finished, after FORWARD_CLAIM_STALE_MS and not before', async () => {
    await queue();
    await claim();
    expect(await claim('s1', new Date(now.getTime() + FORWARD_CLAIM_STALE_MS - 1000))).toEqual([]);
    expect(to(await claim('s1', new Date(now.getTime() + FORWARD_CLAIM_STALE_MS + 1000)))).toEqual(addresses);
  });

  it('lets only the holder of a claim settle it', async () => {
    await queue();
    const [mail] = await claim();
    await settleForwardMail(mail!.id, true);
    // A late, second settlement (the request that was taken over) changes nothing.
    await settleForwardMail(mail!.id, false);
    expect(states()['finance@example.com']).toBe('forward.delivered');
  });
});

describe('retryableForward', () => {
  const ask = () => retryableForward({ envelopeId: 'env1', userId: 'u1', addresses, now });

  it('looks for a recent, live share of the same addresses by the same user', async () => {
    await ask();
    expect(mocks.shareWhere).toEqual({
      envelopeId: 'env1', createdById: 'u1', recipientEmails: 'finance@example.com, hr@example.com, legal@example.com',
      revokedAt: null, expiresAt: { gt: now }, createdAt: { gt: new Date(now.getTime() - FORWARD_RETRY_WINDOW_MS) },
    });
  });

  it('is a new forward when there is no such share, when everyone was reached, or for a share from before the rows existed', async () => {
    await expect(ask()).resolves.toBeNull(); // no rows at all
    await queue();
    for (const mail of await claim()) await settleForwardMail(mail.id, true);
    await expect(ask()).resolves.toBeNull();
    mocks.share = null;
    await expect(ask()).resolves.toBeNull();
  });

  it('is a retry while someone is still to be reached', async () => {
    await queue();
    const claimed = await claim();
    await settleForwardMail(claimed[0]!.id, true);
    await settleForwardMail(claimed[1]!.id, false);
    await settleForwardMail(claimed[2]!.id, true);
    await expect(ask()).resolves.toEqual({ shareId: 's1', token: 'tok', expiresAt: new Date('2026-02-05T09:00:00.000Z'), note: null });
    expect(to(await claim())).toEqual(['hr@example.com']);
  });

  it('SECURITY: gives a share FORWARD_RETRIES retries, then counts the same form as a new forward', async () => {
    await queue();
    for (const mail of await claim()) await settleForwardMail(mail.id, false);
    mocks.failures = FORWARD_RETRIES;
    expect(await ask()).not.toBeNull();
    // The first failure and five failed retries.
    mocks.failures = FORWARD_RETRIES + 1;
    await expect(ask()).resolves.toBeNull();
  });
});

describe('forwardOutcome', () => {
  it('records a failure, a retry that got through, and nothing for a first attempt that reached everyone', () => {
    expect(forwardOutcome({ shareId: 's1', retry: false, delivered: 1, failed: 2 })).toEqual({
      type: 'email.failed', data: { forward: true, shareId: 's1', deliveredCount: 1, failedCount: 2 },
    });
    expect(forwardOutcome({ shareId: 's1', retry: true, delivered: 0, failed: 1 })).toEqual({
      type: 'email.failed', data: { forward: true, shareId: 's1', deliveredCount: 0, failedCount: 1, retry: true },
    });
    expect(forwardOutcome({ shareId: 's1', retry: true, delivered: 1, failed: 0 })).toEqual({
      type: 'email.sent', data: { forward: true, shareId: 's1', deliveredCount: 1, failedCount: 0, retry: true },
    });
    expect(forwardOutcome({ shareId: 's1', retry: false, delivered: 3, failed: 0 })).toBeNull();
  });
});
