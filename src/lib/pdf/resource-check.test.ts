import { describe, expect, it } from 'vitest';
import { PDFBool, PDFDict, PDFDocument, PDFHexString, PDFName, PDFStream, PDFString, type PDFRef } from 'pdf-lib';
import {
  ResourceDrawError, assertOptionalContentAlike, assertResourcesDrawAlike, stripXObjectOptionalContent,
} from './resource-check';
import { SourcePolicyError } from './source-policy';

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
const tiling = (doc: PDFDocument, paintType: unknown) =>
  stream(doc, { Type: 'Pattern', PatternType: 1, PaintType: paintType, TilingType: 1, BBox: [0, 0, 10, 10], XStep: 10, YStep: 10, Resources: {} });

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
    ['/PaintType 2 (uncoloured)', 2, 'draw'],
    ['/PaintType 3', 3, 'draw'],
    ['no /PaintType', undefined, 'draw'],
    ['/PaintType as a name', PDFName.of('Coloured'), 'draw'],
  ])('%s', async (_name, paintType, expected) => {
    expect(await refusal((doc) => ({ Pattern: { P1: tiling(doc, paintType) } }))).toBe(expected);
  });

  it('finds a pattern in a form\'s own resources', async () => {
    expect(await refusal((doc) => ({ XObject: { F1: form(doc, { Resources: { Pattern: { P1: tiling(doc, 2) } } }) } }))).toBe('draw');
  });

  it('leaves a shading pattern alone', async () => {
    expect(await refusal((doc) => ({ Pattern: { P1: { PatternType: 2, Shading: {} } } }))).toBe('ok');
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
