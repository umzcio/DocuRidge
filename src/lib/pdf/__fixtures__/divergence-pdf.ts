/**
 * Test fixtures: PDFs that pdf.js (what the sender reviews) and a naive
 * pdf-lib copy (what signers would be served and the seal would record)
 * draw differently. Each is one or two 600x800 pages; where a fixture
 * inks something, it is the square `100 100 200 200 re` (SQUARE_REGION in
 * page pixels) unless it says otherwise.
 */
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNull, PDFString, type PDFRef } from 'pdf-lib';
import { boxTextFont } from './font-programs';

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

/**
 * Moves every page under one intermediate /Pages node below the root, and
 * returns that node.
 */
function intermediatePagesNode(doc: PDFDocument): PDFDict {
  const rootRef = doc.catalog.get(PDFName.of('Pages')) as PDFRef;
  const root = doc.context.lookup(rootRef, PDFDict);
  const kids = root.lookup(PDFName.of('Kids'), PDFArray);
  const mid = doc.context.obj({ Type: 'Pages', Kids: kids.asArray(), Count: kids.size(), Parent: rootRef } as never) as unknown as PDFDict;
  const midRef = doc.context.register(mid);
  for (const kid of kids.asArray()) doc.context.lookup(kid, PDFDict).set(PDFName.of('Parent'), midRef);
  root.set(PDFName.of('Kids'), doc.context.obj([midRef]));
  return mid;
}

/**
 * Like `ancestorResourcesPdf`, but the page's nearest /Resources is `null`:
 * the page's own entry (`page`), or, on a page with none, an intermediate
 * /Pages node's (`intermediate`). pdf.js stops at the `null` and runs the
 * page with no resources, so `/Fx Do` draws nothing and `/GS0 gs` is
 * skipped (the square is opaque).
 */
export async function nullResourcesPdf(category: 'xobject' | 'extgstate', where: 'page' | 'intermediate'): Promise<Uint8Array> {
  const doc = await PDFDocument.load(await ancestorResourcesPdf(category));
  const leaf = doc.getPage(0).node;
  if (where === 'page') {
    leaf.set(PDFName.of('Resources'), PDFNull);
  } else {
    leaf.delete(PDFName.of('Resources'));
    intermediatePagesNode(doc).set(PDFName.of('Resources'), PDFNull);
  }
  return save(doc);
}

/**
 * A page whose own /MediaBox, /CropBox or /Rotate is `null`, under a root
 * /Pages node that sets it: /MediaBox [0 0 300 400], /CropBox [0 0 150 150]
 * or /Rotate 90. pdf.js stops at the `null`: a Letter page (612x792), the
 * whole /MediaBox, no rotation. The page inks the square.
 */
export async function nullPageBoxPdf(key: 'MediaBox' | 'CropBox' | 'Rotate'): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const p = page(doc, stream(doc, '0 0 0 rg 100 100 200 200 re f'));
  p.node.set(PDFName.of(key), PDFNull);
  const root = doc.catalog.lookup(PDFName.of('Pages'), PDFDict);
  const inherited = { MediaBox: [0, 0, 300, 400], CropBox: [0, 0, 150, 150], Rotate: 90 }[key];
  root.set(PDFName.of(key), doc.context.obj(inherited as never));
  return save(doc);
}

/**
 * A page whose own /Annots is `null`, under a root /Pages node whose /Annots
 * lists a visible annotation at [100 600 200 650]: a text field's widget
 * (also in /AcroForm /Fields) or a Square. pdf.js reads the page's `null`
 * and draws no annotation on it.
 */
export async function nullAnnotsPdf(listed: 'widget' | 'square'): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const p = page(doc, stream(doc, ''));
  p.node.set(PDFName.of('Annots'), PDFNull);
  const annot = doc.context.register(doc.context.obj((listed === 'widget'
    ? {
      Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFString.of('name'), V: PDFString.of('x'),
      Rect: [100, 600, 200, 650], F: 4, AP: { N: blackBox(doc) },
    }
    : { Type: 'Annot', Subtype: 'Square', Rect: [100, 600, 200, 650], F: 4, AP: { N: blackBox(doc) } }) as never));
  doc.catalog.lookup(PDFName.of('Pages'), PDFDict).set(PDFName.of('Annots'), doc.context.obj([annot]));
  if (listed === 'widget') doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [annot] } as never));
  return save(doc);
}

/** The rectangle [300 600 400 650] the Square in `inheritedWidgetAndSquarePdf` covers, in page pixels. */
export const SECOND_ANNOT_REGION = { x: 300, y: 150, width: 100, height: 50 };

/**
 * A page with no /Annots of its own; the root /Pages node lists a text
 * field's widget at [100 600 200 650] and a visible Square at
 * [300 600 400 650]. pdf.js draws both on the page.
 */
export async function inheritedWidgetAndSquarePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  page(doc, stream(doc, ''));
  const widget = doc.context.register(doc.context.obj({
    Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFString.of('name'), V: PDFString.of('x'),
    Rect: [100, 600, 200, 650], F: 4, AP: { N: blackBox(doc) },
  } as never));
  const square = doc.context.register(doc.context.obj({
    Type: 'Annot', Subtype: 'Square', Rect: [300, 600, 400, 650], F: 4, AP: { N: blackBox(doc) },
  } as never));
  doc.catalog.lookup(PDFName.of('Pages'), PDFDict).set(PDFName.of('Annots'), doc.context.obj([widget, square]));
  doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [widget] } as never));
  return save(doc);
}

/**
 * The name pdf-lib 1.17.1 gives the `n`th XObject (1-based) it adds to a
 * loaded document: `tag-` and ten digits from the document's own generator
 * (SimpleRNG, seed 1), so a file can name a flattened widget in advance.
 */
export function pdfLibXObjectName(tag: string, n: number): string {
  const x = Math.sin(n) * 10000;
  return `${tag}-${Math.floor((x - Math.floor(x)) * 10 ** 10)}`;
}

/** The widget rectangle [100 600 200 650] of `resourcelessAppearancePdf('outside_crop')`, on its 600x700 visible page. */
export const CROPPED_ANNOT_REGION = { x: 100, y: 50, width: 100, height: 50 };

/**
 * A text field at [100 600 200 650] whose appearance has no /Resources and
 * draws a name the canonical copy defines around it. pdf.js gives such an
 * appearance no resources, so it draws nothing:
 *
 *   - `outside_crop`: `/C Do` (the page's content form), shifted so that a
 *     black box the page draws above its /CropBox [0 0 600 700] lands in
 *     the widget;
 *   - `sibling`: the first flattened widget's XObject, which is another
 *     field's black box placed off the page.
 */
export async function resourcelessAppearancePdf(shape: 'outside_crop' | 'sibling'): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const p = page(doc, stream(doc, shape === 'outside_crop' ? '0 g 100 720 100 50 re f' : ''));
  if (shape === 'outside_crop') p.node.set(PDFName.of('CropBox'), doc.context.obj([0, 0, 600, 700]));
  const content = shape === 'outside_crop' ? '1 0 0 1 -100 -720 cm /C Do' : `/${pdfLibXObjectName('FlatWidget', 1)} Do`;
  const appearance = stream(doc, content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 50] });
  const field = (name: string, rect: number[], ap: PDFRef) => doc.context.register(doc.context.obj({
    Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFString.of(name), V: PDFString.of('x'),
    Rect: rect, F: 4, P: p.ref, AP: { N: ap },
  } as never));
  const widgets = shape === 'sibling'
    ? [field('offpage', [700, 600, 800, 650], blackBox(doc)), field('name', [100, 600, 200, 650], appearance)]
    : [field('name', [100, 600, 200, 650], appearance)];
  p.node.set(PDFName.of('Annots'), doc.context.obj(widgets));
  doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: widgets } as never));
  return save(doc);
}

/**
 * A page that inks the square after `/GS0 gs`, GS0 an ExtGState whose
 * /SMask /G stream has no /Subtype and restores eight graphics states it
 * never saved, then clips everything away. pdf.js runs /G as a form on the
 * page's own graphics-state stack whatever its /Subtype. With `nested`, /G
 * is balanced but sets an ExtGState of its own resources whose /SMask /G
 * does the restoring.
 */
export async function softMaskRestorePdf(options: { nested?: boolean } = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const restoring = stream(doc, 'Q Q Q Q Q Q Q Q 0 0 0 0 re W n', { BBox: [0, 0, 1, 1] });
  const g = options.nested
    ? stream(doc, '/GS1 gs', {
      BBox: [0, 0, 1, 1], Resources: { ExtGState: { GS1: { Type: 'ExtGState', SMask: { S: 'Alpha', G: restoring } } } },
    })
    : restoring;
  page(doc, stream(doc, '/GS0 gs 0 0 0 rg 100 100 200 200 re f'), {
    ExtGState: { GS0: { Type: 'ExtGState', SMask: { S: 'Alpha', G: g } } },
  });
  return save(doc);
}

/**
 * One page with `widgets` text fields at distinct small rectangles, all
 * drawing ONE unfiltered appearance of about `appearanceBytes` whose
 * /BBox [0 0 0 0] clips every /Rect.
 */
export async function sharedClippingAppearancePdf(widgets: number, appearanceBytes: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const p = page(doc, stream(doc, ''));
  const line = '0 g 0 0 10 10 re f\n';
  const appearance = stream(doc, line.repeat(Math.ceil(appearanceBytes / line.length)), {
    Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 0, 0],
  });
  const refs: PDFRef[] = [];
  for (let i = 0; i < widgets; i++) {
    const x = 10 + (i % 50) * 11, y = 10 + Math.floor(i / 50) * 11;
    refs.push(doc.context.register(doc.context.obj({
      Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFString.of(`f${i}`), V: PDFString.of('x'),
      Rect: [x, y, x + 10, y + 10], F: 4, P: p.ref, AP: { N: appearance },
    } as never)));
  }
  p.node.set(PDFName.of('Annots'), doc.context.obj(refs));
  doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: refs } as never));
  return save(doc);
}

/** Where the 100x50 black box a widget appearance holds lands when a page draws it at the origin, in page pixels. */
export const ORIGIN_BOX_REGION = { x: 0, y: 750, width: 100, height: 50 };

/**
 * Two pages under a root /Pages node whose /Resources both inherit. Page 1
 * draws the name pdf-lib gives the first flattened widget (`/FlatWidget-…
 * Do`), which it does not define, so pdf.js draws nothing; page 2 has no
 * content and a text field whose appearance is a black box.
 */
export async function inheritedResourcesWidgetNamePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const first = page(doc, stream(doc, `/${pdfLibXObjectName('FlatWidget', 1)} Do`));
  const second = doc.addPage([600, 800]);
  for (const p of [first, second]) p.node.delete(PDFName.of('Resources'));
  doc.catalog.lookup(PDFName.of('Pages'), PDFDict).set(PDFName.of('Resources'), doc.context.obj({ ProcSet: ['PDF'] } as never));
  const widget = doc.context.register(doc.context.obj({
    Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFString.of('name'), V: PDFString.of('x'),
    Rect: [100, 600, 200, 650], F: 4, P: second.ref, AP: { N: blackBox(doc) },
  } as never));
  second.node.set(PDFName.of('Annots'), doc.context.obj([widget]));
  doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [widget] } as never));
  return save(doc);
}

/**
 * A button widget whose own /FT is `null`, under a parent field with
 * /FT /Btn and /V /Yes, with an /AP /N state dictionary holding only a /Yes
 * black box and no /AS. pdf.js stops at the `null`: no field type, so a
 * plain widget that draws only the state /AS selects, which is none.
 * pdf-lib reads past it and sees a check box that is on.
 */
export async function nullFieldTypeButtonPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const p = page(doc, stream(doc, ''));
  const parent = doc.context.register(doc.context.obj({ FT: 'Btn', T: PDFString.of('box'), V: 'Yes' } as never));
  const widget = doc.context.register(doc.context.obj({
    Type: 'Annot', Subtype: 'Widget', FT: null, Parent: parent,
    Rect: [100, 600, 200, 650], F: 4, P: p.ref, AP: { N: { Yes: blackBox(doc) } },
  } as never));
  doc.context.lookup(parent, PDFDict).set(PDFName.of('Kids'), doc.context.obj([widget]));
  p.node.set(PDFName.of('Annots'), doc.context.obj([widget]));
  doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [parent] } as never));
  return save(doc);
}

/**
 * One page with four text fields of different sizes that all draw ONE
 * appearance filling far past its /BBox, which clips every /Rect: a
 * /BBox [0 0 0 0] (`zero_bbox`) or a 45-degree /Matrix (`rotated`). pdf.js
 * fills each /Rect.
 */
export async function sharedAppearanceVariedRectsPdf(shape: 'zero_bbox' | 'rotated'): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const p = page(doc, stream(doc, ''));
  const s = Math.SQRT1_2;
  const appearance = stream(doc, '0 g -1000 -1000 2000 2000 re f', shape === 'zero_bbox'
    ? { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 0, 0] }
    : { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 100], Matrix: [s, s, -s, s, 0, 0] });
  const rects = [[50, 50, 70, 70], [100, 50, 140, 70], [200, 50, 220, 110], [300, 50, 360, 110]];
  const widgets = rects.map((rect, i) => doc.context.register(doc.context.obj({
    Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFString.of(`f${i}`), V: PDFString.of('x'),
    Rect: rect, F: 4, P: p.ref, AP: { N: appearance },
  } as never)));
  p.node.set(PDFName.of('Annots'), doc.context.obj(widgets));
  doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: widgets } as never));
  return save(doc);
}

/**
 * `pages` pages whose /Contents is [shared, own]: one Flate-encoded stream
 * of about `memberBytes` that all of them list (a letterhead), then a short
 * one of each page's own.
 */
export async function sharedMemberPagesPdf(pages: number, memberBytes: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  let content = '0.5 w\n';
  for (let i = 0; content.length < memberBytes; i++) content += `${(i * 7919) % 600} ${(i * 104729) % 800} m ${(i * 15485863) % 600} 400 l S\n`;
  const shared = doc.context.register(doc.context.flateStream(content));
  for (let i = 0; i < pages; i++) page(doc, [shared, stream(doc, `BT /F1 12 Tf 72 72 Td (Page ${i + 1}) Tj ET`)]);
  return save(doc);
}

/**
 * `pages` pages that all draw ONE content stream of about `contentBytes`
 * (numbers that do not compress well). Each page has a /Resources
 * dictionary of its own: all alike, or with `distinct`, each different (an
 * unused /ProcSet name), so that no two pages run the content against the
 * same resources.
 */
export async function sharedContentPagesPdf(pages: number, contentBytes: number, distinct = false): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  let content = '0 g\n';
  for (let i = 0; content.length < contentBytes; i++) content += `${(i * 7919) % 600} ${(i * 104729) % 800} 1 1 re f\n`;
  const shared = stream(doc, content);
  for (let i = 0; i < pages; i++) page(doc, shared, distinct ? { ProcSet: ['PDF', `P${i}`] } : {});
  return save(doc);
}

/**
 * One page that runs `pageContent` against a Form XObject /F1 holding
 * `formContent` (/BBox the whole page; /Helv for both is an embedded font
 * whose every letter is one rectangle, since text that clips must be in a
 * font pdf.js has outlines for). Built for content that leaves a path or a
 * text clip open where pdf.js carries it into what runs next:
 *
 *   - LEFTOVER_PATH_FORM: /F1 ends in an unpainted clockwise square; the page
 *     then clips to the same square (counter-clockwise) and fills it, which
 *     pdf.js alone clips away, as the two windings cancel;
 *   - PATH_AT_DO: the page calls /F1, which fills the square, with that
 *     clockwise square still open, so pdf.js clips the form to nothing;
 *   - TEXT_CLIP_LEFT_OPEN: /F1 shows a character in clipping mode (`7 Tr`)
 *     with no `ET`; the page's own next `ET` then clips the square to it in
 *     pdf.js.
 *
 * Each has a control, `[page, form]` with the path ended or the text closed,
 * that inks the square everywhere.
 */
export async function formCallPdf([pageContent, formContent]: readonly [string, string]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = boxTextFont(doc);
  const form = stream(doc, formContent, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Resources: { Font: { Helv: font } } });
  page(doc, stream(doc, pageContent), { XObject: { F1: form }, Font: { Helv: font } });
  return save(doc);
}

const CLIP_AND_FILL_SQUARE = '100 100 200 200 re W n 0 g 100 100 200 200 re f';
export const LEFTOVER_PATH_FORM = { attack: [`/F1 Do ${CLIP_AND_FILL_SQUARE}`, '100 300 200 -200 re'], control: [`/F1 Do ${CLIP_AND_FILL_SQUARE}`, '100 300 200 -200 re n'] } as const;
export const PATH_AT_DO = { attack: ['100 300 200 -200 re /F1 Do', '0 g 100 100 200 200 re f'], control: ['100 300 200 -200 re n /F1 Do', '0 g 100 100 200 200 re f'] } as const;
export const TEXT_CLIP_LEFT_OPEN = {
  attack: ['/F1 Do BT ET 0 g 100 100 200 200 re f', 'BT /Helv 10 Tf 7 Tr 500 750 Td (x) Tj'],
  control: ['/F1 Do BT ET 0 g 100 100 200 200 re f', 'BT /Helv 10 Tf 7 Tr 500 750 Td (x) Tj ET'],
} as const;

/**
 * One page that runs `pageContent` with /T3 a Type3 font whose one glyph,
 * `a`, is drawn by `glyph` (and /Helv, an embedded font whose every letter
 * is one rectangle). pdf.js runs a glyph's
 * procedure on the page's canvas without starting a new path, so a path
 * the page leaves open at a text-show operator is the one the glyph's own
 * `f` fills.
 */
export async function type3GlyphPdf(pageContent: string, glyph: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = doc.context.register(doc.context.obj({
    Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 1000, 1000], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
    CharProcs: { a: stream(doc, glyph) }, Encoding: { Type: 'Encoding', Differences: [97, 'a'] },
    FirstChar: 97, LastChar: 97, Widths: [1000], Resources: {},
  } as never));
  page(doc, stream(doc, pageContent), { Font: { T3: font, Helv: boxTextFont(doc) } });
  return save(doc);
}

/**
 * One page that runs `pageContent` with /T0 a Type0 font whose descendant
 * is a Type3 font, and whose glyph `a` (code `<0061>`) is drawn by `glyph`
 * from the Type0 dictionary's own /CharProcs, where pdf.js reads it. ISO
 * 32000 allows no Type3 descendant, and other viewers run no such glyph.
 */
export async function type0Type3GlyphPdf(pageContent: string, glyph: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const descendant = doc.context.register(doc.context.obj({
    Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 1000, 1000], FontMatrix: [0.001, 0, 0, 0.001, 0, 0], Resources: {},
  } as never));
  const font = doc.context.register(doc.context.obj({
    Type: 'Font', Subtype: 'Type0', BaseFont: 'X', Encoding: 'Identity-H', DescendantFonts: [descendant],
    CharProcs: { a: stream(doc, glyph) }, Resources: {},
  } as never));
  page(doc, stream(doc, pageContent), { Font: { T0: font } });
  return save(doc);
}

/**
 * The glyph pops the states pdf.js saved around it and clips to nothing,
 * so pdf.js hides the square the page fills after showing it. The control
 * shows the same page through a plain Type3 font with a glyph that pops
 * nothing.
 */
export const TYPE0_TYPE3_GLYPH = {
  attack: { page: 'BT /T0 200 Tf 100 100 Td <0061> Tj ET 0 g 100 100 200 200 re f', glyph: '1000 0 d0 Q Q Q Q Q 0 0 0 0 re W n' },
  control: { page: 'BT /T3 200 Tf 100 100 Td (a) Tj ET 0 g 100 100 200 200 re f', glyph: '1000 0 d0 q 0 0 0 0 re W n Q' },
} as const;

/**
 * Page content that runs `d1` outside any glyph: pdf.js clips what follows
 * to the box it declares (none here) until the `Q`; other viewers read it
 * as glyph metrics only and ink the square. The control has no `d1`.
 */
export const PAGE_LEVEL_D1 = {
  attack: '0 g q 0 0 0 0 0 0 d1 100 100 200 200 re f Q',
  control: '0 g q 100 100 200 200 re f Q',
} as const;

/**
 * A glyph shown 200 units square over the square, which fills its whole
 * cell: pdf.js clips it to the box its `d1` declares, a corner one unit
 * square in the attack, while PDFium draws it all. The control declares the
 * whole cell.
 */
export const GLYPH_OUTSIDE_D1_BOX = {
  page: '0 g BT /T3 200 Tf 100 100 Td (a) Tj ET',
  attack: '1000 0 0 0 1 1 d1 0 0 1000 1000 re f',
  control: '1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f',
} as const;

/**
 * A clip marked with no path open, before a restore: pdf.js drops it there
 * and inks the square, where PDFium clips the square to the next painted
 * path, a unit square at the origin. The control clips to the page.
 */
export const CLIP_WITHOUT_PATH = {
  attack: '0 g W q Q 0 0 1 1 re f 100 100 200 200 re f',
  control: '0 g 0 0 600 800 re W n q Q 0 0 1 1 re f 100 100 200 200 re f',
} as const;

/**
 * Text shown in a clipping mode, then a form run before the `ET`: the
 * form's own `ET` (bare, or after a `BT` of its own) applies the held clip
 * in pdf.js, which hides the square; other viewers ink it. A Type3 glyph
 * that runs `BT ET` does the same. The controls run the form, or show the
 * glyph, after the `ET` and a restore that ends the clip.
 */
export const RUN_IN_TEXT_OBJECT = {
  form: {
    attack: ['BT /Helv 1 Tf 7 Tr (.) Tj /F1 Do ET', 'ET 0 g 100 100 200 200 re f'],
    control: ['q BT /Helv 1 Tf 7 Tr (.) Tj ET Q /F1 Do', '0 g 100 100 200 200 re f'],
  },
  formWithTextObject: {
    attack: ['BT /Helv 1 Tf 7 Tr (.) Tj /F1 Do ET', 'BT ET 0 g 100 100 200 200 re f'],
    control: ['q BT /Helv 1 Tf 7 Tr (.) Tj ET Q /F1 Do', '0 g 100 100 200 200 re f'],
  },
  glyph: {
    attack: { page: 'BT /Helv 1 Tf 7 Tr (.) Tj 0 Tr /T3 1000 Tf 0 0 Td (a) Tj ET', glyph: '1000 0 d0 BT ET 0 g 100 100 200 200 re f' },
    control: { page: 'q BT /Helv 1 Tf 7 Tr (.) Tj ET Q BT /T3 1000 Tf 0 0 Td (a) Tj ET', glyph: '1000 0 d0 0 g 100 100 200 200 re f' },
  },
} as const;

/**
 * One page that shows a large `M` in clipping mode (`7 Tr`; /Helv is an
 * embedded font whose `M` is a rectangle over about a third of the square),
 * then, filling again (`0 Tr`: a Type3 glyph shown in a clipping mode is
 * refused, since viewers do not agree on what it clips), `a` from
 * /T3, a Type3 font whose glyph runs /Fm from the font's own /Resources,
 * and after the `ET` fills the square, which the `M` clips in every viewer.
 * /Fm is drawn by `form`: with `BT ET` there, pdf.js applies the held clip
 * at the form's `ET`, inside the glyph, so the page's `ET` clips nothing
 * and pdf.js inks the whole square.
 */
export async function type3GlyphFormPdf(form: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const fm = stream(doc, form, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800] });
  const font = doc.context.register(doc.context.obj({
    Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 1000, 1000], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
    CharProcs: { a: stream(doc, '0 0 d0 /Fm Do') }, Encoding: { Type: 'Encoding', Differences: [97, 'a'] },
    FirstChar: 97, LastChar: 97, Widths: [1000], Resources: { XObject: { Fm: fm } },
  } as never));
  const helvetica = boxTextFont(doc, [100, 0, 500, 400]);
  page(doc, stream(doc, 'BT /Helv 300 Tf 7 Tr 100 110 Td (M) Tj 0 Tr /T3 10 Tf (a) Tj ET 0 g 100 100 200 200 re f'), { Font: { T3: font, Helv: helvetica } });
  return save(doc);
}

/**
 * The page inks the square, then builds it again and shows `a` before ending
 * it; the glyph paints an empty rectangle white, so in pdf.js its `f` fills
 * the page's open square white too. The control ends the square before the text.
 */
export const PATH_AT_TEXT_SHOW = {
  glyph: '1000 0 d0 1 g 0 0 0 0 re f',
  attack: '0 g 100 100 200 200 re f 100 100 200 200 re BT /T3 1 Tf 0 0 Td (a) Tj ET n',
  control: '0 g 100 100 200 200 re f 100 100 200 200 re n BT /T3 1 Tf 0 0 Td (a) Tj ET',
} as const;

/**
 * One page that fills SQUARE_REGION with /P1, a coloured tiling pattern
 * whose one cell, drawn by `cell`, covers the square exactly.
 */
export async function tilingPatternPdf(cell: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const pattern = stream(doc, cell, {
    Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 200, 200], XStep: 400, YStep: 400,
    Matrix: [1, 0, 0, 1, 100, 100], Resources: {},
  });
  page(doc, stream(doc, '/Pattern cs /P1 scn 100 100 200 200 re f'), { Pattern: { P1: pattern } });
  return save(doc);
}

/**
 * A cell that builds its square, then runs `ET` before filling it: pdf.js
 * drops the path at `ET`, other viewers fill the square. The control fills
 * it first.
 */
export const ET_IN_PATTERN_CELL = {
  attack: '0 g 0 0 200 200 re BT ET f',
  control: '0 g 0 0 200 200 re f BT ET',
} as const;

/**
 * A clip built inside a text object: pdf.js runs each path operator there
 * between a save and a restore of its own, so it drops the clip to a small
 * square away from SQUARE_REGION and fills the whole page; other viewers
 * clip to that square and leave SQUARE_REGION blank. The control builds the
 * same clip outside the text object.
 */
export const CLIP_IN_TEXT_OBJECT = {
  attack: '0 g BT 400 400 50 50 re W 400 400 10 10 re n ET 0 0 600 800 re f',
  control: '0 g BT ET 400 400 50 50 re W 400 400 10 10 re n 0 0 600 800 re f',
} as const;

/**
 * One page that runs `pageContent` with /GS1 an ExtGState whose luminosity
 * soft mask is all white, so it masks nothing: pdf.js draws what follows
 * `/GS1 gs` on a scratch canvas, without the path built before it.
 */
export async function softMaskStatePdf(pageContent: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const g = stream(doc, '1 g 0 0 600 800 re f', {
    Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Group: { S: 'Transparency', CS: 'DeviceGray' },
  });
  page(doc, stream(doc, pageContent), { ExtGState: { GS1: { Type: 'ExtGState', SMask: { S: 'Luminosity', G: g } } } });
  return save(doc);
}

/**
 * Operators pdf.js 4.10 runs between building the square and filling it,
 * where it drops or sets aside the path and other viewers fill the square;
 * each control fills it first. Built with `build(content)`.
 */
export const OPERATOR_IN_OPEN_PATH = {
  'an `ET`': {
    build: (content: string) => contentArrayPdf([content]),
    attack: '0 g 100 100 200 200 re BT ET f',
    control: '0 g 100 100 200 200 re f BT ET',
  },
  'a `gs` with a soft mask': {
    build: softMaskStatePdf,
    attack: '0 g 100 100 200 200 re /GS1 gs f',
    control: '/GS1 gs 0 g 100 100 200 200 re f',
  },
  // The glyph is shown 200 units square at the square's corner.
  'a Type3 glyph\'s `d1`': {
    build: (glyph: string) => type3GlyphPdf('0 g BT /T3 200 Tf 100 100 Td (a) Tj ET', glyph),
    attack: '0 0 1000 1000 re 1000 0 0 0 1000 1000 d1 f',
    control: '1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f',
  },
} as const;

/**
 * One page whose content ends with `pageEnd`, and a text field whose
 * appearance inks its whole /Rect, the square [100 100 300 300]. Flattening
 * draws the widget after the page's content under `<Rect> re W n`: an
 * unpainted clockwise square left at the end of the page's content would
 * cancel that clip in pdf.js.
 */
export async function widgetAfterPageEndPdf(pageEnd: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const p = page(doc, stream(doc, pageEnd));
  const appearance = stream(doc, '0 g 0 0 200 200 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 200] });
  const widget = doc.context.register(doc.context.obj({
    Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFString.of('name'), V: PDFString.of('x'),
    Rect: [100, 100, 300, 300], F: 4, P: p.ref, AP: { N: appearance },
  } as never));
  p.node.set(PDFName.of('Annots'), doc.context.obj([widget]));
  doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [widget] } as never));
  return save(doc);
}

/**
 * One page that runs `content` with /Helv a Type1 font and /P1 a coloured
 * tiling pattern whose cell draws nothing.
 */
export async function evaluatorStopPdf(content: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = doc.context.register(doc.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' } as never));
  const pattern = stream(doc, '', {
    Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 1, 1], XStep: 1, YStep: 1, Resources: {},
  });
  page(doc, stream(doc, content), { Font: { Helv: font }, Pattern: { P1: pattern } });
  return save(doc);
}

/**
 * Operators pdf.js 4.10's evaluator throws on (under `ignoreErrors` it then
 * drops the rest of the stream, which other viewers draw), each to be
 * followed by the square; the control names a pattern that is there.
 */
export const EVALUATOR_STOP = {
  attacks: {
    'a pattern colour naming no pattern': '/Pattern cs /X scn',
    '`TJ` with a number for its array': 'BT /Helv 10 Tf 0 TJ ET',
    '`EI` without an inline image': '(x) EI',
  },
  control: '/Pattern cs /P1 scn',
} as const;

/**
 * One page that runs `content` with /P0 an uncoloured (/PaintType 2) tiling
 * pattern whose 20-unit cell is filled in whatever colour it is given, and
 * /CSG a pattern colour space over DeviceGray.
 */
export async function uncolouredPatternPdf(content: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const pattern = stream(doc, '0 0 20 20 re f', {
    Type: 'Pattern', PatternType: 1, PaintType: 2, TilingType: 1, BBox: [0, 0, 20, 20], XStep: 20, YStep: 20, Resources: {},
  });
  page(doc, stream(doc, content), { ColorSpace: { CSG: ['Pattern', 'DeviceGray'] }, Pattern: { P0: pattern } });
  return save(doc);
}
