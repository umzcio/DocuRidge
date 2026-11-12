/**
 * Test helper: small font programs written from scratch (TrueType, bare CFF,
 * Type 1), with the malformed shapes pdf.js and FreeType read differently,
 * and the PDF font dictionaries that embed them.
 *
 * Every glyph here is a rectangle, so a glyph's control box says which
 * glyph was drawn. BOX is the default: 800 by 700 units from (100, 0).
 */
import { PDFDocument, PDFName, PDFString, type PDFRef } from 'pdf-lib';

const u16 = (v: number) => [(v >> 8) & 0xff, v & 0xff];
const u32 = (v: number) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
function bytes(...parts: Array<number[] | Uint8Array>): Uint8Array {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
const ascii = (text: string) => Array.from(text, (c) => c.charCodeAt(0));

/** A rectangle `[x0, y0, x1, y1]` in font units. */
export type Rect = readonly [number, number, number, number];
export const BOX: Rect = [100, 0, 900, 700];
/** BOX in ems, as a control box. */
export const BOX_EM = [0.1, 0, 0.9, 0.7] as const;

// ----- TrueType -----

/** A `glyf` entry: one closed contour around `rect`. */
export function trueTypeBox([x0, y0, x1, y1]: Rect = BOX): Uint8Array {
  const points = [[x0, y0], [x0, y1], [x1, y1], [x1, y0]];
  const deltas = points.map(([x, y], i) => [x! - (points[i - 1]?.[0] ?? 0), y! - (points[i - 1]?.[1] ?? 0)]);
  return bytes(
    u16(1), u16(x0), u16(y0), u16(x1), u16(y1), // one contour, bounding box
    u16(3), u16(0), // its last point, no instructions
    [1, 1, 1, 1], // four points on the curve, coordinates as words
    deltas.flatMap(([dx]) => u16(dx! & 0xffff)),
    deltas.flatMap(([, dy]) => u16(dy! & 0xffff)),
  );
}

/**
 * A `glyf` entry made of glyph `component`, unmoved. `contours` is the
 * contour count written: -1 by the specification, though FreeType takes any
 * negative count for a composite and pdf.js only -1.
 */
export function trueTypeComposite(component: number, contours = -1): Uint8Array {
  return bytes(
    u16(contours & 0xffff), u16(BOX[0]), u16(BOX[1]), u16(BOX[2]), u16(BOX[3]),
    u16(0x0003), u16(component), u16(0), u16(0), // arguments are words and offsets; no more components
  );
}

/**
 * A TrueType font program holding `glyphs` (`glyf` entries; glyph 0 should
 * be empty), 1000 units to the em.
 *
 * - `loca` replaces the offsets the entries would have, to make ranges
 *   that overlap or run backwards.
 * - `cmap` maps character codes to glyphs, for use as a simple font; a
 *   CID-keyed font needs none. `macCmap` adds a Macintosh subtable
 *   (format 0) with a mapping of its own.
 * - `subtables` writes the `cmap` out subtable by subtable instead, in the
 *   order given: each a platform, an encoding and a mapping (format 4, or
 *   format 0 for platform 1).
 * - `names` names glyphs in a `post` table of format 2 (the rest are
 *   `.notdef`); without it the table is of format 3, which names none.
 * - `bearings` replaces the left side bearings, which are otherwise each
 *   glyph's `xMin`, as font tools write them.
 */
export function trueTypeFont(
  glyphs: Uint8Array[],
  options: {
    loca?: number[]; cmap?: Record<number, number>; macCmap?: Record<number, number>; bearings?: number[];
    subtables?: Array<{ platform: number; encoding: number; map: Record<number, number> }>; names?: Record<number, string>;
  } = {},
): Uint8Array {
  const padded = glyphs.map((glyph) => bytes(glyph, new Array<number>((4 - (glyph.length % 4)) % 4).fill(0)));
  const offsets = [0];
  for (const glyph of padded) offsets.push(offsets.at(-1)! + glyph.length);
  const count = glyphs.length;
  const bearings = options.bearings ?? glyphs.map((glyph) => (glyph.length >= 4 ? (glyph[2]! << 8) | glyph[3]! : 0));
  const tables: Record<string, Uint8Array> = {
    head: bytes(
      u32(0x00010000), u32(0x00010000), u32(0), u32(0x5f0f3cf5), u16(0), u16(1000),
      new Array<number>(16).fill(0), // created, modified
      u16(0), u16(0), u16(1000), u16(1000), // bounding box
      u16(0), u16(8), u16(2), u16(1), u16(0), // style, smallest size, direction, long `loca`, glyph format
    ),
    hhea: bytes(
      u32(0x00010000), u16(800), u16(-200 & 0xffff), u16(0), u16(1000), u16(0), u16(0), u16(1000),
      u16(1), u16(0), u16(0), new Array<number>(8).fill(0), u16(0), u16(count),
    ),
    maxp: bytes(u32(0x00010000), u16(count), u16(4), u16(1), u16(4), u16(1), u16(2), new Array<number>(12).fill(0), u16(1), u16(1)),
    hmtx: bytes(...bearings.map((bearing) => [...u16(1000), ...u16(bearing & 0xffff)])),
    loca: bytes(...(options.loca ?? offsets).map(u32)),
    glyf: bytes(...padded),
    post: bytes(u32(0x00030000), new Array<number>(28).fill(0)),
  };
  // A format 4 subtable: a segment per code, then the closing one.
  const format4 = (map: Record<number, number>) => {
    const codes = Object.keys(map).map(Number).sort((a, b) => a - b);
    const segments = [...codes.map((code) => ({ code, delta: (map[code]! - code) & 0xffff })), { code: 0xffff, delta: 1 }];
    const n = segments.length;
    return bytes(
      u16(4), u16(16 + n * 8), u16(0), u16(n * 2), u16(0), u16(0), u16(0),
      segments.flatMap((s) => u16(s.code)), u16(0),
      segments.flatMap((s) => u16(s.code)),
      segments.flatMap((s) => u16(s.delta)),
      segments.flatMap(() => u16(0)),
    );
  };
  const format0 = (map: Record<number, number>) => bytes(u16(0), u16(262), u16(0), Array.from({ length: 256 }, (_, code) => map[code] ?? 0));
  if (options.names) {
    const own = Object.values(options.names);
    const indices = Array.from({ length: count }, (_, glyph) => (options.names![glyph] === undefined ? 0 : 258 + own.indexOf(options.names![glyph]!)));
    tables.post = bytes(u32(0x00020000), new Array<number>(28).fill(0), u16(count), indices.flatMap(u16), own.flatMap((name) => [name.length, ...ascii(name)]));
  }
  if (options.subtables) {
    const data = options.subtables.map((subtable) => (subtable.platform === 1 ? format0(subtable.map) : format4(subtable.map)));
    let at = 4 + 8 * data.length;
    const records = options.subtables.flatMap((subtable, i) => {
      const record = [...u16(subtable.platform), ...u16(subtable.encoding), ...u32(at)];
      at += data[i]!.length;
      return record;
    });
    tables.cmap = bytes(u16(0), u16(data.length), records, ...data);
  } else if (options.cmap) {
    // One format 4 subtable for Windows Unicode.
    const subtable = format4(options.cmap);
    if (options.macCmap) {
      const mac = format0(options.macCmap);
      tables.cmap = bytes(u16(0), u16(2), u16(1), u16(0), u32(20), u16(3), u16(1), u32(20 + mac.length), mac, subtable);
    } else {
      tables.cmap = bytes(u16(0), u16(1), u16(3), u16(1), u32(12), subtable);
    }
  }
  const tags = Object.keys(tables).sort();
  let offset = 12 + tags.length * 16;
  const directory: number[] = [];
  const body: Uint8Array[] = [];
  for (const tag of tags) {
    const data = tables[tag]!;
    directory.push(...ascii(tag), ...u32(0), ...u32(offset), ...u32(data.length));
    const pad = (4 - (data.length % 4)) % 4;
    body.push(data, new Uint8Array(pad));
    offset += data.length + pad;
  }
  return bytes(u32(0x00010000), u16(tags.length), u16(0), u16(0), u16(0), directory, ...body);
}

// ----- charstrings -----

/** A charstring as numbers and operator names; a `Uint8Array` is written as it is. */
export type Charstring = Array<number | string | Uint8Array>;

const TYPE2_OPS: Record<string, number[]> = {
  hstem: [1], vstem: [3], vmoveto: [4], rlineto: [5], hlineto: [6], vlineto: [7], rrcurveto: [8], callsubr: [10], return: [11],
  endchar: [14], hstemhm: [18], hintmask: [19], cntrmask: [20], rmoveto: [21], hmoveto: [22], vstemhm: [23], rcurveline: [24],
  rlinecurve: [25], vvcurveto: [26], hhcurveto: [27], callgsubr: [29], vhcurveto: [30], hvcurveto: [31],
  dup: [12, 27], exch: [12, 28], drop: [12, 18], roll: [12, 30], random: [12, 23],
  hflex: [12, 34], flex: [12, 35], hflex1: [12, 36], flex1: [12, 37],
};
const TYPE1_OPS: Record<string, number[]> = {
  hstem: [1], vstem: [3], vmoveto: [4], rlineto: [5], hlineto: [6], vlineto: [7], rrcurveto: [8], closepath: [9], callsubr: [10],
  return: [11], hsbw: [13], endchar: [14], rmoveto: [21], hmoveto: [22], seac: [12, 6], sbw: [12, 7], div: [12, 12],
  callothersubr: [12, 16], pop: [12, 17], setcurrentpoint: [12, 33],
};

function charstring(program: Charstring, ops: Record<string, number[]>, type1: boolean): number[] {
  const out: number[] = [];
  for (const item of program) {
    if (item instanceof Uint8Array) out.push(...item);
    else if (typeof item === 'string') {
      const code = ops[item];
      if (!code) throw new Error(`unknown charstring operator ${item}`);
      out.push(...code);
    } else if (item >= -107 && item <= 107) out.push(item + 139);
    else if (item >= 108 && item <= 1131) out.push(247 + ((item - 108) >> 8), (item - 108) & 0xff);
    else if (item >= -1131 && item <= -108) out.push(251 + ((-item - 108) >> 8), (-item - 108) & 0xff);
    else if (type1) out.push(255, ...u32(item >>> 0));
    else out.push(28, ...u16(item & 0xffff));
  }
  return out;
}

/** A Type 2 charstring that draws `rect`, without an `endchar`. */
export const type2Box = ([x0, y0, x1, y1]: Rect = BOX): Charstring =>
  [x0, y0, 'rmoveto', x1 - x0, 0, 'rlineto', 0, y1 - y0, 'rlineto', x0 - x1, 0, 'rlineto'];

/** A Type 1 charstring that draws `rect`, without an `endchar`. */
export const type1Box = ([x0, y0, x1, y1]: Rect = BOX): Charstring =>
  [0, 1000, 'hsbw', x0, y0, 'rmoveto', x1 - x0, 0, 'rlineto', 0, y1 - y0, 'rlineto', x0 - x1, 0, 'rlineto', 'closepath'];

// ----- CFF -----

function index(entries: number[][]): number[] {
  if (entries.length === 0) return [0, 0];
  const offsets = [1];
  for (const entry of entries) offsets.push(offsets.at(-1)! + entry.length);
  return [...u16(entries.length), 2, ...offsets.flatMap(u16), ...entries.flat()];
}

/** A dictionary operand written in five bytes, so offsets can be filled in once sizes are known. */
const int5 = (value: number) => [29, ...u32(value >>> 0)];

/**
 * A bare CFF font program. `glyphs` are Type 2 charstrings, named `A`,
 * `B`, ... after an empty `.notdef`; `subrs` its local subroutines.
 */
export function cffFont(glyphs: Charstring[], subrs: Charstring[] = [], options: { topDict?: number[] } = {}): Uint8Array {
  const charStrings = index([[139, 14], ...glyphs.map((glyph) => charstring(glyph, TYPE2_OPS, false))]);
  const localSubrs = index(subrs.map((subr) => charstring(subr, TYPE2_OPS, false)));
  // String identifiers 34 on are `A`, `B`, ...
  const charset = [0, ...glyphs.flatMap((_, i) => u16(34 + i))];
  const privateDict = subrs.length > 0 ? [...int5(6), 19] : [];
  const header = [1, 0, 4, 4];
  const names = index([ascii('Fix')]);
  const topSize = 5 + 1 + 5 + 1 + 5 + 5 + 1 + (options.topDict?.length ?? 0);
  const strings = index([]);
  const globalSubrs = index([]);
  const start = header.length + names.length + (2 + 1 + 4 + topSize) + strings.length + globalSubrs.length;
  const charsetAt = start;
  const charStringsAt = charsetAt + charset.length;
  const privateAt = charStringsAt + charStrings.length;
  const topDict = [
    ...int5(charsetAt), 15, ...int5(charStringsAt), 17, ...int5(privateDict.length), ...int5(privateAt), 18, ...(options.topDict ?? []),
  ];
  return bytes(header, names, index([topDict]), strings, globalSubrs, charset, charStrings, privateDict, localSubrs);
}

/** A real number as a CFF dictionary operand: its decimal digits in nibbles. */
function real(text: string): number[] {
  const nibbles = [...text].map((c) => (c === '.' ? 10 : c === '-' ? 14 : Number(c)));
  nibbles.push(15);
  if (nibbles.length % 2) nibbles.push(15);
  const out = [30];
  for (let i = 0; i < nibbles.length; i += 2) out.push((nibbles[i]! << 4) | nibbles[i + 1]!);
  return out;
}

/** A /FontMatrix entry of a CFF dictionary: `[scale 0 0 scale 0 0]`, the scale written as `text`. */
export const cffMatrix = (text: string): number[] => [...real(text), 139, 139, ...real(text), 139, 139, 12, 7];

/**
 * A bare CID-keyed CFF font program, as Ghostscript writes a
 * /CIDFontType0C: `glyphs` are Type 2 charstrings, CIDs 1, 2, ... after an
 * empty CID 0, all in one Font DICT. `top` and `fd` are extra bytes for the
 * Top DICT and that Font DICT (a `cffMatrix`, say). With `fds` the font has
 * a Font DICT for each entry, and `select` says which a glyph takes, as an
 * FDSelect of format 3 does: `[first glyph, Font DICT]` for each range, in
 * order, the last running to the last glyph.
 */
export function cidCffFont(
  glyphs: Charstring[], options: { top?: number[]; fd?: number[]; fds?: number[][]; select?: Array<readonly [number, number]> } = {},
): Uint8Array {
  const charStrings = index([[139, 14], ...glyphs.map((glyph) => charstring(glyph, TYPE2_OPS, false))]);
  const charset = [0, ...glyphs.flatMap((_, i) => u16(i + 1))];
  const fdSelect = options.select
    ? [3, ...u16(options.select.length), ...options.select.flatMap(([first, dict]) => [...u16(first), dict]), ...u16(glyphs.length + 1)]
    : [0, ...new Array<number>(glyphs.length + 1).fill(0)];
  const fdArray = index(options.fds ?? [options.fd ?? []]);
  const header = [1, 0, 4, 4];
  const names = index([ascii('Fix')]);
  // The registry and ordering, string identifiers 391 and 392.
  const strings = index([ascii('Adobe'), ascii('Identity')]);
  const globalSubrs = index([]);
  const ros = [...int5(391), ...int5(392), 139, 12, 30];
  const topSize = ros.length + 4 * 5 + 1 + 1 + 2 + 2 + (options.top?.length ?? 0);
  const start = header.length + names.length + (2 + 1 + 4 + topSize) + strings.length + globalSubrs.length;
  const charsetAt = start;
  const fdSelectAt = charsetAt + charset.length;
  const charStringsAt = fdSelectAt + fdSelect.length;
  const fdArrayAt = charStringsAt + charStrings.length;
  const topDict = [
    ...ros, ...int5(charsetAt), 15, ...int5(charStringsAt), 17, ...int5(fdArrayAt), 12, 36, ...int5(fdSelectAt), 12, 37, ...(options.top ?? []),
  ];
  return bytes(header, names, index([topDict]), strings, globalSubrs, charset, fdSelect, charStrings, fdArray);
}

// ----- Type 1 -----

function encrypt(plain: number[], key: number): number[] {
  let r = key;
  return plain.map((byte) => {
    const cipher = byte ^ (r >> 8);
    r = ((cipher + r) * 52845 + 22719) & 0xffff;
    return cipher;
  });
}

/** A Type 1 font program and the three lengths its /FontFile stream declares. */
export interface Type1Font {
  program: Uint8Array;
  lengths: { Length1: number; Length2: number; Length3: number };
}

/** The clear text a Type 1 program from `type1Font` starts with, up to `eexec`. */
export const TYPE1_CLEAR_TEXT = [
  '%!PS-AdobeFont-1.0: Fix 001.000',
  '11 dict begin',
  '/FontInfo 1 dict dup begin /FullName (Fix) readonly def end readonly def',
  '/FontName /Fix def',
  '/PaintType 0 def',
  '/FontType 1 def',
  '/FontMatrix [0.001 0 0 0.001 0 0] readonly def',
  '/Encoding StandardEncoding def',
  '/FontBBox {0 0 1000 1000} readonly def',
  'currentdict end',
  'currentfile eexec\n',
].join('\n');

/** What a private dictionary from `type1Font` holds before its /Subrs. */
export const TYPE1_PRIVATE_START = 'dup /Private 8 dict dup begin\n'
  + '/RD {string currentfile exch readstring pop} executeonly def\n/ND {noaccess def} executeonly def\n/NP {noaccess put} executeonly def\n'
  + '/BlueValues [] def\n/MinFeature {16 16} def\n/password 5839 def\n';
/** And what it ends with, after its /CharStrings. */
export const TYPE1_PRIVATE_END = 'end\nreadonly put\nnoaccess put\ndup /FontName get exch definefont pop\nmark currentfile closefile\n';

/** A Type 1 charstring as a private dictionary holds it: its encrypted length, `RD`, and the bytes. */
export function type1Binary(program: Charstring): Uint8Array {
  const data = encrypt([0, 0, 0, 0, ...charstring(program, TYPE1_OPS, true)], 4330);
  return bytes(ascii(`${data.length} RD `), data);
}

/** A /CharStrings dictionary of `glyphs`, by name. */
export function type1CharStrings(glyphs: Record<string, Charstring>): Uint8Array {
  return bytes(
    ascii(`2 index /CharStrings ${Object.keys(glyphs).length} dict dup begin\n`),
    ...Object.entries(glyphs).flatMap(([name, program]) => [ascii(`/${name} `), type1Binary(program), ascii(' ND\n')]),
    ascii('end\n'),
  );
}

/** A Type 1 font program from its clear text and the parts of its private dictionary, which are encrypted. */
export function type1Program(clearText: string, privateParts: Array<string | Uint8Array>): Type1Font {
  const clear = ascii(clearText);
  const priv = privateParts.flatMap((part) => (typeof part === 'string' ? ascii(part) : Array.from(part)));
  const encrypted = encrypt([0, 0, 0, 0, ...priv], 55665);
  const trailer = ascii(`\n${`${'0'.repeat(64)}\n`.repeat(8)}cleartomark\n`);
  return {
    program: bytes(clear, encrypted, trailer),
    lengths: { Length1: clear.length, Length2: encrypted.length, Length3: trailer.length },
  };
}

/**
 * A Type 1 font program. `glyphs` are Type 1 charstrings by glyph name
 * (give `.notdef` first, as fonts do); `subrs` its subroutines.
 */
export function type1Font(glyphs: Record<string, Charstring>, subrs: Charstring[] = []): Type1Font {
  return type1Program(TYPE1_CLEAR_TEXT, [
    TYPE1_PRIVATE_START,
    `/Subrs ${subrs.length} array\n`,
    ...subrs.flatMap((subr, i) => [`dup ${i} `, type1Binary(subr), ' NP\n']),
    'ND\n',
    type1CharStrings(glyphs),
    TYPE1_PRIVATE_END,
  ]);
}

/**
 * `font` with its encrypted part written in hexadecimal, as Ghostscript
 * embeds a Type 1 program in a PDF 1.1 file: `wrap` digits to a line.
 * `mark` rewrites the digits (to plant a byte that is not one, say).
 */
export function type1Hex(font: Type1Font, options: { wrap?: number; lower?: boolean; mark?: (hex: string) => string } = {}): Type1Font {
  const { Length1, Length2, Length3 } = font.lengths;
  let digits = Array.from(font.program.subarray(Length1, Length1 + Length2), (byte) => byte.toString(16).padStart(2, '0')).join('');
  if (!options.lower) digits = digits.toUpperCase();
  digits = (options.mark ?? ((hex) => hex))(digits);
  const lines = digits.match(new RegExp(`.{1,${options.wrap ?? 64}}`, 'gs')) ?? [];
  const hex = ascii(lines.join('\n'));
  return {
    program: bytes(Array.from(font.program.subarray(0, Length1)), hex, Array.from(font.program.subarray(Length1 + Length2))),
    lengths: { Length1, Length2: hex.length, Length3 },
  };
}

// ----- PDF font dictionaries -----

type Doc = PDFDocument;
const object = (doc: Doc, entries: Record<string, unknown>) => doc.context.register(doc.context.obj(entries as never));
const fontFile = (doc: Doc, program: Uint8Array, dict: Record<string, unknown> = {}) =>
  doc.context.register(doc.context.stream(program, dict as never));
const descriptor = (doc: Doc, name: string, flags: number, file: Record<string, PDFRef>) => object(doc, {
  Type: 'FontDescriptor', FontName: name, Flags: flags, FontBBox: [0, -200, 1000, 800], ItalicAngle: 0, Ascent: 800, Descent: -200,
  CapHeight: 700, StemV: 80, ...file,
});

/**
 * A CID-keyed font over a TrueType program: the two-byte code `<0001>`
 * shows glyph 1, or with `cidToGid` the glyph that array gives CID 1.
 */
export function cidTrueTypeFont(doc: Doc, program: Uint8Array, cidToGid?: number[]): PDFRef {
  const descendant = object(doc, {
    Type: 'Font', Subtype: 'CIDFontType2', BaseFont: 'FixTT',
    CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0 },
    DW: 1000, CIDToGIDMap: cidToGid ? doc.context.register(doc.context.stream(Uint8Array.from(cidToGid.flatMap((gid) => u16(gid))))) : 'Identity',
    FontDescriptor: descriptor(doc, 'FixTT', 4, { FontFile2: fontFile(doc, program) }),
  });
  return object(doc, { Type: 'Font', Subtype: 'Type0', BaseFont: 'FixTT', Encoding: 'Identity-H', DescendantFonts: [descendant] });
}

/**
 * A simple font over a TrueType program with a `cmap`: the code of a mapped
 * character shows its glyph. Nonsymbolic and in /WinAnsiEncoding, unless
 * `over` gives other /Flags, another /Encoding (`null` for none) or a
 * /ToUnicode that maps codes to characters.
 */
export function simpleTrueTypeFont(
  doc: Doc, program: Uint8Array, over: { flags?: number; encoding?: unknown; toUnicode?: Record<number, number>; subtype?: string } = {},
): PDFRef {
  const hex = (value: number, digits: number) => value.toString(16).toUpperCase().padStart(digits, '0');
  const pairs = Object.entries(over.toUnicode ?? {}).map(([code, unicode]) => `<${hex(Number(code), 2)}> <${hex(unicode, 4)}>`);
  const toUnicode = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /Adobe-Identity-UCS def /CMapType 2 def\n`
    + `1 begincodespacerange <00> <FF> endcodespacerange\n${pairs.length} beginbfchar\n${pairs.join('\n')}\nendbfchar\nendcmap end end`;
  return object(doc, {
    Type: 'Font', Subtype: over.subtype ?? 'TrueType', BaseFont: 'FixTT', FirstChar: 0, LastChar: 255, Widths: new Array<number>(256).fill(1000),
    ...(over.encoding === null ? {} : { Encoding: over.encoding ?? 'WinAnsiEncoding' }),
    ...(over.toUnicode ? { ToUnicode: fontFile(doc, new TextEncoder().encode(toUnicode)) } : {}),
    FontDescriptor: descriptor(doc, 'FixTT', over.flags ?? 32, { FontFile2: fontFile(doc, program) }),
  });
}

/** A CID-keyed font over a bare CID-keyed CFF program from `cidCffFont`: the two-byte code `<0001>` shows CID 1. */
export function cidCffFontDict(doc: Doc, program: Uint8Array): PDFRef {
  const descendant = object(doc, {
    Type: 'Font', Subtype: 'CIDFontType0', BaseFont: 'Fix',
    CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0 },
    DW: 1000, FontDescriptor: descriptor(doc, 'Fix', 4, { FontFile3: fontFile(doc, program, { Subtype: 'CIDFontType0C' }) }),
  });
  return object(doc, { Type: 'Font', Subtype: 'Type0', BaseFont: 'Fix', Encoding: 'Identity-H', DescendantFonts: [descendant] });
}

/** A simple font over a bare CFF program from `cffFont`: `(A)` shows its first glyph. */
export function type1CFont(doc: Doc, program: Uint8Array): PDFRef {
  return object(doc, {
    Type: 'Font', Subtype: 'Type1', BaseFont: 'Fix', FirstChar: 65, LastChar: 90, Widths: new Array<number>(26).fill(1000),
    Encoding: 'WinAnsiEncoding', FontDescriptor: descriptor(doc, 'Fix', 32, { FontFile3: fontFile(doc, program, { Subtype: 'Type1C' }) }),
  });
}

/** A simple font over a Type 1 program from `type1Font`: `(A)` shows its glyph `A`. */
export function type1FontDict(doc: Doc, font: Type1Font): PDFRef {
  return object(doc, {
    Type: 'Font', Subtype: 'Type1', BaseFont: 'Fix', FirstChar: 65, LastChar: 90, Widths: new Array<number>(26).fill(1000),
    Encoding: 'WinAnsiEncoding', FontDescriptor: descriptor(doc, 'Fix', 32, { FontFile: fontFile(doc, font.program, font.lengths) }),
  });
}

/**
 * A simple embedded font for tests that only need text with outlines:
 * every letter, digit and `.` shows one rectangle, `rect`.
 */
export function boxTextFont(doc: Doc, rect: Rect = BOX): PDFRef {
  const cmap: Record<number, number> = {};
  for (const char of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.') cmap[char.charCodeAt(0)] = 1;
  return simpleTrueTypeFont(doc, trueTypeFont([new Uint8Array(0), trueTypeBox(rect)], { cmap }));
}

/** A non-embedded Helvetica, which pdf.js has no outlines for. */
export const helveticaFont = (doc: Doc): PDFRef =>
  object(doc, { Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' });

/** A stream of `doc`, as an indirect object. */
export const fontPageStream = (doc: Doc, content: string, dict: Record<string, unknown> = {}): PDFRef =>
  doc.context.register(doc.context.stream(content, dict as never));

/** One 600 by 800 page running `content` against the /Resources `resources` builds, saved as an upload. */
export async function fontPagePdf(content: string, resources: (doc: Doc) => Record<string, unknown>): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  page.node.set(PDFName.of('Contents'), fontPageStream(doc, content));
  page.node.set(PDFName.of('Resources'), doc.context.obj(resources(doc) as never));
  return doc.save({ useObjectStreams: false, updateFieldAppearances: false });
}
