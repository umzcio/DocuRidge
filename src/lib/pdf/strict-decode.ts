/**
 * Flate and LZW data as PDFium reads it, set against what pdf.js reads.
 *
 * pdf-lib's decoders are ports of pdf.js's, and both are lenient: a Flate
 * back-reference to before the start of the output copies zeros, a Huffman
 * code set that is incomplete or over-subscribed is used as it stands, an
 * LZW code no table entry stands for repeats the last string. PDFium
 * inflates with zlib, which stops at the first of these and keeps what came
 * out before it (`FlateUncompress`, and row by row for an image, the rows
 * after the error zero-filled), and its own LZW reader gives up on the
 * stream altogether, after which PDFium draws the stream's stored bytes
 * as if they were its data. One stream then holds two documents: the signer
 * sees pdf.js's, relying parties in Chrome or Edge see PDFium's.
 *
 * So each Flate or LZW stage of a stream in a canonical copy is read both
 * ways and the two readings must agree (`flateReadsAlike`, `lzwReadsAlike`):
 * in full, or, for an image's last stage, in the bytes the image is drawn
 * from. Nothing is rewritten: a stream is refused or kept as it is.
 *
 * zlib here is Node's, the same library PDFium is built with, called the
 * same way (zlib-wrapped, a 32 KiB window, a sync flush at the end of the
 * input, so data that merely stops yields what it holds). Node hands over
 * no output from a call into zlib that ends in an error, so how much PDFium
 * kept before one is not asked: the stream is refused, save where the error
 * provably comes after all the output (see `flateReadsAlike`).
 *
 * Worker-side leaf: node:zlib only. The caller charges what these put out
 * to its decode budget (decode-limits.ts).
 */

import { constants, createInflate, createInflateRaw, inflateRawSync, inflateSync, type Inflate, type InflateRaw } from 'node:zlib';

/** What a strict reading found, and the bytes it put out (for the caller's decode budget). */
export interface StrictReading {
  /** Whether PDFium's reading holds exactly the bytes pdf.js's does, as far as they were compared. */
  alike: boolean;
  /** Bytes the strict decoder put out. */
  bytes: number;
}

/** A reading, and zlib's message when it stopped on an error before the comparison was settled. */
type Inflated = StrictReading & { error?: string };

/** zlib's message for a checksum that does not match complete data. */
const INCORRECT_DATA_CHECK = 'incorrect data check';
/** Output up to this size is inflated in one synchronous call; past it, in chunks compared as they come. */
const SYNC_INFLATE_BYTES = 4 * 1024 * 1024;
/** Deflate's best ratio: a stored bit per 258-byte match, about 1032 to 1. */
const MAX_INFLATE_RATIO = 1032;
/** The most one chunk of a streamed inflate holds. */
const INFLATE_CHUNK_BYTES = 1024 * 1024;
/** An error zlib reports within this many bytes of the end of a stream may come after all its output. */
const TAIL_BYTES = 8;

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && Buffer.compare(a, b) === 0;

const messageOf = (err: unknown): string => (err instanceof Error && err.message) || 'zlib error';

/**
 * Whether zlib inflates `data` to `expected`, the bytes pdf.js decodes from
 * it. With `whole`, zlib's output must be exactly `expected`, to where the
 * data or its zlib stream ends; without, it must begin with `expected` and
 * may go on (an image is drawn from the first bytes its dictionary sizes,
 * and neither viewer reads past them). An error zlib reports before the
 * comparison is settled is a difference, with two exceptions, in both of
 * which PDFium keeps exactly the bytes compared:
 *
 *   - a wrong checksum after complete data (`incorrect data check`), which
 *     zlib reports last, PDFium ignores and pdf.js never reads: the data is
 *     then inflated raw, which gives the same bytes without the check;
 *   - an error in the stream's last TAIL_BYTES bytes that comes after all
 *     the output: the empty stored block with a bad length that some writers
 *     end a stream with, which pdf.js reads as its end. It is found by
 *     inflating the data without those bytes. If zlib then reports nothing
 *     and puts out `expected`, it put out as much before the error, and no
 *     more: pdf.js decodes at least what zlib does of the same data.
 */
export async function flateReadsAlike(data: Uint8Array, expected: Uint8Array, whole: boolean): Promise<StrictReading> {
  let bytes = 0;
  for (let cut = 0; cut <= TAIL_BYTES && cut < data.length; cut++) {
    const reading = await inflated(cut === 0 ? data : data.subarray(0, data.length - cut), expected, whole);
    bytes += reading.bytes;
    if (reading.error === undefined) return { alike: reading.alike, bytes };
    // The error came with too little out for the call that failed to have
    // held the rest of `expected`: it is no error at the stream's end.
    if (reading.bytes + INFLATE_CHUNK_BYTES < expected.length) break;
  }
  return { alike: false, bytes };
}

/** One reading of `data`: at once when it is small, else in chunks; a wrong checksum is read past. */
async function inflated(data: Uint8Array, expected: Uint8Array, whole: boolean): Promise<Inflated> {
  const atOnce = inflateAtOnce(data, expected, whole, false);
  if (atOnce) return atOnce;
  const first = await inflateCompared(() => createInflate(streamOptions(expected)), data, expected, whole);
  if (first.error !== INCORRECT_DATA_CHECK) return first;
  const raw = await inflateCompared(() => createInflateRaw(streamOptions(expected)), data.subarray(2), expected, whole);
  return { ...raw, bytes: first.bytes + raw.bytes };
}

const streamOptions = (expected: Uint8Array) => ({
  finishFlush: constants.Z_SYNC_FLUSH,
  chunkSize: Math.min(INFLATE_CHUNK_BYTES, Math.max(1024, expected.length + 1)),
});

/**
 * `inflated` in one synchronous call, for data that cannot inflate past
 * SYNC_INFLATE_BYTES (most streams: a call into zlib's thread pool costs
 * more than inflating them). Undefined when the data could.
 */
function inflateAtOnce(data: Uint8Array, expected: Uint8Array, whole: boolean, raw: boolean): Inflated | undefined {
  // With `whole`, one byte past `expected` is enough to tell that zlib puts out more.
  const most = whole ? expected.length + 1 : data.length * MAX_INFLATE_RATIO;
  if (most > SYNC_INFLATE_BYTES) return undefined;
  try {
    const options = { finishFlush: constants.Z_SYNC_FLUSH, maxOutputLength: most };
    const out = raw ? inflateRawSync(data.subarray(2), options) : inflateSync(data, options);
    const alike = whole ? sameBytes(out, expected) : out.length >= expected.length && sameBytes(out.subarray(0, expected.length), expected);
    return { alike, bytes: out.length };
  } catch (err) {
    // More output than pdf.js decodes.
    if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') return { alike: false, bytes: most };
    if (!raw && messageOf(err) === INCORRECT_DATA_CHECK) {
      const again = inflateAtOnce(data, expected, whole, true);
      return again && { ...again, bytes: expected.length + again.bytes };
    }
    return { alike: false, bytes: expected.length, error: messageOf(err) };
  }
}

/**
 * Inflate `data` in chunks, comparing each with `expected` as it comes and
 * stopping at the first difference, or, unless `whole`, once all of
 * `expected` has been matched. `error` can come with less matched than zlib
 * put out: the output of the call that failed is lost.
 */
function inflateCompared(
  make: () => Inflate | InflateRaw, data: Uint8Array, expected: Uint8Array, whole: boolean,
): Promise<Inflated> {
  return new Promise((resolve) => {
    const inflate = make();
    let matched = 0;
    let bytes = 0;
    let settled = false;
    const settle = (alike: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      inflate.destroy();
      resolve({ alike, bytes, ...(error !== undefined ? { error } : {}) });
    };
    if (!whole && expected.length === 0) {
      settle(true);
      return;
    }
    inflate.on('data', (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      const take = Math.min(chunk.length, expected.length - matched);
      if (Buffer.compare(chunk.subarray(0, take), expected.subarray(matched, matched + take)) !== 0) return settle(false);
      matched += take;
      if (whole ? take < chunk.length : matched === expected.length) settle(!whole);
    });
    inflate.on('error', (err) => settle(false, messageOf(err)));
    inflate.on('end', () => settle(matched === expected.length));
    inflate.end(data);
  });
}

/** How an inline image's Flate data ends, for the check of where the image ends (stream-data-check.ts). */
export interface FlateEnd {
  /** The inflated bytes. */
  out: Uint8Array;
  /** Bytes of the input the zlib stream takes, checksum included. */
  consumed: number;
}

/**
 * Inflate a zlib stream that must be complete and sound, with whatever
 * follows it left unread: the stream's output and the input bytes it takes,
 * or undefined when zlib reports any error (a wrong checksum included), the
 * stream does not end within `data`, or it puts out more than `maxOutput`
 * bytes. PDFium sizes an inline image's Flate data by what zlib consumes.
 */
export function inflateToEnd(data: Uint8Array, maxOutput: number): FlateEnd | undefined {
  try {
    const { buffer, engine } = inflateSync(data, { info: true, maxOutputLength: maxOutput }) as unknown as {
      buffer: Buffer; engine: { bytesWritten: number };
    };
    return { out: buffer, consumed: engine.bytesWritten };
  } catch {
    return undefined;
  }
}

/** What `lzwReadsAlike` made of LZW data. */
export interface LzwReading extends StrictReading {
  /** Bytes of the input read, up to and including the end-of-data code; undefined when the data has none. */
  consumed?: number;
}

const LZW_CLEAR = 256;
const LZW_END = 257;
const LZW_TABLE = 4096;

/**
 * Whether PDFium's LZW reader (`CLZWDecoder`) decodes `data` to `expected`,
 * the bytes pdf.js decodes from it, under /EarlyChange `early`: in full
 * with `whole`, else as far as `expected` goes. Data is a difference
 * wherever the two readers could part ways, whatever they then put out:
 *
 *   - a code of 258 or more with no code before it (at the start, or after a
 *     clear): PDFium gives up on the stream and draws from its stored bytes,
 *     pdf.js repeats a stale byte and reads on;
 *   - a code past the next free table entry: no table has it;
 *   - no output at all: PDFium counts that as a failure too, and draws from
 *     the stored bytes, so operators hidden after an end-of-data code would
 *     run there alone;
 *   - data that stops without an end-of-data code, when `whole`: pdf.js
 *     pads what it decoded with zero bytes to the end of its 512-code
 *     block, PDFium does not.
 *
 * Sound data (literals, table codes, the next free entry, a clear, an end)
 * is read as both read it: codes widen at 512, 1024 and 2048 entries less
 * `early`, and a full table stays at twelve bits.
 */
export function lzwReadsAlike(data: Uint8Array, early: 0 | 1, expected: Uint8Array, whole: boolean): LzwReading {
  const prefix = new Uint16Array(LZW_TABLE);
  const suffix = new Uint8Array(LZW_TABLE);
  const lengths = new Uint16Array(LZW_TABLE);
  for (let i = 0; i < 256; i++) {
    suffix[i] = i;
    lengths[i] = 1;
  }
  const stack = new Uint8Array(LZW_TABLE + 1);
  const bits = data.length * 8;
  let position = 0;
  let width = 9;
  let next = 258;
  let previous = -1;
  let matched = 0;
  let bytes = 0;
  const differs = (): LzwReading => ({ alike: false, bytes });
  if (!whole && expected.length === 0) return { alike: true, bytes };
  while (position + width <= bits) {
    // The next `width` bits, most significant first.
    let code = 0;
    for (let need = width; need > 0;) {
      const available = 8 - (position & 7);
      const take = Math.min(need, available);
      code = (code << take) | ((data[position >> 3]! >> (available - take)) & ((1 << take) - 1));
      position += take;
      need -= take;
    }
    if (code === LZW_CLEAR) {
      width = 9;
      next = 258;
      previous = -1;
      continue;
    }
    if (code === LZW_END) {
      return { alike: bytes > 0 && matched === expected.length, bytes, consumed: Math.ceil(position / 8) };
    }
    let length: number;
    if (code < 256 || code < next) {
      length = lengths[code]!;
      for (let i = length - 1, c = code; i >= 0; i--, c = prefix[c]!) stack[i] = suffix[c]!;
    } else if (code === next && previous >= 0) {
      // The entry being defined: the previous string and its own first byte.
      length = lengths[previous]! + 1;
      for (let i = length - 2, c = previous; i >= 0; i--, c = prefix[c]!) stack[i] = suffix[c]!;
      stack[length - 1] = stack[0]!;
    } else {
      return differs();
    }
    if (previous >= 0) {
      if (next < LZW_TABLE) {
        prefix[next] = previous;
        suffix[next] = stack[0]!;
        lengths[next] = lengths[previous]! + 1;
      }
      next++;
      const entries = next + early;
      if (entries === 512) width = 10;
      else if (entries === 1024) width = 11;
      else if (entries === 2048) width = 12;
    }
    previous = code;
    bytes += length;
    const take = Math.min(length, expected.length - matched);
    for (let i = 0; i < take; i++) if (stack[i] !== expected[matched + i]) return differs();
    matched += take;
    // More than pdf.js decodes, or all that was to be compared.
    if (take < length) return whole ? differs() : { alike: true, bytes };
    if (!whole && matched === expected.length) return { alike: true, bytes };
  }
  // The data stopped with no end-of-data code.
  return { alike: !whole && bytes > 0 && matched === expected.length, bytes };
}
