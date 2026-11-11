/**
 * Test fixtures: stream data pdf.js (the signer's view) and PDFium (Chrome,
 * Edge) read differently, and the hand-rolled encoders that make it: Flate
 * and LZW data only a lenient decoder reads on through, images and inline
 * images whose data ends early or in the wrong place. Each PDF is one
 * 600x800 page; where a fixture inks something, it is the square
 * `100 100 200 200 re` (SQUARE_REGION in page pixels).
 *
 * The readings given in comments were measured: pdf.js 4.10 on a canvas,
 * and PDFium through pypdfium2, on the canonical copies the canonicalizer
 * wrote of these files before it refused them.
 */
import { deflateSync } from 'node:zlib';
import { PDFDocument, PDFName, type PDFRef } from 'pdf-lib';

const latin1 = (text: string) => Buffer.from(text, 'latin1');
const save = (doc: PDFDocument) => doc.save({ useObjectStreams: false, updateFieldAppearances: false });

/** The black square, as content. */
export const BLACK_SQUARE = '0 g 100 100 200 200 re f ';
/** Draws the image /Im0 over the square. */
export const DRAW_IMAGE = 'q 200 0 0 200 100 100 cm /Im0 Do Q';

export const filled = (length: number, value: number) => new Uint8Array(length).fill(value);
export const flate = (bytes: Uint8Array) => new Uint8Array(deflateSync(bytes));
/** `bytes` as ASCIIHex, with its end mark. */
export const asciiHex = (bytes: Uint8Array) => latin1(`${Buffer.from(bytes).toString('hex').toUpperCase()}>`);
/** `bytes` as ASCII85, with its end mark unless `end` is false. */
export function ascii85(bytes: Uint8Array, end = true): Uint8Array {
  let out = '';
  for (let i = 0; i < bytes.length; i += 4) {
    const group = bytes.subarray(i, i + 4);
    let value = 0;
    for (let k = 0; k < 4; k++) value = value * 256 + (group[k] ?? 0);
    let digits = '';
    for (let k = 0; k < 5; k++) {
      digits = String.fromCharCode(33 + (value % 85)) + digits;
      value = Math.floor(value / 85);
    }
    out += group.length === 4 && digits === '!!!!!' ? 'z' : digits.slice(0, group.length + 1);
  }
  return latin1(end ? `${out}~>` : out);
}
/** `bytes` as RunLength literal runs, with the end-of-data byte. */
export function runLength(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i += 128) {
    const run = bytes.subarray(i, i + 128);
    out.push(run.length - 1, ...run);
  }
  out.push(128);
  return Uint8Array.from(out);
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (const byte of bytes) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const bigEndian32 = (value: number) => [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const ZLIB_HEADER = [0x78, 0x9c];

/** A deflate bit writer: bits least significant first, Huffman codes most significant first. */
class DeflateBits {
  private readonly out: number[] = [];
  private current = 0;
  private count = 0;
  put(value: number, length: number): void {
    for (let i = 0; i < length; i++) {
      this.current |= ((value >> i) & 1) << this.count;
      if (++this.count === 8) this.flush();
    }
  }
  code(code: number, length: number): void {
    for (let i = length - 1; i >= 0; i--) this.put((code >> i) & 1, 1);
  }
  /** A literal or length symbol of the fixed Huffman code. */
  fixed(symbol: number): void {
    if (symbol < 144) this.code(0x30 + symbol, 8);
    else if (symbol < 256) this.code(0x190 + symbol - 144, 9);
    else if (symbol < 280) this.code(symbol - 256, 7);
    else this.code(0xc0 + symbol - 280, 8);
  }
  done(): number[] {
    if (this.count) this.flush();
    return this.out;
  }
  private flush(): void {
    this.out.push(this.current);
    this.current = 0;
    this.count = 0;
  }
}

/**
 * A zlib stream of one fixed-Huffman block that opens with a match of
 * length 3 at distance 1, before any output, and then holds `rest` as
 * literals. pdf.js copies three zero bytes and reads on; zlib stops with
 * "invalid distance too far back", so PDFium has no output at all. The
 * checksum is that of pdf.js's reading.
 */
export function flateWithEarlyMatch(rest: Uint8Array): Uint8Array {
  const bits = new DeflateBits();
  bits.put(1, 1); // the last block
  bits.put(1, 2); // fixed Huffman codes
  bits.fixed(257); // length 3
  bits.code(0, 5); // distance 1
  for (const byte of rest) bits.fixed(byte);
  bits.fixed(256);
  const read = new Uint8Array(3 + rest.length);
  read.set(rest, 3);
  return Uint8Array.from([...ZLIB_HEADER, ...bits.done(), ...bigEndian32(adler32(read))]);
}

/**
 * A zlib stream of stored blocks holding `data`, none the last, followed by
 * two block headers of the reserved type 3. pdf.js throws at the first
 * ("Unknown block type") and drops what it was decoding; zlib stops there
 * too, and PDFium keeps `data`.
 */
export function flateThenBadBlocks(data: Uint8Array): Uint8Array {
  const out: number[] = [...ZLIB_HEADER];
  for (let offset = 0; offset < data.length; offset += 65535) {
    const block = data.subarray(offset, offset + 65535);
    out.push(0x00, block.length & 255, block.length >> 8, ~block.length & 255, (~block.length >> 8) & 255, ...block);
  }
  const bits = new DeflateBits();
  for (let i = 0; i < 2; i++) {
    bits.put(0, 1);
    bits.put(3, 2);
  }
  return Uint8Array.from([...out, ...bits.done(), 0, 0, 0, 0]);
}

/**
 * A zlib stream of one stored block holding `data`, then a last stored
 * block that is empty and whose length check is zero where it should be
 * 0xffff. Some writers end a stream so: pdf.js takes it as the end (its
 * issue 1277), zlib reports "invalid stored block lengths" after putting out
 * all of `data`, so PDFium has the same bytes.
 */
export function flateWithBadEmptyEnd(data: Uint8Array): Uint8Array {
  return Uint8Array.from([
    ...ZLIB_HEADER, 0x00, data.length & 255, data.length >> 8, ~data.length & 255, (~data.length >> 8) & 255, ...data, 0x01, 0, 0, 0, 0,
  ]);
}

/** `stream` with its checksum's last byte changed. */
export function withWrongChecksum(stream: Uint8Array): Uint8Array {
  const copy = Uint8Array.from(stream);
  copy[copy.length - 1]! ^= 0xff;
  return copy;
}

/** An LZW code writer: codes most significant bit first. */
export class LzwCodes {
  private readonly out: number[] = [];
  private current = 0;
  private count = 0;
  put(code: number, width: number): this {
    for (let i = width - 1; i >= 0; i--) {
      this.current = (this.current << 1) | ((code >> i) & 1);
      if (++this.count === 8) {
        this.out.push(this.current & 255);
        this.current = 0;
        this.count = 0;
      }
    }
    return this;
  }
  done(): Uint8Array {
    if (this.count) this.out.push((this.current << (8 - this.count)) & 255);
    return Uint8Array.from(this.out);
  }
}

const LZW_CLEAR = 256;
const LZW_END = 257;

/**
 * `bytes` as LZW data under /EarlyChange `early`, each byte its own code
 * (no table entry is ever used), with a clear code before the table fills
 * and, unless `end` is false, the end-of-data code.
 */
export function lzwLiterals(bytes: Uint8Array, early: 0 | 1 = 1, end = true): Uint8Array {
  const codes = new LzwCodes();
  let next = 258;
  let width = 9;
  let first = true;
  for (const byte of bytes) {
    if (next + early >= 4000) {
      codes.put(LZW_CLEAR, width);
      next = 258;
      width = 9;
      first = true;
    }
    codes.put(byte, width);
    if (!first) next++;
    first = false;
    if (next + early >= 2048) width = 12;
    else if (next + early >= 1024) width = 11;
    else if (next + early >= 512) width = 10;
  }
  if (end) codes.put(LZW_END, width);
  return codes.done();
}

/**
 * `bytes` as LZW data of literals with a clear code every 200, so that the
 * codes never widen past 9 bits, then the codes of `tail` as they are, then
 * (unless `end` is false) the end-of-data code.
 */
export function lzwThenCodes(bytes: Uint8Array, tail: number[], end = true): Uint8Array {
  const codes = new LzwCodes().put(LZW_CLEAR, 9);
  bytes.forEach((byte, i) => {
    if (i > 0 && i % 200 === 0) codes.put(LZW_CLEAR, 9);
    codes.put(byte, 9);
  });
  for (const code of tail) codes.put(code, 9);
  if (end) codes.put(LZW_END, 9);
  return codes.done();
}

/**
 * `bytes` as LZW data that uses its table (the usual greedy encoding, with
 * a clear code first and when the table fills), under /EarlyChange `early`.
 */
export function lzwEncoded(bytes: Uint8Array, early: 0 | 1 = 1): Uint8Array {
  const codes = new LzwCodes();
  let table = new Map<string, number>();
  let next = 258;
  let width = 9;
  codes.put(LZW_CLEAR, 9);
  let run = '';
  let runCode = -1;
  for (const byte of bytes) {
    const longer = run + String.fromCharCode(byte);
    const known = run === '' ? byte : table.get(longer);
    if (known !== undefined) {
      run = longer;
      runCode = known;
      continue;
    }
    codes.put(runCode, width);
    table.set(longer, next++);
    if (next + early > 4094) {
      codes.put(LZW_CLEAR, width);
      table = new Map();
      next = 258;
      width = 9;
    } else if (next + early > 2048) width = 12;
    else if (next + early > 1024) width = 11;
    else if (next + early > 512) width = 10;
    run = String.fromCharCode(byte);
    runCode = byte;
  }
  if (run !== '') codes.put(runCode, width);
  return codes.put(LZW_END, width).done();
}

/**
 * LZW data two code-width schedules read differently: 253 codes of `head`
 * at nine bits, then ten-bit groups `000ccccccc`. A reader that widens its
 * codes at 511 entries (/EarlyChange 1) reads byte `c` from each group; one
 * that widens a code sooner again (pdf.js under /EarlyChange 2) reads the
 * groups one bit late, as byte `2c`. `total` bytes for the first reader.
 */
export function lzwForEarlyChange2(head: number, c: number, total: number): Uint8Array {
  const codes = new LzwCodes();
  for (let i = 0; i < 253; i++) codes.put(head, 9);
  codes.put(c, 9);
  for (let i = 254; i < total + 4; i++) codes.put(c, 10);
  return codes.put(LZW_END, 10).put(0, 10).put(LZW_END, 10).done();
}

/**
 * LZW data whose first code is 258, a table entry before any exists, then
 * `rest` as literals. pdf.js puts out a stale byte for it and reads on;
 * PDFium's reader fails, and PDFium draws from the stored bytes.
 */
export function lzwStartingInTable(rest: Uint8Array): Uint8Array {
  const codes = new LzwCodes().put(258, 9);
  let next = 258;
  let width = 9;
  for (const byte of rest) {
    codes.put(byte, width);
    next++;
    if (next + 1 >= 1024) width = 11;
    else if (next + 1 >= 512) width = 10;
  }
  return codes.put(LZW_END, width).done();
}

/**
 * LZW data that is only an end-of-data code, followed by `rest` stored as
 * it is. pdf.js decodes nothing; PDFium's reader counts no output as a
 * failure, and PDFium runs the stored bytes, `rest` among them.
 */
export function lzwEndThenStored(rest: Uint8Array): Uint8Array {
  return Uint8Array.from([...new LzwCodes().put(LZW_END, 9).done(), 0x20, ...rest]);
}

/** A 64x64 gray JPEG, all black. */
export const BLACK_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/wAALCABAAEAB'
  + 'AREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkK'
  + 'FhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT'
  + '1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/APyqooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooor/9k=',
  'base64',
);

/** What one page of a fixture is made of. */
interface PageParts {
  content: string | Uint8Array;
  resources?: Record<string, unknown>;
}

/** A stream of `doc` holding `data` under `dict`. */
export function streamOf(doc: PDFDocument, data: string | Uint8Array, dict: Record<string, unknown> = {}): PDFRef {
  return doc.context.register(doc.context.stream(typeof data === 'string' ? latin1(data) : data, dict as never));
}

/** One page running the content, against the resources, that `build` gives. */
export async function pagePdf(build: (doc: PDFDocument) => PageParts): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const { content, resources } = build(doc);
  const page = doc.addPage([600, 800]);
  page.node.set(PDFName.of('Contents'), streamOf(doc, content));
  page.node.set(PDFName.of('Resources'), doc.context.obj((resources ?? {}) as never));
  return save(doc);
}

/** The square drawn as an Image XObject of `data` under `dict`, run by `content` (the image alone unless given). */
export function imagePdf(data: Uint8Array, dict: Record<string, unknown> | ((doc: PDFDocument) => Record<string, unknown>), content = DRAW_IMAGE): Promise<Uint8Array> {
  return pagePdf((doc) => ({
    content,
    resources: { XObject: { Im0: streamOf(doc, data, { Type: 'XObject', Subtype: 'Image', ...(typeof dict === 'function' ? dict(doc) : dict) }) } },
  }));
}

/** A page that runs one Form XObject whose stream data is `data` under `dict`. */
export function formPdf(data: Uint8Array, dict: Record<string, unknown>): Promise<Uint8Array> {
  return pagePdf((doc) => ({
    content: '/X0 Do',
    resources: { XObject: { X0: streamOf(doc, data, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], ...dict }) } },
  }));
}

/** Content that draws an inline image over the square: `dict` between `BI` and `ID`, then `data`, then `tail` (the `EI` and after). */
export function inlineImage(dict: string, data: Uint8Array, options: { before?: string; id?: string; tail?: string } = {}): Uint8Array {
  return Buffer.concat([
    latin1(`${options.before ?? ''}q 200 0 0 200 100 100 cm BI ${dict} ${options.id ?? 'ID '}`), data, latin1(options.tail ?? '\nEI Q\n'),
  ]);
}

/** A page whose content is `content`, given as page content or, with `inForm`, as a Form XObject the page runs. */
export function contentPdf(content: Uint8Array, options: { inForm?: boolean; resources?: (doc: PDFDocument) => Record<string, unknown> } = {}): Promise<Uint8Array> {
  return pagePdf((doc) => {
    const resources = options.resources?.(doc) ?? {};
    if (!options.inForm) return { content, resources };
    const form = streamOf(doc, content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Resources: resources });
    return { content: '/X0 Do', resources: { XObject: { X0: form } } };
  });
}
