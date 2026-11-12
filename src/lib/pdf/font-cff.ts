/**
 * A Compact Font Format program read as FreeType reads it: the tables that
 * lead to a glyph's charstring, its subroutines and its matrix
 * (font-outline.ts says why FreeType's reading is the one that matters; the
 * charstring itself is font-charstring.ts).
 *
 * This follows FreeType 2.13 (`src/cff/cffload.c`, `cffparse.c`,
 * `cffobjs.c`, `cffgload.c`), bare or inside an OpenType wrapper:
 *
 * - an INDEX entry runs to the next offset that is not zero; a subroutine's
 *   bytes are cut to offsets that never run backwards or past the INDEX;
 * - a dictionary operator takes its operands from the bottom of the stack;
 * - a glyph's subroutines and matrix are those of the font dictionary
 *   `FDSelect` gives it, and a glyph `FDSelect` sends to a dictionary that
 *   does not exist fails;
 * - a CID-keyed font's dictionary matrix is multiplied into the top one
 *   when both are given, and stands alone when only it is.
 *
 * FreeType refuses to open some programs pdf.js draws from (a known
 * operator with no operand, a predefined charset smaller than the font, an
 * INDEX that runs past the file). What a viewer built on it then shows in
 * the font's place is not modelled, so such a program is not read
 * (`FontProgramError`), like one in a form this reader does not follow:
 * charstrings of type 1, multiple masters, CFF2, a matrix FreeType would
 * replace or could only store roughly.
 */

import { charstringPath, type CharstringFont } from './font-charstring';
import {
  FONT_READ_STEP_BUDGET, FontProgramError, GlyphLoadFailure, plainFontMatrix, type FontReadBudget, type GlyphPath, type Matrix,
} from './font-outline';
import { CFF_STANDARD_STRINGS, STANDARD_ENCODING_SIDS } from './font-standard-names';

/** FreeType's `CFF_MAX_STACK_DEPTH`. */
const DICT_STACK = 96;
/** FreeType's `CFF_MAX_CID_FONTS`. */
const MAX_FONT_DICTS = 256;
const NO_CID = 0xffff;
/** Glyphs the predefined charsets (ISOAdobe, Expert, ExpertSubset) hold. */
const PREDEFINED_CHARSET_GLYPHS = [229, 166, 87] as const;

const unreadable = (what: string): never => {
  throw new FontProgramError(`a CFF font program FreeType does not open, or this reader does not follow: ${what}`);
};

/** An INDEX as `cff_index_init` reads its header. */
interface Index {
  start: number;
  count: number;
  offSize: number;
  dataOffset: number;
  dataSize: number;
  /** Where the stream stands after the INDEX. */
  end: number;
}

/** What a top or font dictionary holds, of what this reader needs. */
interface FontDict {
  charstringType: number;
  matrix: Matrix | null;
  charset: number;
  encoding: number;
  charStrings: number;
  privateSize: number;
  privateOffset: number;
  cidRegistry: number;
  fdArray: number;
  fdSelect: number;
  /** Local subroutines, each a range of the program's bytes. */
  subrs: Uint8Array[];
}

// Top dictionary operators FreeType knows that take one or more numbers
// (cfftoken.h); 12 xx operators are 0x100 | xx. A known operator with no
// operand fails the font.
const TOP_NUMBER_OPS = new Set([
  0, 1, 0x100, 2, 3, 4, 0x101, 0x102, 0x103, 0x104, 0x105, 0x106, 13, 0x108, 15, 16, 17, 0x114, 0x115, 0x116,
  0x11f, 0x120, 0x121, 0x122, 0x123, 0x124, 0x125, 0x126, 0x127,
]);
const PRIVATE_NUMBER_OPS = new Set([0x109, 0x10a, 0x10b, 10, 11, 0x10e, 0x10f, 0x110, 0x111, 0x112, 0x113, 19, 20, 21]);

/** A CFF font program, read as FreeType's CFF driver reads it. */
export class CffProgram {
  private readonly data: Uint8Array;
  private readonly base: number;
  private readonly sfntUnitsPerEm: number | undefined;
  private readonly top: FontDict;
  private readonly charStrings: Index;
  private readonly globalSubrs: Uint8Array[];
  private readonly strings: Uint8Array[];
  private readonly fontDicts: FontDict[] = [];
  private readonly fdSelect: { format: number; at: number; size: number } | null = null;
  /** String (or character) identifier of each glyph; null for a predefined Expert charset. */
  private readonly sids: Uint16Array | null = null;

  /** Charstrings in the program, which is the last glyph index FreeType loads plus one. */
  readonly glyphCount: number;
  readonly cidKeyed: boolean;

  /**
   * `data` holds the program from `base` on. `sfntUnitsPerEm` is the `head`
   * table's value when the program sits in an OpenType wrapper, whose glyphs
   * FreeType scales by it.
   */
  constructor(data: Uint8Array, base = 0, sfntUnitsPerEm?: number) {
    this.data = data;
    this.base = base;
    this.sfntUnitsPerEm = sfntUnitsPerEm;
    if (base + 4 > data.length) unreadable('a header cut short');
    const headerSize = data[base + 2]!;
    if (data[base] !== 1 || headerSize < 4 || data[base + 3]! > 4) unreadable('not a version 1 header');
    if (base + headerSize > data.length) unreadable('a header cut short');

    const names = this.index(base + headerSize);
    if (names.count > 1 && names.dataSize < names.count) unreadable('a Name INDEX too small for its fonts');
    const topDicts = this.index(names.end);
    const strings = this.index(topDicts.end);
    const globalSubrs = this.index(strings.end);
    if (names.count > topDicts.count) unreadable('fewer Top DICTs than fonts');
    if (sfntUnitsPerEm !== undefined && names.count > 1) unreadable('several fonts in an OpenType wrapper');
    if (topDicts.count === 0) unreadable('no Top DICT');
    this.strings = this.pointers(strings);
    this.globalSubrs = this.pointers(globalSubrs);

    this.top = this.fontDict(this.element(topDicts, 0) ?? unreadable('a Top DICT past the end of the file'));
    this.cidKeyed = this.top.cidRegistry !== NO_CID;
    if (this.top.charStrings === 0) unreadable('no CharStrings');
    this.charStrings = this.index(this.position(this.top.charStrings));
    this.glyphCount = this.charStrings.count;
    if (this.top.charstringType !== 2) unreadable('charstrings that are not Type 2');

    if (this.cidKeyed) {
      const fdArray = this.index(this.position(this.top.fdArray));
      if (fdArray.count > MAX_FONT_DICTS) unreadable('more font dictionaries than FreeType holds');
      for (let i = 0; i < fdArray.count; i++) {
        const dict = this.fontDict(this.element(fdArray, i) ?? unreadable('a Font DICT past the end of the file'));
        if (dict.charstringType !== 2) unreadable('charstrings that are not Type 2');
        this.fontDicts.push(dict);
      }
      this.fdSelect = this.loadFdSelect(this.position(this.top.fdSelect));
    }
    if (this.glyphCount > 0) {
      this.sids = this.loadCharset();
      if (!this.cidKeyed) this.checkEncoding();
    }
  }

  // ----- the stream -----

  /** `base + offset` as a place FreeType can seek to. */
  private position(offset: number): number {
    const at = this.base + offset;
    if (offset < 0 || at > this.data.length) unreadable('an offset outside the file');
    return at;
  }

  private byte(at: number): number {
    if (at >= this.data.length) unreadable('a table cut short');
    return this.data[at]!;
  }

  private u16(at: number): number {
    if (at + 2 > this.data.length) unreadable('a table cut short');
    return (this.data[at]! << 8) | this.data[at + 1]!;
  }

  private offsetAt(index: Index, entry: number): number {
    let at = index.start + 3 + entry * index.offSize;
    let value = 0;
    for (let i = 0; i < index.offSize; i++) value = value * 256 + this.byte(at++);
    return value;
  }

  /** `cff_index_init`. */
  private index(start: number): Index {
    const count = this.u16(start);
    if (count === 0) return { start, count, offSize: 0, dataOffset: 0, dataSize: 0, end: start + 2 };
    const offSize = this.byte(start + 2);
    if (offSize < 1 || offSize > 4) unreadable('an INDEX with an offset size outside 1 to 4');
    const tableSize = (count + 1) * offSize;
    const index: Index = { start, count, offSize, dataOffset: start + 3 + tableSize, dataSize: 0, end: 0 };
    const last = this.offsetAt(index, count);
    if (last === 0) unreadable('an INDEX whose last offset is 0');
    index.dataSize = last - 1;
    index.end = index.dataOffset + index.dataSize;
    if (index.end > this.data.length) unreadable('an INDEX that runs past the end of the file');
    return index;
  }

  /** `cff_index_get_pointers`: every entry's bytes, cut to offsets that never run backwards or past the data. */
  private pointers(index: Index): Uint8Array[] {
    const out: Uint8Array[] = [];
    if (index.count === 0) return out;
    // The first offset is taken as 1 whatever it says.
    let current = 0;
    for (let n = 1; n <= index.count; n++) {
      const raw = this.offsetAt(index, n);
      let next = raw === 0 ? index.dataSize : raw - 1;
      if (next < current) next = current;
      else if (next > index.dataSize) next = index.dataSize;
      out.push(this.data.subarray(index.dataOffset + current, index.dataOffset + next));
      current = next;
    }
    return out;
  }

  /**
   * `cff_index_access_element`: one entry's bytes, which run to the next
   * offset that is not zero; undefined when the INDEX has no such entry.
   */
  private element(index: Index, entry: number): Uint8Array | undefined {
    if (entry < 0 || entry >= index.count) return undefined;
    const first = this.offsetAt(index, entry);
    let next = 0;
    if (first !== 0) {
      do {
        entry++;
        next = this.offsetAt(index, entry);
      } while (next === 0 && entry < index.count);
    }
    const size = this.data.length;
    if (next > size + 1 || index.dataOffset > size - next + 1) next = size - index.dataOffset + 1;
    if (first === 0 || next <= first) return new Uint8Array(0);
    return this.data.subarray(index.dataOffset + first - 1, index.dataOffset + next - 1);
  }

  // ----- dictionaries (cffparse.c) -----

  /** An integer operand at `at`; a real number, which FreeType would truncate, is not read. */
  private integer(dict: Uint8Array, at: number): number {
    const v = dict[at]!;
    if (v === 30) return unreadable('a real number where an integer is read');
    // An operand the dictionary ends inside is 0.
    if (v === 28) return at + 3 <= dict.length ? ((dict[at + 1]! << 8) | dict[at + 2]!) << 16 >> 16 : 0;
    if (v === 29) {
      return at + 5 <= dict.length ? ((dict[at + 1]! << 24) | (dict[at + 2]! << 16) | (dict[at + 3]! << 8) | dict[at + 4]!) | 0 : 0;
    }
    if (v < 247) return v - 139;
    if (at + 2 > dict.length) return 0;
    return v < 251 ? (v - 247) * 256 + dict[at + 1]! + 108 : -(v - 251) * 256 - dict[at + 1]! - 108;
  }

  /** A number operand as its value; a real must be a plain decimal. */
  private number(dict: Uint8Array, at: number): number {
    if (dict[at] !== 30) return this.integer(dict, at);
    let text = '';
    for (let p = at + 1; ; p++) {
      if (p >= dict.length) return unreadable('a real number cut short');
      let done = false;
      for (const nibble of [dict[p]! >> 4, dict[p]! & 15]) {
        if (nibble === 15) {
          done = true;
          break;
        }
        if (nibble === 13) return unreadable('a real number with a reserved digit');
        text += nibble < 10 ? String(nibble) : nibble === 10 ? '.' : nibble === 11 ? 'E' : nibble === 12 ? 'E-' : '-';
      }
      if (done) break;
    }
    if (!/^-?(\d+\.?\d*|\.\d+)(E-?\d+)?$/.test(text)) return unreadable('a real number that is not a plain decimal');
    return Number(text);
  }

  /**
   * `cff_parser_run` over a dictionary: `apply` gets each operator with the
   * places of its operands, bottom first.
   */
  private runDict(dict: Uint8Array, stackSize: number, apply: (code: number, operands: number[]) => void): void {
    const stack: number[] = [];
    let p = 0;
    while (p < dict.length) {
      const v = dict[p]!;
      if (v >= 27 && v !== 31 && v !== 255) {
        if (stack.length >= stackSize) unreadable('a dictionary with too many operands');
        stack.push(p);
        if (v === 30) {
          p++;
          for (;;) {
            if (p >= dict.length) return;
            if ((dict[p]! >> 4) === 15 || (dict[p]! & 15) === 15) break;
            p++;
          }
        } else if (v === 28) p += 2;
        else if (v === 29) p += 4;
        else if (v > 246) p += 1;
      } else {
        if (stack.length >= stackSize) unreadable('a dictionary with too many operands');
        let code = v;
        if (v === 12) {
          p++;
          if (p >= dict.length) unreadable('a dictionary that ends inside an operator');
          code = 0x100 | dict[p]!;
        }
        apply(code, stack);
        stack.length = 0;
      }
      p++;
    }
  }

  /** `cff_subfont_load`: a top or font dictionary, with its private dictionary's subroutines. */
  private fontDict(bytes: Uint8Array): FontDict {
    const dict: FontDict = {
      charstringType: 2, matrix: null, charset: 0, encoding: 0, charStrings: 0, privateSize: 0, privateOffset: 0,
      cidRegistry: NO_CID, fdArray: 0, fdSelect: 0, subrs: [],
    };
    this.runDict(bytes, DICT_STACK, (code, operands) => {
      const need = (count: number) => {
        if (operands.length < count) unreadable('a dictionary operator without its operands');
      };
      const first = () => this.integer(bytes, operands[0]!);
      switch (code) {
        case 0x106: need(1); dict.charstringType = first(); break;
        case 15: need(1); dict.charset = first(); break;
        case 16: need(1); dict.encoding = first(); break;
        case 17: need(1); dict.charStrings = first(); break;
        case 0x124: need(1); dict.fdArray = first(); break;
        case 0x125: need(1); dict.fdSelect = first(); break;
        case 18: // Private: size, then offset
          need(2);
          dict.privateSize = first();
          dict.privateOffset = this.integer(bytes, operands[1]!);
          if (dict.privateSize < 0 || dict.privateOffset < 0) unreadable('a Private DICT of negative size or offset');
          break;
        case 0x11e: // ROS
          need(3);
          dict.cidRegistry = first();
          if (dict.cidRegistry < 0 || dict.cidRegistry >= NO_CID) unreadable('a registry FreeType takes for none');
          break;
        case 0x107: // FontMatrix
          need(6);
          // One of two matrices in a CID-keyed font: held in full once multiplied (`glyphMatrix`).
          dict.matrix = plainFontMatrix(operands.slice(0, 6).map((at) => this.number(bytes, at)), true);
          break;
        case 5: need(4); break; // FontBBox
        case 0x118: case 0x11a: return unreadable('a multiple master font');
        default:
          if (TOP_NUMBER_OPS.has(code)) need(1);
      }
    });
    if (dict.cidRegistry === NO_CID) this.loadPrivate(dict);
    return dict;
  }

  /** `cff_load_private_dict`, then the local subroutines it names. */
  private loadPrivate(dict: FontDict): void {
    if (!dict.privateOffset || !dict.privateSize) return;
    const start = this.position(dict.privateOffset);
    if (start + dict.privateSize > this.data.length) unreadable('a Private DICT that runs past the end of the file');
    const bytes = this.data.subarray(start, start + dict.privateSize);
    let subrsOffset = 0;
    this.runDict(bytes, DICT_STACK + 1, (code, operands) => {
      if (!PRIVATE_NUMBER_OPS.has(code)) return;
      if (operands.length < 1) unreadable('a dictionary operator without its operands');
      if (code === 19) subrsOffset = this.integer(bytes, operands[0]!);
    });
    if (subrsOffset !== 0) dict.subrs = this.pointers(this.index(this.position(dict.privateOffset + subrsOffset)));
  }

  /** `CFF_Load_FD_Select`. */
  private loadFdSelect(at: number): { format: number; at: number; size: number } {
    const format = this.byte(at);
    if (format === 0) {
      if (at + 1 + this.glyphCount > this.data.length) unreadable('an FDSelect cut short');
      return { format, at: at + 1, size: this.glyphCount };
    }
    if (format !== 3) unreadable('an FDSelect of an unknown format');
    const ranges = this.u16(at + 1);
    if (ranges === 0) unreadable('an FDSelect with no ranges');
    const size = ranges * 3 + 2;
    if (at + 3 + size > this.data.length) unreadable('an FDSelect cut short');
    // FreeType answers from the last range it found before it looks again,
    // so ranges that do not strictly ascend give answers that depend on the
    // glyphs asked for earlier.
    let previous = this.u16(at + 3);
    for (let i = 0; i < ranges; i++) {
      const limit = this.u16(at + 3 + 2 + i * 3 + 1);
      if (limit <= previous) unreadable('an FDSelect whose ranges do not ascend');
      previous = limit;
    }
    return { format, at: at + 3, size };
  }

  /**
   * `cff_fd_select_get`. FreeType walks a format 3 table from its first
   * range (or from the range it found last); the ranges ascend
   * (`loadFdSelect`), so the range it would stop at is the first that ends
   * past the glyph, which is found here by halving: a table of 65,535
   * ranges asked about as many glyphs is otherwise four thousand million
   * steps nothing charges.
   */
  private fontDictIndex(gid: number): number {
    const select = this.fdSelect;
    if (!select) return 0;
    if (select.format === 0) return this.data[select.at + gid]!;
    // The table: where its first range starts, then for each range its font dictionary and where the next starts.
    const ranges = (select.size - 2) / 3;
    const endOf = (range: number) => this.u16(select.at + 2 + range * 3 + 1);
    if (gid < this.u16(select.at)) return 0;
    let low = 0;
    let high = ranges;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (endOf(middle) > gid) high = middle;
      else low = middle + 1;
    }
    return low < ranges ? this.data[select.at + 2 + low * 3]! : 0;
  }

  /** `cff_charset_load`. */
  private loadCharset(): Uint16Array | null {
    const count = this.glyphCount;
    const offset = this.top.charset;
    if (offset >= 0 && offset <= 2) {
      if (count > PREDEFINED_CHARSET_GLYPHS[offset]!) unreadable('more glyphs than its predefined charset names');
      // ISOAdobe numbers its glyphs as their string identifiers.
      return offset === 0 ? Uint16Array.from({ length: count }, (_, i) => i) : null;
    }
    let at = this.position(offset);
    const format = this.byte(at++);
    const sids = new Uint16Array(count);
    if (format === 0) {
      if (at + (count - 1) * 2 > this.data.length) unreadable('a charset cut short');
      for (let j = 1; j < count; j++, at += 2) sids[j] = this.u16(at);
    } else if (format === 1 || format === 2) {
      let j = 1;
      while (j < count) {
        let sid = this.u16(at);
        at += 2;
        let left: number;
        if (format === 2) {
          left = this.u16(at);
          at += 2;
        } else {
          left = this.byte(at++);
        }
        if (sid > 0xffff - left) left = 0xffff - sid;
        for (let i = 0; j < count && i <= left; i++, j++, sid++) sids[j] = sid;
      }
    } else {
      unreadable('a charset of an unknown format');
    }
    return sids;
  }

  /** `cff_encoding_load`, for what makes it fail: a format it does not know, or a table cut short. */
  private checkEncoding(): void {
    const offset = this.top.encoding;
    if (offset >= 0 && offset <= 1) return;
    if (!this.sids) unreadable('an encoding over a predefined charset');
    let at = this.position(offset);
    const format = this.byte(at++);
    let count = this.byte(at++);
    if ((format & 0x7f) === 0) at += count;
    else if ((format & 0x7f) === 1) at += count * 2;
    else unreadable('an encoding of an unknown format');
    if (at > this.data.length) unreadable('an encoding cut short');
    if (format & 0x80) {
      count = this.byte(at++);
      if (at + count * 3 > this.data.length) unreadable('an encoding cut short');
    }
  }

  // ----- glyphs -----

  /** The font dictionary FreeType loads glyph `gid` with: the top one, or the one `FDSelect` names. */
  private dictFor(gid: number): FontDict {
    if (this.fontDicts.length === 0) return this.top;
    const index = this.fontDictIndex(gid);
    const dict = this.fontDicts[index];
    if (!dict) throw new GlyphLoadFailure('a glyph in a font dictionary the font does not have');
    return dict;
  }

  /** The charstring of the glyph StandardEncoding gives `code`: `cff_lookup_glyph_by_stdcharcode`. */
  private seacComponent(code: number): Uint8Array | undefined {
    if (!this.sids) throw new FontProgramError('a seac in a font with a predefined expert charset');
    const sid = STANDARD_ENCODING_SIDS[code]!;
    const gid = this.sids.indexOf(sid);
    return gid < 0 ? undefined : this.element(this.charStrings, gid);
  }

  /**
   * The outline FreeType loads for glyph index `gid` (not a CID), in the
   * charstring's units; empty for a glyph it fails to load or one past the
   * last. With `flex1AsPdfjs`, the same but for `flex1`, read as pdf.js's
   * outline builder reads it (font-charstring.ts).
   */
  glyphPath(gid: number, budget: FontReadBudget = { steps: FONT_READ_STEP_BUDGET }, flex1AsPdfjs = false): GlyphPath {
    if (!Number.isInteger(gid) || gid < 0 || gid >= this.glyphCount) return [];
    try {
      const dict = this.dictFor(gid);
      const charstring = this.element(this.charStrings, gid);
      if (!charstring) return [];
      const font: CharstringFont = {
        type1: false,
        globalSubrs: this.globalSubrs,
        localSubrs: dict.subrs,
        globalBias: subrBias(this.globalSubrs.length),
        localBias: subrBias(dict.subrs.length),
        seacComponent: (code) => this.seacComponent(code),
        flex1AsPdfjs,
      };
      return charstringPath(charstring, font, budget);
    } catch (err) {
      if (err instanceof GlyphLoadFailure) return [];
      throw err;
    }
  }

  /**
   * The matrix FreeType takes glyph `gid`'s outline to one em by
   * (`cff_face_init`, `cff_slot_load`): the Top DICT's, multiplied by the
   * glyph's Font DICT's in a CID-keyed font, as pdf.js multiplies them too.
   * FreeType rounds the units per em of the Top DICT's matrix to a whole
   * number, then those of the product, so each must be a matrix it keeps
   * (`plainFontMatrix`), whatever the Font DICT's own is.
   */
  glyphMatrix(gid: number): Matrix {
    let matrix = this.top.matrix && plainFontMatrix(this.top.matrix);
    if (this.fontDicts.length > 0) {
      // A glyph FDSelect sends past the last dictionary takes the last one's matrix.
      const sub = this.fontDicts[Math.min(this.fontDictIndex(gid), this.fontDicts.length - 1)]!.matrix;
      if (sub) matrix = plainFontMatrix(matrix ? multiply(matrix, sub) : sub);
    }
    const upm = this.sfntUnitsPerEm;
    if (upm === undefined) return matrix ?? [0.001, 0, 0, 0.001, 0, 0];
    // In an OpenType wrapper `head` gives the scale: a matrix only shapes.
    if (!matrix) return [1 / upm, 0, 0, 1 / upm, 0, 0];
    return wrappedMatrix(matrix, this.top.matrix, upm);
  }

  /**
   * The glyph FreeType loads for character identifier `cid` of a CID-keyed
   * program (`cff_charset_cid_to_gindex`): the first the charset gives it,
   * glyph 0 for CID 0 whatever the charset says, and -1 for one the charset
   * leaves out, which FreeType fails to load. In a program that is not
   * CID-keyed the identifier is the glyph index.
   */
  glyphOfCid(cid: number): number {
    if (!this.cidKeyed || cid === 0) return cid;
    return this.sids ? this.sids.indexOf(cid) : -1;
  }

  /** Each glyph's name, by its index, for the glyphs that have one (`glyphName`). */
  glyphNames(): Array<readonly [number, string]> {
    const names: Array<readonly [number, string]> = [];
    for (let gid = 0; gid < this.glyphCount; gid++) {
      const name = this.glyphName(gid);
      if (name !== undefined) names.push([gid, name] as const);
    }
    return names;
  }

  /** The name the charset gives glyph `gid`, when the font is not CID-keyed and the name can be read. */
  glyphName(gid: number): string | undefined {
    if (this.cidKeyed || !this.sids || gid < 0 || gid >= this.glyphCount) return undefined;
    const sid = this.sids[gid]!;
    if (sid < CFF_STANDARD_STRINGS.length) return CFF_STANDARD_STRINGS[sid];
    const bytes = this.strings[sid - CFF_STANDARD_STRINGS.length];
    if (!bytes) return undefined;
    let name = '';
    for (const byte of bytes) name += String.fromCharCode(byte);
    return name;
  }
}

/**
 * The matrix of a glyph in an OpenType wrapper. FreeType scales by `head`'s
 * units per em, keeps a FontMatrix only as a shape (divided by its fourth
 * term), and for a font dictionary of a CID-keyed font also by the ratio of
 * the top dictionary's units to the dictionary's own.
 */
function wrappedMatrix(matrix: Matrix, top: Matrix | null, unitsPerEm: number): Matrix {
  const unit = Math.abs(matrix[3]);
  // Units per em FreeType derives from the top dictionary, and from the dictionary in use.
  const topUnits = top ? 1 / Math.abs(top[3]) : unitsPerEm;
  const ownUnits = 1 / unit;
  const scale = topUnits / ownUnits / unitsPerEm;
  return [matrix[0] / unit * scale, matrix[1] / unit * scale, matrix[2] / unit * scale, matrix[3] / unit * scale, 0, 0];
}

/** `a` after `b`: the matrix that applies `b`, then `a`. */
function multiply(a: Matrix, b: Matrix): Matrix {
  return [
    a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
    0, 0,
  ];
}

/** `cff_compute_bias` for Type 2 charstrings. */
function subrBias(count: number): number {
  return count < 1240 ? 107 : count < 33900 ? 1131 : 32768;
}
