import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { seedLegacyDocument, sha256, type Row } from './__fixtures__/stored-documents';

/**
 * What every route that serves a stored PDF shares: the caller's limit, the
 * process-wide gate and the streamed body. The real gate, storage,
 * canonical-source and canonicalizer run; the limiter, the document_file
 * table and the storage dirs are stand-ins.
 */

const uploadsDir = mkdtempSync(join(tmpdir(), 'docuridge-serve-uploads-'));
const sealedDir = mkdtempSync(join(tmpdir(), 'docuridge-serve-sealed-'));
const state = vi.hoisted(() => ({
  rows: new Map<string, Row>(),
  limited: [] as Array<[string, string]>,
  allowed: true,
}));
vi.mock('../prisma', async () => {
  const { fakeDocumentFileTable } = await import('./__fixtures__/stored-documents');
  return { prisma: { documentFile: fakeDocumentFileTable(state.rows) } };
});
vi.mock('../env', () => ({ getEnv: () => ({ UPLOADS_DIR: uploadsDir, SEALED_DIR: sealedDir }) }));
vi.mock('../ratelimit', () => ({
  checkRateLimit: async (key: string, action: string) => {
    state.limited.push([key, action]);
    return { allowed: state.allowed, count: 1, limit: 0, retryAfterSeconds: 9 };
  },
}));
vi.mock('../pdf-worker/runner', async (orig) => {
  const actual = await orig<typeof import('../pdf-worker/runner')>();
  return { ...actual, runPdfJob: vi.fn(actual.runPdfJob) };
});

const { documentRefusalResponse, serveCanonicalDocument, serveStoredPdf, storedPdfRefusal, storedPdfResponse } = await import('./serve');
const { documentReadsInFlight, DOCUMENT_MAKE_CONCURRENCY } = await import('./read-gate');
const { runPdfJob } = await import('../pdf-worker/runner');

async function pdf(label: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([200, 200]).drawText(label);
  return doc.save();
}
const bytesOf = async (stream: ReadableStream<Uint8Array>) => Buffer.from(await new Response(stream).arrayBuffer());

beforeEach(() => {
  state.rows.clear();
  state.limited.length = 0;
  state.allowed = true;
  vi.mocked(runPdfJob).mockClear();
});
afterEach(() => {
  delete process.env.DOCUMENT_READ_CONCURRENCY;
  delete process.env.DOCUMENT_READ_QUEUE_MS;
  expect(documentReadsInFlight()).toEqual({ active: 0, waiting: 0 });
});
afterAll(() => {
  rmSync(uploadsDir, { recursive: true, force: true });
  rmSync(sealedDir, { recursive: true, force: true });
});

describe('serveStoredPdf', () => {
  it('streams a sealed file and an upload from their own roots', async () => {
    const sealed = randomBytes(200_000);
    writeFileSync(join(sealedDir, 'e1.pdf'), sealed);
    const row = seedLegacyDocument(state.rows, uploadsDir, 'df1', await pdf('upload'));

    const a = await serveStoredPdf('sealed', 'e1.pdf', { org: 'org:1', key: 'share:s1' });
    expect(a.ok && a.body.size).toBe(sealed.byteLength);
    expect(a.ok && (await bytesOf(a.body.stream)).equals(sealed)).toBe(true);
    const b = await serveStoredPdf('upload', row.storagePath as string, { org: 'org:1', key: 'user:u1' });
    expect(b.ok && sha256(await bytesOf(b.body.stream))).toBe(row.sha256);
    expect(state.limited).toEqual([
      ['doc:share:s1', 'document_read'],
      ['doc:user:u1', 'document_read'],
    ]);
  });

  it('refuses a caller past its limit before it waits for a slot or opens anything', async () => {
    state.allowed = false;
    expect(await serveStoredPdf('sealed', 'missing.pdf', { org: 'org:1', key: 'share:s1' })).toEqual({
      ok: false,
      status: 429,
      retryAfterSeconds: 9,
    });
  });

  it('does not count a caller whose request was already counted, but still holds it to the gate', async () => {
    process.env.DOCUMENT_READ_CONCURRENCY = '1';
    process.env.DOCUMENT_READ_QUEUE_MS = '20';
    writeFileSync(join(sealedDir, 'e1.pdf'), randomBytes(1000));
    const held = await serveStoredPdf('sealed', 'e1.pdf', { org: 'org:1', key: 'api:t1', limited: true });
    expect(await serveStoredPdf('sealed', 'e1.pdf', { org: 'org:1', key: 'api:t2', limited: true })).toEqual({
      ok: false,
      status: 503,
      retryAfterSeconds: 30,
    });
    expect(state.limited).toEqual([]);
    if (held.ok) held.body.discard();
  });

  it('a missing file answers 410 and a path outside the root throws; neither keeps a slot', async () => {
    expect(await serveStoredPdf('sealed', 'missing.pdf', { org: 'org:1', key: 'user:u1' })).toEqual({ ok: false, status: 410 });
    expect(await storedPdfRefusal('sealed', 'missing.pdf')).toEqual({ ok: false, status: 410 });
    expect(await storedPdfRefusal('upload', 'orgr/missing.pdf')).toEqual({ ok: false, status: 410 });
    writeFileSync(join(sealedDir, 'there.pdf'), 'x');
    expect(await storedPdfRefusal('sealed', 'there.pdf')).toBeNull();
    await expect(storedPdfRefusal('sealed', '../outside.pdf')).rejects.toThrow('Invalid sealed path');
    await expect(serveStoredPdf('sealed', '../outside.pdf', { org: 'org:1', key: 'user:u1' })).rejects.toThrow('Invalid sealed path');
    await expect(serveStoredPdf('upload', '../outside.pdf', { org: 'org:1', key: 'user:u1' })).rejects.toThrow('Invalid storage path');
  });
});

describe('serveCanonicalDocument', () => {
  it('a burst for a document with no canonical copy yet makes it a few at a time, and serves every request', async () => {
    const original = await pdf('legacy');
    seedLegacyDocument(state.rows, uploadsDir, 'df1', original);
    let running = 0;
    let most = 0;
    const real = vi.mocked(runPdfJob).getMockImplementation()!;
    vi.mocked(runPdfJob).mockImplementation(async (...args) => {
      most = Math.max(most, ++running);
      try {
        return await real(...args);
      } finally {
        running--;
      }
    });

    const served = await Promise.all(
      Array.from({ length: 12 }, (_, i) => serveCanonicalDocument('df1', { org: 'org:1', key: `sign:r${i}` })),
    );
    vi.mocked(runPdfJob).mockImplementation(real);
    expect(most).toBeLessThanOrEqual(DOCUMENT_MAKE_CONCURRENCY);
    // Those that waited found the copy made: no job each.
    expect(vi.mocked(runPdfJob).mock.calls.length).toBeLessThanOrEqual(DOCUMENT_MAKE_CONCURRENCY);
    const hash = state.rows.get('df1')!.canonicalSha256;
    for (const s of served) {
      expect(s.ok && s.sha256).toBe(hash);
      expect(s.ok && sha256(await bytesOf(s.body.stream))).toBe(hash);
    }
  });

  it('an unknown document answers 409 and keeps no slot', async () => {
    expect(await serveCanonicalDocument('nope', { org: 'org:1', key: 'user:u1' })).toEqual({ ok: false, status: 409 });
  });
});

describe('an aborted request', () => {
  it('leaves the wait for a slot at once, opening nothing', async () => {
    process.env.DOCUMENT_READ_CONCURRENCY = '1';
    writeFileSync(join(sealedDir, 'e1.pdf'), randomBytes(1000));
    const held = await serveStoredPdf('sealed', 'e1.pdf', { org: 'org:1', key: 'user:u1' });
    const gone = new AbortController();
    const waiting = serveStoredPdf('sealed', 'e1.pdf', { org: 'org:1', key: 'user:u2', signal: gone.signal });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(documentReadsInFlight()).toEqual({ active: 1, waiting: 1 });
    const started = performance.now();
    gone.abort();
    expect(await waiting).toMatchObject({ ok: false });
    expect(performance.now() - started).toBeLessThan(50);
    expect(documentReadsInFlight()).toEqual({ active: 1, waiting: 0 });
    if (held.ok) held.body.discard();
  });

  it('stops hashing a large canonical copy partway and gives its slot back', async () => {
    const bytes = randomBytes(64 * 1024 * 1024);
    const hash = sha256(bytes);
    const row = seedLegacyDocument(state.rows, uploadsDir, 'big', await pdf('big'));
    mkdirSync(join(uploadsDir, 'orgr', 'canonical'), { recursive: true });
    writeFileSync(join(uploadsDir, 'orgr', 'canonical', `${hash}.pdf`), bytes);
    Object.assign(row, {
      canonicalStoragePath: `orgr/canonical/${hash}.pdf`,
      canonicalSha256: hash,
      canonicalVersion: 1,
      canonicalPageCount: 1,
      canonicalSealCost: { pages: 1, objects: 1, bytes: bytes.byteLength },
    });
    // How long the whole first pass takes, for comparison.
    const whole = performance.now();
    const served = await serveCanonicalDocument('big', { org: 'org:1', key: 'sign:r1' });
    const wholeMs = performance.now() - whole;
    if (served.ok) served.body.discard();

    const gone = new AbortController();
    const pending = serveCanonicalDocument('big', { org: 'org:1', key: 'sign:r1', signal: gone.signal });
    await new Promise((resolve) => setTimeout(resolve, Math.max(1, wholeMs / 10)));
    const started = performance.now();
    gone.abort();
    expect(await pending).toMatchObject({ ok: false });
    // Within a chunk or two of the abort, not after the rest of the file.
    expect(performance.now() - started).toBeLessThan(Math.max(20, wholeMs / 2));
    expect(documentReadsInFlight()).toEqual({ active: 0, waiting: 0 });
  }, 20_000);
});

describe('responses', () => {
  it('declares the length of a streamed body and carries Retry-After on a refusal', async () => {
    writeFileSync(join(sealedDir, 'e1.pdf'), randomBytes(1234));
    const served = await serveStoredPdf('sealed', 'e1.pdf', { org: 'org:1', key: 'user:u1' });
    if (!served.ok) throw new Error('not served');
    const res = storedPdfResponse(served.body, { 'content-type': 'application/pdf' });
    expect(res.headers.get('content-length')).toBe('1234');
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect((await res.arrayBuffer()).byteLength).toBe(1234);

    const limited = documentRefusalResponse({ ok: false, status: 429, retryAfterSeconds: 9 });
    expect([limited.status, limited.headers.get('retry-after'), await limited.text()]).toEqual([
      429,
      '9',
      'Too many requests. Try again shortly.',
    ]);
    expect(documentRefusalResponse({ ok: false, status: 409 }).headers.get('retry-after')).toBeNull();
  });
});

describe("the audit policy's key for a download that was not served", () => {
  it('names the artifact for every route, so earlier ones are found and repeats are thinned', async () => {
    const { EVENT_POLICY } = await import('../audit/chain-budget');
    const policy = EVENT_POLICY['envelope.download_not_served'];
    if (policy.kind !== 'thinned') throw new Error('not thinned');
    const key = (data?: Record<string, unknown>) =>
      JSON.stringify(policy.key({ envelopeId: 'e1', type: 'envelope.download_not_served', actorUserId: 'u1', data }));
    // As documents/serve.ts writes them: the sealed file, an item's upload, an item's canonical copy.
    const sealed = key({ artifact: 'sealed', reason: 'busy' });
    expect(sealed).toContain('"artifact"');
    expect(sealed).toBe(key({ artifact: 'sealed', reason: 'gone' }));
    expect(key({ itemId: 'i1', variant: 'original', reason: 'busy' })).toBe(key({ itemId: 'i1', variant: 'original', reason: 'error' }));
    expect(key({ itemId: 'i1', variant: 'original', reason: 'busy' })).not.toBe(key({ itemId: 'i1', variant: 'canonical', reason: 'busy' }));
    expect(key({ itemId: 'i1', variant: 'original', reason: 'busy' })).not.toBe(sealed);
    // With only a reason (what the sealed route once sent) the key asked for events with no
    // data at all, which a not-served event never is: every one was a "first".
    expect(key({ reason: 'busy' })).not.toBe(sealed);
    expect(policy).toMatchObject({ unrecordable: 'skip', actor: 'user' });
  });
});

