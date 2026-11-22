/**
 * Flattening: draw every page of an upload with PDFium and build the
 * canonical copy (version 7) from those pictures, so every viewer of the
 * copy, and of the sealed file made from it, draws the same pixels.
 *
 * One page at a time, each opened, drawn and closed before the next:
 *
 *   - Size: the page as PDFium displays it, its crop box (clipped to its
 *     media box) turned by its /Rotate, upright. The picture is drawn at
 *     FLATTEN_DPI, or, for a page that would exceed MAX_PAGE_PIXELS or have
 *     a side over MAX_RASTER_SIDE pixels, at the highest whole DPI that does
 *     not (a page side outside 3 to 14,400 points is refused, `page_size`; never below MIN_DPI: such a page is
 *     refused as too large).
 *   - Drawing: PDFium's own defaults, with nothing a screen setting would
 *     change: annotations as PDFium shows them on screen (not Hidden, not
 *     NoView; a hidden annotation stays hidden), optional content in the
 *     document's default configuration (a layer off by default stays off),
 *     and form fields through the form-fill environment, as their
 *     appearance (a field with none, or a form that asks for appearances to
 *     be made, gets the one PDFium makes). No sub-pixel (LCD) text, no field
 *     highlight, no JavaScript (the build has none).
 *   - Refused: an encrypted file (the parent decrypts it with qpdf and
 *     flattens that), one PDFium cannot open, one with no pages or more than
 *     PDF_MAX_PAGES, an XFA form (FPDF_GetFormType), a page that draws text
 *     in a font it does not embed (font-check.ts), and anything that runs
 *     past the memory cap, the pixel floor or the byte budget.
 *   - Encoding: 8-bit DeviceGray when every pixel of the page is grey, else
 *     8-bit DeviceRGB, compressed losslessly with Flate, with or without the
 *     PNG "Up" predictor, by what suits the page (encodePage).
 *   - Writing: writer.ts, a fixed shape. Same input, same pinned PDFium,
 *     same Node zlib: same bytes.
 *
 * Runs in the flatten worker child (and inline under unit tests): no
 * database, no env loader, no logger, no file reads beyond what the caller
 * passes.
 */

import { constants as zlibConstants, deflateSync } from 'node:zlib';
import { FontCheck, FontWalkLimitError, UnembeddedFontError, standardFaces } from './font-check';
import { loadPdfium, type Pdfium } from './pdfium';
import { DocumentScanError, DocumentScanLimitError, scanDocument } from './document-scan';
import { writeFlattenedCopy, type FlattenedPage } from './writer';

/** The resolution pages are drawn at. Part of what version 7 means: changing it is a version bump. */
export const FLATTEN_DPI = 200;
/**
 * The most pixels one page's picture may have: a page larger than that is
 * drawn at a lower DPI (about 31 for the largest page PDF allows, 200 by
 * 200 inches). Part of what version 7 means, like the DPI. At 200 DPI it is
 * a page of about 1,000 square inches (A1 is 1,258).
 */
export const MAX_PAGE_PIXELS = 40_000_000;
/** A page that would have to be drawn below this DPI to fit MAX_PAGE_PIXELS is refused. */
export const MIN_DPI = 24;
export { MAX_PAGE_POINTS, MAX_RASTER_SIDE, MIN_PAGE_POINTS } from './limits';
import { MAX_PAGE_POINTS, MAX_RASTER_SIDE, MIN_PAGE_POINTS } from './limits';
/** Above this many bytes at level 6, a page's picture is also tried with the PNG Up predictor (encodePage). */
export const PREDICTOR_TRY_BYTES = 256 * 1024;
/** Above this many bytes at level 1 (and an eighth of its pixel bytes), a page's picture is taken as photographic (encodePage). */
export const PHOTO_PROBE_BYTES = 1024 * 1024;
/** Page objects (and annotations) the font walk visits per document before refusing it as too complex. */
export const FONT_WALK_MAX_OBJECTS = 5_000_000;
/** Default cap on PDFium's WebAssembly memory (PDF_FLATTEN_WASM_MB). */
export const DEFAULT_FLATTEN_WASM_MB = 512;

const FPDF_ERR_PASSWORD = 4;
const FPDFBitmap_BGRx = 3;
const FPDF_ANNOT = 0x01;
const FPDF_REVERSE_BYTE_ORDER = 0x10;
const FORMTYPE_XFA_FULL = 2;
const FORMTYPE_XFA_FOREGROUND = 3;
/** FPDF_FORMFILLINFO, version 1, no callbacks: room enough for the whole struct, zeroed. */
const FORM_FILL_INFO_BYTES = 256;

export type FlattenRefusalKey = 'encrypted' | 'unreadable_pdf' | 'no_pages' | 'xfa_form' | 'unembedded_font' | 'page_size' | 'pdf_too_complex';

/** Which limit a `pdf_too_complex` refusal met (for logs and tests; the sender sees one text). */
export type FlattenLimit = 'pages' | 'memory' | 'bytes' | 'objects';

export type FlattenOutcome =
  | { ok: true; bytes: Uint8Array; pageCount: number; imageBytes: number; pages: FlattenPageStats[] }
  | { ok: false; key: FlattenRefusalKey; font?: string; limit?: FlattenLimit };

export interface FlattenPageStats {
  widthPt: number;
  heightPt: number;
  width: number;
  height: number;
  dpi: number;
  gray: boolean;
  predictor: boolean;
  bytes: number;
  renderMs: number;
  encodeMs: number;
}

export interface FlattenOptions {
  /** The PDFium WebAssembly (pinned; checked before it is used). */
  wasm: Uint8Array;
  /** Refuse growth of PDFium's memory past this. */
  memoryCapBytes: number;
  /** PDF_MAX_PAGES. */
  maxPages: number;
  /** The most image bytes a copy of this many pages may hold (limits.ts). */
  maxImageBytes(pageCount: number): number;
}

class Refusal extends Error {
  constructor(readonly outcome: Extract<FlattenOutcome, { ok: false }>) {
    super(outcome.key);
    this.name = 'FlattenRefusal';
  }
}

const refuse = (key: FlattenRefusalKey, extra: { font?: string; limit?: FlattenLimit } = {}): never => {
  throw new Refusal({ ok: false, key, ...extra });
};

/**
 * The DPI one page is drawn at, and its picture's size: FLATTEN_DPI, or the
 * highest whole DPI under it whose picture fits MAX_PAGE_PIXELS and has no
 * side longer than MAX_RASTER_SIDE. Null when that is below MIN_DPI (which
 * no page within MIN_PAGE_POINTS..MAX_PAGE_POINTS needs).
 */
export function pageRaster(widthPt: number, heightPt: number): { dpi: number; width: number; height: number } | null {
  const size = (dpi: number) => ({
    dpi,
    width: Math.max(1, Math.round((widthPt * dpi) / 72)),
    height: Math.max(1, Math.round((heightPt * dpi) / 72)),
  });
  const fits = (r: { width: number; height: number }) =>
    r.width * r.height <= MAX_PAGE_PIXELS && r.width <= MAX_RASTER_SIDE && r.height <= MAX_RASTER_SIDE;
  let dpi = FLATTEN_DPI;
  let raster = size(dpi);
  if (!fits(raster)) {
    dpi = Math.min(
      FLATTEN_DPI,
      Math.floor(Math.sqrt((MAX_PAGE_PIXELS * 72 * 72) / (widthPt * heightPt))),
      Math.floor((MAX_RASTER_SIDE * 72) / Math.max(widthPt, heightPt)),
    );
    raster = size(dpi);
    while (dpi >= MIN_DPI && !fits(raster)) raster = size(--dpi);
  }
  return dpi >= MIN_DPI && fits(raster) ? raster : null;
}

/**
 * The page size to write for a side of `points` drawn as `pixels`: the
 * value as written (three decimals), moved by at most a hundredth of a point
 * where that is needed for PDFium to draw the picture back one image pixel
 * to one device pixel at that size. PDFium composes the page's display
 * matrix and the image's in 32-bit floats and takes the image's outer
 * rectangle: when `pixels / points * points` comes out a hair above
 * `pixels`, the picture is stretched over one more pixel and every pixel is
 * resampled (an A0 page drawn at 160 DPI did; at 150 or 200 it did not). A
 * side for which no nearby value works is written as it is.
 */
export function pdfiumExactPoints(points: number, pixels: number): number {
  const lands = (value: number) => {
    const side = Math.fround(value);
    return Math.fround(Math.fround(pixels / side) * side) <= pixels;
  };
  const written = Math.round(points * 1000);
  for (let step = 0; step <= 10; step++) {
    for (const candidate of step === 0 ? [written] : [written + step, written - step]) {
      const value = candidate / 1000;
      if (value >= 1 && lands(value)) return value;
    }
  }
  return written / 1000;
}

/**
 * Pack a drawn page (RGBx, 4 bytes a pixel) into 8-bit grey, when every
 * pixel is grey, or 8-bit RGB.
 */
export function packPixels(rgbx: Uint8Array, width: number, height: number): { gray: boolean; pixels: Buffer } {
  const n = width * height;
  let gray = true;
  for (let i = 0, s = 0; i < n; i++, s += 4) {
    if (rgbx[s] !== rgbx[s + 1] || rgbx[s] !== rgbx[s + 2]) {
      gray = false;
      break;
    }
  }
  if (gray) {
    const pixels = Buffer.allocUnsafe(n);
    for (let i = 0, s = 0; i < n; i++, s += 4) pixels[i] = rgbx[s]!;
    return { gray, pixels };
  }
  const pixels = Buffer.allocUnsafe(n * 3);
  for (let i = 0, s = 0, d = 0; i < n; i++, s += 4, d += 3) {
    pixels[d] = rgbx[s]!;
    pixels[d + 1] = rgbx[s + 1]!;
    pixels[d + 2] = rgbx[s + 2]!;
  }
  return { gray, pixels };
}

/** Rows of `stride` bytes, each prefixed with PNG filter type 2 (Up). */
export function upFilter(pixels: Uint8Array, stride: number, height: number): Buffer {
  const out = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0, s = 0, d = 0; y < height; y++) {
    out[d++] = 2;
    if (y === 0) {
      out.set(pixels.subarray(0, stride), d);
      d += stride;
      s += stride;
      continue;
    }
    for (let x = 0; x < stride; x++, s++, d++) out[d] = (pixels[s]! - pixels[s - stride]!) & 0xff;
  }
  return out;
}

export interface EncodedPage {
  data: Uint8Array;
  predictor: boolean;
}

/**
 * Compress one page's picture, losslessly, choosing among a few zlib
 * settings by what the page holds; every choice depends on the pixels alone,
 * so the same page always gets the same bytes.
 *
 * A quick pass at level 1 tells the two kinds of page apart. A page that
 * compresses that way to at most PHOTO_PROBE_BYTES, or to at most an eighth
 * of its pixel bytes (text, line art, forms, scanned text: nearly every page
 * of a document), is compressed at level 6, which costs tens of
 * milliseconds there, and, when that is still over
 * PREDICTOR_TRY_BYTES, again with the PNG Up predictor, keeping the
 * smaller. A larger one is photographic (a scan, a picture), where level 6
 * costs seconds a page for a few per cent: it keeps the smallest of the
 * level 1 pass, level 1 with the Up predictor, and run-length coding with
 * the Up predictor (Z_RLE), which suits continuous tone best of the three.
 */
export function encodePage(pixels: Buffer, width: number, height: number, gray: boolean): EncodedPage {
  const smaller = (a: EncodedPage, b: EncodedPage) => (b.data.byteLength < a.data.byteLength ? b : a);
  const stride = width * (gray ? 1 : 3);
  const probe = deflateSync(pixels, { level: 1 });
  if (probe.byteLength <= Math.max(PHOTO_PROBE_BYTES, pixels.byteLength / 8)) {
    const plain: EncodedPage = { data: deflateSync(pixels, { level: 6 }), predictor: false };
    if (plain.data.byteLength <= PREDICTOR_TRY_BYTES) return plain;
    return smaller(plain, { data: deflateSync(upFilter(pixels, stride, height), { level: 6 }), predictor: true });
  }
  const filtered = upFilter(pixels, stride, height);
  let best: EncodedPage = { data: probe, predictor: false };
  best = smaller(best, { data: deflateSync(filtered, { level: 1 }), predictor: true });
  best = smaller(best, { data: deflateSync(filtered, { level: 6, strategy: zlibConstants.Z_RLE }), predictor: true });
  return best;
}

/**
 * Release PDFium resources. After PDFium has aborted its module is not
 * usable and these calls throw too: the error that matters is the one
 * already on its way, and the process ends with the job.
 */
function quietly(release: () => void): void {
  try {
    release();
  } catch {
    // see above
  }
}

/** Copy `bytes` into PDFium's memory; 0 when it has no room. */
function copyIn(pdfium: Pdfium, bytes: Uint8Array): number {
  const pointer = pdfium._malloc(Math.max(1, bytes.byteLength));
  if (pointer) pdfium.heap().set(bytes, pointer);
  return pointer;
}

/**
 * Flatten one upload. Never throws for a property of the PDF: a refusal is
 * an outcome with its key. Throws for a fault of the worker itself (a
 * WebAssembly that is not the pinned build, a PDFium that will not start).
 */
export async function flattenPdf(bytes: Uint8Array, options: FlattenOptions): Promise<FlattenOutcome> {
  const pdfium = await loadPdfium(options.wasm, options.memoryCapBytes);
  // The faces of the standard fonts, measured before anything of the upload is loaded.
  const faces = standardFaces(pdfium);
  pdfium.resetGrowthRefusals();
  try {
    return await flattenWith(pdfium, faces, bytes, options);
  } catch (err) {
    if (err instanceof Refusal) return err.outcome;
    // Past the memory cap, PDFium either fails a call (handled where it is
    // made) or aborts, which leaves the module unusable: either is the
    // memory limit. Any other abort is PDFium giving up on the file.
    if (pdfium.growthRefusals() > 0) return { ok: false, key: 'pdf_too_complex', limit: 'memory' };
    if (err instanceof WebAssembly.RuntimeError) return { ok: false, key: 'unreadable_pdf' };
    throw err;
  }
}

async function flattenWith(
  pdfium: Pdfium,
  faces: ReturnType<typeof standardFaces>,
  bytes: Uint8Array,
  options: FlattenOptions,
): Promise<FlattenOutcome> {
  const p = pdfium;
  const overCap = () => p.growthRefusals() > 0;
  const tooComplex = (limit: FlattenLimit) => refuse('pdf_too_complex', { limit });

  // PDFium reads the file from this memory for as long as the document is open.
  const input = copyIn(p, bytes);
  if (!input) return tooComplex('memory');
  const doc = p._FPDF_LoadMemDocument64(input, bytes.byteLength, 0);
  if (!doc) {
    if (overCap()) return tooComplex('memory');
    // A user password: the parent's qpdf says so (password_protected).
    return refuse(p._FPDF_GetLastError() === FPDF_ERR_PASSWORD ? 'encrypted' : 'unreadable_pdf');
  }
  let formInfo = 0;
  let form = 0;
  try {
    // Owner-password files open without a password, but the original is
    // stored decrypted (qpdf, in the parent) and flattened from that.
    if (p._FPDF_GetSecurityHandlerRevision(doc) !== -1) return refuse('encrypted');
    const pageCount = p._FPDF_GetPageCount(doc);
    if (pageCount < 1) return refuse(overCap() ? 'pdf_too_complex' : 'no_pages', overCap() ? { limit: 'memory' } : {});
    if (pageCount > options.maxPages) return tooComplex('pages');
    const formType = p._FPDF_GetFormType(doc);
    if (formType === FORMTYPE_XFA_FULL || formType === FORMTYPE_XFA_FOREGROUND) return refuse('xfa_form');

    formInfo = p._malloc(FORM_FILL_INFO_BYTES);
    if (!formInfo) return tooComplex('memory');
    p.heap().fill(0, formInfo, formInfo + FORM_FILL_INFO_BYTES);
    new DataView(p.heap().buffer).setInt32(formInfo, 1, true);
    form = p._FPDFDOC_InitFormFillEnvironment(doc, formInfo);
    if (form) p._FPDF_SetFormFieldHighlightAlpha(form, 0);
    if (overCap()) return tooComplex('memory');

    const fonts = new FontCheck(p, faces, FONT_WALK_MAX_OBJECTS);
    const maxImageBytes = options.maxImageBytes(pageCount);
    const pages: FlattenedPage[] = [];
    const stats: FlattenPageStats[] = [];
    let imageBytes = 0;
    for (let index = 0; index < pageCount; index++) {
      const page = p._FPDF_LoadPage(doc, index);
      if (!page) return overCap() ? tooComplex('memory') : refuse('unreadable_pdf');
      let bitmap = 0;
      const started = performance.now();
      let drawn: { gray: boolean; pixels: Buffer; widthPt: number; heightPt: number; raster: { dpi: number; width: number; height: number } };
      try {
        if (form) p._FORM_OnAfterLoadPage(page, form);
        const widthPt = p._FPDF_GetPageWidthF(page);
        const heightPt = p._FPDF_GetPageHeightF(page);
        if (!Number.isFinite(widthPt) || !Number.isFinite(heightPt)) return refuse('unreadable_pdf');
        // A page side past what viewers draw (a 50,000-point strip became a
        // picture PDFium will not draw at all) or under 3 points.
        const tolerance = 0.001;
        if (
          widthPt < MIN_PAGE_POINTS - tolerance || heightPt < MIN_PAGE_POINTS - tolerance ||
          widthPt > MAX_PAGE_POINTS + tolerance || heightPt > MAX_PAGE_POINTS + tolerance
        ) {
          return refuse('page_size');
        }
        const raster = pageRaster(widthPt, heightPt);
        if (!raster) return refuse('page_size');
        try {
          fonts.checkPage(page);
        } catch (err) {
          if (err instanceof UnembeddedFontError) return refuse('unembedded_font', { font: err.fontName });
          if (err instanceof FontWalkLimitError) return tooComplex('objects');
          throw err;
        }
        if (overCap()) return tooComplex('memory');
        bitmap = p._FPDFBitmap_CreateEx(raster.width, raster.height, FPDFBitmap_BGRx, 0, raster.width * 4);
        if (!bitmap) return tooComplex('memory');
        p._FPDFBitmap_FillRect(bitmap, 0, 0, raster.width, raster.height, 0xffffffff);
        p._FPDF_RenderPageBitmap(bitmap, page, 0, 0, raster.width, raster.height, 0, FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER);
        if (form) p._FPDF_FFLDraw(form, bitmap, page, 0, 0, raster.width, raster.height, 0, FPDF_REVERSE_BYTE_ORDER);
        // A refused growth while drawing may have cost the page an image or
        // a glyph without any call failing: the picture is not to be trusted.
        if (overCap()) return tooComplex('memory');
        if (p._FPDFBitmap_GetStride(bitmap) !== raster.width * 4) throw new Error('PDFium bitmap has an unexpected stride');
        const buffer = p._FPDFBitmap_GetBuffer(bitmap);
        const packed = packPixels(p.heap().subarray(buffer, buffer + raster.width * raster.height * 4), raster.width, raster.height);
        drawn = { ...packed, widthPt, heightPt, raster };
      } finally {
        quietly(() => {
          if (bitmap) p._FPDFBitmap_Destroy(bitmap);
          if (form) p._FORM_OnBeforeClosePage(page, form);
          p._FPDF_ClosePage(page);
        });
      }
      const rendered = performance.now();
      const { data, predictor } = encodePage(drawn.pixels, drawn.raster.width, drawn.raster.height, drawn.gray);
      imageBytes += data.byteLength;
      if (imageBytes > maxImageBytes) return tooComplex('bytes');
      pages.push({
        widthPt: pdfiumExactPoints(drawn.widthPt, drawn.raster.width),
        heightPt: pdfiumExactPoints(drawn.heightPt, drawn.raster.height),
        width: drawn.raster.width,
        height: drawn.raster.height,
        gray: drawn.gray,
        predictor,
        data,
      });
      stats.push({
        widthPt: drawn.widthPt,
        heightPt: drawn.heightPt,
        width: drawn.raster.width,
        height: drawn.raster.height,
        dpi: drawn.raster.dpi,
        gray: drawn.gray,
        predictor,
        bytes: data.byteLength,
        renderMs: rendered - started,
        encodeMs: performance.now() - rendered,
      });
    }

    // Fonts PDFium's API does not reach (pattern cells, soft-mask groups,
    // Type3 glyphs, composite fonts by their dictionaries), and /UserUnit
    // (document-scan.ts).
    try {
      const scan = await scanDocument(bytes, { invisibleOnly: fonts.invisibleOnly() });
      if (scan.unembeddedFont !== undefined) return refuse('unembedded_font', { font: scan.unembeddedFont });
      if (scan.userUnit) return refuse('page_size');
    } catch (err) {
      if (err instanceof DocumentScanError) return refuse('unreadable_pdf');
      if (err instanceof DocumentScanLimitError) return tooComplex('objects');
      throw err;
    }
    return { ok: true, bytes: writeFlattenedCopy(pages), pageCount, imageBytes, pages: stats };
  } finally {
    quietly(() => {
      if (form) p._FPDFDOC_ExitFormFillEnvironment(form);
      p._FPDF_CloseDocument(doc);
      if (formInfo) p._free(formInfo);
      p._free(input);
    });
  }
}
