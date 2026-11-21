import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NextRequest } from 'next/server';

/** The sender's sealed download: streamed through the read limits and recorded; HEAD does neither. */

const sealedDir = mkdtempSync(join(tmpdir(), 'docuridge-sealed-download-'));
const state = vi.hoisted(() => ({
  env: null as Record<string, unknown> | null,
  audit: [] as unknown[],
  limited: [] as Array<[string, string]>,
  auditError: null as Error | null,
}));
vi.mock('@/lib/prisma', () => ({ prisma: { envelope: { findFirst: async () => state.env } } }));
vi.mock('@/lib/env', () => ({ getEnv: () => ({ SEALED_DIR: sealedDir, UPLOADS_DIR: sealedDir }) }));
vi.mock('@/lib/auth/session', () => ({
  getSession: async () => ({ user: { id: 'u1' }, orgId: 'orgr', role: 'ADMIN' }),
}));
vi.mock('@/lib/request-origin', () => ({ redirectTo: () => new Response(null, { status: 307 }) }));
vi.mock('@/lib/ratelimit', () => ({
  checkRateLimit: async (key: string, action: string) => {
    state.limited.push([key, action]);
    return { allowed: true, count: 1, limit: 0, retryAfterSeconds: 60 };
  },
}));
/** Work the audit record does before it returns (a wait on the chain's lock, say), run inside the mock. */
const slowAudit = vi.hoisted(() => ({ run: null as null | (() => Promise<void>) }));
/** The event types the audit chain knows; a test adds the not-served type to see it recorded. */
const eventTypes = vi.hoisted(() => ({ list: ['envelope.downloaded'] as string[] }));
vi.mock('@/lib/audit/envelope', () => ({
  get ENVELOPE_EVENT_TYPES() {
    return eventTypes.list;
  },
  recordEnvelopeEvent: async (e: unknown) => {
    if (slowAudit.run) await slowAudit.run();
    if (state.auditError) throw state.auditError;
    state.audit.push(e);
  },
}));
vi.mock('@/lib/logger', () => ({ childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

const { GET, HEAD } = await import('./route');
const { documentReadsInFlight } = await import('@/lib/documents/read-gate');
const { EnvelopeChainFullError } = await import('@/lib/audit/chain-budget');

const sealed = randomBytes(200_000);
writeFileSync(join(sealedDir, 'e1.pdf'), sealed);
const params = { params: Promise.resolve({ id: 'e1' }) };
const request = (method = 'GET') => new NextRequest('http://localhost/dashboard/envelopes/e1/sealed', { method });

beforeEach(() => {
  state.env = { id: 'e1', orgId: 'orgr', createdById: 'u1', title: 'Lease 2026', sealed: { documentFile: { storagePath: 'e1.pdf' } } };
  state.audit.length = 0;
  state.limited.length = 0;
  state.auditError = null;
});
afterEach(() => expect(documentReadsInFlight()).toEqual({ active: 0, waiting: 0 }));
afterAll(() => rmSync(sealedDir, { recursive: true, force: true }));

describe('GET /dashboard/envelopes/[id]/sealed', () => {
  it('streams the sealed file, counted per user, and records the download', async () => {
    const res = await GET(request(), params);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe(String(sealed.byteLength));
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="Lease_2026.signed.pdf"');
    expect(Buffer.from(await res.arrayBuffer()).equals(sealed)).toBe(true);
    expect(state.limited).toEqual([['doc:user:u1', 'document_read']]);
    expect(state.audit).toEqual([expect.objectContaining({ envelopeId: 'e1', type: 'envelope.downloaded' })]);
  });

  it('HEAD answers with the headers alone: no file opened, no slot, nothing counted, no download recorded', async () => {
    const responses = await Promise.all(Array.from({ length: 40 }, () => HEAD(request('HEAD'), params)));
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.headers.get('content-disposition')).toBe('attachment; filename="Lease_2026.signed.pdf"');
      expect(res.body).toBeNull();
    }
    expect(documentReadsInFlight()).toEqual({ active: 0, waiting: 0 });
    expect(state.limited).toEqual([]);
    expect(state.audit).toEqual([]);
    // GET handed a HEAD request does the same.
    expect((await GET(request('HEAD'), params)).body).toBeNull();
    expect(state.audit).toEqual([]);
  });

  it('HEAD and GET answer 404 alike for an envelope with no sealed file', async () => {
    state.env = null;
    expect((await GET(request(), params)).status).toBe(404);
    expect((await HEAD(request('HEAD'), params)).status).toBe(404);
  });

  it('answers 409, serving nothing and keeping no read slot, when the chain cannot record the download', async () => {
    state.auditError = new EnvelopeChainFullError('e1', 'This download cannot be recorded and is not served.');
    const res = await GET(request(), params);
    expect(res.status).toBe(409);
    expect(await res.text()).toBe('This download cannot be recorded and is not served.');
  });

  it('still fails on any other error from the chain, and HEAD records nothing so is not affected', async () => {
    state.auditError = new Error('audit chain unavailable');
    await expect(GET(request(), params)).rejects.toThrow('audit chain unavailable');
    expect((await HEAD(request('HEAD'), params)).status).toBe(200);
  });

  it.each([0, 6_000, 20_000])(
    'holds no read slot and no open file while the download is recorded: %d ms of audit work, then the whole file',
    async (auditMs) => {
      const download = () => GET(request(), params);
      // setTimeout only: the file reads behind the response stay real.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const during: Array<{ active: number; waiting: number }> = [];
      slowAudit.run = async () => {
        during.push(documentReadsInFlight());
        // Every timer due in that time fires, a first-read timer on an open body among them.
        await vi.advanceTimersByTimeAsync(auditMs);
        during.push(documentReadsInFlight());
      };
      try {
        const res = await download();
        expect(res.status).toBe(200);
        expect(during).toEqual([{ active: 0, waiting: 0 }, { active: 0, waiting: 0 }]);
        // Recorded, and delivered whole: 5.2 s of this work used to end it with nothing sent.
        expect((await res.arrayBuffer()).byteLength).toBe(sealed.byteLength);
        expect(state.audit).toHaveLength(1);
      } finally {
        slowAudit.run = null;
        vi.useRealTimers();
      }
    },
  );

  it('answers 410, recording nothing, for a sealed file that is gone', async () => {
    state.env = { ...state.env!, sealed: { documentFile: { storagePath: 'missing.pdf' } } };
    const res = await GET(request(), params);
    expect(res.status).toBe(410);
    expect(await res.text()).toBe('This file is no longer available.');
    expect(state.audit).toEqual([]);
    expect(state.limited).toHaveLength(1);
  });
});
