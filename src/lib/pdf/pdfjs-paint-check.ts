/**
 * Dashes and tiling patterns that pdf.js (the signer's view) and PDFium
 * (Chrome, Edge) paint differently for the size they come to on the page:
 * rules pdfjs-font-check.ts applies while it follows each page's operator
 * lists, since it is the one check that knows the matrix content is drawn
 * through (every `cm`, each form's /Matrix, a pattern's own).
 *
 * The dictionary and operand rules hold a dash array to numbers
 * (content-lexer.ts, resource-check.ts) and a tiling pattern to numbers in
 * reach (geometry-check.ts). What they cannot see is the scale: `[30 30] 0
 * d` under `0.001 0 0 0.001 0 0 cm` is the dash `[0.03 0.03]`, and a cell
 * of 200 units in a form drawn under `300 0 0 300 0 0 cm` is a cell of
 * 60000. Each rule below was seen with pdf.js 4.10.38 in Chromium and with
 * PDFium (pypdfium2), at 100%.
 *
 * Dashes (`dashFault`, `dashedTextFault`):
 *
 *   - a pattern that repeats in less than MIN_DASH_PERIOD of a point.
 *     PDFium strokes a solid line once the dashes and gaps together come to
 *     less than a tenth of a pixel; pdf.js's canvas draws them, ever
 *     fainter, down to nothing. `[0.001 0.001] 0 d` over a clause is a
 *     solid bar in Chrome and a blank on the signing page. The floor is
 *     five times PDFium's, for a viewer zoomed out;
 *   - a dash of no length. PDFium draws it a tenth of a unit long, pdf.js
 *     not at all (with butt caps) or as a dot (with round or square ones).
 *     With butt caps `[0 0.2]` is a third of a solid line in Chrome and
 *     nothing to the signer, so the gap after such a dash must be long
 *     enough that PDFium's tenth is a twentieth of the line at most; with
 *     round or square caps, the way dotted lines are written, the tenth
 *     must be small beside the dot or under a quarter of a point;
 *   - text stroked under a dash pattern, unless pdf.js draws its glyphs at
 *     the scale the dashes are measured in: pdf.js strokes text on a canvas
 *     scaled by the text matrix and by the font size it could not ask the
 *     browser for (below 16 or above 100), and the dashes scale with it,
 *     where PDFium measures them in the units of the page.
 *
 * Tiling patterns (`tilingCellFault`), by the cell and the steps as the
 * page sees them, through the pattern's /Matrix and the matrix of the form
 * that sets it:
 *
 *   - a cell of more than MAX_TILING_CELL_AREA. PDFium paints no pattern
 *     whose cell is more pixels than a 32-bit integer counts (46341 squared
 *     at 100%), where pdf.js paints it; the bound leaves room for Chrome's
 *     closest zoom;
 *   - a step of less than MIN_TILING_STEP. A pattern stepped by a few
 *     ten-thousandths of a point is no pattern to PDFium, which leaves the
 *     fill bare where pdf.js paints it, and both spend minutes on steps
 *     not far above that.
 *
 * Not held: how PDFium draws cells of a few pixels. It draws a cell as one
 * pixel at the least and steps by whole pixels, so small cells with gaps
 * between them cover more in PDFium than in pdf.js (a white dot a tenth of
 * a point across, stepped by a point, is a solid cover in one and nothing
 * in the other). cairo, and so Firefox, writes every image it places as
 * one cell of such a pattern, down to a pixel across with a gap of two
 * units, so the sizes alone do not tell the two apart: what does is how
 * many cells a fill takes in, which this does not follow.
 *
 * Worker-side and pure: font-outline.ts's matrix type only.
 */

import type { Matrix } from './font-outline';

/** The least a dash pattern may repeat in, in points on the page. */
export const MIN_DASH_PERIOD = 0.5;
/** How long PDFium draws a dash of no length, in the units the dash is given in. */
const PDFIUM_ZERO_DASH = 0.1;
/** The most of a line PDFium's zero-length dashes may come to, where pdf.js draws none. */
const ZERO_DASH_SHARE = 0.05;
/** How long, in points, or what share of the line width, PDFium's zero-length dash may be beside the dot pdf.js draws. */
const ZERO_DASH_LENGTH = 0.25;
/** The font sizes pdf.js asks the browser for as they are; it scales the canvas for any other. */
const BROWSER_FONT_SIZES = [16, 100] as const;
/** The largest a tiling pattern's cell may be on the page, in square points: 8192 squared. */
export const MAX_TILING_CELL_AREA = 2 ** 26;
/** The least a tiling pattern may step by on the page, in points. */
export const MIN_TILING_STEP = 0.05;

/** The least and the most a matrix stretches a length: its singular values. No numbers for a matrix that holds none. */
export function matrixScales(m: Matrix): [number, number] {
  const [a, b, c, d] = m;
  const squares = a * a + b * b + c * c + d * d;
  const det = a * d - b * c;
  const spread = Math.sqrt(Math.max(0, squares * squares - 4 * det * det));
  return [Math.sqrt(Math.max(0, squares - spread) / 2), Math.sqrt((squares + spread) / 2)];
}

/**
 * What is wrong with stroking under the dash array `dash`, through the
 * matrix `ctm`, with the line cap `cap` and the line width `width`, or
 * undefined (see the module comment). An empty array, or one of zeros, is a
 * solid line to both.
 */
export function dashFault(dash: readonly unknown[], ctm: Matrix, cap: number, width: number): string | undefined {
  if (!dash.every((length): length is number => typeof length === 'number' && length >= 0)) {
    return 'a dash array that is not numbers of 0 or more';
  }
  const period = dash.reduce((sum, length) => sum + length, 0);
  if (period === 0) return undefined;
  const [least, most] = matrixScales(ctm);
  if (!(period * least >= MIN_DASH_PERIOD)) return 'a dash pattern that repeats in less than viewers draw alike';
  // The dashes are the entries at even places, and every entry of an array
  // of odd length, which is read twice over.
  const odd = dash.length % 2 === 1;
  const zeroDash = dash.some((length, i) => length === 0 && (odd || i % 2 === 0));
  if (!zeroDash) return undefined;
  if (cap === 0) {
    const gap = Math.min(...dash.filter((_length, i) => odd || i % 2 === 1));
    return PDFIUM_ZERO_DASH <= ZERO_DASH_SHARE * (PDFIUM_ZERO_DASH + gap) ? undefined : 'a dash of no length, which only PDFium draws';
  }
  const drawn = PDFIUM_ZERO_DASH * most;
  return drawn <= ZERO_DASH_LENGTH || drawn <= ZERO_DASH_LENGTH * Math.abs(width) * least
    ? undefined : 'a dash of no length, which PDFium draws longer than the dot pdf.js makes of it';
}

/**
 * What is wrong with stroking text under a dash pattern, shown at the font
 * size `size` through the text matrix `textMatrix` with the horizontal
 * scaling `stretch`, or undefined when pdf.js strokes it on a canvas it has
 * not scaled (see the module comment). Asked only where `dash` is one that
 * leaves gaps.
 */
export function dashedTextFault(size: number, textMatrix: Matrix, stretch: number): string | undefined {
  const [least, most] = matrixScales(textMatrix);
  const unscaled = Math.abs(least - 1) <= 1e-6 && Math.abs(most - 1) <= 1e-6 && stretch === 1
    && Math.abs(size) >= BROWSER_FONT_SIZES[0] && Math.abs(size) <= BROWSER_FONT_SIZES[1];
  return unscaled ? undefined : 'text stroked under a dash pattern, which pdf.js scales with the text';
}

/**
 * What is wrong with a tiling pattern of the box `bbox` and the steps
 * `xStep` and `yStep`, set through `matrix` (its own /Matrix, then that of
 * the form it is set in), or undefined (see the module comment).
 */
export function tilingCellFault(bbox: readonly unknown[], xStep: unknown, yStep: unknown, matrix: Matrix): string | undefined {
  const numbers = [...bbox, xStep, yStep];
  if (bbox.length !== 4 || !numbers.every((n): n is number => typeof n === 'number' && Number.isFinite(n))) {
    return 'a tiling pattern whose box and steps are not numbers';
  }
  const across = Math.hypot(matrix[0], matrix[1]);
  const up = Math.hypot(matrix[2], matrix[3]);
  const [width, height] = [Math.abs(numbers[2]! - numbers[0]!), Math.abs(numbers[3]! - numbers[1]!)];
  const cell = [width * across, height * up];
  const steps = [Math.abs(numbers[4]!) * across, Math.abs(numbers[5]!) * up];
  if (!(cell[0]! * cell[1]! <= MAX_TILING_CELL_AREA)) return 'a tiling pattern whose cell is larger on the page than PDFium paints';
  if (!steps.every((step) => step >= MIN_TILING_STEP)) return 'a tiling pattern whose steps are smaller on the page than viewers tile alike';
  return undefined;
}
