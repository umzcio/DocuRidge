/**
 * The pdf.js evaluator check (pdfjs-content-check.ts): which warnings refuse
 * a copy, the exact pdf.js 4.10 text they are matched by, and the image
 * stubs that keep the check from decoding images without changing what it
 * sees.
 */
import { deflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { PDFDocument, PDFName, type PDFRef } from 'pdf-lib';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PdfDecodeLimitError } from './decode-limits';
import {
  PDFJS_STREAM_CUT_SHORT, PDFJS_TYPE3_GLYPH_DROPPED, PdfjsContentError, assertPdfjsDrawsAllContent, pdfjsEvaluatorWarnings,
  stubbedForPdfjs,
} from './pdfjs-content-check';

// What reaches the console past the check's warning filter, which wraps
// whatever `console.log` is when this file's first check loads pdf.js.
// eslint-disable-next-line no-console
const logged = vi.spyOn(console, 'log');

type Resources = (doc: PDFDocument) => Record<string, unknown>;

const stream = (doc: PDFDocument, content: string | Uint8Array, dict: Record<string, unknown> = {}): PDFRef =>
  doc.context.register(doc.context.stream(content, dict as never));
const helvetica = (doc: PDFDocument) =>
  doc.context.register(doc.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' } as never));
const form = (doc: PDFDocument, content: string, resources: Record<string, unknown> = {}) =>
  stream(doc, content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Resources: resources });
const type3 = (doc: PDFDocument, glyph: PDFRef, resources: Record<string, unknown> = {}) => doc.context.register(doc.context.obj({
  Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 1000, 1000], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
  CharProcs: { a: glyph }, Encoding: { Type: 'Encoding', Differences: [97, 'a'] }, FirstChar: 97, LastChar: 97, Widths: [1000],
  Resources: resources,
} as never));
const tilingPattern = (doc: PDFDocument) => stream(doc, '', {
  Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 1, 1], XStep: 1, YStep: 1, Resources: {},
});

/** One 600x800 page running `content` (a string, or bytes for binary inline image data) against `resources`. */
async function onePage(content: string | Uint8Array, resources: Resources = () => ({})) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const res = resources(doc);
  page.node.set(PDFName.of('Contents'), stream(doc, content));
  page.node.set(PDFName.of('Resources'), doc.context.obj(res as never));
  const bytes = await doc.save({ useObjectStreams: false, updateFieldAppearances: false });
  return { bytes, doc: await PDFDocument.load(bytes) };
}

/** The verifier's repros: a square, an operator pdf.js's evaluator throws on, then a square only other viewers draw. */
const SHOWN = '0 g 100 500 200 200 re f ';
const HIDDEN = ' 0 g 100 100 200 200 re f';
const withFont: Resources = (doc) => ({ Font: { Helv: helvetica(doc) } });

async function refusal(content: string | Uint8Array, resources?: Resources): Promise<PdfjsContentError> {
  const { bytes, doc } = await onePage(content, resources);
  const err = await assertPdfjsDrawsAllContent(bytes, doc).then(() => undefined, (e: unknown) => e);
  if (!(err instanceof PdfjsContentError)) throw new Error(`expected a PdfjsContentError, got ${String(err)}`);
  return err;
}

async function accepted(content: string | Uint8Array, resources?: Resources): Promise<string[]> {
  const { bytes, doc } = await onePage(content, resources);
  await assertPdfjsDrawsAllContent(bytes, doc);
  return pdfjsEvaluatorWarnings(bytes, doc);
}

describe('a content stream pdf.js stops evaluating partway is refused', () => {
  // The exact pdf.js 4.10.38 text: a pdf.js that rewords it must fail here,
  // not let every such stream through.
  it.each([
    ['a pattern colour naming no pattern', `${SHOWN}/Pattern cs /X scn${HIDDEN}`,
      'getOperatorList - ignoring errors during "GetOperatorList: page 0" task: "FormatError: Unknown PatternName: [object Object]".'],
    ['`TJ` with a number for its array', `${SHOWN}BT /Helv 10 Tf 0 TJ ET${HIDDEN}`,
      'getOperatorList - ignoring errors during "GetOperatorList: page 0" task: "TypeError: args[0] is not iterable".'],
    ['`EI` without an inline image', `${SHOWN}(x) EI${HIDDEN}`,
      'getOperatorList - ignoring errors during "GetOperatorList: page 0" task: "TypeError: Cannot read properties of undefined (reading \'objId\')".'],
  ])('%s', async (_name, content, warning) => {
    const err = await refusal(content, withFont);
    expect(err.kind).toBe('stream_cut_short');
    expect(err.warning).toBe(warning);
    expect(err.warning).toMatch(PDFJS_STREAM_CUT_SHORT);
  });

  it('in a form XObject, against the form\'s own resources', async () => {
    const err = await refusal('/F1 Do', (doc) => ({ XObject: { F1: form(doc, `${SHOWN}/Pattern cs /X scn${HIDDEN}`) } }));
    expect(err.kind).toBe('stream_cut_short');
  });

  it('in a tiling pattern\'s cell', async () => {
    const err = await refusal(`/Pattern cs /P1 scn ${SHOWN}`, (doc) => ({
      Pattern: { P1: stream(doc, `${SHOWN}(x) EI${HIDDEN}`, {
        Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 600, 800], XStep: 600, YStep: 800, Resources: {},
      }) },
    }));
    expect(err.kind).toBe('stream_cut_short');
  });

  it('at an inline image mask whose data fails to decode, as the viewer decodes it', async () => {
    // A valid zlib header, then an invalid block: pdf.js reads the header
    // when it parses the image and the block only when it decodes the mask,
    // inside the operator list, so a check that skipped image decoding
    // (`maxImageSize`) would let this through.
    const badFlate = Buffer.from([0x78, 0x9c, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    const content = Buffer.concat([
      Buffer.from(`${SHOWN}BI /IM true /W 8 /H 8 /F /Fl ID `, 'latin1'), badFlate, Buffer.from(` EI${HIDDEN}`, 'latin1'),
    ]);
    const err = await refusal(content);
    expect(err.warning).toBe(
      'getOperatorList - ignoring errors during "GetOperatorList: page 0" task: "FormatError: Unknown block type in flate stream".',
    );
  });

  it('at an inline image whose /OC is malformed', async () => {
    const err = await refusal(`${SHOWN}BI /W 2 /H 2 /CS /G /BPC 8 /OC 5 ID \x80\x80\x80\x80 EI${HIDDEN}`);
    expect(err.warning).toBe(
      'getOperatorList - ignoring errors during "GetOperatorList: page 0" task: "FormatError: Optional content properties malformed.".',
    );
  });
});

describe('a Type3 glyph pdf.js draws empty is refused', () => {
  it('when its procedure throws partway', async () => {
    const err = await refusal('BT /T3 100 Tf 100 100 Td (a) Tj ET', (doc) => ({
      Font: { T3: type3(doc, stream(doc, `1000 0 d0 0 0 500 500 re f /Pattern cs /X scn 500 500 500 500 re f`)) },
    }));
    expect(err.kind).toBe('type3_glyph_dropped');
    expect(err.warning).toBe('Type3 font resource "a" is not available.');
    expect(err.warning).toMatch(PDFJS_TYPE3_GLYPH_DROPPED);
  });
});

describe('an uncoloured tiling pattern painted with no colour is refused', () => {
  // pdf.js builds its operator list without a word, then its canvas throws
  // when it paints the pattern (makeHexColor of a null colour), so the
  // signing page shows its load error; PDFium draws nothing.
  const uncoloured = (doc: PDFDocument, cell = '0 0 20 20 re f') => stream(doc, cell, {
    Type: 'Pattern', PatternType: 1, PaintType: 2, TilingType: 1, BBox: [0, 0, 20, 20], XStep: 20, YStep: 20, Resources: {},
  });
  const colourSpaces = { CSG: ['Pattern', 'DeviceGray'] };

  it.each([
    ['on the page', '/Pattern cs /P0 scn 100 100 200 200 re f', (d: PDFDocument) => ({ Pattern: { P0: uncoloured(d) } })],
    ['as a stroke', '/Pattern CS /P0 SCN 100 100 200 200 re S', (d: PDFDocument) => ({ Pattern: { P0: uncoloured(d) } })],
    ['in a form', '/F1 Do', (d: PDFDocument) => ({
      XObject: { F1: form(d, '/Pattern cs /P0 scn 100 100 200 200 re f', { Pattern: { P0: uncoloured(d) } }) },
    })],
    ['in a coloured pattern\'s cell', '/Pattern cs /P1 scn 100 100 200 200 re f', (d: PDFDocument) => ({ Pattern: {
      P1: stream(d, '/Pattern cs /P0 scn 0 0 20 20 re f', {
        Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 20, 20], XStep: 20, YStep: 20,
        Resources: { Pattern: { P0: uncoloured(d) } },
      }),
    } })],
    ['in a Type3 glyph', 'BT /T3 100 Tf 100 100 Td (a) Tj ET', (d: PDFDocument) => ({
      Font: { T3: type3(d, stream(d, '1000 0 d0 /Pattern cs /P0 scn 0 0 1000 1000 re f'), { Pattern: { P0: uncoloured(d) } }) },
    })],
  ])('%s', async (_name, content, resources) => {
    const err = await refusal(content, resources);
    expect(err.kind).toBe('uncoloured_pattern_without_colour');
  });

  it('accepts one painted through a pattern colour space with a base, given its colour', async () => {
    expect(await accepted('/CSG cs 0 /P0 scn 100 100 200 200 re f', (d) => ({ ColorSpace: colourSpaces, Pattern: { P0: uncoloured(d) } })))
      .toEqual([]);
  });
});

describe('what pdf.js only warns about, and draws past, is accepted', () => {
  it('a resolvable pattern colour (the control)', async () => {
    expect(await accepted(`${SHOWN}/Pattern cs /P1 scn${HIDDEN}`, (doc) => ({ Pattern: { P1: tilingPattern(doc) } }))).toEqual([]);
  });

  it('a bitmap Type3 font, whose glyphs are inline image masks (pdfTeX writes these)', async () => {
    const glyph = '1000 0 0 0 1000 1000 d1 q 1000 0 0 1000 0 0 cm BI /IM true /W 8 /H 8 /BPC 1 ID \x00\xff\x00\xff\x00\xff\x00\xff EI Q';
    expect(await accepted('BT /T3 100 Tf 100 100 Td (a) Tj ET', (doc) => ({ Font: { T3: type3(doc, stream(doc, glyph)) } })))
      .toEqual([]);
  });

  it('a `TJ` with an array and a `Tj` with a number', async () => {
    await accepted(`${SHOWN}BT /Helv 10 Tf [(a) 5 (b)] TJ 5 Tj ET${HIDDEN}`, withFont);
  });

  it.each([
    ['a shading pdf.js does not support (Chrome writes these)', '/Sh sh', (doc: PDFDocument) => ({ Shading: { Sh: doc.context.obj({
      ShadingType: 1, ColorSpace: 'DeviceGray', Function: { FunctionType: 2, Domain: [0, 1], C0: [0], C1: [1], N: 1 },
    } as never) } }), 'Unsupported ShadingType: 1'],
    ['a shading that is not there (pdf.js 4.10 skips it)', '/none sh', () => ({}), 'getOperatorList - ignoring Shading'],
    ['an XObject that is not there', '/none Do', () => ({}), 'getOperatorList - ignoring XObject'],
    ['a font that is not there', 'BT /none 10 Tf (x) Tj ET', () => ({}), 'Font "none" is not available'],
  ])('%s', async (_name, operator, resources, warning) => {
    const warnings = await accepted(`${SHOWN}${operator}${HIDDEN}`, resources);
    expect(warnings.join('\n')).toContain(warning);
  });
});

describe('images are not decoded, yet read alike', () => {
  /** The width pdf.js gives each image XObject it paints on page 1 of `bytes`. */
  async function paintedWidths(bytes: Uint8Array): Promise<number[]> {
    const task = getDocument({ data: bytes.slice(), isEvalSupported: false, verbosity: 0 });
    try {
      const page = await (await task.promise).getPage(1);
      const list = await page.getOperatorList();
      return list.fnArray.flatMap((fn, i) => (fn === OPS.paintImageXObject ? [list.argsArray[i][1] as number] : []));
    } finally {
      await task.destroy();
    }
  }
  const image = (doc: PDFDocument, extra: Record<string, unknown> = {}) => stream(doc, deflateSync(Buffer.alloc(300 * 200, 0x80)), {
    Type: 'XObject', Subtype: 'Image', Width: 300, Height: 200, ColorSpace: 'DeviceGray', BitsPerComponent: 8, Filter: 'FlateDecode',
    ...extra,
  });

  it('stubs an image XObject to one pixel, keeping everything else in the file', async () => {
    const { bytes, doc } = await onePage('q 300 0 0 200 0 0 cm /Im1 Do Q', (d) => ({ XObject: { Im1: image(d) } }));
    expect(await paintedWidths(bytes)).toEqual([300]);
    const stubbed = stubbedForPdfjs(bytes, doc);
    expect(Buffer.from(stubbed.subarray(0, bytes.length)).equals(Buffer.from(bytes))).toBe(true);
    expect(await paintedWidths(stubbed)).toEqual([1]);
  });

  it('still refuses content cut short after an image', async () => {
    const err = await refusal(`q 300 0 0 200 0 0 cm /Im1 Do Q ${SHOWN}(x) EI${HIDDEN}`, (d) => ({ XObject: { Im1: image(d) } }));
    expect(err.kind).toBe('stream_cut_short');
  });

  it.each([
    ['an image mask, decoded inside the operator list', (d: PDFDocument) => ({ XObject: { Im1: image(d, { ImageMask: true, BitsPerComponent: 1 }) } })],
    ['an image also listed as a pattern', (d: PDFDocument) => {
      const im = image(d);
      return { XObject: { Im1: im }, Pattern: { P9: im } };
    }],
  ])('keeps %s as it is', async (_name, resources) => {
    const { bytes, doc } = await onePage('/Im1 Do', resources);
    expect(stubbedForPdfjs(bytes, doc)).toBe(bytes);
  });

  it('keeps a glyph procedure whose dictionary says /Subtype /Image, and refuses what it drops', async () => {
    // pdf.js runs a CharProcs stream as a glyph whatever its dictionary says;
    // stubbed, its error would sit past the bytes a stub keeps.
    const glyph = `1000 0 d0 ${' '.repeat(200)}/Pattern cs /X scn 0 0 1000 1000 re f`;
    const err = await refusal('BT /T3 100 Tf 100 100 Td (a) Tj ET /Im1 Do', (d) => {
      const proc = stream(d, glyph, { Subtype: 'Image', Width: 10, Height: 10, ColorSpace: 'DeviceGray', BitsPerComponent: 8 });
      return { Font: { T3: type3(d, proc) }, XObject: { Im1: proc } };
    });
    expect(err.kind).toBe('type3_glyph_dropped');
  });

  it('reaches an image XObject\'s filters as pdf.js does, through the bytes a stub keeps', async () => {
    // pdf.js builds the filters (reading the Flate header) when it fetches
    // the image, inside the operator list; a corrupt header only warns.
    const warnings = await accepted('/Im1 Do', (d) => ({ XObject: { Im1: stream(d, Buffer.alloc(5000, 0xff), {
      Type: 'XObject', Subtype: 'Image', Width: 50, Height: 100, ColorSpace: 'DeviceGray', BitsPerComponent: 8, Filter: 'FlateDecode',
    }) } }));
    expect(warnings).toContain('Invalid stream: "FormatError: Unknown compression method in flate stream: 255, 255"');
  });

  it('drops a Type3 glyph whose image XObject has malformed /OC, stubbed or not', async () => {
    // A Type3 glyph is evaluated with ignoreErrors off, so an error before
    // the image's decode (its /OC, read inside the operator list) drops the
    // glyph; the stub keeps /OC.
    const err = await refusal('BT /T3 100 Tf 100 100 Td (a) Tj ET', (d) => {
      const im = image(d, { OC: 5 });
      return { Font: { T3: type3(d, stream(d, '1000 0 d0 0 0 1000 1000 re f /Im1 Do'), { XObject: { Im1: im } }) } };
    });
    expect(err.kind).toBe('type3_glyph_dropped');
  });
});

describe('the check is bounded and attributed', () => {
  it('keeps a stub\'s late decode warning in its own check, off the console and out of the next check', async () => {
    // The stub's truncated Flate data fails to decode after the operator
    // list is built; pdf.js warns from that decode once it is done.
    const scanned = await onePage('q 300 0 0 200 0 0 cm /Im1 Do Q', (d) => ({ XObject: { Im1: stream(d, deflateSync(Buffer.alloc(300 * 200, 0x80)), {
      Type: 'XObject', Subtype: 'Image', Width: 300, Height: 200, ColorSpace: 'DeviceGray', BitsPerComponent: 8, Filter: 'FlateDecode',
    }) } }));
    const control = await onePage(`${SHOWN}${HIDDEN}`);
    logged.mockClear();

    const first = await pdfjsEvaluatorWarnings(scanned.bytes, scanned.doc);
    const second = await pdfjsEvaluatorWarnings(control.bytes, control.doc);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(first).toEqual(['Unable to decode image "img_p0_1": "FormatError: Bad encoding in flate stream".']);
    expect(second).toEqual([]);
    expect(logged.mock.calls.filter((args) => String(args[0]).startsWith('Warning: '))).toEqual([]);
  });

  it('drops pdf.js\'s warnings between checks and passes other output through', async () => {
    const { bytes, doc } = await onePage(SHOWN);
    await pdfjsEvaluatorWarnings(bytes, doc); // pdf.js and its filter are loaded
    logged.mockClear();
    // eslint-disable-next-line no-console
    console.log('Warning: a late pdf.js warning');
    // eslint-disable-next-line no-console
    console.log('ordinary output', 1);
    expect(logged.mock.calls).toEqual([['ordinary output', 1]]);
  });

  it('decodes what pdf.js would inflate under the decode budget first', async () => {
    // A font program of nested Flate that inflates past the per-stream limit.
    const bomb = deflateSync(deflateSync(Buffer.alloc(80 * 1024 * 1024)));
    const { bytes, doc } = await onePage(`BT /F1 10 Tf (x) Tj ET`, (d) => ({ Font: { F1: d.context.register(d.context.obj({
      Type: 'Font', Subtype: 'TrueType', BaseFont: 'X', FirstChar: 32, LastChar: 32, Widths: [500],
      FontDescriptor: { Type: 'FontDescriptor', FontName: 'X', Flags: 32, FontBBox: [0, 0, 1000, 1000], ItalicAngle: 0, Ascent: 800,
        Descent: -200, CapHeight: 700, StemV: 80, FontFile2: stream(d, bomb, { Filter: ['FlateDecode', 'FlateDecode'] }) },
    } as never)) } }));
    await expect(assertPdfjsDrawsAllContent(bytes, doc)).rejects.toBeInstanceOf(PdfDecodeLimitError);
  });

  it('gives each of two checks run at once its own warnings', async () => {
    const attack = await onePage(`${SHOWN}(x) EI${HIDDEN}`);
    const control = await onePage(`${SHOWN}${HIDDEN}`);
    const results = await Promise.allSettled([
      assertPdfjsDrawsAllContent(control.bytes, control.doc),
      assertPdfjsDrawsAllContent(attack.bytes, attack.doc),
      assertPdfjsDrawsAllContent(control.bytes, control.doc),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
  });

  it('checks every page', async () => {
    const doc = await PDFDocument.create();
    for (const content of [SHOWN, SHOWN, `${SHOWN}(x) EI${HIDDEN}`]) {
      const page = doc.addPage([600, 800]);
      page.node.set(PDFName.of('Contents'), stream(doc, content));
    }
    const bytes = await doc.save({ useObjectStreams: false });
    await expect(assertPdfjsDrawsAllContent(bytes, await PDFDocument.load(bytes))).rejects.toBeInstanceOf(PdfjsContentError);
  });
});
