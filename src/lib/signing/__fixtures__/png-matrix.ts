import { deflateSync } from 'node:zlib';
import { pngChunk } from './images';

/**
 * A PNG encoder for tests that writes every layout the format has (colour
 * type, depth, Adam7, each filter), and a set of files damaged in every way
 * a decoder might trip on. Samples come from a fixed pseudo-random sequence,
 * so files are the same on every run.
 */

export interface PngSpec {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlace?: 0 | 1;
  /** One filter for every scanline, or 'mixed' to cycle through all five. */
  filter?: 0 | 1 | 2 | 3 | 4 | 'mixed';
  /** Palette entries (colour type 3); defaults to as many as the depth can index. */
  paletteEntries?: number;
  /** A tRNS chunk's data. */
  trns?: Buffer;
  /** Pixels (by index, row by row) forced to a sample value, so that a transparent key is sure to occur. */
  force?: Array<[pixel: number, samples: number[]]>;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const PASSES = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

function random(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s >>> 24;
  };
}

/** The image as plain rows: `height` rows of ceil(width x bits / 8) sample bytes, padding bits zero. */
export function plainRows(spec: PngSpec): Uint8Array {
  const bits = CHANNELS[spec.colorType]! * spec.bitDepth;
  const rowBytes = Math.ceil((spec.width * bits) / 8);
  const rows = new Uint8Array(rowBytes * spec.height);
  const next = random(spec.width * 7919 + spec.height * 104729 + spec.bitDepth * 31 + spec.colorType);
  const entries = spec.paletteEntries ?? 1 << spec.bitDepth;
  for (let y = 0; y < spec.height; y++) {
    for (let x = 0; x < spec.width; x++) {
      if (bits >= 8) {
        for (let k = 0; k < bits / 8; k++) {
          // A smooth part and a noisy part, so every filter has something to predict.
          const value = spec.colorType === 3 ? next() % entries : (x * 9 + y * 5 + k * 40 + (next() & 7)) & 0xff;
          rows[y * rowBytes + x * (bits / 8) + k] = value;
        }
      } else {
        const limit = spec.colorType === 3 ? entries : 1 << bits;
        const value = next() % limit;
        const bit = x * bits;
        const at = y * rowBytes + (bit >> 3);
        rows[at] = rows[at]! | (value << (8 - bits - (bit & 7)));
      }
    }
  }
  for (const [pixel, samples] of spec.force ?? []) {
    const x = pixel % spec.width;
    const y = Math.floor(pixel / spec.width);
    if (y >= spec.height) continue;
    if (bits >= 8) {
      const bytesPerSample = spec.bitDepth / 8;
      samples.forEach((sample, k) => {
        const at = y * rowBytes + x * (bits / 8) + k * bytesPerSample;
        if (bytesPerSample === 2) {
          rows[at] = sample >> 8;
          rows[at + 1] = sample & 0xff;
        } else rows[at] = sample;
      });
    } else {
      const bit = x * bits;
      const at = y * rowBytes + (bit >> 3);
      const shift = 8 - bits - (bit & 7);
      rows[at] = (rows[at]! & ~(((1 << bits) - 1) << shift)) | (samples[0]! << shift);
    }
  }
  return rows;
}

function filterRows(plain: Uint8Array, rows: number, rowBytes: number, pixelBytes: number, filter: PngSpec['filter'], out: number[]): void {
  for (let y = 0; y < rows; y++) {
    const type = filter === 'mixed' ? y % 5 : (filter ?? 0);
    out.push(type);
    for (let x = 0; x < rowBytes; x++) {
      const value = plain[y * rowBytes + x]!;
      const a = x >= pixelBytes ? plain[y * rowBytes + x - pixelBytes]! : 0;
      const b = y > 0 ? plain[(y - 1) * rowBytes + x]! : 0;
      const c = y > 0 && x >= pixelBytes ? plain[(y - 1) * rowBytes + x - pixelBytes]! : 0;
      let predicted = 0;
      if (type === 1) predicted = a;
      else if (type === 2) predicted = b;
      else if (type === 3) predicted = (a + b) >>> 1;
      else if (type === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        predicted = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out.push((value - predicted) & 0xff);
    }
  }
}

/** The filtered scanlines (with their filter bytes) a PNG of `spec` holds, before compression. */
export function rawScanlines(spec: PngSpec, plain: Uint8Array = plainRows(spec)): Buffer {
  const bits = CHANNELS[spec.colorType]! * spec.bitDepth;
  const pixelBytes = Math.max(1, bits >> 3);
  const rowBytes = Math.ceil((spec.width * bits) / 8);
  const out: number[] = [];
  if (!spec.interlace) {
    filterRows(plain, spec.height, rowBytes, pixelBytes, spec.filter, out);
    return Buffer.from(out);
  }
  for (const [x0, y0, dx, dy] of PASSES) {
    const cols = Math.max(0, Math.ceil((spec.width - x0) / dx));
    const rows = Math.max(0, Math.ceil((spec.height - y0) / dy));
    if (cols === 0 || rows === 0) continue;
    const passRowBytes = Math.ceil((cols * bits) / 8);
    const pass = new Uint8Array(rows * passRowBytes);
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const col = x0 + x * dx;
        const row = y0 + y * dy;
        if (bits >= 8) {
          for (let k = 0; k < pixelBytes; k++) pass[y * passRowBytes + x * pixelBytes + k] = plain[row * rowBytes + col * pixelBytes + k]!;
        } else {
          const fromBit = col * bits;
          const value = (plain[row * rowBytes + (fromBit >> 3)]! >> (8 - bits - (fromBit & 7))) & ((1 << bits) - 1);
          const toBit = x * bits;
          const at = y * passRowBytes + (toBit >> 3);
          pass[at] = pass[at]! | (value << (8 - bits - (toBit & 7)));
        }
      }
    }
    filterRows(pass, rows, passRowBytes, pixelBytes, spec.filter, out);
  }
  return Buffer.from(out);
}

export function ihdrChunk(spec: PngSpec): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(spec.width, 0);
  ihdr.writeUInt32BE(spec.height, 4);
  ihdr[8] = spec.bitDepth;
  ihdr[9] = spec.colorType;
  ihdr[12] = spec.interlace ?? 0;
  return pngChunk('IHDR', ihdr);
}

export function paletteChunk(entries: number): Buffer {
  const next = random(entries);
  return pngChunk('PLTE', Buffer.from(Array.from({ length: entries * 3 }, () => next())));
}

/** Assemble a PNG from chunks (after the signature); an IEND is added unless `end` is false. */
export function pngOf(chunks: Buffer[], end = true): Buffer {
  return Buffer.concat([SIGNATURE, ...chunks, ...(end ? [pngChunk('IEND', Buffer.alloc(0))] : [])]);
}

/** A valid PNG of `spec`. */
export function encodePng(spec: PngSpec, plain?: Uint8Array): Buffer {
  const chunks = [ihdrChunk(spec)];
  if (spec.colorType === 3) chunks.push(paletteChunk(spec.paletteEntries ?? 1 << spec.bitDepth));
  if (spec.trns) chunks.push(pngChunk('tRNS', spec.trns));
  chunks.push(pngChunk('IDAT', deflateSync(rawScanlines(spec, plain))));
  return pngOf(chunks);
}

const LAYOUTS: Array<[number, number]> = [
  [0, 1], [0, 2], [0, 4], [0, 8], [0, 16],
  [2, 8], [2, 16],
  [3, 1], [3, 2], [3, 4], [3, 8],
  [4, 8], [4, 16],
  [6, 8], [6, 16],
];
const SIZES: Array<[number, number]> = [[1, 1], [3, 2], [9, 1], [1, 9], [13, 11], [33, 17]];
const FILTERS: Array<PngSpec['filter']> = [0, 1, 2, 3, 4, 'mixed'];

/** Every layout x size x filter, plain and interlaced: valid files, by construction. */
export function validPngs(): Array<{ name: string; spec: PngSpec }> {
  const out: Array<{ name: string; spec: PngSpec }> = [];
  for (const [colorType, bitDepth] of LAYOUTS) {
    for (const [width, height] of SIZES) {
      for (const filter of FILTERS) {
        for (const interlace of [0, 1] as const) {
          out.push({
            name: `type ${colorType} depth ${bitDepth} ${width}x${height} filter ${filter}${interlace ? ' interlaced' : ''}`,
            spec: { width, height, bitDepth, colorType, filter, interlace },
          });
        }
      }
    }
  }
  // Transparency: every colour type and depth that can carry a tRNS, with keys of 0, the
  // largest value, and one from the middle, each made to occur in the image (and not to
  // occur everywhere), plain and interlaced.
  const key16 = (value: number) => [value >> 8, value & 0xff];
  for (const interlace of [0, 1] as const) {
    for (const bitDepth of [1, 2, 4, 8, 16]) {
      const max = (1 << bitDepth) - 1;
      for (const key of [...new Set([0, max, max >> 1])]) {
        out.push({
          name: `grey ${bitDepth} with tRNS key ${key}${interlace ? ' interlaced' : ''}`,
          spec: {
            width: 13, height: 11, bitDepth, colorType: 0, interlace, filter: 'mixed', trns: Buffer.from(key16(key)),
            force: [[0, [key]], [1, [key === 0 ? max : 0]], [70, [key]], [142, [key]]],
          },
        });
      }
    }
    for (const bitDepth of [8, 16]) {
      const max = (1 << bitDepth) - 1;
      for (const key of [[0, 0, 0], [max, max, max], [max, 0, max >> 1]]) {
        out.push({
          name: `rgb ${bitDepth} with tRNS key ${key.join('/')}${interlace ? ' interlaced' : ''}`,
          spec: {
            width: 13, height: 11, bitDepth, colorType: 2, interlace, filter: 'mixed', trns: Buffer.from(key.flatMap(key16)),
            // The key itself, and pixels that match it in two channels only.
            force: [[0, key], [1, [key[0]!, key[1]!, key[2]! ^ 1]], [2, [key[0]! ^ 1, key[1]!, key[2]!]], [100, key]],
          },
        });
      }
    }
    for (const bitDepth of [1, 2, 4, 8]) {
      const entries = Math.min(1 << bitDepth, 7);
      for (const alphas of [[0], Array.from({ length: entries }, (_, i) => (i * 97) & 0xff)]) {
        out.push({
          name: `palette ${bitDepth} with ${alphas.length} tRNS entr${alphas.length === 1 ? 'y' : 'ies'}${interlace ? ' interlaced' : ''}`,
          spec: { width: 13, height: 11, bitDepth, colorType: 3, interlace, paletteEntries: entries, trns: Buffer.from(alphas) },
        });
      }
    }
    // Grey with alpha and RGBA, where every alpha value occurs; and with a tRNS chunk, which
    // means nothing on these and is ignored.
    for (const [colorType, bitDepth] of [[4, 8], [4, 16], [6, 8], [6, 16]] as const) {
      const max = (1 << bitDepth) - 1;
      const opaque = colorType === 4 ? [max >> 2, max] : [max, 0, max >> 3, max];
      const clear = colorType === 4 ? [max, 0] : [0, max, 0, 0];
      out.push({
        name: `type ${colorType} depth ${bitDepth} with opaque and clear pixels${interlace ? ' interlaced' : ''}`,
        spec: { width: 13, height: 11, bitDepth, colorType, interlace, filter: 'mixed', force: [[0, opaque], [1, clear], [142, clear]] },
      });
      out.push({
        name: `type ${colorType} depth ${bitDepth} with a tRNS chunk it has no use for${interlace ? ' interlaced' : ''}`,
        spec: { width: 13, height: 11, bitDepth, colorType, interlace, trns: Buffer.alloc(6) },
      });
    }
  }
  out.push({ name: 'palette 8 with a short palette', spec: { width: 13, height: 11, bitDepth: 8, colorType: 3, paletteEntries: 3 } });
  return out;
}

/** Files that are not valid PNGs of what their header declares, each damaged in one way. */
export function damagedPngs(): Array<{ name: string; bytes: Buffer }> {
  const out: Array<{ name: string; bytes: Buffer }> = [];
  const add = (name: string, bytes: Buffer) => out.push({ name, bytes });
  const bases: Array<[string, PngSpec]> = [
    ['rgba 8', { width: 40, height: 20, bitDepth: 8, colorType: 6, filter: 'mixed' }],
    ['rgba 16 interlaced', { width: 21, height: 13, bitDepth: 16, colorType: 6, filter: 'mixed', interlace: 1 }],
    ['palette 4', { width: 21, height: 13, bitDepth: 4, colorType: 3 }],
    ['grey 1 interlaced', { width: 21, height: 13, bitDepth: 1, colorType: 0, interlace: 1 }],
  ];
  for (const [label, spec] of bases) {
    const raw = rawScanlines(spec);
    const zlib = deflateSync(raw);
    const head = [ihdrChunk(spec), ...(spec.colorType === 3 ? [paletteChunk(1 << spec.bitDepth)] : [])];
    const withData = (data: Buffer) => pngOf([...head, pngChunk('IDAT', data)]);
    const whole = withData(zlib);

    // The file cut at every chunk boundary, and inside the image data.
    let offset = 8;
    while (offset < whole.length) {
      const end = offset + 12 + whole.readUInt32BE(offset);
      const type = whole.toString('latin1', offset + 4, offset + 8);
      if (end < whole.length) add(`${label}: file ends after ${type}`, whole.subarray(0, end));
      add(`${label}: file ends inside ${type}`, whole.subarray(0, offset + 8 + Math.floor((end - offset - 12) / 2)));
      offset = end;
    }
    add(`${label}: no IEND`, pngOf([...head, pngChunk('IDAT', zlib)], false));

    // The zlib stream cut short, with the chunks around it whole.
    for (const keep of [0, 1, 2, 3, 8, Math.floor(zlib.length / 2), zlib.length - 5, zlib.length - 4, zlib.length - 1]) {
      if (keep >= 0 && keep < zlib.length) add(`${label}: zlib stream of ${keep} of ${zlib.length} bytes`, withData(zlib.subarray(0, keep)));
    }
    const badSum = Buffer.from(zlib);
    badSum[badSum.length - 1] = badSum[badSum.length - 1]! ^ 0xff;
    add(`${label}: zlib checksum wrong`, withData(badSum));
    const noHeader = Buffer.from(zlib);
    noHeader[0] = 0x00;
    add(`${label}: zlib header wrong`, withData(noHeader));

    // Complete streams of the wrong amount of data.
    const rowLength = spec.interlace ? 9 : 1 + Math.ceil((spec.width * CHANNELS[spec.colorType]! * spec.bitDepth) / 8);
    add(`${label}: half the rows`, withData(deflateSync(raw.subarray(0, Math.floor(raw.length / 2)))));
    add(`${label}: one byte short`, withData(deflateSync(raw.subarray(0, raw.length - 1))));
    add(`${label}: one row short`, withData(deflateSync(raw.subarray(0, raw.length - rowLength))));
    add(`${label}: one byte more`, withData(deflateSync(Buffer.concat([raw, Buffer.from([0])]))));
    add(`${label}: one row more`, withData(deflateSync(Buffer.concat([raw, raw.subarray(0, rowLength)]))));
    add(`${label}: no rows`, withData(deflateSync(Buffer.alloc(0))));

    // Filter bytes no filter has.
    for (const filter of [5, 9, 255]) {
      const bad = Buffer.from(raw);
      bad[0] = filter;
      add(`${label}: first filter byte ${filter}`, withData(deflateSync(bad)));
      const last = Buffer.from(raw);
      last[raw.length - rowLength] = filter;
      if (!spec.interlace) add(`${label}: last filter byte ${filter}`, withData(deflateSync(last)));
    }

    // Chunk faults.
    const badCrc = Buffer.from(whole);
    badCrc[whole.length - 13] = badCrc[whole.length - 13]! ^ 0xff;
    add(`${label}: IDAT CRC wrong`, badCrc);
    const badHeaderCrc = Buffer.from(whole);
    badHeaderCrc[8 + 8 + 13] = badHeaderCrc[8 + 8 + 13]! ^ 0xff;
    add(`${label}: IHDR CRC wrong`, badHeaderCrc);
    add(`${label}: image data split by a text chunk`, pngOf([
      ...head,
      pngChunk('IDAT', zlib.subarray(0, 10)),
      pngChunk('tEXt', Buffer.from('a\0b')),
      pngChunk('IDAT', zlib.subarray(10)),
    ]));
    add(`${label}: second IHDR`, pngOf([...head, ihdrChunk({ ...spec, width: 4000, height: 4000 }), pngChunk('IDAT', zlib)]));
    add(`${label}: animation control chunk`, pngOf([...head, pngChunk('acTL', Buffer.alloc(8)), pngChunk('IDAT', zlib)]));
    add(`${label}: frame chunks`, pngOf([...head, pngChunk('IDAT', zlib), pngChunk('fcTL', Buffer.alloc(26)), pngChunk('fdAT', Buffer.concat([Buffer.alloc(4), zlib]))]));
    add(`${label}: no image data`, pngOf(head));
    add(`${label}: text chunk with no terminator, file ending in it`, Buffer.concat([
      pngOf([...head, pngChunk('IDAT', zlib)], false),
      pngChunk('tEXt', Buffer.alloc(40, 0x41)),
    ]));
    add(`${label}: histogram ahead of any palette`, pngOf([ihdrChunk(spec), pngChunk('hIST', Buffer.alloc(4)), ...head.slice(1), pngChunk('IDAT', zlib)]));
    add(`${label}: IEND with data`, Buffer.concat([pngOf([...head, pngChunk('IDAT', zlib)], false), pngChunk('IEND', Buffer.from('x'))]));
  }

  // Palette faults.
  const indexed: PngSpec = { width: 21, height: 13, bitDepth: 8, colorType: 3, paletteEntries: 4 };
  const indexedData = pngChunk('IDAT', deflateSync(rawScanlines(indexed)));
  add('palette: none', pngOf([ihdrChunk(indexed), indexedData]));
  add('palette: after the image data', pngOf([ihdrChunk(indexed), indexedData, paletteChunk(4)]));
  add('palette: twice', pngOf([ihdrChunk(indexed), paletteChunk(4), paletteChunk(4), indexedData]));
  add('palette: not whole entries', pngOf([ihdrChunk(indexed), pngChunk('PLTE', Buffer.alloc(10)), indexedData]));
  add('palette: empty', pngOf([ihdrChunk(indexed), pngChunk('PLTE', Buffer.alloc(0)), indexedData]));
  add('palette: 257 entries', pngOf([ihdrChunk(indexed), pngChunk('PLTE', Buffer.alloc(771)), indexedData]));
  add('palette: an index past its last entry', pngOf([ihdrChunk(indexed), paletteChunk(3), indexedData]));
  const oneOff = plainRows(indexed);
  oneOff[oneOff.length - 1] = 200;
  add('palette: only the last pixel out of range', pngOf([ihdrChunk(indexed), paletteChunk(4), pngChunk('IDAT', deflateSync(rawScanlines(indexed, oneOff)))]));
  const packed: PngSpec = { width: 21, height: 13, bitDepth: 2, colorType: 3, paletteEntries: 3, interlace: 1 };
  const packedPlain = plainRows(packed);
  packedPlain[0] = packedPlain[0]! | 0xc0;
  add('palette: a 2-bit index past its last entry, interlaced', pngOf([ihdrChunk(packed), paletteChunk(3), pngChunk('IDAT', deflateSync(rawScanlines(packed, packedPlain)))]));

  // Transparency faults.
  add('tRNS: longer than the palette', pngOf([ihdrChunk(indexed), paletteChunk(4), pngChunk('tRNS', Buffer.alloc(5)), indexedData]));
  add('tRNS: after the image data', pngOf([ihdrChunk(indexed), paletteChunk(4), indexedData, pngChunk('tRNS', Buffer.alloc(2))]));
  add('tRNS: twice', pngOf([ihdrChunk(indexed), paletteChunk(4), pngChunk('tRNS', Buffer.alloc(2)), pngChunk('tRNS', Buffer.alloc(2)), indexedData]));
  const grey: PngSpec = { width: 21, height: 13, bitDepth: 8, colorType: 0 };
  add('tRNS: one byte on a grey image', pngOf([ihdrChunk(grey), pngChunk('tRNS', Buffer.alloc(1)), pngChunk('IDAT', deflateSync(rawScanlines(grey)))]));
  const rgb: PngSpec = { width: 21, height: 13, bitDepth: 8, colorType: 2 };
  add('tRNS: two bytes on an RGB image', pngOf([ihdrChunk(rgb), pngChunk('tRNS', Buffer.alloc(2)), pngChunk('IDAT', deflateSync(rawScanlines(rgb)))]));

  // A transparent key with bits its depth has no room for: readers disagree on what it matches.
  for (const [bitDepth, key] of [[1, 2], [2, 4], [4, 0x10], [8, 0x100]] as const) {
    const spec: PngSpec = { width: 21, height: 13, bitDepth, colorType: 0 };
    add(`tRNS: grey ${bitDepth} key ${key} out of range`, pngOf([ihdrChunk(spec), pngChunk('tRNS', Buffer.from([key >> 8, key & 0xff])), pngChunk('IDAT', deflateSync(rawScanlines(spec)))]));
  }
  add('tRNS: rgb 8 key out of range', pngOf([ihdrChunk(rgb), pngChunk('tRNS', Buffer.from([0, 1, 1, 0, 0, 1])), pngChunk('IDAT', deflateSync(rawScanlines(rgb)))]));

  // Header faults.
  const rgba: PngSpec = { width: 8, height: 8, bitDepth: 8, colorType: 6 };
  const rgbaData = pngChunk('IDAT', deflateSync(rawScanlines(rgba)));
  add('header: colour type 5', pngOf([ihdrChunk({ ...rgba, colorType: 5 }), rgbaData]));
  add('header: depth 3', pngOf([ihdrChunk({ ...rgba, bitDepth: 3 }), rgbaData]));
  add('header: zero width', pngOf([ihdrChunk({ ...rgba, width: 0 }), rgbaData]));
  add('header: interlace method 2', pngOf([ihdrChunk({ ...rgba, interlace: 2 as 1 }), rgbaData]));
  add('header: wider than the data', pngOf([ihdrChunk({ ...rgba, width: 9 }), rgbaData]));
  add('header: interlaced, data is not', pngOf([ihdrChunk({ ...rgba, interlace: 1 }), rgbaData]));
  add('not a PNG', Buffer.from('GIF89a and so on, long enough to hold a header of some kind'));
  return out;
}
