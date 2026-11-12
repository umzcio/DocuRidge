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
 *   - a pattern too fine for the size it is drawn at. PDFium strokes a
 *     solid line once the lengths of the array, summed as they are
 *     written, come to less than a tenth of a pixel; pdf.js's canvas draws
 *     the dashes, ever fainter, down to nothing. `[0.001 0.001] 0 d` over a
 *     clause is a solid bar in Chrome and a blank on the signing page. At
 *     100% that is a tenth of a point, and further out it is more: a
 *     pattern of MIN_DASH_PERIOD or more stays dashes down to a fifth of
 *     that size, and one of FINE_DASH_PERIOD or more down to a third,
 *     which is as far out as Chrome zooms (25%). Real tools write patterns
 *     between the two (LibreOffice's dotted underline of small type, a
 *     dotted grid of TikZ or matplotlib drawn small, an SVG chart shown at
 *     a ninth of its size), so those are taken where their dashes are
 *     FINE_DASH_SHARE of the pattern or more: a line the signer sees as a
 *     line, which a smaller view than Chrome has can only draw darker.
 *     Below a quarter the dashes may be next to nothing on the signing
 *     page (`[0.004 0.396]`), and the floor stays where it was. The sum is
 *     the array's as written, though an array of an odd number of lengths
 *     repeats in twice that: PDFium strokes `[0.05] 0 d` solid at 100%,
 *     where `[0.05 0.05] 0 d` is still dashes. All of that is about what
 *     a solid stroke covers that a faint one does not, and a line of
 *     THIN_DASHED_LINE or less covers nothing: wherever PDFium strokes
 *     its pattern solid, the line is a pixel wide at most, which one
 *     viewer draws in full and the other in the share of gray its dashes
 *     come to (measured on lines from a twentieth of a point to a point
 *     wide: pdf.js's ink is the dashes' share of PDFium's, to within a
 *     quarter, for patterns down to a five-hundredth of a point at 100%,
 *     and it stops drawing some of them a hundred times finer than the
 *     least taken here). So such a line is taken by what the signer is
 *     left with (THIN_DASH_TIERS): half of it dashes from a twentieth of
 *     a point, a quarter from an eighth, where PDFium still draws dashes
 *     at 100%, and a twentieth, as TikZ's `dotted` has them, from
 *     FINE_DASH_PERIOD, where PDFium draws them at every zoom Chrome has.
 *     With round or square caps a dash is as much longer as the line is
 *     wide. That is what LibreOffice's dotted underlines and dashed chart
 *     lines, matplotlib's grids and a browser's hairline borders come to
 *     once a page is printed two or four to a sheet;
 *   - a dash of no length. PDFium draws it a tenth of a unit long, pdf.js
 *     not at all (with butt caps) or as a dot (with round or square ones).
 *     With butt caps `[0 0.2]` is a third of a solid line in Chrome and
 *     nothing to the signer, so the gap after such a dash must be long
 *     enough that PDFium's tenth is a twentieth of the line at most; with
 *     round or square caps, the way dotted lines are written, the tenth
 *     must be no longer than the dot is wide (PDFium then draws each dot
 *     of the signer's line up to twice as long, a dotted line in both, as
 *     for the `stroke-dasharray="0 0.8"` of an SVG shown several times its
 *     size), or under a quarter of a point;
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
 * Soft masks (`softMaskMisses`). pdf.js draws a soft mask's /G on a
 * canvas the size of the group's box, and masks what is painted next by
 * drawing that canvas over the part of the page just painted. Where the
 * two do not meet, there is nothing to draw, and pdf.js 4.10 then masks
 * nothing at all: a mask whose /G box lies beside what it masks, off the
 * page, or has no size, leaves the content as it was on the signing page,
 * where PDFium and poppler mask it out (outside the box a mask lets
 * nothing through). A clause under a white cover that such a mask removes
 * in Chrome is covered for the signer; an outline it removes in Chrome is
 * there for the signer. pdf.js takes the part just painted from the box of
 * the path it filled or stroked within the clip in force, the clip alone
 * for `sh`, and the box of a transparency group it has just drawn; for
 * text and images it takes the whole page, which a mask's canvas always
 * meets. Both boxes are rounded outwards to whole pixels, so two that
 * share any ground meet at every zoom, and two that only touch meet or not
 * by how the pixels fall. So each of those boxes, painted while such a
 * mask is set, must reach into the mask's box, along each axis, by all of
 * its own extent or by SOFT_MASK_OVERLAP. Edges that are one edge but for
 * the rounding of two sums (BOX_ROUNDING) count as one: Firefox's fading
 * rule fills its mask's box exactly, and the two come out a float's last
 * bit apart once the page is turned or drawn smaller. The overlap is a
 * small one because a small one is enough: WeasyPrint writes a short box
 * with an elliptical gradient as a fill of which the mask's box covers a
 * strip a point and a half high, and pdf.js masks it as PDFium does. A
 * mask with a backdrop (/BC) is filled out past its box by pdf.js too,
 * and is not held to this. A path that is only stroked is held to more,
 * under either kind of mask (`strokeEscapesMask`).
 *
 * Numbers a float does not hold (`farPathFault`, `TextPlace`). PDFium
 * keeps every operand, and every sum it makes of them, in 32-bit floats,
 * which tell apart neighbours 2^-23 of their own size: a quarter of a
 * unit at four million, 8 units at a hundred million. pdf.js works in
 * doubles until it hands a number to the canvas, which is float-bound
 * too, so wherever both pass the same numbers through the same steps (a
 * `cm`, the points of a path, text set under a far `cm`) they round alike
 * and draw alike. They part in three places:
 *
 *   - a stroke. pdf.js's canvas works a line's outline out in the path's
 *     own units, in floats, so a line narrower than a few floats at its
 *     place comes out thinner, wider or not at all, where PDFium strokes
 *     it at its width: a 3-unit strike-through 50 million units out,
 *     brought back onto the page by a `cm`, was there in Chrome and not on
 *     the signing page. A line of the least width (`0 w`) is drawn alike
 *     far further out;
 *   - a rectangle. `x y w h re` gives a corner and a size; pdf.js adds
 *     them in doubles and rounds the sum, PDFium rounds each and adds,
 *     and the far edges can land a float apart;
 *   - text moved by steps. PDFium adds each `Td`, each `TJ` number and
 *     each glyph's advance to a float; pdf.js adds them in doubles and
 *     rounds what they come to once, at the canvas.
 *     `4294967167 0 Td -4294967040.0 180 Td` is 127 units to the right in
 *     pdf.js and nowhere in PDFium, and a hundred `1 0 Td` at sixteen
 *     million, none of which a float can add, the same. One far `Td` or
 *     `Tm` is rounded once by both.
 *
 * So a path's coordinates are held to their size in the units they are
 * given in (the float's step there, drawn on the page, must stay under
 * FAR_STROKE_STEP for a stroke unless the line is FAR_STROKE_WIDTHS of
 * them wide, and under FAR_HAIRLINE_STEP for a line of no width), a
 * rectangle's far corner is added up both ways and must come out within
 * FAR_RECTANGLE_STEP on the page, and text is placed twice, once in
 * doubles rounded at the end and once with every sum rounded to a float,
 * and refused where the two places are TEXT_STEP_SHIFT apart on the page. Chrome and
 * Firefox print an SVG plan in map coordinates with the plan's own
 * numbers, millions of units out under a `cm` that brings them back;
 * most stay inside these bounds (a float's step there is a small part of
 * a pixel), and one whose lines the two do draw differently, a plan 120
 * units across at four and a half million, does not.
 *
 * Worker-side and pure: font-outline.ts's matrix type only.
 */

import type { Matrix } from './font-outline';

/** What the lengths of a dash array, as written, must come to on the page, in points, for any dashes. */
export const MIN_DASH_PERIOD = 0.5;
/** What they must come to where the dashes are FINE_DASH_SHARE of them or more: PDFium's tenth of a pixel at 25%, Chrome's furthest zoom out. */
export const FINE_DASH_PERIOD = 0.3;
/** The least share of a pattern shorter than MIN_DASH_PERIOD that its dashes may be. */
const FINE_DASH_SHARE = 0.25;
/** The widest a line may be on the page, in points, to count as one that covers nothing whether it is stroked solid or in dashes. */
export const THIN_DASHED_LINE = 1;
/**
 * What the lengths of such a line's dash array must come to on the page,
 * in points, and the least share of them its dashes may then be: the
 * finer the pattern, and so the sooner PDFium strokes it solid, the more
 * of the line pdf.js must still draw.
 */
const THIN_DASH_TIERS: ReadonlyArray<readonly [period: number, share: number]> = [[FINE_DASH_PERIOD, 0.05], [0.12, FINE_DASH_SHARE], [0.05, 0.5]];
/** How far under a share a pattern written to it may fall by the rounding of its numbers (a quarter as `0.07491 0.22473`). */
const SHARE_ROUNDING = 1e-3;
/** How long PDFium draws a dash of no length, in the units the dash is given in. */
const PDFIUM_ZERO_DASH = 0.1;
/** The most of a line PDFium's zero-length dashes may come to, where pdf.js draws none. */
const ZERO_DASH_SHARE = 0.05;
/** How long, in points, PDFium's zero-length dash may be beside the dot pdf.js draws, whatever the line's width. */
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
  // What PDFium measures: the lengths as written, not the pattern an array
  // of odd length repeats in.
  const written = dash.reduce((sum, length) => sum + length, 0);
  if (written === 0) return undefined;
  const [least, most] = matrixScales(ctm);
  // The dashes are the entries at even places, and every entry of an array
  // of odd length, which is read twice over: half of what it repeats in.
  const odd = dash.length % 2 === 1;
  const share = odd ? 0.5 : dash.reduce((sum, length, i) => (i % 2 === 0 ? sum + length : sum), 0) / written;
  const fine = written * least >= FINE_DASH_PERIOD && share >= FINE_DASH_SHARE;
  // A line a point wide at most: by what its dashes come to with their caps.
  const thin = Math.abs(width) * most <= THIN_DASHED_LINE;
  const capped = cap === 0 || odd ? share : Math.min(1, share + (dash.length / 2) * Math.abs(width) / written);
  const fineThin = thin && THIN_DASH_TIERS.some(([period, drawn]) => written * least >= period && capped >= drawn - SHARE_ROUNDING);
  if (!(written * least >= MIN_DASH_PERIOD) && !fine && !fineThin) return 'a dash pattern that repeats in less than viewers draw alike';
  const zeroDash = dash.some((length, i) => length === 0 && (odd || i % 2 === 0));
  if (!zeroDash) return undefined;
  if (cap === 0) {
    const gap = Math.min(...dash.filter((_length, i) => odd || i % 2 === 1));
    return PDFIUM_ZERO_DASH <= ZERO_DASH_SHARE * (PDFIUM_ZERO_DASH + gap) ? undefined : 'a dash of no length, which only PDFium draws';
  }
  const drawn = PDFIUM_ZERO_DASH * most;
  return drawn <= ZERO_DASH_LENGTH || drawn <= Math.abs(width) * least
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

/** A box on the page: [minX, minY, maxX, maxY]. */
export type Box = readonly [number, number, number, number];

/** How far, in points, a painted box must reach into a soft mask's box along an axis on which it does not lie inside it. */
export const SOFT_MASK_OVERLAP = 0.05;
/** How far apart, in points, two edges may be that are one edge worked out by two sums; a box no larger paints nothing. */
const BOX_ROUNDING = 1e-6;

/** The box that holds `box` drawn through `matrix`. */
export function boxThrough(box: Box, matrix: Matrix): Box {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [x, y] of [[box[0], box[1]], [box[2], box[1]], [box[0], box[3]], [box[2], box[3]]] as const) {
    xs.push(matrix[0] * x + matrix[2] * y + matrix[4]);
    ys.push(matrix[1] * x + matrix[3] * y + matrix[5]);
  }
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** What two boxes share, or undefined when they share nothing (boxes that only touch share a box of no size). */
export function boxesShared(a: Box, b: Box): Box | undefined {
  const shared: Box = [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
  return shared[0] <= shared[2] && shared[1] <= shared[3] ? shared : undefined;
}

/**
 * Whether `painted`, the box pdf.js takes for what it has just painted,
 * may fail to meet the canvas of the soft mask in force, whose /G box is
 * `mask` on the page: true unless, along each axis, the two share all of
 * the painted box's extent or SOFT_MASK_OVERLAP of it, to within
 * BOX_ROUNDING (see the module comment). A box of no size paints nothing
 * pdf.js masks, and is passed over.
 */
export function softMaskMisses(painted: Box, mask: Box): boolean {
  if (!(painted[2] - painted[0] > BOX_ROUNDING && painted[3] - painted[1] > BOX_ROUNDING)) return false;
  for (const axis of [0, 1] as const) {
    const shared = Math.min(painted[axis + 2]!, mask[axis + 2]!) - Math.max(painted[axis]!, mask[axis]!);
    if (!(shared >= Math.min(painted[axis + 2]! - painted[axis]!, SOFT_MASK_OVERLAP) - BOX_ROUNDING)) return true;
  }
  return false;
}

/** The widest, in points, a line stroked under a soft mask may be: the half of it past the path's box is then a twentieth of a point. */
export const MASKED_STROKE_WIDTH = 0.1;

/**
 * Whether a path that is only stroked, under a soft mask, is painted where
 * pdf.js does not mask it. `box` is the path's own box within the clip
 * (undefined when the two share nothing), `width` the line's width on the
 * page.
 *
 * pdf.js 4.10 takes the path's box for what a stroke painted, not the box
 * of the stroke, and masks inside it alone: the half of the line's width
 * that lies outside stays as it was drawn. A square outlined with a line
 * 40 points wide, under a mask that lets nothing through, is gone in
 * PDFium and leaves its outer 20 points on the signing page. And a level
 * or upright line has a box of no height or width: pdf.js then masks none
 * of it, or, where the line falls on a whole pixel, drops it altogether,
 * whatever the mask lets through. So such a line must be next to no line
 * (MASKED_STROKE_WIDTH), and its path's box must have a size, of
 * SOFT_MASK_OVERLAP each way. A path that is filled and stroked is not
 * held to this: pdf.js takes the whole page for it.
 */
export function strokeEscapesMask(box: Box | undefined, width: number): boolean {
  // Wholly outside the clip: nothing of it is painted, and pdf.js takes the whole page for it.
  if (!box) return false;
  return !(width <= MASKED_STROKE_WIDTH) || !(box[2] - box[0] >= SOFT_MASK_OVERLAP && box[3] - box[1] >= SOFT_MASK_OVERLAP);
}

const f = Math.fround;

/** The step from `value` to the next number a 32-bit float holds; 0 for 0, and for what is no number. */
export function floatStep(value: number): number {
  const size = Math.abs(value);
  if (!(size > 0)) return 0;
  if (size === Infinity) return Infinity;
  return 2 ** (Math.max(Math.floor(Math.log2(size)), -126) - 23);
}

/** The most a float's step at a stroked path's coordinates may come to on the page, in points, unless the line is wide beside it. */
export const FAR_STROKE_STEP = 0.25;
/** How many float steps wide a line is drawn alike at any distance: at 8 the two were within a sixteenth of each other, at 4 a third apart. */
export const FAR_STROKE_WIDTHS = 8;
/** The same for a line of no width, which both draw one pixel wide: alike at 16 points, one of them gone at 32. */
export const FAR_HAIRLINE_STEP = 8;
/** How far apart on the page, in points, the two may put a rectangle's far corner. */
export const FAR_RECTANGLE_STEP = 0.25;

/**
 * How far a path reaches from the origin of its own units, over all its
 * numbers, and the furthest apart the two reckonings put the far corner
 * of one of its rectangles (`rectangleApart`).
 */
export interface PathReach {
  points: number;
  rectangles: number;
}

/** How far apart `x y w h re` puts the corner opposite (x, y): pdf.js's `x + w`, rounded to a float, from PDFium's sum of floats. */
export function rectangleApart(x: number, y: number, w: number, h: number): number {
  const gap = Math.max(Math.abs(f(x + w) - f(f(x) + f(w))), Math.abs(f(y + h) - f(f(y) + f(h))));
  // Numbers that are none draw nothing in either.
  return Number.isNaN(gap) ? 0 : gap;
}

/**
 * What is wrong with painting, or clipping to, a path that reaches
 * `reach` from the origin of its units, through `ctm`, or undefined (see
 * the module comment). `stroked` with a line of `width`.
 */
export function farPathFault(reach: PathReach, stroked: boolean, width: number, ctm: Matrix): string | undefined {
  const most = matrixScales(ctm)[1];
  // A matrix that holds no number is refused elsewhere, or draws nothing.
  if (!(most > 0)) return undefined;
  if (reach.rectangles * most > FAR_RECTANGLE_STEP) return 'a rectangle so far from the origin of its units that a float does not hold its size';
  if (!stroked) return undefined;
  const step = floatStep(reach.points);
  const line = Math.abs(width);
  const lost = line > 0 ? step * FAR_STROKE_WIDTHS > line && step * most > FAR_STROKE_STEP : step * most > FAR_HAIRLINE_STEP;
  return lost ? 'a path stroked so far from the origin of its units that a float does not hold the line\'s width' : undefined;
}

/** How far apart on the page, in points, text may be placed by doubles and by floats. */
export const TEXT_STEP_SHIFT = 0.25;

/**
 * Where text is, kept twice: as pdf.js keeps it, in doubles that the
 * canvas rounds when it is handed them, and as PDFium does, every operand
 * and every sum rounded to a float (see the module comment). A text object's matrix, the start of its line and the
 * place of the next glyph, in text space. Each change gives a new place:
 * a `q` keeps the one it had.
 */
export class TextPlace {
  private constructor(
    private readonly matrix: Matrix,
    /** The start of the line and the next glyph's place, in doubles: [lineX, lineY, x, y]. */
    private readonly exact: readonly [number, number, number, number],
    /** The same, each sum rounded to a float. */
    private readonly rounded: readonly [number, number, number, number],
  ) {}

  /** `BT`, and `Tm` with its matrix: the line and the place start again. */
  static at(matrix: Matrix): TextPlace {
    return new TextPlace(matrix, [0, 0, 0, 0], [0, 0, 0, 0]);
  }

  /** `Td`, and what `TD`, `T*`, `'` and `"` do of it: the next line starts (`tx`, `ty`) from this one's start. */
  moved(tx: number, ty: number): TextPlace {
    const [x, y] = [this.exact[0] + tx, this.exact[1] + ty];
    const [floatX, floatY] = [f(this.rounded[0] + f(tx)), f(this.rounded[1] + f(ty))];
    return new TextPlace(this.matrix, [x, y, x, y], [floatX, floatY, floatX, floatY]);
  }

  /**
   * Text is shown: `advances` holds, for each glyph and each number of a
   * `TJ` array in turn, how far it moves the place along the line, in
   * text space before the horizontal scaling `stretch`, and `glyphs`
   * which of them are glyphs. `upright` for a font written downwards,
   * whose glyphs move the place down instead. Gives the place after the
   * text, and the furthest apart, in the units the text matrix maps to,
   * that the two reckonings put a glyph of it (with the text rise `rise`).
   */
  shown(advances: readonly number[], glyphs: readonly boolean[], stretch: number, rise: number, upright: boolean): { place: TextPlace; apart: number } {
    let [along, floatAlong] = [0, 0];
    let apart = 0;
    const m = this.matrix;
    const [fa, fb, fc, fd] = [f(m[0]), f(m[1]), f(m[2]), f(m[3])];
    const [, , x, y] = this.exact;
    const [, , floatX, floatY] = this.rounded;
    const [fStretch, fRise] = [f(stretch), f(rise)];
    for (let i = 0; i < advances.length; i++) {
      if (glyphs[i]) {
        // The glyph's origin in text space, both ways: pdf.js hands the
        // canvas the place it added up and the glyph's offset from it.
        const [tx, ty] = upright ? [f(x), f(y + rise) - f(along)] : [f(x) + f(along * stretch), f(y + rise)];
        // PDFium keeps a glyph's offset apart from the place the text starts at, as the canvas does.
        const [ftx, fty] = upright ? [floatX, f(floatY + fRise) - floatAlong] : [floatX + f(floatAlong * fStretch), f(floatY + fRise)];
        // Through the text matrix, which both hold as floats.
        const dx = fa * (tx - ftx) + fc * (ty - fty);
        const dy = fb * (tx - ftx) + fd * (ty - fty);
        // A place that is no number in either reckoning is no place: neither draws there.
        const gap = Math.hypot(dx, dy);
        if (gap > apart) apart = gap;
      }
      along += advances[i]!;
      floatAlong = f(floatAlong + f(advances[i]!));
    }
    const place = upright
      ? new TextPlace(m, [this.exact[0], this.exact[1], x, y - along], [this.rounded[0], this.rounded[1], floatX, f(floatY - floatAlong)])
      : new TextPlace(m, [this.exact[0], this.exact[1], x + along * stretch, y], [this.rounded[0], this.rounded[1], f(floatX + f(floatAlong * fStretch)), floatY]);
    return { place, apart };
  }
}
