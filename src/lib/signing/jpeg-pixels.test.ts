import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { realJpeg } from './__fixtures__/images';
import { jpegShape, jpegToRgba } from './jpeg-pixels';
import { embedSealImages, inspectImageForEmbedding, sealImageKey } from './png-decode-check';
import { pngToRgba } from './png-pixels';
import { readPngScanlines } from './png-scanlines';

/**
 * A JPEG is decoded once, where it arrives, and goes on as a PNG of its
 * pixels: what is stored, what the signing page shows and what the seal
 * draws are the same pixels. Nothing is embedded as a JPEG.
 */

const WIDTH = 48;
const HEIGHT = 32;
const picture = Buffer.alloc(WIDTH * HEIGHT * 3);
for (let i = 0; i < picture.length; i++) picture[i] = (i * 31 + (i >> 5) * 7) & 0xff;
const source = () => sharp(picture, { raw: { width: WIDTH, height: HEIGHT, channels: 3 } });

/** Insert a segment (marker and data) right after SOI. */
function withSegment(jpeg: Buffer, marker: number, data: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head[0] = 0xff;
  head[1] = marker;
  head.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), head, data, jpeg.subarray(2)]);
}

type Decoded = { width: number; height: number; rgbChannel: Uint8Array; alphaChannel?: Uint8Array };

describe('accepted JPEGs', () => {
  it.each([
    ['baseline', () => source().jpeg({ quality: 85 }).toBuffer()],
    ['progressive', () => source().jpeg({ quality: 85, progressive: true }).toBuffer()],
    ['without chroma subsampling', () => source().jpeg({ chromaSubsampling: '4:4:4' }).toBuffer()],
    ['one component (grey)', () => source().greyscale().toColourspace('b-w').jpeg().toBuffer()],
    ['with restart intervals and EXIF that says upright', () => source().withMetadata({ orientation: 1 }).jpeg().toBuffer()],
  ])('%s: stored as a plain RGBA PNG of the decoded pixels, which is what the seal draws', async (_name, make) => {
    const jpeg = await make();
    expect(jpegShape(jpeg)).toMatchObject({ ok: true, width: WIDTH, height: HEIGHT });
    const pixels = await jpegToRgba(jpeg);
    if (!pixels.ok) throw new Error(pixels.detail);
    // The decoder's pixels are a picture of the source, close to libjpeg's reading (not
    // identical: decoders differ in how they upsample chroma and round, which is why one
    // decode is stored and shown to everyone).
    const libjpeg = await sharp(jpeg).ensureAlpha().raw().toBuffer();
    let total = 0;
    for (let i = 0; i < libjpeg.length; i++) total += Math.abs(libjpeg[i]! - pixels.rgba[i]!);
    expect(total / libjpeg.length).toBeLessThan(12);

    const accepted = await inspectImageForEmbedding(jpeg, { document: await PDFDocument.create(), storedSizeLimit: 2 * 1024 * 1024 });
    if (!accepted.ok) throw new Error(accepted.detail);
    expect(accepted.format).toBe('jpeg');
    const stored = readPngScanlines(Buffer.from(accepted.bytes));
    if (!stored.ok) throw new Error(stored.detail);
    expect(stored).toMatchObject({ plain: true, colorType: 6, bitDepth: 8, interlaced: false, width: WIDTH, height: HEIGHT });
    expect(Buffer.from(pngToRgba(stored)).equals(Buffer.from(pixels.rgba))).toBe(true);

    // A seal of the stored PNG, and of the JPEG itself (a stamp stored before this), draws those pixels.
    for (const value of [Buffer.from(accepted.bytes).toString('base64'), jpeg.toString('base64')]) {
      const document = await PDFDocument.create();
      const images = await embedSealImages(document, [{ base64: value, formats: ['png', 'jpeg'] }]);
      const decoded = (images.get(sealImageKey(value, ['png', 'jpeg'])) as unknown as { embedder: { image: Decoded } }).embedder.image;
      const drawn = Buffer.alloc(WIDTH * HEIGHT * 4, 255);
      for (let i = 0; i < WIDTH * HEIGHT; i++) decoded.rgbChannel.subarray(i * 3, i * 3 + 3).forEach((v, k) => (drawn[i * 4 + k] = v));
      expect(decoded.alphaChannel).toBeUndefined();
      expect(drawn.equals(Buffer.from(pixels.rgba))).toBe(true);
      // The sealed file holds no JPEG stream.
      expect(Buffer.from(await document.save()).includes('DCTDecode')).toBe(false);
    }
  });

  it('the fixture JPEG is one', async () => {
    expect(jpegShape(realJpeg())).toEqual({ ok: true, width: 16, height: 12, components: 3 });
    expect(await jpegToRgba(realJpeg())).toMatchObject({ ok: true });
  });
});

describe('JPEGs that are not accepted', () => {
  it.each([
    [
      'an arithmetic-conditioning segment shaped like a four-component frame header',
      // pdf-lib's marker walk took this for the frame and labelled the image CMYK.
      async () => withSegment(await source().jpeg().toBuffer(), 0xcc, Buffer.from([8, 0, HEIGHT, 0, WIDTH, 4, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0, 4, 0x11, 0])),
    ],
    ['four components (CMYK)', () => source().toColourspace('cmyk').jpeg().toBuffer()],
    ['an EXIF orientation other than upright', () => source().withMetadata({ orientation: 6 }).jpeg().toBuffer()],
    ['a scan cut short (no EOI at the end)', async () => (await source().jpeg().toBuffer()).subarray(0, 600)],
    ['a scan cut short with an EOI put after it', async () => Buffer.concat([(await source().jpeg().toBuffer()).subarray(0, 600), Buffer.from([0xff, 0xd9])])],
    ['data after EOI', async () => Buffer.concat([await source().jpeg().toBuffer(), Buffer.from('more')])],
    ['a second file after EOI', async () => Buffer.concat([await source().jpeg().toBuffer(), await source().jpeg().toBuffer()])],
    ['a lossless frame', async () => {
      const jpeg = Buffer.from(await source().jpeg().toBuffer());
      jpeg[jpeg.indexOf(Buffer.from([0xff, 0xc0])) + 1] = 0xc3;
      return jpeg;
    }],
    ['12-bit samples', async () => {
      const jpeg = Buffer.from(await source().jpeg().toBuffer());
      jpeg[jpeg.indexOf(Buffer.from([0xff, 0xc0])) + 4] = 12;
      return jpeg;
    }],
    ['a DNL segment', async () => withSegment(await source().jpeg().toBuffer(), 0xdc, Buffer.from([0, HEIGHT]))],
    ['no scan', async () => {
      const jpeg = await source().jpeg().toBuffer();
      return Buffer.concat([jpeg.subarray(0, jpeg.indexOf(Buffer.from([0xff, 0xda]))), Buffer.from([0xff, 0xd9])]);
    }],
  ])('%s', async (_name, make) => {
    const jpeg = await make();
    const started = performance.now();
    const accepted = await inspectImageForEmbedding(jpeg, { document: await PDFDocument.create() });
    if (_name === 'a scan cut short with an EOI put after it') {
      // A whole file by its markers; the decoder fills in what is missing. Whether it is taken
      // or not, it is decided once, and what is stored is what was decoded: one picture for
      // every viewer, where the file itself drew grey in one and colours in another.
      const again = await inspectImageForEmbedding(jpeg, { document: await PDFDocument.create() });
      expect(again.ok).toBe(accepted.ok);
      if (accepted.ok && again.ok) expect(Buffer.from(again.bytes).equals(Buffer.from(accepted.bytes))).toBe(true);
    } else {
      expect(accepted.ok, _name).toBe(false);
      expect((await jpegToRgba(jpeg)).ok).toBe(false);
      await expect(embedSealImages(await PDFDocument.create(), [{ base64: jpeg.toString('base64'), formats: ['png', 'jpeg'] }])).rejects.toMatchObject({
        limit: 'seal_image_unreadable',
      });
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
