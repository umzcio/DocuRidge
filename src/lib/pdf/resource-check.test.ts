import { describe, expect, it } from 'vitest';
import { deflateSync, inflateSync } from 'node:zlib';
import { PDFBool, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNull, PDFNumber, PDFStream, PDFString, type PDFRef } from 'pdf-lib';
import {
  ARRAY_COMPONENTS, DEVICE_COMPONENTS, ImageDecodeBudgetError, ResourceDrawError, assertImagesDecodeAlike, assertOptionalContentAlike, assertResourcesDrawAlike, stripXObjectOptionalContent,
} from './resource-check';
import { PdfDecodeLimitError } from './decode-limits';
import { INLINE_ARRAY_COMPONENTS, INLINE_DEVICE_COMPONENTS } from './content-lexer';
import { SourcePolicyError } from './source-policy';
import { JPEG_GRAY } from './__fixtures__/codec-data';
import { iccBased, rgbProfile } from './__fixtures__/colour-pdf';

type Build = (doc: PDFDocument) => Record<string, unknown>;

/** A document whose one page has the resources `build` returns. */
async function withResources(build: Build): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  page.node.set(PDFName.of('Resources'), doc.context.obj(build(doc) as never));
  return doc;
}

const stream = (doc: PDFDocument, dict: Record<string, unknown>, content = '') =>
  doc.context.register(doc.context.stream(content, dict as never));
const form = (doc: PDFDocument, extra: Record<string, unknown> = {}) =>
  stream(doc, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 10, 10], ...extra });
const image = (doc: PDFDocument, extra: Record<string, unknown> = {}) =>
  stream(doc, { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, ImageMask: true, ...extra }, '\x00');
const group = (doc: PDFDocument, extra: Record<string, unknown> = {}) =>
  doc.context.register(doc.context.obj({ Type: 'OCG', Name: PDFString.of('Layer'), ...extra } as never));
const tiling = (doc: PDFDocument, paintType: unknown, cell = '', extra: Record<string, unknown> = {}) => stream(doc, {
  Type: 'Pattern', PatternType: 1, PaintType: paintType, TilingType: 1, BBox: [0, 0, 10, 10], XStep: 10, YStep: 10, Resources: {}, ...extra,
}, cell);

/** An ExtGState GS0 whose /SMask is `mask(doc)`, with /G a form with a transparency group unless `mask` says otherwise. */
const softMask = (mask: (doc: PDFDocument) => unknown): Build => (doc) => ({ ExtGState: { GS0: { Type: 'ExtGState', SMask: mask(doc) } } });
const maskGroup = (doc: PDFDocument, groupExtra: Record<string, unknown> = {}) =>
  form(doc, { Group: { S: 'Transparency', ...groupExtra } });

const refusal = async (build: Build) => {
  try {
    assertResourcesDrawAlike(await withResources(build));
  } catch (err) {
    if (err instanceof ResourceDrawError) return 'draw';
    if (err instanceof SourcePolicyError) return err.reason;
    throw err;
  }
  return 'ok';
};

describe('assertResourcesDrawAlike: tiling patterns', () => {
  it.each([
    ['/PaintType 1', 1, 'ok'],
    ['/PaintType 2 (uncoloured)', 2, 'ok'],
    ['/PaintType 3', 3, 'draw'],
    ['no /PaintType', undefined, 'draw'],
    ['/PaintType as a name', PDFName.of('Coloured'), 'draw'],
  ])('%s', async (_name, paintType, expected) => {
    expect(await refusal((doc) => ({ Pattern: { P1: tiling(doc, paintType) } }))).toBe(expected);
  });

  it('finds a pattern in a form\'s own resources', async () => {
    expect(await refusal((doc) => ({ XObject: { F1: form(doc, { Resources: { Pattern: { P1: tiling(doc, 2, '1 g') } } }) } }))).toBe('draw');
  });

  // An uncoloured cell is a stencil: PDFium paints it in the pattern's
  // colour, pdf.js runs its colour operators. So it may run none.
  it.each([
    ['a TikZ-style hatching cell', '0.4 w 0 0 m 10 10 l S', 'ok'],
    ['a cell that fills and clips', 'q 0 0 5 5 re W n 0 0 10 10 re f Q', 'ok'],
    ['`g` in a comment, a string and a name', '% 1 g\n/g << /g (1 g) >> BDC EMC 0 0 10 10 re f', 'ok'],
    ['`1 g`', '1 g 0 0 10 10 re f', 'draw'],
    ['`0g`, run into its operand', '0g 0 0 10 10 re f', 'draw'],
    ['`1 0 0 rg`', '1 0 0 rg 0 0 10 10 re f', 'draw'],
    ['`1 0 0 RG`', '1 0 0 RG 0 0 10 10 re S', 'draw'],
    ['`0 0 0 1 k`', '0 0 0 1 k 0 0 10 10 re f', 'draw'],
    ['`0 0 0 1 K`', '0 0 0 1 K', 'draw'],
    ['`1 G`', '1 G', 'draw'],
    ['`/DeviceGray cs 1 sc`', '/DeviceGray cs 1 sc', 'draw'],
    ['`/DeviceGray CS 1 SC`', '/DeviceGray CS 1 SC', 'draw'],
    ['`1 scn`', '1 scn', 'draw'],
    ['`1 SCN`', '1 SCN', 'draw'],
    ['`/X Do`', '/X Do', 'draw'],
    ['`/Sh sh`', '/Sh sh', 'draw'],
    ['`/GS0 gs`', '/GS0 gs', 'draw'],
    ['an inline image', 'q BI /W 1 /H 1 /CS /G /BPC 8 ID \xff EI Q', 'draw'],
    ['text shown with `Tj`', 'BT /F1 10 Tf (a) Tj ET', 'draw'],
    ['text shown with `TJ`', 'BT /F1 10 Tf [(a)] TJ ET', 'draw'],
    ['text shown with `\'`', "BT /F1 10 Tf (a) ' ET", 'draw'],
    ['text shown with `"`', 'BT /F1 10 Tf 0 0 (a) " ET', 'draw'],
  ])('a /PaintType 2 cell with %s', async (_name, cell, expected) => {
    expect(await refusal((doc) => ({ Pattern: { P1: tiling(doc, 2, cell) } }))).toBe(expected);
  });

  it('refuses a /PaintType 2 cell it cannot decode as pdf.js does', async () => {
    expect(await refusal((doc) => ({ Pattern: { P1: tiling(doc, 2, '0 0 10 10 re f', { Filter: 'NoSuchDecode' }) } }))).toBe('draw');
    expect(await refusal((doc) => ({ Pattern: { P1: tiling(doc, 2, '0 0 10 10 re f', { DecodeParms: { Predictor: 12 }, Filter: 'FlateDecode' }) } }))).toBe('draw');
  });

  // PDFium reads /Extend's values without following a reference (false),
  // pdf.js follows them; a number is true to pdf.js only.
  it.each<[string, (doc: PDFDocument) => unknown, string]>([
    ['no /Extend', () => undefined, 'ok'],
    ['/Extend [true false]', () => [true, false], 'ok'],
    ['/Extend [ref ref], references to true', (doc) => [doc.context.register(PDFBool.True), doc.context.register(PDFBool.True)], 'draw'],
    ['/Extend [1 1]', () => [1, 1], 'draw'],
    ['/Extend [true]', () => [true], 'draw'],
    ['/Extend true', () => true, 'draw'],
  ])('a shading with %s', async (_name, extend, expected) => {
    expect(await refusal((doc) => {
      const value = extend(doc);
      return {
        Shading: {
          Sh0: { ShadingType: 2, ColorSpace: 'DeviceGray', Coords: [0, 0, 1, 0], Function: { FunctionType: 2, Domain: [0, 1], C0: [0], C1: [1], N: 1 }, ...(value === undefined ? {} : { Extend: value }) },
        },
      };
    })).toBe(expected);
  });

  it.each<[string, (doc: PDFDocument) => Record<string, unknown>, string]>([
    ['/I true /K false', () => ({ I: true, K: false }), 'ok'],
    ['/I a reference to true', (doc) => ({ I: doc.context.register(PDFBool.True) }), 'draw'],
    ['/K a reference to true', (doc) => ({ K: doc.context.register(PDFBool.True) }), 'draw'],
    ['/I 1', () => ({ I: 1 }), 'draw'],
  ])('a transparency group with %s', async (_name, flags, expected) => {
    expect(await refusal((doc) => ({ XObject: { F1: form(doc, { Group: { S: 'Transparency', ...flags(doc) } }) } }))).toBe(expected);
  });

  it('leaves a shading pattern alone, whose shading the colour rules hold', async () => {
    const shading = { ShadingType: 2, ColorSpace: 'DeviceGray', Coords: [0, 0, 1, 0], Function: { FunctionType: 2, Domain: [0, 1], C0: [0], C1: [1], N: 1 } };
    expect(await refusal(() => ({ Pattern: { P1: { PatternType: 2, Shading: shading } } }))).toBe('ok');
    // A shading of no kind: pdf.js paints its placeholder, PDFium nothing (colour-check.ts).
    expect(await refusal(() => ({ Pattern: { P1: { PatternType: 2, Shading: {} } } }))).toBe('draw');
  });
});

describe('assertResourcesDrawAlike: XObjects', () => {
  it.each<[string, (doc: PDFDocument) => PDFRef, string]>([
    ['a form', (doc) => form(doc), 'ok'],
    ['an image', (doc) => image(doc), 'ok'],
    ['a form with a transparency group', (doc) => form(doc, { Group: { S: 'Transparency' } }), 'ok'],
    ['a form with a group that is not a transparency group', (doc) => form(doc, { Group: { S: 'Other' } }), 'ok'],
    ['/Subtype (Form), a string', (doc) => form(doc, { Subtype: PDFString.of('Form') }), 'draw'],
    ['no /Subtype', (doc) => stream(doc, { BBox: [0, 0, 1, 1] }), 'draw'],
    ['/Subtype /PS', (doc) => form(doc, { Subtype: 'PS' }), 'draw'],
    ['/Group 1', (doc) => form(doc, { Group: 1 }), 'draw'],
    ['/Group true', (doc) => form(doc, { Group: PDFBool.True }), 'draw'],
    ['/Group /Transparency, a name', (doc) => form(doc, { Group: 'Transparency' }), 'draw'],
    ['/OC 5 on a form', (doc) => form(doc, { OC: 5 }), 'draw'],
    ['/OC /Missing on a form', (doc) => form(doc, { OC: 'Missing' }), 'draw'],
    ['/OC 5 on an image', (doc) => image(doc, { OC: 5 }), 'draw'],
    ['an /OC group on a form', (doc) => form(doc, { OC: group(doc) }), 'ok'],
  ])('%s', async (_name, xobject, expected) => {
    expect(await refusal((doc) => ({ XObject: { X1: xobject(doc) } }))).toBe(expected);
  });

  it('finds a form with a bad /Group inside another form', async () => {
    expect(await refusal((doc) => ({
      XObject: { F1: form(doc, { Resources: { XObject: { F2: form(doc, { Group: 1 }) } } }) },
    }))).toBe('draw');
  });

  it('finds a bad /Subtype in a Type3 font\'s resources', async () => {
    expect(await refusal((doc) => ({
      Font: { T3: { Type: 'Font', Subtype: 'Type3', CharProcs: {}, Resources: { XObject: { X: form(doc, { Subtype: PDFString.of('Form') }) } } } },
    }))).toBe('draw');
  });
});

describe('assertResourcesDrawAlike: soft masks', () => {
  it.each<[string, (doc: PDFDocument) => unknown, string]>([
    ['/None', () => PDFName.of('None'), 'ok'],
    ['/Luminosity with a transparency group', (doc) => ({ S: 'Luminosity', G: maskGroup(doc) }), 'ok'],
    ['/Alpha with a transparency group', (doc) => ({ Type: 'Mask', S: 'Alpha', G: maskGroup(doc) }), 'ok'],
    ['/BC in the group\'s /DeviceRGB', (doc) => ({ S: 'Luminosity', G: maskGroup(doc, { CS: 'DeviceRGB' }), BC: [1, 1, 1] }), 'ok'],
    ['/BC in /DeviceGray', (doc) => ({ S: 'Luminosity', G: maskGroup(doc, { CS: 'DeviceGray' }), BC: [0.5] }), 'ok'],
    ['/BC black with no /CS', (doc) => ({ S: 'Luminosity', G: maskGroup(doc), BC: [0, 0, 0] }), 'ok'],
    ['/TR /Identity', (doc) => ({ S: 'Luminosity', G: maskGroup(doc), TR: 'Identity' }), 'ok'],
    ['no /S', (doc) => ({ G: maskGroup(doc) }), 'draw'],
    ['/S /Other', (doc) => ({ S: 'Other', G: maskGroup(doc) }), 'draw'],
    ['/G with no /Group', (doc) => ({ S: 'Luminosity', G: form(doc) }), 'draw'],
    ['/G with a group that is not /Transparency', (doc) => ({ S: 'Luminosity', G: form(doc, { Group: { S: 'Foo' } }) }), 'draw'],
    ['/G with no /Subtype /Form', (doc) => ({ S: 'Luminosity', G: stream(doc, { BBox: [0, 0, 1, 1], Group: { S: 'Transparency' } }) }), 'draw'],
    ['/G that is not a stream', () => ({ S: 'Luminosity', G: { Group: { S: 'Transparency' } } }), 'draw'],
    ['a group /CS that is an ICC profile', (doc) => ({ S: 'Luminosity', G: maskGroup(doc, { CS: ['ICCBased', stream(doc, { N: 3 })] }) }), 'draw'],
    ['a group /CS that is unknown', (doc) => ({ S: 'Luminosity', G: maskGroup(doc, { CS: 'Bogus' }) }), 'draw'],
    ['/TR a function', (doc) => ({ S: 'Luminosity', G: maskGroup(doc), TR: { FunctionType: 2, Domain: [0, 1], N: 1 } }), 'draw'],
    ['/BC not black, with no /CS', (doc) => ({ S: 'Luminosity', G: maskGroup(doc), BC: [1, 1, 1] }), 'draw'],
    ['/BC of the wrong length for /CS', (doc) => ({ S: 'Luminosity', G: maskGroup(doc, { CS: 'DeviceRGB' }), BC: [1] }), 'draw'],
    ['/BC not numbers', (doc) => ({ S: 'Luminosity', G: maskGroup(doc, { CS: 'DeviceGray' }), BC: ['One'] }), 'draw'],
    ['/BC not an array', (doc) => ({ S: 'Luminosity', G: maskGroup(doc, { CS: 'DeviceGray' }), BC: 1 }), 'draw'],
    ['a name other than /None', () => PDFName.of('Other'), 'draw'],
    ['a stream', (doc) => form(doc), 'draw'],
  ])('%s', async (_name, mask, expected) => {
    expect(await refusal(softMask(mask))).toBe(expected);
  });

  // pdf.js runs a /G that has no /Resources against those of the content
  // that set the mask; PDFium against the page's own, which in a canonical
  // copy list only the form that holds the page's content.
  describe('a /G with no /Resources of its own', () => {
    const group = (doc: PDFDocument, content: string, extra: Record<string, unknown> = {}) =>
      stream(doc, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 10, 10], Group: { S: 'Transparency' }, ...extra }, content);
    it.each<[string, string, string]>([
      ['paths in a device colour', '1 g 0 0 10 10 re f', 'ok'],
      ['nothing', '', 'ok'],
      ['a form', '/W Do', 'draw'],
      ['an image', 'q 10 0 0 10 0 0 cm /Im0 Do Q', 'draw'],
      ['a shading', '/Sh sh', 'draw'],
      ['an ExtGState', '/GS1 gs 1 g 0 0 10 10 re f', 'draw'],
      ['a colour space', '/CS0 cs 1 sc 0 0 10 10 re f', 'draw'],
      ['a pattern', '/Pattern cs /P0 scn 0 0 10 10 re f', 'draw'],
      ['a font', 'BT /F1 12 Tf (a) Tj ET', 'draw'],
      ['text in the font set before it', 'BT (a) Tj ET', 'draw'],
      ['an inline image in a named colour space', 'BI /W 1 /H 1 /BPC 8 /CS /CS0 ID x EI', 'draw'],
      ['an operand of the wrong kind, where pdf.js stops reading', '(1) g /W Do', 'draw'],
    ])('that runs %s', async (_name, content, expected) => {
      expect(await refusal(softMask((doc) => ({ S: 'Luminosity', G: group(doc, content) })))).toBe(expected);
    });

    it('accepts the same names when the /G has a /Resources dictionary, where both look and nowhere else', async () => {
      expect(await refusal(softMask((doc) => ({ S: 'Luminosity', G: group(doc, '/W Do', { Resources: {} }) })))).toBe('ok');
      expect(await refusal(softMask((doc) => ({ S: 'Luminosity', G: group(doc, '/W Do', { Resources: { XObject: { W: form(doc) } } }) })))).toBe('ok');
    });

    it('refuses a /Resources that is no dictionary, which pdf.js takes for one', async () => {
      expect(await refusal(softMask((doc) => ({ S: 'Luminosity', G: group(doc, '1 g 0 0 10 10 re f', { Resources: 'x' }) })))).toBe('draw');
    });
  });

  it('finds a soft mask in a soft mask\'s /G resources', async () => {
    expect(await refusal(softMask((doc) => ({
      S: 'Alpha',
      G: form(doc, {
        Group: { S: 'Transparency' },
        Resources: { ExtGState: { GS1: { SMask: { S: 'Alpha', G: form(doc) } } } },
      }),
    })))).toBe('draw');
  });

  it('finds a soft mask in a tiling pattern\'s resources', async () => {
    expect(await refusal((doc) => ({
      Pattern: {
        P1: stream(doc, {
          PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 1, 1], XStep: 1, YStep: 1,
          Resources: { ExtGState: { GS1: { SMask: { G: maskGroup(doc) } } } },
        }),
      },
    }))).toBe('draw');
  });

  it('finds an ExtGState with no /Type through the /ExtGState dictionary that lists it', async () => {
    expect(await refusal((doc) => ({ ExtGState: { GS0: doc.context.register(doc.context.obj({ SMask: 5 } as never)) } }))).toBe('draw');
  });

  it('leaves an image\'s /SMask stream alone', async () => {
    expect(await refusal((doc) => ({ XObject: { Im: image(doc, { ImageMask: false, ColorSpace: 'DeviceGray', BitsPerComponent: 8, SMask: image(doc) }) } }))).toBe('ok');
  });
});

describe('assertResourcesDrawAlike: an ExtGState\'s dash pattern', () => {
  const dashed = (dash: (doc: PDFDocument) => unknown): Build => (doc) => ({ ExtGState: { GS0: { Type: 'ExtGState', D: dash(doc) } } });
  const ref = (doc: PDFDocument, value: unknown) => doc.context.register(doc.context.obj(value as never));

  // The canvas ignores a dash list with an entry that is no number, or a
  // negative one, so pdf.js strokes a solid line; PDFium reads the entry as 0.
  it.each<[string, (doc: PDFDocument) => unknown, string]>([
    ['an array and a phase', () => [[3, 2], 0], 'ok'],
    ['an empty array, a solid line', () => [[], 0], 'ok'],
    ['an odd number of lengths', () => [[2, 1, 4], 3], 'ok'],
    ['the pair by reference', (doc) => ref(doc, [[3, 2], 0]), 'ok'],
    ['a name among the lengths', () => [['x', 5000], 0], 'draw'],
    ['a string among the lengths', () => [[PDFString.of('a'), 5000], 0], 'draw'],
    ['an array among the lengths', () => [[[0], 5000], 0], 'draw'],
    ['a boolean among the lengths', () => [[5000, PDFBool.True], 0], 'draw'],
    ['a null among the lengths', () => [[3, PDFNull], 0], 'draw'],
    ['a negative length', () => [[-3, 2], 0], 'draw'],
    ['a length by reference, which the canvas is handed as it is', (doc) => [[ref(doc, 3), 2], 0], 'draw'],
    ['the lengths by reference', (doc) => [ref(doc, [3, 2]), 0], 'draw'],
    ['a phase that is no number', () => [[3, 2], 'x'], 'draw'],
    ['no phase', () => [[3, 2]], 'draw'],
    ['more than the two', () => [[3, 2], 0, 0], 'draw'],
    ['lengths alone, not in a pair', () => [3, 2], 'draw'],
    ['a name', () => 'x', 'draw'],
  ])('%s', async (_name, dash, expected) => {
    expect(await refusal(dashed(dash))).toBe(expected);
  });

  it('finds one in an ExtGState listed nowhere', async () => {
    expect(await refusal((doc) => ({ Properties: { X: ref(doc, { Type: 'ExtGState', D: [['x', 5000], 0] }) } }))).toBe('draw');
  });
});

describe('assertResourcesDrawAlike: an ExtGState\'s opacity, blend mode and line values', () => {
  const state = (entries: (doc: PDFDocument) => Record<string, unknown>): Build => (doc) => ({ ExtGState: { GS0: { Type: 'ExtGState', ...entries(doc) } } });
  const ref = (doc: PDFDocument, value: unknown) => doc.context.register(doc.context.obj(value as never));

  // pdf.js hands /ca and /CA to the canvas as written, and a canvas
  // ignores an alpha outside 0 to 1 or one that is no number, keeping the
  // alpha it had; PDFium clamps a number into 0 to 1 and reads anything
  // else as 0. A white cover under `/ca -1` hides a clause from the signer
  // alone; text under `/ca 0` then `/ca 2` shows in Chrome alone.
  it.each<[string, (doc: PDFDocument) => Record<string, unknown>, string]>([
    ['/ca 0.5 and /CA 1', () => ({ ca: 0.5, CA: 1 }), 'ok'],
    ['/ca 0', () => ({ ca: 0 }), 'ok'],
    ['/ca by reference', (doc) => ({ ca: ref(doc, 0.5) }), 'ok'],
    ['/ca -1', () => ({ ca: -1 }), 'draw'],
    ['/ca 2', () => ({ ca: 2 }), 'draw'],
    ['/ca 1.004', () => ({ ca: 1.004 }), 'draw'],
    ['/ca as a name', () => ({ ca: 'x' }), 'draw'],
    ['/ca as a string', () => ({ ca: PDFString.of('1') }), 'draw'],
    ['/ca as a boolean', () => ({ ca: PDFBool.True }), 'draw'],
    ['/ca null', () => ({ ca: PDFNull }), 'draw'],
    ['/CA -1', () => ({ CA: -1 }), 'draw'],
    ['/CA 7', () => ({ CA: 7 }), 'draw'],
    ['/CA as an array', () => ({ CA: [1] }), 'draw'],
  ])('%s', async (_name, entries, expected) => {
    expect(await refusal(state(entries))).toBe(expected);
  });

  // pdf.js takes a /BM name, or the first name it knows of an array,
  // skipping a reference, a number or an array there, and reads a string as
  // /Normal; PDFium takes an array's first entry whatever it is, following
  // a reference, and reads a string's text. `[/Foo /Multiply]` multiplies
  // for the signer alone, `(Multiply)` and `[7 0 R]` in Chrome alone.
  it.each<[string, (doc: PDFDocument) => Record<string, unknown>, string]>([
    ['/Multiply', () => ({ BM: 'Multiply' }), 'ok'],
    ['/Normal', () => ({ BM: 'Normal' }), 'ok'],
    ['a name neither knows, /Normal to both', () => ({ BM: 'Foo' }), 'ok'],
    ['a name by reference', (doc) => ({ BM: ref(doc, PDFName.of('Multiply')) }), 'ok'],
    ['[/Multiply]', () => ({ BM: ['Multiply'] }), 'ok'],
    ['[/Normal /Multiply]', () => ({ BM: ['Normal', 'Multiply'] }), 'ok'],
    ['[/Multiply /Foo]', () => ({ BM: ['Multiply', 'Foo'] }), 'ok'],
    ['an array by reference', (doc) => ({ BM: ref(doc, ['Multiply']) }), 'ok'],
    ['an array whose first name neither knows', () => ({ BM: ['Foo', 'Multiply'] }), 'draw'],
    ['an array holding a reference', (doc) => ({ BM: [ref(doc, PDFName.of('Multiply'))] }), 'draw'],
    ['an array whose first entry is a number', () => ({ BM: [1, 'Multiply'] }), 'draw'],
    ['an array holding an array', () => ({ BM: [['Multiply']] }), 'draw'],
    ['an array holding a string', () => ({ BM: [PDFString.of('Multiply')] }), 'draw'],
    ['an empty array', () => ({ BM: [] }), 'draw'],
    ['a string', () => ({ BM: PDFString.of('Multiply') }), 'draw'],
    ['a number', () => ({ BM: 1 }), 'draw'],
    ['a null', () => ({ BM: PDFNull }), 'draw'],
  ])('/BM %s', async (_name, entries, expected) => {
    expect(await refusal(state(entries))).toBe(expected);
  });

  // The canvas keeps the line cap, join, width or miter limit it had when
  // it is handed one it does not know (a cap of 1.7, 5 or /x, a width that
  // is no number, a miter limit of 0); PDFium takes the integer part of a
  // cap or join, a butt cap past 2, 0 for what is no number, and a miter
  // limit of 0 or less as it finds it.
  it.each<[string, (doc: PDFDocument) => Record<string, unknown>, string]>([
    ['/LC 0, 1 and 2', () => ({ LC: 1 }), 'ok'],
    ['/LJ 2', () => ({ LJ: 2 }), 'ok'],
    ['/LW 0', () => ({ LW: 0 }), 'ok'],
    ['/LW 2.5', () => ({ LW: 2.5 }), 'ok'],
    ['/LW by reference', (doc) => ({ LW: ref(doc, 3) }), 'ok'],
    ['/ML 10', () => ({ ML: 10 }), 'ok'],
    ['/ML 0.5', () => ({ ML: 0.5 }), 'ok'],
    ['/LC 1.7', () => ({ LC: 1.7 }), 'draw'],
    ['/LC 5', () => ({ LC: 5 }), 'draw'],
    ['/LC -1', () => ({ LC: -1 }), 'draw'],
    ['/LC as a name', () => ({ LC: 'x' }), 'draw'],
    ['/LJ 1.7', () => ({ LJ: 1.7 }), 'draw'],
    ['/LJ 5', () => ({ LJ: 5 }), 'draw'],
    ['/LJ as a name', () => ({ LJ: 'x' }), 'draw'],
    ['/LW as a name', () => ({ LW: 'x' }), 'draw'],
    ['/LW as a string', () => ({ LW: PDFString.of('x') }), 'draw'],
    ['/LW as a boolean', () => ({ LW: PDFBool.True }), 'draw'],
    ['/LW as an array', () => ({ LW: [5] }), 'draw'],
    ['/LW null', () => ({ LW: PDFNull }), 'draw'],
    ['/ML 0', () => ({ ML: 0 }), 'draw'],
    ['/ML -1', () => ({ ML: -1 }), 'draw'],
    ['/ML as a name', () => ({ ML: 'x' }), 'draw'],
  ])('%s', async (_name, entries, expected) => {
    expect(await refusal(state(entries))).toBe(expected);
  });

  it('finds them in an ExtGState listed nowhere', async () => {
    expect(await refusal((doc) => ({ Properties: { X: ref(doc, { Type: 'ExtGState', ca: -1 }) } }))).toBe('draw');
    expect(await refusal((doc) => ({ Properties: { X: ref(doc, { Type: 'ExtGState', BM: PDFString.of('Multiply') }) } }))).toBe('draw');
  });
});

describe('assertResourcesDrawAlike: whole numbers past what PDFium reads', () => {
  // pdf-lib writes a whole number without a point, and PDFium reads such a
  // token as a 32-bit integer, 0 when it does not fit; pdf.js reads its value.
  it.each<[string, Build]>([
    ['a form\'s /Matrix that moves it by 2^32', (doc) => ({ XObject: { F1: form(doc, { Matrix: [1, 0, 0, 1, 4294967296, 0] }) } })],
    ['a form\'s /BBox of 2^32', (doc) => ({ XObject: { F1: form(doc, { BBox: [0, 0, 4294967296, 4294967296] }) } })],
    ['a tiling pattern stepped by 2^32', (doc) => ({ Pattern: { P1: tiling(doc, 1, '', { XStep: 4294967296, YStep: 4294967296 }) } })],
    ['a font\'s /Widths', (doc) => ({ Font: { F1: doc.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', FirstChar: 65, LastChar: 65, Widths: [4294967296] }) } })],
    ['a number below -2^31', (doc) => ({ XObject: { F1: form(doc, { Matrix: [1, 0, 0, 1, -2147483649, 0] }) } })],
    ['a number that is an object of its own', (doc) => ({ Pattern: { P1: tiling(doc, 1, '', { XStep: doc.context.register(PDFNumber.of(4294967296)) }) } })],
    ['a number nested in arrays', (doc) => ({ XObject: { F1: form(doc, { Unknown: [[[99999999999]]] }) } })],
  ])('refuses %s', async (_name, build) => {
    expect(await refusal(build)).toBe('draw');
  });

  // WeasyPrint writes a radial gradient of no height with its centre 2.5e15
  // units away, and paints it through a matrix of no area. The /Coords of
  // an axial or radial shading are left to the content rule that holds
  // `sh` to such a matrix (page-content.ts, `assertShadingCoordsInReach`);
  // a shading a pattern paints with has no such matrix, and is held here.
  const farRadial = { ShadingType: 3, ColorSpace: 'DeviceRGB', Coords: [150, 2500000000000000, 0, 150, 2500000000000000, 10000000], Function: { FunctionType: 2, Domain: [0, 1], C0: [1, 1, 1], C1: [0, 0, 0], N: 1 } };
  it.each<[string, Build, string]>([
    ['a radial shading\'s /Coords, listed for `sh`', () => ({ Shading: { s0: farRadial } }), 'ok'],
    ['an axial shading\'s /Coords, listed for `sh`', () => ({ Shading: { s0: { ...farRadial, ShadingType: 2, Coords: [0, 4294967296, 4294967296, 0] } } }), 'ok'],
    ['the /Coords of a shading a pattern paints with', () => ({ Pattern: { P1: { PatternType: 2, Shading: farRadial } } }), 'draw'],
    ['the /Coords of a shading a pattern paints with, listed for `sh` too', (doc) => {
      const shading = doc.context.register(doc.context.obj(farRadial as never));
      return { Shading: { s0: shading }, Pattern: { P1: { PatternType: 2, Shading: shading } } };
    }, 'draw'],
    ['/Coords by reference, an array anything else could share', (doc) => ({ Shading: { s0: { ...farRadial, Coords: doc.context.register(doc.context.obj(farRadial.Coords)) } } }), 'draw'],
    ['another number of such a shading', () => ({ Shading: { s0: { ...farRadial, Domain: [0, 4294967296] } } }), 'draw'],
    ['a number of its function', () => ({ Shading: { s0: { ...farRadial, Function: { ...farRadial.Function, N: 4294967296 } } } }), 'draw'],
  ])('%s', async (_name, build, expected) => {
    expect(await refusal(build)).toBe(expected);
  });

  it.each<[string, Build]>([
    ['the largest and the smallest it reads', (doc) => ({ XObject: { F1: form(doc, { Unknown: [4294967295, -2147483648] }) } })],
    ['a number with a fraction past them, which it reads as a float', (doc) => ({ XObject: { F1: form(doc, { Unknown: [4294967296.5, -99999999999.5] }) } })],
  ])('takes %s', async (_name, build) => {
    expect(await refusal(build)).toBe('ok');
  });
});

describe('assertOptionalContentAlike: every group ON, as in a file without /OCProperties', () => {
  /** A page whose /Properties holds `marker(doc, g)` as /m, for a group g with `groupExtra`. */
  const marked = (marker: (doc: PDFDocument, g: PDFRef) => unknown, groupExtra: Record<string, unknown> = {}): Build =>
    (doc) => ({ Properties: { m: marker(doc, group(doc, groupExtra)) } });
  const check = async (build: Build) => {
    try {
      assertOptionalContentAlike(await withResources(build));
    } catch (err) {
      if (err instanceof SourcePolicyError) return err.reason;
      if (err instanceof ResourceDrawError) return 'draw';
      throw err;
    }
    return 'ok';
  };

  it.each<[string, Build, string]>([
    ['a group', marked((_doc, g) => g), 'ok'],
    ['a group whose /ViewState is /OFF', marked((_doc, g) => g, { Usage: { View: { ViewState: 'OFF' } } }), 'hidden_layers'],
    ['a group whose /PrintState is /OFF', marked((_doc, g) => g, { Usage: { Print: { PrintState: 'OFF' } } }), 'hidden_layers'],
    ['a group whose /ViewState is /ON', marked((_doc, g) => g, { Usage: { View: { ViewState: 'ON' } } }), 'ok'],
    ['an untyped dictionary whose /ViewState is /OFF', () => ({ Properties: { m: { Usage: { View: { ViewState: 'OFF' } } } } }), 'hidden_layers'],
    ['an OCMD over one group', marked((_doc, g) => ({ Type: 'OCMD', OCGs: g })), 'ok'],
    ['an OCMD /AnyOn', marked((_doc, g) => ({ Type: 'OCMD', OCGs: [g] })), 'ok'],
    ['an OCMD /AllOn', marked((_doc, g) => ({ Type: 'OCMD', OCGs: [g], P: 'AllOn' })), 'ok'],
    ['an OCMD /AllOff', marked((_doc, g) => ({ Type: 'OCMD', OCGs: [g], P: 'AllOff' })), 'hidden_layers'],
    ['an OCMD /AnyOff', marked((_doc, g) => ({ Type: 'OCMD', OCGs: [g], P: 'AnyOff' })), 'hidden_layers'],
    ['an OCMD with an unknown /P', marked((_doc, g) => ({ Type: 'OCMD', OCGs: [g], P: 'Sometimes' })), 'hidden_layers'],
    ['an OCMD /AllOff over no groups', () => ({ Properties: { m: { Type: 'OCMD', OCGs: [], P: 'AllOff' } } }), 'ok'],
    ['an untyped /AllOff OCMD', marked((_doc, g) => ({ OCGs: [g], P: 'AllOff' })), 'hidden_layers'],
    ['/VE [/And g]', marked((_doc, g) => ({ Type: 'OCMD', VE: [PDFName.of('And'), g] })), 'ok'],
    ['/VE [/Not [/Not g]]', marked((_doc, g) => ({ Type: 'OCMD', VE: [PDFName.of('Not'), [PDFName.of('Not'), g]] })), 'ok'],
    ['/VE [/Not g]', marked((_doc, g) => ({ Type: 'OCMD', VE: [PDFName.of('Not'), g] })), 'hidden_layers'],
    ['/VE [/Or [/Not g]]', marked((_doc, g) => ({ Type: 'OCMD', VE: [PDFName.of('Or'), [PDFName.of('Not'), g]] })), 'hidden_layers'],
    ['/VE [/Xor g]', marked((_doc, g) => ({ Type: 'OCMD', VE: [PDFName.of('Xor'), g] })), 'hidden_layers'],
    ['/VE [/And 5]', marked(() => ({ Type: 'OCMD', VE: [PDFName.of('And'), 5] })), 'hidden_layers'],
    ['/VE that is not an array', marked((_doc, g) => ({ Type: 'OCMD', OCGs: [g], VE: 5 })), 'hidden_layers'],
    // PDFium reads a string where it expects a name, and a stream's
    // dictionary where it expects a dictionary.
    ['a /ViewState (OFF), a string', marked((_doc, g) => g, { Usage: { View: { ViewState: PDFString.of('OFF') } } }), 'hidden_layers'],
    ['a /PrintState <4F4646>, a hex string', marked((_doc, g) => g, { Usage: { Print: { PrintState: PDFHexString.of('4F4646') } } }), 'hidden_layers'],
    ['a /ViewState (ON), a string', marked((_doc, g) => g, { Usage: { View: { ViewState: PDFString.of('ON') } } }), 'ok'],
    ['a /Usage that is a stream', (doc) => ({ Properties: { m: group(doc, { Usage: stream(doc, { View: { ViewState: 'OFF' } }) }) } }), 'hidden_layers'],
    ['a /View that is a stream', (doc) => ({ Properties: { m: group(doc, { Usage: { View: stream(doc, { ViewState: 'OFF' }) } }) } }), 'hidden_layers'],
    ['a /Usage stream whose /ViewState is /ON', (doc) => ({ Properties: { m: group(doc, { Usage: stream(doc, { View: { ViewState: 'ON' } }) }) } }), 'ok'],
    ['/VE [/And <stream>], which PDFium reads as false', (doc) => ({
      Properties: { m: { Type: 'OCMD', VE: [PDFName.of('And'), stream(doc, { Type: 'OCG' })] } },
    }), 'hidden_layers'],
    ['/VE [(And) g], a string operator', marked((_doc, g) => ({ Type: 'OCMD', VE: [PDFString.of('And'), g] })), 'ok'],
    ['/VE [(Not) g], a string operator', marked((_doc, g) => ({ Type: 'OCMD', VE: [PDFString.of('Not'), g] })), 'hidden_layers'],
    ['/P (AllOff), a string', marked((_doc, g) => ({ Type: 'OCMD', OCGs: [g], P: PDFString.of('AllOff') })), 'hidden_layers'],
    ['/P (AllOn), a string', marked((_doc, g) => ({ Type: 'OCMD', OCGs: [g], P: PDFString.of('AllOn') })), 'ok'],
    ['/P 5', marked((_doc, g) => ({ Type: 'OCMD', OCGs: [g], P: 5 })), 'hidden_layers'],
    ['/Type (OCMD), a string, with /OCGs over a stream group and /P /AllOff', (doc) => ({
      Properties: { m: { Type: PDFString.of('OCMD'), OCGs: [stream(doc, { Type: 'OCG' })], P: 'AllOff' } },
    }), 'hidden_layers'],
    ['an XObject /OC group whose /ViewState is /OFF', (doc) => ({
      XObject: { F1: form(doc, { OC: group(doc, { Usage: { View: { ViewState: 'OFF' } } }) }) },
    }), 'hidden_layers'],
    ['an XObject /OC 5', (doc) => ({ XObject: { F1: form(doc, { OC: 5 }) } }), 'draw'],
  ])('%s', async (_name, build, expected) => {
    expect(await check(build)).toBe(expected);
  });

  it('evaluates a /VE that shares one sub-expression many times without blowing up', async () => {
    const result = await check((doc) => {
      const g = group(doc);
      let shared: unknown = doc.context.register(doc.context.obj([PDFName.of('And'), g] as never));
      for (let i = 0; i < 9; i++) shared = doc.context.register(doc.context.obj([PDFName.of('And'), shared, shared, shared, shared] as never));
      return { Properties: { m: { Type: 'OCMD', VE: shared } } };
    });
    expect(result).toBe('ok');
  });

  it('refuses a /VE nested past pdf.js\'s limit', async () => {
    const result = await check((doc) => {
      let ve: unknown = [PDFName.of('And'), group(doc)];
      for (let i = 0; i < 11; i++) ve = [PDFName.of('And'), ve];
      return { Properties: { m: { Type: 'OCMD', VE: ve } } };
    });
    expect(result).toBe('hidden_layers');
  });
});

describe('assertResourcesDrawAlike: image dictionaries', () => {
  const gray = (extra: Record<string, unknown>) => (doc: PDFDocument) =>
    stream(doc, { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, ColorSpace: 'DeviceGray', BitsPerComponent: 8, ...extra }, '\x00');
  it.each<[string, (doc: PDFDocument) => PDFRef, string]>([
    ['an image mask', (doc) => image(doc), 'ok'],
    ['an image mask with /Decode [1 0]', (doc) => image(doc, { Decode: [1, 0] }), 'ok'],
    ['an image mask with /Decode [0 1]', (doc) => image(doc, { Decode: [0, 1] }), 'ok'],
    ['an image mask with /Decode [0.5 0]', (doc) => image(doc, { Decode: [PDFNumber.of(0.5), 0] }), 'draw'],
    ['an image mask with /Decode [1 1]', (doc) => image(doc, { Decode: [1, 1] }), 'draw'],
    ['an image mask with /Decode [1]', (doc) => image(doc, { Decode: [1] }), 'draw'],
    ['an image mask with /ImageMask 1', (doc) => image(doc, { ImageMask: 1 }), 'draw'],
    // PDFium reads /ImageMask without following a reference (false), pdf.js follows it.
    ['an image with /ImageMask a reference to true', (doc) => image(doc, { ImageMask: doc.context.register(PDFBool.True) }), 'draw'],
    ['an image whose /Mask stream has /ImageMask a reference to true', (doc) =>
      gray({ Mask: image(doc, { ImageMask: doc.context.register(PDFBool.True) }) })(doc), 'draw'],
    ...['IM', 'D', 'W', 'H', 'BPC', 'CS', 'F', 'DP', 'I', 'L'].map((key): [string, (doc: PDFDocument) => PDFRef, string] =>
      [`an image with the inline-image key /${key}`, (doc) => image(doc, { [key]: 1 }), 'draw']),
    ['a gray image with /Decode [1 0]', gray({ Decode: [1, 0] }), 'ok'],
    ['a gray image with /Decode [0.2 0.9]', gray({ Decode: [PDFNumber.of(0.2), PDFNumber.of(0.9)] }), 'ok'],
    ['a gray image with /Decode [1 0 0]', gray({ Decode: [1, 0, 0] }), 'draw'],
    ['a gray image with /Decode [1]', gray({ Decode: [1] }), 'draw'],
    ['a gray image with /Decode [/One 0]', gray({ Decode: ['One', 0] }), 'draw'],
    ['an RGB image with /Decode [1 0]', gray({ ColorSpace: 'DeviceRGB', Decode: [1, 0] }), 'draw'],
    ['an RGB image with /Decode [1 0 1 0 1 0]', gray({ ColorSpace: 'DeviceRGB', Decode: [1, 0, 1, 0, 1, 0] }), 'ok'],
    ['an ICC (N 3) image with six /Decode values', (doc) => gray({ ColorSpace: iccBased(doc, rgbProfile(), 3), Decode: [0, 1, 0, 1, 0, 1] })(doc), 'ok'],
    ['a 1-bit gray image with /Decode [0.6 0]', gray({ BitsPerComponent: 1, Decode: [PDFNumber.of(0.6), 0] }), 'draw'],
    ['a 1-bit gray image with /Decode [1 0]', gray({ BitsPerComponent: 1, Decode: [1, 0] }), 'ok'],
    ['an Indexed image with its default /Decode', gray({ ColorSpace: ['Indexed', 'DeviceGray', 0, PDFString.of('x')], Decode: [0, 255] }), 'ok'],
    ['an Indexed image with /Decode [255 0]', gray({ ColorSpace: ['Indexed', 'DeviceGray', 0, PDFString.of('x')], Decode: [255, 0] }), 'draw'],
    ['an image in a named colour space with a /Decode', gray({ ColorSpace: 'CS0', Decode: [1, 0] }), 'draw'],
    // pdf.js drops a non-mask image with no colour space (unless its first
    // filter is JPX, which carries one); PDFium paints it as a stencil.
    ['an image with no /ColorSpace', (doc) => stream(doc, { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, BitsPerComponent: 1 }, '\x00'), 'draw'],
    ['an image with /ColorSpace null', (doc) => stream(doc, { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, BitsPerComponent: 1, ColorSpace: PDFNull }, '\x00'), 'draw'],
    ['a JBIG2 image with no /ColorSpace', (doc) => stream(doc, { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, BitsPerComponent: 1, Filter: 'JBIG2Decode' }, '\x00'), 'draw'],
    ['a JPX image with no /ColorSpace', (doc) => stream(doc, { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, Filter: 'JPXDecode' }, '\x00'), 'ok'],
    ['a JPX image in a chain with no /ColorSpace', (doc) => stream(doc, { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, Filter: ['JPXDecode'] }, '\x00'), 'ok'],
    // Both viewers drop an image whose /SMask has no colour space, but the
    // same stream drawn as an image would not draw alike: refused too.
    ['an image whose /SMask has no /ColorSpace', (doc) => gray({ SMask: stream(doc, { Subtype: 'Image', Width: 1, Height: 1, BitsPerComponent: 8 }, '\x00') })(doc), 'draw'],
    ['an image whose /SMask has no /Subtype and no /ColorSpace', (doc) => gray({ SMask: stream(doc, { Width: 1, Height: 1, BitsPerComponent: 8 }, '\x00') })(doc), 'draw'],
    // Colour-key masking (/Mask an array): two direct integers per
    // component, each range within 0 to 2^bpc - 1.
    ['a gray colour-key /Mask [10 255]', gray({ Mask: [10, 255] }), 'ok'],
    ['an RGB colour-key /Mask of six values', gray({ ColorSpace: 'DeviceRGB', Mask: [0, 10, 20, 30, 40, 50] }), 'ok'],
    ['a 1-bit colour-key /Mask [1 1]', gray({ BitsPerComponent: 1, Mask: [1, 1] }), 'ok'],
    ['/Mask []', gray({ Mask: [] }), 'draw'],
    ['/Mask [0.5 255]', gray({ Mask: [PDFNumber.of(0.5), 255] }), 'draw'],
    ['/Mask of four values on an RGB image', gray({ ColorSpace: 'DeviceRGB', Mask: [10, 255, 10, 255] }), 'draw'],
    ['/Mask [ref 255]', (doc) => gray({ Mask: [doc.context.register(PDFNumber.of(10)), 255] })(doc), 'draw'],
    ['/Mask [0 300] on an 8-bit image', gray({ Mask: [0, 300] }), 'draw'],
    ['/Mask [10 0], min above max', gray({ Mask: [10, 0] }), 'draw'],
    ['/Mask [-5 5]', gray({ Mask: [-5, 5] }), 'draw'],
    ['/Mask in a named colour space', gray({ ColorSpace: 'CS0', Mask: [0, 1] }), 'draw'],
    ['/Mask /None, a name', gray({ Mask: 'None' }), 'draw'],
    ['/Mask an image-mask stream', (doc) => gray({ Mask: image(doc) })(doc), 'ok'],
    // An image mask may carry neither: pdf.js and poppler ignore them and
    // draw the mark, PDFium and MuPDF apply them.
    ['an image mask with a /Mask image-mask stream', (doc) => image(doc, { Mask: image(doc) }), 'draw'],
    ['an image mask with a colour-key /Mask', (doc) => image(doc, { Mask: [0, 0] }), 'draw'],
    ['an image mask with an /SMask', (doc) => image(doc, { SMask: stream(doc, { Subtype: 'Image', Width: 1, Height: 1, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }, '\x00') }), 'draw'],
    ['an image mask with /SMask null', (doc) => image(doc, { SMask: PDFNull }), 'draw'],
    ['an image mask with /ImageMask false and an /SMask', (doc) => gray({ SMask: stream(doc, { Subtype: 'Image', Width: 1, Height: 1, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }, '\x00') })(doc), 'ok'],
    ['/Mask a stream that is not an image mask', (doc) => gray({ Mask: image(doc, { ImageMask: false }) })(doc), 'draw'],
    ['/Mask an image-mask stream with no /Subtype and /Decode [0.5 0]', (doc) =>
      gray({ Mask: stream(doc, { Width: 1, Height: 1, ImageMask: true, Decode: [PDFNumber.of(0.5), 0] }, '\x00') })(doc), 'draw'],
    ['/SMask a stream with no /Subtype and /Decode [1 0 0]', (doc) =>
      gray({ SMask: stream(doc, { Width: 1, Height: 1, ColorSpace: 'DeviceGray', BitsPerComponent: 8, Decode: [1, 0, 0] }, '\x00') })(doc), 'draw'],
    ['/SMask an image with /W', (doc) => gray({ SMask: stream(doc, { Subtype: 'Image', W: 1, Height: 1, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }, '\x00') })(doc), 'draw'],
    // /Width and /Height: whole numbers above 0, as PDFium sizes the image
    // by. pdf.js reads a fraction as it is, and then asks for no number of
    // bytes anyone can hold the data to.
    ['an image with /Height 20.5', gray({ Height: PDFNumber.of(20.5) }), 'draw'],
    ['an image with /Width 20.5', gray({ Width: PDFNumber.of(20.5) }), 'draw'],
    ['an image with /Width 0', gray({ Width: 0 }), 'draw'],
    ['an image with /Height -1', gray({ Height: -1 }), 'draw'],
    ['an image with no /Width', gray({ Width: undefined }), 'draw'],
    ['an image with no /Height', gray({ Height: undefined }), 'draw'],
    ['an image with /Width a name', gray({ Width: 'x' }), 'draw'],
    ['an image with /Height null', gray({ Height: PDFNull }), 'draw'],
    ['an image with /Width by reference', (doc) => gray({ Width: doc.context.register(PDFNumber.of(1)) })(doc), 'ok'],
    ['an image mask with /Height 1.5', (doc) => image(doc, { Height: PDFNumber.of(1.5) }), 'draw'],
    ['/SMask a stream with /Height 1.5', (doc) =>
      gray({ SMask: stream(doc, { Width: 1, Height: PDFNumber.of(1.5), ColorSpace: 'DeviceGray', BitsPerComponent: 8 }, '\x00') })(doc), 'draw'],
    ['/Mask an image-mask stream with /Width 1.5', (doc) => gray({ Mask: image(doc, { Width: PDFNumber.of(1.5) }) })(doc), 'draw'],
    // A side of 65536 or more: the browser's pdf.js draws nothing of the
    // image (it cannot scale one that large down), PDFium draws it up to 131071.
    ['an image 65535 high', gray({ Height: 65535 }), 'ok'],
    ['an image 65535 wide', gray({ Width: 65535 }), 'ok'],
    ['an image 65536 high', gray({ Height: 65536 }), 'draw'],
    ['an image 65536 wide', gray({ Width: 65536 }), 'draw'],
    ['an image 131072 high', gray({ Height: 131072 }), 'draw'],
    ['an image mask 65536 wide', (doc) => image(doc, { Width: 65536 }), 'draw'],
    ['/SMask a stream 65536 high', (doc) =>
      gray({ SMask: stream(doc, { Width: 1, Height: 65536, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }, '\x00') })(doc), 'draw'],
  ])('%s', async (_name, xobject, expected) => {
    expect(await refusal((doc) => ({ XObject: { X1: xobject(doc) } }))).toBe(expected);
  });
});

describe('assertImagesDecodeAlike', () => {
  const decodeRefusal = async (data: Uint8Array, dict: Record<string, unknown>) => {
    const doc = await withResources((d) => ({
      XObject: {
        Im: d.context.register(d.context.stream(data, {
          Type: 'XObject', Subtype: 'Image', Width: 20, Height: 20, ColorSpace: 'DeviceGray', BitsPerComponent: 8, ...dict,
        } as never)),
      },
    }));
    try {
      await assertImagesDecodeAlike(doc);
    } catch (err) {
      if (err instanceof ResourceDrawError) return 'draw';
      if (err instanceof PdfDecodeLimitError) return 'limit';
      throw err;
    }
    return 'ok';
  };
  const pixels = new Uint8Array(400).map((_, i) => (i * 37) & 0xff);
  const flate = deflateSync(pixels);
  /** 20 rows of 20 pixels, each tagged `tag` for the PNG predictor. */
  const png = (tag: number, rows = 20) => {
    const tagged = new Uint8Array(rows * 21);
    for (let y = 0; y < rows; y++) tagged.set([tag, ...pixels.subarray((y % 20) * 20, (y % 20) * 20 + 20)], y * 21);
    return deflateSync(tagged);
  };
  const PNG = { Filter: 'FlateDecode', DecodeParms: { Predictor: 15, Columns: 20 } };

  it.each<[string, Uint8Array, Record<string, unknown>, string]>([
    ['unfiltered data', pixels, {}, 'ok'],
    // Short data is padded black by pdf.js, and white by PDFium after some
    // filters and in some colour spaces; the browser build of pdf.js drops a
    // short unfiltered RGB image.
    ['unfiltered data that ends early', pixels.subarray(0, 100), {}, 'draw'],
    ['unfiltered data one byte short', pixels.subarray(0, 399), {}, 'draw'],
    ['unfiltered data with bytes to spare', Uint8Array.from([...pixels, 1, 2, 3]), {}, 'ok'],
    ['Flate data', flate, { Filter: 'FlateDecode' }, 'ok'],
    ['Flate data in an array of filters', flate, { Filter: ['FlateDecode'] }, 'ok'],
    ['Flate data that decodes short', deflateSync(pixels.subarray(0, 100)), { Filter: 'FlateDecode' }, 'draw'],
    ['Flate data with junk after its end, which pdf.js never reads', Uint8Array.from([...flate, 0xff, 0xff, 0xff]), { Filter: 'FlateDecode' }, 'ok'],
    ['Flate data cut off halfway', flate.subarray(0, flate.length >> 1), { Filter: 'FlateDecode' }, 'draw'],
    ['Flate data with a bad header', Uint8Array.from([0x78, 0x00, ...flate.subarray(2)]), { Filter: 'FlateDecode' }, 'draw'],
    ['ASCIIHex over Flate', new TextEncoder().encode(`${Buffer.from(flate).toString('hex')}>`), { Filter: ['ASCIIHexDecode', 'FlateDecode'] }, 'ok'],
    ['an abbreviated filter name', flate, { Filter: 'Fl' }, 'draw'],
    ['an unknown filter', flate, { Filter: 'NoSuchDecode' }, 'draw'],
    // What a JPEG decodes to is left to the image decoders; what it says of its size and colours is not (image-codec.ts).
    ['a DCT image', JPEG_GRAY, { Filter: 'DCTDecode', Width: 16, Height: 16 }, 'ok'],
    ['a DCT image under Flate', deflateSync(JPEG_GRAY), { Filter: ['FlateDecode', 'DCTDecode'], Width: 16, Height: 16 }, 'ok'],
    ['a DCT image of another size than its JPEG', JPEG_GRAY, { Filter: 'DCTDecode' }, 'draw'],
    ['a DCT image under Flate of another size than its JPEG', deflateSync(JPEG_GRAY), { Filter: ['FlateDecode', 'DCTDecode'] }, 'draw'],
    ['a DCT image whose data is no JPEG', Uint8Array.of(1, 2, 3), { Filter: 'DCTDecode' }, 'draw'],
    ['a PNG predictor', png(0), PNG, 'ok'],
    ['a PNG predictor with a row tagged 4', png(4), PNG, 'ok'],
    ['a PNG predictor with a row tagged 5', png(5), PNG, 'draw'],
    ['a PNG predictor with a bad tag past the rows pdf.js reads', deflateSync(Uint8Array.from([...inflateSync(png(0)), 9, 1])), PNG, 'ok'],
    ['a TIFF predictor', flate, { Filter: 'FlateDecode', DecodeParms: { Predictor: 2, Columns: 20 } }, 'ok'],
    ['/Predictor 3', flate, { Filter: 'FlateDecode', DecodeParms: { Predictor: 3 } }, 'draw'],
    ['/Predictor 16', flate, { Filter: 'FlateDecode', DecodeParms: { Predictor: 16 } }, 'draw'],
    ['/Predictor 1', flate, { Filter: 'FlateDecode', DecodeParms: { Predictor: 1 } }, 'ok'],
    ['a predictor with /BPC', png(0), { ...PNG, DecodeParms: { Predictor: 15, Columns: 20, BPC: 8 } }, 'draw'],
    ['a predictor with /BitsPerComponent 3', png(0), { ...PNG, DecodeParms: { Predictor: 15, Columns: 20, BitsPerComponent: 3 } }, 'draw'],
    ['a predictor on the first of two filters', flate, { Filter: ['FlateDecode', 'ASCIIHexDecode'], DecodeParms: [{ Predictor: 12 }, PDFNull] }, 'draw'],
    ['/DecodeParms a dictionary for an array of filters', flate, { Filter: ['FlateDecode'], DecodeParms: { Predictor: 12 } }, 'draw'],
  ])('%s', async (_name, data, dict, expected) => {
    expect(await decodeRefusal(data, dict)).toBe(expected);
  });

  it('decodes an image of up to 256 MiB, past the general per-stream cap (a 600 dpi RGB Letter scan is 101 MB)', async () => {
    const big = deflateSync(new Uint8Array(101 * 1000 * 1000));
    expect(await decodeRefusal(big, { Filter: 'FlateDecode', Width: 101 * 1000, Height: 1000 })).toBe('ok');
    const huge = deflateSync(new Uint8Array(257 * 1024 * 1024));
    expect(await decodeRefusal(huge, { Filter: 'FlateDecode', Width: 257 * 1024, Height: 1024 })).toBe('limit');
  });

  it('decodes a mask or soft-mask stream with no /Subtype as an image too', async () => {
    const cut = flate.subarray(0, flate.length >> 1);
    for (const key of ['Mask', 'SMask']) {
      const doc = await withResources((d) => ({
        XObject: {
          Im: d.context.register(d.context.stream(pixels, {
            Type: 'XObject', Subtype: 'Image', Width: 20, Height: 20, ColorSpace: 'DeviceGray', BitsPerComponent: 8,
            [key]: d.context.register(d.context.stream(cut, {
              Width: 20, Height: 20, Filter: 'FlateDecode',
              ...(key === 'Mask' ? { ImageMask: true } : { ColorSpace: 'DeviceGray', BitsPerComponent: 8 }),
            } as never)),
          } as never)),
        },
      }));
      await expect(assertImagesDecodeAlike(doc)).rejects.toBeInstanceOf(ResourceDrawError);
    }
  });

  it('charges every filter stage\'s output, not only the last, to the totals', async () => {
    // Flate over two ASCIIHex stages: the stages put out 4, 2 and 1 times the image.
    const hex = (bytes: Uint8Array) => new TextEncoder().encode(Buffer.from(bytes).toString('hex'));
    const raw = new Uint8Array(100_000).fill(7);
    const doc = await withResources((d) => ({
      XObject: {
        A: d.context.register(d.context.stream(deflateSync(hex(hex(raw))), {
          Type: 'XObject', Subtype: 'Image', Width: 1000, Height: 100, ColorSpace: 'DeviceGray', BitsPerComponent: 8,
          Filter: ['FlateDecode', 'ASCIIHexDecode', 'ASCIIHexDecode'],
        } as never)),
      },
    }));
    const shared = { remaining: 10_000_000 };
    await assertImagesDecodeAlike(doc, shared);
    expect(10_000_000 - shared.remaining).toBeGreaterThanOrEqual(6 * raw.length);
  });

  it('draws on a budget shared with other documents, and says when that runs out', async () => {
    const doc = await withResources((d) => ({
      XObject: {
        A: d.context.register(d.context.stream(flate, { Type: 'XObject', Subtype: 'Image', Width: 20, Height: 20, ColorSpace: 'DeviceGray', BitsPerComponent: 8, Filter: 'FlateDecode' } as never)),
        B: d.context.register(d.context.stream(flate, { Type: 'XObject', Subtype: 'Image', Width: 20, Height: 20, ColorSpace: 'DeviceGray', BitsPerComponent: 8, Filter: 'FlateDecode', Name: 'B' } as never)),
      },
    }));
    // Each image's Flate data is read twice (as pdf.js reads it, and as
    // zlib does): 400 bytes each time.
    const shared = { remaining: 2000 };
    await assertImagesDecodeAlike(doc, shared);
    expect(shared.remaining).toBe(400);
    await expect(assertImagesDecodeAlike(doc, shared)).rejects.toBeInstanceOf(ImageDecodeBudgetError);
    // An image whose size its dictionary does not give runs out mid-decode.
    const unsized = await withResources((d) => ({
      XObject: {
        A: d.context.register(d.context.stream(deflateSync(new Uint8Array(40_000)), {
          Type: 'XObject', Subtype: 'Image', Width: 200, Height: 200, ColorSpace: 'CS0', BitsPerComponent: 8, Filter: 'FlateDecode',
        } as never)),
      },
    }));
    await expect(assertImagesDecodeAlike(unsized, { remaining: 10_000 })).rejects.toBeInstanceOf(ImageDecodeBudgetError);
  });

  it('bounds the image bytes one document decodes in all to 2 GiB', async () => {
    // 40 images of 61 MiB of zeros each: 2.4 GiB decoded from a few MiB.
    const side = 8000;
    const zeros = deflateSync(new Uint8Array(side * side), { level: 9 });
    const doc = await withResources((d) => {
      const xobjects: Record<string, PDFRef> = {};
      const one = (i: number) => d.context.register(d.context.stream(zeros, {
        Type: 'XObject', Subtype: 'Image', Width: side, Height: side, ColorSpace: 'DeviceGray', BitsPerComponent: 8, Filter: 'FlateDecode',
        Name: `I${i}`,
      } as never));
      for (let i = 0; i < 40; i++) xobjects[`I${i}`] = one(i);
      return { XObject: xobjects };
    });
    const started = performance.now();
    const err = await assertImagesDecodeAlike(doc).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PdfDecodeLimitError);
    expect((err as PdfDecodeLimitError).limit).toBe('total');
    expect(performance.now() - started).toBeLessThan(15_000);
  }, 60_000);
});

describe('colour-space component tables', () => {
  it('match the copy content-lexer.ts keeps for inline images', () => {
    expect([...INLINE_DEVICE_COMPONENTS]).toEqual([...DEVICE_COMPONENTS]);
    expect([...INLINE_ARRAY_COMPONENTS]).toEqual([...ARRAY_COMPONENTS]);
  });
});

describe('stripXObjectOptionalContent', () => {
  it('removes /OC from forms and images, and nothing else', async () => {
    const doc = await withResources((d) => ({
      XObject: { F1: form(d, { OC: group(d) }), Im: image(d, { OC: 5 }) },
      Properties: { m: group(d) },
    }));
    const other = stream(doc, { OC: 5 });
    stripXObjectOptionalContent(doc);
    const resources = doc.getPage(0).node.lookup(PDFName.of('Resources'), PDFDict);
    const xobjects = resources.lookup(PDFName.of('XObject'), PDFDict);
    for (const name of ['F1', 'Im']) {
      expect(xobjects.lookup(PDFName.of(name), PDFStream).dict.has(PDFName.of('OC'))).toBe(false);
    }
    expect(doc.context.lookup(other, PDFStream).dict.has(PDFName.of('OC'))).toBe(true);
    expect(resources.lookup(PDFName.of('Properties'), PDFDict).has(PDFName.of('m'))).toBe(true);
  });
});
