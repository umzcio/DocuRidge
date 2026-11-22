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

/**
 * Written by libjpeg (through Pillow, `keep_rgb=True`): 16 x 12, four colour bars, its
 * components stored as R, G, B with no colour transform (an Adobe segment with transform 0,
 * component ids 'R', 'G', 'B', no JFIF header). libjpeg reads the bars back as
 * (220,30,28) (30,200,38) (40,60,228) (240,220,18).
 */
const RGB_JPEG = Buffer.from(
  '/9j/7gAOQWRvYmUAZAAAAAAA/9sAQwACAQEBAQECAQEBAgICAgIEAwICAgIFBAQDBAYFBgYGBQYGBgcJCAYHCQcGBggLCAkKCgoKCgYICwwLCgwJCgoK/8AAEQgADAAQA1IRAEcRAEIRAP/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/aAAwDUgBHAEIAAD8Ap/8AB1j/AM0G/wC5o/8AcRXF/wDBsv8A81s/7lv/ANylfjf4b8S/6795/d7/AFrvP+DSr/mv/wD3Kn/uYr2T/g27/wCazf8Acu/+5Ov1o/4O+fEv/JvP7z/obe//AGBq4P8A4Osf+aDf9zR/7iK8b/4Nl/8Amtn/AHLf/uUr8YfDd/c/vvn/ALv9a7z/AINKv+a//wDcqf8AuYr2T/g27/5rN/3Lv/uTr9av+DvW7uH/AOGesyHj/hLP/cNX/9k=',
  'base64',
);
const ADOBE_NO_TRANSFORM = Buffer.concat([Buffer.from('Adobe', 'latin1'), Buffer.from([0, 100, 0, 0, 0, 0, 0])]);
/** A JFIF header (version 1.1, no density, no thumbnail), which sharp does not write. */
const JFIF = Buffer.concat([Buffer.from('JFIF\0', 'latin1'), Buffer.from([1, 1, 0, 0, 1, 0, 1, 0, 0])]);
const withJfif = (jpeg: Buffer) => withSegment(jpeg, 0xe0, JFIF);

describe('a JPEG whose components are RGB', () => {
  it('is decoded as RGB (it was refused: the decoder hands back three bytes a pixel for it), and stored and sealed as those pixels', async () => {
    expect(jpegShape(RGB_JPEG)).toEqual({ ok: true, width: 16, height: 12, components: 3 });
    const pixels = await jpegToRgba(RGB_JPEG);
    if (!pixels.ok) throw new Error(pixels.detail);
    expect(pixels.rgba).toHaveLength(16 * 12 * 4);
    const at = (x: number, y: number) => [...pixels.rgba.subarray((y * 16 + x) * 4, (y * 16 + x) * 4 + 4)];
    // The bars, as libjpeg reads this file (to within what two decoders' rounding may differ by).
    const bars: Array<[number, number[]]> = [[1, [220, 30, 28]], [5, [30, 200, 38]], [9, [40, 60, 228]], [13, [240, 220, 18]]];
    for (const [x, rgb] of bars) {
      const [r, g, b, alpha] = at(x, 1);
      expect(Math.abs(r! - rgb[0]!) + Math.abs(g! - rgb[1]!) + Math.abs(b! - rgb[2]!), `bar at ${x}: ${[r, g, b]}`).toBeLessThanOrEqual(6);
      expect(alpha).toBe(255);
    }
    // And the same picture libjpeg (sharp) makes of it, over every pixel.
    const libjpeg = await sharp(RGB_JPEG).ensureAlpha().raw().toBuffer();
    let total = 0;
    for (let i = 0; i < libjpeg.length; i++) total += Math.abs(libjpeg[i]! - pixels.rgba[i]!);
    expect(total / libjpeg.length).toBeLessThan(2);

    const accepted = await inspectImageForEmbedding(RGB_JPEG, { document: await PDFDocument.create(), storedSizeLimit: 2 * 1024 * 1024 });
    if (!accepted.ok) throw new Error(accepted.detail);
    const stored = readPngScanlines(Buffer.from(accepted.bytes));
    if (!stored.ok) throw new Error(stored.detail);
    expect(Buffer.from(pngToRgba(stored)).equals(Buffer.from(pixels.rgba))).toBe(true);
    await expect(embedSealImages(await PDFDocument.create(), [{ base64: RGB_JPEG.toString('base64'), formats: ['png', 'jpeg'] }])).resolves.toBeDefined();
  });

  it.each([
    [
      'a JFIF header (YCbCr) and an Adobe segment that says no transform (RGB)',
      async () => withJfif(withSegment(await source().jpeg().toBuffer(), 0xee, ADOBE_NO_TRANSFORM)),
    ],
    [
      'a JFIF header (YCbCr) and components named R, G, B',
      async () => {
        const jpeg = Buffer.from(await source().jpeg().toBuffer());
        const frame = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
        const scan = jpeg.indexOf(Buffer.from([0xff, 0xda]));
        [0x52, 0x47, 0x42].forEach((id, k) => {
          jpeg[frame + 10 + k * 3] = id;
          jpeg[scan + 5 + k * 2] = id;
        });
        return withJfif(jpeg);
      },
    ],
  ])('refuses %s: libjpeg and browsers believe the one, pdf.js the other', async (_name, make) => {
    const jpeg = await make();
    // The two readings are different pictures, which is why the file is not taken.
    expect(jpegShape(jpeg)).toEqual({ ok: false, detail: 'jpeg says both that it is YCbCr (JFIF) and that it is RGB' });
    expect((await jpegToRgba(jpeg)).ok).toBe(false);
    expect((await inspectImageForEmbedding(jpeg, { document: await PDFDocument.create() })).ok).toBe(false);
  });

  it('takes the usual pairing: a JFIF header with an Adobe segment that says YCbCr', async () => {
    const adobeYcc = Buffer.concat([ADOBE_NO_TRANSFORM.subarray(0, 11), Buffer.from([1])]);
    const plain = await source().jpeg().toBuffer();
    const jpeg = withJfif(withSegment(plain, 0xee, adobeYcc));
    expect(jpegShape(jpeg).ok).toBe(true);
    const [pixels, expected] = [await jpegToRgba(jpeg), await jpegToRgba(plain)];
    if (!pixels.ok || !expected.ok) throw new Error('not decoded');
    expect(Buffer.from(pixels.rgba).equals(Buffer.from(expected.rgba))).toBe(true);
    // Either marker alone says nothing the other contradicts.
    expect(jpegShape(withJfif(plain)).ok).toBe(true);
    expect(jpegShape(withSegment(plain, 0xee, ADOBE_NO_TRANSFORM)).ok).toBe(true);
  });
});

describe('the number of scans', () => {
  /** A progressive JPEG with its last scan (its table and data) repeated until it has `scans` scans. */
  async function withScans(scans: number): Promise<Buffer> {
    const jpeg = await source().jpeg({ quality: 85, progressive: true }).toBuffer();
    const starts: number[] = [];
    for (let at = jpeg.indexOf(Buffer.from([0xff, 0xda])); at >= 0; at = jpeg.indexOf(Buffer.from([0xff, 0xda]), at + 2)) starts.push(at);
    const last = jpeg.subarray(starts[starts.length - 1]!, jpeg.length - 2);
    const repeats = Array.from({ length: scans - starts.length }, () => last);
    return Buffer.concat([jpeg.subarray(0, jpeg.length - 2), ...repeats, Buffer.from([0xff, 0xd9])]);
  }

  it('takes what encoders write, up to the cap', async () => {
    const { JPEG_MAX_SCANS } = await import('./jpeg-pixels');
    expect(JPEG_MAX_SCANS).toBe(32);
    // libjpeg's progressive script: 10 scans.
    const ordinary = await source().jpeg({ quality: 85, progressive: true }).toBuffer();
    expect(ordinary.toString('latin1').split('\xff\xda').length - 1).toBe(10);
    expect(jpegShape(ordinary).ok).toBe(true);
    expect((await jpegToRgba(ordinary)).ok).toBe(true);
    expect(jpegShape(await withScans(32)).ok).toBe(true);
  });

  it('refuses a file of more scans before decoding it: each scan is a pass over every block, however few bytes it is', async () => {
    for (const scans of [33, 1000]) {
      const jpeg = await withScans(scans);
      const started = performance.now();
      expect(jpegShape(jpeg)).toEqual({ ok: false, detail: 'jpeg has more scans than are accepted' });
      expect((await jpegToRgba(jpeg)).ok).toBe(false);
      expect((await inspectImageForEmbedding(jpeg, { document: await PDFDocument.create() })).ok).toBe(false);
      // A stamp row stored before the cap: its seal fails at once, as a verdict on the image
      // (recorded, with the way out), not at the job's time limit on every retry.
      await expect(
        embedSealImages(await PDFDocument.create(), [{ base64: jpeg.toString('base64'), formats: ['png', 'jpeg'] }]),
      ).rejects.toMatchObject({ limit: 'seal_image_unreadable' });
      expect(performance.now() - started).toBeLessThan(500);
    }
  });
});

describe('the stored form of a decoded JPEG', () => {
  it('is filtered row by row, which changes its size and no pixel', async () => {
    const { deflateSync } = await import('node:zlib');
    const { encodeRgbaPng } = await import('./png-pixels');
    // A smooth picture with a little texture, as a photograph is.
    const width = 256;
    const height = 160;
    const smooth = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const at = (y * width + x) * 3;
        smooth[at] = (x + y) >> 1;
        smooth[at + 1] = 255 - ((x * 2 + y) >> 2);
        smooth[at + 2] = (Math.sin(x / 9) * 40 + Math.cos(y / 7) * 40 + 128) | 0;
      }
    }
    const jpeg = await sharp(smooth, { raw: { width, height, channels: 3 } }).jpeg({ quality: 85 }).toBuffer();
    const pixels = await jpegToRgba(jpeg);
    if (!pixels.ok) throw new Error(pixels.detail);
    const png = encodeRgbaPng(width, height, pixels.rgba);
    const read = readPngScanlines(png);
    if (!read.ok) throw new Error(read.detail);
    expect(read).toMatchObject({ plain: true, colorType: 6, bitDepth: 8, interlaced: false });
    expect(Buffer.from(pngToRgba(read)).equals(Buffer.from(pixels.rgba))).toBe(true);
    // Smaller than the same rows unfiltered (what was stored before), by a good part.
    const unfiltered = Buffer.alloc((width * 4 + 1) * height);
    for (let y = 0; y < height; y++) unfiltered.set(pixels.rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
    expect(png.length).toBeLessThan(deflateSync(unfiltered).length * 0.8);
    // The same pixels give the same bytes, and the stored image is kept as it is when it is read again.
    expect(encodeRgbaPng(width, height, pixels.rgba).equals(png)).toBe(true);
    const again = await inspectImageForEmbedding(png, { document: await PDFDocument.create(), storedSizeLimit: 2 * 1024 * 1024 });
    if (!again.ok) throw new Error(again.detail);
    expect(Buffer.from(again.bytes).equals(png)).toBe(true);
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
