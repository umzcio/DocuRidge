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
 * from (and for LZW, which PDFium decodes whole before it draws, in the
 * soundness of every code after them). Nothing is rewritten: a stream is
 * refused or kept as it is.
 *
 * The other filters pdf-lib decodes (ASCIIHex, ASCII85, RunLength) part in
 * fewer places, all of them a matter of which bytes end the data or are
 * skipped, so their data is not decoded twice but held to the form both
 * read alike (`asciiHexReadsAlike`, `ascii85ReadsAlike`,
 * `runLengthReadsAlike`).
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

import { constants, createInflate, createInflateRaw, inflateSync, type Inflate, type InflateRaw } from 'node:zlib';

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
 *     giving zlib the data without those bytes, then each of them in turn
 *     (`inflateStepped`). If zlib has put out `expected` by the last byte it
 *     took without complaint, it put out as much before the error, and no
 *     more: pdf.js decodes at least what zlib does of the same data.
 *
 * The data is inflated once when zlib reports nothing, and at most twice
 * more when it does (in steps, then raw for a wrong checksum that is not at
 * the very end), so `bytes` is never more than three times what one reading
 * puts out.
 */
export async function flateReadsAlike(data: Uint8Array, expected: Uint8Array, whole: boolean): Promise<StrictReading> {
  const atOnce = inflateAtOnce(data, expected, whole);
  if (atOnce && atOnce.error === undefined) return { alike: atOnce.alike, bytes: atOnce.bytes };
  const stepped = await inflateStepped(() => createInflate(streamOptions(expected)), data, expected, whole);
  let bytes = (atOnce?.bytes ?? 0) + stepped.bytes;
  if (stepped.error !== INCORRECT_DATA_CHECK) return { alike: stepped.alike, bytes };
  const raw = await inflateStepped(() => createInflateRaw(streamOptions(expected)), data.subarray(2), expected, whole);
  bytes += raw.bytes;
  return { alike: raw.alike, bytes };
}

const streamOptions = (expected: Uint8Array) => ({
  // Every write is flushed, so what a write put out has been compared before the next is read.
  flush: constants.Z_SYNC_FLUSH,
  finishFlush: constants.Z_SYNC_FLUSH,
  chunkSize: Math.min(INFLATE_CHUNK_BYTES, Math.max(1024, expected.length + 1)),
});

/**
 * One reading in a single synchronous call, for data that cannot inflate
 * past SYNC_INFLATE_BYTES (most streams: a call into zlib's thread pool
 * costs more than inflating them). Undefined when the data could. Any error
 * is left to the reading in steps, which can tell where it came.
 */
function inflateAtOnce(data: Uint8Array, expected: Uint8Array, whole: boolean): Inflated | undefined {
  // With `whole`, one byte past `expected` is enough to tell that zlib puts out more.
  const most = whole ? expected.length + 1 : data.length * MAX_INFLATE_RATIO;
  if (most > SYNC_INFLATE_BYTES) return undefined;
  try {
    const out = inflateSync(data, { finishFlush: constants.Z_SYNC_FLUSH, maxOutputLength: most });
    const alike = whole ? sameBytes(out, expected) : out.length >= expected.length && sameBytes(out.subarray(0, expected.length), expected);
    return { alike, bytes: out.length };
  } catch (err) {
    // More output than pdf.js decodes.
    if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') return { alike: false, bytes: most };
    return { alike: false, bytes: expected.length, error: messageOf(err) };
  }
}

/**
 * Inflate `data` in chunks, comparing each with `expected` as it comes and
 * stopping at the first difference, or, unless `whole`, once all of
 * `expected` has been matched. zlib is given all but the last TAIL_BYTES
 * bytes first, then those one at a time: an error it reports for one of
 * them comes after everything the bytes before it put out, which has been
 * compared by then, so it settles the reading as the end of the data would
 * (no `error`). An error before them is reported as `error`, and can come
 * with less matched than zlib put out: the output of the call that failed
 * is lost.
 */
function inflateStepped(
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
    const head = Math.max(0, data.length - TAIL_BYTES);
    // Whether zlib has taken everything before the last bytes without complaint.
    let headRead = head === 0;
    inflate.on('data', (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      const take = Math.min(chunk.length, expected.length - matched);
      if (Buffer.compare(chunk.subarray(0, take), expected.subarray(matched, matched + take)) !== 0) return settle(false);
      matched += take;
      if (whole ? take < chunk.length : matched === expected.length) settle(!whole);
    });
    inflate.on('error', (err) => (headRead ? settle(matched === expected.length) : settle(false, messageOf(err))));
    inflate.on('end', () => settle(matched === expected.length));
    if (head > 0) {
      inflate.write(data.subarray(0, head), (err) => {
        if (!err) headRead = true;
      });
    }
    for (let i = head; i < data.length; i++) inflate.write(data.subarray(i, i + 1));
    inflate.end();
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

/**
 * Whether ASCIIHex `data` is data pdf.js and PDFium decode to the same
 * bytes. Both skip whatever is not a hex digit and stop at the first `>`;
 * they part only over an odd digit left when the data runs out with no `>`,
 * which PDFium makes a byte of and pdf.js drops.
 */
export function asciiHexReadsAlike(data: Uint8Array): boolean {
  let digits = 0;
  for (const c of data) {
    if (c === 0x3e) return true;
    if ((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66)) digits++;
  }
  return digits % 2 === 0;
}

/**
 * Whether ASCII85 `data` is data pdf.js and PDFium decode to the same bytes.
 * pdf.js stops only at a `~` or the end of the data and takes every other
 * byte for a digit, `z` included once a group has begun; PDFium stops at
 * the first byte that is neither a digit (`!` to `u`), a `z` nor white
 * space, and at a `z` drops the group it was in. So up to the `~` or the
 * end the data may hold only digits, white space both skip (space, tab,
 * carriage return, line feed) and `z` between groups. A last group cut
 * short is filled out the same way by both.
 */
export function ascii85ReadsAlike(data: Uint8Array): boolean {
  let inGroup = 0;
  for (const c of data) {
    if (c === 0x7e) return true;
    if (c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a) continue;
    if (c === 0x7a) {
      if (inGroup !== 0) return false;
    } else if (c >= 0x21 && c <= 0x75) {
      inGroup = (inGroup + 1) % 5;
    } else {
      return false;
    }
  }
  return true;
}

/**
 * Whether RunLength `data` is data pdf.js and PDFium decode to the same
 * bytes: runs that are each whole, up to an end-of-data byte or the end of
 * the data. Of a run cut off, PDFium puts out the full length, filled with
 * zero bytes, where pdf.js ends the data at a length byte with nothing
 * after it.
 */
export function runLengthReadsAlike(data: Uint8Array): boolean {
  for (let i = 0; i < data.length;) {
    const run = data[i]!;
    if (run === 128) return true;
    i += run < 128 ? run + 2 : 2;
    if (i > data.length) return false;
  }
  return true;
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
 * The first two are a difference wherever in the data they stand, past
 * `expected` too: PDFium decodes the whole of an LZW stream before it draws
 * anything from it, an image included, so a fault after the image's last
 * byte still sends it to the stored bytes, where pdf.js, which stops
 * reading once it has the image, never meets it. Without `whole` the bytes
 * are compared as far as `expected` goes and the codes read on to the
 * end-of-data code, or the end of the data, for their soundness alone.
 *
 * Sound data (literals, table codes, the next free entry, a clear, an end)
 * is read as both read it: codes widen at 512, 1024 and 2048 entries less
 * `early`, and a full table stays at twelve bits.
 */
export function lzwReadsAlike(data: Uint8Array, early: 0 | 1, expected: Uint8Array, whole: boolean): LzwReading {
  const lengths = new Uint16Array(LZW_TABLE).fill(1, 0, 256);
  // Where in `expected` each entry's string was last put out. A string is
  // not rebuilt from the table to be compared: once the bytes before it
  // have matched, it is the bytes `expected` holds there, and comparing
  // the two places is one pass over memory, where rebuilding it is two (a
  // page Ghostscript flattens for PDF 1.1 is one LZW image of 145 MB).
  const starts = new Float64Array(LZW_TABLE);
  const pdfjs = Buffer.from(expected.buffer, expected.byteOffset, expected.length);
  const bits = data.length * 8;
  let position = 0;
  let width = 9;
  let next = 258;
  let previous = -1;
  let matched = 0;
  let bytes = 0;
  const differs = (): LzwReading => ({ alike: false, bytes });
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
      return { alike: (bytes > 0 || !whole) && matched === expected.length, bytes, consumed: Math.ceil(position / 8) };
    }
    // The string the code stands for: an entry, or the one being defined
    // (the previous string and its own first byte).
    let length: number;
    if (code < 256 || code < next) {
      length = lengths[code]!;
    } else if (code === next && previous >= 0) {
      length = lengths[previous]! + 1;
    } else {
      return differs();
    }
    // Past `expected`, without `whole`, only the codes are followed.
    const compared = whole || matched < expected.length;
    // Where the string's bytes stand in `expected` already: an entry's
    // where it was defined, and the one being defined where the previous
    // string was just put out, which it repeats with that string's first
    // byte after it (the two places overlap, and the comparison of each
    // byte with the one `length - 1` before it is that string).
    const from = code < 256 ? -1 : code < next ? starts[code]! : matched - (length - 1);
    if (previous >= 0) {
      if (next < LZW_TABLE) {
        lengths[next] = lengths[previous]! + 1;
        // The previous string, and after it the first byte of this one.
        starts[next] = matched - lengths[previous]!;
      }
      next++;
      const entries = next + early;
      if (entries === 512) width = 10;
      else if (entries === 1024) width = 11;
      else if (entries === 2048) width = 12;
    }
    previous = code;
    bytes += length;
    if (!compared) continue;
    const take = Math.min(length, expected.length - matched);
    if (from < 0) {
      if (take > 0 && expected[matched] !== code) return differs();
    } else if (take <= 16) {
      for (let i = 0; i < take; i++) if (expected[from + i] !== expected[matched + i]) return differs();
    } else if (pdfjs.compare(pdfjs, from, from + take, matched, matched + take) !== 0) {
      return differs();
    }
    matched += take;
    // More than pdf.js decodes.
    if (take < length && whole) return differs();
  }
  // The data stopped with no end-of-data code.
  return { alike: !whole && matched === expected.length && (bytes > 0 || expected.length === 0), bytes };
}
