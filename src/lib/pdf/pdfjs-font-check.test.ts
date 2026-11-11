/**
 * The font rules of the pdf.js check (pdfjs-font-check.ts): a shown glyph
 * pdf.js draws otherwise than its font program does in the viewers built on
 * FreeType, and text that clips in a font pdf.js has no outlines for, are
 * refused at upload and at seal time; fonts the viewers read alike are not.
 *
 * What FreeType draws for each program here was checked against PDFium 151
 * (pypdfium2); the reader tests (font-*.test.ts) pin it.
 */
import { describe, expect, it, vi } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, type PDFRef } from 'pdf-lib';
import { canonicalizeUploadedPdf } from './canonicalize';
import { isolatePageContents } from './page-content';
import { SealedContentStructureError, pageTreeLeaves } from './page-tree';
import {
  PDFJS_CHARSTRING_OPERANDS_SHORT, PDFJS_CONTENT_SEAL_MESSAGE, PdfjsContentError, assertPdfjsDrawsAllContent,
} from './pdfjs-content-check';
import { pdfjsPathBox } from './pdfjs-font-check';
import { renderSealedEnvelope, type SealRenderInput } from './seal-render';
import { appendUprightPages } from './upright-page';
import { solidPng } from '../verify/__fixtures__/sealed-pdf';
import {
  boxTextFont, cffFont, cidTrueTypeFont, fontPagePdf, fontPageStream, helveticaFont, trueTypeBox, trueTypeComposite, trueTypeFont,
  type1Box, type1CFont, type1Font, type1FontDict, type2Box, type Charstring,
} from './__fixtures__/font-programs';

type Fonts = (doc: PDFDocument) => Record<string, unknown>;

const EMPTY = new Uint8Array(0);
/** Show `text` (a string operand) at 100 pt in /F1. */
const show = (text: string) => `0 g BT /F1 100 Tf 1 0 0 1 100 500 Tm ${text} Tj ET`;
/** Subroutines where each calls the next and the last runs `last`: calling the first nests `depth` deep. */
const chain = (depth: number, bias: number, last: Charstring): Charstring[] =>
  Array.from({ length: depth }, (_, i) => (i === depth - 1 ? [...last, 'return'] : [i + 1 - bias, 'callsubr', 'return']));

/** What the pdf.js check says of `bytes` as they are: its error, or null. */
async function checked(bytes: Uint8Array): Promise<PdfjsContentError | null> {
  const err = await assertPdfjsDrawsAllContent(bytes, await PDFDocument.load(bytes)).then(() => null, (e: unknown) => e);
  if (err !== null && !(err instanceof PdfjsContentError)) throw err;
  return err;
}

/** The check's verdict on one page running `content` against `resources`, and the upload's. */
async function verdict(content: string, resources: Fonts) {
  const bytes = await fontPagePdf(content, resources);
  const upload = await canonicalizeUploadedPdf(bytes);
  return { kind: (await checked(bytes))?.kind ?? null, detail: (await checked(bytes))?.warning ?? '', upload: upload.ok ? 'ok' : upload.key, bytes };
}

const refused = { upload: 'unreadable_pdf' };
const accepted = { kind: null, upload: 'ok' };

// A CFF font: glyph A a plain rectangle, B the glyph under test.
const cff = (glyph: Charstring, subrs: Charstring[] = []): Fonts => (doc) =>
  ({ Font: { F1: type1CFont(doc, cffFont([[...type2Box(), 'endchar'], glyph], subrs)) } });
const type1 = (glyph: Charstring): Fonts => (doc) => ({
  Font: { F1: type1FontDict(doc, type1Font({ '.notdef': [0, 500, 'hsbw', 'endchar'], A: [...type1Box(), 'endchar'], B: glyph })) },
});
// A TrueType font, CID-keyed: glyph 1 a plain rectangle, the rest as given.
const trueType = (glyphs: Uint8Array[], options?: Parameters<typeof trueTypeFont>[1]): Fonts => (doc) =>
  ({ Font: { F1: cidTrueTypeFont(doc, trueTypeFont([EMPTY, trueTypeBox(), ...glyphs], options)) } });

describe('a CFF or Type 1 glyph pdf.js empties where FreeType draws it is refused', () => {
  it.each([11, 16])('a CFF outline %i subroutines deep, past the 10 pdf.js follows', async (depth) => {
    const result = await verdict(show('(B)'), cff([-107, 'callsubr', 'endchar'], chain(depth, 107, type2Box())));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/pdf\.js draws empty, the font program \[0\.100 0\.000 0\.900 0\.700\]/);
  });

  it('a Type 1 glyph with an operator short of operands', async () => {
    const result = await verdict(show('(B)'), type1([0, 1000, 'hsbw', 'hlineto', ...type1Box().slice(3), 'endchar']));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/pdf\.js draws empty/);
  });

  it('accepts the same fonts when both draw the glyph', async () => {
    expect(await verdict(show('(B)'), cff([-107, 'callsubr', 'endchar'], chain(10, 107, type2Box())))).toMatchObject(accepted);
    expect(await verdict(show('(AB)'), type1([...type1Box([300, 300, 400, 400]), 'endchar']))).toMatchObject(accepted);
  });

  it('accepts a font with such a glyph that no page shows', async () => {
    expect(await verdict(show('(A)'), cff([-107, 'callsubr', 'endchar'], chain(11, 107, type2Box())))).toMatchObject(accepted);
  });
});

describe('a CFF charstring pdf.js cuts short for want of operands is refused', () => {
  // The exact pdf.js 4.10.38 text: a pdf.js that rewords it must fail here.
  it.each([
    ['`rrcurveto` with three operands, which empties the glyph',
      [100, 0, 'rmoveto', 800, 0, 'rlineto', 1, 2, 3, 'rrcurveto', 0, 700, 'rlineto', -800, 0, 'rlineto', 'endchar'],
      'Not enough parameters for rrcurveto; actual: 3, expected: 6'],
    ['`rrcurveto` with none, which ends the glyph there',
      [100, 0, 'rmoveto', 800, 0, 'rlineto', 'rrcurveto', 0, 700, 'rlineto', -800, 0, 'rlineto', 'endchar'],
      'Not enough parameters for rrcurveto; actual: 0, expected: 6'],
  ] as Array<[string, Charstring, string]>)('%s', async (_name, glyph, warning) => {
    const result = await verdict(show('(B)'), cff(glyph));
    expect(result).toMatchObject({ kind: 'font_operands_short', detail: warning, ...refused });
    expect(warning).toMatch(PDFJS_CHARSTRING_OPERANDS_SHORT);
  });

  it('whether or not a page shows the glyph, once a page sets the font', async () => {
    const glyph: Charstring = [100, 0, 'rmoveto', 800, 0, 'rlineto', 'rrcurveto', 0, 700, 'rlineto', -800, 0, 'rlineto', 'endchar'];
    expect(await verdict(show('(A)'), cff(glyph))).toMatchObject({ kind: 'font_operands_short', ...refused });
  });

  it('but not for a font no page sets, which the signing page never loads', async () => {
    const glyph: Charstring = [100, 0, 'rmoveto', 800, 0, 'rlineto', 'rrcurveto', 0, 700, 'rlineto', -800, 0, 'rlineto', 'endchar'];
    const result = await verdict(show('(A)'), (doc) => ({
      Font: { F1: boxTextFont(doc), Unused: type1CFont(doc, cffFont([glyph])) },
    }));
    expect(result).toMatchObject(accepted);
  });
});

describe('a glyph FreeType fails where pdf.js draws it is refused', () => {
  it('a CFF glyph with a 97th stem hint', async () => {
    const stems = new Array<number>(48).fill(10);
    const glyph: Charstring = [...stems, 'hstem', ...stems, 'hstem', ...stems, 'vstem', ...stems, 'vstem', 10, 10, 'vstem', ...type2Box(), 'endchar'];
    const result = await verdict(show('(B)'), cff(glyph));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/the font program empty/);
  });

  it('a glyph whose program is one FreeType reads differently from version to version', async () => {
    const result = await verdict(show('(B)'), cff([100, 0, 5, 2, 1, 'roll', 'drop', 'rmoveto', 800, 0, 'rlineto', 0, 700, 'rlineto', 'endchar']));
    expect(result).toMatchObject({ kind: 'font_glyph_unreadable', ...refused });
  });
});

describe('a glyph the two fill differently inside one control box is refused', () => {
  // A rectangle, then a second `hintmask`, then a hole in the rectangle.
  // Given two operands, the second `hintmask` is one FreeType steps over
  // without reading its mask bytes, so the byte after it runs as an
  // operator: 14, `endchar`, and the glyph is the solid rectangle. pdf.js
  // takes the operands for one more stem and skips two mask bytes, so it
  // goes on to cut the hole. PDFium 151 fills the hole; the signing page
  // would not.
  const stems = new Array<number>(8).fill(10);
  const hole: Charstring = [200, -500, 'rmoveto', 0, 300, 'rlineto', 400, 0, 'rlineto', 0, -300, 'rlineto', 'endchar'];
  const hinted = (...second: Charstring): Charstring =>
    [...stems, 'hstemhm', ...stems, 'hintmask', Uint8Array.of(0xff), ...type2Box(), ...second, ...hole];

  it('a CFF glyph whose mask bytes FreeType runs as operators', async () => {
    const result = await verdict(show('(B)'), cff(hinted(1, 2, 'hintmask', Uint8Array.of(14, 14))));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/fill different shapes, 0\.1\d+ of an em square apart/);
  });

  it('accepts the same glyph when both read the mask, and both cut the hole', async () => {
    expect(await verdict(show('(B)'), cff(hinted('hintmask', Uint8Array.of(0xff))))).toMatchObject(accepted);
  });
});

describe('a TrueType glyph pdf.js\'s repair empties where FreeType draws it is refused', () => {
  it('a composite whose contour count is -2', async () => {
    const result = await verdict(show('<0002>'), trueType([trueTypeComposite(1, -2)]));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/no glyph for a shown code/);
  });

  it('a glyph another `loca` entry points into', async () => {
    // Glyph 3 starts 20 bytes into glyph 1 (36 bytes), where pdf.js cuts it.
    const fonts = trueType([trueTypeBox([300, 300, 400, 400]), trueTypeBox([0, 0, 10, 10])], { loca: [0, 0, 36, 20, 72] });
    expect(await verdict(show('<0001>'), fonts)).toMatchObject({ kind: 'font_glyph_differs', ...refused });
  });

  it('accepts a composite whose count is -1, and a font whose ranges do not overlap', async () => {
    expect(await verdict(show('<00010002>'), trueType([trueTypeComposite(1, -1)]))).toMatchObject(accepted);
    expect(await verdict(show('<000100020003>'), trueType([trueTypeBox([300, 300, 400, 400]), trueTypeBox([0, 0, 10, 10])]))).toMatchObject(accepted);
  });

  it('accepts a code the font has no glyph for, when pdf.js emptied none', async () => {
    expect(await verdict(show('<00010009>'), trueType([]))).toMatchObject(accepted);
  });

  it('accepts a repaired glyph no page shows', async () => {
    expect(await verdict(show('<0001>'), trueType([trueTypeComposite(1, -2)]))).toMatchObject(accepted);
  });
});

describe('text that clips in a font pdf.js has no outlines for is refused', () => {
  /** Clip to a large glyph, then fill the page: pdf.js clips everything away, PDFium fills the glyph. */
  const CLIP = 'q BT 7 Tr /F1 600 Tf 1 0 0 1 20 200 Tm (W) Tj ET 0 g 0 0 600 800 re f Q';
  const junk = (doc: PDFDocument): PDFRef => doc.context.register(doc.context.obj({
    Type: 'Font', Subtype: 'TrueType', BaseFont: 'Junk', FirstChar: 87, LastChar: 87, Widths: [944], Encoding: 'WinAnsiEncoding',
    FontDescriptor: doc.context.register(doc.context.obj({
      Type: 'FontDescriptor', FontName: 'Junk', Flags: 32, FontBBox: [0, -200, 1000, 800], ItalicAngle: 0, Ascent: 800, Descent: -200,
      CapHeight: 700, StemV: 80, FontFile2: fontPageStream(doc, 'A'.repeat(400)),
    } as never)),
  } as never));

  it.each([
    ['a font that is not embedded', (doc: PDFDocument) => ({ Font: { F1: helveticaFont(doc) } })],
    ['an embedded font pdf.js falls back from', (doc: PDFDocument) => ({ Font: { F1: junk(doc) } })],
  ] as Array<[string, Fonts]>)('%s', async (_name, resources) => {
    expect(await verdict(CLIP, resources)).toMatchObject({ kind: 'clip_text_without_outlines', ...refused });
  });

  it.each(['4', '5', '6', '7'])('in mode %s', async (mode) => {
    const result = await verdict(`BT ${mode} Tr /F1 10 Tf (W) Tj ET`, (doc) => ({ Font: { F1: helveticaFont(doc) } }));
    expect(result).toMatchObject({ kind: 'clip_text_without_outlines', ...refused });
  });

  it('with the font set by an ExtGState', async () => {
    const result = await verdict('q /G1 gs BT 7 Tr 1 0 0 1 20 200 Tm (W) Tj ET Q', (doc) => ({
      ExtGState: { G1: { Type: 'ExtGState', Font: [helveticaFont(doc), 600] } },
    }));
    expect(result).toMatchObject({ kind: 'clip_text_without_outlines', ...refused });
  });

  it('inside a form, which runs in its caller\'s text state', async () => {
    const result = await verdict('BT 7 Tr /F1 10 Tf ET /Fm Do', (doc) => ({
      Font: { F1: helveticaFont(doc) },
      XObject: {
        Fm: fontPageStream(doc, 'q BT 1 0 0 1 20 200 Tm (W) Tj ET Q', {
          Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Resources: {},
        }),
      },
    }));
    expect(result).toMatchObject({ kind: 'clip_text_without_outlines', ...refused });
  });

  it('in a Type3 glyph\'s procedure and in a pattern cell, which the check reads apart from the page', async () => {
    const inGlyph = await fontPagePdf('BT /T3 100 Tf 100 500 Td (a) Tj ET', (doc) => ({
      Font: {
        T3: doc.context.obj({
          Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 1000, 1000], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
          CharProcs: { a: fontPageStream(doc, '1000 0 d0 q BT 7 Tr /H 100 Tf (W) Tj ET Q') },
          Encoding: { Type: 'Encoding', Differences: [97, 'a'] }, FirstChar: 97, LastChar: 97, Widths: [1000],
          Resources: { Font: { H: helveticaFont(doc) } },
        } as never),
      },
    }));
    expect((await checked(inGlyph))?.kind).toBe('clip_text_without_outlines');
    const inCell = await fontPagePdf('/Pattern cs /P1 scn 0 0 600 800 re f', (doc) => ({
      Pattern: {
        P1: fontPageStream(doc, 'q BT 7 Tr /H 100 Tf (W) Tj ET Q', {
          Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 600, 800], XStep: 600, YStep: 800,
          Resources: { Font: { H: helveticaFont(doc) } },
        }),
      },
    }));
    expect((await checked(inCell))?.kind).toBe('clip_text_without_outlines');
  });

  it('a Type3 font\'s own glyphs, which pdf.js and PDFium paint without clipping and Ghostscript clips everything by', async () => {
    const result = await verdict('q BT 7 Tr /T3 100 Tf 100 500 Td (a) Tj ET 0 g 0 0 600 800 re f Q', (doc) => ({
      Font: {
        T3: doc.context.obj({
          Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 1000, 1000], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
          CharProcs: { a: fontPageStream(doc, '1000 0 d0 0 0 500 500 re f') },
          Encoding: { Type: 'Encoding', Differences: [97, 'a'] }, FirstChar: 97, LastChar: 97, Widths: [1000], Resources: {},
        } as never),
      },
    }));
    expect(result).toMatchObject({ kind: 'clip_text_without_outlines', ...refused });
  });

  it('accepts text that clips in an embedded font pdf.js loads', async () => {
    expect(await verdict(CLIP, (doc) => ({ Font: { F1: boxTextFont(doc) } }))).toMatchObject(accepted);
  });

  it('accepts text that does not clip in a font without outlines: filled, invisible, or one pdf.js fell back from', async () => {
    expect(await verdict('BT /F1 10 Tf 100 500 Td (W) Tj 3 Tr (W) Tj ET', (doc) => ({ Font: { F1: helveticaFont(doc) } }))).toMatchObject(accepted);
    expect(await verdict('BT /F1 10 Tf 100 500 Td (W) Tj ET', (doc) => ({ Font: { F1: junk(doc) } }))).toMatchObject(accepted);
  });
});

describe('a TrueType glyph is compared where each viewer puts it', () => {
  // The glyph starts at x 100 and its bearing says 400: FreeType, and the
  // browser, draw it 300 units to the right of its points.
  const bearings: Fonts = (doc) => ({ Font: { F1: cidTrueTypeFont(doc, trueTypeFont([EMPTY, trueTypeBox()], { bearings: [0, 400] })) } });

  it('accepts a bearing that is not the glyph\'s xMin where the browser draws the text', async () => {
    expect(await verdict(show('<0001>'), bearings)).toMatchObject(accepted);
  });

  it.each([
    ['text that clips', 'q BT 7 Tr /F1 100 Tf 100 500 Td <0001> Tj ET 0 g 0 0 600 800 re f Q'],
    ['text filled with a pattern', '/Pattern cs /P1 scn BT /F1 100 Tf 100 500 Td <0001> Tj ET'],
  ])('refuses it for %s, which pdf.js draws from its own outline, unmoved', async (_name, content) => {
    const result = await verdict(content, (doc) => ({
      ...bearings(doc),
      Pattern: {
        P1: fontPageStream(doc, '0 g 0 0 1 1 re f', {
          Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 2, 2], XStep: 2, YStep: 2, Resources: {},
        }),
      },
    }));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/pdf\.js draws \[0\.100 .*the font program \[0\.400 /);
  });
});

describe('each pdf.js font is traced to the program its dictionary embeds', () => {
  const deep = cffFont([[...type2Box(), 'endchar'], [-107, 'callsubr', 'endchar']], chain(11, 107, type2Box()));

  it('with several fonts on a page', async () => {
    const fonts: Fonts = (doc) => ({ Font: { F1: boxTextFont(doc), F2: type1CFont(doc, deep), F3: cidTrueTypeFont(doc, trueTypeFont([EMPTY, trueTypeBox()])) } });
    expect(await verdict('BT /F1 10 Tf (A) Tj /F2 10 Tf (A) Tj /F3 10 Tf <0001> Tj ET', fonts)).toMatchObject(accepted);
    expect(await verdict('BT /F1 10 Tf (A) Tj /F3 10 Tf <0001> Tj /F2 10 Tf (B) Tj ET', fonts)).toMatchObject({ kind: 'font_glyph_differs', ...refused });
  });

  it('with a font dictionary held directly in /Resources', async () => {
    const direct = (program: Uint8Array): Fonts => (doc) => ({ Font: { F1: doc.context.lookup(type1CFont(doc, program)) } });
    expect(await verdict(show('(A)'), direct(deep))).toMatchObject(accepted);
    expect(await verdict(show('(B)'), direct(deep))).toMatchObject({ kind: 'font_glyph_differs', ...refused });
  });

  it('with two dictionaries over one program', async () => {
    const fonts: Fonts = (doc) => {
      const font = type1CFont(doc, deep);
      return { Font: { F1: font, F2: doc.context.register(doc.context.lookup(font, PDFDict).clone(doc.context)) } };
    };
    expect(await verdict('BT /F1 10 Tf (A) Tj /F2 10 Tf (B) Tj ET', fonts)).toMatchObject({ kind: 'font_glyph_differs', ...refused });
  });

  it('and a font whose descriptor names two font files is not read', async () => {
    const result = await verdict(show('<0001>'), (doc) => {
      const font = cidTrueTypeFont(doc, trueTypeFont([EMPTY, trueTypeBox()]));
      const descendant = doc.context.lookup(font, PDFDict).lookup(PDFName.of('DescendantFonts'), PDFArray).lookup(0, PDFDict);
      descendant.lookup(PDFName.of('FontDescriptor'), PDFDict).set(PDFName.of('FontFile3'), fontPageStream(doc, 'x'));
      return { Font: { F1: font } };
    });
    expect(result).toMatchObject({ kind: 'font_glyph_unreadable', ...refused });
  });
});

describe('an outline pdf.js sends is read as a path or not at all', () => {
  it('reads the box of what is drawn, not of a lone move', () => {
    expect(pdfjsPathBox('M0.1 0L0.9 0L0.9 0.7Z')).toEqual([0.1, 0, 0.9, 0.7]);
    expect(pdfjsPathBox('M0.1 0C0.2 1 0.3 -1e-7 0.5 0.5Q0.6 0.6 0.7 0.7Z')).toEqual([0.1, -1e-7, 0.7, 1]);
    expect(pdfjsPathBox('M5 5Z')).toBeNull();
    expect(pdfjsPathBox('')).toBeNull();
    expect(pdfjsPathBox('Z')).toBeNull();
  });

  it('does not read a path with anything that is not a number', () => {
    expect(pdfjsPathBox('M0.1 0LNaN 0Z')).toBeUndefined();
    expect(pdfjsPathBox('M0.1 0L0.9Z')).toBeUndefined();
    expect(pdfjsPathBox('0.1 0L0.9 0Z')).toBeUndefined();
  });
});

describe('a stored copy with such a font is refused at seal time', () => {
  /** A canonical copy of `original` as an older canonicalizer wrote it, with no font check. */
  async function olderCopy(original: Uint8Array): Promise<Uint8Array> {
    const source = await PDFDocument.load(original);
    isolatePageContents(source, pageTreeLeaves(source, { mode: 'source', maxPages: 10 }));
    const drawn = await PDFDocument.create({ updateMetadata: false });
    await appendUprightPages(drawn, source.getPages());
    const out = await PDFDocument.create({ updateMetadata: false });
    for (const page of await out.copyPages(drawn, drawn.getPageIndices())) out.addPage(page);
    return out.save({ useObjectStreams: false });
  }

  function seal(bytes: Uint8Array, contentChecked?: boolean): Promise<Uint8Array> {
    const input: SealRenderInput = {
      fieldFont: 'sans',
      items: [{
        bytes, ...(contentChecked ? { contentChecked } : {}),
        fields: [{ type: 'SIGNATURE', page: 1, x: 0.1, y: 0.1, w: 0.3, h: 0.1, value: null, recipientId: 'r1' }],
      }],
      recipients: [{
        id: 'r1', name: 'Alice', email: 'alice@example.com',
        signatures: [{ imagePngBase64: solidPng(0, 0, 0, 8).toString('base64'), typedSignature: null, fieldId: 'f1' }],
      }],
      fieldsById: { f1: { type: 'SIGNATURE' } },
      auditPage: {
        id: 'e1', title: 'T', createdBy: null, org: null,
        items: [{ title: 'd.pdf', documentFile: { sha256: '0'.repeat(64) }, canonicalSha256: '1'.repeat(64) }],
        recipients: [], fields: [], auditEvents: [],
      },
    };
    return renderSealedEnvelope(input, vi.fn(async () => new TextEncoder().encode('{}')));
  }

  it.each([
    ['a CFF glyph pdf.js empties', show('(B)'), cff([-107, 'callsubr', 'endchar'], chain(11, 107, type2Box()))],
    ['a TrueType glyph its repair empties', show('<0002>'), trueType([trueTypeComposite(1, -2)])],
    ['text that clips in a font that is not embedded', 'q BT 7 Tr /F1 600 Tf 1 0 0 1 20 200 Tm (W) Tj ET 0 g 0 0 600 800 re f Q',
      (doc: PDFDocument) => ({ Font: { F1: helveticaFont(doc) } })],
  ] as Array<[string, string, Fonts]>)('%s', async (_name, content, resources) => {
    const stored = await olderCopy(await fontPagePdf(content, resources));
    const err = await seal(stored).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SealedContentStructureError);
    expect((err as Error).message).toBe(PDFJS_CONTENT_SEAL_MESSAGE);
  });

  it('seals an older copy whose fonts the viewers read alike', async () => {
    const stored = await olderCopy(await fontPagePdf(`${show('(AB)')} q BT 7 Tr /F2 100 Tf 100 300 Td (A) Tj ET Q`, (doc) => ({
      Font: { F1: type1CFont(doc, cffFont([[...type2Box(), 'endchar'], [...type2Box([300, 300, 400, 400]), 'endchar']])), F2: boxTextFont(doc) },
    })));
    expect((await seal(stored)).length).toBeGreaterThan(stored.length);
  });
});
