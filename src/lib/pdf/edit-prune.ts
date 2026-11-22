/**
 * What the page editor keeps of an uploaded file: only what the pages it
 * keeps draw. The edited file becomes the upload (and the original that
 * signers can download), so a page the sender deleted must not stay in it
 * by any route: through a /Resources dictionary several pages share, an
 * annotation, an attachment, metadata or an earlier revision.
 *
 *   - `pruneResources` gives each kept page, and each form, pattern, Type3
 *     font and soft-mask group its content reaches, a /Resources of its own
 *     holding only the names its content stream mentions (a resource whose
 *     name the content never writes cannot be drawn by it). Content without
 *     /Resources of its own takes its caller's, so its names count there.
 *   - `filteredOptionalContent` keeps the document's /OCProperties for the
 *     optional-content groups the kept pages reach, so a layer off by
 *     default stays off in the edited file (a new document has none, and
 *     every viewer shows all layers then).
 *
 * The editor then copies the kept pages, and these properties, into a new
 * document through one copier and writes only what they reach (edit.ts).
 * Runs in the browser: pdf-lib only.
 */

import { PDFArray, PDFDict, PDFName, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream, type PDFContext, type PDFObject, type PDFPage } from 'pdf-lib';

const CATEGORIES = ['XObject', 'Font', 'ExtGState', 'Pattern', 'Shading', 'ColorSpace', 'Properties'] as const;
const WHITE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
/** Bytes as Latin-1 text, without Buffer (this runs in the browser). */
const latin1 = (bytes: Uint8Array) => {
  let text = '';
  for (const b of bytes) text += String.fromCharCode(b);
  return text;
};
const DELIMITERS = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

/** Every name a content stream writes (outside strings, comments and inline image data), #xx decoded. */
export function contentNames(bytes: Uint8Array): Set<string> {
  const names = new Set<string>();
  const n = bytes.length;
  let i = 0;
  const regular = (b: number | undefined) => b !== undefined && !WHITE.has(b) && !DELIMITERS.has(b);
  while (i < n) {
    const b = bytes[i]!;
    if (WHITE.has(b)) { i++; continue; }
    if (b === 0x25) { // % comment
      while (i < n && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i++;
      continue;
    }
    if (b === 0x28) { // literal string, balanced parentheses, backslash escapes
      let depth = 0;
      for (; i < n; i++) {
        const c = bytes[i]!;
        if (c === 0x5c) { i++; continue; }
        if (c === 0x28) depth++;
        else if (c === 0x29 && --depth === 0) { i++; break; }
      }
      continue;
    }
    if (b === 0x3c) { // << or a hex string
      if (bytes[i + 1] === 0x3c) { i += 2; continue; }
      while (i < n && bytes[i] !== 0x3e) i++;
      i++;
      continue;
    }
    if (b === 0x2f) { // a name
      let j = i + 1;
      while (regular(bytes[j])) j++;
      const raw = latin1(bytes.subarray(i + 1, j));
      names.add(raw.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))));
      i = j;
      continue;
    }
    if (!regular(b)) { i++; continue; }
    let j = i;
    while (regular(bytes[j])) j++;
    const token = latin1(bytes.subarray(i, j));
    i = j;
    if (token === 'ID') {
      // Inline image data: up to the next EI standing alone.
      i++;
      while (i < n && !(bytes[i] === 0x45 && bytes[i + 1] === 0x49 && WHITE.has(bytes[i - 1]!) && (i + 2 >= n || !regular(bytes[i + 2])))) i++;
      i += 2;
    }
  }
  return names;
}

function streamBytes(stream: PDFStream): Uint8Array {
  if (stream instanceof PDFRawStream) return decodePDFRawStream(stream).decode();
  // A stream pdf-lib built (a flattened widget's drawing): its content before compression.
  const built = stream as PDFStream & { getUnencodedContents?: () => Uint8Array };
  return built.getUnencodedContents ? built.getUnencodedContents() : stream.getContents();
}

/** The content streams of `value`: one stream, or an array of them. */
function contents(context: PDFContext, value: PDFObject | undefined): Uint8Array[] {
  const object = value instanceof PDFRef ? context.lookup(value) : value;
  if (object instanceof PDFStream) return [streamBytes(object)];
  if (object instanceof PDFArray) {
    return object.asArray().flatMap((item) => {
      const stream = context.lookup(item);
      return stream instanceof PDFStream ? [streamBytes(stream)] : [];
    });
  }
  return [];
}

/**
 * A copy of `resources` holding only the entries `content` names, and, for
 * each kept form, pattern, Type3 font and soft-mask group, the same done to
 * its own /Resources (in place, on that object: the file is about to be
 * copied out). A child without /Resources of its own runs against these,
 * so its names are added here.
 */
function prune(context: PDFContext, resources: PDFDict | undefined, content: Uint8Array[], seen: Set<PDFObject>): PDFDict {
  const names = new Set<string>();
  const add = (streams: Uint8Array[]) => { for (const s of streams) for (const name of contentNames(s)) names.add(name); };
  add(content);
  const dictOf = (value: PDFObject | undefined): PDFDict | undefined => {
    const object = value instanceof PDFRef ? context.lookup(value) : value;
    if (object instanceof PDFStream) return object.dict;
    return object instanceof PDFDict ? object : undefined;
  };
  const category = (key: string) => (resources ? dictOf(resources.get(PDFName.of(key))) : undefined);
  /** A child that draws content: its dictionary, and its content streams. */
  const children = (): Array<{ dict: PDFDict; streams: () => Uint8Array[] }> => {
    const found: Array<{ dict: PDFDict; streams: () => Uint8Array[] }> = [];
    const kept = (key: string) => [...(category(key)?.entries() ?? [])].filter(([name]) => names.has(name.decodeText()));
    for (const [, value] of kept('XObject')) {
      const object = value instanceof PDFRef ? context.lookup(value) : value;
      if (object instanceof PDFStream && object.dict.get(PDFName.of('Subtype'))?.toString() === '/Form') {
        found.push({ dict: object.dict, streams: () => [streamBytes(object)] });
      }
    }
    for (const [, value] of kept('Pattern')) {
      const object = value instanceof PDFRef ? context.lookup(value) : value;
      if (object instanceof PDFStream) found.push({ dict: object.dict, streams: () => [streamBytes(object)] });
    }
    for (const [, value] of kept('Font')) {
      const font = dictOf(value);
      const procs = font && font.get(PDFName.of('Subtype'))?.toString() === '/Type3' ? dictOf(font.get(PDFName.of('CharProcs'))) : undefined;
      if (font && procs) found.push({ dict: font, streams: () => procs.values().flatMap((proc) => contents(context, proc)) });
    }
    for (const [, value] of kept('ExtGState')) {
      const mask = dictOf(dictOf(value)?.get(PDFName.of('SMask')));
      const group = mask?.get(PDFName.of('G'));
      const object = group instanceof PDFRef ? context.lookup(group) : group;
      if (object instanceof PDFStream) found.push({ dict: object.dict, streams: () => [streamBytes(object)] });
    }
    return found;
  };
  // Children without /Resources run against these: their names count here,
  // and may bring in more children, until nothing new is named.
  for (let size = -1; size !== names.size;) {
    size = names.size;
    for (const child of children()) {
      if (!child.dict.has(PDFName.of('Resources')) && !seen.has(child.dict)) {
        seen.add(child.dict);
        add(child.streams());
      }
    }
  }
  for (const child of children()) {
    if (seen.has(child.dict)) continue;
    seen.add(child.dict);
    const own = dictOf(child.dict.get(PDFName.of('Resources')));
    child.dict.set(PDFName.of('Resources'), context.register(prune(context, own, child.streams(), seen)));
  }
  const out = context.obj({}) as PDFDict;
  for (const [key, value] of resources?.entries() ?? []) {
    if (!(CATEGORIES as readonly string[]).includes(key.decodeText())) {
      out.set(key, value);
      continue;
    }
    const entries = dictOf(value);
    if (!entries) continue;
    const kept = context.obj({}) as PDFDict;
    for (const [name, entry] of entries.entries()) if (names.has(name.decodeText())) kept.set(name, entry);
    if (kept.keys().length > 0) out.set(key, kept);
  }
  return out;
}

/** Give each of `pages` a /Resources of its own holding only what its content draws (see the top of this file). */
export function pruneResources(pages: PDFPage[]): void {
  const seen = new Set<PDFObject>();
  for (const page of pages) {
    const { context } = page.doc;
    const inherited = page.node.getInheritableAttribute(PDFName.of('Resources'));
    const resources = inherited instanceof PDFRef ? context.lookup(inherited) : inherited;
    const pruned = prune(context, resources instanceof PDFDict ? resources : undefined, contents(context, page.node.Contents()), seen);
    page.node.set(PDFName.of('Resources'), context.register(pruned));
  }
}

/**
 * The document's /OCProperties restricted to the optional-content groups
 * reachable from `pages`, or undefined when there are none: /OCGs, and the
 * default configuration's /ON, /OFF, /Locked, /Order, /RBGroups and /AS
 * lists filtered to those groups; other configurations dropped.
 */
export function filteredOptionalContent(context: PDFContext, catalog: PDFDict, pages: PDFPage[]): PDFDict | undefined {
  const lookup = (value: PDFObject | undefined) => (value instanceof PDFRef ? context.lookup(value) : value);
  const properties = lookup(catalog.get(PDFName.of('OCProperties')));
  if (!(properties instanceof PDFDict)) return undefined;
  const groups = lookup(properties.get(PDFName.of('OCGs')));
  if (!(groups instanceof PDFArray)) return undefined;
  const all = new Set(groups.asArray().filter((g): g is PDFRef => g instanceof PDFRef).map((g) => g.toString()));

  // The groups the kept pages reach, by reference.
  const reached = new Set<string>();
  const seen = new Set<PDFObject>();
  const pending: Array<PDFObject | undefined> = pages.map((page) => page.node);
  while (pending.length > 0) {
    const value = pending.pop();
    if (value === undefined || seen.has(value)) continue;
    seen.add(value);
    if (value instanceof PDFRef && all.has(value.toString())) reached.add(value.toString());
    const object = lookup(value);
    if (object instanceof PDFArray) pending.push(...object.asArray());
    const dict = object instanceof PDFStream ? object.dict : object instanceof PDFDict ? object : undefined;
    for (const [key, entry] of dict?.entries() ?? []) if (key !== PDFName.of('Parent')) pending.push(entry);
  }
  if (reached.size === 0) return undefined;

  const keep = (value: PDFObject): boolean => !(value instanceof PDFRef) || !all.has(value.toString()) || reached.has(value.toString());
  const filterArray = (value: PDFObject | undefined): PDFArray | undefined => {
    const array = lookup(value);
    if (!(array instanceof PDFArray)) return undefined;
    const out = context.obj([]) as PDFArray;
    for (const item of array.asArray()) {
      const nested = lookup(item);
      if (nested instanceof PDFArray && !(item instanceof PDFRef)) {
        const inner = filterArray(nested);
        if (inner && inner.size() > 0) out.push(inner);
      } else if (keep(item)) {
        out.push(item);
      }
    }
    return out;
  };
  const result = context.obj({}) as PDFDict;
  result.set(PDFName.of('OCGs'), filterArray(groups)!);
  const defaults = lookup(properties.get(PDFName.of('D')));
  if (defaults instanceof PDFDict) {
    const d = context.obj({}) as PDFDict;
    for (const [key, value] of defaults.entries()) {
      const name = key.decodeText();
      if (name === 'ON' || name === 'OFF' || name === 'Locked' || name === 'Order' || name === 'RBGroups') {
        const filtered = filterArray(value);
        if (filtered) d.set(key, filtered);
      } else if (name === 'AS') {
        const usages = lookup(value);
        if (!(usages instanceof PDFArray)) continue;
        const kept = context.obj([]) as PDFArray;
        for (const usage of usages.asArray()) {
          const u = lookup(usage);
          if (!(u instanceof PDFDict)) continue;
          const copy = u.clone(context);
          const filtered = filterArray(u.get(PDFName.of('OCGs')));
          if (filtered) copy.set(PDFName.of('OCGs'), filtered);
          kept.push(copy);
        }
        d.set(key, kept);
      } else {
        d.set(key, value);
      }
    }
    result.set(PDFName.of('D'), d);
  }
  return result;
}
