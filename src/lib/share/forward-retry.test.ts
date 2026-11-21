import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A forward whose mail failed can be tried again on the share it made,
 * which does not count as another forward: a fixed number of times, within
 * a short while, and only for the same addresses by the same user.
 */
const mocks = vi.hoisted(() => ({
  share: null as null | Record<string, unknown>,
  shareWhere: null as null | Record<string, unknown>,
  outcomes: [] as Array<{ type: string; data: Record<string, unknown> }>,
}));
vi.mock('../prisma', () => ({
  prisma: {
    envelopeShare: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        mocks.shareWhere = where;
        return mocks.share;
      },
    },
    auditEvent: { findMany: async () => mocks.outcomes },
  },
}));
vi.mock('../env', () => ({ getEnv: () => ({}) }));

import { forwardOutcome, retryableForward } from './forward-retry';
import { FORWARD_RETRIES, FORWARD_RETRY_WINDOW_MS, OTHER_EVENT_MAX_BYTES, EVENT_FIXED_BYTES, eventTextBytes } from '../audit/chain-budget';

const now = new Date('2026-01-05T09:00:00.000Z');
const addresses = ['finance@example.com', 'hr@example.com', 'legal@example.com'];
const ask = () => retryableForward({ envelopeId: 'env1', userId: 'u1', addresses, now });
const failed = (failedTo?: string[]) => ({ type: 'email.failed', data: { forward: true, shareId: 's1', ...(failedTo ? { failedTo } : {}) } });

beforeEach(() => {
  mocks.share = { id: 's1', token: 'tok', expiresAt: new Date('2026-02-05T09:00:00.000Z'), note: null };
  mocks.outcomes = [];
});

describe('retryableForward', () => {
  it('looks for a recent, live share of the same addresses by the same user', async () => {
    await ask();
    expect(mocks.shareWhere).toEqual({
      envelopeId: 'env1', createdById: 'u1', recipientEmails: 'finance@example.com, hr@example.com, legal@example.com',
      revokedAt: null, expiresAt: { gt: now }, createdAt: { gt: new Date(now.getTime() - FORWARD_RETRY_WINDOW_MS) },
    });
  });

  it('is a new forward when there is no such share, or its mail reached everyone', async () => {
    await expect(ask()).resolves.toBeNull(); // no outcome recorded: everyone was mailed
    mocks.share = null;
    mocks.outcomes = [failed(['hr@example.com'])];
    await expect(ask()).resolves.toBeNull();
  });

  it('retries the share for those its last attempt could not mail', async () => {
    mocks.outcomes = [failed(['hr@example.com', 'legal@example.com'])];
    await expect(ask()).resolves.toEqual({
      shareId: 's1', token: 'tok', expiresAt: new Date('2026-02-05T09:00:00.000Z'), note: null, mailTo: ['hr@example.com', 'legal@example.com'],
    });
    mocks.outcomes.push(failed(['legal@example.com']));
    expect((await ask())!.mailTo).toEqual(['legal@example.com']);
  });

  it('mails everyone again when the event could not hold the list, and never an address that is not on the form', async () => {
    mocks.outcomes = [failed()];
    expect((await ask())!.mailTo).toEqual(addresses);
    mocks.outcomes = [failed(['someone-else@example.com'])];
    expect((await ask())!.mailTo).toEqual(addresses);
  });

  it('is a new forward once a retry got through', async () => {
    mocks.outcomes = [failed(['hr@example.com']), { type: 'email.sent', data: { forward: true, shareId: 's1', retry: true } }];
    await expect(ask()).resolves.toBeNull();
  });

  it('SECURITY: gives a share FORWARD_RETRIES retries, then counts the same form as a new forward', async () => {
    mocks.outcomes = Array.from({ length: FORWARD_RETRIES }, () => failed(['hr@example.com']));
    expect(await ask()).not.toBeNull();
    mocks.outcomes.push(failed(['hr@example.com']));
    // The first failure and five failed retries.
    await expect(ask()).resolves.toBeNull();
  });
});

describe('forwardOutcome', () => {
  it('records a failure with the addresses it failed for, when they fit', () => {
    expect(forwardOutcome({ shareId: 's1', retry: false, delivered: ['a@example.com'], failed: ['b@example.com'] })).toEqual({
      type: 'email.failed', data: { forward: true, shareId: 's1', deliveredCount: 1, failedCount: 1, failedTo: ['b@example.com'] },
    });
  });

  it('records the count alone for a list too long for an event, which stays within its size', () => {
    const many = Array.from({ length: 25 }, (_, i) => `${'x'.repeat(240)}${i}@example.com`);
    const outcome = forwardOutcome({ shareId: 'c'.repeat(25), retry: true, delivered: [], failed: many })!;
    expect(outcome.data).toEqual({ forward: true, shareId: 'c'.repeat(25), deliveredCount: 0, failedCount: 25, retry: true });
    const short = forwardOutcome({ shareId: 'c'.repeat(25), retry: true, delivered: [], failed: Array.from({ length: 25 }, (_, i) => `user${i}@example.com`) })!;
    expect(short.data.failedTo).toHaveLength(25);
    expect(eventTextBytes({ data: short.data, userAgent: 'U'.repeat(512), ipAddress: '9'.repeat(64) }) + EVENT_FIXED_BYTES).toBeLessThanOrEqual(OTHER_EVENT_MAX_BYTES);
  });

  it('records a retry that reached everyone, and nothing for a first attempt that did', () => {
    expect(forwardOutcome({ shareId: 's1', retry: true, delivered: ['a@example.com'], failed: [] })).toEqual({
      type: 'email.sent', data: { forward: true, shareId: 's1', deliveredCount: 1, failedCount: 0, retry: true },
    });
    expect(forwardOutcome({ shareId: 's1', retry: false, delivered: ['a@example.com'], failed: [] })).toBeNull();
  });
});
