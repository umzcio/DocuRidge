/**
 * Numbers and number arrays that pdf.js (the signer's view) and PDFium
 * (Chrome, Edge) fall back from differently, for resource-check.ts, which
 * holds every canonical copy to them when it is made and when it is sealed.
 *
 * pdf.js reads a geometry array all or nothing: a `/Matrix`, `/BBox` or
 * `/Coords` that is not exactly its count of numbers is no array at all
 * (`lookupMatrix`, `lookupNormalRect`, `isNumberArray`), and it then draws
 * with the identity, without a clip, or not at all. PDFium reads the same
 * array entry by entry, a missing or non-numeric one as 0. So
 * `/Matrix [/x 0 0 1 0 0]` is the identity to pdf.js and a singular matrix
 * to PDFium, and `/BBox [0 0 600 800 0]` no clip to pdf.js and an empty one
 * to PDFium: each shows a page the other does not. A function's arrays part
 * the same way, the other way round: pdf.js coerces each entry (`+x`, so a
 * name is NaN) and never counts them, PDFium counts them and refuses the
 * function.
 *
 * Each rule below was seen to matter with pdf.js 4.10.38 and PDFium
 * (pypdfium2), or refuses a shape no producer writes (an array of the wrong
 * length that both happen to ignore). Throughout, "numbers" means an array,
 * direct or by one reference, whose entries are direct numbers: PDFium
 * follows a reference in some of these places and not in others (a
 * Type 2 function's `/N` by reference is no function to it), and no
 * producer writes one.
 *
 *   - a pattern's `/Matrix`, if present: six numbers;
 *   - a tiling pattern's `/BBox`: four numbers, the lower-left corner first
 *     and some area between the two (pdf.js drops the pattern at a box of no
 *     area and reorders a reversed one, PDFium tiles the reversed box
 *     otherwise); its `/XStep` and `/YStep`: direct numbers other than 0;
 *     its `/TilingType`: a direct integer (pdf.js drops the pattern without
 *     one and paints with the colour set before, PDFium never reads it);
 *   - a Form XObject's `/BBox` and `/Matrix`, if present: four and six
 *     numbers. A form with a `/Group` must have a `/BBox`: pdf.js's canvas
 *     throws without one ("Bounding box is required."), and the signing page
 *     then shows nothing of the page PDFium draws. Any other form may go
 *     without (some producers write none, and both viewers then clip
 *     nothing);
 *   - a shading's `/BBox`, if present: four numbers; an axial shading's
 *     `/Coords` four numbers and a radial one's six (pdf.js paints a
 *     placeholder for any other, PDFium the shading it reads). Its `/Domain`
 *     may not reach outside the `/Domain` of a Type 2 function it runs:
 *     pdf.js never clamps a Type 2 function's input, PDFium does;
 *   - a function (`/FunctionType` 0, 2 or 3; Type 4 has rules of its own):
 *     its `/Domain` and `/Range` pairs of numbers, each pair in order; and
 *     by type what `functionFault` lists;
 *   - a Type3 font's `/FontMatrix`: six numbers (pdf.js falls back to
 *     thousandths, PDFium to whatever it read).
 *
 * Worker-side: pdf-lib and decode-limits.ts only. No prisma, env, crypto,
 * audit or logger imports, and no file reads.
 */

import {
  PDFArray, PDFContentStream, PDFDict, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream,
  type PDFDocument, type PDFObject,
} from 'pdf-lib';
import { PdfDecodeLimitError, usesPredictor } from './decode-limits';

const N = (name: string) => PDFName.of(name);
const SUBTYPE = N('Subtype');

const isPlainDict = (value: unknown): value is PDFDict => value instanceof PDFDict && !(value instanceof PDFStream);

/**
 * The numbers of `dict`'s `key`: an array, direct or by one reference,
 * whose entries are all direct numbers. `'absent'` when the key is missing
 * or null (the same to both viewers), undefined for anything else.
 */
function numbersOf(doc: PDFDocument, dict: PDFDict, key: string): number[] | 'absent' | undefined {
  const raw = dict.get(N(key));
  if (raw === undefined) return 'absent';
  const value = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
  if (!(value instanceof PDFArray)) return undefined;
  const numbers: number[] = [];
  for (const entry of value.asArray()) {
    if (!(entry instanceof PDFNumber)) return undefined;
    numbers.push(entry.asNumber());
  }
  return numbers;
}

/** Whether `dict`'s `key` is absent, or exactly `count` numbers. */
function absentOrCount(doc: PDFDocument, dict: PDFDict, key: string, count: number): boolean {
  const numbers = numbersOf(doc, dict, key);
  return numbers === 'absent' || numbers?.length === count;
}

/** `dict`'s `key` as a direct number, or undefined. */
function directNumber(dict: PDFDict, key: string): number | undefined {
  const value = dict.get(N(key));
  return value instanceof PDFNumber ? value.asNumber() : undefined;
}

/** `dict`'s `key` as a number, direct or by one reference: for the keys that say what kind of object it is. */
function kindNumber(doc: PDFDocument, dict: PDFDict, key: string): number | undefined {
  const raw = dict.get(N(key));
  const value = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
  return value instanceof PDFNumber ? value.asNumber() : undefined;
}

/** Whether `numbers` are pairs `min max`, each in order. */
const orderedPairs = (numbers: readonly number[]) =>
  numbers.length % 2 === 0 && numbers.every((value, i) => i % 2 === 0 || numbers[i - 1]! <= value);

/** A function as a viewer reads one: a dictionary, or a stream's own. */
function functionDict(doc: PDFDocument, value: PDFObject | undefined): PDFDict | undefined {
  const resolved = value instanceof PDFRef ? doc.context.lookup(value) : value;
  return resolved instanceof PDFStream ? resolved.dict : isPlainDict(resolved) ? resolved : undefined;
}

/** The `/Domain` of a Type 2 function, when it has the two numbers one must have; else undefined. */
function exponentialDomain(doc: PDFDocument, fn: PDFDict | undefined): [number, number] | undefined {
  if (!fn || kindNumber(doc, fn, 'FunctionType') !== 2) return undefined;
  const domain = numbersOf(doc, fn, 'Domain');
  return domain !== 'absent' && domain?.length === 2 ? [domain[0]!, domain[1]!] : undefined;
}

/** Bits per sample both viewers read a sampled function at. */
const SAMPLE_BITS = new Set([1, 2, 4, 8, 12, 16, 24, 32]);

/**
 * What is wrong with a sampled (Type 0) function, or undefined. pdf.js sizes
 * its sample table from `/Size`, `/Range` and `/BitsPerSample` as written and
 * reads samples the data does not hold as 0; PDFium refuses the function
 * when a size is not a positive integer, when the bits are not ones it
 * reads, or when the data is shorter than the table. pdf.js clamps an input
 * to a `/Domain` pair and an output to a `/Range` pair low end first, PDFium
 * high end first, so a pair out of order is two different values. Decodes
 * the samples: run it under a decode budget.
 */
function sampledFault(doc: PDFDocument, dict: PDFDict, stream: PDFStream | undefined): string | undefined {
  const domain = numbersOf(doc, dict, 'Domain');
  const range = numbersOf(doc, dict, 'Range');
  if (domain === 'absent' || range === 'absent' || !domain?.length || !range?.length || !orderedPairs(domain) || !orderedPairs(range)) {
    return 'A sampled function\'s /Domain or /Range is not pairs of numbers, each in order';
  }
  const inputs = domain.length / 2;
  const outputs = range.length / 2;
  const size = numbersOf(doc, dict, 'Size');
  if (size === 'absent' || size?.length !== inputs || !size.every((n) => Number.isInteger(n) && n > 0)) {
    return 'A sampled function\'s /Size is not one positive integer for each input';
  }
  if (!absentOrCount(doc, dict, 'Encode', 2 * inputs) || !absentOrCount(doc, dict, 'Decode', 2 * outputs)) {
    return 'A sampled function\'s /Encode or /Decode is not two numbers for each input or output';
  }
  const bits = directNumber(dict, 'BitsPerSample');
  if (bits === undefined || !SAMPLE_BITS.has(bits)) return 'A sampled function\'s /BitsPerSample is not one viewers read alike';
  const needed = Math.ceil((size.reduce((product, n) => product * n, outputs) * bits) / 8);
  let length: number;
  try {
    if (stream instanceof PDFRawStream) {
      if (usesPredictor(doc, stream)) return 'A sampled function\'s data cannot be decoded as pdf.js decodes it';
      length = decodePDFRawStream(stream).decode().length;
    } else if (stream instanceof PDFContentStream) {
      length = stream.getUnencodedContents().length;
    } else {
      return 'A sampled function is not a stream';
    }
  } catch (err) {
    if (err instanceof PdfDecodeLimitError) throw err;
    return 'A sampled function\'s data cannot be decoded as pdf.js decodes it';
  }
  return length < needed ? 'A sampled function has fewer samples than its /Size says' : undefined;
}

/**
 * What is wrong with an exponential (Type 2) function, or undefined. pdf.js
 * reads only `/C0`, `/C1` and `/N`: it never clamps the input to `/Domain`
 * nor the result to `/Range`, and never counts either. PDFium needs a
 * `/Domain` and a direct `/N`, takes its number of results from `/Range`
 * when there is one and from `/C0` otherwise, clamps to both, and refuses a
 * colour whose function gives another number of results than its space
 * takes. So:
 *
 *   - `/Domain` is two numbers taking in 0 to 1, the range colours, tints
 *     and transfer functions are run over (a stitching function or shading
 *     that runs it over more is held to the `/Domain` given here);
 *   - `/N` is a direct number, not negative (a negative power of 0, which
 *     that domain holds, is no number);
 *   - `/C0` and `/C1`, where present, are numbers, at least one and as many
 *     in each (an absent one counts as its default, a single number);
 *   - `/Range`, if present, is a pair for each of them that holds both, so
 *     clamping to it changes nothing.
 */
function exponentialFault(doc: PDFDocument, dict: PDFDict): string | undefined {
  const domain = numbersOf(doc, dict, 'Domain');
  if (domain === 'absent' || domain?.length !== 2 || !(domain[0]! <= 0 && domain[1]! >= 1)) {
    return 'A Type 2 function\'s /Domain is not two numbers that take in 0 to 1';
  }
  const exponent = directNumber(dict, 'N');
  if (exponent === undefined || !(exponent >= 0)) return 'A Type 2 function\'s /N is not a direct number of 0 or more';
  const from = numbersOf(doc, dict, 'C0');
  const to = numbersOf(doc, dict, 'C1');
  const c0 = from === 'absent' ? [0] : from;
  const c1 = to === 'absent' ? [1] : to;
  if (!c0?.length || c1?.length !== c0.length) return 'A Type 2 function\'s /C0 and /C1 are not numbers, as many in each';
  const range = numbersOf(doc, dict, 'Range');
  if (range === 'absent') return undefined;
  const holds = range?.length === 2 * c0.length
    && c0.every((value, i) => range[2 * i]! <= Math.min(value, c1[i]!) && Math.max(value, c1[i]!) <= range[2 * i + 1]!);
  return holds ? undefined : 'A Type 2 function\'s /Range is not a pair of numbers around each of its /C0 and /C1';
}

/**
 * What is wrong with a stitching (Type 3) function, or undefined. pdf.js
 * runs `/Functions[i]` for the i-th interval `/Bounds` cuts and throws when
 * there is none, or reads a missing `/Encode` entry as undefined; PDFium
 * refuses the function unless `/Bounds` is one number short of `/Functions`
 * and `/Encode` has a pair for each. `/Encode` may not send a Type 2
 * function outside its own `/Domain`, to which PDFium alone clamps.
 */
function stitchingFault(doc: PDFDocument, dict: PDFDict): string | undefined {
  const domain = numbersOf(doc, dict, 'Domain');
  if (domain === 'absent' || domain?.length !== 2 || !orderedPairs(domain)) {
    return 'A Type 3 function\'s /Domain is not two numbers in order';
  }
  const raw = dict.get(N('Functions'));
  const functions = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
  const count = functions instanceof PDFArray ? functions.size() : 0;
  const bounds = numbersOf(doc, dict, 'Bounds');
  const encode = numbersOf(doc, dict, 'Encode');
  if (count === 0 || bounds === 'absent' || encode === 'absent' || bounds?.length !== count - 1 || encode?.length !== 2 * count) {
    return 'A Type 3 function\'s /Bounds and /Encode do not fit its /Functions';
  }
  for (let i = 0; i < count; i++) {
    const inner = exponentialDomain(doc, functionDict(doc, (functions as PDFArray).get(i)));
    const [low, high] = [Math.min(encode[2 * i]!, encode[2 * i + 1]!), Math.max(encode[2 * i]!, encode[2 * i + 1]!)];
    if (inner && !(inner[0] <= low && high <= inner[1])) {
      return 'A Type 3 function\'s /Encode reaches outside the /Domain of a function it runs';
    }
  }
  return undefined;
}

/**
 * What is wrong with a shading's arrays, or undefined (see the module
 * comment). `/Domain`'s own shape and order are held elsewhere; here only
 * that a well-formed one stays inside the `/Domain` of each Type 2 function
 * the shading runs, directly or as one of an array of functions.
 */
function shadingFault(doc: PDFDocument, dict: PDFDict): string | undefined {
  if (!absentOrCount(doc, dict, 'BBox', 4)) return 'A shading\'s /BBox is not four numbers';
  const type = kindNumber(doc, dict, 'ShadingType');
  if (type !== 2 && type !== 3) return undefined;
  const coords = numbersOf(doc, dict, 'Coords');
  if (coords === 'absent' || coords?.length !== (type === 2 ? 4 : 6)) {
    return 'A shading\'s /Coords is not the four numbers an axial shading takes, or the six a radial one does';
  }
  const given = numbersOf(doc, dict, 'Domain');
  const domain = given === 'absent' ? [0, 1] : given;
  if (domain?.length !== 2) return undefined;
  const raw = dict.get(N('Function'));
  const fn = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
  for (const entry of fn instanceof PDFArray ? fn.asArray() : [fn]) {
    const inner = exponentialDomain(doc, functionDict(doc, entry));
    if (inner && !(inner[0] <= Math.min(domain[0]!, domain[1]!) && Math.max(domain[0]!, domain[1]!) <= inner[1])) {
      return 'A shading\'s /Domain reaches outside the /Domain of a function it runs';
    }
  }
  return undefined;
}

/** What is wrong with a tiling pattern's own numbers, or undefined (see the module comment). */
function tilingFault(doc: PDFDocument, dict: PDFDict): string | undefined {
  const box = numbersOf(doc, dict, 'BBox');
  if (box === 'absent' || box?.length !== 4 || !(box[0]! < box[2]! && box[1]! < box[3]!)) {
    return 'A tiling pattern\'s /BBox is not four numbers, the lower-left corner first, with some area';
  }
  for (const key of ['XStep', 'YStep']) {
    const step = directNumber(dict, key);
    if (step === undefined || step === 0) return `A tiling pattern's /${key} is not a direct number other than 0`;
  }
  const tilingType = directNumber(dict, 'TilingType');
  if (tilingType === undefined || !Number.isInteger(tilingType)) return 'A tiling pattern\'s /TilingType is not a direct integer';
  return undefined;
}

/**
 * What is wrong with the numbers of `dict`, one dictionary of a canonical
 * copy (`stream` when it is a stream's), or undefined when pdf.js and
 * PDFium read them alike: see the module comment for each rule. Told by the
 * keys a viewer tells them by (`/PatternType`, `/Subtype /Form`,
 * `/ShadingType`, `/FunctionType`, `/Subtype /Type3` or `/CharProcs`),
 * whatever else the dictionary is: holding an object no viewer reads that
 * way to the rule can only refuse more. Decodes sampled functions: run it
 * under a decode budget.
 */
export function geometryFault(doc: PDFDocument, dict: PDFDict, stream?: PDFStream): string | undefined {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  const patternType = kindNumber(doc, dict, 'PatternType');
  if ((patternType === 1 || patternType === 2) && !absentOrCount(doc, dict, 'Matrix', 6)) {
    return 'A pattern\'s /Matrix is not six numbers';
  }
  if (stream && patternType === 1) {
    const fault = tilingFault(doc, dict);
    if (fault) return fault;
  }
  const subtype = resolve(dict.get(SUBTYPE));
  if (stream && subtype === N('Form')) {
    const box = numbersOf(doc, dict, 'BBox');
    if (box !== 'absent' && box?.length !== 4) return 'A Form XObject\'s /BBox is not four numbers';
    if (!absentOrCount(doc, dict, 'Matrix', 6)) return 'A Form XObject\'s /Matrix is not six numbers';
    if (box === 'absent' && dict.get(N('Group')) !== undefined) return 'A Form XObject with a /Group has no /BBox';
  }
  if (dict.get(N('ShadingType')) !== undefined) {
    const fault = shadingFault(doc, dict);
    if (fault) return fault;
  }
  const functionType = kindNumber(doc, dict, 'FunctionType');
  const fault = functionType === 0 ? sampledFault(doc, dict, stream)
    : functionType === 2 ? exponentialFault(doc, dict)
      : functionType === 3 ? stitchingFault(doc, dict) : undefined;
  if (fault) return fault;
  if (subtype === N('Type3') || isPlainDict(resolve(dict.get(N('CharProcs'))))) {
    const matrix = numbersOf(doc, dict, 'FontMatrix');
    if (matrix === 'absent' || matrix?.length !== 6) return 'A Type3 font\'s /FontMatrix is not six numbers';
  }
  return undefined;
}
