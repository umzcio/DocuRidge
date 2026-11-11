/**
 * How much of two glyph outlines is filled in one and not the other.
 *
 * A control box says where a glyph is, not what it is: two outlines can
 * share one and still be different letters. So the font rules
 * (pdfjs-font-check.ts) also compare what the outlines fill. Each is cut
 * into straight edges, and along a set of scanlines through both the spans
 * inside each (by the nonzero winding rule a text fill uses) are laid side
 * by side; the lengths where one is inside and the other is not, times the
 * distance between scanlines, estimate the area of the difference.
 *
 * It is an estimate for telling glyphs apart, not a rasterizer: curves are
 * cut into a fixed number of chords and nothing is anti-aliased. Two
 * outlines made of the same segments give exactly 0, which is the case
 * that matters: pdf.js and FreeType build the same segments from a
 * charstring or a `glyf` entry they read alike.
 */

import { FontProgramError, OP_CUBIC, OP_LINE, OP_MOVE, OP_QUAD, type GlyphPath, type Matrix } from './font-outline';

/** Chords a quadratic and a cubic curve are cut into. */
const QUAD_CHORDS = 4;
const CUBIC_CHORDS = 6;
/** Scanlines laid through the two outlines. */
const SCANLINES = 48;

/** The edges of an outline: `x0, y0, x1, y1` for each, every contour closed. */
export type OutlineEdges = number[];

/** `path` under `matrix` as straight edges, moved by `dx`. */
export function outlineEdges(path: GlyphPath, matrix: Matrix, dx = 0): OutlineEdges {
  const [a, b, c, d, e, f] = matrix;
  const tx = (x: number, y: number) => a * x + c * y + e + dx;
  const ty = (x: number, y: number) => b * x + d * y + f;
  const edges: OutlineEdges = [];
  let startX = 0;
  let startY = 0;
  let x = 0;
  let y = 0;
  let open = false;
  const lineTo = (nx: number, ny: number) => {
    if (nx !== x || ny !== y) edges.push(x, y, nx, ny);
    x = nx;
    y = ny;
  };
  const close = () => {
    if (open) lineTo(startX, startY);
    open = false;
  };
  for (let i = 0; i < path.length;) {
    const op = path[i++]!;
    if (op === OP_MOVE) {
      close();
      x = startX = tx(path[i]!, path[i + 1]!);
      y = startY = ty(path[i]!, path[i + 1]!);
      i += 2;
    } else if (op === OP_LINE) {
      open = true;
      lineTo(tx(path[i]!, path[i + 1]!), ty(path[i]!, path[i + 1]!));
      i += 2;
    } else if (op === OP_QUAD) {
      open = true;
      const cx = tx(path[i]!, path[i + 1]!);
      const cy = ty(path[i]!, path[i + 1]!);
      const ex = tx(path[i + 2]!, path[i + 3]!);
      const ey = ty(path[i + 2]!, path[i + 3]!);
      const sx = x;
      const sy = y;
      for (let k = 1; k <= QUAD_CHORDS; k++) {
        const t = k / QUAD_CHORDS;
        const u = 1 - t;
        lineTo(u * u * sx + 2 * u * t * cx + t * t * ex, u * u * sy + 2 * u * t * cy + t * t * ey);
      }
      i += 4;
    } else if (op === OP_CUBIC) {
      open = true;
      const c1x = tx(path[i]!, path[i + 1]!);
      const c1y = ty(path[i]!, path[i + 1]!);
      const c2x = tx(path[i + 2]!, path[i + 3]!);
      const c2y = ty(path[i + 2]!, path[i + 3]!);
      const ex = tx(path[i + 4]!, path[i + 5]!);
      const ey = ty(path[i + 4]!, path[i + 5]!);
      const sx = x;
      const sy = y;
      for (let k = 1; k <= CUBIC_CHORDS; k++) {
        const t = k / CUBIC_CHORDS;
        const u = 1 - t;
        lineTo(
          u * u * u * sx + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * ex,
          u * u * u * sy + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * ey,
        );
      }
      i += 6;
    } else {
      throw new FontProgramError('an outline holds an unknown operator');
    }
  }
  close();
  return edges;
}

/** The spans of scanline `y` inside the outline, by nonzero winding: `from, to` pairs in order. */
function spans(edges: OutlineEdges, y: number): number[] {
  const crossings: Array<[number, number]> = [];
  for (let i = 0; i < edges.length; i += 4) {
    const y0 = edges[i + 1]!;
    const y1 = edges[i + 3]!;
    if ((y0 <= y) === (y1 <= y)) continue;
    const x0 = edges[i]!;
    crossings.push([x0 + ((y - y0) * (edges[i + 2]! - x0)) / (y1 - y0), y1 > y0 ? 1 : -1]);
  }
  crossings.sort((p, q) => p[0] - q[0]);
  const out: number[] = [];
  let winding = 0;
  for (const [x, direction] of crossings) {
    const before = winding;
    winding += direction;
    if (before === 0 && winding !== 0) out.push(x);
    else if (before !== 0 && winding === 0) out.push(x);
  }
  return out;
}

const length = (list: number[]) => {
  let total = 0;
  for (let i = 0; i + 1 < list.length; i += 2) total += list[i + 1]! - list[i]!;
  return total;
};

/** The length two span lists share. */
function shared(p: number[], q: number[]): number {
  let total = 0;
  let i = 0;
  let j = 0;
  while (i + 1 < p.length && j + 1 < q.length) {
    const from = Math.max(p[i]!, q[j]!);
    const to = Math.min(p[i + 1]!, q[j + 1]!);
    if (to > from) total += to - from;
    if (p[i + 1]! < q[j + 1]!) i += 2;
    else j += 2;
  }
  return total;
}

/** The summed length of an outline's edges. */
export function outlineLength(edges: OutlineEdges): number {
  let total = 0;
  for (let i = 0; i < edges.length; i += 4) total += Math.hypot(edges[i + 2]! - edges[i]!, edges[i + 3]! - edges[i + 1]!);
  return total;
}

/**
 * The area inside one outline and not the other, estimated over scanlines
 * through both (in the square of the outlines' unit).
 */
export function coverageDifference(p: OutlineEdges, q: OutlineEdges): number {
  let minY = Infinity;
  let maxY = -Infinity;
  for (const edges of [p, q]) {
    for (let i = 1; i < edges.length; i += 2) {
      if (edges[i]! < minY) minY = edges[i]!;
      if (edges[i]! > maxY) maxY = edges[i]!;
    }
  }
  if (!(maxY > minY)) return 0;
  const step = (maxY - minY) / SCANLINES;
  let difference = 0;
  for (let k = 0; k < SCANLINES; k++) {
    const y = minY + (k + 0.5) * step;
    const sp = spans(p, y);
    const sq = spans(q, y);
    difference += length(sp) + length(sq) - 2 * shared(sp, sq);
  }
  return difference * step;
}
