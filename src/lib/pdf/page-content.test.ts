import { describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';
import { PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, decodePDFRawStream } from 'pdf-lib';
import { GraphicsStateError, assertGraphicsStateBalanced, isolatePageContents, joinedPageContents } from './page-content';
import { pageTreeLeaves } from './page-tree';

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
      expect(text(decodePDFRawStream(form).decode())).toBe('/Fx Do');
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
