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
 * stamps. `assertGraphicsStateBalanced` refuses any content stream that
 * does so (content-lexer.ts).
 *
 * Worker-side: pdf-lib and decode-limits.ts only. No prisma, env, crypto,
 * audit or logger imports, and no file reads.
 */

import {
  PDFArray, PDFContentStream, PDFDict, PDFName, PDFNull, PDFNumber, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream,
  drawObject, type PDFDocument, type PDFObject,
} from 'pdf-lib';
import { graphicsStateBalance } from './content-lexer';
import { PdfDecodeLimitError, usesPredictor } from './decode-limits';
import { PdfComplexityError, getPdfSealLimits } from './seal-limits';

const CONTENTS = PDFName.of('Contents');
const RESOURCES = PDFName.of('Resources');
const PARENT = PDFName.of('Parent');
const SUBTYPE = PDFName.of('Subtype');

/** A content stream pdf.js would run so that it pops a graphics state saved before it. */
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

/**
 * The raw values of `key` on `leaf` and up its `/Parent` chain, nearest
 * first: pdf.js's getInheritableProperty with `stopWhenFound: false` (a
 * reference to a missing object still counts: pdf.js reads it as null). The
 * chain is the one `pageTreeLeaves` bounded (source mode); a node seen twice
 * ends it.
 */
function inheritedValues(leaf: PDFDict, key: PDFName): PDFObject[] {
  const values: PDFObject[] = [];
  const seen = new Set<PDFDict>();
  for (let node: PDFDict | undefined = leaf; node && !seen.has(node);) {
    seen.add(node);
    const value = node.get(key);
    if (value !== undefined) values.push(value);
    const parent: PDFObject | undefined = node.lookup(PARENT);
    node = parent instanceof PDFDict ? parent : undefined;
  }
  return values;
}

const isPlainDict = (value: unknown): value is PDFDict => value instanceof PDFDict && !(value instanceof PDFStream);

/**
 * The page's /Resources as pdf.js resolves them (`Page.resources`): the
 * nearest dictionary, plus, for each category it lacks, the nearest
 * ancestor's entry for that category. `key` names the dictionaries it was
 * made from, so pages that inherit the same ones share one; `ref` is the
 * nearest dictionary's own reference when it is used as it is. Undefined
 * when pdf.js sees none (no dictionary, or a nearest value that is not one).
 */
function pdfJsResources(
  doc: PDFDocument,
  leaf: PDFDict,
  ids: Map<PDFDict, number>,
): { key: string; dict: PDFDict; ref?: PDFRef } | undefined {
  const raws = inheritedValues(leaf, RESOURCES);
  const values = raws.map((raw) => doc.context.lookup(raw));
  const nearest = values[0];
  if (!isPlainDict(nearest)) return undefined;
  const dicts = values.filter(isPlainDict);
  const merged = new Map<PDFName, PDFObject>();
  for (const dict of dicts) {
    for (const [key, value] of dict.entries()) if (!merged.has(key)) merged.set(key, value);
  }
  const widened = merged.size > nearest.entries().length;
  const id = (dict: PDFDict) => {
    let n = ids.get(dict);
    if (n === undefined) ids.set(dict, (n = ids.size));
    return n;
  };
  const key = (widened ? dicts : [nearest]).map(id).join(',');
  if (!widened) return { key, dict: nearest, ...(raws[0] instanceof PDFRef ? { ref: raws[0] } : {}) };
  const dict = doc.context.obj({});
  for (const [name, value] of merged) dict.set(name, value);
  return { key, dict };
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
  const box = doc.context.lookup(inheritedValues(leaf, PDFName.of('MediaBox'))[0]);
  const numbers = box instanceof PDFArray
    ? box.asArray().map((value) => doc.context.lookup(value)).map((value) => (value instanceof PDFNumber ? value.asNumber() : NaN))
    : [];
  // Load-time checks (assertDrawableSourcePage) guarantee a usable box.
  const [x1, y1, x2, y2] = numbers.length === 4 && numbers.every(Number.isFinite) ? (numbers as number[]) : [0, 0, 612, 792];
  return [Math.min(x1!, x2!), Math.min(y1!, y2!), Math.max(x1!, x2!), Math.max(y1!, y2!)];
}

/**
 * Give every page that has content one Form XObject holding that content as
 * pdf.js runs it (see the module comment), and make the page draw just that
 * form: its /Resources become `<< /XObject << /C form >> >>` and its
 * /Contents `/C Do`. The form's /BBox is the page's /MediaBox (`embedPages`
 * clips the page to its visible box anyway) and its /Matrix the identity,
 * so it draws exactly what the page drew. Resources several pages run
 * against are written once, by reference, as `embedPages` shared them.
 * Call before flattening the form, whose operators then follow the `Do`.
 *
 * Throws when a page's content cannot be decoded as pdf.js decodes it, or
 * its resources hold a /Font, /XObject or /ExtGState that is not a
 * dictionary; the caller refuses the upload.
 */
export function isolatePageContents(doc: PDFDocument, leaves: readonly PDFDict[]): void {
  const ids = new Map<PDFDict, number>();
  const pages = leaves.flatMap((leaf) => {
    if (contentStreams(doc, leaf) === undefined) return [];
    const resources = pdfJsResources(doc, leaf, ids);
    if (resources) assertNormalizableResources(doc, resources.dict);
    return [{ leaf, resources }];
  });
  const uses = new Map<string, number>();
  for (const { resources } of pages) if (resources) uses.set(resources.key, (uses.get(resources.key) ?? 0) + 1);
  const shared = new Map<string, PDFRef>();
  for (const { leaf, resources } of pages) {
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
    const form = doc.context.register(doc.context.flateStream(joinedPageContents(doc, leaf)!, {
      Subtype: 'Form',
      BBox: mediaBox(doc, leaf),
      Resources: value,
    }));
    leaf.set(RESOURCES, doc.context.obj({ XObject: { C: form } }));
    leaf.set(CONTENTS, doc.context.register(PDFContentStream.of(doc.context.obj({}), [drawObject('C')], false)));
  }
}

/** Every Type3 glyph procedure: a bounded walk over each object and the dictionaries and arrays nested in it. */
function type3GlyphStreams(doc: PDFDocument): PDFStream[] {
  const maxObjects = getPdfSealLimits().maxSealObjects;
  const glyphs: PDFStream[] = [];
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
    if (dict && dict.lookup(SUBTYPE) === PDFName.of('Type3')) {
      const procs = dict.lookup(PDFName.of('CharProcs'));
      if (isPlainDict(procs)) {
        for (const value of procs.values()) {
          const glyph = doc.context.lookup(value);
          if (glyph instanceof PDFStream) glyphs.push(glyph);
        }
      }
    }
    for (const child of children) if (child instanceof PDFDict || child instanceof PDFArray) pending.push(child);
  }
  return glyphs;
}

/**
 * Throws `GraphicsStateError` unless every content stream pdf.js could run
 * for `doc`'s pages keeps its `Q`s to its own `q`s and reads to its end
 * (content-lexer.ts): each page's `/Contents` joined as pdf.js joins them,
 * every stream whose /Subtype is /Form (pdf.js runs no other XObject as
 * content), and every Type3 glyph procedure. Tiling patterns are left out:
 * pdf.js draws each on a canvas of its own. A stream pdf-lib cannot decode
 * as pdf.js would is refused too, since it cannot be shown balanced.
 * Decodes every such stream: bound it with `withPdfDecodeBudget`.
 */
export function assertGraphicsStateBalanced(doc: PDFDocument): void {
  const check = (stream: PDFStream | PDFDict, what: string) => {
    let bytes: Uint8Array | undefined;
    try {
      bytes = stream instanceof PDFStream ? decodedBytes(doc, stream) : joinedPageContents(doc, stream);
    } catch (err) {
      if (err instanceof PdfDecodeLimitError) throw err;
      throw new GraphicsStateError(`A ${what} cannot be decoded as pdf.js decodes it`);
    }
    if (bytes === undefined) return;
    const balance = graphicsStateBalance(bytes);
    if (balance === 'restores_below_start') throw new GraphicsStateError(`A ${what} restores a graphics state it did not save`);
    if (balance === 'unreadable') throw new GraphicsStateError(`A ${what} cannot be read to its end`);
  };
  for (const page of doc.getPages()) check(page.node, 'page content stream');
  const scanned = new Set<PDFStream>();
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFStream) || object.dict.lookup(SUBTYPE) !== PDFName.of('Form')) continue;
    scanned.add(object);
    check(object, 'Form XObject');
  }
  for (const glyph of type3GlyphStreams(doc)) {
    if (scanned.has(glyph)) continue;
    scanned.add(glyph);
    check(glyph, 'Type3 glyph');
  }
}
