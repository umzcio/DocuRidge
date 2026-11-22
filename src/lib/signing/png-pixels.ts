/**
 * What a PNG shows, as 8-bit RGBA, worked out from its unfiltered scanlines
 * (png-scanlines.ts) by the PNG specification's rules, and the one form in
 * which DocuRidge stores and draws an image: a plain 8-bit RGBA PNG made
 * from those pixels.
 *
 * The rules, where a reader has a choice:
 *   - Samples of 1, 2 and 4 bits are scaled to 8 by replication (x255, x85,
 *     x17). Samples of 16 bits are scaled by rounding (v / 257, to nearest),
 *     not by dropping the low byte.
 *   - Grey (type 0) and RGB (type 2) with a tRNS chunk: a pixel whose
 *     samples, at the file's own depth, all equal the chunk's is fully
 *     transparent; every other pixel is opaque. That includes a key of 0,
 *     and 16-bit keys compared on all 16 bits.
 *   - Palette (type 3): colour from PLTE, alpha from tRNS where it has an
 *     entry for the index, else opaque.
 *   - Grey with alpha (4) and RGBA (6): as stored.
 *   - gAMA, cHRM, sRGB and iCCP are not applied. The stored image carries
 *     none of them, so every viewer is handed the same untagged pixels;
 *     what a tagged original looked like in the sender's own browser before
 *     it was uploaded may differ in tone from what everyone sees after.
 *
 * Why store a re-made image rather than the file: pdf-lib embeds what its
 * decoder's `toRGBA8` makes of a file, which is wrong for several valid
 * layouts (grey with tRNS, 16-bit grey, Adam7), while the signing page shows
 * the file through the browser's decoder. A sender's stamp could carry ink
 * the signer never saw that appeared in the sealed document, or the
 * reverse. Stored as a plain RGBA PNG, the browser and pdf-lib are both on
 * the one layout with nothing to interpret, and `png-decode-check.ts`
 * compares what pdf-lib will embed, pixel by pixel, with these.
 *
 * Runs in the PDF worker (it costs time and memory per pixel).
 */

import { deflateSync } from 'node:zlib';
import { crc32, type PngScanlines } from './png-scanlines';

type ReadPng = Extract<PngScanlines, { ok: true }>;

/** `width * height * 4` bytes: R, G, B, A for each pixel, top row first. */
export function pngToRgba(png: ReadPng): Uint8Array {
  const { width, height, bitDepth, colorType, bytesPerRow, data, palette, transparency } = png;
  const out = new Uint8Array(width * height * 4);
  // RGBA at 8 bits is the pixels already.
  if (colorType === 6 && bitDepth === 8) {
    out.set(data.subarray(0, out.length));
    return out;
  }
  const scale16 = (hi: number, lo: number) => (((hi << 8) | lo) + 128) / 257 | 0;
  const scaleLow = bitDepth < 8 ? 255 / ((1 << bitDepth) - 1) : 1;
  const mask = (1 << bitDepth) - 1;
  /** Sample `x` of row `rowAt`, for depths under 8 (one channel). */
  const packed = (rowAt: number, x: number) => {
    const bit = x * bitDepth;
    return (data[rowAt + (bit >> 3)]! >> (8 - bitDepth - (bit & 7))) & mask;
  };
  const key = (at: number) => (transparency ? (transparency[at]! << 8) | transparency[at + 1]! : -1);
  const greyKey = colorType === 0 ? key(0) : -1;
  const redKey = colorType === 2 ? key(0) : -1;
  const greenKey = colorType === 2 ? key(2) : -1;
  const blueKey = colorType === 2 ? key(4) : -1;

  for (let y = 0; y < height; y++) {
    const rowAt = y * bytesPerRow;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colorType === 0) {
        let raw: number;
        let grey: number;
        if (bitDepth === 16) {
          const hi = data[rowAt + x * 2]!;
          const lo = data[rowAt + x * 2 + 1]!;
          raw = (hi << 8) | lo;
          grey = scale16(hi, lo);
        } else if (bitDepth === 8) {
          raw = grey = data[rowAt + x]!;
        } else {
          raw = packed(rowAt, x);
          grey = Math.round(raw * scaleLow);
        }
        out[o] = out[o + 1] = out[o + 2] = grey;
        out[o + 3] = raw === greyKey ? 0 : 255;
      } else if (colorType === 2) {
        if (bitDepth === 16) {
          const at = rowAt + x * 6;
          const r = (data[at]! << 8) | data[at + 1]!;
          const g = (data[at + 2]! << 8) | data[at + 3]!;
          const b = (data[at + 4]! << 8) | data[at + 5]!;
          out[o] = scale16(data[at]!, data[at + 1]!);
          out[o + 1] = scale16(data[at + 2]!, data[at + 3]!);
          out[o + 2] = scale16(data[at + 4]!, data[at + 5]!);
          out[o + 3] = r === redKey && g === greenKey && b === blueKey ? 0 : 255;
        } else {
          const at = rowAt + x * 3;
          const r = data[at]!;
          const g = data[at + 1]!;
          const b = data[at + 2]!;
          out[o] = r;
          out[o + 1] = g;
          out[o + 2] = b;
          out[o + 3] = r === redKey && g === greenKey && b === blueKey ? 0 : 255;
        }
      } else if (colorType === 3) {
        const index = bitDepth === 8 ? data[rowAt + x]! : packed(rowAt, x);
        out[o] = palette![index * 3]!;
        out[o + 1] = palette![index * 3 + 1]!;
        out[o + 2] = palette![index * 3 + 2]!;
        out[o + 3] = transparency && index < transparency.length ? transparency[index]! : 255;
      } else if (colorType === 4) {
        if (bitDepth === 16) {
          const at = rowAt + x * 4;
          out[o] = out[o + 1] = out[o + 2] = scale16(data[at]!, data[at + 1]!);
          out[o + 3] = scale16(data[at + 2]!, data[at + 3]!);
        } else {
          const at = rowAt + x * 2;
          out[o] = out[o + 1] = out[o + 2] = data[at]!;
          out[o + 3] = data[at + 1]!;
        }
      } else {
        // RGBA at 16 bits.
        const at = rowAt + x * 8;
        out[o] = scale16(data[at]!, data[at + 1]!);
        out[o + 1] = scale16(data[at + 2]!, data[at + 3]!);
        out[o + 2] = scale16(data[at + 4]!, data[at + 5]!);
        out[o + 3] = scale16(data[at + 6]!, data[at + 7]!);
      }
    }
  }
  return out;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * The normal form of an image: an 8-bit RGBA PNG, not interlaced, in IHDR,
 * one IDAT and IEND and nothing else. The same pixels always give the same
 * bytes.
 *
 * Each scanline takes whichever of the five PNG filters leaves the smallest
 * sum of absolute differences (the heuristic the PNG specification
 * suggests). The filter changes only how the row is written, never a pixel.
 * It matters for the picture a JPEG decodes to, which is stored in this
 * form: unfiltered, a photograph took about 8 times its JPEG size, filtered
 * about 6 (1000 x 400 at quality 85: 42 KB as a JPEG, 370 KB unfiltered,
 * 252 KB filtered; 2400 x 1600: 173 KB, 1.74 MB, 1.22 MB). A stronger
 * deflate setting gains 2% more for 8 times the time, and is not used.
 */
export function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rowBytes = width * 4;
  const raw = Buffer.alloc((rowBytes + 1) * height);
  // One candidate row per filter (1 Sub, 2 Up, 3 Average, 4 Paeth); filter 0 is the row itself.
  const candidates = [1, 2, 3, 4].map(() => new Uint8Array(rowBytes));
  const [sub, up, average, paeth] = candidates as [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const none = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    const at = y * rowBytes;
    let sumNone = 0;
    let sumSub = 0;
    let sumUp = 0;
    let sumAverage = 0;
    let sumPaeth = 0;
    for (let i = 0; i < rowBytes; i++) {
      const x = rgba[at + i]!;
      const a = i >= 4 ? rgba[at + i - 4]! : 0;
      const b = y > 0 ? rgba[at - rowBytes + i]! : 0;
      const c = i >= 4 && y > 0 ? rgba[at - rowBytes + i - 4]! : 0;
      const estimate = a + b - c;
      const da = Math.abs(estimate - a);
      const db = Math.abs(estimate - b);
      const dc = Math.abs(estimate - c);
      const nearest = da <= db && da <= dc ? a : db <= dc ? b : c;
      const s = (x - a) & 255;
      const u = (x - b) & 255;
      const v = (x - ((a + b) >> 1)) & 255;
      const p = (x - nearest) & 255;
      none[i] = x;
      sub[i] = s;
      up[i] = u;
      average[i] = v;
      paeth[i] = p;
      // Each byte as a signed difference: 0..127 as it is, 128..255 as 256 - value.
      sumNone += x < 128 ? x : 256 - x;
      sumSub += s < 128 ? s : 256 - s;
      sumUp += u < 128 ? u : 256 - u;
      sumAverage += v < 128 ? v : 256 - v;
      sumPaeth += p < 128 ? p : 256 - p;
    }
    // The first of the smallest, in filter order, so the choice is fixed.
    let filter = 0;
    let best = sumNone;
    let row: Uint8Array = none;
    if (sumSub < best) [filter, best, row] = [1, sumSub, sub];
    if (sumUp < best) [filter, best, row] = [2, sumUp, up];
    if (sumAverage < best) [filter, best, row] = [3, sumAverage, average];
    if (sumPaeth < best) [filter, best, row] = [4, sumPaeth, paeth];
    raw[y * (rowBytes + 1)] = filter;
    raw.set(row, y * (rowBytes + 1) + 1);
  }
  return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
