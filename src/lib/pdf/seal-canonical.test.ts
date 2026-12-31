import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, rmSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ed from '@noble/ed25519';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  StandardFonts,
  decodePDFRawStream,
  type PDFPage,
} from 'pdf-lib';
import { seedCanonicalDocument, seedLegacyDocument, sha256, type Row } from '../documents/__fixtures__/stored-documents';

/**
 * The seal is built from each document's canonical copy: its pages are
 * copied unchanged and the fields stamped on top, so the sealed pages show
 * what the signer was shown. The real seal, canonical-source, storage and
 * canonicalizer run (PDF jobs inline); the envelope and document_file rows,
 * the uploads dir and the org key are stand-ins.
 */

const uploadsDir = mkdtempSync(join(tmpdir(), 'docuridge-seal-canonical-'));
const state = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown> & { id: string }>(),
  envelope: null as unknown as Record<string, unknown>,
  key: null as unknown as {
    keyId: string; fingerprint: string; algorithm: 'ed25519';
    privateKey: Uint8Array; publicKey: Uint8Array; publicKeyPem: string;
  },
}));
vi.mock('../prisma', async () => {
  const { fakeDocumentFileTable } = await import('../documents/__fixtures__/stored-documents');
  return {
    prisma: {
      envelope: { findUnique: async () => state.envelope },
      documentFile: fakeDocumentFileTable(state.rows),
    },
  };
});
vi.mock('../env', () => ({ getEnv: () => ({ UPLOADS_DIR: uploadsDir }) }));
vi.mock('../crypto/org-pq-key', () => import('../crypto/__fixtures__/org-pq-key'));
vi.mock('../crypto/org-key', async () => {
  const { vi: v } = await import('vitest');
  const { hexToBytes } = await import('../audit/canonical');
  const sign = async (hex: string) => Buffer.from(await ed.signAsync(hexToBytes(hex), state.key.privateKey)).toString('hex');
  return {
    getOrCreateOrgKey: async () => state.key,
    getOrgVerifyKeys: async () => ({ trusted: new Map(), untrusted: new Set() }),
    signHex: v.fn(async (_orgId: string, hex: string) => sign(hex)),
    signHexWithKey: async (_key: unknown, hex: string) => sign(hex),
  };
});
vi.mock('../pdf-worker/runner', async (orig) => {
  const actual = await orig<typeof import('../pdf-worker/runner')>();
  return { ...actual, runPdfJob: vi.fn(actual.runPdfJob) };
});
vi.mock('./decrypt', async (orig) => ({
  ...(await orig<typeof import('./decrypt')>()),
  decryptPdf: vi.fn(),
}));
vi.mock('./page-content', async (orig) => {
  const actual = await orig<typeof import('./page-content')>();
  return { ...actual, assertGraphicsStateBalanced: vi.fn(actual.assertGraphicsStateBalanced) };
});
vi.mock('./pdfjs-content-check', async (orig) => {
  const actual = await orig<typeof import('./pdfjs-content-check')>();
  return { ...actual, assertPdfjsDrawsAllContent: vi.fn(actual.assertPdfjsDrawsAllContent) };
});

const { buildSealedEnvelope } = await import('./seal');
const { prepareEnvelopeEvent } = await import('../audit/envelope');
const { SealedContentStructureError } = await import('./page-tree');
const { CanonicalCheckDeferredError, CanonicalCopyFaultSealError, CanonicalSealSourceError } = await import('./seal-errors');
const { runPdfJob, PdfWorkerError } = await import('../pdf-worker/runner');
const { signHex } = await import('../crypto/org-key');
const { decryptPdf, QpdfMissingError } = await import('./decrypt');
const { verifySealedPdf } = await import('../verify/sealed-pdf');
const { makeTestKey, solidPng } = await import('../verify/__fixtures__/sealed-pdf');
const { appendIncrementalUpdate } = await import('../verify/__fixtures__/pdf-surgery');
const { geometryPdf } = await import('./__fixtures__/geometry-pdf');
const { encryptedPdf } = await import('./__fixtures__/encrypted-pdf');
const { opaqueSquareOverText } = await import('./__fixtures__/policy-pdfs');
const { surplusRestorePdf, evaluatorStopPdf, EVALUATOR_STOP } = await import('./__fixtures__/divergence-pdf');
const { appendUprightPages } = await import('./upright-page');
const { assertGraphicsStateBalanced, isolatePageContents } = await import('./page-content');
const { assertPdfjsDrawsAllContent } = await import('./pdfjs-content-check');
const { pageTreeLeaves } = await import('./page-tree');
const { COPY_CHECKS_REVISION, COPY_CHECKS_VERSION, CURRENT_CANONICAL_VERSION } = await import('./canonical-result');
const { textPdf: flattenTextPdf, font: flattenFont } = await import('../flatten/__fixtures__/flatten-pdfs');
const { seedFlattenedDocument } = await import('../documents/__fixtures__/stored-documents');
const { readFlattenedCopy } = await import('../flatten/writer');
const { olderCopy } = await import('./__fixtures__/stored-copy');
const { formPdf, flateWithEarlyMatch } = await import('./__fixtures__/stream-data-pdf');
const { scenePdf } = await import('./__fixtures__/graphics-pdf');
const { colourPdf } = await import('./__fixtures__/colour-pdf');
const { boxTextFont, fontPagePdf, helveticaFont } = await import('./__fixtures__/font-programs');
const { writeCanonicalPdf } = await import('../storage');

const realRun = vi.mocked(runPdfJob).getMockImplementation()!;
const SIGNATURE_PNG = solidPng(10, 20, 30, 8).toString('base64');
/** r1's `recipient.signed`, really hashed and signed: the sealed files are verified. */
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
  vi.mocked(signHex).mockClear();
  vi.mocked(decryptPdf).mockReset();
});
afterAll(() => rmSync(uploadsDir, { recursive: true, force: true }));

async function textPdf(pages: number, text: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) doc.addPage([612, 792]).drawText(`${text} ${i + 1}`, { x: 50, y: 700, size: 14, font });
  return doc.save();
}

interface FieldSpec { id: string; type: string; page: number; x: number; y: number; w: number; h: number; value?: string }

/** A COMPLETED one-recipient envelope over the given document_file rows, with `fields` on the first item. */
function envelopeOver(documentFileIds: string[], fields: FieldSpec[] = []) {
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
    fields: fields.map((f) => ({
      envelopeItemId: 'item0', recipientId: 'r1', value: null, meta: null, attachment: null,
      recipient: { name: 'Alice', email: 'alice@example.com' }, ...f,
    })),
    // The signing the chain recorded for r1 (the seal refuses a SIGNED recipient it has none for).
    auditEvents: signing,
  };
}

const trust = () => ({ trust: { publicKeys: [], fingerprints: [state.key.fingerprint], source: 'test' } });
const decoded = (stream: PDFRawStream) => Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1');

function rawStream(page: PDFPage, object: unknown): PDFRawStream {
  if (!(object instanceof PDFRawStream)) throw new Error(`expected a stream on page ${page.ref.toString()}`);
  return object;
}

/** A page's content streams, in order. */
function contentStreams(page: PDFPage): PDFRawStream[] {
  const contents = page.node.get(PDFName.of('Contents'));
  const resolved = page.doc.context.lookup(contents);
  const items = resolved instanceof PDFArray ? resolved.asArray() : [contents];
  return items.map((item) => rawStream(page, page.doc.context.lookup(item)));
}

/** The Form XObject a content stream draws with its one `Do`, looked up in `page`'s resources. */
function drawnXObject(page: PDFPage, content: string): PDFRawStream {
  const names = [...content.matchAll(/\/(\S+) Do\b/g)].map((m) => m[1]!);
  expect(names).toHaveLength(1);
  const xobjects = page.node.Resources()!.lookup(PDFName.of('XObject'), PDFDict);
  return rawStream(page, page.doc.context.lookup(xobjects.get(PDFName.of(names[0]!))));
}

const numbers = (dict: PDFDict, key: string) => dict.lookup(PDFName.of(key), PDFArray).asArray().map(String);

describe('sealing from the canonical copy', () => {
  it("the sealed page draws the canonical page's content unchanged", async () => {
    const { canonical } = await seedCanonicalDocument(state.rows, uploadsDir, 'df1', await textPdf(2, 'TERMS'));
    state.envelope = envelopeOver(['df1'], [
      { id: 'sig', type: 'SIGNATURE', page: 1, x: 0.1, y: 0.8, w: 0.2, h: 0.1 },
      { id: 'txt', type: 'TEXT', page: 2, x: 0.1, y: 0.5, w: 0.3, h: 0.05, value: 'Typed answer' },
    ]);

    const build = await buildSealedEnvelope({ envelopeId: 'env1' });

    const source = await PDFDocument.load(canonical);
    const sealed = await PDFDocument.load(build.bytes);
    expect(sealed.getPageCount()).toBe(3); // + audit page
    for (const [i, canonicalPage] of source.getPages().entries()) {
      const sealedPage = sealed.getPage(i);
      const [canonicalContent, ...rest] = contentStreams(canonicalPage);
      expect(rest).toEqual([]);
      // pdf-lib brackets a copied page's own content in q ... Q before drawing on it.
      const [open, content, close, ...stamps] = contentStreams(sealedPage);
      expect(decoded(open!).trim()).toBe('q');
      expect(Buffer.from(content!.getContents()).equals(Buffer.from(canonicalContent!.getContents()))).toBe(true);
      expect(decoded(close!).trim()).toBe('Q');

      const want = drawnXObject(canonicalPage, decoded(canonicalContent!));
      const got = drawnXObject(sealedPage, decoded(content!));
      expect(Buffer.from(got.getContents()).equals(Buffer.from(want.getContents()))).toBe(true);
      expect(numbers(got.dict, 'BBox')).toEqual(numbers(want.dict, 'BBox'));
      expect(numbers(got.dict, 'Matrix')).toEqual(numbers(want.dict, 'Matrix'));

      // The stamps come after the page's content, never inside it.
      expect(stamps.length).toBeGreaterThan(0);
      const stamped = stamps.map(decoded).join('\n');
      expect(stamped).toMatch(i === 0 ? /\/Image\S* Do/ : /Tj/);
    }
    expect(sealed.getPage(0).getSize()).toEqual(source.getPage(0).getSize());
  });

  it('stamps land where they did before', async () => {
    // Shown 400 wide and 600 tall (a 300x200 crop, turned a quarter, at two units per point).
    await seedCanonicalDocument(state.rows, uploadsDir, 'df1', await geometryPdf());
    // A square box, so the square signature image fills it exactly:
    // x = 0.1 * 400 = 40, width = 0.3 * 400 = 120, height = 0.2 * 600 = 120,
    // y = 600 - 0.2 * 600 - 120 = 360.
    state.envelope = envelopeOver(['df1'], [{ id: 'sig', type: 'SIGNATURE', page: 1, x: 0.1, y: 0.2, w: 0.3, h: 0.2 }]);

    const build = await buildSealedEnvelope({ envelopeId: 'env1' });

    const page = (await PDFDocument.load(build.bytes)).getPage(0);
    expect(page.getSize()).toEqual({ width: 400, height: 600 });
    expect(page.node.has(PDFName.of('Rotate'))).toBe(false);
    expect(page.node.has(PDFName.of('CropBox'))).toBe(false);
    // The image is drawn through a unit square; its placement is the product
    // of the `cm` operators between the stamp's q and its Do.
    const stamp = contentStreams(page).map(decoded).find((s) => /\/Image\S* Do/.test(s))!;
    const ops = stamp.slice(stamp.lastIndexOf('q'), stamp.search(/\/Image\S* Do/));
    let ctm = [1, 0, 0, 1, 0, 0];
    for (const m of ops.matchAll(/(\S+) (\S+) (\S+) (\S+) (\S+) (\S+) cm/g)) {
      const [a, b, c, d, e, f] = m.slice(1).map(Number) as [number, number, number, number, number, number];
      const [A, B, C, D, E, F] = ctm as [number, number, number, number, number, number];
      ctm = [a * A + b * C, a * B + b * D, c * A + d * C, c * B + d * D, e * A + f * C + E, e * B + f * D + F];
    }
    expect(ctm.map((n) => Math.round(n * 1000) / 1000)).toEqual([120, 0, 0, 120, 40, 360]);
  });

  it('the seal refuses a canonical file that is not a single-revision pdf-lib file', async () => {
    const { row, canonical } = await seedCanonicalDocument(state.rows, uploadsDir, 'df1', await textPdf(1, 'TERMS'));
    // An appended revision whose bytes the row is then made to name.
    const updated = await appendIncrementalUpdate(canonical, [{ num: 1, body: Buffer.from('<< /Type /Catalog >>') }]);
    const hash = sha256(updated);
    writeFileSync(join(uploadsDir, row.orgId as string, 'canonical', `${hash}.pdf`), updated);
    Object.assign(row, { canonicalStoragePath: `${row.orgId}/canonical/${hash}.pdf`, canonicalSha256: hash });
    state.envelope = envelopeOver(['df1'], [{ id: 'sig', type: 'SIGNATURE', page: 1, x: 0.1, y: 0.8, w: 0.2, h: 0.1 }]);

    const err = await buildSealedEnvelope({ envelopeId: 'env1' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SealedContentStructureError);
    expect((err as Error).message).toBe("A document's canonical copy is not the file DocuRidge wrote, so it cannot be sealed.");
    expect(signHex).not.toHaveBeenCalled();
  });

  it.each([
    [
      'missing',
      (path: string) => rmSync(path),
      // Nothing was judged: the file could not be read this time (it is the
      // same for an I/O error or a volume that is not mounted), so a retry stays on offer.
      'unavailable',
      '"doc-0.pdf" could not be read from storage. Try again; if it keeps failing, contact your administrator.',
    ],
    [
      'changed on disk',
      (path: string) => writeFileSync(path, Buffer.concat([readFileSync(path), Buffer.from('\n')])),
      // The bytes were read and are not what the row names: a verdict.
      'judged',
      '"doc-0.pdf" could not be prepared for sealing. Replace the document and send it again.',
    ],
  ] as const)('a canonical file that is %s fails the seal, and says which kind of failure it was', async (_name, damage, source, message) => {
    const { row } = await seedCanonicalDocument(state.rows, uploadsDir, 'df1', await textPdf(1, `TERMS ${_name}`));
    damage(join(uploadsDir, row.canonicalStoragePath as string));
    state.envelope = envelopeOver(['df1']);

    const err = await buildSealedEnvelope({ envelopeId: 'env1' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SealedContentStructureError);
    expect(err).toBeInstanceOf(CanonicalSealSourceError);
    expect((err as InstanceType<typeof CanonicalSealSourceError>).title).toBe('doc-0.pdf');
    expect((err as InstanceType<typeof CanonicalSealSourceError>).source).toBe(source);
    expect((err as Error).message).toBe(message);
    // Nothing else was sealed in its place: no job ran, the original was not used.
    expect(runPdfJob).not.toHaveBeenCalled();
  });

  it('a legacy item the canonicalizer refuses fails the seal, not retryable', async () => {
    // A legacy row is canonicalized the version 6 way at its seal, under that version's rules.
    const original = await (await opaqueSquareOverText()).doc.save({ useObjectStreams: false });
    const row = seedLegacyDocument(state.rows, uploadsDir, 'df1', original);
    state.envelope = envelopeOver(['df1']);

    const err = await buildSealedEnvelope({ envelopeId: 'env1' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SealedContentStructureError);
    expect(err).toBeInstanceOf(CanonicalSealSourceError);
    expect((err as InstanceType<typeof CanonicalSealSourceError>).title).toBe('doc-0.pdf');
    expect((err as InstanceType<typeof CanonicalSealSourceError>).source).toBe('judged');
    expect((err as Error).message).toBe('"doc-0.pdf" could not be prepared for sealing. Replace the document and send it again.');
    expect(row.canonicalRefusal).toBe('visible_annotations');
    expect(vi.mocked(runPdfJob).mock.calls.map((call) => call[0])).toEqual(['canonicalizeV6']);
  });

  it('a busy worker while canonicalizing a legacy item stays retryable', async () => {
    seedLegacyDocument(state.rows, uploadsDir, 'df1', await textPdf(1, 'BUSY'));
    state.envelope = envelopeOver(['df1']);
    vi.mocked(runPdfJob).mockImplementation(async (kind, ...rest) => {
      if (kind === 'canonicalizeV6') throw new PdfWorkerError('busy');
      return realRun(kind, ...rest);
    });

    const err = await buildSealedEnvelope({ envelopeId: 'env1' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PdfWorkerError);
    expect((err as InstanceType<typeof PdfWorkerError>).reason).toBe('busy');
    expect(vi.mocked(runPdfJob).mock.calls.map((call) => call[0])).toEqual(['canonicalizeV6']);
  });

  it('a missing qpdf while canonicalizing an encrypted legacy item is a retryable worker failure', async () => {
    const row = seedLegacyDocument(state.rows, uploadsDir, 'df1', await encryptedPdf('rc4'));
    state.envelope = envelopeOver(['df1']);
    vi.mocked(decryptPdf).mockRejectedValue(new QpdfMissingError());

    const err = await buildSealedEnvelope({ envelopeId: 'env1' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PdfWorkerError);
    expect((err as InstanceType<typeof PdfWorkerError>).reason).toBe('unavailable');
    expect((row as Row).canonicalRefusal).toBeNull();
  });
});

describe('the seal-time content re-check', () => {
  /** The `contentChecked` flag each item of the one seal job carried. */
  const sealItemFlags = () => {
    const call = vi.mocked(runPdfJob).mock.calls.find((c) => c[0] === 'seal');
    return (call![1] as { items: Array<{ contentChecked?: boolean }> }).items.map((item) => item.contentChecked);
  };
  /** The kinds of the jobs run, in order. */
  const jobKinds = () => vi.mocked(runPdfJob).mock.calls.map((c) => c[0]);

  /**
   * A canonical copy as canonicalization wrote it before it checked graphics
   * states: the page embedded as it is, with a surplus `Q` that pops the
   * seal's wrappers and leaves its clip over the stamps.
   */
  async function unbalancedCanonical(): Promise<Uint8Array> {
    const source = await PDFDocument.load(await surplusRestorePdf('clip'));
    const drawn = await PDFDocument.create({ updateMetadata: false });
    await appendUprightPages(drawn, source.getPages());
    const out = await PDFDocument.create({ updateMetadata: false });
    for (const page of await out.copyPages(drawn, drawn.getPageIndices())) out.addPage(page);
    return out.save({ useObjectStreams: false });
  }

  /** Point `row` at `bytes` as its stored canonical copy, recorded with `version`. */
  async function recordCopy(row: Row, bytes: Uint8Array, version: number | null) {
    const written = await writeCanonicalPdf({ orgId: row.orgId as string, bytes });
    Object.assign(row, {
      canonicalStoragePath: written.relativePath, canonicalSha256: written.sha256, canonicalVersion: version,
    });
  }

  it('does not decode and lex the content of copies the current canonicalizer checked', async () => {
    const ids = Array.from({ length: 25 }, (_, i) => `df${i}`);
    for (const id of ids) await seedCanonicalDocument(state.rows, uploadsDir, id, await textPdf(1, id));
    state.envelope = envelopeOver(ids, [{ id: 'sig', type: 'SIGNATURE', page: 1, x: 0.1, y: 0.8, w: 0.2, h: 0.1 }]);
    vi.mocked(assertGraphicsStateBalanced).mockClear();
    vi.mocked(assertPdfjsDrawsAllContent).mockClear();

    const build = await buildSealedEnvelope({ envelopeId: 'env1' });

    expect(sealItemFlags()).toEqual(ids.map(() => true));
    expect(assertGraphicsStateBalanced).not.toHaveBeenCalled();
    expect(assertPdfjsDrawsAllContent).not.toHaveBeenCalled();
    expect((await verifySealedPdf(build.bytes, trust())).ok).toBe(true);
  });

  it('checks a copy recorded with an older canonical version again, and refuses one that would clip the stamps', async () => {
    const { row: current } = await seedCanonicalDocument(state.rows, uploadsDir, 'df1', await textPdf(1, 'CURRENT'));
    const older = seedLegacyDocument(state.rows, uploadsDir, 'df2', await textPdf(1, 'OLDER'));
    await recordCopy(older, await unbalancedCanonical(), COPY_CHECKS_VERSION - 1);
    Object.assign(older, { canonicalPageCount: 1, canonicalSealCost: current.canonicalSealCost });
    state.envelope = envelopeOver(['df1', 'df2']);
    vi.mocked(assertGraphicsStateBalanced).mockClear();

    const err = await buildSealedEnvelope({ envelopeId: 'env1' }).catch((e: unknown) => e);

    // The older copy is checked in a job of its own, before any seal job runs.
    expect(jobKinds()).toEqual(['checkCopy']);
    expect(assertGraphicsStateBalanced).toHaveBeenCalledOnce();
    expect(err).toBeInstanceOf(CanonicalCopyFaultSealError);
    expect(err).toBeInstanceOf(SealedContentStructureError);
    expect((err as InstanceType<typeof CanonicalCopyFaultSealError>).fault).toBe('graphics_state');
    expect((err as Error).message).toMatch(
      /^".+" was prepared by an earlier version of DocuRidge, and its stored copy holds content that would hide or move the signatures and field values drawn on it\. Upload the document again and use the new upload\.$/,
    );
    // Nothing is recorded for a copy that fails: it is checked again next time.
    expect(older.canonicalVersion).toBe(COPY_CHECKS_VERSION - 1);
    expect(signHex).not.toHaveBeenCalled();
  });

  it('runs pdf.js over a copy recorded with an older canonical version, and refuses one it stops drawing partway', async () => {
    // A copy as the version 4 canonicalizer wrote it: the page's content in
    // its own form, balanced, but pdf.js drops the square after `scn`.
    const source = await PDFDocument.load(await evaluatorStopPdf(
      `${EVALUATOR_STOP.attacks['a pattern colour naming no pattern']} 0 g 100 100 200 200 re f`,
    ));
    isolatePageContents(source, pageTreeLeaves(source, { mode: 'source', maxPages: 10 }));
    const drawn = await PDFDocument.create({ updateMetadata: false });
    await appendUprightPages(drawn, source.getPages());
    const out = await PDFDocument.create({ updateMetadata: false });
    for (const page of await out.copyPages(drawn, drawn.getPageIndices())) out.addPage(page);
    const stopped = await out.save({ useObjectStreams: false });

    const { row: current } = await seedCanonicalDocument(state.rows, uploadsDir, 'df1', await textPdf(1, 'CURRENT'));
    const older = seedLegacyDocument(state.rows, uploadsDir, 'df2', await textPdf(1, 'OLDER'));
    await recordCopy(older, stopped, COPY_CHECKS_VERSION - 1);
    Object.assign(older, { canonicalPageCount: 1, canonicalSealCost: current.canonicalSealCost });
    state.envelope = envelopeOver(['df1', 'df2']);
    vi.mocked(assertPdfjsDrawsAllContent).mockClear();

    const err = await buildSealedEnvelope({ envelopeId: 'env1' }).catch((e: unknown) => e);

    expect(jobKinds()).toEqual(['checkCopy']);
    expect(assertPdfjsDrawsAllContent).toHaveBeenCalledOnce();
    expect(err).toBeInstanceOf(CanonicalCopyFaultSealError);
    expect((err as InstanceType<typeof CanonicalCopyFaultSealError>).fault).toBe('stops_drawing');
    expect(signHex).not.toHaveBeenCalled();
  });

  // Version 6 added rules that only the content, data and pdf.js checks can
  // apply (copy-checks.ts, `assertCopyContentDrawsAlike`), which the seal
  // runs on a copy only when its row records an older version. Every copy
  // stored before them is recorded as version 5 or below: these pin that the
  // bump reaches such copies, with one attack from each family of rules.
  // Each was accepted by the version 5 canonicalizer, and pdf.js and PDFium
  // (pypdfium2) draw two different pages from it.
  describe('a copy recorded as version 5, which the version 6 rules never met', () => {
    const GRAPHICS = 'graphics_state';
    const DIFFERS = 'draws_differently';
    const SQUARE = '100 100 200 200 re f';
    const attacks: Array<[string, () => Promise<Uint8Array>, string]> = [
      // Stream data: a form whose Flate data opens with a match before any
      // output. pdf.js copies zeros and runs the form; zlib, and so PDFium,
      // stops with no output.
      ['a form whose Flate data PDFium cannot decode', () => formPdf(
        flateWithEarlyMatch(new TextEncoder().encode(`0 g ${SQUARE} `)), { Filter: 'FlateDecode' },
      ), DIFFERS],
      // Operators: pdf.js skips the keyword it does not know and keeps the
      // operand before it for `g` (white); PDFium drops it (black).
      ['operands pdf.js pairs with another operator', () => scenePdf(() => ({ content: `0 g 1 zz g ${SQUARE}`, resources: {} })), GRAPHICS],
      // Colour: one operand in /DeviceRGB is red to pdf.js and no change to PDFium.
      ['a colour given fewer operands than its space takes', () => colourPdf(() => ({
        content: `0 0 0 rg /DeviceRGB cs 1 sc ${SQUARE}`, resources: {},
      })), DIFFERS],
      // Fonts: text that clips in a font pdf.js has no outlines for clips
      // everything away there, and to the letter in PDFium.
      ['text that clips in a font that is not embedded', () => fontPagePdf(
        'q BT 7 Tr /F1 600 Tf 1 0 0 1 20 200 Tm (W) Tj ET 0 g 0 0 600 800 re f Q', (doc) => ({ Font: { F1: helveticaFont(doc) } }),
      ), DIFFERS],
    ];

    /** One envelope over one document whose stored copy is `copy`, recorded with `version`. */
    async function envelopeWithCopy(copy: Uint8Array, version: number): Promise<void> {
      const { row: sound } = await seedCanonicalDocument(state.rows, uploadsDir, 'sound', await textPdf(1, 'SOUND'));
      const row = seedLegacyDocument(state.rows, uploadsDir, 'df1', await textPdf(1, 'ORIGINAL'));
      await recordCopy(row, copy, version);
      Object.assign(row, { canonicalPageCount: 1, canonicalSealCost: sound.canonicalSealCost });
      state.envelope = envelopeOver(['df1'], [{ id: 'sig', type: 'SIGNATURE', page: 1, x: 0.1, y: 0.8, w: 0.2, h: 0.1 }]);
    }

    it('is version 5 no longer', () => {
      expect(COPY_CHECKS_VERSION).toBe(6);
    });

    it.each(attacks)('is refused when it holds %s', async (_name, build, fault) => {
      const copy = await olderCopy(await build());
      await envelopeWithCopy(copy, 5);

      const err = await buildSealedEnvelope({ envelopeId: 'env1' }).catch((e: unknown) => e);

      expect(jobKinds()).toEqual(['checkCopy']);
      expect(err).toBeInstanceOf(CanonicalCopyFaultSealError);
      expect((err as InstanceType<typeof CanonicalCopyFaultSealError>).fault).toBe(fault);
      expect(signHex).not.toHaveBeenCalled();
    });

    it.each(attacks)('is refused for its version alone: the rule against %s is not one every seal runs', async (_name, build) => {
      // The same bytes recorded as having passed the version 6 checks are
      // trusted to have been checked, so nothing but the version stands
      // between a stored copy and these rules.
      await envelopeWithCopy(await olderCopy(await build()), COPY_CHECKS_VERSION);

      await buildSealedEnvelope({ envelopeId: 'env1' });

      expect(sealItemFlags()).toEqual([true]);
    });

    // The version 6 checks were tightened while copies kept being recorded as
    // version 6: only the revision of the checks a copy passed
    // (COPY_CHECKS_REVISION beside its seal cost) says it met these rules.
    it.each(attacks)('is refused when recorded as version 6 by a build of earlier checks, and holds %s', async (_name, build, fault) => {
      await envelopeWithCopy(await olderCopy(await build()), COPY_CHECKS_VERSION);
      const row = state.rows.get('df1')!;
      const { checksRevision: _dropped, ...unrevised } = row.canonicalSealCost as Record<string, unknown>;
      row.canonicalSealCost = unrevised;

      const err = await buildSealedEnvelope({ envelopeId: 'env1' }).catch((e: unknown) => e);

      expect(jobKinds()).toEqual(['checkCopy']);
      expect(err).toBeInstanceOf(CanonicalCopyFaultSealError);
      expect((err as InstanceType<typeof CanonicalCopyFaultSealError>).fault).toBe(fault);
      expect(signHex).not.toHaveBeenCalled();
    });

    it('does not take a copy as checked from an envelope row that records an earlier revision', async () => {
      // The database row records the current revision (no check job), but
      // the row the seal read with the envelope does not: the seal's own
      // gate must not skip the content checks on it.
      const [, build] = attacks.find(([, , fault]) => fault === GRAPHICS)!;
      await envelopeWithCopy(await olderCopy(await build()), COPY_CHECKS_VERSION);
      const row = state.rows.get('df1')!;
      const items = state.envelope.items as Array<{ documentFile: Row }>;
      items[0]!.documentFile = { ...row, canonicalSealCost: { ...(row.canonicalSealCost as object), checksRevision: COPY_CHECKS_REVISION - 1 } };

      const err = await buildSealedEnvelope({ envelopeId: 'env1' }).catch((e: unknown) => e);

      expect(jobKinds()).toEqual(['seal']);
      expect(sealItemFlags()).toEqual([undefined]);
      expect(err).toBeInstanceOf(SealedContentStructureError);
      expect(signHex).not.toHaveBeenCalled();
    });

    it('seals when it is sound, after every check has run on it', async () => {
      const original = await fontPagePdf(
        `0.2 g ${SQUARE} BT /F1 40 Tf 100 400 Td (Terms) Tj ET q BT 7 Tr /F1 100 Tf 100 500 Td (A) Tj ET 0 g 0 0 600 800 re f Q`,
        (doc) => ({ Font: { F1: boxTextFont(doc) } }),
      );
      await envelopeWithCopy(await olderCopy(original), 5);
      vi.mocked(assertGraphicsStateBalanced).mockClear();
      vi.mocked(assertPdfjsDrawsAllContent).mockClear();

      const build = await buildSealedEnvelope({ envelopeId: 'env1' });

      // Checked once, in its own job; the seal job then takes it as checked.
      expect(jobKinds()).toEqual(['checkCopy', 'seal']);
      // Each is counted under an organisation (the document row's, the
      // envelope's: one and the same outside these fixtures), and the check
      // runs where seals do: not in line behind uploads and previews.
      expect(vi.mocked(runPdfJob).mock.calls.map((c) => c[2])).toEqual([
        { caller: state.rows.get('df1')!.orgId, forSeal: true },
        expect.objectContaining({ caller: 'org1' }),
      ]);
      expect(sealItemFlags()).toEqual([true]);
      expect(assertGraphicsStateBalanced).toHaveBeenCalledOnce();
      expect(assertPdfjsDrawsAllContent).toHaveBeenCalledOnce();
      expect((await verifySealedPdf(build.bytes, trust())).ok).toBe(true);

      // And it is recorded: the same bytes are not checked a second time.
      // At the version of the checks it passed, not as a flattened copy.
      expect(state.rows.get('df1')!.canonicalVersion).toBe(COPY_CHECKS_VERSION);
      vi.mocked(runPdfJob).mockClear();
      state.envelope = envelopeOver(['df1'], [{ id: 'sig', type: 'SIGNATURE', page: 1, x: 0.1, y: 0.8, w: 0.2, h: 0.1 }]);
      await buildSealedEnvelope({ envelopeId: 'env1' });
      expect(jobKinds()).toEqual(['seal']);
      expect(assertGraphicsStateBalanced).toHaveBeenCalledOnce();
    });

    it('checks each of several older copies apart, so a seal of them does not run every check in one job', async () => {
      const original = await fontPagePdf(`0.2 g ${SQUARE} BT /F1 40 Tf 100 400 Td (Terms) Tj ET`, (doc) => ({ Font: { F1: boxTextFont(doc) } }));
      const { row: sound } = await seedCanonicalDocument(state.rows, uploadsDir, 'sound', await textPdf(1, 'SOUND'));
      for (const id of ['a', 'b', 'c']) {
        const row = seedLegacyDocument(state.rows, uploadsDir, id, await textPdf(1, id));
        await recordCopy(row, await olderCopy(original), 5);
        Object.assign(row, { canonicalPageCount: 1, canonicalSealCost: sound.canonicalSealCost });
      }
      state.envelope = envelopeOver(['a', 'b', 'c']);
      // The first attempt is cut short after two copies: a worker that ran out of time on the third.
      let checks = 0;
      vi.mocked(runPdfJob).mockImplementation(((kind: string, ...rest: unknown[]) => {
        if (kind === 'checkCopy' && ++checks === 3) return Promise.reject(new PdfWorkerError('timeout'));
        return (realRun as (...a: unknown[]) => Promise<unknown>)(kind, ...rest);
      }) as never);

      await expect(buildSealedEnvelope({ envelopeId: 'env1' })).rejects.toBeInstanceOf(PdfWorkerError);
      expect(jobKinds()).toEqual(['checkCopy', 'checkCopy', 'checkCopy']);

      // The retry takes up where it stopped: one copy left to check, then the seal.
      vi.mocked(runPdfJob).mockReset().mockImplementation(realRun);
      state.envelope = envelopeOver(['a', 'b', 'c']);
      const build = await buildSealedEnvelope({ envelopeId: 'env1' });
      expect(jobKinds()).toEqual(['checkCopy', 'seal']);
      expect(sealItemFlags()).toEqual([true, true, true]);
      expect((await verifySealedPdf(build.bytes, trust())).ok).toBe(true);
    });
  });

  it('checks a copy whose row has no canonical version, or one made while sealing', async () => {
    const { row: unversioned } = await seedCanonicalDocument(state.rows, uploadsDir, 'df1', await textPdf(1, 'NOVERSION'));
    unversioned.canonicalVersion = null;
    seedLegacyDocument(state.rows, uploadsDir, 'df2', await textPdf(1, 'LEGACY'));
    state.envelope = envelopeOver(['df1', 'df2']);
    vi.mocked(assertGraphicsStateBalanced).mockClear();

    await buildSealedEnvelope({ envelopeId: 'env1' });

    // The copy with no version is checked in its own job, like an older one;
    // the one made while sealing (the version 6 way) is checked again inside the seal.
    expect(jobKinds()).toEqual(['checkCopy', 'canonicalizeV6', 'seal']);
    expect(sealItemFlags()).toEqual([true, undefined]);
    const call = vi.mocked(runPdfJob).mock.calls.find((c) => c[0] === 'seal');
    expect((call![1] as { items: Array<{ flattened?: boolean }> }).items.map((item) => item.flattened)).toEqual([undefined, undefined]);
    // Once for each of those jobs.
    expect(assertGraphicsStateBalanced).toHaveBeenCalledTimes(3);
  });

  it('a seal whose older copy is waiting for its check says which document and until when, and stays retryable', async () => {
    const { row: sound } = await seedCanonicalDocument(state.rows, uploadsDir, 'sound', await textPdf(1, 'SOUND'));
    const row = seedLegacyDocument(state.rows, uploadsDir, 'a', await textPdf(1, 'a'));
    await recordCopy(row, await olderCopy(await textPdf(1, 'OLDER')), 5);
    Object.assign(row, { canonicalPageCount: 1, canonicalSealCost: sound.canonicalSealCost });
    state.envelope = envelopeOver(['a']);
    vi.mocked(runPdfJob).mockRejectedValue(new PdfWorkerError('timeout'));
    // The attempt and the one retry it has at once both run the job.
    for (let i = 0; i < 2; i++) {
      const err = await buildSealedEnvelope({ envelopeId: 'env1' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PdfWorkerError);
      expect(err).not.toBeInstanceOf(CanonicalCheckDeferredError);
    }
    expect(jobKinds()).toEqual(['checkCopy', 'checkCopy']);

    const before = Date.now();
    const err = await buildSealedEnvelope({ envelopeId: 'env1' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CanonicalCheckDeferredError);
    expect(err).toBeInstanceOf(PdfWorkerError);
    expect(err).toMatchObject({ reason: 'timeout', title: 'doc-0.pdf' });
    expect((err as InstanceType<typeof CanonicalCheckDeferredError>).retryAt).toBeGreaterThan(before + 4 * 60_000);
    expect(jobKinds()).toEqual(['checkCopy', 'checkCopy']);
  });

  // A check the host had no memory for is no verdict on the document: not
  // a stored refusal of a legacy upload, and not a seal that can never be retried.
  describe('a copy check that the process could not give memory to', () => {
    const noMemory = () => { throw new RangeError('Array buffer allocation failed'); };

    it('while a legacy item is canonicalized: nothing is stored, and the seal stays retryable', async () => {
      const row = seedLegacyDocument(state.rows, uploadsDir, 'df1', await textPdf(1, 'LEGACY'));
      state.envelope = envelopeOver(['df1']);
      // The flatten job fails for want of memory: a job failure, not a verdict.
      vi.mocked(runPdfJob).mockImplementationOnce(async () => noMemory());

      const err = await buildSealedEnvelope({ envelopeId: 'env1' }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(PdfWorkerError);
      expect((err as InstanceType<typeof PdfWorkerError>).reason).toBe('crashed');
      expect(row).toMatchObject({ canonicalRefusal: null, canonicalSha256: null });
      // The next attempt canonicalizes it and seals.
      await expect(buildSealedEnvelope({ envelopeId: 'env1' })).resolves.toBeDefined();
    });

    it('inside the seal job: not a document to void and replace', async () => {
      const { row } = await seedCanonicalDocument(state.rows, uploadsDir, 'df1', await textPdf(1, 'OLDER'));
      state.envelope = envelopeOver(['df1']);
      // Read with other bytes than the ones sealed: the seal checks the copy itself.
      (state.envelope.items as Array<{ documentFile: Row }>)[0]!.documentFile = { ...row, canonicalSha256: 'f'.repeat(64) };
      vi.mocked(assertPdfjsDrawsAllContent).mockImplementationOnce(noMemory);

      const err = await buildSealedEnvelope({ envelopeId: 'env1' }).catch((e: unknown) => e);

      expect(jobKinds()).toEqual(['seal']);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(SealedContentStructureError);
    });
  });

  it('never skips the check for bytes other than the ones the current-version row names', async () => {
    const { row } = await seedCanonicalDocument(state.rows, uploadsDir, 'df1', await textPdf(1, 'TERMS'));
    // The file on disk is replaced with an unbalanced copy; the row still says current version.
    writeFileSync(join(uploadsDir, row.canonicalStoragePath as string), await unbalancedCanonical());
    state.envelope = envelopeOver(['df1']);

    const err = await buildSealedEnvelope({ envelopeId: 'env1' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CanonicalSealSourceError);
    expect(runPdfJob).not.toHaveBeenCalled();
  });

  it('checks a copy when the row the envelope was read with names other bytes than the one sealed', async () => {
    const { row } = await seedCanonicalDocument(state.rows, uploadsDir, 'df1', await textPdf(1, 'TERMS'));
    state.envelope = envelopeOver(['df1']);
    // The row changed after the envelope was read: its copy is another file, still at the checked version.
    await recordCopy(row, await unbalancedCanonical(), COPY_CHECKS_VERSION);

    const err = await buildSealedEnvelope({ envelopeId: 'env1' }).catch((e: unknown) => e);

    expect(sealItemFlags()).toEqual([undefined]);
    expect(err).toBeInstanceOf(SealedContentStructureError);
    expect(signHex).not.toHaveBeenCalled();
  });
});

describe('sealing a flattened copy (version 7)', () => {
  const jobKinds = () => vi.mocked(runPdfJob).mock.calls.map((c) => c[0]);
  const sealItems = () => {
    const call = vi.mocked(runPdfJob).mock.calls.find((c) => c[0] === 'seal');
    return (call![1] as { items: Array<{ flattened?: boolean; contentChecked?: boolean }> }).items;
  };

  it('holds it to the flattener\'s shape alone, copies its image unchanged, stamps on top, and the seal verifies', async () => {
    const { canonical } = await seedFlattenedDocument(state.rows, uploadsDir, 'df1', await textPdf(2, 'FLAT'));
    expect(state.rows.get('df1')!.canonicalVersion).toBe(CURRENT_CANONICAL_VERSION);
    state.envelope = envelopeOver(['df1'], [{ id: 'sig', type: 'SIGNATURE', page: 1, x: 0.1, y: 0.8, w: 0.2, h: 0.1 }]);
    vi.mocked(assertGraphicsStateBalanced).mockClear();
    vi.mocked(assertPdfjsDrawsAllContent).mockClear();
    vi.mocked(runPdfJob).mockClear(); // the fixture's own canonicalize job

    const build = await buildSealedEnvelope({ envelopeId: 'env1' });

    // No check job, and none of the draw-alike checks inside the seal.
    expect(jobKinds()).toEqual(['seal']);
    expect(sealItems().map((item) => item.flattened)).toEqual([true]);
    expect(assertGraphicsStateBalanced).not.toHaveBeenCalled();
    expect(assertPdfjsDrawsAllContent).not.toHaveBeenCalled();
    expect((await verifySealedPdf(build.bytes, trust())).ok).toBe(true);

    // Each sealed page shows the flattened image, its stream copied byte for byte.
    const expected = readFlattenedCopy(canonical, { maxPages: 10 }).pages;
    const sealed = await PDFDocument.load(build.bytes, { updateMetadata: false });
    expect(sealed.getPageCount()).toBe(3); // two pages and the audit page
    for (const [i, page] of sealed.getPages().slice(0, 2).entries()) {
      const xobjects = page.node.Resources()!.lookup(PDFName.of('XObject'), PDFDict);
      const images = xobjects.keys().map((key) => sealed.context.lookup(xobjects.get(key)))
        .filter((o): o is PDFRawStream => o instanceof PDFRawStream && o.dict.get(PDFName.of('Subtype'))?.toString() === '/Image');
      expect(images.map((image) => Buffer.from(image.contents).equals(Buffer.from(expected[i]!.data)))).toContain(true);
      expect(page.getSize()).toEqual({ width: expected[i]!.widthPt, height: expected[i]!.heightPt });
    }
  });

  it('refuses a row recorded as flattened whose stored copy is not the flattener\'s file', async () => {
    const { row, canonical } = await seedCanonicalDocument(state.rows, uploadsDir, 'df1', await textPdf(1, 'OLD'));
    // A version 6 copy, its row claiming version 7.
    row.canonicalVersion = CURRENT_CANONICAL_VERSION;
    expect(() => readFlattenedCopy(canonical, { maxPages: 10 })).toThrow();
    state.envelope = envelopeOver(['df1']);

    const err = await buildSealedEnvelope({ envelopeId: 'env1' }).catch((e: unknown) => e);

    expect(sealItems().map((item) => item.flattened)).toEqual([true]);
    expect(err).toBeInstanceOf(SealedContentStructureError);
    expect((err as Error).message).toBe("A document's canonical copy is not the file DocuRidge wrote, so it cannot be sealed.");
    expect(signHex).not.toHaveBeenCalled();
  });

  it('makes a legacy item\'s copy the version 6 way at its seal, never flattened', async () => {
    seedLegacyDocument(state.rows, uploadsDir, 'df1', await textPdf(1, 'LEGACY'));
    state.envelope = envelopeOver(['df1']);

    const build = await buildSealedEnvelope({ envelopeId: 'env1' });

    expect(jobKinds()).toEqual(['canonicalizeV6', 'seal']);
    // Admitted as the seal's own work, for the document's organisation (fair-gate.ts).
    expect(vi.mocked(runPdfJob).mock.calls[0]![2]).toMatchObject({ caller: state.rows.get('df1')!.orgId, forSeal: true });
    expect(state.rows.get('df1')!.canonicalVersion).toBe(COPY_CHECKS_VERSION);
    expect(sealItems().map((item) => item.flattened)).toEqual([undefined]);
    expect((await verifySealedPdf(build.bytes, trust())).ok).toBe(true);
  });

  it('never fails a seal for good on a refusal only the flattener makes: the row is canonicalized the version 6 way', async () => {
    // Text in a font it does not embed: refused when a flattened copy was asked for (a sender\'s preview, say).
    const row = seedLegacyDocument(state.rows, uploadsDir, 'df1', flattenTextPdf(flattenFont('Calibri')));
    Object.assign(row, { canonicalRefusal: 'unembedded_font', canonicalVersion: CURRENT_CANONICAL_VERSION });
    state.envelope = envelopeOver(['df1']);

    const build = await buildSealedEnvelope({ envelopeId: 'env1' });

    expect(jobKinds()).toEqual(['canonicalizeV6', 'seal']);
    expect(state.rows.get('df1')).toMatchObject({ canonicalRefusal: null, canonicalVersion: COPY_CHECKS_VERSION });
    expect((await verifySealedPdf(build.bytes, trust())).ok).toBe(true);
  });
});
