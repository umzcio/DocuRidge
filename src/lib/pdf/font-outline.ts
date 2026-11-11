/**
 * What the font-program readers share: the outline a glyph is read into,
 * its control box, and the two ways a read can end without an outline.
 *
 * The readers (font-truetype.ts, font-cff.ts, font-type1.ts,
 * font-charstring.ts) read an embedded font program the way FreeType reads
 * it, because that is what PDFium (Chrome, Edge), poppler and Ghostscript
 * draw from. pdf.js does not: it rewrites every font program before it draws
 * from it, and its rewriting empties or changes glyphs FreeType draws
 * (pdfjs-font-check.ts compares the two per glyph). The readers therefore
 * follow FreeType's rules, not the specifications', wherever the two part:
 * what counts as a glyph's bytes, which malformed glyphs are still drawn, and
 * which fail as a whole.
 *
 * A glyph FreeType fails to load is drawn empty by every viewer built on it,
 * so the readers return an empty outline for it. `FontProgramError` is for
 * the other case: a program, or a glyph, whose FreeType reading these readers
 * do not model (a format they do not parse, an operator whose result FreeType
 * does not fix, a size past their bounds). Nothing can be said about such a
 * glyph, so the caller refuses a copy that shows one.
 *
 * Worker-side like the rest of src/lib/pdf: no imports beyond this folder,
 * no file reads.
 */

/** A font program, or one glyph of it, that these readers cannot read as FreeType does. */
export class FontProgramError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FontProgramError';
  }
}

/** Thrown inside a reader when FreeType fails the glyph it is loading: the glyph is drawn empty. */
export class GlyphLoadFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GlyphLoadFailure';
  }
}

/** `[a b c d e f]`: x' = a·x + c·y + e, y' = b·x + d·y + f (a PDF, and pdf.js, matrix). */
export type Matrix = readonly [number, number, number, number, number, number];

/** The control box `[xMin, yMin, xMax, yMax]` of an outline's drawn segments. */
export type GlyphBox = readonly [number, number, number, number];

export const OP_MOVE = 0;
export const OP_LINE = 1;
export const OP_QUAD = 2;
export const OP_CUBIC = 3;

/** Coordinates each operator of a `GlyphPath` carries. */
const OP_COORDS = [2, 2, 4, 6] as const;

/**
 * An outline as a flat list: an operator (OP_MOVE, OP_LINE, OP_QUAD,
 * OP_CUBIC) followed by its coordinates, in the font program's own units.
 * Every contour is closed, as a fill closes it.
 */
export type GlyphPath = number[];

/**
 * Work one check may spend reading glyphs, across every font: charstring
 * operators, TrueType points and component loads. A font program can make
 * a reader loop far longer than its size suggests (subroutines that call
 * subroutines, composites of composites), and FreeType itself only stops at
 * 20 million operators per glyph.
 */
export interface FontReadBudget {
  steps: number;
}

/**
 * A document whose fonts spend this is not read. A Han glyph of a CFF font
 * costs some 220 steps (measured over 178,000 glyphs of Noto CJK faces in
 * WeasyPrint's output), a Latin one a third of that, so this is some
 * 270,000 Han glyphs, each distinct glyph of each face counted once: a
 * character chart of 36 pages in seven faces spends 24 million. A step is
 * about 80 ns, so the whole budget is 5 s of the upload job's 30 s.
 */
export const FONT_READ_STEP_BUDGET = 60_000_000;

/** Charge `budget`, or throw `FontProgramError` once it is spent. */
export function spendSteps(budget: FontReadBudget, steps: number): void {
  budget.steps -= steps;
  if (budget.steps < 0) throw new FontProgramError('fonts whose glyphs take more work to read than a real document\'s');
}

/**
 * The points an outline may hold before a reader gives up on it. FreeType
 * 2.13.3 fails a glyph past 65,535 points and earlier versions past 32,767,
 * so above the lower bound viewers disagree; no real glyph comes near it.
 */
export const MAX_OUTLINE_POINTS = 32767;

/**
 * The control box of what `path` draws, under `matrix`: the extent of the
 * end points and control points of every line and curve, with the point each
 * contour starts from. A `moveto` nothing is drawn from adds nothing, so an
 * outline that only moves has no box (`null`), like one with no operators.
 */
export function pathBox(path: GlyphPath, matrix: Matrix): GlyphBox | null {
  const [a, b, c, d, e, f] = matrix;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const add = (x: number, y: number) => {
    const tx = a * x + c * y + e;
    const ty = b * x + d * y + f;
    if (tx < minX) minX = tx;
    if (tx > maxX) maxX = tx;
    if (ty < minY) minY = ty;
    if (ty > maxY) maxY = ty;
  };
  let startX = 0;
  let startY = 0;
  let startPending = false;
  for (let i = 0; i < path.length;) {
    const op = path[i++]!;
    const count = OP_COORDS[op];
    if (count === undefined) throw new FontProgramError('an outline holds an unknown operator');
    if (op === OP_MOVE) {
      startX = path[i]!;
      startY = path[i + 1]!;
      startPending = true;
    } else {
      if (startPending) {
        add(startX, startY);
        startPending = false;
      }
      for (let k = 0; k < count; k += 2) add(path[i + k]!, path[i + k + 1]!);
    }
    i += count;
  }
  return minX === Infinity ? null : [minX, minY, maxX, maxY];
}

/** The smallest box holding both, either of which may be absent. */
export function unionBox(a: GlyphBox | null, b: GlyphBox | null): GlyphBox | null {
  if (!a) return b;
  if (!b) return a;
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

/** The most the fourth term of one of two dictionaries' matrices may be, when a glyph's matrix is their product. */
const PART_MATRIX_MAX = 1000;

/**
 * A CFF or Type 1 /FontMatrix this reader takes as written, or
 * `FontProgramError`. FreeType stores a matrix as 16.16 numbers scaled to
 * its largest term, and the font's units per em as a whole number of 16
 * bits; it replaces a matrix it finds degenerate, or whose terms are too far
 * apart in size, with a default, and keeps an offset in whole units. pdf.js
 * multiplies by the numbers as they are written. So only a matrix FreeType
 * keeps to well within what a comparison needs is read: no offset, a fourth
 * term between 1/10,000 and 1 whose inverse (the units per em) is a whole
 * number to within a five-hundredth of itself, no term above 1 or a hundred
 * times the fourth, none but zero below a millionth of the largest, and a
 * determinant twice clear of FreeType's own test (`FT_Matrix_Check`).
 *
 * With `part`, the matrix is one of the two a CID-keyed CFF font's glyph
 * takes (the Top DICT's and its Font DICT's), which both FreeType and
 * pdf.js multiply: its fourth term may then be up to PART_MATRIX_MAX, and
 * the product is what must pass in full (`glyphMatrix`, font-cff.ts).
 * Ghostscript writes a CFF font of other than 1000 units per em so:
 * thousandths in the Top DICT, and in the Font DICT the factor from there
 * to the font's own units, 15.625 for 64 units per em.
 */
export function plainFontMatrix(values: readonly number[], part = false): Matrix {
  const reject = (what: string): never => {
    throw new FontProgramError(`a font program with a /FontMatrix this reader does not follow: ${what}`);
  };
  if (values.length !== 6 || !values.every(Number.isFinite)) reject('not six numbers');
  const [a, b, c, d, e, f] = values as [number, number, number, number, number, number];
  if (e !== 0 || f !== 0) reject('an offset');
  const unit = Math.abs(d);
  const most = part ? PART_MATRIX_MAX : 1;
  if (unit < 1e-4 || unit > most) reject(`a fourth term outside 0.0001 to ${most}`);
  const largest = Math.max(Math.abs(a), Math.abs(b), Math.abs(c));
  if (largest > most || largest > 100 * unit) reject('a term far larger than the fourth');
  const floor = Math.max(largest, unit) * 1e-6;
  if ([a, b, c].some((term) => term !== 0 && Math.abs(term) < floor)) reject('a term far smaller than the others');
  if (16 * Math.abs(a * d - b * c) <= a * a + b * b + c * c + d * d) reject('close to degenerate');
  if (!part) {
    const unitsPerEm = 1 / unit;
    if (Math.abs(unitsPerEm - Math.round(unitsPerEm)) > unitsPerEm / 500) reject('units per em that are not a whole number');
  }
  return [a, b, c, d, 0, 0];
}

/** Bounds-checked big-endian reads of a font program; a read past the end throws `GlyphLoadFailure`. */
export class FontBytes {
  constructor(readonly data: Uint8Array) {}

  get length(): number {
    return this.data.length;
  }

  private need(offset: number, size: number): void {
    if (!Number.isInteger(offset) || offset < 0 || offset + size > this.data.length) {
      throw new GlyphLoadFailure('a read runs past the end of the font program');
    }
  }

  u8(offset: number): number {
    this.need(offset, 1);
    return this.data[offset]!;
  }

  u16(offset: number): number {
    this.need(offset, 2);
    return (this.data[offset]! << 8) | this.data[offset + 1]!;
  }

  i16(offset: number): number {
    const value = this.u16(offset);
    return value >= 0x8000 ? value - 0x10000 : value;
  }

  u24(offset: number): number {
    this.need(offset, 3);
    return (this.data[offset]! << 16) | (this.data[offset + 1]! << 8) | this.data[offset + 2]!;
  }

  u32(offset: number): number {
    this.need(offset, 4);
    return ((this.data[offset]! << 24) | (this.data[offset + 1]! << 16) | (this.data[offset + 2]! << 8) | this.data[offset + 3]!) >>> 0;
  }

  tag(offset: number): string {
    this.need(offset, 4);
    return String.fromCharCode(this.data[offset]!, this.data[offset + 1]!, this.data[offset + 2]!, this.data[offset + 3]!);
  }
}
