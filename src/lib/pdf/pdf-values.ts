/**
 * What the checks of a canonical copy share when they read pdf-lib objects
 * (resource-check.ts and the modules it calls: geometry-check.ts,
 * pattern-resources.ts, colour-check.ts; stream-data-check.ts): the error
 * they refuse a copy with, the walk over every dictionary and array of a
 * file, and a few small readers. One copy of each, so that two checks
 * cannot come to read the same object differently.
 *
 * Worker-side: pdf-lib, decode-limits.ts and seal-limits.ts only. No prisma,
 * env, crypto, audit or logger imports, and no file reads.
 */

import {
  PDFArray, PDFContentStream, PDFDict, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream,
  type PDFDocument, type PDFObject,
} from 'pdf-lib';
import { PdfDecodeLimitError, usesPredictor } from './decode-limits';
import { PdfComplexityError, getPdfSealLimits } from './seal-limits';
import { FILTER_SHRINKS, FILTER_WORK, FILTER_WORK_UNKNOWN, WORK, spendWork } from './work-budget';

/** A resource pdf.js would draw otherwise than other viewers (the caller refuses the copy as unreadable). */
export class ResourceDrawError extends Error {
  readonly code = 'pdf_resource_draw';
  constructor(message: string) {
    super(message);
    this.name = 'ResourceDrawError';
  }
}

/** The whole numbers PDFium reads from a token without a sign or with a `-`: any other it reads as 0. */
const PDFIUM_WHOLE_MIN = -2147483648;
const PDFIUM_WHOLE_MAX = 4294967295;

/**
 * Whether `value` is a whole number past what PDFium reads. A copy's
 * numbers are written by pdf-lib, a whole one without a point whatever the
 * upload spelled (`4294967296.0` comes out as `4294967296`), and PDFium
 * reads a number without a point as a 32-bit integer, and as 0 when it
 * does not fit one; pdf.js reads its value.
 */
export const wholeNumberPastPdfium = (value: number): boolean =>
  Number.isInteger(value) && (value < PDFIUM_WHOLE_MIN || value > PDFIUM_WHOLE_MAX);

/** Nesting of direct dictionaries and arrays `everyContainer` descends. */
const MAX_DIRECT_DEPTH = 256;

/** A dictionary that is not a stream's. */
export const isPlainDict = (value: unknown): value is PDFDict => value instanceof PDFDict && !(value instanceof PDFStream);

/**
 * A dictionary as PDFium reads one where it expects a dictionary
 * (`GetDictFor`): a dictionary, or a stream's own.
 */
export const dictionaryOf = (value: unknown): PDFDict | undefined =>
  value instanceof PDFStream ? value.dict : isPlainDict(value) ? value : undefined;

/**
 * The key of a pdf-lib dictionary for a name that is already decoded: one
 * the content lexer read (content-lexer.ts, `Lexer.getName`, which decodes
 * the `#xx` escapes once, as pdf.js and PDFium do), or `decodeText()` of
 * another key. The entry it finds is exactly the one whose key, decoded
 * once, is `name`.
 *
 * `PDFName.of` is not that: it takes a name as a file spells it and decodes
 * every `#` followed by two digits or capitals A to F. Given the decoded
 * name `A#41`, which content spells `/A#2341`, it decodes again and
 * answers the key `AA`: another entry than the one both viewers draw, where
 * a dictionary holds the two. So every `#` is spelled `#23` first. pdf-lib
 * replaces the escapes in one pass, each `#23` gives back its `#` and no
 * other `#` is left for it to read, whatever follows (`#4`, `#zz`, `#e9`,
 * the end of the name); every other character, a space or a byte above
 * 0x7f among them, it keeps as it is given, as its parser does.
 */
export const decodedName = (name: string): PDFName => PDFName.of(name.replace(/#/g, '#23'));

/** The entries of `value` as numbers when it is an array of direct numbers, else undefined. */
export function directNumbers(value: PDFObject | undefined): number[] | undefined {
  if (!(value instanceof PDFArray)) return undefined;
  spendWork(WORK.numbers + WORK.number * value.size());
  const numbers: number[] = [];
  for (const entry of value.asArray()) {
    if (!(entry instanceof PDFNumber)) return undefined;
    numbers.push(entry.asNumber());
  }
  return numbers;
}

/** White space between the tokens of a PDF (ISO 32000-1, table 1), which is pdf.js's and PDFium's too. */
export const isPdfWhiteSpace = (c: number) => c === 0x00 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20;

/**
 * Every dictionary and array of `doc`: each indirect object (a stream's
 * dictionary, with the stream), and each one nested directly in another.
 * References are not followed: every indirect object is visited anyway.
 * Bounded by PDF_MAX_SEAL_OBJECTS, as the other whole-file walks are.
 */
export function* everyContainer(doc: PDFDocument): Generator<{ dict?: PDFDict; array?: PDFArray; stream?: PDFStream }> {
  const maxObjects = getPdfSealLimits().maxSealObjects;
  const seen = new Set<PDFObject>();
  const pending: Array<{ object: PDFObject; depth: number }> = doc.context
    .enumerateIndirectObjects()
    .map(([, object]) => ({ object, depth: 0 }));
  let visits = 0;
  while (pending.length) {
    const { object, depth } = pending.pop()!;
    const dict = object instanceof PDFStream ? object.dict : object instanceof PDFDict ? object : undefined;
    if (!dict && !(object instanceof PDFArray)) continue;
    if (seen.has(object)) continue;
    seen.add(object);
    if (++visits > maxObjects || depth > MAX_DIRECT_DEPTH) {
      throw new PdfComplexityError('seal_objects', `PDF pages reach more than ${maxObjects} objects`);
    }
    if (dict) yield object instanceof PDFStream ? { dict, stream: object } : { dict };
    else yield { array: object as PDFArray };
    for (const child of dict ? dict.values() : (object as PDFArray).asArray()) {
      if (child instanceof PDFDict || child instanceof PDFArray) pending.push({ object: child, depth: depth + 1 });
    }
  }
}

/** `everyContainer`'s dictionaries alone, each with the stream it belongs to. */
export function* everyDictionary(doc: PDFDocument): Generator<{ dict: PDFDict; stream?: PDFStream }> {
  for (const { dict, stream } of everyContainer(doc)) {
    if (dict) yield stream ? { dict, stream } : { dict };
  }
}

/**
 * A stream's data as pdf.js decodes it, or undefined when pdf-lib cannot be
 * shown to decode it the same way: a filter it does not know, data it
 * throws on, or a stream pdf.js would read through a /Predictor, /F or /DP
 * (`usesPredictor`). A stream pdf-lib made itself is given as it holds it.
 * Decodes: run it under a decode budget, whose `PdfDecodeLimitError` it
 * lets through, as it does the error of a work budget (work-budget.ts),
 * against which the decoding counts, by its filters. It decodes anew at
 * every call: a caller that may be asked for one stream many times keeps
 * what it was given.
 */
export function decodedAsPdfjs(doc: PDFDocument, stream: PDFStream): Uint8Array | undefined {
  try {
    if (stream instanceof PDFContentStream) return stream.getUnencodedContents();
    if (!(stream instanceof PDFRawStream) || usesPredictor(doc, stream)) return undefined;
    spendWork(WORK.decode);
    // Unfiltered data is handed over as it lies; a filter's is made anew at
    // every call, at a cost that is the filter's own. What the filters take
    // is counted before they run, and what they give after.
    const raw = stream.dict.get(PDFName.of('Filter'));
    const filter = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
    const names = filter instanceof PDFArray ? filter.asArray() : filter === undefined ? [] : [filter];
    let each = 0;
    for (const name of names) {
      const named = name instanceof PDFRef ? doc.context.lookup(name) : name;
      each += (named instanceof PDFName ? FILTER_WORK[named.decodeText()] : undefined) ?? FILTER_WORK_UNKNOWN;
    }
    spendWork(each * stream.contents.length);
    const data = decodePDFRawStream(stream).decode();
    if (names.length > 0) spendWork(each * Math.max(0, data.length * FILTER_SHRINKS ** (names.length - 1) - stream.contents.length));
    return data;
  } catch (err) {
    if (err instanceof PdfDecodeLimitError || err instanceof PdfComplexityError) throw err;
    return undefined;
  }
}
