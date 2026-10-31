/**
 * Test fixtures: PDFs that pdf.js (what the sender reviews) and a naive
 * pdf-lib copy (what signers would be served and the seal would record)
 * draw differently. Each is one or two 600x800 pages; where a fixture
 * inks something, it is the square `100 100 200 200 re` (SQUARE_REGION in
 * page pixels) unless it says otherwise.
 */
import { PDFDict, PDFDocument, PDFName, PDFString, type PDFRef } from 'pdf-lib';

/** The square `100 100 200 200 re` on a 600x800 page, in page pixels from the top-left. */
export const SQUARE_REGION = { x: 100, y: 500, width: 200, height: 200 };

const save = (doc: PDFDocument) => doc.save({ useObjectStreams: false, updateFieldAppearances: false });

function page(doc: PDFDocument, contents: PDFRef | PDFRef[], resources: Record<string, unknown> = {}) {
  const p = doc.addPage([600, 800]);
  p.node.set(PDFName.of('Contents'), Array.isArray(contents) ? doc.context.obj(contents) : contents);
  p.node.set(PDFName.of('Resources'), doc.context.obj(resources as never));
  return p;
}

const stream = (doc: PDFDocument, content: string, dict: Record<string, unknown> = {}) =>
  doc.context.register(doc.context.stream(content, dict as never));

/**
 * One page whose /Contents array splits its content between `members`.
 * pdf.js joins them with nothing between; pdf-lib's embedPages with a newline.
 */
export async function contentArrayPdf(members: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  page(doc, members.map((member) => stream(doc, member)));
  return save(doc);
}

/** `re` split as `r` + `e`: pdf.js inks the square, a newline join would not. */
export const SPLIT_OPERATOR = ['0 0 0 rg 100 100 200 200 r', 'e f'];
/** A comment ending one member without a newline: pdf.js skips the next member's square, a newline join would draw it. */
export const COMMENT_ACROSS_MEMBERS = ['0 0 0 rg %', '100 100 200 200 re f'];

/**
 * An all-ON layered page whose square is inside an inline /OC dictionary
 * that evaluates hidden (/AllOff over the one ON group), with `/OC` ending
 * one /Contents member and the dictionary starting the next.
 */
export async function splitInlineOptionalContentPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const g = doc.context.register(doc.context.obj({ Type: 'OCG', Name: PDFString.of('Layer') }));
  doc.catalog.set(PDFName.of('OCProperties'), doc.context.obj({ D: { ON: [g] }, OCGs: [g] } as never));
  page(doc, [
    stream(doc, '/OC'),
    stream(doc, ` << /Type /OCMD /OCGs ${g.objectNumber} 0 R /P /AllOff >> BDC 0 0 0 rg 100 100 200 200 re f EMC`),
  ]);
  return save(doc);
}

/**
 * Page content that restores graphics states it never saved, then draws.
 * pdf.js ignores a page-level `Q` with nothing saved, but inside the copy's
 * Form XObject it pops the copy's own transform and clip.
 *
 *   - `crop`: /CropBox [100 100 600 800]; the square drawn after the `Q`s is
 *     at 0 0 90 90, outside the visible box.
 *   - `rotate`: /Rotate 90.
 *   - `clip`: four `Q`s and then an empty clip, left in force at the end.
 *   - `nested`: the `Q`s and the clip are in a Form XObject the page draws.
 */
export async function surplusRestorePdf(shape: 'crop' | 'rotate' | 'clip' | 'nested'): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  if (shape === 'nested') {
    const fx = stream(doc, 'Q Q Q Q 0 0 0 0 re W n', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800] });
    page(doc, stream(doc, '/Fx Do 0 0 0 rg 100 100 200 200 re f'), { XObject: { Fx: fx } });
    return save(doc);
  }
  const content = shape === 'clip' ? '0 0 0 rg 100 100 200 200 re f Q Q Q Q 0 0 0 0 re W n' : 'Q Q Q 0 0 0 rg 0 0 90 90 re f';
  const p = page(doc, stream(doc, content));
  if (shape === 'crop') p.node.set(PDFName.of('CropBox'), doc.context.obj([100, 100, 600, 800]));
  if (shape === 'rotate') p.node.set(PDFName.of('Rotate'), doc.context.obj(90));
  return save(doc);
}

/**
 * A page whose own /Resources lack a category that only the root /Pages
 * node's /Resources carries, and whose content uses it:
 *
 *   - `xobject`: `/Fx Do`, Fx a Form XObject inking the square;
 *   - `extgstate`: `/GS0 gs` with /ca 0, then the square filled (invisible
 *     to pdf.js, opaque if GS0 is lost).
 */
export async function ancestorResourcesPdf(category: 'xobject' | 'extgstate'): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const fx = stream(doc, '0 0 0 rg 100 100 200 200 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800] });
  const root = doc.catalog.lookup(PDFName.of('Pages'), PDFDict);
  root.set(PDFName.of('Resources'), doc.context.obj((category === 'xobject'
    ? { XObject: { Fx: fx } }
    : { ExtGState: { GS0: { Type: 'ExtGState', ca: 0 } } }) as never));
  const content = category === 'xobject' ? '/Fx Do' : '/GS0 gs 0 0 0 rg 100 100 200 200 re f';
  // The page has resources of its own, just not that category.
  page(doc, stream(doc, content), { ProcSet: ['PDF'] });
  return save(doc);
}

/** A Form XObject inking its whole 100x50 box. */
const blackBox = (doc: PDFDocument, dict: Record<string, unknown> = { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 50] }) =>
  stream(doc, '0 g 0 0 100 50 re f', dict);

/** The rectangle [100 600 200 650] annotations below use, in page pixels. */
export const ANNOT_REGION = { x: 100, y: 150, width: 100, height: 50 };

/**
 * Two pages without /Annots of their own; the root /Pages node lists a
 * visible Square annotation. With `shadowed`, each page has its own empty
 * /Annots, which pdf.js reads instead.
 */
export async function inheritedAnnotsPdf(options: { shadowed?: boolean } = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < 2; i++) {
    const p = page(doc, stream(doc, ''));
    if (options.shadowed) p.node.set(PDFName.of('Annots'), doc.context.obj([]));
  }
  const square = doc.context.register(doc.context.obj({
    Type: 'Annot', Subtype: 'Square', Rect: [100, 600, 200, 650], F: 4, AP: { N: blackBox(doc) },
  } as never));
  doc.catalog.lookup(PDFName.of('Pages'), PDFDict).set(PDFName.of('Annots'), doc.context.obj([square]));
  return save(doc);
}

/** Two pages that both list the one widget of a text field, whose appearance is a black box. */
export async function sharedWidgetPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const pages = [0, 1].map(() => page(doc, stream(doc, '')));
  const widget = doc.context.register(doc.context.obj({
    Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFString.of('name'), V: PDFString.of('x'),
    Rect: [100, 600, 200, 650], F: 4, P: pages[0]!.ref, AP: { N: blackBox(doc) },
  } as never));
  for (const p of pages) p.node.set(PDFName.of('Annots'), doc.context.obj([widget]));
  doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [widget] } as never));
  return save(doc);
}

/**
 * One page with a text field whose appearance inks its whole /Rect
 * [100 600 200 650] as pdf.js draws it, but whose stream as a Form XObject
 * would show nothing or not be drawn:
 *
 *   - `zero_bbox`: /BBox [0 0 0 0] (pdf.js then draws at the /Rect origin, unscaled);
 *   - `no_subtype`: no /Subtype /Form (pdf.js's annotation drawing does not read it; `Do` needs it);
 *   - `rotated`: a 45-degree /Matrix, whose /BBox under it covers only part of /Rect.
 */
export async function widgetAppearancePdf(shape: 'zero_bbox' | 'no_subtype' | 'rotated'): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const p = page(doc, stream(doc, ''));
  const s = Math.SQRT1_2;
  const appearance = shape === 'zero_bbox'
    ? stream(doc, '0 g 0 0 100 50 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 0, 0] })
    : shape === 'no_subtype'
      ? stream(doc, '0 g 0 0 100 50 re f', { BBox: [0, 0, 100, 50] })
      : stream(doc, '0 g -1000 -1000 2000 2000 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 100], Matrix: [s, s, -s, s, 0, 0] });
  const widget = doc.context.register(doc.context.obj({
    Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFString.of('name'), V: PDFString.of('x'),
    Rect: [100, 600, 200, 650], F: 4, P: p.ref, AP: { N: appearance },
  } as never));
  p.node.set(PDFName.of('Annots'), doc.context.obj([widget]));
  doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [widget] } as never));
  return save(doc);
}

/** One page with a text field whose appearance restores a state it did not save, then draws. */
export async function widgetSurplusRestorePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const p = page(doc, stream(doc, ''));
  const appearance = stream(doc, 'Q Q Q 0 g 0 0 100 50 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 50] });
  const widget = doc.context.register(doc.context.obj({
    Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFString.of('name'), V: PDFString.of('x'),
    Rect: [100, 600, 200, 650], F: 4, P: p.ref, AP: { N: appearance },
  } as never));
  p.node.set(PDFName.of('Annots'), doc.context.obj([widget]));
  doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [widget] } as never));
  return save(doc);
}
