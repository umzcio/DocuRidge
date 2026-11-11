/**
 * An sfnt font program read as FreeType reads it: its table directory, and
 * the outline of a `glyf` glyph (font-outline.ts says why FreeType's reading
 * is the one that matters).
 *
 * Where FreeType and pdf.js part on a TrueType program, this follows
 * FreeType (2.13, `src/sfnt/ttload.c`, `ttmtx.c`, `src/truetype/ttpload.c`,
 * `ttgload.c`):
 *
 * - a table is the first directory entry with its tag that lies inside the
 *   file (pdf.js keeps the last), and one of length zero is missing;
 * - `indexToLocFormat` is long whenever it is not 0 (pdf.js guesses from the
 *   table's size when it is neither 0 nor 1);
 * - a glyph's bytes run from its `loca` entry to the next one, and to the
 *   end of `glyf` when the next entry is smaller, whatever other entries
 *   point into that range (pdf.js cuts a glyph at any offset that lands
 *   inside it, and drops one it cut to nothing);
 * - any negative contour count is a composite (pdf.js empties a glyph whose
 *   count is below -1);
 * - a simple glyph whose end points do not increase, or whose flags or
 *   coordinates run past its bytes, fails as a whole, as does a composite
 *   naming a glyph past the last one, naming itself through its components,
 *   or matching a point that does not exist. A failed glyph is drawn empty;
 * - the outline is moved so that the glyph's left side bearing in `hmtx`
 *   is where the `xMin` of its header says it starts (pdf.js draws the
 *   points where they are). A font tool writes the two equal.
 *
 * Not modelled, because FreeType does not apply it to the outlines PDFium
 * draws large text from: hinting (pdfjs-font-check.ts says what that
 * leaves). Not read (`FontProgramError`): a program FreeType does not open
 * (no `head`, `hhea`, `hmtx`, `maxp` or `loca`), and one with the tables
 * newer FreeType versions read in place of these (`GLYF`, `LOCA`, `MAXP`,
 * `HMTX`, `VARC`), which older versions and pdf.js ignore.
 */

import {
  FONT_READ_STEP_BUDGET, FontBytes, FontProgramError, GlyphLoadFailure, MAX_OUTLINE_POINTS, OP_LINE, OP_MOVE, OP_QUAD, spendSteps,
  type FontReadBudget, type GlyphPath,
} from './font-outline';

/** One table of an sfnt, as FreeType's directory holds it. */
export interface SfntTable {
  offset: number;
  length: number;
}

const TAG_TRUE_TYPE_1 = 0x00010000;
const TAG_TRUE = 0x74727565; // 'true'
const TAG_OTTO = 0x4f54544f;

/** What kind of outlines an sfnt wrapper holds, by the tag FreeType picks its driver from. */
export type SfntFlavour = 'truetype' | 'opentype-cff';

/** The wrapper's flavour, or null when the bytes are not an sfnt FreeType opens as either. */
export function sfntFlavour(data: Uint8Array): SfntFlavour | null {
  if (data.length < 12) return null;
  const tag = ((data[0]! << 24) | (data[1]! << 16) | (data[2]! << 8) | data[3]!) >>> 0;
  if (tag === TAG_TRUE_TYPE_1 || tag === TAG_TRUE) return 'truetype';
  if (tag === TAG_OTTO) return 'opentype-cff';
  return null;
}

/**
 * Tables FreeType versions after 2.13 read in place of the lower-case ones
 * (glyph indices past 16 bits, variable composites), and CFF2. Earlier
 * versions and pdf.js do not know them, so a program holding one is read
 * differently from viewer to viewer.
 */
const VERSION_DEPENDENT_TABLES = ['GLYF', 'LOCA', 'MAXP', 'HMTX', 'VMTX', 'VARC', 'CFF2'];

/**
 * The table directory as `tt_face_load_font_dir` builds it: entries outside
 * the file are dropped (an `hmtx` that runs past the end is cut to it), and
 * of two entries with one tag the first stays. A directory the file is too
 * short to hold is not read at all (FreeType reads what fits, which no font
 * tool writes).
 */
export function sfntTables(data: Uint8Array): Map<string, SfntTable> {
  const bytes = new FontBytes(data);
  if (data.length < 12) throw new FontProgramError('an sfnt font program is shorter than its header');
  const count = bytes.u16(4);
  if (12 + count * 16 > data.length) throw new FontProgramError('an sfnt table directory runs past the end of the font program');
  const tables = new Map<string, SfntTable>();
  for (let i = 0; i < count; i++) {
    const at = 12 + i * 16;
    const tag = bytes.tag(at);
    const offset = bytes.u32(at + 8);
    let length = bytes.u32(at + 12);
    if (offset > data.length) continue;
    if (length > data.length - offset) {
      if (tag !== 'hmtx' && tag !== 'vmtx') continue;
      length = (data.length - offset) & ~3;
    }
    if (!tables.has(tag)) tables.set(tag, { offset, length });
  }
  for (const tag of VERSION_DEPENDENT_TABLES) {
    if (tables.has(tag)) throw new FontProgramError(`an sfnt font program with a ${tag} table, which FreeType versions read differently`);
  }
  return tables;
}

/** `tt_face_lookup_table`: a table of length zero counts as missing. */
function lookup(tables: Map<string, SfntTable>, tag: string): SfntTable | undefined {
  const table = tables.get(tag);
  return table && table.length !== 0 ? table : undefined;
}

/** The first table with `tag` FreeType would use, or undefined. */
export function sfntTable(data: Uint8Array, tag: string): SfntTable | undefined {
  return lookup(sfntTables(data), tag);
}

/** `unitsPerEm` of the `head` table (FreeType scales every sfnt outline by it), or undefined without a usable one. */
export function sfntUnitsPerEm(data: Uint8Array): number | undefined {
  const head = sfntTable(data, 'head');
  if (!head || head.length < 54) return undefined;
  return new FontBytes(data).u16(head.offset + 18);
}

/** `numGlyphs` of the `maxp` table, or undefined without one. */
export function sfntGlyphCount(data: Uint8Array): number | undefined {
  const maxp = sfntTable(data, 'maxp');
  if (!maxp || maxp.length < 6) return undefined;
  return new FontBytes(data).u16(maxp.offset + 4);
}

// Simple glyph flags.
const ON_CURVE = 0x01;
const X_SHORT = 0x02;
const Y_SHORT = 0x04;
const REPEAT = 0x08;
const X_SAME_OR_POSITIVE = 0x10;
const Y_SAME_OR_POSITIVE = 0x20;

// Composite glyph flags.
const ARGS_ARE_WORDS = 0x0001;
const ARGS_ARE_XY_VALUES = 0x0002;
const WE_HAVE_A_SCALE = 0x0008;
const MORE_COMPONENTS = 0x0020;
const WE_HAVE_AN_XY_SCALE = 0x0040;
const WE_HAVE_A_2X2 = 0x0080;
const USE_MY_METRICS = 0x0200;
const SCALED_COMPONENT_OFFSET = 0x0800;

/**
 * Components one glyph may load, nested ones included, and the component
 * records one glyph may hold. FreeType has no such bound (it only refuses a
 * glyph that names itself), so a font can make it load components without
 * end; past this the glyph is not read.
 */
const MAX_COMPONENT_LOADS = 4096;
/** FreeType after 2.13 fails a composite nested deeper than this; 2.13 does not. */
const MAX_COMPONENT_DEPTH = 100;

/** The points of a glyph being loaded, as FreeType's glyph loader holds them. */
interface Points {
  x: number[];
  y: number[];
  onCurve: boolean[];
  /** Index of the last point of each contour. */
  ends: number[];
  /** Component loads so far, against MAX_COMPONENT_LOADS. */
  loads: number;
  /** Charged for every glyph loaded and every point read. */
  budget: FontReadBudget;
  /**
   * FreeType's first phantom point: `xMin` of the header less the left side
   * bearing, of the glyph last loaded. The finished outline is moved left
   * by it.
   */
  origin: number;
}

/** An sfnt with `glyf` outlines, read as FreeType's TrueType driver reads it. */
export class TrueTypeProgram {
  private readonly bytes: FontBytes;
  /** `face->root.num_glyphs`, after `tt_face_load_loca` reconciles it with `loca`. */
  readonly glyphCount: number;
  /** `maxp.numGlyphs` as stored, which pdf.js counts glyphs by. */
  readonly declaredGlyphCount: number;
  readonly unitsPerEm: number;
  private readonly longOffsets: boolean;
  private readonly glyfOffset: number;
  private readonly glyfLength: number;
  private readonly locaOffset: number;
  private readonly locations: number;
  private readonly metrics: SfntTable;
  private readonly longMetrics: number;

  /** The program's bytes. */
  get data(): Uint8Array {
    return this.bytes.data;
  }

  constructor(data: Uint8Array) {
    if (sfntFlavour(data) !== 'truetype') throw new FontProgramError('not a TrueType font program');
    this.bytes = new FontBytes(data);
    const tables = sfntTables(data);
    const head = lookup(tables, 'head');
    const hhea = lookup(tables, 'hhea');
    const hmtx = lookup(tables, 'hmtx');
    const maxp = lookup(tables, 'maxp');
    const loca = lookup(tables, 'loca');
    if (!head || head.length < 54 || !hhea || hhea.length < 36 || !hmtx || !maxp || maxp.length < 6 || !loca) {
      throw new FontProgramError('a TrueType font program lacks a head, hhea, hmtx, maxp or loca table');
    }
    this.unitsPerEm = this.bytes.u16(head.offset + 18);
    if (this.unitsPerEm === 0) throw new FontProgramError('a TrueType font program has no units per em');
    this.longOffsets = this.bytes.u16(head.offset + 50) !== 0;
    this.declaredGlyphCount = this.bytes.u16(maxp.offset + 4);
    this.metrics = hmtx;
    this.longMetrics = this.bytes.u16(hhea.offset + 34);
    const glyf = lookup(tables, 'glyf');
    this.glyfOffset = glyf?.offset ?? 0;
    this.glyfLength = glyf?.length ?? 0;
    this.locaOffset = loca.offset;

    // tt_face_load_loca: a `loca` shorter than maxp says is read on into
    // whatever follows it, up to the next table, when that leaves room;
    // otherwise the glyph count shrinks to what `loca` holds.
    const shift = this.longOffsets ? 2 : 1;
    const tableLength = Math.min(loca.length, 0x10000 * (1 << shift));
    let locations = tableLength >>> shift;
    let glyphCount = this.declaredGlyphCount;
    if (locations < glyphCount + 1) {
      const wanted = (glyphCount + 1) << shift;
      let room = data.length - loca.offset;
      for (const table of tables.values()) {
        const gap = table.offset - loca.offset;
        if (gap > 0 && gap < room) room = gap;
      }
      if (wanted <= room) locations = glyphCount + 1;
      else glyphCount = locations ? locations - 1 : 0;
    }
    this.locations = locations;
    this.glyphCount = glyphCount;
  }

  /** `tt_face_get_location`: where glyph `gid`'s bytes start in `glyf`, and how many there are. */
  private location(gid: number): { offset: number; size: number } {
    let pos1 = 0;
    let pos2 = 0;
    if (gid < this.locations) {
      const read = (index: number) => (this.longOffsets
        ? this.bytes.u32(this.locaOffset + index * 4)
        : this.bytes.u16(this.locaOffset + index * 2) * 2);
      pos1 = read(gid);
      pos2 = gid + 1 < this.locations ? read(gid + 1) : pos1;
    }
    if (pos1 > this.glyfLength) return { offset: 0, size: 0 };
    if (pos2 > this.glyfLength) {
      // Only the last entry is cut to the end of the table.
      if (gid !== this.locations - 2) return { offset: 0, size: 0 };
      pos2 = this.glyfLength;
    }
    return { offset: pos1, size: pos2 >= pos1 ? pos2 - pos1 : this.glyfLength - pos1 };
  }

  /**
   * The bytes `glyf` holds for glyph `gid`, as `location` finds them; none
   * for a glyph past the last. Two programs that hold the same bytes for a
   * glyph load the same points from them (a composite's components, which
   * are glyphs of their own, aside).
   */
  glyphBytes(gid: number): Uint8Array {
    if (!Number.isInteger(gid) || gid < 0 || gid >= this.glyphCount) return this.data.subarray(0, 0);
    const { offset, size } = this.location(gid);
    return this.data.subarray(this.glyfOffset + offset, Math.min(this.glyfOffset + offset + size, this.data.length));
  }

  /** `tt_face_get_metrics`: glyph `gid`'s left side bearing, 0 where `hmtx` has none for it. */
  private leftSideBearing(gid: number): number {
    const { offset, length } = this.metrics;
    const end = offset + length;
    const k = this.longMetrics;
    if (k === 0) return 0;
    if (gid < k) {
      const at = offset + 4 * gid;
      return at + 4 > end ? 0 : this.bytes.i16(at + 2);
    }
    if (offset + 4 * (k - 1) + 2 > end) return 0;
    const at = offset + 4 * k + 2 * (gid - k);
    return at + 2 > end ? 0 : this.bytes.i16(at);
  }

  /**
   * The outline FreeType loads for glyph `gid`, in font units; empty for a
   * glyph it fails to load, one with no bytes or no contours, and one past
   * the last glyph.
   */
  glyphPath(gid: number, budget?: FontReadBudget): GlyphPath {
    const { path, origin } = this.glyphOutline(gid, budget);
    if (origin !== 0) for (let i = 0; i < path.length; i += path[i] === OP_QUAD ? 5 : 3) {
      path[i + 1]! -= origin;
      if (path[i] === OP_QUAD) path[i + 3]! -= origin;
    }
    return path;
  }

  /**
   * Glyph `gid` as its points stand in `glyf`, and how far FreeType moves
   * them left: the `xMin` of the glyph's header less its left side bearing
   * (0 in a well-made font). `glyphPath` is the outline moved.
   */
  glyphOutline(gid: number, budget: FontReadBudget = { steps: FONT_READ_STEP_BUDGET }): { path: GlyphPath; origin: number } {
    if (!Number.isInteger(gid) || gid < 0 || gid >= this.glyphCount) return { path: [], origin: 0 };
    const points: Points = { x: [], y: [], onCurve: [], ends: [], loads: 0, origin: 0, budget };
    try {
      this.load(gid, points, []);
    } catch (err) {
      if (err instanceof GlyphLoadFailure) return { path: [], origin: 0 };
      throw err;
    }
    return { path: decompose(points), origin: points.origin };
  }

  /** `load_truetype_glyph`: append glyph `gid`'s points, its components' included. */
  private load(gid: number, points: Points, chain: number[]): void {
    if (gid >= this.glyphCount) throw new GlyphLoadFailure('a glyph index past the last glyph');
    spendSteps(points.budget, 8);
    const { offset, size } = this.location(gid);
    let contours = 0;
    let xMin = 0;
    const start = this.glyfOffset + offset;
    const limit = start + size;
    if (size > 0) {
      if (this.glyfOffset === 0) throw new GlyphLoadFailure('glyph data without a glyf table');
      if (limit > this.bytes.length) throw new GlyphLoadFailure('a glyph runs past the end of the font program');
      if (size < 10) throw new GlyphLoadFailure('a glyph shorter than its header');
      contours = this.bytes.i16(start);
      // A glyph with no contours has no box.
      if (contours !== 0) xMin = this.bytes.i16(start + 2);
    }
    points.origin = xMin - this.leftSideBearing(gid);
    if (contours > 0) this.loadSimple(start + 10, limit, contours, points);
    else if (contours < 0) this.loadComposite(gid, start + 10, limit, points, chain);
  }

  /** `TT_Load_Simple_Glyph`. */
  private loadSimple(at: number, limit: number, contours: number, points: Points): void {
    const bytes = this.bytes;
    const need = (count: number) => {
      if (at + count > limit) throw new GlyphLoadFailure('a simple glyph runs past its bytes');
    };
    if (contours >= 0xfff) throw new GlyphLoadFailure('a simple glyph with too many contours');
    need(2 * contours + 2);
    const base = points.x.length;
    let last = -1;
    const ends: number[] = [];
    for (let i = 0; i < contours; i++) {
      const end = bytes.u16(at);
      at += 2;
      if (end <= last) throw new GlyphLoadFailure('contour end points that do not increase');
      last = end;
      ends.push(base + end);
    }
    const count = last + 1;
    spendSteps(points.budget, count);
    if (base + count > MAX_OUTLINE_POINTS) throw new FontProgramError('a glyph with more points than any viewer is known to agree on');
    const instructions = bytes.u16(at);
    at += 2;
    need(instructions);
    at += instructions;

    const flags: number[] = [];
    while (flags.length < count) {
      need(1);
      const flag = bytes.u8(at++);
      flags.push(flag);
      if (flag & REPEAT) {
        need(1);
        let repeat = bytes.u8(at++);
        if (flags.length + repeat > count) throw new GlyphLoadFailure('repeated flags past the last point');
        for (; repeat > 0; repeat--) flags.push(flag);
      }
    }
    let x = 0;
    for (let i = 0; i < count; i++) {
      const flag = flags[i]!;
      if (flag & X_SHORT) {
        need(1);
        const delta = bytes.u8(at++);
        x += flag & X_SAME_OR_POSITIVE ? delta : -delta;
      } else if (!(flag & X_SAME_OR_POSITIVE)) {
        need(2);
        x += bytes.i16(at);
        at += 2;
      }
      points.x.push(x);
    }
    let y = 0;
    for (let i = 0; i < count; i++) {
      const flag = flags[i]!;
      if (flag & Y_SHORT) {
        need(1);
        const delta = bytes.u8(at++);
        y += flag & Y_SAME_OR_POSITIVE ? delta : -delta;
      } else if (!(flag & Y_SAME_OR_POSITIVE)) {
        need(2);
        y += bytes.i16(at);
        at += 2;
      }
      points.y.push(y);
      points.onCurve.push((flag & ON_CURVE) !== 0);
    }
    points.ends.push(...ends);
  }

  /** `TT_Load_Composite_Glyph`, then the component loop of `load_truetype_glyph`. */
  private loadComposite(gid: number, at: number, limit: number, points: Points, chain: number[]): void {
    const bytes = this.bytes;
    // A glyph that reaches itself through its components fails.
    if (chain.includes(gid)) throw new GlyphLoadFailure('a composite glyph that contains itself');
    if (chain.length >= MAX_COMPONENT_DEPTH) throw new FontProgramError('a composite glyph nested deeper than every FreeType version loads');
    interface Component {
      flags: number; index: number; arg1: number; arg2: number; xx: number; xy: number; yx: number; yy: number;
    }
    const components: Component[] = [];
    let flags: number;
    do {
      // FreeType reads every record before it loads a component, and a
      // `loca` that runs backwards lets each glyph of a font claim the rest
      // of `glyf` as its records: megabytes of them, read again for every
      // glyph. So the records are counted as the loads they stand for.
      if (components.length >= MAX_COMPONENT_LOADS) throw new FontProgramError('a composite glyph that loads more components than a real one');
      spendSteps(points.budget, 1);
      if (at + 4 > limit) throw new GlyphLoadFailure('a composite glyph runs past its bytes');
      flags = bytes.u16(at);
      const index = bytes.u16(at + 2);
      at += 4;
      if (index >= this.glyphCount) throw new GlyphLoadFailure('a component past the last glyph');
      let size = 2;
      if (flags & ARGS_ARE_WORDS) size += 2;
      if (flags & WE_HAVE_A_SCALE) size += 2;
      else if (flags & WE_HAVE_AN_XY_SCALE) size += 4;
      else if (flags & WE_HAVE_A_2X2) size += 8;
      if (at + size > limit) throw new GlyphLoadFailure('a composite glyph runs past its bytes');
      let arg1: number;
      let arg2: number;
      const signed = (flags & ARGS_ARE_XY_VALUES) !== 0;
      if (flags & ARGS_ARE_WORDS) {
        arg1 = signed ? bytes.i16(at) : bytes.u16(at);
        arg2 = signed ? bytes.i16(at + 2) : bytes.u16(at + 2);
        at += 4;
      } else {
        const byte = (offset: number) => {
          const value = bytes.u8(offset);
          return signed && value >= 0x80 ? value - 0x100 : value;
        };
        arg1 = byte(at);
        arg2 = byte(at + 1);
        at += 2;
      }
      let xx = 1;
      let xy = 0;
      let yx = 0;
      let yy = 1;
      const f2dot14 = (offset: number) => bytes.i16(offset) / 16384;
      if (flags & WE_HAVE_A_SCALE) {
        xx = yy = f2dot14(at);
        at += 2;
      } else if (flags & WE_HAVE_AN_XY_SCALE) {
        xx = f2dot14(at);
        yy = f2dot14(at + 2);
        at += 4;
      } else if (flags & WE_HAVE_A_2X2) {
        xx = f2dot14(at);
        yx = f2dot14(at + 2);
        xy = f2dot14(at + 4);
        yy = f2dot14(at + 6);
        at += 8;
      }
      components.push({ flags, index, arg1, arg2, xx, xy, yx, yy });
    } while (flags & MORE_COMPONENTS);

    const startPoint = points.x.length;
    const origin = points.origin;
    const inner = [...chain, gid];
    for (const component of components) {
      if (++points.loads > MAX_COMPONENT_LOADS) throw new FontProgramError('a composite glyph that loads more components than a real one');
      const basePoints = points.x.length;
      this.load(component.index, points, inner);
      // The composite keeps its own origin unless the component lends its metrics.
      if (!(component.flags & USE_MY_METRICS)) points.origin = origin;
      const total = points.x.length;
      if (total === basePoints) continue;

      // TT_Process_Composite_Component: transform, then place.
      const scaled = (component.flags & (WE_HAVE_A_SCALE | WE_HAVE_AN_XY_SCALE | WE_HAVE_A_2X2)) !== 0;
      if (scaled) {
        for (let i = basePoints; i < total; i++) {
          const px = points.x[i]!;
          const py = points.y[i]!;
          points.x[i] = px * component.xx + py * component.xy;
          points.y[i] = px * component.yx + py * component.yy;
        }
      }
      let dx: number;
      let dy: number;
      if (!(component.flags & ARGS_ARE_XY_VALUES)) {
        // Match a point of this component to one loaded before it.
        const k = component.arg1 + startPoint;
        const l = component.arg2 + basePoints;
        if (k >= basePoints || l >= total) throw new GlyphLoadFailure('a component matched to a point that does not exist');
        dx = points.x[k]! - points.x[l]!;
        dy = points.y[k]! - points.y[l]!;
      } else {
        dx = component.arg1;
        dy = component.arg2;
        if (dx === 0 && dy === 0) continue;
        if (scaled && (component.flags & SCALED_COMPONENT_OFFSET)) {
          dx *= Math.hypot(component.xx, component.xy);
          dy *= Math.hypot(component.yy, component.yx);
        }
      }
      if (dx !== 0 || dy !== 0) {
        for (let i = basePoints; i < total; i++) {
          points.x[i]! += dx;
          points.y[i]! += dy;
        }
      }
    }
  }
}

/** `FT_Outline_Decompose` for a TrueType outline: each contour as a move, lines and quadratic curves, closed by a line. */
function decompose(points: Points): GlyphPath {
  const path: GlyphPath = [];
  let first = 0;
  for (const last of points.ends) {
    if (last < first) {
      first = last + 1;
      continue;
    }
    const px = (i: number) => points.x[i]!;
    const py = (i: number) => points.y[i]!;
    let startX = px(first);
    let startY = py(first);
    let limit = last;
    let index = first;
    if (!points.onCurve[first]) {
      // The contour starts on a control point: start from the last point if
      // it is on the curve, else from the middle of the two.
      if (points.onCurve[last]) {
        startX = px(last);
        startY = py(last);
        limit--;
      } else {
        startX = (startX + px(last)) / 2;
        startY = (startY + py(last)) / 2;
      }
      index--;
    }
    path.push(OP_MOVE, startX, startY);
    let closed = false;
    while (index < limit) {
      index++;
      if (points.onCurve[index]) {
        path.push(OP_LINE, px(index), py(index));
        continue;
      }
      let controlX = px(index);
      let controlY = py(index);
      for (;;) {
        if (index >= limit) {
          path.push(OP_QUAD, controlX, controlY, startX, startY);
          closed = true;
          break;
        }
        index++;
        const x = px(index);
        const y = py(index);
        if (points.onCurve[index]) {
          path.push(OP_QUAD, controlX, controlY, x, y);
          break;
        }
        path.push(OP_QUAD, controlX, controlY, (controlX + x) / 2, (controlY + y) / 2);
        controlX = x;
        controlY = y;
      }
      if (closed) break;
    }
    if (!closed) path.push(OP_LINE, startX, startY);
    first = last + 1;
  }
  return path;
}
