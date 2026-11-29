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
  /** A rate-limit action to refuse. */
  refuse: '',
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
    return { allowed: action !== state.refuse, count: 1, limit: 0, retryAfterSeconds: 60 };
  },
}));
/** Work the audit record does before it returns (a wait on the chain's lock, say), run inside the mock. */
const slowAudit = vi.hoisted(() => ({ run: null as null | (() => Promise<void>) }));
/**
 * The chain, as far as these routes use it. `thin`: leave a repeat out, as the
 * chain's policy does within its window (the same type, user and artifact).
 * `corrections`: as the policy's `correctedBy` does, record (not thin) a
 * download once the user's last recorded download of the artifact is
 * followed by an `envelope.download_not_served` of it. Commits run one at a
 * time, as the chain's lock has them.
 */
const chain = vi.hoisted(() => ({ thin: false, corrections: false, seen: new Set<string>(), lock: Promise.resolve() }));
vi.mock('@/lib/audit/envelope', () => {
  type Event = { type: string; actorUserId?: string; data?: Record<string, unknown> };
  // The sealed file's download carries no data; its correction names it `artifact: 'sealed'`.
  const artifactOf = (e: Event) => {
    const { reason: _reason, ...artifact } = e.data ?? {};
    return JSON.stringify(Object.keys(artifact).length ? artifact : { artifact: 'sealed' });
  };
  const withdrawn = (e: Event) => {
    const events = state.audit as Event[];
    const same = (o: Event) => o.actorUserId === e.actorUserId && artifactOf(o) === artifactOf(e);
    const last = events.findLastIndex((o) => o.type === 'envelope.downloaded' && same(o));
    return last >= 0 && events.slice(last + 1).some((o) => o.type === 'envelope.download_not_served' && same(o));
  };
  const record = async (e: Event) => {
    if (slowAudit.run) await slowAudit.run();
    if (state.auditError) throw state.auditError;
    const { reason: _reason, ...artifact } = e.data ?? {};
    const key = `${e.type}|${e.actorUserId}|${JSON.stringify(artifact)}`;
    const first = chain.corrections && e.type === 'envelope.downloaded' && withdrawn(e);
    if (chain.thin && chain.seen.has(key) && !first) return false;
    chain.seen.add(key);
    state.audit.push(e);
    return true;
  };
  return {
    commitWithEnvelopeEvents: async (
      envelopeId: string,
      fn: (tx: null, rec: (e: Parameters<typeof record>[0]) => Promise<boolean>) => Promise<unknown>,
      options?: { collect?: unknown[] },
    ) => {
      const held = chain.lock.then(() =>
        fn(null, async (e) => {
          const stored = await record(e);
          if (stored) options?.collect?.push({ type: e.type, envelopeId, orgId: 'orgr' });
          return stored;
        }),
      );
      chain.lock = held.then(
        () => undefined,
        () => undefined,
      );
      return held;
    },
    lockEnvelopeChain: async () => undefined,
    publishEnvelopeEvents: async () => undefined,
    recordEnvelopeEvent: async (e: Parameters<typeof record>[0]) => void (await record(e)),
  };
});
vi.mock('@/lib/logger', () => ({ childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

const { GET, HEAD } = await import('./route');
const { documentReadsInFlight } = await import('@/lib/documents/read-gate');
const { downloadsInFlight } = await import('@/lib/documents/serve');
const { EnvelopeChainFullError } = await import('@/lib/audit/chain-budget');

const sealed = randomBytes(200_000);
writeFileSync(join(sealedDir, 'e1.pdf'), sealed);
const params = { params: Promise.resolve({ id: 'e1' }) };
const request = (method = 'GET') => new NextRequest('http://localhost/dashboard/envelopes/e1/sealed', { method });

beforeEach(() => {
  chain.thin = false;
  chain.corrections = false;
  chain.seen.clear();
  state.env = { id: 'e1', orgId: 'orgr', createdById: 'u1', title: 'Lease 2026', sealed: { documentFile: { storagePath: 'e1.pdf' } } };
  state.audit.length = 0;
  state.limited.length = 0;
  state.refuse = '';
  state.auditError = null;
});
afterEach(() => {
  expect(documentReadsInFlight()).toEqual({ active: 0, waiting: 0 });
  expect(downloadsInFlight()).toBe(0);
});
afterAll(() => rmSync(sealedDir, { recursive: true, force: true }));

describe('GET /dashboard/envelopes/[id]/sealed', () => {
  it('streams the sealed file, counted per user, and records the download', async () => {
    const res = await GET(request(), params);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe(String(sealed.byteLength));
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="Lease_2026.signed.pdf"');
    expect(Buffer.from(await res.arrayBuffer()).equals(sealed)).toBe(true);
    // It appends to the envelope's chain, so the per-user-and-envelope limit first, then the read's own.
    expect(state.limited).toEqual([
      ['u1:e1', 'envelope_event'],
      ['doc:user:u1', 'document_read'],
    ]);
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
  });

  it('is held to the per-user-and-envelope limit on requests that append to the chain', async () => {
    state.refuse = 'envelope_event';
    const res = await GET(request(), params);
    expect(res.status).toBe(429);
    expect(state.audit).toEqual([]);
    expect(state.limited).toEqual([['u1:e1', 'envelope_event']]);
  });

  it('a download recorded and then refused as busy is followed by one event that names the sealed file, and thins like it', async () => {
    chain.thin = true;
    process.env.DOCUMENT_READ_CONCURRENCY = '1';
    process.env.DOCUMENT_READ_QUEUE_MS = '20';
    try {
      // Another user holds the only slot; this user's first download is recorded and then refused.
      const { admitDocumentRead } = await import('@/lib/documents/read-gate');
      const held = await admitDocumentRead('user:other', 'org:other');
      for (let i = 0; i < 20; i++) expect((await GET(request(), params)).status).toBe(503);
      held.release();
      expect(state.audit.map((e) => [(e as { type: string }).type, (e as { data?: unknown }).data])).toEqual([
        ['envelope.downloaded', undefined],
        // The sealed download carries no data; its follow-up names the artifact, so that the chain's
        // policy finds the earlier one (with only a reason, each was a "first" and none was thinned).
        ['envelope.download_not_served', { artifact: 'sealed', reason: 'busy' }],
      ]);
    } finally {
      delete process.env.DOCUMENT_READ_CONCURRENCY;
      delete process.env.DOCUMENT_READ_QUEUE_MS;
    }
  });

  it('a repeat let through as a repeat is not served unrecorded after the download it stood on is marked not served', async () => {
    chain.thin = true;
    chain.corrections = true;
    process.env.DOCUMENT_READ_CONCURRENCY = '1';
    process.env.DOCUMENT_READ_QUEUE_MS = '400';
    const { admitDocumentRead } = await import('@/lib/documents/read-gate');
    // Another organisation's read holds the only slot, so the refusal below is not the user's own load.
    const held = await admitDocumentRead('user:other', 'org:other');
    try {
      const first = GET(request(), params);
      await new Promise((r) => setTimeout(r, 150));
      // The second download starts while the first waits: thinned, as a repeat of the first's record.
      const second = GET(request(), params);
      await new Promise((r) => setTimeout(r, 20));
      expect(state.audit.map((e) => (e as { type: string }).type)).toEqual(['envelope.downloaded']);
      // The first's wait runs out (the gate busy with others: not ownLoad) and it is marked not served...
      expect((await first).status).toBe(503);
      expect(state.audit.map((e) => (e as { type: string }).type)).toEqual(['envelope.downloaded', 'envelope.download_not_served']);
      // ...before the second has its slot, which it gets now.
      held.release();
      const res = await second;
      expect(res.status).toBe(200);
      expect(Buffer.from(await res.arrayBuffer()).equals(sealed)).toBe(true);
      // Delivered, and on a record of its own: the chain does not end "not served".
      expect(state.audit.map((e) => [(e as { type: string }).type, (e as { data?: unknown }).data])).toEqual([
        ['envelope.downloaded', undefined],
        ['envelope.download_not_served', { artifact: 'sealed', reason: 'busy' }],
        ['envelope.downloaded', undefined],
      ]);
    } finally {
      held.release();
      delete process.env.DOCUMENT_READ_CONCURRENCY;
      delete process.env.DOCUMENT_READ_QUEUE_MS;
    }
  });

  it('a repeat within the window is still served on the earlier record, recording nothing more', async () => {
    chain.thin = true;
    chain.corrections = true;
    for (let i = 0; i < 3; i++) {
      const res = await GET(request(), params);
      expect(res.status).toBe(200);
      expect((await res.arrayBuffer()).byteLength).toBe(sealed.byteLength);
    }
    expect(state.audit.map((e) => (e as { type: string }).type)).toEqual(['envelope.downloaded']);
  });

  it('a download the client drops appends nothing but the download', async () => {
    const { admitDocumentRead } = await import('@/lib/documents/read-gate');
    process.env.DOCUMENT_READ_CONCURRENCY = '1';
    try {
      const held = await admitDocumentRead('user:other', 'org:other');
      for (let i = 0; i < 10; i++) {
        const gone = new AbortController();
        const pending = GET(new NextRequest('http://localhost/dashboard/envelopes/e1/sealed', { signal: gone.signal }), params);
        await new Promise((r) => setTimeout(r, 1));
        gone.abort();
        await pending;
      }
      held.release();
      expect(state.audit.map((e) => (e as { type: string }).type).filter((t) => t !== 'envelope.downloaded')).toEqual([]);
    } finally {
      delete process.env.DOCUMENT_READ_CONCURRENCY;
    }
  });
});
