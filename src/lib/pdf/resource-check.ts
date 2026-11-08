/**
 * Resources pdf.js (the signer's view) and other viewers (PDFium in Chrome
 * and Edge, above all) draw differently, checked on every canonical copy
 * when it is made and again when it is sealed.
 *
 * pdf.js 4.10 runs with `ignoreErrors`, so where it cannot prepare an
 * XObject or an ExtGState it drops that one object and draws the rest of
 * the page; PDFium reads the same dictionary leniently and draws it. Where
 * the two models differ (an uncoloured pattern cell that sets colours, a
 * soft mask whose /G has no transparency group, optional content judged
 * without /OCProperties) each draws its own page. The signer would then
 * sign one page and relying parties read another. So a canonical copy may
 * hold these resources only in shapes both read alike:
 *
 *   - a tiling pattern (/PatternType 1) only with /PaintType 1 (coloured),
 *     or /PaintType 2 (uncoloured) when its cell sets no colour and runs
 *     nothing that could (`uncolouredCellSetsColour`): pdf.js runs an
 *     uncoloured cell's own colour operators, PDFium paints the cell as a
 *     stencil in the pattern's colour;
 *   - an XObject named in any /XObject dictionary only with /Subtype /Form
 *     or /Image, as a name (pdf.js drops any other; PDFium compares the
 *     bytes, so `(Form)` draws there);
 *   - a form's /Group only as a dictionary (pdf.js throws on any other
 *     value and drops the form; PDFium draws it ungrouped);
 *   - an XObject's /OC only as a dictionary (pdf.js drops the XObject
 *     otherwise; PDFium draws it). An upload is held to that, and a new copy
 *     then holds no XObject /OC at all (`stripXObjectOptionalContent`); a
 *     copy of an older version may;
 *   - an ExtGState /SMask only as /None or a soft mask both apply alike:
 *     /S /Alpha or /Luminosity (pdf.js drops the whole `gs` without one);
 *     /G a Form XObject with a /Group dictionary of /S /Transparency
 *     (pdf.js paints a group-less /G as content and masks nothing, PDFium
 *     masks with it); a group colour space (/CS) only /DeviceGray,
 *     /DeviceRGB or /DeviceCMYK, the spaces both read the same way; a
 *     backdrop (/BC) only of numbers, one per component of that space, or,
 *     with no /CS, all zero (pdf.js reads it as RGB, PDFium ignores it and
 *     uses black); a transfer function (/TR) only /Identity or none;
 *   - optional content judged as a viewer judges it in a file without
 *     /OCProperties, which a canonical copy never has: every group ON. pdf.js
 *     then shows everything, while PDFium still hides a group whose
 *     /Usage /View /ViewState (or, printing, /Print /PrintState) is /OFF
 *     and a membership dictionary (OCMD) that evaluates hidden with every
 *     group on. Either is refused as `hidden_layers`
 *     (`assertOptionalContentAlike`). Inline `/OC << ... >> BDC`
 *     dictionaries in content are left alone: PDFium ignores them, and
 *     pdf.js without /OCProperties shows them;
 *   - an Image XObject's dictionary only in shapes both read alike
 *     (`checkImageDictionary`: no inline-image abbreviations, a boolean
 *     /ImageMask, a /Decode both apply alike), and its data only when pdf.js
 *     decodes it (`assertImagesDecodeAlike`): pdf.js drops an image whose
 *     data fails to decode, PDFium draws what it decoded.
 *
 * Every indirect object, and the dictionaries and arrays nested in it, is
 * visited, so resources of forms, patterns, Type3 fonts and soft masks are
 * checked as well as a page's. `assertResourcesDrawAlike` decodes only
 * uncoloured pattern cells, which are small (run it under a decode budget);
 * `assertImagesDecodeAlike` decodes images, and runs where that is paid for.
 *
 * Worker-side: pdf-lib and decode-limits.ts only. No prisma, env, crypto, audit or logger
 * imports, and no file reads.
 */

import {
  PDFArray, PDFBool, PDFContentStream, PDFDict, PDFHexString, PDFName, PDFNull, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString,
  decodePDFRawStream, type PDFDocument, type PDFObject,
} from 'pdf-lib';
import { PdfDecodeLimitError, usesPredictor, withPdfDecodeBudget, withPdfDecodeBudgetUsage } from './decode-limits';
import { PdfComplexityError, getPdfSealLimits } from './seal-limits';
import { SourcePolicyError } from './source-policy';

/** A resource pdf.js would draw otherwise than other viewers (the caller refuses the copy as unreadable). */
export class ResourceDrawError extends Error {
  readonly code = 'pdf_resource_draw';
  constructor(message: string) {
    super(message);
    this.name = 'ResourceDrawError';
  }
}

const N = (name: string) => PDFName.of(name);
const SUBTYPE = N('Subtype');
const FORM = N('Form');
const IMAGE = N('Image');
const OC = N('OC');
/** The group colour spaces a soft mask may name, by their component count. */
const MASK_GROUP_SPACES = new Map([[N('DeviceGray'), 1], [N('DeviceRGB'), 3], [N('DeviceCMYK'), 4]]);
/** Nesting accepted in a /VE visibility expression (pdf.js's own limit). */
const MAX_EXPRESSION_NESTING = 10;
/** Nesting of direct dictionaries and arrays the walk descends. */
const MAX_DIRECT_DEPTH = 256;

const isPlainDict = (value: unknown): value is PDFDict => value instanceof PDFDict && !(value instanceof PDFStream);

/**
 * A dictionary as PDFium reads one where it expects a dictionary
 * (`GetDictFor`): a dictionary, or a stream's own.
 */
const dictionaryOf = (value: unknown): PDFDict | undefined =>
  value instanceof PDFStream ? value.dict : isPlainDict(value) ? value : undefined;

/**
 * A name or string as PDFium reads it where it expects one
 * (`GetByteStringFor`): a name's text or a string's bytes. PDFium compares
 * /ViewState, /P and /Type by these bytes, so `(OFF)` is /OFF to it.
 */
function textOf(value: unknown): string | undefined {
  if (value instanceof PDFName) return value.decodeText();
  if (value instanceof PDFString || value instanceof PDFHexString) return Buffer.from(value.asBytes()).toString('latin1');
  return undefined;
}

/**
 * Remove /OC from every Form and Image XObject of `doc`, so every viewer
 * draws them: pdf.js drops an XObject whose /OC it cannot read, PDFium judges
 * one without the file's /OCProperties, which a canonical copy does not
 * keep. Run on the copy before it is written, after
 * `assertOptionalContentAlike` and the optional-content policy have refused
 * any hidden layer: what is left is content every viewer shows.
 */
export function stripXObjectOptionalContent(doc: PDFDocument): void {
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFStream)) continue;
    const subtype = object.dict.lookup(SUBTYPE);
    if (subtype === FORM || subtype === IMAGE) object.dict.delete(OC);
  }
}

/**
 * Every dictionary of `doc`: each indirect object's (a stream's own), and
 * each dictionary nested directly in one, with the stream it belongs to.
 * Bounded by PDF_MAX_SEAL_OBJECTS, as the other whole-file walks are.
 */
function* everyDictionary(doc: PDFDocument): Generator<{ dict: PDFDict; stream?: PDFStream }> {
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
    const children = dict ? dict.values() : (object as PDFArray).asArray();
    // References are not followed: every indirect object is visited anyway.
    for (const child of children) {
      if (child instanceof PDFDict || child instanceof PDFArray) pending.push({ object: child, depth: depth + 1 });
    }
  }
}

/**
 * Throws `ResourceDrawError` when a Form or Image XObject of `doc` has an
 * /OC that is not a dictionary (pdf.js drops the XObject, PDFium draws it),
 * and `SourcePolicyError('hidden_layers')` when a viewer that judges every
 * optional-content group ON, as PDFium does in a file without
 * /OCProperties, would still hide something of `doc`:
 *
 *   - any dictionary whose /Usage /View /ViewState or /Usage /Print
 *     /PrintState is /OFF (PDFium reads either on a group whatever its
 *     /Type, and an untyped one is a group to it);
 *   - an OCMD (a /Type /OCMD, or any dictionary with /VE, or with /OCGs and
 *     /P) that is hidden with every group on: a /VE that is not a
 *     well-formed /And, /Or or /Not expression over groups (dictionaries:
 *     PDFium reads a stream there as no group, so /And over one is false),
 *     or that evaluates false, or, without /VE, a /P other than /AnyOn or
 *     /AllOn over at least one group (/AnyOff and /AllOff are then false;
 *     PDFium reads an unknown policy as false too).
 *
 * Read as PDFium reads them: where a dictionary is expected (/Usage, /View,
 * /Print) a stream's dictionary counts, and a name and a string with the
 * same bytes (/OFF, `(OFF)`) are the same value.
 *
 * `source-policy.ts` judges the same objects as pdf.js does under the file's
 * own /OCProperties; this judges them as the canonical copy, which has none,
 * is shown. Run on the copy before it is written, ahead of
 * `stripXObjectOptionalContent` (on what the pages reach, as uploaded), so
 * an XObject that some viewer hides or drops is refused rather than shown,
 * and on every canonical copy (`assertResourcesDrawAlike`) for the /OC left in
 * marked content (`/OC /name BDC`) and in copies of older versions. /VE
 * evaluation remembers each shared sub-expression's result and counts every
 * operand against PDF_MAX_SEAL_OBJECTS.
 */
export function assertOptionalContentAlike(doc: PDFDocument): void {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  const hide = (): never => {
    throw new SourcePolicyError('hidden_layers');
  };
  const maxObjects = getPdfSealLimits().maxSealObjects;
  let steps = 0;
  const evaluated = new Map<PDFArray, Map<number, boolean>>();
  const evaluate = (value: PDFObject | undefined, depth: number): boolean => {
    if (depth > MAX_EXPRESSION_NESTING) return hide();
    const expression = resolve(value);
    if (!(expression instanceof PDFArray) || expression.size() < 2) return hide();
    const known = evaluated.get(expression)?.get(depth);
    if (known !== undefined) return known;
    const name = textOf(resolve(expression.get(0)));
    if (name !== 'And' && name !== 'Or' && name !== 'Not') return hide();
    if (name === 'Not' && expression.size() !== 2) return hide();
    const states: boolean[] = [];
    for (let i = 1, n = expression.size(); i < n; i++) {
      if (++steps > maxObjects) {
        throw new PdfComplexityError('seal_objects', `PDF optional-content expressions take more than ${maxObjects} steps`);
      }
      const operand = resolve(expression.get(i));
      if (operand instanceof PDFArray) states.push(evaluate(operand, depth + 1));
      else if (isPlainDict(operand)) states.push(true); // a group, ON
      else return hide(); // a stream is no group to PDFium: /And over it is false
    }
    const result = name === 'Not' ? !states[0] : name === 'And' ? states.every(Boolean) : states.some(Boolean);
    if (!evaluated.has(expression)) evaluated.set(expression, new Map());
    evaluated.get(expression)!.set(depth, result);
    return result;
  };
  const stateOff = (usage: PDFDict | undefined, category: string, key: string): boolean => {
    const entry = dictionaryOf(resolve(usage?.get(N(category))));
    return textOf(resolve(entry?.get(N(key)))) === 'OFF';
  };

  for (const { dict, stream } of everyDictionary(doc)) {
    if (stream && dict.get(OC) !== undefined) {
      const subtype = resolve(dict.get(SUBTYPE));
      if ((subtype === FORM || subtype === IMAGE) && !isPlainDict(resolve(dict.get(OC)))) {
        throw new ResourceDrawError('An XObject\'s /OC is not a dictionary');
      }
    }
    const usage = dictionaryOf(resolve(dict.get(N('Usage'))));
    if (stateOff(usage, 'View', 'ViewState') || stateOff(usage, 'Print', 'PrintState')) hide();
    const ocmd = textOf(resolve(dict.get(N('Type')))) === 'OCMD'
      || dict.has(N('VE')) || (dict.has(N('OCGs')) && dict.has(N('P')));
    if (!ocmd) continue;
    if (dict.get(N('VE')) !== undefined) {
      if (!evaluate(dict.get(N('VE')), 1)) hide();
      continue;
    }
    const ocgs = resolve(dict.get(N('OCGs')));
    // One group, none, or no array: shown with every group on.
    if (!(ocgs instanceof PDFArray)) continue;
    const anyGroup = ocgs.asArray().some((entry) => {
      const group = resolve(entry);
      return group instanceof PDFDict || group instanceof PDFStream;
    });
    if (!anyGroup) continue;
    const policy = dict.get(N('P'));
    const name = policy === undefined ? 'AnyOn' : textOf(resolve(policy));
    if (name !== 'AnyOn' && name !== 'AllOn') hide();
  }
}

/**
 * Operators an uncoloured (/PaintType 2) cell may not run, as substrings of
 * a run of regular characters: those that set a colour or colour space
 * (`g G rg RG k K cs CS sc SC scn SCN`), that run something else
 * (`Do`, `sh`, `gs`, an inline image's `BI`) or that show text (`Tj`, `TJ`,
 * `'`, `"`: a Type3 glyph may set colours).
 */
const UNCOLOURED_CELL_FORBIDDEN = ['g', 'G', 'k', 'K', 'cs', 'CS', 'sc', 'SC', 'Do', 'sh', 'BI', 'Tj', 'TJ', "'", '"'];

const isContentWhiteSpace = (c: number) => c === 0x00 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20;
/** ( ) < > [ ] { } / % */
const isContentDelimiter = (c: number) =>
  c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;

/**
 * Whether an uncoloured tiling pattern's cell could set a colour, or run
 * anything that could. PDFium paints such a cell as a stencil in the
 * pattern's colour and ignores its colour operators; pdf.js runs them. A
 * cell that runs none (TikZ hatching: `0.4 w 0 0 m 10 10 l S`) is drawn
 * alike. The check is a deliberately coarse reading of the cell's bytes:
 * strings, hex strings, names and comments are skipped as pdf.js skips them,
 * and any run of regular characters holding one of UNCOLOURED_CELL_FORBIDDEN
 * anywhere counts (pdf.js splits `0g` into `0` and `g`), so it can only
 * refuse more than pdf.js runs (a `g` inside a dictionary operand, say),
 * never less. A cell pdf-lib cannot decode as pdf.js does counts as setting
 * one. Decodes the cell: run it under a decode budget.
 */
function uncolouredCellSetsColour(doc: PDFDocument, cell: PDFStream): boolean {
  let bytes: Uint8Array;
  try {
    if (cell instanceof PDFRawStream) {
      if (usesPredictor(doc, cell)) return true;
      bytes = decodePDFRawStream(cell).decode();
    } else if (cell instanceof PDFContentStream) {
      bytes = cell.getUnencodedContents();
    } else {
      return true;
    }
  } catch (err) {
    if (err instanceof PdfDecodeLimitError) throw err;
    return true;
  }
  const n = bytes.length;
  let i = 0;
  while (i < n) {
    const c = bytes[i]!;
    if (isContentWhiteSpace(c)) {
      i++;
    } else if (c === 0x25) { // % comment, to the end of the line
      while (i < n && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i++;
    } else if (c === 0x28) { // ( literal string ), nested, with escapes
      let depth = 0;
      for (; i < n; i++) {
        if (bytes[i] === 0x5c) i++;
        else if (bytes[i] === 0x28) depth++;
        else if (bytes[i] === 0x29 && --depth === 0) break;
      }
      i++;
    } else if (c === 0x3c && bytes[i + 1] !== 0x3c) { // < hex string >
      while (i < n && bytes[i] !== 0x3e) i++;
      i++;
    } else if (c === 0x2f) { // /name
      i++;
      while (i < n && !isContentWhiteSpace(bytes[i]!) && !isContentDelimiter(bytes[i]!)) i++;
    } else if (isContentDelimiter(c)) {
      i += c === 0x3c ? 2 : 1;
    } else {
      const start = i;
      while (i < n && !isContentWhiteSpace(bytes[i]!) && !isContentDelimiter(bytes[i]!)) i++;
      const run = Buffer.from(bytes.subarray(start, i)).toString('latin1');
      if (UNCOLOURED_CELL_FORBIDDEN.some((op) => run.includes(op))) return true;
    }
  }
  return false;
}

/** The inline-image abbreviations, which pdf.js also reads on an Image XObject (`dict.get("W", "Width")`) and PDFium does not. */
const INLINE_IMAGE_KEYS = ['IM', 'D', 'W', 'H', 'BPC', 'CS', 'F', 'DP', 'I', 'L'];

/**
 * Colour-space component counts, for device spaces (as a name or a
 * one-element array) and for parameterised ones. content-lexer.ts, which
 * imports nothing, keeps a copy (INLINE_DEVICE_COMPONENTS,
 * INLINE_ARRAY_COMPONENTS) for inline images; a test holds them equal.
 */
export const DEVICE_COMPONENTS: ReadonlyMap<string, number> = new Map([
  ['DeviceGray', 1], ['G', 1], ['DeviceRGB', 3], ['RGB', 3], ['DeviceCMYK', 4], ['CMYK', 4],
]);
export const ARRAY_COMPONENTS: ReadonlyMap<string, number> = new Map([
  ['CalGray', 1], ['Indexed', 1], ['I', 1], ['Separation', 1], ['CalRGB', 3], ['Lab', 3],
]);

/**
 * The number of components of an image colour space, as both viewers count
 * them, or undefined when it is not one they read alike without the
 * caller's resources (a name other than a device space, /Pattern, anything
 * malformed).
 */
function componentCount(doc: PDFDocument, value: PDFObject | undefined): number | undefined {
  const resolve = (v: PDFObject | undefined) => (v instanceof PDFRef ? doc.context.lookup(v) : v);
  const space = resolve(value);
  const family = space instanceof PDFArray ? resolve(space.get(0)) : space;
  if (!(family instanceof PDFName)) return undefined;
  const name = family.decodeText();
  // Device spaces, as a name or a one-element array.
  const device = DEVICE_COMPONENTS.get(name);
  if (device !== undefined) return space instanceof PDFArray && space.size() !== 1 ? undefined : device;
  if (!(space instanceof PDFArray)) return undefined;
  const parameterised = ARRAY_COMPONENTS.get(name);
  if (parameterised !== undefined) return parameterised;
  if (name === 'ICCBased') {
    const profile = resolve(space.get(1));
    const n = profile instanceof PDFStream ? resolve(profile.dict.get(N('N'))) : undefined;
    return n instanceof PDFNumber && [1, 3, 4].includes(n.asNumber()) ? n.asNumber() : undefined;
  }
  if (name === 'DeviceN') {
    const names = resolve(space.get(1));
    return names instanceof PDFArray && names.size() > 0 ? names.size() : undefined;
  }
  return undefined;
}

const isIndexed = (doc: PDFDocument, value: PDFObject | undefined): boolean => {
  const space = value instanceof PDFRef ? doc.context.lookup(value) : value;
  const family = space instanceof PDFArray ? space.lookup(0) : undefined;
  return family === N('Indexed') || family === N('I');
};

/** A positive integer entry of `dict`, or undefined. */
function positiveInteger(doc: PDFDocument, dict: PDFDict, key: string): number | undefined {
  const raw = dict.get(N(key));
  const value = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
  return value instanceof PDFNumber && Number.isInteger(value.asNumber()) && value.asNumber() > 0 ? value.asNumber() : undefined;
}

/**
 * Whether a colour-key mask (an image's /Mask array, or an inline image's)
 * reads alike in pdf.js and PDFium: `entries` (as written, references
 * unresolved) are exactly two per component of the image's colour space, each
 * a direct integer, every range `min max` with 0 <= min <= max <= 2^bpc - 1.
 * pdf.js reads `[]`, fractions, references and short arrays otherwise than
 * PDFium does (it masks nothing where PDFium masks everything, or the other
 * way round). `components` and `bits` are the image's; undefined when they
 * cannot be told, which fails.
 */
export function colourKeyMaskReadsAlike(
  entries: readonly (PDFObject | undefined)[], components: number | undefined, bits: number | undefined,
): boolean {
  if (components === undefined || bits === undefined || entries.length !== 2 * components) return false;
  const max = 2 ** bits - 1;
  const values = entries.map((entry) => (entry instanceof PDFNumber && Number.isInteger(entry.asNumber()) ? entry.asNumber() : NaN));
  return values.every((value, i) => (i % 2 === 0 ? value >= 0 && value <= values[i + 1]! : value <= max));
}

/**
 * An image's /Mask and /SMask, which pdf.js and PDFium read as images
 * whatever their /Subtype: a /Mask is an image-mask stream (/ImageMask true)
 * or a colour-key array (`colourKeyMaskReadsAlike`), and either stream's
 * own dictionary is held to `checkImageDictionary` (its own /Mask and /SMask,
 * which neither viewer reads there, are not followed). An image mask
 * (/ImageMask true) may carry neither.
 */
function checkImageMasks(doc: PDFDocument, dict: PDFDict): void {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  // An image mask may carry neither: pdf.js (and poppler) ignore them and
  // paint the mark, PDFium (and MuPDF) apply them. `get(key, true)`: a
  // null counts, as the inline rule counts it (content-lexer.ts).
  if (resolve(dict.get(N('ImageMask'))) === PDFBool.True
    && (dict.get(N('Mask'), true) !== undefined || dict.get(N('SMask'), true) !== undefined)) {
    throw new ResourceDrawError('An image mask has a /Mask or /SMask');
  }
  const raw = dict.get(N('Mask'));
  if (raw !== undefined) {
    const mask = resolve(raw);
    if (mask instanceof PDFStream) {
      if (resolve(mask.dict.get(N('ImageMask'))) !== PDFBool.True) {
        throw new ResourceDrawError('An image\'s /Mask stream is not an image mask');
      }
      checkImageDictionary(doc, mask.dict, { nested: true });
    } else {
      const components = componentCount(doc, dict.get(N('ColorSpace')));
      const bits = positiveInteger(doc, dict, 'BitsPerComponent');
      if (!(mask instanceof PDFArray) || !colourKeyMaskReadsAlike(mask.asArray(), components, bits)) {
        throw new ResourceDrawError('An image\'s /Mask is neither an image mask nor a colour-key range viewers read alike');
      }
    }
  }
  const softMask = resolve(dict.get(N('SMask')));
  if (softMask instanceof PDFStream) checkImageDictionary(doc, softMask.dict, { nested: true });
}

/**
 * An Image XObject's dictionary must read alike in pdf.js and PDFium:
 *
 *   - no inline-image abbreviation as a key (/IM, /D, /W, /H, /BPC, /CS, /F,
 *     /DP, /I, /L): pdf.js reads them on an XObject too, ahead of the full
 *     names (`/D [1 0]` inverts an image mask in pdf.js alone), PDFium never;
 *   - /ImageMask, if present, a direct boolean (pdf.js takes any truthy
 *     value, and follows a reference that PDFium reads as false);
 *   - an image mask's /Decode, if present, exactly [0 1] or [1 0]: pdf.js
 *     inverts when the first value is above 0, PDFium when its integer part
 *     is not 0, so `[0.5 0]` inverts in pdf.js alone;
 *   - another image's /Decode, if present, numbers, two per component of its
 *     colour space (pdf.js ignores a map of any other length, PDFium reads
 *     what is there and zeros for the rest); exactly 0 and 1 in either order
 *     at one bit per component, where pdf.js only inverts; and for an
 *     /Indexed space only [0 2^bpc-1], the default;
 *   - a /ColorSpace, unless it is an image mask or its first filter is
 *     JPXDecode;
 *   - its /Mask and /SMask as `checkImageMasks` says.
 */
function checkImageDictionary(doc: PDFDocument, dict: PDFDict, options: { nested?: boolean } = {}): void {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  for (const key of INLINE_IMAGE_KEYS) {
    if (dict.get(N(key), true) !== undefined) {
      throw new ResourceDrawError(`An Image XObject has the inline-image key /${key}`);
    }
  }
  // Direct: PDFium reads a boolean without following a reference
  // (`GetBooleanFor`, false), where pdf.js follows it.
  const imageMask = dict.get(N('ImageMask'));
  if (imageMask !== undefined && !(imageMask instanceof PDFBool)) {
    throw new ResourceDrawError('An Image XObject\'s /ImageMask is not a direct boolean');
  }
  // pdf.js drops an image that is not a mask and has no colour space
  // (`Images with undefined color components`), unless its first filter is
  // JPX, which carries one; PDFium paints it as a stencil. An /SMask with
  // none is dropped by both, but is held to this too: the same stream could
  // also be drawn as an image.
  const filter = resolve(dict.get(N('Filter')));
  const first = filter instanceof PDFArray ? resolve(filter.get(0)) : filter;
  if (imageMask !== PDFBool.True && dict.get(N('ColorSpace')) === undefined && first !== N('JPXDecode')) {
    throw new ResourceDrawError('An image that is not a mask has no /ColorSpace');
  }
  if (!options.nested) checkImageMasks(doc, dict);
  const raw = dict.get(N('Decode'));
  if (raw === undefined) return;
  const decode = resolve(raw);
  const values = decode instanceof PDFArray ? decode.asArray().map(resolve) : [];
  const numbers = values.every((value) => value instanceof PDFNumber) ? values.map((value) => (value as PDFNumber).asNumber()) : [];
  const invertsOrNot = (pairs: number[]) => pairs.length % 2 === 0 &&
    pairs.every((value, i) => (i % 2 === 0 ? value === 0 || value === 1 : value === 1 - pairs[i - 1]!));
  const bad = (): never => {
    throw new ResourceDrawError('An Image XObject has a /Decode viewers read differently');
  };
  if (numbers.length === 0 || numbers.length !== values.length) bad();
  if (imageMask === PDFBool.True) {
    if (numbers.length !== 2 || !invertsOrNot(numbers)) bad();
    return;
  }
  const space = dict.get(N('ColorSpace'));
  const components = componentCount(doc, space);
  if (components === undefined || numbers.length !== 2 * components) bad();
  const bits = positiveInteger(doc, dict, 'BitsPerComponent');
  if (isIndexed(doc, space)) {
    if (bits === undefined || numbers[0] !== 0 || numbers[1] !== 2 ** bits - 1) bad();
  } else if (bits === 1 && !invertsOrNot(numbers)) {
    bad();
  }
}

/** Filters pdf-lib decodes as pdf.js does, by their full names (the abbreviations are for inline images). */
const DECODABLE_FILTERS = new Set(['FlateDecode', 'LZWDecode', 'ASCIIHexDecode', 'ASCII85Decode', 'RunLengthDecode']);
/** Filters only images use, which pdf-lib does not decode: such an image is left to the viewers' own decoders. */
const IMAGE_FILTERS = new Set(['DCTDecode', 'DCT', 'JPXDecode', 'JBIG2Decode', 'CCITTFaxDecode', 'CCF']);
/** Filters whose /DecodeParms may carry a /Predictor. */
const PREDICTED_FILTERS = new Set(['FlateDecode', 'LZWDecode']);
const PREDICTOR_BITS = new Set([1, 2, 4, 8, 16]);

/**
 * The most one image's data may decode to in `assertImagesDecodeAlike`. One
 * allocation outside the V8 heap, at most two jobs at once: well within the
 * worker container's memory.
 */
export const IMAGE_DECODE_STREAM_BYTES = 256 * 1024 * 1024;
/** The most the images of one document may decode to in all (a few seconds of decoding). */
export const IMAGE_DECODE_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
/**
 * The most the images of all of an envelope's documents may decode to in
 * one seal job, across the copies it checks (those an earlier canonicalizer
 * wrote; seal-render.ts). Decoding runs at about 1.5 to 1.8 s a GiB, so this
 * is at most about 15 s of the job's 60 s (PDF_JOB_TIMEOUT_SEAL_MS), leaving
 * the rest for the other checks, the copy, the stamps and the digest; four
 * copies at the per-document total fit. Past it the seal fails at once,
 * rather than timing out on every retry.
 */
export const SEAL_IMAGE_DECODE_TOTAL_BYTES = 8 * 1024 * 1024 * 1024;

/** Image bytes one job may still decode, shared across documents (`assertImagesDecodeAlike`); decreased as images decode. */
export interface ImageDecodeBudget {
  remaining: number;
}

/** A shared ImageDecodeBudget ran out before every image was checked. */
export class ImageDecodeBudgetError extends Error {
  readonly code = 'pdf_image_decode_budget';
  constructor() {
    super('The images to check decode past the bytes this job may decode');
    this.name = 'ImageDecodeBudgetError';
  }
}

/** How an image's data is read: the bytes pdf.js asks for, and the PNG predictor rows over them. */
interface ImageRead {
  /** The bytes pdf.js reads (`getBytes(length)`), when the dictionary gives them. */
  length?: number;
  /** A PNG predictor (/Predictor 10 to 15) on the last filter: the bytes in a row, before its tag. */
  pngRow?: number;
}

/**
 * How pdf.js reads `stream`'s data, or undefined when it has an image filter
 * (left alone). Throws `ResourceDrawError` when pdf-lib cannot decode it as
 * pdf.js does: a filter that is not one of DECODABLE_FILTERS by its full
 * name, a /DecodeParms not shaped like the /Filter (a dictionary for a name,
 * an array for an array), a /Predictor pdf.js refuses (only 2 and 10 to 15
 * are predictors) or one on any but the last filter (pdf-lib applies none, so
 * what it passes on would not be what pdf.js decodes), or predictor
 * parameters pdf.js reads otherwise (/BPC, or a /Colors, /Columns or
 * /BitsPerComponent that is not a usable positive integer).
 */
function imageRead(doc: PDFDocument, stream: PDFRawStream): ImageRead | undefined {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  const dict = stream.dict;
  const bad = (): never => {
    throw new ResourceDrawError('An image\'s data cannot be decoded as pdf.js decodes it');
  };
  const filter = resolve(dict.get(N('Filter')));
  const parms = resolve(dict.get(N('DecodeParms')));
  let filters: PDFObject[];
  let params: Array<PDFObject | undefined>;
  if (filter === undefined) {
    return undefined; // Unfiltered: nothing to fail (short data is padded alike).
  } else if (filter instanceof PDFName) {
    if (parms !== undefined && !isPlainDict(parms)) bad();
    filters = [filter];
    params = [parms];
  } else if (filter instanceof PDFArray) {
    filters = filter.asArray().map(resolve) as PDFObject[];
    if (parms !== undefined && !(parms instanceof PDFArray && parms.size() === filters.length)) bad();
    params = filters.map((_, i) => (parms instanceof PDFArray ? resolve(parms.get(i)) : undefined));
  } else {
    return bad();
  }
  if (filters.some((name) => name instanceof PDFName && IMAGE_FILTERS.has(name.decodeText()))) return undefined;
  let pngRow: number | undefined;
  for (const [i, name] of filters.entries()) {
    if (!(name instanceof PDFName) || !DECODABLE_FILTERS.has(name.decodeText())) return bad();
    const param = params[i];
    if (param === undefined || param === PDFNull) continue;
    if (!isPlainDict(param)) return bad();
    if (!PREDICTED_FILTERS.has(name.decodeText())) continue;
    const predictor = resolve(param.get(N('Predictor')));
    const p = predictor === undefined ? 1 : predictor instanceof PDFNumber ? predictor.asNumber() : NaN;
    if (!Number.isInteger(p) || (p > 2 && (p < 10 || p > 15))) bad();
    if (p <= 1) continue;
    if (i !== filters.length - 1 || param.get(N('BPC'), true) !== undefined) bad();
    const read = (key: string, fallback: number) => (param.get(N(key)) === undefined ? fallback : positiveInteger(doc, param, key) ?? bad());
    const colors = read('Colors', 1);
    const bits = read('BitsPerComponent', 8);
    const columns = read('Columns', 1);
    if (!PREDICTOR_BITS.has(bits)) bad();
    if (p >= 10) pngRow = Math.ceil((columns * colors * bits) / 8);
  }
  // The bytes pdf.js asks the decoded stream for (PDFImage), when the
  // dictionary sizes the image.
  const width = positiveInteger(doc, dict, 'Width');
  const height = positiveInteger(doc, dict, 'Height');
  const mask = dict.get(N('ImageMask')) === PDFBool.True;
  const bits = mask ? 1 : positiveInteger(doc, dict, 'BitsPerComponent');
  const components = mask ? 1 : componentCount(doc, dict.get(N('ColorSpace')));
  const length = width && height && bits && components ? Math.ceil((width * components * bits) / 8) * height : undefined;
  return { ...(length !== undefined ? { length } : {}), ...(pngRow !== undefined ? { pngRow } : {}) };
}

/**
 * Throws `ResourceDrawError` when pdf.js could not decode an Image XObject
 * of `doc` that PDFium draws. pdf.js decodes an image apart from the rest of
 * the page, and when its data fails to decode (a truncated or corrupt Flate
 * stream, a PNG predictor row tagged above 4, an unsupported /Predictor) it
 * drops the image, while PDFium draws what it could decode. So each image
 * whose filters pdf-lib decodes as pdf.js does (Flate, LZW, ASCIIHex,
 * ASCII85, RunLength, and chains of them) is decoded as far as pdf.js reads
 * it: the bytes its dictionary sizes (`ceil(W * bpc * ncomp / 8) * H`), or,
 * when it does not size them, all of it; a PNG predictor's row tags are
 * checked over those rows. Images with an image filter (DCT, JPX, JBIG2,
 * CCITT) are left alone. Data that ends early but decodes is padded alike
 * by both viewers and is accepted.
 *
 * Each image decodes under a budget of its own (decode-limits.ts) whose
 * per-stream cap is IMAGE_DECODE_STREAM_BYTES, not the general one: pdf-lib
 * reserves the whole of what pdf.js reads up front, and a 600 dpi RGB Letter
 * scan is 101 MB, past the general 64 MiB. The images of one document may
 * decode IMAGE_DECODE_TOTAL_BYTES in all, so a scan of many large pages is
 * accepted while a small file of many images that inflate without bound
 * is not. Past either bound is `PdfDecodeLimitError`. A /Mask or /SMask
 * stream is decoded as an image whatever its /Subtype. pdf-lib's
 * Flate decoder throws where pdf.js ends the stream quietly in one place (a
 * block header cut off at the end), which can only refuse more.
 */
export async function assertImagesDecodeAlike(doc: PDFDocument, shared?: ImageDecodeBudget): Promise<void> {
  // Every Image XObject, and every /Mask or /SMask stream of one, which
  // both viewers decode as an image whatever its /Subtype.
  const images = new Set<PDFRawStream>();
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream) || object.dict.lookup(SUBTYPE) !== IMAGE) continue;
    images.add(object);
    for (const key of ['Mask', 'SMask']) {
      const mask = object.dict.lookup(N(key));
      if (mask instanceof PDFRawStream) images.add(mask);
    }
  }
  let used = 0;
  for (const image of images) {
    const read = imageRead(doc, image);
    if (!read) continue;
    const remaining = IMAGE_DECODE_TOTAL_BYTES - used;
    const sharedRemaining = shared ? shared.remaining : Infinity;
    // What this image will reserve, when its dictionary says: refused
    // before decoding when the document's images, or the job's, are past
    // their total.
    const reserved = read.length === undefined ? 0 : read.pngRow === undefined
      ? read.length
      : Math.ceil(read.length / read.pngRow) * (read.pngRow + 1);
    if (reserved > remaining) throw new PdfDecodeLimitError('total', IMAGE_DECODE_TOTAL_BYTES);
    if (reserved > sharedRemaining) throw new ImageDecodeBudgetError();
    const cap = Math.min(IMAGE_DECODE_STREAM_BYTES, remaining);
    const limits = { maxStreamBytes: IMAGE_DECODE_STREAM_BYTES, maxTotalBytes: Math.min(cap, sharedRemaining) };
    let decoded: number;
    try {
      decoded = await decodeImage(image, read, reserved, limits);
    } catch (err) {
      // An image its dictionary does not size can run past the shared
      // budget only while decoding.
      if (err instanceof PdfDecodeLimitError && err.limit === 'total' && sharedRemaining < cap) throw new ImageDecodeBudgetError();
      throw err;
    }
    used += decoded;
    if (shared) shared.remaining -= decoded;
  }
}

/** Decode `image` as `assertImagesDecodeAlike` reads it, under `limits`; the bytes it took, every filter stage counted. */
async function decodeImage(
  image: PDFRawStream, read: ImageRead, reserved: number, limits: { maxStreamBytes: number; maxTotalBytes: number },
): Promise<number> {
  const { result, used } = await withPdfDecodeBudgetUsage(async () => {
    try {
      const decoded = decodePDFRawStream(image);
      if (read.pngRow === undefined) {
        return Math.max(reserved, decoded.getBytes(read.length ?? 0).length); // 0: all of it
      }
      const row = read.pngRow;
      const rows = read.length === undefined ? undefined : Math.ceil(read.length / row);
      const raw = decoded.getBytes(rows === undefined ? 0 : rows * (row + 1));
      // pdf.js reads each row's tag, then its bytes; it stops at a row
      // with no bytes, and throws on a tag other than 0 to 4.
      for (let offset = 0; offset + 1 < raw.length; offset += row + 1) {
        if (raw[offset]! > 4) throw new ResourceDrawError('An image\'s PNG predictor row has an unknown tag');
      }
      return Math.max(reserved, raw.length);
    } catch (err) {
      if (err instanceof PdfDecodeLimitError || err instanceof ResourceDrawError) throw err;
      throw new ResourceDrawError('An image\'s data cannot be decoded as pdf.js decodes it');
    }
  }, limits);
  // Every stage of the chain counts, as the per-image budget counted it.
  return Math.max(result, used);
}

/**
 * Throws `ResourceDrawError` unless every tiling pattern, XObject and soft
 * mask of `doc` is in a shape pdf.js draws as other viewers do (see the
 * module comment), XObject /OC included, and `SourcePolicyError('hidden_layers')`
 * when optional content would hide something with every group on
 * (`assertOptionalContentAlike`). Run on every canonical copy, when it is
 * written and when it is sealed, under a decode budget (it decodes
 * uncoloured pattern cells).
 */
export function assertResourcesDrawAlike(doc: PDFDocument): void {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  const extGStates = new Set<PDFDict>();

  const checkSoftMask = (mask: PDFDict) => {
    const subtype = resolve(mask.get(N('S')));
    if (subtype !== N('Alpha') && subtype !== N('Luminosity')) {
      throw new ResourceDrawError('A soft mask has no /S of /Alpha or /Luminosity');
    }
    const g = resolve(mask.get(N('G')));
    if (!(g instanceof PDFStream) || resolve(g.dict.get(SUBTYPE)) !== FORM) {
      throw new ResourceDrawError('A soft mask\'s /G is not a Form XObject');
    }
    const group = resolve(g.dict.get(N('Group')));
    if (!isPlainDict(group) || resolve(group.get(N('S'))) !== N('Transparency')) {
      throw new ResourceDrawError('A soft mask\'s /G has no transparency group');
    }
    let components: number | undefined;
    if (group.get(N('CS')) !== undefined) {
      components = MASK_GROUP_SPACES.get(resolve(group.get(N('CS'))) as PDFName);
      if (components === undefined) throw new ResourceDrawError('A soft mask\'s group has a colour space other than a device space');
    }
    const transfer = mask.get(N('TR'));
    if (transfer !== undefined && resolve(transfer) !== N('Identity')) {
      throw new ResourceDrawError('A soft mask has a transfer function');
    }
    if (mask.get(N('BC')) !== undefined) {
      const backdrop = resolve(mask.get(N('BC')));
      const values = backdrop instanceof PDFArray ? backdrop.asArray().map(resolve) : undefined;
      const numbers = values?.every((value) => value instanceof PDFNumber) ? (values as PDFNumber[]).map((n) => n.asNumber()) : undefined;
      const readAlike = numbers !== undefined &&
        (components === undefined ? numbers.every((n) => n === 0) : numbers.length === components);
      if (!readAlike) throw new ResourceDrawError('A soft mask has a backdrop viewers read differently');
    }
  };

  const checkExtGState = (state: PDFDict) => {
    if (extGStates.has(state)) return;
    extGStates.add(state);
    const raw = state.get(N('SMask'));
    if (raw === undefined) return;
    const mask = resolve(raw);
    if (mask === N('None')) return;
    if (!isPlainDict(mask)) throw new ResourceDrawError('An ExtGState /SMask is neither /None nor a dictionary');
    checkSoftMask(mask);
  };

  for (const { dict, stream } of everyDictionary(doc)) {
    if (stream) {
      const patternType = resolve(dict.get(N('PatternType')));
      if (patternType instanceof PDFNumber && patternType.asNumber() === 1) {
        const paintType = resolve(dict.get(N('PaintType')));
        const paint = paintType instanceof PDFNumber ? paintType.asNumber() : undefined;
        if (paint !== 1 && !(paint === 2 && !uncolouredCellSetsColour(doc, stream))) {
          throw new ResourceDrawError('A tiling pattern is neither coloured (/PaintType 1) nor an uncoloured one whose cell sets no colour');
        }
      }
      const group = dict.get(N('Group'));
      if (group !== undefined && resolve(dict.get(SUBTYPE)) === FORM) {
        const groupDict = resolve(group);
        if (!isPlainDict(groupDict)) throw new ResourceDrawError('A Form XObject\'s /Group is not a dictionary');
        // /I (isolated) and /K (knockout): PDFium reads them without
        // following a reference, pdf.js follows one and takes any truthy value.
        for (const flag of ['I', 'K']) {
          const value = groupDict.get(N(flag));
          if (value !== undefined && !(value instanceof PDFBool)) {
            throw new ResourceDrawError(`A transparency group's /${flag} is not a direct boolean`);
          }
        }
      }
      if (resolve(dict.get(SUBTYPE)) === IMAGE) checkImageDictionary(doc, dict);
    }
    // A shading's /Extend: PDFium reads each value without following a
    // reference (false), and reads a number as false; pdf.js follows a
    // reference and takes any truthy value.
    if (dict.get(N('ShadingType')) !== undefined && dict.get(N('Extend')) !== undefined) {
      const extend = resolve(dict.get(N('Extend')));
      if (!(extend instanceof PDFArray && extend.size() === 2 && extend.asArray().every((value) => value instanceof PDFBool))) {
        throw new ResourceDrawError('A shading\'s /Extend is not two direct booleans');
      }
    }
    const xobjects = resolve(dict.get(N('XObject')));
    if (isPlainDict(xobjects)) {
      for (const value of xobjects.values()) {
        const xobject = resolve(value);
        if (!(xobject instanceof PDFStream)) continue;
        const subtype = resolve(xobject.dict.get(SUBTYPE));
        if (subtype !== FORM && subtype !== IMAGE) {
          throw new ResourceDrawError('An XObject\'s /Subtype is not the name /Form or /Image');
        }
      }
    }
    const states = resolve(dict.get(N('ExtGState')));
    if (isPlainDict(states)) {
      for (const value of states.values()) {
        const state = resolve(value);
        if (isPlainDict(state)) checkExtGState(state);
      }
    }
    // An ExtGState listed nowhere, or one whose /SMask is a dictionary
    // (an image's /SMask is a stream), is held to the same rules.
    if (!stream && (resolve(dict.get(N('Type'))) === N('ExtGState') || isPlainDict(resolve(dict.get(N('SMask')))))) {
      checkExtGState(dict);
    }
  }
  assertOptionalContentAlike(doc);
}
