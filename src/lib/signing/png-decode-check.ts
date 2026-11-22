/**
 * The whole rule for an image the seal may draw, and the making of the form
 * it is stored and drawn in.
 *
 * An image is accepted only if what the sealed PDF will draw is, pixel for
 * pixel, what the checker read. A JPEG (a stamp may be one) is decoded here
 * and goes on as its pixels (jpeg-pixels.ts); nothing is ever embedded as a
 * JPEG. For a PNG:
 *
 *   1. it is a whole valid file within the size limits (`signature-image.ts`,
 *      `png-scanlines.ts`);
 *   2. its pixels are worked out as 8-bit RGBA by the specification's rules
 *      (`png-pixels.ts`);
 *   3. the image to store is made from those pixels: a plain RGBA PNG (the
 *      "normal form"), unless the file already is exactly that;
 *   4. pdf-lib embeds that image into a document, and the pixel data and
 *      soft mask it built for the PDF are compared byte for byte with the
 *      pixels of step 2. Any difference refuses the image, whatever its
 *      cause, known or not.
 *
 * So the comparison is on what is drawn, not on intermediate decoder state:
 * pdf-lib's decoder gets valid layouts wrong after its scanlines are right
 * (a grey image's transparent key of 0 is ignored, 16-bit grey keys read
 * past their samples), and those are layouts the stored image no longer
 * has. The signing page shows the stored image, so the browser too is
 * handed the one layout with nothing in it to interpret.
 *
 * Run where an image is accepted (the `inspectImages` job, which hands back
 * the image to store) and again before a seal embeds anything, on every
 * image the envelope stored: rows from before these checks were accepted by
 * looser ones and are not in normal form. The seal draws what this makes of
 * them, never the stored bytes unexamined.
 *
 * Worker-side only: it loads pdf-lib, decompresses and decodes, and a
 * decoder that does not return can only be stopped by ending the process,
 * which is what the job's time limit does.
 */

import { createHash } from 'node:crypto';
import { PDFDocument, PngEmbedder, type PDFImage } from 'pdf-lib';
import { PdfComplexityError } from '../pdf/seal-limits';
import { fitWithin, type ImageBox } from './image-sizes';
import { jpegToRgba } from './jpeg-pixels';
import { encodeRgbaPng, pngToRgba } from './png-pixels';
import { readPngScanlines } from './png-scanlines';
import { downscaleRgba } from './rgba-scale';
import {
  inspectEmbeddableImageHeader,
  maxImageBytes,
  type EmbeddableImageFormat,
  type ImageDimensionLimits,
} from './signature-image';
import { readImageValue } from './stored-image';

export type EmbeddingInspection =
  | {
      ok: true;
      /** What the file that arrived was. */
      format: EmbeddableImageFormat;
      width: number;
      height: number;
      /** The image to store and to embed: a PNG in normal form, whatever arrived. */
      bytes: Uint8Array;
      /** pdf-lib's embedding of `bytes` into `options.document`. */
      image: PDFImage;
    }
  | { ok: false; detail: string; tooLarge?: true };

export interface EmbeddingInspectionOptions {
  limits?: ImageDimensionLimits;
  /** The document pdf-lib embeds the image into: the seal's own, or a scratch one where an image is only being accepted. */
  document: PDFDocument;
  /** Where an image is being accepted: the most bytes the image to store may be. */
  storedSizeLimit?: number;
  /**
   * Where an image is being accepted: the box an image of its kind is kept
   * within (image-sizes.ts). A larger one is scaled down to fit, and the
   * scaled image is the one stored, checked against the embedder and
   * reported (`width`, `height`, `bytes`). A seal passes none: it draws
   * what was stored.
   */
  fit?: ImageBox;
}

interface DecodedPng {
  width: number;
  height: number;
  rgbChannel: Uint8Array;
  alphaChannel?: Uint8Array;
  bitsPerComponent: number;
}

/**
 * What pdf-lib has decoded for an embedded PNG and will write into the PDF:
 * its RGB pixel data and its soft mask (absent when every pixel is opaque).
 * It keeps them on the image's embedder until the document is saved.
 */
async function embeddedPixels(image: PDFImage, bytes: Uint8Array): Promise<DecodedPng | null> {
  const held = (image as unknown as { embedder?: { image?: DecodedPng } }).embedder?.image;
  const decoded = held ?? ((await PngEmbedder.for(bytes)) as unknown as { image?: DecodedPng }).image;
  return decoded && decoded.rgbChannel instanceof Uint8Array ? decoded : null;
}

/** Whether pdf-lib's pixel data and soft mask are exactly `rgba`. */
function drawsAs(decoded: DecodedPng, width: number, height: number, rgba: Uint8Array): boolean {
  const pixels = width * height;
  const { rgbChannel, alphaChannel } = decoded;
  if (decoded.width !== width || decoded.height !== height || decoded.bitsPerComponent !== 8) return false;
  if (rgbChannel.length !== pixels * 3 || (alphaChannel && alphaChannel.length !== pixels)) return false;
  for (let i = 0; i < pixels; i++) {
    if (
      rgbChannel[i * 3] !== rgba[i * 4] ||
      rgbChannel[i * 3 + 1] !== rgba[i * 4 + 1] ||
      rgbChannel[i * 3 + 2] !== rgba[i * 4 + 2] ||
      (alphaChannel ? alphaChannel[i] : 255) !== rgba[i * 4 + 3]
    ) {
      return false;
    }
  }
  return true;
}

export async function inspectImageForEmbedding(
  bytes: Uint8Array,
  options: EmbeddingInspectionOptions,
): Promise<EmbeddingInspection> {
  const header = inspectEmbeddableImageHeader(bytes, options.limits);
  if (!header.ok) return { ok: false, detail: header.detail };
  const { format } = header;
  let { width, height } = header;

  let rgba: Uint8Array;
  let normal: Uint8Array;
  if (format === 'jpeg') {
    // Never embedded as a JPEG: decoded here, and stored and drawn as a PNG
    // of the decoded pixels (jpeg-pixels.ts).
    const decodedJpeg = await jpegToRgba(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    if (!decodedJpeg.ok) return decodedJpeg;
    if (decodedJpeg.width !== width || decodedJpeg.height !== height) return { ok: false, detail: 'jpeg header was read two ways' };
    rgba = decodedJpeg.rgba;
    normal = new Uint8Array(encodeRgbaPng(width, height, rgba));
  } else {
    const read = readPngScanlines(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    if (!read.ok) return read;
    if (read.width !== width || read.height !== height) return { ok: false, detail: 'png header was read two ways' };
    rgba = pngToRgba(read);
    // Already in normal form (a plain 8-bit RGBA file): kept as it is.
    // Anything else is made again from its pixels.
    normal =
      read.plain && read.colorType === 6 && read.bitDepth === 8 && !read.interlaced
        ? new Uint8Array(bytes)
        : new Uint8Array(encodeRgbaPng(width, height, rgba));
  }
  // Larger than its kind is kept at: scaled down, and from here on the
  // scaled image is the image.
  const kept = options.fit ? fitWithin(width, height, options.fit) : { width, height };
  if (kept.width !== width || kept.height !== height) {
    rgba = downscaleRgba(rgba, width, height, kept.width, kept.height);
    ({ width, height } = kept);
    normal = new Uint8Array(encodeRgbaPng(width, height, rgba));
  }
  // The limit on what is stored. A seal stores nothing, and must still draw
  // an image that was accepted and stored before it was kept in this form.
  if (options.storedSizeLimit !== undefined && normal.byteLength > options.storedSizeLimit) {
    return { ok: false, detail: 'image is over the size limit once stored as plain RGBA', tooLarge: true };
  }
  let image: PDFImage;
  let decoded: DecodedPng | null;
  try {
    image = await options.document.embedPng(normal);
    decoded = await embeddedPixels(image, normal);
  } catch {
    return { ok: false, detail: "image is refused by the seal's embedder" };
  }
  if (!decoded || !drawsAs(decoded, width, height, rgba)) {
    return { ok: false, detail: 'image would be drawn differently in the sealed document' };
  }
  return { ok: true, format, width, height, bytes: normal, image };
}

export type ImageJobResult =
  | { ok: true; width: number; height: number; bytes: Uint8Array }
  | { ok: false; tooLarge?: true };

/** A box as a job's input may carry it: two whole numbers of pixels, or nothing. */
function boxFrom(value: unknown): ImageBox | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { width, height } = value as { width?: unknown; height?: unknown };
  return Number.isInteger(width) && Number.isInteger(height) && (width as number) >= 1 && (height as number) >= 1
    ? { width: width as number, height: height as number }
    : undefined;
}

/**
 * `inspectImageForEmbedding` for each image: the `inspectImages` job.
 * `fit[i]`, when given, is the box image `i` is kept within. Each image gets
 * a scratch document of its own, so the pixels pdf-lib holds for one are let
 * go before the next is read.
 */
export async function inspectImagesForEmbedding(
  images: ReadonlyArray<Uint8Array>,
  fit: ReadonlyArray<unknown> = [],
): Promise<ImageJobResult[]> {
  const results: ImageJobResult[] = [];
  for (let i = 0; i < images.length; i++) {
    const bytes = images[i];
    const inspection =
      bytes instanceof Uint8Array
        ? await inspectImageForEmbedding(bytes, {
            document: await PDFDocument.create(),
            storedSizeLimit: maxImageBytes(),
            fit: boxFrom(fit[i]),
          })
        : { ok: false as const, detail: '' };
    results.push(
      inspection.ok
        ? { ok: true, width: inspection.width, height: inspection.height, bytes: inspection.bytes }
        : inspection.tooLarge
          ? { ok: false, tooLarge: true }
          : { ok: false },
    );
  }
  return results;
}

/** The images of one seal, embedded in its document, by `sealImageKey`. */
export type SealImages = Map<string, PDFImage>;

/** How a seal names one use of a stored image value: the formats the use may draw, and the value. */
export function sealImageKey(value: string, formats: readonly EmbeddableImageFormat[]): string {
  return `${formats.join(',')}:${createHash('sha256').update(value).digest('hex')}`;
}

/**
 * Before a seal draws anything: every image the envelope stored is held to
 * the rule above, in a format its use can draw, and embedded into the seal's
 * document once per distinct image (fields that draw the same image share
 * it). The drawing code then takes its images from the result and never
 * reads a stored value itself.
 *
 * One that fails the rule fails the seal, as PdfComplexityError
 * `seal_image_unreadable`, rather than being handed to a decoder that may
 * never return (the job would die at its time limit on every retry), being
 * left out of a document that then seals with an empty box, or being drawn
 * as something the signers did not see. The failure is permanent and
 * recorded as such: the stored image never changes.
 *
 * Each image is written into the document (deflated) as soon as it has been
 * checked, rather than when the document is saved: pdf-lib otherwise keeps
 * every image's decoded pixels, four bytes a pixel, until the save, which
 * for an envelope at the pixel budget was several hundred megabytes held at
 * once. Now it is one image's at a time.
 */
export async function embedSealImages(
  document: PDFDocument,
  uses: Iterable<{ base64: string; formats: readonly EmbeddableImageFormat[] }>,
): Promise<SealImages> {
  const images: SealImages = new Map();
  for (const { base64: value, formats } of uses) {
    if (!value) continue;
    const key = sealImageKey(value, formats);
    if (images.has(key)) continue;
    const read = readImageValue(value);
    const inspection = read.ok ? await inspectImageForEmbedding(read.bytes, { document }) : null;
    if (!inspection || !inspection.ok || !formats.includes(inspection.format)) {
      throw new PdfComplexityError('seal_image_unreadable', 'An image stored on the envelope is not one the seal can embed');
    }
    await inspection.image.embed();
    images.set(key, inspection.image);
  }
  return images;
}

/** `embedSealImages` on a scratch document: whether these stored images could be sealed (tests and checks). */
export async function assertSealImagesEmbeddable(
  uses: Iterable<{ base64: string; formats: readonly EmbeddableImageFormat[] }>,
): Promise<void> {
  await embedSealImages(await PDFDocument.create(), uses);
}
