/**
 * Shapes pdf.js (the sender's review of the original) and pdf-lib read
 * differently: the canonical copy must render each as pdf.js renders the
 * original, or the upload is refused. Raster comparisons render both with
 * pdf.js on a canvas, as the builder and the signing page do.
 */
import { describe, expect, it, vi } from 'vitest';
import { PDFDict, PDFDocument, PDFName, PDFStream } from 'pdf-lib';
import { canonicalizeUploadedPdf, type CanonicalizeResult } from './canonicalize';
import { appendUprightPages } from './upright-page';
import { renderSealedEnvelope, type SealRenderInput } from './seal-render';
import { SealedContentStructureError } from './page-tree';
import { pageInk, rasterPage, inkFraction } from './__fixtures__/raster';
import { solidPng } from '../verify/__fixtures__/sealed-pdf';
import {
  ANNOT_REGION, COMMENT_ACROSS_MEMBERS, CROPPED_ANNOT_REGION, ORIGIN_BOX_REGION, SECOND_ANNOT_REGION, SPLIT_OPERATOR,
  SQUARE_REGION, ancestorResourcesPdf, contentArrayPdf, inheritedAnnotsPdf, inheritedResourcesWidgetNamePdf,
  inheritedWidgetAndSquarePdf, nullAnnotsPdf, nullFieldTypeButtonPdf, nullPageBoxPdf, nullResourcesPdf,
  resourcelessAppearancePdf, sharedWidgetPdf, splitInlineOptionalContentPdf, surplusRestorePdf, widgetAppearancePdf,
  widgetSurplusRestorePdf,
} from './__fixtures__/divergence-pdf';

function ok(result: CanonicalizeResult): Extract<CanonicalizeResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected a canonical file, got the refusal ${result.key}`);
  return result;
}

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

  it('accepts saves left open at the end (pdf.js closes them) and draws as before', async () => {
    const original = await contentArrayPdf(['q 0 0 0 rg', ' 100 100 200 200 re f q']);
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await pageInk(bytes, SQUARE_REGION)).toBeGreaterThan(0.99);
  });

  /** A canonical copy as canonicalization wrote it before it checked this: the page embedded as it is. */
  async function unbalancedCanonical(): Promise<Uint8Array> {
    const source = await PDFDocument.load(await surplusRestorePdf('clip'));
    const drawn = await PDFDocument.create({ updateMetadata: false });
    await appendUprightPages(drawn, source.getPages());
    const out = await PDFDocument.create({ updateMetadata: false });
    for (const page of await out.copyPages(drawn, drawn.getPageIndices())) out.addPage(page);
    return out.save({ useObjectStreams: false });
  }

  it('refuses to seal a stored canonical copy whose content would clip away the stamps', async () => {
    const bytes = await unbalancedCanonical();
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
