import { describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';
import { PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, decodePDFRawStream } from 'pdf-lib';
import { canonicalizeUploadedPdf } from './canonicalize';
import {
  GraphicsStateError, MAX_RUN_OPERATORS, assertContentRunBounded, assertGraphicsStateBalanced, isolatePageContents, joinedPageContents,
} from './page-content';
import { decodedName } from './pdf-values';
import { PdfComplexityError } from './seal-limits';
import { SealedContentStructureError, pageTreeLeaves } from './page-tree';
import { checkStoredCopy } from './copy-checks';
import { pdfJsNameValue } from './upload-syntax';
import { olderCopy, sealOne } from './__fixtures__/stored-copy';

async function doc(build: (doc: PDFDocument) => void): Promise<PDFDocument> {
  const d = await PDFDocument.create();
  build(d);
  return PDFDocument.load(await d.save({ useObjectStreams: false }));
}

const text = (bytes: Uint8Array | undefined) => Buffer.from(bytes ?? []).toString('latin1');

describe('joinedPageContents', () => {
  it('joins a /Contents array with nothing between its streams', async () => {
    const d = await doc((d) => {
      const page = d.addPage([100, 100]);
      page.node.set(PDFName.of('Contents'), d.context.obj([
        d.context.register(d.context.stream('0 g 1 1 5 5 r')),
        d.context.register(d.context.flateStream('e f')),
      ]));
    });
    expect(text(joinedPageContents(d, d.getPage(0).node))).toBe('0 g 1 1 5 5 re f');
  });
});

describe('isolatePageContents', () => {
  it('draws the joined content through one Form XObject with the merged resources', async () => {
    const d = await doc((d) => {
      const fx = d.context.register(d.context.stream('', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1, 1] }));
      d.catalog.lookup(PDFName.of('Pages'), PDFDict).set(PDFName.of('Resources'), d.context.obj({ XObject: { Fx: fx } }));
      const own = d.context.register(d.context.obj({ ProcSet: ['PDF'] }));
      for (let i = 0; i < 2; i++) {
        const page = d.addPage([100, 100]);
        page.node.set(PDFName.of('Resources'), own);
        page.node.set(PDFName.of('Contents'), d.context.obj([d.context.register(d.context.stream('/Fx')), d.context.register(d.context.stream(' Do'))]));
      }
    });
    isolatePageContents(d, pageTreeLeaves(d, { mode: 'source' }));
    const forms = d.getPages().map((page) => {
      expect(text(joinedPageContents(d, page.node))).toBe('/C Do\n');
      const ref = page.node.lookup(PDFName.of('Resources'), PDFDict).lookup(PDFName.of('XObject'), PDFDict).get(PDFName.of('C'));
      const form = d.context.lookup(ref);
      if (!(form instanceof PDFRawStream)) throw new Error('no content form');
      return form;
    });
    for (const form of forms) {
      // The page's content, then an `n` that ends any path it leaves open.
      expect(text(decodePDFRawStream(form).decode())).toBe('/Fx Do\nn');
      expect(form.dict.get(PDFName.of('BBox'))?.toString()).toBe('[ 0 0 100 100 ]');
    }
    // Both pages run against one merged dictionary, written once.
    const resources = forms.map((form) => form.dict.get(PDFName.of('Resources')));
    expect(resources[0]).toBeInstanceOf(PDFRef);
    expect(resources[1]).toBe(resources[0]);
    const merged = d.context.lookup(resources[0], PDFDict);
    expect(merged.has(PDFName.of('ProcSet'))).toBe(true);
    expect(merged.lookup(PDFName.of('XObject'), PDFDict).has(PDFName.of('Fx'))).toBe(true);
  });

  it('ends a path the page content leaves open, which the check would refuse', async () => {
    const d = await doc((d) => {
      d.addPage([100, 100]).node.set(PDFName.of('Contents'), d.context.register(d.context.stream('0 g 1 1 5 5 re f 10 30 20 -20 re')));
    });
    expect(() => assertGraphicsStateBalanced(d)).toThrow(/page content stream leaves a path neither painted nor ended/);
    isolatePageContents(d, pageTreeLeaves(d, { mode: 'source' }));
    expect(() => assertGraphicsStateBalanced(d)).not.toThrow();
  });

  it('refuses resources whose /Font is not a dictionary, as page normalization did', async () => {
    const d = await doc((d) => {
      const page = d.addPage([100, 100]);
      page.node.set(PDFName.of('Resources'), d.context.obj({ Font: [1, 2] }));
      page.node.set(PDFName.of('Contents'), d.context.register(d.context.stream('')));
    });
    expect(() => isolatePageContents(d, pageTreeLeaves(d, { mode: 'source' }))).toThrow(/Font/);
  });
});

describe('assertGraphicsStateBalanced', () => {
  it('accepts balanced content', async () => {
    const d = await doc((d) => {
      d.addPage([100, 100]).node.set(PDFName.of('Contents'), d.context.register(d.context.stream('q 0 g Q q')));
    });
    expect(() => assertGraphicsStateBalanced(d)).not.toThrow();
  });

  // The seal runs this check on stored copies that canonicalization made
  // before it refused these (seal-render.ts), so it must find them in any
  // stream a canonical page can run.
  it('refuses a stream that leaves a path or a text object open where pdf.js carries it on', async () => {
    const page = (content: string, resources: Record<string, unknown> = {}) => doc((d) => {
      const p = d.addPage([100, 100]);
      const form = d.context.register(d.context.stream('0 g 0 0 1 1 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1, 1] }));
      p.node.set(PDFName.of('Resources'), d.context.obj({ XObject: { Fx: form }, ...resources } as never));
      p.node.set(PDFName.of('Contents'), d.context.register(d.context.stream(content)));
    });
    await expect(page('10 30 20 -20 re').then(assertGraphicsStateBalanced)).rejects.toThrow(/page content stream leaves a path/);
    await expect(page('10 30 20 -20 re /Fx Do').then(assertGraphicsStateBalanced)).rejects.toThrow(/page content stream leaves a path/);
    await expect(page('BT 7 Tr (x) Tj').then(assertGraphicsStateBalanced)).rejects.toThrow(/page content stream ends inside a text object/);
    await expect(page('10 30 20 -20 re n /Fx Do BT 7 Tr (x) Tj ET').then(assertGraphicsStateBalanced)).resolves.toBeUndefined();

    const inForm = await doc((d) => {
      const form = d.context.register(d.context.stream('10 30 20 -20 re', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1, 1] }));
      const p = d.addPage([100, 100]);
      p.node.set(PDFName.of('Resources'), d.context.obj({ XObject: { Fx: form } }));
      p.node.set(PDFName.of('Contents'), d.context.register(d.context.stream('/Fx Do 10 10 20 20 re W n')));
    });
    expect(() => assertGraphicsStateBalanced(inForm)).toThrow(/Form XObject leaves a path/);
  });

  it('checks a tiling pattern\'s cell as it checks any other content stream', async () => {
    // pdf.js draws a cell on a canvas of its own, but runs the cell's
    // operators there as on a page, ET, cm and the rest included.
    const patterned = (cell: string) => doc((d) => {
      const pattern = d.context.register(d.context.stream(cell, {
        Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 10, 10], XStep: 20, YStep: 20,
      } as never));
      const p = d.addPage([100, 100]);
      p.node.set(PDFName.of('Resources'), d.context.obj({ Pattern: { P1: pattern } }));
      p.node.set(PDFName.of('Contents'), d.context.register(d.context.stream('/Pattern cs /P1 scn 0 0 100 100 re f')));
    });
    await expect(patterned('0 g 0 0 10 10 re BT ET f').then(assertGraphicsStateBalanced)).rejects.toThrow(/tiling pattern leaves a path/);
    await expect(patterned('0 g 0 0 10 10 re 0.5 0 0 0.5 0 0 cm f').then(assertGraphicsStateBalanced)).rejects.toThrow(/tiling pattern leaves a path/);
    await expect(patterned('BT 0 0 10 10 re W n ET').then(assertGraphicsStateBalanced)).rejects.toThrow(/tiling pattern builds a path inside a text object/);
    await expect(patterned('Q').then(assertGraphicsStateBalanced)).rejects.toThrow(/tiling pattern restores/);
    await expect(patterned('0 g 0 0 10 10 re f BT ET').then(assertGraphicsStateBalanced)).resolves.toBeUndefined();
  });

  it('refuses a Type3 glyph that restores a state it did not save', async () => {
    const d = await doc((d) => {
      const glyph = d.context.register(d.context.stream('10 0 d0 Q 0 0 0 0 re W n'));
      const font = d.context.register(d.context.obj({
        Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 10, 10], FontMatrix: [0.1, 0, 0, 0.1, 0, 0],
        CharProcs: { a: glyph }, Encoding: { Type: 'Encoding', Differences: [97, 'a'] }, FirstChar: 97, LastChar: 97, Widths: [10],
      } as never));
      const page = d.addPage([100, 100]);
      page.node.set(PDFName.of('Resources'), d.context.obj({ Font: { T3: font } }));
      page.node.set(PDFName.of('Contents'), d.context.register(d.context.stream('BT /T3 12 Tf (a) Tj ET')));
    });
    expect(() => assertGraphicsStateBalanced(d)).toThrow(GraphicsStateError);
  });

  /** A page that sets an ExtGState whose /SMask /G (no /Subtype) holds `g`, reached as `path` says. */
  const softMask = (g: string, path: 'page' | 'form' | 'glyph') => doc((d) => {
    const group = d.context.register(d.context.stream(g, { BBox: [0, 0, 1, 1] }));
    const extGState = { ExtGState: { GS0: { Type: 'ExtGState', SMask: { S: 'Luminosity', G: group } } } };
    const page = d.addPage([100, 100]);
    if (path === 'page') {
      page.node.set(PDFName.of('Resources'), d.context.obj(extGState as never));
      page.node.set(PDFName.of('Contents'), d.context.register(d.context.stream('/GS0 gs')));
    } else if (path === 'form') {
      const form = d.context.register(d.context.stream('/GS0 gs', {
        Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1, 1], Resources: extGState,
      } as never));
      page.node.set(PDFName.of('Resources'), d.context.obj({ XObject: { Fx: form } }));
      page.node.set(PDFName.of('Contents'), d.context.register(d.context.stream('/Fx Do')));
    } else {
      const glyph = d.context.register(d.context.stream('10 0 d0 /GS0 gs'));
      const font = d.context.register(d.context.obj({
        Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 10, 10], FontMatrix: [0.1, 0, 0, 0.1, 0, 0], Resources: extGState,
        CharProcs: { a: glyph }, Encoding: { Type: 'Encoding', Differences: [97, 'a'] }, FirstChar: 97, LastChar: 97, Widths: [10],
      } as never));
      page.node.set(PDFName.of('Resources'), d.context.obj({ Font: { T3: font } }));
      page.node.set(PDFName.of('Contents'), d.context.register(d.context.stream('BT /T3 12 Tf (a) Tj ET')));
    }
  });

  it.each(['page', 'form', 'glyph'] as const)(
    'refuses a soft mask /G, whatever its /Subtype, that restores a state it did not save (ExtGState of a %s)',
    async (path) => {
      const d = await softMask('Q Q 0 0 0 0 re W n', path);
      expect(() => assertGraphicsStateBalanced(d)).toThrow(/soft mask restores/);
    },
  );

  it.each(['page', 'form', 'glyph'] as const)(
    'refuses a soft mask /G that leaves a path or a text object open (ExtGState of a %s)',
    async (path) => {
      await expect(softMask('0 0 1 1 re', path).then(assertGraphicsStateBalanced)).rejects.toThrow(/soft mask leaves a path/);
      await expect(softMask('BT', path).then(assertGraphicsStateBalanced)).rejects.toThrow(/soft mask ends inside a text object/);
    },
  );

  it('refuses a Type3 glyph that leaves a path or a text object open', async () => {
    for (const [proc, message] of [['10 0 d0 0 0 5 5 re', /Type3 glyph leaves a path/], ['10 0 d0 (x) Tj', /Type3 glyph ends inside a text object/]] as const) {
      const d = await doc((d) => {
        const glyph = d.context.register(d.context.stream(proc));
        const font = d.context.register(d.context.obj({
          Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 10, 10], FontMatrix: [0.1, 0, 0, 0.1, 0, 0],
          CharProcs: { a: glyph }, Encoding: { Type: 'Encoding', Differences: [97, 'a'] }, FirstChar: 97, LastChar: 97, Widths: [10],
        } as never));
        const page = d.addPage([100, 100]);
        page.node.set(PDFName.of('Resources'), d.context.obj({ Font: { T3: font } }));
        page.node.set(PDFName.of('Contents'), d.context.register(d.context.stream('BT /T3 12 Tf (a) Tj ET')));
      });
      expect(() => assertGraphicsStateBalanced(d)).toThrow(message);
    }
  });

  /** A page that shows `a` (`<0061>` for a Type0 font) in a font `font(doc, glyph)` builds. */
  const glyphPage = (glyph: string, font: (d: PDFDocument, glyph: PDFRef) => PDFRef, show = 'BT /T 12 Tf (a) Tj ET') => doc((d) => {
    const page = d.addPage([100, 100]);
    page.node.set(PDFName.of('Resources'), d.context.obj({ Font: { T: font(d, d.context.register(d.context.stream(glyph))) } }));
    page.node.set(PDFName.of('Contents'), d.context.register(d.context.stream(show)));
  });
  const type3 = (d: PDFDocument, glyph: PDFRef) => d.context.register(d.context.obj({
    Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 1000, 1000], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
    CharProcs: { a: glyph }, Encoding: { Type: 'Encoding', Differences: [97, 'a'] }, FirstChar: 97, LastChar: 97, Widths: [1000],
  } as never));

  it('refuses a Type3 glyph that runs `d0` or `d1` after its first operator, or draws outside its `d1` box', async () => {
    for (const [proc, message] of [
      ['q 1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f Q', /Type3 glyph runs d0 or d1 other than as a Type3 glyph's first operator/],
      ['1000 0 d0 0 0 1 1 0 0 d1 0 0 1000 1000 re f', /Type3 glyph runs d0 or d1/],
      ['1000 0 0 0 1 1 d1 0 0 1000 1000 re f', /Type3 glyph may mark outside the box its d1 declares/],
      ['1000 0 0 0 0 0 d1 0 0 1000 1000 re f', /Type3 glyph may mark outside the box/],
      ['1000 0 d0 BT ET', /Type3 glyph runs BT or ET/],
    ] as const) {
      await expect(glyphPage(proc, type3).then(assertGraphicsStateBalanced)).rejects.toThrow(message);
    }
    await expect(glyphPage('1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f', type3).then(assertGraphicsStateBalanced)).resolves.toBeUndefined();
  });

  it('checks a glyph that is also a Form XObject as a glyph too', async () => {
    const d = await doc((d) => {
      const glyph = d.context.register(d.context.stream('BT ET 0 g 0 0 1 1 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1, 1] } as never));
      const page = d.addPage([100, 100]);
      page.node.set(PDFName.of('Resources'), d.context.obj({ Font: { T: type3(d, glyph) } }));
      page.node.set(PDFName.of('Contents'), d.context.register(d.context.stream('BT /T 12 Tf (a) Tj ET')));
    });
    expect(() => assertGraphicsStateBalanced(d)).toThrow(/Type3 glyph runs BT or ET/);
  });

  it('refuses `d0` or `d1` in page content and forms, whatever pdf.js would clip', async () => {
    const page = (content: string) => doc((d) => {
      d.addPage([100, 100]).node.set(PDFName.of('Contents'), d.context.register(d.context.stream(content)));
    });
    await expect(page('q 0 0 0 0 0 0 d1 0 g 10 10 20 20 re f Q').then(assertGraphicsStateBalanced))
      .rejects.toThrow(/page content stream runs d0 or d1 other than as a Type3 glyph's first operator/);
    await expect(page('0 0 d0').then(assertGraphicsStateBalanced)).rejects.toThrow(/page content stream runs d0 or d1/);
  });

  it('refuses a number pdf.js reads leniently, in any content stream', async () => {
    const withForm = (content: string, form: string) => doc((d) => {
      const p = d.addPage([100, 100]);
      const fx = d.context.register(d.context.stream(form, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 100] }));
      p.node.set(PDFName.of('Resources'), d.context.obj({ XObject: { Fx: fx } }));
      p.node.set(PDFName.of('Contents'), d.context.register(d.context.stream(content)));
    });
    await expect(withForm('0 g 10 10 2e1 20 re f', '').then(assertGraphicsStateBalanced)).rejects.toThrow(/page content stream cannot be read to its end/);
    await expect(withForm('/Fx Do', '0 g 10 10 --20 20 re f').then(assertGraphicsStateBalanced)).rejects.toThrow(/Form XObject cannot be read to its end/);
    await expect(withForm('/Fx Do', '0 g 10 10 -20 20.5 re f').then(assertGraphicsStateBalanced)).resolves.toBeUndefined();
    // Tokens run together likewise.
    await expect(withForm('/Fx Do', '1 g 0g 10 10 20 20 re f').then(assertGraphicsStateBalanced)).rejects.toThrow(/Form XObject cannot be read to its end/);
    await expect(withForm('/Fx Dog', '').then(assertGraphicsStateBalanced)).rejects.toThrow(/page content stream cannot be read to its end/);
    // And an inline image dictionary viewers read otherwise.
    await expect(withForm('/Fx Do', 'BI /IM true /W 1 /H 1 /D [0.5 0] ID \x00 EI').then(assertGraphicsStateBalanced))
      .rejects.toThrow(/Form XObject cannot be read to its end/);
    await expect(withForm('/Fx Do', 'BI /IM true /W 1 /H 1 /D [1 0] ID \x00 EI').then(assertGraphicsStateBalanced)).resolves.toBeUndefined();
  });

  it('refuses a clip with no path, a `Do` inside a text object and an `ET` with no `BT`', async () => {
    const page = (content: string, form = '0 g 0 0 1 1 re f') => doc((d) => {
      const p = d.addPage([100, 100]);
      const fx = d.context.register(d.context.stream(form, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 100] }));
      p.node.set(PDFName.of('Resources'), d.context.obj({ XObject: { Fx: fx } }));
      p.node.set(PDFName.of('Contents'), d.context.register(d.context.stream(content)));
    });
    await expect(page('0 g W q Q 0 0 1 1 re f').then(assertGraphicsStateBalanced)).rejects.toThrow(/page content stream marks a clip with no path open/);
    await expect(page('BT 7 Tr (.) Tj /Fx Do ET').then(assertGraphicsStateBalanced)).rejects.toThrow(/page content stream runs a Do inside a text object/);
    await expect(page('BT ET /Fx Do', 'ET 0 g 0 0 1 1 re f').then(assertGraphicsStateBalanced)).rejects.toThrow(/Form XObject runs ET with no BT before it/);
    await expect(page('BT 7 Tr (.) Tj ET /Fx Do', 'q 0 0 1 1 re W n 0 g 0 0 1 1 re f Q').then(assertGraphicsStateBalanced)).resolves.toBeUndefined();
  });

  describe('a form a Type3 glyph runs', () => {
    // pdf.js runs it inside the caller's text object, where its `ET` would
    // apply the clip held for the caller's text.
    /** A page showing `a` from a Type3 font whose glyph is `glyph` and whose /Resources are `resources(doc)`. */
    const fontWith = (glyph: string, resources?: (d: PDFDocument) => Record<string, unknown>) => doc((d) => {
      const font = d.context.register(d.context.obj({
        Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 1000, 1000], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        CharProcs: { a: d.context.register(d.context.stream(glyph)) }, Encoding: { Type: 'Encoding', Differences: [97, 'a'] },
        FirstChar: 97, LastChar: 97, Widths: [1000], ...(resources ? { Resources: resources(d) } : {}),
      } as never));
      const page = d.addPage([100, 100]);
      page.node.set(PDFName.of('Resources'), d.context.obj({ Font: { T: font } }));
      page.node.set(PDFName.of('Contents'), d.context.register(d.context.stream('BT /T 12 Tf (a) Tj ET')));
    });
    const form = (d: PDFDocument, content: string, resources: Record<string, unknown> = {}) =>
      d.context.register(d.context.stream(content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1, 1], Resources: resources } as never));

    it('refuses one that runs `BT` or `ET`, through the forms it runs in turn too', async () => {
      await expect(fontWith('0 0 d0 /Fm Do', (d) => ({ XObject: { Fm: form(d, 'BT ET') } })).then(assertGraphicsStateBalanced))
        .rejects.toThrow(/Form XObject a Type3 glyph can run runs BT or ET/);
      await expect(fontWith('0 0 d0 /Fm Do', (d) => ({ XObject: { Fm: form(d, '/Fn Do', { XObject: { Fn: form(d, 'BT ET') } }) } }))
        .then(assertGraphicsStateBalanced)).rejects.toThrow(/Form XObject a Type3 glyph can run runs BT or ET/);
      await expect(fontWith('0 0 d0 /Fm Do', (d) => ({ XObject: { Fm: form(d, '0 g 0 0 1 1 re f') } })).then(assertGraphicsStateBalanced))
        .resolves.toBeUndefined();
    });

    it('refuses a glyph that runs `Do` when its font has no /Resources, as pdf.js then runs the caller\'s', async () => {
      await expect(fontWith('0 0 d0 /Fm Do').then(assertGraphicsStateBalanced)).rejects.toThrow(/Type3 glyph runs Do but its font has no \/Resources/);
      await expect(fontWith('0 0 d0 0 0 1 1 re f').then(assertGraphicsStateBalanced)).resolves.toBeUndefined();
    });
  });

  describe('a glyph procedure under /CharProcs of a font that is not /Type3', () => {
    // pdf.js takes a Type0 font's type from its first descendant, but reads
    // /CharProcs and /Resources from the Type0 dictionary itself.
    const type0 = (descendant: string) => (d: PDFDocument, glyph: PDFRef) => d.context.register(d.context.obj({
      Type: 'Font', Subtype: 'Type0', BaseFont: 'X', Encoding: 'Identity-H',
      DescendantFonts: [d.context.register(d.context.obj({
        Type: 'Font', Subtype: descendant, FontBBox: [0, 0, 1000, 1000], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
      } as never))],
      CharProcs: { a: glyph },
    } as never));

    it('refuses a Type0 font whose descendant is /Type3, whatever its glyphs', async () => {
      await expect(glyphPage('1000 0 d0 0 0 1000 1000 re f', type0('Type3'), 'BT /T 12 Tf <0061> Tj ET').then(assertGraphicsStateBalanced))
        .rejects.toThrow(/Type0 font has a Type3 descendant/);
    });

    it('checks /CharProcs on any font dictionary', async () => {
      await expect(glyphPage('1000 0 d0 Q Q Q 0 0 0 0 re W n', type0('CIDFontType2'), 'BT /T 12 Tf <0061> Tj ET').then(assertGraphicsStateBalanced))
        .rejects.toThrow(/Type3 glyph restores a graphics state it did not save/);
      const type1 = (d: PDFDocument, glyph: PDFRef) => d.context.register(d.context.obj({
        Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', CharProcs: { a: glyph },
      } as never));
      await expect(glyphPage('1000 0 d0 0 0 1 1 re W', type1).then(assertGraphicsStateBalanced)).rejects.toThrow(/Type3 glyph leaves a path/);
      await expect(glyphPage('1000 0 d0 0 0 1 1 re f', type1).then(assertGraphicsStateBalanced)).resolves.toBeUndefined();
    });
  });

  it('accepts a balanced soft mask /G', async () => {
    const d = await softMask('q 0 g 0 0 1 1 re f Q', 'page');
    expect(() => assertGraphicsStateBalanced(d)).not.toThrow();
  });

  it('ignores an image\'s /SMask, which is an image, not a form', async () => {
    const d = await doc((d) => {
      const mask = d.context.register(d.context.stream('\x00', {
        Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, ColorSpace: 'DeviceGray', BitsPerComponent: 8,
      } as never));
      const image = d.context.register(d.context.stream('\x00\x00\x00', {
        Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, SMask: mask,
      } as never));
      const page = d.addPage([100, 100]);
      page.node.set(PDFName.of('Resources'), d.context.obj({ XObject: { Im: image } }));
      page.node.set(PDFName.of('Contents'), d.context.register(d.context.stream('q 10 0 0 10 0 0 cm /Im Do Q')));
    });
    expect(() => assertGraphicsStateBalanced(d)).not.toThrow();
  });

  it('refuses a Form XObject pdf-lib would decode otherwise than pdf.js (a /Predictor)', async () => {
    const d = await doc((d) => {
      const form = d.context.register(d.context.stream(deflateSync(Buffer.from('\x02q Q')), {
        Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1, 1], Filter: 'FlateDecode', DecodeParms: { Predictor: 12, Columns: 4 },
      } as never));
      const page = d.addPage([100, 100]);
      page.node.set(PDFName.of('Resources'), d.context.obj({ XObject: { Fx: form } }));
      page.node.set(PDFName.of('Contents'), d.context.register(d.context.stream('/Fx Do')));
    });
    expect(() => assertGraphicsStateBalanced(d)).toThrow(/decoded as pdf.js decodes it/);
  });
});

describe('decodedName', () => {
  // As pdf-lib's parser reads each spelling (`PDFName.of` of the token), and as it writes the key back.
  it.each([
    'F', 'A#2341', 'A#23', 'A#234', 'A#23zz', 'A#23e9', 'A#2323', 'A#2323#2341', 'A#23#2341', '#23', '#2341#2341',
    'F#20G', 'F#20#20G', 'A#E9', 'A#FF#80', 'A#00B', 'A#2F#28#29', 'A#0A#25',
  ])('answers the key pdf-lib holds for /%s from that key\'s decoded text', (spelled) => {
    const key = PDFName.of(spelled);
    const decoded = key.decodeText();
    expect(decoded).toBe(pdfJsNameValue(spelled));
    expect(decodedName(decoded)).toBe(key);
    expect(decodedName(decoded).decodeText()).toBe(decoded);
  });

  it('is not `PDFName.of`, which decodes a decoded name again', () => {
    expect(PDFName.of('A#2341').decodeText()).toBe('A#41');
    expect(PDFName.of('A#41').decodeText()).toBe('AA');
    expect(decodedName('A#41')).not.toBe(PDFName.of('AA'));
    // One escape undone, never two: `#2341` decoded is `#41`, not `A`.
    expect(decodedName('A#2341').decodeText()).toBe('A#2341');
  });
});

describe('assertContentRunBounded', () => {
  /** A page that draws, `draws` times, a form of `pairs` pairs of `q Q`; `via` says how the page reaches the form. */
  async function repeated(pairs: number, draws: number, via: 'Do' | 'nested' | 'mask' | 'pattern' | 'pages' = 'Do'): Promise<PDFDocument> {
    return doc((d) => {
      const stream = (content: string, dict: Record<string, unknown>) => d.context.register(d.context.flateStream(content, dict as never));
      const form = (content: string, resources: Record<string, unknown> = {}) =>
        stream(content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Resources: resources });
      const body = form('q Q\n'.repeat(pairs));
      const add = (content: string, resources: Record<string, unknown>) => {
        const page = d.addPage([600, 800]);
        page.node.set(PDFName.of('Contents'), stream(content, {}));
        page.node.set(PDFName.of('Resources'), d.context.obj(resources as never));
      };
      if (via === 'Do') add('/F Do\n'.repeat(draws), { XObject: { F: body } });
      // A form that draws the form ten times, drawn a tenth as often.
      if (via === 'nested') add('/G Do\n'.repeat(draws / 10), { XObject: { G: form('/F Do\n'.repeat(10), { XObject: { F: body } }) } });
      if (via === 'mask') {
        const group = stream('q Q\n'.repeat(pairs), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Group: { S: 'Transparency' } });
        add('/GS0 gs\n'.repeat(draws), { ExtGState: { GS0: { Type: 'ExtGState', SMask: { S: 'Alpha', G: group } } } });
      }
      if (via === 'pattern') {
        const cell = stream('q Q\n'.repeat(pairs), { PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 10, 10], XStep: 10, YStep: 10, Resources: {} });
        add('/F Do\n'.repeat(draws), { XObject: { F: form('/Pattern cs /P0 scn /P0 scn', { Pattern: { P0: cell } }) } });
      }
      if (via === 'pages') for (let i = 0; i < draws; i++) add('/F Do', { XObject: { F: body } });
    });
  }
  const refused = async (d: PDFDocument) => {
    try {
      assertContentRunBounded(d);
    } catch (err) {
      if (err instanceof PdfComplexityError) return true;
      throw err;
    }
    return false;
  };

  it.each(['Do', 'nested', 'mask', 'pattern', 'pages'] as const)('refuses pages that run more operators than pdf.js can list, a form\'s counted each time it is run (%s)', async (via) => {
    // 100,000 pairs are 200,000 operators, and 3 KB deflated; 200 runs of them are 40 million.
    expect(200_000 * 200).toBeGreaterThan(MAX_RUN_OPERATORS);
    expect(await refused(await repeated(100_000, 200, via))).toBe(true);
    expect(await refused(await repeated(100_000, 100, via))).toBe(false);
  });

  // The lexer's names are decoded once, as both viewers decode them:
  // `/A#2341` is the name `A#41`, and a resource dictionary may hold that
  // key next to `AA`, what decoding it a second time gives.
  it.each(['Do', 'gs', 'scn'] as const)('counts the stream under the name as the viewers decode it, not under that name decoded again (%s)', async (via) => {
    const build = (namedHeavy: boolean) => doc((d) => {
      const stream = (content: string, dict: Record<string, unknown>) => d.context.register(d.context.flateStream(content, dict as never));
      const body = (pairs: number) => (via === 'scn'
        ? stream('q Q\n'.repeat(pairs), { PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 10, 10], XStep: 10, YStep: 10, Resources: {} })
        : stream('q Q\n'.repeat(pairs), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], ...(via === 'gs' ? { Group: { S: 'Transparency' } } : {}) }));
      const entry = (pairs: number) => (via === 'gs' ? { Type: 'ExtGState', SMask: { S: 'Alpha', G: body(pairs) } } : body(pairs));
      const named = entry(namedHeavy ? 100_000 : 1);
      const twin = entry(namedHeavy ? 1 : 100_000);
      const page = d.addPage([600, 800]);
      const set = (content: string, resources: Record<string, unknown>) => {
        page.node.set(PDFName.of('Contents'), stream(content, {}));
        page.node.set(PDFName.of('Resources'), d.context.obj(resources as never));
      };
      // pdf-lib spells the key `A#41` as `/A#2341`, as the content does.
      if (via === 'Do') set('/A#2341 Do\n'.repeat(200), { XObject: { 'A#2341': named, AA: twin } });
      if (via === 'gs') set('/A#2341 gs\n'.repeat(200), { ExtGState: { 'A#2341': named, AA: twin } });
      if (via === 'scn') {
        const form = stream('/Pattern cs /A#2341 scn', {
          Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Resources: { Pattern: { 'A#2341': named, AA: twin } },
        });
        set('/F Do\n'.repeat(200), { XObject: { F: form } });
      }
    });
    expect(await refused(await build(true))).toBe(true);
    expect(await refused(await build(false))).toBe(false);
  });

  it.each([
    ['a space', 'F#20G', 'F'],
    ['two spaces', 'F#20#20G', 'F'],
    // Names `PDFName.of` leaves as they are: found before as now.
    ['a `#` no two hex digits follow', 'F#23G', 'F'],
    ['a `#` and one hex digit', 'F#234', 'F'],
    ['a byte above 0x7f', 'F#E9', 'F'],
  ])('counts a form reached through a name that holds %s every time it is run', async (_what, spelled, short) => {
    const build = (namedHeavy: boolean) => doc((d) => {
      const form = (pairs: number) => d.context.register(d.context.flateStream('q Q\n'.repeat(pairs), {
        Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800],
      } as never));
      const page = d.addPage([600, 800]);
      page.node.set(PDFName.of('Contents'), d.context.register(d.context.flateStream(`/${spelled} Do\n`.repeat(200))));
      page.node.set(PDFName.of('Resources'), d.context.obj({ XObject: { [spelled]: form(namedHeavy ? 100_000 : 1), [short]: form(namedHeavy ? 1 : 100_000) } } as never));
    });
    expect(await refused(await build(true))).toBe(true);
    expect(await refused(await build(false))).toBe(false);
  });

  it('counts a form that runs itself once', async () => {
    const d = await doc((d2) => {
      const ref = d2.context.nextRef();
      d2.context.assign(ref, d2.context.flateStream('q Q /F Do /F Do', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1, 1], Resources: { XObject: { F: ref } } } as never));
      const page = d2.addPage([600, 800]);
      page.node.set(PDFName.of('Contents'), d2.context.register(d2.context.stream('/F Do')));
      page.node.set(PDFName.of('Resources'), d2.context.obj({ XObject: { F: ref } }));
    });
    expect(await refused(d)).toBe(false);
  });

  // The bound is pdf.js's own, not a setting: a stored copy past it fails
  // the same way on every run, and is answered as a copy that stops
  // drawing, so `--recheck` lists it as refused and a seal says the
  // document must be uploaded again, not that an object limit was passed.
  it('answers a stored copy past the bound as a fault of the copy, and seals none', async () => {
    const copy = await olderCopy(await (await repeated(100_000, 200)).save({ useObjectStreams: false }));
    expect(await checkStoredCopy(copy)).toEqual({ ok: false, fault: 'stops_drawing' });
    const sealed = await sealOne(copy).catch((err: unknown) => err);
    expect(sealed).toBeInstanceOf(SealedContentStructureError);
    expect((sealed as SealedContentStructureError).copyFault).toBe('stops_drawing');
  });

  it('refuses such an upload as too complex, in the time the count takes', async () => {
    const bytes = await (await repeated(1_000_000, 64)).save({ useObjectStreams: false });
    const start = performance.now();
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'pdf_too_complex' });
    expect(performance.now() - start).toBeLessThan(10_000);
  });
});
