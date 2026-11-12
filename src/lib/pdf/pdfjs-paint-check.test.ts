/**
 * The rules pdfjs-paint-check.ts gives the operator-list walk: a dash
 * pattern and a tiling pattern's cell, by the size they come to on the
 * page. What each viewer draws for these was measured with pdf.js 4.10.38
 * in Chromium and with PDFium (pypdfium2); the upload-level tests are in
 * canonical-graphics.test.ts.
 */
import { describe, expect, it } from 'vitest';
import {
  TextPlace, boxThrough, boxesShared, dashFault, dashedTextFault, farPathFault, floatStep, matrixScales, rectangleApart, softMaskMisses,
  strokeEscapesMask, tilingCellFault, type Box,
} from './pdfjs-paint-check';
import type { Matrix } from './font-outline';

const UNIT: Matrix = [1, 0, 0, 1, 0, 0];
const scaled = (x: number, y = x): Matrix => [x, 0, 0, y, 0, 0];

describe('matrixScales', () => {
  it('gives the least and the most a matrix stretches a length', () => {
    expect(matrixScales(UNIT)).toEqual([1, 1]);
    expect(matrixScales(scaled(3, 0.5))).toEqual([0.5, 3]);
    const [least, most] = matrixScales([0, 2, -2, 0, 7, 9]);
    expect(least).toBeCloseTo(2);
    expect(most).toBeCloseTo(2);
    expect(matrixScales([1, 2, 2, 4, 0, 0])[0]).toBeCloseTo(0);
    expect(matrixScales([NaN, 0, 0, 1, 0, 0]).every(Number.isNaN)).toBe(true);
  });
});

describe('dashFault', () => {
  it.each<[string, unknown[], Matrix, number, number, boolean]>([
    ['no dashes', [], UNIT, 0, 1, true],
    ['zeros, a solid line to both', [0, 0], UNIT, 0, 1, true],
    ['3 and 2', [3, 2], UNIT, 0, 1, true],
    ['a pattern half a point long', [0.25, 0.25], UNIT, 0, 1, true],
    // Shorter than half a point, down to three tenths: only with dashes that are a quarter of it or more.
    ['one of four tenths, half of it dashes, as matplotlib writes a fine grid', [0.2, 0.2], UNIT, 0, 0.2, true],
    ['TikZ\'s `densely dotted` drawn at three tenths of its size', [0.3985, 0.99628], scaled(0.29764), 0, 0.4, true],
    ['an SVG chart\'s `2 2` drawn at a ninth of its size', [2, 2], scaled(0.1125), 0, 1, true],
    ['one of three tenths', [0.15, 0.15], UNIT, 0, 1, true],
    ['one of four tenths whose dashes are a hundredth of it', [0.004, 0.396], UNIT, 0, 1, false],
    ['one of four tenths whose dashes are a fifth of it, on a line 4 wide', [0.08, 0.32], UNIT, 0, 4, false],
    ['one a little shorter than three tenths, on a line 4 wide', [0.14, 0.14], UNIT, 0, 4, false],
    // A line a point wide at most covers nothing, solid or dashed: wherever PDFium strokes it solid it
    // is one pixel wide, and pdf.js draws that pixel in a share of gray.
    ['one of four tenths whose dashes are a fifth of it, on a line a point wide', [0.08, 0.32], UNIT, 0, 1, true],
    ['one a little shorter than three tenths, on a line a point wide', [0.14, 0.14], UNIT, 0, 1, true],
    ['LibreOffice\'s dotted underline of 12-point type, two pages to a sheet', [0.6], scaled(0.376), 0, 0.6, true],
    ['a dashed chart line of LibreOffice Calc, two to a sheet', [0.25457, 0.25457], scaled(0.354), 0, 0.75, true],
    ['matplotlib\'s grid of `(0, (1, 1))` at a line width of 0.15', [0.15, 0.15], scaled(0.862), 0, 0.15, true],
    ['an SVG chart\'s `2 2` drawn at a twenty-fifth of its size', [2, 2], scaled(0.0398), 0, 1, true],
    ['TikZ\'s `dotted`, two to a sheet: dashes a tenth of the pattern', [0.09962, 0.99628], scaled(0.354), 0, 0.4, true],
    ['a browser\'s `border: 0.1px dotted`: dots of no length with round caps', [0, 0.2], scaled(0.75), 1, 0.1, true],
    ['the same pattern on a bar 200 wide', [0.6], scaled(0.376), 0, 200, false],
    ['a pattern of a tenth of a point on a thin line, half of it dashes: solid in PDFium at 75%, half gray in pdf.js', [0.05, 0.05], UNIT, 0, 0.5, true],
    ['one whose dashes are a quarter of a tenth of a point', [0.025, 0.075], UNIT, 0, 0.5, false],
    ['a pattern of a twenty-fifth of a point on a thin line, far finer than any tool writes', [0.02, 0.02], UNIT, 0, 0.5, false],
    ['a dashed SVG line whose dashes are a quarter of the pattern as its numbers round it', [0.07491, 0.22473], UNIT, 0, 0.749088, true],
    ['a hairline dotted border, four pages to a sheet', [0, 0.2], scaled(0.375), 1, 0.1, true],
    ['matplotlib\'s grid at a line width of a tenth, four to a sheet', [0.05, 0.05], scaled(0.646), 0, 0.1, true],
    ['a thin line whose dashes are a fiftieth of a pattern of three tenths, next to nothing in pdf.js', [0.006, 0.294], UNIT, 0, 0.5, false],
    ['a thin line whose dashes are a tenth of a pattern of two tenths', [0.02, 0.18], UNIT, 0, 0.5, false],
    ['a line just over a point wide', [0.14, 0.14], UNIT, 0, 1.1, false],
    ['a line a point wide in its own units, drawn at three times the size', [0.04, 0.04], scaled(3), 0, 1, false],
    // An array of an odd number of lengths repeats in twice their sum, but PDFium measures the sum as written.
    ['LibreOffice\'s dotted underline at 8 points, an array of one length', [0.4], UNIT, 0, 0.4, true],
    ['an array of one length of two tenths, which PDFium strokes solid as soon as one of two tenths and none', [0.2], UNIT, 0, 4, false],
    ['3 and 2 drawn a tenth of the size', [3, 2], scaled(0.1), 0, 1, true],
    ['3 and 2 drawn a hundredth of the size, on a line 300 wide', [3, 2], scaled(0.01), 0, 300, false],
    ['3 and 2 drawn a hundredth of the size, on a line 1 wide: a hairline, more than half of it dashes', [3, 2], scaled(0.01), 0, 1, true],
    ['3 and 2 shrunk one way only', [3, 2], scaled(1, 0.01), 0, 1, false],
    ['thousandths drawn a thousand times the size', [0.001, 0.001], scaled(1000), 0, 1, true],
    ['an odd number of lengths', [2, 1, 4], UNIT, 0, 1, true],
    ['a name', [{ name: 'x' }, 5000], UNIT, 0, 1, false],
    ['a negative length', [-3, 2], UNIT, 0, 1, false],
    ['a matrix that holds no number', [3, 2], [NaN, 0, 0, 1, 0, 0], 0, 1, false],
    ['a dash of no length before a gap of 5, butt caps', [0, 5], UNIT, 0, 1, true],
    ['a dash of no length before a gap of a fifth, butt caps', [0, 0.2], UNIT, 0, 1, false],
    ['a dash of no length among an odd number, butt caps', [0, 1, 3], UNIT, 0, 1, false],
    ['a gap of no length, which is no dash', [3, 0], UNIT, 0, 1, true],
    ['a dash of no length with round caps', [0, 4], UNIT, 1, 1, true],
    ['a dash of no length with square caps', [0, 4], UNIT, 2, 1, true],
    ['one with round caps, enlarged a thousand times under a hairline', [0, 0.3], scaled(1000), 1, 0.0001, false],
    ['one with round caps, enlarged a thousand times under a line as wide', [0, 3], scaled(1000), 1, 1, true],
    // An SVG's dotted line (`stroke-dasharray="0 0.8"`, round caps) shown seven and a half times larger.
    ['one with round caps under a line three times as wide as PDFium\'s tenth, enlarged', [0, 0.8], scaled(7.5), 1, 0.3, true],
    ['one with round caps under a line as wide as PDFium\'s tenth, enlarged', [0, 0.5], scaled(7.5), 1, 0.1, true],
    ['one with round caps under a line half as wide as PDFium\'s tenth, enlarged', [0, 0.5], scaled(7.5), 1, 0.05, false],
  ])('%s', (_name, dash, ctm, cap, width, accepted) => {
    expect(dashFault(dash, ctm, cap, width) === undefined).toBe(accepted);
  });
});

describe('dashedTextFault', () => {
  it.each<[string, number, Matrix, number, boolean]>([
    ['at 60 points', 60, UNIT, 1, true],
    ['at 16 and at 100, the sizes pdf.js asks the browser for as they are', 16, [1, 0, 0, 1, 50, 50], 1, true],
    ['at a negative size', -100, UNIT, 1, true],
    ['at 12 points', 12, UNIT, 1, false],
    ['at 150 points', 150, UNIT, 1, false],
    ['through a text matrix that enlarges', 60, scaled(2), 1, false],
    ['through one that shears', 60, [1, 0, 0.5, 1, 0, 0], 1, false],
    ['stretched by Tz', 60, UNIT, 1.5, false],
    ['at a size that is no number', NaN, UNIT, 1, false],
  ])('%s', (_name, size, textMatrix, stretch, accepted) => {
    expect(dashedTextFault(size, textMatrix, stretch) === undefined).toBe(accepted);
  });
});

describe('tilingCellFault', () => {
  it.each<[string, unknown[], unknown, unknown, Matrix, boolean]>([
    ['a cell of 200 stepped by 200', [0, 0, 200, 200], 200, 200, UNIT, true],
    ['a hatching cell larger than its step, as TikZ writes one', [-1, -1, 4, 4], 3, 3, UNIT, true],
    ['a cell of a point', [0, 0, 1, 1], 1, 1, UNIT, true],
    ['a cell the size of a poster', [0, 0, 5000, 8000], 5000, 8000, UNIT, true],
    ['a long thin cell', [0, 0, 1000000, 10], 1000000, 10, UNIT, true],
    ['a cell of 49 units enlarged 980 times in a form drawn at a tenth, as Ghostscript writes one', [-36.7, -11, 12.3, 61], 51, 74, [98, 0, 0, 1, 51, 293], true],
    ['a cell of 100000', [0, 0, 100000, 100000], 400, 400, UNIT, false],
    ['a cell of 200 drawn 300 times the size', [0, 0, 200, 200], 200, 200, scaled(300), false],
    ['an image a pixel across in a cell with a gap of two units, as cairo and Firefox place one', [0, 0, 1.33333588, 1.33331299], 3.3333359, 3.333313, scaled(0.75), true],
    ['steps of a thousandth', [0, 0, 200, 200], 0.001, 0.001, UNIT, false],
    ['a cell of 200 drawn a hundred-thousandth of the size', [0, 0, 200, 200], 200, 200, scaled(0.00001), false],
    ['a step of a thousandth one way only', [0, 0, 200, 200], 200, 0.001, UNIT, false],
    ['cells of 200 stepped by 400', [0, 0, 200, 200], 400, 400, UNIT, true],
    ['a negative step', [0, 0, 200, 200], -200, 200, UNIT, true],
    ['a box that is not numbers', [0, 0, 'x', 200], 200, 200, UNIT, false],
    ['a matrix that holds no number', [0, 0, 200, 200], 200, 200, [NaN, 0, 0, 1, 0, 0], false],
  ])('%s', (_name, bbox, xStep, yStep, matrix, accepted) => {
    expect(tilingCellFault(bbox, xStep, yStep, matrix) === undefined).toBe(accepted);
  });
});

describe('softMaskMisses', () => {
  const SQUARE: Box = [100, 100, 300, 300];
  it.each<[string, Box, Box, boolean]>([
    ['a mask box that holds what is painted', SQUARE, [0, 0, 600, 800], false],
    ['one that is what is painted', SQUARE, SQUARE, false],
    ['one over half of it', SQUARE, [0, 0, 200, 800], false],
    ['one that takes in a corner of it, 20 units a side', SQUARE, [280, 280, 400, 400], false],
    ['one beside it', SQUARE, [350, 100, 550, 300], true],
    ['one off the page', SQUARE, [1000, 1000, 1200, 1200], true],
    ['one of no size, at a corner of it', SQUARE, [100, 100, 100, 100], true],
    ['one that only touches it', SQUARE, [300, 100, 500, 300], true],
    // Boxes that share any ground meet at every zoom: pdf.js rounds both outwards to whole pixels.
    ['one that reaches a unit into it', SQUARE, [299, 100, 500, 300], false],
    ['one that reaches a hundredth of a unit into it, which the rounding of a sum could undo', SQUARE, [299.99, 100, 500, 300], true],
    ['a hairline painted inside the mask box', [150, 150, 150.5, 250], [100, 100, 300, 300], false],
    ['a hairline painted across its edge', [299.9, 150, 300.4, 250], [100, 100, 300, 300], false],
    ['a hairline painted against its edge from outside', [300, 150, 300.5, 250], [100, 100, 300, 300], true],
    // WeasyPrint's short box with an elliptical gradient: the mask's box covers a strip of the fill.
    ['a mask box over a strip a point and a half high of what is painted', [49.27, 739.3, 274.27, 752.8], [49.27, 751.18, 274.27, 752.8], false],
    // Firefox's fading rule fills its mask's box, and the two come out a float's last bit apart.
    ['a rule that is its mask box but for the last bit, placed two to a sheet', [332.57942, 563.86016, 509.30882, 564.23618], [332.57941999999997, 563.86016, 509.30881999999997, 564.23618], false],
    ['the same on a page turned half round', [71, 83, 541, 84], [71.00000000000011, 82.99999999999989, 541.0000000000001, 84], false],
    ['a box of next to no size, which paints nothing', [841.9199799999999, -1.47e-13, 841.91998, -7.7e-15], [41.92, 42, 799.92, 553], false],
    ['a line of no height, of which pdf.js masks nothing either way', [100, 200, 300, 200], [1000, 1000, 1200, 1200], false],
  ])('%s', (_name, painted, mask, misses) => {
    expect(softMaskMisses(painted, mask)).toBe(misses);
  });

  it('reads boxes through a matrix, and what two share', () => {
    expect(boxThrough([0, 0, 10, 20], [2, 0, 0, -1, 5, 100])).toEqual([5, 80, 25, 100]);
    expect(boxThrough([0, 0, 10, 10], [0, 1, -1, 0, 0, 0])).toEqual([-10, 0, 0, 10]);
    expect(boxesShared([0, 0, 10, 10], [5, 5, 20, 20])).toEqual([5, 5, 10, 10]);
    expect(boxesShared([0, 0, 10, 10], [10, 0, 20, 10])).toEqual([10, 0, 10, 10]);
    expect(boxesShared([0, 0, 10, 10], [11, 0, 20, 10])).toBeUndefined();
  });
});

describe('strokeEscapesMask', () => {
  it.each<[string, Box | undefined, number, boolean]>([
    ['a square outlined with a wide line', [100, 100, 300, 300], 40, true],
    ['one outlined with a line of a point', [100, 100, 300, 300], 1, true],
    ['one outlined with a line a tenth of a point wide', [100, 100, 300, 300], 0.1, false],
    ['a level line, whose box has no height', [100, 200, 300, 200], 0.1, true],
    ['an upright one', [200, 100, 200, 300], 0, true],
    ['a path outside the clip, of which nothing is painted', undefined, 40, false],
    ['a width that is no number', [100, 100, 300, 300], NaN, true],
  ])('%s', (_name, box, width, escapes) => {
    expect(strokeEscapesMask(box, width)).toBe(escapes);
  });
});

describe('floatStep', () => {
  it('gives the step between neighbouring 32-bit floats', () => {
    expect(floatStep(1)).toBe(2 ** -23);
    expect(floatStep(1000)).toBe(2 ** -14);
    expect(floatStep(4_000_000)).toBe(0.25);
    expect(floatStep(-16_777_216)).toBe(2);
    expect(floatStep(100_000_000)).toBe(8);
    expect(floatStep(0)).toBe(0);
    expect(floatStep(NaN)).toBe(0);
    expect(floatStep(Infinity)).toBe(Infinity);
  });
});

describe('farPathFault', () => {
  const reach = (points: number, rectangles = 0) => ({ points, rectangles });
  // Each row was drawn in both: a line from (T+100, T+600) to (T+300, T+600) under `1 0 0 1 -T -T cm`.
  it.each<[string, number, number, Matrix, boolean]>([
    ['a line on the page', 700, 1, UNIT, true],
    ['a line 3 wide a million out, where a float steps by a sixteenth', 1_000_700, 3, UNIT, true],
    ['one 16 wide at 2^24, eight steps of 2', 2 ** 24 + 600, 16, UNIT, true],
    ['one 64 wide at 2^26, eight steps of 8', 2 ** 26 + 600, 64, UNIT, true],
    // pdf.js drew these thinner, wider, or not at all.
    ['one 2 wide at four million, four steps: a third thinner on the signing page', 2 ** 22 + 600, 2, UNIT, false],
    ['a strike-through 3 wide at fifty million, which pdf.js does not draw', 50_000_700, 3, UNIT, false],
    ['one 3 wide at sixteen million, thinner in pdf.js', 16_000_700, 3, UNIT, false],
    ['a cover 32 wide at 2^26', 2 ** 26 + 600, 32, UNIT, false],
    // What a step comes to on the page decides: a plan in map units, drawn small or large.
    ['a line 0.3 wide at 530120, a step of a sixteenth, drawn at 3.75 to the unit', 530_200, 0.3, scaled(3.75), true],
    ['a line 0.5 wide at 4581090, a step of a half, drawn at 3.75 to the unit', 4_581_090, 0.5, scaled(3.75), false],
    ['the same plan drawn at a fifth of a point to the unit', 4_581_090, 0.5, scaled(0.225), true],
    // A line of no width is one pixel in both, far further out.
    ['a line of no width at 2^26', 2 ** 26 + 600, 0, UNIT, true],
    ['a line of no width at 2^28, which pdf.js does not draw', 2 ** 28 + 600, 0, UNIT, false],
  ])('%s', (_name, points, width, ctm, alike) => {
    expect(farPathFault(reach(points), true, width, ctm) === undefined).toBe(alike);
    // Filled, the same points are rounded alike by both.
    expect(farPathFault(reach(points), false, width, ctm)).toBeUndefined();
  });

  it('holds a rectangle to where the two put its far corner', () => {
    // `T+100 T+100 200 200 re` at 2^26: pdf.js rounds T+300, PDFium adds 200 to T+100 rounded.
    const T = 2 ** 26;
    expect(rectangleApart(T + 100, T + 100, 200, 200)).toBe(8);
    expect(rectangleApart(2 ** 24 + 100, 2 ** 24 + 100, 200, 200)).toBe(0);
    expect(rectangleApart(100, 100, 200, 200)).toBe(0);
    expect(rectangleApart(NaN, 0, 1, 1)).toBe(0);
    expect(farPathFault(reach(T + 300, 8), false, 1, UNIT)).toEqual(expect.any(String));
    expect(farPathFault(reach(T + 300, 8), false, 1, scaled(0.01))).toBeUndefined();
    expect(farPathFault(reach(T + 300, 0), false, 1, UNIT)).toBeUndefined();
  });
});

describe('TextPlace', () => {
  /** How far apart the two reckonings put the first glyph shown after `moves`, in text space. */
  const apart = (moves: Array<[number, number]>, matrix: Matrix = UNIT) => {
    let place = TextPlace.at(matrix);
    for (const [tx, ty] of moves) place = place.moved(tx, ty);
    return place.shown([40], [true], 1, 0, false).apart;
  };

  it('places ordinary text alike', () => {
    expect(apart([[110, 180]])).toBe(0);
    expect(apart([[72.3, 700.1], [0, -14.4], [0, -14.4], [12.5, -14.4]])).toBeLessThan(1e-3);
    expect(apart(Array.from({ length: 2000 }, (): [number, number] => [0.1, -0.1]))).toBeLessThan(1e-2);
  });

  it('places text moved once, however far, where both round it', () => {
    expect(apart([[100_000_110, 180]])).toBe(0);
    expect(apart([[0, 0]], [1, 0, 0, 1, 100_000_110.5, 180])).toBe(0);
    expect(apart([[2 ** 28 + 110, 2 ** 28 + 180]])).toBe(0);
  });

  it('finds text that PDFium\'s sums of floats put elsewhere', () => {
    // 4294967167 is 4294967040 as a float: 127 units to the right in pdf.js, nowhere in PDFium.
    expect(apart([[4294967167, 0], [-4294967040, 180]])).toBe(127);
    expect(apart([[1000000110, 0], [-1000000000, 180]])).toBe(18);
    // No operand is rounded, and still a float adds none of the steps of 1.
    expect(apart([[16777216, 180], ...Array.from({ length: 110 }, (): [number, number] => [1, 0]), [-16777216, 0]])).toBe(110);
  });

  it('follows the numbers of a TJ array and the glyphs between them', () => {
    const size = 40;
    const kern = (thousandths: number) => (-thousandths * size) / 1000;
    // [(I will ) -42949672960.0 (not) 42949672960.0 ( pay)]: the last word, after there and back.
    const { apart: gap } = TextPlace.at(UNIT).moved(60, 180).shown(
      [22, kern(-42949672960), 20, kern(42949672960), 22], [true, false, true, false, true], 1, 0, false,
    );
    expect(gap).toBeGreaterThan(20);
    const { apart: plain, place } = TextPlace.at(UNIT).moved(60, 180).shown([22, kern(-50), 20, kern(30), 22], [true, false, true, false, true], 1, 0, false);
    expect(plain).toBeLessThan(1e-4);
    // The place moves on by what was shown.
    expect(place.shown([10], [true], 1, 0, false).apart).toBeLessThan(1e-4);
  });

  it('measures through the text matrix, and takes a font written downwards', () => {
    expect(apart([[4294967167, 0], [-4294967040, 180]], [0.001, 0, 0, 0.001, 0, 0])).toBeCloseTo(0.127, 6);
    const down = TextPlace.at(UNIT).moved(100, 16777217).shown([1000, 1000], [true, true], 1, 0, true);
    expect(down.apart).toBeLessThanOrEqual(1);
  });
});
