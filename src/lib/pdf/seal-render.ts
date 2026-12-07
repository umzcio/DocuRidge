/**
 * The render half of sealing: everything that parses, copies and draws PDF
 * content, run in the PDF worker child (src/lib/pdf-worker) as the `'seal'`
 * job. `buildSealedEnvelope` (seal.ts) reads the envelope and each
 * document's canonical copy in the parent and hands them over as plain data;
 * the child checks each copy, copies its pages into one output, stamps the
 * fields, draws the audit page, saves the body, digests it, and asks the
 * parent once, through `signManifest`, for the signed manifest to attach.
 * The org key never leaves the parent.
 *
 * The child is sandboxed: no filesystem reads, no database, no secrets in
 * its environment, no child processes or worker threads. So this module, and
 * everything it imports at runtime, must not read files or import
 * `../prisma`, `../env`, `../crypto/*`, `../audit/*` or `../logger` (pino
 * may start worker-thread transports). Type-only imports are fine. Events
 * the old in-process sealer logged come back as `SealRenderWarning` data,
 * which the parent logs.
 */

import {
  PDFArray, PDFDict, PDFDocument, PDFName, PDFStream, StandardFonts, endPath, rgb, type PDFFont, type PDFPage, type PDFImage } from 'pdf-lib';
import type { PdfJobContext } from '../pdf-worker/protocol';
import { assertSealImagePixels, sealImageSet, sealImageUses } from '../signing/signature-image';
import { embedSealImages, sealImageKey, type SealImages } from '../signing/png-decode-check';
import { checkPdfStructure } from '../verify/pdf-structure';
import {
  CURRENT_SEALED_CONTENT_DIGEST_VERSION,
  sealedContentDigestFromBytes,
  type SealedContentDigest,
} from './content-digest';
import { uiToPdf } from './coords';
import { CopyCheckError, CopyCheckResourceError, assertCopyContentDrawsAlike, assertCopyResourcesDrawAlike, type CopyFault } from './copy-checks';
import { nullDanglingReferences } from './dangling-references';
import { PdfDecodeLimitError, loadPdfWithDecodeLimits, withPdfDecodeBudget } from './decode-limits';
import { SEAL_IMAGE_DECODE_TOTAL_BYTES, type ImageDecodeBudget } from './resource-check';
import { PDFJS_CONTENT_SEAL_MESSAGE } from './pdfjs-content-check';
import { SealedContentStructureError, sealedMaxParseObjects } from './page-tree';
import {
  PdfComplexityError,
  assertEnvelopeItemCount,
  assertEnvelopeSealCost,
  assertSealCost,
  getPdfSealLimits,
  type PdfSealCost,
} from './seal-limits';
import { readFlattenedCopy } from '../flatten/writer';
import { drawnLines, drawnWidth, fitText, winAnsiSafe } from './winansi';
import { resolveEnvelopeFieldStates } from '../fields/visibility';
import { isStoredDate } from '../fields/defaults';

/** A field to stamp, as the parent read it, with Prisma `Decimal` coordinates turned into numbers. */
export interface SealRenderField {
  /** The row's id, which other fields' conditions and formulas name (fields/visibility.ts). */
  id?: string;
  type: string;
  /** 1-indexed page within its document. */
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
  value: string | null;
  recipientId: string;
  /** JSON meta — used by NOTE (text), STAMP (image), and others. */
  meta?: unknown;
  /** The field's `required`; read only for an empty DATE (`stampField`). */
  required?: boolean;
  /** The sender's default: read only where a recipient who signed under the earlier field rule names it (fields/visibility.ts). */
  defaultValue?: string | null;
  /**
   * Set by the parent for a field no signer signed for or was shown
   * (fields/sender-content.ts `undrawnFieldIds`): it draws nothing, though
   * the conditions and formulas that name it still read it.
   */
  undrawn?: boolean;
}

export interface SealRenderRecipient {
  id: string;
  name: string;
  email: string;
  signatures: Array<{ imagePngBase64: string | null; typedSignature: string | null; fieldId: string | null }>;
  /** Role and turn: which other recipients' fields this one's conditions may read (fields/visibility.ts). */
  recipientRole?: string;
  signingOrder?: number;
  /** Signed before the current field rules: their fields keep the rule they were shown them under. */
  legacyVisibility?: boolean;
  /**
   * Signed before signature and initials were captured apart (their
   * `recipient.signed` event records neither `hasDrawnInitials` nor
   * `hasTypedInitials`): such a signing adopted one mark, which drew in every
   * SIGNATURE and INITIALS field of theirs (`signatureFor`).
   */
  legacyMarks?: boolean;
}

/** Exactly what the audit page draws. Dates stay Dates (the IPC clone keeps them). */
export interface AuditPageData {
  id: string;
  title: string;
  createdBy: { name: string | null; email: string | null } | null;
  org: { name: string } | null;
  /** `documentFile.sha256` is the uploaded file's; `canonicalSha256` its canonical copy's, which was sealed. */
  items: Array<{ title: string; documentFile: { sha256: string }; canonicalSha256: string }>;
  recipients: Array<{ name: string; email: string; signingStatus: string; signedAt: Date | null }>;
  /** The envelope's fields; the page lists those of type ATTACHMENT that have an attachment. */
  fields: Array<{
    type: string;
    recipient: { name: string } | null;
    attachment: { filename: string; sha256: string; sizeBytes: number } | null;
  }>;
  auditEvents: Array<{ createdAt: Date; type: string; actorEmail: string | null; actorName: string | null }>;
}

export interface SealRenderInput {
  /** Org default font for typed field text; the audit page always uses Helvetica. */
  fieldFont: 'sans' | 'serif' | 'mono';
  /** The envelope's documents in order: each canonical copy's bytes and the fields placed on them. */
  items: Array<{
    bytes: Uint8Array;
    fields: SealRenderField[];
    /**
     * Set by the parent only for a copy the current checks passed: its row
     * records COPY_CHECKS_VERSION at COPY_CHECKS_REVISION (canonical-source.ts,
     * `copyChecksCurrent`) and these bytes are the ones the row names
     * (seal.ts), or it passed a `checkCopy` job for this seal. Its content, its data and
     * pdf.js's reading of it were checked when it was made, the same checks
     * on the same bytes (`assertCopyContentDrawsAlike`, copy-checks.ts), so
     * the seal does not decode and lex it again. Unset, the copy is checked
     * here: every copy of an older version, whose canonicalizer ran fewer
     * of those checks.
     */
    contentChecked?: boolean;
    /**
     * Set by the parent for a flattened copy (version 7): its row records
     * FIRST_FLATTENED_CANONICAL_VERSION or later, and these bytes are the ones the row names
     * (seal.ts). Such a copy is checked to be exactly the flattener's file
     * (flatten/writer.ts, `readFlattenedCopy`) in place of the structure and
     * draw-alike checks below, which are for copies drawn from the upload's
     * own content: pages of one image under our own content draw the same
     * in every viewer.
     */
    flattened?: boolean;
  }>;
  recipients: SealRenderRecipient[];
  /**
   * Every field on the envelope, keyed by id. Used to resolve which Signature
   * row goes with each field (signature vs initials).
   */
  fieldsById: Record<string, { type: string }>;
  /** The envelope's routing mode, which decides whose fields a condition may read (default SEQUENTIAL). */
  routingMode?: string;
  auditPage: AuditPageData;
}

export type SealRenderWarningKind =
  | 'signature_image_embed_failed'
  | 'drawing_image_embed_failed'
  | 'stamp_image_embed_failed';

/**
 * Something the sealed document is missing that the sender should know of
 * (a signature drawn as typed text, a blank DRAWING or STAMP box). No free
 * text: the parent logs it with a fixed message.
 */
export interface SealRenderWarning {
  kind: SealRenderWarningKind;
  recipientId: string;
  fieldType: string;
}

/** What the `'seal'` job returns to the parent. */
export interface SealJobOutput {
  bytes: Uint8Array;
  warnings: SealRenderWarning[];
}

/**
 * Render an envelope's sealed PDF from `input`.
 *
 *   - Copies each document's canonical pages, in order and unchanged, into
 *     one output, stamps the fields on top of them, then appends the
 *     human-readable audit page.
 *   - Saves the body and takes the per-page sealed-content digest from those
 *     bytes, then calls `signManifest` exactly once with it. The callback
 *     returns the signed manifest's JSON bytes, which are attached; the
 *     function returns the final file.
 *
 * Every parse and decode runs under the seal-limits.ts and decode-limits.ts
 * caps, so a document over them throws `PdfComplexityError` /
 * `PdfDecodeLimitError` before `signManifest` is called.
 */
export async function renderSealedEnvelope(
  input: SealRenderInput,
  signManifest: (sealedContent: SealedContentDigest) => Promise<Uint8Array>,
  options: {
    onWarning?: (warning: SealRenderWarning) => void;
    /** For tests: the envelope's image decode budget, in place of SEAL_IMAGE_DECODE_TOTAL_BYTES. */
    imageDecodeBudgetBytes?: number;
  } = {},
): Promise<Uint8Array> {
  const onWarning = options.onWarning ?? (() => {});
  const out = await PDFDocument.create();
  // Org-wide default font for typed text fields. Falls back to Helvetica
  // when unset or unrecognized. Audit page always uses Helvetica/-Bold so
  // the certificate stays consistent across orgs.
  const fieldFontStandard =
    input.fieldFont === 'serif' ? StandardFonts.TimesRoman :
    input.fieldFont === 'mono'  ? StandardFonts.Courier   :
    StandardFonts.Helvetica;
  const helv = await out.embedFont(fieldFontStandard);
  const helvBold = await out.embedFont(StandardFonts.HelveticaBold);

  // Each item is its canonical copy (canonicalize.ts): the uploaded
  // document's pages, form flattened, each embedded as a Form XObject and
  // drawn upright onto a fresh page whose content is that one balanced draw.
  // Copying those pages unchanged and stamping on top seals exactly what the
  // signers were shown. Appending draw ops to a copied page used to be
  // unsafe (pdfjs could fail to render ops after a source's graphics-state or
  // clipping leftovers), but a canonical page's content is our own `q cm Do
  // Q`, and pdf-lib brackets it in a further q/Q before the first stamp, so
  // the stamps are top-level operators every renderer agrees on. That holds
  // only while no stream the page runs restores a state it did not save:
  // pdf.js keeps one state stack across Form XObjects, so a surplus `Q` in
  // the copied content would pop those brackets and leave its clip or
  // transform over the stamps; nor leaves a path or text clip open, which
  // pdf.js carries across a form's end. Each copy is checked for that before it is
  // copied (copy-checks.ts), including copies made before
  // canonicalization refused such content. A copy the current canonicalizer
  // made (`contentChecked`) passed that same check when it was written, and
  // a copy an earlier one made is run through it in a job of its own before
  // this one (canonical-source.ts, `ensureCanonicalChecked`) and marked the
  // same. It is not run again here, so one seal job never decodes and lexes
  // every document's content in turn (a sent envelope must still seal in
  // time): seven dense documents that seal in 4 s took more than the job's
  // 60 s when each was checked inside it. Only a copy made, or changed,
  // while this seal was being prepared comes here unchecked.
  // Envelope-wide caps (seal-limits.ts): the documents' summed seal cost is
  // bounded as at upload and send, checked before each document is copied.
  assertEnvelopeItemCount(input.items.length);
  assertSealImagePixels(sealImageSet(input.recipients, input.items.flatMap((item) => item.fields)));
  // A field hidden from its recipient when they signed draws nothing, by the
  // same rules that hid it (fields/visibility.ts), worked out again from the
  // stored rows; nor is any image only it would have drawn embedded.
  const shown = shownFields(input);
  const drawn = input.items.flatMap((item) => item.fields.filter((field) => shown.has(field)));
  // Every stored image is held to the rule images are accepted under, before
  // any is embedded: rows from before that rule may hold a file pdf-lib's
  // decoder never returns from, and this job would then die at its time
  // limit on every retry.
  // What the drawing code below places is what that check embedded: each
  // distinct image once, made from the pixels the check read. It never reads
  // a stored image value itself.
  const sealImages = await embedSealImages(out, sealImageUses(drawnSignatures(input, drawn), drawn));
  const itemCosts: PdfSealCost[] = [];
  // The image bytes the copies checked below may decode, across the
  // envelope, so that a seal of many older copies fails at once rather
  // than running past the job's time limit on every retry.
  const imageBudget: ImageDecodeBudget = { remaining: options.imageDecodeBudgetBytes ?? SEAL_IMAGE_DECODE_TOTAL_BYTES };
  for (const item of input.items) {
    // The copy must still be what canonicalization wrote: one pdf-lib
    // revision that every reader resolves alike, with a page tree every
    // reader walks alike. A file changed on disk, or written by anything
    // else, is refused here rather than sealed. Decode limits apply to the
    // parse as to any stored file, which must fail cleanly rather than
    // inflate without bound.
    if (item.flattened === true) {
      await sourceStep(async () => {
        readFlattenedCopy(item.bytes, { maxPages: getPdfSealLimits().maxPages });
      }, CANONICAL_STRUCTURE_MESSAGE);
    } else {
      await sourceStep(() => checkPdfStructure(item.bytes), CANONICAL_STRUCTURE_MESSAGE);
    }
    const source = await sourceStep(() =>
      loadPdfWithDecodeLimits(item.bytes, { pageTreeMode: 'sealed', maxParseObjects: sealedMaxParseObjects() }),
    );
    if (item.flattened !== true) await sourceStep(async () => assertCanonicalPages(source), CANONICAL_STRUCTURE_MESSAGE);
    // And it must be drawn alike by pdf.js, which the signers reviewed it
    // in, and by the viewers the sealed file will be opened in
    // (copy-checks.ts). The dictionary rules decode only the small streams
    // their rules name (never an image or a mesh's vertices) and run on
    // every copy, so one added since a copy was stored still reaches it
    // (copies made before they existed hold patterns, XObjects, soft masks
    // and XObject /OC as uploaded). The rest decode the whole copy: its
    // content, its stream and image data, and pdf.js's own reading of every
    // page. A copy the current canonicalizer wrote passed them on these
    // same bytes; one an earlier canonicalizer wrote is held to them here.
    // None of this for a flattened copy, whose one image a page the checks
    // above already held to the flattener's exact shape.
    if (item.flattened !== true) {
      await copyStep(() => assertCopyResourcesDrawAlike(source));
      if (item.contentChecked !== true) {
        await copyStep(() => assertCopyContentDrawsAlike(item.bytes, source, { imageBudget, stored: true }));
      }
    }
    // Every field must land on a page of its document. Send checks this
    // against the canonical page count; a field that still misses (a row
    // changed since) fails the seal rather than vanishing from it.
    const sourcePages = source.getPageCount();
    for (const field of item.fields) {
      if (!Number.isInteger(field.page) || field.page < 1 || field.page > sourcePages) {
        throw new SealedContentStructureError(FIELD_PAGE_MESSAGE);
      }
    }
    // The copy below is capped (seal-limits.ts) by the same ceilings the
    // canonical copy was checked against when it was made.
    itemCosts.push(assertSealCost(source));
    assertEnvelopeSealCost(itemCosts);

    // One copy pass per document, so resources shared between its pages are
    // copied into the sealed output once, not once per page, under this
    // document's own decode budget. A canonical page is upright with its
    // origin at zero, at the size PDF.js displayed the uploaded page, which
    // is what field coordinates refer to.
    const pages = await sourceStep(() =>
      withPdfDecodeBudget(async () => {
        const copied = await out.copyPages(source, source.getPageIndices());
        return copied.map((page) => out.addPage(page));
      }),
    );
    for (const [i, page] of pages.entries()) {
      const pageNumber = i + 1; // 1-indexed within the source item
      const fields = item.fields.filter((field) => field.page === pageNumber && shown.has(field));
      // pdf.js keeps the current path across the end of a form, and a stamp
      // drawn with `S` would stroke one left open in the copied page too.
      // The content check refuses such a page; this `n` ends one anyway.
      if (fields.length > 0) page.pushOperators(endPath());
      for (const field of fields) {
        await stampField({
          doc: out,
          page,
          field,
          recipients: input.recipients,
          fieldsById: input.fieldsById,
          font: helv,
          sealImages,
          onWarning,
        });
      }
    }
    // Flush whatever is still lazy per item, and keep page decodes (above)
    // per item too, so each document's decode is bounded by its own budget,
    // as it was when its upload was accepted; one budget for the whole
    // envelope would refuse documents that each passed upload, after the last
    // signer had already committed.
    await withPdfDecodeBudget(() => out.flush());
  }

  // Append the human-readable audit page.
  drawAuditPage(out.addPage(), input.auditPage, helv, helvBold);

  // The manifest must cover the rendered pages, so the digest has to be taken
  // from serialized bytes (in-memory pages hold PDFContentStream, which the
  // digest can't read). Attaching the manifest afterwards does not perturb
  // per-page digests, so this pre-attachment save is the binding point.
  // Source pages were embedded (and their decodes bounded) per item above;
  // anything still pending is bounded here like any other untrusted decode.
  //
  // Both saves write a classic cross-reference table and no object streams.
  // Re-reading the file (the digest below, and every later verify) then
  // decodes nothing at parse time, so the one decode budget that covers a
  // re-read does not have to hold every document's objects: with object
  // streams, an envelope of documents that each passed their own budget
  // could not be re-read under one. The digest (versions 2 to 4) hashes streams as stored
  // and numbers objects canonically, so it is the same for both layouts.
  //
  // A copy may refer to an object it does not define (an upload did, and
  // pdf-lib copies such a reference as it is; copies stored before
  // canonicalization wrote them out as null hold them still). Each one is
  // written here as the null it means, before the digest is taken: the
  // digest cannot tell one missing object from another, so a number left
  // free in a sealed file could be given an object after sealing
  // (dangling-references.ts). Everything pending is embedded first, since a
  // font or image not yet embedded is a reference to nothing as well.
  await withPdfDecodeBudget(() => out.flush());
  nullDanglingReferences(out);
  const bodyBytes = await withPdfDecodeBudget(() => out.save({ useObjectStreams: false }));
  const sealedContent = await sealedContentDigestFromBytes(bodyBytes, CURRENT_SEALED_CONTENT_DIGEST_VERSION);

  // The parent builds and signs the manifest; embed it as a PDF attachment.
  const manifestBytes = await signManifest(sealedContent);
  await out.attach(manifestBytes, 'docuridge-manifest.json', {
    mimeType: 'application/json',
    description: 'DocuRidge cryptographic manifest',
    creationDate: new Date(),
    modificationDate: new Date(),
  });

  return out.save({ useObjectStreams: false });
}

/** The fixed message for a field on a page its document does not have. */
const FIELD_PAGE_MESSAGE = 'A field is on a page its document does not have, so the envelope cannot be sealed.';
/** The fixed message for a source document pdf-lib could not read or copy. */
const SOURCE_STRUCTURE_MESSAGE = 'Malformed page tree: a page of a source document cannot be copied into the sealed document.';
/** The fixed message for a canonical copy that is not the file canonicalization writes (structure or page layout). */
const CANONICAL_STRUCTURE_MESSAGE = "A document's canonical copy is not the file DocuRidge wrote, so it cannot be sealed.";

/**
 * The fixed message for a canonical copy with a content stream that restores
 * a graphics state it did not save, or leaves a path or a text clip open.
 */
const CANONICAL_GRAPHICS_STATE_MESSAGE =
  "A document's canonical copy has content that would hide or move the signatures and field values drawn on it, so it cannot be sealed.";

/** The fixed message for a canonical copy with a resource pdf.js draws otherwise than other viewers (resource-check.ts). */
const CANONICAL_RESOURCES_MESSAGE =
  "A document's canonical copy has content that viewers would draw differently, so it cannot be sealed.";

/** The fixed message for older copies whose images, together, decode past SEAL_IMAGE_DECODE_TOTAL_BYTES. */
const CANONICAL_IMAGE_BUDGET_MESSAGE =
  "The envelope's documents were prepared by an earlier version of DocuRidge and hold too much image data to check in one seal, so it cannot be sealed.";

/** The seal's fixed text for each kind of fault the copy checks find (copy-checks.ts). */
const COPY_FAULT_MESSAGES: Record<CopyFault, string> = {
  graphics_state: CANONICAL_GRAPHICS_STATE_MESSAGE,
  draws_differently: CANONICAL_RESOURCES_MESSAGE,
  stops_drawing: PDFJS_CONTENT_SEAL_MESSAGE,
  image_budget: CANONICAL_IMAGE_BUDGET_MESSAGE,
};

/**
 * Run copy checks as a `sourceStep`: a copy they refuse fails the seal with
 * the fixed text for its fault, and anything else thrown on the untrusted
 * file (optional content that would hide something, in a copy stored before
 * that was refused) with the text for content viewers draw differently.
 */
function copyStep(checks: () => Promise<void>): Promise<void> {
  return sourceStep(async () => {
    try {
      await checks();
    } catch (err) {
      if (err instanceof CopyCheckError) throw new SealedContentStructureError(COPY_FAULT_MESSAGES[err.fault], err.fault);
      throw err;
    }
  }, CANONICAL_RESOURCES_MESSAGE);
}

/** The entries canonicalization writes on a page. `copyPages` would carry any other one into the seal. */
const CANONICAL_PAGE_KEYS = new Set(['/Type', '/Parent', '/MediaBox', '/Resources', '/Contents', '/Annots']);

/**
 * Throws unless every page is one canonicalization writes, so it can be
 * copied as it is and stamped:
 *
 *   - Layout: its /MediaBox at the origin with a positive, finite size, no
 *     other /CropBox, no /Rotate and no /UserUnit. Fields are stamped by the
 *     page's size alone (`uiToPdf`), which puts them where the signer saw
 *     them only on such a page; the old pipeline drew every page upright
 *     here, the canonical copy already is.
 *   - Entries: none but those in CANONICAL_PAGE_KEYS (no /AA, /Group,
 *     /Metadata, ...), and an empty /Annots, since the copy keeps whatever
 *     the page holds.
 *   - Types: what pdf-lib reads when it first draws on a page (`normalize`)
 *     has the type it expects: /Resources and its /Font, /XObject and
 *     /ExtGState are dictionaries, and /Contents is a stream or an array of
 *     streams. Otherwise the first stamp would throw outside `sourceStep`,
 *     as a retryable error rather than a document to replace.
 */
function assertCanonicalPages(source: PDFDocument): void {
  const { context } = source;
  const fail = (): never => {
    throw new Error('page is not one canonicalization writes');
  };
  for (const page of source.getPages()) {
    const node = page.node;
    const media = page.getMediaBox();
    const crop = page.getCropBox();
    const upright =
      media.x === 0 && media.y === 0 &&
      Number.isFinite(media.width) && media.width > 0 &&
      Number.isFinite(media.height) && media.height > 0 &&
      crop.x === media.x && crop.y === media.y && crop.width === media.width && crop.height === media.height &&
      page.getRotation().angle === 0;
    if (!upright) fail();
    if (node.keys().some((key) => !CANONICAL_PAGE_KEYS.has(key.asString()))) fail();

    const resources = context.lookup(node.getInheritableAttribute(PDFName.of('Resources')));
    if (resources !== undefined) {
      if (!(resources instanceof PDFDict)) fail();
      for (const name of ['Font', 'XObject', 'ExtGState']) {
        const entry = (resources as PDFDict).get(PDFName.of(name));
        if (entry !== undefined && !(context.lookup(entry) instanceof PDFDict)) fail();
      }
    }
    const annots = node.get(PDFName.of('Annots'));
    if (annots !== undefined) {
      const resolved = context.lookup(annots);
      if (!(resolved instanceof PDFArray) || resolved.size() !== 0) fail();
    }
    const contents = node.get(PDFName.of('Contents'));
    if (contents !== undefined) {
      const resolved = context.lookup(contents);
      const streams = resolved instanceof PDFArray ? resolved.asArray() : [resolved];
      if (!streams.every((stream) => context.lookup(stream) instanceof PDFStream)) fail();
    }
  }
}

/**
 * Run one step that reads a source document (structure check, load, page
 * copy). The limit and structure errors pass through; anything else thrown
 * on the untrusted file becomes `SealedContentStructureError` with a fixed
 * message (no pdf-lib text), so a stored file the upload checks did not
 * catch fails the seal as a document to replace, not as "try again". Only
 * these steps are wrapped: stamping, the audit page and the digest are our
 * own code, and an error there stays a real error.
 */
async function sourceStep<T>(step: () => Promise<T>, message = SOURCE_STRUCTURE_MESSAGE): Promise<T> {
  try {
    return await step();
  } catch (err) {
    if (
      err instanceof PdfComplexityError ||
      err instanceof PdfDecodeLimitError ||
      err instanceof SealedContentStructureError ||
      // The host had no memory for a check: no finding about the file, and
      // the seal may be tried again.
      err instanceof CopyCheckResourceError
    ) {
      throw err;
    }
    throw new SealedContentStructureError(message);
  }
}

/**
 * The `'seal'` job handler (registered in src/lib/pdf-worker/jobs.ts). The
 * one question it asks the parent is `{ sealedContent }`; the answer must
 * be the signed manifest's bytes.
 */
export async function runSealJob(
  input: SealRenderInput,
  ctx: Pick<PdfJobContext, 'askParent'>,
): Promise<SealJobOutput> {
  const warnings: SealRenderWarning[] = [];
  const bytes = await renderSealedEnvelope(
    input,
    async (sealedContent) => {
      const reply = await ctx.askParent({ sealedContent });
      if (!(reply instanceof Uint8Array)) throw new Error('The parent did not return a signed manifest');
      return reply;
    },
    { onWarning: (warning) => warnings.push(warning) },
  );
  return { bytes, warnings };
}

/**
 * The fields that are shown, so drawn: every field but those whose condition
 * was unmet for their recipient (fields/visibility.ts). Recipients who signed
 * before those rules keep the rule they were shown their fields under.
 * Before this runs, the parent held the same working-out, over the same
 * rows, to the fields each signing recorded it showed (audit/seal-binding.ts,
 * `shown`), and refused the seal where it differs. Less any field the
 * parent marked `undrawn` (one of a recipient who did not sign, or the
 * sender's content a signer was not shown: fields/sender-content.ts).
 */
function shownFields(input: SealRenderInput): Set<SealRenderField> {
  const all = input.items.flatMap((item) => item.fields);
  // A field with no id is named by no condition; it still has its own.
  const ids = all.map((field, i) => field.id ?? `\u0000${i}`);
  // These are all the envelope's fields, so this is the answer the signing
  // pages and routing had from the stored rows, formulas read or not.
  const states = resolveEnvelopeFieldStates({
    fields: all.map((field, i) => ({
      id: ids[i]!, type: field.type, recipientId: field.recipientId, meta: field.meta, value: field.value,
      defaultValue: field.defaultValue,
    })),
    recipients: input.recipients.map((r) => ({
      id: r.id, name: r.name, email: r.email, recipientRole: r.recipientRole, signingOrder: r.signingOrder,
      legacy: r.legacyVisibility === true,
    })),
    routingMode: input.routingMode ?? 'SEQUENTIAL',
  });
  return new Set(all.filter((field, i) => field.undrawn !== true && states.isVisible(ids[i]!)));
}

/**
 * The adopted signature (or initials) row a SIGNATURE or INITIALS field
 * draws: the recipient's row anchored to a field of the same type. The
 * signing commit stores a row only for a mark the signer gave, anchored to
 * their first field of its kind, so a signer who adopted a signature and left
 * an optional INITIALS box empty has no initials row, and that box, which
 * their signing page showed empty, seals blank (and the reverse). Only a
 * signing from before the two were captured apart (`legacyMarks`), which
 * adopted one mark for both kinds, still draws its first row in a field with
 * no row of its own type.
 */
function signatureFor(
  field: SealRenderField,
  recipients: SealRenderRecipient[],
  fieldsById: Record<string, { type: string }>,
): SealRenderRecipient['signatures'][number] | undefined {
  const recipient = recipients.find((r) => r.id === field.recipientId);
  if (!recipient) return undefined;
  const matching = recipient.signatures.find((s) => !!s.fieldId && fieldsById[s.fieldId]?.type === field.type);
  if (matching) return matching;
  return recipient.legacyMarks === true ? recipient.signatures[0] : undefined;
}

/** The recipients with only the signature rows a drawn SIGNATURE or INITIALS field uses. */
function drawnSignatures(input: SealRenderInput, drawn: SealRenderField[]): SealRenderRecipient[] {
  const used = new Set<SealRenderRecipient['signatures'][number]>();
  for (const field of drawn) {
    if (field.type !== 'SIGNATURE' && field.type !== 'INITIALS') continue;
    const signature = signatureFor(field, input.recipients, input.fieldsById);
    if (signature) used.add(signature);
  }
  return input.recipients.map((r) => ({ ...r, signatures: r.signatures.filter((s) => used.has(s)) }));
}

/**
 * The embedded image for a stored value, as one of `formats`. Every image a
 * seal draws was embedded by `embedSealImages`; one that is missing here is
 * a value that function was not shown, and is not read now.
 */
function sealImage(images: SealImages, value: string, formats: readonly ('png' | 'jpeg')[]): PDFImage {
  const image = images.get(sealImageKey(value, formats));
  if (!image) throw new Error('The image was not among the ones checked for this seal');
  return image;
}

async function stampField(args: {
  doc: PDFDocument;
  page: PDFPage;
  field: SealRenderField;
  recipients: SealRenderRecipient[];
  /**
   * All fields on the envelope, keyed by id. Used to resolve which Signature
   * row goes with each field — one row anchored to a SIGNATURE field is the
   * adopted full signature, one anchored to an INITIALS field is the adopted
   * initials. Both belong to the same recipient but stamp different marks.
   */
  fieldsById: Record<string, { type: string }>;
  font: PDFFont;
  /** The envelope's images, checked and embedded before anything is drawn (signing/png-decode-check.ts). */
  sealImages: SealImages;
  /** Reports a mark that could not be drawn (the parent logs it). */
  onWarning: (warning: SealRenderWarning) => void;
}): Promise<void> {
  const { doc, page, field, recipients, fieldsById, font, sealImages, onWarning } = args;
  const recipient = recipients.find((r) => r.id === field.recipientId);
  const signature = signatureFor(field, recipients, fieldsById);
  const pw = page.getWidth();
  const ph = page.getHeight();
  const box = uiToPdf({ x: field.x, y: field.y, w: field.w, h: field.h }, pw, ph);

  switch (field.type) {
    case 'SIGNATURE':
    case 'INITIALS': {
      if (signature?.imagePngBase64) {
        try {
          const img = sealImage(sealImages, signature.imagePngBase64, ['png']);
          const scaled = img.scaleToFit(box.width, box.height);
          page.drawImage(img, {
            x: box.x + (box.width - scaled.width) / 2,
            y: box.y + (box.height - scaled.height) / 2,
            width: scaled.width,
            height: scaled.height,
          });
          return;
        } catch {
          // A completed, sealed document with a blank signature box is a
          // correctness failure, not a cosmetic one — the parent logs this at
          // error level so it is visible without reading warn-level noise.
          onWarning({ kind: 'signature_image_embed_failed', recipientId: field.recipientId, fieldType: field.type });
        }
      }
      if (signature?.typedSignature) {
        drawCenteredText(page, signature.typedSignature, box, font);
      }
      return;
    }
    case 'DATE': {
      // A date as the signing page shows it and the server stores it
      // (YYYY-MM-DD). Any other text in a DATE (a sender's default from
      // before defaults were checked, or a hand-made row) is not one the
      // page showed as the field's value, and draws nothing.
      if (field.value) {
        if (isStoredDate(field.value)) drawCenteredText(page, field.value, box, font);
        return;
      }
      // The signing commit stores the date in every DATE it dates: a
      // required one that is shown, and an optional one the signer filled.
      // An empty one is therefore optional and left blank, or hidden by its
      // condition, and gets no date. Rows signed before that could also hold
      // a required DATE posted empty, which the seal then dated with its own
      // UTC day. Only a required DATE without a condition keeps that
      // fallback: one with a condition may have been hidden, so a legacy
      // conditional required DATE posted empty now seals blank.
      const conditional = !!(field.meta as { condition?: unknown } | null | undefined)?.condition;
      if (field.required && !conditional) drawCenteredText(page, new Date().toISOString().slice(0, 10), box, font);
      return;
    }
    case 'CHECKBOX': {
      if ((field.value || '').toLowerCase() === 'true') {
        // Draw a vector checkmark — pdf-lib's standard WinAnsi-encoded fonts
        // (Helvetica/TimesRoman/etc.) cannot encode the U+2713 glyph. Two
        // strokes ("\" then "/" inverted) inside the box, scaled to ~70%.
        const cx = box.x + box.width / 2;
        const cy = box.y + box.height / 2;
        const r = Math.min(box.width, box.height) * 0.32;
        const thickness = Math.max(1.4, Math.min(box.width, box.height) * 0.12);
        // Bottom-of-V point
        const vx = cx - r * 0.15;
        const vy = cy - r * 0.55;
        page.drawLine({
          start: { x: cx - r * 0.85, y: cy - r * 0.05 },
          end:   { x: vx,            y: vy },
          thickness,
          color: rgb(0, 0, 0),
        });
        page.drawLine({
          start: { x: vx,           y: vy },
          end:   { x: cx + r * 0.85, y: cy + r * 0.65 },
          thickness,
          color: rgb(0, 0, 0),
        });
      }
      return;
    }
    case 'NAME': {
      drawCenteredText(page, recipient?.name || '', box, font);
      return;
    }
    case 'EMAIL': {
      drawCenteredText(page, recipient?.email || '', box, font);
      return;
    }
    case 'JOB_TITLE':
    case 'PHONE':
    case 'COMPANY':
    case 'TEXT':
    case 'NUMBER':
    case 'FORMULA':
    case 'DROPDOWN':
    case 'RADIO':
    case 'APPROVE':
      drawCenteredText(page, field.value ?? '', box, font);
      return;
    case 'NOTE': {
      // Sender-authored static annotation; pull text from meta. Drawn as the
      // signing page shows it: every line, whole (`drawWholeLines`).
      const meta = field.meta as { noteText?: unknown } | null | undefined;
      const note = typeof meta?.noteText === 'string' ? meta.noteText : '';
      drawWholeLines(page, drawnLines(note, font), box, font);
      return;
    }
    case 'DECLINE':
      // Recipient didn't click it (otherwise the envelope would be DECLINED,
      // not COMPLETED). No stamp.
      return;
    case 'LINE': {
      // Sender-drawn annotation: a black horizontal line spanning the field
      // box width, vertically centered. Stroke thickness scaled to the box
      // height with sensible bounds.
      const cy = box.y + box.height / 2;
      const thickness = Math.max(0.7, Math.min(box.height * 0.6, 2.5));
      page.drawLine({
        start: { x: box.x, y: cy },
        end:   { x: box.x + box.width, y: cy },
        thickness,
        color: rgb(0, 0, 0),
      });
      return;
    }
    case 'DRAWING': {
      // Recipient-drawn freeform mark stored as an image value in
      // field.value, handed on as stored: the embedder reads it with the one
      // reader of image values (signing/stored-image.ts), as the check did
      // when it arrived. Embedded as a PNG, scaled to fit the field's box.
      const v = field.value ?? '';
      if (!v) return;
      try {
        const img = sealImage(sealImages, v, ['png']);
        const scaled = img.scaleToFit(box.width, box.height);
        page.drawImage(img, {
          x: box.x + (box.width - scaled.width) / 2,
          y: box.y + (box.height - scaled.height) / 2,
          width: scaled.width,
          height: scaled.height,
        });
      } catch {
        // A completed, sealed document with an empty DRAWING box is a
        // correctness failure, not a cosmetic one — the parent logs it at
        // error level so it is visible without reading warn-level noise.
        onWarning({ kind: 'drawing_image_embed_failed', recipientId: field.recipientId, fieldType: field.type });
      }
      return;
    }
    case 'STAMP': {
      // Sender-uploaded image embedded once into the doc. Picks PNG vs JPEG
      // embed from the bytes themselves (re-checked here, as at upload).
      const meta = (field.meta && typeof field.meta === 'object'
        ? field.meta as { stampImageBase64?: string; stampMimeType?: string }
        : {});
      if (!meta.stampImageBase64) return;
      try {
        const img = sealImage(sealImages, meta.stampImageBase64, ['png', 'jpeg']);
        const scaled = img.scaleToFit(box.width, box.height);
        page.drawImage(img, {
          x: box.x + (box.width - scaled.width) / 2,
          y: box.y + (box.height - scaled.height) / 2,
          width: scaled.width,
          height: scaled.height,
        });
      } catch {
        // Same reasoning as the DRAWING case above: a blank sender stamp on a
        // completed document is a correctness failure.
        onWarning({ kind: 'stamp_image_embed_failed', recipientId: field.recipientId, fieldType: field.type });
      }
      return;
    }
    case 'ADDRESS': {
      // Multi-line: render each line top-to-bottom inside the box.
      drawWrappedLines(page, field.value ?? '', box, font);
      return;
    }
    case 'ATTACHMENT':
      // A file, listed on the audit page: the signing page shows its upload,
      // never a value as text, so whatever a row holds as one draws nothing.
      return;
    default:
      // A type this seal does not know draws nothing: only a value the
      // signing page shows as text is drawn as text.
      return;
  }
}

/**
 * A one-line value centred in its box. A value too wide for the box at the
 * smallest size the shrinking reaches is cut with "..." (`fitText`) rather
 * than drawn past the box's edges, where it could land beside the page's
 * own text or over another field: the sealed file never holds the part the
 * signing page could not show either. Runs of spaces (whitespace, after
 * `winAnsiSafe`) are collapsed and the ends trimmed, as the signing page
 * shows the value, so padding cannot move a short value off its place.
 * Widths are measured as `drawText` draws them (`drawnWidth`).
 */
function drawCenteredText(
  page: PDFPage,
  text: string,
  box: { x: number; y: number; width: number; height: number },
  font: PDFFont,
) {
  if (!text) return;
  const safe = winAnsiSafe(text, font).replace(/ {2,}/g, ' ').trim();
  const room = box.width * 0.95;
  let size = Math.min(box.height * 0.7, 14);
  for (let i = 0; i < 6; i++) {
    if (drawnWidth(safe, font, size) <= room) break;
    size *= 0.85;
  }
  const shown = fitText(safe, room, font, size);
  if (!shown) return;
  const w = drawnWidth(shown, font, size);
  page.drawText(shown, {
    x: box.x + (box.width - w) / 2,
    y: box.y + (box.height - size) / 2,
    size,
    font,
    color: rgb(0, 0, 0),
  });
}

/**
 * Render multi-line text top-down inside the box. Used by ADDRESS fields and
 * any future free-form multi-line value. Splits on user-provided newlines and
 * shrinks size until each line fits the width; a line still too wide after
 * that is cut with "..." (`fitText`) at the box's inner edge, as
 * `drawCenteredText` cuts a one-line value.
 */
function drawWrappedLines(
  page: PDFPage,
  text: string,
  box: { x: number; y: number; width: number; height: number },
  font: PDFFont,
) {
  if (!text) return;
  const rawLines = drawnLines(text, font);
  if (rawLines.length === 0) return;
  const lineHeightFactor = 1.25;
  let size = Math.min(box.height / (rawLines.length * lineHeightFactor), 12);
  for (let i = 0; i < 6; i++) {
    const widest = Math.max(...rawLines.map((l) => drawnWidth(l, font, size)));
    if (widest <= box.width * 0.95) break;
    size *= 0.85;
  }
  const lineH = size * lineHeightFactor;
  const totalH = rawLines.length * lineH;
  const startY = box.y + (box.height + totalH) / 2 - size;
  for (let i = 0; i < rawLines.length; i++) {
    // Drawn from 4pt inside the left edge, so it must end 4pt inside the right.
    const line = fitText(rawLines[i]!, box.width - 8, font, size);
    if (!line) continue;
    page.drawText(line, {
      x: box.x + 4,
      y: startY - i * lineH,
      size,
      font,
      color: rgb(0, 0, 0),
    });
  }
}

/**
 * `lines` top-down inside the box, each one whole: the type is made as
 * small as it takes for the widest line to fit the box's width and every
 * line its height, never cut. For a NOTE, whose signing page shows every
 * line of it in full (app/sign/[token]/ceremony.tsx): the sealed file holds
 * exactly that text, however small a long note in a small box comes out.
 */
function drawWholeLines(
  page: PDFPage,
  lines: readonly string[],
  box: { x: number; y: number; width: number; height: number },
  font: PDFFont,
) {
  if (lines.length === 0) return;
  const lineHeightFactor = 1.25;
  const inset = Math.min(4, box.width / 4);
  const room = box.width - 2 * inset;
  let widest = 0;
  for (const line of lines) widest = Math.max(widest, drawnWidth(line, font, 1));
  const size = Math.min(12, box.height / (lines.length * lineHeightFactor), widest > 0 ? room / widest : 12);
  if (!(size > 0)) return;
  const lineH = size * lineHeightFactor;
  const startY = box.y + (box.height + lines.length * lineH) / 2 - size;
  for (let i = 0; i < lines.length; i++) {
    page.drawText(lines[i]!, { x: box.x + inset, y: startY - i * lineH, size, font, color: rgb(0, 0, 0) });
  }
}

/**
 * Text a person typed (a title, name or filename) as the audit page draws it
 * on a line that also carries what DocuRidge recorded: in double quotes, its
 * own `"` made `'` and its runs of spaces collapsed, shortened inside the
 * quotes to `width`. However it is worded, it cannot pass for the recorded
 * size, hash, uploader, status or time beside it, nor push them off the line.
 */
function quoted(text: string, width: number, font: PDFFont, size: number): string {
  const typed = winAnsiSafe(text, font).replace(/"/g, "'").replace(/ {2,}/g, ' ');
  return `"${fitText(typed, width - drawnWidth('""', font, size), font, size)}"`;
}

/**
 * An audit-page list line: `- `, then `typed` (quoted, see `quoted`), then
 * `recorded` (what DocuRidge recorded), always drawn in full inside `width`:
 * the typed text is shortened to the room `recorded` leaves.
 */
function listLine(typed: string, recorded: string, width: number, font: PDFFont, size: number): string {
  const trailer = winAnsiSafe(recorded, font);
  return `- ${quoted(typed, width - drawnWidth(`- ${trailer}`, font, size), font, size)}${trailer}`;
}

function drawAuditPage(
  page: PDFPage,
  env: AuditPageData,
  helv: PDFFont,
  helvBold: PDFFont,
) {
  const { height } = page.getSize();
  let cursor = height - 50;

  page.drawText('Document Audit Trail', {
    x: 50,
    y: cursor,
    size: 18,
    font: helvBold,
    color: rgb(0.1, 0.2, 0.25),
  });
  cursor -= 28;

  page.drawText(winAnsiSafe(`Envelope: ${env.title}`, helvBold), { x: 50, y: cursor, size: 11, font: helvBold, color: rgb(0, 0, 0) });
  cursor -= 14;
  page.drawText(winAnsiSafe(`ID: ${env.id}`, helv), { x: 50, y: cursor, size: 9, font: helv, color: rgb(0.3, 0.3, 0.3) });
  cursor -= 12;
  page.drawText(winAnsiSafe(`Sender: ${env.createdBy?.name ?? '(unknown)'} (${env.createdBy?.email ?? '?'})`, helv), {
    x: 50, y: cursor, size: 10, font: helv, color: rgb(0, 0, 0),
  });
  cursor -= 12;
  page.drawText(winAnsiSafe(`Organisation: ${env.org?.name ?? '?'}`, helv), { x: 50, y: cursor, size: 10, font: helv, color: rgb(0, 0, 0) });
  cursor -= 22;

  page.drawText('Documents', { x: 50, y: cursor, size: 12, font: helvBold, color: rgb(0, 0, 0) });
  cursor -= 14;
  // One 12pt line per document, as before the signed copy's hash was added,
  // so a full envelope still leaves room for the sections below: the full
  // signed-copy hash in a smaller size, and the title shortened to fit. The
  // upload's own hash is in the manifest (`sourceSha256`), so the line gives
  // the title the room it would have taken.
  const documentLineSize = 7;
  const documentLineWidth = page.getWidth() - 100;
  for (const it of env.items) {
    page.drawText(listLine(it.title, `  signed copy ${it.canonicalSha256}`, documentLineWidth, helv, documentLineSize), {
      x: 50, y: cursor, size: documentLineSize, font: helv, color: rgb(0.1, 0.1, 0.1),
    });
    cursor -= 12;
  }
  cursor -= 8;

  page.drawText('Recipients', { x: 50, y: cursor, size: 12, font: helvBold, color: rgb(0, 0, 0) });
  cursor -= 14;
  const listLineWidth = page.getWidth() - 100;
  for (const r of env.recipients) {
    // `- "name" <email>  STATUS at time`: the name (which a public form's
    // signer types) is quoted and held to half the room the status leaves.
    const status = winAnsiSafe(`  ${r.signingStatus}${r.signedAt ? ' at ' + new Date(r.signedAt).toUTCString() : ''}`, helv);
    const room = listLineWidth - drawnWidth(`- ${status}`, helv, 9);
    const name = quoted(r.name, room / 2, helv, 9);
    const emailRoom = room - drawnWidth(`${name} <>`, helv, 9);
    const email = fitText(winAnsiSafe(r.email, helv).replace(/ {2,}/g, ' '), emailRoom, helv, 9);
    page.drawText(
      `- ${name} <${email}>${status}`,
      { x: 50, y: cursor, size: 9, font: helv, color: rgb(0.1, 0.1, 0.1) },
    );
    cursor -= 12;
  }
  cursor -= 10;

  // Recipient-uploaded attachments — list per-field with the SHA-256 prefix
  // so the audit chain pins the exact file content. The bytes themselves
  // live in storage; this page is the human-readable trail. Skip cleanly if
  // the envelope has none.
  const attachmentRows = env.fields.filter((f) => f.type === 'ATTACHMENT' && f.attachment);
  if (attachmentRows.length > 0) {
    page.drawText('Attachments', { x: 50, y: cursor, size: 12, font: helvBold, color: rgb(0, 0, 0) });
    cursor -= 14;
    for (const f of attachmentRows) {
      const a = f.attachment!;
      const kb = Math.max(1, Math.round(a.sizeBytes / 1024));
      // The filename is the signer's; the uploader's name is held to a
      // third of the line so the filename keeps some room.
      const who = quoted(f.recipient?.name ?? '', listLineWidth / 3, helv, 9);
      page.drawText(
        listLine(a.filename, `  ${kb} KB  sha256:${a.sha256.slice(0, 12)}...  by ${who}`, listLineWidth, helv, 9),
        { x: 50, y: cursor, size: 9, font: helv, color: rgb(0.1, 0.1, 0.1) },
      );
      cursor -= 12;
      if (cursor < 60) break;
    }
    cursor -= 10;
  }

  page.drawText('Events', { x: 50, y: cursor, size: 12, font: helvBold, color: rgb(0, 0, 0) });
  cursor -= 14;
  for (const e of env.auditEvents) {
    if (cursor < 60) break;
    const ts = new Date(e.createdAt).toISOString();
    const actor = e.actorEmail ?? e.actorName ?? '';
    page.drawText(winAnsiSafe(`${ts}  ${e.type}  ${actor}`, helv), {
      x: 50, y: cursor, size: 8, font: helv, color: rgb(0.1, 0.1, 0.1),
    });
    cursor -= 11;
  }
}
