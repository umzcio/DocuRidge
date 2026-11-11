import { describe, expect, it } from 'vitest';
import { PDFDocument, PDFName } from 'pdf-lib';
import { ResourceDrawError, assertResourcesDrawAlike } from './resource-check';
import { axialShading, formOf, helvetica, objectRef, streamOf, tilingOf, type3Font } from './__fixtures__/graphics-pdf';

type Build = (doc: PDFDocument) => Record<string, unknown>;

/** A one-component colour space that only resources can name, and that every viewer converts alike. */
const SPOT = ['Separation', 'Spot', 'DeviceGray', { FunctionType: 2, Domain: [0, 1], C0: [1], C1: [0], N: 1 }];

/** What `assertResourcesDrawAlike` says of a page whose resources are `build`'s: 'ok', or the refusal's message. */
async function verdict(build: Build): Promise<string> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  page.node.set(PDFName.of('Resources'), doc.context.obj(build(doc) as never));
  try {
    assertResourcesDrawAlike(doc);
  } catch (err) {
    if (err instanceof ResourceDrawError) return err.message;
    throw err;
  }
  return 'ok';
}

/** A page that holds every category itself, and a tiling pattern whose cell runs `cell` against `own`. */
const cellWith = (cell: string, own: (doc: PDFDocument) => unknown): Build => (doc) => ({
  XObject: { W: formOf(doc, '') },
  ExtGState: { GS0: { Type: 'ExtGState', ca: 0 } },
  Shading: { Sh0: axialShading() },
  Font: { F1: helvetica(doc) },
  ColorSpace: { Cs1: SPOT },
  Properties: { MC0: { Type: 'OCG', Name: 'Layer' } },
  Pattern: { P1: tilingOf(doc, cell, { Resources: own(doc) }), P2: tilingOf(doc, '') },
});

const lacks = (category: string) => `A tiling pattern's cell names /${category} resources that the pattern's own /Resources does not hold`;
const NONE = 'A tiling pattern\'s cell names resources, but the pattern has no /Resources dictionary of its own';

describe('a tiling pattern\'s cell names only resources of the pattern\'s own', () => {
  // pdf.js fills each category the pattern's /Resources lacks from the
  // resources of the content that set the pattern; PDFium gives the cell
  // the pattern's own and nothing else.
  it.each<[string, string, string, (doc: PDFDocument) => unknown]>([
    ['`Do`', '/W Do', 'XObject', (doc) => ({ W: formOf(doc, '') })],
    ['`gs`', '/GS0 gs', 'ExtGState', () => ({ GS0: { Type: 'ExtGState', ca: 0 } })],
    ['`sh`', '/Sh0 sh', 'Shading', () => ({ Sh0: axialShading() })],
    ['`Tf`', 'BT /F1 12 Tf ET', 'Font', (doc) => ({ F1: helvetica(doc) })],
    ['text shown with no `Tf` of the cell\'s own', 'BT (a) Tj ET', 'Font', (doc) => ({ F1: helvetica(doc) })],
    ['`cs` naming a colour space', '/Cs1 cs 0 sc', 'ColorSpace', () => ({ Cs1: SPOT })],
    ['`CS` naming one by an inline-image abbreviation, which PDFium looks up', '/G CS', 'ColorSpace', () => ({ G: ['DeviceGray'] })],
    ['`scn` naming a pattern', '/Pattern cs /P2 scn', 'Pattern', (doc) => ({ P2: tilingOf(doc, '') })],
    ['`BDC` naming a property list', '/OC /MC0 BDC EMC', 'Properties', () => ({ MC0: { Type: 'OCG', Name: 'Layer' } })],
    ['`DP` naming a property list', '/Tag /MC0 DP', 'Properties', () => ({ MC0: { Type: 'OCG', Name: 'Layer' } })],
    ['an inline image naming its colour space', 'BI /W 1 /H 1 /BPC 8 /CS /Cs1 ID x EI', 'ColorSpace', () => ({ Cs1: SPOT })],
    ['an inline image whose /Indexed space names its base', 'BI /W 1 /H 1 /BPC 8 /CS [/I /Cs1 0 <00>] ID x EI', 'ColorSpace', () => ({ Cs1: SPOT })],
  ])('refuses a cell that runs %s against a category only the page holds', async (_name, cell, category, entries) => {
    expect(await verdict(cellWith(cell, () => ({})))).toBe(lacks(category));
    expect(await verdict(cellWith(cell, () => undefined))).toBe(NONE);
    expect(await verdict(cellWith(cell, () => ({ [category]: 5 })))).toBe(lacks(category));
    // With the category in its own /Resources, pdf.js reads it there too.
    expect(await verdict(cellWith(cell, (doc) => ({ [category]: entries(doc) })))).toBe('ok');
    expect(await verdict(cellWith(cell, (doc) => objectRef(doc, { [category]: objectRef(doc, entries(doc)) })))).toBe('ok');
  });

  it('accepts a cell whose own category lacks the name, which neither viewer then finds', async () => {
    expect(await verdict(cellWith('/W Do', (doc) => ({ XObject: { Z: formOf(doc, '') } })))).toBe('ok');
  });

  it.each([
    ['only paths and device colours', '0 g 1 0 0 rg 0 0 0 1 k 0 0 10 10 re f'],
    ['device colour spaces by name', '/DeviceGray cs 0 sc /DeviceRGB CS 1 0 0 SC /DeviceCMYK cs 0 0 0 1 sc /Pattern cs'],
    ['marked content with an inline property list or none', '/Span << /MCID 0 >> BDC EMC /Artifact BMC EMC /Tag MP'],
    ['an inline image in a device colour space', 'BI /W 1 /H 1 /BPC 8 /CS /G ID x EI BI /W 1 /H 1 /BPC 8 /CS [/I /RGB 0 <000000>] ID x EI'],
    ['an inline image mask', 'BI /W 8 /H 1 /IM true ID x EI'],
  ])('accepts a cell that names no resource, whatever its /Resources: %s', async (_name, cell) => {
    expect(await verdict(cellWith(cell, () => ({})))).toBe('ok');
    expect(await verdict(cellWith(cell, () => undefined))).toBe('ok');
  });

  it('refuses a pattern whose /Resources is a stream, a dictionary to PDFium alone', async () => {
    expect(await verdict(cellWith('/W Do', (doc) => streamOf(doc, '', { XObject: { W: formOf(doc, '') } })))).toBe(NONE);
  });

  it('counts what a form without /Resources runs, which pdf.js runs against the cell\'s merged resources', async () => {
    const bare = (doc: PDFDocument) => formOf(doc, '/GS0 gs', { Resources: undefined });
    expect(await verdict(cellWith('/F Do', (doc) => ({ XObject: { F: bare(doc) } })))).toBe(lacks('ExtGState'));
    expect(await verdict(cellWith('/F Do', (doc) => ({ XObject: { F: bare(doc) }, ExtGState: { GS0: { Type: 'ExtGState', ca: 0 } } })))).toBe('ok');
    // A form with /Resources of its own runs against those alone, in both.
    const own = (doc: PDFDocument) => formOf(doc, '/GS0 gs', { Resources: { ExtGState: { GS0: { Type: 'ExtGState', ca: 0 } } } });
    expect(await verdict(cellWith('/F Do', (doc) => ({ XObject: { F: own(doc) } })))).toBe('ok');
  });

  it('counts what the glyphs of a Type3 font without /Resources run', async () => {
    const font = (doc: PDFDocument, resources: unknown) => type3Font(doc, '0 0 d0 /GS0 gs', { Resources: resources });
    expect(await verdict(cellWith('BT /F3 1 Tf (a) Tj ET', (doc) => ({ Font: { F3: font(doc, undefined) } })))).toBe(lacks('ExtGState'));
    expect(await verdict(cellWith('BT /F3 1 Tf (a) Tj ET', (doc) => ({ Font: { F3: font(doc, {}) } })))).toBe('ok');
  });

  it('refuses a cell it cannot read as pdf.js does', async () => {
    const unread = 'A tiling pattern\'s cell cannot be read as pdf.js reads it';
    expect(await verdict(cellWith('/W Do 1 zz g', (doc) => ({ XObject: { W: formOf(doc, '') } })))).toBe(unread);
    const undecodable: Build = (doc) => ({
      Pattern: { P1: streamOf(doc, 'not flate', { PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 1, 1], XStep: 1, YStep: 1, Filter: 'FlateDecode' }) },
    });
    expect(await verdict(undecodable)).toBe(unread);
  });

  it('holds an uncoloured pattern and a pattern in a form\'s resources to the same', async () => {
    const uncoloured: Build = (doc) => ({
      Properties: { MC0: { Type: 'OCG', Name: 'Layer' } },
      Pattern: { P1: tilingOf(doc, '/OC /MC0 BDC EMC', { PaintType: 2 }) },
    });
    expect(await verdict(uncoloured)).toBe(lacks('Properties'));
    const nested: Build = (doc) => ({
      XObject: { F1: formOf(doc, '', { Resources: { ExtGState: { GS0: { Type: 'ExtGState' } }, Pattern: { P1: tilingOf(doc, '/GS0 gs') } } }) },
    });
    expect(await verdict(nested)).toBe(lacks('ExtGState'));
  });
});
