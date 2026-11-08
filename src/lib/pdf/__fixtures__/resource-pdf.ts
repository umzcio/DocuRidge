/**
 * Test fixtures: resources pdf.js (the signer's view) and PDFium (Chrome,
 * Edge) draw differently: uncoloured tiling patterns, soft masks, XObject
 * dictionaries pdf.js cannot prepare, and optional content judged without
 * /OCProperties. Each is one 600x800 page; where a fixture inks something,
 * it is the square `100 100 200 200 re` (SQUARE_REGION in page pixels).
 */
import { deflateSync } from 'node:zlib';
import { PDFDocument, PDFName, PDFString, type PDFRef } from 'pdf-lib';

const save = (doc: PDFDocument) => doc.save({ useObjectStreams: false, updateFieldAppearances: false });

const stream = (doc: PDFDocument, content: string, dict: Record<string, unknown> = {}) =>
  doc.context.register(doc.context.stream(content, dict as never));

/** The black square. */
const SQUARE = '0 g 100 100 200 200 re f';

/** One page running `content` against `resources(doc)`. */
async function onePage(content: string, resources: (doc: PDFDocument) => Record<string, unknown>): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const res = resources(doc);
  const page = doc.addPage([600, 800]);
  page.node.set(PDFName.of('Contents'), stream(doc, content));
  page.node.set(PDFName.of('Resources'), doc.context.obj(res as never));
  return save(doc);
}

const form = (doc: PDFDocument, content: string, extra: Record<string, unknown> = {}) =>
  stream(doc, content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], ...extra });

/**
 * SQUARE_REGION filled with a 20x20 tiling pattern whose cell is `cell`.
 * `uncoloured`: /PaintType 2, painted in black (`0 /P1 scn` in a named
 * `[/Pattern /DeviceGray]` space). Otherwise /PaintType 1.
 *
 * An uncoloured cell that runs `1 g` before its square: pdf.js runs the
 * cell's colour and paints white, PDFium (and Ghostscript) paint the cell as
 * a stencil in the pattern's black.
 */
export async function tiledSquarePdf(cell: string, uncoloured: boolean): Promise<Uint8Array> {
  const content = uncoloured ? '/CS0 cs 0 /P1 scn 100 100 200 200 re f' : '/Pattern cs /P1 scn 100 100 200 200 re f';
  return onePage(content, (doc) => ({
    ...(uncoloured ? { ColorSpace: { CS0: ['Pattern', 'DeviceGray'] } } : {}),
    Pattern: {
      P1: stream(doc, cell, {
        Type: 'Pattern', PatternType: 1, PaintType: uncoloured ? 2 : 1, TilingType: 1, BBox: [0, 0, 20, 20],
        XStep: 20, YStep: 20, Matrix: [1, 0, 0, 1, 100, 100], Resources: {},
      }),
    },
  }));
}

/**
 * The square drawn under an ExtGState whose /SMask is a luminosity mask
 * with an empty /G: PDFium masks the square away; pdf.js paints the empty
 * /G instead when it has no /Group (and masks nothing), and drops the whole
 * `gs` when the mask has no /S. With a transparency group and /S, both mask
 * it away.
 */
export async function softMaskedSquarePdf(options: { group: boolean; subtype?: string | null }): Promise<Uint8Array> {
  const subtype = options.subtype === undefined ? 'Luminosity' : options.subtype;
  return onePage(`q /GS0 gs ${SQUARE} Q`, (doc) => ({
    ExtGState: {
      GS0: {
        Type: 'ExtGState',
        SMask: {
          Type: 'Mask', ...(subtype ? { S: subtype } : {}),
          G: form(doc, '', options.group ? { Group: { S: 'Transparency' } } : {}),
        },
      },
    },
  }));
}

/**
 * The square drawn by a form F1 whose dictionary has `extra` (`/Group 1`,
 * `/OC 5`, `/Subtype (Form)` ...), or, with `nested`, by a form F2 inside a
 * plain F1.
 */
export async function squareFormPdf(
  extra: (doc: PDFDocument) => Record<string, unknown>, options: { nested?: boolean } = {},
): Promise<Uint8Array> {
  return onePage('/F1 Do', (doc) => {
    const inner = form(doc, SQUARE, extra(doc));
    return { XObject: { F1: options.nested ? form(doc, '/F2 Do', { Resources: { XObject: { F2: inner } } }) : inner } };
  });
}

/** The square drawn by a 1x1 image mask whose dictionary has `extra`. */
export async function squareImagePdf(extra: Record<string, unknown>): Promise<Uint8Array> {
  return onePage('0 g q 200 0 0 200 100 100 cm /Im1 Do Q', (doc) => ({
    XObject: {
      Im1: doc.context.register(doc.context.stream(new Uint8Array([0]), {
        Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, ImageMask: true, ...extra,
      } as never)),
    },
  }));
}

/** The side of the image fixtures, in samples. */
const SIDE = 200;

/**
 * The square drawn as a 200x200 image whose data is `data` and whose
 * dictionary has `extra`: by default an 8-bit /DeviceGray image of value
 * 40 (dark), Flate-compressed, or, with `mask`, an image mask whose samples
 * are all 0 (painted in black).
 */
export async function imageSquarePdf(options: {
  mask?: boolean;
  /** More dictionary entries, or a function of the document making them (for an indirect /Mask or /SMask). */
  extra?: Record<string, unknown> | ((doc: PDFDocument) => Record<string, unknown>);
  data?: (raw: Uint8Array) => Uint8Array;
} = {}): Promise<Uint8Array> {
  const raw = options.mask ? new Uint8Array((SIDE / 8) * SIDE) : new Uint8Array(SIDE * SIDE).fill(40);
  const data = options.data ? options.data(raw) : deflateSync(raw);
  return onePage('0 g q 200 0 0 200 100 100 cm /Im1 Do Q', (doc) => ({
    XObject: {
      Im1: doc.context.register(doc.context.stream(data, {
        Type: 'XObject', Subtype: 'Image', Width: SIDE, Height: SIDE,
        ...(options.mask ? { ImageMask: true } : { ColorSpace: 'DeviceGray', BitsPerComponent: 8 }),
        ...(options.data ? {} : { Filter: 'FlateDecode' }),
        ...(typeof options.extra === 'function' ? options.extra(doc) : options.extra),
      } as never)),
    },
  }));
}

/** `raw` as PNG predictor rows of `row` bytes, each tagged `tag`, then Flate-compressed. */
export function pngRows(raw: Uint8Array, row: number, tag: number): Uint8Array {
  const rows = raw.length / row;
  const tagged = new Uint8Array(rows * (row + 1));
  for (let y = 0; y < rows; y++) {
    tagged[y * (row + 1)] = tag;
    tagged.set(raw.subarray(y * row, (y + 1) * row), y * (row + 1) + 1);
  }
  return deflateSync(tagged);
}

/** An optional-content group, as an indirect object. */
export function ocg(doc: PDFDocument, extra: Record<string, unknown> = {}): PDFRef {
  return doc.context.register(doc.context.obj({ Type: 'OCG', Name: PDFString.of('Layer'), ...extra } as never));
}

/**
 * The square inside `/OC /m BDC ... EMC`, /m being `marker(doc)`, in a file
 * without /OCProperties: pdf.js shows it, PDFium judges the marker with
 * every group on.
 */
export async function markedSquarePdf(marker: (doc: PDFDocument) => unknown): Promise<Uint8Array> {
  return onePage(`/OC /m BDC ${SQUARE} EMC`, (doc) => ({ Properties: { m: marker(doc) } }));
}

/**
 * As an all-ON layered export from an office suite: /OCProperties lists two
 * groups, both ON, and the page draws two forms, each with one group as its
 * /OC; the first draws the square, the second a square elsewhere.
 */
export async function layeredFormsPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const groups = [ocg(doc), ocg(doc)];
  doc.catalog.set(PDFName.of('OCProperties'), doc.context.obj({
    D: { ON: groups, Order: groups, RBGroups: [] }, OCGs: groups,
  } as never));
  const page = doc.addPage([600, 800]);
  page.node.set(PDFName.of('Contents'), stream(doc, '/F1 Do /F2 Do'));
  page.node.set(PDFName.of('Resources'), doc.context.obj({
    XObject: {
      F1: form(doc, SQUARE, { OC: groups[0] }),
      F2: form(doc, '0 g 400 600 100 100 re f', { OC: groups[1] }),
    },
  } as never));
  return save(doc);
}
