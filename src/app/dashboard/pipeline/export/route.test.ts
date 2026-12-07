import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  session: { user: { id: 'u1' }, orgId: 'org1', role: 'SENDER' } as { user: { id: string }; orgId: string; role: string },
  allowed: true,
  findMany: vi.fn(),
  rateKeys: [] as Array<[string, string]>,
}));

vi.mock('@/lib/auth/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/env', () => ({ getBasePath: () => '' }));
vi.mock('@/lib/ratelimit', () => ({
  checkRateLimit: async (key: string, action: string) => {
    mocks.rateKeys.push([key, action]);
    return { allowed: mocks.allowed, count: 1, limit: 6, retryAfterSeconds: 42 };
  },
}));
vi.mock('@/lib/prisma', () => ({ prisma: { envelope: { findMany: mocks.findMany } } }));

import { GET } from './route';

const req = () => new NextRequest('http://localhost/dashboard/pipeline/export?status=ALL');

function as(userId: string, orgId = 'org1') {
  mocks.session = { user: { id: userId }, orgId, role: 'SENDER' };
}

beforeEach(() => {
  mocks.allowed = true;
  mocks.rateKeys = [];
  mocks.findMany.mockReset();
  mocks.findMany.mockResolvedValue([]);
  as('u1');
});

describe('pipeline export route', () => {
  it('is throttled per user: past the limit it answers 429 and reads nothing', async () => {
    mocks.allowed = false;
    const res = await GET(req());
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('42');
    expect(await res.text()).toBe('Too many exports in a short time. Wait a minute, then try again.');
    expect(mocks.rateKeys).toEqual([['pipeline-export:org1:u1', 'pipeline_export']]);
    expect(mocks.findMany).not.toHaveBeenCalled();
  });

  it('streams the CSV, and frees the user for the next export once it has been read', async () => {
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(await res.text()).toMatch(/^"Title","Status",/);
    const next = await GET(req());
    expect(next.status).toBe(200);
    await next.text();
  });

  it('refuses a second export from the same user while the first is still being downloaded', async () => {
    const first = await GET(req());
    expect(first.status).toBe(200);
    const second = await GET(req());
    expect(second.status).toBe(429);
    expect(await second.text()).toBe('An export is already running for you or your organisation. Try again when it has finished.');
    await first.body!.cancel();
    const third = await GET(req());
    expect(third.status).toBe(200);
    await third.text();
  });

  it('lets two users of one organisation export at once, not a third; other organisations are not held up', async () => {
    as('a');
    const a = await GET(req());
    as('b');
    const b = await GET(req());
    as('c');
    const c = await GET(req());
    as('d', 'org2');
    const d = await GET(req());
    expect([a.status, b.status, c.status, d.status]).toEqual([200, 200, 429, 200]);
    await Promise.all([a.text(), b.text(), d.text()]);
    as('c');
    const again = await GET(req());
    expect(again.status).toBe(200);
    await again.text();
  });
});
