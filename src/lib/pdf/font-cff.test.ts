/**
 * The CFF reader (font-cff.ts): the tables that lead to a charstring, and
 * the programs FreeType does not open. What it draws from a charstring is
 * font-charstring.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { CffProgram } from './font-cff';
import { FontProgramError, pathBox, plainFontMatrix } from './font-outline';
import { BOX_EM, cffFont, type2Box, type Charstring } from './__fixtures__/font-programs';

const A: Charstring = [...type2Box(), 'endchar'];
const B: Charstring = [...type2Box([300, 300, 400, 400]), 'endchar'];
/** Where the Top DICT of a program from `cffFont` starts: after the header, the Name INDEX and its own INDEX header. */
const TOP_DICT = 4 + 10 + 7;

describe('a CFF program is read as FreeType reads it', () => {
  it('finds each glyph by its index, and names it by the charset', () => {
    const program = new CffProgram(cffFont([A, B]));
    expect(program.glyphCount).toBe(3);
    expect(program.cidKeyed).toBe(false);
    expect([0, 1, 2, 3].map((gid) => program.glyphName(gid))).toEqual(['.notdef', 'A', 'B', undefined]);
    expect(pathBox(program.glyphPath(1), program.glyphMatrix(1))!.map((v) => Math.round(v * 1000) / 1000)).toEqual([...BOX_EM]);
    expect(pathBox(program.glyphPath(2), program.glyphMatrix(2))!.map((v) => Math.round(v * 1000) / 1000)).toEqual([0.3, 0.3, 0.4, 0.4]);
    expect(program.glyphPath(0)).toEqual([]);
    expect(program.glyphPath(3)).toEqual([]);
  });

  it('reads the program from an offset, as inside an OpenType wrapper, and scales by the wrapper\'s units per em', () => {
    const bare = cffFont([A]);
    const wrapped = new Uint8Array(100 + bare.length);
    wrapped.set(bare, 100);
    const program = new CffProgram(wrapped, 100, 2000);
    expect(pathBox(program.glyphPath(1), program.glyphMatrix(1))!.map((v) => Math.round(v * 1000) / 1000)).toEqual([0.05, 0, 0.45, 0.35]);
  });
});

describe('a CFF program FreeType does not open, or opens by rules this reader does not follow, is not read', () => {
  it.each([
    ['not a version 1 header', () => Uint8Array.from(cffFont([A])).fill(2, 0, 1)],
    ['an INDEX that runs past the end of the file', () => cffFont([A]).subarray(0, -3)],
    ['a known Top DICT operator with no operand', () => cffFont([A], [], { topDict: [1] })],
    ['a FontMatrix of five numbers', () => cffFont([A], [], { topDict: [139, 139, 139, 139, 139, 12, 7] })],
    ['charstrings that are not Type 2', () => cffFont([A], [], { topDict: [140, 12, 6] })],
    ['a multiple master font', () => cffFont([A], [], { topDict: [139, 139, 139, 139, 141, 12, 24] })],
  ] as Array<[string, () => Uint8Array]>)('%s', (_name, program) => {
    expect(() => new CffProgram(program())).toThrow(FontProgramError);
  });

  it('more glyphs than the predefined charset it names holds', () => {
    // 230 glyphs under ISOAdobe (229): the charset operator made one FreeType does not know.
    const program = Uint8Array.from(cffFont(new Array<Charstring>(229).fill(A)));
    expect(program[TOP_DICT + 5]).toBe(15);
    program[TOP_DICT + 5] = 22;
    expect(() => new CffProgram(program)).toThrow(/predefined charset/);
  });
});

describe('a FontMatrix is taken as written only when FreeType keeps it so', () => {
  it('takes the usual matrices', () => {
    expect(plainFontMatrix([0.001, 0, 0, 0.001, 0, 0])).toEqual([0.001, 0, 0, 0.001, 0, 0]);
    expect(plainFontMatrix([0.001, 0, 0.000167, 0.001, 0, 0])).toEqual([0.001, 0, 0.000167, 0.001, 0, 0]);
    expect(plainFontMatrix([1, 0, 0, 1, 0, 0])).toEqual([1, 0, 0, 1, 0, 0]);
  });

  it.each([
    ['an offset', [0.001, 0, 0, 0.001, 50, 0]],
    ['a fourth term of zero', [0.001, 0, 0, 0, 0, 0]],
    ['a fourth term too small for 16 bits of units per em', [0.00001, 0, 0, 0.00001, 0, 0]],
    ['a term above 1', [2, 0, 0, 1, 0, 0]],
    ['a term a thousand times the fourth', [1, 0, 0, 0.001, 0, 0]],
    ['a matrix close to degenerate', [0.001, 0.001, 0.001, 0.001, 0, 0]],
    ['a number that is not finite', [0.001, 0, 0, Number.NaN, 0, 0]],
  ] as Array<[string, number[]]>)('not %s', (_name, values) => {
    expect(() => plainFontMatrix(values)).toThrow(FontProgramError);
  });
});
