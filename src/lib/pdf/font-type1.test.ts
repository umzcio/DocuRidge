/**
 * The Type 1 reader (font-type1.ts): which bytes FreeType takes for the
 * private dictionary and for each glyph, and which programs it does not
 * open.
 */
import { describe, expect, it } from 'vitest';
import { FontProgramError, pathBox } from './font-outline';
import { Type1Program } from './font-type1';
import {
  BOX_EM, TYPE1_CLEAR_TEXT, TYPE1_PRIVATE_END, TYPE1_PRIVATE_START, type1Box, type1CharStrings, type1Font, type1Program,
  type Charstring,
} from './__fixtures__/font-programs';

const NOTDEF: Charstring = [0, 500, 'hsbw', 'endchar'];
const SMALL = [300, 300, 400, 400] as const;
const A: Charstring = [...type1Box(), 'endchar'];
const B: Charstring = [...type1Box(SMALL), 'endchar'];

const box = (program: Type1Program, name: string) => pathBox(program.glyphPath(program.glyphIndex(name)), program.matrix);
const round = (values: readonly number[] | null) => values?.map((value) => Math.round(value * 1000) / 1000) ?? null;
/** A program whose private dictionary is `parts`, between the usual start and end. */
const withPrivate = (parts: Array<string | Uint8Array>, clear = TYPE1_CLEAR_TEXT) =>
  type1Program(clear, [TYPE1_PRIVATE_START, ...parts, TYPE1_PRIVATE_END]).program;

describe('a Type 1 program is read as FreeType reads it', () => {
  it('finds each glyph by its name', () => {
    const program = new Type1Program(type1Font({ '.notdef': NOTDEF, A, B }).program);
    expect(program.glyphCount).toBe(3);
    expect(round(box(program, 'A'))).toEqual([...BOX_EM]);
    expect(round(box(program, 'B'))).toEqual([0.3, 0.3, 0.4, 0.4]);
    expect(box(program, '.notdef')).toBeNull();
    expect(program.glyphIndex('C')).toBe(-1);
  });

  it('moves `.notdef` to the front, and adds one to a program without', () => {
    const moved = new Type1Program(type1Font({ A, '.notdef': NOTDEF, B }).program);
    expect(moved.entries).toEqual([{ name: 'A', index: 1 }, { name: '.notdef', index: 0 }, { name: 'B', index: 2 }]);
    const added = new Type1Program(type1Font({ A, B }).program);
    expect(added.glyphCount).toBe(3);
    expect(added.glyphIndex('.notdef')).toBe(0);
    expect(added.entries).toEqual([{ name: 'A', index: 2 }, { name: 'B', index: 1 }]);
    expect(round(box(added, 'A'))).toEqual([...BOX_EM]);
  });

  it('takes the first glyph of two with one name', () => {
    const program = new Type1Program(withPrivate(['/Subrs 0 array\nND\n', type1CharStrings({ '.notdef': NOTDEF, A }).subarray(0, -4),
      // A second /A in the same dictionary.
      type1CharStrings({ A: B }).subarray('2 index /CharStrings 1 dict dup begin\n'.length)]));
    expect(round(box(program, 'A'))).toEqual([...BOX_EM]);
  });

  it('does not take a name inside a string, a procedure or another name\'s value for a key', () => {
    const hidden = type1CharStrings({ '.notdef': NOTDEF, A: B });
    const program = new Type1Program(withPrivate([
      '/Weight (', hidden, ') def\n', '/OtherSubrs {', hidden, '} def\n', '/UniqueID ', '/CharStrings def\n',
      '/Subrs 0 array\nND\n', type1CharStrings({ '.notdef': NOTDEF, A }),
    ]));
    expect(round(box(program, 'A'))).toEqual([...BOX_EM]);
  });

  it('reads /Subrs and /CharStrings only after /Private', () => {
    // A /CharStrings in the clear text is not the font's.
    const clear = TYPE1_CLEAR_TEXT.replace('currentdict end', '/CharStrings 1 dict dup begin /A 9 RD 123456789 ND end\ncurrentdict end');
    const program = new Type1Program(withPrivate(['/Subrs 0 array\nND\n', type1CharStrings({ '.notdef': NOTDEF, A })], clear));
    expect(round(box(program, 'A'))).toEqual([...BOX_EM]);
  });

  it('applies /lenIV to the charstrings that follow it', () => {
    // With /lenIV 0 the four leading bytes are part of the charstring: four zeros, read as numbers.
    const program = new Type1Program(withPrivate(['/lenIV 0 def\n', '/Subrs 0 array\nND\n', type1CharStrings({ '.notdef': NOTDEF, A })]));
    expect(program.glyphCount).toBe(2);
  });

  it('scales by /FontMatrix', () => {
    const clear = TYPE1_CLEAR_TEXT.replace('[0.001 0 0 0.001 0 0]', '[0.0005 0 0 0.0005 0 0]');
    const program = new Type1Program(withPrivate(['/Subrs 0 array\nND\n', type1CharStrings({ '.notdef': NOTDEF, A })], clear));
    expect(round(box(program, 'A'))).toEqual([0.05, 0, 0.45, 0.35]);
  });
});

describe('a Type 1 program FreeType does not open, or opens by rules this reader does not follow, is not read', () => {
  const body = ['/Subrs 0 array\nND\n', type1CharStrings({ '.notdef': NOTDEF, A })];
  it.each([
    ['no Type 1 header', () => withPrivate(body, TYPE1_CLEAR_TEXT.replace('%!PS-AdobeFont-1.0', '%!PS-Font'))],
    ['no `eexec`', () => withPrivate(body, TYPE1_CLEAR_TEXT.replace('eexec', 'exec'))],
    ['no /CharStrings', () => withPrivate(['/Subrs 0 array\nND\n'])],
    ['a second /CharStrings dictionary', () => withPrivate([...body, type1CharStrings({ B })])],
    ['more glyphs than /CharStrings leaves room for', () => withPrivate([
      '/Subrs 0 array\nND\n', '2 index /CharStrings 1 dict dup begin\n',
      ...'ABCDEFGH'.split('').flatMap((name) => [type1CharStrings({ [name]: A }).subarray('2 index /CharStrings 1 dict dup begin\n'.length, -4)]),
      'end\n',
    ])],
    ['a subroutine past the /Subrs count', () => withPrivate([
      '/Subrs 1 array\ndup 5 ', type1CharStrings({ A }).subarray('2 index /CharStrings 1 dict dup begin\n/A '.length, -8), ' NP\nND\n',
      type1CharStrings({ '.notdef': NOTDEF, A }),
    ])],
    ['a name whose value has the wrong kind', () => withPrivate(body, TYPE1_CLEAR_TEXT.replace('/FontName /Fix def', '/FontName 12 def'))],
    ['a /FontMatrix with an offset', () => withPrivate(body, TYPE1_CLEAR_TEXT.replace('[0.001 0 0 0.001 0 0]', '[0.001 0 0 0.001 50 0]'))],
    ['a /FontMatrix of five numbers', () => withPrivate(body, TYPE1_CLEAR_TEXT.replace('[0.001 0 0 0.001 0 0]', '[0.001 0 0 0.001 0]'))],
    ['a multiple master font', () => withPrivate(body, TYPE1_CLEAR_TEXT.replace('/PaintType 0 def', '/WeightVector [0.5 0.5] def'))],
    ['a string without its end', () => withPrivate(['/Weight (Bold def\n', ...body])],
    ['a count written with a radix', () => withPrivate(['/Subrs 16#0 array\nND\n', type1CharStrings({ '.notdef': NOTDEF, A })])],
  ] as Array<[string, () => Uint8Array]>)('%s', (_name, program) => {
    expect(() => new Type1Program(program())).toThrow(FontProgramError);
  });

  it('an encrypted part FreeType would read as hexadecimal', () => {
    const program = Uint8Array.from(withPrivate(body));
    // FreeType takes four hexadecimal digits after `eexec` for a hexadecimal part.
    program.set([0x41, 0x42, 0x43, 0x44], TYPE1_CLEAR_TEXT.length);
    expect(() => new Type1Program(program)).toThrow(/hexadecimal/);
  });
});
