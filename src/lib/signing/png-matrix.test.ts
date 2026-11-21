import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { PdfComplexityError } from '../pdf/seal-limits';
import { damagedPngs, encodePng, plainRows, validPngs } from './__fixtures__/png-matrix';
import { assertSealImagesEmbeddable, inspectImageForEmbedding } from './png-decode-check';
import { readPngScanlines } from './png-scanlines';
import { embedStoredImage, inspectEmbeddableImageBytes } from './signature-image';

/**
 * Where an image is accepted and where it is drawn must agree, file by file.
 * `checker` is what the inspection job runs on an image as it arrives;
 * `seal` is what a seal does with the same image once stored: its own check
 * of every stored image, then pdf-lib's embedding. A file the checker takes
 * and the seal cannot draw is an envelope that never seals (some of the
 * damaged files below keep pdf-lib's decoder spinning for good: if the seal
 * ever reached it with one, this test would time out rather than fail).
 */
async function checker(png: Buffer): Promise<string> {
  const verdict = await inspectImageForEmbedding(png, { scratch: await PDFDocument.create() });
  return verdict.ok ? `accepted ${verdict.width}x${verdict.height}` : 'refused';
}

async function seal(png: Buffer): Promise<string> {
  const base64 = png.toString('base64');
  try {
    await assertSealImagesEmbeddable([{ base64, formats: ['png'] }]);
  } catch (err) {
    if (err instanceof PdfComplexityError && err.limit === 'seal_image_unreadable') return 'refused';
    throw err;
  }
  const image = await embedStoredImage(await PDFDocument.create(), base64, ['png']);
  return `accepted ${image.width}x${image.height}`;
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

  it('are taken by the checker and drawn by the seal alike, or refused by both', async () => {
    const refused: string[] = [];
    for (const { name, spec } of files) {
      const png = encodePng(spec);
      const atCheck = await checker(png);
      expect(await seal(png), name).toBe(atCheck);
      if (atCheck === 'refused') refused.push(name);
      else expect(atCheck, name).toBe(`accepted ${spec.width}x${spec.height}`);
    }
    // Valid files are refused only where pdf-lib's decoder gets them wrong, and
    // then by both sides. All of those are Adam7 files: it runs its filter
    // step on passes that hold no pixels (any image under 5 pixels wide or
    // high), which rewrites the next pass's filter byte, and it applies the
    // Average filter to a later pass's first row at the first pass's offset.
    // Nothing a browser's canvas writes is interlaced.
    expect(refused.length).toBeGreaterThan(0);
    for (const name of refused) expect(name, name).toMatch(/interlaced$/);
    const interlaced = files.filter((f) => f.spec.interlace).length;
    expect(files.length - refused.length).toBeGreaterThan(files.length - interlaced);
    // An interlaced image large enough to have every pass, without the Average filter, is drawn right and accepted.
    for (const filter of [0, 1, 2, 4] as const) {
      expect(await checker(encodePng({ width: 33, height: 17, bitDepth: 8, colorType: 6, filter, interlace: 1 }))).toBe(
        'accepted 33x17',
      );
    }
  }, 60_000);
});

describe('damaged PNGs', () => {
  const files = damagedPngs();

  it('are each refused by the checker and by the seal, promptly, none reaching the decoder', async () => {
    expect(files.length).toBeGreaterThan(150);
    for (const { name, bytes } of files) {
      const started = performance.now();
      expect(await checker(bytes), name).toBe('refused');
      expect(await seal(bytes), name).toBe('refused');
      expect(inspectEmbeddableImageBytes(bytes).ok, name).toBe(false);
      expect(performance.now() - started, name).toBeLessThan(2000);
    }
  }, 60_000);

  it('a stored signature that is a JPEG fails the seal as a PNG-only use, and passes as a stamp', async () => {
    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0, 4, 0, 4, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
    ]).toString('base64');
    await expect(assertSealImagesEmbeddable([{ base64: jpeg, formats: ['png'] }])).rejects.toMatchObject({
      limit: 'seal_image_unreadable',
    });
    await expect(assertSealImagesEmbeddable([{ base64: jpeg, formats: ['png', 'jpeg'] }])).resolves.toBeUndefined();
  });
});
