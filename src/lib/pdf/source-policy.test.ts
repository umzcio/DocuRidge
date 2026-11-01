import { describe, expect, it, vi } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNull } from 'pdf-lib';
import { PdfComplexityError, getPdfSealLimits } from './seal-limits';
import { reviveError } from '../pdf-worker/errors';
import { serializeError } from '../pdf-worker/protocol';
import {
  SourcePolicyError, assertNoNeedAppearances, assertNoVisibleAnnotations, inheritedPageValues, optionalContentPolicy, pageAnnots,
  type SourcePolicyReason,
} from './source-policy';
import {
  annotatedPage, linkWithAppearance, manyLinks, nonDictionaryAnnotation, needAppearancesForm, opaqueSquareOverText, optionalContentPdf, orphanWidget,
} from './__fixtures__/policy-pdfs';

function reasonOf(fn: () => unknown): SourcePolicyReason | undefined {
  try {
    fn();
  } catch (err) {
    if (err instanceof SourcePolicyError) return err.reason;
    throw err;
  }
  return undefined;
}

describe('assertNoNeedAppearances', () => {
  it('refuses /NeedAppearances true on a form whose /V and /AP differ', async () => {
    const { doc } = await needAppearancesForm();
    expect(reasonOf(() => assertNoNeedAppearances(doc))).toBe('need_appearances');
  });

  it('accepts /NeedAppearances true on a document with no fields', async () => {
    const { doc } = await needAppearancesForm({ fields: false });
    expect(() => assertNoNeedAppearances(doc)).not.toThrow();
  });
});

describe('assertNoVisibleAnnotations', () => {
  const check = ({ doc, leaves }: { doc: Parameters<typeof assertNoVisibleAnnotations>[0]; leaves: Parameters<typeof assertNoVisibleAnnotations>[1] }) =>
    reasonOf(() => assertNoVisibleAnnotations(doc, leaves));

  it('refuses an opaque Square annotation over text', async () => {
    expect(check(await opaqueSquareOverText())).toBe('visible_annotations');
  });

  it('refuses a Square annotation with no /AP', async () => {
    expect(check(await annotatedPage([{ Type: 'Annot', Subtype: 'Square', Rect: [0, 0, 50, 50], C: [1, 0, 0] }]))).toBe('visible_annotations');
  });

  it('refuses an orphan widget outside the field tree', async () => {
    expect(check(await orphanWidget())).toBe('visible_annotations');
  });

  it('accepts Link and Popup annotations without appearances, and a Hidden FreeText', async () => {
    const fixture = await annotatedPage([
      { Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 10, 10] },
      { Type: 'Annot', Subtype: 'Popup', Rect: [0, 0, 10, 10] },
      { Type: 'Annot', Subtype: 'FreeText', Rect: [0, 0, 10, 10], F: 2, Contents: 'x' },
      { Type: 'Annot', Subtype: 'Stamp', Rect: [0, 0, 10, 10], F: 32 },
    ]);
    expect(check(fixture)).toBeUndefined();
  });

  it('refuses a Link with a visible /AP /N', async () => {
    expect(check(await linkWithAppearance())).toBe('visible_annotations');
  });

  it('refuses an annotation entry that is not a dictionary', async () => {
    expect(check(await nonDictionaryAnnotation())).toBe('visible_annotations');
  });

  it('caps the annotation scan', async () => {
    const limit = getPdfSealLimits().maxAnnotations;
    const { doc, leaves } = await manyLinks(limit + 1);
    let caught: unknown;
    try {
      assertNoVisibleAnnotations(doc, leaves);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PdfComplexityError);
    expect((caught as PdfComplexityError).limit).toBe('annotations');
  });
});

describe('inherited page attributes stop at a null, as pdf.js reads them', () => {
  /** A page under a root /Pages node that lists one annotation in /Annots, with `own` as the page's /Annots. */
  async function pageUnderRoot(own: 'null' | 'absent' | 'empty') {
    const doc = await PDFDocument.create();
    const page = doc.addPage([100, 100]);
    const square = doc.context.obj({ Type: 'Annot', Subtype: 'Square', Rect: [0, 0, 10, 10], AP: { N: {} } } as never);
    const root = doc.catalog.lookup(PDFName.of('Pages'), PDFDict);
    root.set(PDFName.of('Annots'), doc.context.obj([square]));
    if (own === 'null') page.node.set(PDFName.of('Annots'), PDFNull);
    if (own === 'empty') page.node.set(PDFName.of('Annots'), doc.context.obj([]));
    return { doc, leaf: page.node, root };
  }

  it('inheritedPageValues lists a present null as the nearest value', async () => {
    const { leaf, root } = await pageUnderRoot('null');
    const values = inheritedPageValues(leaf, PDFName.of('Annots'));
    expect(values).toEqual([PDFNull, root.get(PDFName.of('Annots'))]);
  });

  it('pageAnnots reads a page\'s own null /Annots, not the ancestor\'s array', async () => {
    expect(pageAnnots((await pageUnderRoot('null')).leaf)).toBe(PDFNull);
    expect(pageAnnots((await pageUnderRoot('absent')).leaf)).toBeInstanceOf(PDFArray);
  });

  it('assertNoVisibleAnnotations reads a null /Annots as none, and still sees an inherited array', async () => {
    const check = async (own: 'null' | 'absent' | 'empty') => {
      const { doc, leaf } = await pageUnderRoot(own);
      return reasonOf(() => assertNoVisibleAnnotations(doc, [leaf]));
    };
    expect(await check('null')).toBeUndefined();
    expect(await check('empty')).toBeUndefined();
    expect(await check('absent')).toBe('visible_annotations');
  });
});

describe('optionalContentPolicy', () => {
  it.each([
    ['an OFF group in /D /OFF', 'off'],
    ['/BaseState /OFF', 'base_state_off'],
    ['a /D /AS array', 'as'],
    ['an /AllOff OCMD used as /OC on an XObject', 'xobject_ocmd'],
    ['an /AllOff OCMD in /Resources /Properties', 'properties_ocmd'],
  ] as const)('refuses %s', async (_name, variant) => {
    const { doc } = await optionalContentPdf(variant);
    expect(reasonOf(() => optionalContentPolicy(doc))).toBe('hidden_layers');
  });

  it('accepts groups that are all ON', async () => {
    const { doc } = await optionalContentPdf('all_on');
    expect(optionalContentPolicy(doc)).toBe('all_on');
  });

  it('returns none without /OCProperties', async () => {
    const { doc } = await optionalContentPdf('none');
    expect(optionalContentPolicy(doc)).toBe('none');
  });
});

describe('SourcePolicyError across the worker boundary', () => {
  it('revives with its reason as code', () => {
    const revived = reviveError(serializeError(new SourcePolicyError('hidden_layers')));
    expect(revived).toBeInstanceOf(SourcePolicyError);
    expect((revived as SourcePolicyError).reason).toBe('hidden_layers');
  });

  it('does not revive an unknown reason as a SourcePolicyError', () => {
    const revived = reviveError({ name: 'SourcePolicyError', message: 'x', code: 'nope' });
    expect(revived).not.toBeInstanceOf(SourcePolicyError);
  });
});

describe('optionalContentPolicy scans the whole file', () => {
  it('refuses a hidden OCMD that no page reaches directly (any object may be drawn through another)', async () => {
    const { doc } = await optionalContentPdf('all_on');
    const [ocg] = (doc.catalog.lookup(PDFName.of('OCProperties'), PDFDict).lookup(PDFName.of('OCGs'), PDFArray)).asArray();
    doc.context.register(doc.context.obj({ Type: 'OCMD', OCGs: [ocg!], P: 'AnyOff' }));
    expect(reasonOf(() => optionalContentPolicy(doc))).toBe('hidden_layers');
  });

  it('caps the scan by PDF_MAX_SEAL_OBJECTS', async () => {
    const { doc } = await optionalContentPdf('all_on');
    vi.stubEnv('PDF_MAX_SEAL_OBJECTS', '3');
    try {
      expect(() => optionalContentPolicy(doc)).toThrow(PdfComplexityError);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('optionalContentPolicy bounds /VE evaluation', () => {
  /**
   * A document whose only OCMD has a /VE nested `levels` deep: each level an
   * /And of `width` references to one shared indirect sub-expression, the
   * last an /And over the one ON group. Evaluated naively that is
   * width^levels operands.
   */
  async function sharedExpressionDoc(levels: number, width: number): Promise<PDFDocument> {
    const doc = await PDFDocument.create();
    const g = doc.context.register(doc.context.obj({ Type: 'OCG', Name: 'Layer' }));
    doc.catalog.set(PDFName.of('OCProperties'), doc.context.obj({ D: { ON: [g] }, OCGs: [g] } as never));
    let inner = doc.context.register(doc.context.obj([PDFName.of('And'), g, g]));
    for (let level = 0; level < levels; level++) {
      inner = doc.context.register(doc.context.obj([PDFName.of('And'), ...Array.from({ length: width }, () => inner)]));
    }
    doc.context.register(doc.context.obj({ Type: 'OCMD', VE: inner }));
    return doc;
  }

  it('evaluates a shared sub-expression once: 20^6 paths in well under a second, with the right result', async () => {
    const doc = await sharedExpressionDoc(6, 20);
    const started = performance.now();
    expect(optionalContentPolicy(doc)).toBe('all_on');
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('refuses an expression past the step budget as too complex', async () => {
    const doc = await sharedExpressionDoc(6, 20);
    vi.stubEnv('PDF_MAX_SEAL_OBJECTS', '60');
    try {
      let caught: unknown;
      try {
        optionalContentPolicy(doc);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PdfComplexityError);
      expect((caught as Error).message).toMatch(/optional-content expressions/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
