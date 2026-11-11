/**
 * The `cmap` reader (font-cmap.ts): the glyph each subtable gives a code,
 * and the subtables it does not read because FreeType's searches of them
 * need not agree.
 */
import { describe, expect, it } from 'vitest';
import { cmapSubtables } from './font-cmap';
import { trueTypeBox, trueTypeFont } from './__fixtures__/font-programs';

const GLYPHS = [trueTypeBox(), trueTypeBox(), trueTypeBox()];
const u16 = (value: number) => [(value >> 8) & 0xff, value & 0xff];
const u32 = (value: number) => [...u16(value >>> 16), ...u16(value & 0xffff)];

/** `program` with its `cmap` table's bytes replaced by `table`, which must be no longer. */
function withCmap(program: Uint8Array, table: number[]): Uint8Array {
  const out = Uint8Array.from(program);
  const tables = (out[4]! << 8) | out[5]!;
  for (let i = 0; i < tables; i++) {
    const at = 12 + i * 16;
    if (String.fromCharCode(...out.subarray(at, at + 4)) !== 'cmap') continue;
    const offset = ((out[at + 8]! << 24) | (out[at + 9]! << 16) | (out[at + 10]! << 8) | out[at + 11]!) >>> 0;
    const length = ((out[at + 12]! << 24) | (out[at + 13]! << 16) | (out[at + 14]! << 8) | out[at + 15]!) >>> 0;
    if (table.length > length) throw new Error('the replacement cmap is longer than the one it replaces');
    out.set(table, offset);
    out.set(u32(table.length), at + 12);
  }
  return out;
}
/** A `cmap` of one Windows Unicode subtable. */
const one = (subtable: number[]) => [...u16(0), ...u16(1), ...u16(3), ...u16(1), ...u32(12), ...subtable];
/** A program whose `cmap` has room for any table the tests write. */
const roomy = () => trueTypeFont(GLYPHS, { cmap: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [200 + i, 1])) });

describe('a cmap subtable gives each code one glyph, as every search of it does', () => {
  it('reads format 4 and format 0 subtables', () => {
    const subtables = cmapSubtables(trueTypeFont(GLYPHS, { cmap: { 65: 1, 66: 2 }, macCmap: { 65: 2 } }))!;
    expect(subtables.map((subtable) => [subtable.platform, subtable.encoding])).toEqual([[1, 0], [3, 1]]);
    const [mac, windows] = subtables as [typeof subtables[0], typeof subtables[0]];
    expect([65, 66, 67, 0x10000].map((code) => windows.glyph(code))).toEqual([1, 2, 0, 0]);
    expect([65, 66, 300].map((code) => mac.glyph(code))).toEqual([2, 0, 0]);
  });

  it('reads format 6 and format 12 subtables', () => {
    const six = cmapSubtables(withCmap(roomy(), one([...u16(6), ...u16(14), ...u16(0), ...u16(65), ...u16(2), ...u16(1), ...u16(2)])))!;
    expect([64, 65, 66, 67].map((code) => six[0]!.glyph(code))).toEqual([0, 1, 2, 0]);
    const twelve = cmapSubtables(withCmap(roomy(), one([
      ...u16(12), ...u16(0), ...u32(40), ...u32(0), ...u32(2), ...u32(65), ...u32(66), ...u32(1), ...u32(0x1f600), ...u32(0x1f600), ...u32(2),
    ])))!;
    expect([65, 66, 67, 0x1f600].map((code) => twelve[0]!.glyph(code))).toEqual([1, 2, 0, 2]);
  });

  it('gives no subtables for a program without the table', () => {
    expect(cmapSubtables(trueTypeFont(GLYPHS))).toEqual([]);
  });
});

describe('a subtable FreeType\'s searches need not agree on is not read', () => {
  /** A format 4 subtable of the segments given, each `[first, last, delta, offset]`, and the glyph array after them. */
  const format4 = (segments: number[][], glyphs: number[] = []) => [
    ...u16(4), ...u16(16 + segments.length * 8 + glyphs.length * 2), ...u16(0), ...u16(segments.length * 2), ...u16(0), ...u16(0), ...u16(0),
    ...segments.flatMap((segment) => u16(segment[1]!)), ...u16(0),
    ...segments.flatMap((segment) => u16(segment[0]!)), ...segments.flatMap((segment) => u16(segment[2]!)),
    ...segments.flatMap((segment) => u16(segment[3]!)), ...glyphs.flatMap(u16),
  ];
  const END = [0xffff, 0xffff, 1, 0];
  const read = (subtable: number[], code: number) => cmapSubtables(withCmap(roomy(), one(subtable)))![0]!.glyph(code);

  it('reads sound segments, and a glyph through the glyph array', () => {
    expect(read(format4([[65, 66, 0x10000 - 64, 0], END]), 66)).toBe(2);
    // The offset counts from its own place: one more segment's offset, then the array.
    expect(read(format4([[65, 66, 0, 4], END], [2, 1]), 65)).toBe(2);
    expect(read(format4([[65, 66, 0, 4], END], [2, 0]), 66)).toBe(0);
  });

  it.each([
    ['segments that overlap', format4([[65, 70, 0, 0], [66, 80, 5, 0], END])],
    ['segments out of order', format4([[80, 90, 0, 0], [65, 70, 0, 0], END])],
    ['a segment that ends before it starts', format4([[70, 65, 0, 0], END])],
    ['a subtable cut short of its segments', format4([[65, 66, 0, 0], END]).slice(0, 20)],
    ['a format FreeType reads and this does not', [...u16(2), ...u16(6), ...u16(0)]],
    ['a format 12 subtable whose groups overlap', [
      ...u16(12), ...u16(0), ...u32(40), ...u32(0), ...u32(2), ...u32(65), ...u32(70), ...u32(1), ...u32(66), ...u32(80), ...u32(2),
    ]],
  ] as Array<[string, number[]]>)('%s', (_name, subtable) => {
    expect(read(subtable, 66)).toBeUndefined();
  });

  it('nor a code whose glyph lies through an offset out of the table, or one FreeType steps over the segment for', () => {
    expect(read(format4([[65, 66, 0, 400], END]), 65)).toBeUndefined();
    expect(read(format4([[65, 66, 0, 0xffff], END]), 65)).toBeUndefined();
    // Other codes of the same subtable are still read.
    expect(read(format4([[65, 66, 0, 400], [70, 70, 0x10000 - 69, 0], END]), 70)).toBe(1);
  });

  it('nor a table of more subtables than any font tool writes', () => {
    expect(cmapSubtables(withCmap(roomy(), [...u16(0), ...u16(65)]))).toBeUndefined();
  });
});
