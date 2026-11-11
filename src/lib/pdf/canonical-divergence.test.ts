/**
 * Shapes pdf.js (the sender's review of the original) and pdf-lib read
 * differently: the canonical copy must render each as pdf.js renders the
 * original, or the upload is refused. Raster comparisons render both with
 * pdf.js on a canvas, as the builder and the signing page do.
 */
import { describe, expect, it, vi } from 'vitest';
import { deflateSync } from 'node:zlib';
import { PDFBool, PDFDict, PDFDocument, PDFName, PDFNumber, PDFStream, PDFString } from 'pdf-lib';
import {
  CANONICAL_CONTENT_CAP, CANONICAL_GROWTH_FACTOR, CANONICAL_GROWTH_SLACK, CanonicalizeRefusal, assertCanonicalGrowth,
  canonicalizeUploadedPdf, type CanonicalizeResult,
} from './canonicalize';
import { CANONICAL_GROWTH_MESSAGE } from './canonical-result';
import { PdfComplexityError } from './seal-limits';
import { appendUprightPages } from './upright-page';
import { renderSealedEnvelope, type SealRenderInput } from './seal-render';
import { SealedContentStructureError, pageTreeLeaves } from './page-tree';
import { isolatePageContents } from './page-content';
import { pageInk, rasterPage, inkFraction } from './__fixtures__/raster';
import { solidPng } from '../verify/__fixtures__/sealed-pdf';
import {
  ANNOT_REGION, COMMENT_ACROSS_MEMBERS, CROPPED_ANNOT_REGION, ORIGIN_BOX_REGION, SECOND_ANNOT_REGION, SPLIT_OPERATOR,
  SQUARE_REGION, ancestorResourcesPdf, contentArrayPdf, inheritedAnnotsPdf, inheritedResourcesWidgetNamePdf,
  inheritedWidgetAndSquarePdf, nullAnnotsPdf, nullFieldTypeButtonPdf, nullPageBoxPdf, nullResourcesPdf,
  resourcelessAppearancePdf, sharedAppearanceVariedRectsPdf, sharedClippingAppearancePdf, sharedContentPagesPdf, sharedMemberPagesPdf,
  sharedWidgetPdf, softMaskRestorePdf, splitInlineOptionalContentPdf, surplusRestorePdf, widgetAppearancePdf,
  widgetSurplusRestorePdf, formCallPdf, LEFTOVER_PATH_FORM, PATH_AT_DO, TEXT_CLIP_LEFT_OPEN, widgetAfterPageEndPdf,
  PATH_AT_TEXT_SHOW, type3GlyphPdf, OPERATOR_IN_OPEN_PATH, CLIP_IN_TEXT_OBJECT, ET_IN_PATTERN_CELL, tilingPatternPdf,
  EVALUATOR_STOP, evaluatorStopPdf, uncolouredPatternPdf,
  type0Type3GlyphPdf, TYPE0_TYPE3_GLYPH, PAGE_LEVEL_D1, GLYPH_OUTSIDE_D1_BOX, CLIP_WITHOUT_PATH, RUN_IN_TEXT_OBJECT, type3GlyphFormPdf,
} from './__fixtures__/divergence-pdf';
import {
  imageSquarePdf, layeredFormsPdf, markedSquarePdf, ocg, pngRows, softMaskedSquarePdf, squareFormPdf, squareImagePdf, tiledSquarePdf,
} from './__fixtures__/resource-pdf';

function ok(result: CanonicalizeResult): Extract<CanonicalizeResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected a canonical file, got the refusal ${result.key}`);
  return result;
}

/** Inks SQUARE_REGION. */
const SQUARE = '0 g 100 100 200 200 re f';

/** Ink of `region` on each page, original vs canonical, both through pdf.js. */
async function inkPerPage(bytes: Uint8Array, region: typeof SQUARE_REGION, pages: number): Promise<number[]> {
  const out: number[] = [];
  for (let p = 1; p <= pages; p++) out.push(inkFraction(await rasterPage(bytes, p), region));
  return out;
}

describe('a /Contents array is joined as pdf.js joins it: with nothing between streams', () => {
  it('draws an operator split across two streams (`r` + `e`), as pdf.js does', async () => {
    const original = await contentArrayPdf(SPLIT_OPERATOR);
    expect(await pageInk(original, SQUARE_REGION)).toBeGreaterThan(0.99);
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  it('keeps a comment that runs into the next stream a comment, as pdf.js does', async () => {
    const original = await contentArrayPdf(COMMENT_ACROSS_MEMBERS);
    expect(await pageInk(original, SQUARE_REGION)).toBe(0);
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await pageInk(bytes, SQUARE_REGION)).toBe(0);
  });

  it('finds an inline /OC dictionary split across two streams', async () => {
    const original = await splitInlineOptionalContentPdf();
    expect(await pageInk(original, SQUARE_REGION)).toBe(0);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'hidden_layers' });
  });
});

describe('content that restores a graphics state it did not save is refused', () => {
  it.each(['crop', 'rotate', 'clip', 'nested'] as const)('page content shape: %s', async (shape) => {
    expect(await canonicalizeUploadedPdf(await surplusRestorePdf(shape))).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('in a widget appearance the form is flattened from', async () => {
    expect(await canonicalizeUploadedPdf(await widgetSurplusRestorePdf())).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it.each([
    ['an ExtGState /SMask /G with no /Subtype', {}],
    ['a soft mask set inside another soft mask\'s /G', { nested: true }],
  ])('in a soft mask pdf.js runs as a form: %s', async (_name, options) => {
    expect(await canonicalizeUploadedPdf(await softMaskRestorePdf(options))).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('accepts saves left open at the end (pdf.js closes them) and draws as before', async () => {
    const original = await contentArrayPdf(['q 0 0 0 rg', ' 100 100 200 200 re f q']);
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  /**
   * A canonical copy as canonicalization wrote it before it checked this:
   * the page embedded as it is (version 1) or, with `isolate`, from its
   * content form (version 2).
   */
  async function unbalancedCanonical(original?: Uint8Array, isolate = false): Promise<Uint8Array> {
    const source = await PDFDocument.load(original ?? await surplusRestorePdf('clip'));
    if (isolate) isolatePageContents(source, pageTreeLeaves(source, { mode: 'source', maxPages: 10 }));
    const drawn = await PDFDocument.create({ updateMetadata: false });
    await appendUprightPages(drawn, source.getPages());
    const out = await PDFDocument.create({ updateMetadata: false });
    for (const page of await out.copyPages(drawn, drawn.getPageIndices())) out.addPage(page);
    return out.save({ useObjectStreams: false });
  }

  it.each([
    ['page content (version 1 copy)', () => unbalancedCanonical()],
    ['a soft mask /G with no /Subtype (version 2 copy)', async () => unbalancedCanonical(await softMaskRestorePdf(), true)],
    ['a soft mask in a soft mask\'s resources (version 2 copy)', async () => unbalancedCanonical(await softMaskRestorePdf({ nested: true }), true)],
    ['a form that ends in an open path (version 3 copy)', async () => unbalancedCanonical(await formCallPdf(LEFTOVER_PATH_FORM.attack), true)],
    ['page content that ends in an open path (version 1 copy)', async () =>
      unbalancedCanonical(await contentArrayPdf(['0 g 100 100 200 200 re f 100 300 200 -200 re']))],
    ['a tiling pattern cell that runs `ET` with a path open (version 3 copy)', async () =>
      unbalancedCanonical(await tilingPatternPdf(ET_IN_PATTERN_CELL.attack), true)],
    ['content pdf.js stops evaluating at a pattern colour naming no pattern (version 4 copy)', async () =>
      unbalancedCanonical(await evaluatorStopPdf(`${EVALUATOR_STOP.attacks['a pattern colour naming no pattern']} ${SQUARE}`), true)],
    ['page content that runs `d1` outside a glyph (version 4 copy)', async () =>
      unbalancedCanonical(await contentArrayPdf([PAGE_LEVEL_D1.attack]), true)],
    ['a glyph a Type0 font with a Type3 descendant lists (version 4 copy)', async () =>
      unbalancedCanonical(await type0Type3GlyphPdf(TYPE0_TYPE3_GLYPH.attack.page, TYPE0_TYPE3_GLYPH.attack.glyph), true)],
    ['a `d1` glyph that draws outside its box (version 4 copy)', async () =>
      unbalancedCanonical(await type3GlyphPdf(GLYPH_OUTSIDE_D1_BOX.page, GLYPH_OUTSIDE_D1_BOX.attack), true)],
    ['a clip marked with no path open (version 4 copy)', async () =>
      unbalancedCanonical(await contentArrayPdf([CLIP_WITHOUT_PATH.attack]), true)],
    ['a form run inside a text object (version 4 copy)', async () =>
      unbalancedCanonical(await formCallPdf(RUN_IN_TEXT_OBJECT.formWithTextObject.attack), true)],
    ['a Type3 glyph that runs `BT` and `ET` (version 4 copy)', async () =>
      unbalancedCanonical(await type3GlyphPdf(RUN_IN_TEXT_OBJECT.glyph.attack.page, RUN_IN_TEXT_OBJECT.glyph.attack.glyph), true)],
    ['a form a Type3 glyph runs that holds `BT` and `ET` (version 4 copy)', async () =>
      unbalancedCanonical(await type3GlyphFormPdf('BT ET'), true)],
    ['a number with an exponent (version 4 copy)', async () =>
      unbalancedCanonical(await contentArrayPdf(['0 g 100 100 2e2 2e2 re f']), true)],
    ['tokens run together (version 4 copy)', async () =>
      unbalancedCanonical(await contentArrayPdf(['1 g 0g 100 100 200 200 re f']), true)],
    ['an inline image mask with /D [0.5 0] (version 4 copy)', async () =>
      unbalancedCanonical(await contentArrayPdf([`0 g q 200 0 0 200 100 100 cm BI /IM true /W 8 /H 8 /D [0.5 0] ID ${'\x00'.repeat(8)} EI Q`]), true)],
  ])('refuses to seal a stored canonical copy with content the upload check refuses now: %s', async (_name, stored) => {
    const bytes = await stored();
    const input: SealRenderInput = {
      fieldFont: 'sans',
      items: [{ bytes, fields: [{ type: 'SIGNATURE', page: 1, x: 0.1, y: 0.1, w: 0.3, h: 0.1, value: null, recipientId: 'r1' }] }],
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
    const sign = vi.fn(async () => new TextEncoder().encode('{}'));
    const err = await renderSealedEnvelope(input, sign).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SealedContentStructureError);
    expect(sign).not.toHaveBeenCalled();
  });
});

/** A version 1 canonical copy of `original`: its pages embedded as they are, with no content form of their own. */
async function uprightCopy(original: Uint8Array): Promise<Uint8Array> {
  const source = await PDFDocument.load(original);
  const drawn = await PDFDocument.create({ updateMetadata: false });
  await appendUprightPages(drawn, source.getPages());
  const out = await PDFDocument.create({ updateMetadata: false });
  for (const page of await out.copyPages(drawn, drawn.getPageIndices())) out.addPage(page);
  return out.save({ useObjectStreams: false });
}

describe('a path or text clip left open does not cross into other content', () => {
  // pdf.js keeps the current path and text held for a clip on its canvas,
  // so they cross a form's end or start; other viewers drop them there.
  it.each([
    ['a form that ends in an unpainted clockwise square, before the page clips to it', LEFTOVER_PATH_FORM],
    ['a path still open at `Do`', PATH_AT_DO],
    ['a form that ends after text shown in clipping mode, with no `ET`', TEXT_CLIP_LEFT_OPEN],
  ])('refuses %s, which pdf.js alone hides', async (_name, shapes) => {
    const original = await formCallPdf(shapes.attack);
    expect(await pageInk(original, SQUARE_REGION)).toBe(0);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });

    const control = await formCallPdf(shapes.control);
    const { bytes } = ok(await canonicalizeUploadedPdf(control));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  it('refuses a path still open at a text-show operator, which a Type3 glyph would fill in pdf.js alone', async () => {
    // pdf.js runs the glyph's procedure without starting a new path, so the
    // glyph's white `f` fills the page's square; other viewers keep it black.
    const original = await type3GlyphPdf(PATH_AT_TEXT_SHOW.attack, PATH_AT_TEXT_SHOW.glyph);
    expect(await pageInk(original, SQUARE_REGION)).toBe(0);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });

    const control = await type3GlyphPdf(PATH_AT_TEXT_SHOW.control, PATH_AT_TEXT_SHOW.glyph);
    expect(await pageInk(control, SQUARE_REGION)).toBeGreaterThan(0.99);
    const { bytes } = ok(await canonicalizeUploadedPdf(control));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  it.each(Object.entries(OPERATOR_IN_OPEN_PATH))(
    'refuses %s between building a path and painting it, where pdf.js alone drops the path',
    async (_name, { build, attack, control }) => {
      // ISO 32000 8.5.1 allows only path construction and `W`/`W*` there.
      const original = await build(attack);
      expect(await pageInk(original, SQUARE_REGION)).toBe(0);
      expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });

      const { bytes } = ok(await canonicalizeUploadedPdf(await build(control)));
      expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
    },
  );

  it('refuses a clip built inside a text object, which pdf.js alone drops', async () => {
    const original = await contentArrayPdf([CLIP_IN_TEXT_OBJECT.attack]);
    expect(await pageInk(original, SQUARE_REGION)).toBeGreaterThan(0.99);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });

    const { bytes } = ok(await canonicalizeUploadedPdf(await contentArrayPdf([CLIP_IN_TEXT_OBJECT.control])));
    expect(await pageInk(bytes, SQUARE_REGION)).toBe(0);
  });

  it('refuses a tiling pattern cell that runs `ET` between building a path and painting it', async () => {
    const original = await tilingPatternPdf(ET_IN_PATTERN_CELL.attack);
    expect(await pageInk(original, SQUARE_REGION)).toBe(0);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });

    const { bytes } = ok(await canonicalizeUploadedPdf(await tilingPatternPdf(ET_IN_PATTERN_CELL.control)));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  it('ends a path the page content leaves open, so a widget flattened after it still draws', async () => {
    const original = await widgetAfterPageEndPdf('100 300 200 -200 re');
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  it.each([
    ['canonicalized now', false],
    // As a copy that bypassed the check would be: the page embedded as it is.
    ['stored unchecked', true],
  ])('leaves no open path for a stamp to stroke in the seal (%s)', async (_name, unchecked) => {
    // A CHECKBOX stamp is drawn with `S`, which in pdf.js would also stroke
    // a subpath left over from the page.
    const lineRegion = { x: 380, y: 120, width: 200, height: 300 };
    const original = await contentArrayPdf(['0 g 400 400 m 550 700 l']);
    const bytes = unchecked ? await uprightCopy(original) : ok(await canonicalizeUploadedPdf(original)).bytes;
    const input: SealRenderInput = {
      fieldFont: 'sans',
      items: [{
        bytes, contentChecked: unchecked,
        fields: [{ type: 'CHECKBOX', page: 1, x: 0.05, y: 0.85, w: 0.05, h: 0.04, value: 'true', recipientId: 'r1' }],
      }],
      recipients: [{ id: 'r1', name: 'Alice', email: 'alice@example.com', signatures: [] }],
      fieldsById: {},
      auditPage: {
        id: 'e1', title: 'T', createdBy: null, org: null,
        items: [{ title: 'd.pdf', documentFile: { sha256: '0'.repeat(64) }, canonicalSha256: '1'.repeat(64) }],
        recipients: [], fields: [], auditEvents: [],
      },
    };
    const sealed = await renderSealedEnvelope(input, async () => new TextEncoder().encode('{}'));
    expect(await pageInk(sealed, { x: 30, y: 680, width: 30, height: 32 })).toBeGreaterThan(0);
    expect(await pageInk(sealed, lineRegion)).toBe(0);
  });
});

describe('content pdf.js clips otherwise than other viewers is refused', () => {
  it('refuses page content that runs `d1` outside a glyph, which pdf.js alone clips to', async () => {
    const original = await contentArrayPdf([PAGE_LEVEL_D1.attack]);
    expect(await pageInk(original, SQUARE_REGION)).toBe(0);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });

    const { bytes } = ok(await canonicalizeUploadedPdf(await contentArrayPdf([PAGE_LEVEL_D1.control])));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  it('refuses a Type0 font with a Type3 descendant, whose /CharProcs pdf.js alone runs', async () => {
    const { attack, control } = TYPE0_TYPE3_GLYPH;
    const original = await type0Type3GlyphPdf(attack.page, attack.glyph);
    // In the copy version 4 made, the page drawn from its content form, the
    // glyph pops the copy's wrappers and hides the square in pdf.js.
    const source = await PDFDocument.load(original);
    isolatePageContents(source, pageTreeLeaves(source, { mode: 'source', maxPages: 10 }));
    expect(await pageInk(await uprightCopy(await source.save({ useObjectStreams: false })), SQUARE_REGION)).toBe(0);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });

    const { bytes } = ok(await canonicalizeUploadedPdf(await type3GlyphPdf(control.page, control.glyph)));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  it('refuses a `d1` glyph that draws outside its box, which pdf.js alone clips away', async () => {
    const original = await type3GlyphPdf(GLYPH_OUTSIDE_D1_BOX.page, GLYPH_OUTSIDE_D1_BOX.attack);
    expect(await pageInk(original, SQUARE_REGION)).toBeLessThan(0.01);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });

    const { bytes } = ok(await canonicalizeUploadedPdf(await type3GlyphPdf(GLYPH_OUTSIDE_D1_BOX.page, GLYPH_OUTSIDE_D1_BOX.control)));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  it('refuses a clip marked with no path open, which pdf.js drops at the next restore', async () => {
    // pdf.js inks the square; PDFium clips it to the unit square painted next.
    const original = await contentArrayPdf([CLIP_WITHOUT_PATH.attack]);
    expect(await pageInk(original, SQUARE_REGION)).toBeGreaterThan(0.99);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });

    const { bytes } = ok(await canonicalizeUploadedPdf(await contentArrayPdf([CLIP_WITHOUT_PATH.control])));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  it.each([
    ['a form that starts with `ET`', RUN_IN_TEXT_OBJECT.form],
    ['a form with a text object of its own', RUN_IN_TEXT_OBJECT.formWithTextObject],
  ])('refuses a `Do` inside a text object held for a clip, %s, whose content pdf.js alone hides', async (_name, { attack, control }) => {
    const original = await formCallPdf(attack);
    expect(await pageInk(original, SQUARE_REGION)).toBe(0);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });

    const { bytes } = ok(await canonicalizeUploadedPdf(await formCallPdf(control)));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  it('refuses a Type3 glyph that runs `BT` and `ET`, whose `ET` pdf.js alone applies the caller\'s text clip at', async () => {
    const { attack, control } = RUN_IN_TEXT_OBJECT.glyph;
    const original = await type3GlyphPdf(attack.page, attack.glyph);
    expect(await pageInk(original, SQUARE_REGION)).toBe(0);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });

    const { bytes } = ok(await canonicalizeUploadedPdf(await type3GlyphPdf(control.page, control.glyph)));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  it.each([
    ['an exponent', '0 g 100 100 2e2 2E2 re f'],
    ['an exponent in a matrix', 'q 1e0 0 0 1e0 0 0 cm 0 g 100 100 200 200 re f Q'],
    ['a minus sign in the middle', '0 g 100 100 200 2-00 re f'],
    ['a doubled sign', '0 g 300 300 --200 --200 re f'],
  ])('refuses a number pdf.js reads leniently and PDFium otherwise: %s', async (_name, attack) => {
    // pdf.js inks the square from these spellings; PDFium reads other numbers.
    const original = await contentArrayPdf([attack]);
    expect(await pageInk(original, SQUARE_REGION)).toBeGreaterThan(0.99);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });

    const { bytes } = ok(await canonicalizeUploadedPdf(await contentArrayPdf(['q 1 0 0 1 0 0 cm 0 g 100 100 200 200 re f Q'])));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  it.each([
    ['a number run into `g`, which pdf.js reads as black', '1 g 0g 100 100 200 200 re f', 1],
    ['a number run into `g`, which pdf.js reads as white', '0 g 1g 100 100 200 200 re f', 0],
    ['a number run into `re`', '0 g 100 100 200 200re f', 1],
    ['an operator run into the next', '0 g 100 100 200 200 re f 1 gq 0 0 600 800 re f Q', 0],
  ])('refuses tokens run together, which PDFium reads as one unknown keyword: %s', async (_name, attack, pdfJsInk) => {
    // PDFium drops the keyword and its operands, so it inks otherwise.
    const original = await contentArrayPdf([attack]);
    expect(await pageInk(original, SQUARE_REGION)).toBeCloseTo(pdfJsInk, 2);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });

    const { bytes } = ok(await canonicalizeUploadedPdf(await contentArrayPdf(['1 g 0 g 100 100 200 200 re f'])));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  /** The square drawn by an 8 x 8 inline image whose dictionary is `dict` and whose data is `data`. */
  const inlineImage = (dict: string, data: string) => contentArrayPdf([`0 g q 200 0 0 200 100 100 cm BI ${dict} ID ${data} EI Q`]);
  it.each([
    ['an image mask\'s /D [0.5 0], which pdf.js alone inverts', '/IM true /W 8 /H 8 /D [0.5 0]', '\x00'.repeat(8), 0],
    ['a grey image\'s /D of three values, which pdf.js alone ignores', '/W 8 /H 8 /BPC 8 /CS /G /D [1 0 0]', '\x00'.repeat(64), 1],
    ['an empty /Mask, which hides the image in pdf.js alone', '/W 8 /H 8 /BPC 8 /CS /G /Mask []', '\x32'.repeat(64), 0],
  ])('refuses an inline image dictionary PDFium reads otherwise: %s', async (_name, dict, data, pdfJsInk) => {
    const original = await inlineImage(dict, data);
    expect(await pageInk(original, SQUARE_REGION)).toBeCloseTo(pdfJsInk, 2);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });

    const { bytes } = ok(await canonicalizeUploadedPdf(await inlineImage('/IM true /W 8 /H 8 /D [1 0]', '\xff'.repeat(8))));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  it.each<[string, (ref: string) => string, string, number]>([
    // pdf.js follows a reference in an inline image's dictionary through the
    // file; PDFium's inline parser cannot read one.
    ['an /SMask by reference to an all-zero mask, which pdf.js alone applies', (ref) => `/W 8 /H 8 /BPC 8 /CS /G /SMask ${ref}`, '\x00'.repeat(64), 0],
    ['a /W by reference, which PDFium cannot read', (ref) => `/W ${ref} /H 8 /BPC 8 /CS /G`, '\x00'.repeat(64), 1],
  ])('refuses an inline image dictionary with %s', async (_name, dict, data, pdfJsInk) => {
    const doc = await PDFDocument.create();
    const smask = doc.context.register(doc.context.stream(new Uint8Array(64), {
      Type: 'XObject', Subtype: 'Image', Width: 8, Height: 8, ColorSpace: 'DeviceGray', BitsPerComponent: 8,
    } as never));
    const width = doc.context.register(doc.context.obj(8));
    const ref = dict('').includes('/SMask') ? `${smask.objectNumber} 0 R` : `${width.objectNumber} 0 R`;
    const page = doc.addPage([600, 800]);
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(`0 g q 200 0 0 200 100 100 cm BI ${dict(ref)} ID ${data} EI Q`)));
    page.node.set(PDFName.of('Resources'), doc.context.obj({}));
    const original = await doc.save({ useObjectStreams: false });
    expect(await pageInk(original, SQUARE_REGION)).toBeCloseTo(pdfJsInk, 2);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses a form a Type3 glyph runs that holds `BT` and `ET`, which uses up the caller\'s text clip in pdf.js alone', async () => {
    // Other viewers clip the square to the `M` (about a third of it inked).
    const original = await type3GlyphFormPdf('BT ET');
    expect(await pageInk(original, SQUARE_REGION)).toBeGreaterThan(0.99);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });

    const { bytes } = ok(await canonicalizeUploadedPdf(await type3GlyphFormPdf('')));
    const ink = await pageInk(bytes, SQUARE_REGION);
    expect(ink).toBeGreaterThan(0.1);
    expect(ink).toBeLessThan(0.6);
  });
});

describe('/Resources are merged from the page tree as pdf.js merges them', () => {
  it('draws an XObject only the /Pages root lists', async () => {
    const original = await ancestorResourcesPdf('xobject');
    expect(await pageInk(original, SQUARE_REGION)).toBeGreaterThan(0.99);
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  it('applies a transparent ExtGState only the /Pages root lists', async () => {
    const original = await ancestorResourcesPdf('extgstate');
    expect(await pageInk(original, SQUARE_REGION)).toBe(0);
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await pageInk(bytes, SQUARE_REGION)).toBe(0);
  });
});

describe('annotations and widgets are read where pdf.js reads them', () => {
  it('refuses a visible annotation listed only in the /Pages root /Annots', async () => {
    const original = await inheritedAnnotsPdf();
    expect(await inkPerPage(original, ANNOT_REGION, 2)).toEqual([1, 1]);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'visible_annotations' });
  });

  it('reads a page\'s own /Annots, even empty, instead of an inherited one, as pdf.js does', async () => {
    const original = await inheritedAnnotsPdf({ shadowed: true });
    expect(await inkPerPage(original, ANNOT_REGION, 2)).toEqual([0, 0]);
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await inkPerPage(bytes, ANNOT_REGION, 2)).toEqual([0, 0]);
  });

  it('refuses a widget listed on two pages (pdf.js draws it on both)', async () => {
    const original = await sharedWidgetPdf();
    expect(await inkPerPage(original, ANNOT_REGION, 2)).toEqual([1, 1]);
    const result = await canonicalizeUploadedPdf(original);
    expect(result).toMatchObject({ ok: false, key: 'unsupported_form' });
    expect(!result.ok && result.message).toMatch(/more than one page.*flattened PDF/);
  });

  it.each(['zero_bbox', 'no_subtype', 'rotated'] as const)(
    'draws a widget appearance as pdf.js does: %s',
    async (shape) => {
      const original = await widgetAppearancePdf(shape);
      expect(await pageInk(original, ANNOT_REGION)).toBeGreaterThan(0.99);
      const { bytes } = ok(await canonicalizeUploadedPdf(original));
      expect(await pageInk(bytes, ANNOT_REGION)).toBeGreaterThan(0.99);
    },
  );
});

describe('a null inheritable page attribute is the nearest value, as pdf.js reads it', () => {
  /** Page 1 of both files renders to the same size and the same dark pixels under pdf.js. */
  async function sameRaster(a: Uint8Array, b: Uint8Array) {
    const [ra, rb] = [await rasterPage(a), await rasterPage(b)];
    expect([rb.width, rb.height]).toEqual([ra.width, ra.height]);
    expect(rb.dark.filter((dark, i) => dark !== ra.dark[i]).length).toBe(0);
  }

  it.each([
    ['xobject', 'page'], ['xobject', 'intermediate'], ['extgstate', 'page'], ['extgstate', 'intermediate'],
  ] as const)('runs a page whose nearest /Resources is null with none (%s only on the root; null on the %s)', async (category, where) => {
    const original = await nullResourcesPdf(category, where);
    // No resources: the root's XObject is not drawn, its transparent ExtGState not applied.
    const expected = category === 'xobject' ? 0 : 1;
    expect(await pageInk(original, SQUARE_REGION)).toBe(expected);
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await pageInk(bytes, SQUARE_REGION)).toBe(expected);
  });

  it.each(['MediaBox', 'CropBox', 'Rotate'] as const)(
    'lays out a page whose own /%s is null as pdf.js does, not with the root\'s',
    async (key) => {
      const original = await nullPageBoxPdf(key);
      const { bytes } = ok(await canonicalizeUploadedPdf(original));
      await sameRaster(original, bytes);
    },
  );

  it('draws no widget for a page whose /Annots is null, though the root /Annots lists it', async () => {
    const original = await nullAnnotsPdf('widget');
    expect(await pageInk(original, ANNOT_REGION)).toBe(0);
    // The widget is then on no page, which is refused as before.
    const result = await canonicalizeUploadedPdf(original);
    expect(result).toMatchObject({ ok: false, key: 'unsupported_form' });
    expect(!result.ok && result.message).toMatch(/has no page/);
  });

  it('reads a null /Annots as no annotations, not as the root\'s', async () => {
    const original = await nullAnnotsPdf('square');
    expect(await pageInk(original, ANNOT_REGION)).toBe(0);
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await pageInk(bytes, ANNOT_REGION)).toBe(0);
  });

  it('still refuses a visible annotation inherited alongside a widget it flattens', async () => {
    const original = await inheritedWidgetAndSquarePdf();
    expect(await pageInk(original, SECOND_ANNOT_REGION)).toBe(1);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'visible_annotations' });
  });

  it('does not let a page\'s content draw a widget flattened onto another page sharing its resources', async () => {
    const original = await inheritedResourcesWidgetNamePdf();
    expect(await inkPerPage(original, ORIGIN_BOX_REGION, 2)).toEqual([0, 0]);
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await inkPerPage(bytes, ORIGIN_BOX_REGION, 2)).toEqual([0, 0]);
    expect(await inkPerPage(bytes, ANNOT_REGION, 2)).toEqual([0, 1]);
  });

  it('reads a button widget\'s null /FT as no field type, as pdf.js does', async () => {
    const original = await nullFieldTypeButtonPdf();
    expect(await pageInk(original, ANNOT_REGION)).toBe(0);
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await pageInk(bytes, ANNOT_REGION)).toBe(0);
  });
});

describe('a widget appearance without /Resources runs against none, as pdf.js draws it', () => {
  it.each([
    ['the page\'s content form /C, reaching above the /CropBox', 'outside_crop', CROPPED_ANNOT_REGION],
    ['an off-page sibling widget\'s /FlatWidget-N', 'sibling', ANNOT_REGION],
  ] as const)('draws nothing for a name only the canonical copy defines: %s', async (_name, shape, region) => {
    const original = await resourcelessAppearancePdf(shape);
    expect(await pageInk(original, region)).toBe(0);
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await pageInk(bytes, region)).toBe(0);
  });

  it('refuses an appearance whose /Resources is neither a dictionary nor absent', async () => {
    const doc = await PDFDocument.load(await resourcelessAppearancePdf('outside_crop'));
    const widget = doc.getForm().getFields()[0]!.acroField.getWidgets()[0]!;
    const appearance = widget.dict.lookup(PDFName.of('AP'), PDFDict).lookup(PDFName.of('N'), PDFStream);
    appearance.dict.set(PDFName.of('Resources'), doc.context.obj(5));
    const result = await canonicalizeUploadedPdf(await doc.save({ useObjectStreams: false, updateFieldAppearances: false }));
    expect(result).toMatchObject({ ok: false, key: 'unsupported_form' });
    expect(!result.ok && result.message).toMatch(/\/Resources/);
  });
});

describe('a canonical copy stays a small multiple of its upload', () => {
  it('writes an appearance 2,000 clipped widgets share once, not once per widget', async () => {
    const original = await sharedClippingAppearancePdf(2000, 60 * 1024);
    const { bytes, sealCost } = ok(await canonicalizeUploadedPdf(original));
    expect(bytes.length).toBeLessThan(original.length);
    expect(sealCost.bytes).toBeLessThan(2 * 60 * 1024);
  });

  it.each(['zero_bbox', 'rotated'] as const)(
    'draws widgets of different sizes sharing one clipping appearance as pdf.js does (%s)',
    async (shape) => {
      const original = await sharedAppearanceVariedRectsPdf(shape);
      const { bytes } = ok(await canonicalizeUploadedPdf(original));
      const [a, b] = [await rasterPage(original), await rasterPage(bytes)];
      expect(inkFraction(a)).toBeGreaterThan(0);
      expect(b.dark.filter((dark, i) => dark !== a.dark[i]).length).toBe(0);
    },
  );

  it('draws one content form for pages that share a /Contents and equal resources', async () => {
    const original = await sharedContentPagesPdf(300, 30 * 1024);
    const { sealCost } = ok(await canonicalizeUploadedPdf(original));
    expect(sealCost.bytes).toBeLessThan(original.length);
  });

  it('accepts pages that share one /Contents member, though each page\'s form repeats it', async () => {
    const original = await sharedMemberPagesPdf(150, 96 * 1024);
    const { sealCost } = ok(await canonicalizeUploadedPdf(original));
    // Past the growth bound, under the content cap.
    expect(sealCost.bytes).toBeGreaterThan(CANONICAL_GROWTH_FACTOR * original.length + CANONICAL_GROWTH_SLACK);
    expect(sealCost.bytes).toBeLessThan(CANONICAL_CONTENT_CAP);
  });

  it('refuses content forms past the cap with a message naming the cause, and other stream data past the bound', () => {
    expect(CANONICAL_CONTENT_CAP).toBe(16 * 1024 * 1024);
    const upload = 100_000;
    const bound = CANONICAL_GROWTH_FACTOR * upload + CANONICAL_GROWTH_SLACK;
    const cost = (bytes: number) => ({ pages: 1, objects: 1, bytes });
    expect(() => assertCanonicalGrowth(cost(CANONICAL_CONTENT_CAP), CANONICAL_CONTENT_CAP, upload)).not.toThrow();
    let refused: unknown;
    try {
      assertCanonicalGrowth(cost(CANONICAL_CONTENT_CAP + 1), CANONICAL_CONTENT_CAP + 1, upload);
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(CanonicalizeRefusal);
    expect((refused as CanonicalizeRefusal).result).toEqual({ ok: false, key: 'pdf_too_complex', message: CANONICAL_GROWTH_MESSAGE });
    expect(() => assertCanonicalGrowth(cost(bound + 10), 10, upload)).not.toThrow();
    expect(() => assertCanonicalGrowth(cost(bound + 11), 10, upload)).toThrow(PdfComplexityError);
  });
});

/**
 * A canonical copy as an earlier version wrote it, before the resource
 * checks (resource-check.ts): each page's content form, drawn upright, with
 * every dictionary as uploaded, XObject /OC included.
 */
async function olderCopy(original: Uint8Array): Promise<Uint8Array> {
  const source = await PDFDocument.load(original);
  isolatePageContents(source, pageTreeLeaves(source, { mode: 'source', maxPages: 10 }));
  const drawn = await PDFDocument.create({ updateMetadata: false });
  await appendUprightPages(drawn, source.getPages());
  const out = await PDFDocument.create({ updateMetadata: false });
  for (const page of await out.copyPages(drawn, drawn.getPageIndices())) out.addPage(page);
  return out.save({ useObjectStreams: false });
}

/** Seal `bytes` as the one document of an envelope, with one signature on page 1. */
function sealOne(bytes: Uint8Array, contentChecked?: boolean): Promise<Uint8Array> {
  return sealDocuments([bytes], { contentChecked });
}

/** Seal `documents` as one envelope, with one signature on page 1 of the first. */
function sealDocuments(
  documents: Uint8Array[], options: { contentChecked?: boolean; imageDecodeBudgetBytes?: number } = {},
): Promise<Uint8Array> {
  const { contentChecked, imageDecodeBudgetBytes } = options;
  const input: SealRenderInput = {
    fieldFont: 'sans',
    items: documents.map((bytes, i) => ({
      bytes, ...(contentChecked ? { contentChecked } : {}),
      fields: i > 0 ? [] : [{ type: 'SIGNATURE', page: 1, x: 0.6, y: 0.1, w: 0.3, h: 0.1, value: null, recipientId: 'r1' }],
    })),
    recipients: [{
      id: 'r1', name: 'Alice', email: 'alice@example.com',
      signatures: [{ imagePngBase64: solidPng(0, 0, 0, 8).toString('base64'), typedSignature: null, fieldId: 'f1' }],
    }],
    fieldsById: { f1: { type: 'SIGNATURE' } },
    auditPage: {
      id: 'e1', title: 'T', createdBy: null, org: null,
      items: documents.map(() => ({ title: 'd.pdf', documentFile: { sha256: '0'.repeat(64) }, canonicalSha256: '1'.repeat(64) })),
      recipients: [], fields: [], auditEvents: [],
    },
  };
  return renderSealedEnvelope(input, async () => new TextEncoder().encode('{}'), {
    ...(imageDecodeBudgetBytes !== undefined ? { imageDecodeBudgetBytes } : {}),
  });
}

/** `raw` with dark noise in place of its values, so that half its Flate data is half the image. */
const noise = (raw: Uint8Array) => raw.map((_, i) => (i * 37) & 0x3f);

/** An empty stream with `dict`, as an indirect object. */
const emptyStream = (doc: PDFDocument, dict: Record<string, unknown>) => doc.context.register(doc.context.stream('', dict as never));

/** How many Form and Image XObjects of `bytes` still have an /OC. */
async function xobjectsWithOc(bytes: Uint8Array): Promise<number> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const kinds = [PDFName.of('Form'), PDFName.of('Image')];
  return doc.context.enumerateIndirectObjects().filter(([, object]) =>
    object instanceof PDFStream && kinds.includes(object.dict.lookup(PDFName.of('Subtype')) as PDFName)
    && object.dict.has(PDFName.of('OC'))).length;
}

describe('resources PDFium (Chrome, Edge) draws otherwise than pdf.js are refused (resource-check.ts)', () => {
  // Each attack below was rendered with pdf.js, poppler, Ghostscript and
  // PDFium (pypdfium2): pdf.js shows one page and PDFium another. Only the
  // pdf.js side can be rendered here; the refusal is what is pinned.
  it('refuses an uncoloured tiling pattern whose cell sets its own colour, which pdf.js alone obeys', async () => {
    // Pattern colour black, cell `1 g`: pdf.js paints the square white,
    // PDFium and Ghostscript black.
    const original = await tiledSquarePdf('1 g 0 0 20 20 re f', true);
    expect(await pageInk(original, SQUARE_REGION)).toBe(0);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });

    // An uncoloured cell that sets no colour (TikZ hatching) is a stencil to
    // both viewers, painted in the pattern's black.
    const stencil = ok(await canonicalizeUploadedPdf(await tiledSquarePdf('0 0 20 20 re f', true)));
    expect(await pageInk(stencil.bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
    const hatched = ok(await canonicalizeUploadedPdf(await tiledSquarePdf('2 w 0 0 m 20 20 l S', true)));
    expect(await pageInk(hatched.bytes, SQUARE_REGION)).toBeGreaterThan(0.05);
    // The same cell with a colour of its own, in a form it runs or text it shows, is refused.
    for (const cell of ['0 g 0 0 20 20 re f', '1 0 0 rg 0 0 20 20 re f', 'BT ET 0 0 20 20 re f /F1 Do']) {
      expect(await canonicalizeUploadedPdf(await tiledSquarePdf(cell, true))).toEqual({ ok: false, key: 'unreadable_pdf' });
    }

    const { bytes } = ok(await canonicalizeUploadedPdf(await tiledSquarePdf('0 g 0 0 20 20 re f', false)));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  it.each([
    ['whose /G has no /Group, which pdf.js paints instead of masking with it', { group: false }],
    ['with no /S, which makes pdf.js drop the whole `gs`', { group: true, subtype: null }],
  ])('refuses a soft mask %s', async (_name, options) => {
    // PDFium masks the square away; pdf.js draws it.
    const original = await softMaskedSquarePdf(options);
    expect(await pageInk(original, SQUARE_REGION)).toBeGreaterThan(0.99);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });

    // Control: with /S and a transparency group, pdf.js masks the square away too.
    const { bytes } = ok(await canonicalizeUploadedPdf(await softMaskedSquarePdf({ group: true })));
    expect(await pageInk(bytes, SQUARE_REGION)).toBe(0);
  });

  it.each<[string, (doc: PDFDocument) => Record<string, unknown>, { nested?: boolean }?]>([
    ['/Group 1', () => ({ Group: 1 })],
    ['/Group /Transparency, a name', () => ({ Group: 'Transparency' })],
    ['/Group 1, in a form inside a form', () => ({ Group: 1 }), { nested: true }],
    ['/Subtype (Form), a string', () => ({ Subtype: PDFString.of('Form') })],
    ['/OC 5', () => ({ OC: 5 })],
    ['/OC /Missing', () => ({ OC: 'Missing' })],
  ])('refuses a form with %s, which pdf.js alone drops', async (_name, extra, options) => {
    const original = await squareFormPdf(extra, options);
    expect(await pageInk(original, SQUARE_REGION)).toBe(0);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses an image with /OC 5, which pdf.js alone drops', async () => {
    const original = await squareImagePdf({ OC: 5 });
    expect(await pageInk(original, SQUARE_REGION)).toBe(0);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });
    const { bytes } = ok(await canonicalizeUploadedPdf(await squareImagePdf({})));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  it.each<[string, Parameters<typeof imageSquarePdf>[0], number | undefined]>([
    // pdf.js inverts a mask when /Decode's first value is above 0; PDFium
    // takes its integer part and draws the square.
    ['an image mask with /Decode [0.5 0]', { mask: true, extra: { Decode: [PDFNumber.of(0.5), 0] } }, 0],
    // pdf.js reads the inline-image abbreviation on an XObject too.
    ['an image mask with /D [1 0]', { mask: true, extra: { D: [1, 0] } }, 0],
    // pdf.js ignores a decode map of the wrong length; PDFium inverts by it.
    ['a gray image with /Decode [1 0 0]', { extra: { Decode: [1, 0, 0] } }, 1],
    // pdf.js drops an image whose data fails to decode; PDFium draws what it decoded.
    ['a Flate image cut off halfway', { data: (raw) => { const z = deflateSync(noise(raw)); return z.subarray(0, z.length >> 1); }, extra: { Filter: 'FlateDecode' } }, 0],
    ['a Flate image mask cut off halfway', { mask: true, data: (raw) => { const z = deflateSync(noise(raw)); return z.subarray(0, z.length >> 1); }, extra: { Filter: 'FlateDecode' } }, 0],
    ['a PNG-predicted image with a row tagged 7', {
      data: (raw) => pngRows(raw, 200, 7), extra: { Filter: 'FlateDecode', DecodeParms: { Predictor: 15, Columns: 200 } },
    }, 0],
    // pdf.js refuses the predictor and draws the image black; PDFium draws its data.
    ['an image with /Predictor 3', { extra: { DecodeParms: { Predictor: 3 } } }, undefined],
    // Colour-key masks: pdf.js masks everything for `[]` and nothing for a
    // fraction or a short array, where PDFium does the opposite.
    ['a gray image with /Mask []', { extra: { Mask: [] } }, 0],
    // An image mask carrying a /Mask or /SMask: pdf.js (and poppler) ignore
    // it and paint the mark; PDFium (and MuPDF) mask the mark away.
    ['an image mask with a /Mask stream of all 1 bits', {
      mask: true,
      extra: (doc) => ({
        Mask: doc.context.register(doc.context.stream(new Uint8Array(25 * 200).fill(0xff), {
          Type: 'XObject', Subtype: 'Image', Width: 200, Height: 200, ImageMask: true,
        } as never)),
      }),
    }, 1],
    ['an image mask with an all-zero /SMask', {
      mask: true,
      extra: (doc) => ({
        SMask: doc.context.register(doc.context.stream(new Uint8Array(200 * 200), {
          Type: 'XObject', Subtype: 'Image', Width: 200, Height: 200, ColorSpace: 'DeviceGray', BitsPerComponent: 8,
        } as never)),
      }),
    }, 1],
    // Data that ends early: pdf.js pads the missing rows black; PDFium
    // pads them black after Flate in gray, white in CMYK or under /Decode
    // [1 0], and white after RunLength.
    ['a Flate image whose data ends halfway down', { data: (raw) => deflateSync(raw.subarray(0, raw.length / 2)), extra: { Filter: 'FlateDecode' } }, undefined],
    ['an unfiltered image whose data ends halfway down', { data: (raw) => raw.subarray(0, raw.length / 2), extra: {} }, undefined],
    ['a gray image of 0 with /Mask [0.5 255]', { data: (raw) => deflateSync(raw.fill(0)), extra: { Filter: 'FlateDecode', Mask: [PDFNumber.of(0.5), 255] } }, 1],
    ['an RGB image of 0 with a /Mask of four values', {
      data: () => deflateSync(new Uint8Array(200 * 200 * 3)), extra: { Filter: 'FlateDecode', ColorSpace: 'DeviceRGB', Mask: [10, 255, 10, 255] },
    }, 1],
  ])('refuses %s, which pdf.js draws otherwise than PDFium', async (_name, options, pdfjsInk) => {
    const original = await imageSquarePdf(options);
    if (pdfjsInk !== undefined) expect(await pageInk(original, SQUARE_REGION)).toBeCloseTo(pdfjsInk, 2);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it.each<[string, Parameters<typeof imageSquarePdf>[0]]>([
    ['a Flate image', {}],
    ['a Flate image mask', { mask: true }],
    ['an image mask with /Decode [1 0], over samples of 1', { mask: true, extra: { Decode: [1, 0], Filter: 'FlateDecode' }, data: (raw) => deflateSync(raw.fill(0xff)) }],
    ['a gray image with /Decode [0.2 0], which both viewers scale alike', { extra: { Decode: [PDFNumber.of(0.2), 0] } }],
    ['a PNG-predicted image', { data: (raw) => pngRows(raw, 200, 0), extra: { Filter: 'FlateDecode', DecodeParms: { Predictor: 15, Columns: 200 } } }],
    ['a gray image of 0 with /Mask [10 255], which masks none of it', { data: (raw) => deflateSync(raw.fill(0)), extra: { Filter: 'FlateDecode', Mask: [10, 255] } }],
  ])('accepts %s and draws it', async (_name, options) => {
    const { bytes } = ok(await canonicalizeUploadedPdf(await imageSquarePdf(options)));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.45);
  });

  it('bounds the image bytes a seal decodes across all of an envelope\'s older copies', async () => {
    // Each copy's one image decodes to 200 x 200 = 40,000 bytes.
    const older = await olderCopy(await imageSquarePdf());
    // Its Flate data is read twice, as pdf.js reads it and as zlib does.
    const budget = 100_000;
    await sealDocuments([older], { imageDecodeBudgetBytes: budget });
    const err = await sealDocuments([older, older], { imageDecodeBudgetBytes: budget }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SealedContentStructureError);
    expect((err as Error).message).toBe(
      "The envelope's documents were prepared by an earlier version of DocuRidge and hold too much image data to check in one seal, so it cannot be sealed.",
    );
    // Copies the current canonicalizer checked are not decoded again, so not counted.
    await sealDocuments([older, older], { imageDecodeBudgetBytes: budget, contentChecked: true });
  });

  it('refuses an /ImageMask given by reference, which pdf.js follows and PDFium reads as false', async () => {
    // Painted in white: pdf.js reads an image mask and paints the square
    // white; PDFium reads a 1-bit gray image of 0 and draws it black.
    const doc = await PDFDocument.create();
    const page = doc.addPage([600, 800]);
    const image = doc.context.register(doc.context.stream(new Uint8Array(8), {
      Type: 'XObject', Subtype: 'Image', Width: 8, Height: 8, ColorSpace: 'DeviceGray', BitsPerComponent: 1,
      ImageMask: doc.context.register(PDFBool.True),
    } as never));
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream('1 g q 200 0 0 200 100 100 cm /Im1 Do Q')));
    page.node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { Im1: image } } as never));
    const original = await doc.save({ useObjectStreams: false });
    expect(await pageInk(original, SQUARE_REGION)).toBe(0);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it.each([
    ['an Image XObject', (doc: PDFDocument) => {
      const image = doc.context.register(doc.context.stream(new Uint8Array(8), {
        Type: 'XObject', Subtype: 'Image', Width: 8, Height: 8, BitsPerComponent: 1,
      } as never));
      return { content: '0 g q 200 0 0 200 100 100 cm /Im1 Do Q', resources: { XObject: { Im1: image } } };
    }],
    ['an inline image', () => ({ content: `0 g q 200 0 0 200 100 100 cm BI /W 8 /H 8 /BPC 1 ID ${'\x00'.repeat(8)} EI Q`, resources: {} })],
  ])('refuses %s with no colour space, which pdf.js drops and PDFium paints as a stencil', async (_name, build) => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([600, 800]);
    const { content, resources } = build(doc);
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(content)));
    page.node.set(PDFName.of('Resources'), doc.context.obj(resources as never));
    const original = await doc.save({ useObjectStreams: false });
    expect(await pageInk(original, SQUARE_REGION)).toBe(0);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses a shading whose /Extend values are references, which pdf.js follows and PDFium reads as false', async () => {
    // An axial shading from x 100 to 300: only an extended one inks the strip left of 100.
    const strip = { x: 50, y: 500, width: 40, height: 200 };
    const build = async (extend: (doc: PDFDocument) => unknown[]) => {
      const doc = await PDFDocument.create();
      const page = doc.addPage([600, 800]);
      page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream('q 0 0 600 800 re W n /Sh0 sh Q')));
      page.node.set(PDFName.of('Resources'), doc.context.obj({
        Shading: {
          Sh0: {
            ShadingType: 2, ColorSpace: 'DeviceGray', Coords: [100, 0, 300, 0],
            Function: { FunctionType: 2, Domain: [0, 1], C0: [0], C1: [0.2], N: 1 }, Extend: extend(doc),
          },
        },
      } as never));
      return doc.save({ useObjectStreams: false });
    };
    const original = await build((doc) => [doc.context.register(PDFBool.True), doc.context.register(PDFBool.True)]);
    expect(await pageInk(original, strip)).toBeGreaterThan(0.99);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });
    const { bytes } = ok(await canonicalizeUploadedPdf(await build(() => [true, true])));
    expect(await pageInk(bytes, strip)).toBeGreaterThan(0.99);
  });

  it('accepts a 600 dpi RGB Letter page in Flate, 101 MB decoded, past the general per-stream cap', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const image = doc.context.register(doc.context.stream(deflateSync(new Uint8Array(5100 * 6600 * 3).fill(255)), {
      Type: 'XObject', Subtype: 'Image', Width: 5100, Height: 6600, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'FlateDecode',
    } as never));
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream('q 612 0 0 792 0 0 cm /Im0 Do Q')));
    page.node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { Im0: image } } as never));
    ok(await canonicalizeUploadedPdf(await doc.save({ useObjectStreams: false })));
  }, 60_000);

  it('accepts a form with a transparency /Group and an /OC group, and draws it with no /OC', async () => {
    const original = await squareFormPdf((doc) => ({ Group: { S: 'Transparency' }, OC: ocg(doc) }));
    expect(await pageInk(original, SQUARE_REGION)).toBeGreaterThan(0.99);
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
    expect(await xobjectsWithOc(bytes)).toBe(0);
  });

  it.each<[string, (doc: PDFDocument) => unknown]>([
    ['a group whose /ViewState is /OFF', (doc) => ocg(doc, { Usage: { View: { ViewState: 'OFF' } } })],
    ['a group whose /PrintState is /OFF', (doc) => ocg(doc, { Usage: { Print: { PrintState: 'OFF' } } })],
    ['an /AllOff OCMD', (doc) => ({ Type: 'OCMD', OCGs: [ocg(doc)], P: 'AllOff' })],
    // PDFium reads a string as the name it spells and a stream's dictionary
    // as a dictionary; a stream in a /VE is no group to it.
    ['a group whose /ViewState is (OFF), a string', (doc) => ocg(doc, { Usage: { View: { ViewState: PDFString.of('OFF') } } })],
    ['a group whose /Usage is a stream', (doc) => ocg(doc, { Usage: emptyStream(doc, { View: { ViewState: 'OFF' } }) })],
    ['a group whose /View is a stream', (doc) => ocg(doc, { Usage: { View: emptyStream(doc, { ViewState: 'OFF' }) } })],
    ['an OCMD /VE [/And <stream>]', (doc) => ({ Type: 'OCMD', VE: [PDFName.of('And'), emptyStream(doc, { Type: 'OCG' })] })],
    ['an OCMD with /P (AllOff), a string', (doc) => ({ Type: 'OCMD', OCGs: [ocg(doc)], P: PDFString.of('AllOff') })],
  ])('refuses optional content in a file without /OCProperties that PDFium hides with every group on: %s', async (_name, marker) => {
    // pdf.js shows all optional content of a file without /OCProperties.
    for (const original of [
      await markedSquarePdf(marker),
      await squareFormPdf((doc) => ({ OC: marker(doc) })),
    ]) {
      expect(await pageInk(original, SQUARE_REGION)).toBeGreaterThan(0.99);
      expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'hidden_layers' });
    }
    const { bytes } = ok(await canonicalizeUploadedPdf(await markedSquarePdf((doc) => ocg(doc))));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  it('accepts an all-ON layered file with /OC on its forms, copies it with no XObject /OC, and seals both copies', async () => {
    const original = await layeredFormsPdf();
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await xobjectsWithOc(bytes)).toBe(0);
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
    await sealOne(bytes, true);
    await sealOne(bytes);
    // A copy an earlier version made keeps the forms' /OC (with no
    // /OCProperties); every viewer still draws them, so it seals.
    const older = await olderCopy(original);
    expect(await xobjectsWithOc(older)).toBe(2);
    const sealed = await sealOne(older);
    expect(await pageInk(sealed, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  it.each<[string, () => Promise<Uint8Array>]>([
    ['an uncoloured pattern whose cell sets its colour', () => tiledSquarePdf('1 g 0 0 20 20 re f', true)],
    ['a soft mask whose /G has no /Group', () => softMaskedSquarePdf({ group: false })],
    ['a soft mask with no /S', () => softMaskedSquarePdf({ group: true, subtype: null })],
    ['a form with /Group 1', () => squareFormPdf(() => ({ Group: 1 }))],
    ['a form with /Subtype (Form)', () => squareFormPdf(() => ({ Subtype: PDFString.of('Form') }))],
    ['a form with /OC 5', () => squareFormPdf(() => ({ OC: 5 }))],
    ['a form whose /OC group has /ViewState /OFF', () => squareFormPdf((doc) => ({ OC: ocg(doc, { Usage: { View: { ViewState: 'OFF' } } }) }))],
    ['marked content in an /AllOff OCMD', () => markedSquarePdf((doc) => ({ Type: 'OCMD', OCGs: [ocg(doc)], P: 'AllOff' }))],
    ['an image mask with /Decode [0.5 0]', () => imageSquarePdf({ mask: true, extra: { Decode: [PDFNumber.of(0.5), 0] } })],
    ['a gray image with /Mask []', () => imageSquarePdf({ extra: { Mask: [] } })],
    ['a Flate image cut off halfway', () => imageSquarePdf({
      data: (raw) => { const z = deflateSync(noise(raw)); return z.subarray(0, z.length >> 1); }, extra: { Filter: 'FlateDecode' },
    })],
  ])('refuses to seal a copy an earlier version stored with %s', async (_name, build) => {
    const err = await sealOne(await olderCopy(await build())).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SealedContentStructureError);
    expect((err as Error).message).toBe(
      "A document's canonical copy has content that viewers would draw differently, so it cannot be sealed.",
    );
  });
});

describe('content pdf.js stops evaluating partway is refused', () => {
  // pdf.js's evaluator throws on these operators and, under `ignoreErrors`,
  // drops the rest of the stream; poppler, Ghostscript and PDFium skip the
  // operator and draw the square after it.
  it.each(Object.entries(EVALUATOR_STOP.attacks))('%s, after which pdf.js alone draws nothing', async (_name, operator) => {
    const original = await evaluatorStopPdf(`${operator} ${SQUARE}`);
    expect(await pageInk(original, SQUARE_REGION)).toBe(0);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('accepts a pattern colour that names a pattern, and draws what follows', async () => {
    const control = await evaluatorStopPdf(`${EVALUATOR_STOP.control} ${SQUARE}`);
    expect(await pageInk(control, SQUARE_REGION)).toBeGreaterThan(0.99);
    const { bytes } = ok(await canonicalizeUploadedPdf(control));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  it('refuses a Type3 glyph pdf.js draws empty because its procedure throws partway', async () => {
    // The glyph inks the square's left half, names no pattern, then inks its
    // right half: pdf.js drops the whole glyph, other viewers draw both halves.
    const glyph = `1000 0 d0 0 0 500 1000 re f ${EVALUATOR_STOP.attacks['a pattern colour naming no pattern']} 500 0 500 1000 re f`;
    const original = await type3GlyphPdf('0 g BT /T3 200 Tf 100 100 Td (a) Tj ET', glyph);
    expect(await pageInk(original, SQUARE_REGION)).toBe(0);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses an uncoloured tiling pattern set with no colour, which pdf.js\'s canvas cannot paint', async () => {
    // The operator list is built without a warning; painting it throws.
    const original = await uncolouredPatternPdf('/Pattern cs /P0 scn 100 100 200 200 re f');
    await expect(rasterPage(original)).rejects.toThrow(/Cannot read properties of null/);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });

    const { bytes } = ok(await canonicalizeUploadedPdf(await uncolouredPatternPdf('/CSG cs 0 /P0 scn 100 100 200 200 re f')));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });
});
