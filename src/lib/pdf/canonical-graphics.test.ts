/**
 * Patterns, forms, soft masks and operators that pdf.js (the signer's view)
 * and PDFium (Chrome, Edge) draw differently when malformed: each upload is
 * refused, a copy an earlier canonicalizer stored of it is refused at seal
 * time, and the well-formed shape beside it is accepted and drawn.
 *
 * Every attack below was rendered with pdf.js 4.10.38 and with PDFium
 * (pypdfium2), which showed two different pages. Only the pdf.js side can be
 * rendered here; the refusal is what is pinned.
 */
import { describe, expect, it } from 'vitest';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { canonicalizeUploadedPdf, type CanonicalizeResult } from './canonicalize';
import {
  PDFJS_TILING_PATTERN_DROPPED, PdfjsContentError, assertPdfjsDrawsAllContent, pdfjsEvaluatorWarnings,
} from './pdfjs-content-check';
import { SealedContentStructureError } from './page-tree';
import { pageInk } from './__fixtures__/raster';
import {
  BLACK_SQUARE, GRAPHICS_SQUARE_REGION, MASK_ALL, WHITE_SQUARE, axialShading, clipFont, exponential, formOf, helvetica, numberRef, objectRef,
  patternFill, scenePdf, shadingFill, softMaskState, streamOf, tilingOf, type3Font, type Scene,
} from './__fixtures__/graphics-pdf';
import { olderCopy, sealOne } from './__fixtures__/stored-copy';

const REFUSED = { ok: false, key: 'unreadable_pdf' };

function ok(result: CanonicalizeResult): Extract<CanonicalizeResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected a canonical file, got the refusal ${result.key}`);
  return result;
}

const upload = async (build: (doc: PDFDocument) => Scene) => canonicalizeUploadedPdf(await scenePdf(build));
const squareInk = (bytes: Uint8Array) => pageInk(bytes, GRAPHICS_SQUARE_REGION);

/**
 * Whether the seal refuses the stored copy `bytes`. With `contentChecked`,
 * as a copy of the current version is sealed: only the checks every seal
 * runs. Without, as a copy of an earlier version is.
 */
async function sealRefuses(bytes: Uint8Array, contentChecked = false): Promise<boolean> {
  const result = await sealOne(bytes, contentChecked).catch((err: unknown) => err);
  if (result instanceof Uint8Array) return false;
  if (result instanceof SealedContentStructureError) return true;
  throw result;
}

/** A coloured tiling pattern painting its cell white over the black square, or black over the white one. */
const whiteTile = (doc: PDFDocument, over: Record<string, unknown>) => patternFill(tilingOf(doc, '1 g 0 0 200 200 re f', over));
const blackTile = (doc: PDFDocument, over: Record<string, unknown>) => patternFill(tilingOf(doc, '0 g 0 0 200 200 re f', over), WHITE_SQUARE);

describe('a pattern\'s numbers pdf.js and PDFium read differently are refused (geometry-check.ts)', () => {
  it('refuses a tiling pattern whose /Matrix holds a name, the identity to pdf.js and a singular matrix to PDFium', async () => {
    // A white cell the size of the page over the black square: pdf.js
    // tiles it at the origin and hides the square, PDFium paints nothing.
    const attack = await scenePdf((doc) => patternFill(tilingOf(doc, '1 g 0 0 600 800 re f', {
      BBox: [0, 0, 600, 800], XStep: 600, YStep: 800, Matrix: ['x', 0, 0, 1, 0, 0],
    })));
    expect(await squareInk(attack)).toBe(0);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack), true)).toBe(true);

    const { bytes } = ok(await upload((doc) => whiteTile(doc, {})));
    expect(await squareInk(bytes)).toBe(0);
    expect(await sealRefuses(bytes, true)).toBe(false);
  });

  it.each<[string, (doc: PDFDocument) => Scene]>([
    ['a tiling pattern\'s /Matrix with a name for a number', (doc) => whiteTile(doc, { Matrix: ['x', 0, 0, 1, 100, 100] })],
    ['a tiling pattern\'s /Matrix of five numbers', (doc) => whiteTile(doc, { Matrix: [1, 0, 0, 1, 100] })],
    ['a tiling pattern\'s /Matrix with a number by reference', (doc) => whiteTile(doc, { Matrix: [numberRef(doc, 1), 0, 0, 1, 100, 100] })],
    ['a shading pattern\'s /Matrix with a name for a number', (doc) => patternFill(objectRef(doc, {
      Type: 'Pattern', PatternType: 2, Matrix: [1, 0, 0, 1, 0, 'x'], Shading: axialShading(),
    }))],
    ['a tiling pattern\'s /XStep that is a name, which makes pdf.js drop the pattern', (doc) => blackTile(doc, { XStep: 'a' })],
    ['a tiling pattern\'s /YStep of 0', (doc) => blackTile(doc, { YStep: 0 })],
    ['a tiling pattern\'s /BBox with a name for a number', (doc) => blackTile(doc, { BBox: [0, 0, 'x', 200] })],
    ['a tiling pattern\'s /BBox of no area', (doc) => blackTile(doc, { BBox: [0, 0, 0, 200] })],
    ['a tiling pattern\'s /BBox with its corners reversed, which PDFium tiles otherwise', (doc) => blackTile(doc, { BBox: [200, 200, 0, 0] })],
    ['a tiling pattern with no /TilingType', (doc) => blackTile(doc, { TilingType: undefined })],
  ])('refuses %s, at upload and at any seal', async (_name, build) => {
    const attack = await scenePdf(build);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack), true)).toBe(true);
  });

  it('refuses a tiling pattern whose /TilingType is a name, which pdf.js drops and PDFium paints', async () => {
    // A black cell over the white square: pdf.js keeps the white, PDFium tiles black.
    const attack = await scenePdf((doc) => blackTile(doc, { TilingType: 'a' }));
    expect(await squareInk(attack)).toBe(0);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);

    const { bytes } = ok(await upload((doc) => blackTile(doc, {})));
    expect(await squareInk(bytes)).toBeGreaterThan(0.99);
  });

  it('refuses the warning pdf.js gives when it drops a tiling pattern, whatever made it (pdfjs-content-check.ts)', async () => {
    const dropped = await scenePdf((doc) => blackTile(doc, { XStep: 'a' }));
    const doc = await PDFDocument.load(dropped);
    const warnings = await pdfjsEvaluatorWarnings(dropped, doc);
    expect(warnings.filter((warning) => PDFJS_TILING_PATTERN_DROPPED.test(warning))).toHaveLength(1);
    const err = await assertPdfjsDrawsAllContent(dropped, doc).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PdfjsContentError);
    expect((err as PdfjsContentError).kind).toBe('tiling_pattern_dropped');

    const drawn = await scenePdf((doc2) => blackTile(doc2, {}));
    await assertPdfjsDrawsAllContent(drawn, await PDFDocument.load(drawn));
  });

  /** A white axial shading, as a pattern with `matrix`, filled over the black square. */
  const whiteShadingPattern = (matrix: number[] | undefined) => (doc: PDFDocument): Scene => patternFill(objectRef(doc, {
    Type: 'Pattern', PatternType: 2, ...(matrix ? { Matrix: matrix } : {}), Shading: axialShading({ Function: exponential({ C0: [1] }) }),
  }));

  it.each<[string, number[]]>([
    ['of all zeros', [0, 0, 0, 0, 0, 0]],
    ['with one row of zeros', [1, 0, 0, 0, 0, 0]],
  ])('refuses a shading pattern whose /Matrix is six numbers %s, through which only PDFium paints', async (_name, matrix) => {
    // pdf.js's canvas cannot fill through a matrix with no inverse and
    // leaves the square black; PDFium paints the extended shading over it.
    const attack = await scenePdf(whiteShadingPattern(matrix));
    expect(await squareInk(attack)).toBe(1);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack), true)).toBe(true);

    const { bytes } = ok(await upload(whiteShadingPattern(undefined)));
    expect(await squareInk(bytes)).toBe(0);
  });

  it.each<[string, Record<string, unknown>]>([
    // pdf.js paints the cell (or, at a thousand million, never finishes the page); PDFium paints no pattern at all.
    ['a /BBox of 100000 and steps of 400', { BBox: [0, 0, 100000, 100000] }],
    ['a /BBox of a thousand million', { BBox: [0, 0, 1e9, 1e9] }],
    ['a cell enlarged 500 times by its /Matrix', { Matrix: [500, 0, 0, 500, 0, 0] }],
    // Both spend minutes on these.
    ['steps of a thousandth of a point', { XStep: 0.001, YStep: 0.001 }],
  ])('refuses a tiling pattern with %s, at upload and when a copy of an earlier version is sealed', async (_name, over) => {
    const attack = await scenePdf((doc) => whiteTile(doc, over));
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack))).toBe(true);
  });

  it('measures a tiling pattern\'s cell where it is set: through the matrix of the form that sets it', async () => {
    const inForm = (scale: number, tile: Record<string, unknown>) => scenePdf((doc) => ({
      content: `q ${scale} 0 0 ${scale} 0 0 cm /Fx Do Q`,
      resources: {
        XObject: {
          Fx: formOf(doc, `0 g 0 0 ${600 / scale} ${800 / scale} re f /Pattern cs /P1 scn 0 0 ${600 / scale} ${800 / scale} re f`, {
            BBox: [0, 0, 600 / scale, 800 / scale], Resources: { Pattern: { P1: tilingOf(doc, '1 g 0 0 2000 2000 re f', { Matrix: undefined, ...tile }) } },
          }),
        },
      },
    }));
    // A cell of 200 units drawn 300 times larger: 60000 points a side, which PDFium does not paint.
    expect(await canonicalizeUploadedPdf(await inForm(300, { XStep: 200, YStep: 200 }))).toEqual(REFUSED);
    // Ghostscript's way round: a cell enlarged ten times by its /Matrix, in a form drawn at a tenth.
    const { bytes } = ok(await canonicalizeUploadedPdf(await inForm(0.1, { BBox: [0, 0, 2000, 2000], XStep: 2000, YStep: 2000, Matrix: [10, 0, 0, 10, 0, 0] })));
    expect(await squareInk(bytes)).toBe(0);
  });

  it('accepts a tiling pattern whose cell is larger than the page', async () => {
    const { bytes } = ok(await upload((doc) => whiteTile(doc, { BBox: [0, 0, 4000, 4000] })));
    expect(await squareInk(bytes)).toBe(0);
  });

  it('accepts a shading pattern with six numbers for its /Matrix, and a tiling pattern with none', async () => {
    ok(await upload((doc) => patternFill(objectRef(doc, { Type: 'Pattern', PatternType: 2, Matrix: [1, 0, 0, 1, 0, 0], Shading: axialShading() }))));
    ok(await upload((doc) => whiteTile(doc, { Matrix: undefined })));
  });
});

/** The page's one form, painting the square, with `extra` in its dictionary. */
const squareForm = (extra: Record<string, unknown>) => (doc: PDFDocument): Scene =>
  ({ content: '/Fx Do', resources: { XObject: { Fx: formOf(doc, BLACK_SQUARE, extra) } } });

describe('a form\'s /BBox and /Matrix pdf.js and PDFium read differently are refused (geometry-check.ts)', () => {
  it.each<[string, Record<string, unknown>]>([
    ['a /BBox of five numbers', { BBox: [0, 0, 600, 800, 0] }],
    ['a /BBox with a name for a number', { BBox: [0, 0, 600, 'x'] }],
    ['a /BBox with a boolean for a number', { BBox: [0, 0, 600, true] }],
  ])('refuses a form with %s, which pdf.js draws unclipped and PDFium clips away', async (_name, extra) => {
    const attack = await scenePdf(squareForm(extra));
    expect(await squareInk(attack)).toBeGreaterThan(0.99);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack), true)).toBe(true);
  });

  it.each<[string, Record<string, unknown>]>([
    ['a /Matrix with a name for a number, the identity to pdf.js and a singular matrix to PDFium', { Matrix: [1, 0, 0, 'y', 0, 0] }],
    ['a /Matrix of five numbers', { Matrix: [1, 0, 0, 1, 0] }],
    ['a /BBox with a number by reference', { BBox: [0, 0, 600, 0] }],
  ])('refuses a form with %s', async (name, extra) => {
    const attack = await scenePdf((doc) => squareForm(name.includes('reference') ? { BBox: [0, 0, 600, numberRef(doc, 800)] } : extra)(doc));
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack), true)).toBe(true);
  });

  it('refuses a form with a /Group and no /BBox, which stops the signing page\'s render', async () => {
    // pdf.js's canvas throws "Bounding box is required." and draws nothing
    // of the page; PDFium draws the square.
    const attack = await scenePdf(squareForm({ BBox: undefined, Group: { S: 'Transparency' } }));
    await expect(squareInk(attack)).rejects.toThrow('Bounding box is required.');
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await canonicalizeUploadedPdf(await scenePdf(squareForm({ BBox: [0, 0, 600, 'x'], Group: { S: 'Transparency' } })))).toEqual(REFUSED);
  });

  it.each<[string, Record<string, unknown>]>([
    ['four numbers for /BBox', {}],
    ['no /BBox, as some producers write', { BBox: undefined }],
    ['a /BBox with its corners reversed, which both reorder', { BBox: [600, 800, 0, 0] }],
    ['a /BBox by reference', {}],
    ['a /Group and a /BBox', { Group: { S: 'Transparency' } }],
    ['six numbers for /Matrix', { Matrix: [1, 0, 0, 1, 0, 0] }],
  ])('accepts a form with %s, and draws it', async (name, extra) => {
    const original = await scenePdf((doc) => squareForm(name.includes('reference') ? { BBox: objectRef(doc, [0, 0, 600, 800]) } : extra)(doc));
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await squareInk(bytes)).toBeGreaterThan(0.99);
    expect(await sealRefuses(bytes, true)).toBe(false);
  });
});

describe('shading, function and Type3 font numbers pdf.js and PDFium read differently are refused (geometry-check.ts)', () => {
  // The strip left of the square, which only an extended shading inks.
  const STRIP = { x: 20, y: 500, width: 60, height: 200 };

  it('refuses a shading whose /BBox is not four numbers, which pdf.js does not clip to', async () => {
    const boxed = (box: unknown) => scenePdf(() => shadingFill(axialShading({ BBox: box, Function: exponential({ C1: [0] }) })));
    const attack = await boxed([100, 100, 300, 'x']);
    expect(await pageInk(attack, STRIP)).toBeGreaterThan(0.99);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack), true)).toBe(true);

    const { bytes } = ok(await canonicalizeUploadedPdf(await boxed([100, 100, 300, 300])));
    expect(await pageInk(bytes, STRIP)).toBe(0);
    expect(await squareInk(bytes)).toBeGreaterThan(0.99);
  });

  it.each<[string, Record<string, unknown>]>([
    ['whose /Coords holds a name, for which pdf.js paints a placeholder', { Coords: [100, 0, 300, 'x'] }],
    ['whose /Coords is five numbers', { Coords: [100, 0, 300, 0, 0] }],
    ['whose /Domain runs a Type 2 function past its own /Domain, where PDFium alone clamps', { Domain: [0, 2] }],
    ['whose function has a name in /C0, a NaN to pdf.js and 0 to PDFium', { Function: exponential({ C0: ['x'] }) }],
    ['whose function has two numbers in /C0 for one colour component', { Function: exponential({ C0: [0, 0] }) }],
    ['whose function has no /Domain, no function to PDFium', { Function: exponential({ Domain: undefined }) }],
    ['whose function has a /Domain of 0 to 0.2, which pdf.js does not clamp to', { Function: exponential({ Domain: [0, 0.2] }) }],
    ['whose function has a /Range of 0 to 0.2, which pdf.js does not clamp to', { Function: exponential({ Range: [0, 0.2] }) }],
    ['whose function has no /N', { Function: exponential({ N: undefined }) }],
  ])('refuses an axial shading %s', async (_name, over) => {
    const attack = await scenePdf(() => shadingFill(axialShading(over)));
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack), true)).toBe(true);
  });

  it('refuses a sampled function with fewer samples than its /Size says, which pdf.js reads as 0', async () => {
    const sampled = (size: number) => scenePdf((doc) => shadingFill(axialShading({
      Function: streamOf(doc, new Uint8Array([0, 255]), { FunctionType: 0, Domain: [0, 1], Range: [0, 1], Size: [size], BitsPerSample: 8 }),
    })));
    expect(await canonicalizeUploadedPdf(await sampled(3))).toEqual(REFUSED);
    const { bytes } = ok(await canonicalizeUploadedPdf(await sampled(2)));
    expect(await pageInk(bytes, STRIP)).toBeGreaterThan(0.99);
  });

  it('accepts an axial shading over a stitching function, as producers write gradients', async () => {
    const stitched = {
      FunctionType: 3, Domain: [0, 1], Bounds: [0.5], Encode: [0, 1, 0, 1],
      Functions: [exponential({ C1: [0] }), exponential({ C0: [1] })],
    };
    const { bytes } = ok(await upload(() => shadingFill(axialShading({ Function: stitched }))));
    // Black up to the middle of the square, white after it.
    expect(await pageInk(bytes, { x: 100, y: 500, width: 95, height: 200 })).toBeGreaterThan(0.99);
    expect(await pageInk(bytes, { x: 205, y: 500, width: 95, height: 200 })).toBe(0);
  });

  /** The square as a Type3 glyph, shown at 200 points. */
  const glyphSquare = (over: Record<string, unknown>) => (doc: PDFDocument): Scene => ({
    content: 'BT /F3 200 Tf 100 100 Td (a) Tj ET',
    resources: { Font: { F3: type3Font(doc, '1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f', { Widths: [1000], ...over }) } },
  });

  it('refuses a Type3 font whose /FontMatrix is not six numbers, thousandths to pdf.js alone', async () => {
    for (const matrix of [undefined, [0.001, 0, 0, 0.001, 0], ['x', 0, 0, 0.001, 0, 0]]) {
      const attack = await scenePdf(glyphSquare({ FontMatrix: matrix }));
      expect(await squareInk(attack)).toBeGreaterThan(0.99);
      expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
      expect(await sealRefuses(await olderCopy(attack), true)).toBe(true);
    }
    const { bytes } = ok(await upload(glyphSquare({})));
    expect(await squareInk(bytes)).toBeGreaterThan(0.99);
  });
});

describe('operands pdf.js and PDFium pair with operators differently are refused (content-lexer.ts)', () => {
  const page = (content: string, font = false) => scenePdf((doc) => ({ content, resources: font ? { Font: { F1: helvetica(doc) } } : {} }));

  it.each<[string, string, 'hidden' | 'drawn']>([
    // pdf.js reads `1 zz g` as `1 g` and hides the square; PDFium drops the 1 with `zz` and paints it black.
    ['a stray word between an operand and its operator', `0 g 1 zz g 100 100 200 200 re f`, 'hidden'],
    // pdf.js skips the bare `g`; PDFium runs it as `0 g`.
    ['an operator with no operand', `1 g g 100 100 200 200 re f`, 'hidden'],
    // pdf.js keeps the 1 of `1 0 g` and gives it to the bare `g`, with no warning; PDFium runs that `g` as `0 g`.
    ['a surplus operand a later operator takes', `1 0 g 0 0 1 1 re f g 100 100 200 200 re f`, 'hidden'],
    // pdf.js reads `1 0 0 1 0 0 cm`; PDFium reads `0 0 cm` as a singular matrix and draws nothing.
    ['a stray word inside a matrix', `1 0 0 1 zz 0 0 cm ${BLACK_SQUARE}`, 'drawn'],
    // pdf.js drops the null; PDFium counts it, and reads the colour as 0.
    ['a null after an operand', `0 g 1 null g 100 100 200 200 re f`, 'hidden'],
    // pdf.js reads the string as the number 1; PDFium reads 0.
    ['a string for a number', `0 g (1) g 100 100 200 200 re f`, 'hidden'],
  ])('refuses %s', async (_name, content, pdfjs) => {
    const attack = await page(content);
    expect(await squareInk(attack)).toBe(pdfjs === 'hidden' ? 0 : 1);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    // A copy an earlier canonicalizer stored of it is refused when it is sealed.
    expect(await sealRefuses(await olderCopy(attack))).toBe(true);
  });

  it('refuses a stray word between a font and its size, 150 points to pdf.js and none to PDFium', async () => {
    const attack = await page('0 g BT /F1 150 zz Tf 110 130 Td (H) Tj ET', true);
    expect(await squareInk(attack)).toBeGreaterThan(0.05);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
  });

  it.each([
    ['an operator short of operands that draws nothing in either', `${BLACK_SQUARE} 1 g 100 100 200 re f`],
    ['a surplus operand nothing takes', `1 0 g ${BLACK_SQUARE}`],
    ['a string where a name is due, which PDFium alone takes', `${BLACK_SQUARE} (GS0) gs`],
  ])('refuses %s, as no producer writes it', async (_name, content) => {
    expect(await canonicalizeUploadedPdf(await page(content))).toEqual(REFUSED);
  });

  it.each([
    // pdf.js shows `HI`; PDFium ends the array at the inner `[` and shows nothing of the line.
    ['a TJ array holding an array of numbers', '0 g BT /F1 150 Tf 110 130 Td [(H) [-5000] (I)] TJ ET'],
    ['a TJ array holding an empty array', '0 g BT /F1 150 Tf 110 130 Td [(HI) []] TJ ET'],
  ])('refuses %s, text only the signer would see', async (_name, content) => {
    const attack = await page(content, true);
    expect(await squareInk(attack)).toBeGreaterThan(0.05);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack))).toBe(true);
  });

  it('accepts a TJ array of strings and numbers', async () => {
    const { bytes } = ok(await canonicalizeUploadedPdf(await page('0 g BT /F1 150 Tf 110 130 Td [(H) -100 (I)] TJ ET', true)));
    expect(await squareInk(bytes)).toBeGreaterThan(0.05);
  });

  /** A line 200 wide across the square, dashed by `dash` (set by `d`, or by an ExtGState's /D). */
  const BAR = '0 G 200 w 100 200 m 300 200 l S';
  const dashedBar = (dash: string) => page(`${dash} 0 d ${BAR}`);

  it.each<[string, string, boolean]>([
    // The canvas ignores the whole list (a solid line); PDFium reads the name or string as 0 and strokes nothing.
    ['a name', '[/x 5000]', true],
    ['a string', '[(a) 5000]', true],
    // A browser's canvas ignores this list too, where PDFium strokes a row of dots (this canvas throws on it).
    ['a negative length', '[-3 2]', false],
    // PDFium ends the array at the inner `[`, never sets the dash, and strokes a solid line a browser's pdf.js leaves out.
    ['an array', '[[0] 5000]', false],
  ])('refuses a dash array holding %s', async (_name, dash, solidHere) => {
    const attack = await dashedBar(dash);
    if (solidHere) expect(await squareInk(attack)).toBe(1);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack))).toBe(true);
  });

  it('refuses the same in an ExtGState\'s /D, at upload and at any seal', async () => {
    const attack = await scenePdf(() => ({ content: `/GS1 gs ${BAR}`, resources: { ExtGState: { GS1: { Type: 'ExtGState', D: [['x', 5000], 0] } } } }));
    expect(await squareInk(attack)).toBe(1);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack), true)).toBe(true);
  });

  it('accepts a dash array of numbers, in content and in an ExtGState', async () => {
    const { bytes } = ok(await canonicalizeUploadedPdf(await dashedBar('[3 2]')));
    expect(await squareInk(bytes)).toBeCloseTo(0.6, 1);
    const stated = await scenePdf(() => ({ content: `/GS1 gs ${BAR}`, resources: { ExtGState: { GS1: { Type: 'ExtGState', D: [[3, 2], 0] } } } }));
    expect(await squareInk(ok(await canonicalizeUploadedPdf(stated)).bytes)).toBeCloseTo(0.6, 1);
  });

  it('accepts a word neither knows with no operand before it, which both skip', async () => {
    const { bytes } = ok(await canonicalizeUploadedPdf(await page(`0 g xyz 100 100 200 200 re f`)));
    expect(await squareInk(bytes)).toBe(1);
    expect(await sealRefuses(await olderCopy(await page(`0 g xyz 100 100 200 200 re f`)))).toBe(false);
  });
});

describe('a dash pattern the viewers draw differently for its size on the page is refused (pdfjs-paint-check.ts)', () => {
  const page = (content: string, resources: (doc: PDFDocument) => Record<string, unknown> = () => ({})) =>
    scenePdf((doc) => ({ content, resources: { Font: { F1: helvetica(doc) }, ...resources(doc) } }));
  /** A line 200 wide across the square. */
  const BAR = '200 w 100 200 m 300 200 l S';

  it.each<[string, string]>([
    // PDFium strokes a solid bar once dashes and gaps come to less than a tenth of a pixel; pdf.js draws next to nothing.
    ['dashes of a thousandth of a point', `0 G [0.001 0.001] 0 d ${BAR}`],
    ['dashes of three hundredths', `0 G [0.03 0.03] 0 d ${BAR}`],
    ['dashes of a hundredth in a pattern of four tenths, next to nothing for the signer and solid in a small view', `0 G [0.004 0.396] 0 d ${BAR}`],
    ['an array of one length of five hundredths, solid in Chrome at 100%', `0 G [0.05] 0 d ${BAR}`],
    ['dashes of no length with round caps under a hairline, enlarged', '0 G 7.5 0 0 7.5 0 0 cm 1 J 0.02 w [0 0.5] 0 d 14 27 m 40 27 l S'],
    ['dashes of 30 units under a `cm` that makes them three hundredths of a point', '0 G 0.001 0 0 0.001 0 0 cm [30 30] 0 d 200000 w 100000 200000 m 300000 200000 l S'],
    ['the same under a `cm` that shrinks one way only', '0 G 1 0 0 0.001 0 0 cm [30 30] 0 d 200 w 100 200000 m 300 200000 l S'],
    ['a strike-through of such dashes, solid in Chrome and faint dots to the signer', `0 g BT /F1 60 Tf 110 180 Td (TERMS) Tj ET 0 G [0.001 0.001] 0 d 8 w 100 200 m 300 200 l S`],
    ['a path that is filled and stroked', '0 G 1 g [0.01 0.01] 0 d 20 w 100 100 200 200 re B'],
    // PDFium draws a dash of no length a tenth of a unit long; pdf.js, with butt caps, not at all.
    ['dashes of no length with butt caps and short gaps', `0 G [0 0.2] 0 d ${BAR}`],
    ['the same in an array of one', `0 G [0] 0 d [0 0 0.3] 0 d ${BAR}`],
    ['dashes of no length with round caps, enlarged a thousand times', '0 G 1000 0 0 1000 0 0 cm 1 J [0 0.3] 0 d 0.0001 w 0.1 0.2 m 0.3 0.2 l S'],
  ])('refuses %s', async (_name, content) => {
    const attack = await page(content);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack))).toBe(true);
  });

  it('refuses such dashes set by an ExtGState, in a form drawn smaller, and in a pattern\'s cell', async () => {
    expect(await canonicalizeUploadedPdf(await page(`0 G /GS1 gs ${BAR}`, () => ({ ExtGState: { GS1: { Type: 'ExtGState', D: [[0.001, 0.001], 0] } } })))).toEqual(REFUSED);
    expect(await canonicalizeUploadedPdf(await page('/Fx Do', (doc) => ({
      XObject: { Fx: formOf(doc, '0 G [30 30] 0 d 200000 w 100000 200000 m 300000 200000 l S', { BBox: [0, 0, 600000, 800000], Matrix: [0.001, 0, 0, 0.001, 0, 0] }) },
    })))).toEqual(REFUSED);
    expect(await canonicalizeUploadedPdf(await scenePdf((doc) => patternFill(tilingOf(doc, '0 G [0.001 0.001] 0 d 200 w 0 100 m 200 100 l S')))))
      .toEqual(REFUSED);
  });

  it.each<[string, string, number | undefined]>([
    ['dashes of 3 and 2', `0 G [3 2] 0 d ${BAR}`, 0.6],
    ['a solid line, by an empty array', `0 G [] 0 d ${BAR}`, 1],
    ['a solid line, by zeros (which this canvas throws on)', `0 G [0 0] 0 d ${BAR}`, undefined],
    ['dashes of a thousandth of a unit under a `cm` that makes them a point', '0 G 1000 0 0 1000 0 0 cm [0.001 0.001] 0 d 0.2 w 0.1 0.2 m 0.3 0.2 l S', 0.5],
    ['a short dash and a long gap', `0 G [0.05 1] 0 d ${BAR}`, undefined],
    // What real tools write, drawn alike at 100% (PDFium strokes a solid line only below a tenth of a pixel).
    ['LibreOffice\'s dotted underline at 8 points', '0 G 0.4 w [ 0.4 ] 0 d 100 200 m 300 200 l S', undefined],
    ['matplotlib\'s fine dotted grid', `0 G [0.2 0.2] 0 d ${BAR}`, undefined],
    ['TikZ\'s `densely dotted` in a \\resizebox', `0 G 0.29764 0 0 0.29764 0 0 cm [0.3985 0.99628] 0 d 672 w 336 672 m 1008 672 l S`, undefined],
    ['an SVG\'s dotted line of round dots, enlarged', '0 G 7.5 0 0 7.5 0 0 cm 1 J 0.3 w [0 0.8] 0 d 14 27 m 40 27 l S', undefined],
    ['a dotted line: dashes of no length with round caps', '0 G 1 J [0 4] 0 d 2 w 100 200 m 300 200 l S', undefined],
    ['dashes of no length with butt caps and long gaps, of which PDFium draws a fiftieth', `0 G [0 5] 0 d ${BAR}`, undefined],
    ['such dashes set and never stroked with', `0 G [0.001 0.001] 0 d 0 g 100 100 200 200 re f`, 1],
    ['such dashes dropped by a `Q` before the stroke', `0 G q [0.001 0.001] 0 d Q ${BAR}`, 1],
  ])('accepts %s', async (_name, content, ink) => {
    const { bytes } = ok(await canonicalizeUploadedPdf(await page(content)));
    if (ink !== undefined) expect(await squareInk(bytes)).toBeCloseTo(ink, 1);
  });

  // pdf.js strokes text on a canvas scaled by the text matrix, and by the
  // font size when the browser is asked for another (below 16 or above
  // 100): its dashes are that much longer or shorter than PDFium's.
  it.each<[string, string]>([
    ['at 150 points', '0 G [5 5] 0 d 4 w BT /F1 150 Tf 1 Tr 110 130 Td (HI) Tj ET'],
    ['at 12 points', '0 G [2 2] 0 d 0.5 w BT /F1 12 Tf 1 Tr 110 130 Td (HI) Tj ET'],
    ['through a text matrix that enlarges it', '0 G [5 5] 0 d 4 w BT /F1 30 Tf 1 Tr 5 0 0 5 110 130 Tm (HI) Tj ET'],
    ['filled and stroked', '0 G [5 5] 0 d 4 w BT /F1 150 Tf 2 Tr 110 130 Td (HI) Tj ET'],
    ['with dashes too fine for any size', '0 G [0.001 0.001] 0 d 4 w BT /F1 60 Tf 1 Tr 110 130 Td (HI) Tj ET'],
  ])('refuses text stroked under a dash pattern %s', async (_name, content) => {
    const attack = await page(content);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack))).toBe(true);
  });

  it.each<[string, string]>([
    ['text stroked under dashes at a size pdf.js draws as it is', '0 G [5 5] 0 d 2 w BT /F1 60 Tf 1 Tr 110 130 Td (HI) Tj ET'],
    ['text stroked with a solid line at any size', '0 G 4 w BT /F1 150 Tf 1 Tr 110 130 Td (HI) Tj ET'],
    ['text that fills while a dash is set', '0 g [5 5] 0 d BT /F1 150 Tf 110 130 Td (HI) Tj ET'],
  ])('accepts %s', async (_name, content) => {
    expect(await squareInk(ok(await canonicalizeUploadedPdf(await page(content))).bytes)).toBeGreaterThan(0.01);
  });

  // The same fine patterns on a line a point wide at most, as real pages hold them once they are
  // printed two or four to a sheet: no such line covers anything, solid or dashed.
  it.each<[string, string]>([
    ['LibreOffice\'s dotted underline of 12-point type, two to a sheet', 'q 0.376 0 0 0.376 50 50 cm 0 G 0.6 w [0.6] 0 d 100 500 m 600 500 l S Q'],
    ['a dashed chart line of LibreOffice Calc, two to a sheet', 'q 0.354 0 0 0.354 50 50 cm 0 G 0.75 w [0.25457 0.25457] 0 d 100 500 m 600 500 l S Q'],
    ['matplotlib\'s finest grid', 'q 0.862 0 0 0.862 20 20 cm 0 G 0.15 w [0.15 0.15] 0 d 100 500 m 600 500 l S Q'],
    ['TikZ\'s `dotted`, two to a sheet', 'q 0.354 0 0 0.354 50 50 cm 0 G 0.4 w [0.09962 0.99628] 0 d 100 500 m 600 500 l S Q'],
    ['a hairline dotted border', 'q 0.75 0 0 0.75 0 0 cm 0 G 1 J 0.1 w [0 0.2] 0 d 100 500 m 600 500 l S Q'],
  ])('accepts %s', async (_name, content) => {
    ok(await canonicalizeUploadedPdf(await page(content)));
  });

  it('still refuses such a pattern on anything wider, and a finer one on any line', async () => {
    expect(await canonicalizeUploadedPdf(await page('q 0.376 0 0 0.376 50 50 cm 0 G 60 w [0.6] 0 d 100 500 m 600 500 l S Q'))).toEqual(REFUSED);
    expect(await canonicalizeUploadedPdf(await page('0 G 0.5 w [0.001 0.001] 0 d 100 200 m 300 200 l S'))).toEqual(REFUSED);
    expect(await canonicalizeUploadedPdf(await page('0 G 0.5 w [0.006 0.294] 0 d 100 200 m 300 200 l S'))).toEqual(REFUSED);
  });
});

describe('numbers PDFium loses to a 32-bit integer or a float are refused (content-lexer.ts, resource-check.ts, pdfjs-paint-check.ts)', () => {
  const page = (content: string, resources: (doc: PDFDocument) => Record<string, unknown> = () => ({})) =>
    scenePdf((doc) => ({ content, resources: { Font: { F1: helvetica(doc) }, ...resources(doc) } }));
  const CLAUSE = 'BT /F1 60 Tf 110 180 Td (PAY) Tj ET';
  const COVER = '1 g 100 100 200 200 re f';

  it.each<[string, string]>([
    // A whole number past 32 bits is 0 to PDFium.
    ['a white cover moved off the page by 2^32, which PDFium leaves over the clause', `${CLAUSE} q 1 0 0 1 4294967296 0 cm ${COVER} Q`],
    ['a cover moved there and back', `${CLAUSE} q 1 0 0 1 4294967296 0 cm 1 0 0 1 -4294967296.0 0 cm ${COVER} Q`],
    ['a rectangle 2^32 high', `${CLAUSE} 1 g 100 100 200 4294967296 re f`],
    ['a text rise of 2^32', 'BT /F1 60 Tf 110 180 Td 4294967296 Ts (PAY) Tj ET'],
    ['a word kerned off the line and back, shown only in PDFium', 'BT /F1 40 Tf 60 180 Td [(I will ) -42949672960 (not) 42949672960 ( pay)] TJ ET'],
    // A float holds neither sum.
    ['text moved by a number a float rounds, and back', 'BT /F1 60 Tf 4294967167 0 Td -4294967040.0 180 Td (PAY) Tj ET'],
    ['the same in numbers with a point', 'BT /F1 60 Tf 1000000110.0 0 Td -1000000000.0 180 Td (PAY) Tj ET'],
    ['text moved in steps a float cannot add', `BT /F1 60 Tf 16777216 180 Td ${'1 0 Td '.repeat(110)}-16777216 0 Td (PAY) Tj ET`],
    ['a word kerned there and back in numbers with a point', 'BT /F1 40 Tf 60 180 Td [(I will ) -42949672960.0 (not) 42949672960.0 ( pay)] TJ ET'],
    // The canvas strokes in the path's own units, in floats.
    ['a strike-through a hundred million units out, which pdf.js does not draw', `${CLAUSE} q 1 0 0 1 -100000000 -100000000 cm 3 w 100000100 100000200 m 100000300 100000200 l S Q`],
    ['one sixteen million out, thinner on the signing page', `${CLAUSE} q 1 0 0 1 -16000000 -16000000 cm 3 w 16000100 16000200 m 16000300 16000200 l S Q`],
    ['a rectangle whose far corner the two add up differently', `${CLAUSE} q 1 0 0 1 -67108864 -67108864 cm 1 g 67108964 67108964 200 200 re f Q`],
    ['a clip to such a rectangle', `q 1 0 0 1 -67108864 -67108864 cm 67108964 67108964 200 200 re W n 0 g 67108864 67108864 600 800 re f Q`],
  ])('refuses %s', async (_name, content) => {
    const attack = await page(content);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack))).toBe(true);
  });

  it('refuses a whole number past 32 bits in a form\'s /Matrix, a tiling pattern\'s steps and a font\'s /Widths, at every seal', async () => {
    const attacks = [
      await page(`${CLAUSE} /Fx Do`, (doc) => ({ XObject: { Fx: formOf(doc, COVER, { Matrix: [1, 0, 0, 1, 4294967296, 0] }) } })),
      await scenePdf((doc) => whiteTile(doc, { XStep: 4294967296, YStep: 4294967296 })),
      await scenePdf((doc) => ({ content: CLAUSE, resources: { Font: { F1: objectRef(doc, { Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', FirstChar: 80, LastChar: 80, Widths: [4294967296] }) } } })),
    ];
    for (const attack of attacks) {
      expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
      expect(await sealRefuses(await olderCopy(attack), true)).toBe(true);
    }
  });

  it.each<[string, string]>([
    ['the largest whole numbers PDFium reads', `${CLAUSE} q 1 0 0 1 4294967295 -2147483648 cm ${COVER} Q`],
    ['text moved once, far out, under a `cm` that brings it back: both round the place once', 'q 1 0 0 1 -100000000 0 cm BT /F1 60 Tf 100000110 180 Td (PAY) Tj ET Q'],
    ['text moved by numbers a float holds', 'BT /F1 60 Tf 16777326 0 Td -16777216 180 Td (PAY) Tj ET'],
    ['a line a million units out, where a float steps by a sixteenth', `q 1 0 0 1 -1000000 -1000000 cm 3 w 1000100 1000200 m 1000300 1000200 l S Q ${CLAUSE}`],
    ['a filled shape a hundred million units out, whose points both round alike', 'q 1 0 0 1 -100000000 -100000000 cm 0 g 100000100 100000100 m 100000300 100000100 l 100000300 100000300 l f Q'],
    ['a plan in map units drawn small: a half-unit step is a ninth of a point', 'q 0.225 0 0 0.225 -1030000 -96000 cm 0.5 w 4581090 431000 m 4581990 431600 l S Q'],
  ])('accepts %s', async (_name, content) => {
    ok(await canonicalizeUploadedPdf(await page(content)));
  });
});

describe('a tiling pattern cell that names the page\'s resources is refused (pattern-resources.ts)', () => {
  /** A white form the size of the page, and a black one. */
  const whiteForm = (doc: PDFDocument) => formOf(doc, '1 g 0 0 600 800 re f');
  const blackForm = (doc: PDFDocument) => formOf(doc, '0 g 0 0 600 800 re f');
  /** The square filled with a pattern whose cell runs `cell` against `own`, on a page with `pageResources`. */
  const cell = (content: string, own: unknown, pageResources: Record<string, unknown>, under = BLACK_SQUARE) => (doc: PDFDocument): Scene =>
    patternFill(tilingOf(doc, content, { Resources: own }), under, pageResources);

  it('refuses a cell that runs a form only the page lists, which pdf.js alone finds', async () => {
    // The cell runs `/W Do`, a white form: pdf.js finds /W in the page's
    // /XObject and hides the black square, PDFium finds none and shows it.
    for (const own of [{}, undefined]) {
      const attack = await scenePdf((doc) => cell('/W Do', own, { XObject: { W: whiteForm(doc) } })(doc));
      expect(await squareInk(attack)).toBe(0);
      expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
      expect(await sealRefuses(await olderCopy(attack), true)).toBe(true);
    }
    // With /W in the pattern's own /Resources both draw the white form.
    const { bytes } = ok(await upload((doc) => cell('/W Do', { XObject: { W: whiteForm(doc) } }, {})(doc)));
    expect(await squareInk(bytes)).toBe(0);
    expect(await sealRefuses(bytes, true)).toBe(false);
  });

  it('refuses the reverse: a cell that draws through the page\'s resources what PDFium leaves out', async () => {
    const attack = await scenePdf((doc) => cell('/B Do', {}, { XObject: { B: blackForm(doc) } }, '')(doc));
    expect(await squareInk(attack)).toBeGreaterThan(0.99);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
  });

  it('refuses a cell that sets an ExtGState only the page lists', async () => {
    // /GS0 makes the fill transparent: applied by pdf.js alone.
    const attack = await scenePdf(cell('/GS0 gs 0 g 0 0 200 200 re f', {}, { ExtGState: { GS0: { Type: 'ExtGState', ca: 0 } } }, ''));
    expect(await squareInk(attack)).toBe(0);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack), true)).toBe(true);
  });

  it('refuses a cell whose form, having no /Resources, finds the page\'s through the cell', async () => {
    const attack = await scenePdf((doc) => cell(
      '/F Do', { XObject: { F: formOf(doc, '/GS0 gs 0 g 0 0 200 200 re f', { Resources: undefined }) } },
      { ExtGState: { GS0: { Type: 'ExtGState', ca: 0 } } }, '',
    )(doc));
    expect(await squareInk(attack)).toBe(0);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
  });

  it('accepts a cell whose own /XObject lacks the name, which neither viewer finds', async () => {
    // pdf.js falls back to the page only for a category the pattern lacks whole.
    const original = await scenePdf((doc) => cell('/W Do', { XObject: { Z: formOf(doc, '') } }, { XObject: { W: whiteForm(doc) } })(doc));
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await squareInk(bytes)).toBeGreaterThan(0.99);
  });
});

describe('a soft mask whose /G has no /Resources may name none (resource-check.ts)', () => {
  /** The black square under a luminosity mask whose /G runs `group` against `own` (no /Resources at all when undefined). */
  const masked = (group: string, own: ((doc: PDFDocument) => Record<string, unknown>) | undefined, page: (doc: PDFDocument) => Record<string, unknown>) =>
    (doc: PDFDocument): Scene => ({
      content: `/GS0 gs ${BLACK_SQUARE}`,
      resources: { ...page(doc), ExtGState: { GS0: softMaskState(doc, group, own ? { Resources: own(doc) } : {}) } },
    });
  const whitePage = (doc: PDFDocument) => formOf(doc, '1 g 0 0 600 800 re f');
  /** A white pixel as an Image XObject. */
  const whitePixel = (doc: PDFDocument) => streamOf(doc, new Uint8Array([255]), {
    Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, ColorSpace: 'DeviceGray', BitsPerComponent: 8,
  });

  it.each<[string, (doc: PDFDocument) => Scene]>([
    // pdf.js finds /W among the resources of the content that set the mask
    // and shows the square; PDFium looks in the page's own, which in the
    // copy list only the form holding the page's content, and masks it out.
    ['a white form only the page lists', masked('/W Do', undefined, (doc) => ({ XObject: { W: whitePage(doc) } }))],
    ['a white image only the page lists', masked('q 600 0 0 800 0 0 cm /Im0 Do Q', undefined, (doc) => ({ XObject: { Im0: whitePixel(doc) } }))],
  ])('refuses a /G that runs %s, at upload and at any seal', async (_name, build) => {
    const attack = await scenePdf(build);
    expect(await squareInk(attack)).toBeGreaterThan(0.99);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack), true)).toBe(true);
  });

  it('refuses the reverse, a /G that hides in pdf.js what PDFium shows', async () => {
    // A white fill, then a black form only the page lists: all masked to pdf.js, nothing masked to PDFium.
    const attack = await scenePdf(masked(`${MASK_ALL} /B Do`, undefined, (doc) => ({ XObject: { B: formOf(doc, '0 g 0 0 600 800 re f') } })));
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
  });

  it('refuses a /G that sets an ExtGState of the page\'s', async () => {
    const attack = await scenePdf(masked(`/GS1 gs ${MASK_ALL}`, undefined, () => ({ ExtGState: { GS1: { Type: 'ExtGState', ca: 0 } } })));
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
  });

  it('accepts a /G that runs a form of its own /Resources, and one that names nothing', async () => {
    const own = ok(await upload(masked('/W Do', (doc) => ({ XObject: { W: whitePage(doc) } }), () => ({}))));
    expect(await squareInk(own.bytes)).toBeGreaterThan(0.99);
    expect(await sealRefuses(own.bytes, true)).toBe(false);
    const plain = ok(await upload(masked(MASK_ALL, undefined, () => ({}))));
    expect(await squareInk(plain.bytes)).toBeGreaterThan(0.99);
  });
});

describe('a soft mask whose /G box does not meet what it masks is refused (pdfjs-paint-check.ts)', () => {
  /** `content` under a luminosity mask that lets everything through inside the /G's /BBox `box`; `extra` adds to the /G or, as `mask`, to the mask. */
  const under = (box: number[], content: string, extra: Record<string, unknown> = {}, mask: Record<string, unknown> = {}) => (doc: PDFDocument): Scene => {
    const state = softMaskState(doc, MASK_ALL, { BBox: box, ...extra });
    return {
      content: `/GS0 gs ${content}`,
      resources: { Font: { F1: helvetica(doc) }, ExtGState: { GS0: { ...state, SMask: { ...(state.SMask as object), ...mask } } }, XObject: { Fx: formOf(doc, BLACK_SQUARE) } },
    };
  };

  it.each<[string, (doc: PDFDocument) => Scene]>([
    // pdf.js draws the /G on a canvas the size of its box and masks by
    // drawing that over what was painted: where the two do not meet it
    // masks nothing, and the square stays. PDFium and poppler mask it out.
    ['a /BBox of no size', under([0, 0, 0, 0], BLACK_SQUARE)],
    ['a /BBox a unit across at the origin', under([0, 0, 1, 1], BLACK_SQUARE)],
    ['a /BBox off the page', under([1000, 1000, 1200, 1200], BLACK_SQUARE)],
    ['a /BBox beside the square', under([350, 100, 550, 300], BLACK_SQUARE)],
    ['a /BBox off the page, on an /Alpha mask', under([1000, 1000, 1200, 1200], BLACK_SQUARE, {}, { S: 'Alpha' })],
    ['a /Matrix that folds the /G to a point', under([0, 0, 600, 800], BLACK_SQUARE, { Matrix: [0, 0, 0, 0, 0, 0] })],
    ['a /Matrix that shrinks the /G a thousand times', under([0, 0, 600, 800], BLACK_SQUARE, { Matrix: [0.001, 0, 0, 0.001, 0, 0] })],
    ['a form painted under the mask', under([1000, 1000, 1200, 1200], '/Fx Do')],
    ['the square painted with `sh` under a clip', (doc) => {
      const scene = under([1000, 1000, 1200, 1200], 'q 100 100 200 200 re W n /Sh0 sh Q')(doc);
      return { ...scene, resources: { ...scene.resources, Shading: { Sh0: axialShading({ Function: exponential({ C1: [0] }) }) } } };
    }],
    ['a stroked square', under([1000, 1000, 1200, 1200], '0 G 20 w 100 100 200 200 re S')],
    // pdf.js takes a curve's box from the curve, which its worker's note of the path's points leaves out.
    ['a shape made of curves alone', under([1000, 1000, 1200, 1200], '0 g 100 200 m 100 333 300 333 300 200 c 300 67 100 67 100 200 c f')],
    // On a turned page pdf.js puts each point of the path through the matrix: the square is where it is drawn, beside the mask's box.
    ['the square on a page turned a quarter, beside the box', under([100, 350, 300, 550], `0 1 -1 0 400 0 cm ${BLACK_SQUARE}`)],
    ['the square under a matrix that is a quarter turn but for the rounding of its cosine, beside the box',
      under([100, 350, 300, 550], `-0.00000000000000018369701987210296 1 -1 -0.00000000000000018369701987210296 400 0 cm ${BLACK_SQUARE}`)],
    ['the square under a matrix turned by an eighth, beside the box', under([450, 100, 550, 300], `0.7071 0.7071 -0.7071 0.7071 300 -100 cm ${BLACK_SQUARE}`)],
  ])('refuses a mask with %s, which masks nothing on the signing page', async (_name, build) => {
    const attack = await scenePdf(build);
    expect(await squareInk(attack)).toBeGreaterThan(0.1);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack))).toBe(true);
  });

  it('refuses a white cover such a mask removes in Chrome, over text the signer would not see', async () => {
    const attack = await scenePdf(under([1000, 1000, 1200, 1200], WHITE_SQUARE));
    expect(await canonicalizeUploadedPdf(await scenePdf((doc) => ({
      ...under([1000, 1000, 1200, 1200], WHITE_SQUARE)(doc), content: `0 g BT /F1 150 Tf 110 130 Td (HI) Tj ET /GS0 gs ${WHITE_SQUARE}`,
    })))).toEqual(REFUSED);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
  });

  it.each<[string, (doc: PDFDocument) => Scene, number]>([
    ['a /BBox the size of the page', under([0, 0, 600, 800], BLACK_SQUARE), 1],
    ['a /BBox that is the square', under([100, 100, 300, 300], BLACK_SQUARE), 1],
    ['a /BBox over half the square, which masks the other half in both', under([0, 0, 200, 800], BLACK_SQUARE), 0.5],
    // pdf.js takes the whole page for what text and images paint, which a mask's canvas always meets: masked out in both.
    ['text under a mask whose /BBox is off the page', under([1000, 1000, 1200, 1200], '0 g BT /F1 150 Tf 110 130 Td (HI) Tj ET'), 0],
    // pdf.js fills a mask with a backdrop out past its box: white, so nothing is masked, in both.
    ['a /BBox off the page on a mask with a white backdrop', under([1000, 1000, 1200, 1200], BLACK_SQUARE, {}, { BC: [1] }), 1],
    // Boxes that share any ground meet at every zoom, by however little: WeasyPrint's short box with an
    // elliptical gradient is a fill of which the mask's box covers a strip a point and a half high.
    ['a /BBox over a strip of the square a point and a half high', under([100, 298.38, 300, 300], BLACK_SQUARE), 0.01],
    // A page turned by /Rotate becomes a `cm` whose cosine is not quite 0: pdf.js still masks what lies in the box.
    ['the square under a matrix that is a quarter turn but for the rounding of its cosine, in the box',
      under([100, 100, 300, 300], `-0.00000000000000018369701987210296 1 -1 -0.00000000000000018369701987210296 400 0 cm ${BLACK_SQUARE}`), 1],
    ['a shape made of curves alone, in the box', under([100, 100, 300, 300], '0 g 100 200 m 100 333 300 333 300 200 c 300 67 100 67 100 200 c f'), 0.78],
    ['a mask taken off again before anything is painted', (doc) => {
      const scene = under([1000, 1000, 1200, 1200], '')(doc);
      return { ...scene, content: `q /GS0 gs Q ${BLACK_SQUARE}` };
    }, 1],
  ])('accepts a mask with %s', async (_name, build, ink) => {
    const { bytes } = ok(await upload(build));
    expect(await squareInk(bytes)).toBeCloseTo(ink, 1);
  });
});

describe('a path that is only stroked under a soft mask is refused (pdfjs-paint-check.ts)', () => {
  /** `content` under a luminosity mask over the whole page whose /G paints `group`: black lets nothing through, MASK_ALL everything. */
  const masked = (group: string, content: string) => (doc: PDFDocument): Scene =>
    ({ content: `/GS0 gs ${content}`, resources: { ExtGState: { GS0: softMaskState(doc, group) } } });
  const NOTHING = '0 g 0 0 600 800 re f';

  it.each<[string, (doc: PDFDocument) => Scene]>([
    // pdf.js masks what lies inside the path's own box: the outer half of the line stays. PDFium paints none of it.
    ['a square outlined with a line 40 points wide, under a mask that lets nothing through', masked(NOTHING, '0 G 40 w 120 120 160 160 re S')],
    // A level line's box has no height: pdf.js masks none of it, or drops it where it falls on a whole pixel.
    ['a level line under such a mask, as TikZ draws a line with a path fading', masked(NOTHING, '0 G 20 w 100 200 m 300 200 l S')],
    ['a level line under a mask that lets everything through, which pdf.js may drop', masked(MASK_ALL, '0 G 20 w 100 200 m 300 200 l S')],
    ['an upright hairline', masked(NOTHING, '0 G 0.1 w 200 100 m 200 300 l S')],
    ['a closed and stroked path', masked(NOTHING, '0 G 40 w 120 120 m 280 120 l 280 280 l s')],
    ['a line under a mask with a backdrop', (doc) => {
      const state = softMaskState(doc, NOTHING);
      return { content: '/GS0 gs 0 G 40 w 120 120 160 160 re S', resources: { ExtGState: { GS0: { ...state, SMask: { ...(state.SMask as object), BC: [0] } } } } };
    }],
  ])('refuses %s', async (_name, build) => {
    const attack = await scenePdf(build);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack))).toBe(true);
  });

  it.each<[string, (doc: PDFDocument) => Scene]>([
    // pdf.js takes the whole page for a path it fills and strokes.
    ['a path filled and stroked under a mask', masked(MASK_ALL, '0 G 0 g 40 w 120 120 160 160 re B')],
    ['a square outlined with a line a tenth of a point wide', masked(MASK_ALL, '0 G 0.1 w 120 120 160 160 re S')],
    ['a line stroked once the mask is taken off', (doc) => ({ ...masked(NOTHING, '')(doc), content: 'q /GS0 gs Q 0 G 20 w 100 200 m 300 200 l S' })],
    ['a filled square under a mask, as before', masked(MASK_ALL, BLACK_SQUARE)],
  ])('accepts %s', async (_name, build) => {
    ok(await upload(build));
  });
});

describe('a soft mask in a tiling pattern\'s cell is measured on the cell\'s own canvas (pdfjs-font-check.ts)', () => {
  // The cell paints its 200 by 200 black under a mask whose /G box is `box`, in the cell's units.
  const maskedCell = (box: number[], pattern: Record<string, unknown> = {}, before = '') => (doc: PDFDocument): Scene => {
    const state = softMaskState(doc, '1 g 0 0 200 200 re f', { BBox: box });
    const tile = tilingOf(doc, '/GS0 gs 0 g 0 0 200 200 re f', { Resources: { ExtGState: { GS0: state } }, ...pattern });
    return { content: `${before} /Pattern cs /P1 scn 100 100 200 200 re f`, resources: { Pattern: { P1: tile } } };
  };
  // What a /Rotate of 270 leaves before the page's content: a quarter turn whose cosine is not quite 0.
  const TURNED = '-0.00000000000000018369701987210296 1 -1 -0.00000000000000018369701987210296 400 0 cm';

  it.each<[string, (doc: PDFDocument) => Scene]>([
    // Skia (Chrome, Firefox) writes a gradient with transparency as such a cell, and a page turned by
    // /Rotate puts its matrix under it: pdf.js draws the cell upright all the same, and masks it.
    ['under a page turned a quarter', maskedCell([0, 0, 200, 200], {}, TURNED)],
    ['under a /Matrix turned by an eighth', maskedCell([0, 0, 200, 200], { Matrix: [0.7071, 0.7071, -0.7071, 0.7071, 200, 60] })],
    ['drawn smaller', maskedCell([0, 0, 200, 200], { Matrix: [0.37602, 0, 0, 0.37602, 100, 100] })],
  ])('accepts a cell whose fill is its mask\'s box %s', async (_name, build) => {
    ok(await upload(build));
  });

  it.each<[string, (doc: PDFDocument) => Scene]>([
    ['upright', maskedCell([250, 0, 450, 200])],
    ['under a page turned a quarter', maskedCell([250, 0, 450, 200], {}, TURNED)],
    // Through the turned /Matrix the two boxes would overlap on the page; on the cell's canvas they do not.
    ['under a /Matrix turned by an eighth', maskedCell([201, 0, 401, 200], { Matrix: [0.7071, 0.7071, -0.7071, 0.7071, 200, 60] })],
  ])('refuses a cell whose fill lies beside its mask\'s box %s', async (_name, build) => {
    expect(await upload(build)).toEqual(REFUSED);
  });
});

describe('a soft mask set inside a text object may not run a text object of its own (page-content.ts)', () => {
  // pdf.js runs a soft mask's /G in line at the `gs` that sets it, on the
  // caller's canvas state: a `BT ... ET` in it applies, and uses up, the
  // clip held for the caller's text. PDFium draws /G apart, so the caller's
  // own `ET` still clips there. With the clip gone the square is all ink.
  // The text that clips is in an embedded font, as pdfjs-font-check.ts
  // requires of it: every letter one rectangle, 9% of the square.
  const clipped = (ink: number) => ink > 0.04 && ink < 0.2;
  const textAndMask = (inText: string, state: (doc: PDFDocument) => unknown, outside = '') => (doc: PDFDocument): Scene => ({
    content: `q ${outside} BT 7 Tr /F1 150 Tf 110 130 Td (H) Tj ${inText} ET ${BLACK_SQUARE} Q`,
    resources: { Font: { F1: clipFont(doc) }, ExtGState: { GS0: state(doc) } },
  });
  const textObject = `${MASK_ALL} BT ET`;

  it('refuses a mask whose /G runs `BT ET`, set between the text and its `ET`', async () => {
    const attack = await scenePdf(textAndMask('/GS0 gs', (doc) => softMaskState(doc, textObject)));
    expect(await squareInk(attack)).toBeGreaterThan(0.99);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    // A copy an earlier canonicalizer stored of it is refused when it is sealed.
    expect(await sealRefuses(await olderCopy(attack))).toBe(true);

    // Without the mask, the square is clipped to the letter.
    const { bytes } = ok(await upload(textAndMask('', () => ({ Type: 'ExtGState' }))));
    expect(clipped(await squareInk(bytes))).toBe(true);
  });

  it.each<[string, (doc: PDFDocument) => Scene]>([
    ['a /G that runs a form holding `BT ET`', textAndMask('/GS0 gs', (doc) => softMaskState(doc, `${MASK_ALL} /I Do`, {
      Resources: { XObject: { I: formOf(doc, 'BT ET') } },
    }))],
    ['a /G that sets a second mask whose /G runs `BT ET`', textAndMask('/GS0 gs', (doc) => softMaskState(doc, `${MASK_ALL} q /GS1 gs Q`, {
      Resources: { ExtGState: { GS1: softMaskState(doc, textObject) } },
    }))],
    ['a /G that shows text of its own, which joins the caller\'s clip', textAndMask('/GS0 gs', (doc) => softMaskState(doc, `${MASK_ALL} BT /F1 10 Tf (H) Tj ET`, {
      Resources: { Font: { F1: helvetica(doc) } },
    }))],
    ['a /G with no /Resources that runs `Do`, against whatever set it', (doc) => ({
      content: `q BT 7 Tr /F1 150 Tf 110 130 Td (H) Tj /GS0 gs ET ${BLACK_SQUARE} Q`,
      resources: {
        Font: { F1: clipFont(doc) }, XObject: { I: formOf(doc, 'BT ET') },
        ExtGState: { GS0: softMaskState(doc, `${MASK_ALL} /I Do`, { Resources: undefined }) },
      },
    })],
    ['a mask set after text shown with no `BT`', (doc) => ({
      content: `q 7 Tr /F1 150 Tf (H) Tj /GS0 gs BT ET ${BLACK_SQUARE} Q`,
      resources: { Font: { F1: clipFont(doc) }, ExtGState: { GS0: softMaskState(doc, textObject) } },
    })],
    ['a form with no /Resources that sets it, by a name the page\'s resources hold', (doc) => ({
      content: '/Fx Do',
      resources: {
        Font: { F1: clipFont(doc) }, ExtGState: { GS0: softMaskState(doc, textObject) },
        XObject: { Fx: formOf(doc, `q BT 7 Tr /F1 150 Tf 110 130 Td (H) Tj /GS0 gs ET ${BLACK_SQUARE} Q`, { Resources: undefined }) },
      },
    })],
    ['a Type3 glyph that sets it', (doc) => ({
      content: `q BT 7 Tr /F1 150 Tf 110 130 Td (H) Tj /F3 10 Tf (a) Tj ET ${BLACK_SQUARE} Q`,
      resources: {
        Font: { F1: clipFont(doc), F3: type3Font(doc, '0 0 d0 /GS0 gs', { Resources: { ExtGState: { GS0: softMaskState(doc, textObject) } } }) },
      },
    })],
    ['a Type3 glyph whose font has no /Resources, by a name the page\'s resources hold', (doc) => ({
      content: `q BT 7 Tr /F1 150 Tf 110 130 Td (H) Tj /F3 10 Tf (a) Tj ET ${BLACK_SQUARE} Q`,
      resources: {
        Font: { F1: clipFont(doc), F3: type3Font(doc, '0 0 d0 /GS0 gs', { Resources: undefined }) },
        ExtGState: { GS0: softMaskState(doc, textObject) },
      },
    })],
    ['a form a Type3 glyph runs that sets it', (doc) => ({
      content: `q BT 7 Tr /F1 150 Tf 110 130 Td (H) Tj /F3 10 Tf (a) Tj ET ${BLACK_SQUARE} Q`,
      resources: {
        Font: {
          F1: clipFont(doc),
          F3: type3Font(doc, '0 0 d0 /X Do', {
            Resources: { XObject: { X: formOf(doc, '/GS0 gs', { Resources: { ExtGState: { GS0: softMaskState(doc, textObject) } } }) } },
          }),
        },
      },
    })],
  ])('refuses %s', async (_name, build) => {
    const attack = await scenePdf(build);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack))).toBe(true);
  });

  it('accepts a mask set inside a text object whose /G runs no text object', async () => {
    const { bytes } = ok(await upload(textAndMask('/GS0 gs', (doc) => softMaskState(doc, MASK_ALL))));
    expect(clipped(await squareInk(bytes))).toBe(true);
  });

  it('accepts a mask whose /G holds text when it is set outside any text object, as Chrome writes gradient text', async () => {
    const { bytes } = ok(await upload(textAndMask('', (doc) => softMaskState(doc, `${MASK_ALL} BT /F1 10 Tf (H) Tj ET`, {
      Resources: { Font: { F1: helvetica(doc) } },
    }), '/GS0 gs')));
    expect(clipped(await squareInk(bytes))).toBe(true);
    expect(await sealRefuses(await olderCopy(await scenePdf(textAndMask('', (doc) => softMaskState(doc, textObject), '/GS0 gs'))))).toBe(false);
  });

  it('accepts an ExtGState with no mask set inside a text object, beside a mask that holds text set outside one', async () => {
    // As producers write `BT /GS0 gs ...`: the name is looked up where the
    // stream that sets it looks, so the form's /GS0 is not the page's.
    const original = await scenePdf((doc) => ({
      content: `q BT /GS0 gs 7 Tr /F1 150 Tf 110 130 Td (H) Tj ET ${BLACK_SQUARE} Q /Fx Do`,
      resources: {
        Font: { F1: clipFont(doc) }, ExtGState: { GS0: { Type: 'ExtGState', ca: 1, SMask: 'None' } },
        XObject: { Fx: formOf(doc, 'q /GS0 gs Q', { Resources: { ExtGState: { GS0: softMaskState(doc, textObject) } } }) },
      },
    }));
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(clipped(await squareInk(bytes))).toBe(true);
  });
});

describe('graphics state values the canvas ignores and PDFium takes are refused', () => {
  // A zero-length line 200 units wide: a dot of that width under a round
  // cap, nothing under a butt one.
  const dot = '0 G 200 w 200 200 m 200 200 l S';
  const state = (entries: Record<string, unknown>, content: string): ((doc: PDFDocument) => Scene) => () => ({
    content, resources: { ExtGState: { GS0: { Type: 'ExtGState', ...entries } } },
  });
  const text = (operators: string): ((doc: PDFDocument) => Scene) => (doc) => ({
    content: `BT ${operators} /F1 260 Tf 110 110 Td (H) Tj ET`, resources: { Font: { F1: helvetica(doc) } },
  });

  // Each of these drew the square, or left it empty, in one viewer alone.
  it.each<[string, (doc: PDFDocument) => Scene]>([
    ['/ca -1 under a white cover, which the canvas ignores and PDFium reads as 0', state({ ca: -1 }, `${BLACK_SQUARE} /GS0 gs ${WHITE_SQUARE}`)],
    ['/ca as a name', state({ ca: 'x' }, `${BLACK_SQUARE} /GS0 gs ${WHITE_SQUARE}`)],
    ['/CA -1 on a stroke', state({ CA: -1 }, '/GS0 gs 0 G 200 w 100 200 m 300 200 l S')],
    ['/BM [/Foo /Multiply], which multiplies in pdf.js alone', state({ BM: ['Foo', 'Multiply'] }, `${BLACK_SQUARE} /GS0 gs ${WHITE_SQUARE}`)],
    ['/BM (Multiply), which multiplies in PDFium alone', (doc) => state({ BM: PDFString.of('Multiply') }, `${BLACK_SQUARE} /GS0 gs ${WHITE_SQUARE}`)(doc)],
    ['/BM [7 0 R], which pdf.js passes over', (doc) => state({ BM: [objectRef(doc, PDFName.of('Multiply'))] }, `${BLACK_SQUARE} /GS0 gs ${WHITE_SQUARE}`)(doc)],
    ['/LC 1.7, a round cap in PDFium alone', state({ LC: 1.7 }, `/GS0 gs ${dot}`)],
    ['/LC /x after a round cap, which only the canvas keeps', state({ LC: 'x' }, `1 J /GS0 gs ${dot}`)],
    ['/LW /x after a wide line, a hairline in PDFium alone', state({ LW: 'x' }, '0 G 200 w /GS0 gs 100 200 m 300 200 l S')],
    ['/ML 0, which only PDFium takes', state({ ML: 0 }, '/GS0 gs 0 G 40 w 100 100 m 250 140 l 100 180 l S')],
  ])('refuses %s, at upload and at every seal', async (_name, build) => {
    const attack = await scenePdf(build);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack), true)).toBe(true);
    expect(await sealRefuses(await olderCopy(attack))).toBe(true);
  });

  it.each<[string, (doc: PDFDocument) => Scene]>([
    ['`1.7 J`, a round cap in PDFium alone', () => ({ content: `1.7 J ${dot}`, resources: {} })],
    ['`1 J 5 J`, a round cap in pdf.js alone', () => ({ content: `1 J 5 J ${dot}`, resources: {} })],
    ['`1 J -1 J`', () => ({ content: `1 J -1 J ${dot}`, resources: {} })],
    ['`1 j 5 j`', () => ({ content: '1 j 5 j 0 G 100 w 100 150 m 250 150 l 250 300 l S', resources: {} })],
    ['`0 M`, which only PDFium takes', () => ({ content: '0 M 0 G 40 w 100 100 m 250 140 l 100 180 l S', resources: {} })],
    ['`3 Tr 8 Tr`, filled text in pdf.js and invisible text in PDFium', text('3 Tr 8 Tr')],
    ['`11 Tr`, invisible text in pdf.js and filled text in PDFium', text('11 Tr')],
    ['`9 Tr`', text('9 Tr')],
  ])('refuses %s, at upload and where an older copy is sealed', async (_name, build) => {
    const attack = await scenePdf(build);
    expect(await canonicalizeUploadedPdf(attack)).toEqual(REFUSED);
    expect(await sealRefuses(await olderCopy(attack))).toBe(true);
  });

  it('accepts the values both take, and draws with them', async () => {
    const opaque = ok(await upload(state({ ca: 1, CA: 0.5, BM: 'Normal', LC: 1, LJ: 1, LW: 2, ML: 10 }, `/GS0 gs ${BLACK_SQUARE}`)));
    expect(await squareInk(opaque.bytes)).toBeGreaterThan(0.9);
    const clear = ok(await upload(state({ ca: 0 }, `/GS0 gs ${BLACK_SQUARE}`)));
    expect(await squareInk(clear.bytes)).toBe(0);
    const multiplied = ok(await upload(state({ BM: ['Multiply'] }, `${BLACK_SQUARE} /GS0 gs ${WHITE_SQUARE}`)));
    expect(await squareInk(multiplied.bytes)).toBeGreaterThan(0.9);
    const round = ok(await upload(() => ({ content: `1 J 1 j 4 M ${dot}`, resources: {} })));
    expect(await squareInk(round.bytes)).toBeGreaterThan(0.7);
    const shown = ok(await upload(text('0 Tr')));
    expect(await squareInk(shown.bytes)).toBeGreaterThan(0.2);
    expect(await squareInk(ok(await upload(text('3 Tr'))).bytes)).toBe(0);
  });
});
