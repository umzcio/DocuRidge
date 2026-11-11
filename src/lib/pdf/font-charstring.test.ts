/**
 * The charstring interpreter (font-charstring.ts) through the CFF and Type 1
 * readers (font-cff.ts, font-type1.ts): which malformed charstrings FreeType
 * still draws and which it fails. Every expectation is what PDFium 151
 * (pypdfium2) drew for the same program in a PDF: a control box where it
 * drew the glyph, `null` where it drew nothing.
 */
import { describe, expect, it } from 'vitest';
import { CffProgram } from './font-cff';
import { charstringPath, type CharstringFont } from './font-charstring';
import { FontProgramError, pathBox, type GlyphBox } from './font-outline';
import { Type1Program } from './font-type1';
import { BOX_EM, cffFont, type1Box, type1Font, type2Box, type Charstring } from './__fixtures__/font-programs';

/** Glyph `A` of a CFF program made of `glyph` and `subrs`, in ems. */
function cff(glyph: Charstring, subrs: Charstring[] = [], topDict?: number[]): GlyphBox | null {
  const program = new CffProgram(cffFont([glyph], subrs, { topDict }));
  return pathBox(program.glyphPath(1), program.glyphMatrix(1));
}

/** Glyph `name` of a Type 1 program made of `glyphs` and `subrs`, in ems. */
function type1(glyphs: Record<string, Charstring>, subrs: Charstring[] = [], name = 'A'): GlyphBox | null {
  const program = new Type1Program(type1Font({ '.notdef': [0, 500, 'hsbw', 'endchar'], ...glyphs }, subrs).program);
  return pathBox(program.glyphPath(program.glyphIndex(name)), program.matrix);
}

/** Subroutines where each calls the next and the last runs `last`: calling the first nests `depth` deep. */
const chain = (depth: number, bias: number, last: Charstring): Charstring[] =>
  Array.from({ length: depth }, (_, i) => (i === depth - 1 ? [...last, 'return'] : [i + 1 - bias, 'callsubr', 'return']));
const stems = (count: number): number[] => new Array<number>(count * 2).fill(10);
const close = (box: GlyphBox | null, expected: readonly number[]) => {
  expect(box).not.toBeNull();
  box!.forEach((value, i) => expect(value).toBeCloseTo(expected[i]!, 6));
};

describe('Type 2 charstrings FreeType draws', () => {
  it('a rectangle', () => close(cff([...type2Box(), 'endchar']), BOX_EM));

  it.each([1, 10, 11, 16])('an outline %i subroutines deep (pdf.js empties one past 10)', (depth) => {
    close(cff([-107, 'callsubr', 'endchar'], chain(depth, 107, type2Box())), BOX_EM);
  });

  it.each([
    ['`rrcurveto` with three operands, which draws nothing', [100, 0, 'rmoveto', 1, 2, 3, 'rrcurveto', 800, 0, 'rlineto', 0, 700, 'rlineto', -800, 0, 'rlineto', 'endchar']],
    ['`rrcurveto` with none', [100, 0, 'rmoveto', 800, 0, 'rlineto', 'rrcurveto', 0, 700, 'rlineto', -800, 0, 'rlineto', 'endchar']],
    ['`hvcurveto` with two operands', [...type2Box(), 1, 2, 'hvcurveto', 'endchar']],
    ['no `endchar`', type2Box()],
    ['a full operand stack of 48', [...new Array<number>(46).fill(0), 100, 0, 'rmoveto', ...type2Box().slice(3), 'endchar']],
    ['96 stem hints', [...stems(24), 'hstem', ...stems(24), 'hstem', ...stems(24), 'vstem', ...stems(24), 'vstem', ...type2Box(), 'endchar']],
    ['a hint mask over 96 stems', [
      ...stems(24), 'hstemhm', ...stems(24), 'hstemhm', ...stems(24), 'vstemhm', ...stems(24), 'hintmask', new Uint8Array(12).fill(255),
      ...type2Box(), 'endchar',
    ]],
  ] as Array<[string, Charstring]>)('with %s', (_name, glyph) => close(cff(glyph), BOX_EM));

  it('from the origin when it draws before it moves', () => {
    close(cff([800, 0, 'rlineto', 0, 700, 'rlineto', -800, 0, 'rlineto', 'endchar']), [0, 0, 0.8, 0.7]);
  });

  it('by the FontMatrix of its font', () => {
    // FontMatrix [0.00048828125 0 0 0.00048828125 0 0], 2048 units to the em.
    const term = [30, 0x0a, 0x00, 0x04, 0x88, 0x28, 0x12, 0x5f];
    const double = type2Box().map((value) => (typeof value === 'number' ? value * 2 : value));
    close(cff([...double, 'endchar'], [], [...term, 139, 139, ...term, 139, 139, 12, 7]), [200 / 2048, 0, 1800 / 2048, 1400 / 2048]);
  });
});

describe('Type 2 charstrings FreeType fails, and draws nothing for', () => {
  it.each([
    ['an outline 17 subroutines deep', [-107, 'callsubr', 'endchar'], chain(17, 107, type2Box())],
    ['`rlineto` with an odd operand', [...type2Box(), 5, 'rlineto', 'endchar'], []],
    ['`rcurveline` short of its line', [...type2Box(), 5, 'rcurveline', 'endchar'], []],
    ['`rmoveto` with no operand', ['rmoveto', ...type2Box(), 'endchar'], []],
    ['a 49th operand', [...new Array<number>(49).fill(0), 'drop', ...type2Box(), 'endchar'], []],
    ['a 97th stem hint', [
      ...stems(24), 'hstem', ...stems(24), 'hstem', ...stems(24), 'vstem', ...stems(24), 'vstem', 10, 10, 'vstem', ...type2Box(), 'endchar',
    ], []],
    ['a hint mask over 97 stems', [
      ...stems(24), 'hstemhm', ...stems(24), 'hstemhm', ...stems(24), 'vstemhm', ...stems(24), 'vstemhm', 10, 10, 'hintmask',
      new Uint8Array(13).fill(255), ...type2Box(), 'endchar',
    ], []],
    ['a `return` outside a subroutine', [...type2Box(), 'return', 'endchar'], []],
    ['a call to a subroutine the font does not have', [...type2Box(), 500, 'callsubr', 'endchar'], []],
  ] as Array<[string, Charstring, Charstring[]]>)('%s', (_name, glyph, subrs) => {
    expect(cff(glyph, subrs)).toBeNull();
  });
});

describe('charstrings whose result FreeType does not fix are not read', () => {
  it.each([
    ['`random`', ['random', 'drop', ...type2Box(), 'endchar']],
    ['`roll`, which FreeType versions apply to different ends of the stack', [100, 0, 5, 2, 1, 'roll', 'drop', 'rmoveto', 'endchar']],
  ] as Array<[string, Charstring]>)('%s', (_name, glyph) => {
    expect(() => cff(glyph)).toThrow(FontProgramError);
  });

  it('nor a font that spends the step budget', () => {
    const program = new CffProgram(cffFont([[...type2Box(), 'endchar']]));
    expect(() => program.glyphPath(1, { steps: 5 })).toThrow(FontProgramError);
  });

  it('nor a Type 1 glyph that spends it on operators the first pass steps over', () => {
    // FreeType reads a Type 1 charstring twice, the first time for its hints,
    // stepping over the path operators. A subroutine of 100,000 of them,
    // called a hundred times, is ten million bytes read: charged by the
    // call, it cost 300 steps, and a font of 17 KB ran for 45 seconds.
    const leaf = new Uint8Array(100_001).fill(5);
    leaf[100_000] = 11;
    const caller = Uint8Array.from([...Array.from({ length: 100 }, () => [139, 10]).flat(), 11]);
    const font: CharstringFont = { type1: true, globalSubrs: [], localSubrs: [leaf, caller], globalBias: 0, localBias: 0, seacComponent: () => undefined };
    // The glyph ends its first pass in a failure (a `return` outside any
    // subroutine), so nothing of it is read a second time, charged.
    expect(() => charstringPath(Uint8Array.from([140, 10, 11]), font, { steps: 1_000_000 })).toThrow(FontProgramError);
    // A real glyph's worth of them is read.
    const small: CharstringFont = { ...font, localSubrs: [leaf.subarray(99_000), caller] };
    expect(charstringPath(Uint8Array.from([140, 10, 14]), small, { steps: 1_000_000 })).toEqual([]);
  });
});

describe('Type 1 charstrings FreeType draws', () => {
  it('a rectangle', () => close(type1({ A: [...type1Box(), 'endchar'] }), BOX_EM));

  it('with an operator short of operands, which pdf.js empties the glyph at', () => {
    close(type1({ A: [0, 1000, 'hsbw', 'hlineto', ...type1Box().slice(3), 'endchar'] }), BOX_EM);
  });

  it.each([1, 9, 10, 16])('an outline %i subroutines deep', (depth) => {
    close(type1({ A: [0, 1000, 'hsbw', 0, 'callsubr', 'endchar'] }, chain(depth, 0, type1Box().slice(3))), BOX_EM);
  });

  it('with more than 96 stem hints, unhinted', () => {
    const hints = Array.from({ length: 97 }, () => [10, 10, 'hstem']).flat();
    close(type1({ A: [0, 1000, 'hsbw', ...hints, ...type1Box().slice(3), 'endchar'] }), BOX_EM);
  });

  it('with `div`, and with no `endchar`', () => {
    close(type1({ A: [0, 1000, 'hsbw', 200, 2, 'div', 0, 'rmoveto', 800, 0, 'rlineto', 0, 700, 'rlineto', -800, 0, 'rlineto', 'closepath', 'endchar'] }), BOX_EM);
    close(type1({ A: type1Box() }), BOX_EM);
  });

  it('a glyph `seac` composes of two', () => {
    // `A` with `acute` moved 200 right and 600 up.
    const glyphs = {
      A: [...type1Box([100, 0, 500, 400]), 'endchar'],
      acute: [...type1Box([0, 0, 200, 100]), 'endchar'],
      Aacute: [0, 1000, 'hsbw', 0, 200, 600, 65, 194, 'seac'],
    };
    close(type1(glyphs, [], 'Aacute'), [0.1, 0, 0.5, 0.7]);
  });
});

describe('Type 1 charstrings FreeType fails, and draws nothing for', () => {
  it.each([
    ['`rmoveto` with one operand', { A: [0, 1000, 'hsbw', 5, 'rmoveto', ...type1Box().slice(3), 'endchar'] }, [], 'A'],
    ['`rlineto` with an odd operand', { A: [...type1Box(), 5, 'rlineto', 'endchar'] }, [], 'A'],
    ['an outline 17 subroutines deep', { A: [0, 1000, 'hsbw', 0, 'callsubr', 'endchar'] }, chain(17, 0, type1Box().slice(3)), 'A'],
    ['a 49th operand', { A: [0, 1000, 'hsbw', ...new Array<number>(49).fill(0), ...type1Box().slice(3), 'endchar'] }, [], 'A'],
    ['a `seac` naming a glyph the font does not have', {
      A: [...type1Box([100, 0, 500, 400]), 'endchar'],
      Aacute: [0, 1000, 'hsbw', 0, 200, 600, 65, 194, 'seac'],
    }, [], 'Aacute'],
  ] as Array<[string, Record<string, Charstring>, Charstring[], string]>)('%s', (_name, glyphs, subrs, name) => {
    expect(type1(glyphs, subrs, name)).toBeNull();
  });
});
