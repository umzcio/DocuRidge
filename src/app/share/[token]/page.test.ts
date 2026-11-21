import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The share page offers every view to the audit chain, which alone decides
 * whether it is a repeat to leave out. The page once had a gate of its own,
 * on the share row's `lastViewedAt`: that is moved by every view, so one
 * viewer coming back just inside the window each time kept every later view
 * of the link off the chain for good.
 */
const mocks = vi.hoisted(() => ({
  share: null as Record<string, unknown> | null,
  recorded: [] as Array<Record<string, unknown>>,
  updates: [] as Array<Record<string, unknown>>,
  allowed: true,
}));

vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'user-agent': 'vitest' }) }));
vi.mock('next/link', () => ({ default: function Link() { return null; } }));
vi.mock('@/lib/auth/session', () => ({
  captureClientContext: () => ({ ipAddress: '203.0.113.9', userAgent: 'vitest' }),
}));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    envelopeShare: {
      findUnique: async () => mocks.share,
      update: async ({ data }: { data: Record<string, unknown> }) => {
        mocks.updates.push(data);
        return mocks.share;
      },
    },
  },
}));
vi.mock('@/lib/audit/envelope', () => ({
  recordEnvelopeEvent: async (e: Record<string, unknown>) => {
    mocks.recorded.push(e);
  },
}));
vi.mock('@/lib/ratelimit', () => ({
  checkRateLimit: async () => ({ allowed: mocks.allowed, count: 1, limit: 30, retryAfterSeconds: 30 }),
}));

import * as React from 'react';
import SharePage from './page';

// The page relies on Next's automatic JSX runtime; vitest compiles it with the
// classic one, which expects a global React.
vi.stubGlobal('React', React);

const MINUTE = 60_000;
const view = () => SharePage({ params: Promise.resolve({ token: 'tok' }) });
function shareLastViewed(minutesAgo: number | null) {
  mocks.share = {
    id: 'share1', token: 'tok', revokedAt: null, expiresAt: new Date(Date.now() + 86_400_000), note: null,
    viewCount: 7, lastViewedAt: minutesAgo === null ? null : new Date(Date.now() - minutesAgo * MINUTE),
    envelope: { id: 'env1', title: 'Lease', completedAt: new Date(), status: 'COMPLETED', createdBy: { name: 'Sender', email: 's@example.com' } },
    createdBy: { name: 'Sender' },
  };
}

beforeEach(() => {
  mocks.recorded.length = 0;
  mocks.updates.length = 0;
  mocks.allowed = true;
});

describe('the share page and the audit chain', () => {
  it.each([null, 0, 1, 59, 60, 600])(
    'SECURITY: offers the view to the chain whenever the link was last viewed (%s minutes ago)',
    async (minutesAgo) => {
      shareLastViewed(minutesAgo);
      await view();
      expect(mocks.recorded).toEqual([{
        envelopeId: 'env1', type: 'envelope.share_viewed', ipAddress: '203.0.113.9', userAgent: 'vitest',
        data: { shareId: 'share1', viewCount: 8 },
      }]);
      // The counter the sender reads still moves with every view.
      expect(mocks.updates).toEqual([{ lastViewedAt: expect.any(Date), viewCount: { increment: 1 } }]);
    },
  );

  it('offers nothing for a link that is revoked, expired, unknown, or over its rate limit', async () => {
    shareLastViewed(null);
    mocks.allowed = false;
    await view();
    mocks.allowed = true;
    mocks.share = { ...mocks.share!, revokedAt: new Date() };
    await view();
    mocks.share = { ...mocks.share!, revokedAt: null, expiresAt: new Date(Date.now() - 1000) };
    await view();
    mocks.share = null;
    await view();
    expect(mocks.recorded).toHaveLength(0);
  });
});
