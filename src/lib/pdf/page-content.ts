/**
 * A source page's content as pdf.js runs it, for canonicalization, and the
 * graphics-state check every canonical copy must pass (when it is made and
 * again when it is sealed).
 *
 * pdf.js reads a page's content differently from pdf-lib's `embedPages` in
 * two ways that change what is drawn:
 *
 *   - A `/Contents` array is joined with nothing between its streams
 *     (StreamsSequenceStream); pdf-lib puts a newline after each. A token
 *     split across two streams (`(clause) T` + `j`) is one operator to
 *     pdf.js and two to the copy.
 *   - `/Resources` is merged from the page and every ancestor `/Pages` node,
 *     category by category, the nearest winning (`Page.resources`,
 *     Dict.merge); pdf-lib takes the nearest dictionary only.
 *
 * `isolatePageContents` therefore gives each page, before the form is
 * flattened onto it, ONE Form XObject holding its content joined as pdf.js
 * joins it, with the resources pdf.js resolves it against, and makes the
 * page's own content just a `Do` of that form. Being its own stream also
 * keeps the content from running into what follows it in the page's
 * Form XObject (the flattened widgets): a string, array or inline image left
 * open at its end, or a token pdf.js stops at, ends with that stream as it
 * ended the original page.
 *
 * pdf.js keeps one graphics-state stack for the whole page, Form XObjects
 * included, so a `Q` without its own `q` pops whatever its caller saved:
 * the copy's wrappers and, in a sealed file, the isolation around the
 * stamps. It keeps the current path, and text held for a text clip, on the
 * canvas, so they too cross into what runs after a stream that leaves them
 * open. `assertGraphicsStateBalanced` refuses any content stream that does
 * either (content-lexer.ts); a page's own content is ended with an `n`
 * instead (END_PATH).
 *
 * The other checks that read content read it here too: how many operators
 * pdf.js would run in all (`assertContentRunBounded`), the colour
 * operators of every stream, followed from page to form in the colour
 * state each runs in (`assertColourOperandsAgree`), and, for
 * stream-data-check.ts, the list of content streams (`contentStreamsOf`).
 * They share one reading of each stream through `CopyContent`.
 *
 * Worker-side: pdf-lib, content-lexer.ts, decode-limits.ts, pdf-values.ts
 * and colour-check.ts (for the shape of a colour space). No prisma, env,
 * crypto, audit or logger imports, and no file reads.
 */

import {
  PDFArray, PDFContentStream, PDFDict, PDFName, PDFNull, PDFNumber, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream,
  drawObject, type PDFDocument, type PDFObject,
} from 'pdf-lib';
import { backgroundShownBySh, colourSpaceShape, patternBaseShape } from './colour-check';
import {
  colourOperandFault, contentFacts, graphicsStateBalance, readContent,
  type ContentFacts, type GraphicsStateBalance, type OperandSpace,
} from './content-lexer';
import { PdfDecodeLimitError, usesPredictor } from './decode-limits';
import { ResourceDrawError, decodedName, dictionaryOf, everyDictionary, wholeNumberPastPdfium } from './pdf-values';
import { PdfComplexityError, getPdfSealLimits } from './seal-limits';
import { inheritedPageValues } from './source-policy';

const CONTENTS = PDFName.of('Contents');
const RESOURCES = PDFName.of('Resources');
const SUBTYPE = PDFName.of('Subtype');
const EXT_G_STATE = PDFName.of('ExtGState');

/**
 * A content stream pdf.js would run so that it pops a graphics state saved
 * before it, or hands an open path or text clip to what runs after it.
 */
export class GraphicsStateError extends Error {
  readonly code = 'pdf_graphics_state';
  constructor(message: string) {
    super(message);
    this.name = 'GraphicsStateError';
  }
}

function decodedBytes(doc: PDFDocument, stream: PDFStream): Uint8Array {
  if (stream instanceof PDFContentStream) return stream.getUnencodedContents();
  if (!(stream instanceof PDFRawStream)) throw new Error('PDF content stream of an unknown kind');
  if (usesPredictor(doc, stream)) throw new Error('PDF content stream pdf-lib would decode otherwise than pdf.js');
  return decodePDFRawStream(stream).decode();
}

function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** The page's `/Contents` streams, or undefined when it has none. A member that is not a stream throws. */
function contentStreams(doc: PDFDocument, leaf: PDFDict): PDFStream[] | undefined {
  const contents = leaf.lookup(CONTENTS);
  if (contents === undefined || contents === PDFNull) return undefined;
  const members = contents instanceof PDFArray ? contents.asArray().map((item) => doc.context.lookup(item)) : [contents];
  return members.map((member) => {
    if (!(member instanceof PDFStream)) throw new Error('PDF page /Contents holds something other than a stream');
    return member;
  });
}

/**
 * The page's `/Contents` decoded and joined as pdf.js joins them: one
 * stream as it is, an array's streams back to back with no separator.
 * Undefined when the page has none. A member that is not a stream is
 * refused (throws), as `embedPages` refused it before.
 */
export function joinedPageContents(doc: PDFDocument, leaf: PDFDict): Uint8Array | undefined {
  const streams = contentStreams(doc, leaf);
  return streams && concat(streams.map((stream) => decodedBytes(doc, stream)));
}

const isPlainDict = (value: unknown): value is PDFDict => value instanceof PDFDict && !(value instanceof PDFStream);

/** Content pdf.js runs: a stream (a form, a pattern cell, a glyph, a soft mask's /G), or a page, whose /Contents it joins. */
export type ContentTarget = PDFStream | PDFDict;

/**
 * What one reading of a content stream found: `'none'` for a page with no
 * /Contents, `'undecodable'` for content pdf-lib cannot decode as pdf.js
 * would, `'unreadable'` for content pdf.js cannot be shown to read to its
 * end as other viewers do, else its facts (content-lexer.ts).
 */
export type ContentReading =
  | { kind: 'none' }
  | { kind: 'undecodable' }
  | { kind: 'unreadable' }
  | { kind: 'read'; facts: ContentFacts };

/**
 * The content of one document as its checks read it, shared between them.
 * `assertGraphicsStateBalanced`, `assertColourOperandsAgree` and the
 * inline-image rules of stream-data-check.ts each go over every content
 * stream, and decoding and lexing it is nearly all any of them costs. Given
 * one `CopyContent`, they decode and lex each stream once between them: the
 * first reading of a stream keeps its facts, and the later checks ask for
 * those. The bytes are kept only where a later check needs them again
 * (content with inline images, whose data is read from it), so no more is
 * held than those streams decode to.
 *
 * Whatever is decoded is counted against the decode budget of the scope
 * that asks for it: use one `CopyContent` inside one `withPdfDecodeBudget`,
 * and a document's content is decoded once under one budget, however many
 * checks read it.
 */
export class CopyContent {
  private readonly readings = new Map<ContentTarget, ContentReading>();
  private readonly kept = new Map<ContentTarget, Uint8Array>();

  constructor(readonly doc: PDFDocument) {}

  /**
   * `target`'s content decoded as pdf.js decodes it (a page's /Contents
   * joined as pdf.js joins them): undefined for a page with none,
   * `'undecodable'` when pdf-lib cannot decode it as pdf.js would. Decodes,
   * unless the bytes were kept.
   */
  bytesOf(target: ContentTarget): Uint8Array | 'undecodable' | undefined {
    const kept = this.kept.get(target);
    if (kept) return kept;
    try {
      return target instanceof PDFStream ? decodedBytes(this.doc, target) : joinedPageContents(this.doc, target);
    } catch (err) {
      if (err instanceof PdfDecodeLimitError) throw err;
      return 'undecodable';
    }
  }

  /** Record what a reading of `target` (its `bytes`) found, for the checks that come after. */
  note(target: ContentTarget, bytes: Uint8Array, facts: ContentFacts | undefined): void {
    this.readings.set(target, facts ? { kind: 'read', facts } : { kind: 'unreadable' });
    if (facts && facts.inlineImages.length > 0) this.kept.set(target, bytes);
  }

  /** Whether `target` has been read already. */
  has(target: ContentTarget): boolean {
    return this.readings.has(target);
  }

  /** What reading `target` finds; it is decoded and read now unless an earlier check did. */
  reading(target: ContentTarget): ContentReading {
    const known = this.readings.get(target);
    if (known) return known;
    const bytes = this.bytesOf(target);
    if (bytes === undefined || bytes === 'undecodable') {
      const reading: ContentReading = { kind: bytes === undefined ? 'none' : 'undecodable' };
      this.readings.set(target, reading);
      return reading;
    }
    this.note(target, bytes, contentFacts(bytes));
    return this.readings.get(target)!;
  }

  /** `target`'s facts, or undefined when it has no content or cannot be decoded or read. */
  factsOf(target: ContentTarget): ContentFacts | undefined {
    const reading = this.reading(target);
    return reading.kind === 'read' ? reading.facts : undefined;
  }
}

/**
 * The page's /Resources as pdf.js resolves them (`Page.resources`): the
 * nearest dictionary, plus, for each category it lacks, the nearest
 * ancestor's entry for that category. `key` names the dictionaries it was
 * made from, so pages that inherit the same ones share one; `alike` is the
 * same for pages whose dictionaries are written alike; `ref` is the nearest dictionary's own reference when it is used as it
 * is. Undefined when pdf.js sees none (no dictionary, or a nearest value
 * that is not one).
 */
function pdfJsResources(
  doc: PDFDocument,
  leaf: PDFDict,
  ids: ResourceIds,
): { key: string; alike: string; dict: PDFDict; ref?: PDFRef } | undefined {
  const raws = inheritedPageValues(leaf, RESOURCES);
  const values = raws.map((raw) => doc.context.lookup(raw));
  // A nearest `null` is pdf.js's `Dict.empty`: nothing is inherited past it.
  const nearest = values[0];
  if (!isPlainDict(nearest)) return undefined;
  const dicts = values.filter(isPlainDict);
  const merged = new Map<PDFName, PDFObject>();
  for (const dict of dicts) {
    for (const [key, value] of dict.entries()) if (!merged.has(key)) merged.set(key, value);
  }
  const widened = merged.size > nearest.entries().length;
  const used = widened ? dicts : [nearest];
  const key = used.map((dict) => ids.object(dict)).join(',');
  const alike = used.map((dict) => ids.text(dict)).join(',');
  if (!widened) return { key, alike, dict: nearest, ...(raws[0] instanceof PDFRef ? { ref: raws[0] } : {}) };
  const dict = doc.context.obj({});
  for (const [name, value] of merged) dict.set(name, value);
  return { key, alike, dict };
}

/**
 * Small ids for resource dictionaries: by the object, and by what it holds
 * as written (its direct entries, references as references). Each
 * dictionary is serialized once, so the cost is that of the file's own
 * resource dictionaries, however many pages share them.
 */
class ResourceIds {
  private readonly objects = new Map<PDFDict, number>();
  private readonly texts = new Map<PDFDict, number>();
  private readonly byText = new Map<string, number>();

  object(dict: PDFDict): number {
    let n = this.objects.get(dict);
    if (n === undefined) this.objects.set(dict, (n = this.objects.size));
    return n;
  }

  text(dict: PDFDict): number {
    let n = this.texts.get(dict);
    if (n === undefined) {
      const text = dict.toString();
      n = this.byText.get(text);
      if (n === undefined) this.byText.set(text, (n = this.byText.size));
      this.texts.set(dict, n);
    }
    return n;
  }
}

/**
 * The categories pdf-lib's page normalization required to be dictionaries
 * (it threw on any other value, which refused the upload); the resources a
 * page's content now runs against are still held to that.
 */
function assertNormalizableResources(doc: PDFDocument, resources: PDFDict): void {
  for (const name of ['Font', 'XObject', 'ExtGState']) {
    const value = doc.context.lookup(resources.get(PDFName.of(name)));
    if (value !== undefined && value !== PDFNull && !isPlainDict(value)) {
      throw new Error(`PDF page /Resources /${name} is not a dictionary`);
    }
  }
}

/** The page's /MediaBox, corners in order: the bound of its content form. */
function mediaBox(doc: PDFDocument, leaf: PDFDict): number[] {
  const box = doc.context.lookup(inheritedPageValues(leaf, PDFName.of('MediaBox'))[0]);
  const numbers = box instanceof PDFArray
    ? box.asArray().map((value) => doc.context.lookup(value)).map((value) => (value instanceof PDFNumber ? value.asNumber() : NaN))
    : [];
  // Load-time checks (assertDrawableSourcePage) guarantee a usable box, or
  // a nearest `null`, which pdf.js reads as Letter, as `pageBoxes` does.
  const [x1, y1, x2, y2] = numbers.length === 4 && numbers.every(Number.isFinite) ? (numbers as number[]) : [0, 0, 612, 792];
  return [Math.min(x1!, x2!), Math.min(y1!, y2!), Math.max(x1!, x2!), Math.max(y1!, y2!)];
}

/**
 * Ends the path a page's content leaves open, written after that content in
 * its form (`isolatePageContents`). pdf.js keeps the current path on its
 * canvas across the end of a form, so an unpainted clockwise rectangle at
 * the end of a page would join the `<Rect> re W n` that a widget flattened
 * after it is clipped with, and cancel it in pdf.js alone. Content that
 * ends inside a string or an inline image reads the `n` as part of it; a
 * path it left open is then still refused by `assertGraphicsStateBalanced`.
 */
const END_PATH = new TextEncoder().encode('\nn');

/**
 * Give every page that has content one Form XObject holding that content as
 * pdf.js runs it (see the module comment), and make the page draw just that
 * form: its /Resources become `<< /XObject << /C form >> >>` and its
 * /Contents `/C Do`. The form's /BBox is the page's /MediaBox (`embedPages`
 * clips the page to its visible box anyway) and its /Matrix the identity,
 * so it draws exactly what the page drew, followed by an `n` (END_PATH) so
 * no path it leaves open reaches what follows. Resources several pages run
 * against are written once, by reference, as `embedPages` shared them, and
 * so is the form of pages that run the same streams against the same
 * resources in the same box: a /Contents many pages share is decoded and
 * written once, not once per page.
 *
 * A page with no content gets an empty /Resources of its own. pdf-lib's
 * page normalization (when a flattened widget is drawn on the page) would
 * otherwise adopt, and add the widget's XObject to, the nearest ancestor's
 * dictionary, which another page's content form may run against by
 * reference: that content could then draw the widget, where pdf.js finds
 * no such name.
 *
 * Call before flattening the form, whose operators then follow the `Do`.
 * Returns the encoded bytes of the content forms written. A stream that
 * pages share only as one member of their /Contents arrays is written into
 * each page's form: pdf.js joins the members with nothing between them, so
 * the page's content is one token stream that cannot be cut at a member.
 *
 * Throws when a page's content cannot be decoded as pdf.js decodes it, or
 * its resources hold a /Font, /XObject or /ExtGState that is not a
 * dictionary; the caller refuses the upload.
 */
export function isolatePageContents(doc: PDFDocument, leaves: readonly PDFDict[]): number {
  const ids = new ResourceIds();
  const streamIds = new Map<PDFStream, number>();
  const pages = leaves.flatMap((leaf) => {
    const streams = contentStreams(doc, leaf);
    if (streams === undefined) {
      leaf.set(RESOURCES, doc.context.obj({}));
      return [];
    }
    const resources = pdfJsResources(doc, leaf, ids);
    if (resources) assertNormalizableResources(doc, resources.dict);
    const box = mediaBox(doc, leaf);
    const contents = streams.map((stream) => {
      let n = streamIds.get(stream);
      if (n === undefined) streamIds.set(stream, (n = streamIds.size));
      return n;
    });
    // Resources are compared as written, so pages that each hold an equal
    // dictionary of their own still share the form.
    return [{ leaf, resources, box, form: `${contents.join(' ')}|${resources?.alike ?? ''}|${box.join(' ')}` }];
  });
  const uses = new Map<string, number>();
  for (const { resources } of pages) if (resources) uses.set(resources.key, (uses.get(resources.key) ?? 0) + 1);
  const shared = new Map<string, PDFRef>();
  const forms = new Map<string, PDFRef>();
  let formBytes = 0;
  for (const { leaf, resources, box, form: formKey } of pages) {
    let form = forms.get(formKey);
    if (!form) {
      let value: PDFObject = doc.context.obj({});
      if (resources?.ref) {
        value = resources.ref;
      } else if (resources && (uses.get(resources.key) ?? 0) < 2) {
        value = resources.dict;
      } else if (resources) {
        let ref = shared.get(resources.key);
        if (!ref) shared.set(resources.key, (ref = doc.context.register(resources.dict)));
        value = ref;
      }
      const stream = doc.context.flateStream(concat([joinedPageContents(doc, leaf)!, END_PATH]), {
        Subtype: 'Form',
        BBox: box,
        Resources: value,
      });
      formBytes += stream.getContentsSize();
      form = doc.context.register(stream);
      forms.set(formKey, form);
    }
    leaf.set(RESOURCES, doc.context.obj({ XObject: { C: form } }));
    leaf.set(CONTENTS, doc.context.register(PDFContentStream.of(doc.context.obj({}), [drawObject('C')], false)));
  }
  return formBytes;
}

/**
 * Every Type3 glyph procedure and every soft mask's /G: a bounded walk over
 * each object and the dictionaries and arrays nested in it, so one in a
 * form's, a glyph's or another soft mask's resources is found as well as
 * one in a page's. A /G is taken from any dictionary whose /SMask is a
 * dictionary (pdf.js reads an ExtGState's that way, `setGState`, and an
 * image's /SMask is a stream), whatever the dictionary's /Type: checking a
 * stream pdf.js never runs can only refuse more. Glyphs likewise come from
 * any dictionary's /CharProcs, whatever its /Subtype: pdf.js takes a Type0
 * font's type from its first descendant but reads /CharProcs (and
 * /Resources) from the Type0 dictionary itself.
 *
 * Also returns the /Resources of every font with /CharProcs, which pdf.js
 * runs those glyphs against, the glyphs of a font with none, which
 * pdf.js runs against the resources of the content that shows them, and
 * every /ExtGState resource dictionary of the file.
 *
 * Throws `GraphicsStateError` for a Type0 font with a Type3 descendant,
 * which ISO 32000 does not allow: pdf.js runs glyph procedures for it that
 * other viewers do not.
 */
function glyphAndSoftMaskStreams(doc: PDFDocument): {
  glyphs: PDFStream[];
  softMasks: PDFStream[];
  glyphResources: PDFDict[];
  glyphsWithoutResources: PDFStream[];
  extGStates: PDFDict[];
} {
  const maxObjects = getPdfSealLimits().maxSealObjects;
  const glyphs: PDFStream[] = [];
  const softMasks: PDFStream[] = [];
  const glyphResources: PDFDict[] = [];
  const glyphsWithoutResources: PDFStream[] = [];
  const extGStates: PDFDict[] = [];
  const seen = new Set<PDFObject>();
  const pending: PDFObject[] = doc.context.enumerateIndirectObjects().map(([, object]) => object);
  let visits = 0;
  while (pending.length) {
    const object = pending.pop()!;
    const dict = object instanceof PDFStream ? object.dict : object instanceof PDFDict ? object : undefined;
    if (!dict && !(object instanceof PDFArray)) continue;
    if (seen.has(object)) continue;
    seen.add(object);
    if (++visits > maxObjects) throw new PdfComplexityError('seal_objects', `PDF pages reach more than ${maxObjects} objects`);
    const children = dict ? dict.values() : (object as PDFArray).asArray();
    const procs = dict?.lookup(PDFName.of('CharProcs'));
    if (isPlainDict(procs)) {
      const resources = dict!.lookup(RESOURCES);
      if (isPlainDict(resources)) glyphResources.push(resources);
      for (const value of procs.values()) {
        const glyph = doc.context.lookup(value);
        if (!(glyph instanceof PDFStream)) continue;
        glyphs.push(glyph);
        if (!isPlainDict(resources)) glyphsWithoutResources.push(glyph);
      }
    }
    if (dict && dict.lookup(SUBTYPE) === PDFName.of('Type0')) {
      const descendants = dict.lookup(PDFName.of('DescendantFonts'));
      const fonts = descendants instanceof PDFArray ? descendants.asArray().map((ref) => doc.context.lookup(ref)) : [descendants];
      for (const font of fonts) {
        if (font instanceof PDFDict && font.lookup(SUBTYPE) === PDFName.of('Type3')) {
          throw new GraphicsStateError('A Type0 font has a Type3 descendant');
        }
      }
    }
    const softMask = dict?.lookup(PDFName.of('SMask'));
    if (isPlainDict(softMask)) {
      const group = softMask.lookup(PDFName.of('G'));
      if (group instanceof PDFStream) softMasks.push(group);
    }
    const states = dict?.lookup(EXT_G_STATE);
    if (isPlainDict(states)) extGStates.push(states);
    for (const child of children) if (child instanceof PDFDict || child instanceof PDFArray) pending.push(child);
  }
  return { glyphs, softMasks, glyphResources, glyphsWithoutResources, extGStates };
}

/** What `assertGraphicsStateBalanced` says a stream does, after "A <kind of stream>". */
const GRAPHICS_STATE_FAULTS: Record<Exclude<GraphicsStateBalance, 'balanced'>, string> = {
  restores_below_start: 'restores a graphics state it did not save',
  unreadable: 'cannot be read to its end',
  path_left_open: 'leaves a path neither painted nor ended, at its end or before another operator',
  path_in_text_object: 'builds a path inside a text object',
  text_left_open: 'ends inside a text object',
  clip_without_path: 'marks a clip with no path open',
  xobject_in_text_object: 'runs a Do inside a text object',
  text_end_without_begin: 'runs ET with no BT before it',
  text_object_in_glyph: 'runs BT or ET',
  glyph_metrics_misplaced: 'runs d0 or d1 other than as a Type3 glyph\'s first operator',
  glyph_marks_outside_box: 'may mark outside the box its d1 declares',
};

/** The /G of the soft mask the ExtGState `state` carries, if it carries one. */
function softMaskGroup(doc: PDFDocument, state: PDFObject | undefined): PDFStream | undefined {
  const dict = doc.context.lookup(state);
  const mask = isPlainDict(dict) ? dict.lookup(PDFName.of('SMask')) : undefined;
  const group = isPlainDict(mask) ? mask.lookup(PDFName.of('G')) : undefined;
  return group instanceof PDFStream ? group : undefined;
}

/**
 * Every stream pdf.js can run in line from content run against `resources`,
 * or from the soft-mask /G streams `masks`: the Form XObjects listed in an
 * /XObject (`Do`), the /G of every soft mask an /ExtGState listed there
 * carries (`gs`: pdf.js runs /G where the state is set), and in turn what
 * the /Resources of each of those reach. A form or /G without /Resources
 * runs against its caller's, which are already followed; for a /G in
 * `masks`, whose caller's are not known here, see the caller.
 */
function streamsRunInLine(
  doc: PDFDocument, resources: readonly PDFDict[], masks: Iterable<PDFStream> = [],
): Map<PDFStream, 'form' | 'mask'> {
  const streams = new Map<PDFStream, 'form' | 'mask'>();
  const seen = new Set<PDFDict>();
  const pending = [...resources];
  const add = (stream: PDFStream, kind: 'form' | 'mask') => {
    if (streams.has(stream)) return;
    streams.set(stream, kind);
    const own = stream.dict.lookup(RESOURCES);
    if (isPlainDict(own)) pending.push(own);
  };
  for (const mask of masks) add(mask, 'mask');
  while (pending.length) {
    const dict = pending.pop()!;
    if (seen.has(dict)) continue;
    seen.add(dict);
    const xobjects = dict.lookup(PDFName.of('XObject'));
    for (const value of isPlainDict(xobjects) ? xobjects.values() : []) {
      const form = doc.context.lookup(value);
      if (form instanceof PDFStream && form.dict.lookup(SUBTYPE) === PDFName.of('Form')) add(form, 'form');
    }
    const states = dict.lookup(EXT_G_STATE);
    for (const value of isPlainDict(states) ? states.values() : []) {
      const group = softMaskGroup(doc, value);
      if (group) add(group, 'mask');
    }
  }
  return streams;
}

/**
 * The /ExtGState dictionary a page's content looks a `gs` name up in, as
 * pdf.js merges /Resources from the page tree: that of the nearest
 * dictionary that has the category. Undefined when there is none.
 */
function pageExtGStates(doc: PDFDocument, leaf: PDFDict): PDFDict | undefined {
  const dicts = inheritedPageValues(leaf, RESOURCES).map((raw) => doc.context.lookup(raw));
  if (!isPlainDict(dicts[0])) return undefined;
  for (const dict of dicts) {
    if (!isPlainDict(dict) || !dict.has(EXT_G_STATE)) continue;
    const states = dict.lookup(EXT_G_STATE);
    return isPlainDict(states) ? states : undefined;
  }
  return undefined;
}

/** Operators that run another stream in line: a form, or a soft mask's /G. */
const RUNS_ANOTHER_STREAM = ['Do', 'gs'] as const;

/** A stream with /PatternType 1: a tiling pattern, whose content is its cell. */
function isTilingPattern(stream: PDFStream): boolean {
  const type = stream.dict.lookup(PDFName.of('PatternType'));
  return type instanceof PDFNumber && type.asNumber() === 1;
}

/**
 * Throws `GraphicsStateError` unless every content stream pdf.js could run
 * for `doc`'s pages keeps its `Q`s to its own `q`s, reads to its end, and
 * ends with no path or text object open, nor runs anything but path
 * construction or `W`/`W*` with a path open, nor builds a path inside a
 * text object, nor does anything else pdf.js clips otherwise than other
 * viewers (content-lexer.ts: a clip with no path, a `Do` inside a text
 * object, `d0`/`d1` other than first in a glyph, a `d1` glyph marking
 * outside its box, ...). Checked: each page's `/Contents` joined as
 * pdf.js joins them, every stream whose /Subtype is /Form (pdf.js runs no
 * other XObject as content), every Type3 glyph procedure (as a glyph, even
 * when it is also another kind of stream), every soft mask's
 * /G, which pdf.js runs as a form (`handleSMask`) whatever its /Subtype, in
 * line with the content that set the ExtGState, and every tiling pattern's
 * cell (/PatternType 1). pdf.js draws a cell with a CanvasGraphics of its
 * own (`TilingPattern.createPatternCanvas`), so the cell cannot pop the
 * page's stack or hand it a path, but it runs the cell's operators as it
 * runs a page's, handling a path at `ET`, `cm` and the rest as it does on a
 * page.
 *
 * A soft mask's /G is run in line too, where the `gs` that sets its
 * ExtGState runs, on the caller's canvas state. Set between a `BT` and its
 * `ET` (or after text shown outside a text object), a /G that runs `BT` or
 * `ET` itself applies, and uses up, the clip held for the caller's text
 * (text shown in a clipping mode), which the caller's own `ET` then no
 * longer applies; PDFium draws /G apart and clips at the caller's `ET`. So
 * each `gs` run while text is open is followed: the name is looked up where
 * the stream looks (a page's merged /Resources, a form's or /G's own; in
 * every /ExtGState dictionary of the file for a stream that runs against
 * its caller's, or a pattern cell whose own lack the category), and the /G
 * of a soft mask found there, with every form and soft mask its /Resources
 * reach, may run no `BT` or `ET`, as for what a Type3 glyph runs. Such a /G
 * without /Resources of its own may run no `Do` or `gs`, which would name
 * things in resources that cannot be followed here. A soft mask whose /G
 * holds text but is set outside any text object, as producers write masked
 * and gradient-filled text, is left alone: no clip is held then.
 *
 * Left out, as nothing they run reaches a canvas:
 *
 *   - annotation appearances: a canonical or sealed page has no
 *     annotations (canonicalization flattens or refuses them, and sealing
 *     refuses a page with any, seal-render.ts); a flattened appearance is a
 *     Form XObject, checked above.
 *
 * A stream pdf-lib cannot decode as pdf.js would is refused too, since it
 * cannot be shown balanced. Decodes every such stream: bound it with
 * `withPdfDecodeBudget`. What each stream holds besides its balance is left
 * in `content` for the checks that read the same streams after this one.
 */
export function assertGraphicsStateBalanced(doc: PDFDocument, content: CopyContent = new CopyContent(doc)): void {
  // Checks `stream` as content of the kind `what`, and gives its facts
  // (undefined for a page with no content). The first reading of a stream
  // gathers them with its balance; a stream read again for another kind
  // (a form that is also a glyph) is read for its balance alone.
  const check = (stream: ContentTarget, what: string, options: { glyph?: boolean; runByGlyph?: boolean } = {}) => {
    const bytes = content.bytesOf(stream);
    if (bytes === undefined) return undefined;
    if (bytes === 'undecodable') throw new GraphicsStateError(`A ${what} cannot be decoded as pdf.js decodes it`);
    let balance: GraphicsStateBalance;
    if (content.has(stream)) {
      balance = graphicsStateBalance(bytes, options);
    } else {
      const read = readContent(bytes, options);
      balance = read.balance;
      // A stream with a fault is refused below, whatever its facts.
      if (read.facts) content.note(stream, bytes, read.facts);
    }
    if (balance !== 'balanced') throw new GraphicsStateError(`A ${what} ${GRAPHICS_STATE_FAULTS[balance]}`);
    return content.factsOf(stream);
  };
  // The ExtGStates each stream sets while text is open, with the dictionary
  // their names are looked up in: 'any' for a stream whose resources are
  // its caller's, which are not known here.
  const setInText: Array<{ names: Set<string>; states: PDFDict | 'any' | undefined }> = [];
  const note = (facts: ContentFacts | undefined, states: PDFDict | 'any' | undefined, always = false) => {
    const names = facts && (always ? facts.statesSet : facts.statesSetInText);
    if (names && names.size > 0) setInText.push({ names, states });
  };
  const statesOf = (stream: PDFStream): PDFDict | 'any' | undefined => {
    const own = stream.dict.lookup(RESOURCES);
    if (!isPlainDict(own)) return 'any';
    const states = own.lookup(EXT_G_STATE);
    if (isPlainDict(states)) return states;
    // pdf.js fills a category a pattern's own /Resources lack from its caller's.
    return isTilingPattern(stream) ? 'any' : undefined;
  };
  for (const page of doc.getPages()) note(check(page.node, 'page content stream'), pageExtGStates(doc, page.node));
  const scanned = new Set<PDFStream>();
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFStream)) continue;
    if (object.dict.lookup(SUBTYPE) === PDFName.of('Form')) {
      scanned.add(object);
      note(check(object, 'Form XObject'), statesOf(object));
    } else if (isTilingPattern(object)) {
      scanned.add(object);
      note(check(object, 'tiling pattern'), statesOf(object));
    }
  }
  const { glyphs, softMasks, glyphResources, glyphsWithoutResources, extGStates } = glyphAndSoftMaskStreams(doc);
  for (const stream of softMasks) {
    if (scanned.has(stream)) continue;
    scanned.add(stream);
    note(check(stream, 'soft mask'), statesOf(stream));
  }
  // A glyph is checked as a glyph even when it is also checked as another
  // kind of stream: a glyph has rules of its own (`d1` first, no `BT`/`ET`).
  for (const stream of new Set(glyphs)) check(stream, 'Type3 glyph', { glyph: true });
  // pdf.js runs a glyph, any form the glyph runs and the /G of any soft
  // mask either sets inside the caller's text object: a `BT` or `ET` there
  // would apply the clip held for the caller's text. They are checked for
  // that on top of the check above.
  for (const [stream, kind] of streamsRunInLine(doc, glyphResources)) {
    check(stream, kind === 'form' ? 'Form XObject a Type3 glyph can run' : 'soft mask a Type3 glyph can set', { runByGlyph: true });
  }
  // A font without /Resources runs its glyphs against the resources of
  // whatever content shows them, whose forms cannot all be followed here;
  // an ExtGState such a glyph sets is looked up by its name anywhere.
  for (const glyph of new Set(glyphsWithoutResources)) {
    const facts = content.factsOf(glyph);
    if (facts?.operators.has('Do')) throw new GraphicsStateError('A Type3 glyph runs Do but its font has no /Resources of its own');
    note(facts, 'any', true);
  }
  // The soft masks set while text is open (see above), by the names as
  // pdf.js reads them.
  const masks = new Set<PDFStream>();
  for (const { names, states } of setInText) {
    for (const dict of states === 'any' ? extGStates : states ? [states] : []) {
      for (const [key, value] of dict.entries()) {
        const group = names.has(key.decodeText()) ? softMaskGroup(doc, value) : undefined;
        if (group) masks.add(group);
      }
    }
  }
  for (const mask of masks) {
    if (isPlainDict(mask.dict.lookup(RESOURCES))) continue;
    const operators = content.factsOf(mask)?.operators;
    if (operators && RUNS_ANOTHER_STREAM.some((operator) => operators.has(operator))) {
      throw new GraphicsStateError('A soft mask set inside a text object runs Do or gs but has no /Resources of its own');
    }
  }
  for (const [stream, kind] of streamsRunInLine(doc, [], masks)) {
    const what = kind === 'form' ? 'Form XObject a soft mask set inside a text object can run' : 'soft mask set inside a text object';
    check(stream, what, { runByGlyph: true });
  }
}

/** A content stream pdf.js could run for a page, with the resources its own dictionary gives it. */
export interface RunContentStream {
  target: ContentTarget;
  /** The stream's own /Resources (a page's, a form's, a pattern's), when it has a dictionary of them. */
  resources?: PDFDict;
}

/**
 * Every content stream `assertGraphicsStateBalanced` checks: each page
 * (whose /Contents pdf.js joins), every Form XObject, tiling-pattern cell,
 * soft mask's /G and Type3 glyph procedure, each once. For checks of what
 * content holds beyond its operators (inline images: stream-data-check.ts),
 * which read each through a `CopyContent`.
 */
export function* contentStreamsOf(doc: PDFDocument): Generator<RunContentStream> {
  const withResources = (target: ContentTarget, dict: PDFDict): RunContentStream => {
    const resources = dict.lookup(RESOURCES);
    return isPlainDict(resources) ? { target, resources } : { target };
  };
  for (const page of doc.getPages()) yield withResources(page.node, page.node);
  const { glyphs, softMasks } = glyphAndSoftMaskStreams(doc);
  const streams = new Set<PDFStream>([...softMasks, ...glyphs]);
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (object instanceof PDFStream && (object.dict.lookup(SUBTYPE) === PDFName.of('Form') || isTilingPattern(object))) streams.add(object);
  }
  for (const stream of streams) yield withResources(stream, stream.dict);
}

/**
 * Throws `ResourceDrawError` when content paints, with `sh`, a shading
 * whose /Background pdf.js would show and PDFium would not
 * (colour-check.ts, `backgroundShownBySh`). Which shading a name stands for
 * depends on the resources a stream runs against, a caller's for a form
 * with none of its own; so a name any content stream gives `sh` is looked
 * up in every /Shading dictionary of the file, which can only refuse more.
 * A shading with a /Background that only patterns paint, or that no `sh`
 * names (Ghostscript lists a pattern's shading among the page's /Shading
 * resources and never paints it from there), is not this rule's.
 */
export function assertShadingBackgroundsAgree(doc: PDFDocument, content: CopyContent = new CopyContent(doc)): void {
  const painted = new Set<string>();
  for (const { target } of contentStreamsOf(doc)) {
    for (const name of content.factsOf(target)?.shadingsPainted ?? []) painted.add(name);
  }
  if (painted.size === 0) return;
  for (const { dict } of everyDictionary(doc)) {
    const named = dictionaryOf(dict.lookup(PDFName.of('Shading')));
    for (const [key, value] of named ? named.entries() : []) {
      const shading = painted.has(key.decodeText()) ? dictionaryOf(doc.context.lookup(value)) : undefined;
      if (shading && backgroundShownBySh(doc, shading)) {
        throw new ResourceDrawError('Content paints with sh a shading whose /Background viewers paint differently');
      }
    }
  }
}

/**
 * Throws `ResourceDrawError` when content paints, with `sh` and through a
 * matrix that leaves an area, an axial or radial shading whose /Coords
 * hold a whole number past what PDFium reads (`wholeNumberPastPdfium`):
 * PDFium reads such a number as 0 and pdf.js as written, so the two place
 * the shading's axis or circles apart and paint different colours. The
 * dictionary rules leave those /Coords to this one (resource-check.ts,
 * `assertWholeNumbersInReach`), because WeasyPrint writes them for a radial
 * gradient of no height, which it paints through `1 0 0 0. 0 0 cm`:
 * through a matrix of no area neither viewer paints anything, wherever
 * each takes the circles to be. As for a /Background
 * (`assertShadingBackgroundsAgree`), a name any content stream gives `sh`
 * is looked up in every /Shading dictionary of the file, which can only
 * refuse more.
 */
export function assertShadingCoordsInReach(doc: PDFDocument, content: CopyContent = new CopyContent(doc)): void {
  const painted = new Set<string>();
  for (const { target } of contentStreamsOf(doc)) {
    for (const name of content.factsOf(target)?.shadingsPaintedThroughArea ?? []) painted.add(name);
  }
  if (painted.size === 0) return;
  for (const { dict } of everyDictionary(doc)) {
    const named = dictionaryOf(dict.lookup(PDFName.of('Shading')));
    for (const [key, value] of named ? named.entries() : []) {
      const shading = painted.has(key.decodeText()) ? dictionaryOf(doc.context.lookup(value)) : undefined;
      const coords = shading?.lookup(PDFName.of('Coords'));
      if (coords instanceof PDFArray && coords.asArray().some((entry) => entry instanceof PDFNumber && wholeNumberPastPdfium(entry.asNumber()))) {
        throw new ResourceDrawError('Content paints with sh a shading whose /Coords hold a whole number past what PDFium reads');
      }
    }
  }
}

/**
 * The most operators pdf.js may run for the pages of one copy, the forms
 * each runs counted every time it runs them. pdf.js keeps one list of a
 * page's operators with every form written out in line: about three
 * million a second to build, and no list at all past some hundred million,
 * where its evaluator throws out of reach and the page's operator list
 * never settles. Real pages run thousands; a set of dense drawings some
 * millions.
 */
export const MAX_RUN_OPERATORS = 32_000_000;

/**
 * The pages of a copy run more operators than pdf.js can list
 * (`assertContentRunBounded`). A complexity error, so an upload is refused
 * as too complex; but not one of the configured ceilings: the bound is
 * pdf.js's, no setting moves it, and a stored copy past it can never be
 * drawn for a signer, so where a stored copy is checked it is answered as
 * a fault of the copy (copy-checks.ts), not thrown as a limit to retry or
 * raise.
 */
export class ContentRunError extends PdfComplexityError {
  constructor() {
    super('seal_objects', `PDF pages run more than ${MAX_RUN_OPERATORS} operators`);
    this.name = 'ContentRunError';
  }
}

/**
 * Throws `ContentRunError` when pdf.js would run more than
 * MAX_RUN_OPERATORS operators for `doc`'s pages: each page's own, and for
 * every `Do` those of the form it names, for every `gs` those of the soft
 * mask's /G its ExtGState carries, and once for each pattern a stream sets
 * those of its cell, all followed in turn against the resources each is
 * run against. A few kilobytes can ask for any number: a form of a million
 * `q Q` pairs, which deflate to nothing, drawn 64 times is 128 million
 * operators, on which pdf.js spent half a minute and then stopped
 * answering, so the copy check ended only at the job's time limit. Such a
 * copy is now refused as too complex before pdf.js is given it.
 *
 * Reads every stream it follows (through `content`, so once between the
 * checks): bound it with `withPdfDecodeBudget`. A stream that cannot be
 * read counts for nothing here; `assertGraphicsStateBalanced` refuses it.
 */
export function assertContentRunBounded(doc: PDFDocument, content: CopyContent = new CopyContent(doc)): void {
  const tooMany = (): never => {
    throw new ContentRunError();
  };
  const ids = new Map<unknown, number>();
  const id = (value: unknown): number => {
    let n = ids.get(value);
    if (n === undefined) ids.set(value, (n = ids.size));
    return n;
  };
  const costs = new Map<string, number>();
  const running = new Set<string>();
  const cost = (target: ContentTarget, resources: PDFDict | undefined, depth: number): number => {
    const key = `${id(target)}|${id(resources)}`;
    const known = costs.get(key);
    if (known !== undefined) return known;
    // A stream that runs itself: pdf.js follows it no further than this either.
    if (running.has(key) || depth > MAX_COLOUR_DEPTH) return 0;
    const facts = content.factsOf(target);
    if (!facts) return 0;
    running.add(key);
    // `name` is the lexer's, decoded once: looked up as that (`decodedName`).
    const entry = (category: string, name: string): PDFObject | undefined => {
      const dict = resources?.lookup(PDFName.of(category));
      return isPlainDict(dict) ? doc.context.lookup(dict.get(decodedName(name))) : undefined;
    };
    const own = (stream: PDFStream): PDFDict | undefined => {
      const value = stream.dict.lookup(RESOURCES);
      return isPlainDict(value) ? value : resources;
    };
    let total = facts.operatorCount;
    for (const [run, times] of facts.runs) {
      // The operator, a space, the name: cut at the first space only, for the name may hold others.
      const cut = run.indexOf(' ');
      const operator = run.slice(0, cut);
      const name = run.slice(cut + 1);
      let stream: PDFObject | undefined;
      if (operator === 'Do') {
        stream = entry('XObject', name);
        if (!(stream instanceof PDFStream) || stream.dict.lookup(SUBTYPE) !== PDFName.of('Form')) stream = undefined;
      } else if (operator === 'gs') {
        stream = softMaskGroup(doc, entry('ExtGState', name));
      } else {
        stream = entry('Pattern', name);
        if (!(stream instanceof PDFStream) || !isTilingPattern(stream)) stream = undefined;
      }
      if (stream instanceof PDFStream) total += times * cost(stream, own(stream), depth + 1);
      if (total > MAX_RUN_OPERATORS) tooMany();
    }
    running.delete(key);
    costs.set(key, total);
    return total;
  };
  let all = 0;
  for (const page of doc.getPages()) {
    const resources = page.node.lookup(RESOURCES);
    all += cost(page.node, isPlainDict(resources) ? resources : undefined, 0);
    if (all > MAX_RUN_OPERATORS) tooMany();
  }
}

/** The colour space both viewers start a page, a pattern cell and a glyph in. */
const INITIAL_SPACE: OperandSpace = { components: 1, tint: false, gray: true };
/**
 * The same where a colour given too many operands is no difference between
 * the viewers (content-lexer.ts, `OperandSpace`): for a Type3 glyph, of
 * whose operands both take the first, and for the group of an /Alpha soft
 * mask as PDFium starts it, whose colours no viewer uses.
 */
const SURPLUS_INITIAL_SPACE: OperandSpace = { components: 1, tint: false, startSurplus: true, gray: true };
/** Forms nested past this many `Do`s are not followed (`assertSealCost` refuses a copy long before). */
const MAX_COLOUR_DEPTH = 256;

/**
 * Throws `ResourceDrawError` when a content stream of `doc` sets a colour
 * space, or gives a colour operands, that pdf.js and PDFium read
 * differently (content-lexer.ts, `colourOperandFault`): `cs` naming a space
 * its resources do not hold as one both build, `sc` or `scn` with another
 * number of operands than the current space has components, a tint outside
 * 0 to 1, a /Lab colour the two paint more than a shade apart, `cs` given
 * a whole number anywhere but in /DeviceGray.
 *
 * The current colour space is part of the graphics state, and a form runs
 * in its caller's: `/DeviceRGB cs /F Do` followed, in the form, by `1 sc`
 * is the same mismatch as in one stream. So each stream is followed from
 * where it is run: a page's content from the initial space (/DeviceGray),
 * then every form it runs with `Do`, in the spaces current at that `Do`,
 * against its own /Resources or, when it has none, its caller's. A soft
 * mask's /G is followed from each `gs` that sets it, both in the spaces
 * current there (pdf.js) and in the initial ones (PDFium). An /Alpha mask
 * takes only the shape and opacity of what its group paints, never a
 * colour, so there the initial space may be given the operands of a wider
 * one: Ghostscript writes such a group's colours with no `cs` of their own
 * (`0 0 0 scn`) when the page's ICC space is current at the `gs`, which
 * fits the space pdf.js starts the group in and not PDFium's /DeviceGray,
 * and paints the same mask in both. A /Luminosity mask, whose colours are
 * the mask, is held to both spaces as they are. Tiling pattern cells and
 * Type3 glyphs start from the initial space in both viewers, and are
 * followed against their own /Resources. A glyph may give that space the
 * operands of a wider one, as Ghostscript writes a coloured glyph under an
 * ICC page space: both take the first. A glyph whose font has none
 * may name no colour space: each viewer runs it against the resources of
 * whatever content first showed the font, which this check cannot follow
 * and which need not hold the space the other viewer finds there
 * (`/CS0 cs 1 sc`, with /CS0 an RGB space of the page's, is red in pdf.js
 * and black in PDFium). The same holds for any stream that names a space
 * with no resources to look it up in.
 *
 * A stream is read once however often it is run (and not at all when an
 * earlier check left its facts in `content`), and followed once for each
 * pair of colour spaces it is run in. Decodes every stream it reads: bound
 * it with `withPdfDecodeBudget`. A stream that cannot be decoded or read to
 * its end is skipped: `assertGraphicsStateBalanced` refuses it.
 */
export function assertColourOperandsAgree(doc: PDFDocument, content: CopyContent = new CopyContent(doc)): void {
  const maxObjects = getPdfSealLimits().maxSealObjects;
  const ids = new Map<unknown, number>();
  const id = (value: unknown): number => {
    let n = ids.get(value);
    if (n === undefined) ids.set(value, (n = ids.size));
    return n;
  };
  const spaceKey = (space: OperandSpace) =>
    (typeof space === 'string' ? space
      : `${space.components}${space.tint ? 't' : ''}${space.gray ? 'd' : ''}${space.startSurplus ? 'g' : ''}${space.underPattern ? 'p' : ''}${space.high ?? ''}${space.bounds ? `b${space.bounds.join(',')}` : ''}${space.lab ? `l${space.lab.join(',')}` : ''}`);
  const followed = new Set<string>();
  let visits = 0;

  const follow = (
    target: PDFStream | PDFDict, resources: PDFDict | undefined, fill: OperandSpace, stroke: OperandSpace, what: string, depth: number,
  ): void => {
    const key = `${id(target)}|${id(resources)}|${spaceKey(fill)}|${spaceKey(stroke)}`;
    // Also ends a form that runs itself.
    if (followed.has(key) || depth > MAX_COLOUR_DEPTH) return;
    followed.add(key);
    if (++visits > maxObjects) throw new PdfComplexityError('seal_objects', `PDF pages run forms in more than ${maxObjects} colour states`);
    const program = content.factsOf(target)?.colour;
    if (!program) return;
    // `name` is the lexer's, decoded once: looked up as that (`decodedName`).
    const entry = (category: string, name: string): PDFObject | undefined => {
      const dict = resources?.lookup(PDFName.of(category));
      return isPlainDict(dict) ? doc.context.lookup(dict.get(decodedName(name))) : undefined;
    };
    const own = (form: PDFStream): PDFDict | undefined => {
      const value = form.dict.lookup(RESOURCES);
      return value === undefined ? resources : isPlainDict(value) ? value : undefined;
    };
    const fault = colourOperandFault(program, {
      fill,
      stroke,
      space: (name) => {
        // No resources of its own to hold it: see the comment above.
        if (!resources) return undefined;
        const spaces = resources.lookup(PDFName.of('ColorSpace'));
        if (!isPlainDict(spaces)) return undefined;
        const shape = colourSpaceShape(doc, spaces.get(decodedName(name)));
        // A /Pattern space over another: an uncoloured pattern's colour is one of the space under it.
        const under = shape === 'pattern' ? patternBaseShape(doc, spaces.get(decodedName(name))) : undefined;
        return under ? { ...under, underPattern: true } : shape;
      },
      // Where PDFium looks a space up for this stream: its /ColorSpace
      // resources, and for want of any the page's, which are not followed
      // here; so a stream with none could find one anywhere.
      holds: (name) => {
        const spaces = resources?.lookup(PDFName.of('ColorSpace'));
        return !isPlainDict(spaces) || spaces.get(decodedName(name), true) !== undefined;
      },
      xobject: (name, currentFill, currentStroke) => {
        const form = entry('XObject', name);
        if (form instanceof PDFStream && form.dict.lookup(SUBTYPE) === PDFName.of('Form')) {
          follow(form, own(form), currentFill, currentStroke, 'Form XObject', depth + 1);
        }
      },
      graphicsState: (name, currentFill, currentStroke) => {
        const state = entry('ExtGState', name);
        const mask = isPlainDict(state) ? state.lookup(PDFName.of('SMask')) : undefined;
        const group = isPlainDict(mask) ? mask.lookup(PDFName.of('G')) : undefined;
        if (!(group instanceof PDFStream)) return;
        // Whatever is not /Luminosity is an alpha mask to both viewers; only the name itself is taken for one here.
        const initial = isPlainDict(mask) && mask.lookup(PDFName.of('S')) === PDFName.of('Alpha') ? SURPLUS_INITIAL_SPACE : INITIAL_SPACE;
        follow(group, own(group), currentFill, currentStroke, 'soft mask', depth + 1);
        follow(group, own(group), initial, initial, 'soft mask', depth + 1);
      },
    });
    if (fault === 'colour_space_unresolved') throw new ResourceDrawError(`A ${what} sets a colour space its resources do not hold as one viewers build alike`);
    if (fault === 'colour_operands') throw new ResourceDrawError(`A ${what} gives a colour operands its colour space does not take`);
  };

  for (const page of doc.getPages()) {
    const resources = page.node.lookup(RESOURCES);
    follow(page.node, isPlainDict(resources) ? resources : undefined, INITIAL_SPACE, INITIAL_SPACE, 'page content stream', 0);
  }
  // Pattern cells and glyphs, wherever they are: a bounded walk over each
  // object and the dictionaries and arrays nested in it.
  const seen = new Set<PDFObject>();
  const pending: PDFObject[] = doc.context.enumerateIndirectObjects().map(([, object]) => object);
  let walked = 0;
  while (pending.length) {
    const object = pending.pop()!;
    const dict = object instanceof PDFStream ? object.dict : object instanceof PDFDict ? object : undefined;
    if (!dict && !(object instanceof PDFArray)) continue;
    if (seen.has(object)) continue;
    seen.add(object);
    if (++walked > maxObjects) throw new PdfComplexityError('seal_objects', `PDF pages reach more than ${maxObjects} objects`);
    if (object instanceof PDFStream && isTilingPattern(object)) {
      const resources = object.dict.lookup(RESOURCES);
      follow(object, isPlainDict(resources) ? resources : undefined, INITIAL_SPACE, INITIAL_SPACE, 'tiling pattern', 0);
    }
    const procs = dict?.lookup(PDFName.of('CharProcs'));
    if (isPlainDict(procs)) {
      const resources = dict!.lookup(RESOURCES);
      for (const value of procs.values()) {
        const glyph = doc.context.lookup(value);
        if (glyph instanceof PDFStream) {
          follow(glyph, isPlainDict(resources) ? resources : undefined, SURPLUS_INITIAL_SPACE, SURPLUS_INITIAL_SPACE, 'Type3 glyph', 0);
        }
      }
    }
    for (const child of dict ? dict.values() : (object as PDFArray).asArray()) {
      if (child instanceof PDFDict || child instanceof PDFArray) pending.push(child);
    }
  }
}
