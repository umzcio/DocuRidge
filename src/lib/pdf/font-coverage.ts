/**
 * How much of two glyph outlines is filled in one and not the other.
 *
 * A control box says where a glyph is, not what it is: two outlines can
 * share one and still be different letters. So the font rules
 * (pdfjs-font-check.ts) also compare what the outlines fill, by the nonzero
 * winding rule a text fill uses. Each outline is cut into straight edges
 * (`outlineEdges`), and then:
 *
 *   - `sameEdges` tells the usual case in one pass: pdf.js and FreeType
 *     build the same segments from a charstring or a `glyf` entry they read
 *     alike, so the two lists are the same edges, point for point;
 *   - `coverageDifference` measures any other pair exactly: the area inside
 *     one outline and not the other, and how much of it is more than a
 *     sliver along an edge.
 *
 * The measure is exact for the edges it is given, not an estimate over
 * sample lines. Sampling can be steered: a scanline that lands on a level
 * edge counts a whole line of one outline against the other when the two
 * differ there by a rounding, and a difference that lies between two
 * scanlines, or pinches to nothing at each, is not seen at all. Curves are
 * still cut into a fixed number of chords, the same in both outlines.
 *
 * Worker-side like the readers: no imports beyond this folder.
 */

import {
  FontProgramError, OP_CUBIC, OP_LINE, OP_MOVE, OP_QUAD, spendSteps, type FontReadBudget, type GlyphPath, type Matrix,
} from './font-outline';

/** Chords a quadratic and a cubic curve are cut into. */
const QUAD_CHORDS = 4;
const CUBIC_CHORDS = 6;
/**
 * Crossings one band may hold. They are kept, and sorted, before the strips
 * between them are measured, so without a bound an outline whose edges all
 * cross each other in one band holds one number for every pair: 59 million
 * for 10,900 edges, which a 57 KB font program can write, 2.6 GB in all and
 * past the heap of the worker the check runs in. The edges of a real glyph
 * cross a few times in a band, if at all; 400 that all cross are 80,000
 * crossings.
 */
const MAX_BAND_CROSSINGS = 250_000;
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

/** Coordinates each operator of a `GlyphPath` carries; -1 for anything else. */
const coordinates = (op: number | undefined): number => (op === OP_MOVE || op === OP_LINE ? 2 : op === OP_QUAD ? 4 : op === OP_CUBIC ? 6 : -1);

/**
 * Whether `path` under `matrix` is `drawn` moved by `dx`, operator for
 * operator, each coordinate within `tolerance`: the same segments, told
 * without cutting either into edges. A line back to where its contour
 * started may stand in one and not the other, since a fill closes every
 * contour (the readers write that line, pdf.js leaves it to the fill).
 * Outlines that fail this may still be the same edges, which `sameEdges`
 * tells.
 */
export function samePath(drawn: GlyphPath, dx: number, path: GlyphPath, matrix: Matrix, tolerance: number): boolean {
  const [a, b, c, d, e, f] = matrix;
  /** Whether the operator at `at` of `p` is a line to the point its contour, begun at `start`, moved to. */
  const closes = (p: GlyphPath, at: number, start: number) =>
    p[at] === OP_LINE && start >= 0 && p[at + 1] === p[start + 1] && p[at + 2] === p[start + 2];
  let i = 0;
  let j = 0;
  let drawnStart = -1;
  let pathStart = -1;
  while (i < drawn.length || j < path.length) {
    const drawnOp = i < drawn.length ? drawn[i]! : -1;
    const pathOp = j < path.length ? path[j]! : -1;
    const contourEnds = (op: number) => op === OP_MOVE || op === -1;
    if (drawnOp === pathOp) {
      const count = coordinates(pathOp);
      if (count < 0 || i + count >= drawn.length || j + count >= path.length) return false;
      for (let k = 1; k <= count; k += 2) {
        const x = path[j + k]!;
        const y = path[j + k + 1]!;
        if (!(Math.abs(a * x + c * y + e - (drawn[i + k]! + dx)) <= tolerance)) return false;
        if (!(Math.abs(b * x + d * y + f - drawn[i + k + 1]!) <= tolerance)) return false;
      }
      if (pathOp === OP_MOVE) [drawnStart, pathStart] = [i, j];
      i += count + 1;
      j += count + 1;
    } else if (closes(path, j, pathStart) && contourEnds(drawnOp)) {
      j += 3;
    } else if (closes(drawn, i, drawnStart) && contourEnds(pathOp)) {
      i += 3;
    } else {
      return false;
    }
  }
  return true;
}

/**
 * Whether two outlines are the same edges in the same order, each end
 * within `tolerance` of the other's. Such outlines fill the same shape but
 * for a margin `tolerance` wide along their edges, so the caller keeps
 * `tolerance` far below anything a reader could see.
 */
export function sameEdges(p: OutlineEdges, q: OutlineEdges, tolerance: number): boolean {
  if (p.length !== q.length) return false;
  for (let i = 0; i < p.length; i++) {
    if (!(Math.abs(p[i]! - q[i]!) <= tolerance)) return false;
  }
  return true;
}

/** An edge that is not level, from its lower end to its upper, and which outline it winds for. */
interface Edge {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** +1 when the outline runs it upward, -1 downward. */
  winding: number;
  /** 0 for the first outline, 1 for the second. */
  outline: number;
  /** Where it crosses the lower and the upper line of the band being measured. */
  low: number;
  high: number;
  /** Where it crosses the line being measured. */
  at: number;
}

function risingEdges(edges: OutlineEdges, outline: number, into: Edge[]): void {
  for (let i = 0; i < edges.length; i += 4) {
    const [x0, y0, x1, y1] = [edges[i]!, edges[i + 1]!, edges[i + 2]!, edges[i + 3]!];
    if (!(Number.isFinite(x0) && Number.isFinite(y0) && Number.isFinite(x1) && Number.isFinite(y1))) {
      throw new FontProgramError('an outline with a point that is not a number');
    }
    // A level edge bounds no area between two lines.
    if (y0 === y1) continue;
    into.push(y0 < y1
      ? { x0, y0, x1, y1, winding: 1, outline, low: 0, high: 0, at: 0 }
      : { x0: x1, y0: y1, x1: x0, y1: y0, winding: -1, outline, low: 0, high: 0, at: 0 });
  }
}

/** Where `edge` crosses the level line `y`, which lies within its span. */
const crossing = (edge: Edge, y: number): number =>
  (y <= edge.y0 ? edge.x0 : y >= edge.y1 ? edge.x1 : edge.x0 + ((y - edge.y0) * (edge.x1 - edge.x0)) / (edge.y1 - edge.y0));

/**
 * The length of the line through `active` (each edge's `at` set, the list
 * sorted by it) that is inside one outline and not the other, by nonzero
 * winding: all of it, and the part of it in unbroken runs longer than
 * `wide`.
 */
function differingLength(active: Edge[], wide: number, into: { all: number; wide: number }): void {
  let first = 0;
  let second = 0;
  let run = 0;
  for (let i = 0; i + 1 < active.length; i++) {
    const edge = active[i]!;
    if (edge.outline === 0) first += edge.winding;
    else second += edge.winding;
    // Edges met at one place are taken together: between them is no length, and no end of a run.
    if (active[i + 1]!.at === edge.at) continue;
    if ((first !== 0) !== (second !== 0)) {
      run += active[i + 1]!.at - edge.at;
    } else {
      into.all += run;
      if (run > wide) into.wide += run;
      run = 0;
    }
  }
  into.all += run;
  if (run > wide) into.wide += run;
}

/** What `coverageDifference` measured. */
export interface FillDifference {
  /** The area inside one outline and not the other. */
  area: number;
  /** The part of it that level lines cross in unbroken runs longer than the width asked about. */
  wide: number;
}

/** `edges` with x and y exchanged: what is tall becomes wide. */
export function transposed(edges: OutlineEdges): OutlineEdges {
  const out = edges.slice();
  for (let i = 0; i < out.length; i += 2) [out[i], out[i + 1]] = [edges[i + 1]!, edges[i]!];
  return out;
}

/**
 * The area inside one outline and not the other (in the square of the
 * outlines' unit), exactly, for outlines given as straight edges.
 *
 * The plane is cut into bands at the height of every end of an edge, so
 * within a band every edge that reaches it runs straight across. Edges can
 * still cross inside a band, where the order they are met in changes; the
 * band is cut again at each such height. Between two cuts the order is
 * fixed, the length that differs is a linear function of the height, and
 * its value halfway up times the height of the strip is the strip's area.
 *
 * `wide` asks one thing more: how much of that area lies where a level line
 * crosses it in an unbroken run longer than `wide`. A difference that is a
 * sliver along an upright edge has none; a hole has all of its area. Asked
 * again of the outlines `transposed`, it tells a sliver along a level edge
 * from a hole the same way, so the smaller of the two answers bounds what
 * is neither.
 *
 * `budget` is charged an edge for every one a strip is measured through and
 * for every crossing: an outline can be written to cross itself a great
 * many times, and no real glyph does. The charge bounds the time; what is
 * held at once is bounded apart (MAX_BAND_CROSSINGS), and an outline past
 * that is not measured (`FontProgramError`).
 */
export function coverageDifference(p: OutlineEdges, q: OutlineEdges, budget?: FontReadBudget, wide = Infinity): FillDifference {
  const edges: Edge[] = [];
  risingEdges(p, 0, edges);
  risingEdges(q, 1, edges);
  const total: FillDifference = { area: 0, wide: 0 };
  if (edges.length === 0) return total;
  edges.sort((a, b) => a.y0 - b.y0);
  const heights = new Float64Array(2 * edges.length);
  edges.forEach((edge, i) => {
    heights[2 * i] = edge.y0;
    heights[2 * i + 1] = edge.y1;
  });
  heights.sort();

  const length = { all: 0, wide: 0 };
  let next = 0;
  let active: Edge[] = [];
  const cuts: number[] = [];
  for (let h = 0; h + 1 < heights.length; h++) {
    const bottom = heights[h]!;
    const top = heights[h + 1]!;
    if (!(top > bottom)) continue;
    // The edges that span this band: those kept that reach its top, and those that start at its bottom.
    active = active.filter((edge) => edge.y1 >= top);
    for (; next < edges.length && edges[next]!.y0 <= bottom; next++) active.push(edges[next]!);
    if (active.length === 0) continue;
    if (budget) spendSteps(budget, active.length);
    for (const edge of active) {
      edge.low = crossing(edge, bottom);
      edge.high = crossing(edge, top);
    }
    // Two edges cross inside the band when the lower line meets them in one
    // order and the upper line in the other: every such pair, found by
    // sorting on one line and then, by insertion, on the other.
    active.sort((a, b) => a.low - b.low || a.high - b.high);
    cuts.length = 0;
    const order = active.slice();
    for (let i = 1; i < order.length; i++) {
      const edge = order[i]!;
      let j = i - 1;
      for (; j >= 0 && order[j]!.high > edge.high; j--) {
        const other = order[j]!;
        if (budget) spendSteps(budget, 1);
        // `other` is left of `edge` on the lower line and right of it on the upper.
        const below = edge.low - other.low;
        const above = other.high - edge.high;
        if (below > 0) {
          if (cuts.length >= MAX_BAND_CROSSINGS) throw new FontProgramError('an outline that crosses itself more than any real glyph does');
          cuts.push(bottom + ((top - bottom) * below) / (below + above));
        }
        order[j + 1] = other;
      }
      order[j + 1] = edge;
    }
    cuts.sort((a, b) => a - b);
    let from = bottom;
    for (let c = 0; c <= cuts.length; c++) {
      const to = c < cuts.length ? cuts[c]! : top;
      if (!(to > from)) continue;
      const middle = from + (to - from) / 2;
      for (const edge of active) edge.at = crossing(edge, middle);
      active.sort((a, b) => a.at - b.at);
      if (budget && c > 0) spendSteps(budget, active.length);
      length.all = 0;
      length.wide = 0;
      differingLength(active, wide, length);
      total.area += length.all * (to - from);
      total.wide += length.wide * (to - from);
      from = to;
    }
  }
  return total;
}
