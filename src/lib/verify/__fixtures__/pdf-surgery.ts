/**
 * Test fixtures: byte-level edits to a sealed PDF that pdf-lib's load/save
 * cannot express — incremental updates, duplicate object definitions,
 * hand-built cross-reference tables and object streams, and object bodies
 * edited as text. Each produces a file a viewer reads through its xref while
 * pdf-lib reads it front to back.
 */
import { deflateSync } from 'node:zlib';
import { PDFArray, PDFDocument, PDFName, PDFObject, PDFRef } from 'pdf-lib';

export function serialize(obj: PDFObject): Buffer {
  const buf = new Uint8Array(obj.sizeInBytes());
  obj.copyBytesInto(buf, 0);
  return Buffer.from(buf);
}

/** The first content stream of page `index`. */
export function pageContentRef(doc: PDFDocument, index = 0): PDFRef {
  const contents = doc.getPage(index).node.get(PDFName.of('Contents'));
  const ref = contents instanceof PDFArray ? contents.get(0) : contents;
  if (!(ref instanceof PDFRef)) throw new Error('page has no indirect content stream');
  return ref;
}

/** A content stream that draws `text`, serialized as an object body. */
export function forgedContentStream(doc: PDFDocument, text: string): Buffer {
  return serialize(doc.context.flateStream(`BT /Helvetica 24 Tf 50 650 Td (${text}) Tj ET`));
}

function lastStartxref(bytes: Uint8Array): number {
  const tail = Buffer.from(bytes.subarray(Math.max(0, bytes.length - 64))).toString('latin1');
  const m = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(tail);
  if (!m) throw new Error('no startxref at end of file');
  return Number(m[1]);
}

function xrefTable(entries: { num: number; gen: number; offset: number }[]): string {
  let out = 'xref\n';
  for (const e of [...entries].sort((a, b) => a.num - b.num)) {
    out += `${e.num} 1\n${String(e.offset).padStart(10, '0')} ${String(e.gen).padStart(5, '0')} n \n`;
  }
  return out;
}

/**
 * Append an incremental update holding `objects` in order. The new xref lists
 * each object number once, at the copy marked `listed` (default: the first
 * copy of that number).
 */
export async function appendIncrementalUpdate(
  bytes: Uint8Array,
  objects: { num: number; gen?: number; body: Buffer; listed?: boolean }[],
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes);
  const parts: Buffer[] = [Buffer.from(bytes), Buffer.from('\n', 'latin1')];
  let length = bytes.length + 1;
  const entries = new Map<number, { num: number; gen: number; offset: number }>();
  for (const o of objects) {
    const gen = o.gen ?? 0;
    const listed = o.listed ?? !entries.has(o.num);
    if (listed) entries.set(o.num, { num: o.num, gen, offset: length });
    const chunk = Buffer.concat([Buffer.from(`${o.num} ${gen} obj\n`, 'latin1'), o.body, Buffer.from('\nendobj\n', 'latin1')]);
    parts.push(chunk);
    length += chunk.length;
  }
  const xrefAt = length;
  const size = Math.max(doc.context.largestObjectNumber, ...objects.map((o) => o.num)) + 1;
  parts.push(Buffer.from(
    `${xrefTable([...entries.values()])}trailer\n<< /Size ${size} /Root ${String(doc.context.trailerInfo.Root)} /Prev ${lastStartxref(bytes)} >>\nstartxref\n${xrefAt}\n%%EOF\n`,
    'latin1',
  ));
  return Buffer.concat(parts);
}

/**
 * Rewrite the document as a single revision with a classic xref table and
 * every object top-level. `before` inserts extra definitions ahead of the
 * genuine object with that number; `xrefOffset` may move any entry.
 */
export async function rewriteSingleRevision(
  bytes: Uint8Array,
  opts: {
    before?: Map<number, Buffer>;
    extra?: { num: number; body: Buffer }[];
    xrefOffset?: (num: number, offsets: Map<string, number>) => number | undefined;
  } = {},
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes);
  const parts: Buffer[] = [];
  let length = 0;
  const push = (buf: Buffer) => {
    parts.push(buf);
    length += buf.length;
  };
  /** "<num>" for the genuine definition, "<num>:inserted" / "<num>:extra" for the others. */
  const offsets = new Map<string, number>();
  const writeObject = (key: string, num: number, gen: number, body: Buffer) => {
    offsets.set(key, length);
    push(Buffer.concat([Buffer.from(`${num} ${gen} obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]));
  };

  push(Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1'));
  const objects = doc.context.enumerateIndirectObjects().sort(([a], [b]) => a.objectNumber - b.objectNumber);
  for (const [ref, obj] of objects) {
    const inserted = opts.before?.get(ref.objectNumber);
    if (inserted) writeObject(`${ref.objectNumber}:inserted`, ref.objectNumber, ref.generationNumber, inserted);
    writeObject(String(ref.objectNumber), ref.objectNumber, ref.generationNumber, serialize(obj));
  }
  for (const e of opts.extra ?? []) writeObject(`${e.num}:extra`, e.num, 0, e.body);

  const entries = [...objects.map(([ref]) => ({ num: ref.objectNumber, gen: ref.generationNumber })), ...(opts.extra ?? []).map((e) => ({ num: e.num, gen: 0 }))]
    .map(({ num, gen }) => {
      const key = offsets.has(`${num}:extra`) ? `${num}:extra` : offsets.has(`${num}:inserted`) ? `${num}:inserted` : String(num);
      return { num, gen, offset: opts.xrefOffset?.(num, offsets) ?? offsets.get(key)! };
    });
  const xrefAt = length;
  const size = Math.max(...entries.map((e) => e.num)) + 1;
  const info = doc.context.trailerInfo.Info ? ` /Info ${String(doc.context.trailerInfo.Info)}` : '';
  push(Buffer.from(
    `xref\n0 1\n0000000000 65535 f \n${xrefTable(entries).slice('xref\n'.length)}trailer\n<< /Size ${size} /Root ${String(doc.context.trailerInfo.Root)}${info} >>\nstartxref\n${xrefAt}\n%%EOF\n`,
    'latin1',
  ));
  return Buffer.concat(parts);
}

/** One indirect object as written: its number and the bytes between `N 0 obj` and `endobj`. */
export interface ObjectBody {
  num: number;
  body: Buffer;
}

/**
 * Every object of `bytes` as pdf-lib parsed it, serialized on its own (object
 * and xref streams are dropped: their members are listed individually), and
 * the trailer entries other than /Size.
 */
export async function objectBodies(bytes: Uint8Array): Promise<{ doc: PDFDocument; objects: ObjectBody[]; trailer: string }> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const objects = doc.context.enumerateIndirectObjects()
    .sort(([a], [b]) => a.objectNumber - b.objectNumber)
    .map(([ref, obj]) => ({ num: ref.objectNumber, body: serialize(obj) }));
  const { Root, Info } = doc.context.trailerInfo;
  return { doc, objects, trailer: `/Root ${String(Root)}${Info ? ` /Info ${String(Info)}` : ''}` };
}

/** A stream body as pdf-lib writes one, from its dictionary text and data. */
export function streamBody(dict: string, data: Buffer | string): Buffer {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'latin1') : data;
  return Buffer.concat([Buffer.from(`${dict}\nstream\n`, 'latin1'), bytes, Buffer.from('\nendstream', 'latin1')]);
}

const HEADER = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';

/**
 * An object to write: `gen` (default 0) is its generation, `after` goes
 * right after its `endobj`, and `header` replaces its `N G obj\n`.
 */
export type WrittenObject = ObjectBody & { gen?: number; after?: string; header?: string };

function indirect(o: WrittenObject): Buffer {
  return Buffer.concat([Buffer.from(o.header ?? `${o.num} ${o.gen ?? 0} obj\n`, 'latin1'), o.body, Buffer.from(`\nendobj${o.after ?? ''}\n`, 'latin1')]);
}

/**
 * One revision with a classic xref table: `objects` in the order given, then
 * the table as pdf-lib writes it (object 0, and a subsection for each run of
 * consecutive numbers). `xrefHeader` writes one subsection under that header
 * instead, listing every number up to the highest (an unused one as a free
 * entry); `objectZero` replaces the object-0 entry line; `size` overrides
 * the trailer /Size (a string is written as it is); `header` replaces the
 * `%PDF-1.7` line and the binary comment after it.
 */
export function writeClassic(
  objects: WrittenObject[],
  trailer: string,
  opts: { xrefHeader?: string; objectZero?: string; size?: number | string; header?: string } = {},
): Uint8Array {
  const parts: Buffer[] = [Buffer.from(opts.header ?? HEADER, 'latin1')];
  let length = parts[0]!.length;
  const offsets = new Map<number, [number, number]>();
  for (const o of objects) {
    offsets.set(o.num, [length, o.gen ?? 0]);
    const chunk = indirect(o);
    parts.push(chunk);
    length += chunk.length;
  }
  const size = Math.max(...objects.map((o) => o.num)) + 1;
  const line = (n: number): string => {
    const entry = offsets.get(n);
    return entry === undefined ? '0000000000 00001 f \n' : `${String(entry[0]).padStart(10, '0')} ${String(entry[1]).padStart(5, '0')} n \n`;
  };
  let xref = 'xref\n';
  if (opts.xrefHeader !== undefined) {
    xref += `${opts.xrefHeader}\n${opts.objectZero ?? '0000000000 65535 f '}\n`;
    for (let n = 1; n < size; n++) xref += line(n);
  } else {
    // As pdf-lib writes a table: object 0, then each run of consecutive
    // numbers under a header of its own (no free entry for an unused number).
    const listed = [0, ...[...offsets.keys()].sort((a, b) => a - b)];
    for (let i = 0; i < listed.length;) {
      let j = i;
      while (j + 1 < listed.length && listed[j + 1] === listed[j]! + 1) j++;
      xref += `${listed[i]} ${j - i + 1}\n`;
      for (let k = i; k <= j; k++) xref += listed[k] === 0 ? `${opts.objectZero ?? '0000000000 65535 f '}\n` : line(listed[k]!);
      i = j + 1;
    }
  }
  xref += `trailer\n<< /Size ${opts.size ?? size} ${trailer} >>\nstartxref\n${length}\n%%EOF\n`;
  parts.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}

/**
 * One revision with an xref stream and one object stream holding `members`
 * (each written at its natural offset; `offset` overrides only the value in
 * the stream's header; `after` replaces the newline that follows it). The
 * object stream is written with generation `gen` (default 0). `xrefDict` and
 * `objStmDict` may rewrite the two streams' dictionary text (before /Length);
 * `flate` compresses both streams' data with /FlateDecode, as pdf-lib does;
 * `trailing` appends bytes to a stream's stored data, after that.
 */
export function writeWithObjectStream(
  top: WrittenObject[],
  stream: { num: number; gen?: number; members: (ObjectBody & { offset?: number; after?: string })[] },
  trailer: string,
  opts: {
    xrefDict?: (dict: string) => string;
    objStmDict?: (dict: string) => string;
    flate?: boolean;
    trailing?: { objStm?: Buffer; xref?: Buffer };
    /** List unused numbers as free rows under one `/Index [0 size]`, as pdf-lib never does. */
    freeRows?: boolean;
    /** The /W field widths (default 1, 4, 2). */
    w?: [number, number, number];
    /** With an offset field wider than 4 bytes: text for the bytes above the low four of each row's field. */
    offsetPad?: string;
  } = {},
): Uint8Array {
  const filter = opts.flate ? ' /Filter /FlateDecode' : '';
  const encode = (data: Buffer): Buffer => (opts.flate ? deflateSync(data) : data);
  let header = '';
  let data = Buffer.alloc(0);
  for (const m of stream.members) {
    header += `${m.num} ${m.offset ?? data.length} `;
    data = Buffer.concat([data, m.body, Buffer.from(m.after ?? '\n', 'latin1')]);
  }
  const raw = Buffer.concat([encode(Buffer.concat([Buffer.from(header, 'latin1'), data])), opts.trailing?.objStm ?? Buffer.alloc(0)]);
  const objStmDict = `<< /Type /ObjStm /N ${stream.members.length} /First ${header.length}${filter}`;
  const objStm: WrittenObject = {
    num: stream.num,
    gen: stream.gen,
    body: streamBody(`${opts.objStmDict ? opts.objStmDict(objStmDict) : objStmDict} /Length ${raw.length} >>`, raw),
  };
  const parts: Buffer[] = [Buffer.from(HEADER, 'latin1')];
  let length = parts[0]!.length;
  const entries = new Map<number, [number, number, number]>();
  for (const o of [...top, objStm].sort((a, b) => a.num - b.num)) {
    entries.set(o.num, [1, length, o.gen ?? 0]);
    const chunk = indirect(o);
    parts.push(chunk);
    length += chunk.length;
  }
  stream.members.forEach((m, i) => entries.set(m.num, [2, stream.num, i]));
  const xrefNum = Math.max(...entries.keys()) + 1;
  entries.set(xrefNum, [1, length, 0]);
  const size = xrefNum + 1;
  entries.set(0, [0, 0, 65535]);
  // As pdf-lib writes one: a row for object 0 and for each object, with an
  // /Index pair for each run of consecutive numbers. `freeRows` lists every
  // number up to the highest instead, an unused one as a free (type 0) row.
  const listed = opts.freeRows ? Array.from({ length: size }, (_, n) => n) : [...entries.keys()].sort((a, b) => a - b);
  const index: number[] = [];
  for (let i = 0; i < listed.length;) {
    let j = i;
    while (j + 1 < listed.length && listed[j + 1] === listed[j]! + 1) j++;
    index.push(listed[i]!, j - i + 1);
    i = j + 1;
  }
  const [tw, ow, gw] = opts.w ?? [1, 4, 2];
  const be = (value: number, width: number, pad = ''): Buffer => {
    const out = Buffer.alloc(width);
    for (let i = 0; i < width; i++) out[width - 1 - i] = i < 4 ? (value >>> (8 * i)) & 0xff : (pad.charCodeAt(width - 1 - i) || 0);
    return out;
  };
  const plainRows = Buffer.concat(listed.map((n) => {
    const [type, field2, field3] = entries.get(n) ?? [0, 0, 0];
    return Buffer.concat([be(type, tw), be(field2, ow, opts.offsetPad), be(field3, gw)]);
  }));
  const rows = Buffer.concat([encode(plainRows), opts.trailing?.xref ?? Buffer.alloc(0)]);
  const dict = `<< /Type /XRef /Size ${size} /W [${tw} ${ow} ${gw}] /Index [${index.join(' ')}] ${trailer}${filter}`;
  parts.push(Buffer.concat([
    Buffer.from(`${xrefNum} 0 obj\n`, 'latin1'),
    streamBody(`${opts.xrefDict ? opts.xrefDict(dict) : dict} /Length ${rows.length} >>`, rows),
    Buffer.from(`\nendobj\nstartxref\n${length}\n%%EOF\n`, 'latin1'),
  ]));
  return Buffer.concat(parts);
}
