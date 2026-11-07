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
 *   - a tiling pattern (/PatternType 1) only with /PaintType 1 (coloured):
 *     pdf.js runs an uncoloured cell's own colour operators, PDFium paints
 *     the cell as a stencil in the pattern's colour;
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
 *     pdf.js without /OCProperties shows them.
 *
 * Every indirect object, and the dictionaries and arrays nested in it, is
 * visited, so resources of forms, patterns, Type3 fonts and soft masks are
 * checked as well as a page's. No stream is decoded.
 *
 * Worker-side: pdf-lib only. No prisma, env, crypto, audit or logger
 * imports, and no file reads.
 */

import {
  PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRef, PDFStream, PDFString, type PDFDocument, type PDFObject,
} from 'pdf-lib';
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
 * Throws `ResourceDrawError` unless every tiling pattern, XObject and soft
 * mask of `doc` is in a shape pdf.js draws as other viewers do (see the
 * module comment), XObject /OC included, and `SourcePolicyError('hidden_layers')`
 * when optional content would hide something with every group on
 * (`assertOptionalContentAlike`). Run on every canonical copy, when it is
 * written and when it is sealed.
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
        if (!(paintType instanceof PDFNumber && paintType.asNumber() === 1)) {
          throw new ResourceDrawError('A tiling pattern is not a coloured one (/PaintType 1)');
        }
      }
      const group = dict.get(N('Group'));
      if (group !== undefined && resolve(dict.get(SUBTYPE)) === FORM && !isPlainDict(resolve(group))) {
        throw new ResourceDrawError('A Form XObject\'s /Group is not a dictionary');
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
