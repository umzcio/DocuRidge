/**
 * File-structure check for a sealed PDF: the bytes must hold exactly one
 * unambiguous set of objects, the one every reader resolves.
 *
 * pdf-lib (which reads the manifest and computes the content digest) parses
 * a file front to back and keeps the LAST definition of each object number;
 * it ignores the cross-reference table. Viewers such as pdf.js start at the
 * final `startxref` and fetch each object at the offset the xref chain gives.
 * A file can satisfy both views with different content: an appended update
 * whose xref points a page's content stream at a forged copy, followed by a
 * verbatim genuine copy that pdf-lib keeps; or forged objects prepended to the
 * genuine body with a rebuilt xref. The digest then covers what pdf-lib read
 * while the viewer renders the forgery.
 *
 * The sealer writes one revision with pdf-lib: header, objects, one classic
 * cross-reference table and trailer, `startxref`, `%%EOF` (no object
 * streams, since 2026-10-24; seals made before then put most objects in
 * object streams with one cross-reference stream instead). A pdf-lib
 * load/save round trip writes one of those two shapes. So this check refuses
 * anything else:
 *
 *   post_seal_revision  more than one cross-reference section or `startxref`,
 *                       a `/Prev` or `/XRefStm` link, or bytes after the final
 *                       `%%EOF` (an incremental update, or an attempt at one)
 *   duplicate_object    an object number defined more than once, at the top
 *                       level or inside object streams
 *   xref_mismatch       the cross-reference table and the parsed objects
 *                       disagree: an entry pointing anywhere but the start of
 *                       that object's definition (or the wrong object-stream
 *                       slot), an object pdf-lib parsed that the table does
 *                       not list, a listed object the file does not define,
 *                       `startxref` not pointing at the table, a `/Root`
 *                       other than the one pdf-lib uses, or a reference in
 *                       the document to an object stream or cross-reference
 *                       stream: pdf-lib reads those as containers and holds
 *                       no object at their numbers (so the digest reads the
 *                       reference as one to nothing), while a viewer fetches
 *                       the stream, a Form or Image XObject if its
 *                       dictionary says so. A reference to a number the
 *                       file defines nowhere is null to every reader, and
 *                       is accepted
 *   pdf_structure       not parseable as a PDF without recovery
 *
 * Agreeing on WHICH bytes define each object is not enough: pdf-lib's lexer
 * also tolerates shapes that pdf.js reads differently, or refuses and then
 * repairs by indexing every `N G obj` in the raw bytes (where an object
 * hidden in an unreferenced stream's data can win). The sealer only ever
 * writes pdf-lib's own shapes, so these are refused too:
 *
 *   stream_framing        a stream whose data is not exactly `stream` CRLF or
 *                         LF, a direct integer /Length of bytes, an optional
 *                         EOL, `endstream`, `endobj` (pdf.js starts the data
 *                         after the first EOL and trusts /Length; pdf-lib
 *                         starts it right after `stream` and falls back to
 *                         scanning for `endstream`), or a stream nested inside
 *                         another object
 *   xref_malformed        a cross-reference table or stream pdf.js would not
 *                         read as pdf-lib does, or would reject and repair: a
 *                         subsection count that is not the number of entries
 *                         that follow (pdf-lib ignores the count), an entry
 *                         that is not 20 bytes, an object 0 that is not
 *                         `0000000000 65535 f`, any other free entry (pdf-lib
 *                         writes none: after an unused number it starts a new
 *                         subsection; pdf.js numbers a classic subsection
 *                         that starts at object 1 with a free entry from 0,
 *                         so every entry names the object before the one
 *                         pdf-lib means, and a free entry's fields are bound
 *                         to nothing), a classic table the upload check's
 *                         emulation of pdf.js numbers otherwise than pdf-lib,
 *                         a /Size not above every listed
 *                         object, a /W or /Index that does not describe the
 *                         stream's decoded length exactly, a /W field wider
 *                         than pdf-lib writes (1, 4 and 2 bytes: the bytes
 *                         above a field's low four are shifted out unread)
 *                         or no type field, an entry type
 *                         other than 0, 1 or 2; a first object naming
 *                         /Linearized anywhere, as pdf.js lexes it from where
 *                         its header check stopped (pdf.js then reads the xref
 *                         after it and the page count from it; read by the
 *                         upload check's code, so the end-of-file rule below
 *                         is about the offset pdf.js really uses);
 *                         or an end of file not spelled as pdf-lib writes it
 *                         (`startxref`, LF, the offset, LF, `%%EOF`, then at
 *                         most line ends): pdf.js skips only space, tab, CR
 *                         and LF before the offset, so after a NUL or form
 *                         feed, which pdf-lib skips, it reads offset 0
 *   name_encoding         a name not spelled exactly as pdf-lib writes it,
 *                         e.g. a lower-case or needless `#xx` escape (pdf-lib
 *                         decodes only upper-case escapes, pdf.js decodes
 *                         both, so `/R#6fot` is `Root` to a viewer only), or a
 *                         dictionary that spells one key twice
 *   object_stream_layout  an object stream whose header is not /N plain
 *                         number pairs before /First, whose offsets do not
 *                         strictly increase, or whose objects run past the
 *                         next one's offset (pdf.js parses each object only
 *                         up to the next offset; pdf-lib reads on), that
 *                         holds a stream, or that has anything but whitespace
 *                         between or after its objects (pdf.js reads one
 *                         token past each object and fails on it); one that
 *                         holds no objects (its data is then read by
 *                         nothing here), or any in a file with a classic
 *                         table (pdf-lib writes object streams only with a
 *                         cross-reference stream)
 *   stream_filter         an xref or object stream not encoded as pdf-lib
 *                         writes one (no /Filter, or a direct /FlateDecode,
 *                         and no /DecodeParms, /F, /DP, /FFilter or
 *                         /FDecodeParms): pdf-lib ignores a /Predictor and
 *                         the abbreviated keys, pdf.js applies the predictor
 *                         and reads /F and /DP in place of /Filter and
 *                         /DecodeParms, so the two decode different entries
 *                         or objects (and pdf.js may reject and repair); or
 *                         one whose /FlateDecode data is not one complete
 *                         zlib stream with nothing after it (pdf-lib's
 *                         inflater stops at its end, so bytes after it are
 *                         read by nothing and covered by nothing)
 *   object_framing        an object not closed by `endobj`, an `obj` run into
 *                         the object (pdf.js reads `obj0.95` as one word and
 *                         the object as 0), a comment inside
 *                         an object or the trailer (pdf-lib skips it, a
 *                         raw-bytes repair indexes an `N G obj` in it), or any byte but
 *                         whitespace between objects, the cross-reference
 *                         section and `startxref` (comments only between the
 *                         header and the first object): pdf-lib skips such
 *                         bytes, while pdf.js reads one token past `endobj`,
 *                         fails the fetch on them, and repairs. The header
 *                         line must end with its version (pdf.js reads up to
 *                         seven bytes as the version and lexes the rest of
 *                         the line as objects, pdf-lib skips it as a
 *                         comment), and no comment before the first object
 *                         may hold `N G obj`, `endobj`, `xref`, `startxref` or
 *                         `trailer`
 *   object_generation     an object defined or referenced with a generation
 *                         other than 0: pdf.js fetches an object stream only
 *                         as generation 0 (pdf-lib takes it at any), and the
 *                         sealer writes only generation 0
 *   number_encoding       a number not spelled exactly as pdf-lib writes its
 *                         value (`7.0`, `+7`, `07`, `.5`,
 *                         `89.999999999999993`), one pdf.js's digit-by-digit
 *                         arithmetic reads as another integer or as an
 *                         integer where pdf-lib reads a fraction (or the
 *                         reverse), or a reference whose object or
 *                         generation number is not a plain digit string:
 *                         pdf-lib reads every number with Number(), pdf.js
 *                         accumulates digits and makes a reference only of
 *                         integer tokens, so `7.00000000000000000000001 0 R`
 *                         is object 7 to pdf-lib (and the digest) and no
 *                         object at all to a viewer. Object headers, the
 *                         classic xref's subsection headers, object-stream
 *                         offset pairs and `startxref` must be plain digits
 *                         without leading zeros, as pdf-lib writes them; and
 *                         every number must end at whitespace or a delimiter
 *                         (pdf.js reads `0.5-5000` as the one number 0.55),
 *                         as must the `R` of a reference and `true`, `false`
 *                         and `null` (pdf.js reads `R9` as one unknown
 *                         command, so `[ 4 0 R9 0 R ]` is two references to
 *                         pdf-lib and the digest and none to a viewer)
 *   encrypted             an /Encrypt entry in a trailer or cross-reference
 *                         stream dictionary: viewers would decrypt streams and
 *                         strings the sealer wrote in plain, while pdf-lib
 *                         (loading with ignoreEncryption) and so the digest
 *                         read them as stored. The sealer never encrypts
 *
 * When all of that holds, the object pdf-lib holds for every number is the
 * one a conforming reader fetches through the xref, read the same way, so
 * the digest and the rendered document are the same objects, and every byte
 * of the file belongs to an object, the xref section or the trailer. Objects that
 * nothing references are not refused as such: pdf-lib leaves some in genuine
 * seals, and with the xref a viewer reads exactly as pdf-lib does, no viewer
 * ever falls back to reading them. In case one ever does, verification of a
 * sealed PDF also refuses (defence in depth):
 *
 *   unreferenced_payload  an object outside the signed graph (what the
 *                         trailer's /Root reaches, less the manifest
 *                         attachment the seal adds after the digest) whose
 *                         bytes hold `N G obj`, `endobj`, `xref`, `startxref`
 *                         or `trailer` with any separator pdf.js's repair
 *                         accepts (or, for a stream nothing references,
 *                         whose decoded data does), or such syntax in an
 *                         object or xref stream's dictionary: a carrier whose
 *                         hidden copies a raw-bytes repair would take for the
 *                         document's objects. Likewise a classic trailer
 *                         dictionary holding such syntax, any key but /Size,
 *                         /Root, /Info and /ID, or an /ID that is not two
 *                         strings: pdf.js's repair resumes at the first
 *                         `startxref` bytes after `trailer`, a string in the
 *                         trailer included
 *   trailer_info          a trailer /Info that is not one dictionary of
 *                         plain values (it is not signed, so nothing may
 *                         hang off it)
 *
 * This applies to every manifest and digest version: it hardens the
 * verifier, it is not part of the signed digest.
 */

import {
  PDFArray,
  PDFBool,
  PDFContext,
  PDFDict,
  PDFHexString,
  PDFName,
  PDFNull,
  PDFNumber,
  PDFObject,
  PDFObjectStreamParser,
  PDFParser,
  PDFRawStream,
  PDFRef,
  PDFString,
  PDFXRefStreamParser,
  decodePDFRawStream,
} from 'pdf-lib';
import { inflateSync } from 'node:zlib';
import { PdfDecodeLimitError, withPdfDecodeBudget } from '../pdf/decode-limits';
import { firstObjectAt, pdfJsClassicTable, pdfJsFirstObject, pdfJsStartXrefValue } from '../pdf/upload-xref';
import { assertParseObjectCeiling, withParseObjectCeiling } from '../pdf/object-ceiling';
import { sealedMaxParseObjects } from '../pdf/page-tree';
import { PdfComplexityError } from '../pdf/seal-limits';
import { printable } from './printable';

export type PdfStructureCode =
  | 'pdf_structure'
  | 'post_seal_revision'
  | 'duplicate_object'
  | 'xref_mismatch'
  | 'xref_malformed'
  | 'stream_framing'
  | 'name_encoding'
  | 'object_stream_layout'
  | 'stream_filter'
  | 'object_framing'
  | 'object_generation'
  | 'number_encoding'
  | 'encrypted'
  | 'unreferenced_payload'
  | 'trailer_info';

/** Codes recorded while parsing (the first problem of each is reported). */
type ParseProblemCode = 'stream_framing' | 'name_encoding' | 'object_stream_layout' | 'object_framing' | 'object_generation' | 'number_encoding';

export class PdfStructureError extends Error {
  constructor(
    message: string,
    readonly code: PdfStructureCode,
  ) {
    super(message);
    this.name = 'PdfStructureError';
  }
}

/** Where pdf-lib's parse found an object's definition. */
type Definition =
  | { kind: 'top'; gen: number; offset: number }
  | { kind: 'objstm'; stream: number; index: number };

interface XRefEntry {
  ref: PDFRef;
  offset: number;
  deleted: boolean;
  inObjectStream: boolean;
}

/** pdf-lib 1.17's ByteStream: `slice` copies, `bytes` is the array it reads. */
interface ByteStreamInternals {
  bytes: Uint8Array;
  length: number;
  offset(): number;
  slice(start: number, end: number): Uint8Array;
}

/** The pdf-lib 1.17 object-parser internals this check instruments, per instance. */
interface ObjectParserInternals {
  bytes: ByteStreamInternals;
  context: PDFContext;
  parseObject(): PDFObject;
  parseDict(): PDFDict;
  parseDictOrStream(): PDFObject;
  parseName(): PDFName;
  parseNumberOrRef(): PDFObject;
  parseRawNumber(): number;
  skipComment(): boolean;
}

/** The pdf-lib 1.17 parser internals this check instruments, per instance. */
interface ParserInternals extends ObjectParserInternals {
  parseDocument(): Promise<PDFContext>;
  parseIndirectObject(): Promise<PDFRef>;
  skipWhitespaceAndComments(): void;
  maybeParseCrossRefSection(): { subsections: XRefEntry[][] } | undefined;
  maybeParseTrailerDict(): void;
  maybeParseTrailer(): { lastXRefOffset: string } | undefined;
}

type OffsetPair = { objectNumber: number; offset: number };

/** What pdf-lib's parser of one object stream read: the decoded data, its offset table, and where each member's parse began and ended. */
interface ObjectStreamRead {
  data: Uint8Array;
  pairs: OffsetPair[];
  members: { start: number; end: number }[];
  holdsStream: boolean;
}

interface ObjectStreamLayout extends ObjectStreamRead {
  stream: number;
  dict: PDFDict;
  /** Its data as stored in the file (before any /FlateDecode). */
  stored: Uint8Array;
}

type Extent = { start: number; end: number };

/** What the parse of one indirect object recorded: its body, where the body ended, its stream's framing and data range, and (for an object stream) what that stream's parser read. */
interface ObjectRecord {
  object?: PDFObject;
  objectEnd?: number;
  framing?: string;
  data?: Extent;
  objectStream?: ObjectStreamRead;
}

interface ParsedLayout {
  definitions: Map<number, Definition>;
  duplicates: number[];
  xrefStreams: { ref: PDFRef; offset: number; stream: PDFRawStream }[];
  classicSections: { offset: number; entries: XRefEntry[] }[];
  trailerDicts: PDFDict[];
  startxrefs: number[];
  objectStreams: ObjectStreamLayout[];
  /** Each top-level object's extent, from its `N G obj` to just past its `endobj`, in file order. */
  objectExtents: { num: number; start: number; end: number; data?: Extent }[];
  /** Where each trailer dictionary ends (just past its `>>`). */
  trailerEnds: number[];
  problems: Map<ParseProblemCode, string>;
  context: PDFContext;
}

const PDF_WHITESPACE = '[\\x00\\x09\\x0a\\x0c\\x0d\\x20]';
const TAIL = new RegExp(`startxref${PDF_WHITESPACE}+(\\d+)${PDF_WHITESPACE}+%%EOF${PDF_WHITESPACE}*$`);
/** The end of a file exactly as pdf-lib writes it; line ends, which tools add and no reader minds, may follow. */
const WRITTEN_TAIL = /^startxref\n\d+\n%%EOF[\r\n]*$/;
const OBJECT_HEADER = new RegExp(`^(\\d+)${PDF_WHITESPACE}+(\\d+)${PDF_WHITESPACE}+obj`);
const CR = 0x0d;
const LF = 0x0a;

function fail(message: string, code: PdfStructureCode): never {
  throw new PdfStructureError(message, code);
}

function isPdfWhitespace(byte: number | undefined): boolean {
  return byte === 0x00 || byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d || byte === 0x20;
}

/** PDF whitespace or a delimiter: a byte that ends a number for pdf.js and pdf-lib alike. */
function endsToken(byte: number | undefined): boolean {
  return byte === undefined || isPdfWhitespace(byte) ||
    byte === 0x28 || byte === 0x29 || byte === 0x3c || byte === 0x3e || byte === 0x5b || byte === 0x5d ||
    byte === 0x7b || byte === 0x7d || byte === 0x2f || byte === 0x25;
}

/**
 * Why pdf.js reads `object`, which pdf-lib parsed to `end`, otherwise:
 * pdf-lib takes the `R` of a reference and `true`, `false` and `null` as
 * soon as it matches them, while pdf.js reads a keyword up to whitespace or
 * a delimiter, so `R9` or `true5` is one unknown command to it. In
 * `[ 4 0 R9 0 R ]` pdf-lib reads two references; pdf.js reads none of them.
 * Undefined when the keyword ends a token (or `object` is not one).
 */
export function runInKeyword(bytes: Uint8Array, end: number, object: PDFObject): string | undefined {
  const keyword = object instanceof PDFRef ? 'R' : object instanceof PDFBool || object === PDFNull ? String(object) : undefined;
  if (!keyword || endsToken(bytes[end])) return undefined;
  const shown = shownName(latin1(bytes, end - keyword.length, Math.min(bytes.length, end + 8)));
  return `The keyword ${keyword} runs straight into the next byte (${shown}...); pdf.js reads the two as one unknown word, so a viewer drops the ${keyword === 'R' ? 'reference' : 'value'} pdf-lib reads.`;
}

function matchesAt(bytes: Uint8Array, at: number, keyword: string): boolean {
  if (at < 0 || at + keyword.length > bytes.length) return false;
  for (let i = 0; i < keyword.length; i++) if (bytes[at + i] !== keyword.charCodeAt(i)) return false;
  return true;
}

/** The first byte in [start, end) that is not PDF whitespace, or undefined. */
function firstNonWhitespace(bytes: Uint8Array, start: number, end: number): number | undefined {
  for (let i = start; i < end; i++) if (!isPdfWhitespace(bytes[i])) return i;
  return undefined;
}

function latin1(bytes: Uint8Array, start: number, end: number): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset + start, Math.max(0, end - start)).toString('latin1');
}

/** A name for a message: printable (JSON's escapes, then `printable` for the C1 and bidi controls JSON keeps), and short. */
function shownName(raw: string): string {
  const shown = JSON.stringify(raw.length > 64 ? `${raw.slice(0, 64)}...` : raw);
  return printable(shown.slice(1, -1));
}

/** A direct, non-negative integer. */
function directInteger(value: PDFObject | undefined): number | undefined {
  if (!(value instanceof PDFNumber)) return undefined;
  const n = value.asNumber();
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/**
 * Whether bytes[start, end) are an optional `-` and at most 15 digits without
 * a leading zero (not `-0`): an integer as pdf-lib writes it, which pdf.js
 * reads alike. The common case, checked without building a string.
 */
function integerAt(bytes: Uint8Array, start: number, end: number): boolean {
  const from = bytes[start] === 0x2d ? start + 1 : start;
  const digits = end - from;
  if (digits < 1 || digits > 15 || (bytes[from] === 0x30 && (digits > 1 || from > start))) return false;
  for (let i = from; i < end; i++) if (bytes[i]! < 0x30 || bytes[i]! > 0x39) return false;
  return true;
}

/** A non-negative integer spelled as pdf-lib writes one: plain digits, no leading zero, in the safe range. */
function isPlainInteger(raw: string): boolean {
  return /^(?:0|[1-9]\d*)$/.test(raw) && Number.isSafeInteger(Number(raw));
}

/** The double `steps` units in the last place from `x` (away from zero for positive steps). */
function ulpStep(x: number, steps: number): number {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, x);
  view.setBigInt64(0, view.getBigInt64(0) + BigInt(steps));
  return view.getFloat64(0);
}

/**
 * Whether pdf-lib writes some value as exactly `raw` (`PDFNumber`'s
 * numberToString: shortest round-trip decimal, never an exponent). Where
 * String() would use an exponent (below 1e-6 or from 1e21), numberToString
 * rescales, and its digits can belong to a double a unit or two in the last
 * place from the one Number() reads back (never more than 2 in 700,000
 * random values), so neighbours up to 4 units away count too.
 */
function writtenByPdfLib(raw: string, value: number): boolean {
  const plain = String(value);
  if (!plain.includes('e')) return plain === raw; // numberToString is String() here
  if (PDFNumber.of(value).toString() === raw) return true;
  for (let steps = 1; steps <= 4; steps++) {
    if (PDFNumber.of(ulpStep(value, steps)).toString() === raw || PDFNumber.of(ulpStep(value, -steps)).toString() === raw) return true;
  }
  return false;
}

/**
 * The value pdf.js's lexer (`Lexer.getNumber`) gives `raw`, for the spellings
 * `writtenByPdfLib` accepts (`-?digits[.digits]`): it accumulates every digit
 * into one double and divides once by a power of ten, so past 2^53 its value
 * can differ from Number()'s.
 */
function pdfJsNumber(raw: string): number {
  const sign = raw.startsWith('-') ? -1 : 1;
  let base = 0;
  let divideBy = 0;
  for (let i = sign < 0 ? 1 : 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c === 0x2e) {
      divideBy = 1;
    } else {
      if (divideBy !== 0) divideBy *= 10;
      base = base * 10 + (c - 0x30);
    }
  }
  return sign * (divideBy !== 0 ? base / divideBy : base);
}

/**
 * What is wrong with the number pdf-lib read as `value` from `raw`, or
 * undefined. It must be spelled as pdf-lib writes numbers, and pdf.js must
 * not read it differently where that matters: as an integer where pdf-lib
 * reads a fraction or the reverse, or as another integer (`0.9999999999999999`
 * is 1 to pdf.js). A difference in the last place of a fraction is not
 * refused: pdf-lib's own output has those, and they change nothing a viewer
 * draws.
 */
function numberProblem(raw: string, value: number): string | undefined {
  if (!writtenByPdfLib(raw, value)) {
    return `The number ${shownName(raw)} is not written the way pdf-lib writes ${PDFNumber.of(value).toString()}`;
  }
  // Up to 15 characters hold at most 15 digits, which pdf.js accumulates exactly.
  const viewer = raw.length > 15 ? pdfJsNumber(raw) : value;
  if (viewer !== value && (Number.isInteger(viewer) || Number.isInteger(value))) {
    return `pdf.js reads the number ${raw} as ${viewer}, pdf-lib as ${value}`;
  }
  return undefined;
}

/**
 * `stream` then exactly CRLF or LF, then `/Length` bytes of data, an optional
 * EOL, `endstream`, whitespace and `endobj`: the one framing on which pdf.js
 * (data after the first EOL, length from /Length) and pdf-lib (data right
 * after `stream`, scanning for `endstream` when /Length does not land on it)
 * read the same bytes. Returns what is wrong, or undefined.
 */
function streamFramingProblem(bytes: Uint8Array, stream: PDFRawStream, start: number, end: number): string | undefined {
  const length = directInteger(stream.dict.get(PDFName.of('Length')));
  if (length === undefined) return 'its /Length is not a direct non-negative integer';
  if (end - start !== length) return `/Length is ${length} but its data runs ${end - start} bytes to endstream`;
  const eol = bytes[start - 1] === LF ? (bytes[start - 2] === CR ? 2 : 1) : 0;
  if (eol === 0 || !matchesAt(bytes, start - eol - 'stream'.length, 'stream')) {
    return 'the stream keyword is not followed by exactly CRLF or LF';
  }
  let at = end;
  if (bytes[at] === CR) at++;
  if (bytes[at] === LF) at++;
  if (!matchesAt(bytes, at, 'endstream')) return 'its data is not followed by an EOL and endstream';
  at += 'endstream'.length;
  // pdf.js reads `endstreamendobj` as one word, misses the end and scans the
  // data for the first `endstream` it holds instead.
  const keywordEnd = at;
  while (isPdfWhitespace(bytes[at])) at++;
  if (at === keywordEnd || !matchesAt(bytes, at, 'endobj')) return 'endstream is not followed by whitespace and endobj';
  return undefined;
}

interface SyntaxWatch {
  /** Every object parsed at the top level of this parser (depth 1), with where its parse began and ended. */
  onTopObject?(object: PDFObject, start: number, end: number): void;
  /** Every stream parsed, with its data range in this parser's bytes. */
  onStream(stream: PDFRawStream, dataStart: number, dataEnd: number, depth: number): void;
  /** Whether the parser is inside an object (or the trailer), where a comment is refused. */
  inBody(): boolean;
  problem(code: ParseProblemCode, message: string): void;
}

/**
 * Instrument one pdf-lib parser instance (the file's, or an object
 * stream's): every name it reads must be spelled exactly as pdf-lib writes
 * that name (`asString()`: `#xx` with upper-case hex, only for characters
 * that need it), every dictionary must spell each key once, every number
 * must be spelled as pdf-lib writes it and read alike by pdf.js, every
 * reference must be two plain digit strings and to generation 0, its `R`
 * (and every `true`, `false` and `null`) must end a token, no comment
 * may sit inside an object, and each stream's data range is reported.
 *
 * pdf-lib skips a comment wherever it skips whitespace, so a comment inside a
 * signed object leaves the digest unchanged; pdf.js's raw-bytes repair reads
 * through it and indexes any `N G obj` it holds. pdf-lib never writes a
 * comment after the header. (String and stream data are read without
 * skipping comments, so a `%` there is not one.)
 */
function watchObjectSyntax(parser: ObjectParserInternals, watch: SyntaxWatch): void {
  let depth = 0;
  const parseObject = parser.parseObject.bind(parser);
  parser.parseObject = (): PDFObject => {
    const start = parser.bytes.offset();
    depth += 1;
    try {
      const object = parseObject();
      if (object instanceof PDFRef && object.generationNumber !== 0) {
        watch.problem('object_generation', `The reference ${String(object)} is to a generation other than 0; the sealer writes only generation 0.`);
      }
      const keyword = runInKeyword(parser.bytes.bytes, parser.bytes.offset(), object);
      if (keyword) watch.problem('number_encoding', keyword);
      if (depth === 1) watch.onTopObject?.(object, start, parser.bytes.offset());
      return object;
    } finally {
      depth -= 1;
    }
  };

  // Keys are read by parseDict itself, values through parseObject (one level deeper).
  const frames: { depth: number; keys: Set<PDFName> }[] = [];
  const parseDict = parser.parseDict.bind(parser);
  parser.parseDict = (): PDFDict => {
    frames.push({ depth, keys: new Set() });
    try {
      return parseDict();
    } finally {
      frames.pop();
    }
  };
  const parseName = parser.parseName.bind(parser);
  parser.parseName = (): PDFName => {
    const start = parser.bytes.offset();
    const name = parseName();
    const raw = latin1(parser.bytes.bytes, start, parser.bytes.offset());
    if (name.asString() !== raw) {
      watch.problem(
        'name_encoding',
        `The name ${shownName(raw)} is not written the way pdf-lib writes names (a lower-case or needless #xx escape); pdf-lib and viewers can read it as different names.`,
      );
    }
    const frame = frames[frames.length - 1];
    if (frame && frame.depth === depth) {
      if (frame.keys.has(name)) {
        watch.problem('name_encoding', `A dictionary lists the key ${shownName(name.asString())} more than once; readers need not keep the same value.`);
      }
      frame.keys.add(name);
    }
    return name;
  };

  // Every number is read by parseRawNumber; parseNumberOrRef reads one, or two
  // and an `R` for a reference, whose extents are kept to check both.
  const extents: number[] = [];
  const parseRawNumber = parser.parseRawNumber.bind(parser);
  parser.parseRawNumber = (): number => {
    const start = parser.bytes.offset();
    const value = parseRawNumber();
    const end = parser.bytes.offset();
    extents.push(start, end);
    if (!integerAt(parser.bytes.bytes, start, end)) {
      const wrong = numberProblem(latin1(parser.bytes.bytes, start, end), value);
      if (wrong) watch.problem('number_encoding', `${wrong}; pdf-lib and viewers can read different values, or different objects, from it.`);
    }
    // pdf.js reads a number on through a `-` or into an exponent where
    // pdf-lib stops (`0.5-5000` is 0.55 to pdf.js): pdf-lib always ends a
    // number with whitespace or a delimiter.
    if (!endsToken(parser.bytes.bytes[end])) {
      watch.problem(
        'number_encoding',
        `The number ${shownName(latin1(parser.bytes.bytes, start, end))} runs straight into the next byte; pdf.js can read the two as one number, pdf-lib as two.`,
      );
    }
    return value;
  };
  const parseNumberOrRef = parser.parseNumberOrRef.bind(parser);
  parser.parseNumberOrRef = (): PDFObject => {
    extents.length = 0;
    const object = parseNumberOrRef();
    if (object instanceof PDFRef) {
      const [num, gen] = [latin1(parser.bytes.bytes, extents[0]!, extents[1]!), latin1(parser.bytes.bytes, extents[2]!, extents[3]!)];
      if (!isPlainInteger(num) || !isPlainInteger(gen)) {
        watch.problem(
          'number_encoding',
          `The reference ${shownName(`${num} ${gen}`)} R does not spell its object and generation numbers as plain digits; pdf.js makes a reference only of integer tokens, so a viewer drops the object pdf-lib resolves.`,
        );
      }
    }
    return object;
  };

  const skipComment = parser.skipComment.bind(parser);
  parser.skipComment = (): boolean => {
    const start = parser.bytes.offset();
    const skipped = skipComment();
    if (skipped && watch.inBody()) {
      watch.problem('object_framing', `A comment (at byte ${start}) sits inside an object; pdf-lib skips it, but a viewer repairing the file reads object syntax inside it.`);
    }
    return skipped;
  };

  // parseDictOrStream reads a stream's data with exactly one bytes.slice(start, end).
  let lastSlice: [number, number] | undefined;
  const bytes = parser.bytes;
  const slice = bytes.slice.bind(bytes);
  bytes.slice = (start: number, end: number): Uint8Array => {
    lastSlice = [start, end];
    return slice(start, end);
  };
  const parseDictOrStream = parser.parseDictOrStream.bind(parser);
  parser.parseDictOrStream = (): PDFObject => {
    lastSlice = undefined;
    const object = parseDictOrStream();
    if (object instanceof PDFRawStream && lastSlice) watch.onStream(object, lastSlice[0], lastSlice[1], depth);
    return object;
  };
}

// The object-stream parser is built inside pdf-lib's parseIndirectObject, so
// it is reached through its prototype: each layout parse registers its
// context, and the parser of an object stream in that context is
// instrumented once its offset table is read. Shared through globalThis, as
// in object-ceiling.ts, so that a second copy of this module still sees the
// one installed hook.
type ObjectStreamWatcher = (parser: ObjectParserInternals, pairs: OffsetPair[]) => void;
const OBJECT_STREAM_WATCHERS = Symbol.for('docuridge.pdfObjectStreamWatchers');
const objectStreamWatchers: WeakMap<PDFContext, ObjectStreamWatcher> = ((globalThis as Record<symbol, unknown>)[
  OBJECT_STREAM_WATCHERS
] ??= new WeakMap<PDFContext, ObjectStreamWatcher>()) as WeakMap<PDFContext, ObjectStreamWatcher>;
const WATCHED = Symbol.for('docuridge.pdfObjectStreamWatch');

function installObjectStreamWatch(): void {
  const proto = PDFObjectStreamParser.prototype as unknown as Record<PropertyKey, unknown>;
  if (typeof proto.parseOffsetsAndObjectNumbers !== 'function') {
    throw new Error('pdf-lib PDFObjectStreamParser.parseOffsetsAndObjectNumbers not found; object streams cannot be checked');
  }
  if (proto[WATCHED]) return;
  const original = proto.parseOffsetsAndObjectNumbers as (this: ObjectParserInternals) => OffsetPair[];
  proto.parseOffsetsAndObjectNumbers = function watchedParseOffsets(this: ObjectParserInternals): OffsetPair[] {
    const pairs = original.call(this);
    objectStreamWatchers.get(this.context)?.(this, pairs);
    return pairs;
  };
  proto[WATCHED] = true;
}

installObjectStreamWatch();

/** Parse with pdf-lib exactly as `PDFDocument.load` does, recording where every object came from. */
async function parseLayout(bytes: Uint8Array): Promise<ParsedLayout> {
  // throwOnInvalidObject: a definition pdf-lib can only "recover" is refused,
  // not guessed at differently from a viewer.
  const parser = PDFParser.forBytesWithOptions(bytes, Infinity, true) as unknown as ParserInternals;
  const context = parser.context;
  const layout: ParsedLayout = {
    definitions: new Map(),
    duplicates: [],
    xrefStreams: [],
    classicSections: [],
    trailerDicts: [],
    startxrefs: [],
    objectStreams: [],
    objectExtents: [],
    trailerEnds: [],
    problems: new Map(),
    context,
  };
  const problem = (code: ParseProblemCode, message: string): void => {
    if (!layout.problems.has(code)) layout.problems.set(code, message);
  };
  const define = (objectNumber: number, def: Definition): void => {
    if (layout.definitions.has(objectNumber) || objectNumber === 0) layout.duplicates.push(objectNumber);
    else layout.definitions.set(objectNumber, def);
  };

  let assigned: PDFRef[] | undefined;
  const assign = context.assign.bind(context);
  context.assign = (ref: PDFRef, object: PDFObject): void => {
    assigned?.push(ref);
    assign(ref, object);
  };

  // The indirect object being parsed, if any: its body, its stream's
  // framing, and (for an object stream) what that stream's parser read.
  let current: ObjectRecord | undefined;
  let inTrailer = false;
  watchObjectSyntax(parser, {
    // From an object's `N G obj` to its `endobj`, and in the trailer dictionary.
    inBody: () => current !== undefined || inTrailer,
    onTopObject: (object, _start, end) => {
      if (current) {
        current.object = object;
        current.objectEnd = end;
      }
    },
    onStream: (stream, start, end, depth) => {
      if (!current || depth !== 1) {
        problem('stream_framing', 'A stream is nested inside another object; only an indirect object may be a stream.');
        return;
      }
      current.framing = streamFramingProblem(bytes, stream, start, end);
      current.data = { start, end };
    },
    problem,
  });

  objectStreamWatchers.set(context, (stmParser, pairs) => {
    const objectStream: ObjectStreamRead = { data: stmParser.bytes.bytes, pairs, members: [], holdsStream: false };
    if (current) current.objectStream = objectStream;
    watchObjectSyntax(stmParser, {
      onTopObject: (_object, start, end) => objectStream.members.push({ start, end }),
      onStream: () => {
        objectStream.holdsStream = true;
      },
      inBody: () => true,
      problem,
    });
  });

  const parseIndirectObject = parser.parseIndirectObject.bind(parser);
  parser.parseIndirectObject = async (): Promise<PDFRef> => {
    const offset = parser.bytes.offset();
    assigned = [];
    const record: ObjectRecord = {};
    current = record;
    let ref: PDFRef;
    try {
      ref = await parseIndirectObject();
    } finally {
      current = undefined;
    }
    const inner = assigned;
    assigned = undefined;
    define(ref.objectNumber, { kind: 'top', gen: ref.generationNumber, offset });
    // pdf-lib reads `N G obj` with parseRawInt (digits only); it writes no leading zeros.
    const header = OBJECT_HEADER.exec(latin1(bytes, offset, Math.min(bytes.length, offset + 64)));
    if (!header) {
      problem('object_framing', `The header of object ${ref.objectNumber} is not written as pdf-lib writes one (\`N G obj\` within its first 64 bytes).`);
    } else if (!(isPlainInteger(header[1]!) && isPlainInteger(header[2]!))) {
      problem('number_encoding', `The object header ${shownName(header[0])} is not written as pdf-lib writes one (plain digits, no leading zeros).`);
    }
    // pdf-lib reads the body right after `obj`; pdf.js reads `obj0.95` as
    // one word and takes parseInt of the rest (0) as the object's value.
    if (header && !endsToken(bytes[offset + header[0].length])) {
      problem('object_framing', `The object header ${shownName(latin1(bytes, offset, Math.min(bytes.length, offset + header[0].length + 8)))}... runs straight into the object; pdf.js reads another value for object ${ref.objectNumber} than pdf-lib.`);
    }
    // pdf-lib reads on when `endobj` is missing: it must follow the body
    // after nothing but whitespace, and end where pdf-lib stopped.
    const end = parser.bytes.offset();
    const close = firstNonWhitespace(bytes, record.objectEnd ?? end, end) ?? end;
    if (!matchesAt(bytes, close, 'endobj') || close + 'endobj'.length !== end) {
      problem('object_framing', `Object ${ref.objectNumber} is not closed by endobj right after its body; pdf-lib reads on past it, viewers do not.`);
    }
    layout.objectExtents.push({ num: ref.objectNumber, start: offset, end, data: record.data });
    if (record.framing) {
      problem(
        'stream_framing',
        `The stream in object ${ref.objectNumber} is not framed as pdf-lib writes streams (${record.framing}); viewers would read different bytes than the digest covers.`,
      );
    }
    const topLevel = record.object;
    const type = topLevel instanceof PDFRawStream ? topLevel.dict.lookup(PDFName.of('Type')) : undefined;
    if (type === PDFName.of('ObjStm')) {
      inner.forEach((innerRef, index) => define(innerRef.objectNumber, { kind: 'objstm', stream: ref.objectNumber, index }));
      if (record.objectStream) {
        layout.objectStreams.push({ ...record.objectStream, stream: ref.objectNumber, dict: (topLevel as PDFRawStream).dict, stored: (topLevel as PDFRawStream).contents });
      } else {
        // pdf-lib took it for a container, so it holds no object for this
        // number; unless its members were read, nothing here checks it.
        problem('object_stream_layout', `Object stream ${ref.objectNumber} was not read as one.`);
      }
    } else if (type === PDFName.of('XRef')) {
      layout.xrefStreams.push({ ref, offset, stream: topLevel as PDFRawStream });
    }
    return ref;
  };

  const maybeParseCrossRefSection = parser.maybeParseCrossRefSection.bind(parser);
  parser.maybeParseCrossRefSection = () => {
    parser.skipWhitespaceAndComments();
    const offset = parser.bytes.offset();
    const section = maybeParseCrossRefSection();
    if (section) layout.classicSections.push({ offset, entries: section.subsections.flat() });
    return section;
  };

  const parseDict = parser.parseDict.bind(parser);
  let lastDict: PDFDict | undefined;
  parser.parseDict = (): PDFDict => (lastDict = parseDict());
  const maybeParseTrailerDict = parser.maybeParseTrailerDict.bind(parser);
  parser.maybeParseTrailerDict = (): void => {
    const before = context.trailerInfo;
    lastDict = undefined;
    inTrailer = true;
    try {
      maybeParseTrailerDict();
    } finally {
      inTrailer = false;
    }
    if (context.trailerInfo !== before && lastDict) {
      layout.trailerDicts.push(lastDict);
      layout.trailerEnds.push(parser.bytes.offset());
    }
  };

  const maybeParseTrailer = parser.maybeParseTrailer.bind(parser);
  parser.maybeParseTrailer = () => {
    const trailer = maybeParseTrailer();
    if (trailer) layout.startxrefs.push(Number(trailer.lastXRefOffset));
    return trailer;
  };

  try {
    await parser.parseDocument();
  } finally {
    objectStreamWatchers.delete(context);
  }
  return layout;
}

interface XRefSection {
  entries: XRefEntry[];
  dict: PDFDict;
  offset: number;
  /** An xref stream's decoded data (undefined for a classic table). */
  streamData?: Uint8Array;
}

function xrefEntries(layout: ParsedLayout): XRefSection {
  const [stream] = layout.xrefStreams;
  if (stream) {
    const parser = PDFXRefStreamParser.forStream(stream.stream) as unknown as { bytes: ByteStreamInternals; parseEntries(): XRefEntry[] };
    return { entries: parser.parseEntries(), dict: stream.stream.dict, offset: stream.offset, streamData: parser.bytes.bytes };
  }
  const [section] = layout.classicSections;
  const [trailer] = layout.trailerDicts;
  if (!section || !trailer) fail('The file has no cross-reference table and trailer.', 'pdf_structure');
  return { entries: section.entries, dict: trailer, offset: section.offset };
}

/**
 * A classic table as pdf-lib writes it: `xref`, then subsections of a
 * `<first> <count>` line followed by exactly `count` 20-byte entries, then
 * `trailer`, starting at object 0. pdf-lib ignores the counts (it numbers
 * entries on from each header); pdf.js uses them, so a count that does not
 * match makes it reject the table and rebuild one from the raw bytes.
 * Returns what is wrong, or undefined.
 */
function classicXrefProblem(bytes: Uint8Array, offset: number, entries: XRefEntry[]): string | undefined {
  let at = offset;
  if (!matchesAt(bytes, at, 'xref')) return 'it does not start with the xref keyword';
  at += 'xref'.length;
  const eol = bytes[at] === CR ? (bytes[at + 1] === LF ? 2 : 1) : bytes[at] === LF ? 1 : 0;
  if (eol === 0) return 'the xref keyword is not on a line of its own';
  at += eol;
  const read: { num: number; gen: number; offset: number; free: boolean }[] = [];
  for (;;) {
    while (isPdfWhitespace(bytes[at])) at++;
    if (matchesAt(bytes, at, 'trailer')) break;
    const header = /^(\d{1,10}) (\d{1,10})(?:\r\n|\n|\r)/.exec(latin1(bytes, at, Math.min(bytes.length, at + 24)));
    if (!header) return 'a subsection header is not "<first object> <count>" on a line of its own, or a subsection holds more entries than its count';
    at += header[0].length;
    const first = Number(header[1]);
    const count = Number(header[2]);
    if (read.length === 0 && first !== 0) return `the first subsection starts at object ${first}, not 0`;
    for (let i = 0; i < count; i++) {
      const entry = /^(\d{10}) (\d{5}) ([fn])(?: \r| \n|\r\n)$/.exec(latin1(bytes, at, Math.min(bytes.length, at + 20)));
      if (!entry) return `subsection "${first} ${count}" is not followed by ${count} 20-byte entries`;
      read.push({ num: first + i, offset: Number(entry[1]), gen: Number(entry[2]), free: entry[3] === 'f' });
      at += 20;
    }
  }
  const same = read.length === entries.length && read.every((e, i) => {
    const parsed = entries[i]!;
    return parsed.ref.objectNumber === e.num && parsed.ref.generationNumber === e.gen && parsed.offset === e.offset && parsed.deleted === e.free;
  });
  if (!same) return 'pdf-lib numbers its entries differently from the subsection headers';
  // And pdf.js gives every entry the number pdf-lib gives it. It numbers a
  // subsection that starts at object 1 with a free first entry from 0
  // instead, so each of its entries would name the object before the one
  // pdf-lib means. Read with the upload check's emulation of pdf.js's table
  // reader (upload-xref.ts), not a second one here.
  const viewer = pdfJsClassicTable(bytes, offset + 'xref'.length);
  if (!viewer) return 'pdf.js cannot read it';
  const agrees = viewer.length === read.length && viewer.every((e, i) => {
    const mine = read[i]!;
    return e.num === mine.num && e.offset === mine.offset && e.gen === mine.gen && e.free === mine.free;
  });
  return agrees ? undefined : 'pdf.js numbers its entries differently from pdf-lib (a subsection that starts at object 1 with a free entry is numbered from 0)';
}

/**
 * An xref stream pdf.js reads entry for entry as pdf-lib does: a direct /W
 * of three widths, /Index absent or direct first/count pairs, a direct
 * /Size, entries filling the decoded data exactly (pdf-lib reads missing
 * bytes as zeros, pdf.js rejects the stream), and every type 0, 1 or 2
 * (pdf-lib treats any other as in use, pdf.js rejects it). Returns what is
 * wrong, or undefined.
 */
function xrefStreamProblem(dict: PDFDict, data: Uint8Array): string | undefined {
  const w = dict.get(PDFName.of('W'));
  const widths = w instanceof PDFArray && w.size() === 3 ? w.asArray().map(directInteger) : [];
  if (widths.length !== 3 || widths.some((x) => x === undefined)) return '/W is not a direct array of three non-negative integers';
  const [typeWidth, offsetWidth, genWidth] = widths as [number, number, number];
  // pdf-lib writes the fewest bytes its values need: one for the type, up
  // to four for an offset or stream number, up to two for a generation or
  // index. Both readers build a field in 32 bits, so the bytes of a wider
  // one above the low four are shifted out unread: text of any kind, in the
  // file, bound to no entry. Without a type field every entry is in use.
  if (typeWidth !== 1 || offsetWidth < 1 || offsetWidth > 4 || genWidth < 1 || genWidth > 2) {
    return '/W is not three field widths pdf-lib writes (1 byte, 1 to 4 bytes, 1 or 2 bytes)';
  }
  const size = directInteger(dict.get(PDFName.of('Size')));
  if (size === undefined) return '/Size is not a direct non-negative integer';
  const index = dict.get(PDFName.of('Index'));
  const ranges = index === undefined ? [0, size] : index instanceof PDFArray ? index.asArray().map(directInteger) : [];
  if (ranges.length === 0 || ranges.length % 2 !== 0 || ranges.some((x) => x === undefined)) {
    return '/Index is not a direct array of first/count integer pairs';
  }
  let count = 0;
  for (let i = 1; i < ranges.length; i += 2) count += ranges[i]!;
  const entryWidth = typeWidth + offsetWidth + genWidth;
  if (count * entryWidth !== data.length) {
    return `/W and /Index describe ${count * entryWidth} bytes of entries but the stream holds ${data.length}`;
  }
  for (let i = 0; i < count && typeWidth > 0; i++) {
    let type = 0;
    for (let j = 0; j < typeWidth; j++) type = type * 256 + data[i * entryWidth + j]!;
    if (type > 2) return `an entry has type ${type}`;
  }
  return undefined;
}

/**
 * The shape both readers agree on, for either kind of section: object 0 is
 * the free-list head (`0 65535 f`, as pdf-lib writes it), and /Size is a
 * direct integer above every listed object. (A first object pdf.js would
 * take for a linearization dictionary is refused before this, as pdf.js
 * reads the header: `pdfJsFirstObject`.)
 */
function xrefShapeProblem(bytes: Uint8Array, xref: XRefSection): string | undefined {
  const problem = xref.streamData
    ? xrefStreamProblem(xref.dict, xref.streamData)
    : classicXrefProblem(bytes, xref.offset, xref.entries);
  if (problem) return problem;
  const zero = xref.entries.find((e) => e.ref.objectNumber === 0);
  if (!zero || !zero.deleted || zero.ref.generationNumber !== 65535 || zero.offset !== 0) {
    return 'object 0 is not listed as the free-list head (0 65535 f)';
  }
  // pdf-lib lists no other object as free: after an unused number it starts
  // a new subsection (or /Index pair). A free entry is what makes pdf.js
  // renumber a classic subsection, and its offset and generation fields are
  // bound to nothing, so in a cross-reference stream they are bytes of the
  // file that no check reads.
  const free = xref.entries.find((e) => e.deleted && e.ref.objectNumber !== 0);
  if (free) return `object ${free.ref.objectNumber} is listed as free; pdf-lib lists no free object but object 0`;
  const size = directInteger(xref.dict.get(PDFName.of('Size')));
  const highest = xref.entries.reduce((max, e) => Math.max(max, e.ref.objectNumber), 0);
  // Only a value this check read as a number is shown. pdf-lib writes any
  // other /Size (a string, an array, a dictionary) back as the file's own
  // bytes, line feeds included, and this text goes to a terminal.
  if (size === undefined) return `/Size is missing or is not a direct integer above every listed object (up to ${highest})`;
  if (size <= highest) return `/Size (${size}) is not above every listed object (up to ${highest})`;
  return undefined;
}

/**
 * An object stream pdf.js reads as pdf-lib does: a direct /N and /First, a
 * header of exactly /N plain object-number/offset pairs before /First,
 * offsets that strictly increase, and each object ending at or before the
 * next one's offset (pdf.js parses object i only within
 * [First + offset_i, First + offset_{i+1}); pdf-lib reads on). No member
 * may be a stream, and nothing but whitespace may follow a member up to the
 * next one's offset or the end of the data (pdf.js lexes one token past each
 * object, so any other byte there fails the fetch). Returns what is wrong, or
 * undefined.
 */
function objectStreamProblem(objectStream: ObjectStreamLayout): string | undefined {
  if (objectStream.holdsStream) return 'it holds a stream';
  const { data, pairs, members } = objectStream;
  const n = directInteger(objectStream.dict.get(PDFName.of('N')));
  const first = directInteger(objectStream.dict.get(PDFName.of('First')));
  if (n === undefined || first === undefined) return '/N or /First is not a direct non-negative integer';
  // pdf-lib writes an object stream only for objects it has to put in one.
  // With no members nothing below reads the data, which could then be
  // anything: the content of the Form XObject the same stream claims to be,
  // or object definitions for a raw-bytes repair to find.
  if (n === 0) return 'it holds no objects';
  if (first > data.length) return '/First lies past the end of its data';
  const tokens = latin1(data, 0, first).split(new RegExp(`${PDF_WHITESPACE}+`)).filter((t) => t !== '');
  const header = tokens.every((t) => /^\d+$/.test(t)) && tokens.length === 2 * n && pairs.length === n &&
    pairs.every((p, i) => Number(tokens[2 * i]) === p.objectNumber && Number(tokens[2 * i + 1]) === p.offset);
  if (!header) return `its header before /First is not ${n} object-number/offset pairs`;
  if (members.length !== n) return 'pdf-lib did not read one object per header pair';
  for (let i = 1; i < n; i++) {
    if (pairs[i]!.offset <= pairs[i - 1]!.offset) return 'its offsets do not strictly increase';
    if (members[i - 1]!.end > first + pairs[i]!.offset) {
      return `object ${pairs[i - 1]!.objectNumber} runs past the offset of the next object`;
    }
  }
  for (let i = 0; i < n; i++) {
    const stray = firstNonWhitespace(data, members[i]!.end, i + 1 < n ? members[i + 1]!.start : data.length);
    if (stray !== undefined) return `byte ${stray} after object ${pairs[i]!.objectNumber} is not whitespace`;
  }
  return undefined;
}

/**
 * An xref or object stream encoded as pdf-lib writes one, which pdf.js
 * decodes to the same bytes: no /Filter or a direct /FlateDecode, and none of
 * /DecodeParms, /F, /DP, /FFilter, /FDecodeParms (a null value counts: pdf.js
 * reads `/F null` as "no filter"). Returns what is wrong, or undefined.
 */
function streamFilterProblem(dict: PDFDict): string | undefined {
  for (const key of ['DecodeParms', 'F', 'DP', 'FFilter', 'FDecodeParms']) {
    if (dict.get(PDFName.of(key), true) !== undefined) return `it has a /${key} entry`;
  }
  const filter = dict.get(PDFName.of('Filter'), true);
  if (filter !== undefined && filter !== PDFName.of('FlateDecode')) return '/Filter is not a direct /FlateDecode';
  return undefined;
}

/**
 * The stored data of a /FlateDecode object or xref stream is one complete
 * zlib stream, checksum included, with nothing after it, and inflates to
 * what pdf-lib decoded (`decoded`). pdf-lib's inflater stops at the end of
 * the compressed data and checks no checksum, so bytes after it are read by
 * nothing, yet they are in the file as written: object definitions there are
 * found by a viewer that rebuilds the file from its raw bytes. pdf-lib
 * writes exactly one zlib stream (pako). An unfiltered stream has no such
 * room: its data is the entries or the objects themselves, measured by the
 * checks of each. Returns what is wrong, or undefined.
 */
function storedDataProblem(dict: PDFDict, stored: Uint8Array, decoded: Uint8Array): string | undefined {
  if (dict.get(PDFName.of('Filter'), true) === undefined) return undefined;
  try {
    const inflated = inflateSync(Buffer.from(stored.buffer, stored.byteOffset, stored.byteLength), { info: true, maxOutputLength: decoded.length + 1 }) as unknown as {
      buffer: Buffer;
      engine: { bytesWritten: number };
    };
    if (inflated.engine.bytesWritten !== stored.length) return 'its data holds bytes after the end of its compressed data';
    if (!inflated.buffer.equals(Buffer.from(decoded.buffer, decoded.byteOffset, decoded.byteLength))) return 'its data inflates to other bytes than pdf-lib read';
  } catch {
    return 'its data is not one complete zlib stream';
  }
  return undefined;
}

/**
 * Every byte outside the objects, the cross-reference table and trailer, and
 * the final `startxref`/`%%EOF` is whitespace, with at least one byte of it
 * after each `endobj` and before `startxref`; before the first object, only
 * the `%PDF-x.y` line and whitespace or comments. pdf-lib skips anything
 * else; pdf.js lexes past an object's `endobj` into those bytes and fails the
 * fetch on a token it cannot read. Returns what is wrong, or undefined.
 */
function interObjectProblem(bytes: Uint8Array, layout: ParsedLayout, tailStart: number): string | undefined {
  const extents = fileExtents(bytes, layout, tailStart);
  const version = /^%PDF-\d+\.\d+/.exec(latin1(bytes, 0, Math.min(extents[0]!.start, 32)));
  let at = version ? version[0].length : 0;
  while (version && at < extents[0]!.start) {
    if (bytes[at] === 0x25) while (at < extents[0]!.start && bytes[at] !== CR && bytes[at] !== LF) at++;
    else if (isPdfWhitespace(bytes[at])) at++;
    else break;
  }
  if (!version || at !== extents[0]!.start) return 'the header line is followed by something other than whitespace and comments';
  for (let i = 1; i < extents.length; i++) {
    const [gapStart, gapEnd] = [extents[i - 1]!.end, extents[i]!.start];
    if (gapEnd <= gapStart) return `nothing separates the data ending at byte ${gapStart} from what follows`;
    const stray = firstNonWhitespace(bytes, gapStart, gapEnd);
    if (stray !== undefined) return `byte ${stray} (${shownName(latin1(bytes, stray, Math.min(gapEnd, stray + 8)))}) lies between objects`;
  }
  return undefined;
}

/** The objects, the classic table with its trailer, and the final `startxref`/`%%EOF`, as byte extents in file order. */
function fileExtents(bytes: Uint8Array, layout: ParsedLayout, tailStart: number): Extent[] {
  const extents: Extent[] = [...layout.objectExtents];
  const [section] = layout.classicSections;
  const [trailerEnd] = layout.trailerEnds;
  if (section && trailerEnd !== undefined) extents.push({ start: section.offset, end: trailerEnd });
  extents.push({ start: tailStart, end: bytes.length });
  return extents.sort((a, b) => a.start - b.start);
}

/**
 * The header region, from `%PDF-` to the first object, read as pdf.js reads
 * it and not only as pdf-lib does. pdf-lib writes `%PDF-x.y`, a line feed and
 * one comment of four binary bytes, and skips the rest of the header line and
 * every comment before the first object. pdf.js's checkHeader takes up to
 * seven bytes above space after `%PDF-` as the version and lexes on from the
 * byte after them (`firstObjectAt`, the upload check's own reading), so a
 * comment glued to the version is tokens to pdf.js: a linearization
 * dictionary there sends it to cross-reference data and a page count of the
 * writer's choosing, while pdf-lib and the digest read the genuine file. So
 * the header line must end where pdf.js's version ends, and no comment before
 * the first object may hold the object or cross-reference syntax a viewer
 * acts on (`RECOVERY_TOKEN`, as for every other byte outside the signed
 * document). Called after `interObjectProblem`, which has checked that the
 * region holds only the header line, whitespace and comments. Returns what is
 * wrong, or undefined.
 */
function headerRegionProblem(bytes: Uint8Array, layout: ParsedLayout, tailStart: number): string | undefined {
  const firstStart = fileExtents(bytes, layout, tailStart)[0]!.start;
  let at = /^%PDF-\d+\.\d+/.exec(latin1(bytes, 0, Math.min(firstStart, 32)))![0].length;
  // pdf.js consumes the byte that ends its version: it must be this line end, with no byte of the line before it.
  if (!((bytes[at] === CR || bytes[at] === LF) && firstObjectAt(bytes, 0) === at + 1)) {
    return 'the header line holds more than its version: pdf-lib skips the rest of the line as a comment, pdf.js reads it as objects';
  }
  while (at < firstStart) {
    if (bytes[at] !== 0x25) {
      at++;
      continue;
    }
    const comment = at;
    while (at < firstStart && bytes[at] !== CR && bytes[at] !== LF) at++;
    if (RECOVERY_TOKEN.test(latin1(bytes, comment, at))) {
      return `the comment at byte ${comment}, before the first object, holds object or cross-reference syntax`;
    }
  }
  return undefined;
}

/**
 * The integers pdf-lib reads outside any object (with parseRawInt, digits
 * only): `startxref`, the classic table's subsection headers, and each
 * object stream's object-number/offset pairs. pdf-lib writes them as plain
 * digits without leading zeros (the table's 20-byte entries are zero-padded
 * by design and checked with the table). Returns what is wrong, or undefined.
 */
function headerNumberProblem(bytes: Uint8Array, layout: ParsedLayout, startxref: string): string | undefined {
  if (!isPlainInteger(startxref)) return `startxref ${shownName(startxref)}`;
  const [section] = layout.classicSections;
  if (section) {
    const table = latin1(bytes, section.offset, layout.trailerEnds[0] ?? bytes.length);
    const end = table.indexOf('trailer');
    for (const line of table.slice('xref'.length, end < 0 ? table.length : end).split(/\r\n|\r|\n/)) {
      const tokens = line.split(' ').filter((t) => t !== '');
      if (tokens.length === 2 && !tokens.every(isPlainInteger)) return `the cross-reference subsection header ${shownName(line)}`;
    }
  }
  for (const { data, dict, stream } of layout.objectStreams) {
    const first = directInteger(dict.get(PDFName.of('First')));
    if (first === undefined) continue;
    const tokens = latin1(data, 0, Math.min(first, data.length)).split(new RegExp(`${PDF_WHITESPACE}+`)).filter((t) => t !== '');
    const wrong = tokens.find((t) => !isPlainInteger(t));
    if (wrong !== undefined) return `the number ${shownName(wrong)} in the header of object stream ${stream}`;
  }
  return undefined;
}

/**
 * Throws `PdfStructureError` unless `bytes` is a single-revision PDF whose
 * cross-reference data resolves every object to the one pdf-lib parsed.
 *
 * The parse runs under the parse-object ceiling for sealed PDFs
 * (`maxParseObjects`, default `sealedMaxParseObjects()`): a byte scan before
 * parsing and an exact count during it. Past it, rejects with
 * `PdfComplexityError('parse_objects')`; past a decode limit, with
 * `PdfDecodeLimitError`.
 *
 * With `unreferencedPayloads` (sealed-PDF verification), also refuses an
 * /Info that is not a dictionary of plain values (`trailer_info`) and object
 * or cross-reference syntax outside the signed graph (`unreferenced_payload`). Files we
 * write ourselves (canonical copies, at upload and at seal) skip that scan:
 * their unreferenced objects are pdf-lib's own leftovers, and a false hit
 * there would refuse an upload rather than a forged seal.
 */
export async function checkPdfStructure(
  bytes: Uint8Array,
  options: { maxParseObjects?: number; unreferencedPayloads?: boolean } = {},
): Promise<void> {
  if (Buffer.from(bytes.subarray(0, 5)).toString('latin1') !== '%PDF-') {
    fail('The file does not start with a PDF header.', 'pdf_structure');
  }
  const maxObjects = options.maxParseObjects ?? sealedMaxParseObjects();
  assertParseObjectCeiling(bytes, maxObjects);

  // The parse decodes object and xref streams, so it shares the decode
  // limits. pdf-lib turns a limit hit inside an object into an "invalid
  // object", so the parse error is held until the budget has had its say.
  const parsed = await withPdfDecodeBudget(async () => {
    try {
      return { layout: await withParseObjectCeiling(() => parseLayout(bytes), maxObjects) };
    } catch (err) {
      if (err instanceof PdfDecodeLimitError || err instanceof PdfComplexityError) throw err;
      return { error: err };
    }
  });
  if (!parsed.layout) {
    // pdf-lib's own message, which may quote bytes of the file.
    const detail = parsed.error instanceof Error ? parsed.error.message : String(parsed.error);
    fail(`The file is not a well-formed PDF (${printable(detail.length > 300 ? `${detail.slice(0, 300)}...` : detail)}).`, 'pdf_structure');
  }
  const layout = parsed.layout;

  // 0. No /Encrypt (whatever its value, null included) in any trailer or
  //    xref stream dictionary pdf-lib read, checked before anything else is
  //    wrong with the file: the sealer never encrypts, and a viewer would
  //    decrypt streams and strings that pdf-lib (which loads with
  //    ignoreEncryption), and so the digest, read as stored.
  const trailers = [...layout.trailerDicts, ...layout.xrefStreams.map((s) => s.stream.dict)];
  if (layout.context.trailerInfo.Encrypt !== undefined || trailers.some((dict) => dict.get(PDFName.of('Encrypt'), true) !== undefined)) {
    fail('The file carries an /Encrypt entry; a sealed PDF is never encrypted, and viewers would decrypt the plain content the digest covers into something else.', 'encrypted');
  }

  // 1. One revision: one xref section, one startxref, nothing after %%EOF.
  const tailFrom = Math.max(0, bytes.length - 1024);
  const tail = TAIL.exec(Buffer.from(bytes.subarray(tailFrom)).toString('latin1'));
  if (!tail) {
    fail('The file has data after its final %%EOF, or does not end with startxref/%%EOF; it was modified after sealing.', 'post_seal_revision');
  }
  const tailStart = tailFrom + tail.index;
  const sections = layout.xrefStreams.length + layout.classicSections.length;
  if (sections > 1 || layout.startxrefs.length > 1 || (layout.xrefStreams.length > 0 && layout.trailerDicts.length > 0) || layout.trailerDicts.length > 1) {
    fail(
      `The file has ${Math.max(sections, layout.startxrefs.length)} revisions (incremental updates after the seal); a sealed PDF has exactly one.`,
      'post_seal_revision',
    );
  }
  if (sections === 0 || layout.startxrefs.length === 0) {
    fail('The file has no cross-reference section.', 'pdf_structure');
  }

  // 2. One definition per object number.
  if (layout.duplicates.length > 0) {
    const numbers = [...new Set(layout.duplicates)].slice(0, 5).join(', ');
    fail(`Object number(s) ${numbers} are defined more than once; readers would not agree on which copy is the document.`, 'duplicate_object');
  }

  // 3. Generation 0 only: pdf.js fetches an object stream as generation 0
  //    whatever its definition says, and pdf-lib numbers its members gen 0.
  for (const [n, def] of layout.definitions) {
    if (def.kind === 'top' && def.gen !== 0) {
      fail(`Object ${n} is written with generation ${def.gen}; the sealer writes only generation 0, and viewers fetch some objects only as generation 0.`, 'object_generation');
    }
  }
  const generation = layout.problems.get('object_generation');
  if (generation) fail(generation, 'object_generation');

  // 4. Every number is spelled as pdf-lib writes it, and every reference is
  //    two plain digit strings: pdf.js makes a reference only of integer
  //    tokens, and reads some spellings pdf-lib takes for an integer otherwise.
  const numbers = layout.problems.get('number_encoding');
  if (numbers) fail(numbers, 'number_encoding');
  const header = headerNumberProblem(bytes, layout, tail[1]!);
  if (header) fail(`The file is not written as pdf-lib writes one (${header} is not plain digits without leading zeros).`, 'number_encoding');

  // 5. Every object is written in a shape pdf.js reads as pdf-lib does, and
  //    nothing but whitespace lies between objects.
  for (const code of ['stream_framing', 'name_encoding', 'object_stream_layout', 'object_framing'] as const) {
    const message = layout.problems.get(code);
    if (message) fail(message, code);
  }
  const stray = interObjectProblem(bytes, layout, tailStart);
  if (stray) {
    fail(`The file is not laid out as pdf-lib writes one (${stray}); pdf-lib skips such bytes, while a viewer reads on past the endobj before them and fails to read that object (dropping it, or rebuilding the file from the raw bytes).`, 'object_framing');
  }
  const headerRegion = headerRegionProblem(bytes, layout, tailStart);
  if (headerRegion) {
    fail(`The file's header is not written as pdf-lib writes one (${headerRegion}); a viewer can take cross-reference data, a page count or objects from those bytes, which no check or digest covers.`, 'object_framing');
  }
  for (const { ref, stream } of layout.xrefStreams) {
    const problem = streamFilterProblem(stream.dict);
    if (problem) fail(`The cross-reference stream (object ${ref.objectNumber}) is not encoded as pdf-lib writes one (${problem}); pdf.js would decode different entries from it.`, 'stream_filter');
  }
  // pdf-lib writes object streams only together with a cross-reference
  // stream (`save()` with object streams), never under a classic table. One
  // there is a container pdf-lib holds no object for, at a number a classic
  // entry lets a viewer fetch as an ordinary stream.
  if (layout.classicSections.length > 0 && layout.objectStreams.length > 0) {
    fail(
      `Object ${layout.objectStreams[0]!.stream} is an object stream in a file with a classic cross-reference table; pdf-lib writes object streams only with a cross-reference stream, and reads this one as a container where a viewer can fetch it as a stream.`,
      'object_stream_layout',
    );
  }
  for (const objectStream of layout.objectStreams) {
    const problem = streamFilterProblem(objectStream.dict);
    if (problem) fail(`Object stream ${objectStream.stream} is not encoded as pdf-lib writes one (${problem}); pdf.js would decode different objects from it.`, 'stream_filter');
  }
  for (const objectStream of layout.objectStreams) {
    const problem = objectStreamProblem(objectStream);
    if (problem) {
      fail(`Object stream ${objectStream.stream} is not laid out as pdf-lib writes one (${problem}); viewers would read different objects from it.`, 'object_stream_layout');
    }
  }

  const xref = xrefEntries(layout);
  if (xref.dict.has(PDFName.of('Prev')) || xref.dict.has(PDFName.of('XRefStm'))) {
    fail('The cross-reference section links to another (/Prev or /XRefStm); a sealed PDF has exactly one revision.', 'post_seal_revision');
  }
  const startxref = layout.startxrefs[0]!;
  if (startxref !== Number(tail[1]) || startxref !== xref.offset) {
    fail(`startxref (${startxref}) does not point at the cross-reference section (offset ${xref.offset}).`, 'xref_mismatch');
  }
  // pdf.js takes a file for linearized when the first object it lexes, from
  // where its header check stopped, is a dictionary with /Linearized; it
  // then reads its cross-reference data after the first `endobj`, and its
  // page count and first page from that dictionary, not from the final
  // startxref and the page tree. The sealer never writes one, so a first
  // object that names /Linearized anywhere is refused, read by the upload
  // check's own code (`pdfJsFirstObject`, upload-xref.ts) so the two cannot
  // drift. With that refused, the offset pdf.js uses is the one below.
  let linearized: boolean;
  try {
    linearized = pdfJsFirstObject(bytes, 0, bytes.length).named;
  } catch {
    linearized = true; // a first object nested too deep to read as pdf.js does
  }
  if (linearized) {
    fail('The first object pdf.js reads names /Linearized: a viewer would take the file for a linearized one and read its cross-reference data, page count and first page from that dictionary instead of the final startxref. The sealer never writes one.', 'xref_malformed');
  }
  // The end of the file is spelled as pdf-lib writes it, and pdf.js reads
  // the same offset from it. pdf-lib skips any PDF whitespace around the
  // number after `startxref`; pdf.js skips only space, tab, CR and LF
  // there, so after a NUL or a form feed it finds no digits, takes offset
  // 0, fails to read a table there and rebuilds its index from the raw
  // bytes. `pdfJsStartXrefValue` is the upload check's own reading of
  // pdf.js (upload-xref.ts), so the two cannot drift.
  if (!WRITTEN_TAIL.test(tail[0]) || pdfJsStartXrefValue(bytes) !== startxref) {
    fail(
      'The end of the file is not written as pdf-lib writes it (startxref, a line feed, the offset, a line feed, %%EOF): pdf.js skips fewer bytes than pdf-lib before the offset and reads another one, so a viewer would look for the cross-reference section elsewhere and rebuild it from the raw bytes.',
      'xref_malformed',
    );
  }
  for (const container of [
    ...layout.objectStreams.map((s) => ({ label: `Object stream ${s.stream}`, dict: s.dict, stored: s.stored, decoded: s.data })),
    ...(xref.streamData ? layout.xrefStreams.map((s) => ({ label: `The cross-reference stream (object ${s.ref.objectNumber})`, dict: s.stream.dict, stored: s.stream.contents, decoded: xref.streamData! })) : []),
  ]) {
    const problem = storedDataProblem(container.dict, container.stored, container.decoded);
    if (problem) fail(`${container.label} is not encoded as pdf-lib writes one (${problem}); those bytes are in the file for a viewer rebuilding it to read, and no check or digest covers them.`, 'stream_filter');
  }
  const shape = xrefShapeProblem(bytes, xref);
  if (shape) {
    fail(`The cross-reference section is not one pdf.js reads as pdf-lib does (${shape}); a viewer would rebuild it from the raw bytes.`, 'xref_malformed');
  }
  const root = xref.dict.get(PDFName.of('Root'));
  if (!(root instanceof PDFRef) || layout.context.trailerInfo.Root !== root) {
    fail('The trailer /Root is not the catalog pdf-lib resolves.', 'xref_mismatch');
  }

  // 6. The xref resolves every object to exactly the definition pdf-lib holds,
  //    and lists every object pdf-lib holds.
  const listed = new Set<number>();
  for (const entry of xref.entries) {
    const n = entry.ref.objectNumber;
    if (listed.has(n)) fail(`The cross-reference table lists object ${n} more than once.`, 'xref_mismatch');
    listed.add(n);
    if (entry.deleted || n === 0) continue;
    const def = layout.definitions.get(n);
    const matches = def !== undefined && (entry.inObjectStream
      ? def.kind === 'objstm' && def.stream === entry.offset && def.index === entry.ref.generationNumber
      : def.kind === 'top' && def.offset === entry.offset && def.gen === entry.ref.generationNumber);
    if (!matches) {
      fail(
        def === undefined
          ? `The cross-reference table lists object ${n}, which the file does not define.`
          : `The cross-reference table resolves object ${n} somewhere other than its definition in the file.`,
        'xref_mismatch',
      );
    }
  }
  const resolved = new Set(xref.entries.filter((e) => !e.deleted).map((e) => e.ref.objectNumber));
  const xrefStreamNumber = layout.xrefStreams[0]?.ref.objectNumber;
  for (const n of layout.definitions.keys()) {
    if (resolved.has(n) || n === xrefStreamNumber) continue;
    fail(`Object ${n} is defined in the file but not resolved by the cross-reference table.`, 'xref_mismatch');
  }
  //    And every number the document refers to is either an object pdf-lib
  //    holds or defined nowhere in the file. pdf-lib holds no object for an
  //    object stream or a cross-reference stream (it reads them as
  //    containers), while a viewer fetches the stream the table lists at
  //    that number: a reference to one is nothing to pdf-lib and to the
  //    digest, and a Form or Image XObject to a viewer when the container's
  //    dictionary says so. A reference to a number the file does not define
  //    is left alone: the table cannot list it in use (checked above), so
  //    every reader takes it for null, and seals of uploads that held such a
  //    reference carry it.
  for (const n of reachableObjects(layout.context, xref.dict, true)) {
    if (layout.definitions.has(n) && layout.context.lookup(PDFRef.of(n, 0)) === undefined) {
      fail(
        `Object ${n} is an object stream or a cross-reference stream, which pdf-lib reads as a container and not as an object, yet the document refers to it; a viewer would fetch the stream there, which the digest does not cover.`,
        'xref_mismatch',
      );
    }
  }

  // 7. (Sealed PDFs only.) Nothing outside the signed document can stand in for it.
  if (options.unreferencedPayloads) {
    const info = trailerInfoProblem(layout.context, xref.dict);
    if (info) fail(`The trailer /Info ${info}; it may hold only plain values.`, 'trailer_info');
    const payload = classicTrailerProblem(bytes, layout) ?? await withPdfDecodeBudget(async () => unreferencedPayloadProblem(bytes, layout, xref.dict));
    if (payload) {
      fail(`${payload}; a viewer that rebuilt the file from its raw bytes could take it for part of the document.`, 'unreferenced_payload');
    }
  }
}

/**
 * Separators and tokens of pdf.js's raw-bytes repair (`XRef.indexObjects`),
 * which runs JS `\s` over the bytes as latin1 (so \x0b and \xa0 separate too)
 * and acts on an object header, `endobj`, `xref`, `trailer` and `startxref`.
 * Matched as a superset: PDF whitespace as well, and without pdf.js's word
 * boundaries (after an `xref` token it seeks the next `trailer` bytes
 * anywhere).
 */
const REPAIR_SPACE = '[\\x00\\x09-\\x0d\\x20\\xa0]';
const RECOVERY_TOKEN = new RegExp(`\\d${REPAIR_SPACE}+\\d+${REPAIR_SPACE}+obj|endobj|xref|trailer`);

/** True when `value` holds a reference at any depth. */
function holdsReference(value: PDFObject): boolean {
  if (value instanceof PDFRef || value instanceof PDFRawStream) return true;
  if (value instanceof PDFDict) return value.values().some(holdsReference);
  if (value instanceof PDFArray) return value.asArray().some(holdsReference);
  return false;
}

/**
 * The trailer /Info, when present, is one dictionary (direct, or one
 * indirect object) of plain values: no reference or stream at any depth. It
 * is outside the signed graph, so nothing may hang off it. Returns what is
 * wrong, or undefined.
 */
function trailerInfoProblem(context: PDFContext, trailer: PDFDict): string | undefined {
  const info = trailer.get(PDFName.of('Info'), true);
  if (info === undefined) return undefined;
  const dict = info instanceof PDFRef ? context.lookup(info) : info;
  if (!(dict instanceof PDFDict)) return 'is not a dictionary';
  return holdsReference(dict) ? 'refers to other objects' : undefined;
}

/** The trailer keys pdf-lib writes (`PDFWriter.createTrailerDict`; /Encrypt, the fifth, is refused before this). */
const TRAILER_KEYS = new Set(['/Size', '/Root', '/Info', '/ID']);

/**
 * What a classic trailer dictionary holds that the sealer never writes
 * there, described; or undefined (also for a file with a cross-reference
 * stream, whose dictionary `unreferencedPayloadProblem` scans). No digest
 * covers the trailer, and pdf-lib reads only its /Root, /Info, /Encrypt and
 * /ID, so anything else in it is carried along unseen: a string holding
 * `startxref` and then `N G obj` definitions is where pdf.js's raw-bytes
 * repair resumes after the `trailer` keyword, and its definitions replace
 * the genuine objects of the same numbers. So it may hold only /Size, /Root,
 * /Info and an /ID of two strings, and its bytes none of the tokens that
 * repair acts on (the /Info and /ID values included, when written there).
 */
function classicTrailerProblem(bytes: Uint8Array, layout: ParsedLayout): string | undefined {
  const [section] = layout.classicSections;
  const [dict] = layout.trailerDicts;
  const [end] = layout.trailerEnds;
  if (!section || !dict || end === undefined) return undefined;
  const extra = dict.keys().map((k) => k.asString()).filter((k) => !TRAILER_KEYS.has(k));
  if (extra.length > 0) return `The trailer dictionary holds ${extra.slice(0, 5).map(shownName).join(', ')}, which the sealer never writes there`;
  const id = dict.get(PDFName.of('ID'), true);
  if (id !== undefined && !(id instanceof PDFArray && id.size() === 2 && id.asArray().every((v) => v instanceof PDFHexString || v instanceof PDFString))) {
    return 'The trailer dictionary holds an /ID that is not two strings';
  }
  // The table's entries are digits, `f` and `n` (checked with the table), so
  // the first `trailer` after it is the keyword; what follows is the dictionary.
  const text = latin1(bytes, section.offset, end);
  const keyword = text.indexOf('trailer');
  if (keyword < 0 || RECOVERY_TOKEN.test(text.slice(keyword + 'trailer'.length))) {
    return 'The trailer dictionary holds object or cross-reference syntax';
  }
  return undefined;
}

/**
 * The object numbers of the signed document: everything reachable from the
 * trailer's /Root, except through the catalog's /AF and /Names
 * /EmbeddedFiles (the manifest attachment, which the seal adds after taking
 * the digest), or, with `attachments`, through those too.
 */
function reachableObjects(context: PDFContext, trailer: PDFDict, attachments: boolean): Set<number> {
  const seen = new Set<number>();
  const root = trailer.get(PDFName.of('Root'));
  const catalog = root instanceof PDFRef ? context.lookup(root) : undefined;
  const stack: PDFObject[] = root ? [root] : [];
  /**
   * Queue the values that can lead anywhere. One at a time: an array of
   * 150,000 numbers is an ordinary object, and spread into one push() call
   * its elements overflow the call stack.
   */
  const pushAll = (values: PDFObject[]): void => {
    for (const v of values) {
      if (v instanceof PDFRef || v instanceof PDFDict || v instanceof PDFArray || v instanceof PDFRawStream) stack.push(v);
    }
  };
  /** Entries of `dict` other than `skip`, as values to visit. */
  const without = (dict: PDFDict, skip: string): PDFObject[] => dict.entries().filter(([k]) => k.asString() !== skip).map(([, v]) => v);
  while (stack.length > 0) {
    const value = stack.pop()!;
    if (value instanceof PDFRef) {
      if (seen.has(value.objectNumber)) continue;
      seen.add(value.objectNumber);
      const target = context.lookup(value);
      if (target) stack.push(target);
    } else if (value === catalog && value instanceof PDFDict && !attachments) {
      pushAll(without(value, '/AF').filter((v) => v !== value.get(PDFName.of('Names'))));
      const names = value.get(PDFName.of('Names'));
      if (names instanceof PDFRef) seen.add(names.objectNumber);
      const namesDict = names instanceof PDFRef ? context.lookup(names) : names;
      if (namesDict instanceof PDFDict) pushAll(without(namesDict, '/EmbeddedFiles'));
    } else if (value instanceof PDFDict) {
      pushAll(value.values());
    } else if (value instanceof PDFArray) {
      pushAll(value.asArray());
    } else if (value instanceof PDFRawStream) {
      stack.push(value.dict);
    }
  }
  return seen;
}

/**
 * The first place outside the signed document whose bytes hold a token
 * pdf.js's raw-bytes repair acts on, described; or undefined. Such bytes are
 * a carrier: pdf-lib skips them, but a viewer that ever re-indexes the file
 * finds the `N G obj` copies inside, and later copies win. Scanned:
 *   - every object outside the signed graph (`reachableObjects`): one nothing
 *     references, the /Info dictionary, and the manifest attachment's objects,
 *     on its bytes as written (for an object-stream member, its bytes in the
 *     decoded object stream); a stream that nothing references at all also
 *     on its data as pdf-lib decodes it (an image filter pdf-lib cannot decode
 *     is checked as written only);
 *   - the dictionaries of object and xref streams, which pdf.js reads as
 *     objects too (their data holds members and binary entries).
 * The signed graph is not scanned, so a document about PDF syntax verifies.
 */
function unreferencedPayloadProblem(bytes: Uint8Array, layout: ParsedLayout, trailer: PDFDict): string | undefined {
  const signed = reachableObjects(layout.context, trailer, false);
  const referenced = reachableObjects(layout.context, trailer, true);
  // The catalog and its /Names dictionary may hold the attachment entries
  // inline, which the digest skips; they hold no document text, so their own
  // bytes are scanned too.
  const root = trailer.get(PDFName.of('Root'));
  const catalog = root instanceof PDFRef ? layout.context.lookup(root) : undefined;
  const names = catalog instanceof PDFDict ? catalog.get(PDFName.of('Names')) : undefined;
  for (const ref of [root, names]) if (ref instanceof PDFRef) signed.delete(ref.objectNumber);
  const info = trailer.get(PDFName.of('Info'));
  if (info instanceof PDFRef) referenced.add(info.objectNumber);
  const containers = new Set([...layout.objectStreams.map((s) => s.stream), ...layout.xrefStreams.map((s) => s.ref.objectNumber)]);
  const has = (data: Uint8Array, start: number, end: number) => RECOVERY_TOKEN.test(latin1(data, start, end));
  for (const { num, start, end, data } of layout.objectExtents) {
    const header = OBJECT_HEADER.exec(latin1(bytes, start, Math.min(end, start + 64)));
    const bodyStart = header ? start + header[0].length : start;
    const bodyEnd = end - 'endobj'.length;
    if (containers.has(num)) {
      if (has(bytes, bodyStart, data?.start ?? bodyEnd) || (data && has(bytes, data.end, bodyEnd))) {
        return `The dictionary of object or cross-reference stream ${num} holds object or cross-reference syntax`;
      }
      continue;
    }
    if (signed.has(num)) continue;
    if (!header || has(bytes, bodyStart, bodyEnd)) {
      return `Object ${num}, which is not part of the signed document, holds object or cross-reference syntax`;
    }
    const object = layout.context.lookup(PDFRef.of(num, 0));
    if (object instanceof PDFRawStream && !referenced.has(num)) {
      let decoded: Uint8Array | undefined;
      try {
        decoded = decodePDFRawStream(object).decode();
      } catch (err) {
        if (err instanceof PdfDecodeLimitError) throw err;
      }
      if (decoded && has(decoded, 0, decoded.length)) {
        return `The stream in object ${num}, which nothing in the document references, decodes to object or cross-reference syntax`;
      }
    }
  }
  for (const objectStream of layout.objectStreams) {
    for (const [index, pair] of objectStream.pairs.entries()) {
      const member = objectStream.members[index];
      if (!member || signed.has(pair.objectNumber)) continue;
      if (has(objectStream.data, member.start, member.end)) {
        return `Object ${pair.objectNumber} (in object stream ${objectStream.stream}), which is not part of the signed document, holds object or cross-reference syntax`;
      }
    }
  }
  return undefined;
}
