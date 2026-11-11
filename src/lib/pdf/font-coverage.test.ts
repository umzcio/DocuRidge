/**
 * The comparison of what two outlines fill (font-coverage.ts).
 */
import { describe, expect, it } from 'vitest';
import { coverageDifference, outlineEdges, outlineLength } from './font-coverage';
import { OP_CUBIC, OP_LINE, OP_MOVE, OP_QUAD, type GlyphPath, type Matrix } from './font-outline';

const UNIT: Matrix = [1, 0, 0, 1, 0, 0];
/** A rectangle, counter-clockwise, or clockwise when `hole`. */
const rect = (x0: number, y0: number, x1: number, y1: number, hole = false): GlyphPath => (hole
  ? [OP_MOVE, x0, y0, OP_LINE, x0, y1, OP_LINE, x1, y1, OP_LINE, x1, y0]
  : [OP_MOVE, x0, y0, OP_LINE, x1, y0, OP_LINE, x1, y1, OP_LINE, x0, y1]);
const difference = (p: GlyphPath, q: GlyphPath) => coverageDifference(outlineEdges(p, UNIT), outlineEdges(q, UNIT));

describe('outlines are cut into closed, straight edges', () => {
  it('closes each contour and drops edges of no length', () => {
    expect(outlineEdges([...rect(0, 0, 2, 1), OP_LINE, 0, 1], UNIT)).toEqual([0, 0, 2, 0, 2, 0, 2, 1, 2, 1, 0, 1, 0, 1, 0, 0]);
    expect(outlineLength(outlineEdges(rect(0, 0, 2, 1), UNIT))).toBe(6);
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
    expect(difference(ring, rect(0, 0, 8, 7))).toBeCloseTo(12, 0);
  });

  it('counts a contour drawn twice the same way once, as a nonzero fill does', () => {
    expect(difference([...rect(0, 0, 8, 7), ...rect(2, 2, 6, 5)], rect(0, 0, 8, 7))).toBe(0);
  });

  it('is the whole of an outline against an empty one, and the strips of one moved', () => {
    expect(difference(rect(0, 0, 8, 7), [])).toBeCloseTo(56, 6);
    expect(difference(rect(0, 0, 8, 7), rect(1, 0, 9, 7))).toBeCloseTo(14, 6);
  });
});
