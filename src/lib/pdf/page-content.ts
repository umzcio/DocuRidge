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
 * Worker-side: pdf-lib and decode-limits.ts only. No prisma, env, crypto,
 * audit or logger imports, and no file reads.
 */

import {
  PDFArray, PDFContentStream, PDFDict, PDFName, PDFNull, PDFNumber, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream,
  drawObject, type PDFDocument, type PDFObject,
} from 'pdf-lib';
import { graphicsStateBalance, runsXObject, type GraphicsStateBalance } from './content-lexer';
import { PdfDecodeLimitError, usesPredictor } from './decode-limits';
import { PdfComplexityError, getPdfSealLimits } from './seal-limits';
import { inheritedPageValues } from './source-policy';

const CONTENTS = PDFName.of('Contents');
const RESOURCES = PDFName.of('Resources');
const SUBTYPE = PDFName.of('Subtype');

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
 * runs those glyphs against, and the glyphs of a font with none, which
 * pdf.js runs against the resources of the content that shows them.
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
} {
  const maxObjects = getPdfSealLimits().maxSealObjects;
  const glyphs: PDFStream[] = [];
  const softMasks: PDFStream[] = [];
  const glyphResources: PDFDict[] = [];
  const glyphsWithoutResources: PDFStream[] = [];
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
    for (const child of children) if (child instanceof PDFDict || child instanceof PDFArray) pending.push(child);
  }
  return { glyphs, softMasks, glyphResources, glyphsWithoutResources };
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

/**
 * Every Form XObject listed in `resources`' /XObject, and in turn in those
 * forms' own /Resources: the forms a glyph run against `resources` can
 * reach with `Do` (a form without /Resources runs against its caller's,
 * which are already followed).
 */
function formsReachableFrom(doc: PDFDocument, resources: readonly PDFDict[]): Set<PDFStream> {
  const forms = new Set<PDFStream>();
  const seen = new Set<PDFDict>();
  const pending = [...resources];
  while (pending.length) {
    const dict = pending.pop()!;
    if (seen.has(dict)) continue;
    seen.add(dict);
    const xobjects = dict.lookup(PDFName.of('XObject'));
    if (!isPlainDict(xobjects)) continue;
    for (const value of xobjects.values()) {
      const form = doc.context.lookup(value);
      if (!(form instanceof PDFStream) || form.dict.lookup(SUBTYPE) !== PDFName.of('Form') || forms.has(form)) continue;
      forms.add(form);
      const own = form.dict.lookup(RESOURCES);
      if (isPlainDict(own)) pending.push(own);
    }
  }
  return forms;
}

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
 * page. Left out, as nothing they run reaches a canvas:
 *
 *   - annotation appearances: a canonical or sealed page has no
 *     annotations (canonicalization flattens or refuses them, and sealing
 *     refuses a page with any, seal-render.ts); a flattened appearance is a
 *     Form XObject, checked above.
 *
 * A stream pdf-lib cannot decode as pdf.js would is refused too, since it
 * cannot be shown balanced. Decodes every such stream: bound it with
 * `withPdfDecodeBudget`.
 */
export function assertGraphicsStateBalanced(doc: PDFDocument): void {
  const bytesOf = (stream: PDFStream | PDFDict, what: string) => {
    try {
      return stream instanceof PDFStream ? decodedBytes(doc, stream) : joinedPageContents(doc, stream);
    } catch (err) {
      if (err instanceof PdfDecodeLimitError) throw err;
      throw new GraphicsStateError(`A ${what} cannot be decoded as pdf.js decodes it`);
    }
  };
  const check = (stream: PDFStream | PDFDict, what: string, options: { glyph?: boolean; runByGlyph?: boolean } = {}) => {
    const bytes = bytesOf(stream, what);
    if (bytes === undefined) return;
    const balance = graphicsStateBalance(bytes, options);
    if (balance !== 'balanced') throw new GraphicsStateError(`A ${what} ${GRAPHICS_STATE_FAULTS[balance]}`);
  };
  for (const page of doc.getPages()) check(page.node, 'page content stream');
  const scanned = new Set<PDFStream>();
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFStream)) continue;
    if (object.dict.lookup(SUBTYPE) === PDFName.of('Form')) {
      scanned.add(object);
      check(object, 'Form XObject');
    } else if (isTilingPattern(object)) {
      scanned.add(object);
      check(object, 'tiling pattern');
    }
  }
  const { glyphs, softMasks, glyphResources, glyphsWithoutResources } = glyphAndSoftMaskStreams(doc);
  for (const stream of softMasks) {
    if (scanned.has(stream)) continue;
    scanned.add(stream);
    check(stream, 'soft mask');
  }
  // A glyph is checked as a glyph even when it is also checked as another
  // kind of stream: a glyph has rules of its own (`d1` first, no `BT`/`ET`).
  for (const stream of new Set(glyphs)) check(stream, 'Type3 glyph', { glyph: true });
  // pdf.js runs a glyph, and any form the glyph runs, inside the caller's
  // text object: a `BT` or `ET` there would apply the clip held for the
  // caller's text. The forms are checked for that on top of the check above.
  for (const form of formsReachableFrom(doc, glyphResources)) check(form, 'Form XObject a Type3 glyph can run', { runByGlyph: true });
  // A font without /Resources runs its glyphs against the resources of
  // whatever content shows them, whose forms cannot all be followed here.
  for (const glyph of new Set(glyphsWithoutResources)) {
    const bytes = bytesOf(glyph, 'Type3 glyph');
    if (bytes && runsXObject(bytes)) throw new GraphicsStateError('A Type3 glyph runs Do but its font has no /Resources of its own');
  }
}

/** A content stream pdf.js could run for a page, decoded, with the resources its own dictionary gives it. */
export interface RunContentStream {
  bytes: Uint8Array;
  /** The stream's own /Resources (a page's, a form's, a pattern's), when it has a dictionary of them. */
  resources?: PDFDict;
}

/**
 * Every content stream `assertGraphicsStateBalanced` checks, decoded the
 * same way: each page's /Contents joined as pdf.js joins them, every Form
 * XObject, tiling-pattern cell, soft mask's /G and Type3 glyph procedure,
 * each once. For checks of what content holds beyond its operators (inline
 * images: stream-data-check.ts). Throws `GraphicsStateError` for a stream
 * pdf-lib cannot decode as pdf.js would. Decodes every such stream: bound it
 * with `withPdfDecodeBudget`.
 */
export function* contentStreamsOf(doc: PDFDocument): Generator<RunContentStream> {
  const decoded = (stream: PDFStream | PDFDict) => {
    try {
      return stream instanceof PDFStream ? decodedBytes(doc, stream) : joinedPageContents(doc, stream);
    } catch (err) {
      if (err instanceof PdfDecodeLimitError) throw err;
      throw new GraphicsStateError('A content stream cannot be decoded as pdf.js decodes it');
    }
  };
  const withResources = (bytes: Uint8Array, dict: PDFDict): RunContentStream => {
    const resources = dict.lookup(RESOURCES);
    return isPlainDict(resources) ? { bytes, resources } : { bytes };
  };
  for (const page of doc.getPages()) {
    const bytes = decoded(page.node);
    if (bytes !== undefined) yield withResources(bytes, page.node);
  }
  const { glyphs, softMasks } = glyphAndSoftMaskStreams(doc);
  const streams = new Set<PDFStream>([...softMasks, ...glyphs]);
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (object instanceof PDFStream && (object.dict.lookup(SUBTYPE) === PDFName.of('Form') || isTilingPattern(object))) streams.add(object);
  }
  for (const stream of streams) yield withResources(decoded(stream)!, stream.dict);
}
