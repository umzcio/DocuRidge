import { embeddedRgba } from './__fixtures__/images';
import { describe, expect, it } from 'vitest';
import { PDFDocument, PngEmbedder } from 'pdf-lib';
import sharp from 'sharp';
import { PdfComplexityError } from '../pdf/seal-limits';
import { damagedPngs, encodePng, plainRows, validPngs, type PngSpec } from './__fixtures__/png-matrix';
import { embedSealImages, inspectImageForEmbedding, sealImageKey } from './png-decode-check';
import { encodeRgbaPng, pngToRgba } from './png-pixels';
import { readPngScanlines } from './png-scanlines';
import { inspectEmbeddableImageBytes } from './signature-image';

/**
 * Where an image is accepted and where it is drawn must agree, file by file,
 * on the pixels. For every file:
 *
 *   reference   the pixels the checker reads from it (png-pixels.ts), as RGBA;
 *   checker     what the inspection job does with it as it arrives: refuse
 *               it, or hand back the image to store;
 *   seal        what a seal embeds for it once stored, read back from the
 *               pixel data and soft mask pdf-lib built for the PDF.
 *
 * "Drawn alike" means those three are the same bytes, not the same size.
 * (Some of the damaged files keep pdf-lib's decoder spinning for good: if
 * the seal ever reached it with one, this test would time out.)
 */

interface Decoded {
  width: number;
  height: number;
  rgbChannel: Uint8Array;
  alphaChannel?: Uint8Array;
}

/** RGBA from what pdf-lib decoded for an embedded image. */
function drawn(decoded: Decoded): Buffer {
  const pixels = decoded.width * decoded.height;
  const out = Buffer.alloc(pixels * 4);
  for (let i = 0; i < pixels; i++) {
    out[i * 4] = decoded.rgbChannel[i * 3]!;
    out[i * 4 + 1] = decoded.rgbChannel[i * 3 + 1]!;
    out[i * 4 + 2] = decoded.rgbChannel[i * 3 + 2]!;
    out[i * 4 + 3] = decoded.alphaChannel ? decoded.alphaChannel[i]! : 255;
  }
  return out;
}

const pixelsOf = async (png: Uint8Array) =>
  drawn(((await PngEmbedder.for(new Uint8Array(png))) as unknown as { image: Decoded }).image);

function reference(png: Buffer): Buffer {
  const read = readPngScanlines(png);
  if (!read.ok) throw new Error(read.detail);
  return Buffer.from(pngToRgba(read));
}

/** The checker: the stored image, or null for a refusal. */
async function checker(png: Buffer): Promise<Uint8Array | null> {
  const verdict = await inspectImageForEmbedding(png, { document: await PDFDocument.create() });
  return verdict.ok ? verdict.bytes : null;
}

/** The seal: the pixels it embeds for a stored value, or null when it refuses the envelope. */
async function seal(value: string): Promise<Buffer | null> {
  try {
    const document = await PDFDocument.create();
    const images = await embedSealImages(document, [{ base64: value, formats: ['png'] }]);
    // What the document holds for it once it is written in.
    return embeddedRgba(document, images.get(sealImageKey(value, ['png']))!);
  } catch (err) {
    if (err instanceof PdfComplexityError && err.limit === 'seal_image_unreadable') return null;
    throw err;
  }
}

/** An independent decoder (libpng, through sharp), to 8-bit RGBA. */
const independent = (png: Buffer) => sharp(png).ensureAlpha().raw().toBuffer();

/**
 * Whether the reference is the independent decoder's reading. At 8 bits and
 * under, byte for byte. At 16 bits the two reduce a sample to 8 bits by
 * different stated rules (the reference rounds v / 257; this libpng build
 * drops the low byte), which differ by at most one level, so a sample may be
 * one apart and no more: a pixel that is transparent in one and opaque in
 * the other, or drawn from the wrong sample, is still a failure.
 */
function sameReading(ours: Buffer, theirs: Buffer, spec: PngSpec): boolean {
  if (ours.length !== theirs.length) return false;
  if (spec.bitDepth !== 16) return ours.equals(theirs);
  for (let i = 0; i < ours.length; i++) if (Math.abs(ours[i]! - theirs[i]!) > 1) return false;
  return true;
}

describe('valid PNGs of every layout', () => {
  const files = validPngs();

  it('are read to exactly the samples they were made from', () => {
    for (const { name, spec } of files) {
      const read = readPngScanlines(encodePng(spec));
      expect(read.ok, name).toBe(true);
      if (!read.ok) continue;
      expect(Buffer.from(read.data).equals(Buffer.from(plainRows(spec))), name).toBe(true);
    }
  });

  it('are read to the pixels an independent decoder reads', async () => {
    // The reference is what everything else is compared with, so it is itself
    // compared with libpng's reading of every file: filters, Adam7, palettes,
    // low depths, and transparency of every kind.
    expect(files.length).toBeGreaterThan(1100);
    for (const { name, spec } of files) {
      const png = encodePng(spec);
      expect(sameReading(reference(png), await independent(png), spec), name).toBe(true);
    }
  }, 120_000);

  it('reduces 16-bit samples by rounding, and compares transparent keys on all 16 bits', () => {
    // v / 257 to nearest: 0x00ff is 0.99, 0x0080 is 0.498, 0x0081 is 0.502, 0xfeff is 254.004, 0x7fff is 127.498.
    const samples = [0x00ff, 0x0080, 0x0081, 0xfeff, 0x7fff, 0xffff, 0x0000, 0x1234];
    const spec: PngSpec = {
      width: 8, height: 1, bitDepth: 16, colorType: 0, trns: Buffer.from([0x12, 0x34]),
      force: samples.map((v, i) => [i, [v]] as [number, number[]]),
    };
    const pixels = reference(encodePng(spec));
    expect(Array.from({ length: 8 }, (_, i) => pixels[i * 4])).toEqual([1, 0, 1, 254, 127, 255, 0, 18]);
    // Only the pixel whose 16 bits are the key is transparent; 0x1235 would not be.
    expect(Array.from({ length: 8 }, (_, i) => pixels[i * 4 + 3])).toEqual([255, 255, 255, 255, 255, 255, 255, 0]);
    const near: PngSpec = { ...spec, force: [[0, [0x1235]], [1, [0x1334]], [2, [0x1234]]] };
    const nearPixels = reference(encodePng(near));
    expect([nearPixels[3], nearPixels[7], nearPixels[11]]).toEqual([255, 255, 0]);
  });

  it('are accepted, every one, and what the seal draws is the reference, pixel for pixel', async () => {
    for (const { name, spec } of files) {
      const png = encodePng(spec);
      const pixels = reference(png);
      const stored = await checker(png);
      expect(stored, name).not.toBeNull();
      // What is stored is a plain 8-bit RGBA PNG of those pixels (the file itself when it
      // already is one, else made from them), and pdf-lib draws it as them.
      const kept = spec.colorType === 6 && spec.bitDepth === 8 && !spec.interlace && !spec.trns;
      expect(Buffer.from(stored!).equals(kept ? png : encodeRgbaPng(spec.width, spec.height, pixels)), name).toBe(true);
      const storedRead = readPngScanlines(Buffer.from(stored!));
      expect(storedRead.ok && storedRead.plain && storedRead.colorType === 6 && storedRead.bitDepth === 8 && !storedRead.interlaced, name).toBe(true);
      expect((await pixelsOf(stored!)).equals(pixels), name).toBe(true);
      // The seal draws the same from the stored image, and from the file as it arrived
      // (a row stored before images were kept in normal form).
      const storedValue = Buffer.from(stored!).toString('base64');
      expect((await seal(storedValue))?.equals(pixels), name).toBe(true);
      expect((await seal(png.toString('base64')))?.equals(pixels), name).toBe(true);
    }
  }, 240_000);

  it('the stored form is a fixed point: checked again it is kept byte for byte', async () => {
    for (const { name, spec } of files.filter((_, i) => i % 7 === 0)) {
      const stored = await checker(encodePng(spec));
      const again = await checker(Buffer.from(stored!));
      expect(again && Buffer.from(again).equals(Buffer.from(stored!)), name).toBe(true);
    }
  }, 120_000);

  it("pdf-lib's own reading of the original differs for layouts the reference gets right, which is why it is not what is embedded", async () => {
    // A grey image whose transparent key is 0: transparent in a browser, black in pdf-lib.
    const spec: PngSpec = {
      width: 13, height: 11, bitDepth: 8, colorType: 0, trns: Buffer.from([0, 0]), force: [[0, [0]], [1, [255]]],
    };
    const png = encodePng(spec);
    const pixels = reference(png);
    expect([...pixels.subarray(0, 8)]).toEqual([0, 0, 0, 0, 255, 255, 255, 255]);
    expect(pixels.equals(await independent(png))).toBe(true);
    expect((await pixelsOf(png)).equals(pixels)).toBe(false);
    expect((await seal(png.toString('base64')))?.equals(pixels)).toBe(true);
  });
});

describe('damaged PNGs', () => {
  const files = damagedPngs();

  it('are each refused by the checker and by the seal, promptly, none reaching the decoder', async () => {
    expect(files.length).toBeGreaterThan(170);
    for (const { name, bytes } of files) {
      const started = performance.now();
      expect(await checker(bytes), name).toBeNull();
      expect(await seal(bytes.toString('base64')), name).toBeNull();
      expect(inspectEmbeddableImageBytes(bytes).ok, name).toBe(false);
      expect(performance.now() - started, name).toBeLessThan(2000);
    }
  }, 60_000);

  it('a stored signature that is a JPEG fails the seal as a PNG-only use', async () => {
    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0, 4, 0, 4, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
    ]).toString('base64');
    await expect(embedSealImages(await PDFDocument.create(), [{ base64: jpeg, formats: ['png'] }])).rejects.toMatchObject({
      limit: 'seal_image_unreadable',
    });
  });
});
