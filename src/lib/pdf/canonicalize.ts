/**
 * Canonicalization: rewrite an uploaded PDF, once, into the seal's own page
 * layout minus the stamps. Signers are shown this file and the seal starts
 * from it, so what a signer sees is what gets sealed.
 *
 * The canonical file is the flattened source drawn upright onto fresh pages
 * by `appendUprightPages`, exactly as sealing lays it out today, in a new
 * document: no annotations, no form, no catalog extras (outlines, names,
 * structure tree, metadata, optional-content properties), an Info dictionary
 * holding only /Producer, and no object the trailer does not reach. Same
 * input, same bytes. Each page's content is first given its own Form
 * XObject, read as pdf.js reads the original (page-content.ts). No XObject
 * keeps an /OC, every /ICCBased colour space becomes the space pdf.js reads
 * it as, and no ExtGState keeps a transfer function, which pdf.js applies
 * only in a browser (colour-check.ts). The copy that results must then be one
 * pdf.js, which signers review it in, and PDFium, which the sealed file is
 * opened in, draw alike: its dictionaries, its content, its stream and
 * image data, and pdf.js's own reading of every page with the fonts it
 * draws from (copy-checks.ts, which lists the checks and runs them here and
 * at the seal).
 *
 * Runs in the PDF worker (and inline under unit tests), so it must not import
 * the database, the env loader, keys, the audit log or the logger, and must
 * not read files.
 */

import { PDFDocument, PDFString } from 'pdf-lib';
import { checkPdfStructure } from '../verify/pdf-structure';
import { PdfDecodeLimitError, loadPdfWithDecodeLimits, withPdfDecodeBudget } from './decode-limits';
import { flattenPdfFormAppearances } from './form-appearance';
import { removeTransferFunctions, rewriteIccBasedColourSpaces } from './colour-check';
import { CopyCheckError, CopyCheckResourceError, assertCopyContentDrawsAlike, assertCopyResourcesDrawAlike } from './copy-checks';
import { nullDanglingReferences } from './dangling-references';
import { isolatePageContents } from './page-content';
import { pageTreeLeaves, sealedMaxParseObjects } from './page-tree';
import { PdfComplexityError, assertSealCost, getPdfSealLimits, type PdfSealCost } from './seal-limits';
import { SourcePolicyError, assertNoNeedAppearances, assertNoVisibleAnnotations, optionalContentPolicy } from './source-policy';
import { appendUprightPages } from './upright-page';
import { streamsHoldInlineOptionalContent } from './optional-content-scan';
import { UploadSyntaxError, withUploadSyntaxWatch } from './upload-syntax';
import {
  UploadPasswordError, assertEncryptedOriginalAgreement, assertXrefAgreement, withUploadXrefRecord, type UploadParseRecord,
} from './upload-xref';
import { assertParseObjectCeiling, getParseObjectCeiling, withParseObjectCeiling } from './object-ceiling';
import { CANONICAL_GROWTH_MESSAGE } from './canonical-result';
import { ResourceDrawError, assertOptionalContentAlike, stripXObjectOptionalContent } from './resource-check';

/**
 * Why an upload has no canonical copy. The keys before `xfa_form` are this
 * version 6 canonicalizer's, still shown for the rows it refused; the
 * flattener (version 7, src/lib/flatten) refuses with `unreadable_pdf`,
 * `no_pages`, `pdf_too_complex`, `password_protected` (through the parent's
 * qpdf), and its own two.
 */
export type CanonicalRefusalKey =
  | 'need_appearances'
  | 'visible_annotations'
  | 'hidden_layers'
  | 'self_check'
  | 'unsupported_form'
  | 'no_pages'
  | 'unreadable_pdf'
  | 'pdf_too_complex'
  | 'password_protected'
  /** An XFA form (version 7): PDFium draws only its AcroForm fallback, if any. */
  | 'xfa_form'
  /** Text in a font the PDF does not embed and PDFium has no standard face for (version 7, font-check.ts). */
  | 'unembedded_font'
  /** A page side outside 3 to 14,400 points, or a /UserUnit other than 1 (version 7, flatten.ts). */
  | 'page_size';

/**
 * The version of this canonicalizer, which the worker reports with every
 * result (jobs.ts). It must equal CURRENT_CANONICAL_VERSION
 * (canonical-result.ts), which the parent stamps on rows and checks each
 * reported version against: bump both together.
 */
export const CANONICALIZER_VERSION = 6;

export type CanonicalizeResult =
  | { ok: true; bytes: Uint8Array; pageCount: number; sealCost: PdfSealCost }
  /**
   * `message` only on `unsupported_form` (the form flattener's own "flattened PDF" text) and CANONICAL_GROWTH_MESSAGE;
   * `font` only on `unembedded_font`, the name the PDF gives the font (the parent shows it only once sanitised).
   */
  | { ok: false; key: CanonicalRefusalKey | 'encrypted'; message?: string; font?: string };

/** Stops the pipeline with a refusal. */
class Refusal extends Error {
  constructor(readonly result: Extract<CanonicalizeResult, { ok: false }>) {
    super(result.key);
    this.name = 'CanonicalizeRefusal';
  }
}

/** Stops the pipeline with a refusal (exported for tests: it carries the refusal as `result`). */
export { Refusal as CanonicalizeRefusal };

const refuse = (key: CanonicalRefusalKey | 'encrypted', message?: string): never => {
  throw new Refusal({ ok: false, key, ...(message !== undefined ? { message } : {}) });
};

const isLimitError = (err: unknown) => err instanceof PdfDecodeLimitError || err instanceof PdfComplexityError;

/** Run a resource check (resource-check.ts): a resource pdf.js draws otherwise than other viewers is unreadable. */
const drawnAlike = (check: () => void): void => {
  try {
    check();
  } catch (err) {
    if (err instanceof ResourceDrawError) refuse('unreadable_pdf');
    throw err;
  }
};

/**
 * The most stream data a canonical copy may hold per byte of its upload
 * (its seal cost's `bytes`), above CANONICAL_GROWTH_SLACK, outside the
 * pages' content forms. Canonicalization writes each other stream it keeps
 * at most twice (a widget appearance drawn from a copy, form-appearance.ts),
 * so an honest upload stays near 1: the largest in the production corpus
 * when this was set was 0.97. A copy past the bound is a document built to
 * grow, refused as too complex, so that what the server holds for an upload
 * stays a small multiple of what was sent.
 */
export const CANONICAL_GROWTH_FACTOR = 4;
/** Stream bytes any canonical copy may hold whatever its upload's size. */
export const CANONICAL_GROWTH_SLACK = 1024 * 1024;
/**
 * The pages' content forms may hold up to this much whatever the upload's
 * size (or the bound above, when larger). Each page's content is written
 * whole into its own form (page-content.ts), so a stream that many pages
 * list among their /Contents (a letterhead or watermark beside each page's
 * own text) is written once per page: honest files grow this way, as they
 * did before the bound, so they get room up to a fixed size rather than a
 * multiple of the upload.
 */
export const CANONICAL_CONTENT_CAP = 16 * 1024 * 1024;

/**
 * Refuse a canonical copy that outgrows its upload: its content forms
 * (`contentBytes`, from isolatePageContents) past the larger of the growth
 * bound and CANONICAL_CONTENT_CAP, with a message naming the cause, or the
 * rest of its stream data past the growth bound.
 */
export function assertCanonicalGrowth(cost: PdfSealCost, contentBytes: number, uploadBytes: number): void {
  const limit = CANONICAL_GROWTH_FACTOR * uploadBytes + CANONICAL_GROWTH_SLACK;
  if (contentBytes > Math.max(limit, CANONICAL_CONTENT_CAP)) {
    refuse('pdf_too_complex', CANONICAL_GROWTH_MESSAGE);
  }
  if (cost.bytes - contentBytes > limit) {
    throw new PdfComplexityError('seal_bytes', `The canonical copy would hold more than ${limit} bytes of stream data`);
  }
}

/** Fixed seed for the job's `Math.random`; any constant will do. */
const RANDOM_SEED = 0x2f6b_d1a3;

/** mulberry32: a small deterministic generator with Math.random's range [0, 1). */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b_79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Run `fn` with `Math.random` replaced by a fixed-seed generator, and restore
 * it afterwards, on success or failure. This is a backstop, not what makes
 * the output deterministic: the names pdf-lib 1.17.1 gives the resources it
 * adds (the flattened widgets' XObjects, the embedded
 * pages) come from each document's own fixed-seed generator, not
 * `Math.random`. The override covers any `Math.random` use on the path, in
 * pdf-lib or anything it calls, now or after an upgrade. The worker child
 * runs one job per process; inline (unit tests), nothing else runs alongside.
 */
async function withSeededRandom<T>(fn: () => Promise<T>): Promise<T> {
  const original = Math.random;
  Math.random = seededRandom(RANDOM_SEED);
  try {
    return await fn();
  } finally {
    Math.random = original;
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(
    Buffer.from(b.buffer, b.byteOffset, b.byteLength),
  );
}

/**
 * Step 1: parse under the decode and parse-object ceilings, walking the page
 * tree in source mode. An encrypted file is refused whatever `ignoreEncryption`
 * says. Every object reachable from the catalog must be the definition
 * pdf.js reads through the cross-reference data (upload-xref.ts).
 */
async function loadSource(bytes: Uint8Array, ignoreEncryption: boolean): Promise<PDFDocument> {
  let source: PDFDocument;
  let record: UploadParseRecord;
  try {
    // Names as pdf.js reads them; numbers pdf.js reads otherwise refused (upload-syntax.ts).
    ({ result: source, record } = await withUploadXrefRecord(() => withUploadSyntaxWatch(() => loadPdfWithDecodeLimits(bytes, {
      decodePageContents: true,
      ...(ignoreEncryption ? { ignoreEncryption: true } : {}),
    }))));
  } catch (err) {
    if (isLimitError(err)) return refuse('pdf_too_complex');
    if (err instanceof UploadSyntaxError) return refuse('unreadable_pdf');
    const message = err instanceof Error ? err.message : String(err);
    if (/encrypt|password|decrypt/i.test(message)) return refuseEncrypted(bytes);
    return refuse('unreadable_pdf');
  }
  // `ignoreEncryption` only lets pdf-lib parse an encrypted file; it never
  // decrypts it, so its strings and streams are still ciphertext. Copying
  // those pages would make a canonical file of noise (or, from an unfiltered
  // stream, of garbage that pdf-lib happily re-encodes). Decrypt first (qpdf,
  // in the parent): `encrypted`, once the original passes what can be
  // checked without decrypting it.
  if (source.isEncrypted) return refuseEncrypted(bytes, { source, record });
  try {
    await withPdfDecodeBudget(async () => assertXrefAgreement(bytes, source, record));
  } catch (err) {
    if (isLimitError(err)) return refuse('pdf_too_complex');
    return refuse('unreadable_pdf');
  }
  return source;
}

/**
 * Refuse an encrypted upload as `encrypted` (the parent decrypts it with
 * qpdf and canonicalizes the result), or, when pdf.js would read the
 * ORIGINAL otherwise than qpdf rewrites it, as `unreadable_pdf`: the checks
 * that need no decryption run on the original here
 * (assertEncryptedOriginalAgreement), since qpdf's output no longer carries
 * its cross-reference data or linearization dictionary.
 */
async function refuseEncrypted(
  bytes: Uint8Array, loaded?: { source: PDFDocument; record: UploadParseRecord },
): Promise<never> {
  try {
    await withPdfDecodeBudget(async () => {
      let parsed = loaded;
      if (!parsed) {
        const max = getParseObjectCeiling();
        assertParseObjectCeiling(bytes, max);
        const { result, record } = await withUploadXrefRecord(() => withUploadSyntaxWatch(() =>
          withParseObjectCeiling(() => PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false }), max)));
        parsed = { source: result, record };
      }
      assertEncryptedOriginalAgreement(bytes, parsed.source, parsed.record);
    });
  } catch (err) {
    if (isLimitError(err)) return refuse('pdf_too_complex');
    if (err instanceof UploadPasswordError) return refuse('password_protected');
    return refuse('unreadable_pdf');
  }
  return refuse('encrypted');
}

/**
 * Step 4a: give each page its content as pdf.js runs it, in a Form XObject
 * of its own (page-content.ts): the /Contents streams joined with nothing
 * between them, against the /Resources merged from the page tree. A page
 * whose content cannot be decoded as pdf.js decodes it is unreadable.
 */
async function isolateContents(source: PDFDocument): Promise<number> {
  const leaves = pageTreeLeaves(source, { mode: 'source', maxPages: getPdfSealLimits().maxPages });
  try {
    return await withPdfDecodeBudget(async () => isolatePageContents(source, leaves));
  } catch (err) {
    if (isLimitError(err)) throw err;
    return refuse('unreadable_pdf');
  }
}

/** Step 4b: bake the form's widget appearances into the page content, as sealing does. */
async function flattenForm(source: PDFDocument): Promise<void> {
  try {
    await withPdfDecodeBudget(() => flattenPdfFormAppearances(source));
  } catch (err) {
    if (isLimitError(err)) throw err;
    const message = err instanceof Error && /flattened PDF/.test(err.message) ? err.message : undefined;
    refuse('unsupported_form', message);
  }
}

/**
 * Steps 6 to 8: draw every page upright into a fresh document and write it.
 *
 * `appendUprightPages` (through pdf-lib's `embedPages`) copies each whole
 * source page dictionary into the document it draws into, so that document
 * also holds objects nothing references: the original /Contents streams and
 * whatever /Annots still listed (Link dictionaries and their URIs, hidden
 * annotations). Signers are served this file and every indirect object in it
 * must be reachable, so the drawn pages are copied once more, into the
 * document that is written; a copy takes only what the pages reach.
 */
async function writeCanonical(source: PDFDocument): Promise<Uint8Array> {
  const drawn = await PDFDocument.create({ updateMetadata: false });
  await withPdfDecodeBudget(() => appendUprightPages(drawn, source.getPages()));
  await withPdfDecodeBudget(() => drawn.flush());
  // pdf.js ignores ICC profiles and PDFium converts through them, so each
  // /ICCBased colour space becomes the space pdf.js reads it as
  // (colour-check.ts). Done before the copy below, which then leaves the
  // profiles behind with everything else the pages no longer reach.
  drawnAlike(() => rewriteIccBasedColourSpaces(drawn));
  // Nor does the pdf.js that checks the copy apply an ExtGState transfer
  // function, which Chrome's pdf.js and PDFium do, each in its own shapes:
  // the copy holds none (colour-check.ts), and the functions are left behind
  // the same way.
  await withPdfDecodeBudget(async () => removeTransferFunctions(drawn));
  const out = await PDFDocument.create({ updateMetadata: false });
  // Info is exactly `<< /Producer (DocuRidge) >>`, a literal string
  // (setProducer would write UTF-16 hex).
  out.context.trailerInfo.Info = out.context.register(out.context.obj({ Producer: PDFString.of('DocuRidge') }));
  for (const page of await out.copyPages(drawn, drawn.getPageIndices())) out.addPage(page);
  // No XObject's /OC may be one pdf.js cannot read, nor may optional content
  // be hidden from a viewer that judges every group ON, as this copy, which
  // has no /OCProperties, is judged (resource-check.ts). Checked on what the
  // pages reach, as uploaded. What is left every viewer shows, so XObjects
  // lose their /OC and are drawn by every viewer.
  drawnAlike(() => assertOptionalContentAlike(out));
  stripXObjectOptionalContent(out);
  // A reference to an object the upload did not define is written as the
  // null it means, so the copy leaves no object number free for a file made
  // from it to define later (dangling-references.ts). Nothing is pending in
  // `out`, which holds only copied pages; flushed all the same.
  await withPdfDecodeBudget(() => out.flush());
  nullDanglingReferences(out);
  return withPdfDecodeBudget(() => out.save({ useObjectStreams: false }));
}

/**
 * Step 9: the written file must be a pdf-lib fixed point (a reload and save
 * gives the same bytes) with the same page count, read under the strict page
 * walk the seal uses, and pass the sealed-file structure check. Either
 * failing is a bug in this pipeline, so the upload is refused rather than
 * stored. Returns the reloaded document.
 */
async function selfCheck(bytes: Uint8Array, pageCount: number): Promise<PDFDocument> {
  let reloaded: PDFDocument;
  try {
    reloaded = await loadPdfWithDecodeLimits(bytes, {
      updateMetadata: false,
      pageTreeMode: 'sealed',
      maxParseObjects: sealedMaxParseObjects(),
    });
    const again = await withPdfDecodeBudget(() =>
      reloaded.save({ useObjectStreams: false, updateFieldAppearances: false }),
    );
    if (!sameBytes(again, bytes) || reloaded.getPageCount() !== pageCount) refuse('self_check');
    await checkPdfStructure(bytes);
  } catch (err) {
    if (err instanceof Refusal || isLimitError(err)) throw err;
    return refuse('self_check');
  }
  return reloaded;
}

async function canonicalize(bytes: Uint8Array, ignoreEncryption: boolean): Promise<CanonicalizeResult> {
  const source = await loadSource(bytes, ignoreEncryption);
  // 2. Nothing to sign.
  const pageCount = source.getPageCount();
  if (pageCount < 1) refuse('no_pages');
  // 3. Viewers would redraw the fields from /V; the flattener draws /AP.
  assertNoNeedAppearances(source);

  let contentBytes = 0;
  const written = await withSeededRandom(async () => {
    // 4.
    contentBytes = await isolateContents(source);
    await flattenForm(source);
    // 5. What is still on a page after flattening, or layered, the seal would not show alike.
    const leaves = pageTreeLeaves(source, { mode: 'source', maxPages: getPdfSealLimits().maxPages });
    assertNoVisibleAnnotations(source, leaves);
    // Layers that are all on are dropped with the rest of the catalog: the
    // canonical document is new, and only the pages are copied into it.
    // A layered file is also scanned for inline /OC dictionaries, which
    // decodes every stream: bounded like any decode.
    await withPdfDecodeBudget(async () => {
      if (optionalContentPolicy(source) === 'all_on' && streamsHoldInlineOptionalContent(source)) {
        throw new SourcePolicyError('hidden_layers');
      }
    });
    // Bound the copy before doing it, as sealing does on the same document.
    assertSealCost(source);
    // 6-8.
    return writeCanonical(source);
  });

  const canonical = await selfCheck(written, pageCount);
  // 10. What sealing will copy out of the canonical file, which may not
  // outgrow the upload (see CANONICAL_GROWTH_FACTOR). Counted before
  // anything in the copy is decoded, so the checks below run on a copy known
  // to be bounded.
  const sealCost = assertSealCost(canonical);
  assertCanonicalGrowth(sealCost, contentBytes, bytes.length);
  // 11. pdf.js, which signers review the copy in, and PDFium, which relying
  // parties open the sealed file in, must draw it alike: its dictionaries,
  // its content, its stream and image data, and what pdf.js's own evaluator
  // makes of every page (copy-checks.ts, which gives the order and the
  // budgets; the seal runs the same checks on a copy written before one of
  // them existed). Checked on what was written, which holds every stream
  // the pages can run.
  try {
    await assertCopyResourcesDrawAlike(canonical);
    await assertCopyContentDrawsAlike(written, canonical);
  } catch (err) {
    if (err instanceof CopyCheckError) refuse('unreadable_pdf');
    throw err;
  }
  return { ok: true, bytes: written, pageCount, sealCost };
}

/**
 * Canonicalize an upload, or say why it is refused. Never throws for a
 * property of the PDF: decode and complexity limits are `pdf_too_complex`, the
 * source policy's findings carry their own key, and anything else pdf-lib
 * throws while reading or copying the pages is `unreadable_pdf`. It does
 * throw when a copy check stopped for want of memory
 * (`CopyCheckResourceError`): that is no property of the PDF, and a refusal
 * of a legacy row is stored for good (canonical-source.ts), so the job
 * fails instead and nothing is stored.
 */
export async function canonicalizeUploadedPdf(
  bytes: Uint8Array,
  opts: { ignoreEncryption?: boolean } = {},
): Promise<CanonicalizeResult> {
  try {
    return await canonicalize(bytes, opts.ignoreEncryption === true);
  } catch (err) {
    if (err instanceof Refusal) return err.result;
    if (err instanceof CopyCheckResourceError) throw err;
    if (err instanceof SourcePolicyError) return { ok: false, key: err.reason };
    if (isLimitError(err)) return { ok: false, key: 'pdf_too_complex' };
    return { ok: false, key: 'unreadable_pdf' };
  }
}
