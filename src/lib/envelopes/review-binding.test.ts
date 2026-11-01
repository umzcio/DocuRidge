import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';

// The sender reviews the canonical copy `previewEnvelopeFile` makes, and
// `addEnvelopeFile` must store exactly those bytes.

const uploadsDir = mkdtempSync(join(tmpdir(), 'docuridge-review-binding-'));

const mocks = vi.hoisted(() => ({
  createFile: vi.fn(),
  createItem: vi.fn(),
  recordEvent: vi.fn(),
}));

vi.mock('../env', () => ({ getEnv: () => ({ MAX_UPLOAD_BYTES: 26214400, UPLOADS_DIR: uploadsDir }) }));
vi.mock('../prisma', () => ({
  prisma: {
    envelope: {
      findFirst: async () => ({ id: 'env1', orgId: 'org1', createdById: 'u1', status: 'DRAFT' }),
    },
    envelopeItem: {
      findMany: async () => [],
      aggregate: async () => ({ _max: { order: 0 } }),
      create: mocks.createItem,
    },
    documentFile: { create: mocks.createFile },
  },
}));
vi.mock('../audit/envelope', () => ({ recordEnvelopeEvent: mocks.recordEvent }));
vi.mock('../pdf-worker/runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pdf-worker/runner')>();
  return { ...actual, runPdfJob: vi.fn(actual.runPdfJob) };
});

import { addEnvelopeFile, previewEnvelopeFile } from './service';
import { CHANGED_SINCE_REVIEW_MESSAGE, UploadValidationError, prepareUploadedPdf, saveUploadedPdf } from '../storage';
import { AuthorizationError } from '../authz/can';
import { runPdfJob } from '../pdf-worker/runner';
import { residentBytesHeld } from '../resident-bytes';

const ctx = { userId: 'u1', orgId: 'org1', role: 'ADMIN' as const };
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

async function contract(pages = 2): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([612, 792]).drawText(`Clause ${i + 1}`, { x: 50, y: 700 });
  return Buffer.from(await doc.save());
}

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  rmSync(join(uploadsDir, 'org1'), { recursive: true, force: true });
  mocks.createFile.mockResolvedValue({ id: 'df1' });
  mocks.createItem.mockImplementation(async ({ data }: { data: { pageCount: number } }) => ({ id: 'i1', pageCount: data.pageCount }));
});
afterAll(() => rmSync(uploadsDir, { recursive: true, force: true }));

describe('previewEnvelopeFile', () => {
  it('returns the canonical copy and its sha256, and stores nothing', async () => {
    const preview = await previewEnvelopeFile({ ctx, buffer: await contract() });

    expect(preview.sha256).toBe(sha(preview.bytes));
    expect(preview.pageCount).toBe(2);
    expect(Buffer.from(preview.bytes).subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(readdirSync(uploadsDir)).toEqual([]);
    expect(mocks.createFile).not.toHaveBeenCalled();
    expect(mocks.recordEvent).not.toHaveBeenCalled();
  });

  it('is the copy addEnvelopeFile stores for the same upload', async () => {
    const buffer = await contract();
    const preview = await previewEnvelopeFile({ ctx, buffer });

    await addEnvelopeFile({
      ctx, envelopeId: 'env1', buffer, declaredMime: 'application/pdf', filename: 'contract.pdf',
      reviewedCanonicalSha256: preview.sha256,
    });

    expect(mocks.createFile).toHaveBeenCalledWith({ data: expect.objectContaining({ canonicalSha256: preview.sha256 }) });
    expect(mocks.createItem).toHaveBeenCalledOnce();
  });

  it('refuses a role that cannot create envelopes before any worker job', async () => {
    const err = await previewEnvelopeFile({ ctx: { ...ctx, role: 'VIEWER' }, buffer: await contract() }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(AuthorizationError);
    expect(runPdfJob).not.toHaveBeenCalled();
  });

  it('refuses what the save path refuses, with its code and message', async () => {
    for (const buffer of [Buffer.from('not a pdf'), Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(32)])]) {
      const previewed = await previewEnvelopeFile({ ctx, buffer }).catch((e: unknown) => e);
      const saved = await saveUploadedPdf({ orgId: 'org1', buffer, declaredMime: 'application/pdf' }).catch((e: unknown) => e);
      expect(previewed).toBeInstanceOf(UploadValidationError);
      expect({ code: (previewed as UploadValidationError).code, message: (previewed as Error).message })
        .toEqual({ code: (saved as UploadValidationError).code, message: (saved as Error).message });
    }
    expect(readdirSync(uploadsDir)).toEqual([]);
  });

  it('refuses a document that alone exceeds the envelope-wide caps, as the save path would', async () => {
    vi.stubEnv('PDF_MAX_ENVELOPE_PAGES', '1');

    const err = await previewEnvelopeFile({ ctx, buffer: await contract(2) }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UploadValidationError);
    expect((err as UploadValidationError).code).toBe('envelope_too_complex');
  });

  it('keeps its copy counted until the caller releases it, and holds nothing after a refusal', async () => {
    const before = residentBytesHeld();
    const preview = await previewEnvelopeFile({ ctx, buffer: await contract() });
    expect(residentBytesHeld() - before).toBe(preview.bytes.byteLength);
    preview.release();
    expect(residentBytesHeld()).toBe(before);
    vi.stubEnv('PDF_MAX_ENVELOPE_PAGES', '1');
    await expect(previewEnvelopeFile({ ctx, buffer: await contract(2) })).rejects.toBeInstanceOf(UploadValidationError);
    expect(residentBytesHeld()).toBe(before);
  });
});

describe('addEnvelopeFile with a copy the caller already prepared', () => {
  it('stores it without a second canonicalize job', async () => {
    const buffer = await contract();
    const prepared = await prepareUploadedPdf(buffer);
    vi.mocked(runPdfJob).mockClear();

    await addEnvelopeFile({
      ctx, envelopeId: 'env1', buffer, declaredMime: 'application/pdf', filename: 'contract.pdf',
      reviewedCanonicalSha256: prepared.canonical.sha256, prepared,
    });

    expect(runPdfJob).not.toHaveBeenCalled();
    expect(mocks.createFile).toHaveBeenCalledWith({ data: expect.objectContaining({ canonicalSha256: prepared.canonical.sha256 }) });
  });
});

describe('addEnvelopeFile with the reviewed sha256', () => {
  it('refuses a stored copy other than the one reviewed before writing any row', async () => {
    const err = await addEnvelopeFile({
      ctx, envelopeId: 'env1', buffer: await contract(), declaredMime: 'application/pdf', filename: 'contract.pdf',
      reviewedCanonicalSha256: 'f'.repeat(64),
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UploadValidationError);
    expect((err as UploadValidationError).code).toBe('changed_since_review');
    expect((err as Error).message).toBe(CHANGED_SINCE_REVIEW_MESSAGE);
    expect(CHANGED_SINCE_REVIEW_MESSAGE).toBe('This document changed since you reviewed it. Add it again.');
    expect(mocks.createFile).not.toHaveBeenCalled();
    expect(mocks.createItem).not.toHaveBeenCalled();
    expect(mocks.recordEvent).not.toHaveBeenCalled();
  });
});
