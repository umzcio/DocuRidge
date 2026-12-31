import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ed from '@noble/ed25519';
import { PDFDocument, StandardFonts } from 'pdf-lib';

/**
 * A seal build is admitted to the process-wide budget on PDF bytes held in
 * memory (resident-bytes.ts) before it reads any document: its source copies
 * and the sealed file it gets back are counted from before they exist until
 * the file is stored or dropped, so any number of completions and retries at
 * once hold no more than the budget. The real seal, storage and canonical
 * source run (PDF jobs inline); the rows, the uploads dir and the key are
 * stand-ins.
 */

const uploadsDir = mkdtempSync(join(tmpdir(), 'docuridge-seal-admission-'));
const state = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown> & { id: string }>(),
  envelope: null as unknown as Record<string, unknown>,
  key: null as unknown as {
    keyId: string; fingerprint: string; algorithm: 'ed25519';
    privateKey: Uint8Array; publicKey: Uint8Array; publicKeyPem: string;
  },
}));
vi.mock('../logger', () => {
  const quiet = () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} });
  return { getLogger: quiet, childLogger: quiet };
});
vi.mock('../prisma', async () => {
  const { fakeDocumentFileTable } = await import('../documents/__fixtures__/stored-documents');
  return { prisma: { envelope: { findUnique: async () => state.envelope }, documentFile: fakeDocumentFileTable(state.rows) } };
});
vi.mock('../env', () => ({ getEnv: () => ({ UPLOADS_DIR: uploadsDir }) }));
vi.mock('../crypto/org-pq-key', () => import('../crypto/__fixtures__/org-pq-key'));
vi.mock('../crypto/org-key', async () => {
  const { hexToBytes } = await import('../audit/canonical');
  const sign = async (hex: string) => Buffer.from(await ed.signAsync(hexToBytes(hex), state.key.privateKey)).toString('hex');
  return {
    getOrCreateOrgKey: async () => state.key,
    getOrgVerifyKeys: async () => ({ trusted: new Map(), untrusted: new Set() }),
    signHex: async (_orgId: string, hex: string) => sign(hex),
    signHexWithKey: async (_key: unknown, hex: string) => sign(hex),
  };
});
vi.mock('../storage', async (orig) => {
  const actual = await orig<typeof import('../storage')>();
  return { ...actual, readCanonicalPdf: vi.fn(actual.readCanonicalPdf) };
});
vi.mock('../pdf-worker/runner', async (orig) => {
  const actual = await orig<typeof import('../pdf-worker/runner')>();
  return { ...actual, runPdfJob: vi.fn(actual.runPdfJob) };
});

const { buildSealedEnvelope, persistSealedEnvelope, sealOutputBound } = await import('./seal');
const { prepareEnvelopeEvent } = await import('../audit/envelope');
const { readCanonicalPdf } = await import('../storage');
const { runPdfJob, PdfWorkerError } = await import('../pdf-worker/runner');
const { reserveResidentBytes, residentBytesHeld, forgetResidentBytesUse } = await import('../resident-bytes');
const { makeTestKey, solidPng } = await import('../verify/__fixtures__/sealed-pdf');
const { seedCanonicalDocument } = await import('../documents/__fixtures__/stored-documents');

const realRun = vi.mocked(runPdfJob).getMockImplementation()!;
const SIGNATURE_PNG = solidPng(10, 20, 30, 8).toString('base64');
const MiB = 1024 * 1024;
let signing: unknown[] = [];

beforeAll(async () => {
  const test = await makeTestKey();
  state.key = {
    keyId: 'key1', fingerprint: test.fingerprint, algorithm: 'ed25519', privateKey: test.privateKey,
    publicKey: await ed.getPublicKeyAsync(test.privateKey), publicKeyPem: test.publicKeyPem,
  };
  signing = [await prepareEnvelopeEvent({
    key: state.key, prior: null, createdAt: new Date('2026-10-24T15:20:00.000Z'),
    event: { envelopeId: 'env1', type: 'recipient.signed', actorRecipientId: 'r1' },
  })];
});
beforeEach(() => {
  state.rows.clear();
  vi.mocked(runPdfJob).mockReset().mockImplementation(realRun);
  vi.mocked(readCanonicalPdf).mockClear();
  forgetResidentBytesUse();
});
afterEach(() => {
  vi.unstubAllEnvs();
  expect(residentBytesHeld()).toBe(0);
});
afterAll(() => rmSync(uploadsDir, { recursive: true, force: true }));

async function textPdf(pages: number, text: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) doc.addPage([612, 792]).drawText(`${text} ${i + 1}`, { x: 50, y: 700, size: 14, font });
  return doc.save();
}

/** A COMPLETED one-recipient envelope over the given document_file rows, signed on the first. */
function envelopeOver(documentFileIds: string[]) {
  return {
    id: 'env1', orgId: 'org1', title: 'Contract', status: 'COMPLETED',
    sentAt: new Date('2026-10-24T15:10:00.000Z'), completedAt: new Date('2026-10-24T15:30:00.000Z'),
    org: { name: 'Org' }, createdBy: { name: 'Sender', email: 'sender@example.com' },
    items: documentFileIds.map((documentFileId, i) => ({
      id: `item${i}`, order: i + 1, title: `doc-${i}.pdf`, pageCount: 1, documentFileId,
      documentFile: structuredClone(state.rows.get(documentFileId)),
    })),
    recipients: [{
      id: 'r1', name: 'Alice', email: 'alice@example.com', recipientRole: 'SIGNER', signingOrder: 1,
      signingStatus: 'SIGNED', signedAt: new Date('2026-10-24T15:20:00.000Z'),
      signatures: [{ imagePngBase64: SIGNATURE_PNG, typedSignature: 'Alice Signer', fieldId: 'sig' }],
    }],
    fields: [{
      id: 'sig', type: 'SIGNATURE', page: 1, x: 0.1, y: 0.8, w: 0.2, h: 0.1,
      envelopeItemId: 'item0', recipientId: 'r1', value: null, meta: null, attachment: null,
      recipient: { name: 'Alice', email: 'alice@example.com' },
    }],
    auditEvents: signing,
  };
}

/** Two stored documents and the envelope over them; the bytes of their canonical copies. */
async function twoDocuments(): Promise<number> {
  const a = await seedCanonicalDocument(state.rows, uploadsDir, 'df1', await textPdf(2, 'TERMS'));
  const b = await seedCanonicalDocument(state.rows, uploadsDir, 'df2', await textPdf(3, 'SCHEDULE'));
  state.envelope = envelopeOver(['df1', 'df2']);
  return a.canonical.byteLength + b.canonical.byteLength;
}

/** What a build of the envelope reserves before reading: its copies, and the bound on the sealed file. */
function reservationOf(sourceBytes: number): number {
  const items = (state.envelope.items as Array<{ documentFileId: string }>).map((it) => state.rows.get(it.documentFileId)!);
  const costs = items.map((row) => row.canonicalSealCost as { pages: number; objects: number; bytes: number });
  const chainBytes = Buffer.byteLength(JSON.stringify(state.envelope.auditEvents));
  return sourceBytes + sealOutputBound(costs, [SIGNATURE_PNG], chainBytes);
}

const sealJobs = () => vi.mocked(runPdfJob).mock.calls.filter(([kind]) => kind === 'seal');

describe('a seal build is admitted before it reads a document', () => {
  it('finds no room within its wait: busy, with no document read and no job run', async () => {
    await twoDocuments();
    // Another organisation's seal holds every byte of the budget.
    const other = await reserveResidentBytes(Number.MAX_SAFE_INTEGER, 1000, { caller: 'org2', forSeal: true });
    try {
      const started = Date.now();
      const err = await buildSealedEnvelope({ envelopeId: 'env1', worker: { queueMs: 100 } }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PdfWorkerError);
      expect((err as InstanceType<typeof PdfWorkerError>).reason).toBe('busy');
      expect(Date.now() - started).toBeLessThan(5000);
      expect(readCanonicalPdf).not.toHaveBeenCalled();
      expect(sealJobs()).toHaveLength(0);
    } finally {
      other.release();
    }
  });

  it('counts its copies and the sealed file from before they are read until the file is stored', async () => {
    const sourceBytes = await twoDocuments();
    let readsAtAdmission = -1;
    let heldInJob = 0;
    vi.mocked(runPdfJob).mockImplementation(async (kind, input, opts) => {
      if (kind === 'seal') heldInJob = residentBytesHeld();
      return realRun(kind, input, opts);
    });
    vi.mocked(readCanonicalPdf).mockImplementation(async (doc) => {
      if (readsAtAdmission < 0) readsAtAdmission = residentBytesHeld();
      return (await vi.importActual<typeof import('../storage')>('../storage')).readCanonicalPdf(doc);
    });

    const build = await buildSealedEnvelope({ envelopeId: 'env1' });

    // Reserved in full before the first byte was read: the copies and the
    // most the sealed file may be.
    expect(readsAtAdmission).toBe(reservationOf(sourceBytes));
    expect(heldInJob).toBe(reservationOf(sourceBytes));
    // Built, it holds the sealed file alone, until it is stored or dropped.
    expect(residentBytesHeld()).toBe(build.bytes.byteLength);
    build.release!();
    expect(residentBytesHeld()).toBe(0);
    build.release!();
    expect(residentBytesHeld()).toBe(0);
  });

  it('gives the room back when the build fails after admission', async () => {
    await twoDocuments();
    vi.mocked(runPdfJob).mockImplementation(async (kind, input, opts) => {
      if (kind === 'seal') throw new PdfWorkerError('crashed');
      return realRun(kind, input, opts);
    });
    await expect(buildSealedEnvelope({ envelopeId: 'env1' })).rejects.toBeInstanceOf(PdfWorkerError);
    expect(residentBytesHeld()).toBe(0);
  });

  it('persisting the build gives its room back, stored or not', async () => {
    await twoDocuments();
    const build = await buildSealedEnvelope({ envelopeId: 'env1' });
    expect(residentBytesHeld()).toBe(build.bytes.byteLength);
    // A build of a malformed id is never written; it still gives its room back.
    await expect(persistSealedEnvelope({ ...build, envelopeId: '../escape' })).rejects.toThrow(/Invalid sealed storage path/);
    expect(residentBytesHeld()).toBe(0);
  });

  it('any number of simultaneous builds hold no more than the budget, and every one of them seals', async () => {
    const sourceBytes = await twoDocuments();
    const one = reservationOf(sourceBytes);
    // Room for three builds at once.
    vi.stubEnv('PDF_RESIDENT_BYTES', String(3 * one + 1));
    let most = 0;
    let running = 0;
    let mostRunning = 0;
    vi.mocked(runPdfJob).mockImplementation(async (kind, input, opts) => {
      if (kind !== 'seal') return realRun(kind, input, opts);
      running++;
      mostRunning = Math.max(mostRunning, running);
      most = Math.max(most, residentBytesHeld());
      try {
        await new Promise((r) => setTimeout(r, 20));
        return await realRun(kind, input, opts);
      } finally {
        running--;
      }
    });
    const builds = Array.from({ length: 10 }, async () => {
      const build = await buildSealedEnvelope({ envelopeId: 'env1', worker: { queueMs: 60_000 } });
      most = Math.max(most, residentBytesHeld());
      // Stored (here: dropped) once built.
      build.release!();
      return build.sha256;
    });
    const sealed = await Promise.all(builds);
    expect(sealed).toHaveLength(10);
    expect(most).toBeLessThanOrEqual(3 * one + 1);
    expect(mostRunning).toBeLessThanOrEqual(3);
  });

  it('has the room kept for seals when uploads hold all the rest', async () => {
    const sourceBytes = await twoDocuments();
    const one = reservationOf(sourceBytes);
    // The part kept for seals (a sixth) holds one build.
    vi.stubEnv('PDF_RESIDENT_BYTES', String(6 * one));
    const uploads = await reserveResidentBytes(Number.MAX_SAFE_INTEGER, 1000, { caller: 'org2' });
    try {
      const build = await buildSealedEnvelope({ envelopeId: 'env1', worker: { queueMs: 100 } });
      build.release!();
    } finally {
      uploads.release();
    }
  });

  it('reserves for the sealed file by the envelope, not the most any envelope may have', async () => {
    const sourceBytes = await twoDocuments();
    // Two small text documents and one small image: their copies, and the
    // least headroom (2 MiB) and a little.
    expect(reservationOf(sourceBytes)).toBeLessThan(sourceBytes + 3 * MiB);
  });

  it('reserves a few MiB for a typical 1 MB envelope, and scales the headroom up to 64 MiB with it', () => {
    const doc = (bytes: number) => ({ pages: 10, objects: 600, bytes });
    const signature = [SIGNATURE_PNG];
    // A 1 MB document: its copy (about 1 MB) plus the bound on the sealed file.
    expect(1 * MiB + sealOutputBound([doc(1 * MiB)], signature)).toBeLessThan(5 * MiB);
    // A long chain is carried twice (the manifest and the Events page).
    expect(sealOutputBound([doc(1 * MiB)], signature, 4 * MiB) - sealOutputBound([doc(1 * MiB)], signature)).toBe(8 * MiB);
    // The headroom stops at 64 MiB however large the envelope.
    const big = sealOutputBound([doc(240 * MiB)], signature);
    expect(big - 240 * MiB - 600 * 64).toBeLessThanOrEqual(64 * MiB + 1024 * 1024);
  });

  it('runs several small seals at once while uploads hold all the room outside the seals\' part', async () => {
    const sourceBytes = await twoDocuments();
    // The default budget: uploads hold five sixths of it.
    const uploads = await reserveResidentBytes(Number.MAX_SAFE_INTEGER, 1000, { caller: 'org2' });
    let running = 0;
    let most = 0;
    vi.mocked(runPdfJob).mockImplementation(async (kind, input, opts) => {
      if (kind !== 'seal') return realRun(kind, input, opts);
      running++;
      most = Math.max(most, running);
      try {
        await new Promise((r) => setTimeout(r, 30));
        return await realRun(kind, input, opts);
      } finally {
        running--;
      }
    });
    try {
      expect(reservationOf(sourceBytes)).toBeLessThan(3 * MiB);
      const builds = await Promise.all(
        Array.from({ length: 8 }, () => buildSealedEnvelope({ envelopeId: 'env1', worker: { queueMs: 100 } })),
      );
      for (const build of builds) build.release!();
      expect(most).toBeGreaterThanOrEqual(8);
    } finally {
      uploads.release();
    }
  });
});
