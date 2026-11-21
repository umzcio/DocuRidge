/**
 * Colour spaces, functions, shadings and transfer functions that pdf.js and
 * PDFium turn into different colours (colour-check.ts, ps-function.ts,
 * icc-profile.ts, and the colour operands rule of content-lexer.ts): each
 * is refused at upload, or rewritten to what pdf.js reads, and a copy made
 * before these rules is refused at the seal. The controls are what real
 * producers write, and must stay accepted.
 */
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { PDFBool, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber } from 'pdf-lib';
import { canonicalizeUploadedPdf, type CanonicalizeResult } from './canonicalize';
import {
  assertColourResourcesDrawAlike, assertMeshFunctionsDrawAlike, colourSpaceShape, removeTransferFunctions, rewriteIccBasedColourSpaces,
} from './colour-check';
import { colourOperandFault, colourProgram, type OperandSpace } from './content-lexer';
import { assertCopyResourcesDrawAlike } from './copy-checks';
import { assertColourOperandsAgree, assertShadingBackgroundsAgree, assertShadingCoordsInReach } from './page-content';
import { SealedContentStructureError } from './page-tree';
import { PDFJS_COLOUR_SPACE_REPLACED, PDFJS_EXT_GSTATE_DROPPED, PdfjsContentError, assertPdfjsDrawsAllContent, pdfjsEvaluatorWarnings } from './pdfjs-content-check';
import { everyContainer } from './pdf-values';
import { ResourceDrawError, assertResourcesDrawAlike } from './resource-check';
import { PdfComplexityError } from './seal-limits';
import { inkFraction, rasterPage } from './__fixtures__/raster';
import { SQUARE_REGION } from './__fixtures__/divergence-pdf';
import {
  FILL_SQUARE, IMAGE_ON_SQUARE, SHADE_SQUARE, SWAPPED_PRIMARIES, TONE, axialShading, calRgb, calculator, cmykProfile, colourDocument, colourPdf,
  exponential, grayProfile, iccBased, image, meshShading, rgbProfile, separation, shadingCase, shadingPatternCase, spaceFill, spaceImage,
  stateCase, stream, type ColourCase,
} from './__fixtures__/colour-pdf';
import { type3Font } from './__fixtures__/graphics-pdf';
import { olderCopy, sealOne } from './__fixtures__/stored-copy';

const REFUSED = { ok: false, key: 'unreadable_pdf' };
const upload = async (build: ColourCase) => canonicalizeUploadedPdf(await colourPdf(build));
function ok(result: CanonicalizeResult): Extract<CanonicalizeResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected a canonical file, got the refusal ${result.key}`);
  return result;
}
/** Whether the resource check (run on every copy at every seal) passes a document with these parts. */
const drawsAlike = async (build: ColourCase): Promise<'ok' | string> => {
  try {
    assertResourcesDrawAlike(await colourDocument(build));
  } catch (err) {
    if (err instanceof ResourceDrawError) return err.message;
    throw err;
  }
  return 'ok';
};
/** The same for the reading of every mesh's vertices against its function, one of the checks of a copy's data. */
const meshesDrawAlike = async (build: ColourCase): Promise<'ok' | string> => {
  try {
    assertMeshFunctionsDrawAlike(await colourDocument(build));
  } catch (err) {
    if (err instanceof ResourceDrawError) return err.message;
    throw err;
  }
  return 'ok';
};
const ink = async (bytes: Uint8Array) => inkFraction(await rasterPage(bytes), SQUARE_REGION);

const sealRefused = async (original: Uint8Array) =>
  (await sealOne(await olderCopy(original)).catch((e: unknown) => e)) instanceof SealedContentStructureError;

/** The primaries of Apple's Generic RGB Profile and of Adobe RGB (1998), as their profiles hold them. */
const GENERIC_RGB = { r: [0.4543, 0.2419, 0.0149], g: [0.3533, 0.6736, 0.0906], b: [0.1566, 0.0845, 0.7196] };
const ADOBE_RGB = { r: [0.6097, 0.3111, 0.0195], g: [0.2053, 0.6257, 0.0609], b: [0.1492, 0.0632, 0.7446] };

/** The tint transform of a two-ink /DeviceN space, as Adobe's PDF library writes them (`cvr`, `roll`, `index`). */
const TWO_INK_MIX = '{ 2 copy 0.9 mul 1.000000 cvr exch sub exch 0.2 mul 1.000000 cvr exch sub mul 1.000000 cvr exch sub 3 1 roll '
  + '2 copy 0.1 mul 1.0 exch sub exch 0.64 mul 1.0 exch sub mul 1.0 exch sub 3 1 roll '
  + '2 copy 0.5 mul 1.0 exch sub exch 0.94 mul 1.0 exch sub mul 1.0 exch sub 3 1 roll '
  + '0.3 mul 1.0 exch sub exch 0.0 mul 1.0 exch sub mul 1.0 exch sub }';
/** The function Chrome (Skia) writes for a two-stop gradient it draws as a function-based shading. */
const CHROME_GRADIENT = '{pop\ndup 0 le {pop 0 0 0 1 0} if\ndup dup 0 gt exch 1 le and {\n0 sub 0 exch 0 exch 0 exch -1 mul 1 add \n0} if\n0 gt {0 0 0 0} if\n'
  + 'dup abs 0.00001 lt{ pop pop pop pop 0 0 0 }{ dup 3 1 roll div 4 1 roll dup 3 1 roll div 4 1 roll div 3 1 roll} ifelse\n}';

describe('PostScript calculator functions (/FunctionType 4) the two viewers evaluate differently are refused', () => {
  it.each<[string, ColourCase]>([
    ['a tint transform with `not`: -1 in pdf.js, 1 in PDFium', spaceFill((doc) => separation(calculator(doc, '{ pop 0 not }')), '/CS0 cs 1 scn')],
    ['a tint transform with `bitshift`', spaceFill((doc) => separation(calculator(doc, '{ pop 2 -1 bitshift }')), '/CS0 cs 1 scn')],
    ['a tint transform with `round`', spaceFill((doc) => separation(calculator(doc, '{ pop -0.5 round neg }')), '/CS0 cs 1 scn')],
    ['a tint transform that runs its stack dry', spaceFill((doc) => separation(calculator(doc, '{ pop pop }')), '/CS0 cs 1 scn')],
    ['a tint transform with an unknown word, 0 to PDFium', spaceFill((doc) => separation(calculator(doc, '{ pop foo }')), '/CS0 cs 1 scn')],
    ['a tint transform that jumps at a threshold', spaceFill((doc) => separation(calculator(doc, '{ 0.5 lt { 0 } { 1 } ifelse }')), '/CS0 cs 1 scn')],
    ['a tint transform a float cancels and a double does not', spaceFill((doc) => separation(calculator(doc, '{ 100000000 add 100000000 sub }')), '/CS0 cs 1 scn')],
    ['a tint transform whose tokens run together', spaceFill((doc) => separation(calculator(doc, '{ 1exch sub }')), '/CS0 cs 1 scn')],
    ['a tint transform with a narrower /Domain than the tint', spaceFill((doc) => separation(calculator(doc, '{ 1 exch sub }', 1, 1, { Domain: [0, 0.5] })), '/CS0 cs 1 scn')],
    ['a tint transform with fewer outputs than its alternate space', spaceFill((doc) => separation(calculator(doc, '{ dup }', 2), 'DeviceRGB'), '/CS0 cs 1 scn')],
    ['a shading function with `not`', shadingCase((doc) => axialShading({ Function: calculator(doc, '{ pop 0 not }') })(doc))],
    ['an image whose tint transform throws above mid gray', spaceImage((doc) => separation(calculator(doc, '{ dup 0.5 gt { pop pop } if }')), [0, ...Array<number>(63).fill(255)])],
    ['an image whose tint transform uses `not`', spaceImage((doc) => separation(calculator(doc, '{ pop 0 not }')), [255])],
  ])('%s', async (_name, build) => {
    expect(await upload(build)).toEqual(REFUSED);
    expect(await drawsAlike(build)).toMatch(/PostScript calculator function/);
  });

  // A stitching function hands each part its input through /Encode, and
  // pdf.js runs a calculator part on it unclamped: white for the signer
  // without `eval` (the signing page's policy), black in PDFium.
  const stitched = (encode: number[], domain = [0, 1], inputs = 1) => (doc: PDFDocument) => separation({
    FunctionType: 3, Domain: [0, 1], Bounds: [], Encode: encode,
    Functions: [calculator(doc, inputs === 1 ? '{ 1 exch sub }' : '{ pop 1 exch sub }', 1, inputs, inputs === 1 ? { Domain: domain } : {})],
  });
  it.each<[string, ColourCase]>([
    ['through an /Encode that reaches past its /Domain', spaceFill(stitched([0, 2]), '/CS0 cs 1 scn')],
    ['through an /Encode that reaches below its /Domain', spaceFill(stitched([-1, 1]), '/CS0 cs 1 scn')],
    ['with a /Domain narrower than the /Encode', spaceFill(stitched([0, 1], [0, 0.5]), '/CS0 cs 1 scn')],
    ['of two inputs', spaceFill(stitched([0, 1], [0, 1], 2), '/CS0 cs 1 scn')],
  ])('refuses a calculator function a stitching function runs %s', async (_name, build) => {
    expect(await upload(build)).toEqual(REFUSED);
    expect(await drawsAlike(build)).toMatch(/Type 3 function/);
    expect(await sealRefused(await colourPdf(build))).toBe(true);
  });

  it('accepts one a stitching function runs inside its /Domain', async () => {
    for (const encode of [[0, 1], [1, 0], [0.25, 0.75]]) {
      expect((await upload(spaceFill(stitched(encode), '/CS0 cs 1 scn'))).ok).toBe(true);
    }
  });

  it.each<[string, ColourCase]>([
    ['a constant tint transform', spaceFill((doc) => separation(calculator(doc, '{ pop 0 }')), '/CS0 cs 1 scn')],
    ['a spot colour to CMYK, as Scribus, QuarkXPress and CorelDRAW write it', spaceFill((doc) => separation(
      calculator(doc, '{dup 0.0 mul exch dup 0.87 mul exch dup 0.85 mul exch 0.0 mul}', 4), 'DeviceCMYK'), '/CS0 cs 1 scn')],
    ['an inverted tint (`1 exch sub`)', spaceFill((doc) => separation(calculator(doc, '{ 1 exch sub }')), '/CS0 cs 1 scn')],
    ['a two-ink /DeviceN mix with `cvr`, `copy` and `roll`', spaceFill((doc) => ['DeviceN', ['InkA', 'InkB'], 'DeviceCMYK', calculator(doc, TWO_INK_MIX, 4, 2)], '/CS0 cs 0.5 1 scn')],
    ['a clamped tint (`dup 1 gt {pop 1} if`)', spaceFill((doc) => separation(calculator(doc, '{ 2 mul dup 1 gt { pop 1 } if }')), '/CS0 cs 1 scn')],
    ['an image through a spot colour', spaceImage((doc) => separation(calculator(doc, '{ 1 exch sub }')), [255])],
    ['an axial shading through a calculator function', shadingCase((doc) => axialShading({ Function: calculator(doc, '{ 0.25 mul }') })(doc))],
    ['a gamma (`1 exch sub 2.2 exp`), as Ghostscript copies a PostScript tint transform', spaceFill((doc) => separation(calculator(doc, '{1 exch sub 2.2 exp}')), '/CS0 cs 1 scn')],
    ['a root (`1 exch sub sqrt`)', spaceFill((doc) => separation(calculator(doc, '{ 1 exch sub sqrt }')), '/CS0 cs 1 scn')],
  ])('accepts %s', async (_name, build) => {
    expect((await upload(build)).ok).toBe(true);
  });

  it('accepts the function of a function-based shading, which pdf.js never evaluates (Chrome writes these)', async () => {
    const chrome: ColourCase = (doc) => ({
      content: SHADE_SQUARE,
      resources: { Shading: { Sh0: { ShadingType: 1, ColorSpace: 'DeviceRGB', Domain: [0, 1, 0, 1], Function: stream(doc, CHROME_GRADIENT, { FunctionType: 4, Domain: [0, 1, 0, 1], Range: [0, 1, 0, 1, 0, 1] }) } } },
    });
    expect((await upload(chrome)).ok).toBe(true);
    // The same function as a tint transform is evaluated, and refused.
    const both: ColourCase = (doc) => {
      const fn = stream(doc, CHROME_GRADIENT, { FunctionType: 4, Domain: [0, 1, 0, 1], Range: [0, 1, 0, 1, 0, 1] });
      return {
        content: SHADE_SQUARE,
        resources: { Shading: { Sh0: { ShadingType: 1, ColorSpace: 'DeviceRGB', Domain: [0, 1, 0, 1], Function: fn } }, ColorSpace: { CS0: ['DeviceN', ['A', 'B'], 'DeviceRGB', fn] } },
      };
    };
    expect(await upload(both)).toEqual(REFUSED);
  });

  it('refuses a copy made before the rule at the seal', async () => {
    expect(await sealRefused(await colourPdf(spaceFill((doc) => separation(calculator(doc, '{ pop 0 not }')), '/CS0 cs 1 scn')))).toBe(true);
    expect(await sealRefused(await colourPdf(spaceFill((doc) => separation(calculator(doc, '{ 1 exch sub }')), '/CS0 cs 1 scn')))).toBe(false);
  });
});

describe('axial and radial shadings whose /Domain or /Background viewers read differently are refused', () => {
  const radial = (extra: Record<string, unknown>) => (doc: PDFDocument) => {
    const dict: Record<string, unknown> = {
      ShadingType: 3, ColorSpace: 'DeviceGray', Coords: [200, 200, 0, 200, 200, 300], Extend: [PDFBool.True, PDFBool.True], Function: exponential([0], [0]), ...extra,
    };
    for (const key of Object.keys(dict)) if (dict[key] === undefined) delete dict[key];
    return doc.context.obj(dict as never);
  };
  /** The square filled with a shading pattern of the shading `shading` gives. */
  const asPattern = (shading: (doc: PDFDocument) => unknown, matrix?: number[]): ColourCase => (doc) => ({
    content: `/Pattern cs /P0 scn ${FILL_SQUARE}`,
    resources: { Pattern: { P0: { PatternType: 2, Shading: shading(doc), ...(matrix ? { Matrix: matrix } : {}) } } },
  });
  it.each<[string, ColourCase]>([
    ['an axial /Domain [1 0], which pdf.js paints nothing for', shadingCase(axialShading({ Domain: [1, 0] }))],
    ['an axial /Domain [0 0]', shadingCase(axialShading({ Domain: [0, 0] }))],
    ['an axial /Domain of three numbers', shadingCase(axialShading({ Domain: [1, 0, 1] }))],
    ['an axial /Domain with a reference in it', shadingCase((doc) => axialShading({ Domain: [0, doc.context.register(PDFNumber.of(1))] })(doc))],
    ['a reversed /Domain in a shading pattern', (doc) => ({
      content: `/Pattern cs /P0 scn ${FILL_SQUARE}`, resources: { Pattern: { P0: { PatternType: 2, Shading: axialShading({ Domain: [1, 0] })(doc) } } },
    })],
    ['a radial /Domain [1 0]', shadingCase(radial({ Domain: [1, 0] }))],
    ['a /Background in a shading pattern between circles that are not nested, which pdf.js leaves bare', asPattern(radial({ Coords: [160, 200, 25, 240, 200, 25], Background: [0] }))],
    ['one between circles that touch from inside', asPattern(radial({ Coords: [160, 200, 20, 200, 200, 60], Extend: undefined, Background: [0] }))],
    // Without a /Background too: PDFium paints on past the second circle of a cone that is not extended there.
    ['a radial shading between circles that stand apart, not extended past the second', shadingCase(radial({ Coords: [140, 200, 30, 260, 200, 30], Extend: [PDFBool.True, PDFBool.False] }))],
    ['one between circles that overlap, in a pattern, not extended at all, as cairo writes one', asPattern(radial({ Coords: [160, 160, 10, 220, 220, 90], Extend: undefined }))],
    ['one between circles that touch from inside, extended', shadingCase(radial({ Coords: [160, 200, 20, 200, 200, 60], Extend: [PDFBool.True, PDFBool.True] }))],
    ['one between circles that all but touch from inside', shadingCase(radial({ Coords: [160, 200, 20, 200, 200, 60.00000001], Extend: [PDFBool.True, PDFBool.True] }))],
    // pdf.js paints nothing; PDFium fills everything outside the circle with the end colour.
    ['one between a circle and itself, extended', shadingCase(radial({ Coords: [200, 200, 60, 200, 200, 60], Extend: [PDFBool.True, PDFBool.True] }))],
    ['one from a point outside the circle, not extended', shadingCase(radial({ Coords: [100, 200, 0, 250, 200, 60], Extend: undefined }))],
    // pdf.js paints nothing for a negative radius; PDFium paints the shading.
    ['one with a negative radius', shadingCase(radial({ Coords: [200, 200, -10, 200, 200, 80] }))],
    // A canvas gradient between two points that are one point paints nothing, and one between points
    // nearer than Skia tells apart paints its last colour all over; PDFium paints each side of the axis.
    ['an axial shading whose axis has no length', shadingCase(axialShading({ Coords: [200, 0, 200, 0] }))],
    ['one a millionth of a unit long, which a float reads as none', shadingCase(axialShading({ Coords: [200, 0, 200.000001, 0] }))],
    ['one a fifty-thousandth of a unit long, which the canvas paints one colour for', shadingCase(axialShading({ Coords: [200, 0, 200.00002, 0] }))],
    ['one a thousandth long at 5000 units, two steps of a float', shadingCase(axialShading({ Coords: [5000, 0, 5000.001, 0] }))],
    ['one of no length in a shading pattern, not extended, with a /Background', asPattern(axialShading({ Coords: [200, 0, 200, 0], Extend: undefined, Background: [0] }))],
    // pdf.js paints nothing between two points; PDFium paints a line through them.
    ['a radial shading between two points that stand apart', shadingCase(radial({ Coords: [150, 200, 0, 250, 200, 0] }))],
    ['a /Domain past its function\'s', shadingCase(axialShading({ Domain: [0, 2], Function: exponential([1], [0.6]) }))],
    ['a /ShadingType that is not an integer', shadingCase(axialShading({ ShadingType: PDFNumber.of(2.5) }))],
    // pdf.js paints a hot pink placeholder over the square; PDFium paints nothing.
    ['a /ShadingType of 8, a kind there is none of', shadingCase(axialShading({ ShadingType: 8 }))],
    ['a /ShadingType of 0', shadingCase(axialShading({ ShadingType: 0 }))],
    ['a /ShadingType of 8 in a shading pattern', asPattern(axialShading({ ShadingType: 8 }))],
    ['the key /CS, which pdf.js reads ahead of /ColorSpace', shadingCase(axialShading({ CS: 'DeviceCMYK' }))],
  ])('%s', async (_name, build) => {
    expect(await upload(build)).toEqual(REFUSED);
    expect(await drawsAlike(build)).toMatch(/shading/);
  });

  it.each<[string, ColourCase]>([
    ['a point inside a circle, the gradient CSS and SVG give', shadingCase(radial({}))],
    ['a circle inside a circle, off centre, not extended', shadingCase(radial({ Coords: [190, 200, 20, 200, 200, 300], Extend: undefined }))],
    ['a cone between circles that overlap, extended both ways, as cairo writes one', shadingCase(radial({ Coords: [160, 160, 10, 220, 220, 300] }))],
    ['a cone between circles that stand apart, extended past the second only', shadingCase(radial({ Coords: [140, 200, 30, 260, 200, 300], Extend: [PDFBool.False, PDFBool.True] }))],
  ])('accepts a radial shading between %s', async (_name, build) => {
    expect((await upload(build)).ok).toBe(true);
  });

  // Chrome and Firefox write an SVG's gradient in the SVG's own units and put the scale in the pattern's
  // /Matrix: an axis a few ten-thousandths of a unit long is points long on the page, and both paint it alike.
  it.each<[string, ColourCase]>([
    ['0.0002 of a unit long, as Chrome writes a gradient of a drawing in metres', asPattern(axialShading({ Coords: [0.00100000005, 0, 0.00120000006, 0] }), [14999.998, 0, 0, -14999.998, 42.75, 697.5])],
    ['0.0001 long, as it writes one a ten-thousandth of its box wide', asPattern(axialShading({ Coords: [0.5, 0, 0.50010002, 0] }), [97.5, 0, 0, -60, 100, 300])],
  ])('accepts an axial shading whose axis is %s', async (_name, build) => {
    expect((await upload(build)).ok).toBe(true);
    expect(await drawsAlike(build)).toBe('ok');
  });

  // What `sh` makes of a /Background is a rule of the content that runs it.
  it.each<[string, ColourCase]>([
    ['an axial /Background with an end not extended, which pdf.js paints for `sh`', shadingCase(axialShading({ Coords: [150, 0, 155, 0], Extend: [PDFBool.False, PDFBool.False], Background: [0] }))],
    ['a radial /Background painted with `sh`', shadingCase(radial({ Background: [0] }))],
    ['an unextended /Background in a shading both a pattern and `sh` paint', (doc) => {
      const shading = doc.context.register(axialShading({ Coords: [150, 0, 155, 0], Extend: undefined, Background: [0] })(doc));
      return { content: `/Pattern cs /P0 scn ${FILL_SQUARE} q /Sh0 sh Q`, resources: { Pattern: { P0: { PatternType: 2, Shading: shading } }, Shading: { Sh0: shading } } };
    }],
    ['one a form paints with `sh` from its caller\'s resources', (doc) => ({
      content: '/F0 Do',
      resources: {
        Shading: { Sh0: axialShading({ Coords: [150, 0, 155, 0], Extend: undefined, Background: [0] })(doc) },
        XObject: { F0: stream(doc, SHADE_SQUARE, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800] }) },
      },
    })],
  ])('refuses %s', async (_name, build) => {
    expect(await upload(build)).toEqual(REFUSED);
    expect(await sealRefused(await colourPdf(build))).toBe(true);
    const doc = await colourDocument(build);
    expect(() => assertShadingBackgroundsAgree(doc)).toThrow(/paints with sh a shading whose \/Background/);
  });

  it('accepts a pattern\'s shading that is also listed for `sh` and never painted by it, as Ghostscript writes one', async () => {
    const build: ColourCase = (doc) => {
      const shading = doc.context.register(axialShading({ Coords: [150, 0, 155, 0], Extend: undefined, Background: [0] })(doc));
      return { content: `/Pattern cs /P0 scn ${FILL_SQUARE}`, resources: { Pattern: { P0: { PatternType: 2, Shading: shading } }, Shading: { Sh0: shading } } };
    };
    expect(await ink(ok(await upload(build)).bytes)).toBeGreaterThan(0.99);
    expect(await sealRefused(await colourPdf(build))).toBe(false);
  });

  it.each<[string, ColourCase]>([
    ['an axial shading with no /Domain', shadingCase(axialShading())],
    ['an axial /Domain [0 1]', shadingCase(axialShading({ Domain: [0, 1] }))],
    ['an axial shading a hundredth of a unit long', shadingCase(axialShading({ Coords: [200, 0, 200.01, 0] }))],
    ['an axial shading a thousandth long in units a `cm` enlarges', (doc) => ({
      content: 'q 100 100 200 200 re W n 400 0 0 400 0 0 cm /Sh0 sh Q', resources: { Shading: { Sh0: axialShading({ Coords: [0.5, 0, 0.501, 0] })(doc) } },
    })],
    ['a radial /Domain [0 1]', shadingCase(radial({ Domain: [0, 1] }))],
    ['an axial /Background extended both ways, which nothing shows', shadingCase(axialShading({ Background: [0] }))],
    // Ghostscript keeps the /Background of a PostScript shading pattern; both paint it where the gradient ends.
    ['an unextended axial /Background in a shading pattern', asPattern(axialShading({ Coords: [150, 0, 155, 0], Extend: undefined, Background: [0] }))],
    ['an unextended radial /Background in a shading pattern, one circle inside the other', asPattern(radial({ Coords: [200, 200, 10, 210, 200, 40], Extend: [PDFBool.False, PDFBool.False], Background: [0] }))],
    ['a radial /Background in a shading pattern extended one way', asPattern(radial({ Coords: [200, 200, 10, 200, 200, 40], Extend: [PDFBool.True, PDFBool.False], Background: [0] }))],
    ['an axial shading over a stitching function', shadingCase(axialShading({
      Function: { FunctionType: 3, Domain: [0, 1], Functions: [exponential([0], [0]), exponential([0], [0])], Bounds: [0.5], Encode: [0, 1, 0, 1] },
    }))],
  ])('accepts %s', async (_name, build) => {
    const { bytes } = ok(await upload(build));
    expect(await ink(bytes)).toBeGreaterThan(0.99);
  });

  it('refuses a copy made before the rule at the seal', async () => {
    expect(await sealRefused(await colourPdf(shadingCase(axialShading({ Domain: [1, 0] }))))).toBe(true);
    expect(await sealRefused(await colourPdf(shadingCase(axialShading({ Domain: [0, 1] }))))).toBe(false);
  });
});

describe('mesh shadings (/ShadingType 4 to 7) pdf.js paints and PDFium does not, or paints otherwise, are refused', () => {
  const BLACK_FN = exponential([0], [0]);
  const sampledFn = (doc: PDFDocument, samples: number[], dict: Record<string, unknown>) =>
    stream(doc, new Uint8Array(samples), { FunctionType: 0, BitsPerSample: 8, ...dict });
  /** A lattice mesh (type 5) or a Coons patch mesh (type 6) over the square. */
  const typed = (type: 5 | 6, extra: Record<string, unknown> = {}) => meshShading([[0]], extra, type);

  // Each: black in pdf.js; nothing in PDFium, which checks what pdf.js only reads.
  it.each<[string, ColourCase, RegExp]>([
    ['a function of one result for /DeviceRGB', shadingCase(meshShading([[0]], { ColorSpace: 'DeviceRGB', Function: BLACK_FN })), /function does not take one number/],
    ['the same through a pattern', shadingPatternCase(meshShading([[0]], { ColorSpace: 'DeviceRGB', Function: BLACK_FN })), /function does not take one number/],
    ['a function of two inputs', shadingCase((doc) => meshShading([[0]], {
      Function: sampledFn(doc, [0, 0, 0, 0], { Domain: [0, 1, 0, 1], Range: [0, 1], Size: [2, 2] }),
    })(doc)), /function does not take one number/],
    ['an array of two functions for /DeviceGray', shadingCase(meshShading([[0]], { Function: [BLACK_FN, BLACK_FN] })), /function does not take one number/],
    ['an /Indexed space with a function', shadingCase((doc) => meshShading([[0]], {
      ColorSpace: ['Indexed', 'DeviceGray', 1, stream(doc, new Uint8Array([0, 255]))], Function: BLACK_FN,
    })(doc)), /Indexed colour space and a function/],
    ['a lattice mesh (type 5) with such a function', shadingCase(typed(5, { ColorSpace: 'DeviceRGB', Function: BLACK_FN })), /function does not take one number/],
    ['a Coons patch mesh (type 6) with such a function, through a pattern', shadingPatternCase(typed(6, { ColorSpace: 'DeviceRGB', Function: BLACK_FN })), /function does not take one number/],
    ['a /Decode with a pair too many', shadingCase(meshShading([[0]], { Decode: [0, 600, 0, 800, 0, 1, 0, 1] })), /\/Decode/],
    ['a /Decode of one colour pair for /DeviceRGB', shadingCase(meshShading([[0, 0, 0]], { ColorSpace: 'DeviceRGB', Decode: [0, 600, 0, 800, 0, 1] })), /\/Decode/],
    ['a /Decode of the coordinates alone', shadingCase(meshShading([[0]], { Decode: [0, 600, 0, 800] })), /\/Decode/],
    ['no /Decode', shadingCase(meshShading([[0]], { Decode: undefined })), /\/Decode/],
    ['a /Decode with a name for a number', shadingCase(meshShading([[0]], { Decode: [0, 600, 0, 800, 0, 'x'] })), /\/Decode/],
    ['a Coons patch mesh with a /Decode pair too many', shadingCase(typed(6, { Decode: [0, 600, 0, 800, 0, 1, 0, 1] })), /\/Decode/],
    ['a /BitsPerComponent of 3', shadingCase(meshShading([[0]], { BitsPerComponent: 3 })), /\/BitsPer/],
    ['a /BitsPerComponent of 5', shadingCase(meshShading([[0]], { BitsPerComponent: 5 })), /\/BitsPer/],
    ['a /BitsPerComponent of 24', shadingCase(meshShading([[0]], { BitsPerComponent: 24 })), /\/BitsPer/],
    ['a /BitsPerCoordinate of 20', shadingCase(meshShading([[0]], { BitsPerCoordinate: 20 })), /\/BitsPer/],
    ['a /BitsPerFlag of 16', shadingCase(meshShading([[0]], { BitsPerFlag: 16 })), /\/BitsPer/],
    ['no /BitsPerFlag', shadingCase(meshShading([[0]], { BitsPerFlag: undefined })), /\/BitsPer/],
    ['a lattice mesh with no /VerticesPerRow', shadingCase(typed(5, { VerticesPerRow: undefined })), /\/VerticesPerRow/],
    ['a lattice mesh with a /VerticesPerRow of 1', shadingCase(typed(5, { VerticesPerRow: 1 })), /\/VerticesPerRow/],
    // PDFium starts each vertex of a lattice on a byte; pdf.js reads them end to end.
    ['a lattice mesh whose vertices are 28 bits', shadingCase(typed(5, { BitsPerCoordinate: 12, BitsPerComponent: 4 })), /do not fill whole bytes/],
    // pdf.js evaluates (-1)^2, white; PDFium brings -1 to the /Domain's 0, black.
    ['a function run below its /Domain, to which only PDFium clamps', shadingCase(meshShading([[0]], {
      Decode: [0, 600, 0, 800, -1, 0], Function: { FunctionType: 2, Domain: [0, 1], C0: [0], C1: [1], N: 2 },
    })), /\/Decode runs past its function/],
    ['a function run above its /Domain', shadingCase(meshShading([[255]], { Decode: [0, 600, 0, 800, 0, 3], Function: BLACK_FN })), /\/Decode runs past its function/],
    ['a function that jumps where a vertex can name the input', shadingCase(meshShading([[0]], {
      Function: { FunctionType: 3, Domain: [0, 1], Bounds: [0.5], Encode: [0, 1, 0, 1], Functions: [BLACK_FN, exponential([1], [1])] },
    })), /function that jumps/],
    // PDFium paints a pattern's /Background over all that is filled, pdf.js only inside the mesh's own bounds.
    ['a /Background, through a pattern', shadingPatternCase(meshShading([[0]], { Background: [0] })), /\/Background/],
    ['a /Background, painted with sh', shadingCase(meshShading([[0]], { Background: [0] })), /\/Background/],
    ['a Coons patch mesh with a /Background', shadingPatternCase(typed(6, { Background: [1] })), /\/Background/],
    // PDFium clips a mesh to its /BBox; pdf.js 4.10 hands the canvas the /Background in its place and clips to nothing.
    ['a /BBox that leaves the mesh out', shadingCase(meshShading([[0]], { BBox: [0, 0, 1, 1] })), /\/BBox/],
    ['a /BBox that cuts the mesh, through a pattern', shadingPatternCase(meshShading([[0]], { BBox: [0, 0, 600, 200] })), /\/BBox/],
    ['a mesh that is no stream', shadingCase(() => ({ ShadingType: 4, BitsPerCoordinate: 16, BitsPerComponent: 8, BitsPerFlag: 8, ColorSpace: 'DeviceGray', Decode: [0, 600, 0, 800, 0, 1] })), /not a stream/],
  ])('refuses %s', async (_name, build, message) => {
    expect(await upload(build)).toEqual(REFUSED);
    expect(await drawsAlike(build)).toMatch(message);
    expect(await sealRefused(await colourPdf(build))).toBe(true);
  });

  it('pins what pdf.js paints for the mesh PDFium leaves out', async () => {
    expect(await ink(await colourPdf(shadingCase(meshShading([[0]], { ColorSpace: 'DeviceRGB', Function: BLACK_FN }))))).toBeGreaterThan(0.99);
    expect(await ink(await colourPdf(shadingCase(meshShading([[0]], { Decode: [0, 600, 0, 800, 0, 1, 0, 1] }))))).toBeGreaterThan(0.99);
    expect(await ink(await colourPdf(shadingCase(meshShading([[0]], { BBox: [0, 0, 1, 1] }))))).toBeGreaterThan(0.99);
  });

  it.each<[string, ColourCase]>([
    ['a gray mesh', shadingCase(meshShading([[0]]))],
    ['a gray mesh through a pattern', shadingPatternCase(meshShading([[0]]))],
    ['an RGB mesh, as matplotlib writes Gouraud shading', shadingCase(meshShading([[0, 0, 0]], { ColorSpace: 'DeviceRGB', Decode: [0, 600, 0, 800, 0, 1, 0, 1, 0, 1] }))],
    ['a mesh of 16 bits a colour value', shadingCase(meshShading([[0, 0]], { BitsPerComponent: 16 }))],
    ['a mesh with a function of one result for /DeviceGray', shadingCase(meshShading([[0]], { Function: BLACK_FN }))],
    ['a mesh with a function of three results for /DeviceRGB', shadingCase(meshShading([[0]], { ColorSpace: 'DeviceRGB', Function: exponential([0, 0, 0], [0, 0, 0]) }))],
    ['a mesh with a function for each component', shadingCase(meshShading([[0]], { ColorSpace: 'DeviceRGB', Function: [BLACK_FN, BLACK_FN, BLACK_FN] }))],
    ['a mesh in an /Indexed space with no function, its vertices whole indices', shadingCase((doc) => meshShading([[0]], {
      ColorSpace: ['Indexed', 'DeviceGray', 1, stream(doc, new Uint8Array([0, 255]))], Decode: [0, 600, 0, 800, 0, 255],
    })(doc))],
    ['a mesh whose /BBox holds all of it', shadingCase(meshShading([[0]], { BBox: [0, 0, 600, 800] }))],
    ['a mesh whose /BBox holds it with its corners reversed', shadingCase(meshShading([[0]], { BBox: [700, 900, -10, -10] }))],
    ['a lattice mesh', shadingCase(typed(5))],
    ['a Coons patch mesh through a pattern', shadingPatternCase(typed(6))],
  ])('accepts %s', async (_name, build) => {
    expect(await ink(ok(await upload(build)).bytes)).toBeGreaterThan(0.99);
  });
});

// With a function, a vertex carries the function's input. pdf.js runs the
// function at each vertex and shades between the colours; PDFium shades
// between the inputs and runs the function at every pixel. A function that
// is white at 0 and at 1 and black at a half, over vertices that are all 0
// or 1, is white on the signing page and has a black bar across it in
// Chrome: no jump anywhere, and every vertex white.
describe('a mesh shading\'s function must be a straight line between the vertices of each figure', () => {
  const TENT = { FunctionType: 3, Domain: [0, 1], Bounds: [0.5], Encode: [0, 1, 0, 1], Functions: [exponential([1], [0]), exponential([0], [1])] };
  const RAMP = exponential([1], [0]);
  const ENDS = [[0], [255]];
  /** A lattice (type 5) of two rows of vertices across the square, with the values `values` along each. */
  const lattice = (values: number[], fn: unknown, extra: Record<string, unknown> = {}) => (doc: PDFDocument) => {
    const bytes: number[] = [];
    for (const y of [100, 300]) {
      values.forEach((value, i) => {
        const [X, Y] = [Math.round(((100 + (200 * i) / (values.length - 1)) / 600) * 65535), Math.round((y / 800) * 65535)];
        bytes.push(X >> 8, X & 255, Y >> 8, Y & 255, value);
      });
    }
    return stream(doc, new Uint8Array(bytes), {
      ShadingType: 5, BitsPerCoordinate: 16, BitsPerComponent: 8, VerticesPerRow: values.length, ColorSpace: 'DeviceGray', Decode: [0, 600, 0, 800, 0, 1], Function: fn, ...extra,
    });
  };
  /** A free-form mesh (type 4) of the vertices `vertices`, each a flag and a value, laid round the square. */
  const triangles = (vertices: number[][], fn: unknown, extra: Record<string, unknown> = {}) => (doc: PDFDocument) => {
    const bytes = vertices.flatMap(([flag, value], i) => {
      const [x, y] = [[100, 100], [300, 100], [300, 300], [100, 300]][i % 4]!;
      const [X, Y] = [Math.round((x! / 600) * 65535), Math.round((y! / 800) * 65535)];
      return [flag!, X >> 8, X & 255, Y >> 8, Y & 255, value!];
    });
    return stream(doc, new Uint8Array(bytes), {
      ShadingType: 4, BitsPerCoordinate: 16, BitsPerComponent: 8, BitsPerFlag: 8, ColorSpace: 'DeviceGray', Decode: [0, 600, 0, 800, 0, 1], Function: fn, ...extra,
    });
  };
  const steps = (count: number) => Array.from({ length: count + 1 }, (_unused, i) => Math.round((255 * i) / count));

  it.each<[string, ColourCase, RegExp]>([
    ['a free-form mesh (type 4)', shadingCase(meshShading(ENDS, { Function: TENT })), /runs at the vertices alone/],
    ['a lattice (type 5)', shadingCase(meshShading(ENDS, { Function: TENT }, 5)), /runs at the vertices alone/],
    ['a Coons patch mesh (type 6), through a pattern', shadingPatternCase(meshShading(ENDS, { Function: TENT }, 6)), /runs at the vertices alone/],
    ['a triangle that shares two vertices with the one before', shadingCase(triangles([[0, 0], [0, 0], [0, 0], [1, 255]], TENT)), /runs at the vertices alone/],
    ['a lattice whose cells are a third of the function\'s inputs wide', shadingCase(lattice(steps(3), TENT)), /runs at the vertices alone/],
    ['a function that is a curve, over the whole of it', shadingCase(meshShading(ENDS, { Function: { ...RAMP, N: 2 } })), /runs at the vertices alone/],
    ['a sampled function with a peak between the vertices', shadingCase((doc) => meshShading(ENDS, {
      Function: stream(doc, new Uint8Array([255, 0, 255]), { FunctionType: 0, BitsPerSample: 8, Domain: [0, 1], Range: [0, 1], Size: [3] }),
    })(doc)), /runs at the vertices alone/],
    // A straight line of inks is no straight line of colours: pdf.js shades between the colours of the vertices.
    ['a straight line in /DeviceCMYK', shadingCase(meshShading(ENDS, { ColorSpace: 'DeviceCMYK', Function: exponential([0, 0, 0, 0], [0, 0, 0, 1]) })), /runs at the vertices alone/],
    // A calculator function is not followed between its inputs.
    ['a calculator function that is not one colour', shadingCase((doc) => meshShading(ENDS, { Function: calculator(doc, '{ 1 exch sub }') })(doc)), /runs at the vertices alone/],
    // Data the two read to different figures: pdf.js reads on where PDFium stops.
    ['a triangle whose flag is 3', shadingCase(triangles([[0, 0], [0, 0], [0, 0], [3, 0]], RAMP)), /flag that is not 0, 1 or 2/],
    ['a first triangle that shares its vertices', shadingCase(triangles([[1, 0], [0, 0], [0, 0]], RAMP)), /flag that is not 0, 1 or 2/],
    ['a triangle of two vertices', shadingCase(triangles([[0, 0], [0, 0]], RAMP)), /fewer than three vertices/],
    ['a vertex cut short', shadingCase((doc) => stream(doc, new Uint8Array(15), {
      ShadingType: 4, BitsPerCoordinate: 16, BitsPerComponent: 8, BitsPerFlag: 8, ColorSpace: 'DeviceGray', Decode: [0, 600, 0, 800, 0, 1], Function: RAMP,
    })), /ends inside a vertex/],
    ['patches that do not fill whole bytes', shadingCase(meshShading(ENDS, { Function: RAMP, BitsPerFlag: 4 }, 6)), /do not fill whole bytes/],
  ])('refuses %s', async (_name, build, message) => {
    expect(await upload(build)).toEqual(REFUSED);
    expect(await meshesDrawAlike(build)).toMatch(message);
    // The vertices are data: the dictionary rules, which every seal runs, do not read them.
    expect(await drawsAlike(build)).toBe('ok');
    expect(await sealRefused(await colourPdf(build))).toBe(true);
  });

  it.each<[string, ColourCase]>([
    ['a function that is a straight line, in a free-form mesh', shadingCase(meshShading(ENDS, { Function: RAMP }))],
    ['the same in a lattice', shadingCase(meshShading(ENDS, { Function: RAMP }, 5))],
    ['the same in a Coons patch mesh', shadingCase(meshShading(ENDS, { Function: RAMP }, 6))],
    ['a straight line for each component of /DeviceRGB', shadingCase(meshShading(ENDS, { ColorSpace: 'DeviceRGB', Function: [RAMP, RAMP, RAMP] }))],
    // pgfplots' `surf, shader=interp`: a colour map of straight parts, over cells much narrower than a part.
    ['a lattice of 16 cells across a colour map of two straight parts', shadingCase(lattice(steps(16), TENT))],
    ['triangles that share vertices, each over a sixteenth of such a map', shadingCase(triangles([[0, 96], [0, 112], [0, 104], [1, 120], [2, 112]], TENT))],
    ['one colour in /DeviceCMYK', shadingCase(meshShading(ENDS, { ColorSpace: 'DeviceCMYK', Function: exponential([0, 0, 0, 1], [0, 0, 0, 1]) }))],
    ['a calculator function that is one colour', shadingCase((doc) => meshShading(ENDS, { Function: calculator(doc, '{ pop 0 }') })(doc))],
  ])('accepts %s', async (_name, build) => {
    expect((await upload(build)).ok).toBe(true);
    expect(await sealRefused(await colourPdf(build))).toBe(false);
  });
});

// A colour that comes from somewhere other than an operand (a shading's
// function, a mesh's /Decode, a /Background, an uncoloured pattern's
// colour) is held to what an operand in the same space is held to. Each
// attack was drawn in pdf.js 4.10.38 in Chromium and in PDFium.
describe('a shading\'s colours are held to what its colour space takes', () => {
  /** A spot colour whose tint transform squares the tint: -1 is white to pdf.js, and black once PDFium has brought it to 0. */
  const SQUARED = separation({ ...exponential([0], [1]), N: 2 });
  const SRGB = calRgb();
  const INDEXED = (doc: PDFDocument) => ['Indexed', 'DeviceGray', 1, stream(doc, new Uint8Array([0, 255]))];
  const LAB = ['Lab', { WhitePoint: [0.9505, 1, 1.089] }];
  /** An axial pattern that reaches nowhere: all of the square is the /Background `colour`, in a space of `components` components. */
  const background = (space: unknown, components: number, colour: unknown) => shadingPatternCase((doc) => axialShading({
    ColorSpace: typeof space === 'function' ? (space as (d: PDFDocument) => unknown)(doc) : space,
    Coords: [0, 0, 1, 0], Extend: [PDFBool.False, PDFBool.False], Background: colour,
    Function: exponential(Array<number>(components).fill(0), Array<number>(components).fill(0)),
  })(doc));

  it.each<[string, ColourCase, RegExp]>([
    // A function's results.
    ['an axial shading whose function gives a /Separation space the tint -1', shadingPatternCase(axialShading({ ColorSpace: SQUARED, Function: exponential([-1], [-1]) })), /function gives a colour outside/],
    ['one that gives it a tint of 1.5 at its far end', shadingCase(axialShading({ ColorSpace: SQUARED, Function: exponential([0], [1.5]) })), /function gives a colour outside/],
    ['one that gives a /CalRGB space components past 0 to 1', shadingCase(axialShading({ ColorSpace: SRGB, Function: exponential([3, -2, 0.5], [3, -2, 0.5]) })), /function gives a colour outside/],
    ['a function for each component, one of them past 1', shadingCase(axialShading({ ColorSpace: SRGB, Function: [exponential([0], [1]), exponential([0], [2]), exponential([0], [1])] })), /function gives a colour outside/],
    ['an axial shading in an /Indexed space, in which PDFium paints none', shadingCase((doc) => axialShading({ ColorSpace: INDEXED(doc), Function: exponential([1], [1]) })(doc)), /Indexed colour space, in which PDFium paints none/],
    ['a mesh whose function gives a /Separation space the tint -1', shadingCase(meshShading([[0]], { ColorSpace: SQUARED, Function: exponential([-1], [-1]) })), /function gives a colour outside/],
    // A mesh's /Decode.
    ['a mesh whose /Decode gives a /Separation space the tint -1', shadingCase(meshShading([[0]], { ColorSpace: SQUARED, Decode: [0, 600, 0, 800, -1, 0] })), /Decode gives a colour outside/],
    ['a mesh whose /Decode gives a /CalRGB space components past 0 to 1', shadingCase(meshShading([[0, 0, 0]], { ColorSpace: SRGB, Decode: [0, 600, 0, 800, 3, 3, -2, -2, 0.5, 0.5] })), /Decode gives a colour outside/],
    ['a mesh whose /Decode makes fractions of an /Indexed space\'s indices', shadingCase((doc) => meshShading([[128]], { ColorSpace: INDEXED(doc), Decode: [0, 600, 0, 800, 0, 1] })(doc)), /makes fractions of its indices/],
    // pdf.js bounds a colour at each vertex and shades between, PDFium shades and bounds each pixel.
    ['a mesh whose function is a straight line from 0 to 20 in /DeviceGray', shadingCase(meshShading([[0], [255]], { Function: exponential([0], [20]) })), /function gives a colour outside/],
    ['one from -10 to 1', shadingCase(meshShading([[0], [255]], { Function: exponential([-10], [1]) })), /function gives a colour outside/],
    ['one that ends at 1.2', shadingCase(meshShading([[0], [255]], { Function: exponential([0], [1.2]) })), /function gives a colour outside/],
    ['the same in /DeviceRGB, under a /Range that takes it in', shadingCase(meshShading([[0], [255]], { ColorSpace: 'DeviceRGB', Function: { ...exponential([0, 0, 0], [20, 20, 20]), Range: [0, 20, 0, 20, 0, 20] } })), /function gives a colour outside/],
    ['a sampled function whose /Range runs to 20', shadingCase((doc) => meshShading([[0], [255]], {
      Function: stream(doc, new Uint8Array([0, 255]), { FunctionType: 0, BitsPerSample: 8, Domain: [0, 1], Range: [0, 20], Size: [2] }),
    })(doc)), /function gives a colour outside/],
    ['a mesh with no function whose /Decode runs to 20', shadingCase(meshShading([[0], [255]], { Decode: [0, 600, 0, 800, 0, 20] })), /Decode gives a colour outside/],
    // A /Background is never an operand.
    ['a /Background of the tint -1 in a /Separation space', background(SQUARED, 1, [-1]), /Background is a colour outside/],
    ['a /Background past 0 to 1 in a /CalRGB space', background(SRGB, 3, [3, -2, 0.5]), /Background is a colour outside/],
    ['a /Background of one number in /DeviceRGB, red to pdf.js and none to PDFium', background('DeviceRGB', 3, [1]), /Background is not a number for each component/],
    ['an empty /Background', background('DeviceRGB', 3, []), /Background is not a number for each component/],
    ['a /Background of three numbers in /DeviceCMYK', background('DeviceCMYK', 4, [0, 0, 0]), /Background is not a number for each component/],
    ['a /Background that holds a name', background('DeviceGray', 1, [PDFName.of('x')]), /Background is not a number for each component/],
    ['a /Lab /Background the two paint far apart', background(LAB, 3, [50, 0, -300]), /Background is a \/Lab colour/],
    ['a /Lab /Background past a narrow /Range', background(['Lab', { WhitePoint: [0.9505, 1, 1.089], Range: [0, 0, 0, 0] }], 3, [50, 120, 0]), /Background is a \/Lab colour/],
    // A shading of no kind: pdf.js paints its hot-pink placeholder, PDFium nothing.
    ['a shading with no /ShadingType, painted with `sh`', shadingCase(axialShading({ ShadingType: undefined })), /has no \/ShadingType/],
    ['one whose /ShadingType is a null', shadingCase(axialShading({ ShadingType: null })), /has no \/ShadingType/],
    ['one that a pattern paints with', shadingPatternCase(axialShading({ ShadingType: undefined })), /has no \/ShadingType/],
    ['one with none of a shading\'s keys', shadingPatternCase(() => ({})), /has no \/ShadingType/],
  ])('refuses %s', async (_name, build, message) => {
    expect(await upload(build)).toEqual(REFUSED);
    expect(await drawsAlike(build)).toMatch(message);
    // Each is a dictionary rule: it reaches a stored copy of any version, at every seal.
    expect(await sealRefused(await colourPdf(build))).toBe(true);
  });

  it.each<[string, ColourCase]>([
    ['an axial shading in a /Separation space, its tints from 0 to 1', shadingCase(axialShading({ ColorSpace: SQUARED, Function: exponential([0], [1]) }))],
    ['one in a /CalRGB space, its components from 0 to 1', shadingCase(axialShading({ ColorSpace: SRGB, Function: exponential([0, 0, 0], [1, 1, 1]) }))],
    ['a function past 0 to 1 in a device space, where both bound each pixel', shadingCase(axialShading({ Function: exponential([-1], [2]) }))],
    ['a mesh in a /Separation space with the default /Decode', shadingCase(meshShading([[0]], { ColorSpace: SQUARED }))],
    ['a mesh whose function runs from 0 to 1', shadingCase(meshShading([[0], [255]], { Function: exponential([0], [1]) }))],
    ['a /Background of a gray', background('DeviceGray', 1, [0.5])],
    ['a /Background of a tint from 0 to 1', background(SQUARED, 1, [1])],
    ['a /Lab /Background both paint alike', background(LAB, 3, [50, 10, 10])],
  ])('accepts %s', async (_name, build) => {
    expect((await upload(build)).ok).toBe(true);
    expect(await drawsAlike(build)).toBe('ok');
  });
});

describe('a shading whose /Coords hold a whole number past what PDFium reads', () => {
  // WeasyPrint writes `radial-gradient(100px 0px at center, #fff, #990)`
  // as a radial shading centred 2500000000000000 units away, which PDFium
  // reads as 0 and pdf.js as written, and paints it through
  // `1 0 0 0. 0 0 cm`, a matrix of no area: nothing is painted in either.
  const far = (extra: Record<string, unknown> = {}) => axialShading({
    ShadingType: 3, ColorSpace: 'DeviceRGB', Coords: [150, 2500000000000000, 0, 150, 2500000000000000, 10000000],
    Function: exponential([1, 1, 1], [0.6, 0.6, 0]), ...extra,
  });
  const painted = (content: string, shading = far()): ColourCase => (doc) => ({ content, resources: { Shading: { s0: shading(doc) } } });
  const inForm = (content: string): ColourCase => (doc) => ({
    content: '/x0 Do',
    resources: { XObject: { x0: stream(doc, content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Resources: { Shading: { s0: far()(doc) } } }) } },
  });

  it.each<[string, ColourCase]>([
    ['painted through `1 0 0 0. 0 0 cm` in a form, as WeasyPrint writes it', inForm('1 0 0 0. 0 0 cm\n/s0 sh')],
    ['painted through such a matrix in a page', painted('q 1 0 0 0 0 0 cm /s0 sh Q')],
    ['listed and never painted', painted('0 g 100 100 200 200 re f')],
  ])('accepts one %s', async (_name, build) => {
    expect((await upload(build)).ok).toBe(true);
    expect(await sealRefused(await colourPdf(build))).toBe(false);
  });

  it.each<[string, ColourCase]>([
    // pdf.js paints its last colour all over, PDFium the first.
    ['painted through the page\'s own matrix', painted('/s0 sh')],
    ['painted through a matrix that scales', painted('q 2 0 0 2 0 0 cm /s0 sh Q')],
    ['painted after the matrix of no area is restored', painted('q 1 0 0 0 0 0 cm Q /s0 sh')],
    ['painted in a form through a matrix with an area', inForm('1 0 0 1 0 0 cm /s0 sh')],
  ])('refuses one %s, at upload and where an older copy is sealed', async (_name, build) => {
    expect(await upload(build)).toEqual(REFUSED);
    const doc = await colourDocument(build);
    expect(() => assertShadingCoordsInReach(doc)).toThrow(/paints with sh a shading whose \/Coords/);
    expect(await sealRefused(await colourPdf(build))).toBe(true);
  });

  it('refuses one a pattern paints with, at every seal', async () => {
    const build = shadingPatternCase(far());
    expect(await upload(build)).toEqual(REFUSED);
    expect(await drawsAlike(build)).toMatch(/whole number is past what PDFium reads/);
    expect(await sealRefused(await colourPdf(build))).toBe(true);
  });
});

describe('an axial or radial shading\'s colour space is one both viewers build without the content\'s resources', () => {
  // pdf.js looks a shading's /ColorSpace name up in the /ColorSpace
  // resources of the content that paints with it; PDFium loads a shading's
  // space with no resources, finds no such name, and paints nothing. A
  // white shading in `/CS0` hides a clause from the signer alone.
  const named = (extra: Record<string, unknown> = {}) => axialShading({ ColorSpace: 'CS0', Function: exponential([1], [1]), ...extra });
  const withSpace = (build: ColourCase, space: unknown = ['DeviceGray']): ColourCase => (doc) => {
    const parts = build(doc);
    return { ...parts, resources: { ...parts.resources, ColorSpace: { CS0: space } } };
  };
  it.each<[string, ColourCase]>([
    ['an axial shading in /CS0, painted with `sh`', withSpace(shadingCase(named()))],
    ['one a pattern paints with', withSpace(shadingPatternCase(named()))],
    ['one whose /CS0 is /DeviceRGB', withSpace(shadingCase(named({ Function: exponential([1, 1, 1], [1, 1, 1]) })), ['DeviceRGB'])],
    ['a radial shading in /CS0', withSpace(shadingCase(named({ ShadingType: 3, Coords: [200, 200, 0, 200, 200, 300] })))],
    ['one in a name no resources hold', shadingCase(named())],
    ['one in /Pattern', shadingCase(named({ ColorSpace: 'Pattern' }))],
    // Both read an inline image's abbreviation as gray here; no producer writes one in a shading, and it is refused with the names.
    ['one in /G', shadingCase(named({ ColorSpace: 'G' }))],
    ['one with no /ColorSpace', shadingCase(named({ ColorSpace: undefined }))],
  ])('refuses %s', async (_name, build) => {
    expect(await upload(build)).toEqual(REFUSED);
    expect(await drawsAlike(build)).toMatch(/colour space is not one viewers build alike/);
    // A dictionary rule: it reaches a stored copy of any version, at every seal.
    expect(await sealRefused(await colourPdf(build))).toBe(true);
  });

  it.each<[string, ColourCase]>([
    ['/DeviceGray', shadingCase(named({ ColorSpace: 'DeviceGray' }))],
    ['[/DeviceGray]', shadingCase(named({ ColorSpace: ['DeviceGray'] }))],
    ['a space by reference', shadingCase((doc) => named({ ColorSpace: doc.context.register(doc.context.obj(['DeviceGray'])) })(doc))],
  ])('accepts one in %s', async (_name, build) => {
    expect((await upload(build)).ok).toBe(true);
    expect(await drawsAlike(build)).toBe('ok');
  });
});

describe('a shading\'s colours in a profile\'s space, as a copy of an earlier version keeps it', () => {
  // An upload's /ICCBased space becomes the device space before any check,
  // where both viewers bound a colour alike. A stored copy of version 5
  // keeps the profile: PDFium runs a colour past 0 to 1 through it as it
  // is (1.5 comes out mid-gray, -1 yellow), pdf.js bounds it first.
  const inProfile = (extra: Record<string, unknown>): ColourCase =>
    shadingCase((doc) => axialShading({ ColorSpace: iccBased(doc, rgbProfile(), 3), ...extra })(doc));
  const asBackground = (colour: number[]): ColourCase => shadingPatternCase((doc) => axialShading({
    ColorSpace: iccBased(doc, rgbProfile(), 3), Coords: [0, 0, 1, 0], Extend: [PDFBool.False, PDFBool.False], Background: colour,
    Function: exponential([0, 0, 0], [0, 0, 0]),
  })(doc));
  it.each<[string, ColourCase, RegExp]>([
    ['a function that gives 1.5 for each component', inProfile({ Function: exponential([1.5, 1.5, 1.5], [1.5, 1.5, 1.5]) }), /function gives a colour outside/],
    ['one that gives -1', inProfile({ Function: exponential([-1, -1, -1], [-1, -1, -1]) }), /function gives a colour outside/],
    ['one that ends at 1.004', inProfile({ Function: exponential([1, 1, 1], [1.004, 1.004, 1.004]) }), /function gives a colour outside/],
    ['a function for each component, one of them past 1', inProfile({ Function: [exponential([0], [1]), exponential([0], [1.25]), exponential([0], [1])] }), /function gives a colour outside/],
    ['a /Background of 1.5', asBackground([1.5, 1.5, 1.5]), /Background is a colour outside/],
    ['a gray profile\'s space given 1.5', shadingCase((doc) => axialShading({ ColorSpace: iccBased(doc, grayProfile(), 1), Function: exponential([1.5], [1.5]) })(doc)), /function gives a colour outside/],
  ])('refuses %s in a stored copy, at every seal', async (_name, build, message) => {
    expect(await drawsAlike(build)).toMatch(message);
    expect(await sealRefused(await colourPdf(build))).toBe(true);
    // The upload is taken: its copy holds the device space.
    expect((await upload(build)).ok).toBe(true);
  });

  it.each<[string, ColourCase]>([
    ['a function from 0 to 1', inProfile({ Function: exponential([0, 0, 0], [1, 1, 1]) })],
    ['a /Background of a mid-gray', asBackground([0.5, 0.5, 0.5])],
  ])('seals a copy with %s', async (_name, build) => {
    expect(await drawsAlike(build)).toBe('ok');
    expect(await sealRefused(await colourPdf(build))).toBe(false);
  });
});

describe('a whole number where `cs` takes a name, as LaTeX\'s colorspace package writes a spot colour at full tint', () => {
  // `\color{P185C!100}` comes out as `0 cs 0 CS 1 sc 1 SC` after `0 g 0 G`:
  // both viewers paint the rule white. Inside `\color{red}` the same bug
  // comes out as `1 cs 1 CS 1 sc 1 SC` after `1 0 0 rg 1 0 0 RG`: white to
  // pdf.js, red in PDFium, with the text after it.
  const SPOT = (doc: PDFDocument) => ({ ColorSpace: { 'PANTONE P185C': separation(calculator(doc, '{ dup 0 mul exch dup 0.87 mul exch dup 0.85 mul exch 0 mul }', 4), 'DeviceCMYK') } });
  const page = (operators: string, resources: (doc: PDFDocument) => Record<string, unknown> = SPOT): ColourCase => (doc) =>
    ({ content: `${operators} ${FILL_SQUARE}`, resources: resources(doc) });

  it.each<[string, ColourCase]>([
    ['after `0 g 0 G`', page('0 g 0 G 0 cs 0 CS 1 sc 1 SC')],
    ['at the start of a page', page('0 cs 0 CS 1 sc 1 SC')],
    ['in a form run in /DeviceGray', (doc) => ({
      content: '0 g /F0 Do',
      resources: { XObject: { F0: stream(doc, `0 cs 1 sc ${FILL_SQUARE}`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Resources: SPOT(doc) }) } },
    })],
  ])('accepts it %s, and paints white as PDFium does', async (_name, build) => {
    const { bytes } = ok(await upload(build));
    expect(await ink(bytes)).toBe(0);
    expect(await sealRefused(await colourPdf(build))).toBe(false);
  });

  it.each<[string, ColourCase]>([
    ['after `1 0 0 rg 1 0 0 RG`', page('1 0 0 rg 1 0 0 RG 1 cs 1 CS 1 sc 1 SC')],
    ['after `0 0 0 1 k`', page('0 0 0 1 k 0 cs 1 sc')],
    ['in a spot colour\'s space', page('/PANTONE#20P185C cs 1 scn 0 cs 1 sc')],
    ['in a form run in /DeviceRGB', (doc) => ({
      content: '0 0 1 rg /F0 Do',
      resources: { XObject: { F0: stream(doc, `0 cs 1 sc ${FILL_SQUARE}`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Resources: SPOT(doc) }) } },
    })],
    ['where the resources hold a space under the empty name, which PDFium finds', page('0 cs 1 sc', () => ({ ColorSpace: { '': 'DeviceRGB' } }))],
    ['where the resources hold a space named /0', page('0 cs 1 sc', () => ({ ColorSpace: { 0: 'DeviceRGB' } }))],
    ['in a page with no /ColorSpace resources to look in', page('0 cs 1 sc', () => ({}))],
    ['as a fraction', page('0.5 cs 1 sc')],
  ])('refuses it %s, at upload and where an older copy is sealed', async (_name, build) => {
    expect(await upload(build)).toEqual(REFUSED);
    expect(await sealRefused(await colourPdf(build))).toBe(true);
  });
});

// An uncoloured tiling pattern is painted in a colour of the space under
// its /Pattern space, given before the pattern's name. pdf.js converts it
// as it is; PDFium bounds a tint and drops an index that is none.
describe('the colour an uncoloured tiling pattern is given is held to the space under its /Pattern space', () => {
  const CELL = { Type: 'Pattern', PatternType: 1, PaintType: 2, TilingType: 1, BBox: [0, 0, 10, 10], XStep: 10, YStep: 10, Resources: {} };
  const painted = (base: (doc: PDFDocument) => unknown, operands: string): ColourCase => (doc) => ({
    content: `/CS0 cs ${operands} /P0 scn ${FILL_SQUARE}`,
    resources: { ColorSpace: { CS0: ['Pattern', base(doc)] }, Pattern: { P0: stream(doc, '0 0 10 10 re f', CELL) } },
  });
  const SQUARED = () => separation({ ...exponential([0], [1]), N: 2 });

  it.each<[string, ColourCase]>([
    ['a tint of -1, white on the signing page and black in Chrome', painted(SQUARED, '-1')],
    ['an index past an /Indexed space\'s highest', painted((doc) => ['Indexed', 'DeviceGray', 1, stream(doc, new Uint8Array([0, 255]))], '5')],
    ['an index that is no whole number', painted((doc) => ['Indexed', 'DeviceGray', 1, stream(doc, new Uint8Array([0, 255]))], '0.6')],
    ['a /Lab colour past a narrow /Range', painted(() => ['Lab', { WhitePoint: [0.9505, 1, 1.089], Range: [0, 0, 0, 0] }], '50 120 0')],
    ['a /CalRGB colour past 0 to 1', painted(() => calRgb(), '3 -2 0.5')],
    ['one number for /DeviceRGB', painted(() => 'DeviceRGB', '0.5')],
    ['a name where a number belongs', painted(() => 'DeviceGray', '/x')],
  ])('refuses %s', async (_name, build) => {
    expect(await upload(build)).toEqual(REFUSED);
    expect(await sealRefused(await colourPdf(build))).toBe(true);
  });

  it.each<[string, ColourCase]>([
    ['a gray', painted(() => 'DeviceGray', '0.5')],
    ['a tint from 0 to 1', painted(SQUARED, '0.5')],
    ['three numbers for /DeviceRGB', painted(() => 'DeviceRGB', '1 0 0')],
  ])('accepts %s', async (_name, build) => {
    expect((await upload(build)).ok).toBe(true);
  });

  it('still refuses a pattern\'s name given a space that is no pattern space', async () => {
    expect(await upload((doc) => ({ content: `/DeviceRGB cs 1 0 0 /P0 scn ${FILL_SQUARE}`, resources: { Pattern: { P0: stream(doc, '0 0 10 10 re f', CELL) } } })))
      .toEqual(REFUSED);
  });
});

describe('a mesh\'s function in a profile\'s gray or RGB, as a copy of an earlier version keeps it', () => {
  const ENDS = [[0], [255]];
  const inProfile = (profile: () => Uint8Array, components: number, fn: unknown): ColourCase =>
    shadingCase((doc) => meshShading(ENDS, { ColorSpace: iccBased(doc, profile(), components), Function: fn })(doc));
  // An upload's profile becomes the device space before any check; a
  // stored copy of version 5 keeps it, and a profile that passes shifts a
  // straight line of colours no more than it shifts a flat fill.
  it.each<[string, ColourCase]>([
    ['a straight line in an sRGB profile\'s space', inProfile(() => rgbProfile(), 3, exponential([0, 0, 0], [1, 1, 1]))],
    ['a straight line in a gray profile\'s space', inProfile(() => grayProfile(), 1, exponential([0], [1]))],
  ])('takes %s', async (_name, build) => {
    expect(await meshesDrawAlike(build)).toBe('ok');
    expect((await upload(build)).ok).toBe(true);
    expect(await sealRefused(await colourPdf(build))).toBe(false);
  });

  it('still holds a function that bends, and a straight line in a CMYK profile\'s space', async () => {
    const tent = { FunctionType: 3, Domain: [0, 1], Bounds: [0.5], Encode: [0, 1, 0, 1], Functions: [exponential([1], [0]), exponential([0], [1])] };
    expect(await meshesDrawAlike(inProfile(() => grayProfile(), 1, tent))).toMatch(/runs at the vertices alone/);
    expect(await meshesDrawAlike(inProfile(() => cmykProfile(), 4, exponential([0, 0, 0, 0], [0, 0, 0, 1])))).toMatch(/runs at the vertices alone/);
  });
});

describe('a colour space pdf.js cannot resolve, or operands it does not take, is refused', () => {
  it.each<[string, ColourCase]>([
    ['`cs` naming no space, then `1 sc`: gray in pdf.js, no change in PDFium', () => ({ content: `0 0 0 rg /Nope cs 1 sc ${FILL_SQUARE}`, resources: {} })],
    ['`cs` naming no space, then `1 0 0 sc`', () => ({ content: `0 0 0 rg /Nope cs 1 0 0 sc ${FILL_SQUARE}`, resources: {} })],
    ['`CS` naming no space', () => ({ content: `0 0 0 RG /Nope CS 1 SC 100 100 200 200 re S`, resources: {} })],
    ['an /ICCBased space with /N 5', (doc) => ({ content: `0 0 0 rg /CS0 cs 1 sc ${FILL_SQUARE}`, resources: { ColorSpace: { CS0: iccBased(doc, rgbProfile(), 5) } } })],
    ['a space of an unknown family', () => ({ content: `0 0 0 rg /CS0 cs 1 sc ${FILL_SQUARE}`, resources: { ColorSpace: { CS0: ['Foo'] } } })],
    ['`/DeviceRGB cs 1 sc`: red in pdf.js, black in PDFium', () => ({ content: `0 0 0 rg /DeviceRGB cs 1 sc ${FILL_SQUARE}`, resources: {} })],
    ['`/DeviceGray cs 1 0 0 sc`', () => ({ content: `0 g /DeviceGray cs 1 0 0 sc ${FILL_SQUARE}`, resources: {} })],
    ['`1 0 0 sc` in the initial space', () => ({ content: `1 0 0 sc ${FILL_SQUARE}`, resources: {} })],
    ['`/G cs`, a device space to pdf.js alone', () => ({ content: `1 g /G cs 0 sc ${FILL_SQUARE}`, resources: {} })],
    ['a pattern name as a gray colour', () => ({ content: `0 g /P0 scn ${FILL_SQUARE}`, resources: {} })],
    ['a short `sc` in a form that inherits /DeviceRGB', (doc) => ({
      content: '0 0 0 rg /DeviceRGB cs /F0 Do',
      resources: { XObject: { F0: stream(doc, `1 sc ${FILL_SQUARE}`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800] }) } },
    })],
    ['a named space only the caller\'s resources hold, in a form with its own', (doc) => ({
      content: '/F0 Do',
      resources: {
        ColorSpace: { CS0: ['DeviceRGB'] },
        XObject: { F0: stream(doc, `/CS0 cs 0 0 0 sc ${FILL_SQUARE}`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Resources: {} }) },
      },
    })],
    ['a tint of 2 in a /Separation space, which only PDFium clamps', spaceFill(() => separation(exponential([1], [0.5])), '/CS0 cs 2 scn')],
    ['an index past an /Indexed space\'s highest', spaceFill(() => ['Indexed', 'DeviceGray', 1, PDFHexString.of('FF00')], '/CS0 cs 5 sc')],
    ['a fractional index, which pdf.js rounds and PDFium truncates', spaceFill(() => ['Indexed', 'DeviceGray', 1, PDFHexString.of('FF00')], '/CS0 cs 0.6 sc')],
    // pdf.js (255, 0, 0), PDFium (0, 0, 0): each looks /CS0 up in the page's resources, and only pdf.js reads `1 sc` as red.
    ['a named space in a Type3 glyph whose font has no /Resources', (doc) => ({
      content: 'BT /F3 200 Tf 100 100 Td (a) Tj ET',
      resources: { ColorSpace: { CS0: ['DeviceRGB'] }, Font: { F3: type3Font(doc, '1000 0 d0 /CS0 cs 1 sc 0 0 1000 1000 re f', { Widths: [1000], Resources: undefined }) } },
    })],
    ['a Type3 glyph that gives a space it set itself more operands than it takes', (doc) => ({
      content: 'BT /F3 200 Tf 100 100 Td (a) Tj ET',
      resources: { Font: { F3: type3Font(doc, '1000 0 d0 /DeviceGray cs 0 1 1 sc 0 0 1000 1000 re f', { Widths: [1000] }) } },
    })],
    ['one that does so after `g`', (doc) => ({
      content: 'BT /F3 200 Tf 100 100 Td (a) Tj ET',
      resources: { Font: { F3: type3Font(doc, '1000 0 d0 0 g 0 1 1 sc 0 0 1000 1000 re f', { Widths: [1000] }) } },
    })],
    ['one that gives the space it starts in no operand, or a name', (doc) => ({
      content: 'BT /F3 200 Tf 100 100 Td (a) Tj ET',
      resources: { Font: { F3: type3Font(doc, '1000 0 d0 0 0 /P0 scn 0 0 1000 1000 re f', { Widths: [1000] }) } },
    })],
    // PDFium keeps an operator's last 16 operands, pdf.js all of them, so the first is another.
    ['one that gives it more operands than any device colour has', (doc) => ({
      content: 'BT /F3 200 Tf 100 100 Td (a) Tj ET',
      resources: { Font: { F3: type3Font(doc, `1000 0 d0 1 ${'0 '.repeat(16)}scn 0 0 1000 1000 re f`, { Widths: [1000] }) } },
    })],
    ['a tiling pattern\'s cell that gives the space it starts in three operands', (doc) => ({
      content: `/Pattern cs /P0 scn ${FILL_SQUARE}`,
      resources: { Pattern: { P0: stream(doc, '0 0 0 sc 0 0 10 10 re f', { PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 10, 10], XStep: 10, YStep: 10, Resources: {} }) } },
    })],
    // pdf.js (255, 255, 255), PDFium (0, 0, 0): it has only the last 16 operands, too few for the space, and keeps the colour it had.
    ['a /DeviceN colour of 17 inks, more operands than PDFium keeps', (doc) => ({
      content: `/CS0 cs ${'0 '.repeat(17)}scn ${FILL_SQUARE}`,
      resources: {
        ColorSpace: {
          CS0: ['DeviceN', Array.from({ length: 17 }, (_, i) => PDFName.of(`Ink${i}`)), 'DeviceGray', calculator(doc, `{ ${'pop '.repeat(16)}1 exch sub }`, 1, 17)],
        },
      },
    })],
    // pdf.js (0, 0, 0), PDFium (255, 255, 255): of the operands of `sc` PDFium keeps four, too few for the space.
    ['a /DeviceN colour of five inks set with `sc`, of whose operands PDFium keeps four', (doc) => ({
      content: `1 g /CS0 cs 1 1 1 1 1 sc ${FILL_SQUARE}`,
      resources: { ColorSpace: { CS0: ['DeviceN', ['A', 'B', 'C', 'D', 'E'].map((ink) => PDFName.of(ink)), 'DeviceGray', calculator(doc, '{ pop pop pop pop 1 exch sub }', 1, 5)] } },
    })],
    ['the same for the stroke, with `SC`', (doc) => ({
      content: '1 G /CS0 CS 1 1 1 1 1 SC 100 100 200 200 re S',
      resources: { ColorSpace: { CS0: ['DeviceN', ['A', 'B', 'C', 'D', 'E'].map((ink) => PDFName.of(ink)), 'DeviceGray', calculator(doc, '{ pop pop pop pop 1 exch sub }', 1, 5)] } },
    })],
    // pdf.js (135, 121, 118), PDFium (255, 249, 245): pdf.js brings a /CalRGB component back within 0 to 1 first.
    ['a /CalRGB colour with a component above 1', spaceFill(() => calRgb(), '/CS0 cs 5 5 5 sc')],
    ['a /CalRGB colour with a component below 0', spaceFill(() => calRgb(), '/CS0 cs -1 0 0 sc')],
    // pdf.js (255, 255, 255), PDFium (0, 255, 0): pdf.js brings a* and b* back within the space's /Range.
    ['a /Lab colour whose a* lies outside the space\'s /Range', spaceFill(() => ['Lab', { WhitePoint: [0.9505, 1, 1.089], Range: [0, 0, 0, 0] }], '/CS0 cs 100 -500 200 sc')],
    ['a /Lab colour whose b* lies outside a narrow /Range', spaceFill(() => ['Lab', { WhitePoint: [0.9505, 1, 1.089], Range: [-10, 10, -10, 10] }], '/CS0 cs 60 5 -90 sc')],
    ['a /Lab colour far outside the default /Range', spaceFill(() => ['Lab', { WhitePoint: [0.9505, 1, 1.089] }], '/CS0 cs 50 0 -180 sc')],
    // Numbers all within 0 to 1 are next to black only where the /Range takes them in: pdf.js brings
    // a* and b* to -100 here and paints (0, 49, 142), PDFium, which reads no /Range, (3, 3, 3).
    ['a /Lab colour of numbers within 0 to 1 under a /Range that does not take them in', spaceFill(() => ['Lab', { WhitePoint: [0.9505, 1, 1.089], Range: [-100, -100, -100, -100] }], '/CS0 cs 1 0 0 sc')],
    ['the same under a /Range of 100 alone', spaceFill(() => ['Lab', { WhitePoint: [0.9505, 1, 1.089], Range: [100, 100, 100, 100] }], '/CS0 cs 0 0 0 sc')],
    ['one that gives the space its full count of operands', (doc) => ({
      content: 'BT /F3 200 Tf 100 100 Td (a) Tj ET',
      resources: { ColorSpace: { CS0: ['DeviceRGB'] }, Font: { F3: type3Font(doc, '1000 0 d0 /CS0 cs 0 0 0 sc 0 0 1000 1000 re f', { Widths: [1000], Resources: undefined }) } },
    })],
    // pdf.js (255, 255, 255), PDFium (0, 0, 0).
    ['an /Indexed space over an /Indexed base', spaceFill(() => ['Indexed', ['Indexed', 'DeviceGray', 0, PDFHexString.of('FF')], 0, PDFHexString.of('00')], '/CS0 cs 0 sc')],
    ['an image in such a space', spaceImage(() => ['Indexed', ['Indexed', 'DeviceGray', 0, PDFHexString.of('00')], 0, PDFHexString.of('00')], [0])],
    // pdf.js black (it reads the missing entry as zeros), PDFium nothing.
    ['an /Indexed lookup string shorter than its highest index needs', spaceFill(() => ['Indexed', 'DeviceGray', 1, PDFHexString.of('FF')], '/CS0 cs 1 sc')],
    ['an /Indexed lookup stream with no data', spaceFill((doc) => ['Indexed', 'DeviceRGB', 0, stream(doc, new Uint8Array(0))], '/CS0 cs 0 sc')],
    ['an /Indexed image whose lookup stream is a byte short', spaceImage((doc) => ['Indexed', 'DeviceRGB', 1, stream(doc, new Uint8Array(5))], [0])],
    ['a short `sc` in a tiling pattern\'s cell', (doc) => ({
      content: `/Pattern cs /P0 scn ${FILL_SQUARE}`,
      resources: { Pattern: { P0: stream(doc, '/DeviceRGB cs 1 sc 0 0 10 10 re f', { PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 10, 10], XStep: 10, YStep: 10, Resources: {} }) } },
    })],
  ])('%s', async (_name, build) => {
    expect(await upload(build)).toEqual(REFUSED);
    expect(await sealRefused(await colourPdf(build))).toBe(true);
  });

  it.each<[string, ColourCase]>([
    ['`/DeviceGray cs 0 sc`', () => ({ content: `1 1 1 rg /DeviceGray cs 0 sc ${FILL_SQUARE}`, resources: {} })],
    ['`0 sc` in the initial space', () => ({ content: `0 sc ${FILL_SQUARE}`, resources: {} })],
    ['a one-element device array, `0 0 0 scn`', spaceFill(() => ['DeviceRGB'], '/CS0 cs 0 0 0 scn')],
    ['a device space under a resource name', () => ({ content: `/CS0 cs 0 0 0 sc ${FILL_SQUARE}`, resources: { ColorSpace: { CS0: 'DeviceRGB' } } })],
    ['an /Indexed colour by its index', spaceFill(() => ['Indexed', ['DeviceRGB'], 1, PDFHexString.of('FFFFFF000000')], '/CS0 cs 1 sc')],
    ['an /Indexed lookup stream longer than it needs', spaceFill((doc) => ['Indexed', 'DeviceRGB', 1, stream(doc, new Uint8Array(9))], '/CS0 cs 1 sc')],
    ['an /Indexed space over a spot colour', spaceFill(() => ['Indexed', separation(exponential([1], [0])), 1, PDFHexString.of('00FF')], '/CS0 cs 1 sc')],
    ['device colours in a Type3 glyph whose font has no /Resources', (doc) => ({
      content: 'BT /F3 200 Tf 100 100 Td (a) Tj ET',
      resources: { Font: { F3: type3Font(doc, '1000 0 d0 /DeviceRGB cs 0 0 0 sc 0 0 1000 1000 re f', { Widths: [1000], Resources: undefined }) } },
    })],
    // Ghostscript writes a coloured glyph so when the page is in an ICC space
    // (-dPDFSETTINGS=/printer): no `cs` in the glyph, and as many operands as
    // the page's space takes. Both viewers start a glyph in /DeviceGray and
    // take the first: pdf.js and PDFium (0, 0, 0).
    ['a Type3 glyph that gives the space it starts in three operands, as Ghostscript writes one under an ICC page space', (doc) => ({
      content: '/DeviceRGB cs 1 0 0 sc BT /F3 200 Tf 100 100 Td (a) Tj ET',
      resources: { Font: { F3: type3Font(doc, '1000 0 d0 0 0.599609 0 scn 0 0 1000 1000 re f', { Widths: [1000] }) } },
    })],
    ['one that does so for stroke and fill, inside `q`, with four', (doc) => ({
      content: 'BT /F3 200 Tf 100 100 Td (a) Tj ET',
      resources: { Font: { F3: type3Font(doc, '1000 0 d0 q 0 1 1 1 SCN 0 0 0 1 sc 0 0 1000 1000 re B Q', { Widths: [1000], Resources: undefined }) } },
    })],
    ['a form such a glyph runs, in the space the glyph started in', (doc) => ({
      content: 'BT /F3 200 Tf 100 100 Td (a) Tj ET',
      resources: {
        Font: {
          F3: type3Font(doc, '1000 0 d0 /X Do', {
            Widths: [1000],
            Resources: { XObject: { X: stream(doc, '0 1 1 scn 0 0 1000 1000 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1000, 1000] }) } },
          }),
        },
      },
    })],
    ['a /DeviceN colour of 16 inks', (doc) => ({
      content: `/CS0 cs ${'1 '.repeat(16)}scn ${FILL_SQUARE}`,
      resources: {
        ColorSpace: {
          CS0: ['DeviceN', Array.from({ length: 16 }, (_, i) => PDFName.of(`Ink${i}`)), 'DeviceGray', calculator(doc, `{ ${'pop '.repeat(15)}1 exch sub }`, 1, 16)],
        },
      },
    })],
    ['a /CalRGB colour', spaceFill(() => calRgb(), '/CS0 cs 0 0 0 sc')],
    ['a /Lab colour, its a* and b* within the /Range', spaceFill(() => ['Lab', { WhitePoint: [0.9642, 1, 0.8249], Range: [-2, 2, -2, 2] }], '/CS0 cs 0 2 -2 sc')],
    // A hair outside the /Range, or within 0 to 1 where the /Range takes in only 0: the two viewers still paint one colour.
    ['a /Lab colour a hair outside the default /Range', spaceFill(() => ['Lab', { WhitePoint: [0.9505, 1, 1.089] }], '/CS0 cs 20 0 101 sc')],
    ['a /Lab colour of numbers within 0 to 1 in a /Range of nothing but 0', spaceFill(() => ['Lab', { WhitePoint: [0.9505, 1, 1.089], Range: [0, 0, 0, 0] }], '/CS0 cs 1 0.5 0 sc')],
    ['a /DeviceN colour of five inks set with `scn`', (doc) => ({
      content: `/CS0 cs 1 1 1 1 1 scn ${FILL_SQUARE}`,
      resources: { ColorSpace: { CS0: ['DeviceN', ['A', 'B', 'C', 'D', 'E'].map((ink) => PDFName.of(ink)), 'DeviceGray', calculator(doc, '{ pop pop pop pop 1 exch sub }', 1, 5)] } },
    })],
    ['a /DeviceN colour of four inks set with `sc`', (doc) => ({
      content: `/CS0 cs 1 1 1 1 sc ${FILL_SQUARE}`,
      resources: { ColorSpace: { CS0: ['DeviceN', ['A', 'B', 'C', 'D'].map((ink) => PDFName.of(ink)), 'DeviceGray', calculator(doc, '{ pop pop pop 1 exch sub }', 1, 4)] } },
    })],
    ['a spot colour at full tint', spaceFill(() => separation(exponential([1], [0])), '/CS0 cs 1 scn')],
    ['a form that sets its own space, against its own resources', (doc) => ({
      content: '1 0 0 rg /F0 Do',
      resources: { XObject: { F0: stream(doc, `/CS0 cs 0 0 0 sc ${FILL_SQUARE}`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Resources: { ColorSpace: { CS0: ['DeviceRGB'] } } }) } },
    })],
    ['a form with no /Resources, against its caller\'s', (doc) => ({
      content: '/F0 Do',
      resources: { ColorSpace: { CS0: ['DeviceRGB'] }, XObject: { F0: stream(doc, `/CS0 cs 0 0 0 sc ${FILL_SQUARE}`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800] }) } },
    })],
    ['colours restored by `Q`', () => ({ content: `/DeviceRGB cs q /DeviceGray cs 1 sc Q 0 0 0 sc ${FILL_SQUARE}`, resources: {} })],
    ['stroke and fill spaces kept apart', () => ({ content: `/DeviceRGB CS 1 0 0 SC /DeviceGray cs 0 sc ${FILL_SQUARE}`, resources: {} })],
  ])('accepts %s', async (_name, build) => {
    const { bytes } = ok(await upload(build));
    expect(await ink(bytes)).toBeGreaterThan(0.99);
  });

  it('pins pdf.js\'s warnings for a colour space it replaces with gray', async () => {
    const warning = async (build: ColourCase) => {
      const bytes = await colourPdf(build);
      const err = await assertPdfjsDrawsAllContent(bytes, await PDFDocument.load(bytes)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PdfjsContentError);
      expect((err as PdfjsContentError).kind).toBe('colour_space_replaced');
      expect((err as PdfjsContentError).warning).toMatch(PDFJS_COLOUR_SPACE_REPLACED);
      return (err as PdfjsContentError).warning;
    };
    expect(await warning(() => ({ content: `/Nope cs 1 sc ${FILL_SQUARE}`, resources: {} }))).toBe('Unrecognized ColorSpace: Nope');
    expect(await warning(() => ({ content: `/CS0 cs 1 sc ${FILL_SQUARE}`, resources: { ColorSpace: { CS0: ['Foo'] } } }))).toBe('Unimplemented ColorSpace object: Foo');
    expect(await warning((doc) => ({ content: `/CS0 cs 1 sc ${FILL_SQUARE}`, resources: { ColorSpace: { CS0: iccBased(doc, rgbProfile(), 5) } } })))
      .toMatch(/^Unrecognized ColorSpace object: /);
    expect(await warning(() => ({ content: `/CS0 cs 1 scn ${FILL_SQUARE}`, resources: { ColorSpace: { CS0: separation({ FunctionType: 7 }) } } })))
      .toMatch(/^parseColorSpace - ignoring ColorSpace: "/);
  });

  describe('colourOperandFault follows the colour spaces through one stream', () => {
    const fault = (content: string, spaces: Record<string, OperandSpace | undefined> = {}, initial: OperandSpace = { components: 1, tint: false }) =>
      colourOperandFault(colourProgram(new TextEncoder().encode(content))!, { fill: initial, stroke: initial, space: (name) => spaces[name] });
    it.each<[string, string, ReturnType<typeof fault>]>([
      ['gray, one operand', '0.5 sc', undefined],
      ['rg then three', '0 0 0 rg 1 0 0 sc', undefined],
      ['rg then one', '0 0 0 rg 1 sc', 'colour_operands'],
      ['k then four, for stroke', '0 0 0 1 K 0 0 0 0 SC', undefined],
      ['no operands', 'sc', 'colour_operands'],
      ['a name operand', '/P0 scn', 'colour_operands'],
      ['a pattern space takes anything', '/Pattern cs /P0 scn 1 0 0 /P1 scn', undefined],
      ['restored by Q', 'q 0 0 0 rg Q 1 sc', undefined],
      ['an unresolved name', '/Nope cs', 'colour_space_unresolved'],
      ['/RGB', '/RGB cs 0 0 0 sc', 'colour_space_unresolved'],
      ['/DeviceRGBA', '/DeviceRGBA cs', 'colour_space_unresolved'],
      ['a resolved four-component space', '/CS0 cs 0 0 0 1 scn', undefined],
      ['a resolved space, short', '/CS0 cs 0 0 0 scn', 'colour_operands'],
      ['a tint above 1', '/T0 cs 1.5 scn', 'colour_operands'],
      ['a tint of 1', '/T0 cs 1 scn', undefined],
      ['an index in range', '/I0 cs 3 sc', undefined],
      ['an index out of range', '/I0 cs 4 sc', 'colour_operands'],
      ['an unknown space is not checked', '/U0 cs 1 2 3 4 5 scn', undefined],
      ['but `sc` with more than four operands is, in any space', '/U0 cs 1 2 3 4 5 sc', 'colour_operands'],
      ['`SC` with five, in a pattern space', '/Pattern CS 1 2 3 4 5 SC', 'colour_operands'],
      ['`sc` with four', '/CS0 cs 0 0 0 1 sc', undefined],
      ['bounds: numbers within them', '/L0 cs 50 -128 127 sc', undefined],
      ['bounds: the first number of any size', '/L0 cs 300 0 0 sc -50 0 0 sc', undefined],
      ['bounds: a number below', '/L0 cs 50 -128.5 0 sc', 'colour_operands'],
      ['bounds: a number above, set with `scn`', '/L0 cs 50 0 127.5 scn', 'colour_operands'],
      ['bounds: numbers within 0 to 1, which every bound here takes in', '/L0 cs 1 0.5 0 sc', undefined],
      ['bounds: numbers within 0 to 1, which a bound does not take in', '/N0 cs 1 0.5 0 sc', 'colour_operands'],
      ['bounds: zeros in a space that takes only those', '/N0 cs 100 0 0 sc', undefined],
      ['bounds of 0 to 1: a number past 1', '/C0 cs 0 0 1.5 sc', 'colour_operands'],
      ['bounds of 0 to 1: numbers within', '/C0 cs 0 0.5 1 sc', undefined],
      ['bounds are told apart by where each colour\'s numbers are kept', '/L0 cs 50 0 0 sc /C0 cs 0 0 2 sc', 'colour_operands'],
      ['a /Lab colour the viewers paint ten levels apart', '/W0 cs 50 0 0 sc', undefined],
      ['a /Lab colour they paint a hundred apart', '/W0 cs 50 65 -112.583302 sc', 'colour_operands'],
      ['a /Lab colour outside the /Range that both paint alike', '/W0 cs 86.8 -160.3 125.6 sc', undefined],
      ['a /Lab colour within 0 to 1, next to black in both', '/W0 cs 1 0.5 0 sc', undefined],
      ['and kept through a colour in between that has none', '/L0 cs 50 0 0 sc 0.5 0 0 sc 50 0 200 sc', 'colour_operands'],
    ])('%s', (_name, content, expected) => {
      expect(fault(content, {
        CS0: { components: 4, tint: false }, T0: { components: 1, tint: true }, I0: { components: 1, tint: false, high: 3 }, U0: 'unknown',
        L0: { components: 3, tint: false, bounds: [-Infinity, Infinity, -128, 127, -128, 127] },
        N0: { components: 3, tint: false, bounds: [-Infinity, Infinity, 0, 0, 0, 0] },
        C0: { components: 3, tint: false, bounds: [0, 1, 0, 1, 0, 1] },
        W0: { components: 3, tint: false, lab: [0.964296, 0.825105, -125, 125, -125, 125] },
      })).toBe(expected);
    });

    it('has no program for a stream whose `cs` is given something other than a name or a whole number', () => {
      // The operand rules refuse such a stream as unreadable before any colour rule reads it.
      for (const content of ['0.5 cs', '-1 cs', '(DeviceRGB) cs', 'true cs', '[0] cs', '<< >> CS']) {
        expect(colourProgram(new TextEncoder().encode(content))).toBeUndefined();
      }
    });

    // LaTeX's colorspace package writes `0 cs 0 CS 1 sc 1 SC` for a spot
    // colour at full tint. pdf.js cannot build a space from a number and
    // goes on in /DeviceGray; PDFium looks the number up as a name, finds
    // none and keeps the space it had. In /DeviceGray both then are.
    describe('a whole number given to `cs` or `CS`', () => {
      const numbered = (content: string, held: string[] = []) =>
        colourOperandFault(colourProgram(new TextEncoder().encode(content))!, {
          fill: { components: 1, tint: false, gray: true }, stroke: { components: 1, tint: false, gray: true },
          space: () => undefined, holds: (name) => held.includes(name),
        });
      it.each<[string, string, string[], ReturnType<typeof numbered>]>([
        ['in the /DeviceGray a page starts in', '0 cs 0 CS 1 sc 1 SC', [], undefined],
        ['after `g` and `G`, as LaTeX writes it', '0 g 0 G 0 cs 0 CS 1 sc 1 SC', [], undefined],
        ['after `/DeviceGray cs`', '0 0 1 rg /DeviceGray cs 1 cs 0.5 sc', [], undefined],
        ['twice over', '0 cs 1 cs 1 sc', [], undefined],
        ['after a `Q` that brings /DeviceGray back', 'q 1 0 0 rg Q 0 cs 1 sc', [], undefined],
        // PDFium keeps the colour space it had: red stays red there, and is white to pdf.js.
        ['after `rg`, as LaTeX writes it inside a coloured group', '1 0 0 rg 1 0 0 RG 1 cs 1 CS 1 sc 1 SC', [], 'colour_space_unresolved'],
        ['for stroking after `RG`, with the fill in gray', '0 g 1 0 0 RG 0 CS', [], 'colour_space_unresolved'],
        ['after `k`', '0 0 0 1 k 0 cs', [], 'colour_space_unresolved'],
        ['in a pattern space', '/Pattern cs 0 cs', [], 'colour_space_unresolved'],
        ['in a space of the resources', '/CS0 cs 0 cs', [], 'colour_space_unresolved'],
        ['then three operands, which /DeviceGray does not take', '0 cs 1 0 0 sc', [], 'colour_operands'],
        // PDFium reads a number given for a name as the empty name, and finds a space the resources hold under it.
        ['where the resources hold a space under the empty name', '0 cs 1 sc', [''], 'colour_space_unresolved'],
        ['where the resources hold a space under the number as a name', '0 cs 1 sc', ['0'], 'colour_space_unresolved'],
      ])('%s', (_name, content, held, expected) => {
        expect(numbered(content, held)).toBe(expected);
      });

      it('is refused where the starting space is not known for /DeviceGray, or what the resources hold is not known', () => {
        const program = colourProgram(new TextEncoder().encode('0 cs 1 sc'))!;
        expect(colourOperandFault(program, { fill: { components: 1, tint: false }, stroke: { components: 1, tint: false }, space: () => undefined, holds: () => false }))
          .toBe('colour_space_unresolved');
        expect(colourOperandFault(program, { fill: { components: 1, tint: false, gray: true }, stroke: { components: 1, tint: false, gray: true }, space: () => undefined }))
          .toBe('colour_space_unresolved');
        expect(colourOperandFault(program, { fill: 'unknown', stroke: 'unknown', space: () => undefined, holds: () => false })).toBe('colour_space_unresolved');
      });
    });

    it('hands the current spaces to each Do and gs', () => {
      const seen: string[] = [];
      const note = (kind: string) => (name: string, fill: OperandSpace, stroke: OperandSpace) =>
        seen.push(`${kind} ${name} ${typeof fill === 'string' ? fill : fill.components}/${typeof stroke === 'string' ? stroke : stroke.components}`);
      colourOperandFault(colourProgram(new TextEncoder().encode('/F0 Do 0 0 0 rg q 0 0 0 1 K /F1 Do /GS0 gs Q /F2 Do'))!, {
        fill: { components: 1, tint: false }, stroke: { components: 1, tint: false }, space: () => undefined, xobject: note('Do'), graphicsState: note('gs'),
      });
      expect(seen).toEqual(['Do F0 1/1', 'Do F1 3/4', 'gs GS0 3/4', 'Do F2 3/1']);
    });
  });

  // The lexer's names are decoded once, as both viewers decode them:
  // `/A#2341` is the name `A#41`, which a resource dictionary may hold next
  // to `AA`, what decoding it a second time gives.
  describe('a name that holds `#` and two hex digits once it is decoded', () => {
    const agree = async (build: ColourCase): Promise<'ok' | string> => {
      try {
        assertColourOperandsAgree(await colourDocument(build));
      } catch (err) {
        if (err instanceof ResourceDrawError) return err.message;
        throw err;
      }
      return 'ok';
    };
    const OPERANDS = 'A page content stream gives a colour operands its colour space does not take';
    const form = (doc: PDFDocument, content: string) => stream(doc, content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800] });

    it('is the colour space held under that name, not under the name decoded again', async () => {
      const spaces = { ColorSpace: { 'A#2341': 'DeviceRGB', AA: 'DeviceGray' } };
      expect(await agree(() => ({ content: `/A#2341 cs 1 sc ${FILL_SQUARE}`, resources: spaces }))).toBe(OPERANDS);
      expect(await agree(() => ({ content: `/A#2341 cs 1 0 0 sc ${FILL_SQUARE}`, resources: spaces }))).toBe('ok');
      // The twin alone is not the space the content names.
      expect(await agree(() => ({ content: `/A#2341 cs 1 sc ${FILL_SQUARE}`, resources: { ColorSpace: { AA: 'DeviceGray' } } })))
        .toBe('A page content stream sets a colour space its resources do not hold as one viewers build alike');
      expect(await agree(() => ({ content: `/AA cs 1 sc ${FILL_SQUARE}`, resources: spaces }))).toBe('ok');
    });

    it('is the form held under that name', async () => {
      const forms = (named: string, twin: string): ColourCase => (doc) => ({
        content: '/DeviceRGB cs /A#2341 Do',
        resources: { XObject: { 'A#2341': form(doc, named), AA: form(doc, twin) } },
      });
      expect(await agree(forms(`1 sc ${FILL_SQUARE}`, `1 0 0 sc ${FILL_SQUARE}`))).toBe('A Form XObject gives a colour operands its colour space does not take');
      expect(await agree(forms(`1 0 0 sc ${FILL_SQUARE}`, `1 sc ${FILL_SQUARE}`))).toBe('ok');
    });

    it('is the graphics state held under that name', async () => {
      const group = (doc: PDFDocument, content: string) => ({
        SMask: { S: 'Luminosity', G: stream(doc, content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Group: { S: 'Transparency', CS: 'DeviceGray' } }) },
      });
      const states = (named: string, twin: string): ColourCase => (doc) => ({
        content: `/A#2341 gs ${FILL_SQUARE}`,
        resources: { ExtGState: { 'A#2341': group(doc, named), AA: group(doc, twin) } },
      });
      expect(await agree(states('1 1 1 sc 0 0 600 800 re f', '1 g 0 0 600 800 re f'))).toBe('A soft mask gives a colour operands its colour space does not take');
      expect(await agree(states('1 g 0 0 600 800 re f', '1 1 1 sc 0 0 600 800 re f'))).toBe('ok');
    });
  });

  it('follows a soft mask\'s /G from the `gs` that sets it, in both viewers\' starting spaces', async () => {
    const masked = (group: string): ColourCase => (doc) => ({
      content: `0 0 0 rg /GS0 gs ${FILL_SQUARE}`,
      resources: { ExtGState: { GS0: { SMask: { S: 'Luminosity', G: stream(doc, group, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Group: { S: 'Transparency', CS: 'DeviceGray' } }) } } } },
    });
    // Three operands fit the caller's /DeviceRGB (pdf.js) and not the initial /DeviceGray (PDFium).
    await expect(colourDocument(masked('1 1 1 sc 0 0 600 800 re f')).then((doc) => assertColourOperandsAgree(doc))).rejects.toBeInstanceOf(ResourceDrawError);
    assertColourOperandsAgree(await colourDocument(masked('1 g 0 0 600 800 re f')));
  });

  // Ghostscript (-dPDFSETTINGS=/printer, UseDeviceIndependentColor) writes the
  // group of an /Alpha mask so when the page's ICC space is current at the
  // `gs`: `0 0 0 scn` and no `cs`. That fits the space pdf.js starts the
  // group in and not the /DeviceGray PDFium does; an alpha mask takes no
  // colour from its group, and both draw the page alike.
  describe('an /Alpha soft mask\'s group may give the space it starts in the operands of the page\'s', () => {
    const group = (doc: PDFDocument, content: string, extra: Record<string, unknown> = {}) =>
      stream(doc, content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Group: { S: 'Transparency', CS: 'DeviceRGB' }, Resources: {}, ...extra });
    const masked = (kind: string, content: string, extra?: (doc: PDFDocument) => Record<string, unknown>): ColourCase => (doc) => ({
      content: `/DeviceRGB cs 0 0 0 sc /GS0 gs ${FILL_SQUARE}`,
      resources: { ExtGState: { GS0: { Type: 'ExtGState', SMask: { Type: 'Mask', S: kind, G: group(doc, content, extra?.(doc)) } } } },
    });
    const PAINT = '0 0 0 scn 0 0 600 800 re f';

    it('accepts it, at upload and at the seal of an older copy', async () => {
      const { bytes } = ok(await upload(masked('Alpha', PAINT)));
      expect(await ink(bytes)).toBeGreaterThan(0.99);
      expect(await sealRefused(await colourPdf(masked('Alpha', PAINT)))).toBe(false);
      expect((await upload(masked('Alpha', 'q 0 0.2 0.4 scn 0 0 600 800 re f Q 1 1 1 scn'))).ok).toBe(true);
    });

    it.each<[string, ColourCase]>([
      // pdf.js reads red, PDFium white: the colours are the mask.
      ['a /Luminosity mask that does the same', masked('Luminosity', '1 0 0 scn 0 0 600 800 re f')],
      ['a mask of another kind, which is an alpha mask to both', masked('Shape', PAINT)],
      ['an /Alpha mask whose group gives five operands', masked('Alpha', '0 0 0 0 0 scn 0 0 600 800 re f')],
      ['one that does so after setting a space of its own', masked('Alpha', '/DeviceGray cs 0 0 0 scn 0 0 600 800 re f')],
      ['one that gives a name', masked('Alpha', '/P0 scn 0 0 600 800 re f')],
      ['one whose operands do not fit the page\'s space, where pdf.js starts it', masked('Alpha', '0 0 scn 0 0 600 800 re f')],
      ['a /Luminosity mask set inside an /Alpha mask\'s group, in the space that group started in', masked('Alpha', `${PAINT} /GS1 gs`, (doc) => ({
        Resources: { ExtGState: { GS1: { SMask: { S: 'Luminosity', G: group(doc, '1 0 0 scn 0 0 600 800 re f') } } } },
      }))],
    ])('refuses %s', async (_name, build) => {
      expect(await upload(build)).toEqual(REFUSED);
      await expect(colourDocument(build).then((doc) => assertColourOperandsAgree(doc))).rejects.toBeInstanceOf(ResourceDrawError);
    });
  });
});

describe('colour spaces pdf.js and PDFium convert differently', () => {
  /** Whether a file still names an /ICCBased space, or holds a profile (pdf-lib writes these streams as they are). */
  const holdsIccBased = (bytes: Uint8Array) => {
    const text = Buffer.from(bytes).toString('latin1');
    return text.includes('/ICCBased') || text.includes('acsp');
  };

  describe('an upload\'s /ICCBased spaces become what pdf.js reads them as', () => {
    it.each<[string, ColourCase, number]>([
      // [name, case, ink of the square in pdf.js before and after]
      ['a gray profile with a reversed tone curve, white in PDFium', spaceFill((doc) => iccBased(doc, grayProfile(TONE.reversed), 1), '/CS0 cs 0 sc'), 1],
      ['an RGB profile with reversed tone curves', spaceFill((doc) => iccBased(doc, rgbProfile(TONE.reversed), 3), '/CS0 cs 0 0 0 sc'), 1],
      ['an image through a reversed RGB profile', spaceImage((doc) => iccBased(doc, rgbProfile(TONE.reversed), 3, { Alternate: 'DeviceRGB' }), Array<number>(192).fill(0)), 1],
      ['an /Indexed /Alternate, which pdf.js uses and PDFium does not', spaceFill((doc) => iccBased(doc, grayProfile(), 1, { Alternate: ['Indexed', 'DeviceRGB', 1, PDFHexString.of('FFFFFF000000')] }), '/CS0 cs 0 sc'), 0],
      ['an honest sRGB profile', spaceFill((doc) => iccBased(doc, rgbProfile(), 3, { Alternate: 'DeviceRGB' }), '/CS0 cs 0 0 0 sc'), 1],
      ['a CMYK profile', spaceFill((doc) => iccBased(doc, cmykProfile(), 4), '/CS0 cs 0 0 0 1 sc'), 1],
      ['a profile as the base of an /Indexed space', spaceFill((doc) => ['Indexed', iccBased(doc, rgbProfile(TONE.reversed), 3), 1, PDFHexString.of('FFFFFF000000')], '/CS0 cs 1 sc'), 1],
      ['a profile as the alternate of a spot colour', spaceFill((doc) => separation(exponential([1], [0]), iccBased(doc, grayProfile(TONE.reversed), 1)), '/CS0 cs 1 scn'), 1],
      ['a profile as /DefaultRGB, which PDFium alone applies', (doc) => ({
        content: `/DeviceRGB cs 0 0 0 sc ${FILL_SQUARE}`, resources: { ColorSpace: { DefaultRGB: iccBased(doc, rgbProfile(TONE.reversed), 3) } },
      }), 1],
    ])('%s', async (_name, build, expected) => {
      const original = await colourPdf(build);
      expect(await ink(original)).toBeCloseTo(expected, 1);
      const { bytes } = ok(await canonicalizeUploadedPdf(original));
      // The signer's view is unchanged, and no profile is left for another viewer to read.
      expect(await ink(bytes)).toBeCloseTo(expected, 1);
      expect(holdsIccBased(original)).toBe(true);
      expect(holdsIccBased(bytes)).toBe(false);
    });

    it('writes the device space of /N, or the /Alternate pdf.js uses', async () => {
      const rewritten = async (space: (doc: PDFDocument) => unknown) => {
        const doc = await colourDocument((d) => ({ content: '', resources: { ColorSpace: { CS0: space(d) } } }));
        rewriteIccBasedColourSpaces(doc);
        return doc.getPage(0).node.Resources()!.lookup(PDFName.of('ColorSpace'), PDFDict).lookup(PDFName.of('CS0'))!.toString();
      };
      expect(await rewritten((d) => iccBased(d, grayProfile(), 1))).toBe('[ /DeviceGray ]');
      expect(await rewritten((d) => iccBased(d, rgbProfile(), 3, { Alternate: 'DeviceRGB' }))).toBe('[ /DeviceRGB ]');
      expect(await rewritten((d) => iccBased(d, cmykProfile(), 4, { Alternate: 'DeviceCMYK' }))).toBe('[ /DeviceCMYK ]');
      // An /Alternate of another count is ignored by pdf.js.
      expect(await rewritten((d) => iccBased(d, rgbProfile(), 3, { Alternate: 'DeviceGray' }))).toBe('[ /DeviceRGB ]');
      expect(await rewritten((d) => iccBased(d, rgbProfile(), 3, { Alternate: ['CalRGB', { WhitePoint: [0.9505, 1, 1.089] }] })))
        .toMatch(/^\[ \/CalRGB /);
      expect(await rewritten((d) => iccBased(d, grayProfile(), 1, { Alternate: iccBased(d, grayProfile(), 1) }))).toBe('[ /DeviceGray ]');
      expect(await rewritten((d) => ['Indexed', iccBased(d, rgbProfile(), 3), 1, PDFHexString.of('FFFFFF000000')]))
        .toBe('[ /Indexed [ /DeviceRGB ] 1 <FFFFFF000000> ]');
    });

    // MuPDF writes the /ICCBased space of a Lab TIFF with /Alternate /Lab, a
    // bare name. pdf.js looks a name up in the /ColorSpace resources of
    // whatever content is running; where no resources of the file hold one
    // it finds nothing anywhere, warns, and reads the device space of /N.
    it('reads an /Alternate that names nothing in the file as none', async () => {
      for (const [name, components, device] of [['Lab', 3, '[ /DeviceRGB ]'], ['Nope', 1, '[ /DeviceGray ]']] as const) {
        const build = spaceImage((doc) => iccBased(doc, components === 3 ? rgbProfile() : grayProfile(), components, { Alternate: name }), Array<number>(64 * components).fill(0));
        const original = await colourPdf(build);
        expect(await ink(original)).toBeGreaterThan(0.99);
        const { bytes } = ok(await canonicalizeUploadedPdf(original));
        expect(await ink(bytes)).toBeGreaterThan(0.99);
        expect(holdsIccBased(bytes)).toBe(false);
        const doc = await colourDocument((d) => ({ content: '', resources: { ColorSpace: { CS0: iccBased(d, rgbProfile(), components, { Alternate: name }) } } }));
        rewriteIccBasedColourSpaces(doc);
        expect(doc.getPage(0).node.Resources()!.lookup(PDFName.of('ColorSpace'), PDFDict).lookup(PDFName.of('CS0'))!.toString()).toBe(device);
      }
    });

    it.each<[string, ColourCase]>([
      ['/N 5', spaceFill((doc) => iccBased(doc, rgbProfile(), 5), '0 g')],
      ['no profile stream', spaceFill(() => ['ICCBased', { N: 3 }], '0 g')],
      ['an /Alternate named in the resources of whatever runs', (doc) => ({
        content: `0 g ${FILL_SQUARE}`, resources: { ColorSpace: { CS0: iccBased(doc, rgbProfile(), 3, { Alternate: 'CS9' }), CS9: ['DeviceRGB'] } },
      })],
      ['an /Alternate named in the resources of a form, though not where the space is', (doc) => ({
        content: `0 g ${FILL_SQUARE}`,
        resources: {
          ColorSpace: { CS0: iccBased(doc, rgbProfile(), 3, { Alternate: 'Lab' }) },
          XObject: { F0: stream(doc, '', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1, 1], Resources: { ColorSpace: { Lab: calRgb() } } }) },
        },
      })],
      ['/Alternate /DeviceRGBA, four components to pdf.js alone', spaceFill((doc) => iccBased(doc, cmykProfile(), 4, { Alternate: 'DeviceRGBA' }), '0 g')],
      ['an /Alternate of an unknown family', spaceFill((doc) => iccBased(doc, rgbProfile(), 3, { Alternate: ['Foo'] }), '0 g')],
      ['a /CalGray /Alternate, which pdf.js would use', spaceFill((doc) => iccBased(doc, grayProfile(), 1, { Alternate: ['CalGray', { WhitePoint: [0.9505, 1, 1.089], Gamma: 100 }] }), '0 g')],
    ])('refuses %s', async (_name, build) => {
      expect(await upload(build)).toEqual(REFUSED);
    });
  });

  describe('a copy made before the rewrite seals only with profiles that cannot show or hide', () => {
    it.each<[string, ColourCase, 'ok' | RegExp]>([
      ['a gamma 2.2 gray profile', spaceFill((doc) => iccBased(doc, grayProfile(), 1), '/CS0 cs 0 sc'), 'ok'],
      ['a gamma 2.6 gray profile', spaceFill((doc) => iccBased(doc, grayProfile(2.6), 1), '/CS0 cs 0 sc'), 'ok'],
      ['an sRGB-like matrix profile, /Alternate /DeviceRGB', spaceFill((doc) => iccBased(doc, rgbProfile(), 3, { Alternate: 'DeviceRGB' }), '/CS0 cs 0 0 0 sc'), 'ok'],
      ['a gamma 1.8 RGB profile', spaceFill((doc) => iccBased(doc, rgbProfile(1.8), 3), '/CS0 cs 0 0 0 sc'), 'ok'],
      ['a profile as /DefaultRGB', (doc) => ({ content: `0 0 0 rg ${FILL_SQUARE}`, resources: { ColorSpace: { DefaultRGB: iccBased(doc, rgbProfile(), 3) } } }), 'ok'],
      ['a reversed gray tone curve', spaceFill((doc) => iccBased(doc, grayProfile(TONE.reversed), 1), '/CS0 cs 0 sc'), /does not run from dark to light/],
      ['a reversed RGB tone curve', spaceFill((doc) => iccBased(doc, rgbProfile(TONE.reversed), 3), '/CS0 cs 0 0 0 sc'), /does not run from dark to light/],
      ['a threshold tone curve, which tells apart what a signer sees as one', spaceFill((doc) => iccBased(doc, grayProfile(TONE.threshold), 1), '/CS0 cs 0 sc'), /far from the tones|jumps/],
      ['a tone curve black to its midpoint, which merges what a signer tells apart', spaceFill((doc) => iccBased(doc, grayProfile(TONE.flat), 1), '/CS0 cs 0 sc'), /far from the tones|goes flat/],
      ['a linear gray profile, in which two blacks a signer sees as one are far apart', spaceFill((doc) => iccBased(doc, grayProfile(1), 1), '/CS0 cs 0 sc'), /far from the tones|jumps/],
      ['exchanged primaries', spaceFill((doc) => iccBased(doc, rgbProfile(TONE.gamma22, SWAPPED_PRIMARIES), 3), '/CS0 cs 0 0 0 sc'), /primaries/],
      ['Apple\'s Generic RGB Profile, whose primaries lie just past sRGB\'s', spaceFill((doc) => iccBased(doc, rgbProfile(1.8, GENERIC_RGB), 3), '/CS0 cs 0 0 0 sc'), 'ok'],
      ['Adobe RGB, in which PDFium brings to one colours a signer sees apart', spaceFill((doc) => iccBased(doc, rgbProfile(2.2, ADOBE_RGB), 3), '/CS0 cs 0 0 0 sc'), /primaries past sRGB/],
      ['a CMYK profile, however its table reads', spaceFill((doc) => iccBased(doc, cmykProfile(), 4, { Alternate: 'DeviceCMYK' }), '/CS0 cs 0 0 0 1 sc'), /CMYK profile/],
      ['something that is no profile', spaceFill((doc) => ['ICCBased', stream(doc, 'not a profile', { N: 3 })], '/CS0 cs 0 0 0 sc'), /cannot be read/],
      ['a gray profile under /N 3', spaceFill((doc) => iccBased(doc, grayProfile(), 3), '/CS0 cs 0 0 0 sc'), /another colour space/],
      ['/N 5', spaceFill((doc) => iccBased(doc, rgbProfile(), 5), '0 g'), /\/N 1, 3 or 4/],
      ['an /Indexed /Alternate', spaceFill((doc) => iccBased(doc, grayProfile(), 1, { Alternate: ['Indexed', 'DeviceRGB', 1, PDFHexString.of('FFFFFF000000')] }), '/CS0 cs 0 sc'), /\/Alternate/],
      ['an /Alternate of another count', spaceFill((doc) => iccBased(doc, rgbProfile(), 3, { Alternate: 'DeviceGray' }), '/CS0 cs 0 0 0 sc'), /\/Alternate/],
      ['a profile of another count as /DefaultRGB', (doc) => ({ content: `0 0 0 rg ${FILL_SQUARE}`, resources: { ColorSpace: { DefaultRGB: iccBased(doc, grayProfile(), 1) } } }), /DefaultRGB/],
    ])('%s', async (_name, build, expected) => {
      const result = await drawsAlike(build);
      if (expected === 'ok') expect(result).toBe('ok');
      else expect(result).toMatch(expected);
    });

    it('seals an older copy with an honest profile, and refuses one with a reversed profile', async () => {
      const honest = await colourPdf(spaceFill((doc) => iccBased(doc, rgbProfile(), 3, { Alternate: 'DeviceRGB' }), '/CS0 cs 0 0 0 sc'));
      const older = await olderCopy(honest);
      expect(holdsIccBased(older)).toBe(true);
      expect(await ink(await sealOne(older))).toBeGreaterThan(0.99);
      expect(await sealRefused(await colourPdf(spaceFill((doc) => iccBased(doc, rgbProfile(TONE.reversed), 3), '/CS0 cs 0 0 0 sc')))).toBe(true);
    });

    // A profile is measured as a /CalRGB space is, some 10 ms each, on
    // every such copy of an envelope at every seal, and counts against the
    // same bound (COLOUR_STEPS_A_COPY): 110 of them, the profile's bytes counted too.
    /** `count` images, each in the space of a profile stream of its own. */
    const pictures = (count: number, data: (i: number) => Uint8Array): ColourCase => (doc) => ({
      content: IMAGE_ON_SQUARE,
      resources: { XObject: Object.fromEntries(Array.from({ length: count }, (_unused, i) => [`Im${i}`, image(doc, iccBased(doc, data(i), 3), Array<number>(192).fill(0))])) },
    });

    it('measures a profile written out in many streams once, as a scan holds one for every page', async () => {
      const doc = await colourDocument(pictures(600, () => rgbProfile()));
      const start = performance.now();
      assertResourcesDrawAlike(doc);
      expect(performance.now() - start).toBeLessThan(2000);
      expect(await ink(await sealOne(await olderCopy(await colourPdf(pictures(40, () => rgbProfile())))))).toBeGreaterThan(0.99);
    });

    it('refuses a copy whose profiles take more to measure than a copy may, as too complex', async () => {
      // Gammas from 1.9 up, a 256th apart: each profile passes, and is another to measure.
      const each = (i: number) => rgbProfile(1.9 + i / 256);
      expect(await drawsAlike(pictures(60, each))).toBe('ok');
      const doc = await colourDocument(pictures(160, each));
      expect(() => assertResourcesDrawAlike(doc)).toThrow(PdfComplexityError);
      const refused = await sealOne(await olderCopy(await colourPdf(pictures(160, each)))).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(PdfComplexityError);
      expect((refused as PdfComplexityError).limit).toBe('colour_work');
    });
  });

  it.each<[string, ColourCase]>([
    ['a /CalGray colour', spaceFill(() => ['CalGray', { WhitePoint: [0.9505, 1, 1.089], Gamma: 100 }], '/CS0 cs 0.95 sc')],
    ['a /CalGray image', spaceImage(() => ['CalGray', { WhitePoint: [0.9505, 1, 1.089] }], [242])],
    ['a /CalGray space under an /Indexed one', spaceFill(() => ['Indexed', ['CalGray', { WhitePoint: [0.9505, 1, 1.089] }], 1, PDFHexString.of('FF00')], '/CS0 cs 1 sc')],
    ['an inline /CalGray image', () => ({ content: 'q 200 0 0 200 100 100 cm BI /W 1 /H 1 /BPC 8 /CS [/CalGray << /WhitePoint [0.9505 1 1.089] >>] ID \x00 EI Q', resources: {} })],
    ['a /Lab image with a /Decode pdf.js ignores', spaceImage(() => ['Lab', { WhitePoint: [0.9505, 1, 1.089] }], Array<number>(192).fill(0), { Decode: [100, 100, 0, 0, 0, 0] })],
    ['an inline /Lab image with a /Decode', () => ({ content: 'q 200 0 0 200 100 100 cm BI /W 1 /H 1 /BPC 8 /CS [/Lab << /WhitePoint [0.9505 1 1.089] >>] /D [100 100 0 0 0 0] ID \x00\x00\x00 EI Q', resources: {} })],
    // pdf.js keeps a decoded sample within 0 to 1 before the tint transform; PDFium gives the transform the
    // decoded value, bounded only by its /Domain: sample 255 is 128 gray in pdf.js and white in PDFium.
    ['a /Separation image whose /Decode reaches past 1, into a wider /Domain', spaceImage(
      () => separation({ FunctionType: 2, Domain: [0, 2], C0: [0], C1: [0.5], N: 1 }), [255], { Decode: [0, 2] },
    )],
    ['one whose /Decode starts below 0', spaceImage(() => separation({ FunctionType: 2, Domain: [-1, 1], C0: [0], C1: [1], N: 1 }), [0], { Decode: [-1, 1] })],
    ['a /DeviceN image with such a /Decode', (doc) => spaceImage(
      () => ['DeviceN', ['Ink0', 'Ink1'], 'DeviceGray', calculator(doc, '{ pop 0.5 mul }', 1, 2, { Domain: [0, 2, 0, 1] })], Array<number>(128).fill(255),
      { Decode: [0, 2, 0, 1] },
    )(doc)],
    ['a /CalRGB image with one', spaceImage(() => ['CalRGB', { WhitePoint: [0.9505, 1, 1.089], Gamma: [2.2, 2.2, 2.2] }], Array<number>(192).fill(0), { Decode: [0, 2, 0, 1, 0, 1] })],
    ['an inline /Separation image with one', () => ({
      content: 'q 200 0 0 200 100 100 cm BI /W 1 /H 1 /BPC 8 /CS [/Separation /Spot /DeviceGray << /FunctionType 2 /Domain [0 2] /C0 [0] /C1 [0.5] /N 1 >>] '
        + '/D [0 2] ID \xff EI Q',
      resources: {},
    })],
    ['a spot colour named /None, which PDFium does not paint', spaceFill(() => separation(exponential([1], [0]), 'DeviceGray', 'None'), '/CS0 cs 1 scn')],
    ['/DefaultGray as a spot colour, which PDFium alone applies', (doc) => ({
      content: `/DeviceGray cs 0 sc ${FILL_SQUARE}`, resources: { ColorSpace: { DefaultGray: separation(calculator(doc, '{ 1 exch sub }')) } },
    })],
    ['/DefaultGray as an /Indexed space', () => ({
      content: `/DeviceGray cs 0 sc ${FILL_SQUARE}`, resources: { ColorSpace: { DefaultGray: ['Indexed', 'DeviceGray', 1, PDFHexString.of('FF00')] } },
    })],
    ['/DefaultRGB as /CalRGB', () => ({
      content: `/DeviceRGB cs 0 0 0 sc ${FILL_SQUARE}`, resources: { ColorSpace: { DefaultRGB: ['CalRGB', { WhitePoint: [0.9505, 1, 1.089], Gamma: [9, 9, 9] }] } },
    })],
  ])('refuses %s', async (_name, build) => {
    expect(await upload(build)).toEqual(REFUSED);
  });

  // PDFium draws an image in a /CalRGB space as if it were /DeviceRGB, and
  // converts a colour content sets by sRGB's primaries scaled to the white
  // point; pdf.js converts both through the gammas and the matrix, with a
  // white point adaptation and a black point compensation of its own. Only
  // a space that is sRGB by its numbers is the same thing three times.
  describe('a /CalRGB space is refused unless it is sRGB by its numbers', () => {
    const picture = Array.from({ length: 192 }, (_, i) => [200, 100, 50][i % 3]!);

    it('measures a space written out in many dictionaries once, as tiff2pdf writes one for every strip and tile', async () => {
      // tiff2pdf gives each image a /CalRGB array of its own, all with the
      // same numbers: 1,890 of them in a 30-page tiled scan, which took 40 s
      // when each was measured again.
      const doc = await colourDocument((doc2) => ({
        content: '', resources: { XObject: Object.fromEntries(Array.from({ length: 600 }, (_unused, i) => [`Im${i}`, image(doc2, calRgb(), picture)])) },
      }));
      const start = performance.now();
      assertColourResourcesDrawAlike(doc);
      expect(performance.now() - start).toBeLessThan(2000);
    });

    // Each set of numbers is measured, some 20 ms a set, on every copy of
    // an envelope at every seal, in one job: 300 sets that each pass took 7 s
    // a copy, and a few such documents every seal of their envelope past
    // its time. What a copy's spaces may take to measure is bounded, and
    // the copy refused when it is made.
    /** Fewer /CalRGB spaces of sRGB's primaries than a copy may hold (55: each is measured twice, and nothing of it is cut), and far more than a real one does. */
    const SRGB_SPACES_A_COPY = 40;
    const calRgbMatrix = [0.4124, 0.2126, 0.0193, 0.3576, 0.7152, 0.1192, 0.1805, 0.0722, 0.9505];
    /** `count` /CalRGB spaces, each sRGB by numbers of its own and each accepted. */
    const spaces = (count: number, over: (i: number) => Record<string, unknown> = (i) => ({ Gamma: [2.2 + i * 1e-4, 2.2, 2.2] })): ColourCase => (doc) => ({
      content: IMAGE_ON_SQUARE,
      resources: { XObject: Object.fromEntries(Array.from({ length: count }, (_unused, i) => [`Im${i}`, image(doc, calRgb(over(i)), picture)])) },
    });

    it('refuses a copy whose /CalRGB spaces take more to measure than a copy may, as too complex', async () => {
      const doc = await colourDocument(spaces(300));
      const start = performance.now();
      expect(() => assertResourcesDrawAlike(doc)).toThrow(PdfComplexityError);
      // A second, where measuring all of them took seven.
      expect(performance.now() - start).toBeLessThan(4000);
      expect(await upload(spaces(300))).toEqual({ ok: false, key: 'pdf_too_complex' });
    });

    it('counts what a measurement takes, not only that it was made: spaces a little wider than sRGB cost several times one of sRGB\'s', async () => {
      // Each has colours cut at the edge of sRGB, which are taken back
      // through the matrix and the curves one by one: accepted alone, and
      // past the bound in fewer than as many of sRGB's own primaries.
      const wider = (i: number) => ({
        Gamma: [2.2 + i * 1e-4, 2.2, 2.2], Matrix: calRgbMatrix.map((value, k) => (k % 4 === 0 ? value * 1.005 : value * 0.995)),
      });
      expect(await drawsAlike(spaces(1, wider))).toBe('ok');
      expect(await drawsAlike(spaces(SRGB_SPACES_A_COPY))).toBe('ok');
      const doc = await colourDocument(spaces(SRGB_SPACES_A_COPY, wider));
      expect(() => assertResourcesDrawAlike(doc)).toThrow(PdfComplexityError);
    });

    it('accepts and seals a copy of more /CalRGB spaces than a real document holds', async () => {
      const result = ok(await upload(spaces(SRGB_SPACES_A_COPY)));
      expect((await sealOne(result.bytes, true)).length).toBeGreaterThan(0);
    });

    it.each<[string, ColourCase]>([
      // pdf.js (0, 0, 0), PDFium (255, 255, 255).
      ['a /BlackPoint, which only pdf.js compensates for', spaceFill(() => calRgb({ WhitePoint: [1, 1, 1], BlackPoint: [99.9, 99.9, 99.9] }), '/CS0 cs 0.995 0.995 0.995 sc')],
      ['a /BlackPoint under a D65 white', spaceFill(() => calRgb({ BlackPoint: [90, 90, 90] }), '/CS0 cs 0.7 0.7 0.7 sc')],
      // pdf.js (194, 184, 188), PDFium (255, 255, 255): pdf.js reads a negative gamma as 1.
      ['a negative /Gamma', spaceFill(() => calRgb({ Gamma: [-1, -1, -1] }), '/CS0 cs 0.5 0.5 0.5 sc')],
      ['a /Gamma of two numbers', spaceFill(() => calRgb({ Gamma: [2.2, 2.2] }), '/CS0 cs 0 0 0 sc')],
      // pdf.js (0, 0, 0), PDFium (255, 250, 0).
      ['a /Matrix of six numbers', spaceFill(() => calRgb({ Matrix: [0.4124, 0.2126, 0.0193, 0.3576, 0.7152, 0.1192] }), '/CS0 cs 1 1 1 sc')],
      ['a name in the /Matrix', spaceFill(() => calRgb({ Matrix: [0.4124, 0.2126, 0.0193, 0.3576, 0.7152, 0.1192, 0.1805, 0.0722, 'x'] }), '/CS0 cs 0 0 0 sc')],
      // pdf.js (0, 255, 106), PDFium (88, 0, 114) for white.
      ['a /WhitePoint far from any white', spaceFill(() => calRgb({ WhitePoint: [5, 1, 5] }), '/CS0 cs 1 1 1 sc')],
      ['a /WhitePoint of [0 1 0]', spaceFill(() => calRgb({ WhitePoint: [0, 1, 0] }), '/CS0 cs 1 1 1 sc')],
      ['no /WhitePoint', spaceFill(() => calRgb({ WhitePoint: undefined }), '/CS0 cs 0 0 0 sc')],
      // pdf.js (0, 0, 0), PDFium (255, 255, 255): the picture PDFium shows is black on the signing page.
      ['an image under a /Matrix of zeros', spaceImage(() => calRgb({ Matrix: Array<number>(9).fill(0) }), Array<number>(192).fill(255))],
      // pdf.js (0, 255, 0), PDFium (255, 0, 0).
      ['an image under a /Matrix that exchanges red and green', spaceImage(() => calRgb({ Matrix: [0.3576, 0.7152, 0.1192, 0.4124, 0.2126, 0.0193, 0.1805, 0.0722, 0.9505] }), Array.from({ length: 192 }, (_, i) => (i % 3 === 0 ? 255 : 0)))],
      // pdf.js (94, 94, 94), PDFium (200, 200, 200).
      ['an image under a /Gamma of 9', spaceImage(() => calRgb({ Gamma: [9, 9, 9] }), Array<number>(192).fill(200))],
      // pdf.js (204, 183, 180), PDFium (128, 128, 128).
      ['an image in a space with neither /Gamma nor /Matrix', spaceImage(() => ['CalRGB', { WhitePoint: [0.9505, 1, 1.089] }], Array<number>(192).fill(128))],
      // pdf.js (188, 188, 188), PDFium (128, 128, 128).
      ['an image in a space with no /Gamma', spaceImage(() => calRgb({ Gamma: undefined }), Array<number>(192).fill(128))],
      // pdf.js (0, 255, 0), PDFium (140, 255, 0): pdf.js cuts what lies outside sRGB to one colour.
      ['an image in Adobe RGB\'s primaries', spaceImage(() => calRgb({ Matrix: [0.5767, 0.2973, 0.027, 0.1856, 0.6274, 0.0707, 0.1882, 0.0753, 0.9911] }), Array.from({ length: 192 }, (_, i) => [140, 255, 0][i % 3]!))],
      // pdf.js (207, 98, 46), PDFium (194, 99, 38) for a colour and (200, 100, 50) for an image: neither adapts a D50 white as the space means it.
      ['sRGB\'s primaries under a D50 white', spaceFill(() => calRgb({ WhitePoint: [0.9642, 1, 0.8249], Matrix: [0.4361, 0.2225, 0.0139, 0.3851, 0.7169, 0.0971, 0.1431, 0.0606, 0.7141] }), '/CS0 cs 0 0 0 sc')],
      ['a space under an /Indexed one', spaceFill(() => ['Indexed', calRgb({ Gamma: [9, 9, 9] }), 1, PDFHexString.of('000000FFFFFF')], '/CS0 cs 0 sc')],
    ])('refuses %s', async (_name, build) => {
      expect(await upload(build)).toEqual(REFUSED);
      expect(await drawsAlike(build)).toMatch(/A \/CalRGB colour space/);
      expect(await sealRefused(await colourPdf(build))).toBe(true);
    });

    // The rules above read a file's objects. A space written out in an
    // inline image is in its content, where they do not reach, so none of
    // the kinds they hold to their parameters may be written there.
    it.each<[string, string]>([
      ['/CalRGB', '[/CalRGB << /WhitePoint [0.9505 1 1.089] /Gamma [9 9 9] >>]'],
      ['/Lab', '[/Lab << /WhitePoint [5 1 5] >>]'],
      ['/Separation', '[/Separation /Spot /DeviceRGB << /FunctionType 2 /Domain [0 1] /C0 [0] /C1 [0] /N 1 >>]'],
      ['/DeviceN', '[/DeviceN [/A /B /C] /DeviceGray << /FunctionType 2 /Domain [0 1] /C0 [0] /C1 [0] /N 1 >>]'],
      ['/Indexed space over a /Lab', '[/I [/Lab << /WhitePoint [5 1 5] >>] 0 <FF8080>]'],
    ])('refuses an inline image in a %s space written out in it', async (_name, space) => {
      const build: ColourCase = () => ({ content: `q 200 0 0 200 100 100 cm BI /W 1 /H 1 /BPC 8 /CS ${space} ID \x00\x00\x00 EI Q`, resources: {} });
      expect(await upload(build)).toEqual(REFUSED);
      expect(await sealRefused(await colourPdf(build))).toBe(true);
    });

    it('accepts an inline image in such a space by the name the resources hold it under', async () => {
      const build: ColourCase = () => ({
        content: 'q 200 0 0 200 100 100 cm BI /W 1 /H 1 /BPC 8 /CS /CS0 ID \x00\x00\x00 EI Q', resources: { ColorSpace: { CS0: calRgb() } },
      });
      expect(await ink(ok(await upload(build)).bytes)).toBeGreaterThan(0.99);
    });

    it('accepts sRGB as /CalRGB, for a colour and for an image, which every reading shows alike', async () => {
      const fill = spaceFill(() => calRgb(), '/CS0 cs 0 0 0 sc');
      expect(await ink(ok(await upload(fill)).bytes)).toBeGreaterThan(0.99);
      expect(await sealRefused(await colourPdf(fill))).toBe(false);
      // A picture of (200, 100, 50) is (201, 100, 46) through the space in pdf.js and as written in PDFium.
      expect((await upload(spaceImage(() => calRgb(), picture))).ok).toBe(true);
      expect(await ink(ok(await upload(spaceImage(() => calRgb(), Array<number>(192).fill(0)))).bytes)).toBeGreaterThan(0.99);
      for (const over of [{ BlackPoint: [0, 0, 0] }, { BlackPoint: [0.01, 0.01, 0.01] }, { Gamma: [1.8, 1.8, 1.8] }, { Gamma: [2.4, 2.2, 2.2] }, { WhitePoint: [0.95047, 1, 1.08883] }]) {
        expect(await drawsAlike(spaceFill(() => calRgb(over), '/CS0 cs 0 0 0 sc')), JSON.stringify(over)).toBe('ok');
      }
    });
  });

  // PDFium converts every /Lab colour from one white, near D65; pdf.js
  // scales by the /WhitePoint given: white is (255, 0, 255) to pdf.js under
  // [5 1 5] and white to PDFium.
  describe('a /Lab space is refused unless its white is D50 or D65', () => {
    it.each<[string, ColourCase]>([
      ['a /WhitePoint far from any white', spaceFill(() => ['Lab', { WhitePoint: [5, 1, 5] }], '/CS0 cs 100 0 0 sc')],
      ['a /WhitePoint of [0 1 0]', spaceFill(() => ['Lab', { WhitePoint: [0, 1, 0] }], '/CS0 cs 100 0 0 sc')],
      ['the equal-energy white, which tints pdf.js\'s grays', spaceFill(() => ['Lab', { WhitePoint: [1, 1, 1] }], '/CS0 cs 50 0 0 sc')],
      ['an image under such a /WhitePoint', spaceImage(() => ['Lab', { WhitePoint: [5, 1, 5] }], Array.from({ length: 192 }, (_, i) => (i % 3 === 0 ? 255 : 128)))],
      ['no /WhitePoint', spaceFill(() => ['Lab', { Range: [-100, 100, -100, 100] }], '/CS0 cs 0 0 0 sc')],
      ['a /Range of two numbers, which pdf.js reads as no bound', spaceFill(() => ['Lab', { WhitePoint: [0.9505, 1, 1.089], Range: [-100, 100] }], '/CS0 cs 0 0 0 sc')],
      ['a /Range with a pair out of order, from which pdf.js falls back', spaceImage(() => ['Lab', { WhitePoint: [0.9505, 1, 1.089], Range: [100, -100, 100, -100] }], Array<number>(192).fill(0))],
    ])('refuses %s', async (_name, build) => {
      expect(await upload(build)).toEqual(REFUSED);
      expect(await drawsAlike(build)).toMatch(/A \/Lab colour space/);
    });

    it.each<[string, number[]]>([
      ['D50', [0.9642, 1, 0.8249]],
      ['D50 as WeasyPrint writes it', [0.964296, 1, 0.825105]],
      ['D65', [0.9505, 1, 1.089]],
      ['D65 as WeasyPrint writes it', [0.950456, 1, 1.089058]],
    ])('accepts %s', async (_name, white) => {
      const build = spaceFill(() => ['Lab', { WhitePoint: white, Range: [-125, 125, -125, 125] }], '/CS0 cs 0 0 0 sc');
      expect(await ink(ok(await upload(build)).bytes)).toBeGreaterThan(0.99);
      expect(await sealRefused(await colourPdf(build))).toBe(false);
    });
  });

  // PDFium converts a /Lab colour from its own white and through sRGB's
  // curve, pdf.js from the space's white and through a square root: the two
  // are some ten levels apart at mid gray and up to a hundred for a strong
  // colour. Each colour content sets is worked out both ways.
  describe('a /Lab colour is held to how far apart the two viewers paint it', () => {
    const D50 = { WhitePoint: [0.964296, 1, 0.825105], Range: [-125, 125, -125, 125] };
    const D65 = { WhitePoint: [0.950456, 1, 1.089058], Range: [-125, 125, -125, 125] };
    const lab = (space: Record<string, unknown>, operands: string): ColourCase => spaceFill(() => ['Lab', space], `/CS0 cs ${operands} scn`);

    it.each<[string, ColourCase]>([
      // WeasyPrint 68 writes every CSS lab(), lch(), oklab() and oklch() colour so; the numbers are its own.
      // pdf.js (98, 68, 255), PDFium (0, 86, 255): text in it on a ground of rgb(98, 68, 255) shows in Chrome alone.
      ['lch(50% 130 300), inside the /Range', lab(D50, '50 65. -112.583302')],
      // pdf.js (4, 255, 1), PDFium (76, 253, 25).
      ['lab(87.8185% -79.271 80.9946), CSS\'s own value for sRGB\'s lime', lab(D50, '87.8185 -79.271 80.9946')],
      // pdf.js (255, 0, 255), PDFium (249, 31, 254).
      ['sRGB\'s magenta written as lab()', lab(D50, '60.2 93.5 -60.5')],
      // pdf.js (94, 56, 255), PDFium (0, 81, 255).
      ['lch(50% 150 300), outside the /Range', lab(D50, '50 75 -129.903811')],
      ['lab(50% 150 -150)', lab(D50, '50 150 -150')],
      ['the same set for strokes', (doc) => ({ content: '/CS0 CS 50 65 -112.583302 SCN 20 w 100 100 200 200 re S', resources: { ColorSpace: { CS0: doc.context.obj(['Lab', D50] as never) } } })],
      ['the same in a form, in the space the page set', (doc) => ({
        content: '/CS0 cs /F0 Do',
        resources: { ColorSpace: { CS0: doc.context.obj(['Lab', D50] as never) }, XObject: { F0: stream(doc, `50 65 -112.583302 sc ${FILL_SQUARE}`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800] }) } },
      })],
    ])('refuses %s', async (_name, build) => {
      expect(await upload(build)).toEqual(REFUSED);
      expect(await sealRefused(await colourPdf(build))).toBe(true);
    });

    it.each<[string, ColourCase]>([
      // Outside the /Range, and one colour in both: pdf.js and PDFium (255, 0, 0).
      ['oklch(65% 0.37 30), far outside the /Range', lab(D65, '53.963382 117.969504 158.7376')],
      // Both (0, 255, 0).
      ['lab(86.8% -160.3 125.6), Rec. 2020\'s green', lab(D50, '86.8 -160.3 125.6')],
      // pdf.js (255, 0, 143), PDFium (255, 0, 150).
      ['lab(60% 126 0), a unit outside the /Range', lab(D50, '60 126 0')],
      // Tailwind's palette, which is in oklch(): some ten levels apart, as a gray is.
      ['Tailwind\'s blue-500', lab(D65, '55.4 23.4 -73.0')],
      ['Tailwind\'s violet-500', lab(D65, '51.1 63.3 -80.5')],
      ['sRGB\'s blue written as oklch()', lab(D65, '32.3 79.2 -107.9')],
      ['a mid gray', lab(D50, '50 0 0')],
      ['black and white', (doc) => ({ content: `/CS0 cs 100 0 0 sc 0 0 600 800 re f 0 0 0 sc ${FILL_SQUARE}`, resources: { ColorSpace: { CS0: doc.context.obj(['Lab', D50] as never) } } })],
    ])('accepts %s', async (_name, build) => {
      expect((await upload(build)).ok).toBe(true);
      expect(await sealRefused(await colourPdf(build))).toBe(false);
    });
  });

  // The same colours reach a /Lab space without an operand: as the results
  // of a tint transform or of a shading's function, as the entries of an
  // /Indexed table, as a mesh's vertices, as an image's samples. pdf.js
  // brings a* and b* within the /Range and PDFium does not, so results past
  // it are one colour on the signing page and many in Chrome: text in tint
  // 1 on a square in tint 0 of `/C0 [50 0 0] /C1 [50 80 0]` over a /Range
  // of [0 0 0 0] is gray on gray for the signer and magenta on gray there.
  describe('a /Lab colour that does not come from an operand is held to the same', () => {
    const D50 = { WhitePoint: [0.964296, 1, 0.825105], Range: [-125, 125, -125, 125] };
    const D65 = { WhitePoint: [0.950456, 1, 1.089058], Range: [-125, 125, -125, 125] };
    const NARROW = { WhitePoint: [0.9505, 1, 1.089], Range: [0, 0, 0, 0] };
    const spot = (space: Record<string, unknown>, c0: number[], c1: number[], extra: Record<string, unknown> = {}): ColourCase =>
      spaceFill(() => separation({ ...exponential(c0, c1), ...extra }, ['Lab', space]), '/CS0 cs 1 scn');
    const labShading = (space: Record<string, unknown>, fn: unknown, extra: Record<string, unknown> = {}) =>
      shadingCase(axialShading({ ColorSpace: ['Lab', space], Function: fn, ...extra }));
    /** A table of /Lab colours as an /Indexed space or an image holds them: a byte for L*, a* and b*, over 0 to 100 and a /Range of -125 to 125. */
    const bytes = (...colours: number[][]) => colours.flatMap(([l, a, b]) => [Math.round((l! / 100) * 255), Math.round(((a! + 125) / 250) * 255), Math.round(((b! + 125) / 250) * 255)]);
    const sampled = (doc: PDFDocument, samples: number[], dict: Record<string, unknown>) =>
      stream(doc, new Uint8Array(samples), { FunctionType: 0, BitsPerSample: 8, ...dict });
    const WHITE = [100, 0, 0];
    const BLUE = [55.4, 23.4, -73.0];
    const FAR = [50, 65, -112.583302];

    it.each<[string, ColourCase, RegExp]>([
      // pdf.js (0, 148, 255) for every tint; PDFium (0, 255, 255) for tint 1 on (0, 157, 255).
      ['a tint transform whose b* runs past the default /Range', spot({ WhitePoint: [0.9505, 1, 1.089] }, [60, 0, -100], [60, 0, -500]), /tint transform gives/],
      // pdf.js (109, 109, 109) for every tint; PDFium (234, 0, 121) for tint 1.
      ['one whose a* runs past a /Range of [0 0 0 0]', spot(NARROW, [50, 0, 0], [50, 80, 0]), /tint transform gives/],
      ['one inside the /Range that ends on lch(50% 130 300)', spot(D50, WHITE, FAR), /tint transform gives/],
      ['one that reaches such a colour only at its far end, by a high power', spot(D50, WHITE, FAR, { N: 500 }), /tint transform gives/],
      ['a stitched one with such a colour between two parts', spaceFill(() => separation({
        FunctionType: 3, Domain: [0, 1], Bounds: [0.5], Encode: [0, 1, 0, 1], Functions: [exponential(WHITE, FAR), exponential(FAR, WHITE)],
      }, ['Lab', D50]), '/CS0 cs 1 scn'), /tint transform gives/],
      ['a sampled one with such a colour among its samples', spaceFill((doc) => separation(
        sampled(doc, bytes(WHITE, FAR, WHITE), { Domain: [0, 1], Range: [0, 100, -125, 125, -125, 125], Size: [3] }), ['Lab', D50],
      ), '/CS0 cs 1 scn'), /tint transform gives/],
      // A transform of two inks is not followed tint by tint: the whole box of its results is held.
      ['a tint transform of two inks whose results may be anywhere in Lab', spaceFill((doc) => ['DeviceN', ['A', 'B'], ['Lab', D65],
        sampled(doc, bytes(WHITE, WHITE, WHITE, WHITE), { Domain: [0, 1, 0, 1], Range: [0, 100, -125, 125, -125, 125], Size: [2, 2] })], '/CS0 cs 1 1 scn'), /tint transform gives/],
      ['a calculator tint transform that ends on such a colour', spaceFill((doc) => separation(
        calculator(doc, '{dup 50 mul 100 exch sub exch dup 65 mul exch -112.583302 mul }', 3, 1, { Range: [0, 100, -125, 125, -125, 125] }), ['Lab', D50],
      ), '/CS0 cs 1 scn'), /tint transform gives/],
      ['a calculator tint transform of two inks, one of which is such a colour', spaceFill((doc) => ['DeviceN', ['A', 'B'], ['Lab', D50],
        calculator(doc, '{exch dup 50 mul 100 exch sub exch dup 65 mul exch -112.583302 mul 4 -1 roll pop }', 3, 2, { Range: [0, 100, -125, 125, -125, 125] })], '/CS0 cs 1 1 scn'), /tint transform gives/],
      // pdf.js paints (109, 109, 109) across; PDFium a gradient up to (190, 82, 120).
      ['an axial shading whose function runs past a /Range of [0 0 0 0]', labShading(NARROW, exponential([50, 0, 0], [50, 90, 0])), /shading's function gives/],
      ['an axial shading that ends on lch(50% 130 300)', labShading(D50, exponential(WHITE, FAR)), /shading's function gives/],
      ['a shading with a function for each of L*, a* and b*', labShading(D50, [exponential([50], [50]), exponential([0], [65]), exponential([0], [-112])]), /shading's function gives/],
      ['a mesh whose function gives such a colour', shadingCase(meshShading([[0]], { ColorSpace: ['Lab', D50], Function: exponential(WHITE, FAR) })), /shading's function gives/],
      ['a mesh whose /Decode names all of Lab', shadingCase(meshShading([[128, 128, 128]], { ColorSpace: ['Lab', D50], Decode: [0, 600, 0, 800, 0, 100, -125, 125, -125, 125] })), /mesh shading's \/Decode gives/],
      ['an /Indexed table with such a colour', spaceFill(() => ['Indexed', ['Lab', D50], 1, PDFHexString.of(Buffer.from(bytes(WHITE, FAR)).toString('hex'))], '/CS0 cs 1 sc'), /Indexed colour space over a \/Lab space/],
    ])('refuses %s', async (_name, build, message) => {
      expect(await upload(build)).toEqual(REFUSED);
      expect(await drawsAlike(build)).toMatch(message);
      expect(await sealRefused(await colourPdf(build))).toBe(true);
    });

    it.each<[string, ColourCase]>([
      // A spot colour as Adobe's applications write one: white at no ink, the colour at full.
      ['a spot colour from white to Tailwind\'s blue-500', spot(D65, WHITE, BLUE, { Range: [0, 100, -128, 127, -128, 127] })],
      ['a spot colour from white to a mid gray, under D50', spot(D50, WHITE, [50, 0, 0])],
      ['a stitched tint transform through colours both paint alike', spaceFill(() => separation({
        FunctionType: 3, Domain: [0, 1], Bounds: [0.5], Encode: [0, 1, 0, 1], Functions: [exponential(WHITE, BLUE), exponential(BLUE, [0, 0, 0])],
      }, ['Lab', D65]), '/CS0 cs 1 scn')],
      ['a sampled tint transform of such colours', spaceFill((doc) => separation(
        sampled(doc, bytes(WHITE, BLUE, [0, 0, 0]), { Domain: [0, 1], Range: [0, 100, -125, 125, -125, 125], Size: [3] }), ['Lab', D65],
      ), '/CS0 cs 1 scn')],
      ['an axial shading from white to that blue', labShading(D65, exponential(BLUE, BLUE))],
      ['a mesh whose /Decode names grays alone', shadingCase(meshShading([[0, 128, 128]], { ColorSpace: ['Lab', D50], Decode: [0, 600, 0, 800, 0, 100, 0, 0, 0, 0] }))],
      ['an /Indexed table of such colours', spaceFill(() => ['Indexed', ['Lab', D65], 2, PDFHexString.of(Buffer.from(bytes(WHITE, BLUE, [0, 0, 0])).toString('hex'))], '/CS0 cs 1 sc')],
      // PANTONE 185 C as Ghostscript writes its tint transform: white at no ink, the red at full.
      ['a spot colour whose tint transform is a calculator function, as Ghostscript writes one', spaceFill((doc) => separation(
        calculator(doc, '{dup 52 mul 100 exch sub exch dup 76 mul exch 54 mul }', 3, 1, { Range: [0, 100, -128, 127, -128, 127] }),
        ['Lab', { WhitePoint: [0.9642, 1, 0.8249], Range: [-128, 127, -128, 127] }], 'PANTONE 185 C',
      ), '/CS0 cs 1 scn')],
      ['a calculator tint transform of two inks through colours both paint alike', spaceFill((doc) => ['DeviceN', ['A', 'B'], ['Lab', D65],
        calculator(doc, '{exch dup 45 mul 100 exch sub exch dup 23 mul exch -73 mul 4 -1 roll pop }', 3, 2, { Range: [0, 100, -125, 125, -125, 125] })], '/CS0 cs 1 1 scn')],
      // Not held: a picture's samples. A real one in /Lab has colours the two paint further apart.
      ['an image, whatever its samples', spaceImage(() => ['Lab', D50], Array.from({ length: 64 }, () => bytes(FAR)).flat())],
    ])('accepts %s', async (_name, build) => {
      expect((await upload(build)).ok).toBe(true);
      expect(await sealRefused(await colourPdf(build))).toBe(false);
    });
  });

  // The dictionary rules run on every copy of an envelope at every seal, in
  // one job: a swatch book of spot inks is followed ink by ink, and what
  // that may take in all is bounded for a copy.
  describe('a book of spot inks whose calculator tint transforms lead into /Lab', () => {
    const LAB_D50 = ['Lab', { WhitePoint: [0.9642, 1, 0.8249], Range: [-128, 127, -128, 127] }];
    /** `count` inks as Ghostscript writes them: white at no ink, at full a colour both viewers paint alike. */
    const book = (count: number): ColourCase => (doc) => ({
      content: `/CS0 cs 1 scn ${FILL_SQUARE}`,
      resources: {
        ColorSpace: Object.fromEntries(Array.from({ length: count }, (_unused, i) => [`CS${i}`, separation(
          calculator(doc, `{dup ${30 + (i % 27)} mul 100 exch sub exch dup ${10 + (i % 31)} mul exch ${5 + (i % 23)} mul }`, 3, 1, { Range: [0, 100, -128, 127, -128, 127] }),
          LAB_D50, `Ink ${i}`,
        )])),
      },
    });

    it('follows sixty inks, as Ghostscript writes a swatch book, in a small part of what a copy may take', async () => {
      const doc = await colourDocument(book(60));
      const started = performance.now();
      assertResourcesDrawAlike(doc);
      // A second and a half before each ink's results were tried only as closely as they lie; a sixteenth of one now.
      expect(performance.now() - started).toBeLessThan(1000);
      expect((await upload(book(60))).ok).toBe(true);
    });

    it('refuses a copy whose inks take more stretches to follow than a copy may, as too complex', async () => {
      const doc = await colourDocument(book(4000));
      expect(() => assertResourcesDrawAlike(doc)).toThrow(PdfComplexityError);
      expect(await upload(book(4000))).toEqual({ ok: false, key: 'pdf_too_complex' });
    });

    it('still follows as many stretches as a copy could before its other colour work was counted with them', async () => {
      // 1,547 of these inks take the 32,768 stretches a copy may, or nearly, and one more is past them.
      expect(await drawsAlike(book(1547))).toBe('ok');
      const doc = await colourDocument(book(1548));
      expect(() => assertResourcesDrawAlike(doc)).toThrow(/stretches to follow into \/Lab/);
    });

    // What is counted is the work, wherever it is done: a charge for each
    // point or each stretch missed what makes a point or a stretch dear,
    // and that a function is followed again for every space that names it.
    it.each<[string, ColourCase]>([
      // 19.6 s a copy, for an eighth of what a copy could be charged: 33 points of 20,000 results for each ink.
      ['one sampled tint transform of two samples and 20,000 results, shared by 1,000 /Lab inks', (doc) => {
        const fn = stream(doc, new Uint8Array(2 * 20000).fill(128), {
          FunctionType: 0, Domain: [0, 1], Range: [0, 100, -128, 127, -128, 127, ...Array.from({ length: 2 * 19997 }, (_unused, i) => i % 2)], Size: [2], BitsPerSample: 8,
        });
        return { content: `/CS0 cs 1 scn ${FILL_SQUARE}`, resources: { ColorSpace: Object.fromEntries(Array.from({ length: 1000 }, (_unused, i) => [`CS${i}`, separation(fn, LAB_D50, `Ink ${i}`)])) } };
      }],
      // 12.1 s a copy: every stretch runs the whole program.
      ['one calculator tint transform of 19,000 tokens, shared by 8,000 /Lab inks', (doc) => {
        const fn = calculator(doc, `{pop 50 ${'1 mul '.repeat(9497)}0 0}`, 3, 1, { Range: [0, 100, -128, 127, -128, 127] });
        return { content: `/CS0 cs 1 scn ${FILL_SQUARE}`, resources: { ColorSpace: Object.fromEntries(Array.from({ length: 8000 }, (_unused, i) => [`CS${i}`, separation(fn, LAB_D50, `Ink ${i}`)])) } };
      }],
      ['that program, 4 MB of blanks in it, under 300 inks', (doc) => {
        const fn = calculator(doc, `{pop 50 ${' '.repeat(4_000_000)}0 0}`, 3, 1, { Range: [0, 100, -128, 127, -128, 127] });
        return { content: `/CS0 cs 1 scn ${FILL_SQUARE}`, resources: { ColorSpace: Object.fromEntries(Array.from({ length: 300 }, (_unused, i) => [`CS${i}`, separation(fn, LAB_D50, `Ink ${i}`)])) } };
      }],
      ['one stitching function of 2,000 parts, shared by 300 /Lab inks', (doc) => {
        const fn = doc.context.register(doc.context.obj({
          FunctionType: 3, Domain: [0, 1], Bounds: Array.from({ length: 1999 }, (_unused, k) => (k + 1) / 2000), Encode: Array.from({ length: 4000 }, (_unused, i) => i % 2),
          Functions: Array.from({ length: 2000 }, () => ({ FunctionType: 2, Domain: [0, 1], C0: [60, 0, 0], C1: [60, 0, 0], N: 1 })),
        }));
        return { content: `/CS0 cs 1 scn ${FILL_SQUARE}`, resources: { ColorSpace: Object.fromEntries(Array.from({ length: 300 }, (_unused, i) => [`CS${i}`, separation(fn, LAB_D50, `Ink ${i}`)])) } };
      }],
    ])('refuses a copy of %s, as too complex and in little time', async (_name, build) => {
      const doc = await colourDocument(build);
      const started = performance.now();
      expect(() => assertResourcesDrawAlike(doc)).toThrow(PdfComplexityError);
      expect(performance.now() - started).toBeLessThan(4000);
      expect(await upload(build)).toEqual({ ok: false, key: 'pdf_too_complex' });
    });

    // A stream is decoded once for a copy, however many spaces name it,
    // and at what its filters cost: pdf-lib's RunLength decoder takes 25 ns
    // a byte when every block of the data is a byte or two long, ten times
    // Flate, and one 4 MiB lookup table written so, under 40 /Indexed
    // spaces over /Lab, was decoded 40 times: 8 s a copy, for less than the
    // bound, and five such copies 39 s of one seal.
    /** RunLength with every byte a literal block of its own: two bytes in for each out. */
    const blockAByte = (data: Uint8Array): Uint8Array => {
      const out = new Uint8Array(2 * data.length + 1);
      for (let i = 0; i < data.length; i++) out[2 * i + 1] = data[i]!;
      out[2 * data.length] = 128;
      return out;
    };
    const lookupOf = (bytes: number, salt = 0) => Uint8Array.from({ length: bytes }, (_unused, k) => (k % 3 === 0 ? 60 + salt : 128));
    /** `count` /Indexed spaces over /Lab for each of the lookup streams `streams` gives. */
    const lookups = (count: number, streams: (doc: PDFDocument) => unknown[]): ColourCase => (doc) => {
      const all = streams(doc);
      return {
        content: `/CS0 cs 0 sc ${FILL_SQUARE}`,
        resources: { ColorSpace: Object.fromEntries(all.flatMap((lookup, n) => Array.from({ length: count }, (_unused, i) => [n === 0 ? `CS${i}` : `CS${n}x${i}`, ['Indexed', LAB_D50, 255, lookup]]))) },
      };
    };
    const MIB = 1024 * 1024;

    it('decodes a lookup table once for all the /Indexed spaces that share it', async () => {
      const build = lookups(40, (doc) => [stream(doc, blockAByte(lookupOf(4 * MIB)), { Filter: 'RunLengthDecode' })]);
      const doc = await colourDocument(build);
      // As the seal runs the rules, under a decode budget.
      const started = performance.now();
      await assertCopyResourcesDrawAlike(doc);
      // A fifth of a second for the one decoding, where forty took eight.
      expect(performance.now() - started).toBeLessThan(2500);
    });

    it.each<[string, ColourCase]>([
      ['seven lookup tables of 4 MiB, each a RunLength block a byte', lookups(1, (doc) => Array.from({ length: 7 }, (_unused, n) => stream(doc, blockAByte(lookupOf(4 * MIB, n)), { Filter: 'RunLengthDecode' })))],
      ['a lookup table of 4 MiB behind RunLength three times over', lookups(1, (doc) => [stream(doc, blockAByte(blockAByte(blockAByte(lookupOf(4 * MIB)))), { Filter: ['RunLengthDecode', 'RunLengthDecode', 'RunLengthDecode'] })])],
    ])('refuses a copy of %s, as too complex', async (_name, build) => {
      const doc = await colourDocument(build);
      const started = performance.now();
      await expect(assertCopyResourcesDrawAlike(doc)).rejects.toBeInstanceOf(PdfComplexityError);
      expect(performance.now() - started).toBeLessThan(4000);
      expect(await upload(build)).toEqual({ ok: false, key: 'pdf_too_complex' });
    });

    it.each<[string, (doc: PDFDocument) => unknown]>([
      ['Flate', (doc) => stream(doc, new Uint8Array(deflateSync(lookupOf(768))), { Filter: 'FlateDecode' })],
      // As an encoder writes it: runs as repeats, the rest in literal blocks of up to 128.
      ['RunLength', (doc) => stream(doc, Uint8Array.from([...Array.from({ length: 6 }, (_unused, n) => [127, ...lookupOf(128, n)]).flat(), 128]), { Filter: 'RunLengthDecode' })],
      ['ASCIIHex and Flate', (doc) => stream(doc, new TextEncoder().encode(`${Buffer.from(deflateSync(lookupOf(768))).toString('hex')}>`), { Filter: ['ASCIIHexDecode', 'FlateDecode'] })],
    ])('accepts a palette of 256 /Lab colours behind %s, under two hundred spaces', async (_name, lookup) => {
      const build = lookups(200, (doc) => [lookup(doc)]);
      expect(await drawsAlike(build)).toBe('ok');
      expect((await upload(build)).ok).toBe(true);
    });

    it('still follows one such function under a few inks, and a long program once', async () => {
      const wide: ColourCase = (doc) => {
        const fn = stream(doc, new Uint8Array(2 * 2000).fill(128), {
          FunctionType: 0, Domain: [0, 1], Range: [0, 100, -128, 127, -128, 127, ...Array.from({ length: 2 * 1997 }, (_unused, i) => i % 2)], Size: [2], BitsPerSample: 8,
        });
        return { content: `/CS0 cs 1 scn ${FILL_SQUARE}`, resources: { ColorSpace: { CS0: separation(fn, LAB_D50), CS1: separation(fn, LAB_D50, 'Other') } } };
      };
      expect(await drawsAlike(wide)).toBe('ok');
      const long = spaceFill((doc) => separation(calculator(doc, `{pop 50 ${'1 mul '.repeat(9497)}0 0}`, 3, 1, { Range: [0, 100, -128, 127, -128, 127] }), LAB_D50), '/CS0 cs 1 scn');
      expect((await upload(long)).ok).toBe(true);
    });

    // The same holds for the inks whose tint transforms are followed point
    // by point, and for /Indexed tables of /Lab colours: 2,000 sampled
    // transforms took 4.3 s a copy, at every seal, with nothing to bound them.
    /** A sampled tint transform of `size` samples from white to a gray both paint alike, its own for each `i`. */
    const sampledInk = (doc: PDFDocument, size: number, i: number) => separation(stream(
      doc, Uint8Array.from({ length: 3 * size }, (_unused, k) => (k % 3 === 0 ? 255 - ((Math.floor(k / 3) + i) % 100) : 128)),
      { FunctionType: 0, Domain: [0, 1], Range: [0, 100, -128, 127, -128, 127], Size: [size], BitsPerSample: 8 },
    ), LAB_D50, `Ink ${i}`);
    const sampledBook = (count: number, size = 256): ColourCase => (doc) => ({
      content: `/CS0 cs 1 scn ${FILL_SQUARE}`,
      resources: { ColorSpace: Object.fromEntries(Array.from({ length: count }, (_unused, i) => [`CS${i}`, sampledInk(doc, size, i)])) },
    });
    const indexedBook = (count: number): ColourCase => () => ({
      content: `/CS0 cs 1 sc ${FILL_SQUARE}`,
      resources: {
        ColorSpace: Object.fromEntries(Array.from({ length: count }, (_unused, i) => [`CS${i}`, [
          'Indexed', LAB_D50, 255, PDFHexString.of(Array.from({ length: 256 }, (_u, k) => `${((k + i) % 256).toString(16).padStart(2, '0')}8080`).join('')),
        ]])),
      },
    });

    it('follows sixty inks whose tint transforms are sampled, and a hundred /Indexed tables of /Lab colours', async () => {
      expect((await upload(sampledBook(60))).ok).toBe(true);
      expect(await sealRefused(await colourPdf(sampledBook(60)))).toBe(false);
      expect((await upload(indexedBook(100))).ok).toBe(true);
    });

    /** A /DeviceN space of four inks whose tint transform is a table of 17 samples an ink, flat, so that both viewers read it alike. */
    const fourInkTables = (count: number): ColourCase => (doc) => ({
      content: `/CS0 cs 1 1 1 1 scn ${FILL_SQUARE}`,
      resources: {
        ColorSpace: Object.fromEntries(Array.from({ length: count }, (_unused, i) => [`CS${i}`, ['DeviceN', ['A', 'B', 'C', 'D'], 'DeviceRGB', stream(
          doc, new Uint8Array(17 ** 4 * 3).fill(i % 200),
          { FunctionType: 0, Domain: [0, 1, 0, 1, 0, 1, 0, 1], Range: [0, 1, 0, 1, 0, 1], Size: [17, 17, 17, 17], BitsPerSample: 8 },
        )]])),
      },
    });

    it('follows a few tables of four inks', async () => {
      expect(await drawsAlike(fourInkTables(4))).toBe('ok');
    });

    it.each<[string, ColourCase]>([
      ['30 tables of four inks, 17 samples each', fourInkTables(30)],
      ['2,000 sampled tint transforms into /Lab', sampledBook(2000)],
      ['a few sampled tint transforms of 60,000 samples each', sampledBook(4, 60000)],
      ['8,000 /Indexed tables of /Lab colours', indexedBook(8000)],
    ])('refuses a copy of %s, as too complex', async (_name, build) => {
      const doc = await colourDocument(build);
      const started = performance.now();
      expect(() => assertResourcesDrawAlike(doc)).toThrow(PdfComplexityError);
      expect(performance.now() - started).toBeLessThan(4000);
      expect(await upload(build)).toEqual({ ok: false, key: 'pdf_too_complex' });
    });

    it('still refuses an ink the two paint more than a shade apart, wherever on its way from white that is', async () => {
      const far = (program: string): ColourCase => spaceFill((doc) => separation(calculator(doc, program, 3, 1, { Range: [0, 100, -128, 127, -128, 127] }), LAB_D50), '/CS0 cs 1 scn');
      // At full tint, and only between a tint of 0.4 and 0.6 (a* swings out and back).
      expect(await drawsAlike(far('{dup 50 mul 100 exch sub exch dup 65 mul exch -112.583302 mul }'))).toMatch(/tint transform gives/);
      expect(await drawsAlike(far('{dup 50 mul 100 exch sub exch dup dup 1 exch sub mul 4 mul dup 65 mul exch -112.583302 mul 3 -1 roll pop }'))).toMatch(/tint transform gives/);
    });
  });

  // PDFium does not build a /Separation or /DeviceN space over an alternate
  // that is itself one, or an /Indexed space, and keeps the colour it had:
  // pdf.js (0, 0, 0), PDFium (255, 255, 255).
  it.each<[string, ColourCase]>([
    ['a /Separation space', spaceFill(() => separation(exponential([1], [1]), separation(exponential([0], [0]), 'DeviceGray', 'Other')), '1 g /CS0 cs 1 scn')],
    ['an /Indexed space', spaceFill(() => separation(exponential([1], [1]), ['Indexed', 'DeviceGray', 1, PDFHexString.of('0000')]), '1 g /CS0 cs 1 scn')],
    ['a /DeviceN space, under a /DeviceN space', spaceFill(() => ['DeviceN', ['A'], ['DeviceN', ['B'], 'DeviceGray', exponential([0], [0])], exponential([1], [1])], '1 g /CS0 cs 1 scn')],
    ['a /Separation space, for an image', spaceImage(() => separation(exponential([1], [1]), separation(exponential([0], [0]), 'DeviceGray', 'Other')), [255])],
  ])('refuses a spot colour whose alternate is %s', async (_name, build) => {
    expect(await upload(build)).toEqual(REFUSED);
    expect(await drawsAlike(build)).toMatch(/not one viewers build alike|tint transform/);
    expect(await sealRefused(await colourPdf(build))).toBe(true);
  });

  // pdf.js paints with the results a function has, zeros for the rest, and
  // reads the inputs it expects; PDFium sets no colour unless the function
  // takes a number for each colorant and gives one for each component.
  describe('a function is held to the inputs and outputs of its use, whatever its type', () => {
    const sampled = (doc: PDFDocument, samples: number[], dict: Record<string, unknown>) =>
      stream(doc, new Uint8Array(samples), { FunctionType: 0, BitsPerSample: 8, ...dict });
    it.each<[string, ColourCase, RegExp]>([
      // Each: pdf.js (0, 0, 0) or (255, 0, 0), PDFium (255, 255, 255).
      ['an exponential tint transform of one result over /DeviceRGB', spaceFill(() => separation(exponential([0], [0]), 'DeviceRGB'), '1 g /CS0 cs 1 scn'), /tint transform/],
      ['a sampled one of one result over /DeviceRGB', spaceFill((doc) => separation(sampled(doc, [0, 0], { Domain: [0, 1], Range: [0, 1], Size: [2] }), 'DeviceRGB'), '1 g /CS0 cs 1 scn'), /tint transform/],
      ['a sampled one of two inputs for one colorant', spaceFill((doc) => separation(sampled(doc, [255, 0, 255, 0], { Domain: [0, 1, 0, 1], Range: [0, 1], Size: [2, 2] })), '1 g /CS0 cs 1 scn'), /tint transform/],
      ['an exponential one, of one input, for two colorants', spaceFill(() => ['DeviceN', ['A', 'B'], 'DeviceGray', exponential([1], [0])], '1 g /CS0 cs 1 1 scn'), /tint transform/],
      ['a stitching one whose parts give one result, over /DeviceRGB', spaceFill(() => separation({
        FunctionType: 3, Domain: [0, 1], Functions: [exponential([0], [0])], Bounds: [], Encode: [0, 1],
      }, 'DeviceRGB'), '1 g /CS0 cs 1 scn'), /tint transform/],
      ['a tint transform that is no function', spaceFill(() => separation({ FunctionType: 7 }), '1 g /CS0 cs 1 scn'), /tint transform/],
      ['an axial shading in /DeviceRGB whose function gives one result', shadingCase(axialShading({ ColorSpace: 'DeviceRGB' })), /shading's function/],
      ['a radial one', shadingCase(axialShading({ ShadingType: 3, Coords: [200, 200, 0, 200, 200, 150], ColorSpace: 'DeviceRGB' })), /shading's function/],
      ['a shading whose sampled function takes two numbers', shadingCase((doc) => axialShading({
        Function: sampled(doc, [0, 0, 0, 0], { Domain: [0, 1, 0, 1], Range: [0, 1], Size: [2, 2] }),
      })(doc)), /shading's function/],
      ['a shading in /DeviceRGB with an array of two functions', shadingCase(axialShading({ ColorSpace: 'DeviceRGB', Function: [exponential([0], [0]), exponential([0], [0])] })), /shading's function/],
    ])('refuses %s', async (_name, build, message) => {
      expect(await upload(build)).toEqual(REFUSED);
      expect(await drawsAlike(build)).toMatch(message);
      expect(await sealRefused(await colourPdf(build))).toBe(true);
    });

    it.each<[string, ColourCase]>([
      ['a tint transform of three results over /DeviceRGB', spaceFill(() => separation(exponential([1, 1, 1], [0, 0, 0]), 'DeviceRGB'), '/CS0 cs 1 scn')],
      ['a sampled one, as Ghostscript writes a spot colour it converts', spaceFill((doc) => separation(sampled(doc, [255, 255, 255, 0, 0, 0], { Domain: [0, 1], Range: [0, 1, 0, 1, 0, 1], Size: [2] }), 'DeviceRGB'), '/CS0 cs 1 scn')],
      // Results past the last component: both viewers take the first ones. pdf.js and PDFium (0, 0, 0).
      ['a tint transform of three results over /DeviceGray', spaceFill(() => separation(exponential([1, 1, 1], [0, 0, 0])), '/CS0 cs 1 scn')],
      ['a shading in /DeviceGray whose function gives three', shadingCase(axialShading({ Function: exponential([0, 1, 1], [0, 1, 1]) }))],
      ['a shading in /DeviceRGB with a function for each component', shadingCase(axialShading({ ColorSpace: 'DeviceRGB', Function: [exponential([0], [0]), exponential([0], [0]), exponential([0], [0])] }))],
      ['a shading in a spot colour, as Ghostscript writes one', shadingCase(axialShading({ ColorSpace: separation(exponential([1], [0])), Function: exponential([1], [1]) }))],
    ])('accepts %s', async (_name, build) => {
      expect(await ink(ok(await upload(build)).bytes)).toBeGreaterThan(0.99);
    });
  });

  describe('a tint transform that jumps between tints a float cannot tell apart is refused', () => {
    const stitchedTint = (bounds: number[], parts: unknown[]) => separation({
      FunctionType: 3, Domain: [0, 1], Bounds: bounds, Encode: parts.flatMap(() => [0, 1]), Functions: parts,
    });
    const BLACK = exponential([0], [0]);
    const WHITE = exponential([1], [1]);

    it.each<[string, ColourCase, 'black' | 'white']>([
      // pdf.js compares the tint with the bound as doubles; PDFium reads both as one float.
      ['a bound a float\'s rounding above the tint', spaceFill(() => stitchedTint([0.50000001], [BLACK, WHITE]), '/CS0 cs 0.5 scn'), 'black'],
      ['the parts the other way round', spaceFill(() => stitchedTint([0.50000001], [WHITE, BLACK]), '/CS0 cs 0.5 scn'), 'white'],
      ['a tint a float\'s rounding below a bound a float holds', spaceFill(() => stitchedTint([0.5], [BLACK, WHITE]), '/CS0 cs 0.49999999 scn'), 'black'],
      ['a part of no width between the two', spaceFill(() => stitchedTint([0.5, 0.5], [BLACK, exponential([0], [1]), WHITE]), '/CS0 cs 0.49999999 scn'), 'black'],
    ])('refuses %s', async (_name, build, pdfjs) => {
      expect(await ink(await colourPdf(build))).toBe(pdfjs === 'black' ? 1 : 0);
      expect(await upload(build)).toEqual(REFUSED);
      expect(await drawsAlike(build)).toMatch(/tint transform jumps/);
      expect(await sealRefused(await colourPdf(build))).toBe(true);
    });

    it('refuses a Type 2 tint transform whose power makes most of 1 from a tint a float reads as 0', async () => {
      const build = spaceFill(() => separation({ FunctionType: 2, Domain: [0, 1], C0: [1], C1: [0], N: 0.001 }), `/CS0 cs 0.${'0'.repeat(45)}1 scn`);
      expect(await ink(await colourPdf(build))).toBe(1);
      expect(await upload(build)).toEqual(REFUSED);
    });

    it('accepts a stitched tint transform whose parts meet at their bound', async () => {
      const build = spaceFill(() => stitchedTint([0.5], [exponential([1], [0.5]), exponential([0.5], [0])]), '/CS0 cs 1 scn');
      expect(await ink(ok(await upload(build)).bytes)).toBe(1);
    });

    it('accepts a gradient with a hard stop, as WeasyPrint writes one and as Chrome does', async () => {
      const gradient = (bounds: number[]) => shadingCase(axialShading({
        Function: { FunctionType: 3, Domain: [0, 1], Bounds: bounds, Encode: [0, 1, 0, 1, 0, 1], Functions: [BLACK, exponential([0], [1]), WHITE] },
      }));
      for (const bounds of [[0.5, 0.5], [0.5, 0.50001001]]) {
        const { bytes } = ok(await upload(gradient(bounds)));
        // Black up to the middle of the square, white after it.
        expect(await inkFraction(await rasterPage(bytes), { ...SQUARE_REGION, width: 95 })).toBeGreaterThan(0.99);
        expect(await inkFraction(await rasterPage(bytes), { ...SQUARE_REGION, x: SQUARE_REGION.x + 105, width: 95 })).toBe(0);
      }
    });

    // cairo and WeasyPrint write a colour stop at 0% or at 100% as a part of no width at that end of
    // the function's /Domain. Both viewers start at the end itself, on the same side of the bound,
    // and neither runs the function at the far end.
    it.each<[string, Record<string, unknown>, 'black' | 'white']>([
      ['at 0%', { Function: { FunctionType: 3, Domain: [0, 1], Bounds: [0], Encode: [0, 1, 0, 1], Functions: [WHITE, BLACK] } }, 'black'],
      ['twice at 0%', { Function: { FunctionType: 3, Domain: [0, 1], Bounds: [0, 0], Encode: [0, 1, 0, 1, 0, 1], Functions: [WHITE, WHITE, BLACK] } }, 'black'],
      ['at 100%', { Function: { FunctionType: 3, Domain: [0, 1], Bounds: [1], Encode: [0, 1, 0, 1], Functions: [BLACK, WHITE] } }, 'black'],
      ['at both ends of a /Domain that is not 0 to 1', {
        Domain: [0.2, 0.8],
        Function: { FunctionType: 3, Domain: [0.2, 0.8], Bounds: [0.2, 0.8], Encode: [0, 1, 0, 1, 0, 1], Functions: [WHITE, BLACK, WHITE] },
      }, 'black'],
    ])('accepts a gradient with a hard stop %s, as cairo and WeasyPrint write one', async (_name, extra, colour) => {
      const { bytes } = ok(await upload(shadingCase(axialShading(extra))));
      expect(await ink(bytes)).toBe(colour === 'black' ? 1 : 0);
    });

    it.each<[string, Record<string, unknown>]>([
      ['a float\'s rounding above the start', { Function: { FunctionType: 3, Domain: [0, 1], Bounds: [0.00000001], Encode: [0, 1, 0, 1], Functions: [WHITE, BLACK] } }],
      // pdf.js reads the start as a float, a hair below 0.7, and so before the bound; PDFium reads both as one float.
      ['at the start of a shading that starts inside its function\'s /Domain', {
        Domain: [0.7, 1], Function: { FunctionType: 3, Domain: [0, 1], Bounds: [0.7], Encode: [0, 1, 0, 1], Functions: [WHITE, BLACK] },
      }],
    ])('refuses a gradient with a hard stop %s', async (_name, extra) => {
      const build = shadingCase(axialShading(extra));
      expect(await upload(build)).toEqual(REFUSED);
      expect(await drawsAlike(build)).toMatch(/shading runs a function that jumps/);
    });

    it('refuses a shading whose /Domain ends a float\'s rounding from its function\'s jump', async () => {
      const build = shadingCase(axialShading({
        Domain: [0, 0.49999999],
        Function: { FunctionType: 3, Domain: [0, 1], Bounds: [0.5], Encode: [0, 1, 0, 1], Functions: [BLACK, WHITE] },
      }));
      expect(await upload(build)).toEqual(REFUSED);
      expect(await drawsAlike(build)).toMatch(/shading runs a function that jumps/);
    });
  });

  it.each<[string, ColourCase]>([
    ['a /Lab colour', spaceFill(() => ['Lab', { WhitePoint: [0.9505, 1, 1.089] }], '/CS0 cs 5 0 0 sc')],
    ['a /Lab image with no /Decode', spaceImage(() => ['Lab', { WhitePoint: [0.9505, 1, 1.089] }], Array.from({ length: 192 }, (_, i) => (i % 3 === 0 ? 0 : 128)))],
    ['a /Lab image with its default /Decode', spaceImage(() => ['Lab', { WhitePoint: [0.9505, 1, 1.089], Range: [-128, 127, -128, 127] }],
      Array.from({ length: 192 }, (_, i) => (i % 3 === 0 ? 0 : 128)), { Decode: [0, 100, -128, 127, -128, 127] })],
    ['a /CalRGB colour', spaceFill(() => calRgb(), '/CS0 cs 0 0 0 sc')],
    ['a /Separation image under an inverting /Decode', spaceImage(() => separation(exponential([1], [0])), [0], { Decode: [1, 0] })],
    ['one whose /Decode keeps within 0 to 1, whatever the /Domain', spaceImage(
      () => separation({ FunctionType: 2, Domain: [0, 2], C0: [1], C1: [0], N: 1 }), [255], { Decode: [0.25, 1] },
    )],
    ['a device gray image whose /Decode reaches past 1, which both clip alike', spaceImage(() => 'DeviceGray', [0], { Decode: [0, 2] })],
  ])('accepts %s', async (_name, build) => {
    const { bytes } = ok(await upload(build));
    expect(await ink(bytes)).toBeGreaterThan(0.99);
  });

  it('tells a colour space\'s shape as both viewers build it', async () => {
    const doc = await PDFDocument.create();
    const shape = (value: unknown) => colourSpaceShape(doc, doc.context.obj(value as never));
    expect(shape('DeviceCMYK')).toEqual({ components: 4, tint: false });
    expect(shape(['DeviceRGB'])).toEqual({ components: 3, tint: false });
    expect(shape('Pattern')).toBe('pattern');
    expect(shape(['Pattern', 'DeviceRGB'])).toBe('pattern');
    expect(shape(['Separation', 'Spot', 'DeviceCMYK', exponential([0], [1])])).toEqual({ components: 1, tint: true });
    expect(shape(['DeviceN', ['A', 'B', 'C'], 'DeviceCMYK', exponential([0], [1])])).toEqual({ components: 3, tint: true });
    expect(shape(['Indexed', 'DeviceRGB', 7, PDFHexString.of('00')])).toEqual({ components: 1, tint: false, high: 7 });
    for (const unbuildable of ['RGB', 'Nope', ['DeviceRGB', 1], ['Foo'], ['Indexed', 'DeviceRGB', 300, PDFHexString.of('00')], ['Indexed', ['Indexed', 'DeviceGray', 0, PDFHexString.of('00')], 0, PDFHexString.of('00')], ['Separation', 'Spot', 'DeviceCMYK'], ['DeviceN', [], 'DeviceCMYK', exponential([0], [1])], 5]) {
      expect(shape(unbuildable), JSON.stringify(unbuildable)).toBeUndefined();
    }
  });
});

describe('an ExtGState transfer function only one viewer applies is refused', () => {
  const invert = exponential([1], [0]);
  const hidden = `/GS0 gs 0 g ${FILL_SQUARE}`;
  const sampled = (doc: PDFDocument, samples = [255, 0]) =>
    stream(doc, new Uint8Array(samples), { FunctionType: 0, Domain: [0, 1], Range: [0, 1], Size: [samples.length], BitsPerSample: 8 });
  const stitched = (parts: unknown[]) => ({ FunctionType: 3, Domain: [0, 1], Functions: parts, Bounds: parts.slice(1).map((_part, i) => (i + 1) / parts.length), Encode: parts.flatMap(() => [0, 1]) });
  it.each<[string, ColourCase]>([
    ['a /TR of an unknown function type: pdf.js drops the opacity with it', stateCase(() => ({ GS0: { ca: 0, TR: { FunctionType: 7 } } }), hidden)],
    ['a /TR that throws when evaluated', stateCase((doc) => ({ GS0: { ca: 0, TR: calculator(doc, '{ pop pop }') } }), hidden)],
    ['a bad /TR after another ExtGState hid the box', stateCase(() => ({ GS0: { ca: 0 }, GS1: { ca: 1, TR: { FunctionType: 7 } } }), `/GS0 gs /GS1 gs 0 g ${FILL_SQUARE}`)],
    ['a /TR array of three', stateCase(() => ({ GS0: { ca: 0, TR: ['Identity', 'Identity', 'Identity'] } }), hidden)],
    ['a /TR that is no function', stateCase(() => ({ GS0: { ca: 0, TR: 5 } }), hidden)],
    ['a stitched /TR over an unknown function type', stateCase(() => ({ GS0: { TR: stitched([{ FunctionType: 9 }]) } }), hidden)],
    ['a /TR2 function, which PDFium applies and pdf.js ignores', stateCase(() => ({ GS0: { TR2: invert } }), hidden)],
    ['a /TR function beside /TR2 /Default, which PDFium ignores', stateCase(() => ({ GS0: { TR2: 'Default', TR: invert } }), hidden)],
    ['a calculator /TR with `not`', stateCase((doc) => ({ GS0: { TR: calculator(doc, '{ pop 0 not }') } }), hidden)],
    ['a /TR function in an ExtGState no resources list', (doc) => ({ content: `0 g ${FILL_SQUARE}`, resources: { Properties: { P0: { Spare: stream(doc, '', { Holder: [{ TR: invert }] }) } } } })],
    ['a stitched /TR that names its parts more often than is followed', stateCase((doc) => {
      const wide = (part: unknown) => doc.context.register(doc.context.obj(stitched(Array<unknown>(8).fill(part)) as never));
      return { GS0: { TR: wide(wide(wide(wide(wide(invert))))) } };
    }, hidden)],
  ])('%s', async (_name, build) => {
    expect(await upload(build)).toEqual(REFUSED);
    expect(await drawsAlike(build)).toMatch(/ExtGState|PostScript calculator function|Type 3 function/);
  });

  // A function every viewer builds is still drawn three ways. pdf.js applies
  // one only as a canvas filter, which its node build (the upload check's)
  // lacks: under an inverting /TR the box is black there and white in PDFium
  // and Chrome's pdf.js (PDFium 151 and Chromium, measured). PDFium ignores
  // an array of one, which pdf.js applies, and pdf.js in a browser stops
  // drawing the page when a function stands among /Identity entries. So the
  // copy is written without the function, and every viewer draws the box as
  // the content colours it.
  const withoutTransfer = async (build: ColourCase) => {
    const { bytes } = ok(await upload(build));
    for (const { dict } of everyContainer(await PDFDocument.load(bytes))) {
      expect(dict?.get(PDFName.of('TR'), true)).toBeUndefined();
      expect(dict?.get(PDFName.of('FunctionType'), true)).toBeUndefined();
    }
    return bytes;
  };
  it.each<[string, ColourCase]>([
    ['an inverting exponential /TR', stateCase(() => ({ GS0: { TR: invert } }), hidden)],
    ['an exponential /TR that leaves black as it is', stateCase(() => ({ GS0: { TR: exponential([0], [1]) } }), hidden)],
    ['a sampled /TR, as Ghostscript writes `settransfer`', stateCase((doc) => ({ GS0: { Type: 'ExtGState', TR: sampled(doc) } }), hidden)],
    ['three sampled functions and /Identity, as Ghostscript writes `setcolortransfer`', stateCase((doc) => ({ GS0: { Type: 'ExtGState', TR: [sampled(doc), sampled(doc, [0, 128]), sampled(doc), 'Identity'] } }), hidden)],
    ['a stitched /TR', stateCase(() => ({ GS0: { TR: stitched([invert, invert]) } }), hidden)],
    ['a calculator /TR both viewers compute alike', stateCase((doc) => ({ GS0: { TR: calculator(doc, '{ 1 exch sub }') } }), hidden)],
    ['a /TR array of one function, which PDFium ignores and pdf.js applies', stateCase(() => ({ GS0: { TR: [invert] } }), hidden)],
    ['four /TR functions', stateCase(() => ({ GS0: { TR: [invert, invert, invert, invert] } }), hidden)],
    ['a /TR function among /Identity entries', stateCase(() => ({ GS0: { TR: [invert, 'Identity', exponential([0], [1]), 'Identity'] } }), hidden)],
    ['a /TR function in a form\'s ExtGState', (doc) => ({
      content: '/Fx Do',
      resources: { XObject: { Fx: stream(doc, hidden, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Resources: { ExtGState: { GS0: { TR: invert } } } }) } },
    })],
    ['one ExtGState with a /TR function under two names', (doc) => {
      const state = doc.context.register(doc.context.obj({ TR: invert }));
      return { content: `/GS1 gs 0 g ${FILL_SQUARE}`, resources: { ExtGState: { GS0: state, GS1: state } } };
    }],
  ])('writes the copy without %s', async (_name, build) => {
    expect(await ink(await withoutTransfer(build))).toBeGreaterThan(0.99);
    // The file as uploaded, which is what a copy made before the rewrite holds, is refused.
    expect(await drawsAlike(build)).toMatch(/An ExtGState has a transfer function \(\/TR\) other than \/Identity or \/Default/);
  });

  it('keeps the rest of an ExtGState whose /TR function it removes', async () => {
    const bytes = await withoutTransfer(stateCase(() => ({ GS0: { ca: 0, TR: invert } }), hidden));
    expect(await ink(bytes)).toBeLessThan(0.01);
    const kept = await withoutTransfer(stateCase(() => ({ GS0: { ca: 0 }, GS1: { ca: 1, TR: invert } }), `/GS0 gs /GS1 gs 0 g ${FILL_SQUARE}`));
    expect(await ink(kept)).toBeGreaterThan(0.99);
  });

  it('removes only a /TR a `gs` can name, and leaves what the copy is refused for', async () => {
    const doc = await colourDocument(() => ({
      content: hidden,
      resources: {
        ExtGState: {
          GS0: { LW: 2, TR: invert },
          GS1: { TR: { FunctionType: 7 } },
          GS2: { TR2: 'Default', TR: invert },
          GS3: { TR2: invert },
          GS4: { TR: ['Identity', 'Identity', 'Identity'] },
          GS5: { TR: [invert, invert] },
          GS6: { TR: 'Identity' },
          GS7: { TR: ['Identity'] },
        },
        Properties: { P0: { TR: invert } },
      },
    }));
    removeTransferFunctions(doc);
    const resources = doc.getPage(0).node.Resources()!;
    const keys = (dict: PDFDict) => dict.keys().map((key) => key.decodeText());
    const states = resources.lookup(PDFName.of('ExtGState'), PDFDict);
    expect(states.keys().map((name) => keys(states.lookup(name, PDFDict)))).toEqual([['LW'], ['TR'], ['TR2', 'TR'], ['TR2'], ['TR'], ['TR'], ['TR'], ['TR']]);
    expect(keys(resources.lookup(PDFName.of('Properties'), PDFDict).lookup(PDFName.of('P0'), PDFDict))).toEqual(['TR']);
  });

  it.each<[string, ColourCase]>([
    ['no /TR', stateCase(() => ({ GS0: { CA: 1 } }), hidden)],
    ['/TR /Identity', stateCase(() => ({ GS0: { TR: 'Identity' } }), hidden)],
    ['/TR /Default', stateCase(() => ({ GS0: { TR: 'Default' } }), hidden)],
    ['/TR2 /Default, as Adobe applications write it', stateCase(() => ({ GS0: { TR2: 'Default', BG2: 'Default', UCR2: 'Default', SA: true, OP: false } }), hidden)],
    ['/TR2 /Default beside /TR /Identity', stateCase(() => ({ GS0: { TR2: 'Default', TR: 'Identity' } }), hidden)],
    ['a /TR array of one /Identity', stateCase(() => ({ GS0: { TR: ['Identity'] } }), hidden)],
    ['a /TR array of four /Identity', stateCase(() => ({ GS0: { TR: ['Identity', 'Identity', 'Identity', 'Identity'] } }), hidden)],
  ])('accepts %s as it is', async (_name, build) => {
    expect(await drawsAlike(build)).toBe('ok');
    expect(await ink(ok(await upload(build)).bytes)).toBeGreaterThan(0.99);
  });

  it('pins pdf.js\'s warning for an ExtGState it drops', async () => {
    const bytes = await colourPdf(stateCase(() => ({ GS0: { ca: 0, TR: { FunctionType: 7 } } }), hidden));
    const err = await assertPdfjsDrawsAllContent(bytes, await PDFDocument.load(bytes)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PdfjsContentError);
    expect((err as PdfjsContentError).kind).toBe('ext_gstate_dropped');
    expect((err as PdfjsContentError).warning).toMatch(PDFJS_EXT_GSTATE_DROPPED);
    expect((err as PdfjsContentError).warning).toBe('getOperatorList - ignoring ExtGState: "FormatError: Unknown type of function".');
  });

  it('leaves alone a `gs` that names no dictionary, which no viewer applies', async () => {
    for (const [resources, reason] of [
      [{ ExtGState: {} }, 'GState should be a dictionary.'],
      [{}, 'ExtGState should be a dictionary.'],
    ] as const) {
      const bytes = await colourPdf(() => ({ content: `/Nope gs 0 g ${FILL_SQUARE}`, resources }));
      const warnings = await pdfjsEvaluatorWarnings(bytes, await PDFDocument.load(bytes));
      expect(warnings).toEqual([`getOperatorList - ignoring ExtGState: "FormatError: ${reason}".`]);
      expect(PDFJS_EXT_GSTATE_DROPPED.test(warnings[0]!)).toBe(false);
      const { bytes: canonical } = ok(await canonicalizeUploadedPdf(bytes));
      expect(await ink(canonical)).toBeGreaterThan(0.99);
    }
    // A `gs` given something other than a name is not that case.
    expect(PDFJS_EXT_GSTATE_DROPPED.test('getOperatorList - ignoring ExtGState: "FormatError: GState must be referred to by name.".')).toBe(true);
  });

  it('refuses a copy made before the rule at the seal', async () => {
    expect(await sealRefused(await colourPdf(stateCase(() => ({ GS0: { ca: 0, TR: { FunctionType: 7 } } }), hidden)))).toBe(true);
    expect(await sealRefused(await colourPdf(stateCase(() => ({ GS0: { TR: invert } }), hidden)))).toBe(true);
    expect(await sealRefused(await colourPdf(stateCase(() => ({ GS0: { TR: 'Identity' } }), hidden)))).toBe(false);
  });
});

it('the colour rules run from assertResourcesDrawAlike, so on every copy at every seal', async () => {
  const doc = await colourDocument(spaceFill(() => ['CalGray', { WhitePoint: [0.9505, 1, 1.089] }], '/CS0 cs 0 sc'));
  expect(() => assertColourResourcesDrawAlike(doc)).toThrow(ResourceDrawError);
  expect(() => assertResourcesDrawAlike(doc)).toThrow(ResourceDrawError);
});
