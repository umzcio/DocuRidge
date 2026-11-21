/**
 * Checking the STAMP images a builder Save/Send carries, without letting the
 * request choose how much work that is.
 *
 * Each field brings its own copy of its image, and a PNG a few tens of KB
 * long can declare, and decompress to, tens of MiB. Checked one by one as
 * the fields were parsed, a request of several hundred such fields held the
 * app's event loop for half a minute. So the set is bounded first, from
 * cheap facts, in this order:
 *
 *   1. the stored size of every copy together (SEAL_MAX_IMAGE_BYTES, the
 *      budget sending and sealing hold the envelope to), before anything is
 *      decoded;
 *   2. identical images are checked once;
 *   3. each distinct image's format, declared dimensions and structure, read
 *      from its header without decompressing it, and the declared pixels of
 *      all of them together (SEAL_MAX_IMAGE_PIXELS, likewise the seal's);
 *
 * and only then is each distinct PNG decompressed, in the PDF worker (one
 * `inspectImages` job, a worker slot like any other), never in this process.
 * The caller has already capped the number of fields.
 *
 * Parent-side; the worker child runs the job's handler (pdf-worker/jobs.ts).
 */

import { PdfWorkerError, runPdfJob } from '../pdf-worker/runner';
import {
  checkEmbeddableImageHeader,
  getSealImageByteLimit,
  getSealImagePixelLimit,
} from '../signing/signature-image';

export const STAMP_UNREADABLE_MESSAGE = 'Stamp image could not be read, or does not match its declared file type.';
export const STAMPS_TOO_LARGE_MESSAGE =
  'The stamp images on this envelope are too large to seal together. Use fewer or smaller stamp images.';

export type StampCheck =
  | { ok: true }
  /** `field`: the index of the first field carrying the image at fault, when it is one image's. */
  | { ok: false; reason: 'unreadable'; field: number | null; message: string }
  | { ok: false; reason: 'too_large'; message: string }
  /** The worker had no slot, or cannot start: nothing was decided about the images. */
  | { ok: false; reason: 'busy' };

export interface StampField {
  stampImageBase64?: string;
  stampMimeType?: 'image/png' | 'image/jpeg';
}

const unreadable = (field: number | null): StampCheck => ({
  ok: false,
  reason: 'unreadable',
  field,
  message: STAMP_UNREADABLE_MESSAGE,
});

/** Let other requests run: the checks below are short each, but a request may carry many images. */
const giveWay = () => new Promise<void>((resolve) => setImmediate(resolve));

export async function checkStampImages(fields: ReadonlyArray<StampField>): Promise<StampCheck> {
  // 1. Every copy's stored size, before any is decoded.
  const byteLimit = getSealImageByteLimit();
  let stored = 0;
  const firstFieldOf = new Map<string, number>();
  for (let i = 0; i < fields.length; i++) {
    const base64 = fields[i]!.stampImageBase64;
    if (!base64) continue;
    stored += base64.length;
    if (stored > byteLimit) return { ok: false, reason: 'too_large', message: STAMPS_TOO_LARGE_MESSAGE };
    // 2. Identical images are one image.
    if (!firstFieldOf.has(base64)) firstFieldOf.set(base64, i);
  }
  if (firstFieldOf.size === 0) return { ok: true };

  // 3. Headers only: format, declared size, structure, and the pixels declared in all.
  const pixelLimit = getSealImagePixelLimit();
  let pixels = 0;
  const formatOf = new Map<string, 'png' | 'jpeg'>();
  const pngs: Array<{ field: number; bytes: Uint8Array }> = [];
  for (const [base64, field] of firstFieldOf) {
    if (formatOf.size > 0) await giveWay();
    const check = checkEmbeddableImageHeader(base64, ['png', 'jpeg']);
    if (!check.ok || !check.format || !check.bytes || !check.width || !check.height) return unreadable(field);
    pixels += check.width * check.height;
    if (pixels > pixelLimit) return { ok: false, reason: 'too_large', message: STAMPS_TOO_LARGE_MESSAGE };
    formatOf.set(base64, check.format);
    // A JPEG's inspection reads only its headers, so it is complete already.
    if (check.format === 'png') pngs.push({ field, bytes: check.bytes });
  }
  // The declared MIME comes from the browser's `File.type` and is not
  // trustworthy: it must name what the bytes are, so a JPEG labelled
  // image/png (or vice versa) can't reach the sealer's mime-keyed branch.
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]!;
    if (!f.stampImageBase64) continue;
    if (formatOf.get(f.stampImageBase64) !== (f.stampMimeType === 'image/jpeg' ? 'jpeg' : 'png')) return unreadable(i);
  }
  if (pngs.length === 0) return { ok: true };

  // The image data itself, decompressed in the worker. The child parses
  // untrusted files, so its answer is checked, not taken on trust.
  let results: unknown;
  try {
    const output: unknown = await runPdfJob('inspectImages', { images: pngs.map((p) => p.bytes) });
    results = (typeof output === 'object' && output !== null ? (output as { results?: unknown }) : {}).results;
  } catch (err) {
    if (err instanceof PdfWorkerError && (err.reason === 'busy' || err.reason === 'unavailable')) {
      return { ok: false, reason: 'busy' };
    }
    // Out of time or memory on these images, or a failed job: not images to store.
    return unreadable(null);
  }
  if (!Array.isArray(results) || results.length !== pngs.length) return unreadable(null);
  for (let i = 0; i < pngs.length; i++) {
    const verdict: unknown = results[i];
    if (typeof verdict !== 'object' || verdict === null || (verdict as { ok?: unknown }).ok !== true) {
      return unreadable(pngs[i]!.field);
    }
  }
  return { ok: true };
}
