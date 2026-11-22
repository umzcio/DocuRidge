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
 * and only then is each distinct image held to the whole rule for an image
 * the seal may embed (png-decode-check.ts): decompressed, read strictly, and
 * run through the seal's own decoder and embedder. That happens in the PDF
 * worker (one `inspectImages` job), never in this process, under a time
 * limit set from the pixels the headers declare, since a decoder that does
 * not return can only be stopped with its process. An image is accepted here
 * only if a seal will draw it, and draw what was checked.
 *
 * The job does not use the worker's main slots, which seals hold for up to a
 * minute each: a signer with a drawn signature would wait behind them, and
 * anyone who kept two seals running would stop every such signer. It runs in
 * a lane of its own (pdf-worker/runner.ts), chosen by what the headers
 * declare: a set of at most IMAGE_SET_SMALL_PIXELS and IMAGE_SET_SMALL_BYTES
 * (any ordinary signature, initials and a drawing or two) goes to the
 * `images` lane, whose jobs are short by construction and whose child is
 * already started (tens of milliseconds for a 600 x 200 signature);
 * anything larger goes to `images-large`, so a set that takes seconds cannot
 * hold up the short ones, and reserves the bytes it will hold against the
 * process's resident-bytes budget first, as the other worker jobs do. In
 * each lane one caller runs one job at a time, and the lane serves the
 * caller that has used it least; what one party (the organisation the
 * caller answers to) may hold of a lane is counted over all its callers
 * together. However large a set, the time limit on its job stays under the
 * wait the lane's other callers have (IMAGE_SET_LARGE_MAX_PIXELS), so one
 * caller's job cannot hold a slot past everyone queued behind it.
 *
 * A verdict is remembered for a short while per caller and image
 * (IMAGE_VERDICT_TTL_MS), so the same images posted again by the same
 * caller (a submission repeated because something else in it was refused,
 * or repeated on purpose) cost no job. A job that ran out of time or memory
 * is a verdict too, on the set it was given. It is never shared between
 * callers.
 * Between steps that touch bytes it gives way to other requests about every
 * MiB. The caller has already capped the number of images.
 *
 * Parent-side; the worker child runs the job's handler (pdf-worker/jobs.ts).
 */

import { createHash } from 'node:crypto';
import { PdfWorkerError, runPdfJob } from '../pdf-worker/runner';
import { ResidentBytesBusyError, reserveResidentBytes, type ResidentBytesLease } from '../resident-bytes';
import {
  IMAGE_UNREADABLE_CHECK,
  inspectEmbeddableImageHeader,
  maxImageBytes,
  maxImageBase64Length,
  SIGNING_IMAGES_TOO_LARGE_MESSAGE,
  checkEmbeddableImageHeader,
  getSealImageByteLimit,
  getSealImagePixelLimit,
  type EmbeddableImageFormat,
  type SignatureImageCheck,
} from './signature-image';
import { fitWithin, type ImageBox } from './image-sizes';
import { readImageValue } from './stored-image';

export { SIGNING_IMAGES_TOO_LARGE_MESSAGE };

export type ImageSetCheck =
  /**
   * `stored[i]` is the value to store for image `i`: the base64, in normal
   * form (stored-image.ts), of the image the worker made from the pixels it
   * read (a plain RGBA PNG: png-decode-check.ts), which is what a seal will
   * draw. `formats[i]` is what the image that arrived was (the stored one is
   * always a PNG). Both undefined for an empty one.
   */
  | { ok: true; formats: Array<EmbeddableImageFormat | undefined>; stored: Array<string | undefined> }
  /**
   * `index`: the first image at fault, when it is one image's (null when the
   * worker could not say which). `check` carries the reason and the text a
   * person is shown for it.
   */
  | { ok: false; reason: 'unreadable'; index: number | null; check: SignatureImageCheck }
  /**
   * Too large. `over` says of what, so that the person can be told what to
   * change: `image`: one image (at `index`) is over the size limit for one
   * image in the form it is stored in; `set`: the images together are over
   * the stored-bytes or declared-pixels budget.
   */
  | { ok: false; reason: 'too_large'; over: 'image' | 'set'; index: number | null }
  /** The worker had no slot, or cannot start: nothing was decided about the images. */
  | { ok: false; reason: 'busy' };

/**
 * The most a set may declare and still go to the lane for short jobs: two
 * megapixels, which is sixteen 600 x 200 signatures, and at the measured
 * 0.1 to 0.2 s a megapixel under half a second of work.
 */
export const IMAGE_SET_SMALL_PIXELS = 2_000_000;
/** And the most file bytes: what a job of that many pixels holds stays a few MiB, so it reserves nothing. */
export const IMAGE_SET_SMALL_BYTES = 4 * 1024 * 1024;
/**
 * The most the images of one signing submission may declare together: a
 * signature and initials are a tenth of a megapixel each and a drawing no
 * more, so this is room for a hundred of them, and under two seconds of
 * inspection for the costliest layout (measured 0.1 s a megapixel).
 */
export const SIGNING_SUBMISSION_MAX_PIXELS = 16_000_000;
/**
 * What a signer is told when the images of one submission are over that, or
 * over the byte budget, as they arrived. The signing page posts each image
 * within its kind's box (image-sizes.ts), so this is a submission of some
 * fifty drawings, or one from another client: smaller drawings do fit.
 */
export const SIGNING_SUBMISSION_TOO_LARGE_MESSAGE =
  'Your signature and drawings are too large to submit together. Clear the largest drawings and draw them again, smaller, then submit again.';
/**
 * The most a default signature or initials saved from the settings action
 * may declare as it arrives. What it stores is kept within its kind's box
 * (0.197 MP for a signature), and the signing page posts it within that
 * box; one megapixel is room for a pad drawn at a phone's pixel ratio and
 * posted unscaled (0.83 MP), and keeps the job in the lane for short ones
 * (IMAGE_SET_SMALL_PIXELS).
 */
export const SAVED_SIGNATURE_MAX_PIXELS = 1_000_000;
/** How long a verdict on one caller's image is remembered. */
export const IMAGE_VERDICT_TTL_MS = 2 * 60_000;
/** Verdicts remembered, and the most stored-image bytes they hold between them. */
const IMAGE_VERDICTS_MAX = 512;
const IMAGE_VERDICT_BYTES_MAX = 16 * 1024 * 1024;
/** Longest wait for a slot in the lane for short jobs, and in the one for the rest. */
export const IMAGE_SET_QUEUE_MS = 5_000;
export const IMAGE_SET_LARGE_QUEUE_MS = 20_000;
/**
 * The most any set may declare as it arrives, whoever sends it. Its job's
 * time limit (inspectionTimeoutMs: 15 s) is then shorter than the wait
 * another caller has for the large-images lane (IMAGE_SET_LARGE_QUEUE_MS),
 * so a caller queued behind the longest job a set can make is served, not
 * refused. Two images at the per-image cap (MAX_IMAGE_PIXELS, 8 MiP) and
 * most of a third; a signing submission is held to 16 MP, and a stamp that
 * fits once stored as a PNG is a few megapixels.
 */
export const IMAGE_SET_LARGE_MAX_PIXELS = 24_000_000;

/** Bytes hashed or decoded on this thread between two turns of the event loop. */
const GIVE_WAY_BYTES = 1024 * 1024;

const giveWay = () => new Promise<void>((resolve) => setImmediate(resolve));

type Verdict = { ok: true; stored: string } | { ok: false; tooLarge: boolean };

// Shared through globalThis, like the worker's slots: Next can hold several
// instances of this module.
const VERDICTS = Symbol.for('docuridge.imageVerdicts');
const verdicts: { entries: Map<string, { verdict: Verdict; at: number; bytes: number }>; bytes: number } = ((
  globalThis as Record<symbol, unknown>
)[VERDICTS] ??= { entries: new Map(), bytes: 0 }) as typeof verdicts;

const verdictKey = (caller: ImageSetCaller, allowed: readonly EmbeddableImageFormat[], digest: string) =>
  `${caller.key.length}:${caller.key}:${allowed.join(',')}:${digest}`;

function recallVerdict(key: string): Verdict | undefined {
  const entry = verdicts.entries.get(key);
  if (!entry) return undefined;
  if (performance.now() - entry.at > IMAGE_VERDICT_TTL_MS) {
    verdicts.entries.delete(key);
    verdicts.bytes -= entry.bytes;
    return undefined;
  }
  return entry.verdict;
}

function rememberVerdict(key: string, verdict: Verdict): void {
  const bytes = verdict.ok ? verdict.stored.length : 0;
  const old = verdicts.entries.get(key);
  if (old) {
    verdicts.entries.delete(key);
    verdicts.bytes -= old.bytes;
  }
  verdicts.entries.set(key, { verdict, at: performance.now(), bytes });
  verdicts.bytes += bytes;
  // Oldest first, until both bounds hold.
  for (const [oldest, entry] of verdicts.entries) {
    if (verdicts.entries.size <= IMAGE_VERDICTS_MAX && verdicts.bytes <= IMAGE_VERDICT_BYTES_MAX) break;
    verdicts.entries.delete(oldest);
    verdicts.bytes -= entry.bytes;
  }
}

/** Forget every remembered verdict (tests). */
export function forgetImageVerdicts(): void {
  verdicts.entries.clear();
  verdicts.bytes = 0;
}

/** Who sends a set: the caller (`sign:<recipient id>`, `user:<user id>`) and the organisation it answers to. */
export interface ImageSetCaller {
  key: string;
  org: string;
}

/**
 * The time limit on inspecting images that together declare `pixels`: the
 * child's start, and half a second per megapixel. Measured, the whole rule
 * costs 15 ms for a 600 x 200 signature and about 0.6 s for an image at the
 * 8 MP cap (0.1 to 0.2 s a megapixel), so this is several times what a sound
 * set needs on a busy host and far below what a seal has.
 */
export function inspectionTimeoutMs(pixels: number): number {
  return 3000 + Math.ceil(pixels / 1_000_000) * 500;
}

/**
 * Check `images` (image values in any form `readImageValue` reads; empty or
 * undefined for none) as described above. `allowed` is the formats any of
 * them may be. What is stored afterwards must be `stored[i]` (see
 * `storedImageValue`), not the value as it arrived.
 */
export async function checkImageSet(
  images: ReadonlyArray<string | undefined>,
  allowed: readonly EmbeddableImageFormat[],
  /**
   * Who the images are from: a signing recipient or a user, which runs one
   * inspection at a time and whose verdicts are its own, and the
   * organisation it answers to, whose callers together are held to a share
   * of the lanes and of the resident-bytes budget.
   */
  caller: ImageSetCaller,
  options: {
    /**
     * The most the images that arrive may declare together (what inspecting
     * them costs). The images to store are held to the envelope's budget
     * (SEAL_MAX_IMAGE_PIXELS) besides.
     */
    maxPixels?: number;
    /**
     * `fit[i]`: the box image `i` is kept within (image-sizes.ts). One that
     * arrives larger is scaled down by the worker, and the scaled image is
     * the one to store. Undefined: kept at the size it arrived.
     */
    fit?: ReadonlyArray<ImageBox | undefined>;
  } = {},
): Promise<ImageSetCheck> {
  const tooLargeSet: ImageSetCheck = { ok: false, reason: 'too_large', over: 'set', index: null };
  // 1. Every copy's stored size, from the strings' lengths alone.
  const byteLimit = getSealImageByteLimit();
  const longest = maxImageBase64Length();
  let stored = 0;
  let overlong = -1;
  for (let i = 0; i < images.length; i++) {
    const base64 = images[i];
    if (!base64) continue;
    stored += base64.length;
    if (stored > byteLimit) return tooLargeSet;
    if (overlong < 0 && base64.length > longest) overlong = i;
  }
  // One string longer than any image may be is refused here, by the check
  // that words it, before the digests below walk it in one piece.
  if (overlong >= 0) {
    const { bytes: _bytes, base64: _base64, width: _width, height: _height, format: _format, ...check } = checkEmbeddableImageHeader(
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
    // With the box it is kept within: the same image as a signature and as
    // a drawing is two images to store.
    const box = options.fit?.[i];
    const digest = `${createHash('sha256').update(base64).digest('hex')}${box ? `:${box.width}x${box.height}` : ''}`;
    digestOf[i] = digest;
    if (!firstOf.has(digest)) firstOf.set(digest, i);
  }
  const formats: Array<EmbeddableImageFormat | undefined> = new Array(images.length);
  const normal: Array<string | undefined> = new Array(images.length);
  if (firstOf.size === 0) return { ok: true, formats, stored: normal };

  // 3. Headers only: format, declared size, structure, and the pixels declared in all.
  const arrivingLimit = Math.min(options.maxPixels ?? Infinity, IMAGE_SET_LARGE_MAX_PIXELS);
  const keptLimit = getSealImagePixelLimit();
  let pixels = 0;
  let keptPixels = 0;
  const formatOf = new Map<string, EmbeddableImageFormat>();
  const storedOf = new Map<string, string>();
  const distinct: Array<{
    index: number;
    digest: string;
    bytes: Uint8Array;
    /** As it arrived. */
    width: number;
    height: number;
    box: ImageBox | undefined;
    /** As it will be stored. */
    kept: ImageBox;
  }> = [];
  sinceYield = 0;
  for (const [digest, index] of firstOf) {
    const base64 = images[index]!;
    if (sinceYield > GIVE_WAY_BYTES) {
      await giveWay();
      sinceYield = 0;
    }
    sinceYield += base64.length;
    const check = checkEmbeddableImageHeader(base64, allowed);
    if (!check.ok || !check.format || !check.bytes || !check.base64 || !check.width || !check.height) {
      const { bytes: _bytes, base64: _base64, width: _width, height: _height, format: _format, ...failed } = check;
      return { ok: false, reason: 'unreadable', index, check: failed.ok ? IMAGE_UNREADABLE_CHECK : failed };
    }
    const box = options.fit?.[index];
    const kept = box ? fitWithin(check.width, check.height, box) : { width: check.width, height: check.height };
    pixels += check.width * check.height;
    keptPixels += kept.width * kept.height;
    if (pixels > arrivingLimit || keptPixels > keptLimit) return tooLargeSet;
    formatOf.set(digest, check.format);
    distinct.push({ index, digest, bytes: check.bytes, width: check.width, height: check.height, box, kept });
  }

  const unreadable = (index: number | null): ImageSetCheck => ({
    ok: false,
    reason: 'unreadable',
    index,
    check: IMAGE_UNREADABLE_CHECK,
  });
  const tooLargeImage = (index: number): ImageSetCheck => ({ ok: false, reason: 'too_large', over: 'image', index });
  // What this caller's same images were found to be a moment ago is not worked out again.
  const all = distinct;
  const fresh: typeof distinct = [];
  for (const sent of all) {
    const known = recallVerdict(verdictKey(caller, allowed, sent.digest));
    if (!known) fresh.push(sent);
    else if (!known.ok) return known.tooLarge ? tooLargeImage(sent.index) : unreadable(sent.index);
    else storedOf.set(sent.digest, known.stored);
  }
  const finish = (): ImageSetCheck => {
    // What will be stored, every copy counted, is held to the byte budget too.
    let toStore = 0;
    for (let i = 0; i < images.length; i++) {
      const digest = digestOf[i];
      if (!digest) continue;
      formats[i] = formatOf.get(digest);
      normal[i] = storedOf.get(digest);
      toStore += normal[i]?.length ?? 0;
      if (toStore > byteLimit) return tooLargeSet;
    }
    return { ok: true, formats, stored: normal };
  };
  if (fresh.length === 0) return finish();
  distinct.length = 0;
  distinct.push(...fresh);
  // Nor is a set that ran out of time or memory a moment ago run again: the
  // same images would use the lane for the whole time limit on every
  // repeat (a builder's Save pressed again, a client retrying). It is
  // remembered for the set, not for each image: which of them it was is not
  // known, and the others are not at fault.
  const setKey = verdictKey(
    caller,
    allowed,
    `set:${createHash('sha256').update(distinct.map((sent) => sent.digest).join(',')).digest('hex')}`,
  );
  const only = distinct.length === 1 ? distinct[0]!.index : null;
  if (recallVerdict(setKey)) return unreadable(only);
  const freshPixels = distinct.reduce((sum, sent) => sum + sent.width * sent.height, 0);
  const freshBytes = distinct.reduce((sum, sent) => sum + sent.bytes.byteLength, 0);
  const maxBytes = maxImageBytes();

  // The image data itself, decompressed in the worker. The child parses
  // untrusted files, so its answer is checked, not taken on trust.
  let results: unknown;
  const small = freshPixels <= IMAGE_SET_SMALL_PIXELS && freshBytes <= IMAGE_SET_SMALL_BYTES;
  // A large set: the bytes this process holds for it (the files sent, and
  // the images to store that come back) are reserved first.
  let reserved: ResidentBytesLease | undefined;
  if (!small) {
    try {
      reserved = await reserveResidentBytes(freshBytes + Math.min(distinct.length * maxBytes, byteLimit), IMAGE_SET_LARGE_QUEUE_MS, { caller: caller.org });
    } catch (err) {
      if (err instanceof ResidentBytesBusyError) return { ok: false, reason: 'busy' };
      throw err;
    }
  }
  try {
    const output: unknown = await runPdfJob(
      'inspectImages',
      { images: distinct.map((p) => p.bytes), fit: distinct.map((p) => p.box ?? null) },
      small
        ? { lane: 'images', caller: caller.key, party: caller.org, queueMs: IMAGE_SET_QUEUE_MS, timeoutMs: inspectionTimeoutMs(freshPixels) }
        : { lane: 'images-large', caller: caller.key, party: caller.org, queueMs: IMAGE_SET_LARGE_QUEUE_MS, timeoutMs: inspectionTimeoutMs(freshPixels) },
    );
    results = (typeof output === 'object' && output !== null ? (output as { results?: unknown }) : {}).results;
  } catch (err) {
    if (err instanceof PdfWorkerError && (err.reason === 'busy' || err.reason === 'unavailable')) {
      return { ok: false, reason: 'busy' };
    }
    // Out of time or memory on these images, or a failed job: not images to
    // store. Running out is a verdict on the set, and is remembered as one.
    if (err instanceof PdfWorkerError && (err.reason === 'timeout' || err.reason === 'out_of_memory')) {
      rememberVerdict(setKey, { ok: false, tooLarge: false });
    }
    return unreadable(only);
  } finally {
    reserved?.release();
  }
  if (!Array.isArray(results) || results.length !== distinct.length) return unreadable(null);
  // Each verdict carries the image to store in place of the one that arrived:
  // a PNG made from the pixels the worker read. It is held to the limits
  // again here, by its header, like anything else the child sends.
  for (let i = 0; i < distinct.length; i++) {
    const sent = distinct[i]!;
    const key = verdictKey(caller, allowed, sent.digest);
    const verdict = results[i] as { ok?: unknown; tooLarge?: unknown; bytes?: unknown } | null;
    if (typeof verdict !== 'object' || verdict === null || verdict.ok !== true) {
      const tooLarge = typeof verdict === 'object' && verdict !== null && verdict.tooLarge === true;
      // A verdict the worker gave is remembered; a malformed answer is not one.
      if (typeof verdict === 'object' && verdict !== null && verdict.ok === false) rememberVerdict(key, { ok: false, tooLarge });
      return tooLarge ? tooLargeImage(sent.index) : unreadable(sent.index);
    }
    const bytes = verdict.bytes;
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > maxBytes) return unreadable(sent.index);
    const header = inspectEmbeddableImageHeader(bytes);
    if (!header.ok || header.format !== 'png' || header.width !== sent.kept.width || header.height !== sent.kept.height) {
      return unreadable(sent.index);
    }
    const stored = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
    storedOf.set(sent.digest, stored);
    rememberVerdict(key, { ok: true, stored });
  }
  return finish();
}

/**
 * The value to store for a checked image: its normal form, wrapped as the
 * place it is stored expects (`drawing`: a DRAWING field's value is a PNG
 * data URL, which is what the signing page shows; everything else is bare
 * base64). Before it is returned it is read back with the reader the seal
 * uses and must give the very bytes that were checked: null if it does not,
 * so that nothing is stored that a seal would read as something else.
 */
export function storedImageValue(checkedBase64: string, as: 'bare' | 'drawing'): string | null {
  const value = as === 'drawing' ? `data:image/png;base64,${checkedBase64}` : checkedBase64;
  const read = readImageValue(value);
  return read.ok && read.base64 === checkedBase64 ? value : null;
}
