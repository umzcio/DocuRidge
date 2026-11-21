/**
 * A strict reading of a PNG, down to its unfiltered scanlines: the file is
 * accepted only if it is a whole, valid PNG of exactly the image its header
 * declares.
 *
 * The seal draws images with pdf-lib, whose PNG decoder (UPNG) checks almost
 * nothing: it reads no CRC, skips the zlib header and checksum, inflates
 * with a routine of its own that never reaches the end of a stream that has
 * none (a three-byte IDAT keeps it spinning past any job's time limit),
 * treats an unknown filter byte as Paeth, takes a missing palette entry as
 * black, and loops looking for a text chunk's terminator. A file the upload
 * check passed and the seal then cannot decode, or decodes into something
 * else, is an envelope that can never be sealed or a sealed document that
 * does not show what the signer saw. So everything UPNG assumes is checked
 * here first:
 *
 *   - the chunks: IHDR first and only once, every chunk inside the file,
 *     the IDAT chunks next to one another, an IEND, and a correct CRC on
 *     each chunk a viewer acts on (IHDR, PLTE, tRNS, IDAT, IEND);
 *   - no animation chunks (their frames carry sizes of their own);
 *   - colour type 3 has exactly one PLTE before the image data, of 1 to 256
 *     whole entries, and every pixel's index is one of them; a tRNS is no
 *     longer than the palette (or exactly 2 or 6 bytes for grey and RGB),
 *     comes once and before the image data;
 *   - the image data is one complete zlib stream (header, final block,
 *     checksum) that inflates to exactly the bytes the header's width,
 *     height, depth and interlace method call for, no fewer and no more;
 *   - every scanline's filter byte is 0 to 4.
 *
 * The scanlines are then unfiltered and de-interlaced by the PNG
 * specification's own rules, for `png-decode-check.ts` to compare with what
 * the seal's decoder made of the same file.
 *
 * Inflating and unfiltering cost time and memory in proportion to the
 * declared pixels: this runs in the PDF worker (the image inspection job and
 * the seal), never on a request's thread. No dependencies beyond node:zlib.
 */

import { inflateSync } from 'node:zlib';

export type PngScanlines =
  | {
      ok: true;
      width: number;
      height: number;
      bitDepth: number;
      colorType: number;
      /** Bytes in one row of `data`: ceil(width x channels x depth / 8). */
      bytesPerRow: number;
      /** `height` rows of `bytesPerRow` unfiltered sample bytes, top to bottom, with no filter bytes. */
      data: Uint8Array;
      /** PLTE's data (colour type 3: always there). */
      palette?: Uint8Array;
      /** tRNS's data, where the file has one that means something (types 0, 2 and 3). */
      transparency?: Uint8Array;
      /** The file holds nothing but IHDR, IDAT and IEND. */
      plain: boolean;
      /** Adam7. */
      interlaced: boolean;
    }
  | { ok: false; detail: string };

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CHANNELS: Record<number, { channels: number; depths: number[] }> = {
  0: { channels: 1, depths: [1, 2, 4, 8, 16] },
  2: { channels: 3, depths: [8, 16] },
  3: { channels: 1, depths: [1, 2, 4, 8] },
  4: { channels: 2, depths: [8, 16] },
  6: { channels: 4, depths: [8, 16] },
};

const ANIMATION_CHUNKS = new Set(['acTL', 'fcTL', 'fdAT']);
/** Chunks whose CRC must be right: the ones that decide what is drawn. */
const CHECKED_CHUNKS = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);

// Adam7: the first row and column of each pass, and the step between them.
const PASS_ROW = [0, 0, 4, 0, 2, 0, 1];
const PASS_COL = [0, 4, 0, 2, 0, 1, 0];
const PASS_ROW_STEP = [8, 8, 8, 4, 4, 2, 2];
const PASS_COL_STEP = [8, 8, 4, 4, 2, 2, 1];

let crcTable: Uint32Array | undefined;
/** CRC-32 as PNG uses it, over `buf[start, end)`. (zlib.crc32 needs a newer Node than the app requires.) */
export function crc32(buf: Uint8Array, start: number, end: number): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** The rows and columns of one Adam7 pass of a `width` x `height` image. */
function passSize(pass: number, width: number, height: number): { rows: number; cols: number } {
  const rows = Math.max(0, Math.ceil((height - PASS_ROW[pass]!) / PASS_ROW_STEP[pass]!));
  const cols = Math.max(0, Math.ceil((width - PASS_COL[pass]!) / PASS_COL_STEP[pass]!));
  return { rows, cols };
}

/**
 * Undo the filters of `rows` scanlines of `rowBytes` bytes each, in place in
 * `raw` from `at` (each preceded by its filter byte), writing the plain
 * rows to `out` from `outAt`. False for a filter byte that is not 0 to 4.
 */
function unfilter(
  raw: Uint8Array,
  at: number,
  rows: number,
  rowBytes: number,
  pixelBytes: number,
  out: Uint8Array,
  outAt: number,
): boolean {
  for (let y = 0; y < rows; y++) {
    const filter = raw[at + y * (rowBytes + 1)]!;
    if (filter > 4) return false;
    const src = at + y * (rowBytes + 1) + 1;
    const dst = outAt + y * rowBytes;
    if (filter === 0) {
      out.set(raw.subarray(src, src + rowBytes), dst);
      continue;
    }
    const up = y === 0 ? -1 : dst - rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const a = x >= pixelBytes ? out[dst + x - pixelBytes]! : 0;
      const b = up >= 0 ? out[up + x]! : 0;
      let predicted = 0;
      if (filter === 1) predicted = a;
      else if (filter === 2) predicted = b;
      else if (filter === 3) predicted = (a + b) >>> 1;
      else if (filter === 4) {
        const c = up >= 0 && x >= pixelBytes ? out[up + x - pixelBytes]! : 0;
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        predicted = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[dst + x] = (raw[src + x]! + predicted) & 0xff;
    }
  }
  return true;
}

export function readPngScanlines(buf: Buffer): PngScanlines {
  const bad = (detail: string): PngScanlines => ({ ok: false, detail });
  if (buf.length < 8 + 25 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return bad('not a png');
  if (buf.readUInt32BE(8) !== 13 || buf.toString('latin1', 12, 16) !== 'IHDR') return bad('png has no IHDR chunk');
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24]!;
  const colorType = buf[25]!;
  const interlace = buf[28]!;
  const layout = CHANNELS[colorType];
  if (width === 0 || height === 0) return bad('png declares a zero dimension');
  if (!layout || !layout.depths.includes(bitDepth) || buf[26] !== 0 || buf[27] !== 0 || interlace > 1) {
    return bad('png IHDR has an invalid colour type, depth, or method');
  }

  // The chunks.
  const idat: Buffer[] = [];
  let palette: Buffer | undefined;
  let transparency: Buffer | undefined;
  let ended = false;
  let previous = '';
  let plain = true;
  for (let offset = 8; offset + 8 <= buf.length; ) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('latin1', offset + 4, offset + 8);
    const dataEnd = offset + 8 + length;
    if (dataEnd + 4 > buf.length) return bad(`png chunk ${type} overruns the file`);
    if (ANIMATION_CHUNKS.has(type)) return bad('animated png is not supported');
    if (CHECKED_CHUNKS.has(type) && crc32(buf, offset + 4, dataEnd) !== buf.readUInt32BE(dataEnd)) {
      return bad(`png chunk ${type} has a wrong CRC`);
    }
    const data = buf.subarray(offset + 8, dataEnd);
    if (type !== 'IHDR' && type !== 'IDAT' && type !== 'IEND') plain = false;
    if (type === 'IHDR') {
      if (offset !== 8) return bad('png has more than one IHDR chunk');
    } else if (type === 'PLTE') {
      if (palette) return bad('png has more than one PLTE chunk');
      if (idat.length > 0) return bad('png PLTE chunk comes after the image data');
      if (length === 0 || length % 3 !== 0 || length > 768) return bad('png PLTE chunk has an invalid length');
      palette = data;
    } else if (type === 'tRNS') {
      if (transparency) return bad('png has more than one tRNS chunk');
      if (idat.length > 0) return bad('png tRNS chunk comes after the image data');
      transparency = data;
    } else if (type === 'hIST') {
      // UPNG reads the palette's length here, and throws without one.
      if (!palette) return bad('png hIST chunk comes without a palette');
    } else if (type === 'IDAT') {
      if (idat.length > 0 && previous !== 'IDAT') return bad('png image data is split by another chunk');
      idat.push(data);
    } else if (type === 'IEND') {
      if (length !== 0) return bad('png IEND chunk is not empty');
      ended = true;
      break;
    }
    previous = type;
    offset = dataEnd + 4;
  }
  if (!ended) return bad('png has no IEND chunk');
  if (idat.length === 0) return bad('png has no image data');
  if (colorType === 3 && !palette) return bad('png has no palette');
  if (transparency) {
    if (colorType === 3 && transparency.length > palette!.length / 3) return bad('png tRNS is longer than the palette');
    if (colorType === 0 && transparency.length !== 2) return bad('png tRNS has an invalid length');
    if (colorType === 2 && transparency.length !== 6) return bad('png tRNS has an invalid length');
    // A key with bits the depth has no room for: some readers mask them off
    // and some compare them, so the same file is transparent in different
    // places in different viewers.
    if (colorType === 0 || colorType === 2) {
      for (let at = 0; at < transparency.length; at += 2) {
        if (((transparency[at]! << 8) | transparency[at + 1]!) >= 1 << bitDepth) {
          return bad('png tRNS names a value its bit depth cannot hold');
        }
      }
    }
  }

  // The image data: one whole zlib stream of exactly the declared size.
  const pixelBits = layout.channels * bitDepth;
  const pixelBytes = Math.max(1, pixelBits >> 3);
  const bytesPerRow = Math.ceil((width * pixelBits) / 8);
  let expected = 0;
  if (interlace === 0) expected = (bytesPerRow + 1) * height;
  else {
    for (let pass = 0; pass < 7; pass++) {
      const { rows, cols } = passSize(pass, width, height);
      if (rows > 0 && cols > 0) expected += rows * (1 + Math.ceil((cols * pixelBits) / 8));
    }
  }
  let raw: Buffer;
  try {
    // Z_FINISH (the default): a stream without its final block or checksum
    // is an error, as is one that inflates past `expected`.
    raw = inflateSync(idat.length === 1 ? idat[0]! : Buffer.concat(idat), { maxOutputLength: expected });
  } catch {
    return bad('png image data is not a complete zlib stream of the declared size');
  }
  if (raw.length !== expected) return bad('png image data is shorter than the declared size');

  // Unfilter, and for an interlaced image put each pass's pixels in place.
  const data = new Uint8Array(bytesPerRow * height);
  if (interlace === 0) {
    if (!unfilter(raw, 0, height, bytesPerRow, pixelBytes, data, 0)) return bad('png scanline has an invalid filter byte');
  } else {
    let at = 0;
    for (let pass = 0; pass < 7; pass++) {
      const { rows, cols } = passSize(pass, width, height);
      if (rows === 0 || cols === 0) continue;
      const passRowBytes = Math.ceil((cols * pixelBits) / 8);
      const plain = new Uint8Array(rows * passRowBytes);
      if (!unfilter(raw, at, rows, passRowBytes, pixelBytes, plain, 0)) return bad('png scanline has an invalid filter byte');
      at += rows * (1 + passRowBytes);
      for (let y = 0; y < rows; y++) {
        const row = PASS_ROW[pass]! + y * PASS_ROW_STEP[pass]!;
        for (let x = 0; x < cols; x++) {
          const col = PASS_COL[pass]! + x * PASS_COL_STEP[pass]!;
          if (pixelBits >= 8) {
            const from = y * passRowBytes + x * pixelBytes;
            const to = row * bytesPerRow + col * pixelBytes;
            for (let k = 0; k < pixelBytes; k++) data[to + k] = plain[from + k]!;
          } else {
            const fromBit = x * pixelBits;
            const value = (plain[y * passRowBytes + (fromBit >> 3)]! >> (8 - pixelBits - (fromBit & 7))) & ((1 << pixelBits) - 1);
            const toBit = col * pixelBits;
            const to = row * bytesPerRow + (toBit >> 3);
            data[to] = data[to]! | (value << (8 - pixelBits - (toBit & 7)));
          }
        }
      }
    }
  }

  // Every palette index names an entry.
  if (colorType === 3) {
    const entries = palette!.length / 3;
    if (entries < 1 << bitDepth) {
      const mask = (1 << bitDepth) - 1;
      for (let y = 0; y < height; y++) {
        const rowAt = y * bytesPerRow;
        for (let x = 0; x < width; x++) {
          const bit = x * bitDepth;
          const index = bitDepth === 8 ? data[rowAt + x]! : (data[rowAt + (bit >> 3)]! >> (8 - bitDepth - (bit & 7))) & mask;
          if (index >= entries) return bad('png pixel names a colour the palette does not have');
        }
      }
    }
  }
  return {
    ok: true,
    width,
    height,
    bitDepth,
    colorType,
    bytesPerRow,
    data,
    palette,
    // On grey with alpha and RGBA a tRNS means nothing and is not applied.
    transparency: colorType === 4 || colorType === 6 ? undefined : transparency,
    plain,
    interlaced: interlace === 1,
  };
}
