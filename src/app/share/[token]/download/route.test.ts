import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The share link's download: the sealed file, streamed through the read limits; HEAD takes none of them. */

const sealedDir = mkdtempSync(join(tmpdir(), 'docuridge-share-download-'));
const state = vi.hoisted(() => ({
  share: null as Record<string, unknown> | null,
  limited: [] as Array<[string, string]>,
  allowed: true,
}));
vi.mock('@/lib/prisma', () => ({ prisma: { envelopeShare: { findUnique: async () => state.share } } }));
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
const request = (method = 'GET') => new Request('http://localhost/share/tok/download', { method });
const share = (over: Record<string, unknown> = {}) => ({
  id: 's1',
  revokedAt: null,
  expiresAt: new Date(Date.now() + 60_000),
  envelope: { status: 'COMPLETED', title: 'Lease 2026', sealed: { documentFile: { storagePath: 'e1.pdf' } } },
  ...over,
});

beforeEach(() => {
  state.share = share();
  state.limited.length = 0;
  state.allowed = true;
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

  it('answers 429 past the link\'s limit', async () => {
    state.allowed = false;
    const res = await GET(request(), params);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('11');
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
  });
});
