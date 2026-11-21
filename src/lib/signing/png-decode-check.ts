/**
 * The whole rule for an image the seal may embed: it is a valid file of its
 * format within the size limits (`signature-image.ts`, `png-scanlines.ts`),
 * and the seal's own decoder takes it and makes of it what the checker read.
 *
 * For a PNG that is: the strict reading's unfiltered scanlines, compared
 * byte for byte with what pdf-lib's decoder (UPNG) produced for the same
 * file, then (unless the caller embeds it itself right after) pdf-lib's
 * `embedPng` on a scratch document, checked for the declared size. A JPEG is
 * not decoded by pdf-lib (it is embedded as it is and the viewer decodes
 * it), so its check is the header inspection and `embedJpg`.
 *
 * Run where an image is accepted (the `inspectImages` job, for a signing
 * submission's images and a builder's stamps) and again before a seal embeds
 * anything, on every image the envelope stored: rows written before these
 * checks existed were accepted by a looser one.
 *
 * Worker-side only: it loads pdf-lib and its decoder, decompresses and
 * decodes, and a decoder that does not return can only be stopped by ending
 * the process, which is what the job's time limit does.
 */

import { createHash } from 'node:crypto';
import UPNG from '@pdf-lib/upng';
import { PDFDocument } from 'pdf-lib';
import { PdfComplexityError } from '../pdf/seal-limits';
import { readPngScanlines } from './png-scanlines';
import { readImageValue } from './stored-image';
import {
  inspectEmbeddableImageHeader,
  type EmbeddableImageFormat,
  type ImageDimensionLimits,
} from './signature-image';

export type EmbeddingInspection =
  | { ok: true; format: EmbeddableImageFormat; width: number; height: number }
  | { ok: false; detail: string };

export interface EmbeddingInspectionOptions {
  limits?: ImageDimensionLimits;
  /**
   * A document to run pdf-lib's own embedding on, as the last step. Leave it
   * out when the caller embeds the image itself straight after (the seal).
   */
  scratch?: PDFDocument;
}

export async function inspectImageForEmbedding(
  bytes: Uint8Array,
  options: EmbeddingInspectionOptions = {},
): Promise<EmbeddingInspection> {
  const header = inspectEmbeddableImageHeader(bytes, options.limits);
  if (!header.ok) return { ok: false, detail: header.detail };
  const { format, width, height } = header;

  if (format === 'png') {
    const read = readPngScanlines(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    if (!read.ok) return read;
    if (read.width !== width || read.height !== height) return { ok: false, detail: 'png header was read two ways' };
    // The seal's decoder, on a copy of its own (it writes into what it is given).
    let decoded: ReturnType<typeof UPNG.decode>;
    try {
      // (`new Uint8Array`, not `slice`: a Buffer's slice is a view of a shared pool.)
      decoded = UPNG.decode(new Uint8Array(bytes).buffer);
    } catch {
      return { ok: false, detail: "png is refused by the seal's decoder" };
    }
    const plain = read.data;
    const theirs = new Uint8Array(decoded.data);
    if (
      decoded.width !== width ||
      decoded.height !== height ||
      decoded.depth !== read.bitDepth ||
      decoded.ctype !== read.colorType ||
      theirs.length < plain.length ||
      Buffer.compare(
        Buffer.from(theirs.buffer, theirs.byteOffset, plain.length),
        Buffer.from(plain.buffer, plain.byteOffset, plain.length),
      ) !== 0
    ) {
      return { ok: false, detail: "png decodes differently in the seal's decoder" };
    }
  }

  if (options.scratch) {
    try {
      // A copy that is the whole of its buffer, as `embedStoredImage` hands the seal.
      const own = new Uint8Array(bytes);
      const image = format === 'jpeg' ? await options.scratch.embedJpg(own) : await options.scratch.embedPng(own);
      if (image.width !== width || image.height !== height) {
        return { ok: false, detail: `${format} embeds at another size than it declares` };
      }
    } catch {
      return { ok: false, detail: `${format} is refused by the seal's embedder` };
    }
  }
  return { ok: true, format, width, height };
}

/** `inspectImageForEmbedding` for each image, pdf-lib's embedding included, on one scratch document. */
export async function inspectImagesForEmbedding(
  images: ReadonlyArray<Uint8Array>,
): Promise<Array<{ ok: true; width: number; height: number } | { ok: false }>> {
  const scratch = await PDFDocument.create();
  const results: Array<{ ok: true; width: number; height: number } | { ok: false }> = [];
  for (const bytes of images) {
    const inspection = bytes instanceof Uint8Array ? await inspectImageForEmbedding(bytes, { scratch }) : { ok: false as const };
    results.push(inspection.ok ? { ok: true, width: inspection.width, height: inspection.height } : { ok: false });
  }
  return results;
}

/**
 * Before a seal embeds anything: every image the envelope stored must pass
 * the rule above, in a format its use can draw. One that does not fails the
 * seal, as PdfComplexityError `seal_image_unreadable`, rather than being
 * handed to a decoder that may never return (the job would die at its time
 * limit on every retry) or being left out of a document that then seals
 * with an empty box. The failure is permanent and recorded as such: the
 * image never changes. Each distinct image is inspected once per use; the
 * seal embeds it itself afterwards.
 */
export async function assertSealImagesEmbeddable(
  uses: Iterable<{ base64: string; formats: readonly EmbeddableImageFormat[] }>,
): Promise<void> {
  const seen = new Set<string>();
  for (const { base64, formats } of uses) {
    if (!base64) continue;
    const key = `${formats.join(',')}:${createHash('sha256').update(base64).digest('hex')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const read = readImageValue(base64);
    const inspection = read.ok ? await inspectImageForEmbedding(read.bytes) : null;
    if (!inspection || !inspection.ok || !formats.includes(inspection.format)) {
      throw new PdfComplexityError(
        'seal_image_unreadable',
        'An image stored on the envelope is not one the seal can embed',
      );
    }
  }
}
