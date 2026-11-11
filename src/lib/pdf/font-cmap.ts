/**
 * The `cmap` table of an sfnt font program: which glyph each of its
 * subtables gives a character code (font-outline.ts says why the original
 * program, read as FreeType reads it, is what matters).
 *
 * The font rules (pdfjs-font-check.ts) ask this of a code pdf.js shows no
 * glyph for. A viewer built on FreeType looks such a code up in one
 * subtable, under one key (the code, the code in the symbol range, the
 * Unicode value of its glyph name), and draws glyph 0 when the lookup gives
 * none. Which subtable and which key differs from viewer to viewer and
 * from font dictionary to font dictionary, so this does not pick: the
 * caller asks every subtable, for every key a viewer might use.
 *
 * Read: formats 0, 4, 6 and 12, which is what font tools write, and only
 * where every search gives one answer. FreeType searches a format 4
 * subtable whose segments overlap or are out of order one by one and a
 * sound one by halves, and reads glyphs through offsets that pdf.js
 * follows otherwise; such a subtable, and one of another format FreeType
 * reads (2, 8, 10, 13, 14), is reported as not read.
 *
 * Worker-side like the readers: no imports beyond this folder.
 */

import { FontBytes, GlyphLoadFailure } from './font-outline';
import { sfntTable } from './font-truetype';

/** One subtable of a `cmap`. */
export interface CmapSubtable {
  platform: number;
  encoding: number;
  /** The glyph index the subtable gives `code`, 0 for none; `undefined` when the subtable is not one this reader follows. */
  glyph(code: number): number | undefined;
}

/** Subtables past this many are not listed: FreeType reads any number, no font tool writes more than a few. */
const MAX_SUBTABLES = 64;
/** Segments or groups past this many are not searched: a subset font has a few hundred. */
const MAX_RANGES = 20000;

/** The subtables of `data`'s `cmap`, in the table's order (none for a program without the table); `undefined` when the table cannot be listed. */
export function cmapSubtables(data: Uint8Array): CmapSubtable[] | undefined {
  const table = sfntTable(data, 'cmap');
  if (!table) return [];
  const bytes = new FontBytes(data);
  const end = table.offset + table.length;
  try {
    const count = bytes.u16(table.offset + 2);
    if (count > MAX_SUBTABLES) return undefined;
    const out: CmapSubtable[] = [];
    for (let i = 0; i < count; i++) {
      const record = table.offset + 4 + i * 8;
      const start = table.offset + bytes.u32(record + 4);
      out.push({ platform: bytes.u16(record), encoding: bytes.u16(record + 2), glyph: lookupIn(bytes, start, end) });
    }
    return out;
  } catch (err) {
    if (err instanceof GlyphLoadFailure) return undefined;
    throw err;
  }
}

const notRead = (): undefined => undefined;

/** The lookup of the subtable at `start`, which may read up to `end`. */
function lookupIn(bytes: FontBytes, start: number, end: number): (code: number) => number | undefined {
  if (start < 0 || start + 2 > end) return notRead;
  const within = (at: number, size: number) => at >= start && at + size <= end;
  const format = bytes.u16(start);
  if (format === 0) {
    if (!within(start, 262)) return notRead;
    return (code) => (code >= 0 && code < 256 ? bytes.u8(start + 6 + code) : 0);
  }
  if (format === 4) {
    if (!within(start, 16)) return notRead;
    const segments = bytes.u16(start + 6) >> 1;
    const ends = start + 14;
    const starts = ends + 2 * segments + 2;
    const deltas = starts + 2 * segments;
    const offsets = deltas + 2 * segments;
    if (segments === 0 || segments > MAX_RANGES || !within(start, offsets + 2 * segments - start)) return notRead;
    // Segments in order, none overlapping: what FreeType searches by halves.
    for (let i = 0, before = -1; i < segments; i++) {
      const first = bytes.u16(starts + 2 * i);
      const last = bytes.u16(ends + 2 * i);
      if (first > last || first <= before) return notRead;
      before = last;
    }
    return (code) => {
      if (code < 0 || code > 0xffff) return 0;
      for (let i = 0; i < segments; i++) {
        const first = bytes.u16(starts + 2 * i);
        if (code < first) return 0;
        if (code > bytes.u16(ends + 2 * i)) continue;
        const delta = bytes.u16(deltas + 2 * i);
        const offset = bytes.u16(offsets + 2 * i);
        if (offset === 0) return (code + delta) & 0xffff;
        // An offset FreeType steps over the segment for, or one out of the table: viewers need not agree.
        const at = offsets + 2 * i + offset + 2 * (code - first);
        if (offset === 0xffff || (offset & 1) !== 0 || !within(at, 2)) return undefined;
        const glyph = bytes.u16(at);
        return glyph === 0 ? 0 : (glyph + delta) & 0xffff;
      }
      return 0;
    };
  }
  if (format === 6) {
    if (!within(start, 10)) return notRead;
    const first = bytes.u16(start + 6);
    const count = bytes.u16(start + 8);
    if (!within(start, 10 + 2 * count)) return notRead;
    return (code) => (code >= first && code < first + count ? bytes.u16(start + 10 + 2 * (code - first)) : 0);
  }
  if (format === 12) {
    if (!within(start, 16)) return notRead;
    const groups = bytes.u32(start + 12);
    if (groups > MAX_RANGES || !within(start, 16 + 12 * groups)) return notRead;
    for (let i = 0, before = -1; i < groups; i++) {
      const first = bytes.u32(start + 16 + 12 * i);
      const last = bytes.u32(start + 20 + 12 * i);
      if (first > last || first <= before) return notRead;
      before = last;
    }
    return (code) => {
      for (let i = 0; i < groups; i++) {
        const first = bytes.u32(start + 16 + 12 * i);
        if (code < first) return 0;
        if (code <= bytes.u32(start + 20 + 12 * i)) return bytes.u32(start + 24 + 12 * i) + (code - first);
      }
      return 0;
    };
  }
  return notRead;
}
