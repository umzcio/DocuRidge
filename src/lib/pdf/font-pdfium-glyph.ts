/**
 * The glyph PDFium draws for a code of a simple TrueType font (a font
 * dictionary of /Subtype /TrueType over an embedded TrueType program), for
 * the font rules (pdfjs-font-check.ts), which hold it to the glyph pdf.js
 * draws.
 *
 * Both viewers find such a font's glyphs through its `cmap`, and each by
 * rules of its own: which subtable, and under which key. Where a font has
 * what real tools write (a Windows Unicode subtable under a named
 * encoding, or a symbol or Macintosh subtable read by the code) the two
 * arrive at one glyph. A crafted font parts them:
 *
 *   - PDFium reads a symbol subtable (3, 0) under the code, then the code
 *     in F000, F100 and F200; pdf.js folds only F000 to F0FF onto the
 *     code. A glyph at F141 is `A` in Chrome and no glyph to the signer;
 *   - for a font that is flagged symbolic and names /WinAnsiEncoding or
 *     /MacRomanEncoding with no /Differences, PDFium still goes by the
 *     glyph name of the code and reads a Unicode subtable (3, 1) under the
 *     name's Unicode value; pdf.js reads it under the code. Code 128 is
 *     the glyph at U+20AC in one and the glyph at 0x80 in the other;
 *   - where the name's glyph is not found, PDFium looks the name up in
 *     `post` and then, in a font with a /ToUnicode, reads the subtable
 *     again under what /ToUnicode gives the code; pdf.js does not;
 *   - a Macintosh subtable (1, 0) is read by both under the Mac OS Roman
 *     code of the name's character, not under the code.
 *
 * This is PDFium's `CPDF_TrueTypeFont::LoadGlyphMap`, with what it calls:
 * how a font dictionary's /Encoding becomes a base encoding and glyph
 * names (`CPDF_SimpleFont::LoadPDFEncoding`, `LoadDifferences`), which
 * subtable it selects (`DetermineCharmapType`, `DetermineEncoding`), and
 * FreeType's lookups (a glyph index past the last glyph is none; a name is
 * found in `post` by the first glyph that carries it). Each branch here
 * was seen with PDFium (pypdfium2) on fonts made for it.
 *
 * FreeType adds a subtable of its own to a program that names its glyphs
 * in `post` and has no Unicode or symbol subtable: a Unicode one, (3, 1),
 * made of the names, which PDFium then reads like any other. macOS writes
 * such programs (a Macintosh subtable and names), so it is made here the
 * same way, with the Adobe Glyph List (font-glyph-list.ts).
 *
 * Where what PDFium would do is not worked out, this throws
 * `FontProgramError` and the copy is refused: a subtable the `cmap` reader
 * does not follow, a `post` table of a format other than 1, 2 or 3 when a
 * name has to be found in it, an encoding whose glyph names are not
 * carried here (/PDFDocEncoding, a font called Symbol), two Unicode
 * subtables neither of them (3, 1), and two glyphs whose names stand for
 * the one character that is asked of the subtable made of names.
 *
 * Worker-side like the readers: no imports beyond this folder and pdf-lib.
 */

import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRef, type PDFDocument, type PDFObject } from 'pdf-lib';
import type { CmapSubtable } from './font-cmap';
import { MAC_GLYPH_ORDER, MAC_ROMAN_ENCODING, PDF_DOC_ENCODING, STANDARD_ENCODING, WIN_ANSI_ENCODING } from './font-encodings';
import { ADOBE_GLYPH_LIST } from './font-glyph-list';
import { FontBytes, FontProgramError, GlyphLoadFailure } from './font-outline';
import { sfntTable } from './font-truetype';

const N = (name: string) => PDFName.of(name);
const SYMBOLIC = 4;
const NONSYMBOLIC = 32;

/** The base encodings PDFium knows a simple font by; `builtin` is the font's own, with no names. */
type BaseEncoding = 'builtin' | 'standard' | 'winansi' | 'macroman' | 'other';

const ENCODING_NAMES: Record<string, BaseEncoding> = {
  WinAnsiEncoding: 'winansi', MacRomanEncoding: 'macroman',
  // PDFium reads /MacExpertEncoding of a TrueType font as /WinAnsiEncoding.
  MacExpertEncoding: 'winansi',
  // An encoding whose names are not carried here.
  PDFDocEncoding: 'other',
};
const ENCODING_TABLES: Partial<Record<BaseEncoding, readonly string[]>> = {
  standard: STANDARD_ENCODING, winansi: WIN_ANSI_ENCODING, macroman: MAC_ROMAN_ENCODING,
};

/**
 * The Unicode value of a glyph name as FreeType works it out
 * (`ps_unicode_value`), and whether the name is a variant (`a.sc`, read as
 * `a`): `uniXXXX` and `uXXXX` to `uXXXXXX` by their digits, any other by
 * the Adobe Glyph List, up to its first dot. 0 for a name that has none.
 */
export function glyphNameUnicode(name: string): { unicode: number; variant: boolean } {
  const dot = name.indexOf('.');
  const plain = dot > 0 ? name.slice(0, dot) : name;
  const byValue = /^uni([0-9A-F]{4})$/.exec(plain) ?? /^u([0-9A-F]{4,6})$/.exec(plain);
  const unicode = byValue ? Number.parseInt(byValue[1]!, 16) : ADOBE_GLYPH_LIST.get(plain) ?? 0;
  return { unicode, variant: dot > 0 };
}

/** The Mac OS Roman code of each character that has one, by its Unicode value: the first code that names it, as PDFium searches its table. */
const MAC_ROMAN_CODES = new Map<number, number>();
MAC_ROMAN_ENCODING.forEach((name, code) => {
  const unicode = ADOBE_GLYPH_LIST.get(name);
  if (unicode !== undefined && !MAC_ROMAN_CODES.has(unicode)) MAC_ROMAN_CODES.set(unicode, code);
});

/** The second character FreeType gives a glyph name that has two, in the Unicode subtable it makes of names (its `ft_extra_glyph_names`). */
export const EXTRA_CHARACTERS: ReadonlyArray<readonly [string, number]> = [
  ['Delta', 0x0394], ['Omega', 0x03a9], ['fraction', 0x2215], ['hyphen', 0x00ad], ['macron', 0x02c9], ['mu', 0x03bc],
  ['periodcentered', 0x2219], ['space', 0x00a0], ['Tcommaaccent', 0x021a], ['tcommaaccent', 0x021b],
];

/** What the font rules know of a simple TrueType font besides its dictionary and program. */
export interface SimpleTrueTypeFacts {
  /** The subtables of the program's `cmap`, in the table's order. */
  subtables: CmapSubtable[];
  /** The glyphs FreeType counts in the program. */
  glyphCount: number;
  /** What /ToUnicode gives a code: its first character's value, or undefined when it gives none. Asked only of a font that has a /ToUnicode. */
  toUnicode(code: number): number | undefined;
}

/**
 * For each code, the index of the glyph PDFium draws for it in the simple
 * TrueType font `dict` over the program `data`: 0 where it finds none, and
 * so draws glyph 0. Throws `FontProgramError` where that is not worked
 * out (see the module comment).
 */
export function pdfiumSimpleTrueTypeGlyphs(doc: PDFDocument, dict: PDFDict, data: Uint8Array, facts: SimpleTrueTypeFacts): (code: number) => number {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  const descriptor = resolve(dict.get(N('FontDescriptor')));
  const flagsValue = descriptor instanceof PDFDict ? resolve(descriptor.get(N('Flags'))) : undefined;
  // No /Flags is a font that is not symbolic.
  const flags = flagsValue instanceof PDFNumber ? Math.trunc(flagsValue.asNumber()) : descriptor instanceof PDFDict ? NONSYMBOLIC : 0;
  const symbolic = (flags & SYMBOLIC) !== 0;
  const nonsymbolic = (flags & NONSYMBOLIC) !== 0;
  const baseFontValue = resolve(dict.get(N('BaseFont')));
  const baseFontName = baseFontValue instanceof PDFName ? baseFontValue.decodeText() : '';
  // An embedded font's subset tag is not part of its name.
  const baseFont = baseFontName.length > 7 && baseFontName[6] === '+' ? baseFontName.slice(7) : baseFontName;
  const hasToUnicode = dict.get(N('ToUnicode')) !== undefined;

  // ----- the dictionary's encoding (`LoadPDFEncoding`) -----
  let base: BaseEncoding = symbolic ? 'builtin' : 'standard';
  /** The glyph names /Differences gives, by code; undefined when the font has no /Differences array. */
  let differences: Map<number, string> | undefined;
  const named = (name: string) => {
    // A name it does not know leaves the base encoding as it was.
    const known = ENCODING_NAMES[name];
    if (known) base = known;
  };
  const encoding = resolve(dict.get(N('Encoding')));
  if (encoding === undefined) {
    // The built-in encoding of a font called Symbol is one whose names are not carried here.
    if (baseFontName === 'Symbol') base = 'other';
  } else if (encoding instanceof PDFName) {
    if (!(symbolic && baseFont === 'Symbol')) named(encoding.decodeText());
  } else if (encoding instanceof PDFDict) {
    const baseEncoding = resolve(encoding.get(N('BaseEncoding')));
    if (baseEncoding instanceof PDFName) named(baseEncoding.decodeText());
    if (base === 'builtin') base = 'standard';
    const array = resolve(encoding.get(N('Differences')));
    if (array instanceof PDFArray) {
      differences = new Map();
      let code = 0;
      for (const element of array.asArray().map(resolve)) {
        if (element instanceof PDFName) {
          if (code < 256) differences.set(code, element.decodeText());
          code++;
        } else if (element instanceof PDFNumber) {
          code = Math.trunc(element.asNumber());
        } else if (element !== undefined) {
          // Anything else is the number 0 to PDFium.
          code = 0;
        }
      }
    }
  }

  const { glyphCount } = facts;
  // ----- glyph names in `post` (FreeType's `FT_Get_Name_Index`) -----
  let postNames: Map<string, number> | null | undefined;
  // Every glyph's name, for the subtable FreeType makes of them.
  const glyphNames: Array<[string, number]> = [];
  const allNames = (): Array<[string, number]> => (post() ? glyphNames : []);
  /** Whether the program names its glyphs, and the first glyph each name stands for. */
  const post = (): Map<string, number> | null => {
    if (postNames !== undefined) return postNames;
    const table = sfntTable(data, 'post');
    postNames = null;
    if (!table || table.length < 32) return postNames;
    const bytes = new FontBytes(data);
    try {
      const format = bytes.u32(table.offset);
      if (format === 0x00030000) return postNames;
      const names = new Map<string, number>();
      if (format === 0x00010000) {
        MAC_GLYPH_ORDER.forEach((name, glyph) => {
          if (glyph >= glyphCount) return;
          glyphNames.push([name, glyph]);
          if (!names.has(name)) names.set(name, glyph);
        });
      } else if (format === 0x00020000) {
        const count = bytes.u16(table.offset + 32);
        const end = table.offset + table.length;
        // The names past the standard ones, each a byte of length and its characters.
        const own: string[] = [];
        for (let at = table.offset + 34 + 2 * count; at < end;) {
          const length = bytes.u8(at);
          if (at + 1 + length > end) break;
          own.push(String.fromCharCode(...data.subarray(at + 1, at + 1 + length)));
          at += 1 + length;
        }
        for (let glyph = 0; glyph < Math.min(count, glyphCount); glyph++) {
          const index = bytes.u16(table.offset + 34 + 2 * glyph);
          const name = index < 258 ? MAC_GLYPH_ORDER[index] : own[index - 258];
          if (name === undefined) continue;
          glyphNames.push([name, glyph]);
          if (!names.has(name)) names.set(name, glyph);
        }
      } else {
        throw new FontProgramError('a TrueType font program whose post table is of a format this reader does not follow');
      }
      postNames = names;
    } catch (err) {
      if (err instanceof GlyphLoadFailure) throw new FontProgramError('a TrueType font program whose post table cannot be read');
      throw err;
    }
    return postNames;
  };
  const glyphNamed = (name: string): number => post()?.get(name) ?? 0;


  // ----- the program's subtables, as FreeType lists them -----
  // For a program that names its glyphs and has no Unicode subtable,
  // FreeType makes one of the names, as (3, 1): each character a name
  // stands for, to the glyph that carries the name. The Unicode value of
  // every name is then needed, to know that no other glyph answers.
  // (A symbol subtable counts as one for this.)
  const isUnicode = (one: CmapSubtable) => one.platform === 0 || (one.platform === 3 && (one.encoding === 0 || one.encoding === 1 || one.encoding === 10));
  let fromNames: Map<number, { plain: number[]; variants: number[] }> | undefined;
  const synthetic: CmapSubtable | undefined = facts.subtables.some(isUnicode) || post() === null ? undefined : {
    platform: 3,
    encoding: 1,
    glyph: (key) => {
      if (!fromNames) {
        fromNames = new Map();
        const entry = (unicode: number) => {
          let found = fromNames!.get(unicode);
          if (!found) fromNames!.set(unicode, found = { plain: [], variants: [] });
          return found;
        };
        for (const [name, glyph] of allNames()) {
          const { unicode, variant } = glyphNameUnicode(name);
          if (unicode !== 0) (variant ? entry(unicode).variants : entry(unicode).plain).push(glyph);
        }
      }
      // The glyph named for the character, else a variant of it. Of two for one character it is not worked out which FreeType's search lands on.
      const found = fromNames.get(key);
      // FreeType gives some names a second character (`space` is the no-break space too), which is not followed here.
      if (!found && EXTRA_CHARACTERS.some(([name, extra]) => extra === key && post()!.has(name))) {
        throw new FontProgramError('a TrueType font program with no Unicode cmap, asked for a character FreeType gives a glyph name as its second');
      }
      const glyphs = found?.plain.length ? found.plain : found?.variants ?? [];
      if (glyphs.length > 1) throw new FontProgramError('a TrueType font program with two glyphs named for one character, and no Unicode cmap');
      return glyphs[0] ?? 0;
    },
  };
  const subtables = synthetic ? [...facts.subtables, synthetic] : facts.subtables;
  const subtable = (platform: number, encodingId: number) => subtables.find((one) => one.platform === platform && one.encoding === encodingId);
  // What PDFium reads as the Unicode subtable: the first (3, 1), else the
  // one other that is Unicode (Apple's platform, or (3, 10)). Between two
  // of those it is not worked out which.
  const otherUnicode = subtables.filter((one) => one.platform === 0 || (one.platform === 3 && one.encoding === 10));
  const unicodeSubtable = subtable(3, 1) ?? otherUnicode[0];
  if (!subtable(3, 1) && otherUnicode.length > 1) {
    throw new FontProgramError('a TrueType font program with several Unicode subtables and none of them (3, 1)');
  }
  const macSubtable = subtable(1, 0);
  const symbolSubtable = subtable(3, 0);
  /** FreeType's lookup: no glyph for an index past the last. */
  const glyphIn = (table: CmapSubtable | undefined, key: number): number => {
    if (!table || !(key >= 0)) return 0;
    const glyph = table.glyph(key);
    if (glyph === undefined) throw new FontProgramError('a TrueType font program with a cmap this reader does not follow');
    return glyph > 0 && glyph < glyphCount ? glyph : 0;
  };
  /** A symbol subtable, under the code and then the code in F000, F100 and F200. */
  const symbolGlyph = (code: number): number => {
    for (const prefix of [0, 0xf000, 0xf100, 0xf200]) {
      const glyph = glyphIn(symbolSubtable, prefix + code);
      if (glyph) return glyph;
    }
    return 0;
  };
  // The subtable FreeType has selected when no other is asked for: a
  // Unicode one, the widest it finds, read from the last.
  const fallbackSubtable = (): CmapSubtable | undefined => {
    const wide = [...subtables].reverse().find((one) => (one.platform === 3 && one.encoding === 10) || (one.platform === 0 && one.encoding === 4));
    return wide ?? [...subtables].reverse().find((one) => (one.platform === 3 && one.encoding === 1) || (one.platform === 0 && one.encoding !== 5));
  };

  // ----- the base encoding it goes by (`DetermineEncoding`) -----
  // (`named` sets `base` from a closure, which the compiler does not follow.)
  const chosen = base as BaseEncoding;
  let used = chosen;
  if (symbolic && (chosen === 'winansi' || chosen === 'macroman') && subtables.length > 0) {
    const windows = subtables.some((one) => one.platform === 0 || one.platform === 3);
    const mac = subtables.some((one) => one.platform === 1);
    if (chosen === 'winansi' && !windows) used = mac ? 'macroman' : 'builtin';
    if (chosen === 'macroman' && !mac) used = windows ? 'winansi' : 'builtin';
  }

  /** The glyph name a code has: by /Differences, else by the base encoding. */
  const nameOf = (code: number): string | undefined => {
    const given = differences?.get(code);
    if (given !== undefined && given !== '') return given;
    if (used === 'other') throw new FontProgramError('a simple TrueType font in an encoding whose glyph names are not worked out here');
    const name = ENCODING_TABLES[used]?.[code];
    return name === undefined || name === '' ? undefined : name;
  };
  /** The Unicode value of a glyph name, as the Adobe Glyph List gives it; 0 for a name it does not hold. */
  const unicodeOf = (name: string): number => glyphNameUnicode(name).unicode;

  // ----- `LoadGlyphMap` -----
  // By glyph names: a font that is flagged nonsymbolic, or one that names
  // /WinAnsiEncoding or /MacRomanEncoding and has no /Differences.
  if (((used === 'winansi' || used === 'macroman') && differences === undefined) || nonsymbolic) {
    const kind = unicodeSubtable ? 'unicode'
      : nonsymbolic ? (macSubtable ? 'mac' : symbolSubtable ? 'symbol' : 'other')
        : symbolSubtable ? 'symbol' : macSubtable ? 'mac' : 'other';
    // The subtable left selected, which a code with no name is read from, and /ToUnicode's value.
    const selected = kind === 'unicode' ? unicodeSubtable : kind === 'mac' ? macSubtable : kind === 'symbol' ? symbolSubtable : fallbackSubtable();
    return (code) => {
      const name = nameOf(code);
      if (name === undefined) return glyphIn(selected, code);
      const unicode = unicodeOf(name);
      let glyph = 0;
      if (kind === 'symbol') {
        glyph = symbolGlyph(code);
      } else if (unicode !== 0 && kind === 'unicode') {
        glyph = glyphIn(unicodeSubtable, unicode);
      } else if (unicode !== 0 && kind === 'mac') {
        const macCode = MAC_ROMAN_CODES.get(unicode) ?? 0;
        glyph = macCode === 0 ? glyphNamed(name) : glyphIn(macSubtable, macCode);
      }
      if (glyph !== 0) return glyph;
      if (name === '.notdef') return glyphIn(selected, 0x20);
      glyph = glyphNamed(name);
      if (glyph !== 0 || !hasToUnicode) return glyph;
      // What /ToUnicode gives the code, else what the name stands for.
      const again = facts.toUnicode(code) ?? unicode;
      return again ? glyphIn(selected, again) : 0;
    };
  }
  // By the code: a symbol subtable, if it holds any of the font's codes; else a Macintosh one.
  if (symbolSubtable && Array.from({ length: 256 }, (_unused, code) => symbolGlyph(code)).some((glyph) => glyph !== 0)) return symbolGlyph;
  if (macSubtable) return (code) => glyphIn(macSubtable, code);
  // Else a Unicode one, under the code; and failing every subtable, the code as the glyph's index.
  const last = fallbackSubtable();
  if (last && Array.from({ length: 256 }, (_unused, code) => glyphIn(last, code)).some((glyph) => glyph !== 0)) return (code) => glyphIn(last, code);
  return (code) => code;
}

/**
 * The characters the glyph names of a Type 1 or CFF program stand for, as
 * FreeType makes a Unicode charmap of them (`ps_unicodes_init`): for each
 * character, the glyphs whose name gives it, a variant (`a.sc`) with the
 * plain name, and the second character of the names that have two.
 * `names` gives each glyph's name by its index.
 */
export function namedCharacters(names: Iterable<readonly [index: number, name: string]>): Map<number, number[]> {
  const characters = new Map<number, number[]>();
  const add = (unicode: number, index: number) => {
    if (unicode === 0) return;
    const glyphs = characters.get(unicode);
    if (glyphs) glyphs.push(index);
    else characters.set(unicode, [index]);
  };
  for (const [index, name] of names) {
    const { unicode } = glyphNameUnicode(name);
    add(unicode, index);
    for (const [extra, second] of EXTRA_CHARACTERS) if (name === extra) add(second, index);
  }
  return characters;
}

/**
 * The characters PDFium looks for in the Unicode charmap FreeType makes
 * of a Type 1 or CFF program's glyph names, for `code` of the simple font
 * `dict`, when the program has no glyph of the name the code stands for
 * (`CPDF_Type1Font::LoadGlyphMap`): the character of the code's name, by
 * FreeType's reading of names; and where PDFium has no name for the code,
 * the code itself. The name is the one /Differences gives the code, else
 * the one its base encoding does (`CPDF_SimpleFont::LoadCommon`,
 * `LoadPDFEncoding`): /WinAnsiEncoding or /MacRomanEncoding where
 * /Encoding names one (as a name, or as a dictionary's /BaseEncoding),
 * /WinAnsiEncoding for /MacExpertEncoding given as a name, and otherwise
 * /StandardEncoding for a font not flagged symbolic and no name at all
 * for one that is. Where the base encoding is one whose names are not
 * carried here (/MacExpertEncoding under a dictionary), `pdfjsName`, the
 * name pdf.js gives the code, stands in, with the code; as it does under
 * /PDFDocEncoding, which is held to more than this before it is asked
 * (`pdfDocName`).
 */
export function fallbackCharacters(doc: PDFDocument, dict: PDFDict, code: number, pdfjsName: string | undefined): Set<number> {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  const characterOf = (name: string | undefined) => (name === undefined ? 0 : glyphNameUnicode(name).unicode);
  const encoding = resolve(dict.get(N('Encoding')));
  const differences = encoding instanceof PDFDict ? resolve(encoding.get(N('Differences'))) : undefined;
  if (differences instanceof PDFArray) {
    let at = -1;
    let named: string | undefined;
    for (const entry of differences.asArray().map(resolve)) {
      if (entry instanceof PDFNumber) at = entry.asNumber();
      else if (entry instanceof PDFName && at++ === code) named = entry.decodeText();
    }
    // The last name given for the code is its name; one that stands for no character finds nothing.
    if (named !== undefined) return new Set([characterOf(named)].filter((character) => character !== 0));
  }
  const base = encoding instanceof PDFName ? encoding : encoding instanceof PDFDict ? resolve(encoding.get(N('BaseEncoding'))) : undefined;
  const baseName = base instanceof PDFName ? base.decodeText() : undefined;
  const descriptor = resolve(dict.get(N('FontDescriptor')));
  const flags = descriptor instanceof PDFDict ? resolve(descriptor.get(N('Flags'))) : undefined;
  const symbolic = flags instanceof PDFNumber && (Math.trunc(flags.asNumber()) & SYMBOLIC) !== 0;
  let table: readonly string[] | undefined;
  if (baseName === 'WinAnsiEncoding' || (baseName === 'MacExpertEncoding' && encoding instanceof PDFName)) table = WIN_ANSI_ENCODING;
  else if (baseName === 'MacRomanEncoding') table = MAC_ROMAN_ENCODING;
  else if (baseName === 'MacExpertEncoding' || baseName === 'PDFDocEncoding') table = undefined;
  else if (!symbolic) table = STANDARD_ENCODING;
  if (table) return new Set([characterOf(table[code] || undefined)].filter((character) => character !== 0));
  // No name PDFium has for the code, or none carried here: the code itself, as it reads a charmap, and pdf.js's name for it.
  return new Set([code, characterOf(pdfjsName)].filter((character) => character !== 0));
}

/**
 * Whether the simple font `dict` names /MacExpertEncoding for its
 * /Encoding, as a name: PDFium reads that as /WinAnsiEncoding in a font
 * of any kind (`CPDF_SimpleFont::LoadPDFEncoding`), and pdf.js as the
 * expert set it is. Under an encoding dictionary's /BaseEncoding PDFium
 * keeps it for a font that is not TrueType, and the two agree.
 */
export function namesMacExpert(doc: PDFDocument, dict: PDFDict): boolean {
  const encoding = dict.get(N('Encoding'));
  return (encoding instanceof PDFRef ? doc.context.lookup(encoding) : encoding) === N('MacExpertEncoding');
}

/** The name /WinAnsiEncoding gives `code`, which PDFium takes for it in a font that names /MacExpertEncoding. */
export const winAnsiName = (code: number): string | undefined => WIN_ANSI_ENCODING[code] || undefined;

/**
 * The glyph name PDFium has for `code` of the simple font `dict` where
 * the font goes by /PDFDocEncoding, as its /Encoding or as an encoding
 * dictionary's /BaseEncoding, and /Differences gives the code no name of
 * its own: the name of PDFium's table (font-encodings.ts), '' for a code
 * the table has none for. Undefined for any other font and code, where
 * PDFium goes by what pdf.js goes by.
 *
 * pdf.js knows three encodings by name and falls back from any other: to
 * the program's own encoding in a font flagged symbolic, to
 * /StandardEncoding in one that is not. PDFium reads /PDFDocEncoding
 * (`CPDF_Font::GetPredefinedEncoding`). So in a symbolic font whose own
 * encoding gives code 65 the glyph `B`, `(A)` is `B` to the signer and `A`
 * in Chrome; and in one that is not, the apostrophe (39) is `quoteright`
 * to pdf.js and `quotesingle` to PDFium, as are the codes from 128 on.
 */
export function pdfDocName(doc: PDFDocument, dict: PDFDict, code: number): string | undefined {
  const resolve = (value: PDFObject | undefined) => (value instanceof PDFRef ? doc.context.lookup(value) : value);
  const encoding = resolve(dict.get(N('Encoding')));
  const base = encoding instanceof PDFName ? encoding : encoding instanceof PDFDict ? resolve(encoding.get(N('BaseEncoding'))) : undefined;
  if (base !== N('PDFDocEncoding')) return undefined;
  const differences = encoding instanceof PDFDict ? resolve(encoding.get(N('Differences'))) : undefined;
  if (differences instanceof PDFArray) {
    let at = -1;
    for (const entry of differences.asArray().map(resolve)) {
      if (entry instanceof PDFNumber) at = entry.asNumber();
      else if (entry instanceof PDFName && at++ === code) return undefined;
    }
  }
  return PDF_DOC_ENCODING[code] ?? '';
}
