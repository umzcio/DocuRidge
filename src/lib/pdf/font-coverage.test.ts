/**
 * The comparison of what two outlines fill (font-coverage.ts).
 */
import { describe, expect, it } from 'vitest';
import { coverageDifference, outlineEdges, sameEdges, samePath, transposed } from './font-coverage';
import { FontProgramError, OP_CUBIC, OP_LINE, OP_MOVE, OP_QUAD, type GlyphPath, type Matrix } from './font-outline';

const UNIT: Matrix = [1, 0, 0, 1, 0, 0];
/** A rectangle, counter-clockwise, or clockwise when `hole`. */
const rect = (x0: number, y0: number, x1: number, y1: number, hole = false): GlyphPath => (hole
  ? [OP_MOVE, x0, y0, OP_LINE, x0, y1, OP_LINE, x1, y1, OP_LINE, x1, y0]
  : [OP_MOVE, x0, y0, OP_LINE, x1, y0, OP_LINE, x1, y1, OP_LINE, x0, y1]);
const difference = (p: GlyphPath, q: GlyphPath) => coverageDifference(outlineEdges(p, UNIT), outlineEdges(q, UNIT)).area;

describe('outlines are cut into closed, straight edges', () => {
  it('closes each contour and drops edges of no length', () => {
    expect(outlineEdges([...rect(0, 0, 2, 1), OP_LINE, 0, 1], UNIT)).toEqual([0, 0, 2, 0, 2, 0, 2, 1, 2, 1, 0, 1, 0, 1, 0, 0]);
    expect(outlineEdges([OP_MOVE, 5, 5], UNIT)).toEqual([]);
  });

  it('applies the matrix and the move', () => {
    expect(outlineEdges([OP_MOVE, 0, 0, OP_LINE, 1000, 0], [0.001, 0, 0, 0.001, 0, 0], 0.5)).toEqual([0.5, 0, 1.5, 0, 1.5, 0, 0.5, 0]);
  });

  it('cuts curves into chords that end where the curve does', () => {
    const quad = outlineEdges([OP_MOVE, 0, 0, OP_QUAD, 1, 2, 2, 0], UNIT);
    expect(quad.slice(0, 4)).toEqual([0, 0, 0.5, 0.75]);
    expect(quad.slice(12, 16)).toEqual([1.5, 0.75, 2, 0]);
    const cubic = outlineEdges([OP_MOVE, 0, 0, OP_CUBIC, 0, 3, 3, 3, 3, 0], UNIT);
    expect(cubic.slice(20, 24).slice(2)).toEqual([3, 0]);
  });
});

describe('the difference is the area one outline fills and the other does not', () => {
  it('is nothing for the same outline, however its contours are ordered', () => {
    const two = [...rect(0, 0, 1, 1), ...rect(2, 0, 3, 1)];
    expect(difference(two, two)).toBe(0);
    expect(difference(two, [...rect(2, 0, 3, 1), ...rect(0, 0, 1, 1)])).toBe(0);
    expect(difference([], [])).toBe(0);
  });

  it('is the area of a hole one has and the other has not', () => {
    const ring = [...rect(0, 0, 8, 7), ...rect(2, 2, 6, 5, true)];
    expect(difference(ring, rect(0, 0, 8, 7))).toBeCloseTo(12, 9);
  });

  it('counts a contour drawn twice the same way once, as a nonzero fill does', () => {
    expect(difference([...rect(0, 0, 8, 7), ...rect(2, 2, 6, 5)], rect(0, 0, 8, 7))).toBe(0);
  });

  it('is the whole of an outline against an empty one, and the strips of one moved', () => {
    expect(difference(rect(0, 0, 8, 7), [])).toBeCloseTo(56, 9);
    expect(difference(rect(0, 0, 8, 7), rect(1, 0, 9, 7))).toBeCloseTo(14, 9);
  });

  it('is exact: no sample line decides it', () => {
    // A hole of any height, anywhere: 48 scanlines 0.167 apart would pass between its edges.
    const tall = rect(0, 0, 1, 8);
    expect(difference([...tall, ...rect(0.2, 0.26, 0.8, 0.41, true)], tall)).toBeCloseTo(0.09, 9);
    expect(difference([...tall, ...rect(0.2, 3.001, 0.8, 3.002, true)], tall)).toBeCloseTo(0.0006, 9);
    // Triangles, whose width changes along every line.
    expect(difference([OP_MOVE, 0, 0, OP_LINE, 4, 0, OP_LINE, 0, 3], [])).toBeCloseTo(6, 9);
    expect(difference([OP_MOVE, 0, 0, OP_LINE, 4, 0, OP_LINE, 0, 3], [OP_MOVE, 0, 0, OP_LINE, 4, 0, OP_LINE, 4, 3])).toBeCloseTo(6, 9);
  });

  it('is next to nothing for one outline scaled by two roundings of one matrix, wherever its edges lie', () => {
    // Loma's divide sign (2048 units per em): three rectangles, the bar's
    // top edge exactly where a 48th of the glyph's height used to put a scanline.
    const sign = [...rect(455, 716, 656, 917), ...rect(77, 591, 1035, 792), ...rect(455, 317, 656, 518)];
    const [exact, written] = [1 / 2048, 0.000488281];
    const apart = coverageDifference(outlineEdges(sign, [exact, 0, 0, exact, 0, 0]), outlineEdges(sign, [written, 0, 0, written, 0, 0])).area;
    expect(apart).toBeLessThan(1e-6);
    expect(sameEdges(outlineEdges(sign, [exact, 0, 0, exact, 0, 0]), outlineEdges(sign, [written, 0, 0, written, 0, 0]), exact)).toBe(true);
  });

  it('counts nothing for outline that encloses nothing', () => {
    // A run along the top edge and back, again and again: length without area.
    const runs: GlyphPath = rect(0, 0, 8, 7);
    for (let i = 0; i < 96; i++) runs.push(OP_LINE, 8, 7, OP_LINE, 0, 7);
    expect(difference(runs, rect(0, 0, 8, 7))).toBe(0);
    // A spike up and back down the same line.
    expect(difference([...rect(0, 0, 8, 7), OP_MOVE, 4, 7, OP_LINE, 4, 20, OP_LINE, 4, 7], rect(0, 0, 8, 7))).toBe(0);
  });

  it('measures outlines whose edges cross between their ends', () => {
    // A bow tie: two triangles that meet at (2, 2), where no edge ends.
    const bow: GlyphPath = [OP_MOVE, 0, 0, OP_LINE, 4, 4, OP_LINE, 4, 0, OP_LINE, 0, 4];
    expect(difference(bow, [])).toBeCloseTo(8, 9);
    // A diamond cut out between four edges that span the whole height: it
    // pinches to nothing at y = 1 and y = 3, with no end of an edge inside.
    const left: GlyphPath = [OP_MOVE, 0, 0, OP_LINE, 4, 4, OP_LINE, 0, 4, OP_LINE, 4, 0];
    expect(difference(left, [])).toBeCloseTo(8, 9);
    expect(difference([...rect(-1, 0, 5, 4), OP_MOVE, 2, 0, OP_LINE, 3, 2, OP_LINE, 2, 4, OP_LINE, 1, 2], rect(-1, 0, 5, 4))).toBeCloseTo(0, 9);
    expect(difference([...rect(-1, 0, 5, 4), OP_MOVE, 2, 0, OP_LINE, 1, 2, OP_LINE, 2, 4, OP_LINE, 3, 2], rect(-1, 0, 5, 4))).toBeCloseTo(4, 9);
  });

  it('charges its work to the budget it is given', () => {
    // 200 thin slanted bars that all cross one another.
    const bars: GlyphPath = [];
    for (let i = 0; i < 200; i++) bars.push(OP_MOVE, i, 0, OP_LINE, i + 0.5, 0, OP_LINE, 200 - i, 100, OP_LINE, 199.5 - i, 100);
    const budget = { steps: 1_000_000 };
    coverageDifference(outlineEdges(bars, UNIT), [], budget);
    expect(budget.steps).toBeLessThan(900_000);
    expect(() => coverageDifference(outlineEdges(bars, UNIT), [], { steps: 1000 })).toThrow(FontProgramError);
  });
});

describe('an outline written to cross itself is refused before its crossings are held', () => {
  /** `count` edges that each run from the bottom of one band to its top and cross every other. */
  const star = (count: number) => {
    const edges: number[] = [];
    let [x, y] = [0, 0];
    for (let i = 0; i < count; i++) {
      const [nx, ny] = i % 2 === 0 ? [1 - i / count, 1] : [i / count, 0];
      edges.push(x, y, nx, ny);
      [x, y] = [nx, ny];
    }
    return edges;
  };

  it('measures one of a few hundred edges', () => {
    const budget = { steps: 60_000_000 };
    expect(coverageDifference(star(300), [], budget).area).toBeCloseTo(1 / 3, 2);
    expect(budget.steps).toBeGreaterThan(59_000_000);
  });

  it('gives up on one of thousands, a 57 KB font, having held no more crossings than a band may have', () => {
    // 10,900 edges cross 59 million times in one band: 2.6 GB of them, held
    // and sorted before the first was charged for, past the worker's heap.
    const budget = { steps: 60_000_000 };
    const before = process.memoryUsage().heapUsed;
    expect(() => coverageDifference(star(10_900), [], budget)).toThrow(FontProgramError);
    expect(budget.steps).toBeGreaterThan(59_000_000);
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(100 * 1024 * 1024);
  });
});

describe('a sliver along an edge is told from a hole', () => {
  const wideOf = (p: GlyphPath, q: GlyphPath, width: number, turn = false) => {
    const [a, b] = [outlineEdges(p, UNIT), outlineEdges(q, UNIT)];
    return coverageDifference(turn ? transposed(a) : a, turn ? transposed(b) : b, undefined, width).wide;
  };
  const box = rect(0, 0, 1, 1);

  it('by how long the runs are that level lines, or upright ones, cross it in', () => {
    // One side moved out by 0.003: a sliver 1 tall and 0.003 across.
    const moved = rect(0, 0, 1.003, 1);
    expect(difference(moved, box)).toBeCloseTo(0.003, 9);
    expect(wideOf(moved, box, 0.005)).toBe(0);
    expect(wideOf(moved, box, 0.005, true)).toBeCloseTo(0.003, 9);
    // The top moved up instead: thin the other way.
    const raised = rect(0, 0, 1, 1.003);
    expect(wideOf(raised, box, 0.005)).toBeCloseTo(0.003, 9);
    expect(wideOf(raised, box, 0.005, true)).toBe(0);
    // A hole of the same area is wide both ways.
    const holed = [...box, ...rect(0.4, 0.4, 0.46, 0.45, true)];
    expect(difference(holed, box)).toBeCloseTo(0.003, 9);
    expect(wideOf(holed, box, 0.005)).toBeCloseTo(0.003, 9);
    expect(wideOf(holed, box, 0.005, true)).toBeCloseTo(0.003, 9);
  });

  it('counting a run that a coinciding edge divides as one run', () => {
    // Two holes side by side, each 0.004 across: one run of 0.008.
    const holed = [...box, ...rect(0.4, 0.4, 0.404, 0.5, true), ...rect(0.404, 0.4, 0.408, 0.5, true)];
    expect(wideOf(holed, box, 0.005)).toBeCloseTo(0.0008, 9);
  });
});

describe('two paths of the same segments are told without cutting them into edges', () => {
  const THOUSANDTHS: Matrix = [0.001, 0, 0, 0.001, 0, 0];
  const drawn: GlyphPath = [OP_MOVE, 0.1, 0, OP_LINE, 0.9, 0, OP_CUBIC, 0.9, 0.3, 0.8, 0.7, 0.5, 0.7, OP_QUAD, 0.2, 0.7, 0.1, 0.4];
  const read: GlyphPath = [OP_MOVE, 100, 0, OP_LINE, 900, 0, OP_CUBIC, 900, 300, 800, 700, 500, 700, OP_QUAD, 200, 700, 100, 400];

  it('operator for operator, under the matrix and the move', () => {
    expect(samePath(drawn, 0, read, THOUSANDTHS, 1e-9)).toBe(true);
    expect(samePath(drawn.map((v, i) => (i % 3 === 1 && i < 6 ? v - 0.25 : v)), 0, read, THOUSANDTHS, 1e-9)).toBe(false);
    expect(samePath([OP_MOVE, 0.35, 0, OP_LINE, 1.15, 0], -0.25, [OP_MOVE, 100, 0, OP_LINE, 900, 0], THOUSANDTHS, 1e-9)).toBe(true);
    expect(samePath(drawn, 0, read.map((v, i) => (i === 5 ? 0.5 : v)), THOUSANDTHS, 0.001)).toBe(true);
    expect(samePath(drawn, 0, read.map((v, i) => (i === 5 ? 5 : v)), THOUSANDTHS, 0.001)).toBe(false);
    expect(samePath(drawn, 0, read.slice(0, -5), THOUSANDTHS, 1e-9)).toBe(false);
    expect(samePath(drawn, 0, [...read.slice(0, -5), OP_LINE, 100, 400], THOUSANDTHS, 1e-9)).toBe(false);
    expect(samePath([], 0, [], THOUSANDTHS, 0)).toBe(true);
    expect(samePath([OP_MOVE, Number.NaN, 0], 0, [OP_MOVE, 0, 0], THOUSANDTHS, 1)).toBe(false);
    expect(samePath([9, 0, 0], 0, [9, 0, 0], THOUSANDTHS, 1)).toBe(false);
  });

  it('whether or not each closes its contours with a line of its own', () => {
    const open: GlyphPath = [OP_MOVE, 0.1, 0, OP_LINE, 0.9, 0, OP_LINE, 0.9, 0.7, OP_MOVE, 0.2, 0.2, OP_LINE, 0.3, 0.2, OP_LINE, 0.3, 0.3];
    const closed: GlyphPath = [OP_MOVE, 100, 0, OP_LINE, 900, 0, OP_LINE, 900, 700, OP_LINE, 100, 0, OP_MOVE, 200, 200, OP_LINE, 300, 200, OP_LINE, 300, 300, OP_LINE, 200, 200];
    expect(samePath(open, 0, closed, THOUSANDTHS, 1e-9)).toBe(true);
    // The other way round: pdf.js's closed with lines, the reader's left open.
    const closedDrawn: GlyphPath = [OP_MOVE, 0.1, 0, OP_LINE, 0.9, 0, OP_LINE, 0.9, 0.7, OP_LINE, 0.1, 0];
    expect(samePath(closedDrawn, 0, [OP_MOVE, 100, 0, OP_LINE, 900, 0, OP_LINE, 900, 700], THOUSANDTHS, 1e-9)).toBe(true);
    // A line to anywhere else is a segment the other lacks.
    expect(samePath(open, 0, [...closed.slice(0, 9), OP_LINE, 100, 50, ...closed.slice(12)], THOUSANDTHS, 1e-9)).toBe(false);
  });
});

describe('two outlines of the same segments are told without measuring', () => {
  it('within the tolerance, point for point', () => {
    const a = outlineEdges(rect(0, 0, 8, 7), UNIT);
    expect(sameEdges(a, outlineEdges(rect(0, 0, 8, 7), UNIT), 0)).toBe(true);
    expect(sameEdges(a, outlineEdges(rect(0, 0, 8.001, 7), UNIT), 0.002)).toBe(true);
    expect(sameEdges(a, outlineEdges(rect(0, 0, 8.01, 7), UNIT), 0.002)).toBe(false);
    expect(sameEdges(a, outlineEdges([...rect(0, 0, 8, 7), ...rect(2, 2, 6, 5, true)], UNIT), 0.002)).toBe(false);
    expect(sameEdges(a, outlineEdges(rect(0, 0, Number.NaN, 7), UNIT), 0.002)).toBe(false);
  });
});
