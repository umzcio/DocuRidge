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
 *     masks with it), which without a /Resources dictionary of its own
 *     names no resource (pdf.js would look in those of the content that
 *     set the mask, PDFium in the page's); a group colour space (/CS) only /DeviceGray,
 *     /DeviceRGB or /DeviceCMYK, the spaces both read the same way; a
 *     backdrop (/BC) only of numbers, one per component of that space, or,
 *     with no /CS, all zero (pdf.js reads it as RGB, PDFium ignores it and
 *     uses black); a transfer function (/TR) only /Identity or none;
 *   - an ExtGState /D only as the array of numbers of 0 or more and the
 *     phase that `d` takes in content (pdf.js strokes a solid line for any
 *     other array, PDFium the dashes it reads);
 *   - an ExtGState's /CA and /ca only as numbers from 0 to 1, its /LC and
 *     /LJ as 0, 1 or 2, its /LW as a number and its /ML as one above 0 (the
 *     canvas pdf.js draws on keeps the value it had when handed any other,
 *     PDFium clamps it or reads it as 0), and its /BM as a name, or an
 *     array of names that starts with a blend mode (pdf.js takes the first
 *     name it knows, PDFium the first entry, and a string by its text);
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
 *     (`checkImageDictionary`: no inline-image abbreviations, a /Width and
 *     /Height that are whole numbers a browser draws, a boolean
 *     /ImageMask, a /Decode both apply alike), and its data only when pdf.js
 *     decodes it (`assertImagesDecodeAlike`): pdf.js drops an image whose
 *     data fails to decode, PDFium draws what it decoded;
 *   - an image's /BitsPerComponent only as a value both draw with
 *     (`checkImageBits`), and its data only when it holds every byte the
 *     dictionary sizes and its Flate and LZW stages read alike in both
 *     (`assertImagesDecodeAlike`);
 *   - what an image filter (DCT, CCITT, JPX, JBIG2) is handed only when
 *     both take the same picture from it: a JPEG of the dictionary's size,
 *     sample size and components, fax data that is what its parameters
 *     say, a JPEG 2000 picture whose own header agrees with the
 *     dictionary, JBIG2 segments of kinds both read that draw one page of
 *     the dictionary's size (`imageCodecFault`, image-codec.ts);
 *   - any stream's filters only under /Filter and /DecodeParms, never /F or
 *     /DP, and an LZW stage's /EarlyChange only as 0 or 1
 *     (`checkStreamFilters`);
 *   - the numbers and number arrays of patterns, forms, shadings, functions
 *     and Type3 fonts only as numbers, as many as each takes
 *     (`geometryFault`, geometry-check.ts): pdf.js takes such an array all
 *     or nothing and falls back to the identity, no clip or a default where
 *     PDFium reads entry by entry, zeros for what is not a number;
 *   - a tiling pattern's cell only when every /Resources category its
 *     operators name something in is a dictionary of the pattern's own
 *     (`tilingCellResourceFault`, pattern-resources.ts): pdf.js fills each
 *     category the pattern lacks from the page's resources, PDFium gives
 *     the cell the pattern's own and nothing else;
 *   - colour spaces, functions, shadings and transfer functions only in
 *     shapes both turn into the same colours
 *     (`assertColourResourcesDrawAlike`, colour-check.ts).
 *
 * Every indirect object, and the dictionaries and arrays nested in it, is
 * visited, so resources of forms, patterns, Type3 fonts and soft masks are
 * checked as well as a page's. `assertResourcesDrawAlike` decodes only
 * tiling pattern cells (with the forms and glyphs that run against their
 * resources), the /G of a soft mask that has no /Resources, sampled
 * functions, ICC profiles and calculator programs,
 * which are small (run it under a decode budget);
 * `assertImagesDecodeAlike` decodes images, and runs where that is paid for.
 * copy-checks.ts says where each runs, and in what order with the other
 * checks of a copy.
 *
 * Worker-side: pdf-lib, decode-limits.ts, pdf-values.ts, strict-decode.ts
 * (node:zlib) and the three modules named above. No prisma, env, crypto,
 * audit or logger imports, and no file reads.
 */

import {
  PDFArray, PDFBool, PDFDict, PDFHexString, PDFName, PDFNull, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString,
  decodePDFRawStream, type PDFDocument, type PDFObject,
} from 'pdf-lib';
import { assertColourResourcesDrawAlike } from './colour-check';
import { MAX_IMAGE_SIDE, predictorUndoneAlike } from './content-lexer';
import { PdfDecodeLimitError, withPdfDecodeBudgetUsage } from './decode-limits';
import { geometryFault } from './geometry-check';
import { ccittFault, dctFault, jbig2Fault, jpxFault, type CodecImage, type CodecParam } from './image-codec';
import { categoriesOf, tilingCellResourceFault, type CategoryCache } from './pattern-resources';
import {
  ResourceDrawError, decodedAsPdfjs, dictionaryOf, everyContainer, everyDictionary, isPdfWhiteSpace, isPlainDict, wholeNumberPastPdfium,
} from './pdf-values';
import { PdfComplexityError, getPdfSealLimits } from './seal-limits';
import { SourcePolicyError } from './source-policy';
import {
  ascii85ReadsAlike, asciiHexReadsAlike, flateReadsAlike, lzwReadsAlike, runLengthReadsAlike, type LzwReading,
} from './strict-decode';

export { ResourceDrawError };

const N = (name: string) => PDFName.of(name);
const SUBTYPE = N('Subtype');
const FORM = N('Form');
const IMAGE = N('Image');
const OC = N('OC');
/** The group colour spaces a soft mask may name, by their component count. */
const MASK_GROUP_SPACES = new Map([[N('DeviceGray'), 1], [N('DeviceRGB'), 3], [N('DeviceCMYK'), 4]]);
/** The blend modes pdf.js and PDFium both know by name (/Compatible is /Normal to both). */
const BLEND_MODES = new Set([
  'Normal', 'Compatible', 'Multiply', 'Screen', 'Overlay', 'Darken', 'Lighten', 'ColorDodge', 'ColorBurn', 'HardLight', 'SoftLight',
  'Difference', 'Exclusion', 'Hue', 'Saturation', 'Color', 'Luminosity',
]);
/** Nesting accepted in a /VE visibility expression (pdf.js's own limit). */
const MAX_EXPRESSION_NESTING = 10;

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
  const bytes = decodedAsPdfjs(doc, cell);
  if (!bytes) return true;
  const n = bytes.length;
  let i = 0;
  while (i < n) {
    const c = bytes[i]!;
    if (isPdfWhiteSpace(c)) {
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
      while (i < n && !isPdfWhiteSpace(bytes[i]!) && !isContentDelimiter(bytes[i]!)) i++;
    } else if (isContentDelimiter(c)) {
      i += c === 0x3c ? 2 : 1;
    } else {
      const start = i;
      while (i < n && !isPdfWhiteSpace(bytes[i]!) && !isContentDelimiter(bytes[i]!)) i++;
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
export function componentCount(doc: PDFDocument, value: PDFObject | undefined): number | undefined {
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
 *   - /Width and /Height whole numbers above 0, neither past
 *     MAX_IMAGE_SIDE (content-lexer.ts): PDFium sizes an image by their
 *     integer parts, pdf.js by a fraction as written, and a browser's
 *     pdf.js draws nothing of an image with a side of 65536 or more;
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
 *   - a /ColorSpace that, as a name, is a device space's;
 *   - a /BitsPerComponent both draw with (`checkImageBits`);
 *   - its /Mask and /SMask as `checkImageMasks` says.
 */
function checkImageDictionary(doc: PDFDocument, dict: PDFDict, options: { nested?: boolean } = {}): void {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  for (const key of INLINE_IMAGE_KEYS) {
    if (dict.get(N(key), true) !== undefined) {
      throw new ResourceDrawError(`An Image XObject has the inline-image key /${key}`);
    }
  }
  // /Width and /Height, whole numbers above 0: PDFium sizes the image by
  // their integer parts, pdf.js reads a fraction as it is and then asks the
  // data for no number of bytes it can be held to (`imageRead`), so short
  // data, which the two pad differently, would pass. And neither past what
  // a browser's pdf.js can draw (MAX_IMAGE_SIDE).
  for (const key of ['Width', 'Height']) {
    const side = positiveInteger(doc, dict, key);
    if (side === undefined) throw new ResourceDrawError(`An image's /${key} is not a whole number above 0`);
    if (side > MAX_IMAGE_SIDE) throw new ResourceDrawError(`An image's /${key} is past the ${MAX_IMAGE_SIDE} pixels a browser draws`);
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
  // Nor may its colour space be a name other than a device space's:
  // pdf.js looks no such name up for an XObject and draws the image in
  // gray; PDFium finds it in the page's resources, or draws nothing.
  const named = resolve(dict.get(N('ColorSpace')));
  if (imageMask !== PDFBool.True && named instanceof PDFName && !DEVICE_COMPONENTS.has(named.decodeText())) {
    throw new ResourceDrawError('An Image XObject names a colour space that is not a device space');
  }
  checkImageBits(dict, imageMask === PDFBool.True, first);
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

/** The sample sizes PDFium draws (`IsAllowedBitsPerComponent`); pdf.js reads any. */
export const IMAGE_BITS = new Set([1, 2, 4, 8, 16]);

/**
 * An image's /BitsPerComponent must be one both viewers draw with: PDFium
 * drops an image whose value is not 1, 2, 4, 8 or 16 (a DCT, CCITT or JBIG2
 * image aside, whose sample size it knows), pdf.js unpacks any number of
 * bits and draws it; and pdf.js drops an image that is not a mask and has
 * none, a DCT one included, which PDFium draws. So the entry must be a
 * direct integer, one of IMAGE_BITS (a null counts as present, and is
 * refused). An image mask, which both read as 1 bit, may leave it out or
 * give 1: PDFium drops a mask whose value is outside 0 to 16, pdf.js never
 * looks. An image whose first filter is JPXDecode takes its sample size
 * from its own data in both. `first` is the image's first filter. A DCT
 * image is further held to 8, and a CCITT one to 1, where its data is read
 * (`imageCodecFault`).
 */
function checkImageBits(dict: PDFDict, mask: boolean, first: PDFObject | undefined): void {
  const raw = dict.get(N('BitsPerComponent'), true);
  const bits = raw instanceof PDFNumber ? raw.asNumber() : undefined;
  if (mask) {
    if (raw !== undefined && bits !== 1) throw new ResourceDrawError('An image mask\'s /BitsPerComponent is not 1');
  } else if (first !== N('JPXDecode') && (bits === undefined || !IMAGE_BITS.has(bits))) {
    throw new ResourceDrawError('An image\'s /BitsPerComponent is not one viewers draw alike');
  }
}

/** Filters pdf-lib decodes as pdf.js does, by their full names (the abbreviations are for inline images). */
const DECODABLE_FILTERS = new Set(['FlateDecode', 'LZWDecode', 'ASCIIHexDecode', 'ASCII85Decode', 'RunLengthDecode']);
/** Filters only images use, which pdf-lib does not decode: such an image is left to the viewers' own decoders. */
const IMAGE_FILTERS = new Set(['DCTDecode', 'DCT', 'JPXDecode', 'JBIG2Decode', 'CCITTFaxDecode', 'CCF']);
/** Filters whose /DecodeParms may carry a /Predictor, under either name pdf.js knows them by. */
const PREDICTED_FILTERS = new Set(['FlateDecode', 'Fl', 'LZWDecode', 'LZW']);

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
 * wrote; seal-render.ts), both readings of a Flate or LZW stage counted
 * (pdf-lib's, and zlib's or the strict LZW reader's). pdf-lib decodes at
 * 1.5 s a GiB for data that deflates well and about 7 s a GiB for a noisy
 * scan that deflates to 0.59 of its size; zlib reads the same scan again at
 * about 2.4 s a GiB. So this is at most 4 GiB of such images and about 40 s
 * of the job's 60 s (PDF_JOB_TIMEOUT_SEAL_MS), the rest left for the other
 * checks, the copy, the stamps and the digest. Past it the seal fails at
 * once, rather than timing out on every retry.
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

/** One stage of a stream's filter chain: its filter, and the parameters pdf.js pairs with it. */
export interface FilterStage {
  /** The filter's name, or undefined when the entry is not a name. */
  name: string | undefined;
  /** Its /DecodeParms entry, resolved; undefined when it has none (a null included). */
  param: PDFObject | undefined;
}

/**
 * A stream's filter stages as pdf.js builds them (`Parser.filter`), read
 * from /Filter and /DecodeParms alone (a stream with /F or /DP is refused,
 * `checkStreamFilters`): a name is one stage with whatever /DecodeParms
 * holds, an array one stage per element, each with the element of a
 * /DecodeParms array at its place, or with none when /DecodeParms is not an
 * array. No /Filter is no stage. Undefined when /Filter is anything else,
 * which pdf-lib refuses to decode.
 */
export function filterStages(doc: PDFDocument, dict: PDFDict): FilterStage[] | undefined {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  const present = (value: PDFObject | undefined) => (value === PDFNull ? undefined : value);
  const nameOf = (value: PDFObject | undefined) => (value instanceof PDFName ? value.decodeText() : undefined);
  const filter = resolve(dict.get(N('Filter')));
  const parms = present(resolve(dict.get(N('DecodeParms'))));
  if (filter === undefined) return [];
  if (filter instanceof PDFName) return [{ name: nameOf(filter), param: parms }];
  if (!(filter instanceof PDFArray)) return undefined;
  return filter.asArray().map((entry, i) => ({
    name: nameOf(resolve(entry)),
    param: parms instanceof PDFArray && i < parms.size() ? present(resolve(parms.get(i))) : undefined,
  }));
}

/** The keys pdf.js reads in place of /Filter and /DecodeParms (`dict.get("F", "Filter")`), and the external-file ones beside them. */
const ABBREVIATED_FILTER_KEYS = ['F', 'DP', 'FFilter', 'FDecodeParms'];
const LZW_FILTERS = new Set(['LZWDecode', 'LZW']);

/**
 * The /EarlyChange of an LZW stage with parameters `param`, or undefined
 * when the viewers read them differently. pdf.js takes the entry as it
 * finds it (2 widens its codes a step sooner again, a null counts as 0),
 * pdf-lib takes a number and else 1, and PDFium reads any integer but 0 as
 * 1; and pdf.js gives the stream no data at all when the parameters are
 * anything but a dictionary (it calls `has` on them). So: no parameters, or
 * a dictionary whose /EarlyChange is absent or the direct integer 0 or 1.
 */
export function lzwEarlyChange(param: PDFObject | undefined): 0 | 1 | undefined {
  if (param === undefined) return 1;
  if (!isPlainDict(param)) return undefined;
  const early = param.get(N('EarlyChange'), true);
  if (early === undefined) return 1;
  const value = early instanceof PDFNumber ? early.asNumber() : undefined;
  return value === 0 || value === 1 ? value : undefined;
}

/** A predictor both viewers undo alike: PNG (/Predictor 10 to 15) or TIFF (2), and the bytes in one of its rows, before a PNG row's tag. */
export interface StagePredictor {
  png: boolean;
  row: number;
}

/**
 * The predictor the parameters `param` of a Flate or LZW stage name: `null`
 * for none, or undefined when the viewers would not undo the same one.
 * pdf.js reads /Predictor as it finds it and throws on any value above 1
 * but 2 and 10 to 15; PDFium reads an integer, takes 2 as TIFF, 10 and up as
 * PNG and anything else as none. pdf.js reads the sample size under /BPC
 * ahead of /BitsPerComponent, PDFium only the latter, and each falls back
 * from a /Colors, /Columns or /BitsPerComponent it cannot use in its own
 * way. So: /Predictor a whole number, at most 1 (none), 2 or 10 to 15; no
 * /BPC; the three sizes absent or positive integers; and a predictor both
 * undo alike, over a row both size alike (`predictorUndoneAlike`).
 */
export function stagePredictor(doc: PDFDocument, param: PDFObject | undefined): StagePredictor | null | undefined {
  if (!isPlainDict(param)) return null;
  const predictor = param.lookup(N('Predictor'));
  const p = predictor === undefined ? 1 : predictor instanceof PDFNumber ? predictor.asNumber() : NaN;
  if (!Number.isInteger(p) || (p > 2 && (p < 10 || p > 15))) return undefined;
  if (p <= 1) return null;
  if (param.get(N('BPC'), true) !== undefined) return undefined;
  const read = (key: string, fallback: number) => (param.get(N(key)) === undefined ? fallback : positiveInteger(doc, param, key));
  const colors = read('Colors', 1);
  const bits = read('BitsPerComponent', 8);
  const columns = read('Columns', 1);
  if (colors === undefined || bits === undefined || columns === undefined) return undefined;
  if (!predictorUndoneAlike(p >= 10, colors, bits, columns)) return undefined;
  return { png: p >= 10, row: Math.ceil((columns * colors * bits) / 8) };
}

/**
 * The bytes of a PNG-predicted stage's output that `length` bytes of the
 * data it stands for take: each whole row with its tag, and of a row only
 * begun, its tag and the bytes used. Both viewers read a predictor's output
 * as one run of bytes, whatever the rows of the image drawn from it, so the
 * last row need not be whole: Ghostscript gives its predictor the image's
 * /Columns at 8 bits whatever the image's own sample size, and at 1, 2 or 4
 * bits its rows are wider than the image's and the last is cut where the
 * image ends.
 */
export function predictedLength(length: number, row: number): number {
  const rest = length % row;
  return Math.floor(length / row) * (row + 1) + (rest > 0 ? rest + 1 : 0);
}

/**
 * Every stream's dictionary must name its filters as all viewers read
 * them, whatever the stream is for (an image, a form, a font program, an
 * /Indexed lookup table, a function, a CMap):
 *
 *   - no /F, /DP, /FFilter or /FDecodeParms key, a null included: pdf.js
 *     decodes by /F and /DP whenever they are present, ahead of /Filter and
 *     /DecodeParms, on any stream; PDFium and pdf-lib never do. A lookup
 *     table with `/F /AHx` is one palette to the signer and another in
 *     Chrome;
 *   - an LZW stage's parameters only as `lzwEarlyChange` allows;
 *   - a Flate or LZW stage's /Predictor only one both undo alike
 *     (`stagePredictor`): a lookup table under a TIFF predictor of 4 bits
 *     is one palette in pdf.js and another in PDFium.
 */
function checkStreamFilters(doc: PDFDocument, dict: PDFDict): void {
  for (const key of ABBREVIATED_FILTER_KEYS) {
    if (dict.get(N(key), true) !== undefined) throw new ResourceDrawError(`A stream has the key /${key}, which viewers read differently`);
  }
  for (const stage of filterStages(doc, dict) ?? []) {
    if (stage.name !== undefined && LZW_FILTERS.has(stage.name) && lzwEarlyChange(stage.param) === undefined) {
      throw new ResourceDrawError('An LZW filter has parameters viewers read differently');
    }
    if (stage.name !== undefined && PREDICTED_FILTERS.has(stage.name) && stagePredictor(doc, stage.param) === undefined) {
      throw new ResourceDrawError('A stream has a /Predictor viewers undo differently');
    }
  }
}

/** A filter stage pdf-lib decodes as pdf.js does. */
export interface DecodableStage {
  /** One of DECODABLE_FILTERS. */
  name: string;
  /** An LZW stage's /EarlyChange. */
  early: 0 | 1;
}

/**
 * A stream's filters when pdf-lib decodes every one of them as pdf.js does
 * (DECODABLE_FILTERS by their full names, an LZW stage's parameters as
 * `lzwEarlyChange` allows), else undefined. A /Predictor is not looked at:
 * it works on a stage's output, which is what `decodeStage` gives.
 */
export function decodableStages(doc: PDFDocument, dict: PDFDict): DecodableStage[] | undefined {
  const filters = filterStages(doc, dict);
  if (!filters) return undefined;
  const stages: DecodableStage[] = [];
  for (const { name, param } of filters) {
    if (name === undefined || !DECODABLE_FILTERS.has(name)) return undefined;
    const early = name === 'LZWDecode' ? lzwEarlyChange(param) : 1;
    if (early === undefined) return undefined;
    stages.push({ name, early });
  }
  return stages;
}

/**
 * Decode one stage of a filter chain as pdf.js does: all of `data` (with
 * no `length`), or only as far as `length` bytes of output, as pdf.js reads
 * an image's last stage. Throws what pdf-lib throws on data it cannot
 * decode. Run under a decode budget.
 */
export function decodeStage(doc: PDFDocument, stage: DecodableStage, data: Uint8Array, length?: number): Uint8Array {
  const dict = doc.context.obj({
    Filter: stage.name,
    ...(stage.name === 'LZWDecode' ? { DecodeParms: { EarlyChange: stage.early } } : {}),
  });
  const decoder = decodePDFRawStream(PDFRawStream.of(dict, data));
  return (length === undefined ? decoder.decode() : decoder.getBytes(length)) as Uint8Array;
}

/**
 * Whether PDFium reads a stage's `data` as the bytes `decoded` that pdf.js
 * (pdf-lib) decoded from it (strict-decode.ts). A Flate or LZW stage is
 * read a second time: all of it with `whole`, else those bytes and maybe
 * more after them. An ASCIIHex, ASCII85 or RunLength stage is not read
 * twice: its data must be in the form the two decode alike, all of it,
 * whatever part of the output is used. Also gives the bytes a second
 * reading put out, for the caller's budget, and for LZW where its
 * end-of-data code came.
 */
export async function stageReadsAlike(stage: DecodableStage, data: Uint8Array, decoded: Uint8Array, whole: boolean): Promise<LzwReading> {
  if (stage.name === 'FlateDecode') return flateReadsAlike(data, decoded, whole);
  if (stage.name === 'LZWDecode') return lzwReadsAlike(data, stage.early, decoded, whole);
  const alike = stage.name === 'ASCIIHexDecode' ? asciiHexReadsAlike(data)
    : stage.name === 'ASCII85Decode' ? ascii85ReadsAlike(data) : runLengthReadsAlike(data);
  return { alike, bytes: 0 };
}

/** How an image's data is read: the stages pdf-lib decodes, the bytes pdf.js asks for, and the PNG predictor rows over them. */
interface ImageRead {
  /** The filters pdf-lib decodes, in order: all of them, or those before an image filter. */
  stages: DecodableStage[];
  /** Whether an image filter (DCT, JPX, JBIG2, CCITT) ends the chain: its data is left to the viewers' own decoders. */
  codec: boolean;
  /** That filter and its parameters, for what is checked of its data all the same (`imageCodecFault`). */
  last?: FilterStage;
  /** The bytes pdf.js reads (`getBytes(length)`), when the dictionary gives them and no image filter decodes them. */
  length?: number;
  /** A PNG predictor (/Predictor 10 to 15) on the last filter: the bytes in a row, before its tag. */
  pngRow?: number;
}

/** A PNG predictor's row tags over `raw`, its rows of `row` bytes: pdf.js throws on one above 4 and drops the image, PDFium copies the row. */
export function hasUnknownPngTag(raw: Uint8Array, row: number): boolean {
  for (let offset = 0; offset + 1 < raw.length; offset += row + 1) if (raw[offset]! > 4) return true;
  return false;
}

/**
 * How pdf.js reads `stream`'s data. Throws `ResourceDrawError` when pdf-lib
 * cannot decode it as pdf.js does: a filter that is neither one of
 * DECODABLE_FILTERS by its full name nor an image filter in the last place
 * (PDFium decodes nothing of a chain with an image filter anywhere else,
 * and draws from the stored bytes), a /DecodeParms not shaped like the
 * /Filter (a dictionary for a name, an array for an array), LZW parameters
 * the viewers read differently (`lzwEarlyChange`), a /Predictor the two do
 * not undo alike (`stagePredictor`), or one on any but the last filter
 * (pdf-lib applies none, so what it passes on would not be what pdf.js
 * decodes).
 */
function imageRead(doc: PDFDocument, stream: PDFRawStream): ImageRead {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  const dict = stream.dict;
  const bad = (): never => {
    throw new ResourceDrawError('An image\'s data cannot be decoded as pdf.js decodes it');
  };
  const filter = resolve(dict.get(N('Filter')));
  const parms = resolve(dict.get(N('DecodeParms')));
  if (filter instanceof PDFName ? parms !== undefined && !isPlainDict(parms)
    : filter instanceof PDFArray && parms !== undefined && !(parms instanceof PDFArray && parms.size() === filter.size())) bad();
  const filters = filterStages(doc, dict) ?? bad();
  const last = filters[filters.length - 1];
  const codec = last?.name !== undefined && IMAGE_FILTERS.has(last.name);
  const stages: DecodableStage[] = [];
  let pngRow: number | undefined;
  for (const [i, { name, param }] of (codec ? filters.slice(0, -1) : filters).entries()) {
    if (name === undefined || !DECODABLE_FILTERS.has(name)) return bad();
    const early = name === 'LZWDecode' ? lzwEarlyChange(param) ?? bad() : 1;
    stages.push({ name, early });
    if (param === undefined) continue;
    if (!isPlainDict(param)) return bad();
    if (!PREDICTED_FILTERS.has(name)) continue;
    const predictor = stagePredictor(doc, param);
    if (predictor === undefined) return bad();
    if (!predictor) continue;
    if (i !== filters.length - 1) bad();
    if (predictor.png) pngRow = predictor.row;
  }
  if (codec) return { stages, codec, last: last! };
  // The bytes pdf.js asks the decoded stream for (PDFImage), when the
  // dictionary sizes the image.
  const width = positiveInteger(doc, dict, 'Width');
  const height = positiveInteger(doc, dict, 'Height');
  const mask = dict.get(N('ImageMask')) === PDFBool.True;
  const bits = mask ? 1 : positiveInteger(doc, dict, 'BitsPerComponent');
  const components = mask ? 1 : componentCount(doc, dict.get(N('ColorSpace')));
  const length = width && height && bits && components ? Math.ceil((width * components * bits) / 8) * height : undefined;
  return { stages, codec, ...(length !== undefined ? { length } : {}), ...(pngRow !== undefined ? { pngRow } : {}) };
}

/**
 * Throws `ResourceDrawError` when an Image XObject of `doc` holds data
 * pdf.js and PDFium would not draw alike:
 *
 *   - Data pdf.js cannot decode. pdf.js decodes an image apart from the
 *     rest of the page, and when its data fails to decode (a truncated or
 *     corrupt Flate stream, a PNG predictor row tagged above 4, an
 *     unsupported /Predictor) it drops the image, while PDFium draws what
 *     it could decode. So each image is decoded as far as pdf.js reads it:
 *     the bytes its dictionary sizes (`ceil(W * bpc * ncomp / 8) * H`), or,
 *     when it does not size them, all of it; a PNG predictor's row tags are
 *     checked over those rows. Before an image filter (DCT, JPX, JBIG2,
 *     CCITT), which must be the chain's last, the other stages are decoded
 *     in full: pdf.js drops a `[/FlateDecode /DCTDecode]` image whose Flate
 *     data fails anywhere, PDFium decodes the JPEG it inflated before the
 *     failure. What the image filter itself decodes is left to the
 *     viewers; what it is handed must be something both take the same
 *     picture from (`imageCodecFault`).
 *   - Data that ends early. An image with fewer bytes than its dictionary
 *     sizes is padded differently: the missing rows are black in pdf.js,
 *     and in PDFium black after Flate but white after RunLength, in CMYK or
 *     under `/Decode [1 0]`; the browser build of pdf.js drops a short
 *     unfiltered RGB image altogether. So an image, filtered or not, must
 *     hold at least the bytes pdf.js reads, through a PNG predictor those
 *     of every row it reads from (`predictedLength`).
 *   - Flate or LZW data the two decode differently. pdf.js's decoders read
 *     on through data zlib and PDFium's LZW reader stop at, so each such
 *     stage is read both ways and the readings must agree
 *     (strict-decode.ts): in full, or for the image's last stage in the
 *     bytes it is drawn from.
 *
 * Each image decodes under a budget of its own (decode-limits.ts) whose
 * per-stream cap is IMAGE_DECODE_STREAM_BYTES, not the general one: pdf-lib
 * reserves the whole of what pdf.js reads up front, and a 600 dpi RGB Letter
 * scan is 101 MB, past the general 64 MiB. The images of one document may
 * decode IMAGE_DECODE_TOTAL_BYTES in all, so a scan of many large pages is
 * accepted while a small file of many images that inflate without bound
 * is not. Past either bound is `PdfDecodeLimitError`. The second reading of
 * a Flate or LZW stage is not counted against that total, so what a
 * document may hold is unchanged: it puts out no more than the first, save
 * for data zlib reports an error in, which is read once or twice more
 * (`flateReadsAlike`), and for LZW data that goes on after the image, whose
 * codes are followed without being decoded (`lzwReadsAlike`: a table
 * update a code, so bounded by the stream's own size). A budget shared across documents (`shared`, the
 * seal's) is a bound on time, and is charged for every reading. A /Mask or /SMask stream is decoded as an
 * image whatever its /Subtype. pdf-lib's Flate decoder throws where pdf.js
 * ends the stream quietly in one place (a block header cut off at the
 * end), which can only refuse more.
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
    // The stored bytes are the image: nothing to decode, only to count.
    if (read.stages.length === 0) {
      if (!read.codec && read.length !== undefined && image.contents.length < read.length) throw shortImage();
      const fault = read.last && imageCodecFault(doc, image.dict, read.last, image.contents);
      if (fault) throw new ResourceDrawError(fault);
      continue;
    }
    const remaining = IMAGE_DECODE_TOTAL_BYTES - used;
    const sharedRemaining = shared ? shared.remaining : Infinity;
    // What this image will reserve, when its dictionary says: refused
    // before decoding when the document's images, or the job's, are past
    // their total.
    const reserved = read.length === undefined ? 0 : read.pngRow === undefined
      ? read.length
      : Math.ceil(read.length / read.pngRow) * (read.pngRow + 1);
    if (reserved > remaining) throw new PdfDecodeLimitError('total', IMAGE_DECODE_TOTAL_BYTES);
    // The shared budget also pays for the second reading of a last stage that has one.
    const last = read.codec ? undefined : read.stages[read.stages.length - 1]?.name;
    const readings = last === 'FlateDecode' || last === 'LZWDecode' ? 2 : 1;
    if (readings * reserved > sharedRemaining) throw new ImageDecodeBudgetError();
    const cap = Math.min(IMAGE_DECODE_STREAM_BYTES, remaining);
    const limits = { maxStreamBytes: IMAGE_DECODE_STREAM_BYTES, maxTotalBytes: Math.min(cap, sharedRemaining) };
    let decoded: { bytes: number; again: number };
    try {
      decoded = await decodeImage(doc, image, read, reserved, limits);
    } catch (err) {
      // An image its dictionary does not size can run past the shared
      // budget only while decoding.
      if (err instanceof PdfDecodeLimitError && err.limit === 'total' && sharedRemaining < cap) throw new ImageDecodeBudgetError();
      throw err;
    }
    used += decoded.bytes;
    if (shared) {
      shared.remaining -= decoded.bytes + decoded.again;
      if (shared.remaining < 0) throw new ImageDecodeBudgetError();
    }
  }
}

const shortImage = () => new ResourceDrawError('An image has less data than its dictionary sizes');

/** The colour-space families both viewers draw a JPEG 2000 picture in, when its dictionary names one. */
const JPX_SPACES = new Set(['DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'ICCBased', 'Indexed']);

/** A filter's parameters as image-codec.ts takes them: numbers and booleans, references followed, `null` for any other value. */
export function codecParams(doc: PDFDocument, param: PDFObject | undefined): Map<string, CodecParam> {
  const params = new Map<string, CodecParam>();
  if (!isPlainDict(param)) return params;
  for (const [key, raw] of param.entries()) {
    const value = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
    if (value === undefined || value === PDFNull) continue;
    params.set(key.decodeText(), value instanceof PDFNumber ? value.asNumber() : value instanceof PDFBool ? value.asBoolean() : null);
  }
  return params;
}

/**
 * What an image filter is handed (`data`: the stored bytes, or what the
 * filters before it decode to) must be something pdf.js and PDFium take
 * the same picture from: image-codec.ts, which says what each of the
 * four filters is held to. A JBIG2 image's /JBIG2Globals stream is decoded
 * for it: run under a decode budget.
 */
function imageCodecFault(doc: PDFDocument, dict: PDFDict, stage: FilterStage, data: Uint8Array): string | undefined {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  const mask = dict.get(N('ImageMask')) === PDFBool.True;
  const image: CodecImage = {
    width: positiveInteger(doc, dict, 'Width') ?? 0,
    height: positiveInteger(doc, dict, 'Height') ?? 0,
    mask,
    bits: mask ? 1 : positiveInteger(doc, dict, 'BitsPerComponent'),
    components: mask ? 1 : componentCount(doc, dict.get(N('ColorSpace'))),
  };
  const params = codecParams(doc, stage.param);
  if (stage.name === 'DCTDecode' || stage.name === 'DCT') return dctFault(image, params.get('ColorTransform'), data);
  if (stage.name === 'CCITTFaxDecode' || stage.name === 'CCF') return ccittFault(image, params, data);
  if (stage.name === 'JBIG2Decode') {
    // The segments every image of the file may share: a stream, which both decode before they read it.
    const shared = isPlainDict(stage.param) ? stage.param.get(N('JBIG2Globals'), true) : undefined;
    const globals = shared === undefined ? undefined : resolve(shared);
    return jbig2Fault(image, globals === undefined ? undefined : globals instanceof PDFStream ? decodedAsPdfjs(doc, globals) ?? null : null, data);
  }
  if (stage.name !== 'JPXDecode') return undefined;
  const space = resolve(dict.get(N('ColorSpace')));
  const family = space instanceof PDFArray ? resolve(space.get(0)) : space;
  const inData = dict.get(N('SMaskInData'), true);
  const decode = resolve(dict.get(N('Decode')));
  return jpxFault({
    ...image,
    space: space === undefined ? 'none' : family instanceof PDFName && JPX_SPACES.has(family.decodeText()) ? 'known' : 'other',
    smaskInData: inData === undefined ? 0 : inData instanceof PDFNumber && Number.isInteger(inData.asNumber()) ? inData.asNumber() : null,
    softMask: dict.get(N('SMask'), true) !== undefined,
    decoded: decode !== undefined
      && !(decode instanceof PDFArray && decode.asArray().every((v, i) => v instanceof PDFNumber && v.asNumber() === i % 2)),
  }, data);
}

/**
 * Decode `image` as `assertImagesDecodeAlike` reads it, under `limits`:
 * `bytes` it took, every filter stage counted, and the bytes its Flate and
 * LZW stages put out `again`, read as PDFium reads them.
 */
async function decodeImage(
  doc: PDFDocument, image: PDFRawStream, read: ImageRead, reserved: number, limits: { maxStreamBytes: number; maxTotalBytes: number },
): Promise<{ bytes: number; again: number }> {
  let again = 0;
  const { result, used } = await withPdfDecodeBudgetUsage(async () => {
    try {
      let data = image.contents;
      let taken = 0;
      for (const [i, stage] of read.stages.entries()) {
        // A stage that feeds another, or an image filter, is read whole.
        if (i < read.stages.length - 1 || read.codec) {
          const decoded = decodeStage(doc, stage, data);
          again += await agreed(stage, data, decoded, true);
          data = decoded;
          continue;
        }
        const row = read.pngRow;
        const want = row === undefined || read.length === undefined ? read.length : predictedLength(read.length, row);
        const raw = decodeStage(doc, stage, data, want ?? 0); // 0: all of it
        if (want !== undefined && raw.length < want) throw shortImage();
        // pdf.js reads each row's tag, then its bytes; it stops at a row
        // with no bytes, and throws on a tag other than 0 to 4.
        if (row !== undefined && hasUnknownPngTag(raw, row)) throw new ResourceDrawError('An image\'s PNG predictor row has an unknown tag');
        again += await agreed(stage, data, raw, want === undefined);
        taken = raw.length;
      }
      const fault = read.last && imageCodecFault(doc, image.dict, read.last, data);
      if (fault) throw new ResourceDrawError(fault);
      return Math.max(reserved, taken);
    } catch (err) {
      if (err instanceof PdfDecodeLimitError || err instanceof ResourceDrawError) throw err;
      throw new ResourceDrawError('An image\'s data cannot be decoded as pdf.js decodes it');
    }
  }, limits);
  // Every stage of the chain counts, as the per-image budget counted it.
  return { bytes: Math.max(result, used), again };
}

/** The bytes a second, strict reading of a stage put out; throws when it differs from pdf.js's. */
async function agreed(stage: DecodableStage, data: Uint8Array, decoded: Uint8Array, whole: boolean): Promise<number> {
  const reading = await stageReadsAlike(stage, data, decoded, whole);
  if (!reading.alike) throw new ResourceDrawError('An image\'s data decodes differently in pdf.js and in other viewers');
  return reading.bytes;
}

/**
 * No number of `doc` may be a whole number past what PDFium reads
 * (`wholeNumberPastPdfium`, pdf-values.ts), which reads it as 0 where
 * pdf.js reads its value. A form's /Matrix that moves a white cover by
 * 4294967296 covers a clause in PDFium alone, a /BBox of that size is
 * empty there, a tiling pattern stepped by it is no pattern, a glyph of
 * that width is none. Every number of every object is held to it,
 * whatever it is for, but one kind: the /Coords an axial or radial
 * shading writes out, unless a pattern paints with the shading. WeasyPrint
 * centres a radial gradient of no height 2500000000000000 units away and
 * paints it, with `sh`, through a matrix of no area, where neither viewer
 * paints anything; whether every `sh` that names such a shading does is
 * content's to tell (page-content.ts, `assertShadingCoordsInReach`, run
 * with the content rules: on a copy when it is written, and on a copy of
 * an earlier version before it is sealed). A pattern is painted through
 * its own /Matrix, so its shading is held here, and so is a /Coords given
 * by reference, an array anything else could share.
 */
function assertWholeNumbersInReach(doc: PDFDocument): void {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  const leftToContent = new Set<PDFArray>();
  const paintedByPattern = new Set<PDFArray>();
  for (const { dict } of everyDictionary(doc)) {
    const coords = dict.get(N('Coords'));
    const type = resolve(dict.get(N('ShadingType')));
    if (coords instanceof PDFArray && type instanceof PDFNumber && (type.asNumber() === 2 || type.asNumber() === 3)) leftToContent.add(coords);
    if (dict.get(N('PatternType')) !== undefined) {
      const shading = dictionaryOf(resolve(dict.get(N('Shading'))))?.get(N('Coords'));
      if (shading instanceof PDFArray) paintedByPattern.add(shading);
    }
  }
  const check = (value: PDFObject | undefined) => {
    if (value instanceof PDFNumber && wholeNumberPastPdfium(value.asNumber())) {
      throw new ResourceDrawError('A whole number is past what PDFium reads, which reads it as 0');
    }
  };
  for (const [, object] of doc.context.enumerateIndirectObjects()) check(object);
  for (const { dict, array } of everyContainer(doc)) {
    if (array && leftToContent.has(array) && !paintedByPattern.has(array)) continue;
    for (const value of dict ? dict.values() : array!.asArray()) check(value);
  }
}

/**
 * Throws `ResourceDrawError` unless every tiling pattern, XObject and soft
 * mask of `doc` is in a shape pdf.js draws as other viewers do (see the
 * module comment), XObject /OC included, and `SourcePolicyError('hidden_layers')`
 * when optional content would hide something with every group on
 * (`assertOptionalContentAlike`). Run on every canonical copy, when it is
 * written and when it is sealed, under a decode budget (it decodes
 * tiling pattern cells and sampled functions).
 */
export function assertResourcesDrawAlike(doc: PDFDocument): void {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  const extGStates = new Set<PDFDict>();
  const cellCategories: CategoryCache = new Map();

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
    // A /G with no /Resources of its own. pdf.js runs it against the
    // resources of the content that set the mask; PDFium, which draws the
    // mask apart, against the page's own. In a canonical copy those are
    // not the same dictionary: the page's content sits in a form of its
    // own (page-content.ts, `isolatePageContents`) and the page lists only
    // that form, so a /G that runs `/W Do`, with /W a white form of the
    // uploaded page, masks nothing for the signer and everything in
    // Chrome, in the copy alone. Nor are they the same where the mask is
    // set inside any form that has resources. So such a /G may name no
    // resource (and show no text, in a font it would have to be handed);
    // one with a /Resources dictionary is read against that by both.
    const own = g.dict.get(N('Resources'), true);
    if (own === undefined) {
      const named = categoriesOf(doc, g, cellCategories);
      if (!named) throw new ResourceDrawError('A soft mask\'s /G cannot be read as pdf.js reads it');
      if (named.size > 0) throw new ResourceDrawError('A soft mask\'s /G names resources but has no /Resources of its own');
    } else if (!isPlainDict(resolve(own))) {
      throw new ResourceDrawError('A soft mask\'s /G has a /Resources that is not a dictionary');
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

  // The values an ExtGState hands the canvas as they are written. A
  // canvas ignores a value it does not take (an alpha outside 0 to 1, a
  // cap or join it has no name for, a width that is no number, a miter
  // limit of 0 or less) and keeps the one it had; PDFium clamps an alpha
  // into 0 to 1, takes the integer part of a cap or join and a butt cap
  // past 2, reads what is no number as 0, and takes a miter limit of 0 or
  // less as it finds it. A null counts as a value: the canvas reads it as 0.
  const checkExtGStateValues = (state: PDFDict) => {
    const numberOf = (key: string): number | undefined => {
      const raw = state.get(N(key), true);
      if (raw === undefined) return undefined;
      const value = resolve(raw);
      return value instanceof PDFNumber && Number.isFinite(value.asNumber()) ? value.asNumber() : NaN;
    };
    for (const key of ['CA', 'ca']) {
      const alpha = numberOf(key);
      if (alpha !== undefined && !(alpha >= 0 && alpha <= 1)) {
        throw new ResourceDrawError(`An ExtGState's /${key} is not a number from 0 to 1`);
      }
    }
    for (const key of ['LC', 'LJ']) {
      const style = numberOf(key);
      if (style !== undefined && style !== 0 && style !== 1 && style !== 2) {
        throw new ResourceDrawError(`An ExtGState's /${key} is not 0, 1 or 2`);
      }
    }
    if (Number.isNaN(numberOf('LW'))) throw new ResourceDrawError('An ExtGState\'s /LW is not a number');
    const miter = numberOf('ML');
    if (miter !== undefined && !(miter > 0)) throw new ResourceDrawError('An ExtGState\'s /ML is not a number above 0');
    // A blend mode: pdf.js takes a name, or of an array the first name it
    // knows, passing over a reference, a number or an array there, and
    // reads a string as /Normal; PDFium takes an array's first entry
    // whatever it is, through a reference, and a string by its text. A
    // name neither knows is /Normal to both. So: a name, or an array of
    // names written out whose first is one both know.
    const rawMode = state.get(N('BM'), true);
    if (rawMode !== undefined) {
      const mode = resolve(rawMode);
      const names = mode instanceof PDFArray ? mode.asArray() : undefined;
      const alike = mode instanceof PDFName
        || (names !== undefined && names.every((name) => name instanceof PDFName) && BLEND_MODES.has((names[0] as PDFName | undefined)?.decodeText() ?? ''));
      if (!alike) throw new ResourceDrawError('An ExtGState\'s /BM is neither a name nor an array of names that starts with a blend mode');
    }
  };

  const checkExtGState = (state: PDFDict) => {
    if (extGStates.has(state)) return;
    extGStates.add(state);
    // A dash pattern: the array `d` takes, written out, then the phase.
    // pdf.js hands the array to the canvas as it finds it, references and
    // all, and the canvas ignores a list with an entry that is no number of
    // 0 or more (a solid line); PDFium reads each such entry as 0, and
    // follows a reference (content-lexer.ts, `arrayOperandFault`).
    if (state.get(N('D')) !== undefined) {
      const dash = resolve(state.get(N('D')));
      const lengths = dash instanceof PDFArray && dash.size() === 2 ? dash.get(0) : undefined;
      const dashes = lengths instanceof PDFArray
        && lengths.asArray().every((length) => length instanceof PDFNumber && Number.isFinite(length.asNumber()) && length.asNumber() >= 0);
      if (!dashes || !((dash as PDFArray).get(1) instanceof PDFNumber)) {
        throw new ResourceDrawError('An ExtGState\'s /D is not an array of numbers of 0 or more and a phase');
      }
    }
    checkExtGStateValues(state);
    const raw = state.get(N('SMask'));
    if (raw === undefined) return;
    const mask = resolve(raw);
    if (mask === N('None')) return;
    if (!isPlainDict(mask)) throw new ResourceDrawError('An ExtGState /SMask is neither /None nor a dictionary');
    checkSoftMask(mask);
  };

  for (const { dict, stream } of everyDictionary(doc)) {
    // The numbers and number arrays of patterns, forms, shadings, functions
    // and Type3 fonts, which the two fall back from differently (geometry-check.ts).
    const geometry = geometryFault(doc, dict, stream);
    if (geometry) throw new ResourceDrawError(geometry);
    if (stream) {
      checkStreamFilters(doc, dict);
      const patternType = resolve(dict.get(N('PatternType')));
      if (patternType instanceof PDFNumber && patternType.asNumber() === 1) {
        const paintType = resolve(dict.get(N('PaintType')));
        const paint = paintType instanceof PDFNumber ? paintType.asNumber() : undefined;
        if (paint !== 1 && !(paint === 2 && !uncolouredCellSetsColour(doc, stream))) {
          throw new ResourceDrawError('A tiling pattern is neither coloured (/PaintType 1) nor an uncoloured one whose cell sets no colour');
        }
        // A cell may name only resources of the pattern's own: pdf.js fills
        // what those lack from the page, PDFium does not (pattern-resources.ts).
        const resources = tilingCellResourceFault(doc, stream, cellCategories);
        if (resources) throw new ResourceDrawError(resources);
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
  assertWholeNumbersInReach(doc);
  // Colour spaces, functions, shadings and transfer functions (colour-check.ts).
  assertColourResourcesDrawAlike(doc);
  assertOptionalContentAlike(doc);
}
