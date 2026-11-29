import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { PDFDocument } from 'pdf-lib';
import { generatedTextFormPdf } from '@/lib/pdf/__fixtures__/hostile-form-pdf';
import { font, textPdf } from '@/lib/flatten/__fixtures__/flatten-pdfs';
import {
  seedLegacyDocument,
  sha256,
  type Row,
} from '@/lib/documents/__fixtures__/stored-documents';

/** The sender's document route: sealed file by default, canonical copy before sealing, upload only (and always) on ?upload=1. */

const uploadsDir = mkdtempSync(join(tmpdir(), 'docuridge-dash-doc-route-'));
const sealedDir = mkdtempSync(join(tmpdir(), 'docuridge-dash-sealed-'));
const state = vi.hoisted(() => ({
  rows: new Map<string, Row>(),
  env: null as Record<string, unknown> | null,
  sealed: null as Record<string, unknown> | null,
  audit: [] as unknown[],
  /** The `envelope_event` limiter (the ?upload=1 download appends to the chain): its answer, and the calls to it. */
  rateLimit: { allowed: true, retryAfterSeconds: 60 },
  rateLimitKeys: [] as string[],
  auditFails: false,
  /** What recording the download throws, when not the generic failure. */
  auditError: null as Error | null,
  /** The `document_read` limiter (every stored PDF served): the calls to it, and whether it allows them. */
  limited: [] as Array<[string, string]>,
  allowed: true,
}));
vi.mock('@/lib/prisma', async () => {
  const { fakeDocumentFileTable } = await import('@/lib/documents/__fixtures__/stored-documents');
  return {
    prisma: {
      documentFile: fakeDocumentFileTable(state.rows),
      sealedDocument: { findUnique: async () => state.sealed },
    },
  };
});
vi.mock('@/lib/ratelimit', () => ({
  checkRateLimit: async (key: string, action: string) => {
    if (action === 'document_read') {
      state.limited.push([key, action]);
      return { allowed: state.allowed, count: 1, limit: 0, retryAfterSeconds: 23 };
    }
    state.rateLimitKeys.push(`${action} ${key}`);
    return state.rateLimit;
  },
}));
vi.mock('@/lib/env', () => ({ getEnv: () => ({ UPLOADS_DIR: uploadsDir, SEALED_DIR: sealedDir }) }));
vi.mock('@/lib/auth/session', () => ({
  getSession: async () => ({ user: { id: 'u1' }, orgId: 'orgr', role: 'OWNER' }),
}));
vi.mock('@/lib/envelopes/service', () => ({ getEnvelopeForOwner: async () => state.env }));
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
    if (state.auditError) throw state.auditError;
    if (state.auditFails) throw new Error('audit chain unavailable');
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

const { GET, HEAD } = await import('./route');
const { documentReadsInFlight } = await import('@/lib/documents/read-gate');
const { EnvelopeChainFullError } = await import('@/lib/audit/chain-budget');

const UNAVAILABLE = "This document can't be shown right now. Contact the sender.";
const get = (query = '') =>
  GET(new NextRequest(`http://localhost/dashboard/envelopes/e1/document${query}`), {
    params: Promise.resolve({ id: 'e1' }),
  });
const body = async (res: Response) => Buffer.from(await res.arrayBuffer());

beforeEach(() => {
  chain.thin = false;
  chain.seen.clear();
  state.rows.clear();
  state.sealed = null;
  state.env = null;
  state.audit.length = 0;
  state.rateLimit = { allowed: true, retryAfterSeconds: 60 };
  state.rateLimitKeys.length = 0;
  state.auditFails = false;
  state.auditError = null;
  state.limited.length = 0;
  state.allowed = true;
});
// Every response was read to its end, refused or dropped: no read keeps a slot.
afterEach(() => expect(documentReadsInFlight()).toEqual({ active: 0, waiting: 0 }));
afterAll(() => {
  rmSync(uploadsDir, { recursive: true, force: true });
  rmSync(sealedDir, { recursive: true, force: true });
});

function envelopeOf(...ids: string[]) {
  return { id: 'e1', items: ids.map((id) => ({ id: `item-${id}`, title: `${id}.pdf`, documentFileId: id, documentFile: state.rows.get(id) })) };
}

describe('GET /dashboard/envelopes/[id]/document', () => {
  it('before sealing, the default is the canonical copy; ?upload=1 is the original', async () => {
    const original = await generatedTextFormPdf({ text: 'Alice' });
    const row = seedLegacyDocument(state.rows, uploadsDir, 'df1', original);
    state.env = envelopeOf('df1');

    const res = await get();
    expect(res.status).toBe(200);
    const canonical = await body(res);
    expect(canonical.equals(original)).toBe(false);
    expect(sha256(canonical)).toBe(state.rows.get('df1')!.canonicalSha256);

    // Previews are not recorded; the original's download is.
    expect(state.audit).toHaveLength(0);
    expect(res.headers.get('content-disposition')).toBeNull();
    const upload = await get('?upload=1');
    // Always a download, named as the upload and not the signed record.
    expect(upload.headers.get('content-disposition')).toBe('attachment; filename="df1-uploaded-original-not-signed.pdf"');
    const up = await body(upload);
    expect(sha256(up)).toBe(row.sha256);
    expect(state.audit).toEqual([expect.objectContaining({
      envelopeId: 'e1', type: 'envelope.downloaded', actorUserId: 'u1', data: { itemId: 'item-df1', variant: 'original' },
    })]);
  });

  it('after sealing, the default is the sealed file and ?original=1 is the canonical copy', async () => {
    const original = await generatedTextFormPdf({ text: 'Alice' });
    seedLegacyDocument(state.rows, uploadsDir, 'df1', original);
    state.env = envelopeOf('df1');
    const sealedBytes = await (async () => {
      const d = await PDFDocument.create();
      d.addPage([100, 100]);
      return d.save();
    })();
    writeFileSync(join(sealedDir, 'sealed.pdf'), sealedBytes);
    state.sealed = { documentFile: { storagePath: 'sealed.pdf' } };

    expect(sha256(await body(await get()))).toBe(sha256(sealedBytes));
    const pre = await get('?original=1');
    expect(pre.status).toBe(200);
    expect(sha256(await body(pre))).toBe(state.rows.get('df1')!.canonicalSha256);
    // ?upload=1 is the uploaded original whether or not the envelope is sealed.
    expect(sha256(await body(await get('?upload=1')))).toBe(sha256(original));
    expect(state.audit).toHaveLength(1);
  });

  it('?item=N picks the item, and a refused document answers 409 instead of the original', async () => {
    const good = await generatedTextFormPdf({ text: 'Bob' });
    const refused = Buffer.from(textPdf(font('Calibri')));
    seedLegacyDocument(state.rows, uploadsDir, 'dfa', good);
    seedLegacyDocument(state.rows, uploadsDir, 'dfb', refused);
    state.env = envelopeOf('dfa', 'dfb');

    const first = await get('?item=0');
    expect(first.status).toBe(200);
    await body(first);
    const res = await get('?item=1');
    expect(res.status).toBe(409);
    expect(await res.text()).toBe(UNAVAILABLE);
  });

  it('SECURITY: rate-limits ?upload=1, which appends an audit event, per user and envelope; previews are not limited', async () => {
    const original = await generatedTextFormPdf({ text: 'Alice' });
    seedLegacyDocument(state.rows, uploadsDir, 'df1', original);
    state.env = envelopeOf('df1');

    const served = await get('?upload=1');
    expect(served.status).toBe(200);
    await body(served);
    expect(state.rateLimitKeys).toEqual(['envelope_event u1:e1']);

    state.rateLimit = { allowed: false, retryAfterSeconds: 17 };
    const refused = await get('?upload=1');
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('17');
    // Nothing more was recorded, and no file was served.
    expect(state.audit).toHaveLength(1);
    expect((await body(refused)).toString()).toBe('Too many requests');
    // Refused before the read's own limit: it spent none of `document_read` and took no slot.
    expect(state.limited).toHaveLength(1);

    // The canonical preview appends nothing, so it is not counted.
    const preview = await get();
    expect(preview.status).toBe(200);
    await body(preview);
    expect(state.rateLimitKeys).toHaveLength(2);
  });

  it('?item=N on a canonical file whose bytes changed answers 409', async () => {
    const original = await generatedTextFormPdf({ text: 'Alice' });
    seedLegacyDocument(state.rows, uploadsDir, 'df1', original);
    state.env = envelopeOf('df1');
    const first = await get();
    expect(first.status).toBe(200);
    await body(first);
    const row = state.rows.get('df1')!;
    writeFileSync(join(uploadsDir, row.canonicalStoragePath as string), original);
    expect((await get()).status).toBe(409);
  });

  it.each(['', '?original=1', '?upload=1'])(
    "counts a request for '%s' against the user's document_read limit and answers 429 past it",
    async (query) => {
      // A document of its own: an earlier case changed the stored copy of the form fixture.
      const drawn = await PDFDocument.create();
      drawn.addPage([200, 200]).drawText('limits');
      const original = await drawn.save();
      seedLegacyDocument(state.rows, uploadsDir, 'df1', original);
      state.env = envelopeOf('df1');
      writeFileSync(join(sealedDir, 'sealed.pdf'), original);
      state.sealed = { documentFile: { storagePath: 'sealed.pdf' } };

      const ok = await get(query);
      expect(ok.status).toBe(200);
      expect(ok.headers.get('content-length')).toBe(String((await body(ok)).byteLength));
      state.allowed = false;
      const res = await get(query);
      expect(res.status).toBe(429);
      expect(res.headers.get('retry-after')).toBe('23');
      expect(state.limited).toEqual([
        ['doc:user:u1', 'document_read'],
        ['doc:user:u1', 'document_read'],
      ]);
    },
  );

  it('an upload download that cannot be recorded is not served and keeps no slot', async () => {
    seedLegacyDocument(state.rows, uploadsDir, 'df1', await generatedTextFormPdf({ text: 'Alice' }));
    state.env = envelopeOf('df1');
    state.auditFails = true;
    await expect(get('?upload=1')).rejects.toThrow('audit chain unavailable');
  });

  it('answers 409 with the chain\'s own text, serving nothing, when the chain cannot record the download', async () => {
    seedLegacyDocument(state.rows, uploadsDir, 'df1', await generatedTextFormPdf({ text: 'Alice' }));
    state.env = envelopeOf('df1');
    state.auditError = new EnvelopeChainFullError('e1', 'This download cannot be recorded and is not served.');
    const res = await get('?upload=1');
    expect(res.status).toBe(409);
    expect(await res.text()).toBe('This download cannot be recorded and is not served.');
    expect(state.audit).toHaveLength(0);
  });

  it.each(['', '?original=1', '?upload=1'])(
    "HEAD for '%s' answers with the headers alone: no slot, no limit counted, no download recorded",
    async (query) => {
      const drawn = await PDFDocument.create();
      drawn.addPage([200, 200]).drawText('head');
      seedLegacyDocument(state.rows, uploadsDir, 'df1', await drawn.save());
      state.env = envelopeOf('df1');
      writeFileSync(join(sealedDir, 'sealed.pdf'), 'sealed');
      state.sealed = { documentFile: { storagePath: 'sealed.pdf' } };

      const head = () =>
        HEAD(new NextRequest(`http://localhost/dashboard/envelopes/e1/document${query}`, { method: 'HEAD' }), {
          params: Promise.resolve({ id: 'e1' }),
        });
      const responses = await Promise.all(Array.from({ length: 40 }, head));
      for (const res of responses) {
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('application/pdf');
        expect(res.body).toBeNull();
      }
      expect(documentReadsInFlight()).toEqual({ active: 0, waiting: 0 });
      expect(state.limited).toEqual([]);
      expect(state.rateLimitKeys).toEqual([]);
      expect(state.audit).toEqual([]);
      expect(state.rows.get('df1')!.canonicalSha256).toBeNull();
    },
  );

  it('HEAD for an envelope that is not the user\'s answers 404', async () => {
    const res = await HEAD(new NextRequest('http://localhost/dashboard/envelopes/e1/document', { method: 'HEAD' }), {
      params: Promise.resolve({ id: 'e1' }),
    });
    expect(res.status).toBe(404);
  });

  it.each([0, 6_000, 20_000])(
    'holds no read slot and no open file while the download is recorded: %d ms of audit work, then the whole file',
    async (auditMs) => {
      const drawn = await PDFDocument.create();
      drawn.addPage([200, 200]).drawText('slow audit');
      const original = await drawn.save();
      seedLegacyDocument(state.rows, uploadsDir, 'df1', original);
      state.env = envelopeOf('df1');
      const download = () => get('?upload=1');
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
});
