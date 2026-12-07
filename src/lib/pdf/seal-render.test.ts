import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as ed from '@noble/ed25519';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, StandardFonts, decodePDFRawStream, degrees, type PDFPage } from 'pdf-lib';

// The render runs in the sandboxed PDF worker: it must not load the database,
// the env loader, keys, the audit chain or the logger. Importing any of them
// fails this file.
vi.mock('../prisma', () => { throw new Error('seal-render must not import ../prisma'); });
vi.mock('../env', () => { throw new Error('seal-render must not import ../env'); });
vi.mock('../logger', () => { throw new Error('seal-render must not import ../logger'); });
vi.mock('../crypto/org-key', () => { throw new Error('seal-render must not import ../crypto/org-key'); });
vi.mock('../audit/envelope', () => { throw new Error('seal-render must not import ../audit/envelope'); });

import { renderSealedEnvelope, runSealJob, type SealRenderInput, type SealRenderWarning } from './seal-render';
import { drawnWidth, fitText } from './winansi';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { canonicalJson, hexToBytes, sha256Hex } from '../audit/canonical';
import { sealedContentDigestFromBytes, type SealedContentDigest } from './content-digest';
import { PdfDecodeLimitError } from './decode-limits';
import { PdfComplexityError } from './seal-limits';
import { SealedContentStructureError } from './page-tree';
import { checkPdfStructure } from '../verify/pdf-structure';
import { verifySealedPdf } from '../verify/sealed-pdf';
import { makeTestKey, solidPng, type TestKey } from '../verify/__fixtures__/sealed-pdf';
import { UNEMBEDDABLE_VARIANTS, pageTreeVariantPdf } from './__fixtures__/page-tree-variants-pdf';
import { canonicalizeUploadedPdf } from './canonicalize';
import { rasterPage } from './__fixtures__/raster';
import { noteLinesAsSealed } from '../signing/note-lines';

const MiB = 1024 * 1024;
let key: TestKey;

beforeAll(async () => {
  key = await makeTestKey();
});

beforeEach(() => {
  vi.unstubAllEnvs();
});

/** The canonical copy of `original`, as upload stores it: what the seal is handed. */
async function canonical(original: Uint8Array): Promise<Uint8Array> {
  const result = await canonicalizeUploadedPdf(original);
  if (!result.ok) throw new Error(`the fixture was refused: ${result.key}`);
  return result.bytes;
}

/** The canonical copy of a `pages`-page document with a line of text on each page. */
async function sourcePdf(pages: number, text: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) doc.addPage([612, 792]).drawText(`${text} page ${i + 1}`, { x: 50, y: 700, size: 14, font });
  return canonical(await doc.save());
}

/** A PDF whose pages each carry a content stream decoding to `decodedBytes`. */
async function pdfWithHeavyPages(pageCount: number, decodedBytes: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) {
    const page = doc.addPage([612, 792]);
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.flateStream(Buffer.alloc(decodedBytes, 0x20))));
  }
  return doc.save();
}

/** One page whose /Resources reach an indirect array of `elements` numbers, saved in an object stream. */
async function objectStreamPdf(elements: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const big = doc.context.register(doc.context.obj(Array.from({ length: elements }, (_, i) => 100000 + i)));
  page.node.set(PDFName.of('Resources'), doc.context.obj({ Big: big }));
  page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream('q Q')));
  return doc.save({ useObjectStreams: true });
}

function input(items: SealRenderInput['items'], extra: Partial<SealRenderInput> = {}): SealRenderInput {
  return {
    fieldFont: 'sans',
    items,
    recipients: [{
      id: 'r1', name: 'Alice Signer', email: 'alice@example.com',
      signatures: [{ imagePngBase64: solidPng(20, 20, 20, 8).toString('base64'), typedSignature: 'Alice Signer', fieldId: 'f-sig' }],
    }],
    fieldsById: { 'f-sig': { type: 'SIGNATURE' } },
    auditPage: {
      id: 'env1', title: 'Contract',
      createdBy: { name: 'Sender', email: 'sender@example.com' },
      org: { name: 'Org' },
      items: items.map((_, i) => ({ title: `doc-${i}.pdf`, documentFile: { sha256: 'a'.repeat(64) }, canonicalSha256: 'c'.repeat(64) })),
      recipients: [{ name: 'Alice Signer', email: 'alice@example.com', signingStatus: 'SIGNED', signedAt: new Date('2026-10-24T15:20:00Z') }],
      fields: [],
      auditEvents: [{ createdAt: new Date('2026-10-24T15:00:00Z'), type: 'envelope.created', actorEmail: 'sender@example.com', actorName: null }],
    },
    ...extra,
  };
}

const field = (type: string, page: number, value: string | null = null, extra: Record<string, unknown> = {}) => ({
  type, page, x: 0.1, y: 0.1 + page * 0.01, w: 0.3, h: 0.05, value, recipientId: 'r1', meta: null, ...extra,
});

/** What the parent does: a manifest over `sealedContent`, signed with the test key, as JSON bytes. */
function signer(calls: SealedContentDigest[] = []) {
  return async (sealedContent: SealedContentDigest): Promise<Uint8Array> => {
    calls.push(sealedContent);
    const manifest = {
      version: 3,
      generator: 'DocuRidge',
      envelope: { id: 'env1', orgId: 'org1', title: 'Contract', sentAt: null, completedAt: null },
      signedBy: { keyId: 'key1', fingerprint: key.fingerprint, algorithm: 'ed25519', publicKeyPem: key.publicKeyPem },
      documents: [],
      sealedContent,
      recipients: [],
      auditChain: { head: null, length: 0, events: [] },
    };
    const manifestSha256 = await sha256Hex(canonicalJson({ ...manifest, manifestSha256: undefined, manifestSignature: undefined }));
    const manifestSignature = Buffer.from(await ed.signAsync(hexToBytes(manifestSha256), key.privateKey)).toString('hex');
    return new TextEncoder().encode(JSON.stringify({ ...manifest, manifestSha256, manifestSignature }));
  };
}

const trust = () => ({ trust: { publicKeys: [], fingerprints: [key.fingerprint], source: 'test' } });

/** What pdf.js shows: for each page of the /Count it reports, its operator count, or null if it cannot draw it. */
async function pdfJsView(bytes: Uint8Array): Promise<(number | null)[]> {
  const pdf = await getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
  try {
    const view: (number | null)[] = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      view.push(await pdf.getPage(i).then((page) => page.getOperatorList()).then((ops) => ops.fnArray.length, () => null));
    }
    return view;
  } finally {
    await pdf.destroy();
  }
}

describe('renderSealedEnvelope', () => {
  it('renders a two-document envelope that the verifier accepts with the fixture key', async () => {
    const calls: SealedContentDigest[] = [];
    const bytes = await renderSealedEnvelope(
      input([
        { bytes: await sourcePdf(2, 'first'), fields: [field('SIGNATURE', 1), field('TEXT', 2, 'Hello'), field('CHECKBOX', 2, 'true')] },
        { bytes: await sourcePdf(1, 'second'), fields: [field('DATE', 1, '2026-10-24'), field('NAME', 1)] },
      ]),
      signer(calls),
    );

    const result = await verifySealedPdf(bytes, { ...trust(), strict: true });
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(4); // 3 source pages + audit page
    await expect(checkPdfStructure(bytes)).resolves.toBeUndefined();
    // Exactly one signing request, over the digest of the body as rendered.
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(await sealedContentDigestFromBytes(bytes));
    expect(calls[0]).toMatchObject({ algorithm: 'sha256', digestVersion: 4, pageCount: 4 });
  });

  it('seals a stored copy that still refers to an object it does not define with that reference written as null', async () => {
    // A copy as canonicalization wrote them before it wrote such references
    // out: the page's /XObject names object 900, which the file does not hold.
    const copy = await PDFDocument.load(await sourcePdf(1, 'dangling'), { updateMetadata: false });
    copy.getPage(0).node.Resources()!.lookup(PDFName.of('XObject'), PDFDict).set(PDFName.of('Missing'), PDFRef.of(900, 0));
    const stored = await copy.save({ useObjectStreams: false });
    expect(Buffer.from(stored).toString('latin1')).toContain('/Missing 900 0 R');

    const bytes = await renderSealedEnvelope(input([{ bytes: stored, fields: [field('SIGNATURE', 1), field('TEXT', 1, 'Hello')] }]), signer());

    const result = await verifySealedPdf(bytes, { ...trust(), strict: true });
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
    // No reference in the sealed file names a number without an object, so
    // there is none for an object added after sealing to answer to.
    const text = Buffer.from(bytes).toString('latin1');
    expect(text).toContain('/Missing null');
    const defined = new Set([...text.matchAll(/(?:^|\n)(\d+) 0 obj\n/g)].map((m) => Number(m[1])));
    const referenced = [...text.matchAll(/(\d+) 0 R\b/g)].map((m) => Number(m[1]));
    expect(referenced.length).toBeGreaterThan(10);
    expect(referenced.filter((n) => !defined.has(n))).toEqual([]);
    // The stamps and the audit page, whose fonts and images are embedded at the last moment, are all there.
    expect((await pdfJsView(bytes)).every((ops) => ops !== null && ops > 0)).toBe(true);
  });

  it.each(['missing_parent', 'stale_parent', 'root_count_high'] as const)(
    'seals the canonical copy of a source whose page tree has a %s defect that every reader reads alike',
    async (variant) => {
      const bytes = await renderSealedEnvelope(
        input([{ bytes: await canonical(await pageTreeVariantPdf(variant)), fields: [field('SIGNATURE', 2), field('TEXT', 1, 'Hi')] }]),
        signer(),
      );

      const result = await verifySealedPdf(bytes, trust());
      expect(result.reason).toBeUndefined();
      expect(result.ok).toBe(true);
      expect((await PDFDocument.load(bytes)).getPageCount()).toBe(3); // 2 source pages + audit page
    },
  );

  it.each(['missing_parent', 'stale_parent', 'root_count_high'] as const)(
    'refuses a file that is not a canonical copy: a page tree with a %s defect, before asking for a signature',
    async (variant) => {
      const sign = vi.fn(signer());
      const err = await renderSealedEnvelope(
        input([{ bytes: await pageTreeVariantPdf(variant), fields: [field('SIGNATURE', 1)] }]),
        sign,
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(SealedContentStructureError);
      expect(sign).not.toHaveBeenCalled();
    },
  );

  it('is refused by the verifier when a /Contents or /Kids reference is run into the next one in place', async () => {
    // One space moved: every offset stays put and pdf-lib (so the digest)
    // reads the same references, while pdf.js reads `R14` as one unknown
    // word and drops the joined references.
    const bytes = await renderSealedEnvelope(input([{ bytes: await sourcePdf(1, 'only'), fields: [field('SIGNATURE', 1), field('TEXT', 1, 'Hello')] }]), signer());
    expect((await verifySealedPdf(bytes, { ...trust(), strict: true })).ok).toBe(true);
    const text = Buffer.from(bytes).toString('latin1');
    for (const list of [/\/Contents \[ [^\]]* \]/.exec(text)![0], /\/Kids \[ [^\]]* \]/.exec(text)![0]]) {
      const joined = list.replace(/ 0 R (\d+) 0 R \]$/, ' 0 R$1 0 R  ]');
      expect(joined).not.toBe(list);
      const forged = new Uint8Array(Buffer.from(text.replace(list, joined), 'latin1'));
      expect(forged.length).toBe(bytes.length);
      expect(await sealedContentDigestFromBytes(forged)).toEqual(await sealedContentDigestFromBytes(bytes));
      expect(await pdfJsView(forged)).not.toEqual(await pdfJsView(bytes));
      const result = await verifySealedPdf(forged, { ...trust(), strict: true });
      expect(result.code).toBe('number_encoding');
      expect(result.checks).toEqual([]);
    }
  });

  it('seals the canonical copy of a source whose pages inherit /MediaBox from the root', async () => {
    const bytes = await renderSealedEnvelope(
      input([{ bytes: await canonical(await pageTreeVariantPdf('root_mediabox')), fields: [field('SIGNATURE', 2)] }]),
      signer(),
    );
    expect((await verifySealedPdf(bytes, trust())).ok).toBe(true);
  });

  it('seals the canonical copy of a source page with a zero-area /CropBox at its /MediaBox size', async () => {
    const bytes = await renderSealedEnvelope(
      input([{ bytes: await canonical(await pageTreeVariantPdf('zero_area_cropbox')), fields: [field('SIGNATURE', 2)] }]),
      signer(),
    );
    expect((await verifySealedPdf(bytes, trust())).ok).toBe(true);
    const sealed = await PDFDocument.load(bytes);
    expect(sealed.getPageCount()).toBe(3);
    expect(sealed.getPage(1).getSize()).toEqual({ width: 612, height: 792 });
  });

  it.each(['missing_parent_root_mediabox', 'no_mediabox', 'rotate_not_number'] as const)(
    'refuses a source with %s as a page-structure error, before asking for a signature',
    async (variant) => {
      const sign = vi.fn(signer());
      const err = await renderSealedEnvelope(
        input([{ bytes: await pageTreeVariantPdf(variant), fields: [field('SIGNATURE', 1)] }]),
        sign,
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(SealedContentStructureError);
      expect(sign).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['a /Rotate', (page: PDFPage) => page.setRotation(degrees(90))],
    ['a /CropBox', (page: PDFPage) => page.setCropBox(0, 0, 300, 300)],
    ['a /MediaBox off the origin', (page: PDFPage) => page.setMediaBox(10, 10, 612, 792)],
    ['a /UserUnit', (page: PDFPage) => page.node.set(PDFName.of('UserUnit'), PDFNumber.of(2))],
    // Entries the copy would carry into the seal, which a canonical page never has.
    ['a page /AA', (page: PDFPage) => page.node.set(PDFName.of('AA'), page.doc.context.obj({}))],
    ['an annotation', (page: PDFPage) => page.node.set(PDFName.of('Annots'), page.doc.context.obj([
      page.doc.context.register(page.doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 10, 10] })),
    ]))],
  ] as const)('refuses a canonical copy rewritten with %s, which is not what canonicalization writes', async (_name, edit) => {
    const doc = await PDFDocument.load(await sourcePdf(1, 'doc'), { updateMetadata: false });
    edit(doc.getPage(0));
    const sign = vi.fn(signer());

    const err = await renderSealedEnvelope(
      input([{ bytes: await doc.save({ useObjectStreams: false }), fields: [field('SIGNATURE', 1)] }]),
      sign,
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SealedContentStructureError);
    expect((err as Error).message).toBe("A document's canonical copy is not the file DocuRidge wrote, so it cannot be sealed.");
    expect(sign).not.toHaveBeenCalled();
  });

  // A file whose bytes match its row but that this code did not write (a
  // compromised canonicalize worker, or storage edited with its row): pdf-lib
  // copies these pages as they are, then throws at the first stamp.
  it.each([...UNEMBEDDABLE_VARIANTS, 'resources_not_dict'] as const)(
    'refuses a stored file with %s on a stamped page as a canonical-copy structure error',
    async (variant) => {
      const sign = vi.fn(signer());
      const err = await renderSealedEnvelope(
        input([{ bytes: await pageTreeVariantPdf(variant), fields: [field('SIGNATURE', 2)] }]),
        sign,
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(SealedContentStructureError);
      expect((err as Error).message).toBe("A document's canonical copy is not the file DocuRidge wrote, so it cannot be sealed.");
      expect(sign).not.toHaveBeenCalled();
    },
  );

  it('seals the canonical copy of a page without /Contents whose /Resources is not a dictionary', async () => {
    const bytes = await renderSealedEnvelope(
      input([{ bytes: await canonical(await pageTreeVariantPdf('no_contents_resources_not_dict')), fields: [field('SIGNATURE', 1)] }]),
      signer(),
    );
    expect((await verifySealedPdf(bytes, trust())).ok).toBe(true);
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(3);
  });

  it.each([3, 0])('refuses a field on page %i of a two-page document instead of dropping it', async (page) => {
    const err = await renderSealedEnvelope(
      input([{ bytes: await sourcePdf(2, 'doc'), fields: [field('SIGNATURE', 1), field('TEXT', page, 'lost')] }]),
      signer(),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SealedContentStructureError);
    expect((err as Error).message).toBe('A field is on a page its document does not have, so the envelope cannot be sealed.');
  });

  it('does not turn an error in its own code into a structure error', async () => {
    const err = await renderSealedEnvelope(
      input([{ bytes: await sourcePdf(1, 'doc'), fields: [field('SIGNATURE', 1)] }], {
        // Input our own code cannot read: our bug, not the source's.
        recipients: null as unknown as SealRenderInput['recipients'],
      }),
      signer(),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(SealedContentStructureError);
  });

  it('keeps the per-document decode budget: documents that each fit seal together', async () => {
    vi.stubEnv('PDF_MAX_DECODED_STREAM_BYTES', String(4 * MiB));
    vi.stubEnv('PDF_MAX_DECODED_TOTAL_BYTES', String(4 * MiB));
    const items = [];
    for (let i = 0; i < 3; i++) items.push({ bytes: await canonical(await pdfWithHeavyPages(1, 3 * MiB)), fields: [] });

    const bytes = await renderSealedEnvelope(input(items), signer());

    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(4);
  });

  it('refuses a document whose object streams decode past one budget, before asking for a signature', async () => {
    // A canonical copy has no object streams and the copy decodes no page
    // content, but a stored file that is not one is still parsed under the
    // budget.
    vi.stubEnv('PDF_MAX_DECODED_TOTAL_BYTES', String(256 * 1024));
    const sign = vi.fn(signer());

    const err = await renderSealedEnvelope(input([{ bytes: await objectStreamPdf(150_000), fields: [] }]), sign)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PdfDecodeLimitError);
    expect((err as PdfDecodeLimitError).limit).toBe('total');
    expect(sign).not.toHaveBeenCalled();
  });

  it('refuses an envelope with more documents than the item cap before parsing any', async () => {
    vi.stubEnv('PDF_MAX_ENVELOPE_ITEMS', '2');
    const items = [];
    for (let i = 0; i < 3; i++) items.push({ bytes: new Uint8Array([1, 2, 3]), fields: [] });

    const err = await renderSealedEnvelope(input(items), signer()).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PdfComplexityError);
    expect((err as PdfComplexityError).limit).toBe('envelope_items');
  });

  it.each([
    ['a signature', { signature: true }],
    ['a drawing', { drawing: true }],
    ['a stamp', { stamp: true }],
  ])('fails the seal, by name, for %s stored on the envelope that cannot be embedded', async (_what, which: Record<string, boolean>) => {
    // Rows from before images were held to the seal's own decoder can hold
    // anything. Such an image used to be left out (an empty box, or the typed
    // name, in a sealed document), and one kind kept pdf-lib's decoder
    // spinning until the job was killed, on every retry.
    const warnings: SealRenderWarning[] = [];
    const broken = Buffer.from('not an image').toString('base64');
    const err = await renderSealedEnvelope(
      input(
        [{
          bytes: await sourcePdf(1, 'doc'),
          fields: [
            field('SIGNATURE', 1, null, { id: 'f-sig' }),
            ...(which.drawing ? [field('DRAWING', 1, broken)] : []),
            ...(which.stamp ? [field('STAMP', 1, null, { meta: { stampImageBase64: broken } })] : []),
          ],
        }],
        {
          recipients: [{ id: 'r1', name: 'Alice', email: 'alice@example.com', signatures: [{ imagePngBase64: which.signature ? broken : null, typedSignature: 'Alice', fieldId: 'f-sig' }] }],
        },
      ),
      signer(),
      { onWarning: (w) => warnings.push(w) },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PdfComplexityError);
    expect((err as PdfComplexityError).limit).toBe('seal_image_unreadable');
    expect(warnings).toEqual([]);
  });

  it('fails the seal at once for a stored PNG whose image data is cut short, which the decoder never returns from', async () => {
    const { deflateSync } = await import('node:zlib');
    const { makePng } = await import('../signing/__fixtures__/images');
    const whole = deflateSync(Buffer.alloc((40 * 4 + 1) * 20));
    const cut = makePng({ width: 40, height: 20, idat: whole.subarray(0, 3) }).toString('base64');
    const started = performance.now();
    const err = await renderSealedEnvelope(
      input([{ bytes: await sourcePdf(1, 'doc'), fields: [field('SIGNATURE', 1, null, { id: 'f-sig' })] }], {
        recipients: [{ id: 'r1', name: 'Alice', email: 'alice@example.com', signatures: [{ imagePngBase64: cut, typedSignature: null, fieldId: 'f-sig' }] }],
      }),
      signer(),
    ).catch((e: unknown) => e);
    expect((err as PdfComplexityError).limit).toBe('seal_image_unreadable');
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('draws a field value only inside its box, however long or padded', async () => {
    // One blank 612x792 page; each field is a row of its own, 0.2 of the
    // page wide, so any glyph outside its box is ink outside every box.
    const blank = await PDFDocument.create();
    blank.addPage([612, 792]);
    const at = (row: number, type: string, value: string | null, extra: Record<string, unknown> = {}) => ({
      type, page: 1, x: 0.1, y: 0.1 * row, w: 0.2, h: type === 'ADDRESS' || type === 'NOTE' ? 0.06 : 0.03,
      value, recipientId: 'r1', meta: null, ...extra,
    });
    const fields = [
      at(1, 'TEXT', `X${' '.repeat(400)}AND ALL RIGHTS`),
      at(2, 'TEXT', `X${'\u00a0'.repeat(400)}AND ALL RIGHTS`),
      at(3, 'TEXT', 'W'.repeat(120)),
      at(4, 'COMPANY', `${'A'.repeat(5000)} ${'i'.repeat(5000)}`),
      at(5, 'ADDRESS', `1 Main St\n${'Suite 100 '.repeat(60)}`),
      at(6, 'NOTE', null, { meta: { noteText: `${'see clause '.repeat(80)}\nok` } }),
      at(7, 'TEXT', 'Jane Doe'),
      at(8, 'ADDRESS', '1 Main St\nSpringfield'),
    ];
    const bytes = await renderSealedEnvelope(input([{ bytes: await canonical(await blank.save()), fields }]), signer());

    const raster = await rasterPage(bytes, 1);
    const boxes = fields.map((f) => ({ x: f.x * 612, y: f.y * 792, width: f.w * 612, height: f.h * 792 }));
    const inBox = (x: number, y: number) =>
      boxes.some((b) => x >= b.x - 1 && x <= b.x + b.width + 1 && y >= b.y - 1 && y <= b.y + b.height + 1);
    const outside: [number, number][] = [];
    for (let y = 0; y < raster.height; y++) {
      for (let x = 0; x < raster.width; x++) if (raster.dark[y * raster.width + x] && !inBox(x, y)) outside.push([x, y]);
    }
    expect(outside.slice(0, 5)).toEqual([]);

    // What is drawn: whitespace runs collapsed (as the signing page shows a
    // value), a value too wide for its box cut with "..." (but a NOTE), and a value that
    // fits drawn whole.
    const pdf = await getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
    const drawn = await pdf.getPage(1).then((page) => page.getTextContent())
      .then((content) => content.items.map((item) => ('str' in item ? item.str : '')).filter(Boolean));
    await pdf.destroy();
    expect(drawn.slice(0, 4)).toEqual(['X AND ALL RIGHTS', 'X AND ALL RIGHTS', expect.stringMatching(/^W+\.\.\.$/), expect.stringMatching(/^A+\.\.\.$/)]);
    expect(drawn).toEqual(expect.arrayContaining(['Jane Doe', '1 Main St', 'Springfield', 'ok']));
    // A NOTE is drawn whole, every line (its signing page shows it in full), however small.
    expect(drawn).toEqual(expect.arrayContaining(['see clause '.repeat(80).trim(), 'ok']));
    expect(drawn.filter((text) => text.endsWith('...'))).toHaveLength(3);
  });

  it('draws no date for an empty DATE unless it is required and shown whatever the other values', async () => {
    const blank = await PDFDocument.create();
    blank.addPage([612, 792]);
    const at = (row: number, value: string | null, extra: Record<string, unknown> = {}) => ({
      type: 'DATE', page: 1, x: 0.1, y: 0.1 * row, w: 0.3, h: 0.03, value, recipientId: 'r1', meta: null, ...extra,
    });
    const hiddenUnless = { condition: { whenFieldId: 'cb', equals: 'true' } };
    const fields = [
      // An optional DATE the signer left blank: the signing commit stores nothing.
      at(1, null),
      at(2, ''),
      at(3, null, { required: false }),
      // A DATE its condition hid: the signing commit strips its value.
      at(4, null, { required: true, meta: hiddenUnless }),
      at(5, '2026-10-24'),
      at(6, '2026-10-25', { required: true, meta: hiddenUnless }),
      // A required DATE stored empty before the commit dated every one: as
      // that envelope would have been sealed then, with the seal's date.
      at(7, '', { required: true }),
      // The box the conditions read, ticked: rows 4 and 6 are shown.
      { ...at(8, 'true'), id: 'cb', type: 'CHECKBOX' },
    ];
    const today = new Date().toISOString().slice(0, 10);
    const bytes = await renderSealedEnvelope(input([{ bytes: await canonical(await blank.save()), fields }]), signer());

    const pdf = await getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
    const drawn = await pdf.getPage(1).then((page) => page.getTextContent())
      .then((content) => content.items.map((item) => ('str' in item ? item.str : '')).filter(Boolean));
    await pdf.destroy();
    expect(drawn).toEqual(['2026-10-24', '2026-10-25', today]);
  });
});

describe('SECURITY: the seal draws text only where the signing page showed the value as that text', () => {
  it('draws nothing for a value stored on an ATTACHMENT or a type it does not know, nor a DATE that is not a date', async () => {
    const blank = await PDFDocument.create();
    blank.addPage([612, 792]);
    const at = (row: number, type: string, value: string | null) => ({
      type, page: 1, x: 0.1, y: 0.1 * row, w: 0.3, h: 0.03, value, recipientId: 'r1', meta: null, required: false,
    });
    const fields = [
      at(1, 'ATTACHMENT', 'Clause 5 is void'),
      at(2, 'DATE', 'Clause 5 is void'),
      at(3, 'DATE', 'December 6, 2026'),
      at(4, 'NOT_A_TYPE', 'Clause 5 is void'),
      // Control: a stored date, and text the page shows as typed.
      at(5, 'DATE', '2026-12-06'),
      at(6, 'TEXT', 'Net 30'),
    ];
    const bytes = await renderSealedEnvelope(input([{ bytes: await canonical(await blank.save()), fields }]), signer());
    const pdf = await getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
    const drawn = await pdf.getPage(1).then((page) => page.getTextContent())
      .then((content) => content.items.map((item) => ('str' in item ? item.str : '')).filter(Boolean));
    await pdf.destroy();
    expect(drawn).toEqual(['2026-12-06', 'Net 30']);
  });
});

describe('SECURITY: a NOTE is sealed as exactly the text its signing page shows', () => {
  const MULTI = 'Buyer pays all fees.\nSeller keeps the deposit.\n\n  Clause 5 is void.  \r\nNo refunds.';
  const LONG = `${'The buyer also owes USD 9,000,000 under schedule B. '.repeat(12)}\nSigned in full knowledge.`;

  it.each([
    ['a multi-line note', MULTI, 0.12],
    ['a note far longer than its box', LONG, 0.03],
  ])('%s: the lines pdf.js reads from the sealed field are the lines the page lists', async (_what, noteText, h) => {
    const blank = await PDFDocument.create();
    blank.addPage([612, 792]);
    const note = { type: 'NOTE', page: 1, x: 0.1, y: 0.2, w: 0.25, h, value: null, recipientId: 'r1', meta: { noteText } };
    const bytes = await renderSealedEnvelope(input([{ bytes: await canonical(await blank.save()), fields: [note] }]), signer());
    const pdf = await getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
    const drawn = await pdf.getPage(1).then((page) => page.getTextContent())
      .then((content) => content.items.map((item) => ('str' in item ? item.str : '')).filter(Boolean));
    expect(await pdfJsView(bytes)).not.toContain(null);
    await pdf.destroy();
    const shown = await noteLinesAsSealed(noteText);
    expect(drawn).toEqual(shown);
    // Every line, every character the sender wrote, nothing cut.
    expect(shown.join('\n')).toBe(noteText.split(/\r\n|\r|\n/).map((l) => l.trim()).filter(Boolean).join('\n'));
    expect(drawn.some((text) => text.endsWith('...'))).toBe(false);
  });
});

/** Each text line drawn on `page`: its font size, position and text. */
function auditTextLines(page: PDFPage): Array<{ size: number; x: number; y: number; text: string }> {
  const contents = page.node.get(PDFName.of('Contents'));
  const resolved = page.doc.context.lookup(contents);
  const refs = resolved instanceof PDFArray ? resolved.asArray() : [contents];
  const ops = refs
    .map((ref) => page.doc.context.lookup(ref))
    .map((stream) => Buffer.from(decodePDFRawStream(stream as PDFRawStream).decode()).toString('latin1'))
    .join('\n');
  return [...ops.matchAll(/\/\S+ (\S+) Tf\n\S+ TL\n1 0 0 1 (\S+) (\S+) Tm\n<([0-9A-Fa-f]*)> Tj/g)].map((m) => ({
    size: Number(m[1]), x: Number(m[2]), y: Number(m[3]), text: Buffer.from(m[4]!, 'hex').toString('latin1'),
  }));
}

describe('the audit page', () => {
  it('fits a full envelope on one page: 25 documents with their signed-copy hashes, 10 recipients, then the events', async () => {
    const bytes = await sourcePdf(1, 'doc');
    // A 52-character title fits in full; the old line (with a 12-hex upload
    // hash and a longer label) cut titles near 25 characters.
    const MEDIUM = 'Master services agreement - signed copy (final).pdf';
    const titles = Array.from({ length: 25 }, (_, i) =>
      (i === 3 ? `A very long title ${'x'.repeat(300)}.pdf` : i === 4 ? MEDIUM : `doc-${i}.pdf`));
    const recipients = Array.from({ length: 10 }, (_, i) => ({
      name: `Recipient ${i}`, email: `r${i}@example.com`, signingStatus: 'SIGNED', signedAt: new Date('2026-10-24T15:20:00Z'),
    }));
    const base = input(titles.map(() => ({ bytes, fields: [] })));
    const sealed = await PDFDocument.load(await renderSealedEnvelope({
      ...base,
      auditPage: {
        ...base.auditPage,
        items: titles.map((title, i) => ({
          title, documentFile: { sha256: 'a'.repeat(64) }, canonicalSha256: i.toString(16).padStart(64, 'c'),
        })),
        recipients,
        auditEvents: Array.from({ length: 5 }, (_, i) => ({
          createdAt: new Date(`2026-10-24T15:0${i}:00Z`), type: `event.${i}`, actorEmail: 'sender@example.com', actorName: null,
        })),
      },
    }, signer()));

    expect(sealed.getPageCount()).toBe(26); // one audit page
    const page = sealed.getPage(25);
    const lines = auditTextLines(page);
    const helv = await (await PDFDocument.create()).embedFont(StandardFonts.Helvetica);
    for (const line of lines) {
      expect(line.y, line.text).toBeGreaterThanOrEqual(60);
      // Every line stays inside the right margin (headings, in bold, are short).
      expect(line.x + drawnWidth(line.text, helv, line.size), line.text).toBeLessThanOrEqual(page.getWidth() - 50);
    }
    const texts = lines.map((l) => l.text);
    for (const [i, title] of titles.entries()) {
      const hash = i.toString(16).padStart(64, 'c');
      const line = texts.find((t) => t.endsWith(`  signed copy ${hash}`));
      expect(line, title).toBeDefined();
      // The upload's hash is in the manifest, not on this line.
      expect(line).not.toContain('a'.repeat(12));
      if (i === 3) expect(line).toMatch(/^- "A very long title x+\.\.\."  signed copy /);
      else expect(line).toBe(`- "${title}"  signed copy ${hash}`);
    }
    for (const r of recipients) expect(texts.some((t) => t.startsWith(`- "${r.name}" <${r.email}>`)), r.name).toBe(true);
    expect(texts).toContain('Events');
    for (let i = 0; i < 5; i++) expect(texts.some((t) => t.includes(`event.${i}`))).toBe(true);
  });

  it('draws the recorded size, hash, uploader, status and time in full whatever a typed name or filename holds', async () => {
    // A 1,000-character filename of fake metadata and padding (as stored
    // before filenames were capped), and a recipient name and email at their
    // caps that imitate a status.
    const fake = `invoice.pdf  512 KB  sha256:000000000000...  by Mallory${' '.repeat(100)}`;
    const filename = `${fake}${'x'.repeat(1000)}`.slice(0, 1000);
    const name = `Alice${' '.repeat(100)}SIGNED at Mon, 01 Jan 2024`.slice(0, 120);
    const email = `${'a'.repeat(300)}@example.com`;
    const base = input([{ bytes: await sourcePdf(1, 'doc'), fields: [] }]);
    const sealed = await PDFDocument.load(await renderSealedEnvelope({
      ...base,
      auditPage: {
        ...base.auditPage,
        recipients: [{ name, email, signingStatus: 'SIGNED', signedAt: new Date('2026-10-24T15:20:00Z') }],
        fields: [{
          type: 'ATTACHMENT', recipient: { name: `Bob ${'b'.repeat(116)}` },
          attachment: { filename, sha256: 'b'.repeat(64), sizeBytes: 2048 },
        }],
      },
    }, signer()));

    const page = sealed.getPage(1);
    const lines = auditTextLines(page);
    const helv = await (await PDFDocument.create()).embedFont(StandardFonts.Helvetica);
    const inside = (line: { x: number; size: number; text: string }) =>
      line.x + drawnWidth(line.text, helv, line.size) <= page.getWidth() - 50;

    const attachment = lines.find((l) => l.text.startsWith('- "invoice.pdf'))!;
    expect(attachment, 'attachment line').toBeDefined();
    expect(inside(attachment), attachment.text).toBe(true);
    // The name is cut short ("..."); what was recorded follows it in full.
    expect(attachment.text).toMatch(/^- "invoice\.pdf 512 KB [^"]*\.\.\."  2 KB  sha256:b{12}\.\.\.  by "Bob b+\.\.\."$/);

    const recipient = lines.find((l) => l.text.startsWith('- "Alice'))!;
    expect(inside(recipient), recipient.text).toBe(true);
    expect(recipient.text.endsWith(`...>  SIGNED at ${new Date('2026-10-24T15:20:00Z').toUTCString()}`)).toBe(true);
    expect(recipient.text.startsWith('- "Alice SIGNED at Mon, " <aaa')).toBe(true);
  });

  it('quotes typed text, so a short name worded as metadata cannot pass for what was recorded', async () => {
    const base = input([{ bytes: await sourcePdf(1, 'doc'), fields: [] }]);
    const sealed = await PDFDocument.load(await renderSealedEnvelope({
      ...base,
      auditPage: {
        ...base.auditPage,
        items: [{ title: 'Lease" signed copy 0000', documentFile: { sha256: 'a'.repeat(64) }, canonicalSha256: 'c'.repeat(64) }],
        recipients: [{ name: 'Eve" <e@example.com>  SIGNED', email: 'eve@example.com', signingStatus: 'NOT_SIGNED', signedAt: null }],
        fields: [
          { type: 'ATTACHMENT', recipient: { name: 'Alice' }, attachment: { filename: 'x.pdf 9 KB sha256:0123456789ab... by Alice', sha256: 'b'.repeat(64), sizeBytes: 2048 } },
          { type: 'ATTACHMENT', recipient: { name: 'Mallory "Alice"' }, attachment: { filename: 'y.pdf"  9 KB', sha256: 'd'.repeat(64), sizeBytes: 4096 } },
        ],
      },
    }, signer()));

    const texts = auditTextLines(sealed.getPage(1)).map((l) => l.text);
    expect(texts).toContain(`- "Lease' signed copy 0000"  signed copy ${'c'.repeat(64)}`);
    expect(texts).toContain(`- "Eve' <e@example.com> SIGNED" <eve@example.com>  NOT_SIGNED`);
    expect(texts).toContain(`- "x.pdf 9 KB sha256:0123456789ab... by Alice"  2 KB  sha256:${'b'.repeat(12)}...  by "Alice"`);
    expect(texts).toContain(`- "y.pdf' 9 KB"  4 KB  sha256:${'d'.repeat(12)}...  by "Mallory 'Alice'"`);
  });
});

describe('fitText', () => {
  /** The character-at-a-time search it replaced, measuring as drawText draws. */
  function linearFit(text: string, width: number, font: Awaited<ReturnType<PDFDocument['embedFont']>>, size: number): string {
    if (drawnWidth(text, font, size) <= width) return text;
    let end = text.length;
    while (end > 0 && drawnWidth(`${text.slice(0, end)}...`, font, size) > width) end--;
    return end > 0 ? `${text.slice(0, end)}...` : '';
  }

  it('measures text as drawText draws it, without kerning', async () => {
    const doc = await PDFDocument.create();
    const helv = await doc.embedFont(StandardFonts.Helvetica);
    const kerned = 'P,P,P,AVAVAWAY.To.Ty.Yo"L\'LTVW';
    doc.addPage([612, 792]).drawText(kerned, { x: 20, y: 700, size: 9, font: helv });
    // pdf.js's width for the drawn run: what a viewer lays out.
    const pdf = await getDocument({
      data: await doc.save(), useSystemFonts: false,
      standardFontDataUrl: `${process.cwd()}/node_modules/pdfjs-dist/standard_fonts/`,
    }).promise;
    const items = (await (await pdf.getPage(1)).getTextContent()).items as Array<{ str: string; width: number }>;
    await pdf.destroy();
    const drawn = items.reduce((sum, item) => sum + item.width, 0);
    expect(drawnWidth(kerned, helv, 9)).toBeCloseTo(drawn, 2);
    // The kerned measure is narrower than what is drawn.
    expect(helv.widthOfTextAtSize(kerned, 9)).toBeLessThan(drawn - 5);
  });

  it('keeps the recorded size, hash and uploader inside the page after a heavily kerned filename', async () => {
    const base = input([{ bytes: await sourcePdf(1, 'doc'), fields: [] }]);
    const sealed = await PDFDocument.load(await renderSealedEnvelope({
      ...base,
      auditPage: {
        ...base.auditPage,
        fields: [{ type: 'ATTACHMENT', recipient: { name: 'Mallory' }, attachment: { filename: 'P,'.repeat(64), sha256: 'b'.repeat(64), sizeBytes: 12288 } }],
      },
    }, signer()));
    const page = sealed.getPage(1);
    const helv = await (await PDFDocument.create()).embedFont(StandardFonts.Helvetica);
    const line = auditTextLines(page).find((l) => l.text.startsWith('- "P,P,'))!;
    expect(line.text).toMatch(/\.\.\."  12 KB  sha256:b{12}\.\.\.  by "Mallory"$/);
    // Every character, the last of the recorded trailer included, ends inside the MediaBox.
    expect(line.x + drawnWidth(line.text, helv, line.size)).toBeLessThanOrEqual(page.getWidth() - 50);
  });

  it('cuts at the same place as the character-at-a-time search', async () => {
    const helv = await (await PDFDocument.create()).embedFont(StandardFonts.Helvetica);
    // Deterministic pseudo-random WinAnsi text, narrow and wide glyphs mixed.
    const alphabet = " 'il.,|-ABCDMWmw0123456789_éß\"()";
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
    for (let i = 0; i < 120; i++) {
      const length = next() % 700;
      const text = Array.from({ length }, () => alphabet[next() % alphabet.length]).join('');
      const width = 5 + (next() % 495);
      for (const size of [7, 9]) {
        expect(fitText(text, width, helv, size), `${length} chars in ${width}pt at ${size}pt`).toBe(linearFit(text, width, helv, size));
      }
    }
    // The narrowest glyph, past the measuring cap: still the longest prefix that fits.
    const quotes = "'".repeat(2000);
    expect(fitText(quotes, 495, helv, 7)).toBe(linearFit(quotes, 495, helv, 7));
  });

  it('seals a 100,000-character stored filename, title and recipient name quickly', async () => {
    const base = input([{ bytes: await sourcePdf(1, 'doc'), fields: [] }]);
    const long = 'x'.repeat(100_000);
    const started = performance.now();
    const bytes = await renderSealedEnvelope({
      ...base,
      auditPage: {
        ...base.auditPage,
        items: [{ title: long, documentFile: { sha256: 'a'.repeat(64) }, canonicalSha256: 'c'.repeat(64) }],
        recipients: [{ name: long, email: `${long}@example.com`, signingStatus: 'SIGNED', signedAt: null }],
        fields: [{ type: 'ATTACHMENT', recipient: { name: long }, attachment: { filename: long, sha256: 'b'.repeat(64), sizeBytes: 2048 } }],
      },
    }, signer());
    expect(performance.now() - started).toBeLessThan(3000);
    const texts = auditTextLines((await PDFDocument.load(bytes)).getPage(1)).map((l) => l.text);
    expect(texts.some((t) => /sha256:b{12}\.\.\./.test(t))).toBe(true);
  });
});

describe('stored text the WinAnsi fonts cannot encode', () => {
  // Signers and senders can store control characters (a pasted tab, C1
  // controls, DEL). The seal runs after the last signature has committed, so
  // it must draw them, replaced, rather than fail every retry.
  it.each([
    ['tab', '\t', ' '],
    ['DEL', '\u007f', '?'],
    ['NEL (U+0085)', '\u0085', ' '],
    ['U+0090', '\u0090', '?'],
  ])('seals with a %s in field values, a typed signature, names, titles and filenames', async (_name, ch, shown) => {
    const t = (s: string) => `${s}${ch}x`;
    const base = input(
      [{
        bytes: await sourcePdf(1, 'doc'),
        fields: [
          field('SIGNATURE', 1), field('INITIALS', 1), field('TEXT', 1, t('Text')), field('ADDRESS', 1, `${t('Line 1')}\n${t('Line 2')}`),
          field('DATE', 1, t('2026-10-24')), field('NAME', 1), field('EMAIL', 1), field('COMPANY', 1, t('Co')),
          field('NOTE', 1, null, { meta: { noteText: t('Note') } }),
        ],
      }],
      {
        recipients: [{
          id: 'r1', name: t('Alice'), email: t('alice@example.com'),
          signatures: [
            { imagePngBase64: null, typedSignature: t('Alice Signer'), fieldId: 'f-sig' },
            { imagePngBase64: null, typedSignature: t('AS'), fieldId: 'f-ini' },
          ],
        }],
        fieldsById: { 'f-sig': { type: 'SIGNATURE' }, 'f-ini': { type: 'INITIALS' } },
      },
    );
    for (const fieldFont of ['sans', 'serif', 'mono'] as const) {
      const bytes = await renderSealedEnvelope({
        ...base,
        fieldFont,
        auditPage: {
          ...base.auditPage,
          title: t('Contract'),
          createdBy: { name: t('Sender'), email: t('sender@example.com') },
          org: { name: t('Org') },
          items: [{ title: t('doc.pdf'), documentFile: { sha256: 'a'.repeat(64) }, canonicalSha256: 'c'.repeat(64) }],
          recipients: [{ name: t('Alice'), email: t('alice@example.com'), signingStatus: 'SIGNED', signedAt: new Date('2026-10-24T15:20:00Z') }],
          fields: [{ type: 'ATTACHMENT', recipient: { name: t('Alice') }, attachment: { filename: t('scan.pdf'), sha256: 'b'.repeat(64), sizeBytes: 2048 } }],
          auditEvents: [{ createdAt: new Date('2026-10-24T15:00:00Z'), type: 'envelope.created', actorEmail: null, actorName: t('Sender') }],
        },
      }, signer());

      expect((await verifySealedPdf(bytes, trust())).ok).toBe(true);
      const sealed = await PDFDocument.load(bytes);
      const texts = auditTextLines(sealed.getPage(1)).map((l) => l.text);
      expect(texts).toContain(`Envelope: Contract${shown}x`);
      expect(texts.some((line) => line.startsWith(`- "scan.pdf${shown}x"  2 KB`))).toBe(true);
    }
  });
});

describe('runSealJob (the worker handler)', () => {
  it('asks the parent once for the signed manifest and returns the bytes and warnings', async () => {
    const sign = signer();
    const askParent = vi.fn(async (body: unknown) => sign((body as { sealedContent: SealedContentDigest }).sealedContent));

    const out = await runSealJob(input([{ bytes: await sourcePdf(1, 'doc'), fields: [field('SIGNATURE', 1)] }]), { askParent });

    expect(askParent).toHaveBeenCalledTimes(1);
    expect(Object.keys(askParent.mock.calls[0]![0] as object)).toEqual(['sealedContent']);
    expect(out.warnings).toEqual([]);
    expect(out.bytes).toBeInstanceOf(Uint8Array);
    expect((await verifySealedPdf(out.bytes, trust())).ok).toBe(true);
  });

  it('fails when the parent answers with something other than manifest bytes', async () => {
    const err = await runSealJob(
      input([{ bytes: await sourcePdf(1, 'doc'), fields: [] }]),
      { askParent: async () => 'not bytes' },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/signed manifest/);
  });
});

describe('SECURITY: the seal draws nothing for a field its condition hid', () => {
  const stamp = solidPng(200, 0, 0, 8).toString('base64');
  const drawing = `data:image/png;base64,${solidPng(0, 200, 0, 8).toString('base64')}`;
  const box = (checked: boolean) => ({ ...field('CHECKBOX', 1, checked ? 'true' : null), id: 'cb', y: 0.8 });
  const cases: Array<[string, string | null, Record<string, unknown>]> = [
    ['SIGNATURE', null, {}],
    ['INITIALS', null, {}],
    ['NAME', 'Alice Signer', {}],
    ['EMAIL', 'alice@example.com', {}],
    ['NOTE', null, { noteText: 'Sender note' }],
    ['LINE', null, {}],
    ['STAMP', null, { stampImageBase64: stamp, stampMimeType: 'image/png' }],
    ['TEXT', 'Typed value', {}],
    ['DRAWING', drawing, {}],
    ['CHECKBOX', 'true', {}],
    ['DATE', '2026-11-22', {}],
  ];

  /** Page 1's drawing operators and the sealed file's image objects. */
  async function rendered(fields: SealRenderInput['items'][number]['fields'], extra: Partial<SealRenderInput> = {}) {
    const blank = await PDFDocument.create();
    blank.addPage([612, 792]);
    const bytes = await renderSealedEnvelope(input([{ bytes: await canonical(await blank.save()), fields }], extra), signer());
    const pdf = await getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
    const ops = await pdf.getPage(1).then((page) => page.getOperatorList()).then((list) => [...list.fnArray]);
    await pdf.destroy();
    const sealed = await PDFDocument.load(bytes);
    const images = sealed.context.enumerateIndirectObjects()
      .filter(([, obj]) => obj instanceof PDFRawStream && obj.dict.get(PDFName.of('Subtype'))?.toString() === '/Image').length;
    return { ops, images };
  }
  const conditioned = (type: string, value: string | null, meta: Record<string, unknown>, equals = 'true') =>
    ({ ...field(type, 1, value), id: 'dep', meta: { ...meta, condition: { whenFieldId: 'cb', equals } } });

  /** For an INITIALS field: the recipient adopted initials too, anchored to it (a field draws only its own kind of mark). */
  const marks = (type: string): Partial<SealRenderInput> => type !== 'INITIALS' ? {} : {
    recipients: [{
      ...input([]).recipients[0]!,
      signatures: [...input([]).recipients[0]!.signatures, { imagePngBase64: solidPng(0, 0, 200, 8).toString('base64'), typedSignature: null, fieldId: 'dep' }],
    }],
    fieldsById: { ...input([]).fieldsById, dep: { type: 'INITIALS' } },
  };

  it.each(cases)('draws no %s whose condition was unmet, and embeds no image for it', async (type, value, meta) => {
    const without = await rendered([box(false)], marks(type));
    const hidden = await rendered([box(false), conditioned(type, value, meta)], marks(type));
    expect(hidden.ops).toEqual(without.ops);
    expect(hidden.images).toBe(0);
  });

  it.each(cases)('draws a %s whose condition was met, as before', async (type, value, meta) => {
    const without = await rendered([box(true)], marks(type));
    const shown = await rendered([box(true), conditioned(type, value, meta)], marks(type));
    expect(shown.ops.length).toBeGreaterThan(without.ops.length);
  });

  it('draws a field conditioned on "Unchecked" when the box was left unticked, and not when ticked', async () => {
    const dep = conditioned('NAME', null, {}, 'false');
    expect((await rendered([box(false), dep])).ops.length).toBeGreaterThan((await rendered([box(false)])).ops.length);
    expect((await rendered([box(true), dep])).ops).toEqual((await rendered([box(true)])).ops);
  });

  it('keeps the rule a signer who signed before it was shown their fields under', async () => {
    // That signing page met "Unchecked" with nothing, so the field was never shown.
    const legacy = (extra: Record<string, unknown>) => ({
      recipients: [{ ...input([]).recipients[0]!, ...extra }],
    });
    const dep = conditioned('SIGNATURE', null, {}, 'false');
    expect((await rendered([box(false), dep], legacy({ legacyVisibility: true }))).images).toBe(0);
    expect((await rendered([box(false), dep], legacy({}))).images).toBe(1);
  });

  const legacySigner = { recipients: [{ ...input([]).recipients[0]!, legacyVisibility: true }] };
  const signedWhen = (whenFieldId: string, equals: string) =>
    ({ ...field('SIGNATURE', 1, null), id: 'sig', y: 0.6, meta: { condition: { whenFieldId, equals } } });

  it('reads a FORMULA source as that signing page did, which never held its result: empty', async () => {
    // The old server stored the formula's result; the page compared the empty value it held.
    const qty = { ...field('NUMBER', 1, '2'), id: 'qty', y: 0.3 };
    const total = { ...field('FORMULA', 1, '4'), id: 'total', y: 0.4, meta: { formula: '{qty} * 2' } };
    // Shown on that page, so signed: drawn.
    expect((await rendered([qty, total, signedWhen('total', '')], legacySigner)).images).toBe(1);
    // Hidden on that page (it never read '4'), so never signed: not drawn.
    expect((await rendered([qty, total, signedWhen('total', '4')], legacySigner)).images).toBe(0);
    // A signer under the current rules reads the result worked out again.
    expect((await rendered([qty, total, signedWhen('total', '4')])).images).toBe(1);
  });

  it('reads no formula of an envelope holding more formula text than MAX_ENVELOPE_FORMULA_CHARS, as its signing pages did not', async () => {
    const qty = { ...field('NUMBER', 1, '2'), id: 'qty', y: 0.3 };
    const total = { ...field('FORMULA', 1, null), id: 'total', y: 0.4, meta: { formula: '{qty} * 2' } };
    // Stored before the limit was refused: 2,000 characters each, never worked out to anything.
    const pad = (n: number) => Array.from({ length: n }, (_, i) => ({ ...field('FORMULA', 1, null), id: `pad${i}`, y: 0.5, meta: { formula: '{'.repeat(2000) } }));
    expect((await rendered([qty, total, ...pad(49), signedWhen('total', '4')])).images).toBe(1);
    expect((await rendered([qty, total, ...pad(50), signedWhen('total', '4')])).images).toBe(0);
    expect((await rendered([qty, total, ...pad(50), signedWhen('total', '')])).images).toBe(1);
  });

  it('reads a source with nothing stored as its default, which that signing page started it with', async () => {
    // `answer` was itself hidden on that page (its box unticked), so it was never posted or stored,
    // but the page held its default and showed the signature that named it.
    const answer = {
      ...field('TEXT', 1, null), id: 'answer', y: 0.3, defaultValue: 'yes',
      meta: { condition: { whenFieldId: 'cb', equals: 'true' } },
    };
    expect((await rendered([box(false), answer, signedWhen('answer', 'yes')], legacySigner)).images).toBe(1);
    expect((await rendered([box(false), answer, signedWhen('answer', '')], legacySigner)).images).toBe(0);
    // What was stored is what the page posted, and wins over the default.
    const stored = { ...answer, value: 'no', meta: null };
    expect((await rendered([box(false), stored, signedWhen('answer', 'yes')], legacySigner)).images).toBe(0);
    expect((await rendered([box(false), stored, signedWhen('answer', 'no')], legacySigner)).images).toBe(1);
  });

  it("reads a NAME or EMAIL source as the recipient's name or email, as that signing page did", async () => {
    // Hidden on the page (never stored), yet the page held the recipient's name.
    const hiddenName = { ...field('NAME', 1, null), id: 'nm', y: 0.3, meta: { condition: { whenFieldId: 'cb', equals: 'true' } } };
    expect((await rendered([box(false), hiddenName, signedWhen('nm', 'Alice Signer')], legacySigner)).images).toBe(1);
    const hiddenEmail = { ...hiddenName, type: 'EMAIL', id: 'em' };
    expect((await rendered([box(false), hiddenEmail, signedWhen('em', 'alice@example.com')], legacySigner)).images).toBe(1);
  });
});

describe('SECURITY: a SIGNATURE or INITIALS field draws only the mark its recipient adopted for that kind', () => {
  // As completeRecipientSigning stores them: the adopted signature anchored to
  // the recipient's first SIGNATURE field, the adopted initials to their first
  // INITIALS field, and a row only for a mark the signer gave.
  const signatureImage = solidPng(20, 20, 20, 8).toString('base64');
  const initialsImage = solidPng(200, 20, 20, 8).toString('base64');
  const signatureRow = { imagePngBase64: signatureImage, typedSignature: null, fieldId: 'f-sig' };
  const initialsRow = { imagePngBase64: initialsImage, typedSignature: null, fieldId: 'f-ini' };
  const sig = { ...field('SIGNATURE', 1), id: 'f-sig', y: 0.3 };
  const ini = { ...field('INITIALS', 1), id: 'f-ini', y: 0.6, required: false };
  const fieldsById = { 'f-sig': { type: 'SIGNATURE' }, 'f-ini': { type: 'INITIALS' } };

  /** Page 1's drawing operators and the sealed file's image objects. */
  async function rendered(
    fields: SealRenderInput['items'][number]['fields'],
    signatures: SealRenderInput['recipients'][number]['signatures'],
    recipient: Record<string, unknown> = {},
  ) {
    const blank = await PDFDocument.create();
    blank.addPage([612, 792]);
    const base = input([{ bytes: await canonical(await blank.save()), fields }]);
    const bytes = await renderSealedEnvelope({
      ...base,
      recipients: [{ ...base.recipients[0]!, signatures, ...recipient }],
      fieldsById,
    }, signer());
    const pdf = await getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
    const ops = await pdf.getPage(1).then((page) => page.getOperatorList()).then((list) => [...list.fnArray]);
    await pdf.destroy();
    const sealed = await PDFDocument.load(bytes);
    const images = sealed.context.enumerateIndirectObjects()
      .filter(([, obj]) => obj instanceof PDFRawStream && obj.dict.get(PDFName.of('Subtype'))?.toString() === '/Image').length;
    return { ops, images };
  }

  it('leaves an optional INITIALS box blank when the signer adopted a signature and no initials', async () => {
    const signatureOnly = await rendered([sig], [signatureRow]);
    const withInitialsBox = await rendered([sig, ini], [signatureRow]);
    expect(withInitialsBox.ops).toEqual(signatureOnly.ops);
    expect(withInitialsBox.images).toBe(1);
  });

  it('leaves it blank for a typed signature too, and embeds no image for an INITIALS box alone', async () => {
    const typed = { imagePngBase64: null, typedSignature: 'Alice Signer', fieldId: 'f-sig' };
    expect((await rendered([sig, ini], [typed])).ops).toEqual((await rendered([sig], [typed])).ops);
    // The signature's own field is not on the page: nothing draws it, so nothing embeds it.
    const alone = await rendered([ini], [signatureRow]);
    expect(alone.images).toBe(0);
    expect(alone.ops).toEqual((await rendered([ini], [])).ops);
  });

  it('leaves an optional SIGNATURE box blank when the signer adopted initials and no signature', async () => {
    const initialsOnly = await rendered([ini], [initialsRow]);
    const withSignatureBox = await rendered([{ ...sig, required: false }, ini], [initialsRow]);
    expect(withSignatureBox.ops).toEqual(initialsOnly.ops);
    expect(withSignatureBox.images).toBe(1);
  });

  it('draws each box with its own mark when the signer adopted both', async () => {
    const both = await rendered([sig, ini], [signatureRow, initialsRow]);
    expect(both.images).toBe(2);
    expect(both.ops.length).toBeGreaterThan((await rendered([sig], [signatureRow, initialsRow])).ops.length);
  });

  it('keeps the one mark a signing from before separate capture drew in every box', async () => {
    // Such a signing stored one row, anchored to the first SIGNATURE field, and drew it in INITIALS fields too.
    const legacy = await rendered([sig, ini], [signatureRow], { legacyMarks: true });
    expect(legacy.images).toBe(1);
    expect(legacy.ops.length).toBeGreaterThan((await rendered([sig], [signatureRow], { legacyMarks: true })).ops.length);
  });
});
