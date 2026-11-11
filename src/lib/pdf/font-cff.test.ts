/**
 * The CFF reader (font-cff.ts): the tables that lead to a charstring, and
 * the programs FreeType does not open. What it draws from a charstring is
 * font-charstring.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { CffProgram } from './font-cff';
import { FontProgramError, pathBox, plainFontMatrix } from './font-outline';
import { BOX_EM, cffFont, cffMatrix, cidCffFont, type2Box, type Charstring } from './__fixtures__/font-programs';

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

describe('a CID-keyed font\'s glyph takes the Top DICT\'s matrix times its Font DICT\'s', () => {
  const box = (program: CffProgram) => pathBox(program.glyphPath(1), program.glyphMatrix(1))!.map((v) => Math.round(v * 1000) / 1000);
  // A box of 6 by 45 units in an em of 64.
  const SMALL: Charstring = [...type2Box([6, 0, 58, 45]), 'endchar'];

  it('reads the two as Ghostscript writes a font of 64 units per em: thousandths, times 15.625', () => {
    const program = new CffProgram(cidCffFont([SMALL], { top: cffMatrix('0.001'), fd: cffMatrix('15.625') }));
    expect(program.cidKeyed).toBe(true);
    expect(box(program)).toEqual([0.094, 0, 0.906, 0.703]);
  });

  it('reads either alone', () => {
    expect(box(new CffProgram(cidCffFont([SMALL], { fd: cffMatrix('0.015625') })))).toEqual([0.094, 0, 0.906, 0.703]);
    expect(box(new CffProgram(cidCffFont([SMALL], { top: cffMatrix('0.015625') })))).toEqual([0.094, 0, 0.906, 0.703]);
    expect(box(new CffProgram(cidCffFont([A])))).toEqual([...BOX_EM]);
  });

  it.each<[string, { top?: number[]; fd?: number[] }]>([
    ['a Font DICT matrix above 1 with no Top DICT matrix to bring it back', { fd: cffMatrix('15.625') }],
    ['a product above 1', { top: cffMatrix('0.5'), fd: cffMatrix('15.625') }],
    ['a product whose units per em are not a whole number', { top: cffMatrix('0.001'), fd: cffMatrix('300') }],
    ['a Top DICT matrix whose own units per em are not', { top: cffMatrix('0.3'), fd: cffMatrix('0.01') }],
  ])('does not follow %s', (_name, options) => {
    const program = new CffProgram(cidCffFont([SMALL], options));
    expect(() => program.glyphMatrix(1)).toThrow(/FontMatrix this reader does not follow/);
  });

  it('does not read a Font DICT matrix past any FreeType keeps', () => {
    expect(() => new CffProgram(cidCffFont([SMALL], { top: cffMatrix('0.001'), fd: cffMatrix('5000') }))).toThrow(FontProgramError);
  });
});

describe('a glyph\'s Font DICT is the one its FDSelect range names', () => {
  const SMALL: Charstring = [...type2Box([6, 0, 58, 45]), 'endchar'];
  const scale = (program: CffProgram, gid: number) => Math.round(program.glyphMatrix(gid)[0] * 1e6) / 1e6;

  it('in a format 3 table, from the range the glyph falls in', () => {
    const fds = [cffMatrix('0.001'), cffMatrix('0.002'), cffMatrix('0.004')];
    // Glyphs 0 and 1 in the first Font DICT, 2 in the third, 3 and 4 in the second.
    const program = new CffProgram(cidCffFont([SMALL, SMALL, SMALL, SMALL], { fds, select: [[0, 0], [2, 2], [3, 1]] }));
    expect([0, 1, 2, 3, 4].map((gid) => scale(program, gid))).toEqual([0.001, 0.001, 0.004, 0.002, 0.002]);
    // A glyph before the first range takes the first Font DICT, as FreeType's walk leaves it.
    const late = new CffProgram(cidCffFont([SMALL, SMALL], { fds, select: [[1, 1], [2, 2]] }));
    expect([0, 1, 2].map((gid) => scale(late, gid))).toEqual([0.001, 0.002, 0.004]);
  });

  it('without walking the table from its start for every glyph', () => {
    // A range a glyph: walked from the first range each time, 20,000 glyphs are two hundred million steps that nothing charges.
    const glyphs = 20000;
    const program = new CffProgram(cidCffFont(new Array<Charstring>(glyphs).fill(['endchar']), {
      fds: [[], cffMatrix('0.002')], select: Array.from({ length: glyphs + 1 }, (_, gid) => [gid, gid % 2] as const),
    }));
    let reads = 0;
    const counted = program as unknown as { u16(at: number): number };
    const u16 = counted.u16.bind(program);
    counted.u16 = (at) => {
      reads++;
      return u16(at);
    };
    for (let gid = 0; gid <= glyphs; gid++) expect(scale(program, gid)).toBe(gid % 2 ? 0.002 : 0.001);
    expect(reads).toBeLessThan(glyphs * 40);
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
    ['a fourth term above 1', [15.625, 0, 0, 15.625, 0, 0]],
    // FreeType rounds the units per em to a whole number (3 here), pdf.js scales by the number written.
    ['units per em that are not a whole number', [0.3, 0, 0, 0.3, 0, 0]],
    // Terms too far apart for FreeType's fixed-point reading: it takes a default matrix instead.
    ['a term a million times smaller than the others', [0.001, 0, 1e-13, 0.001, 0, 0]],
    ['a term a thousand times the fourth', [1, 0, 0, 0.001, 0, 0]],
    ['a matrix close to degenerate', [0.001, 0.001, 0.001, 0.001, 0, 0]],
    ['a number that is not finite', [0.001, 0, 0, Number.NaN, 0, 0]],
  ] as Array<[string, number[]]>)('not %s', (_name, values) => {
    expect(() => plainFontMatrix(values)).toThrow(FontProgramError);
  });
});
