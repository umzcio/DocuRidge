import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NextRequest, NextResponse } from 'next/server';
import { generatedTextFormPdf } from '@/lib/pdf/__fixtures__/hostile-form-pdf';
import { font, textPdf } from '@/lib/flatten/__fixtures__/flatten-pdfs';
import {
  seedLegacyDocument,
  sha256,
  type Row,
} from '@/lib/documents/__fixtures__/stored-documents';

/** The API download: canonical by default, the original only with ?original=1; both audited. */

const uploadsDir = mkdtempSync(join(tmpdir(), 'docuridge-api-doc-route-'));
const state = vi.hoisted(() => ({ rows: new Map<string, Row>(), env: null as Record<string, unknown> | null, audit: [] as unknown[], actor: 'u1' }));
vi.mock('@/lib/prisma', async () => {
  const { fakeDocumentFileTable } = await import('@/lib/documents/__fixtures__/stored-documents');
  return {
    prisma: {
      documentFile: fakeDocumentFileTable(state.rows),
      envelope: { findFirst: async () => state.env },
    },
  };
});
vi.mock('@/lib/env', () => ({ getEnv: () => ({ UPLOADS_DIR: uploadsDir }) }));
vi.mock('@/lib/api/guard', () => ({
  guardApiRequest: async () => ({ ok: true, auth: { token: { id: 'tok1', orgId: 'orgr', userId: 'u1' } } }),
  notFoundJson: (m: string) => NextResponse.json({ error: m }, { status: 404 }),
}));
vi.mock('@/lib/api/auth', () => ({ resolveApiActor: async () => ({ userId: state.actor, orgId: 'orgr', role: 'OWNER' }) }));
vi.mock('@/lib/authz/can', () => ({
  authorize: () => undefined,
  AuthorizationError: class extends Error {},
}));
/** What recording the download throws, if anything. */
const auditFailure = vi.hoisted(() => ({ error: null as Error | null }));
/** Work the audit record does before it returns (a wait on the chain's lock, say), run inside the mock. */
const slowAudit = vi.hoisted(() => ({ run: null as null | (() => Promise<void>) }));
/**
 * The chain, as far as these routes use it. `thin`: leave a repeat out, as the
 * chain's policy does within its window (the same type, user and artifact).
 */
const chain = vi.hoisted(() => ({ thin: false, seen: new Set<string>() }));
vi.mock('@/lib/audit/envelope', () => {
  const record = async (e: { type: string; actorUserId?: string; data?: Record<string, unknown> }) => {
    if (slowAudit.run) await slowAudit.run();
    if (auditFailure.error) throw auditFailure.error;
    const { reason: _reason, ...artifact } = e.data ?? {};
    const key = `${e.type}|${e.actorUserId}|${JSON.stringify(artifact)}`;
    if (chain.thin && chain.seen.has(key)) return false;
    chain.seen.add(key);
    state.audit.push(e);
    return true;
  };
  return {
    commitWithEnvelopeEvents: async (
      envelopeId: string,
      fn: (tx: null, rec: (e: Parameters<typeof record>[0]) => Promise<boolean>) => Promise<unknown>,
      options?: { collect?: unknown[] },
    ) =>
      fn(null, async (e) => {
        const stored = await record(e);
        if (stored) options?.collect?.push({ type: e.type, envelopeId, orgId: 'orgr' });
        return stored;
      }),
    lockEnvelopeChain: async () => undefined,
    publishEnvelopeEvents: async () => undefined,
    recordEnvelopeEvent: async (e: Parameters<typeof record>[0]) => void (await record(e)),
  };
});
vi.mock('@/lib/pdf-worker/runner', async (orig) => {
  const actual = await orig<typeof import('@/lib/pdf-worker/runner')>();
  return { ...actual, runPdfJob: vi.fn(actual.runPdfJob) };
});

const { GET, HEAD } = await import('./route');
const { runPdfJob, PdfWorkerError } = await import('@/lib/pdf-worker/runner');
const { documentReadsInFlight, DOCUMENT_READ_PER_KEY } = await import('@/lib/documents/read-gate');

const UNAVAILABLE = "This document can't be shown right now. Contact the sender.";
const get = (query = '') =>
  GET(new NextRequest(`http://localhost/api/v1/envelopes/e1/documents/item1${query}`), {
    params: Promise.resolve({ id: 'e1', documentId: 'item1' }),
  });

function envelopeOf(id: string) {
  return {
    id: 'e1',
    orgId: 'orgr',
    createdById: 'u1',
    items: [{ id: 'item1', title: 'Doc', documentFileId: id, documentFile: state.rows.get(id) }],
  };
}

beforeEach(() => {
  chain.thin = false;
  chain.seen.clear();
  state.actor = 'u1';
  state.rows.clear();
  state.audit.length = 0;
  auditFailure.error = null;
  vi.mocked(runPdfJob).mockClear();
});
afterEach(() => {
  delete process.env.DOCUMENT_READ_CONCURRENCY;
  delete process.env.DOCUMENT_READ_QUEUE_MS;
  expect(documentReadsInFlight()).toEqual({ active: 0, waiting: 0 });
});
afterAll(() => rmSync(uploadsDir, { recursive: true, force: true }));

describe('GET /api/v1/envelopes/[id]/documents/[documentId]', () => {
  it('serves the canonical copy by default and the original with ?original=1, auditing both', async () => {
    const original = await generatedTextFormPdf({ text: 'Alice' });
    const row = seedLegacyDocument(state.rows, uploadsDir, 'df1', original);
    state.env = envelopeOf('df1');

    const res = await get();
    expect(res.status).toBe(200);
    const canonical = Buffer.from(await res.arrayBuffer());
    expect(sha256(canonical)).toBe(state.rows.get('df1')!.canonicalSha256);
    expect(sha256(canonical)).not.toBe(row.sha256);
    expect(state.audit).toHaveLength(1);
    expect(state.audit[0]).toMatchObject({
      envelopeId: 'e1', type: 'envelope.downloaded', actorUserId: 'u1', data: { itemId: 'item1', variant: 'canonical' },
    });

    const originalResponse = await get('?original=1');
    // Named as the upload, never as the copy that is signed.
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="Doc.pdf"');
    expect(originalResponse.headers.get('content-disposition')).toBe('attachment; filename="Doc-uploaded-original-not-signed.pdf"');
    const orig = Buffer.from(await originalResponse.arrayBuffer());
    expect(sha256(orig)).toBe(row.sha256);
    expect(state.audit).toHaveLength(2);
    expect(state.audit[1]).toMatchObject({
      envelopeId: 'e1', type: 'envelope.downloaded', data: { itemId: 'item1', variant: 'original' },
    });
  });

  it('a refused document answers 409 in the JSON error shape, with no download recorded', async () => {
    const bytes = Buffer.from(textPdf(font('Calibri')));
    seedLegacyDocument(state.rows, uploadsDir, 'df1', bytes);
    state.env = envelopeOf('df1');

    const res = await get();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: UNAVAILABLE });
    expect(state.audit).toHaveLength(0);
  });

  it('busy answers 503 with Retry-After', async () => {
    seedLegacyDocument(state.rows, uploadsDir, 'df1', await generatedTextFormPdf({ text: 'x' }));
    state.env = envelopeOf('df1');
    vi.mocked(runPdfJob).mockRejectedValueOnce(new PdfWorkerError('busy'));

    const res = await get();
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('30');
    expect(await res.json()).toEqual({ error: UNAVAILABLE });
  });

  it.each(['', '?original=1'])(
    "a download of '%s' past the process-wide limit answers 503 with Retry-After, holding nothing",
    async (query) => {
      process.env.DOCUMENT_READ_CONCURRENCY = '1';
      process.env.DOCUMENT_READ_QUEUE_MS = '30';
      seedLegacyDocument(state.rows, uploadsDir, 'df1', await generatedTextFormPdf({ text: 'Alice' }));
      state.env = envelopeOf('df1');

      const held = await get(query);
      expect(held.status).toBe(200);
      const res = await get(query);
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('30');
      expect(await res.json()).toEqual({ error: UNAVAILABLE });
      // The download is recorded before a slot is asked for (so that no slot waits on the audit
      // chain), so the refused attempt is on record, followed by what became of it.
      expect(state.audit.map((e) => (e as { type: string }).type)).toEqual([
        'envelope.downloaded',
        'envelope.downloaded',
        'envelope.download_not_served',
      ]);
      expect((state.audit[2] as { data: unknown }).data).toMatchObject({ itemId: 'item1', reason: 'busy' });

      // The first download's stream holds the slot until it has been read.
      expect(held.headers.get('content-length')).toBe(String((await held.arrayBuffer()).byteLength));
      const next = await get(query);
      expect(next.status).toBe(200);
      await next.arrayBuffer();
    },
  );

  it.each(['', '?original=1'])(
    "HEAD for '%s' answers with the headers alone: no slot, no file read or made, no download recorded",
    async (query) => {
      seedLegacyDocument(state.rows, uploadsDir, 'dfh', await generatedTextFormPdf({ text: 'Head' }));
      state.env = envelopeOf('dfh');
      const head = () =>
        HEAD(new NextRequest(`http://localhost/api/v1/envelopes/e1/documents/item1${query}`, { method: 'HEAD' }), {
          params: Promise.resolve({ id: 'e1', documentId: 'item1' }),
        });
      const responses = await Promise.all(Array.from({ length: 40 }, head));
      for (const res of responses) {
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('application/pdf');
        expect(res.headers.get('content-disposition')).toBe(
          query ? 'attachment; filename="Doc-uploaded-original-not-signed.pdf"' : 'attachment; filename="Doc.pdf"',
        );
        expect(res.body).toBeNull();
      }
      expect(documentReadsInFlight()).toEqual({ active: 0, waiting: 0 });
      expect(state.audit).toEqual([]);
      expect(runPdfJob).not.toHaveBeenCalled();
      expect(state.rows.get('dfh')!.canonicalSha256).toBeNull();
    },
  );

  it('answers 409 in the JSON error shape, serving nothing, when the chain cannot record the download', async () => {
    seedLegacyDocument(state.rows, uploadsDir, 'df1', await generatedTextFormPdf({ text: 'Alice' }));
    state.env = envelopeOf('df1');
    const { EnvelopeChainFullError } = await import('@/lib/audit/chain-budget');
    auditFailure.error = new EnvelopeChainFullError('e1', 'This download cannot be recorded and is not served.');
    for (const query of ['', '?original=1']) {
      const res = await get(query);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'This download cannot be recorded and is not served.' });
    }
    expect(state.audit).toHaveLength(0);
    auditFailure.error = new Error('audit chain unavailable');
    await expect(get()).rejects.toThrow('audit chain unavailable');
  });

  it.each([0, 6_000, 20_000])(
    'holds no read slot and no open file while the download is recorded: %d ms of audit work, then the whole file',
    async (auditMs) => {
      const original = await generatedTextFormPdf({ text: 'Slow' });
      seedLegacyDocument(state.rows, uploadsDir, 'dfs', original);
      state.env = envelopeOf('dfs');
      const download = () => get('?original=1');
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
        expect((await res.arrayBuffer()).byteLength).toBe(original.byteLength);
        expect(state.audit).toHaveLength(1);
      } finally {
        slowAudit.run = null;
        vi.useRealTimers();
      }
    },
  );

  describe('a download recorded and then not served', () => {
    const types = () => state.audit.map((e) => (e as { type: string }).type);
    const fillGate = async () => {
      process.env.DOCUMENT_READ_CONCURRENCY = '1';
      process.env.DOCUMENT_READ_QUEUE_MS = '20';
      seedLegacyDocument(state.rows, uploadsDir, 'dfn', await generatedTextFormPdf({ text: 'Busy' }));
      state.env = envelopeOf('dfn');
      const held = await get('?original=1');
      expect(held.status).toBe(200);
      return held;
    };

    it('is not followed by anything when the client dropped the request: that is not a failure to serve', async () => {
      const held = await fillGate();
      // Start a download and abort it, over and over: each used to append "not served (busy)".
      for (let i = 0; i < 20; i++) {
        const gone = new AbortController();
        const pending = GET(
          new NextRequest('http://localhost/api/v1/envelopes/e1/documents/item1?original=1', { signal: gone.signal }),
          { params: Promise.resolve({ id: 'e1', documentId: 'item1' }) },
        );
        await new Promise((r) => setTimeout(r, 1));
        gone.abort();
        await pending;
      }
      expect(types().filter((t) => t === 'envelope.download_not_served')).toEqual([]);
      await held.arrayBuffer();
    });

    it('SECURITY: is not followed by "not served" when the caller filled its own share of the reads', async () => {
      process.env.DOCUMENT_READ_QUEUE_MS = '20';
      seedLegacyDocument(state.rows, uploadsDir, 'dfo', await generatedTextFormPdf({ text: 'Own' }));
      state.env = envelopeOf('dfo');
      // The token's whole share of reads in flight, its own doing (slots are free for everyone else)...
      const mine = [];
      for (let i = 0; i < DOCUMENT_READ_PER_KEY; i++) mine.push(await get('?original=1'));
      expect(mine.every((res) => res.status === 200)).toBe(true);
      // ...then one more download under it: recorded, refused once its wait runs out, and not corrected.
      const res = await get('?original=1');
      expect(res.status).toBe(503);
      expect(types().filter((t) => t === 'envelope.download_not_served')).toEqual([]);
      expect(types()).toEqual(Array(DOCUMENT_READ_PER_KEY + 1).fill('envelope.downloaded'));
      for (const held of mine) await held.arrayBuffer();
      // With its share free again, the same download is served.
      const again = await get('?original=1');
      expect(again.status).toBe(200);
      await again.arrayBuffer();
    });

    it('is followed by one event when the server was busy, and only if this download was itself recorded', async () => {
      // The chain leaves a repeat out within its window, as it does for downloads.
      chain.thin = true;
      const held = await fillGate();
      for (let i = 0; i < 20; i++) expect((await get('?original=1')).status).toBe(503);
      // One download on record (the repeats were left out), so nothing to correct: no follow-up at all.
      expect(types()).toEqual(['envelope.downloaded']);
      await held.arrayBuffer();

      // Another user's first download is recorded, then refused as busy: one follow-up, however often it repeats.
      const held2 = await get('?original=1');
      state.actor = 'u2';
      for (let i = 0; i < 20; i++) expect((await get('?original=1')).status).toBe(503);
      expect(state.audit.slice(1).map((e) => [(e as { type: string }).type, (e as { actorUserId: string }).actorUserId, (e as { data: unknown }).data])).toEqual([
        ['envelope.downloaded', 'u2', { itemId: 'item1', variant: 'original' }],
        ['envelope.download_not_served', 'u2', { itemId: 'item1', variant: 'original', reason: 'busy' }],
      ]);
      await held2.arrayBuffer();
    });
  });

  it('answers 410, recording nothing, for an upload whose file is gone (it was a 500)', async () => {
    const row = seedLegacyDocument(state.rows, uploadsDir, 'dfg', await generatedTextFormPdf({ text: 'Gone' }));
    state.env = envelopeOf('dfg');
    rmSync(join(uploadsDir, row.storagePath as string));
    const res = await get('?original=1');
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: 'This file is no longer available.' });
    expect(state.audit).toHaveLength(0);
  });
});
