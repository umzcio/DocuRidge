/**
 * The TrueType reader (font-truetype.ts): which malformed glyphs FreeType
 * still draws, which it fails, and where it puts them. Every expectation is
 * what PDFium 151 (pypdfium2) drew for the same program.
 */
import { describe, expect, it } from 'vitest';
import { FontProgramError, pathBox, type GlyphBox } from './font-outline';
import { TrueTypeProgram, sfntTables } from './font-truetype';
import { BOX, trueTypeBox, trueTypeComposite, trueTypeFont } from './__fixtures__/font-programs';

const EMPTY = new Uint8Array(0);
const SMALL = [300, 300, 400, 400] as const;

/** The control box of glyph `gid`, in font units, as FreeType draws it. */
const box = (program: Uint8Array, gid: number): GlyphBox | null => pathBox(new TrueTypeProgram(program).glyphPath(gid), [1, 0, 0, 1, 0, 0]);

/** `program` with the directory entry tagged `from` retagged `to`. */
function retag(program: Uint8Array, from: string, to: string): Uint8Array {
  const out = Uint8Array.from(program);
  const tables = (out[4]! << 8) | out[5]!;
  for (let i = 0; i < tables; i++) {
    const at = 12 + i * 16;
    if (String.fromCharCode(...out.subarray(at, at + 4)) === from) out.set(Array.from(to, (c) => c.charCodeAt(0)), at);
  }
  return out;
}

describe('a glyph FreeType draws is read whole', () => {
  it('reads a simple glyph', () => {
    expect(box(trueTypeFont([EMPTY, trueTypeBox()]), 1)).toEqual(BOX);
    expect(box(trueTypeFont([EMPTY, trueTypeBox()]), 0)).toBeNull();
  });

  it.each([-1, -2, -32768])('reads a composite whose contour count is %i, as any negative count', (contours) => {
    expect(box(trueTypeFont([EMPTY, trueTypeBox(), trueTypeComposite(1, contours)]), 2)).toEqual(BOX);
  });

  it('reads a composite of a composite', () => {
    expect(box(trueTypeFont([EMPTY, trueTypeBox(), trueTypeComposite(1), trueTypeComposite(2)]), 3)).toEqual(BOX);
  });

  it('sizes a glyph by its own `loca` entry and the next, whatever other entries point into it', () => {
    // Each glyph is 36 bytes. Glyph 3 starts 20 bytes into glyph 1, which
    // pdf.js cuts there; glyph 2's range runs backwards, so it runs to the
    // end of `glyf`.
    const program = trueTypeFont([EMPTY, trueTypeBox(), trueTypeBox(SMALL), trueTypeBox([0, 0, 10, 10])], { loca: [0, 0, 36, 20, 72] });
    expect(box(program, 1)).toEqual(BOX);
    expect(box(program, 2)).toEqual(SMALL);
    expect(box(program, 3)).toBeNull();
  });
});

describe('a glyph\'s bytes are the ones `loca` gives it', () => {
  it('gives them as `glyf` holds them, and none for an empty glyph or one past the last', () => {
    const program = new TrueTypeProgram(trueTypeFont([EMPTY, trueTypeBox(), trueTypeBox(SMALL)]));
    expect(program.glyphBytes(0)).toHaveLength(0);
    // Each glyph is 34 bytes, padded to 36 in `glyf`.
    expect(Array.from(program.glyphBytes(1))).toEqual([...trueTypeBox(), 0, 0]);
    expect(Array.from(program.glyphBytes(2))).toEqual([...trueTypeBox(SMALL), 0, 0]);
    expect(program.glyphBytes(3)).toHaveLength(0);
    expect(program.glyphBytes(-1)).toHaveLength(0);
  });
});

describe('a glyph FreeType fails is empty', () => {
  it.each([
    ['a composite that names itself', [EMPTY, trueTypeBox(), trueTypeComposite(2)], 2],
    ['a composite that names a glyph past the last', [EMPTY, trueTypeBox(), trueTypeComposite(9)], 2],
    ['a glyph cut short of its coordinates', [EMPTY, trueTypeBox().subarray(0, 24)], 1],
    ['a glyph shorter than its header', [EMPTY, trueTypeBox().subarray(0, 8)], 1],
  ] as const)('%s', (_name, glyphs, gid) => {
    const offsets = [0];
    for (const glyph of glyphs) offsets.push(offsets.at(-1)! + glyph.length);
    expect(box(trueTypeFont([...glyphs], { loca: offsets }), gid)).toBeNull();
  });

  it('contour end points that do not increase', () => {
    // Two contours that both end at point 3.
    const glyph = trueTypeBox();
    const twice = Uint8Array.from([0, 2, ...glyph.subarray(2, 12), 0, 3, ...glyph.subarray(12)]);
    expect(box(trueTypeFont([EMPTY, twice]), 1)).toBeNull();
  });

  it('a glyph index past the last', () => {
    expect(box(trueTypeFont([EMPTY, trueTypeBox()]), 2)).toBeNull();
  });
});

describe('a composite glyph\'s records are bounded work', () => {
  // Glyph 2 is a megabyte of component records, each naming the empty
  // glyph 0 and saying another follows; every later glyph's `loca` entry
  // runs backwards, so each is read to the end of `glyf`: the same records.
  const glyphs = 300;
  const records = new Uint8Array(1 << 20);
  for (let i = 0; i < records.length; i += 8) records.set([0xff, 0xff, 0x00, 0x21, 0x00, 0x00, 0x00, 0x00], i);
  const plain = trueTypeBox();
  const loca = [0, 0];
  // The records start after glyph 1, which the font pads to four bytes.
  const first = Math.ceil(plain.length / 4) * 4;
  for (let gid = 2; gid <= glyphs; gid++) loca.push(first + 8 * (glyphs - gid));
  const program = new TrueTypeProgram(trueTypeFont([EMPTY, plain, records, ...new Array<Uint8Array>(glyphs - 3).fill(EMPTY)], { loca }));

  it('stops at the records of more components than a real glyph loads', () => {
    expect(() => program.glyphOutline(2)).toThrow(/more components than a real one/);
    expect(pathBox(program.glyphPath(1), [1, 0, 0, 1, 0, 0])).toEqual(BOX);
  });

  it('and charges them, so reading every glyph of such a font ends', () => {
    const budget = { steps: 1_000_000 };
    const started = Date.now();
    let refused = 0;
    for (let gid = 0; gid < program.glyphCount; gid++) {
      try {
        program.glyphOutline(gid, budget);
      } catch (err) {
        if (!(err instanceof FontProgramError)) throw err;
        refused++;
      }
    }
    expect(refused).toBeGreaterThan(200);
    // 4,096 records at most for each glyph read before the budget ran out.
    expect(budget.steps).toBeLessThan(0);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('a glyph is moved to its left side bearing', () => {
  it('leaves a glyph whose bearing is its xMin where its points are', () => {
    const program = new TrueTypeProgram(trueTypeFont([EMPTY, trueTypeBox()]));
    expect(program.glyphOutline(1).origin).toBe(0);
  });

  it('moves a glyph whose bearing is not its xMin, as every TrueType rasterizer does', () => {
    // xMin 100, bearing -200: the outline starts 300 units further left.
    const program = trueTypeFont([EMPTY, trueTypeBox()], { bearings: [0, -200] });
    expect(new TrueTypeProgram(program).glyphOutline(1).origin).toBe(300);
    expect(box(program, 1)).toEqual([-200, 0, 600, 700]);
  });
});

describe('the table directory is read as FreeType reads it', () => {
  it('keeps the first of two tables with one tag', () => {
    // `post` retagged `maxp` comes after the real one and says other things.
    const program = retag(trueTypeFont([EMPTY, trueTypeBox()]), 'post', 'maxp');
    expect(new TrueTypeProgram(program).glyphCount).toBe(2);
  });

  it('does not read a program with a table newer FreeType versions read in place of `glyf`', () => {
    const program = retag(trueTypeFont([EMPTY, trueTypeBox()]), 'post', 'GLYF');
    expect(() => sfntTables(program)).toThrow(FontProgramError);
    expect(() => new TrueTypeProgram(program)).toThrow(FontProgramError);
  });

  it('does not read a program FreeType cannot open', () => {
    expect(() => new TrueTypeProgram(retag(trueTypeFont([EMPTY, trueTypeBox()]), 'hmtx', 'xxxx'))).toThrow(FontProgramError);
    expect(() => new TrueTypeProgram(new Uint8Array(400).fill(0x41))).toThrow(FontProgramError);
  });
});
