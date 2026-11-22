import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { PDFDocument, PDFRawStream } from 'pdf-lib';
import { generatedTextFormPdf } from '@/lib/pdf/__fixtures__/hostile-form-pdf';
import { font, textPdf } from '@/lib/flatten/__fixtures__/flatten-pdfs';
import { readFlattenedCopy } from '@/lib/flatten/writer';
import {
  ORG,
  seedLegacyDocument,
  sha256,
  storeCanonicalCopy,
  type Row,
} from '@/lib/documents/__fixtures__/stored-documents';

/**
 * The recipient's document route serves the canonical copy or nothing. The
 * real gate, canonical-source, storage and canonicalizer run; only the
 * session, the document_file table and the uploads dir are stand-ins.
 */

const uploadsDir = mkdtempSync(join(tmpdir(), 'docuridge-sign-doc-route-'));
const state = vi.hoisted(() => ({
  rows: new Map<string, Row>(),
  session: { ok: true } as Record<string, unknown>,
  /** Calls to checkRateLimit, and how many of them the limiter allows. */
  limited: [] as Array<[string, string]>,
  allowance: Infinity,
}));
vi.mock('@/lib/ratelimit', () => ({
  checkRateLimit: async (key: string, action: string) => {
    state.limited.push([key, action]);
    return { allowed: state.limited.length <= state.allowance, count: state.limited.length, limit: 0, retryAfterSeconds: 17 };
  },
}));
vi.mock('@/lib/prisma', async () => {
  const { fakeDocumentFileTable } = await import('@/lib/documents/__fixtures__/stored-documents');
  return { prisma: { documentFile: fakeDocumentFileTable(state.rows) } };
});
vi.mock('@/lib/env', () => ({ getEnv: () => ({ UPLOADS_DIR: uploadsDir }) }));
vi.mock('@/lib/signing/session-gate', () => ({ loadGatedSigningSession: async () => state.session }));
vi.mock('@/lib/pdf-worker/runner', async (orig) => {
  const actual = await orig<typeof import('@/lib/pdf-worker/runner')>();
  return { ...actual, runPdfJob: vi.fn(actual.runPdfJob) };
});

const { GET, HEAD } = await import('./route');
const { runPdfJob, PdfWorkerError } = await import('@/lib/pdf-worker/runner');
const { documentReadsInFlight } = await import('@/lib/documents/read-gate');

const UNAVAILABLE = "This document can't be shown right now. Contact the sender.";

async function pdf(label: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([200, 200]).drawText(label);
  return doc.save();
}

function sessionFor(...documentFileIds: string[]) {
  return {
    ok: true,
    recipient: { id: 'r1' },
    envelope: {
      items: documentFileIds.map((documentFileId, i) => ({
        id: `item${i}`,
        title: `doc-${i}.pdf`,
        documentFileId,
        documentFile: state.rows.get(documentFileId),
      })),
    },
  };
}

const get = (query = '', init: { signal?: AbortSignal } = {}) =>
  GET(new NextRequest(`http://localhost/sign/tok/document${query}`, init), { params: Promise.resolve({ token: 'tok' }) });
const headRequest = () => new NextRequest('http://localhost/sign/tok/document', { method: 'HEAD' });
const routeParams = { params: Promise.resolve({ token: 'tok' }) };

/**
 * A stored document whose canonical copy is `bytes` as they are (no PDF is
 * parsed on the way out, so any bytes do): for copies larger than a fixture
 * PDF, without running the canonicalizer on them.
 */
function seedCanonicalBytes(id: string, bytes: Uint8Array): Row {
  const row = seedLegacyDocument(state.rows, uploadsDir, id, new TextEncoder().encode(`%PDF-1.7 ${id}`));
  const hash = sha256(bytes);
  mkdirSync(join(uploadsDir, ORG, 'canonical'), { recursive: true });
  writeFileSync(join(uploadsDir, ORG, 'canonical', `${hash}.pdf`), bytes);
  Object.assign(row, {
    canonicalStoragePath: `${ORG}/canonical/${hash}.pdf`,
    canonicalSha256: hash,
    canonicalVersion: 1,
    canonicalPageCount: 1,
    canonicalSealCost: { pages: 1, objects: 1, bytes: bytes.byteLength },
  });
  return row;
}

beforeEach(() => {
  state.rows.clear();
  state.session = { ok: true };
  state.limited.length = 0;
  state.allowance = Infinity;
  vi.mocked(runPdfJob).mockClear();
});
afterEach(() => {
  delete process.env.DOCUMENT_READ_CONCURRENCY;
  delete process.env.DOCUMENT_READ_QUEUE_MS;
  // Every response was read to its end, refused or cancelled: no read keeps a slot.
  expect(documentReadsInFlight()).toEqual({ active: 0, waiting: 0 });
});
afterAll(() => rmSync(uploadsDir, { recursive: true, force: true }));

describe('GET /sign/[token]/document', () => {
  it('serves the canonical bytes, never the original', async () => {
    const original = await generatedTextFormPdf({ text: 'Alice' });
    const row = seedLegacyDocument(state.rows, uploadsDir, 'df1', original);
    await storeCanonicalCopy(row, original);
    state.session = sessionFor('df1');

    const res = await get();
    expect(res.status).toBe(200);
    const body = Buffer.from(await res.arrayBuffer());
    expect(sha256(body)).toBe(row.canonicalSha256);
    expect(sha256(body)).not.toBe(row.sha256);
  });

  it('serves the item picked by ?item=', async () => {
    const a = await pdf('first');
    const b = await pdf('second');
    const rowA = seedLegacyDocument(state.rows, uploadsDir, 'dfa', a);
    const rowB = seedLegacyDocument(state.rows, uploadsDir, 'dfb', b);
    await storeCanonicalCopy(rowA, a);
    await storeCanonicalCopy(rowB, b);
    state.session = sessionFor('dfa', 'dfb');
    const res = await get('?item=item1');
    expect(sha256(Buffer.from(await res.arrayBuffer()))).toBe(rowB.canonicalSha256);
  });

  it('a refused legacy document answers 409 and never serves the original', async () => {
    // Text in a font it does not embed: the flattener refuses it.
    seedLegacyDocument(state.rows, uploadsDir, 'df1', textPdf(font('Calibri')));
    state.session = sessionFor('df1');

    const res = await get();
    expect(res.status).toBe(409);
    const text = await res.text();
    expect(text).toBe(UNAVAILABLE);
    expect(res.headers.get('content-type')).not.toBe('application/pdf');
    expect(state.rows.get('df1')!.canonicalRefusal).toBe('unembedded_font');
  });

  it('a canonical file whose bytes changed answers 409', async () => {
    const original = await pdf('real');
    const row = seedLegacyDocument(state.rows, uploadsDir, 'df1', original);
    await storeCanonicalCopy(row, original);
    writeFileSync(join(uploadsDir, row.canonicalStoragePath as string), await pdf('forged'));
    state.session = sessionFor('df1');

    const res = await get();
    expect(res.status).toBe(409);
    expect(await res.text()).toBe(UNAVAILABLE);
  });

  it('busy answers 503 with Retry-After', async () => {
    seedLegacyDocument(state.rows, uploadsDir, 'df1', await pdf('x'));
    state.session = sessionFor('df1');
    vi.mocked(runPdfJob).mockRejectedValueOnce(new PdfWorkerError('busy'));

    const res = await get();
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('30');
    expect(await res.text()).toBe(UNAVAILABLE);
  });

  it('a crashed worker answers 409 without echoing the error', async () => {
    seedLegacyDocument(state.rows, uploadsDir, 'df1', await pdf('x'));
    state.session = sessionFor('df1');
    vi.mocked(runPdfJob).mockRejectedValueOnce(new PdfWorkerError('crashed', 'secret detail'));

    const res = await get();
    expect(res.status).toBe(409);
    expect(await res.text()).toBe(UNAVAILABLE);
  });

  it('an unknown token or item is refused without touching storage', async () => {
    state.session = { ok: false };
    expect((await get()).status).toBe(403);
    seedLegacyDocument(state.rows, uploadsDir, 'df1', await pdf('x'));
    state.session = sessionFor('df1');
    expect((await get('?item=nope')).status).toBe(404);
  });

  it('a legacy form is served as its flattened copy: a picture of the page, with no form and no text', async () => {
    const original = await generatedTextFormPdf({ text: 'Alice' });
    seedLegacyDocument(state.rows, uploadsDir, 'df1', original);
    state.session = sessionFor('df1');

    const res = await get();
    expect(res.status).toBe(200);
    const bytes = new Uint8Array(await res.arrayBuffer());
    // Exactly the flattener's file: one page, one image, our own content.
    expect(readFlattenedCopy(bytes, { maxPages: 10 }).pages).toHaveLength(1);
    const served = await PDFDocument.load(bytes, { updateMetadata: false });
    expect(served.getForm().getFields()).toHaveLength(0);
    let streams = '';
    for (const [, object] of served.context.enumerateIndirectObjects()) {
      if (object instanceof PDFRawStream) streams += Buffer.from(object.contents).toString('latin1');
    }
    expect(streams).not.toContain('Alice');
  });

  it('?upload=1 downloads the uploaded original, named as not the signed record, under the same gate and limits', async () => {
    const original = await pdf('uploaded');
    const row = seedLegacyDocument(state.rows, uploadsDir, 'df1', original);
    await storeCanonicalCopy(row, original);
    state.session = sessionFor('df1');
    (state.session.envelope as { items: Array<Record<string, unknown>> }).items[0]!.title = 'Lease agreement.pdf';

    const res = await get('?upload=1');
    expect(res.status).toBe(200);
    expect(sha256(Buffer.from(await res.arrayBuffer()))).toBe(row.sha256);
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="Lease-agreement-uploaded-original-not-signed.pdf"');
    // Counted against the recipient's read limit, like the copy.
    expect(state.limited).toEqual([['doc:sign:r1', 'document_read']]);

    // HEAD names it the same, and the gate holds.
    const head = await HEAD(new NextRequest('http://localhost/sign/tok/document?upload=1', { method: 'HEAD' }), routeParams);
    expect(head.headers.get('content-disposition')).toMatch(/uploaded-original-not-signed\.pdf"$/);
    state.session = { ok: false };
    expect((await get('?upload=1')).status).toBe(403);
  });

  it('streams a large copy in small chunks with its length declared, never as one buffer', async () => {
    const bytes = randomBytes(3 * 1024 * 1024 + 123);
    const row = seedCanonicalBytes('big', bytes);
    state.session = sessionFor('big');

    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe(String(bytes.byteLength));
    const chunks: Uint8Array[] = [];
    for (const reader = res.body!.getReader(); ; ) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    expect(chunks.length).toBeGreaterThan(40);
    expect(Math.max(...chunks.map((c) => c.byteLength))).toBeLessThanOrEqual(64 * 1024);
    expect(sha256(Buffer.concat(chunks))).toBe(row.canonicalSha256);
  });

  it("counts each request against the recipient's document_read limit and answers 429 past it", async () => {
    seedCanonicalBytes('df1', randomBytes(1000));
    state.session = sessionFor('df1');
    state.allowance = 2;

    for (let i = 0; i < 2; i++) {
      const ok = await get();
      expect(ok.status).toBe(200);
      await ok.arrayBuffer();
    }
    const res = await get();
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('17');
    expect(await res.text()).toBe('Too many requests. Try again shortly.');
    expect(state.limited).toEqual(Array.from({ length: 3 }, () => ['doc:sign:r1', 'document_read']));
  });

  it('a request that is not for a document of the session is not counted or admitted', async () => {
    state.session = { ok: false };
    expect((await get()).status).toBe(403);
    expect(state.limited).toEqual([]);
  });

  it('a burst is admitted up to the process-wide limit; the rest answer 503 until a read ends', async () => {
    process.env.DOCUMENT_READ_CONCURRENCY = '2';
    process.env.DOCUMENT_READ_QUEUE_MS = '40';
    seedCanonicalBytes('df1', randomBytes(300_000));
    state.session = sessionFor('df1');

    const burst = await Promise.all(Array.from({ length: 7 }, () => get()));
    const admitted = burst.filter((r) => r.status === 200);
    const refused = burst.filter((r) => r.status === 503);
    expect(admitted).toHaveLength(2);
    expect(refused).toHaveLength(5);
    expect(refused[0]!.headers.get('retry-after')).toBe('30');
    expect(documentReadsInFlight().active).toBe(2);

    // A read that ends, read through or abandoned, frees its slot for the next.
    await admitted[0]!.arrayBuffer();
    await admitted[1]!.body!.cancel();
    const next = await get();
    expect(next.status).toBe(200);
    await next.arrayBuffer();
  });

  it('a signer loading a full envelope at once is served every document', async () => {
    const rows = Array.from({ length: 25 }, (_, i) => seedCanonicalBytes(`d${i}`, randomBytes(50_000 + i)));
    state.session = sessionFor(...rows.map((r) => r.id));

    // 25 requests at once (PDF_MAX_ENVELOPE_ITEMS), as a browser over HTTP/2 sends them.
    const hashes = await Promise.all(
      rows.map(async (_, i) => {
        const res = await get(`?item=item${i}`);
        expect(res.status).toBe(200);
        return sha256(Buffer.from(await res.arrayBuffer()));
      }),
    );
    expect(hashes).toEqual(rows.map((r) => r.canonicalSha256));
  });

  it.each([
    ['the HEAD handler', () => HEAD(headRequest(), routeParams)],
    ['GET handed a HEAD request', () => GET(headRequest(), routeParams)],
  ])('HEAD (%s) answers with the headers alone: no file opened, no slot, nothing counted or made', async (_how, head) => {
    // A document with no canonical copy yet: a GET would run a worker job to make it.
    seedLegacyDocument(state.rows, uploadsDir, 'df1', await pdf('x'));
    state.session = sessionFor('df1');

    // More of them than there are read slots, none ever read or cancelled (as Next treats a HEAD's body).
    const responses = await Promise.all(Array.from({ length: 40 }, () => head()));
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/pdf');
      expect(res.body).toBeNull();
    }
    expect(documentReadsInFlight()).toEqual({ active: 0, waiting: 0 });
    expect(state.limited).toEqual([]);
    expect(runPdfJob).not.toHaveBeenCalled();
    expect(state.rows.get('df1')!.canonicalSha256).toBeNull();

    // A reader is served at once.
    const res = await get();
    expect(res.status).toBe(200);
    await res.arrayBuffer();
  });

  it('HEAD is gated like GET', async () => {
    state.session = { ok: false };
    expect((await HEAD(headRequest(), routeParams)).status).toBe(403);
    seedCanonicalBytes('df1', randomBytes(100));
    state.session = sessionFor('df1');
    const other = new NextRequest('http://localhost/sign/tok/document?item=nope', { method: 'HEAD' });
    expect((await HEAD(other, routeParams)).status).toBe(404);
  });

  it('a client that goes away gives its slot back at once, read or not', async () => {
    seedCanonicalBytes('df1', randomBytes(300_000));
    state.session = sessionFor('df1');
    const gone = new AbortController();
    const res = await get('', { signal: gone.signal });
    expect(res.status).toBe(200);
    expect(documentReadsInFlight().active).toBe(1);
    gone.abort();
    expect(documentReadsInFlight().active).toBe(0);
    await expect(res.arrayBuffer()).rejects.toThrow();

    // Gone before the route answered: nothing is held either.
    const early = new AbortController();
    early.abort();
    await get('', { signal: early.signal });
    expect(documentReadsInFlight().active).toBe(0);
  });
});
