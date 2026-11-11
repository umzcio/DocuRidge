/**
 * Colour spaces, functions, shadings and transfer functions that pdf.js and
 * PDFium turn into different colours (colour-check.ts, ps-function.ts,
 * icc-profile.ts, and the colour operands rule of content-lexer.ts): each
 * is refused at upload, or rewritten to what pdf.js reads, and a copy made
 * before these rules is refused at the seal. The controls are what real
 * producers write, and must stay accepted.
 */
import { describe, expect, it } from 'vitest';
import { PDFBool, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber } from 'pdf-lib';
import { canonicalizeUploadedPdf, type CanonicalizeResult } from './canonicalize';
import { isolatePageContents } from './page-content';
import { SealedContentStructureError, pageTreeLeaves } from './page-tree';
import { PdfjsContentError, assertPdfjsDrawsAllContent, pdfjsEvaluatorWarnings } from './pdfjs-content-check';
import { ResourceDrawError, assertResourcesDrawAlike } from './resource-check';
import { renderSealedEnvelope, type SealRenderInput } from './seal-render';
import { appendUprightPages } from './upright-page';
import { inkFraction, rasterPage } from './__fixtures__/raster';
import { SQUARE_REGION } from './__fixtures__/divergence-pdf';
import {
  FILL_SQUARE, SHADE_SQUARE, SWAPPED_PRIMARIES, TONE, axialShading, calculator, cmykProfile, colourDocument, colourPdf,
  exponential, grayProfile, iccBased, rgbProfile, separation, shadingCase, spaceFill, spaceImage, stateCase, stream,
  type ColourCase,
} from './__fixtures__/colour-pdf';
import { solidPng } from '../verify/__fixtures__/sealed-pdf';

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
const ink = async (bytes: Uint8Array) => inkFraction(await rasterPage(bytes), SQUARE_REGION);

/** A canonical copy as a version before these rules wrote it: every colour space, function and ExtGState as uploaded. */
async function olderCopy(original: Uint8Array): Promise<Uint8Array> {
  const source = await PDFDocument.load(original);
  isolatePageContents(source, pageTreeLeaves(source, { mode: 'source', maxPages: 10 }));
  const drawn = await PDFDocument.create({ updateMetadata: false });
  await appendUprightPages(drawn, source.getPages());
  const out = await PDFDocument.create({ updateMetadata: false });
  for (const page of await out.copyPages(drawn, drawn.getPageIndices())) out.addPage(page);
  return out.save({ useObjectStreams: false });
}

/** Seal `bytes` as an envelope's one document, as a copy the current canonicalizer did not check. */
function seal(bytes: Uint8Array): Promise<Uint8Array> {
  const input: SealRenderInput = {
    fieldFont: 'sans',
    items: [{ bytes, fields: [{ type: 'SIGNATURE', page: 1, x: 0.6, y: 0.1, w: 0.3, h: 0.1, value: null, recipientId: 'r1' }] }],
    recipients: [{
      id: 'r1', name: 'Alice', email: 'alice@example.com',
      signatures: [{ imagePngBase64: solidPng(0, 0, 0, 8).toString('base64'), typedSignature: null, fieldId: 'f1' }],
    }],
    fieldsById: { f1: { type: 'SIGNATURE' } },
    auditPage: {
      id: 'e1', title: 'T', createdBy: null, org: null,
      items: [{ title: 'd.pdf', documentFile: { sha256: '0'.repeat(64) }, canonicalSha256: '1'.repeat(64) }],
      recipients: [], fields: [], auditEvents: [],
    },
  };
  return renderSealedEnvelope(input, async () => new TextEncoder().encode('{}'));
}
const sealRefused = async (original: Uint8Array) =>
  (await seal(await olderCopy(original)).catch((e: unknown) => e)) instanceof SealedContentStructureError;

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
    ['a transfer function with `not`', stateCase((doc) => ({ GS0: { TR: calculator(doc, '{ pop 0 not }') } }), `/GS0 gs 0 g ${FILL_SQUARE}`)],
  ])('%s', async (_name, build) => {
    expect(await upload(build)).toEqual(REFUSED);
    expect(await drawsAlike(build)).toMatch(/PostScript calculator function/);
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
  const radial = (extra: Record<string, unknown>) => (doc: PDFDocument) => doc.context.obj({
    ShadingType: 3, ColorSpace: 'DeviceGray', Coords: [200, 200, 0, 200, 200, 300], Extend: [PDFBool.True, PDFBool.True], Function: exponential([0], [0]), ...extra,
  } as never);
  it.each<[string, ColourCase]>([
    ['an axial /Domain [1 0], which pdf.js paints nothing for', shadingCase(axialShading({ Domain: [1, 0] }))],
    ['an axial /Domain [0 0]', shadingCase(axialShading({ Domain: [0, 0] }))],
    ['an axial /Domain of three numbers', shadingCase(axialShading({ Domain: [1, 0, 1] }))],
    ['an axial /Domain with a reference in it', shadingCase((doc) => axialShading({ Domain: [0, doc.context.register(PDFNumber.of(1))] })(doc))],
    ['a reversed /Domain in a shading pattern', (doc) => ({
      content: `/Pattern cs /P0 scn ${FILL_SQUARE}`, resources: { Pattern: { P0: { PatternType: 2, Shading: axialShading({ Domain: [1, 0] })(doc) } } },
    })],
    ['a radial /Domain [1 0]', shadingCase(radial({ Domain: [1, 0] }))],
    ['an axial /Background with an end not extended, which pdf.js paints for `sh`', shadingCase(axialShading({ Coords: [150, 0, 155, 0], Extend: [PDFBool.False, PDFBool.False], Background: [0] }))],
    ['a radial /Background, which pdf.js ignores when extended', shadingCase(radial({ Background: [0] }))],
    ['a /Domain past its function\'s', shadingCase(axialShading({ Domain: [0, 2], Function: exponential([1], [0.6]) }))],
    ['a /ShadingType that is not an integer', shadingCase(axialShading({ ShadingType: PDFNumber.of(2.5) }))],
    ['the key /CS, which pdf.js reads ahead of /ColorSpace', shadingCase(axialShading({ CS: 'DeviceCMYK' }))],
  ])('%s', async (_name, build) => {
    expect(await upload(build)).toEqual(REFUSED);
    expect(await drawsAlike(build)).toMatch(/shading/);
  });

  it.each<[string, ColourCase]>([
    ['an axial shading with no /Domain', shadingCase(axialShading())],
    ['an axial /Domain [0 1]', shadingCase(axialShading({ Domain: [0, 1] }))],
    ['a radial /Domain [0 1]', shadingCase(radial({ Domain: [0, 1] }))],
    ['an axial /Background extended both ways, which nothing shows', shadingCase(axialShading({ Background: [0] }))],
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
