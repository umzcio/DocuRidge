/**
 * The glyph PDFium draws for a code of a simple TrueType font
 * (font-pdfium-glyph.ts). Every row here is what PDFium 151 (pypdfium2) drew
 * for a font made this way, read from the width of the glyph on the page:
 * 2,508 such fonts were drawn, over every pairing of the `cmap`s, encodings
 * and flags below, with and without a /ToUnicode and glyph names, and the
 * reading agreed with each. What pdf.js makes of the same fonts, and the
 * rule, is in pdfjs-font-check.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { PDFDict, PDFDocument } from 'pdf-lib';
import { cmapSubtables } from './font-cmap';
import { FontProgramError } from './font-outline';
import { pdfiumSimpleTrueTypeGlyphs } from './font-pdfium-glyph';
import { simpleTrueTypeFont, trueTypeFont } from './__fixtures__/font-programs';

const GLYPHS = Array.from({ length: 12 }, () => new Uint8Array(0));
type Subtables = NonNullable<NonNullable<Parameters<typeof trueTypeFont>[1]>['subtables']>;
const UNICODE = { 0x41: 1, 0x42: 2, 0x20ac: 3, 0x80: 4, 0xe9: 5, 0xf041: 6, 0x20: 7 };
const MAC = { 0x41: 1, 0x8e: 2, 0xe9: 3, 0xdb: 4, 0x80: 5 };
const OTHER = { 0x41: 6, 0x20ac: 7, 0xe9: 8, 0x80: 9 };
const CMAPS: Record<string, Subtables> = {
  none: [],
  u: [{ platform: 3, encoding: 1, map: UNICODE }],
  uSparse: [{ platform: 3, encoding: 1, map: { 0x42: 2, 0x80: 4, 0x20: 7 } }],
  s: [{ platform: 3, encoding: 0, map: { 0x41: 1, 0xf041: 2, 0xf141: 3, 0xf241: 4, 0xf080: 5, 0xe9: 6 } }],
  sF1: [{ platform: 3, encoding: 0, map: { 0xf141: 3, 0xf280: 4 } }],
  sF0: [{ platform: 3, encoding: 0, map: { 0xf041: 2, 0xf0e9: 5 } }],
  m: [{ platform: 1, encoding: 0, map: MAC }],
  mCode: [{ platform: 1, encoding: 0, map: { 0xe9: 3, 0x80: 5 } }],
  mu: [{ platform: 1, encoding: 0, map: MAC }, { platform: 3, encoding: 1, map: OTHER }],
  ms: [{ platform: 1, encoding: 0, map: MAC }, { platform: 3, encoding: 0, map: { 0xf041: 6, 0xf180: 7, 0xe9: 8 } }],
  su: [{ platform: 3, encoding: 0, map: { 0xf041: 6, 0xf180: 7, 0xe9: 8 } }, { platform: 3, encoding: 1, map: { 0x41: 1, 0x20ac: 3, 0x80: 4, 0xe9: 5 } }],
  a: [{ platform: 0, encoding: 3, map: UNICODE }],
  a4: [{ platform: 0, encoding: 4, map: UNICODE }],
  w10: [{ platform: 3, encoding: 10, map: UNICODE }],
  am: [{ platform: 0, encoding: 3, map: OTHER }, { platform: 1, encoding: 0, map: MAC }],
  uu: [{ platform: 3, encoding: 1, map: OTHER }, { platform: 3, encoding: 1, map: { 0x41: 1, 0x20ac: 3, 0x80: 4, 0xe9: 5 } }],
};
const ENCODINGS: Record<string, unknown> = {
  none: null, win: 'WinAnsiEncoding', mac: 'MacRomanEncoding', expert: 'MacExpertEncoding', odd: 'FooEncoding',
  dict: { Type: 'Encoding' }, diff: { Type: 'Encoding', Differences: [65, 'eacute'] },
  diffWin: { Type: 'Encoding', BaseEncoding: 'WinAnsiEncoding', Differences: [65, 'Euro', 128, 'A'] },
  diffEmpty: { Type: 'Encoding', BaseEncoding: 'WinAnsiEncoding', Differences: [] },
  diffUni: { Type: 'Encoding', Differences: [65, 'uni0042', 128, '.notdef'] },
};
/** What /ToUnicode gives the three codes, where a font has one. */
const TO_UNICODE: Record<number, number> = { 0x41: 0x42, 0x80: 0x20, 0xe9: 0xe9 };
/** The glyphs a `post` table names, where a font has names. */
const NAMES = { 10: 'A', 11: 'Euro', 9: 'eacute' };

/** The glyphs PDFium draws for the codes `A`, 0x80 and 0xE9 of the font `name` describes: its `cmap`, /Encoding and /Flags, then `tu` and `post`. */
async function glyphsOf(name: string): Promise<number[]> {
  const [cmap, encoding, flags, ...more] = name.split('-') as [string, string, string, ...string[]];
  const program = trueTypeFont(GLYPHS, { subtables: CMAPS[cmap]!, ...(more.includes('post') ? { names: NAMES } : {}) });
  const doc = await PDFDocument.create();
  const ref = simpleTrueTypeFont(doc, program, { flags: Number(flags.slice(1)), encoding: ENCODINGS[encoding], ...(more.includes('tu') ? { toUnicode: TO_UNICODE } : {}) });
  const glyphOf = pdfiumSimpleTrueTypeGlyphs(doc, doc.context.lookup(ref, PDFDict), program, {
    subtables: cmapSubtables(program)!, glyphCount: GLYPHS.length, toUnicode: (code) => TO_UNICODE[code],
  });
  return [0x41, 0x80, 0xe9].map(glyphOf);
}

describe('pdfiumSimpleTrueTypeGlyphs', () => {
  it.each<[string, number[]]>([
    // A Unicode subtable: under the name's character where the font goes by names, under the code where it does not.
    ['u-win-f32', [1, 3, 5]],
    ['u-win-f4', [1, 3, 5]],
    ['u-none-f4', [1, 4, 5]],
    ['u-none-f32', [1, 4, 0]],
    ['u-diffWin-f32', [3, 1, 5]],
    ['u-diffUni-f32', [2, 7, 0]],
    ['u-expert-f32', [1, 3, 5]],
    ['u-odd-f32', [1, 4, 0]],
    ['u-dict-f4', [1, 4, 5]],
    ['u-diffEmpty-f4', [1, 4, 5]],
    // The name's glyph is not there: again under what /ToUnicode gives the code.
    ['uSparse-win-f32', [0, 0, 0]],
    ['uSparse-win-f32-tu', [2, 7, 0]],
    // A symbol subtable: under the code, then the code in F000, F100 and F200.
    ['s-none-f4', [1, 5, 6]],
    ['s-win-f32', [1, 5, 6]],
    ['s-win-f4', [1, 5, 6]],
    ['sF1-none-f4', [3, 4, 0]],
    ['sF0-none-f4', [2, 0, 5]],
    ['sF1-diff-f4', [3, 4, 0]],
    // A Macintosh subtable: under the Mac OS Roman code of the name's character, or under the code.
    ['m-win-f32', [1, 0, 2]],
    ['m-mac-f32', [1, 5, 3]],
    ['m-none-f4', [1, 5, 3]],
    ['mCode-win-f32', [0, 0, 0]],
    // With glyph names and no Unicode subtable, FreeType makes one of the names, and that is the one read.
    ['m-win-f32-post', [10, 11, 9]],
    ['m-mac-f32-tu-post', [10, 0, 9]],
    ['m-win-f4-post', [10, 11, 9]],
    ['none-none-f4-post', [10, 0, 9]],
    ['none-win-f4-post', [10, 11, 9]],
    // Several subtables: which one.
    ['mu-win-f32', [6, 7, 8]],
    ['mu-none-f4', [1, 5, 3]],
    ['ms-win-f32', [1, 0, 2]],
    ['ms-none-f4', [6, 7, 8]],
    ['ms-win-f4', [6, 7, 8]],
    ['su-none-f4', [6, 7, 8]],
    ['su-win-f4', [1, 3, 5]],
    ['am-win-f32', [6, 7, 8]],
    ['uu-win-f32', [6, 7, 8]],
    ['uu-none-f4', [1, 4, 5]],
    // Apple's Unicode platform and (3, 10) are read as (3, 1) is.
    ['a-win-f32', [1, 3, 5]],
    ['a4-none-f4', [1, 4, 5]],
    ['w10-win-f32', [1, 3, 5]],
    // No subtable at all: glyph 0 by names, the code as the glyph's index without them.
    ['none-win-f32', [0, 0, 0]],
    ['none-none-f4', [65, 128, 233]],
  ])('%s', async (name, glyphs) => {
    expect(await glyphsOf(name)).toEqual(glyphs);
  });

  it('does not say which of two Unicode subtables PDFium reads when neither is (3, 1)', async () => {
    const program = trueTypeFont(GLYPHS, { subtables: [{ platform: 0, encoding: 3, map: UNICODE }, { platform: 3, encoding: 10, map: OTHER }] });
    const doc = await PDFDocument.create();
    const dict = doc.context.lookup(simpleTrueTypeFont(doc, program), PDFDict);
    expect(() => pdfiumSimpleTrueTypeGlyphs(doc, dict, program, { subtables: cmapSubtables(program)!, glyphCount: 12, toUnicode: () => undefined }))
      .toThrow(FontProgramError);
  });

  it('does not say which of two glyphs named for one character the subtable made of names gives', async () => {
    const program = trueTypeFont(GLYPHS, { subtables: [{ platform: 1, encoding: 0, map: MAC }], names: { 10: 'A', 11: 'A.alt', 9: 'uni0041' } });
    const doc = await PDFDocument.create();
    const dict = doc.context.lookup(simpleTrueTypeFont(doc, program), PDFDict);
    const glyphOf = pdfiumSimpleTrueTypeGlyphs(doc, dict, program, { subtables: cmapSubtables(program)!, glyphCount: 12, toUnicode: () => undefined });
    expect(() => glyphOf(0x41)).toThrow(/two glyphs named for one character/);
    expect(glyphOf(0xe9)).toBe(0);
  });
});
