/**
 * Checking a set of images one request carries (a builder Save/Send's STAMP
 * images; a signing submission's signature, initials and drawings) without
 * letting the request choose how much work that is.
 *
 * Each image arrives as its own base64 string, and a PNG a few tens of KB
 * long can declare, and decompress to, tens of MiB. Checked one by one on
 * the request's thread, a request of several hundred such images held the
 * app's event loop for half a minute. So the set is bounded first, from
 * cheap facts, in this order:
 *
 *   1. the stored size of every copy together (SEAL_MAX_IMAGE_BYTES, the
 *      budget sending and sealing hold the envelope to), before anything is
 *      read from any of them;
 *   2. identical images are checked once, told apart by a sha256 of the
 *      string, never by the string itself: V8 does not hash the content of a
 *      string longer than 16,383 characters, so long same-length strings
 *      used as Map keys all collide and every lookup compares them in full;
 *   3. each distinct image's format, declared dimensions and structure, read
 *      from its header without decompressing it, and the declared pixels of
 *      all of them together (SEAL_MAX_IMAGE_PIXELS, likewise the seal's);
 *
 * and only then is each distinct PNG decompressed, in the PDF worker (one
 * `inspectImages` job, a worker slot like any other), never in this process.
 * Between steps that touch bytes it gives way to other requests about every
 * MiB. The caller has already capped the number of images.
 *
 * Parent-side; the worker child runs the job's handler (pdf-worker/jobs.ts).
 */

import { createHash } from 'node:crypto';
import { PdfWorkerError, runPdfJob } from '../pdf-worker/runner';
import {
  IMAGE_UNREADABLE_CHECK,
  maxImageBase64Length,
  SIGNING_IMAGES_TOO_LARGE_MESSAGE,
  checkEmbeddableImageHeader,
  getSealImageByteLimit,
  getSealImagePixelLimit,
  type EmbeddableImageFormat,
  type SignatureImageCheck,
} from './signature-image';

export { SIGNING_IMAGES_TOO_LARGE_MESSAGE };

export type ImageSetCheck =
  /** `formats[i]` is what image `i` is; undefined for an empty one. */
  | { ok: true; formats: Array<EmbeddableImageFormat | undefined> }
  /**
   * `index`: the first image at fault, when it is one image's (null when the
   * worker could not say which). `check` carries the reason and the text a
   * person is shown for it.
   */
  | { ok: false; reason: 'unreadable'; index: number | null; check: SignatureImageCheck }
  /** Over the stored-bytes or declared-pixels budget. */
  | { ok: false; reason: 'too_large' }
  /** The worker had no slot, or cannot start: nothing was decided about the images. */
  | { ok: false; reason: 'busy' };

/** Bytes hashed or decoded on this thread between two turns of the event loop. */
const GIVE_WAY_BYTES = 1024 * 1024;

const giveWay = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Check `images` (bare base64, empty or undefined for none) as described
 * above. `allowed` is the formats any of them may be.
 */
export async function checkImageSet(
  images: ReadonlyArray<string | undefined>,
  allowed: readonly EmbeddableImageFormat[],
): Promise<ImageSetCheck> {
  // 1. Every copy's stored size, from the strings' lengths alone.
  const byteLimit = getSealImageByteLimit();
  const longest = maxImageBase64Length();
  let stored = 0;
  let overlong = -1;
  for (let i = 0; i < images.length; i++) {
    const base64 = images[i];
    if (!base64) continue;
    stored += base64.length;
    if (stored > byteLimit) return { ok: false, reason: 'too_large' };
    if (overlong < 0 && base64.length > longest) overlong = i;
  }
  // One string longer than any image may be is refused here, by the check
  // that words it, before the digests below walk it in one piece.
  if (overlong >= 0) {
    const { bytes: _bytes, width: _width, height: _height, format: _format, ...check } = checkEmbeddableImageHeader(
      images[overlong]!,
      allowed,
    );
    return { ok: false, reason: 'unreadable', index: overlong, check: check.ok ? IMAGE_UNREADABLE_CHECK : check };
  }

  // 2. Identical images are one image, by digest.
  const digestOf: Array<string | undefined> = new Array(images.length);
  const firstOf = new Map<string, number>();
  let sinceYield = 0;
  for (let i = 0; i < images.length; i++) {
    const base64 = images[i];
    if (!base64) continue;
    if (sinceYield > GIVE_WAY_BYTES) {
      await giveWay();
      sinceYield = 0;
    }
    sinceYield += base64.length;
    // As UTF-8 (the default), under which two strings digest alike only if
    // they are the same string wherever either is ASCII, as base64 is: a
    // string that is not an image can never pass as a copy of one that is.
    const digest = createHash('sha256').update(base64).digest('hex');
    digestOf[i] = digest;
    if (!firstOf.has(digest)) firstOf.set(digest, i);
  }
  const formats: Array<EmbeddableImageFormat | undefined> = new Array(images.length);
  if (firstOf.size === 0) return { ok: true, formats };

  // 3. Headers only: format, declared size, structure, and the pixels declared in all.
  const pixelLimit = getSealImagePixelLimit();
  let pixels = 0;
  const formatOf = new Map<string, EmbeddableImageFormat>();
  const pngs: Array<{ index: number; bytes: Uint8Array }> = [];
  sinceYield = 0;
  for (const [digest, index] of firstOf) {
    const base64 = images[index]!;
    if (sinceYield > GIVE_WAY_BYTES) {
      await giveWay();
      sinceYield = 0;
    }
    sinceYield += base64.length;
    const check = checkEmbeddableImageHeader(base64, allowed);
    if (!check.ok || !check.format || !check.bytes || !check.width || !check.height) {
      const { bytes: _bytes, width: _width, height: _height, format: _format, ...failed } = check;
      return { ok: false, reason: 'unreadable', index, check: failed.ok ? IMAGE_UNREADABLE_CHECK : failed };
    }
    pixels += check.width * check.height;
    if (pixels > pixelLimit) return { ok: false, reason: 'too_large' };
    formatOf.set(digest, check.format);
    // A JPEG's inspection reads only its headers, so it is complete already.
    if (check.format === 'png') pngs.push({ index, bytes: check.bytes });
  }
  for (let i = 0; i < images.length; i++) {
    const digest = digestOf[i];
    if (digest) formats[i] = formatOf.get(digest);
  }
  if (pngs.length === 0) return { ok: true, formats };

  // The image data itself, decompressed in the worker. The child parses
  // untrusted files, so its answer is checked, not taken on trust.
  const unreadable = (index: number | null): ImageSetCheck => ({
    ok: false,
    reason: 'unreadable',
    index,
    check: IMAGE_UNREADABLE_CHECK,
  });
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
      return unreadable(pngs[i]!.index);
    }
  }
  return { ok: true, formats };
}
