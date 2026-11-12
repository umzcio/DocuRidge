/**
 * Parent-side half of the canonicalize job: validate what the worker sent
 * back, and the fixed refusal text and upload code for each refusal.
 *
 * The worker parses untrusted PDFs, so its answer is untrusted too. This
 * module never parses a PDF: it imports only types from canonicalize.ts.
 */

import type { UploadValidationCode } from '../storage';
import { PdfWorkerError } from '../pdf-worker/errors';
import type { CanonicalRefusalKey, CanonicalizeResult } from './canonicalize';
import { getPdfSealLimits } from './seal-limits';

export type { CanonicalRefusalKey, CanonicalizeResult } from './canonicalize';

/**
 * The canonicalizer's output version, stored with every canonical copy and
 * refusal. Bump it only when the canonical output changes on purpose. A row
 * with a lower version keeps its copy here (a signer may already have seen
 * those bytes); only the backfill's `--recanonicalize` redoes it, and only
 * for a row no sent, in-progress or finished envelope (or template) uses.
 * Nothing that serves or sends a document reads the version; the seal reads
 * it only to skip re-checking the content of a current-version copy (seal.ts).
 *
 * The worker reports the version it was built with (CANONICALIZER_VERSION,
 * canonicalize.ts) with every result, and parseCanonicalizeResult accepts
 * a result only when that is this version: a row stamped with it was made
 * by a canonicalizer of this version, not by a stale worker bundle.
 *
 *   1. The first canonical copies.
 *   2. Each page's content in a Form XObject of its own, read as pdf.js
 *      reads the original (page-content.ts), and widget appearances fitted
 *      to their /Rect where their /BBox would clip them.
 *   3. Inherited page attributes stop at a `null`, as in pdf.js; a widget
 *      appearance without /Resources runs against none; an appearance many
 *      widgets draw, and a /Contents many pages share, are written once;
 *      soft-mask /G streams are balance-checked; an upload's names are read
 *      as pdf.js reads them and numbers it reads otherwise refused; every
 *      object must be the definition pdf.js reads through the
 *      cross-reference data (upload-xref.ts); and a
 *      copy may hold at most CANONICAL_GROWTH_FACTOR times its upload in
 *      stream data besides its page content (CANONICAL_CONTENT_CAP).
 *      Copies of earlier versions never had their soft masks checked: the
 *      seal's own graphics-state check (seal-render.ts) must keep running
 *      on them, and refuses one whose soft mask would pop the stamps'
 *      state.
 *   4. Each page's content form ends with an `n`, so a path the page leaves
 *      open is ended before the flattened widgets, and a content stream that
 *      leaves a path or a text object open, or runs anything but path
 *      construction or `W`/`W*` with a path open, or builds a path inside a
 *      text object, is refused: pdf.js carries either into the content that
 *      runs next, or handles the path or its clip otherwise than other
 *      viewers do.
 *      Copies of earlier versions were never checked for that, so the
 *      seal's own check keeps running on them and refuses one that does.
 *   5. Content streams are also refused when pdf.js clips them otherwise
 *      than other viewers: `W`/`W*` with no path open, a `Do` inside a text
 *      object, an `ET` with no `BT`, `d0`/`d1` anywhere but as a Type3
 *      glyph's first operator, `BT`/`ET` in a glyph or in any Form XObject
 *      its font's /Resources reach, a `Do` in a glyph whose font has no
 *      /Resources of its own (pdf.js runs it against the caller's), and a
 *      glyph whose first operator is `d1` that may mark outside the box it
 *      declares. Glyphs are read from any font's /CharProcs, and a Type0
 *      font with a Type3 descendant is refused. Content is also refused
 *      where pdf.js reads a token leniently that PDFium, reading a run of
 *      regular characters as one token, reads otherwise: a number with an
 *      exponent (`2e2`), a sign after its first character or doubled, or a
 *      second decimal point, and a token run into the next one. Inline-image
 *      dictionaries are held to the rules for Image XObjects below, and may
 *      hold no indirect reference and no /SMask. The
 *      seal's check runs on copies of earlier versions and refuses all of
 *      these too.
 *      Version 5 copies also carry no /OC on any Form or Image XObject
 *      (resource-check.ts), so every viewer draws them, and optional content
 *      PDFium would hide with every group on (a /ViewState or /PrintState
 *      /OFF, a membership dictionary hidden then) is refused as
 *      `hidden_layers` (a state written as a string, and a /Usage or /View
 *      that is a stream, read as PDFium reads them). Resources pdf.js draws
 *      otherwise than PDFium are refused at upload and, for copies of any
 *      version, at seal time: an uncoloured tiling pattern whose cell sets a
 *      colour or colour space or runs `Do`, `sh`, `gs`, an inline image or
 *      text (one that only builds and paints paths is accepted), a
 *      malformed soft mask, an XObject /Subtype, /Group or /OC pdf.js
 *      rejects, a transparency group's /I or /K or a shading's /Extend that
 *      is not a direct boolean, and an Image XObject with an inline-image
 *      abbreviation as a key, an /ImageMask that is not a direct boolean, no
 *      /ColorSpace when it is not an image mask (unless its first filter is
 *      JPXDecode), a mask /Decode other than [0 1] or [1 0], a /Decode that
 *      does not fit its colour space component by component, a /Mask that
 *      is neither an image-mask stream nor a colour-key array that fits,
 *      or, on an image mask, any /Mask or /SMask. Images whose filters
 *      pdf-lib decodes as pdf.js does (Flate, LZW, ASCIIHex, ASCII85,
 *      RunLength) are decoded at upload and refused when pdf.js would drop
 *      them, within 2 GiB of decoded bytes per copy, every filter stage
 *      counted; copies of earlier versions were never decoded so, and the
 *      seal decodes theirs, within 8 GiB across the envelope.
 *      And pdf.js's evaluator is run over every page of a version 5 copy
 *      (pdfjs-content-check.ts): a copy is refused
 *      when pdf.js drops the rest of a content stream at an operator it
 *      throws on, draws a Type3 glyph empty, or sets an uncoloured tiling
 *      pattern with no colour (`/Pattern cs /P0 scn`, which its canvas
 *      cannot paint). Copies of earlier versions were never run through
 *      it, so the seal runs it on them and refuses one it stops drawing.
 *   6. More that pdf.js (the signer's view) and PDFium (Chrome, Edge) read
 *      differently is refused; copy-checks.ts lists every check and the
 *      order they run in, at upload and at the seal alike. In content:
 *      operands the two pair with operators differently (a keyword pdf.js
 *      does not know after operands, a fixed-arity operator with too few
 *      or too many, an operand of another kind than its operator takes, a
 *      `null`); a soft mask set inside a text object whose /G runs a text
 *      object; a colour operator whose space the resources do not hold, or
 *      whose operands that space does not take; an inline image whose
 *      dictionary, data or end the two read differently. In data: a Flate
 *      or LZW stage that zlib, or PDFium's LZW reader, reads otherwise than
 *      pdf.js (in every stream, image and inline image); a stream that is
 *      not an image under a filter not all decode alike; an image, mask or
 *      soft mask with less data than its dictionary sizes; an image filter
 *      anywhere but last in its chain. From pdf.js's own reading: a tiling
 *      pattern, a colour space, an ExtGState or an image it drops or
 *      replaces, a shown glyph it outlines otherwise than its font program
 *      does in FreeType, and text that clips in a font it has no outlines
 *      for. And every /ICCBased colour space is rewritten to the space
 *      pdf.js reads it as, and an ExtGState's transfer function (/TR) is
 *      removed, so a copy version 6 writes carries no ICC profile and no
 *      transfer function. (A row that records version 6 may hold an
 *      earlier copy that passed these checks: canonical-source.ts,
 *      `canonicalWriterVersion`.)
 *      Copies of earlier versions were held to none of these, so the seal
 *      runs all of them on such a copy (`assertCopyContentDrawsAlike`) and
 *      refuses one that fails. Their profiles stay, as rewriting them would
 *      change the bytes the stored hash names, and must be ones that can
 *      shift colours but neither show nor hide (icc-profile.ts).
 *      Added with these, and run at every seal on copies of any version
 *      because they read dictionaries alone (`assertCopyResourcesDrawAlike`):
 *      /F, /DP, /FFilter or /FDecodeParms on any stream; an LZW
 *      /EarlyChange other than 0 or 1; a /BitsPerComponent other than 1, 2,
 *      4, 8 or 16; an image in a colour space named through the resources,
 *      or whose /Width or /Height is no whole number a browser draws; an
 *      ExtGState's /CA, /ca, /BM, /LC, /LJ, /LW or /ML that the canvas
 *      ignores and PDFium takes; an axial or radial shading in a colour
 *      space named through the resources;
 *      the numbers and number arrays of patterns, forms, shadings,
 *      functions and Type3 fonts (geometry-check.ts); a tiling pattern's
 *      cell that names resources the pattern does not hold
 *      (pattern-resources.ts); and the colour rules of colour-check.ts
 *      (/CalGray, a /Lab image's /Decode, /Default* spaces, /Separation
 *      /None, PostScript calculator functions, a shading's /Domain and
 *      /Background, an ExtGState's /TR and /TR2, which may be no
 *      function at all).
 */
export const CURRENT_CANONICAL_VERSION = 6;

/** Shown to the sender for each refusal; the child's own text never is (but see parseCanonicalizeResult). */
export const CANONICAL_REFUSAL_MESSAGES: Record<CanonicalRefusalKey, string> = {
  need_appearances:
    'This PDF form asks the viewer to redraw its fields, so it may not look the same when signed. Export a flattened PDF first.',
  visible_annotations:
    'This PDF has comments, markup or stamps that would not appear in the signed copy. Flatten them (for example, print to PDF) and upload again.',
  hidden_layers:
    'This PDF has hidden layers, so the signed copy could show content the signer never saw. Print it to a new PDF with the layers you want, and upload again.',
  self_check:
    'DocuRidge could not prepare this PDF for signing. Try re-saving or printing it to a new PDF and uploading again.',
  unsupported_form: 'This PDF form cannot be processed. Export a flattened PDF first.',
  no_pages: 'PDF has no pages.',
  unreadable_pdf: 'PDF file looks corrupted or unreadable. Try re-saving from your PDF tool and uploading again.',
  pdf_too_complex:
    'This PDF is too large or complex for DocuRidge to process. Try re-saving or printing it to a new PDF and uploading again.',
  password_protected:
    'This PDF requires a password to open. Open it in a PDF reader, save a copy without the password, and re-upload.',
};

/**
 * Shown, in place of `pdf_too_complex`'s text, for a copy whose page content
 * would outgrow the file (canonicalize.ts, CANONICAL_CONTENT_CAP).
 */
export const CANONICAL_GROWTH_MESSAGE =
  'This PDF repeats the same drawing on many of its pages in a way that would make the copy for signing many times larger than the file. Print it to a new PDF and upload that instead.';

/** The fixed text for a stored refusal; an unrecognised value reads as `unreadable_pdf`. */
export function canonicalRefusalMessage(stored: string): string {
  return Object.prototype.hasOwnProperty.call(CANONICAL_REFUSAL_MESSAGES, stored)
    ? CANONICAL_REFUSAL_MESSAGES[stored as CanonicalRefusalKey]
    : CANONICAL_REFUSAL_MESSAGES.unreadable_pdf;
}

const UPLOAD_CODES: Record<CanonicalRefusalKey, UploadValidationCode> = {
  need_appearances: 'unsupported_form',
  visible_annotations: 'unsupported_content',
  hidden_layers: 'unsupported_content',
  self_check: 'unreadable_pdf',
  unsupported_form: 'unsupported_form',
  no_pages: 'unreadable_pdf',
  unreadable_pdf: 'unreadable_pdf',
  pdf_too_complex: 'pdf_too_complex',
  password_protected: 'password_protected',
};

/** The upload error code a refusal is reported under. */
export function canonicalRefusalUploadCode(key: CanonicalRefusalKey): UploadValidationCode {
  return UPLOAD_CODES[key];
}

function isRefusalKey(value: unknown): value is CanonicalRefusalKey | 'encrypted' {
  return value === 'encrypted' || (typeof value === 'string' && Object.prototype.hasOwnProperty.call(UPLOAD_CODES, value));
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

const PDF_HEADER = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

/**
 * Validate a canonicalize job output that crossed the process boundary. An
 * ok result must carry `%PDF-` bytes within the seal byte cap, a page count
 * from 1 to the page cap, and a seal cost within the caps that counts the
 * same pages. A refusal keeps only a known key, plus, on `unsupported_form`
 * alone, a short message naming a "flattened PDF" (the flattener's own text,
 * as upload inspection passes it through today), and on `pdf_too_complex`
 * CANONICAL_GROWTH_MESSAGE exactly. Anything else is refused as
 * too complex, like a crashed worker.
 *
 * Every output must also carry `version` CURRENT_CANONICAL_VERSION, the
 * canonicalizer version the worker was built with (jobs.ts). Any other, or
 * none (a worker bundle older than this check), throws PdfWorkerError
 * `unavailable`: a deployment fault, so nothing is stored and the upload is
 * asked to try again, as when the worker is missing.
 */
export function parseCanonicalizeResult(x: unknown): CanonicalizeResult {
  const bad = (): CanonicalizeResult => ({ ok: false, key: 'pdf_too_complex' });
  if (typeof x !== 'object' || x === null) return bad();
  const v = x as Record<string, unknown>;
  if (v.version !== CURRENT_CANONICAL_VERSION) {
    throw new PdfWorkerError(
      'unavailable',
      `The PDF worker runs canonicalizer version ${String(v.version)}, not ${CURRENT_CANONICAL_VERSION}; rebuild and restart it`,
    );
  }
  const limits = getPdfSealLimits();
  if (v.ok === true) {
    const { bytes, pageCount, sealCost } = v;
    if (!(bytes instanceof Uint8Array)) return bad();
    if (bytes.byteLength === 0 || bytes.byteLength > limits.maxSealBytes) return bad();
    if (!PDF_HEADER.every((byte, i) => bytes[i] === byte)) return bad();
    if (!isCount(pageCount) || pageCount < 1 || pageCount > limits.maxPages) return bad();
    if (typeof sealCost !== 'object' || sealCost === null) return bad();
    const c = sealCost as Record<string, unknown>;
    if (!isCount(c.pages) || !isCount(c.objects) || !isCount(c.bytes)) return bad();
    if (c.pages !== pageCount) return bad();
    if (c.objects > limits.maxSealObjects || c.bytes > limits.maxSealBytes) return bad();
    return { ok: true, bytes, pageCount, sealCost: { pages: c.pages, objects: c.objects, bytes: c.bytes } };
  }
  if (v.ok === false) {
    const key = v.key;
    if (!isRefusalKey(key)) return bad();
    if (
      key === 'unsupported_form' &&
      typeof v.message === 'string' &&
      v.message.length <= 300 &&
      /flattened PDF/.test(v.message)
    ) {
      return { ok: false, key, message: v.message };
    }
    if (key === 'pdf_too_complex' && v.message === CANONICAL_GROWTH_MESSAGE) return { ok: false, key, message: v.message };
    return { ok: false, key };
  }
  return bad();
}
