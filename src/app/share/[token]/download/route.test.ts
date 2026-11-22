import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The share link's download: the sealed file, streamed through the read
 * limits; HEAD takes none of them. A download that is served is counted on
 * the share row and offered to the audit chain, whether or not the page was
 * ever loaded: the route once recorded nothing, so a holder of a leaked link
 * who asked for this URL directly left the link looking unopened.
 */

const sealedDir = mkdtempSync(join(tmpdir(), 'docuridge-share-download-'));
const state = vi.hoisted(() => ({
  share: null as Record<string, unknown> | null,
  limited: [] as Array<[string, string]>,
  allowed: true,
  viewCount: 0,
  updates: [] as Array<Record<string, unknown>>,
  recorded: [] as Array<Record<string, unknown>>,
  updateFails: false,
  recordFails: false,
  /** Reads in flight while the chain was offered the download. */
  heldWhenRecorded: -1,
}));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    envelopeShare: {
      findUnique: async () => (state.share ? { ...state.share, viewCount: state.viewCount } : null),
      update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        if (state.updateFails) throw new Error('db down');
        state.updates.push({ id: args.where.id, ...args.data });
        return { viewCount: ++state.viewCount };
      },
    },
  },
}));
vi.mock('@/lib/audit/envelope', () => ({
  recordEnvelopeEvent: async (event: Record<string, unknown>) => {
    const { documentReadsInFlight: inFlight } = await import('@/lib/documents/read-gate');
    state.heldWhenRecorded = inFlight().active;
    if (state.recordFails) throw new Error('chain unavailable');
    state.recorded.push(event);
  },
}));
vi.mock('@/lib/auth/session', () => ({
  captureClientContext: (headers: Headers) => ({ ipAddress: '203.0.113.9', userAgent: headers.get('user-agent') ?? '' }),
}));
vi.mock('@/lib/env', () => ({ getEnv: () => ({ SEALED_DIR: sealedDir, UPLOADS_DIR: sealedDir }) }));
vi.mock('@/lib/ratelimit', () => ({
  checkRateLimit: async (key: string, action: string) => {
    state.limited.push([key, action]);
    return { allowed: state.allowed, count: 1, limit: 0, retryAfterSeconds: 11 };
  },
}));

const { GET, HEAD } = await import('./route');
const { documentReadsInFlight } = await import('@/lib/documents/read-gate');

const sealed = randomBytes(200_000);
writeFileSync(join(sealedDir, 'e1.pdf'), sealed);
const params = { params: Promise.resolve({ token: 'tok' }) };
const request = (method = 'GET') =>
  new Request('http://localhost/share/tok/download', { method, headers: { 'user-agent': 'curl/8.5' } });
const share = (over: Record<string, unknown> = {}) => ({
  id: 's1',
  envelopeId: 'env1',
  revokedAt: null,
  expiresAt: new Date(Date.now() + 60_000),
  envelope: { status: 'COMPLETED', title: 'Lease 2026', sealed: { documentFile: { storagePath: 'e1.pdf' } } },
  ...over,
});

beforeEach(() => {
  state.share = share();
  state.limited.length = 0;
  state.allowed = true;
  state.viewCount = 0;
  state.updates.length = 0;
  state.recorded.length = 0;
  state.updateFails = false;
  state.recordFails = false;
  state.heldWhenRecorded = -1;
});
afterEach(() => expect(documentReadsInFlight()).toEqual({ active: 0, waiting: 0 }));
afterAll(() => rmSync(sealedDir, { recursive: true, force: true }));

describe('GET /share/[token]/download', () => {
  it('streams the sealed file with its length and a filename, counted per share link', async () => {
    const res = await GET(request(), params);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe(String(sealed.byteLength));
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="Lease-2026.pdf"');
    expect(Buffer.from(await res.arrayBuffer()).equals(sealed)).toBe(true);
    expect(state.limited).toEqual([['doc:share:s1', 'document_read']]);
  });

  it('answers 429 past the link\'s limit, and records nothing of a download it refused', async () => {
    state.allowed = false;
    const res = await GET(request(), params);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('11');
    expect(state.updates).toEqual([]);
    expect(state.recorded).toEqual([]);
  });

  it('SECURITY: a download asked for directly, the page never loaded, moves the link\'s counter and is offered to the audit chain', async () => {
    const res = await GET(request(), params);
    expect(res.status).toBe(200);
    // The share row: the same counter and time a view of the page moves.
    expect(state.updates).toEqual([{ id: 's1', lastViewedAt: expect.any(Date), viewCount: { increment: 1 } }]);
    // The chain: which link, from where, with what, and the counter as this download left it.
    expect(state.recorded).toEqual([{
      envelopeId: 'env1', type: 'envelope.share_downloaded', ipAddress: '203.0.113.9', userAgent: 'curl/8.5',
      data: { shareId: 's1', viewCount: 1 },
    }]);
    // Offered once the file was open and its slot held: it is a download the server went on to send.
    expect(state.heldWhenRecorded).toBe(1);
    expect(Buffer.from(await res.arrayBuffer()).equals(sealed)).toBe(true);
  });

  it('SECURITY: every download served is counted and offered, however many: the chain, not the route, leaves repeats out', async () => {
    for (let i = 0; i < 5; i++) await (await GET(request(), params)).arrayBuffer();
    expect(state.viewCount).toBe(5);
    expect(state.recorded.map((e) => (e.data as { viewCount: number }).viewCount)).toEqual([1, 2, 3, 4, 5]);
  });

  it('serves the file all the same when the counter or the chain cannot be written (a view never depended on them either)', async () => {
    state.updateFails = true;
    state.recordFails = true;
    const res = await GET(request(), params);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(sealed)).toBe(true);
    // The counter failing does not keep the download off the chain.
    state.recordFails = false;
    await (await GET(request(), params)).arrayBuffer();
    expect(state.recorded).toEqual([expect.objectContaining({ type: 'envelope.share_downloaded', data: { shareId: 's1', viewCount: 1 } })]);
  });

  it('records nothing for a file that is gone: nothing was downloaded', async () => {
    renameSync(join(sealedDir, 'e1.pdf'), join(sealedDir, 'e1.moved'));
    try {
      expect((await GET(request(), params)).status).toBe(410);
    } finally {
      renameSync(join(sealedDir, 'e1.moved'), join(sealedDir, 'e1.pdf'));
    }
    expect(state.updates).toEqual([]);
    expect(state.recorded).toEqual([]);
  });

  it('HEAD answers with the headers alone: no file opened, no slot, nothing counted', async () => {
    // More of them than there are read slots, none read or cancelled.
    const responses = await Promise.all(Array.from({ length: 40 }, () => HEAD(request('HEAD'), params)));
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.headers.get('content-disposition')).toBe('attachment; filename="Lease-2026.pdf"');
      expect(res.body).toBeNull();
    }
    expect(documentReadsInFlight()).toEqual({ active: 0, waiting: 0 });
    expect(state.limited).toEqual([]);
    // Nothing was served, so nothing is counted or recorded.
    expect(state.updates).toEqual([]);
    expect(state.recorded).toEqual([]);
    // GET handed a HEAD request does the same.
    expect((await GET(request('HEAD'), params)).body).toBeNull();
    expect(documentReadsInFlight().active).toBe(0);
  });

  it.each([
    ['an unknown link', null, 404],
    ['a revoked link', share({ revokedAt: new Date() }), 410],
    ['an expired link', share({ expiresAt: new Date(Date.now() - 1000) }), 410],
  ])('HEAD and GET refuse %s alike', async (_what, row, status) => {
    state.share = row;
    expect((await GET(request(), params)).status).toBe(status);
    expect((await HEAD(request('HEAD'), params)).status).toBe(status);
    expect(state.updates).toEqual([]);
    expect(state.recorded).toEqual([]);
  });
});
