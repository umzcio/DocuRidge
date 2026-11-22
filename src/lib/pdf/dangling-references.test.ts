import { describe, expect, it } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNull, PDFRawStream, PDFRef, StandardFonts } from 'pdf-lib';
import { nullDanglingReferences } from './dangling-references';

const N = (name: string) => PDFName.of(name);

describe('nullDanglingReferences', () => {
  it('writes each reference to an object the document does not hold as null, at any depth', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const held = doc.context.register(doc.context.obj({ Kept: true }));
    const form = doc.context.register(doc.context.stream('q Q', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1, 1], SMask: PDFRef.of(901, 0) }));
    page.node.set(N('Resources'), doc.context.obj({
      XObject: { Missing: PDFRef.of(900, 0), Form: form },
      ExtGState: { GS0: { SMask: { G: PDFRef.of(902, 0) }, Held: held } },
      Arr: [1, PDFRef.of(903, 0), [PDFRef.of(900, 0), held]],
    }));

    expect(nullDanglingReferences(doc)).toBe(5);

    const res = page.node.lookup(N('Resources'), PDFDict);
    const xobjects = res.lookup(N('XObject'), PDFDict);
    // (PDFDict.get hides a null unless asked to keep it.)
    expect(xobjects.get(N('Missing'), true)).toBe(PDFNull);
    expect(xobjects.get(N('Form'))).toBe(form);
    expect((doc.context.lookup(form) as PDFRawStream).dict.get(N('SMask'), true)).toBe(PDFNull);
    const gs = res.lookup(N('ExtGState'), PDFDict).lookup(N('GS0'), PDFDict);
    expect(gs.lookup(N('SMask'), PDFDict).get(N('G'), true)).toBe(PDFNull);
    expect(gs.get(N('Held'))).toBe(held);
    const arr = res.lookup(N('Arr'), PDFArray);
    expect(arr.get(1)).toBe(PDFNull);
    expect((arr.get(2) as PDFArray).get(0)).toBe(PDFNull);
    expect((arr.get(2) as PDFArray).get(1)).toBe(held);
    // Nothing left to replace, and the written file holds no reference to a missing object.
    expect(nullDanglingReferences(doc)).toBe(0);
    const text = Buffer.from(await doc.save({ useObjectStreams: false })).toString('latin1');
    expect(text).not.toMatch(/\b90[0-3] 0 R/);
    expect(text).toContain('/Missing null');
  });

  it('touches nothing in a document that refers only to its own objects, fonts and images included once flushed', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    doc.addPage([612, 792]).drawText('text', { x: 50, y: 700, size: 12, font });
    const before = await doc.save({ useObjectStreams: false });
    // save() flushed: the font's object is assigned.
    expect(nullDanglingReferences(doc)).toBe(0);
    expect(Buffer.from(await doc.save({ useObjectStreams: false })).equals(Buffer.from(before))).toBe(true);
  });

  it('is why callers flush first: a font not yet embedded is a reference to nothing', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    doc.addPage([612, 792]).drawText('text', { x: 50, y: 700, size: 12, font });
    await doc.flush();
    expect(nullDanglingReferences(doc)).toBe(0);
    expect(doc.context.lookup(font.ref)).toBeDefined();
  });

  it('ends on a dictionary that holds itself', async () => {
    const doc = await PDFDocument.create();
    const loop = doc.context.obj({ Missing: PDFRef.of(900, 0) });
    loop.set(N('Self'), loop);
    doc.context.register(loop);
    expect(nullDanglingReferences(doc)).toBe(1);
  });
});
