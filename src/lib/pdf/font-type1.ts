/**
 * A Type 1 font program read as FreeType reads it: where its encrypted
 * part starts, which charstring each glyph name gets, the subroutines and
 * the matrix (font-outline.ts says why FreeType's reading is the one that
 * matters; the charstrings themselves are font-charstring.ts).
 *
 * This follows FreeType 2.13's Type 1 driver (`src/type1/t1parse.c`,
 * `t1load.c`, with the PostScript tokenizer of `src/psaux/psobjs.c`), which
 * does not run the program as PostScript: it walks its tokens and acts on
 * the names it knows. pdf.js walks them by other rules, so the two can take
 * different bytes for one glyph. Here, as in FreeType:
 *
 * - the encrypted part starts after the first `eexec` token, wherever
 *   /Length1 says the clear text ends, and is read as hexadecimal when its
 *   first four bytes are hexadecimal digits (pdf.js asks for eight): the
 *   digits up to the first byte that is neither one nor white space (pdf.js
 *   steps over any such byte and reads on). Ghostscript embeds a program so
 *   in a PDF 1.1 file, which has no Type 1C to write it as;
 * - `/Subrs` and `/CharStrings` count only after `/Private`, and of two
 *   the first is kept; a name's value is skipped as one token, so a name
 *   inside a string, a procedure or another name's value is never a key;
 * - a charstring is the bytes its length counts, starting one byte after
 *   the token that follows the length;
 * - a glyph is found by the first charstring with its name, after `.notdef`
 *   is moved (or added) to the front.
 *
 * FreeType refuses to open a program for many small reasons (a name whose
 * value has the wrong kind, a charstring shorter than its random bytes, a
 * token it cannot skip). What a viewer built on it shows in the font's
 * place is not modelled, so every such program is not read
 * (`FontProgramError`), as is one this reader does not follow: multiple
 * masters, a number written with a radix, a FontMatrix FreeType would
 * store roughly.
 */

import { charstringPath, type CharstringFont } from './font-charstring';
import {
  FONT_READ_STEP_BUDGET, FontProgramError, GlyphLoadFailure, plainFontMatrix, type FontReadBudget, type GlyphPath, type Matrix,
} from './font-outline';
import { CFF_STANDARD_STRINGS, STANDARD_ENCODING_SIDS } from './font-standard-names';

const unreadable = (what: string): never => {
  throw new FontProgramError(`a Type 1 font program FreeType does not open, or this reader does not follow: ${what}`);
};

const EEXEC_KEY = 55665;
const CHARSTRING_KEY = 4330;
/** Glyphs past the declared count FreeType's tables have room for (t1load.c). */
const TABLE_EXTEND = 5;

/** Type 1 decryption (eexec and charstrings differ only in the key). */
function decrypt(bytes: Uint8Array, key: number): Uint8Array {
  const out = new Uint8Array(bytes.length);
  let r = key;
  for (let i = 0; i < bytes.length; i++) {
    const cipher = bytes[i]!;
    out[i] = cipher ^ (r >> 8);
    r = ((cipher + r) * 52845 + 22719) & 0xffff;
  }
  return out;
}

const isSpace = (c: number) => c === 0x20 || c === 0x0d || c === 0x0a || c === 0x09 || c === 0x0c || c === 0x00;
const isSpecial = (c: number) => c === 0x2f || c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d
  || c === 0x7b || c === 0x7d || c === 0x25;
const isDelim = (c: number) => isSpace(c) || isSpecial(c);
const isDigit = (c: number) => c >= 0x30 && c <= 0x39;
const isHexDigit = (c: number) => isDigit(c) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);

/** How FreeType reads the value of a name it knows (t1tokens.h). */
type FieldKind = 'number' | 'text' | 'bbox' | 'table' | 'callback' | 'blend' | 'multiple-master';

const FONT_DICT = 1;
const PRIVATE_DICT = 2;

const KEYWORDS = new Map<string, { kind: FieldKind; dict: number }>([
  ...['version', 'Notice', 'FullName', 'FamilyName', 'Weight', 'FontName'].map((name) => [name, { kind: 'text', dict: FONT_DICT }] as const),
  ...['ItalicAngle', 'isFixedPitch', 'UnderlinePosition', 'UnderlineThickness', 'FSType', 'PaintType', 'FontType', 'StrokeWidth']
    .map((name) => [name, { kind: 'number', dict: FONT_DICT }] as const),
  ['UniqueID', { kind: 'number', dict: FONT_DICT | PRIVATE_DICT }],
  ...['lenIV', 'LanguageGroup', 'password', 'BlueScale', 'BlueShift', 'BlueFuzz', 'ExpansionFactor', 'ForceBold', 'NDV', 'CDV']
    .map((name) => [name, { kind: 'number', dict: PRIVATE_DICT }] as const),
  ...['BlueValues', 'OtherBlues', 'FamilyBlues', 'FamilyOtherBlues', 'StdHW', 'StdVW', 'MinFeature', 'StemSnapH', 'StemSnapV']
    .map((name) => [name, { kind: 'table', dict: PRIVATE_DICT }] as const),
  ['FontBBox', { kind: 'bbox', dict: FONT_DICT }],
  ['DesignVector', { kind: 'blend', dict: FONT_DICT }],
  ...['FontMatrix', 'Encoding', 'Private'].map((name) => [name, { kind: 'callback', dict: FONT_DICT }] as const),
  ...['Subrs', 'CharStrings'].map((name) => [name, { kind: 'callback', dict: PRIVATE_DICT }] as const),
  ...['BlendDesignPositions', 'BlendDesignMap', 'BlendAxisTypes', 'WeightVector']
    .map((name) => [name, { kind: 'multiple-master', dict: FONT_DICT }] as const),
  ['BuildCharArray', { kind: 'multiple-master', dict: PRIVATE_DICT }],
]);

/** A token as `ps_parser_to_token` types it. */
type TokenType = 'none' | 'string' | 'array' | 'key' | 'any';

/** FreeType's `PS_Parser` over one dictionary: a cursor, and the tokenizer's rules. */
class Parser {
  at = 0;

  constructor(readonly data: Uint8Array, readonly limit: number = data.length) {}

  /** A token FreeType's tokenizer rejects fails the whole font. */
  private bad(what: string): never {
    return unreadable(`a token it cannot skip (${what})`);
  }

  private skipComment(at: number): number {
    while (at < this.limit && this.data[at] !== 0x0d && this.data[at] !== 0x0a) at++;
    return at;
  }

  private spacesFrom(at: number): number {
    while (at < this.limit) {
      const c = this.data[at]!;
      if (!isSpace(c)) {
        if (c !== 0x25) break;
        at = this.skipComment(at);
      }
      at++;
    }
    return at;
  }

  skipSpaces(): void {
    this.at = this.spacesFrom(this.at);
  }

  /** `skip_literal_string`: from `(` to past its `)`. */
  private literalString(at: number): number {
    let embed = 0;
    while (at < this.limit) {
      const c = this.data[at++]!;
      if (c === 0x5c) {
        if (at === this.limit) break;
        const next = this.data[at]!;
        if ('nrtbf\\()'.includes(String.fromCharCode(next))) at++;
        else for (let i = 0; i < 3 && at < this.limit && this.data[at]! >= 0x30 && this.data[at]! <= 0x37; i++) at++;
      } else if (c === 0x28) {
        embed++;
      } else if (c === 0x29) {
        embed--;
        if (embed === 0) return at;
      }
    }
    return this.bad('a string without its end');
  }

  /** `skip_string`: from `<` to past its `>`. */
  private hexString(at: number): number {
    while (++at < this.limit) {
      at = this.spacesFrom(at);
      if (at >= this.limit || !isHexDigit(this.data[at]!)) break;
    }
    if (at < this.limit && this.data[at] !== 0x3e) this.bad('a hexadecimal string without its end');
    return at + 1;
  }

  /** `skip_procedure`: from `{` to past its `}`. */
  private procedure(at: number): number {
    let embed = 0;
    for (; at < this.limit; at++) {
      const c = this.data[at]!;
      if (c === 0x7b) {
        embed++;
      } else if (c === 0x7d) {
        embed--;
        if (embed === 0) return at + 1;
      } else if (c === 0x28) {
        at = this.literalString(at);
      } else if (c === 0x3c) {
        at = this.hexString(at);
      } else if (c === 0x25) {
        at = this.skipComment(at);
      }
    }
    return this.bad('a procedure without its end');
  }

  /** `ps_parser_skip_PS_token`. */
  skipToken(): void {
    const start = this.at;
    let at = this.spacesFrom(start);
    if (at < this.limit) {
      const c = this.data[at]!;
      if (c === 0x5b || c === 0x5d) {
        at++;
      } else if (c === 0x7b) {
        at = this.procedure(at);
      } else if (c === 0x28) {
        at = this.literalString(at);
      } else if (c === 0x3c) {
        if (at + 1 < this.limit && this.data[at + 1] === 0x3c) at += 2;
        else at = this.hexString(at);
      } else if (c === 0x3e) {
        at++;
        if (at >= this.limit || this.data[at] !== 0x3e) this.bad('a stray `>`');
        at++;
      } else {
        if (c === 0x2f) at++;
        while (at < this.limit && !isDelim(this.data[at]!)) at++;
      }
    }
    // A token of no length where one must be (a stray `)` or `}`).
    if (at < this.limit && at === start) this.bad('a delimiter out of place');
    this.at = Math.min(at, this.limit);
  }

  /** `ps_parser_to_token`: the next token, an array or a procedure taken whole. */
  token(): { type: TokenType; start: number; end: number } {
    this.skipSpaces();
    const start = this.at;
    if (start >= this.limit) return { type: 'none', start, end: start };
    const c = this.data[start]!;
    if (c === 0x28) {
      this.at = this.literalString(start);
      return { type: 'string', start, end: this.at };
    }
    if (c === 0x7b) {
      this.at = this.procedure(start);
      return { type: 'array', start, end: this.at };
    }
    if (c === 0x5b) {
      let embed = 1;
      this.at = start + 1;
      this.skipSpaces();
      while (this.at < this.limit) {
        const d = this.data[this.at]!;
        if (d === 0x5b) {
          embed++;
        } else if (d === 0x5d) {
          embed--;
          if (embed <= 0) {
            this.at++;
            return { type: 'array', start, end: this.at };
          }
        }
        this.skipToken();
        this.skipSpaces();
      }
      return { type: 'none', start, end: start };
    }
    this.skipToken();
    return { type: c === 0x2f ? 'key' : 'any', start, end: this.at };
  }

  /**
   * `T1_ToInt`: an integer after any white space. One written with a radix
   * (`16#FF`) or past 32 bits is not read; where no number stands, FreeType
   * reads 0 and stays put.
   */
  int(): number {
    this.skipSpaces();
    let at = this.at;
    let sign = 1;
    if (at < this.limit && (this.data[at] === 0x2d || this.data[at] === 0x2b)) {
      if (this.data[at] === 0x2d) sign = -1;
      at++;
      if (at < this.limit && (this.data[at] === 0x2d || this.data[at] === 0x2b)) return 0;
    }
    const digits = at;
    let value = 0;
    while (at < this.limit && isDigit(this.data[at]!)) {
      value = value * 10 + (this.data[at]! - 0x30);
      if (value > 0x7fffffff) unreadable('a number past 32 bits');
      at++;
    }
    if (at === digits) return 0;
    if (at < this.limit && this.data[at] === 0x23) unreadable('a number written with a radix');
    this.at = at;
    return sign * value;
  }

  /** Whether the bytes at the cursor start with `text`. */
  startsWith(text: string, at = this.at): boolean {
    if (at + text.length > this.limit) return false;
    for (let i = 0; i < text.length; i++) if (this.data[at + i] !== text.charCodeAt(i)) return false;
    return true;
  }

  /** `IS_PS_TOKEN`: `text` at the cursor, ended by a delimiter or the end of the data. */
  isToken(text: string): boolean {
    const end = this.at + text.length + 1;
    return this.startsWith(text) && (end === this.limit || (end < this.limit && isDelim(this.data[end - 1]!)));
  }

  text(start: number, end: number): string {
    let out = '';
    for (let i = start; i < end; i++) out += String.fromCharCode(this.data[i]!);
    return out;
  }
}

/** A plain decimal number, the only spelling this reader takes inside an array of numbers. */
const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)$/;

/** The numbers of `text` when it is nothing but plain decimals between PostScript white space, else null. */
function plainNumbers(text: string): number[] | null {
  const terms = text.split(/[ \t\r\n\f\0]+/).filter((term) => term !== '');
  return terms.every((term) => DECIMAL.test(term)) ? terms.map(Number) : null;
}

/** A Type 1 font program, read as FreeType's Type 1 driver reads it. */
export class Type1Program {
  private lenIV = 4;
  private seenPrivate = false;
  private fontDirectoryAfterPrivate = false;
  private subrs: (Uint8Array | undefined)[] | null = null;
  private subrCount = 0;
  private subrNumbers: Map<number, number> | undefined;
  private names: string[] | null = null;
  private charstrings: Uint8Array[] = [];
  /**
   * The charstrings in the order the program defines them, each with its
   * name and the glyph index FreeType gave it (`.notdef` is moved).
   */
  entries: ReadonlyArray<{ name: string; index: number }> = [];
  /** The matrix that takes an outline to one em. */
  readonly matrix: Matrix;

  constructor(data: Uint8Array) {
    const { clear, encrypted } = split(data);
    let matrix: Matrix = [0.001, 0, 0, 0.001, 0, 0];
    const onMatrix = (m: Matrix) => {
      matrix = m;
    };
    this.parseDict(clear, onMatrix);
    const priv = privateDict(clear, encrypted);
    this.parseDict(new Parser(priv), onMatrix);
    if (!this.names) unreadable('no CharStrings');
    this.matrix = matrix;
  }

  /** Whether the program defines `.notdef` itself; without one FreeType adds an empty glyph of its own. */
  get hasNotdef(): boolean {
    return this.entries.some((entry) => entry.name === '.notdef');
  }

  /** Glyphs FreeType counts: the charstrings it kept, `.notdef` included. */
  get glyphCount(): number {
    return this.charstrings.length;
  }

  /** Each glyph's name, by its index. */
  glyphNames(): Array<readonly [number, string]> {
    return this.names!.map((name, index) => [index, name] as const);
  }

  /** `t1_get_name_index`: the first glyph called `name`, or -1. */
  glyphIndex(name: string): number {
    return this.names!.indexOf(name);
  }

  // ----- t1load.c -----

  /** `parse_dict`: walk the tokens of one dictionary, acting on the names FreeType knows. */
  private parseDict(parser: Parser, onMatrix: (matrix: Matrix) => void): void {
    const { data, limit } = parser;
    let haveInteger = false;
    let startBinary = 0;
    parser.skipSpaces();
    while (parser.at < limit) {
      const cur = parser.at;
      const c = data[cur]!;
      if (parser.isToken('eexec') || parser.isToken('closefile')) break;
      if (parser.isToken('FontDirectory')) {
        // What follows a FontDirectory after /Private is a synthetic font's base font.
        if (this.seenPrivate) this.fontDirectoryAfterPrivate = true;
        parser.at += 13;
      } else if (isDigit(c)) {
        startBinary = cur;
        parser.skipToken();
        haveInteger = true;
      } else if (haveInteger && cur + 6 < limit && ((c === 0x52 && data[cur + 1] === 0x44) || (c === 0x2d && data[cur + 1] === 0x7c))) {
        // `RD` or `-|` after a number: binary data to step over.
        parser.at = startBinary;
        this.binaryData(parser);
        haveInteger = false;
      } else if (c === 0x2f && cur + 2 < limit) {
        parser.at = cur + 1;
        parser.skipToken();
        const length = parser.at - (cur + 1);
        if (length > 0 && length < 22 && parser.at < limit) {
          const name = parser.text(cur + 1, parser.at);
          const keyword = KEYWORDS.get(name);
          if (keyword && (keyword.dict & (this.seenPrivate ? PRIVATE_DICT : FONT_DICT))
            && (!this.fontDirectoryAfterPrivate || name === 'CharStrings')) {
            this.loadKeyword(parser, name, keyword.kind, onMatrix);
          }
        }
        haveInteger = false;
      } else {
        parser.skipToken();
        haveInteger = false;
      }
      parser.skipSpaces();
    }
  }

  /** `t1_load_keyword`. */
  private loadKeyword(parser: Parser, name: string, kind: FieldKind, onMatrix: (matrix: Matrix) => void): void {
    switch (kind) {
      case 'multiple-master':
        return unreadable('a multiple master font');
      case 'blend':
        return; // ignored in a font with no blend, its value left for the walk
      case 'callback':
        if (name === 'Private') this.seenPrivate = true;
        else if (name === 'FontMatrix') onMatrix(this.fontMatrix(parser));
        else if (name === 'Encoding') this.encoding(parser);
        else if (name === 'Subrs') this.parseSubrs(parser);
        else this.parseCharStrings(parser);
        return;
      case 'table': {
        // Every element must be a plain token; a table that is not an array is ignored.
        const token = parser.token();
        if (token.type !== 'array') return;
        const inner = new Parser(parser.data, token.end - 1);
        inner.at = token.start + 1;
        for (;;) {
          const element = inner.token();
          if (element.type === 'none') break;
          if (element.type === 'array') unreadable('an array inside a table of numbers');
        }
        return;
      }
      default: {
        const token = parser.token();
        if (token.type === 'none') unreadable(`/${name} without a value`);
        if (kind === 'bbox') {
          const numbers = token.type === 'array' ? plainNumbers(parser.text(token.start + 1, token.end - 1)) : null;
          if (numbers?.length !== 4) unreadable('a FontBBox that is not four plain numbers');
          return;
        }
        if (token.type === 'array') unreadable(`/${name} with an array for a value`);
        if (kind === 'text' && token.type !== 'key' && token.type !== 'string') unreadable(`/${name} with neither a name nor a string`);
        if (name === 'lenIV') {
          const text = parser.text(token.start, token.end);
          if (!/^-?\d{1,9}$/.test(text)) unreadable('a /lenIV that is not a plain integer');
          this.lenIV = Number(text);
        }
      }
    }
  }

  /**
   * `t1_parse_font_matrix`: six numbers in brackets. Only a matrix FreeType
   * keeps as written is read (see font-cff.ts, `matrix`).
   */
  private fontMatrix(parser: Parser): Matrix {
    parser.skipSpaces();
    const open = parser.data[parser.at];
    if (open !== 0x5b && open !== 0x7b) unreadable('a FontMatrix that is not an array');
    const close = open === 0x5b ? 0x5d : 0x7d;
    let end = parser.at + 1;
    while (end < parser.limit && parser.data[end] !== close) end++;
    if (end >= parser.limit) unreadable('a FontMatrix without its end');
    const terms = plainNumbers(parser.text(parser.at + 1, end));
    if (terms?.length !== 6) return unreadable('a FontMatrix that is not six plain numbers');
    parser.at = end + 1;
    return plainFontMatrix(terms);
  }

  /** `parse_encoding`, for the tokens it takes and the errors it raises; the encoding itself is the PDF's business. */
  private encoding(parser: Parser): void {
    const { data, limit } = parser;
    parser.skipSpaces();
    if (parser.at >= limit) unreadable('an Encoding at the end of the dictionary');
    const first = data[parser.at]!;
    if (!isDigit(first) && first !== 0x5b) return; // a named encoding, or one FreeType ignores
    const onlyImmediates = first === 0x5b;
    let count = 256;
    if (onlyImmediates) parser.at++;
    else count = parser.int();
    parser.skipSpaces();
    if (parser.at >= limit) return;
    let n = 0;
    let cur = parser.at;
    while (parser.at < limit) {
      cur = parser.at;
      const c = data[cur]!;
      if (c === 0x64 && cur + 3 < limit && data[cur + 1] === 0x65 && data[cur + 2] === 0x66 && isDelim(data[cur + 3]!)) {
        cur += 3;
        break;
      }
      if (c === 0x5d) {
        cur++;
        break;
      }
      if (isDigit(c) || onlyImmediates) {
        if (!onlyImmediates) {
          parser.int();
          parser.skipSpaces();
          if (cur === parser.at) unreadable('an Encoding entry FreeType cannot step over');
        }
        cur = parser.at;
        if (cur + 2 < limit && data[cur] === 0x2f && n < count) {
          parser.at = cur + 1;
          parser.skipToken();
          if (parser.at >= limit) return;
          n++;
        } else if (onlyImmediates) {
          unreadable('an Encoding array holding something other than names');
        }
      } else {
        parser.skipToken();
      }
      parser.skipSpaces();
    }
    parser.at = cur;
  }

  /** `read_binary_data`: a length, one token, one byte, then that many bytes. */
  private binaryData(parser: Parser): Uint8Array {
    parser.skipSpaces();
    if (parser.at < parser.limit && isDigit(parser.data[parser.at]!)) {
      const size = parser.int();
      parser.skipToken(); // `RD`, `-|`, or whatever stands there
      const base = parser.at + 1;
      if (size >= 0 && size < parser.limit - base) {
        parser.at += size + 1;
        return parser.data.subarray(base, base + size);
      }
    }
    return unreadable('binary data without a usable length');
  }

  /** `parse_subrs`. */
  private parseSubrs(parser: Parser): void {
    const { data, limit } = parser;
    parser.skipSpaces();
    if (parser.at < limit && data[parser.at] === 0x5b) {
      // An empty array.
      parser.skipToken();
      parser.skipSpaces();
      if (parser.at >= limit || data[parser.at] !== 0x5d) unreadable('a /Subrs array that is neither empty nor counted');
      return;
    }
    let count = parser.int();
    if (count < 0) unreadable('a negative /Subrs count');
    let numbers: Map<number, number> | undefined;
    // More subroutines than there are bytes for: the count is cut, and the
    // numbers written are kept apart from the places they are stored at.
    if (limit >= parser.at && count > (limit - parser.at) >> 3) {
      count = (limit - parser.at) >> 3;
      numbers = this.subrNumbers ?? new Map();
      this.subrNumbers = numbers;
    }
    parser.skipToken(); // `array`
    parser.skipSpaces();
    // Of two /Subrs arrays the first that declares any is kept.
    const keep = this.subrCount === 0;
    const subrs: (Uint8Array | undefined)[] = keep ? new Array<Uint8Array | undefined>(count).fill(undefined) : this.subrs!;
    for (let stored = 0; ; stored++) {
      if (parser.at + 4 >= limit || !parser.startsWith('dup')) break;
      parser.skipToken(); // `dup`
      let index = parser.int();
      const bytes = this.binaryData(parser);
      parser.skipToken(); // `NP`, `|` or `noaccess`
      parser.skipSpaces();
      if (parser.at + 4 < limit && parser.startsWith('put')) {
        parser.skipToken();
        parser.skipSpaces();
      }
      if (this.subrNumbers) {
        this.subrNumbers.set(index, stored);
        index = stored;
      }
      if (!keep) continue;
      if (index < 0 || index >= subrs.length) unreadable('a subroutine past the /Subrs count');
      if (this.lenIV >= 0) {
        if (bytes.length < this.lenIV) unreadable('a subroutine shorter than its random bytes');
        subrs[index] = decrypt(bytes, CHARSTRING_KEY).subarray(this.lenIV);
      } else {
        subrs[index] = bytes;
      }
    }
    if (keep) {
      this.subrs = subrs;
      this.subrCount = count;
    }
  }

  /** `parse_charstrings`. */
  private parseCharStrings(parser: Parser): void {
    const { data, limit } = parser;
    const entry = parser.at;
    let declared = parser.int();
    if (declared < 0) unreadable('a negative /CharStrings count');
    if (declared > (limit - entry) >> 3) declared = (limit - entry) >> 3;
    if (declared === 0) return;
    const keep = this.names === null;
    const names: string[] = [];
    const codes: Uint8Array[] = [];
    let notdef = -1;
    let seen = 0;
    for (;;) {
      parser.skipSpaces();
      const cur = parser.at;
      if (cur >= limit) break;
      // `def` or `end` closes the dictionary (a `def` only once a glyph was read).
      if (cur + 3 < limit && isDelim(data[cur + 3]!)) {
        if (parser.startsWith('def') && seen > 0) break;
        if (parser.startsWith('end')) break;
      }
      parser.skipToken();
      if (parser.at >= limit) unreadable('a /CharStrings dictionary that runs to the end of the data');
      if (data[cur] !== 0x2f) continue;
      if (cur + 2 >= limit) unreadable('a glyph name at the end of the data');
      const name = parser.text(cur + 1, parser.at);
      const bytes = this.binaryData(parser);
      if (!keep) continue;
      seen++;
      // FreeType leaves room for the count it was given, `.notdef` and five
      // more; a glyph past that fails the font.
      if (names.length >= declared + TABLE_EXTEND + 1) unreadable('more charstrings than /CharStrings leaves room for');
      if (name === '.notdef') notdef = names.length;
      // The last glyph it has room for is stored as it stands, undecrypted.
      if (this.lenIV >= 0 && names.length < declared + TABLE_EXTEND) {
        if (bytes.length <= this.lenIV) unreadable('a charstring no longer than its random bytes');
        codes.push(decrypt(bytes, CHARSTRING_KEY).subarray(this.lenIV));
      } else {
        codes.push(bytes);
      }
      names.push(name);
    }
    // A second /CharStrings dictionary is walked and then fails the font, like an empty first one.
    if (seen === 0) unreadable('a /CharStrings dictionary with no glyphs, or a second one');
    if (notdef < 0 && names.length >= declared + TABLE_EXTEND + 1) unreadable('no room for the `.notdef` FreeType adds');
    const entries = names.map((name, index) => ({ name, index }));
    if (notdef > 0 && names[0] !== '.notdef') {
      // `.notdef` trades places with the first glyph.
      [names[0], names[notdef]] = [names[notdef]!, names[0]!];
      [codes[0], codes[notdef]] = [codes[notdef]!, codes[0]!];
      entries[0]!.index = notdef;
      entries[notdef]!.index = 0;
    } else if (notdef < 0) {
      // No `.notdef`: FreeType adds its own (`0 333 hsbw endchar`) at the
      // front and moves the first glyph to the end.
      entries[0]!.index = names.length;
      names.push(names[0]!);
      codes.push(codes[0]!);
      names[0] = '.notdef';
      codes[0] = Uint8Array.of(0x8b, 0xf7, 0xe1, 0x0d, 0x0e);
    }
    this.names = names;
    this.charstrings = codes;
    this.entries = entries;
  }

  // ----- glyphs -----

  /**
   * The outline FreeType loads for glyph `index` (see `glyphIndex`), in the
   * charstring's units; empty for a glyph it fails to load or one past the
   * last.
   */
  glyphPath(index: number, budget: FontReadBudget = { steps: FONT_READ_STEP_BUDGET }): GlyphPath {
    const charstring = this.charstrings[index];
    if (!Number.isInteger(index) || index < 0 || !charstring) return [];
    const names = this.names!;
    const font: CharstringFont = {
      type1: true,
      globalSubrs: [],
      localSubrs: this.subrs ?? [],
      globalBias: 0,
      localBias: 0,
      localSubrNumbers: this.subrNumbers,
      // `t1_lookup_glyph_by_stdcharcode_ps`: by the StandardEncoding name, `.notdef` for a code it leaves out.
      seacComponent: (code) => {
        const at = names.indexOf(CFF_STANDARD_STRINGS[STANDARD_ENCODING_SIDS[code]!]!);
        return at < 0 ? undefined : this.charstrings[at];
      },
    };
    try {
      return charstringPath(charstring, font, budget);
    } catch (err) {
      if (err instanceof GlyphLoadFailure) return [];
      throw err;
    }
  }
}

/**
 * `T1_New_Parser`: the clear text FreeType parses first, and the bytes its
 * encrypted part is taken from (`T1_Get_Private_Dict` finds where).
 */
function split(data: Uint8Array): { clear: Parser; encrypted: Uint8Array[] | null } {
  const pfb = data.length >= 6 && data[0] === 0x80 && data[1] === 0x01;
  const start = pfb ? 6 : 0;
  const header = new Parser(data);
  if (!header.startsWith('%!PS-AdobeFont', start) && !header.startsWith('%!FontType', start)) {
    unreadable('no Type 1 header');
  }
  if (!pfb) return { clear: new Parser(data), encrypted: null };
  // A PFB file: the first segment is the clear text, the binary segments after it the encrypted part.
  const size = (data[2]! | (data[3]! << 8) | (data[4]! << 16) | (data[5]! << 24)) >>> 0;
  if (6 + size > data.length) unreadable('a PFB segment that runs past the end of the file');
  const encrypted: Uint8Array[] = [];
  for (let at = 6 + size; ;) {
    // Every segment, and whatever ends the binary ones, must have a tag FreeType can read.
    if (at + 2 > data.length) unreadable('a PFB file that ends without a closing segment');
    const marked = data[at] === 0x80 && (data[at + 1] === 0x01 || data[at + 1] === 0x02);
    if (marked && at + 6 > data.length) unreadable('a PFB segment header cut short');
    if (data[at] !== 0x80 || data[at + 1] !== 0x02) break;
    const length = (data[at + 2]! | (data[at + 3]! << 8) | (data[at + 4]! << 16) | (data[at + 5]! << 24)) >>> 0;
    if (at + 6 + length > data.length) unreadable('a PFB segment that runs past the end of the file');
    encrypted.push(data.subarray(at + 6, at + 6 + length));
    at += 6 + length;
  }
  return { clear: new Parser(data.subarray(6, 6 + size)), encrypted };
}

/**
 * `PS_Conv_ASCIIHexDecode`, as `T1_Get_Private_Dict` calls it: the bytes
 * written as pairs of hexadecimal digits from `at`, white space between
 * digits stepped over, up to the first byte that is neither. A digit left
 * without its pair is the high half of one more byte.
 */
function hexBytes(data: Uint8Array, at: number, limit: number): Uint8Array {
  const out = new Uint8Array((limit - at + 1) >> 1);
  let length = 0;
  let high = -1;
  for (; at < limit; at++) {
    const c = data[at]!;
    if (isSpace(c)) continue;
    if (!isHexDigit(c)) break;
    const value = c <= 0x39 ? c - 0x30 : (c | 0x20) - 0x57;
    if (high < 0) {
      high = value;
    } else {
      out[length++] = (high << 4) | value;
      high = -1;
    }
  }
  if (high >= 0) out[length++] = high << 4;
  return out.subarray(0, length);
}

/** `T1_Get_Private_Dict`: the decrypted private dictionary. */
function privateDict(clear: Parser, pfbSegments: Uint8Array[] | null): Uint8Array {
  let cipher: Uint8Array;
  if (pfbSegments) {
    const length = pfbSegments.reduce((sum, segment) => sum + segment.length, 0);
    if (length === 0) unreadable('a PFB file with no encrypted segment');
    cipher = new Uint8Array(length);
    let at = 0;
    for (const segment of pfbSegments) {
      cipher.set(segment, at);
      at += segment.length;
    }
  } else {
    // The first token that starts with `eexec`, walking from the top.
    const { data, limit } = clear;
    clear.at = 0;
    let found = false;
    while (clear.at < limit) {
      if (data[clear.at] === 0x65 && clear.at + 9 < limit && clear.startsWith('eexec')) {
        found = true;
        break;
      }
      clear.skipToken();
      clear.skipSpaces();
    }
    if (!found) unreadable('no eexec');
    clear.skipToken();
    let cur = clear.at;
    // White space after `eexec`; a carriage return counts unless a line feed comes first.
    const lineFeed = data.indexOf(0x0a, cur);
    const carriageReturn = data.indexOf(0x0d, cur);
    const testCr = lineFeed < 0 || (carriageReturn >= 0 && lineFeed > carriageReturn);
    while (cur < limit && (data[cur] === 0x20 || data[cur] === 0x09 || data[cur] === 0x0a || (testCr && data[cur] === 0x0d))) cur++;
    if (cur >= limit) unreadable('nothing after eexec');
    if (cur + 3 < limit && isHexDigit(data[cur]!) && isHexDigit(data[cur + 1]!) && isHexDigit(data[cur + 2]!) && isHexDigit(data[cur + 3]!)) {
      cipher = hexBytes(data, cur, limit);
    } else {
      cipher = data.subarray(cur, limit);
    }
  }
  if (cipher.length < 4) unreadable('an encrypted part shorter than its random bytes');
  const plain = decrypt(cipher, EEXEC_KEY);
  plain.fill(0x20, 0, 4);
  return plain;
}
