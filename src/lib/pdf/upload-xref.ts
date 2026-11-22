/**
 * Refuse an upload whose objects pdf.js would read from other definitions
 * than pdf-lib.
 *
 * pdf-lib 1.17.1 never reads the cross-reference data: it parses the file
 * front to back and keeps, for each object, the LAST definition it met (a
 * top-level `N G obj`, or an object-stream member, assigned when its stream
 * is parsed). pdf.js 4.10 fetches each object where the cross-reference
 * data says it is (`XRef.readXRef`: the section `startxref` names, then its
 * /XRefStm and /Prev, the first entry for a number winning), and only when
 * that data is unusable (no trailer, or a /Root or the first or last page
 * it cannot fetch) rebuilds an index from the raw bytes
 * (`XRef.indexObjects`). An object defined twice, or an entry pointing at a
 * definition pdf-lib never parsed (one hidden in a stream's data), so gives
 * the canonical copy content the sender never saw.
 *
 * `withUploadXrefRecord` records where pdf-lib took each object from while
 * it loads the upload. `assertXrefAgreement` then reads the
 * cross-reference data as pdf.js does and requires every object reachable
 * from the catalog to resolve to the definition pdf-lib kept. An ordinary
 * incremental update (a later revision redefining objects, its section
 * naming the later definitions) agrees; so does a file whose
 * cross-reference data pdf.js cannot use at all, when its rebuilt index
 * names the definitions pdf-lib kept. Anything pdf.js would read
 * otherwise, or that cannot be read as pdf.js reads it here (an
 * unsupported cross-reference stream encoding, an entry pdf.js would fail
 * to fetch while it still trusts the table), is refused.
 *
 * Worker-side: pdf-lib only. No prisma, env, crypto, audit or logger imports.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import {
  PDFArray, PDFContext, PDFDict, PDFInvalidObject, PDFName, PDFNumber, PDFObjectParser, PDFObjectStreamParser, PDFParser,
  PDFRawStream, PDFRef,
  PDFStream, PDFXRefStreamParser, decodePDFRawStream, type PDFDocument, type PDFObject,
} from 'pdf-lib';
import { PdfComplexityError, getPdfSealLimits } from './seal-limits';
import { emptyPasswordStreams, firstId } from './standard-security';
import { pdfJsNameValue, pdfJsNumberValue } from './upload-syntax';

/** An encrypted upload the empty user password does not open: pdf.js shows it only with its password. */
export class UploadPasswordError extends Error {
  readonly code = 'upload_password';
  constructor() {
    super('The PDF opens only with a password');
    this.name = 'UploadPasswordError';
  }
}

/** pdf.js would read some object of the upload from another definition than pdf-lib. */
export class UploadXrefError extends Error {
  readonly code = 'upload_xref';
  constructor(message: string) {
    super(message);
    this.name = 'UploadXrefError';
  }
}

/** Where pdf-lib took an object from: a top-level definition (its `N G obj` offset) or an object-stream member. */
type Site =
  | { kind: 'top'; offset: number }
  | { kind: 'member'; stream: number; index: number; start: number; end: number };

interface ObjectStreamRecord {
  first: number;
  pairs: { objectNumber: number; offset: number }[];
}

/** What pdf-lib's load of one upload read, by definition site. */
export interface UploadParseRecord {
  /** The site of the definition pdf-lib kept, by reference tag (`N G R`). */
  kept: Map<string, Site>;
  /** Every top-level object pdf-lib parsed, by the offset of its `N G obj`. */
  tops: Map<number, { object: PDFObject; ref?: PDFRef }>;
  /** Every object stream pdf-lib parsed, by the offset of its `N G obj`. */
  objectStreams: Map<number, ObjectStreamRecord>;
  /** References pdf-lib read more than one definition of (it kept the last). */
  redefined: Set<string>;
  /**
   * Every stream pdf-lib parsed: the top-level definition it was read in,
   * where its dictionary ended, and whether it was read inside an object
   * stream (whose offsets are not the file's).
   */
  frames: Map<PDFRawStream, { top: number; dictEnd: number; inObjectStream: boolean }>;
}

interface Recording {
  record: UploadParseRecord;
  /** The offset of the top-level definition being parsed. */
  top?: number;
  /** The object stream being read into the context, if any. */
  member?: { stream: number; index: number; depth: number; start: number; end: number };
}

const RECORDINGS = Symbol.for('docuridge.uploadXrefRecordings');
const recordings: AsyncLocalStorage<Recording> = ((globalThis as Record<symbol, unknown>)[RECORDINGS] ??=
  new AsyncLocalStorage<Recording>()) as AsyncLocalStorage<Recording>;
const INSTALLED = Symbol.for('docuridge.uploadXrefRecord');

interface ByteStreamLike {
  offset(): number;
}
type Fn = (this: unknown, ...args: unknown[]) => unknown;

function install(): void {
  const parser = PDFParser.prototype as unknown as Record<PropertyKey, unknown>;
  const context = PDFContext.prototype as unknown as Record<PropertyKey, unknown>;
  const streamProto = PDFObjectStreamParser.prototype as unknown as Record<PropertyKey, unknown>;
  const streamClass = PDFObjectStreamParser as unknown as Record<PropertyKey, unknown>;
  const xrefClass = PDFXRefStreamParser as unknown as Record<PropertyKey, unknown>;
  const objectParser = PDFObjectParser.prototype as unknown as Record<PropertyKey, unknown>;
  for (const [owner, name] of [
    [parser, 'parseDocument'], [parser, 'parseIndirectObject'], [parser, 'tryToParseInvalidIndirectObject'], [context, 'assign'],
    [streamProto, 'parseIntoContext'], [streamProto, 'parseOffsetsAndObjectNumbers'], [streamProto, 'parseObject'],
    [streamClass, 'forStream'], [xrefClass, 'forStream'], [objectParser, 'parseDict'], [objectParser, 'parseDictOrStream'],
  ] as const) {
    if (typeof owner[name] !== 'function') throw new Error(`pdf-lib ${String(name)} not found; uploads cannot be checked`);
  }
  if (parser[INSTALLED]) return;

  const wrap = (owner: Record<PropertyKey, unknown>, name: string, make: (original: Fn) => Fn) => {
    owner[name] = make(owner[name] as Fn);
  };
  const atTop = (original: Fn): Fn => function (this: unknown, ...args: unknown[]) {
    const rec = recordings.getStore();
    if (rec) rec.top = (this as { bytes: ByteStreamLike }).bytes.offset();
    return original.apply(this, args);
  };
  // Only what the parse itself assigns is recorded: not the objects
  // `PDFDocument` registers once it has parsed (an /Info it creates, say).
  wrap(parser, 'parseDocument', (original) => async function (this: unknown, ...args: unknown[]) {
    try {
      return await (original.apply(this, args) as Promise<unknown>);
    } finally {
      const rec = recordings.getStore();
      if (rec) rec.top = undefined;
    }
  });
  wrap(parser, 'parseIndirectObject', atTop);
  wrap(parser, 'tryToParseInvalidIndirectObject', atTop);

  wrap(context, 'assign', (original) => function (this: unknown, ...args: unknown[]) {
    const rec = recordings.getStore();
    if (rec && rec.top !== undefined) {
      const [ref, object] = args as [PDFRef, PDFObject];
      if (rec.record.kept.has(ref.tag)) rec.record.redefined.add(ref.tag);
      const m = rec.member;
      if (m) {
        rec.record.kept.set(ref.tag, { kind: 'member', stream: m.stream, index: m.index++, start: m.start, end: m.end });
      } else {
        rec.record.kept.set(ref.tag, { kind: 'top', offset: rec.top });
        rec.record.tops.set(rec.top, { object, ref });
      }
    }
    return original.apply(this, args);
  });

  // An object or xref stream is not assigned: it is recorded as it is read.
  const streams = new WeakMap<object, number>();
  wrap(streamClass, 'forStream', (original) => function (this: unknown, ...args: unknown[]) {
    const created = original.apply(this, args) as object;
    const rec = recordings.getStore();
    if (rec && rec.top !== undefined) {
      streams.set(created, rec.top);
      rec.record.tops.set(rec.top, { object: args[0] as PDFObject });
    }
    return created;
  });
  wrap(xrefClass, 'forStream', (original) => function (this: unknown, ...args: unknown[]) {
    const rec = recordings.getStore();
    if (rec && rec.top !== undefined) rec.record.tops.set(rec.top, { object: args[0] as PDFObject });
    return original.apply(this, args);
  });
  wrap(streamProto, 'parseOffsetsAndObjectNumbers', (original) => function (this: unknown, ...args: unknown[]) {
    const pairs = original.apply(this, args) as ObjectStreamRecord['pairs'];
    const rec = recordings.getStore();
    const at = streams.get(this as object);
    if (rec && at !== undefined) {
      rec.record.objectStreams.set(at, { first: (this as { firstOffset: number }).firstOffset, pairs: pairs.map((p) => ({ ...p })) });
    }
    return pairs;
  });
  wrap(streamProto, 'parseIntoContext', (original) => async function (this: unknown, ...args: unknown[]) {
    const rec = recordings.getStore();
    const at = streams.get(this as object);
    if (!rec || at === undefined) return original.apply(this, args);
    const outer = rec.member;
    rec.member = { stream: at, index: 0, depth: 0, start: 0, end: 0 };
    try {
      return await (original.apply(this, args) as Promise<unknown>);
    } finally {
      rec.member = outer;
    }
  });
  // Where each dictionary ended (the last parseDict to return, before a
  // `stream` keyword, is the stream's own), and every stream parsed.
  const dictEnds = new WeakMap<object, number>();
  wrap(objectParser, 'parseDict', (original) => function (this: unknown, ...args: unknown[]) {
    const dict = original.apply(this, args);
    if (recordings.getStore()) dictEnds.set(this as object, (this as { bytes: ByteStreamLike }).bytes.offset());
    return dict;
  });
  wrap(objectParser, 'parseDictOrStream', (original) => function (this: unknown, ...args: unknown[]) {
    const object = original.apply(this, args);
    const rec = recordings.getStore();
    if (rec && rec.top !== undefined && object instanceof PDFRawStream) {
      rec.record.frames.set(object, { top: rec.top, dictEnd: dictEnds.get(this as object)!, inObjectStream: streams.has(this as object) });
    }
    return object;
  });
  // `original` is PDFObjectParser's parseObject as it stands now, so
  // upload-syntax.ts (imported above) must have hooked it already: its
  // keyword check then runs for object-stream members too.
  wrap(streamProto, 'parseObject', (original) => function (this: unknown, ...args: unknown[]) {
    const m = recordings.getStore()?.member;
    if (!m || streams.get(this as object) !== m.stream) return original.apply(this, args);
    const bytes = (this as { bytes: ByteStreamLike }).bytes;
    const start = bytes.offset();
    m.depth += 1;
    try {
      return original.apply(this, args);
    } finally {
      m.depth -= 1;
      if (m.depth === 0) [m.start, m.end] = [start, bytes.offset()];
    }
  });
  parser[INSTALLED] = true;
}

install();

/** Run `fn` (the upload's `PDFDocument.load`) recording where pdf-lib takes each object from. */
export async function withUploadXrefRecord<T>(fn: () => Promise<T>): Promise<{ result: T; record: UploadParseRecord }> {
  const record: UploadParseRecord = { kept: new Map(), tops: new Map(), objectStreams: new Map(), redefined: new Set(), frames: new Map() };
  const result = await recordings.run({ record }, fn);
  return { result, record };
}

// ---------------------------------------------------------------------------
// The raw bytes as pdf.js's lexer reads them.

const isSpecial = (c: number | undefined) =>
  c === 0x00 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20 ||
  c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d ||
  c === 0x2f || c === 0x25;
const isSpace = (c: number | undefined) => c === 0x00 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20;

/** The offset of the next token at or after `at`: whitespace and comments skipped. */
function skipSpace(bytes: Uint8Array, at: number): number {
  for (;;) {
    while (at < bytes.length && isSpace(bytes[at])) at++;
    if (bytes[at] !== 0x25) return at;
    while (at < bytes.length && bytes[at] !== 0x0a && bytes[at] !== 0x0d) at++;
  }
}

/** Whether pdf.js's lexer reads a number from a token starting with `c` (a digit, sign or point). */
const isNumberStart = (c: number | undefined) =>
  c !== undefined && ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e);

/** A regular token (a number or a keyword) at `at` (after skipSpace), and where it ends. */
function token(bytes: Uint8Array, at: number): { text: string; end: number } {
  let end = at;
  while (end < bytes.length && !isSpecial(bytes[end])) end++;
  return { text: Buffer.from(bytes.subarray(at, end)).toString('latin1'), end };
}

/**
 * The token at `at` (after whitespace and comments) as pdf.js's parser
 * reads a number or keyword: a number (pdf.js's value, `upload-syntax.ts`)
 * or a keyword's text, and where it ends.
 */
function readToken(bytes: Uint8Array, at: number): { value: number | string; end: number } {
  const t = token(bytes, skipSpace(bytes, at));
  return { value: /^[+-]?(\d+\.?\d*|\.\d+)$/.test(t.text) ? pdfJsNumberValue(t.text) : t.text, end: t.end };
}

/** An integer token, as pdf.js's `Number.isInteger` checks one, or undefined. */
function integerToken(bytes: Uint8Array, at: number): { value: number; end: number } | undefined {
  const t = readToken(bytes, at);
  return typeof t.value === 'number' && Number.isInteger(t.value) ? { value: t.value, end: t.end } : undefined;
}

/** `N G obj` at `at` (after whitespace and comments), as pdf.js checks a fetched entry: its offset, or undefined. */
function objectHeaderAt(bytes: Uint8Array, at: number, num: number, gen: number): number | undefined {
  const start = skipSpace(bytes, at);
  const n = readToken(bytes, start);
  const g = readToken(bytes, n.end);
  const keyword = readToken(bytes, g.end);
  return n.value === num && g.value === gen && keyword.value === 'obj' ? start : undefined;
}

function findLast(bytes: Uint8Array, text: string): number {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).lastIndexOf(text, undefined, 'latin1');
}

/** One object parsed with pdf-lib's own object parser at `at`. */
function parseObjectAt(bytes: Uint8Array, at: number): PDFObject {
  return PDFObjectParser.forBytes(bytes.subarray(at), PDFContext.create()).parseObject();
}

// ---------------------------------------------------------------------------
// pdf.js's cross-reference reading (`XRef.readXRef` and friends).

interface Entry {
  free?: boolean;
  uncompressed?: boolean;
  offset: number;
  gen: number;
}

class SectionError extends Error {}

/** An entry as pdf.js records it: the first for its number wins; every one is kept in `all`. */
function note(read: XrefRead, num: number, entry: Entry): void {
  read.entries[num] ??= entry;
  if (!entry.free) {
    read.highest = Math.max(read.highest, num);
    read.current = Math.max(read.current, num);
  }
  let list = read.all.get(num);
  if (!list) read.all.set(num, (list = []));
  list.push(entry);
}

/**
 * Keys pdf.js reads in place of /Filter and /DecodeParms whenever they are
 * present, whatever their value (`dict.get("F", "Filter")`), and their
 * external-file kin: pdf-lib and qpdf read none of them.
 */
const ABBREVIATED_FILTER_KEYS = ['F', 'DP', 'FFilter', 'FDecodeParms'];

const hasAbbreviatedFilterKey = (dict: PDFDict) =>
  // `get(key, true)`: a key holding null counts (pdf-lib's `has` says no).
  ABBREVIATED_FILTER_KEYS.some((key) => dict.get(PDFName.of(key), true) !== undefined);

/** The decoded data of an xref stream as pdf.js decodes it, or undefined when that cannot be reproduced here. */
function xrefStreamData(stream: PDFRawStream): Uint8Array | undefined {
  const dict = stream.dict;
  direct(dict, 'Length');
  if (hasAbbreviatedFilterKey(dict)) return undefined;
  const filter = direct(dict, 'Filter');
  const filters = filter instanceof PDFArray ? filter.asArray() : filter === undefined ? [] : [filter];
  if (filters.length > 1 || (filters.length === 1 && filters[0] !== PDFName.of('FlateDecode'))) return undefined;
  let parms = direct(dict, 'DecodeParms');
  if (parms instanceof PDFArray) parms = parms.size() === 1 ? parms.get(0) : undefined;
  if (parms instanceof PDFRef) throw new UploadXrefError('A cross-reference /DecodeParms is given by reference');
  const raw = decodePDFRawStream(stream).decode();
  if (parms === undefined) return raw;
  if (!(parms instanceof PDFDict) || parms instanceof PDFStream) return undefined;
  for (const key of parms.keys()) direct(parms, key.decodeText());
  const int = (key: string, fallback: number) => {
    const v = parms instanceof PDFDict ? parms.get(PDFName.of(key)) : undefined;
    return v instanceof PDFNumber ? v.asNumber() : v === undefined ? fallback : NaN;
  };
  const predictor = int('Predictor', 1);
  if (predictor === 1) return raw;
  const [colors, bits, columns] = [int('Colors', 1), int('BitsPerComponent', 8), int('Columns', 1)];
  if (predictor < 10 || predictor > 15 || colors !== 1 || bits !== 8 || !Number.isInteger(columns) || columns < 1) return undefined;
  // PNG prediction, one byte per pixel (pdf.js's PredictorStream.readBlockPng).
  const rows = Math.floor(raw.length / (columns + 1));
  const out = new Uint8Array(rows * columns);
  let prior = new Uint8Array(columns);
  for (let r = 0, at = 0; r < rows; r++, at += columns + 1) {
    const type = raw[at]!;
    const row = out.subarray(r * columns, (r + 1) * columns);
    for (let i = 0; i < columns; i++) {
      const x = raw[at + 1 + i]!;
      const left = i > 0 ? row[i - 1]! : 0;
      const up = prior[i]!;
      const upLeft = i > 0 ? prior[i - 1]! : 0;
      let value: number;
      if (type === 0) value = x;
      else if (type === 1) value = x + left;
      else if (type === 2) value = x + up;
      else if (type === 3) value = x + ((left + up) >> 1);
      else if (type === 4) {
        const p = left + up - upLeft;
        const [pa, pb, pc] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - upLeft)];
        value = x + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
      } else {
        return undefined;
      }
      row[i] = value & 0xff;
    }
    prior = row;
  }
  return out;
}

interface XrefRead {
  entries: Entry[];
  /** Every entry read for each number, in the order pdf.js reads them. */
  all: Map<number, Entry[]>;
  /** The highest number any section listed in use. */
  highest: number;
  /** Each section read, with the highest number it listed in use. */
  sections: { dict: PDFDict; highest: number }[];
  /** The highest number the section being read listed in use so far. */
  current: number;
  topDict?: PDFDict;
  /** Every trailer or xref-stream dictionary read, in order. */
  dicts: PDFDict[];
  /** Whether a section reached through an /XRefStm has a /Prev (pdf.js follows it, qpdf does not). */
  xrefStmPrev?: boolean;
}

/**
 * A value of a trailer, xref-stream or decode-parameter dictionary, which
 * pdf.js reads with Dict.get: a reference it fetches through the very table
 * it is reading (an offset stored in some object, say), which this check
 * does not follow, so it is refused, in an array too.
 */
function direct(dict: PDFDict, key: string): PDFObject | undefined {
  const value = dict.get(PDFName.of(key), true);
  const refs = value instanceof PDFArray ? value.asArray() : value instanceof PDFDict ? value.values() : [value];
  if (refs.some((v) => v instanceof PDFRef)) throw new UploadXrefError(`A cross-reference /${key} is given by reference`);
  return value;
}

/** A /Prev or /XRefStm: absent, or a direct non-negative integer (anything else is refused). */
function offsetKey(dict: PDFDict, key: string): number | undefined {
  const value = direct(dict, key);
  if (value === undefined) return undefined;
  if (value instanceof PDFNumber && Number.isSafeInteger(value.asNumber()) && value.asNumber() >= 0) return value.asNumber();
  throw new UploadXrefError(`A cross-reference /${key} is not a non-negative integer`);
}

const numbersOf = (value: PDFObject | undefined) =>
  value instanceof PDFArray ? value.asArray().map((x) => (x instanceof PDFNumber ? x.asNumber() : NaN)) : [];

function readTable(bytes: Uint8Array, at: number, read: XrefRead): PDFDict {
  for (;;) {
    at = skipSpace(bytes, at);
    const t = readToken(bytes, at);
    if (t.value === 'trailer') {
      at = t.end;
      break;
    }
    const first0 = integerToken(bytes, at);
    const count = first0 && integerToken(bytes, first0.end);
    if (!first0 || !count) throw new SectionError('subsection header');
    at = count.end;
    let first = first0.value;
    for (let i = 0; i < count.value; i++) {
      const offset = readToken(bytes, at);
      const gen = readToken(bytes, offset.end);
      const type = readToken(bytes, gen.end);
      const ints = typeof offset.value === 'number' && Number.isInteger(offset.value) && typeof gen.value === 'number' && Number.isInteger(gen.value);
      if (!ints || (type.value !== 'f' && type.value !== 'n')) throw new SectionError('entry');
      at = type.end;
      const entry: Entry = {
        offset: offset.value as number, gen: gen.value as number, ...(type.value === 'f' ? { free: true } : { uncompressed: true }),
      };
      if (i === 0 && entry.free && first === 1) first = 0;
      note(read, i + first, entry);
    }
  }
  if (read.entries[0] && !read.entries[0].free) throw new SectionError('first object');
  const dict = parseObjectAt(bytes, skipSpace(bytes, at));
  if (!(dict instanceof PDFDict)) throw new SectionError('trailer');
  return dict;
}

/**
 * pdf.js's reading of the classic table that follows the `xref` keyword
 * ending at `at`: every entry with the object number pdf.js gives it, in
 * the order read, or undefined when pdf.js cannot read the table (it then
 * rebuilds its index from the raw bytes). pdf.js numbers a subsection's
 * entries on from its header, except that a subsection starting at object 1
 * whose first entry is free is numbered from 0 (`readTable`). Exported for
 * the sealed-file structure check (verify/pdf-structure.ts), so that it and
 * the upload check read a table by the same code.
 */
export function pdfJsClassicTable(bytes: Uint8Array, at: number): { num: number; offset: number; gen: number; free: boolean }[] | undefined {
  const read: XrefRead = { entries: [], all: new Map(), highest: -1, dicts: [], sections: [], current: -1 };
  try {
    readTable(bytes, at, read);
  } catch {
    return undefined;
  }
  return [...read.all].flatMap(([num, entries]) => entries.map((e) => ({ num, offset: e.offset, gen: e.gen, free: e.free === true })));
}

function readStream(stream: PDFRawStream, read: XrefRead): PDFDict {
  const dict = stream.dict;
  const [tw, ow, gw] = numbersOf(direct(dict, 'W'));
  const index = direct(dict, 'Index');
  // pdf.js reads no entries from an /Index that is not an array (it has no
  // `length`) and pdf-lib reads [0 Size]: refused, null included.
  if (index !== undefined && !(index instanceof PDFArray)) throw new UploadXrefError('A cross-reference stream\'s /Index is not an array');
  const size = direct(dict, 'Size');
  const ranges = index instanceof PDFArray ? numbersOf(index) : [0, size instanceof PDFNumber ? size.asNumber() : NaN];
  const data = xrefStreamData(stream);
  if (!data) throw new UploadXrefError('A cross-reference stream is encoded in a way that cannot be checked here');
  let pos = 0;
  for (let r = 0; r < ranges.length; r += 2) {
    const [first, n] = [ranges[r], ranges[r + 1]];
    if (!Number.isInteger(first) || !Number.isInteger(n)) throw new SectionError('range');
    if (![tw, ow, gw].every(Number.isInteger)) throw new SectionError('widths');
    for (let i = 0; i < n!; i++) {
      const field = (width: number) => {
        let v = 0;
        for (let j = 0; j < width; j++) {
          if (pos >= data.length) throw new SectionError('short');
          v = (v << 8) | data[pos++]!;
        }
        return v;
      };
      let type = field(tw!);
      if (tw === 0) type = 1;
      const offset = field(ow!);
      const gen = field(gw!);
      if (type > 2 || type < 0) throw new SectionError('type');
      const entry: Entry = { offset, gen, ...(type === 0 ? { free: true } : type === 1 ? { uncompressed: true } : {}) };
      note(read, first! + i, entry);
    }
  }
  return dict;
}

/** pdf.js's `readXRef` from `startxref`: its entries, and its first trailer (`topDict`), if any. */
function readXref(
  bytes: Uint8Array, start: number, startxref: number, record: UploadParseRecord,
  read: XrefRead = { entries: [], all: new Map(), highest: -1, dicts: [], sections: [], current: -1 }, parsed = new Set<number>(),
  options: { firstMayFail?: boolean; ignoreXrefStmPrev?: boolean } = {},
): XrefRead {
  const queue = [startxref];
  let first = true;
  const xrefStms = new Set<number>();
  while (queue.length) {
    const pos = queue.shift()!;
    if (parsed.has(pos)) continue;
    parsed.add(pos);
    read.current = -1;
    const isFirst = first;
    first = false;
    const at = skipSpace(bytes, start + pos);
    const head = token(bytes, at);
    // pdf.js's parser reads `xref` here as a command and anything that
    // starts like a number as one (then `N G obj` and a stream).
    const pdfJsMayRead = head.text === 'xref' || isNumberStart(bytes[at]);
    try {
      let dict: PDFDict;
      if (head.text === 'xref') {
        dict = readTable(bytes, head.end, read);
        read.topDict ??= dict;
        const stm = offsetKey(dict, 'XRefStm');
        if (stm !== undefined && !xrefStms.has(stm)) {
          xrefStms.add(stm);
          queue.push(stm);
        }
      } else if (/^\d+$/.test(head.text)) {
        // `N G obj` and a stream: pdf-lib must have parsed that definition.
        const parsedTop = record.tops.get(at);
        if (!parsedTop) throw new UploadXrefError('Cross-reference data the PDF library did not read');
        if (!(parsedTop.object instanceof PDFRawStream)) throw new SectionError('not a stream');
        dict = readStream(parsedTop.object, read);
        read.topDict ??= dict;
      } else {
        throw new SectionError('header');
      }
      read.dicts.push(dict);
      read.sections.push({ dict, highest: read.current });
      const prev = offsetKey(dict, 'Prev');
      if (prev !== undefined) {
        if (xrefStms.has(pos)) read.xrefStmPrev = true;
        // qpdf reads an /XRefStm stream's entries but not its /Prev ("we'll
        // use our trailer's /Prev key instead of the xref stream's").
        if (!(options.ignoreXrefStmPrev && xrefStms.has(pos))) queue.push(prev);
      }
    } catch (err) {
      // pdf.js skips a section it cannot read, and carries a classic table's
      // half-read state into the next one (`tableState`): not followed here.
      // Only when the section `startxref` names cannot be read at all does
      // pdf.js have no trailer and rebuild its index (XRef.parse), so the
      // caller may follow it there: when it begins as neither a table nor
      // an object. One that begins as either and cannot be read here is
      // refused, since pdf.js may still read it (a stream whose dictionary
      // pdf-lib cannot parse, say) and trust it.
      if (err instanceof SectionError && isFirst && options.firstMayFail && !pdfJsMayRead) return { ...read, entries: [], topDict: undefined };
      if (err instanceof SectionError) throw new UploadXrefError(`A cross-reference section cannot be read cleanly (${err.message})`);
      throw err;
    }
  }
  return read;
}

/** pdf.js's `XRef.indexObjects`: the index it rebuilds from the raw bytes, and the trailer dictionaries it finds. */
function indexObjects(bytes: Uint8Array, start: number, record: UploadParseRecord): XrefRead {
  const read: XrefRead = { entries: [], all: new Map(), highest: -1, dicts: [], sections: [], current: -1 };
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
  const endobj = /\b(endobj|\d+\s+\d+\s+obj|xref|trailer\s*<<)\b/g;
  const startxrefRe = /\b(startxref|\d+\s+\d+\s+obj)\b/g;
  const objRe = /^(\d+)\s+(\d+)\s+obj\b/;
  const xrefStms: number[] = [];
  const trailers: number[] = [];
  const skipUntil = (from: number, what: string) => {
    const i = text.indexOf(what, from);
    return (i < 0 ? bytes.length : i) - from;
  };
  let position = start;
  while (position < bytes.length) {
    const ch = bytes[position];
    if (ch === 0x09 || ch === 0x0a || ch === 0x0d || ch === 0x20) {
      position++;
      continue;
    }
    if (ch === 0x25) {
      do position++; while (position < bytes.length && bytes[position] !== 0x0a && bytes[position] !== 0x0d);
      continue;
    }
    let end = position;
    while (end < bytes.length && bytes[end] !== 0x0a && bytes[end] !== 0x0d && bytes[end] !== 0x3c) end++;
    const tok = text.slice(position, end);
    let m: RegExpExecArray | null;
    if (tok.startsWith('xref') && (tok.length === 4 || /\s/.test(tok[4]!))) {
      position += skipUntil(position, 'trailer');
      trailers.push(position);
      position += skipUntil(position, 'startxref');
    } else if ((m = objRe.exec(tok))) {
      // pdf.js truncates both to 32 bits (`m[1] | 0`): 4294967796 files as 500.
      const [num, gen] = [Number(m[1]) | 0, Number(m[2]) | 0];
      const existing = read.entries[num];
      // A later definition replaces an earlier one of the same generation
      // (pdf.js keeps the earlier only when the later cannot be parsed to
      // its end, which pdf-lib refuses in any case).
      if (!existing || existing.gen === gen) read.entries[num] = { offset: position - start, gen, uncompressed: true };
      endobj.lastIndex = position + tok.length;
      const match = endobj.exec(text);
      let length: number;
      if (match) {
        length = endobj.lastIndex + 1 - position;
        if (match[1] !== 'endobj') length -= match[1]!.length + 1;
      } else {
        length = bytes.length - position;
      }
      const content = text.slice(position, position + length);
      const tag = content.indexOf('/XRef');
      // A tag at the very end: pdf.js compares `undefined < 64`, which is false.
      if (tag >= 0 && content.charCodeAt(tag + 5) < 64) xrefStms.push(position - start);
      position += length;
    } else if (tok.startsWith('trailer') && (tok.length === 7 || /\s/.test(tok[7]!))) {
      trailers.push(position);
      startxrefRe.lastIndex = position + tok.length;
      const match = startxrefRe.exec(text);
      let length: number;
      if (match) {
        length = startxrefRe.lastIndex + 1 - position;
        if (match[1] !== 'startxref') length -= match[1]!.length + 1;
      } else {
        length = bytes.length - position;
      }
      position += length;
    } else {
      position += tok.length + 1;
    }
  }
  // Object streams' members fill the numbers no top-level definition has.
  // pdf.js reads each one's chain afresh (readXRef(true)); entries are
  // first-wins, so reading a section again adds nothing: each is read once.
  const streams: XrefRead = { entries: [], all: new Map(), highest: -1, dicts: [], sections: [], current: -1 };
  const parsed = new Set<number>();
  for (const at of xrefStms) readXref(bytes, start, at, record, streams, parsed);
  for (const [i, e] of streams.entries.entries()) if (e) read.entries[i] ??= e;
  for (const dict of streams.dicts) read.dicts.push(dict);
  for (const at of trailers) {
    const t = skipSpace(bytes, at);
    if (token(bytes, t).text !== 'trailer') continue;
    try {
      const dict = parseObjectAt(bytes, skipSpace(bytes, t + 'trailer'.length));
      if (dict instanceof PDFDict) read.dicts.push(dict);
    } catch {
      // pdf.js skips a trailer it cannot parse.
    }
  }
  return read;
}

// ---------------------------------------------------------------------------
// Resolution and comparison.

type Resolved = { kind: 'site'; site: Site } | { kind: 'none' } | { kind: 'fail'; why: string };

const sameSite = (a: Site, b: Site) =>
  a.kind === 'top' ? b.kind === 'top' && a.offset === b.offset : b.kind === 'member' && a.stream === b.stream && a.index === b.index;

/** What pdf.js fetches for `ref` from `entries` (`XRef.fetch`): a definition site, nothing, or an error. */
function resolve(bytes: Uint8Array, start: number, entries: Entry[], record: UploadParseRecord, ref: PDFRef, depth = 0): Resolved {
  const e = entries[ref.objectNumber];
  if (!e || e.free || !e.offset) return { kind: 'none' };
  if (e.uncompressed) {
    if (e.gen !== ref.generationNumber) return { kind: 'fail', why: 'generation' };
    const header = objectHeaderAt(bytes, start + e.offset, ref.objectNumber, ref.generationNumber);
    return header === undefined ? { kind: 'fail', why: 'no object at its offset' } : { kind: 'site', site: { kind: 'top', offset: header } };
  }
  if (depth > 0) return { kind: 'fail', why: 'object stream in an object stream' };
  const container = resolve(bytes, start, entries, record, PDFRef.of(e.offset, 0), depth + 1);
  if (container.kind !== 'site' || container.site.kind !== 'top') return { kind: 'fail', why: 'object stream not found' };
  const objectStream = record.objectStreams.get(container.site.offset);
  if (!objectStream) return { kind: 'fail', why: 'object stream the PDF library did not read as one' };
  if (e.gen >= objectStream.pairs.length) return { kind: 'fail', why: 'member past the object stream' };
  return { kind: 'site', site: { kind: 'member', stream: container.site.offset, index: e.gen, start: 0, end: 0 } };
}

/** Every reference reachable from the catalog in pdf-lib's parse (bounded). */
function reachable(doc: PDFDocument): PDFRef[] {
  const max = getPdfSealLimits().maxSealObjects;
  const refs: PDFRef[] = [];
  const seen = new Set<PDFObject>();
  const pending: PDFObject[] = [doc.context.trailerInfo.Root as PDFObject];
  let visits = 0;
  while (pending.length) {
    const object = pending.pop()!;
    if (seen.has(object)) continue;
    seen.add(object);
    if (++visits > max) throw new PdfComplexityError('seal_objects', `PDF reaches more than ${max} objects`);
    if (object instanceof PDFRef) {
      refs.push(object);
      const target = doc.context.lookup(object);
      if (target) pending.push(target);
    } else if (object instanceof PDFStream) {
      pending.push(object.dict);
    } else if (object instanceof PDFDict) {
      for (const value of object.values()) pending.push(value);
    } else if (object instanceof PDFArray) {
      for (let i = 0, n = object.size(); i < n; i++) pending.push(object.get(i));
    }
  }
  return refs;
}

/** Why pdf.js would read `ref` from another definition than pdf-lib kept, or undefined when they agree. */
function disagreement(
  bytes: Uint8Array, start: number, entries: Entry[], record: UploadParseRecord, doc: PDFDocument, ref: PDFRef,
): string | undefined {
  const kept = doc.context.lookup(ref) === undefined ? undefined : record.kept.get(ref.tag);
  const read = resolve(bytes, start, entries, record, ref);
  // A fetch pdf.js fails while trusting the table (XRefEntryException) can
  // send it to its rebuilt index (checkFirstPage, checkLastPage): refused
  // whether or not pdf-lib has the object.
  if (read.kind === 'fail') return `pdf.js cannot fetch object ${ref.tag} (${read.why})`;
  if (read.kind === 'none') return kept ? `pdf.js reads object ${ref.tag} as missing` : undefined;
  if (!kept) return `pdf.js reads object ${ref.tag} from a definition the PDF library did not read`;
  if (!sameSite(kept, read.site)) return `pdf.js reads object ${ref.tag} from another definition than the PDF library`;
  // pdf-lib could not parse it (and kept a placeholder); pdf.js may parse it.
  if (doc.context.lookup(ref) instanceof PDFInvalidObject) return `the PDF library cannot parse object ${ref.tag}`;
  if (kept.kind === 'member') {
    // pdf.js parses member i only up to member i + 1's offset.
    const objectStream = record.objectStreams.get(kept.stream)!;
    const next = objectStream.pairs[kept.index + 1];
    if (next && kept.end > objectStream.first + next.offset) return `object ${ref.tag} runs past the next object in its object stream`;
  }
  return undefined;
}

interface Linearization {
  /** /O: the object pdf.js takes the page at /P from, whatever the page tree says. */
  objectNumberFirst: number;
  /** /N: the page count pdf.js reports. */
  numPages: number;
  /** /P: the index of that page. */
  pageFirst: number;
}

/** How far past the first object's start its dictionary is read before giving up (and refusing). */
const LINEARIZED_SCAN = 1024 * 1024;

type FirstObjectScan = { named: boolean; end?: number };

/**
 * The first object as pdf.js's `Linearization.create` reads it, when it
 * lexes as `N G obj` and a dictionary: tokens as pdf.js's Lexer makes them
 * (comments skipped, literal strings to their balancing `)` with escapes,
 * hex strings, names decoded as pdf.js decodes them), and the dictionary
 * as its Parser reads it (a `>>` ends it only where a key is due; a key
 * with no value takes the `>>` as its value; a token that is not a name
 * where a key is due is skipped). Says whether any name in it is
 * /Linearized, and where the dictionary ends (undefined when pdf.js would
 * stop on an error or reach the end of the file). Throws past
 * `scan` bytes (LINEARIZED_SCAN by default).
 */
function scanFirstObject(bytes: Uint8Array, start: number, scan = LINEARIZED_SCAN): FirstObjectScan {
  const from = skipSpace(bytes, start);
  const n = readToken(bytes, from);
  const g = readToken(bytes, n.end);
  const keyword = readToken(bytes, g.end);
  if (typeof n.value !== 'number' || typeof g.value !== 'number' || keyword.value !== 'obj') return { named: false };
  const limit = Math.min(bytes.length, from + scan);
  let at = keyword.end;
  let named = false;
  type Tok = { kind: 'cmd' | 'name' | 'other' | 'eof' | 'error'; text?: string };
  const next = (): Tok => {
    at = skipSpace(bytes, at);
    if (at >= limit) {
      if (limit < bytes.length) throw new UploadXrefError('The first object is too long to read as pdf.js reads it');
      return { kind: 'eof' };
    }
    const c = bytes[at]!;
    if (c === 0x28) {
      let depth = 0;
      for (; at < limit; at++) {
        if (bytes[at] === 0x5c) at++;
        else if (bytes[at] === 0x28) depth++;
        else if (bytes[at] === 0x29 && --depth === 0) break;
      }
      at++;
      return { kind: 'other' };
    }
    if (c === 0x3c || c === 0x3e) {
      if (bytes[at + 1] === c) {
        at += 2;
        return { kind: 'cmd', text: c === 0x3c ? '<<' : '>>' };
      }
      if (c === 0x3e) {
        at++;
        return { kind: 'cmd', text: '>' };
      }
      while (at < limit && bytes[at] !== 0x3e) at++;
      at++;
      return { kind: 'other' };
    }
    if (c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d) {
      at++;
      return { kind: 'cmd', text: String.fromCharCode(c) };
    }
    if (c === 0x29) return { kind: 'error' }; // pdf.js: "Illegal character"
    if (c === 0x2f) {
      const t = token(bytes, at + 1);
      at = t.end;
      const name = pdfJsNameValue(t.text);
      if (name === 'Linearized') named = true;
      return { kind: 'name', text: name };
    }
    const t = token(bytes, at);
    at = Math.max(t.end, at + 1);
    return { kind: 'cmd', text: t.text };
  };
  let peeked: Tok | undefined;
  const peek = () => (peeked ??= next());
  const take = () => {
    const t = peek();
    peeked = undefined;
    return t;
  };
  const value = (depth: number): boolean => {
    const t = take();
    if (t.kind === 'eof' || t.kind === 'error') return false;
    if (t.kind === 'cmd' && t.text === '[') {
      for (;;) {
        const p = peek();
        if (p.kind === 'eof' || p.kind === 'error') return false;
        if (p.kind === 'cmd' && p.text === ']') {
          take();
          return true;
        }
        if (!value(depth + 1)) return false;
      }
    }
    if (t.kind === 'cmd' && t.text === '<<') return dict(depth + 1);
    return true;
  };
  const dict = (depth: number): boolean => {
    if (depth > 256) return false;
    for (;;) {
      const t = peek();
      if (t.kind === 'eof' || t.kind === 'error') return false;
      if (t.kind === 'cmd' && t.text === '>>') {
        take();
        return true;
      }
      take();
      if (t.kind !== 'name') continue;
      if (peek().kind === 'eof') return false;
      if (!value(depth)) return false;
    }
  };
  const open = take();
  if (!(open.kind === 'cmd' && open.text === '<<')) return { named };
  const closed = dict(1);
  return { named, ...(closed ? { end: at } : {}) };
}

/**
 * Where pdf.js's lexer starts reading the first object: `Linearization.create`
 * lexes on from where `checkHeader` stopped, past `%PDF-`, at most 7
 * version bytes above 0x20 and the byte that stopped them (on the header
 * line, if more follows there); byte `start` when no header was found.
 * Exported for the sealed-file structure check (verify/pdf-structure.ts),
 * which must read the header as pdf.js does, by this same code.
 */
export function firstObjectAt(bytes: Uint8Array, start: number): number {
  if (Buffer.from(bytes.subarray(start, start + 5)).toString('latin1') !== '%PDF-') return start;
  let at = start + 5;
  for (let taken = 0; at < bytes.length; taken++) {
    const ch = bytes[at++]!;
    if (ch <= 0x20 || taken >= 7) break;
  }
  return at;
}

/**
 * The first object as pdf.js's `Linearization.create` reads it, from where
 * its header check stopped (`firstObjectAt`, `scanFirstObject`): where it
 * starts lexing, whether any name in that object is /Linearized, and where
 * its dictionary ends. Throws `UploadXrefError` past `scan` bytes
 * (LINEARIZED_SCAN by default, as the upload check reads it; the sealed-file
 * check reads it whole, since a seal's first object may be its page tree,
 * whose /Kids grows with the page count).
 * The one reading of the header and first object that both the upload check
 * and the sealed-file structure check (verify/pdf-structure.ts) use.
 */
export function pdfJsFirstObject(bytes: Uint8Array, start: number, scan = LINEARIZED_SCAN): FirstObjectScan & { lexAt: number } {
  const lexAt = firstObjectAt(bytes, start);
  return { lexAt, ...scanFirstObject(bytes, lexAt, scan) };
}

/**
 * pdf.js's `Linearization.create` on the file's first object (parsed with
 * no table, so a reference is never a valid value): its parameters when it
 * accepts the dictionary, else undefined. pdf.js reads that object without
 * streams and recovers what it can of a dictionary pdf-lib cannot parse, so
 * a first object that names /Linearized and that pdf-lib did not parse as
 * a plain dictionary (a stream, an invalid object) is refused.
 */
function linearization(bytes: Uint8Array, start: number, record: UploadParseRecord): Linearization | undefined {
  const scan = pdfJsFirstObject(bytes, start);
  const first = record.tops.get(skipSpace(bytes, scan.lexAt))?.object;
  const named = scan.named;
  const plain = first instanceof PDFDict && !(first instanceof PDFStream);
  // A mention pdf-lib did not parse as a plain dictionary's own /Linearized
  // entry may still be one to pdf.js: refused.
  if (named && !(plain && first.has(PDFName.of('Linearized')))) {
    throw new UploadXrefError('The first object names /Linearized, but not as a key of a dictionary the PDF library parsed');
  }
  if (!plain) return undefined;
  const lin = first.get(PDFName.of('Linearized'));
  if (!(lin instanceof PDFNumber && lin.asNumber() > 0)) return undefined;
  const int = (key: string, zero = false) => {
    const v = first.get(PDFName.of(key));
    const n = v instanceof PDFNumber ? v.asNumber() : NaN;
    return Number.isInteger(n) && (zero ? n >= 0 : n > 0) ? n : undefined;
  };
  const hints = first.get(PDFName.of('H'));
  const hintsOk = hints instanceof PDFArray && (hints.size() === 2 || hints.size() === 4) &&
    hints.asArray().every((h) => h instanceof PDFNumber && Number.isInteger(h.asNumber()) && h.asNumber() > 0);
  if (int('L') !== bytes.length - start || !hintsOk) return undefined;
  const [o, e, n, t] = [int('O'), int('E'), int('N'), int('T')];
  const p = first.has(PDFName.of('P')) ? int('P', true) : 0;
  if (o === undefined || e === undefined || n === undefined || t === undefined || p === undefined) return undefined;
  // pdf.js reads the first-page cross-reference data just after the first
  // `endobj` bytes it finds (startXRef): they must be this object's own.
  const window = Buffer.from(bytes.subarray(start, start + 1024)).toString('latin1');
  const endobj = scan.end === undefined ? undefined : skipSpace(bytes, scan.end);
  if (endobj === undefined || token(bytes, endobj).text !== 'endobj' || window.indexOf('endobj') !== endobj - start) {
    throw new UploadXrefError('The linearization dictionary does not end at the first endobj pdf.js finds');
  }
  return { objectNumberFirst: o, numPages: n, pageFirst: p };
}

/** pdf.js's `startXRef`: after the first `endobj` of a linearized file, else the number after the last `startxref`. */
function startXref(bytes: Uint8Array, start: number, record: UploadParseRecord): number {
  if (linearization(bytes, start, record)) {
    const window = Buffer.from(bytes.subarray(start, start + 1024)).toString('latin1');
    const at = window.indexOf('endobj');
    if (at < 0) return 0;
    let pos = start + at + 6;
    while (bytes[pos] === 0x20 || bytes[pos] === 0x09 || bytes[pos] === 0x0d || bytes[pos] === 0x0a) pos++;
    return pos - start;
  }
  return pdfJsStartXrefValue(bytes);
}

/**
 * pdf.js's `startXRef` for a file that is not linearized: the number after
 * the last `startxref`, before which it skips only space, tab, CR and LF
 * (not NUL or form feed, which are PDF whitespace too), or 0 when no digits
 * follow. Exported for the sealed-file structure check
 * (verify/pdf-structure.ts), which must read the end of a file as pdf.js
 * does, by this same code.
 */
export function pdfJsStartXrefValue(bytes: Uint8Array): number {
  // pdf.js's backwards scan runs to byte 0, before the header too; the
  // value is still read from the header.
  const at = findLast(bytes, 'startxref');
  if (at < 0) return 0;
  let pos = at + 'startxref'.length;
  while (bytes[pos] === 0x20 || bytes[pos] === 0x09 || bytes[pos] === 0x0d || bytes[pos] === 0x0a) pos++;
  let digits = '';
  while (pos < bytes.length && bytes[pos]! >= 0x20 && bytes[pos]! <= 0x39) digits += String.fromCharCode(bytes[pos++]!);
  const value = Number.parseInt(digits, 10);
  return Number.isNaN(value) ? 0 : value;
}

const startsWith = (bytes: Uint8Array, at: number, text: string) =>
  Buffer.from(bytes.subarray(at, at + text.length)).toString('latin1') === text;

/**
 * Gives every stream pdf-lib parsed the data pdf.js takes, or refuses the
 * upload (`entries`: the cross-reference data pdf.js uses). pdf.js
 * (`Parser.makeStream`) starts the data after the end of the line the
 * `stream` keyword is on, takes /Length bytes (a reference fetched through
 * its table; anything but an integer is 0), and needs `endstream` right
 * after them, else it scans for one (`#findStreamLength`: not followed
 * here, so refused). pdf-lib starts right after `stream` and one of the
 * four line ends it knows, and, unless /Length is a direct number landing
 * on `endstream`, scans for one, counting each `stream` it passes as a
 * nested stream (a `% endstream` comment ends its data early). When
 * pdf-lib's data stops short of pdf.js's by the line end before
 * `endstream` only (a /Length may count it, or it may be data: a
 * Ghostscript Flate stream whose last byte is 0x0a, a raw image mask's
 * last row), the stream is given pdf.js's bytes: the canonical copy is
 * written from them. An object or xref stream has been read already, so
 * one that is filtered (that byte is decoder input) must be pdf.js's to
 * the byte; an unfiltered one's line end is whitespace between its
 * objects, or bytes past the entries the check read. Anything else is
 * refused. A stream pdf-lib read other than as the body
 * of a top-level object (inside an array or dictionary, or an object
 * stream) is refused: only an indirect object may be one.
 */
function framePdfJsStreams(bytes: Uint8Array, start: number, entries: Entry[], record: UploadParseRecord, doc: PDFDocument): void {
  for (const [stream, frame] of record.frames) {
    const where = `in the object at offset ${frame.top}`;
    if (frame.inObjectStream || record.tops.get(frame.top)?.object !== stream) throw new UploadXrefError(`A stream is nested inside another object (${where})`);
    const keyword = skipSpace(bytes, frame.dictEnd);
    if (token(bytes, keyword).text !== 'stream') throw new UploadXrefError(`The stream ${where} does not open with the keyword pdf.js reads`);
    let eol = keyword + 'stream'.length;
    while (eol < bytes.length && bytes[eol] !== 0x0a && bytes[eol] !== 0x0d) eol++;
    const data = bytes[eol] === 0x0d && bytes[eol + 1] === 0x0a ? eol + 2 : eol + 1;
    const after = keyword + 'stream'.length;
    const pdfLibData = after + (startsWith(bytes, after, ' \r\n') ? 3 : startsWith(bytes, after, '\r\n') ? 2 : bytes[after] === 0x0d || bytes[after] === 0x0a ? 1 : 0);
    if (pdfLibData !== data || data > bytes.length) throw new UploadXrefError(`The data of the stream ${where} starts at another byte for pdf.js than for the PDF library`);
    let length = stream.dict.get(PDFName.of('Length'));
    if (length instanceof PDFRef) {
      const why = disagreement(bytes, start, entries, record, doc, length);
      if (why) throw new UploadXrefError(`The /Length of the stream ${where}: ${why}`);
      length = doc.context.lookup(length);
    }
    const n = length instanceof PDFNumber && Number.isInteger(length.asNumber()) ? length.asNumber() : 0;
    const end = data + n;
    if (n < 0 || end > bytes.length || token(bytes, skipSpace(bytes, end)).text !== 'endstream') {
      throw new UploadXrefError(`The /Length of the stream ${where} does not end its data at endstream; pdf.js would search for one`);
    }
    const short = stream.contents.length <= n ? Buffer.from(bytes.subarray(data + stream.contents.length, end)).toString('latin1') : undefined;
    if (short === '') continue;
    if (short === undefined || !['\n', '\r', '\r\n'].includes(short)) {
      throw new UploadXrefError(`The PDF library reads ${stream.contents.length} bytes of data for the stream ${where}, pdf.js ${n}`);
    }
    // Object and xref streams are not assigned to a reference (record.tops has none).
    if (!record.tops.get(frame.top)!.ref) {
      const filtered = stream.dict.get(PDFName.of('Filter'), true) !== undefined || stream.dict.get(PDFName.of('F'), true) !== undefined;
      if (filtered) throw new UploadXrefError(`The PDF library read the object or xref stream ${where} one line end short of pdf.js`);
      continue;
    }
    (stream as unknown as { contents: Uint8Array }).contents = bytes.slice(data, end);
  }
}

/** Refuses an object pdf-lib kept whose number or generation pdf.js truncates to another (`| 0`, from 2^31 up). */
function assertInt32Numbers(record: UploadParseRecord): void {
  for (const tag of record.kept.keys()) {
    const [num, gen] = tag.split(' ').map(Number) as [number, number];
    if ((num | 0) !== num || (gen | 0) !== gen) throw new UploadXrefError(`Object ${tag} is numbered past the 32 bits pdf.js keeps`);
  }
}

/**
 * Refuses an object stream pdf.js may decode otherwise than pdf-lib and
 * qpdf, which ignore a /Predictor (pdf-lib) and the abbreviated filter
 * keys: only no filter, or a direct /FlateDecode with no /DecodeParms, is
 * read alike. Its /N, /First, /Filter and /DecodeParms must be direct
 * (pdf.js fetches a reference through the table).
 */
function assertPlainObjectStream(dict: PDFDict, label: string): void {
  for (const key of ['N', 'First', 'Filter', 'DecodeParms']) direct(dict, key);
  const filter = dict.get(PDFName.of('Filter'));
  if ((filter !== undefined && filter !== PDFName.of('FlateDecode')) || dict.get(PDFName.of('DecodeParms'), true) !== undefined ||
    hasAbbreviatedFilterKey(dict)) {
    throw new UploadXrefError(`Object stream ${label} is encoded in a way that cannot be checked here`);
  }
}

/**
 * Throws UploadXrefError unless pdf.js would read every object reachable
 * from the catalog of `doc` (just loaded from `bytes`, recorded by
 * `withUploadXrefRecord`) from the definition pdf-lib kept, and use the
 * same catalog. Returns how pdf.js finds the objects: through the file's
 * cross-reference data (`table`) or an index rebuilt from its bytes.
 */
export function assertXrefAgreement(bytes: Uint8Array, doc: PDFDocument, record: UploadParseRecord): 'table' | 'rebuilt' {
  // An object pdf-lib cannot parse may be one pdf.js reads (a dictionary
  // with a token pdf-lib refuses, say), and it may be where pdf.js takes
  // its cross-reference data from: refused, reached or not. (Encrypted
  // originals are not checked here: their object streams are ciphertext.)
  for (const [offset, { object }] of record.tops) {
    if (object instanceof PDFInvalidObject) throw new UploadXrefError(`The PDF library cannot parse the object at offset ${offset}`);
  }
  assertInt32Numbers(record);
  for (const at of record.objectStreams.keys()) {
    const stream = record.tops.get(at)?.object;
    if (stream instanceof PDFRawStream) assertPlainObjectStream(stream.dict, `at offset ${at}`);
  }
  const header = Buffer.from(bytes.subarray(0, 1024)).indexOf('%PDF-', 0, 'latin1');
  const start = header < 0 ? 0 : header;
  const rootRef = doc.context.trailerInfo.Root;
  if (!(rootRef instanceof PDFRef)) throw new UploadXrefError('The trailer /Root is not a reference');
  // A linearized file's page /P is read from object /O, and its page count
  // from /N, before the page tree: they must be pdf-lib's.
  const lin = linearization(bytes, start, record);
  if (lin) {
    const pages = doc.getPages();
    const ref = pages[lin.pageFirst]?.ref;
    if (lin.numPages !== pages.length || ref?.objectNumber !== lin.objectNumberFirst || ref.generationNumber !== 0) {
      throw new UploadXrefError('The linearization dictionary names another first page or page count than the page tree');
    }
  }
  const refs = reachable(doc);

  // pdf.js trusts the table when it finds a trailer whose /Root and that
  // catalog's /Pages it can fetch as dictionaries (XRef.parse). It must
  // then read pdf-lib's catalog, and every object as pdf-lib does.
  const table = readXref(bytes, start, startXref(bytes, start, record), record, undefined, undefined, { firstMayFail: true });
  if (table.topDict) {
    const root = table.topDict.get(PDFName.of('Root'));
    const catalog = root instanceof PDFRef ? resolve(bytes, start, table.entries, record, root) : undefined;
    if (catalog?.kind === 'site') {
      const kept = record.kept.get(rootRef.tag);
      if ((root as PDFRef).tag !== rootRef.tag || !kept || !sameSite(kept, catalog.site)) {
        throw new UploadXrefError('pdf.js uses another catalog than the PDF library');
      }
      const catalogObject = doc.context.lookup(rootRef);
      const pages = catalogObject instanceof PDFDict ? catalogObject.get(PDFName.of('Pages')) : undefined;
      const pagesRead = pages instanceof PDFRef ? resolve(bytes, start, table.entries, record, pages) : undefined;
      if (pages instanceof PDFDict || pagesRead?.kind === 'site') {
        // Any reachable object pdf.js would fail to fetch is refused, on the
        // page walk or not: whether pdf.js then rebuilds its index is not
        // emulated (it depends on linearization and on which fetch fails).
        for (const ref of refs) {
          const why = disagreement(bytes, start, table.entries, record, doc, ref);
          if (why) throw new UploadXrefError(why);
        }
        framePdfJsStreams(bytes, start, table.entries, record, doc);
        return 'table';
      }
    } else if (root !== undefined && !(root instanceof PDFRef)) {
      throw new UploadXrefError('The trailer pdf.js reads holds its /Root directly');
    }
  }

  // Otherwise pdf.js rebuilds its index from the raw bytes; every trailer it
  // could then choose must name pdf-lib's catalog.
  const index = indexObjects(bytes, start, record);
  for (const dict of [...index.dicts, ...(table.topDict ? [table.topDict] : [])]) {
    const root = dict.get(PDFName.of('Root'));
    if (!(root instanceof PDFRef) || root.tag !== rootRef.tag) throw new UploadXrefError('pdf.js may use another catalog than the PDF library');
  }
  for (const ref of refs) {
    const why = disagreement(bytes, start, index.entries, record, doc, ref);
    if (why) throw new UploadXrefError(`${why} (rebuilt index)`);
  }
  framePdfJsStreams(bytes, start, index.entries, record, doc);
  return 'rebuilt';
}

// ---------------------------------------------------------------------------
// Encrypted originals.

const sameEntry = (a: Entry, b: Entry) =>
  a.offset === b.offset && a.gen === b.gen && !!a.free === !!b.free && !!a.uncompressed === !!b.uncompressed;

/** pdf.js's page tree from the catalog, through `entries` and pdf-lib's top-level objects: each leaf's reference, or a reason it cannot be read here. */
function pageLeaves(bytes: Uint8Array, start: number, entries: Entry[], record: UploadParseRecord, root: PDFRef): PDFRef[] | string {
  const maxPages = getPdfSealLimits().maxPages;
  const objectAt = (ref: PDFRef): PDFDict | undefined => {
    const read = resolve(bytes, start, entries, record, ref);
    const object = read.kind === 'site' && read.site.kind === 'top' ? record.tops.get(read.site.offset)?.object : undefined;
    return object instanceof PDFDict && !(object instanceof PDFStream) ? object : undefined;
  };
  const catalog = objectAt(root);
  const pages = catalog?.get(PDFName.of('Pages'));
  if (!(pages instanceof PDFRef)) return 'the catalog or its /Pages is not an uncompressed object';
  const leaves: PDFRef[] = [];
  const seen = new Set<string>();
  const walk = (ref: PDFRef, depth: number): string | undefined => {
    if (seen.has(ref.tag) || depth > 64 || leaves.length > maxPages) return 'the page tree is not a tree';
    seen.add(ref.tag);
    const node = objectAt(ref);
    if (!node) return 'a page tree node is not an uncompressed dictionary';
    const kids = node.get(PDFName.of('Kids'));
    if (kids === undefined) {
      leaves.push(ref);
      return undefined;
    }
    if (!(kids instanceof PDFArray)) return 'a page tree node\'s /Kids is not a direct array';
    for (const kid of kids.asArray()) {
      if (!(kid instanceof PDFRef)) return 'a page tree node\'s kid is not a reference';
      const why = walk(kid, depth + 1);
      if (why) return why;
    }
    return undefined;
  };
  return walk(pages, 0) ?? leaves;
}

/**
 * For an encrypted original, which qpdf rewrites (decrypted) before the
 * upload is canonicalized: throws UploadXrefError unless the objects qpdf
 * keeps are the ones pdf.js reads from the original. The checks that need
 * no decryption run on the original as pdf-lib parsed it with
 * `ignoreEncryption` (`doc`, recorded by `withUploadXrefRecord`):
 *
 *   - its cross-reference chain reads cleanly as pdf.js reads it (E1, E2),
 *     with no rebuilt index;
 *   - no object number has two different in-use entries in the chain, nor
 *     a free entry read before an in-use one (qpdf lets an /XRefStm entry
 *     replace a table's free entry; pdf.js does not);
 *   - every in-use entry is an `N G obj` at its offset (qpdf, like pdf.js,
 *     takes the entry; a broken one makes qpdf rebuild the table);
 *   - a linearization dictionary pdf.js accepts names the page tree's page
 *     /P and page count, the tree read through uncompressed objects;
 *   - each object stream the table points into is decrypted (empty user
 *     password: qpdf decrypts nothing else) and its header must list, at
 *     the index the table gives, the object the table puts there, once:
 *     pdf.js takes a member by index, qpdf by the number in the header.
 */
export function assertEncryptedOriginalAgreement(bytes: Uint8Array, doc: PDFDocument, record: UploadParseRecord): void {
  const header = Buffer.from(bytes.subarray(0, 1024)).indexOf('%PDF-', 0, 'latin1');
  const start = header < 0 ? 0 : header;
  const table = readXref(bytes, start, startXref(bytes, start, record), record);
  if (!table.topDict) throw new UploadXrefError('pdf.js would rebuild the cross-reference data of this encrypted file');
  // qpdf does not follow an /XRefStm stream's /Prev, which pdf.js does:
  // the entries each ends with must be the same (what pdf.js finds only
  // past that /Prev, qpdf reads as null).
  if (table.xrefStmPrev) {
    const qpdf = readXref(bytes, start, startXref(bytes, start, record), record, undefined, undefined, { ignoreXrefStmPrev: true });
    const live = (e: Entry | undefined) => (e && !e.free ? e : undefined);
    for (let num = 0; num < Math.max(table.entries.length, qpdf.entries.length); num++) {
      const [a, b] = [live(table.entries[num]), live(qpdf.entries[num])];
      if ((a || b) && !(a && b && sameEntry(a, b))) {
        throw new UploadXrefError(`pdf.js and qpdf read object ${num} of this encrypted file through different cross-reference sections`);
      }
    }
  }
  assertInt32Numbers(record);
  // What qpdf treats as damage, and rebuilds from the raw bytes (keeping
  // the last definition of an object) where pdf.js trusts the table: an
  // object defined twice, a missing or unusable /Size, an entry past it.
  for (const dict of table.dicts) {
    const size = direct(dict, 'Size');
    if (!(size instanceof PDFNumber && Number.isSafeInteger(size.asNumber()) && size.asNumber() >= 0)) {
      throw new UploadXrefError('An encrypted file\'s cross-reference /Size is not a direct non-negative integer');
    }
  }
  const size = (table.topDict.get(PDFName.of('Size')) as PDFNumber).asNumber();
  if (table.highest >= size) throw new UploadXrefError('An encrypted file lists an object past its /Size');
  // Sections that list one object differently (an incremental update)
  // agree only as the redefinitions below do: pdf.js and qpdf take the
  // newest section's entry, which must name the last definition.
  const relisted: PDFRef[] = [];
  for (const [num, list] of table.all) {
    if (num === 0) continue;
    const inUse = list.filter((e) => !e.free);
    if (inUse.some((e) => !sameEntry(e, inUse[0]!))) relisted.push(PDFRef.of(num, inUse[0]!.uncompressed ? inUse[0]!.gen : 0));
    if (list[0]!.free && inUse.length > 0) throw new UploadXrefError(`Object ${num} is free in one cross-reference section and in use in an older one`);
  }
  // An incremental update redefines objects. That is allowed only where
  // pdf.js, pdf-lib and qpdf (even if it rebuilds) all take the LAST
  // definition: every section's /Size covers what it lists, and the table
  // names the last top-level definition of every object defined twice.
  if (record.redefined.size > 0 || relisted.length > 0) {
    for (const { dict, highest } of table.sections) {
      if (highest >= (dict.get(PDFName.of('Size')) as PDFNumber).asNumber()) {
        throw new UploadXrefError('An encrypted file with a redefined object has a section listing past its /Size');
      }
    }
    const tags = new Set([...record.redefined, ...relisted.map((ref) => ref.tag)]);
    for (const tag of tags) {
      const kept = record.kept.get(tag);
      const [num, gen] = tag.split(' ').map(Number) as [number, number];
      const read = resolve(bytes, start, table.entries, record, PDFRef.of(num, gen));
      if (!kept || kept.kind !== 'top' || read.kind !== 'site' || !sameSite(kept, read.site)) {
        throw new UploadXrefError(`An encrypted file's table does not name the last definition of object ${tag}`);
      }
    }
  }
  const lookupDirect = (value: PDFObject | undefined): PDFObject | undefined => {
    if (!(value instanceof PDFRef)) return value;
    const read = resolve(bytes, start, table.entries, record, value);
    return read.kind === 'site' && read.site.kind === 'top' ? record.tops.get(read.site.offset)?.object : undefined;
  };

  const compressed = new Map<number, { num: number; index: number }[]>();
  for (const [num, e] of table.entries.entries()) {
    if (!e || e.free || num === 0) continue;
    if (e.uncompressed) {
      if (!e.offset || objectHeaderAt(bytes, start + e.offset, num, e.gen) === undefined) {
        throw new UploadXrefError(`The cross-reference entry for object ${num} does not point at it`);
      }
    } else {
      let members = compressed.get(e.offset);
      if (!members) compressed.set(e.offset, (members = []));
      members.push({ num, index: e.gen });
    }
  }

  const root = table.topDict.get(PDFName.of('Root'));
  if (!(root instanceof PDFRef)) throw new UploadXrefError('The trailer /Root is not a reference');
  const lin = linearization(bytes, start, record);
  if (lin) {
    const leaves = pageLeaves(bytes, start, table.entries, record, root);
    if (typeof leaves === 'string') throw new UploadXrefError(`A linearized encrypted file whose ${leaves}`);
    const ref = leaves[lin.pageFirst];
    if (lin.numPages !== leaves.length || ref?.objectNumber !== lin.objectNumberFirst || ref.generationNumber !== 0) {
      throw new UploadXrefError('The linearization dictionary names another first page or page count than the page tree');
    }
  }
  // pdf.js opens the file only with its user password; qpdf, given none,
  // also tries the empty password as the OWNER password, and would decrypt
  // a file the sender could not have read without its password.
  const encrypt = lookupDirect(table.topDict.get(PDFName.of('Encrypt')));
  if (!(encrypt instanceof PDFDict)) throw new UploadXrefError('The encryption dictionary is not an uncompressed object');
  const decrypt = emptyPasswordStreams(encrypt, firstId(lookupDirect(table.topDict.get(PDFName.of('ID')))), lookupDirect);
  if (decrypt === 'password') throw new UploadPasswordError();
  if (typeof decrypt === 'string') throw new UploadXrefError(`An encrypted file with ${decrypt}`);
  if (compressed.size === 0) return;

  for (const [streamNum, members] of compressed) {
    const container = table.entries[streamNum];
    if (!container?.uncompressed || container.gen !== 0) throw new UploadXrefError(`Object stream ${streamNum} is not an uncompressed object`);
    const at = objectHeaderAt(bytes, start + container.offset, streamNum, 0);
    if (at === undefined) throw new UploadXrefError(`The cross-reference entry for object stream ${streamNum} does not point at it`);
    const keyword = readToken(bytes, readToken(bytes, readToken(bytes, at).end).end);
    const raw = parseObjectAt(bytes, skipSpace(bytes, keyword.end));
    if (!(raw instanceof PDFRawStream)) throw new UploadXrefError(`Object ${streamNum} is not a stream`);
    direct(raw.dict, 'Length');
    assertPlainObjectStream(raw.dict, String(streamNum));
    const decrypted = decrypt(streamNum, 0, raw.contents);
    if (!decrypted) throw new UploadXrefError(`Object stream ${streamNum} cannot be decrypted here`);
    let data: Uint8Array;
    try {
      data = decodePDFRawStream(PDFRawStream.of(raw.dict, decrypted)).decode();
    } catch {
      throw new UploadXrefError(`Object stream ${streamNum} cannot be decoded`);
    }
    const int = (key: string) => {
      const value = raw.dict.get(PDFName.of(key));
      return value instanceof PDFNumber && Number.isSafeInteger(value.asNumber()) && value.asNumber() >= 0 ? value.asNumber() : undefined;
    };
    const n = int('N');
    const first = int('First');
    if (n === undefined || first === undefined || first > data.length) throw new UploadXrefError(`Object stream ${streamNum} has no usable /N or /First`);
    const tokens = Buffer.from(data.subarray(0, first)).toString('latin1').split(/[\x00\x09\x0a\x0c\x0d\x20]+/).filter((t) => t !== '');
    if (tokens.length !== 2 * n || !tokens.every((t) => /^\d+$/.test(t))) {
      throw new UploadXrefError(`Object stream ${streamNum}'s header is not ${n} number pairs`);
    }
    const numbers = tokens.filter((_t, i) => i % 2 === 0).map(Number);
    for (const { num, index } of members) {
      if (numbers[index] !== num || numbers.filter((x) => x === num).length !== 1) {
        throw new UploadXrefError(`Object ${num} is not the member of object stream ${streamNum} the cross-reference data names`);
      }
    }
  }
}
