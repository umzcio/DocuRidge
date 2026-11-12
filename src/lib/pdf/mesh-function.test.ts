/**
 * The figures of a mesh shading with a function, and how far a function is
 * from a straight line over one (mesh-function.ts). What the viewers make
 * of such a mesh is in colour-check.test.ts, at upload.
 */
import { describe, expect, it } from 'vitest';
import { bendOver, meshFigureStretches, type MeshLayout } from './mesh-function';

const FREE: MeshLayout = { type: 4, bitsPerCoordinate: 16, bitsPerComponent: 8, bitsPerFlag: 8, verticesPerRow: 0 };
/** A vertex of a free-form mesh: its flag, four bytes of coordinates, its value. */
const vertex = (flag: number, value: number) => [flag, 0, 0, 0, 0, value];
const stretches = (data: number[], layout: MeshLayout) => {
  const found = meshFigureStretches(new Uint8Array(data), layout);
  return typeof found === 'string' ? found : [...found].map((packed) => [Math.floor(packed / 65536), packed % 65536]);
};

describe('meshFigureStretches', () => {
  it('reads a free-form mesh triangle by triangle, by the flag of each one\'s first vertex', () => {
    expect(stretches([...vertex(0, 10), ...vertex(0, 20), ...vertex(0, 30)], FREE)).toEqual([[10, 30]]);
    // Flags of a new triangle's second and third vertex are read by neither viewer.
    expect(stretches([...vertex(0, 10), ...vertex(2, 20), ...vertex(1, 30)], FREE)).toEqual([[10, 30]]);
    // Flag 1 keeps the last two vertices, flag 2 the first and the last.
    expect(stretches([...vertex(0, 10), ...vertex(0, 20), ...vertex(0, 30), ...vertex(1, 25)], FREE)).toEqual([[10, 30], [20, 30]]);
    expect(stretches([...vertex(0, 10), ...vertex(0, 20), ...vertex(0, 30), ...vertex(2, 5)], FREE)).toEqual([[10, 30], [5, 30]]);
    expect(stretches([...vertex(0, 10), ...vertex(0, 20), ...vertex(0, 30), ...vertex(2, 5), ...vertex(1, 40)], FREE)).toEqual([[10, 30], [5, 30], [5, 40]]);
  });

  it('gives each distinct stretch once', () => {
    const triangle = [...vertex(0, 0), ...vertex(0, 255), ...vertex(0, 0)];
    expect(stretches([...triangle, ...triangle, ...triangle], FREE)).toEqual([[0, 255]]);
  });

  it.each<[string, number[], RegExp]>([
    ['a flag of 3', [...vertex(0, 0), ...vertex(0, 0), ...vertex(0, 0), ...vertex(3, 0)], /flag that is not 0, 1 or 2/],
    ['a first triangle that shares vertices', [...vertex(1, 0)], /first triangle that is not a new one/],
    ['a triangle short of a vertex', [...vertex(0, 0), ...vertex(0, 0)], /fewer than three vertices/],
    ['a vertex cut short', [...vertex(0, 0), ...vertex(0, 0), ...vertex(0, 0), 0, 0, 0], /ends inside a vertex/],
  ])('refuses a free-form mesh with %s', (_name, data, message) => {
    expect(stretches(data, FREE)).toMatch(message);
  });

  it('reads a lattice cell by cell, a last row cut short aside', () => {
    const lattice: MeshLayout = { type: 5, bitsPerCoordinate: 8, bitsPerComponent: 8, bitsPerFlag: 0, verticesPerRow: 3 };
    const row = (...values: number[]) => values.flatMap((value) => [0, 0, value]);
    expect(stretches([...row(1, 2, 3), ...row(4, 5, 6)], lattice)).toEqual([[1, 5], [2, 6]]);
    expect(stretches([...row(1, 2, 3), ...row(4, 5, 6), ...row(7, 8, 9)], lattice)).toEqual([[1, 5], [2, 6], [4, 8], [5, 9]]);
    expect(stretches([...row(1, 2, 3), ...row(4, 5, 6), ...row(7, 8)], lattice)).toEqual([[1, 5], [2, 6]]);
    expect(stretches([...row(1, 2, 3)], lattice)).toEqual([]);
    expect(stretches([0, 0, 0, 0], { ...lattice, bitsPerCoordinate: 12, bitsPerComponent: 4 })).toMatch(/do not fill whole bytes/);
    expect(stretches([...row(1, 2, 3), 0], lattice)).toMatch(/ends inside a vertex/);
  });

  it('reads a patch mesh by the corners each patch keeps from the one before', () => {
    const coons: MeshLayout = { type: 6, bitsPerCoordinate: 8, bitsPerComponent: 8, bitsPerFlag: 8, verticesPerRow: 0 };
    const points = (count: number) => Array<number>(2 * count).fill(0);
    const fresh = [0, ...points(12), 10, 20, 30, 40];
    expect(stretches(fresh, coons)).toEqual([[10, 40]]);
    // pdf.js keeps the corners as [c0, c3, c1, c2]; a patch flagged 1 keeps the last two it read of the one before.
    expect(stretches([...fresh, 1, ...points(8), 50, 60], coons)).toEqual([[10, 40], [20, 60]]);
    expect(stretches([...fresh, 2, ...points(8), 50, 60], coons)).toEqual([[10, 40], [30, 60]]);
    expect(stretches([...fresh, 3, ...points(8), 5, 6], coons)).toEqual([[10, 40], [5, 40]]);
    expect(stretches([...fresh, 4, ...points(8), 5, 6], coons)).toMatch(/flag that is not 0 to 3/);
    expect(stretches([1, ...points(8), 5, 6], coons)).toMatch(/first patch that is not a new one/);
    expect(stretches(fresh.slice(0, -1), coons)).toMatch(/ends inside a vertex or a patch/);
    expect(stretches(fresh, { ...coons, bitsPerFlag: 4 })).toMatch(/do not fill whole bytes/);
    const tensor: MeshLayout = { ...coons, type: 7 };
    expect(stretches([0, ...points(16), 1, 2, 3, 4], tensor)).toEqual([[1, 4]]);
  });
});

describe('bendOver', () => {
  // White at 0 and at 1, black at a half.
  const tent = (x: number) => [Math.abs(2 * x - 1)];
  const KNOTS = [0, 0.5, 1];

  it('measures a function against the straight line between the ends of a stretch', () => {
    expect(bendOver(0, 1, KNOTS, tent)).toBe(1);
    expect(bendOver(0, 0.5, KNOTS, tent)).toBe(0);
    expect(bendOver(0.25, 0.75, KNOTS, tent)).toBe(0.5);
    expect(bendOver(0.4, 0.55, KNOTS, tent)).toBeCloseTo(0.2 - (0.1 / 0.15) * 0.1);
    expect(bendOver(0.3, 0.3, KNOTS, tent)).toBe(0);
  });

  it('measures it against its start where a straight line of results is no straight line of colours', () => {
    expect(bendOver(0, 0.5, KNOTS, tent, true)).toBe(1);
    expect(bendOver(0.25, 0.75, KNOTS, tent, true)).toBe(0.5);
    expect(bendOver(0.6, 0.6, KNOTS, tent, true)).toBe(0);
  });

  it('gives no bound for a function that cannot be followed', () => {
    expect(bendOver(0, 1, KNOTS, () => undefined)).toBe(Infinity);
    expect(bendOver(0, 1, KNOTS, (x) => (x === 0.5 ? undefined : [0]))).toBe(Infinity);
    expect(bendOver(0, 1, KNOTS, (x) => [x === 0.5 ? NaN : 0])).toBe(Infinity);
  });
});
