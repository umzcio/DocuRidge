/**
 * Names and numbers in an upload that pdf-lib, which canonicalizes it, and
 * pdf.js, which the sender reviewed it in, read as different values: names
 * are read as pdf.js reads them, numbers refused.
 *
 * pdf-lib 1.17.1 parses every object of the upload; the canonical copy is
 * written from what it read, and pdf.js reads that copy. Where the two
 * parsers disagree on a token of the original, the copy carries pdf-lib's
 * reading and the sender saw pdf.js's:
 *
 *   - Names: pdf-lib decodes only `#xx` escapes with upper-case hex
 *     (`PDFName`'s decodeName), pdf.js any hex (`Lexer.getName`), and the
 *     two also part ways on a `#` that ends an escape early (`/A#4#41`).
 *     pdf-lib keeps `/X#6f` as the four characters `X#6f` and writes it back
 *     as `/X#236f`, so a resource key, a /Subtype or an ExtGState entry
 *     names something else in the copy than in the original.
 *   - Numbers: pdf-lib reads a number with Number(), pdf.js accumulates its
 *     digits into one double (`Lexer.getNumber`), so past 15 digits they can
 *     read another value (`89.999999999999993` is 90 to pdf.js); pdf.js also
 *     reads on through an exponent or a minus sign after the fraction, where
 *     pdf-lib stops. A reference is made by pdf-lib from any two numbers and
 *     an `R`, by pdf.js only from two integers.
 *   - Keywords: pdf-lib takes the `R` of a reference and `true`, `false`
 *     and `null` as soon as it matches them, pdf.js only up to whitespace
 *     or a delimiter, so `[3 0 R5 0 R]` is two pages to pdf-lib and none to
 *     pdf.js.
 *
 * `withUploadSyntaxWatch` watches one `PDFDocument.load` (and the object
 * streams it parses). A name is given pdf.js's reading: lower-case escapes
 * are common (qpdf, which decrypts uploads, writes them), and pdf.js's
 * decoding is simple to apply exactly, so such files are not refused. The
 * load is rejected with UploadSyntaxError when it meets a number pdf.js
 * reads as another integer or as an integer where pdf-lib reads a fraction
 * (or the reverse), a number pdf.js reads further than pdf-lib, a
 * reference whose numbers are not plain digits, or a keyword run into the
 * next byte. Other spellings (a needless
 * upper-case escape, a leading zero, a difference in the last place of a
 * fraction) are read alike and pass: unlike a sealed file
 * (verify/pdf-structure.ts), an upload need not be spelled as pdf-lib
 * writes.
 *
 * Content streams are not parsed here: the canonical copy keeps their bytes,
 * and pdf.js reads them alike in both files.
 *
 * Worker-side: pdf-lib only. No prisma, env, crypto, audit or logger imports.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { PDFName, PDFObjectParser, PDFRef, type PDFObject } from 'pdf-lib';
import { runInKeyword } from '../verify/pdf-structure';

/** The upload spells a name or number that pdf-lib and pdf.js read differently. */
export class UploadSyntaxError extends Error {
  readonly code = 'upload_syntax';
  constructor(message: string) {
    super(message);
    this.name = 'UploadSyntaxError';
  }
}

interface Watch {
  error?: UploadSyntaxError;
}

// Shared through globalThis, as in object-ceiling.ts: a second copy of this
// module must still see the one installed hook's scopes.
const WATCHES = Symbol.for('docuridge.uploadSyntaxWatches');
const watches: AsyncLocalStorage<Watch> = ((globalThis as Record<symbol, unknown>)[WATCHES] ??=
  new AsyncLocalStorage<Watch>()) as AsyncLocalStorage<Watch>;
const INSTALLED = Symbol.for('docuridge.uploadSyntaxWatch');

const hexDigit = (c: number): number =>
  c >= 0x30 && c <= 0x39 ? c - 0x30 : c >= 0x41 && c <= 0x46 ? c - 0x37 : c >= 0x61 && c <= 0x66 ? c - 0x57 : -1;
const isDigit = (c: number | undefined) => c !== undefined && c >= 0x30 && c <= 0x39;

/** The characters of name token `raw` (after the `/`) as pdf.js's `Lexer.getName` decodes them. */
export function pdfJsNameValue(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length;) {
    const ch = raw.charCodeAt(i++);
    if (ch !== 0x23) {
      out += String.fromCharCode(ch);
      continue;
    }
    if (i >= raw.length) {
      out += '#'; // `#` then a delimiter: pdf.js keeps the `#`.
      break;
    }
    const first = raw.charCodeAt(i++);
    const x = hexDigit(first);
    if (x === -1) {
      out += '#' + String.fromCharCode(first);
      continue;
    }
    if (i >= raw.length) {
      out += '#' + String.fromCharCode(first);
      break;
    }
    const second = raw.charCodeAt(i++);
    const x2 = hexDigit(second);
    // An illegal second digit is kept, with the `#` and the first, as is.
    out += x2 === -1 ? '#' + String.fromCharCode(first, second) : String.fromCharCode((x << 4) | x2);
  }
  return out;
}

/** The same token as pdf-lib 1.17.1 decodes it (`PDFName.of`). */
export function pdfLibNameValue(raw: string): string {
  return raw.replace(/#([\dABCDEF]{2})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

/**
 * The value pdf.js's `Lexer.getNumber` gives a token pdf-lib read as `raw`
 * (`[+-]?(digits[.digits]|.digits)`, the spellings Number() accepts from
 * pdf-lib's scan): one sign, then every digit accumulated into one double,
 * divided once by a power of ten.
 */
export function pdfJsNumberValue(raw: string): number {
  let i = 0;
  let sign = 1;
  if (raw[0] === '-') {
    sign = -1;
    i = 1;
  } else if (raw[0] === '+') {
    i = 1;
  }
  let divideBy = 0;
  let base: number | undefined;
  if (raw[i] === '.') {
    divideBy = 10;
    i++;
  }
  for (; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c === 0x2e) {
      divideBy = 1;
    } else if (base === undefined) {
      base = c - 0x30;
    } else {
      if (divideBy !== 0) divideBy *= 10;
      base = base * 10 + (c - 0x30);
    }
  }
  const value = (base ?? 0) / (divideBy || 1);
  return sign * value;
}

/**
 * What pdf.js reads otherwise in the number pdf-lib read as `value` from
 * `raw`, followed in the file by `next` and `afterNext`; undefined when the
 * two agree where it matters.
 */
export function numberDivergence(raw: string, value: number, next?: number, afterNext?: number): string | undefined {
  // pdf.js reads on: past an exponent marker followed by a digit or sign,
  // and (after the fraction, where pdf-lib stops) through a minus sign.
  if ((next === 0x45 || next === 0x65) && (isDigit(afterNext) || afterNext === 0x2b || afterNext === 0x2d)) {
    return `pdf.js reads the number ${raw} on into an exponent`;
  }
  if (next === 0x2d && raw.includes('.')) return `pdf.js reads the number ${raw} on through a minus sign`;
  // Up to 15 digits accumulate exactly, as Number() reads them.
  if (raw.replace(/[^0-9]/g, '').length <= 15) return undefined;
  const viewer = pdfJsNumberValue(raw);
  if (viewer !== value && (Number.isInteger(viewer) || Number.isInteger(value))) {
    return `pdf.js reads the number ${raw} as ${viewer}, pdf-lib as ${value}`;
  }
  return undefined;
}

interface ParserInternals {
  bytes: { offset(): number; bytes: Uint8Array };
  parseObject(): PDFObject;
  parseName(): PDFName;
  parseRawNumber(): number;
  parseNumberOrRef(): PDFObject;
}

const latin1 = (bytes: Uint8Array, start: number, end: number) => Buffer.from(bytes.subarray(start, end)).toString('latin1');

/** Whether `bytes[start, end)` holds `byte`. */
function holds(bytes: Uint8Array, start: number, end: number, byte: number): boolean {
  for (let i = start; i < end; i++) if (bytes[i] === byte) return true;
  return false;
}

/** Whether `bytes[start, end)` is digits only (and not empty). */
function digitsOnly(bytes: Uint8Array, start: number, end: number): boolean {
  if (end <= start) return false;
  for (let i = start; i < end; i++) if (!isDigit(bytes[i])) return false;
  return true;
}

function refuse(watch: Watch, message: string): never {
  watch.error ??= new UploadSyntaxError(message);
  throw watch.error;
}

function installUploadSyntaxWatch(): void {
  const proto = PDFObjectParser.prototype as unknown as Record<PropertyKey, unknown> & ParserInternals;
  if (typeof proto.parseObject !== 'function' || typeof proto.parseName !== 'function' ||
    typeof proto.parseRawNumber !== 'function' || typeof proto.parseNumberOrRef !== 'function') {
    throw new Error('pdf-lib PDFObjectParser.parseObject, parseName, parseRawNumber or parseNumberOrRef not found; uploads cannot be checked');
  }
  if (proto[INSTALLED]) return;
  const parseObject = proto.parseObject;
  const parseName = proto.parseName;
  const parseRawNumber = proto.parseRawNumber;
  const parseNumberOrRef = proto.parseNumberOrRef;

  proto.parseObject = function watchedParseObject(this: ParserInternals): PDFObject {
    const watch = watches.getStore();
    if (!watch) return parseObject.call(this);
    if (watch.error) throw watch.error;
    const object = parseObject.call(this);
    const keyword = runInKeyword(this.bytes.bytes, this.bytes.offset(), object);
    if (keyword) refuse(watch, keyword);
    return object;
  };

  proto.parseName = function watchedParseName(this: ParserInternals): PDFName {
    const watch = watches.getStore();
    if (!watch) return parseName.call(this);
    if (watch.error) throw watch.error;
    const start = this.bytes.offset();
    const name = parseName.call(this);
    const end = this.bytes.offset();
    // Most names have no `#`: nothing to compare (parsing stays cheap).
    if (!holds(this.bytes.bytes, start + 1, end, 0x23)) return name;
    const raw = latin1(this.bytes.bytes, start + 1, end);
    const value = pdfJsNameValue(raw);
    // pdf.js's name, spelled so that pdf-lib decodes it to exactly that:
    // every `#` escaped (with digits only), nothing else.
    return value === pdfLibNameValue(raw) ? name : PDFName.of(value.replace(/#/g, '#23'));
  };

  // The extents of the numbers parseNumberOrRef reads, to check a reference's.
  let extents: number[] = [];
  proto.parseRawNumber = function watchedParseRawNumber(this: ParserInternals): number {
    const watch = watches.getStore();
    if (!watch) return parseRawNumber.call(this);
    if (watch.error) throw watch.error;
    const start = this.bytes.offset();
    const value = parseRawNumber.call(this);
    const end = this.bytes.offset();
    extents.push(start, end);
    const bytes = this.bytes.bytes;
    const next = bytes[end];
    // Only a long number, or one followed by `e`, `E` or `-`, can be read otherwise.
    if (end - start > 15 || next === 0x45 || next === 0x65 || next === 0x2d) {
      const wrong = numberDivergence(latin1(bytes, start, end), value, next, bytes[end + 1]);
      if (wrong) refuse(watch, wrong);
    }
    return value;
  };

  proto.parseNumberOrRef = function watchedParseNumberOrRef(this: ParserInternals): PDFObject {
    const watch = watches.getStore();
    if (!watch) return parseNumberOrRef.call(this);
    if (watch.error) throw watch.error;
    const outer = extents;
    extents = [];
    try {
      const object = parseNumberOrRef.call(this);
      if (object instanceof PDFRef) {
        const bytes = this.bytes.bytes;
        if (!digitsOnly(bytes, extents[0]!, extents[1]!) || !digitsOnly(bytes, extents[2]!, extents[3]!)) {
          const [num, gen] = [latin1(bytes, extents[0]!, extents[1]!), latin1(bytes, extents[2]!, extents[3]!)];
          refuse(watch, `The reference ${num} ${gen} R is not two plain integers; pdf.js does not read it as a reference`);
        }
      }
      return object;
    } finally {
      extents = outer;
    }
  };
  proto[INSTALLED] = true;
}

installUploadSyntaxWatch();

/**
 * Run `fn` (a `PDFDocument.load` of an upload) with every name pdf-lib
 * parses in it read as pdf.js reads it, and every number and reference
 * checked. Rejects with UploadSyntaxError when pdf.js would read a number or
 * reference differently, even if pdf-lib caught that error (it recovers from
 * an object that fails to parse) and carried on.
 */
export async function withUploadSyntaxWatch<T>(fn: () => Promise<T>): Promise<T> {
  const watch: Watch = {};
  let result: T;
  try {
    result = await watches.run(watch, fn);
  } catch (err) {
    throw watch.error ?? err;
  }
  if (watch.error) throw watch.error;
  return result;
}
