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
import { colourOperandFault, colourProgram, type OperandSpace } from './content-lexer';
import { GraphicsStateError, assertColourOperandsAgree, isolatePageContents } from './page-content';
import { SealedContentStructureError, pageTreeLeaves } from './page-tree';
import { PDFJS_COLOUR_SPACE_REPLACED, PdfjsContentError, assertPdfjsDrawsAllContent, pdfjsEvaluatorWarnings } from './pdfjs-content-check';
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
    ['a /CalRGB colour', spaceFill(() => ['CalRGB', { WhitePoint: [0.9505, 1, 1.089] }], '/CS0 cs 0 0 0 sc')],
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
      ['a non-name operand', '5 cs', 'colour_space_unresolved'],
      ['/RGB', '/RGB cs 0 0 0 sc', 'colour_space_unresolved'],
      ['/DeviceRGBA', '/DeviceRGBA cs', 'colour_space_unresolved'],
      ['a resolved four-component space', '/CS0 cs 0 0 0 1 scn', undefined],
      ['a resolved space, short', '/CS0 cs 0 0 0 scn', 'colour_operands'],
      ['a tint above 1', '/T0 cs 1.5 scn', 'colour_operands'],
      ['a tint of 1', '/T0 cs 1 scn', undefined],
      ['an index in range', '/I0 cs 3 sc', undefined],
      ['an index out of range', '/I0 cs 4 sc', 'colour_operands'],
      ['an unknown space is not checked', '/U0 cs 1 2 3 4 5 scn', undefined],
    ])('%s', (_name, content, expected) => {
      expect(fault(content, {
        CS0: { components: 4, tint: false }, T0: { components: 1, tint: true }, I0: { components: 1, tint: false, high: 3 }, U0: 'unknown',
      })).toBe(expected);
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

  it('follows a soft mask\'s /G from the `gs` that sets it, in both viewers\' starting spaces', async () => {
    const masked = (group: string): ColourCase => (doc) => ({
      content: `0 0 0 rg /GS0 gs ${FILL_SQUARE}`,
      resources: { ExtGState: { GS0: { SMask: { S: 'Luminosity', G: stream(doc, group, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Group: { S: 'Transparency', CS: 'DeviceGray' } }) } } } },
    });
    // Three operands fit the caller's /DeviceRGB (pdf.js) and not the initial /DeviceGray (PDFium).
    await expect(colourDocument(masked('1 1 1 sc 0 0 600 800 re f')).then(assertColourOperandsAgree)).rejects.toBeInstanceOf(GraphicsStateError);
    assertColourOperandsAgree(await colourDocument(masked('1 g 0 0 600 800 re f')));
  });
});
