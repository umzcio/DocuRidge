/**
 * Validate a recipient-supplied signature/initials image before it is ever
 * persisted or embedded into a sealed PDF. Previously the schema accepted any
 * string for `signatureImagePngBase64` / `initialsImagePngBase64`, and a
 * failure to embed at seal time was swallowed with a warn-level log — the
 * result was a COMPLETED, sealed envelope with a blank signature box. This
 * module rejects malformed, oversized, or non-PNG payloads at the boundary
 * with a signer-facing message.
 *
 * The encoded size cap alone does not bound decode cost: pdf-lib decodes a
 * PNG into buffers sized from the IHDR width x height (roughly 8 bytes per
 * declared pixel held at once), so a sub-kilobyte file declaring 20000x20000
 * costs gigabytes at seal time. The declared dimensions (PNG IHDR, JPEG SOF)
 * are therefore bounded here too, and a PNG's image data must inflate to no
 * more than its declared size.
 *
 * Leaf module: reads its caps from `process.env` directly (same reasoning
 * as `src/lib/mail/allowlist.ts`) rather than importing `src/lib/env.ts`, so
 * it stays usable in tests that don't have a fully-validated app env.
 */

import { createHash } from 'node:crypto';
import { PdfComplexityError } from '../pdf/seal-limits';
import { readPngScanlines } from './png-scanlines';
import { imageFormatOf, readImageValue } from './stored-image';

export type SignatureImageRejection =
  | 'not_base64'
  | 'not_png'
  | 'too_large'
  | 'empty'
  | 'format_not_allowed'
  | 'dimensions_too_large'
  | 'unreadable';

export interface SignatureImageCheck {
  ok: boolean;
  reason?: SignatureImageRejection;
  /** Signer-facing message. */
  message?: string;
  /** Decoded byte length, when it decoded at all. */
  byteLength?: number;
}

const DEFAULT_MAX_SIGNATURE_IMAGE_BYTES = 2097152;
/** Longest side, in pixels, of any image embedded into a sealed PDF. */
export const DEFAULT_MAX_IMAGE_DIMENSION = 4096;
/** Width x height ceiling (8 MP, about 70 MB of transient pdf-lib decode buffers). */
export const DEFAULT_MAX_IMAGE_PIXELS = 8388608;

/**
 * Default ceiling on width x height summed over the distinct images one seal
 * embeds: 112 megapixels, derived from the product's own caps.
 *
 *   an envelope has at most 100 recipients (ENVELOPE_MAX_RECIPIENTS);
 *   a signer's images are kept within their kinds' boxes (image-sizes.ts):
 *     a signature   768 x 256 = 0.197 MP
 *     initials      512 x 256 = 0.131 MP
 *     a drawing     768 x 432 = 0.332 MP
 *   so a signer with a signature, initials and two drawings stores at most
 *   0.197 + 0.131 + 2 x 0.332 = 0.992 MP, and 100 of them 99.2 MP;
 *   which leaves 12.8 MP for the sender's stamps (one at the 8 MP cap for
 *   one image, and several of ordinary size).
 *
 * Measured at that size (100 signers' 400 images, 105.7 MP of pen strokes):
 * 16 s of the seal job's 60 s, most of it deflating the images into the PDF,
 * and under 100 MB held for them at any moment, since each image is written
 * into the document as it is checked (png-decode-check.ts). The cost follows
 * the pixels, so what is kept per image is bounded where images are accepted.
 *
 * It was 64 MP, then 32 MP: with a phone's signature at 0.83 MP and a
 * drawing at 1.29 MP (before the boxes), about 25 signers with one drawing
 * each filled 32 MP, and the signers after them were refused.
 */
export const DEFAULT_SEAL_MAX_IMAGE_PIXELS = 112_000_000;

/**
 * Default ceiling on the stored (base64) size of every image one envelope
 * holds for its seal, duplicates included (32 MiB). The pixel budget counts
 * each distinct image once and never counts bytes, but every stored copy is
 * loaded, cloned and sent to the PDF worker whenever the envelope is read in
 * full, so the bytes need a ceiling of their own. Drawn signatures and
 * initials are tens of KB each: fifty recipients with a signature, initials
 * and two drawings apiece stay near a third of this. It also admits eleven
 * images at the per-image cap (MAX_SIGNATURE_IMAGE_BYTES, 2 MiB decoded), more
 * than the pixel budget's eight maximum-size images.
 */
export const DEFAULT_SEAL_MAX_IMAGE_BYTES = 33554432;

function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** The largest file one image may be (MAX_SIGNATURE_IMAGE_BYTES). */
export function maxImageBytes(): number {
  return getMaxBytes();
}

function getMaxBytes(): number {
  return positiveIntFromEnv('MAX_SIGNATURE_IMAGE_BYTES', DEFAULT_MAX_SIGNATURE_IMAGE_BYTES);
}

export interface ImageDimensionLimits {
  maxDimension: number;
  maxPixels: number;
}

export function getImageDimensionLimits(): ImageDimensionLimits {
  return {
    maxDimension: positiveIntFromEnv('MAX_IMAGE_DIMENSION', DEFAULT_MAX_IMAGE_DIMENSION),
    maxPixels: positiveIntFromEnv('MAX_IMAGE_PIXELS', DEFAULT_MAX_IMAGE_PIXELS),
  };
}

const EMPTY_RESULT: SignatureImageCheck = {
  ok: false,
  reason: 'empty',
  message: 'No signature image was provided. Try drawing or typing your signature again.',
};

const NOT_BASE64_RESULT: SignatureImageCheck = {
  ok: false,
  reason: 'not_base64',
  message: 'That signature image could not be read. Try drawing or typing your signature again.',
};

const NOT_PNG_RESULT: SignatureImageCheck = {
  ok: false,
  reason: 'not_png',
  message: 'That signature image could not be read. Try drawing or typing your signature again.',
};

const FORMAT_NOT_ALLOWED_MESSAGE =
  'That image could not be read, or is not in a supported format.';

const UNREADABLE_MESSAGE = 'That image could not be read. Try drawing or uploading it again.';

/** The verdict on an image whose data does not decode, when something other than `checkEmbeddableImage` found that out. */
export const IMAGE_UNREADABLE_CHECK: SignatureImageCheck = { ok: false, reason: 'unreadable', message: UNREADABLE_MESSAGE };

export type EmbeddableImageFormat = 'png' | 'jpeg';

/** Detect the embeddable format from decoded bytes, if any. */
const detectEmbeddableFormat: (decoded: Buffer) => EmbeddableImageFormat | undefined = imageFormatOf;

export type ImageInspection =
  | { ok: true; format: EmbeddableImageFormat; width: number; height: number }
  | { ok: false; reason: 'format_not_allowed' | 'dimensions_too_large' | 'unreadable'; detail: string };

function dimensionVerdict(
  format: EmbeddableImageFormat,
  width: number,
  height: number,
  limits: ImageDimensionLimits,
): ImageInspection | undefined {
  if (width === 0 || height === 0) {
    return { ok: false, reason: 'unreadable', detail: `${format} declares a zero dimension` };
  }
  if (width > limits.maxDimension || height > limits.maxDimension || width * height > limits.maxPixels) {
    return {
      ok: false,
      reason: 'dimensions_too_large',
      detail: `${format} declares ${width}x${height}; limit ${limits.maxDimension}px per side, ${limits.maxPixels} pixels`,
    };
  }
  return undefined;
}

const PNG_CHANNELS: Record<number, { channels: number; depths: number[] }> = {
  0: { channels: 1, depths: [1, 2, 4, 8, 16] },
  2: { channels: 3, depths: [8, 16] },
  3: { channels: 1, depths: [1, 2, 4, 8] },
  4: { channels: 2, depths: [8, 16] },
  6: { channels: 4, depths: [8, 16] },
};

// APNG frames carry their own width/height (fcTL), which the decoder trusts
// without checking against IHDR, and pdf-lib decodes every frame before
// refusing animation. IHDR (exactly one, first) and these are the only
// chunks UPNG.decode reads size or layout from; the rest are metadata tables.
const ANIMATION_CHUNKS = new Set(['acTL', 'fcTL', 'fdAT']);

type PngLayout =
  | { ok: true; width: number; height: number; idat: Buffer[]; maxRaw: number }
  | Extract<ImageInspection, { ok: false }>;

/**
 * Everything about a PNG that can be read without decompressing it: the
 * IHDR's declared size and layout, the chunk structure, and where the image
 * data is. Linear in the file's own (encoded) size.
 */
function pngLayout(buf: Buffer, limits: ImageDimensionLimits): PngLayout {
  const unreadable = (detail: string): PngLayout => ({ ok: false, reason: 'unreadable', detail });
  if (buf.length < 8 + 25 || buf.readUInt32BE(8) !== 13 || buf.toString('latin1', 12, 16) !== 'IHDR') {
    return unreadable('png has no IHDR chunk');
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24]!;
  const colorType = buf[25]!;
  const interlace = buf[28]!;
  const verdict = dimensionVerdict('png', width, height, limits);
  if (verdict && !verdict.ok) return verdict;
  const layout = PNG_CHANNELS[colorType];
  if (!layout || !layout.depths.includes(bitDepth) || buf[26] !== 0 || buf[27] !== 0 || interlace > 1) {
    return unreadable('png IHDR has an invalid colour type, depth, or method');
  }

  const idat: Buffer[] = [];
  let offset = 8;
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('latin1', offset + 4, offset + 8);
    const dataEnd = offset + 8 + length;
    if (dataEnd + 4 > buf.length) return unreadable(`png chunk ${type} overruns the file`);
    if (ANIMATION_CHUNKS.has(type)) return unreadable('animated png is not supported');
    // pdf-lib's decoder (UPNG) re-reads every IHDR it meets before IEND, so
    // a later one would replace the width, height and layout checked above.
    if (type === 'IHDR' && offset !== 8) return unreadable('png has more than one IHDR chunk');
    if (type === 'IDAT') idat.push(buf.subarray(offset + 8, dataEnd));
    if (type === 'IEND') break;
    offset = dataEnd + 4;
  }
  if (idat.length === 0) return unreadable('png has no image data');

  const rowBytes = Math.ceil((width * layout.channels * bitDepth) / 8);
  const maxRaw = interlace === 1 ? 2 * (rowBytes + 2) * height + 64 : (rowBytes + 1) * height;
  return { ok: true, width, height, idat, maxRaw };
}

function inspectPng(buf: Buffer, limits: ImageDimensionLimits): ImageInspection {
  const layout = pngLayout(buf, limits);
  if (!layout.ok) return layout;
  // The strict reading (png-scanlines.ts): a whole, valid PNG of exactly the
  // declared image, inflated with a hard ceiling at the declared raw size and
  // unfiltered. This is the costly part (tens of MiB and hundreds of
  // milliseconds for an image at the pixel cap): never on a request's own
  // thread for input a caller chose the amount of; see
  // `inspectEmbeddableImageHeader`.
  const read = readPngScanlines(buf);
  if (!read.ok) return { ok: false, reason: 'unreadable', detail: read.detail };
  return { ok: true, format: 'png', width: layout.width, height: layout.height };
}

/** Start-of-frame markers that carry dimensions (SOF0-15 minus DHT, JPG, DAC). */
function isJpegSof(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function inspectJpeg(buf: Buffer, limits: ImageDimensionLimits): ImageInspection {
  const unreadable = (detail: string): ImageInspection => ({ ok: false, reason: 'unreadable', detail });
  let offset = 2;
  while (offset + 2 <= buf.length) {
    if (buf[offset] !== 0xff) return unreadable('jpeg segment does not start with a marker');
    const marker = buf[offset + 1]!;
    if (marker === 0xff) { offset += 1; continue; }
    offset += 2;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > buf.length) break;
    const length = buf.readUInt16BE(offset);
    if (length < 2 || offset + length > buf.length) return unreadable('jpeg segment overruns the file');
    if (isJpegSof(marker)) {
      if (length < 8) return unreadable('jpeg frame header is truncated');
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      return dimensionVerdict('jpeg', width, height, limits) ?? { ok: true, format: 'jpeg', width, height };
    }
    offset += length;
  }
  return unreadable('jpeg has no frame header before its image data');
}

/**
 * Identify an embeddable image from its bytes and bound its declared size.
 * Runs at submission (via `checkEmbeddableImage`) and again in the sealer
 * just before `embedPng`/`embedJpg`, for values stored before these checks
 * existed or arriving by another path.
 */
export function inspectEmbeddableImageBytes(
  bytes: Uint8Array,
  limits: ImageDimensionLimits = getImageDimensionLimits(),
): ImageInspection {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const format = detectEmbeddableFormat(buf);
  if (format === 'png') return inspectPng(buf, limits);
  if (format === 'jpeg') return inspectJpeg(buf, limits);
  return { ok: false, reason: 'format_not_allowed', detail: 'not a png or jpeg' };
}

/**
 * `inspectEmbeddableImageBytes` without decompressing anything: the format,
 * the declared dimensions against the limits, and the file's structure. It
 * costs time in proportion to the encoded bytes only, so it is what bounds a
 * set of images (their count, bytes and declared pixels) before any of them
 * is decoded. It does not show that a PNG's image data is sound or stays
 * within its declared size: the full inspection does, in the PDF worker
 * (`inspectImages` job) or at the seal.
 */
export function inspectEmbeddableImageHeader(
  bytes: Uint8Array,
  limits: ImageDimensionLimits = getImageDimensionLimits(),
): ImageInspection {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const format = detectEmbeddableFormat(buf);
  if (format === 'png') {
    const layout = pngLayout(buf, limits);
    return layout.ok ? { ok: true, format: 'png', width: layout.width, height: layout.height } : layout;
  }
  if (format === 'jpeg') return inspectJpeg(buf, limits);
  return { ok: false, reason: 'format_not_allowed', detail: 'not a png or jpeg' };
}

/**
 * Validate an image value (any form `readImageValue` reads).
 * `allowed` is the set of formats the PDF sealer can actually embed — pdf-lib
 * has `embedPng` and `embedJpg` and nothing else, so anything outside this set
 * would seal as a blank box.
 */
export function checkEmbeddableImage(
  base64: string,
  allowed: readonly EmbeddableImageFormat[],
): SignatureImageCheck & { format?: EmbeddableImageFormat } {
  const { bytes: _bytes, base64: _base64, width: _width, height: _height, ...check } = checkImage(
    base64,
    allowed,
    inspectEmbeddableImageBytes,
  );
  return check;
}

export type EmbeddableImageHeaderCheck = SignatureImageCheck & {
  format?: EmbeddableImageFormat;
  /** The decoded file, its base64 in normal form (stored-image.ts), and the size it declares, when `ok`. */
  bytes?: Buffer;
  base64?: string;
  width?: number;
  height?: number;
};

/**
 * `checkEmbeddableImage` up to, but not including, decompressing the image
 * data (`inspectEmbeddableImageHeader`), returning the decoded file and its
 * declared size for the caller's budgets. An image that passes still needs
 * the full inspection before it is stored.
 */
export function checkEmbeddableImageHeader(
  base64: string,
  allowed: readonly EmbeddableImageFormat[],
): EmbeddableImageHeaderCheck {
  return checkImage(base64, allowed, inspectEmbeddableImageHeader);
}

/**
 * The longest string an image under the size cap can arrive as: its base64,
 * plus one character in sixteen of white space. That is twice what MIME line
 * wrapping adds (a CRLF every 76 characters); nothing DocuRidge's own pages
 * send has any.
 */
export function maxImageBase64Length(maxBytes: number = getMaxBytes()): number {
  const encoded = Math.ceil(maxBytes / 3) * 4;
  return encoded + Math.ceil(encoded / 16);
}

function tooLarge(maxBytes: number, byteLength: number): SignatureImageCheck {
  const maxMb = (maxBytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '');
  return {
    ok: false,
    reason: 'too_large',
    message: `That signature image is too large (limit ${maxMb} MB). Try drawing it again.`,
    byteLength,
  };
}

function checkImage(
  value: string,
  allowed: readonly EmbeddableImageFormat[],
  inspect: (bytes: Uint8Array) => ImageInspection,
): EmbeddableImageHeaderCheck {
  // The one reader of an image value (stored-image.ts). It refuses a value
  // longer than any file under the size cap encodes to, line breaks
  // included, by its length as it arrived, before anything walks it:
  // stripping white space first walked a string of any size (a 32 MB string
  // of base64 and spaces held the event loop for a quarter of a second, and
  // was then accepted).
  const maxBytes = getMaxBytes();
  const read = readImageValue(value, maxImageBase64Length(maxBytes));
  if (!read.ok) {
    if (read.reason === 'too_long') return tooLarge(maxBytes, Math.floor((value.length / 4) * 3));
    return read.reason === 'empty' ? EMPTY_RESULT : NOT_BASE64_RESULT;
  }
  const decoded = read.bytes;
  if (decoded.length > maxBytes) return tooLarge(maxBytes, decoded.length);

  const format = read.format;
  if (!format || !allowed.includes(format)) {
    return {
      ok: false,
      reason: 'format_not_allowed',
      message: FORMAT_NOT_ALLOWED_MESSAGE,
      byteLength: decoded.length,
    };
  }

  const inspection = inspect(decoded);
  if (!inspection.ok) {
    if (inspection.reason === 'dimensions_too_large') {
      const { maxDimension, maxPixels } = getImageDimensionLimits();
      const megapixels = (maxPixels / 1_000_000).toFixed(1).replace(/\.0$/, '');
      return {
        ok: false,
        reason: 'dimensions_too_large',
        message: `That image is too large (limit ${maxDimension} pixels per side, ${megapixels} megapixels). Try drawing or uploading it again.`,
        byteLength: decoded.length,
      };
    }
    return { ok: false, reason: 'unreadable', message: UNREADABLE_MESSAGE, byteLength: decoded.length };
  }

  return {
    ok: true,
    byteLength: decoded.length,
    format,
    bytes: decoded,
    base64: read.base64,
    width: inspection.width,
    height: inspection.height,
  };
}

/**
 * Decode a stored base64 image for the sealer, re-checking format and declared
 * dimensions before pdf-lib decodes it. Throws so callers' existing
 * embed-failure handling skips the image instead of exhausting memory.
 */
export function decodeStoredImageForEmbedding(
  base64: string,
  allowed: readonly EmbeddableImageFormat[],
): { bytes: Buffer; format: EmbeddableImageFormat; width: number; height: number } {
  const read = readImageValue(base64);
  if (!read.ok) throw new Error('refusing to embed image: the stored value is not base64');
  const bytes = read.bytes;
  const inspection = inspectEmbeddableImageBytes(bytes);
  if (!inspection.ok) throw new Error(`refusing to embed image: ${inspection.detail}`);
  if (!allowed.includes(inspection.format)) {
    throw new Error(`refusing to embed image: ${inspection.format} is not allowed for this field`);
  }
  return { bytes, format: inspection.format, width: inspection.width, height: inspection.height };
}

/** The slice of pdf-lib's PDFDocument the sealer's image embedding uses. */
interface ImageEmbeddingDoc<I extends { width: number; height: number }> {
  embedPng(bytes: Uint8Array): Promise<I>;
  embedJpg(bytes: Uint8Array): Promise<I>;
}

/**
 * Re-check a stored image, embed it, and confirm pdf-lib decoded it at the
 * dimensions that were checked. A mismatch means the inspection and the
 * decoder disagree about the file (as a second IHDR once made them), so the
 * image is refused rather than drawn.
 */
export async function embedStoredImage<I extends { width: number; height: number }>(
  doc: ImageEmbeddingDoc<I>,
  base64: string,
  allowed: readonly EmbeddableImageFormat[],
): Promise<I> {
  const checked = decodeStoredImageForEmbedding(base64, allowed);
  // A copy that is the whole of its buffer: pdf-lib's JPEG embedder reads
  // `bytes.buffer` from its start, and a small Buffer is a view into a pool
  // shared with other Buffers, so a JPEG under 4 KB was read as whatever the
  // pool held and refused.
  const own = new Uint8Array(checked.bytes);
  const img = checked.format === 'jpeg' ? await doc.embedJpg(own) : await doc.embedPng(own);
  if (img.width !== checked.width || img.height !== checked.height) {
    throw new Error(
      `refusing to embed image: decoded as ${img.width}x${img.height}, checked as ${checked.width}x${checked.height}`,
    );
  }
  return img;
}

/**
 * Validate a bare base64 PNG payload (no data: prefix — strip it first).
 */
export function checkSignatureImage(base64: string): SignatureImageCheck {
  const result = checkEmbeddableImage(base64, ['png']);
  if (!result.ok && result.reason === 'format_not_allowed') {
    return { ...NOT_PNG_RESULT, byteLength: result.byteLength };
  }
  const { format: _format, ...rest } = result;
  return rest;
}

/**
 * The text a signer is shown for a signature or initials image that failed
 * a check, as `checkSignatureImage` words it: an image in another format
 * reads as one that could not be read.
 */
export function signatureImageMessage(check: SignatureImageCheck): string {
  if (check.reason === 'format_not_allowed') return NOT_PNG_RESULT.message!;
  return check.message ?? 'Invalid signature image.';
}

/**
 * What a signer is told when the envelope cannot take the images of their
 * submission: with what it already stores they would be over the seal's
 * image budgets. Nothing the signer does to their own images changes what
 * the others stored (a typed signature is an image too), so the text says
 * what does work: leaving optional drawings out, or the sender.
 */
export const SIGNING_IMAGES_TOO_LARGE_MESSAGE =
  'This document already holds as many signature and drawing images as it can be sealed with, so yours could not be added. Nothing was recorded. If a drawing is optional, leave it empty and submit again; otherwise ask the sender, who can send the document again with fewer drawing fields or have their administrator raise the limit.';

/** Pixel budget for the distinct images one seal decodes. */
export function getSealImagePixelLimit(): number {
  return positiveIntFromEnv('SEAL_MAX_IMAGE_PIXELS', DEFAULT_SEAL_MAX_IMAGE_PIXELS);
}

/**
 * Refuse a seal whose distinct images together declare more than `max`
 * pixels. Each distinct image is decoded once however many fields draw it
 * (`embedCachedImage`), so identical base64 strings count once. Only the
 * declared size is read (`inspectEmbeddableImageHeader`): this also runs in
 * the app process when an envelope is sent and when a signer submits, where
 * decompressing every image would hold the event loop. Images whose format
 * or header cannot be read are skipped here: embedding refuses them, per
 * field, the way it always has. One with a sound header and unsound image
 * data counts, though it will not be embedded.
 */
export function assertSealImagePixels(images: Iterable<string>, max: number = getSealImagePixelLimit()): void {
  if (sealImageDeclaredPixels(images, max) > max) {
    throw new PdfComplexityError('seal_image_pixels', `The envelope's images together declare more than ${max} pixels`);
  }
}

/**
 * The pixels the distinct images of `images` declare together, counted as
 * `assertSealImagePixels` counts them; it stops counting once past `stopAt`.
 * The seal's build sizes its reservation of memory for the sealed file with
 * it (pdf/seal.ts), before it reads any document.
 */
export function sealImageDeclaredPixels(images: Iterable<string>, stopAt: number = Infinity): number {
  const seen = new Set<string>();
  let pixels = 0;
  for (const base64 of images) {
    if (!base64) continue;
    const key = createHash('sha256').update(base64).digest('hex');
    if (seen.has(key)) continue;
    seen.add(key);
    const read = readImageValue(base64);
    if (!read.ok) continue;
    const inspection = inspectEmbeddableImageHeader(read.bytes);
    if (!inspection.ok) continue;
    pixels += inspection.width * inspection.height;
    if (pixels > stopAt) return pixels;
  }
  return pixels;
}

/** Stored-byte budget for every image one envelope holds for its seal. */
export function getSealImageByteLimit(): number {
  return positiveIntFromEnv('SEAL_MAX_IMAGE_BYTES', DEFAULT_SEAL_MAX_IMAGE_BYTES);
}

/**
 * Refuse a seal whose images are together stored in more than `max` base64
 * characters. Unlike the pixel budget this counts every copy, duplicates and
 * unreadable images included: each one is stored, loaded and copied.
 */
export function assertSealImageBytes(images: Iterable<string>, max: number = getSealImageByteLimit()): void {
  let bytes = 0;
  for (const base64 of images) {
    if (!base64) continue;
    bytes += base64.length;
    if (bytes > max) {
      throw new PdfComplexityError('seal_image_bytes', `The envelope's images together take more than ${max} bytes`);
    }
  }
}

/**
 * Both image budgets over one image set: the stored bytes first (cheap, and
 * it bounds what the pixel check then hashes and inspects), then the declared
 * pixels of the distinct images.
 */
export function assertSealImageBudget(images: Iterable<string>): void {
  const all = [...images];
  assertSealImageBytes(all);
  assertSealImagePixels(all);
}

/**
 * Every base64 image a seal of these rows may embed: each recipient's
 * signature rows, DRAWING field values and STAMP images. The one definition
 * of the set `assertSealImageBudget` budgets, shared by the seal render and
 * by the checks that refuse an envelope earlier (send, signing).
 */
export function* sealImageSet(
  recipients: ReadonlyArray<{ signatures: ReadonlyArray<{ imagePngBase64: string | null }> }>,
  fields: ReadonlyArray<{ type: string; value: string | null; meta?: unknown }>,
): Iterable<string> {
  for (const r of recipients) for (const s of r.signatures) if (s.imagePngBase64) yield s.imagePngBase64;
  for (const f of fields) {
    if (f.type === 'DRAWING' && f.value) {
      // As stored: whoever takes it apart does so with `readImageValue`.
      yield f.value;
    } else if (f.type === 'STAMP' && f.meta && typeof f.meta === 'object') {
      const b64 = (f.meta as { stampImageBase64?: unknown }).stampImageBase64;
      if (typeof b64 === 'string' && b64) yield b64;
    }
  }
}

/**
 * `sealImageSet` with the formats each image may be where it is used: a
 * signature, initials or drawing is drawn only as a PNG, a stamp as a PNG or
 * a JPEG.
 */
export function* sealImageUses(
  recipients: ReadonlyArray<{ signatures: ReadonlyArray<{ imagePngBase64: string | null }> }>,
  fields: ReadonlyArray<{ type: string; value: string | null; meta?: unknown }>,
): Iterable<{ base64: string; formats: readonly EmbeddableImageFormat[] }> {
  const signatures = sealImageSet(recipients, []);
  for (const base64 of signatures) yield { base64, formats: ['png'] };
  for (const f of fields) {
    for (const base64 of sealImageSet([], [f])) yield { base64, formats: f.type === 'STAMP' ? ['png', 'jpeg'] : ['png'] };
  }
}
