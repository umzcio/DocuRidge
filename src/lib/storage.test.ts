import { describe, it, expect, vi, beforeAll, afterAll, afterEach, beforeEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument, PDFHexString, PDFName } from 'pdf-lib';
import { buildBombPdf, doubleFlate } from './pdf/__fixtures__/bomb-pdf';
import { sharedImagePdf } from './pdf/__fixtures__/shared-resource-pdf';
import { sharedAnnotsPdf, sharedKidsFormPdf, wideFormPdf } from './pdf/__fixtures__/hostile-form-pdf';
import { encryptedPdf } from './pdf/__fixtures__/encrypted-pdf';
import { font, textPdf as flattenTextPdf } from './flatten/__fixtures__/flatten-pdfs';
/** An upload the flattener refuses: text in a font it does not embed. */
const unembedded = () => Buffer.from(flattenTextPdf(font('Calibri')));
import { CURRENT_CANONICAL_VERSION } from './pdf/canonical-result';

const uploadsDir = mkdtempSync(join(tmpdir(), 'docuridge-storage-test-'));

vi.mock('./env', () => ({
  getEnv: () => ({ MAX_UPLOAD_BYTES: 26214400, UPLOADS_DIR: uploadsDir }),
}));

const mocks = vi.hoisted(() => ({ decryptPdf: vi.fn() }));
vi.mock('./pdf/decrypt', async (orig) => ({
  ...(await orig<typeof import('./pdf/decrypt')>()),
  decryptPdf: mocks.decryptPdf,
}));
vi.mock('./pdf-worker/runner', async (orig) => {
  const actual = await orig<typeof import('./pdf-worker/runner')>();
  return { ...actual, runPdfJob: vi.fn(actual.runPdfJob) };
});

const { CanonicalIntegrityError, CanonicalUnavailableError, OUT_OF_TIME_MESSAGE, prepareUploadedPdf, readCanonicalPdf, saveUploadedPdf, UploadValidationError, writeCanonicalPdf } = await import('./storage');
const { requestDeadline } = await import('./request-deadline');
const { canonicalizeByFlattening } = await import('./flatten/canonicalize-job');
const { unembeddedFontMessage } = await import('./pdf/canonical-result');
const { runPdfJob, PdfWorkerError } = await import('./pdf-worker/runner');
const { residentBytesHeld, reserveResidentBytes } = await import('./resident-bytes');
const { createHash } = await import('node:crypto');

const MiB = 1024 * 1024;
const ORIGINAL_STREAM_CAP = process.env.PDF_MAX_DECODED_STREAM_BYTES;

describe('saveUploadedPdf decode limits', () => {
  beforeAll(() => {
    process.env.PDF_MAX_DECODED_STREAM_BYTES = String(1 * MiB);
  });

  afterAll(() => {
    if (ORIGINAL_STREAM_CAP === undefined) delete process.env.PDF_MAX_DECODED_STREAM_BYTES;
    else process.env.PDF_MAX_DECODED_STREAM_BYTES = ORIGINAL_STREAM_CAP;
    rmSync(uploadsDir, { recursive: true, force: true });
  });

  // PDFium decodes what it draws, inside its memory cap (flatten/pdfium.ts):
  // the version 6 decode budgets were pdf-lib's and no longer apply.
  it('rejects a page whose nested-FlateDecode contents decode past PDFium\'s memory cap as pdf_too_complex, and stores nothing', async () => {
    vi.stubEnv('PDF_FLATTEN_WASM_MB', '128');
    try {
      const bomb = buildBombPdf('contents', doubleFlate(256 * MiB));
      const err = await saveUploadedPdf({ orgId: 'org1', buffer: bomb, declaredMime: 'application/pdf' })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UploadValidationError);
      expect((err as InstanceType<typeof UploadValidationError>).code).toBe('pdf_too_complex');
      expect(readdirSync(uploadsDir)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('accepts an ordinary PDF', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]).drawRectangle({ x: 10, y: 10, width: 50, height: 50 });
    const stored = await saveUploadedPdf({
      orgId: 'org1',
      buffer: Buffer.from(await doc.save()),
      declaredMime: 'application/pdf',
    });
    expect(stored.relativePath).toMatch(/^org1\/[0-9a-f]{64}\.pdf$/);
  });
});

describe('saveUploadedPdf seal-time form caps', () => {
  async function uploadError(buffer: Buffer): Promise<unknown> {
    return saveUploadedPdf({ orgId: 'org2', buffer, declaredMime: 'application/pdf' }).catch((e: unknown) => e);
  }

  // PDFium reads a form however it is built; what bounds a hostile one is
  // the job's time limit (refused as too complex at upload) and the page cap.
  it('refuses a document past the page cap, sharing one /Annots array, as pdf_too_complex before drawing it', async () => {
    vi.stubEnv('PDF_MAX_PAGES', '100');
    try {
      const err = await uploadError(await sharedAnnotsPdf(500, 50));
      expect(err).toBeInstanceOf(UploadValidationError);
      expect((err as InstanceType<typeof UploadValidationError>).code).toBe('pdf_too_complex');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses a form whose fields take PDFium past the job\'s time limit as pdf_too_complex', async () => {
    vi.mocked(runPdfJob).mockRejectedValueOnce(new PdfWorkerError('timeout'));
    const err = await uploadError(await sharedKidsFormPdf(16));
    expect(err).toBeInstanceOf(UploadValidationError);
    expect((err as InstanceType<typeof UploadValidationError>).code).toBe('pdf_too_complex');
  });

  it('accepts a form whose widget is on no page: PDFium draws nothing for it, so nothing is lost', async () => {
    const doc = await PDFDocument.load(await wideFormPdf(1));
    doc.getPage(0).node.delete(PDFName.of('Annots')); // the widget is on no page
    const err = await uploadError(Buffer.from(await doc.save({ updateFieldAppearances: false })));
    expect(err).not.toBeInstanceOf(Error);
  });

  it('accepts an ordinary form-bearing PDF', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const field = doc.getForm().createTextField('name');
    field.setText('Jane Signer');
    field.addToPage(page, { x: 50, y: 600, width: 200, height: 24 });
    const stored = await saveUploadedPdf({
      orgId: 'org2', buffer: Buffer.from(await doc.save()), declaredMime: 'application/pdf',
    });
    expect(stored.relativePath).toMatch(/^org2\/[0-9a-f]{64}\.pdf$/);
  });
});

describe('saveUploadedPdf seal-cost caps', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  async function uploadCode(buffer: Buffer): Promise<string | undefined> {
    const err = await saveUploadedPdf({ orgId: 'org3', buffer, declaredMime: 'application/pdf' }).catch((e: unknown) => e);
    if (err === undefined || !(err instanceof Error)) return undefined;
    expect(err).toBeInstanceOf(UploadValidationError);
    return (err as InstanceType<typeof UploadValidationError>).code;
  }

  it('refuses thousands of tiny pages sharing one image over the page cap', async () => {
    expect(await uploadCode(await sharedImagePdf(2500, 64 * 1024))).toBe('pdf_too_complex');
  });

  it('accepts many pages sharing one large image, counting it once as sealing copies it', async () => {
    // 200 pages x 1 MiB would be 200 MiB if counted per page, over the 128 MiB cap.
    expect(await uploadCode(await sharedImagePdf(200, 1024 * 1024))).toBeUndefined();
  });

  it('refuses a document whose flattened copy holds more stream bytes than PDF_MAX_SEAL_BYTES', async () => {
    vi.stubEnv('PDF_MAX_SEAL_BYTES', String(2048));
    expect(await uploadCode(await sharedImagePdf(3, 1024 * 1024))).toBe('pdf_too_complex');
  });

  it('refuses a document whose pages reach more objects than PDF_MAX_SEAL_OBJECTS', async () => {
    vi.stubEnv('PDF_MAX_SEAL_OBJECTS', '200');
    expect(await uploadCode(await sharedImagePdf(100, 1024))).toBe('pdf_too_complex');
  });
});

describe('saveUploadedPdf worker integration', () => {
  const realRun = vi.mocked(runPdfJob).getMockImplementation()!;
  beforeEach(() => { vi.mocked(runPdfJob).mockClear(); });
  afterEach(() => {
    vi.mocked(runPdfJob).mockReset();
    vi.mocked(runPdfJob).mockImplementation(realRun);
    mocks.decryptPdf.mockReset();
  });

  async function ordinary(): Promise<Buffer> {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    return Buffer.from(await doc.save());
  }

  it('an encrypted upload is canonicalized from the decrypted bytes', async () => {
    // A really encrypted file (AES, empty user password): the first job refuses it as encrypted.
    const original = Buffer.from(await encryptedPdf('aes'));
    const decrypted = await ordinary();
    mocks.decryptPdf.mockResolvedValue(decrypted);
    const stored = await saveUploadedPdf({ orgId: 'org4', buffer: original, declaredMime: 'application/pdf' });
    expect(mocks.decryptPdf).toHaveBeenCalledTimes(1);
    expect(mocks.decryptPdf).toHaveBeenCalledWith(original, { maxOutputBytes: 2 * 26214400 });
    const jobs = vi.mocked(runPdfJob).mock.calls;
    expect(jobs.map(([kind]) => kind)).toEqual(['canonicalize', 'canonicalize']);
    // Both are the uploader's organisation's jobs: its share of the workers and its turn go by that.
    expect(jobs.map((job) => job[2])).toEqual([{ caller: 'org4', forSeal: undefined }, { caller: 'org4', forSeal: undefined }]);
    expect(Buffer.from((jobs[1]![1] as { bytes: Uint8Array }).bytes).equals(decrypted)).toBe(true);
    // The original stored is the decrypted one, as before.
    expect(stored.sha256).toBe(createHash('sha256').update(decrypted).digest('hex'));
    expect(stored.sizeBytes).toBe(decrypted.length);
    expect(readFileSync(stored.storagePath).equals(decrypted)).toBe(true);
    // The canonical copy is the decrypted bytes' canonical form.
    const expected = await canonicalizeByFlattening(decrypted);
    if (!expected.ok) throw new Error('fixture did not canonicalize');
    expect(readFileSync(join(uploadsDir, stored.canonical.relativePath)).equals(Buffer.from(expected.bytes))).toBe(true);
  });

  it('a worker timeout is refused as too complex', async () => {
    vi.mocked(runPdfJob).mockRejectedValue(new PdfWorkerError('timeout'));
    const err = await saveUploadedPdf({ orgId: 'org4', buffer: await ordinary(), declaredMime: 'application/pdf' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadValidationError);
    expect((err as InstanceType<typeof UploadValidationError>).code).toBe('pdf_too_complex');
  });

  describe('under a request\'s overall time limit', () => {
    afterEach(() => { vi.unstubAllEnvs(); });

    it('cuts the wait for a worker, and the job\'s time limit, to the time the request has left', async () => {
      await prepareUploadedPdf(await ordinary(), { orgId: 'org4', deadline: requestDeadline(10_000) });
      const opts = vi.mocked(runPdfJob).mock.calls[0]![2] as { queueMs: number; timeoutMs: number };
      expect(opts.queueMs).toBeGreaterThan(9_000);
      expect(opts.queueMs).toBeLessThanOrEqual(10_000);
      expect(opts.timeoutMs).toBeGreaterThan(9_000);
      expect(opts.timeoutMs).toBeLessThanOrEqual(10_000);
      // With more time left than they need, they keep their own limits (30 s each by default).
      vi.mocked(runPdfJob).mockClear();
      await prepareUploadedPdf(await ordinary(), { orgId: 'org4', deadline: requestDeadline(100_000) });
      expect(vi.mocked(runPdfJob).mock.calls[0]![2]).toMatchObject({ queueMs: 30_000, timeoutMs: 30_000 });
    });

    it('refuses a job stopped by the request\'s time running out as out of time, not as too complex', async () => {
      vi.mocked(runPdfJob).mockRejectedValue(new PdfWorkerError('timeout'));
      const before = residentBytesHeld();
      const err = await prepareUploadedPdf(await ordinary(), { orgId: 'org4', deadline: requestDeadline(5_000) }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UploadValidationError);
      expect(err).toMatchObject({ code: 'busy', message: OUT_OF_TIME_MESSAGE });
      expect(residentBytesHeld()).toBe(before);
      // A job that had its whole time limit and ran out is still a verdict on the file.
      const own = await prepareUploadedPdf(await ordinary(), { orgId: 'org4', deadline: requestDeadline(100_000) }).catch((e: unknown) => e);
      expect(own).toMatchObject({ code: 'pdf_too_complex' });
    });

    it('starts nothing once the time is up', async () => {
      const before = residentBytesHeld();
      const err = await prepareUploadedPdf(await ordinary(), { orgId: 'org4', deadline: requestDeadline(0) }).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'busy', message: OUT_OF_TIME_MESSAGE });
      expect(runPdfJob).not.toHaveBeenCalled();
      expect(residentBytesHeld()).toBe(before);
    });

    it('waits for room in the resident budget no longer than the time left', async () => {
      // 600 MiB, 100 of them kept for seals; another organisation holds 400, so an upload's 128 does not fit.
      vi.stubEnv('PDF_RESIDENT_BYTES', String(600 * MiB));
      vi.stubEnv('PDF_WORKER_QUEUE_MS', '60000');
      const other = await reserveResidentBytes(400 * MiB - residentBytesHeld(), 10, { caller: 'another-org' });
      try {
        const started = performance.now();
        const err = await prepareUploadedPdf(await ordinary(), { orgId: 'org4', deadline: requestDeadline(50) }).catch((e: unknown) => e);
        expect(err).toMatchObject({ code: 'busy', message: 'DocuRidge is busy processing other documents. Try again in a minute.' });
        expect(performance.now() - started).toBeLessThan(5_000);
        expect(runPdfJob).not.toHaveBeenCalled();
      } finally {
        other.release();
      }
    });

    it('cuts qpdf\'s wait and time limit too, and a decrypt stopped by the time running out is not called unreadable', async () => {
      const original = Buffer.from(await encryptedPdf('aes'));
      mocks.decryptPdf.mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 80));
        throw new Error('Command failed: killed');
      });
      const err = await prepareUploadedPdf(original, { orgId: 'org4', deadline: requestDeadline(60) }).catch((e: unknown) => e);
      const [, opts] = mocks.decryptPdf.mock.calls[0]! as [Buffer, { queueMs: number; timeoutMs: number }];
      expect(opts.queueMs).toBeLessThanOrEqual(60);
      expect(opts.timeoutMs).toBeLessThanOrEqual(60);
      expect(err).toMatchObject({ code: 'busy', message: OUT_OF_TIME_MESSAGE });
    });
  });

  it('a busy worker stores nothing', async () => {
    vi.mocked(runPdfJob).mockRejectedValue(new PdfWorkerError('busy'));
    const err = await saveUploadedPdf({ orgId: 'orgbusy', buffer: await ordinary(), declaredMime: 'application/pdf' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadValidationError);
    expect((err as InstanceType<typeof UploadValidationError>).code).toBe('busy');
    expect(existsSync(join(uploadsDir, 'orgbusy'))).toBe(false);
  });

  it('a busy worker gives the busy message', async () => {
    vi.mocked(runPdfJob).mockRejectedValue(new PdfWorkerError('busy'));
    const err = await saveUploadedPdf({ orgId: 'org4', buffer: await ordinary(), declaredMime: 'application/pdf' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadValidationError);
    expect((err as InstanceType<typeof UploadValidationError>).code).toBe('busy');
    expect((err as Error).message).toBe('DocuRidge is busy processing other documents. Try again in a minute.');
  });

  it('an unavailable worker gives the busy message', async () => {
    vi.mocked(runPdfJob).mockRejectedValue(new PdfWorkerError('unavailable'));
    const err = await saveUploadedPdf({ orgId: 'org4', buffer: await ordinary(), declaredMime: 'application/pdf' }).catch((e: unknown) => e);
    expect((err as InstanceType<typeof UploadValidationError>).code).toBe('busy');
  });

  it('a decrypted output over the upload cap is refused as too large and stores nothing', async () => {
    const { QpdfOutputTooLargeError } = await import('./pdf/decrypt');
    mocks.decryptPdf.mockRejectedValue(new QpdfOutputTooLargeError(26214400));
    const err = await saveUploadedPdf({ orgId: 'orgbig', buffer: Buffer.from(await encryptedPdf('aes')), declaredMime: 'application/pdf' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadValidationError);
    expect((err as InstanceType<typeof UploadValidationError>).code).toBe('too_large');
    expect(existsSync(join(uploadsDir, 'orgbig'))).toBe(false);
  });

  it('a qpdf warning exit (3) refuses the upload as unreadable and stores nothing', async () => {
    // What execFile rejects with when qpdf warns (e.g. it rebuilt a damaged xref) and exits 3.
    mocks.decryptPdf.mockRejectedValue(
      Object.assign(new Error('Command failed: qpdf'), { code: 3, stderr: 'WARNING: file is damaged; reconstructing xref table\n' }),
    );
    const err = await saveUploadedPdf({ orgId: 'orgwarn', buffer: Buffer.from(await encryptedPdf('aes')), declaredMime: 'application/pdf' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadValidationError);
    expect((err as InstanceType<typeof UploadValidationError>).code).toBe('unreadable_pdf');
    expect(existsSync(join(uploadsDir, 'orgwarn'))).toBe(false);
  });

  it('a full qpdf queue is refused as busy', async () => {
    const { QpdfBusyError } = await import('./pdf/decrypt');
    mocks.decryptPdf.mockRejectedValue(new QpdfBusyError());
    const err = await saveUploadedPdf({ orgId: 'orgbusy', buffer: Buffer.from(await encryptedPdf('aes')), declaredMime: 'application/pdf' })
      .catch((e: unknown) => e);
    expect((err as InstanceType<typeof UploadValidationError>).code).toBe('busy');
    expect(existsSync(join(uploadsDir, 'orgbusy'))).toBe(false);
  });

  it('decrypted bytes that still report encrypted get the old unreadable text', async () => {
    mocks.decryptPdf.mockResolvedValue(await ordinary());
    vi.mocked(runPdfJob).mockResolvedValue({ ok: false, key: 'encrypted', version: CURRENT_CANONICAL_VERSION });
    const err = await saveUploadedPdf({ orgId: 'org4', buffer: await ordinary(), declaredMime: 'application/pdf' }).catch((e: unknown) => e);
    expect((err as InstanceType<typeof UploadValidationError>).code).toBe('unreadable_pdf');
    expect((err as Error).message).toBe('PDF file looks corrupted or unreadable. Try re-saving from your PDF tool and uploading again.');
  });

  const okCost = { pages: 1, objects: 5, bytes: 100 };
  const okBytes = new Uint8Array(Buffer.from('%PDF-1.7\n%%EOF\n'));
  it.each([
    ['a missing sealCost', { ok: true, bytes: okBytes, pageCount: 1, version: CURRENT_CANONICAL_VERSION }],
    ['missing bytes', { ok: true, pageCount: 1, sealCost: okCost, version: CURRENT_CANONICAL_VERSION }],
    ['bytes that are not a PDF', { ok: true, bytes: new Uint8Array([1, 2, 3]), pageCount: 1, sealCost: okCost, version: CURRENT_CANONICAL_VERSION }],
    ['a negative cost', { ok: true, bytes: okBytes, pageCount: 1, sealCost: { ...okCost, bytes: -1 }, version: CURRENT_CANONICAL_VERSION }],
    ['a NaN cost', { ok: true, bytes: okBytes, pageCount: 1, sealCost: { ...okCost, objects: NaN }, version: CURRENT_CANONICAL_VERSION }],
    ['pageCount 0', { ok: true, bytes: okBytes, pageCount: 0, sealCost: { ...okCost, pages: 0 }, version: CURRENT_CANONICAL_VERSION }],
    ['pages not matching pageCount', { ok: true, bytes: okBytes, pageCount: 2, sealCost: okCost, version: CURRENT_CANONICAL_VERSION }],
    ['an over-cap forged cost', { ok: true, bytes: okBytes, pageCount: 1, sealCost: { ...okCost, bytes: 1e12 }, version: CURRENT_CANONICAL_VERSION }],
    ['an unknown key', { ok: false, key: 'weird', message: 'boo', version: CURRENT_CANONICAL_VERSION }],
    ['a non-object', 'ok'],
  ])('refuses %s from the worker as too complex', async (_n, out) => {
    vi.mocked(runPdfJob).mockResolvedValue(out as never);
    const err = await saveUploadedPdf({ orgId: 'org4', buffer: await ordinary(), declaredMime: 'application/pdf' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadValidationError);
    expect((err as InstanceType<typeof UploadValidationError>).code).toBe('pdf_too_complex');
  });

  it('never shows a forged worker message', async () => {
    vi.mocked(runPdfJob).mockResolvedValue({ ok: false, key: 'unreadable_pdf', message: 'FORGED', version: CURRENT_CANONICAL_VERSION } as never);
    const err = await saveUploadedPdf({ orgId: 'org4', buffer: await ordinary(), declaredMime: 'application/pdf' }).catch((e: unknown) => e);
    expect((err as Error).message).not.toContain('FORGED');
    expect((err as Error).message).toMatch(/corrupted or unreadable/);
    vi.mocked(runPdfJob).mockResolvedValue({ ok: false, key: 'unsupported_form', message: 'FORGED '.repeat(100) + 'flattened PDF', version: CURRENT_CANONICAL_VERSION });
    const err2 = await saveUploadedPdf({ orgId: 'org4', buffer: await ordinary(), declaredMime: 'application/pdf' }).catch((e: unknown) => e);
    expect((err2 as Error).message).not.toContain('FORGED');
  });

  it('shows a fixed unreadable text, not the child\'s, when the canonicalize job itself fails', async () => {
    vi.mocked(runPdfJob).mockRejectedValue(new Error('TypeError at /app/pdf-worker.cjs:1:2 secret-ish child text'));
    const err = await saveUploadedPdf({ orgId: 'org4', buffer: await ordinary(), declaredMime: 'application/pdf' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadValidationError);
    expect((err as InstanceType<typeof UploadValidationError>).code).toBe('unreadable_pdf');
    expect((err as Error).message).toBe('PDF file looks corrupted or unreadable. Try re-saving from your PDF tool and uploading again.');
  });

  it('shows "PDF has no pages." for a zero-page upload', async () => {
    const empty = await PDFDocument.create();
    const bytes = Buffer.from(await empty.save({ addDefaultPage: false }));
    const err = await saveUploadedPdf({ orgId: 'org4', buffer: bytes, declaredMime: 'application/pdf' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadValidationError);
    expect((err as InstanceType<typeof UploadValidationError>).code).toBe('unreadable_pdf');
    expect((err as Error).message).toBe('PDF has no pages.');
  });

  it('keeps a short flattened-PDF form message', async () => {
    vi.mocked(runPdfJob).mockResolvedValue({ ok: false, key: 'unsupported_form', message: 'Use a flattened PDF please', version: CURRENT_CANONICAL_VERSION });
    const err = await saveUploadedPdf({ orgId: 'org4', buffer: await ordinary(), declaredMime: 'application/pdf' }).catch((e: unknown) => e);
    expect((err as Error).message).toBe('Use a flattened PDF please');
  });
});

describe('prepareUploadedPdf (the canonical copy a sender reviews before saving)', () => {
  afterEach(() => { mocks.decryptPdf.mockReset(); });
  const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
  async function textPdf(id?: string): Promise<Buffer> {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]).drawText('Terms', { x: 50, y: 700 });
    // A trailer /ID, as qpdf writes a fresh one on every decrypt.
    if (id) doc.context.trailerInfo.ID = doc.context.obj([PDFHexString.of(id), PDFHexString.of(id)]);
    return Buffer.from(await doc.save());
  }
  async function refusal(run: () => Promise<unknown>): Promise<{ code: string; message: string }> {
    const err = await run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadValidationError);
    const { code, message } = err as InstanceType<typeof UploadValidationError>;
    return { code, message };
  }

  it('stores nothing, and gives the canonical copy saveUploadedPdf then stores, byte for byte', async () => {
    const source = await textPdf();
    const prepared = await prepareUploadedPdf(source);
    expect(existsSync(join(uploadsDir, 'org9'))).toBe(false);
    expect(prepared.canonical.sha256).toBe(sha(prepared.canonical.bytes));

    const stored = await saveUploadedPdf({ orgId: 'org9', buffer: source, declaredMime: 'application/pdf' });
    expect(stored.canonical.sha256).toBe(prepared.canonical.sha256);
    expect(stored.canonical.pageCount).toBe(prepared.canonical.pageCount);
    expect(stored.canonical.sealCost).toEqual(prepared.canonical.sealCost);
    expect(readFileSync(join(uploadsDir, stored.canonical.relativePath)).equals(Buffer.from(prepared.canonical.bytes))).toBe(true);
  });

  it('is deterministic: the same upload gives the same canonical sha256 every time', async () => {
    const source = await textPdf();
    const shas = new Set<string>();
    for (let i = 0; i < 3; i++) shas.add((await prepareUploadedPdf(source)).canonical.sha256);
    expect(shas.size).toBe(1);
  });

  it('ignores the trailer /ID, so decrypting an encrypted upload twice gives the same canonical copy', async () => {
    // Uploads that differ only in their trailer /ID canonicalize alike...
    const a = await prepareUploadedPdf(await textPdf('aa'.repeat(16)));
    const b = await prepareUploadedPdf(await textPdf('bb'.repeat(16)));
    expect(b.canonical.sha256).toBe(a.canonical.sha256);
    // ...so the copy reviewed and the copy stored match for an encrypted
    // upload even though qpdf's output differs run to run.
    const encrypted = Buffer.from(await encryptedPdf('aes'));
    mocks.decryptPdf.mockResolvedValueOnce(await textPdf('cc'.repeat(16))).mockResolvedValueOnce(await textPdf('dd'.repeat(16)));
    const reviewed = await prepareUploadedPdf(encrypted);
    const stored = await saveUploadedPdf({ orgId: 'org9', buffer: encrypted, declaredMime: 'application/pdf' });
    expect(mocks.decryptPdf).toHaveBeenCalledTimes(2);
    expect(stored.canonical.sha256).toBe(reviewed.canonical.sha256);
  });

  it('refuses what saveUploadedPdf refuses, with the same code and message, and stores nothing', async () => {
    const big = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(26214400)]);
    for (const buffer of [Buffer.from('not a pdf'), big, unembedded()]) {
      const previewed = await refusal(() => prepareUploadedPdf(buffer));
      expect(existsSync(join(uploadsDir, 'org10'))).toBe(false);
      expect(await refusal(() => saveUploadedPdf({ orgId: 'org10', buffer, declaredMime: 'application/pdf' }))).toEqual(previewed);
    }
  });
});

describe('the canonical bytes a process holds (resident-bytes.ts)', () => {
  const saved = { resident: process.env.PDF_RESIDENT_BYTES, seal: process.env.PDF_MAX_SEAL_BYTES, queue: process.env.PDF_WORKER_QUEUE_MS };
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  afterEach(() => {
    restore('PDF_RESIDENT_BYTES', saved.resident);
    restore('PDF_MAX_SEAL_BYTES', saved.seal);
    restore('PDF_WORKER_QUEUE_MS', saved.queue);
    mocks.decryptPdf.mockReset();
    vi.mocked(runPdfJob).mockImplementation(realRun);
  });
  const realRun = vi.mocked(runPdfJob).getMockImplementation()!;
  async function onePage(text: string): Promise<Buffer> {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]).drawText(text, { x: 50, y: 700 });
    return Buffer.from(await doc.save());
  }

  it('counts a prepared copy until it is released, at its own size', async () => {
    const before = residentBytesHeld();
    const prepared = await prepareUploadedPdf(await onePage('held'));
    expect(residentBytesHeld() - before).toBe(prepared.canonical.bytes.byteLength);
    prepared.release();
    prepared.release();
    expect(residentBytesHeld()).toBe(before);
  });

  it('counts a decrypted copy too', async () => {
    const before = residentBytesHeld();
    const decrypted = await onePage('decrypted');
    mocks.decryptPdf.mockResolvedValueOnce(decrypted);
    const prepared = await prepareUploadedPdf(Buffer.from(await encryptedPdf('aes')));
    expect(residentBytesHeld() - before).toBe(prepared.canonical.bytes.byteLength + decrypted.byteLength);
    prepared.release();
    expect(residentBytesHeld()).toBe(before);
  });

  it('releases on a refusal, on a worker failure, and after saveUploadedPdf stores its own copy', async () => {
    const before = residentBytesHeld();
    await expect(prepareUploadedPdf(unembedded())).rejects.toBeInstanceOf(UploadValidationError);
    expect(residentBytesHeld()).toBe(before);
    vi.mocked(runPdfJob).mockRejectedValueOnce(new PdfWorkerError('busy'));
    await expect(prepareUploadedPdf(await onePage('busy'))).rejects.toMatchObject({ code: 'busy' });
    expect(residentBytesHeld()).toBe(before);
    vi.mocked(runPdfJob).mockRejectedValueOnce(new TypeError('a bug'));
    await expect(prepareUploadedPdf(await onePage('bug'))).rejects.toMatchObject({ code: 'unreadable_pdf' });
    expect(residentBytesHeld()).toBe(before);
    await saveUploadedPdf({ orgId: 'org11', buffer: await onePage('saved'), declaredMime: 'application/pdf' });
    expect(residentBytesHeld()).toBe(before);
  });

  it('reserves the largest copy a job may return before it runs, and refuses as busy when that does not fit in time', async () => {
    process.env.PDF_MAX_SEAL_BYTES = String(MiB);
    process.env.PDF_RESIDENT_BYTES = String(residentBytesHeld() + 2 * MiB);
    process.env.PDF_WORKER_QUEUE_MS = '50';
    // Another organisation's, so that it is the budget that is short and not this uploader's share of it.
    const held = await reserveResidentBytes(1.5 * MiB, 10, { caller: 'org-holding' });
    vi.mocked(runPdfJob).mockClear();
    const err = await prepareUploadedPdf(await onePage('waits'), { orgId: 'org-waiting' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadValidationError);
    expect(err).toMatchObject({ code: 'busy', message: 'DocuRidge is busy processing other documents. Try again in a minute.' });
    // Refused before any job ran.
    expect(runPdfJob).not.toHaveBeenCalled();
    held.release();
  });

  it('keeps parallel preparations within the ceiling: the rest wait for a release', async () => {
    process.env.PDF_MAX_SEAL_BYTES = String(MiB);
    const base = residentBytesHeld();
    process.env.PDF_RESIDENT_BYTES = String(base + 3 * MiB);
    process.env.PDF_WORKER_QUEUE_MS = '5000';
    let running = 0;
    let peakRunning = 0;
    let peakHeld = 0;
    vi.mocked(runPdfJob).mockImplementation(async (...args) => {
      running++;
      peakRunning = Math.max(peakRunning, running);
      peakHeld = Math.max(peakHeld, residentBytesHeld() - base);
      try {
        return await realRun(...args);
      } finally {
        running--;
      }
    });
    const sources = await Promise.all(Array.from({ length: 8 }, (_, i) => onePage(`parallel ${i}`)));
    // Each request holds its copy for a while, as the builder does, then lets it go.
    await Promise.all(sources.map(async (source) => {
      const prepared = await prepareUploadedPdf(source);
      await new Promise((r) => setTimeout(r, 20));
      prepared.release();
    }));
    expect(peakRunning).toBeLessThanOrEqual(3);
    expect(peakHeld).toBeLessThanOrEqual(3 * MiB);
    expect(residentBytesHeld()).toBe(base);
  });
});

describe('saveUploadedPdf canonical copy', () => {
  async function pages(count: number): Promise<Buffer> {
    const doc = await PDFDocument.create();
    for (let i = 0; i < count; i++) doc.addPage([612, 792]).drawText(`Page ${i + 1}`, { x: 50, y: 700 });
    return Buffer.from(await doc.save());
  }
  const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

  it('saveUploadedPdf stores the original and a canonical copy', async () => {
    const source = await pages(2);
    const stored = await saveUploadedPdf({ orgId: 'org5', buffer: source, declaredMime: 'application/pdf' });
    expect(readFileSync(stored.storagePath).equals(source)).toBe(true);
    expect(stored.canonical.relativePath).toBe(`org5/canonical/${stored.canonical.sha256}.pdf`);
    const canonicalPath = join(uploadsDir, stored.canonical.relativePath);
    const canonical = readFileSync(canonicalPath);
    expect(sha(canonical)).toBe(stored.canonical.sha256);
    expect(canonical.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(canonical.equals(source)).toBe(false);
    expect(statSync(canonicalPath).mode & 0o777).toBe(0o600);
    expect(stored.canonical.pageCount).toBe(2);
    expect(stored.canonical.sealCost.pages).toBe(2);
    // No temporary file is left beside it.
    expect(readdirSync(join(uploadsDir, 'org5', 'canonical'))).toEqual([`${stored.canonical.sha256}.pdf`]);
  });

  it('an upload in a font it does not embed is refused with the message naming the font', async () => {
    const err = await saveUploadedPdf({ orgId: 'org6', buffer: unembedded(), declaredMime: 'application/pdf' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadValidationError);
    expect((err as InstanceType<typeof UploadValidationError>).code).toBe('unsupported_content');
    expect((err as Error).message).toBe(unembeddedFontMessage('Calibri'));
    expect((err as Error).message).toContain('(Calibri)');
    expect(existsSync(join(uploadsDir, 'org6'))).toBe(false);
  });

  it('writeCanonicalPdf keeps an existing file as it is', async () => {
    const bytes = new Uint8Array(await pages(1));
    const first = await writeCanonicalPdf({ orgId: 'org7', bytes });
    const again = await writeCanonicalPdf({ orgId: 'org7', bytes });
    expect(again).toEqual(first);
    expect(first).toEqual({ relativePath: `org7/canonical/${sha(bytes)}.pdf`, sha256: sha(bytes), sizeBytes: bytes.byteLength });
    expect(readdirSync(join(uploadsDir, 'org7', 'canonical'))).toEqual([`${sha(bytes)}.pdf`]);
  });

  it('writeCanonicalPdf refuses an org id that is not a plain id', async () => {
    await expect(writeCanonicalPdf({ orgId: '../x', bytes: new Uint8Array(await pages(1)) })).rejects.toThrow(/Invalid orgId/);
  });

  it('readCanonicalPdf refuses a file whose bytes no longer match', async () => {
    const stored = await saveUploadedPdf({ orgId: 'org8', buffer: await pages(1), declaredMime: 'application/pdf' });
    const doc = { storagePath: stored.canonical.relativePath, sha256: stored.canonical.sha256 };
    expect(sha(await readCanonicalPdf(doc))).toBe(stored.canonical.sha256);

    writeFileSync(join(uploadsDir, doc.storagePath), Buffer.from('%PDF-1.7\nnot the same bytes'));
    await expect(readCanonicalPdf(doc)).rejects.toBeInstanceOf(CanonicalUnavailableError);
    // Told apart from a missing file, so callers can log it.
    await expect(readCanonicalPdf(doc)).rejects.toBeInstanceOf(CanonicalIntegrityError);
  });

  it('readCanonicalPdf hashes a large copy in slices, giving way to other work, and still checks every byte', async () => {
    // Larger than one slice (4 MiB), and not a whole number of them.
    const bytes = Buffer.alloc(9 * MiB + 17, 7);
    const written = await writeCanonicalPdf({ orgId: 'org8', bytes });
    const doc = { storagePath: written.relativePath, sha256: written.sha256 };
    let turns = 0;
    const ticking = setInterval(() => turns++, 0);
    const read = await readCanonicalPdf(doc);
    clearInterval(ticking);
    expect(read.equals(bytes)).toBe(true);
    expect(turns).toBeGreaterThan(0);

    // One changed byte in the last slice is another file.
    bytes[bytes.length - 1] = 8;
    writeFileSync(join(uploadsDir, doc.storagePath), bytes);
    await expect(readCanonicalPdf(doc)).rejects.toBeInstanceOf(CanonicalIntegrityError);
  });

  it('readCanonicalPdf refuses a missing file and a path outside the uploads root', async () => {
    await expect(readCanonicalPdf({ storagePath: `org9/canonical/${'0'.repeat(64)}.pdf`, sha256: '0'.repeat(64) }))
      .rejects.toBeInstanceOf(CanonicalUnavailableError);
    await expect(readCanonicalPdf({ storagePath: '../../etc/passwd', sha256: '0'.repeat(64) }))
      .rejects.toBeInstanceOf(CanonicalUnavailableError);
    await expect(readCanonicalPdf({ storagePath: `org9/canonical/${'0'.repeat(64)}.pdf`, sha256: '0'.repeat(64) }))
      .rejects.not.toBeInstanceOf(CanonicalIntegrityError);
  });
});

// pdf-lib logs "Invalid object ref" for the bomb fixtures' dangling objects; expected noise.
let warnSpy: ReturnType<typeof vi.spyOn> | undefined;
beforeEach(() => {
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  warnSpy?.mockRestore();
});
