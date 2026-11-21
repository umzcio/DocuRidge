/**
 * The font rules of the pdf.js check (pdfjs-font-check.ts): a shown glyph
 * pdf.js draws otherwise than its font program does in the viewers built on
 * FreeType, and text that clips in a font pdf.js has no outlines for, are
 * refused at upload and at seal time; fonts the viewers read alike are not.
 *
 * What FreeType draws for each program here was checked against PDFium 151
 * (pypdfium2); the reader tests (font-*.test.ts) pin it.
 */
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFString, type PDFRef } from 'pdf-lib';
import { canonicalizeUploadedPdf } from './canonicalize';
import { SealedContentStructureError } from './page-tree';
import { PDFJS_CHARSTRING_OPERANDS_SHORT, PdfjsContentError, assertPdfjsDrawsAllContent } from './pdfjs-content-check';
import { pdfjsPathBox } from './pdfjs-font-check';
import {
  TYPE1_CLEAR_TEXT, TYPE1_PRIVATE_END, TYPE1_PRIVATE_START, boxTextFont, cffFont, cidCffFont, cidCffFontDict, cidTrueTypeFont, fontPagePdf,
  fontPageStream, helveticaFont, simpleTrueTypeFont, trueTypeBox, trueTypeComposite, trueTypeFont, type1Box, type1CFont, type1CharStrings, type1Font,
  type1FontDict, type1Hex, type1Program, type2Box, type Charstring,
} from './__fixtures__/font-programs';
import { olderCopy, sealOne } from './__fixtures__/stored-copy';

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

describe('a Type 1 program whose encrypted part is in hexadecimal is compared like any other', () => {
  // Ghostscript embeds a Type 1 font so in a PDF 1.1 file.
  const hex = (glyph: Charstring, options?: Parameters<typeof type1Hex>[1]): Fonts => (doc) => ({
    Font: {
      F1: type1FontDict(doc, type1Hex(type1Font({ '.notdef': [0, 500, 'hsbw', 'endchar'], A: [...type1Box(), 'endchar'], B: glyph }), options)),
    },
  });
  const small: Charstring = [...type1Box([300, 300, 400, 400]), 'endchar'];

  it('accepts one both viewers read alike', async () => {
    expect(await verdict(show('(AB)'), hex(small))).toMatchObject(accepted);
    expect(await verdict(show('(AB)'), hex(small, { lower: true, wrap: 77 }))).toMatchObject(accepted);
  });

  it('refuses a glyph pdf.js empties where FreeType draws it', async () => {
    const result = await verdict(show('(B)'), hex([0, 1000, 'hsbw', 'hlineto', ...type1Box().slice(3), 'endchar']));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
  });

  it('refuses a part FreeType stops reading where pdf.js reads on', async () => {
    const result = await verdict(show('(A)'), hex(small, { mark: (digits) => `${digits.slice(0, 200)}x${digits.slice(200)}` }));
    expect(result).toMatchObject({ kind: 'font_glyph_unreadable', ...refused });
  });

  it('refuses a part FreeType reads as hexadecimal and pdf.js as binary', async () => {
    // Four digits to a line: FreeType asks for four at the start, pdf.js for eight.
    const result = await verdict(show('(A)'), hex(small, { wrap: 4 }));
    expect(result).toMatchObject(refused);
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

  // The allowance does not grow with the outline: 96 runs along the
  // rectangle's top edge and back add 154 ems of outline and no area.
  // pdf.js 0.00 in the hole, PDFium 1.00, for text that fills and text that clips.
  const runs = (trips: number): Charstring => {
    const out: Charstring = [];
    for (let done = 0; done < trips; done += 12) {
      for (let i = 0; i < Math.min(12, trips - done); i++) out.push(800, 0, -800, 0);
      out.push('rlineto');
    }
    return out;
  };
  const padded = (...second: Charstring): Charstring =>
    [...stems, 'hstemhm', ...stems, 'hintmask', Uint8Array.of(0xff), ...type2Box(), ...runs(96), ...second, ...hole];

  it.each([
    ['filled', show('(B)')],
    ['shown as a clip', 'q BT 7 Tr /F1 100 Tf 1 0 0 1 100 500 Tm (B) Tj ET 0 g 0 0 600 800 re f Q'],
  ])('however much outline that encloses nothing the glyph carries, %s', async (_name, content) => {
    const result = await verdict(content, cff(padded(1, 2, 'hintmask', Uint8Array.of(14, 14))));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/fill different shapes, 0\.1\d+ of an em square apart/);
    expect(await verdict(content, cff(padded('hintmask', Uint8Array.of(0xff))))).toMatchObject(accepted);
  });

  // pdf.js's outline ends a `flex1` curve level with its fifth point,
  // FreeType level with its start: the rest of the contour is 6 units to
  // one side, a sliver 0.006 em across down the glyph's right side.
  // FontAwesome's icons hold such curves, and their slivers are accepted.
  it('accepts a sliver along an edge, as pdf.js\'s reading of `flex1` leaves one', async () => {
    const flexed: Charstring = [100, 0, 'rmoveto', 800, 0, 'rlineto', 0, 100, 1, 100, 1, 100, 1, 100, 1, 100, 100, 'flex1', -800, 0, 'rlineto', 'endchar'];
    const result = await verdict(show('(B)'), cff(flexed));
    expect(result).toMatchObject(accepted);
    // The same curve with a fifth point 60 units out is no sliver.
    const far: Charstring = [100, 0, 'rmoveto', 800, 0, 'rlineto', 0, 100, 15, 100, 15, 100, 15, 100, 15, 100, 100, 'flex1', -800, 0, 'rlineto', 'endchar'];
    expect(await verdict(show('(B)'), cff(far))).toMatchObject({ kind: 'font_glyph_differs', ...refused });
  });

  // The same reading over a long outline: FontAwesome's icon 644, as
  // Ghostscript rewrites the font, is 0.008 em to one side along enough
  // contour to add up to 0.046 of an em square. Here a level `flex1` whose
  // fifth point is `lift` units up, then five bars, which pdf.js draws that
  // much higher: every point `lift` thousandths of an em from its twin.
  const lifted = (lift: number, bars = 5): Charstring => {
    const out: Charstring = [100, 0, 'rmoveto', 100, 0, 100, 0, 100, 0, 100, 0, 100, lift, 300, 'flex1', 0, 60, 'rlineto', -800, 0, 'rlineto'];
    for (let i = 0; i < bars; i++) out.push(0, i === 0 ? 100 : 40, 'rmoveto', 800, 0, 'rlineto', 0, 60, 'rlineto', -800, 0, 'rlineto');
    return [...out, 'endchar'];
  };

  it('accepts what is proven to be that reading, however long the outline it moves', async () => {
    const result = await verdict(show('(B)'), cff(lifted(8)));
    expect(result).toMatchObject(accepted);
  });

  it('but not when it moves the outline further than a sliver is wide', async () => {
    const result = await verdict(show('(B)'), cff(lifted(12, 2)));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/fill different shapes/);
  });

  it('nor past what such a reading may add up to', async () => {
    // Thirty bars 0.01 em high, each moved by most of its height.
    const out: Charstring = [100, 0, 'rmoveto', 100, 0, 100, 0, 100, 0, 100, 0, 100, 8, 300, 'flex1', 0, 10, 'rlineto', -800, 0, 'rlineto'];
    for (let i = 0; i < 9; i++) {
      out.push(0, 10, 'rmoveto');
      for (let k = 0; k < 3; k++) out.push(800, 0, 0, 10, -800, 0, 0, 10, 'rlineto');
    }
    const result = await verdict(show('(B)'), cff([...out, 'endchar']));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
  });

  it('nor for text pdf.js draws from its own outline, which is where it reads the curve so', async () => {
    const clip = (size: number) => `q BT 7 Tr /F1 ${size} Tf 1 0 0 1 100 500 Tm (B) Tj ET 0 g 0 0 600 800 re f Q`;
    expect(await verdict(clip(100), cff(lifted(8)))).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    // The sliver alone, 0.008 em across, is on the page there: accepted at
    // text size, where it is a twelfth of a point, and not at 100 points.
    expect(await verdict(clip(10), cff(lifted(8, 0)))).toMatchObject(accepted);
    expect(await verdict(clip(100), cff(lifted(8, 0)))).toMatchObject({ kind: 'font_glyph_differs', ...refused });
  });

  it('but not thin slats that add up to more than a sliver', async () => {
    // Twelve slats 0.004 em high across the rectangle, cut by pdf.js alone: 0.0384 of an em square.
    const slats: Charstring = [];
    for (let i = 0; i < 12; i++) slats.push(i === 0 ? 0 : 0, i === 0 ? -600 : 46, 'rmoveto', 0, 4, 'rlineto', 800, 0, 'rlineto', 0, -4, 'rlineto', -800, 0, 'rlineto');
    const blinds: Charstring = [...stems, 'hstemhm', ...stems, 'hintmask', Uint8Array.of(0xff), ...type2Box(), 1, 2, 'hintmask', Uint8Array.of(14, 14), ...slats, 'endchar'];
    const result = await verdict(show('(B)'), cff(blinds));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
  });

  // Nor does it depend on where the difference lies: a glyph 8 ems tall
  // with a hole 0.15 em high, which 48 lines through the glyph passed over.
  it('wherever in a tall glyph the difference lies', async () => {
    const TALL = [100, 0, 900, 8000] as const;
    const low: Charstring = [100, 260 - 8000, 'rmoveto', 0, 150, 'rlineto', 600, 0, 'rlineto', 0, -150, 'rlineto', 'endchar'];
    const tall = (...second: Charstring): Charstring =>
      [...stems, 'hstemhm', ...stems, 'hintmask', Uint8Array.of(0xff), ...type2Box(TALL), ...second, ...low];
    const content = '0 g BT /F1 60 Tf 1 0 0 1 100 100 Tm (B) Tj ET';
    const result = await verdict(content, cff(tall(1, 2, 'hintmask', Uint8Array.of(14, 14))));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/fill different shapes, 0\.09\d* of an em square apart/);
    expect(await verdict(content, cff(tall('hintmask', Uint8Array.of(0xff))))).toMatchObject(accepted);
    expect(await verdict(content, cff([...type2Box(TALL), 'endchar']))).toMatchObject(accepted);
  });
});

describe('a difference is measured at the size the glyph is shown', () => {
  // The tolerances are fractions of an em. A hole 0.03 em a side, which
  // pdf.js cuts and FreeType does not (see above), is inside them: a third
  // of a point across at 10 points, and 90 points across at 3000.
  const stems = new Array<number>(8).fill(10);
  const holed: Charstring = [...stems, 'hstemhm', ...stems, 'hintmask', Uint8Array.of(0xff), ...type2Box(), 1, 2, 'hintmask', Uint8Array.of(14, 14),
    300, -400, 'rmoveto', 0, 30, 'rlineto', 30, 0, 'rlineto', 0, -30, 'rlineto', 'endchar'];
  const form = (doc: PDFDocument, content: string, extra: Record<string, unknown> = {}) => fontPageStream(doc, content, {
    Type: 'XObject', Subtype: 'Form', BBox: [-10000, -10000, 10000, 10000], Resources: cff(holed)(doc), ...extra,
  });
  const fonts: Fonts = (doc) => ({
    ...cff(holed)(doc),
    XObject: { Fx: form(doc, 'BT /F1 10 Tf (B) Tj ET', { Matrix: [250, 0, 0, 250, 0, 0] }), Fy: form(doc, 'BT /F1 10 Tf (B) Tj ET') },
    Pattern: { P0: fontPageStream(doc, 'BT /F1 10 Tf (B) Tj ET', {
      Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 10, 10], XStep: 10, YStep: 10, Matrix: [250, 0, 0, 250, 0, 0], Resources: cff(holed)(doc),
    }) },
    ExtGState: { G1: { Type: 'ExtGState', Font: [(cff(holed)(doc).Font as { F1: PDFRef }).F1, 3000] } },
  });

  it('accepts the glyph at 10 points', async () => {
    expect(await verdict('0 g BT /F1 10 Tf 1 0 0 1 100 500 Tm (B) Tj ET', fonts)).toMatchObject(accepted);
  });

  it.each([
    ['at 3000 points', '0 g BT /F1 3000 Tf 1 0 0 1 -1000 -600 Tm (B) Tj ET'],
    ['at 10 points through a text matrix that enlarges it 300 times', '0 g BT /F1 10 Tf 300 0 0 300 -1000 -600 Tm (B) Tj ET'],
    ['at 10 points under a `cm` that enlarges it', '0 g 300 0 0 300 0 0 cm BT /F1 10 Tf (B) Tj ET'],
    ['at 10 points under a `cm` that enlarges it one way only', '0 g 1 0 0 300 0 0 cm BT /F1 10 Tf (B) Tj ET'],
    ['at 10 points stretched 300 times by `Tz`', '0 g BT 30000 Tz /F1 10 Tf (B) Tj ET'],
    ['at 10 points in a form whose /Matrix enlarges it', '0 g /Fx Do'],
    ['at 10 points in a form drawn under a `cm` that enlarges it', '0 g q 300 0 0 300 0 0 cm /Fy Do Q'],
    ['at 10 points in a pattern cell whose /Matrix enlarges it', '/Pattern cs /P0 scn 0 0 600 800 re f'],
    ['at a size an ExtGState sets', '0 g /G1 gs BT 1 0 0 1 -1000 -600 Tm (B) Tj ET'],
    ['at one size it passes at and then at one it does not', '0 g BT /F1 10 Tf (B) Tj /F1 3000 Tf 1 0 0 1 -1000 -600 Tm (B) Tj ET'],
  ])('refuses it %s', async (_name, content) => {
    const result = await verdict(content, fonts);
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/fill different shapes/);
  });

  // The size is followed however large it is: past the largest a page holds the tolerances do not stop shrinking.
  it('refuses a far smaller hole once the glyph is shown a million points high', async () => {
    // A hole 0.015 of a unit a side, in 16.16 operands: under the tolerance at 20000 points, the most
    // a glyph was once taken to be shown at, and 15 points across at a million.
    const side = Uint8Array.of(255, 0, 0, 3, 215);
    const back = Uint8Array.of(255, 255, 255, 252, 41);
    const fine: Charstring = [...stems, 'hstemhm', ...stems, 'hintmask', Uint8Array.of(0xff), ...type2Box(), 1, 2, 'hintmask', Uint8Array.of(14, 14),
      300, -400, 'rmoveto', 0, side, 'rlineto', side, 0, 'rlineto', 0, back, 'rlineto', 'endchar'];
    expect(await verdict('0 g BT /F1 20000 Tf 1 0 0 1 -8000000 -8000000 Tm (B) Tj ET', cff(fine))).toMatchObject(accepted);
    const result = await verdict('0 g BT /F1 1000000 Tf 1 0 0 1 -400000 -300000 Tm (B) Tj ET', cff(fine));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/fill different shapes/);
  });

  it('accepts a glyph both read alike at any size', async () => {
    expect(await verdict('0 g BT /F1 3000 Tf 1 0 0 1 -1000 -600 Tm (A) Tj ET', fonts)).toMatchObject(accepted);
    expect(await verdict('0 g 300 0 0 300 0 0 cm BT /F1 10 Tf (A) Tj ET', fonts)).toMatchObject(accepted);
  });

  it('accepts the glyph shown small under a `cm` that a `Q` has dropped', async () => {
    expect(await verdict('0 g q 300 0 0 300 0 0 cm Q BT /F1 10 Tf 1 0 0 1 100 500 Tm (B) Tj ET', fonts)).toMatchObject(accepted);
    expect(await verdict('0 g BT /F1 10 Tf 300 0 0 300 0 0 Tm ET BT 1 0 0 1 100 500 Tm (B) Tj ET', fonts)).toMatchObject(accepted);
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

  it('a composite of such a glyph, whose own bytes pdf.js keeps', async () => {
    // Glyph 2 is the composite pdf.js empties; glyph 3 is a composite of it, copied as it is and empty for want of its component.
    const result = await verdict(show('<0003>'), trueType([trueTypeComposite(1, -2), trueTypeComposite(2)]));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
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

  // What Word writes with a font whose hinting pdf.js gives up on: its
  // repair empties a glyph no page shows, and the pages show a space, a
  // code pdf.js has no glyph for in any TrueType font.
  const simple = (glyphs: Uint8Array[], cmap: Record<number, number>): Fonts => (doc) =>
    ({ Font: { F1: simpleTrueTypeFont(doc, trueTypeFont([EMPTY, trueTypeBox(), ...glyphs], { cmap })) } });
  /** One contour of one point, as fonts hold for a mark's anchor: an outline, and nothing to fill. */
  const POINT = Uint8Array.of(0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x31, 0);

  it('accepts a space in a font where the repair emptied a glyph no page shows', async () => {
    expect(await verdict(show('<000100030001>'), trueType([trueTypeComposite(1, -2), EMPTY]))).toMatchObject(accepted);
    expect(await verdict(show('(A A)'), simple([trueTypeComposite(1, -2), EMPTY], { 65: 1, 66: 2, 32: 3 }))).toMatchObject(accepted);
    expect(await verdict(show('<000100030001>'), trueType([POINT, EMPTY]))).toMatchObject(accepted);
    expect(await verdict(show('(A A)'), simple([POINT, EMPTY], { 65: 1, 66: 2, 32: 3 }))).toMatchObject(accepted);
  });

  it('a code of a simple font whose glyph the repair emptied, though glyph 0 is empty', async () => {
    const result = await verdict(show('(A B)'), simple([trueTypeComposite(1, -2), EMPTY], { 65: 1, 66: 2, 32: 3 }));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/no glyph for a shown code of a truetype font, where other viewers draw a glyph pdf\.js's repair emptied/);
  });

  it('a code of such a font that its cmap does not map: a viewer may find its glyph by name, and pdf.js may have emptied that one', async () => {
    const result = await verdict(show('(A C)'), simple([trueTypeComposite(1, -2), EMPTY], { 65: 1, 66: 2, 32: 3 }));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(await verdict(show('(A C)'), simple([trueTypeBox([300, 300, 400, 400]), EMPTY], { 65: 1, 66: 2, 32: 3 }))).toMatchObject(accepted);
  });
});

describe('a shown code pdf.js has no glyph for is refused when the font program gives other viewers one to draw', () => {
  // pdf.js draws nothing for such a code. FreeType gives a code the font
  // does not map glyph 0, which PDFium and poppler draw: with a simple
  // TrueType font whose glyph 0 is the box, pdf.js 0 dark pixels, PDFium
  // 5,600. But a code mapped to a glyph with no outline, a space, is one
  // pdf.js leaves without a glyph too, in most real files.
  const SMALL = [300, 300, 400, 400] as const;
  const simple = (glyphs: Uint8Array[], options: Parameters<typeof trueTypeFont>[1]): Fonts => (doc) =>
    ({ Font: { F1: simpleTrueTypeFont(doc, trueTypeFont(glyphs, options)) } });

  it('a code a simple TrueType font does not map, where glyph 0 has an outline', async () => {
    const result = await verdict(show('(AB)'), simple([trueTypeBox(), trueTypeBox(SMALL)], { cmap: { 65: 1 } }));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/no glyph for a shown code of a truetype font, where other viewers draw the font's glyph 0/);
  });

  it('accepts one where glyph 0 is empty, and a code mapped to a glyph with no outline whatever glyph 0 is', async () => {
    expect(await verdict(show('(AB)'), simple([EMPTY, trueTypeBox(SMALL)], { cmap: { 65: 1 } }))).toMatchObject(accepted);
    expect(await verdict(show('(A B)'), simple([trueTypeBox(), trueTypeBox(SMALL), EMPTY], { cmap: { 65: 1, 66: 1, 32: 2 } }))).toMatchObject(accepted);
  });

  it('a code only one of two cmap subtables maps to an empty glyph: a viewer that reads the other draws glyph 0', async () => {
    const glyphs = [trueTypeBox(), trueTypeBox(SMALL), EMPTY];
    const result = await verdict(show('(A A)'), simple(glyphs, { cmap: { 65: 1, 32: 2 }, macCmap: { 65: 1 } }));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(await verdict(show('(A A)'), simple(glyphs, { cmap: { 65: 1, 32: 2 }, macCmap: { 65: 1, 32: 2 } }))).toMatchObject(accepted);
  });

  it('a CID whose glyph, through /CIDToGIDMap, has an outline pdf.js does not show', async () => {
    // pdf.js maps a CID to the glyph the map gives it, so a code is only without a glyph when that glyph is empty or past the last.
    const glyphs = [trueTypeBox(), trueTypeBox(SMALL), EMPTY];
    const mapped = (map: number[]): Fonts => (doc) => ({ Font: { F1: cidTrueTypeFont(doc, trueTypeFont(glyphs), map) } });
    expect(await verdict(show('<00010002>'), mapped([0, 1, 2]))).toMatchObject(accepted);
    expect(await verdict(show('<00010002>'), mapped([0, 1, 9]))).toMatchObject(accepted);
    // A code past the end of the map: viewers need not agree what it shows.
    expect(await verdict(show('<00010005>'), mapped([0, 1, 2]))).toMatchObject({ kind: 'font_glyph_unreadable', ...refused });
  });

  it('accepts a CID past the last glyph, and one a CID-keyed CFF program leaves out of its charset', async () => {
    expect(await verdict(show('<00010002>'), trueType([EMPTY]))).toMatchObject(accepted);
    const keyed: Fonts = (doc) => ({ Font: { F1: cidCffFontDict(doc, cidCffFont([[...type2Box(), 'endchar']])) } });
    expect(await verdict(show('<00010005>'), keyed)).toMatchObject(accepted);
  });

  // A Type 1 program without `.notdef`: FreeType adds an empty one, which
  // a code naming no glyph gets. pdf.js draws the program's first glyph
  // for such a code: 100 dark pixels for `(C)` here, PDFium none.
  const type1Without = (glyphs: Record<string, Charstring>): Fonts => (doc) => ({ Font: { F1: type1FontDict(doc, type1Font(glyphs)) } });
  const A: Charstring = [...type1Box(SMALL), 'endchar'];
  const B: Charstring = [...type1Box(), 'endchar'];

  it('a code that names no glyph of a Type 1 program with no .notdef, for which pdf.js draws its first glyph', async () => {
    const result = await verdict(show('(AC)'), type1Without({ A, B }));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/names none in a Type 1 font with no \.notdef/);
  });

  it('accepts the codes that name its glyphs, and a code that names none when the program has a .notdef both draw', async () => {
    expect(await verdict(show('(AB)'), type1Without({ A, B }))).toMatchObject(accepted);
    expect(await verdict(show('(AC)'), type1Without({ '.notdef': B, A }))).toMatchObject(accepted);
  });

  it('at seal time, in a copy an earlier version stored', async () => {
    const stored = await olderCopy(await fontPagePdf(show('(AB)'), simple([trueTypeBox(), trueTypeBox(SMALL)], { cmap: { 65: 1 } })));
    await expect(sealOne(stored)).rejects.toBeInstanceOf(SealedContentStructureError);
  });
});

// Both viewers find a simple TrueType font's glyphs through its `cmap`,
// each by rules of its own: which subtable, and under which key. Each case
// here was drawn by PDFium (pypdfium2) as told, and by pdf.js 4.10.38 in
// Chromium the other way.
describe('a code of a simple TrueType font must find one glyph in pdf.js and in PDFium', () => {
  const SMALL = [100, 0, 300, 200] as const;
  const BIG = trueTypeBox();
  type Subtables = NonNullable<Parameters<typeof trueTypeFont>[1]>['subtables'];
  const font = (glyphs: Uint8Array[], subtables: Subtables, over: Parameters<typeof simpleTrueTypeFont>[2] = {}, names?: Record<number, string>): Fonts => (doc) =>
    ({ Font: { F1: simpleTrueTypeFont(doc, trueTypeFont(glyphs, { subtables, ...(names ? { names } : {}) }), over) } });
  const SYMBOLIC = { flags: 4, encoding: null };

  it.each<[string, string, Fonts, RegExp]>([
    // PDFium reads a symbol subtable under the code in F100 and F200 as well as F000; pdf.js folds only F000.
    ['a symbolic font whose glyph is at F100 + the code', '(A)', font([EMPTY, BIG], [{ platform: 3, encoding: 0, map: { 0xf141: 1 } }], SYMBOLIC), /no glyph for a shown code/],
    ['one whose glyph is at F200 + the code', '(A)', font([EMPTY, BIG], [{ platform: 3, encoding: 0, map: { 0xf241: 1 } }], SYMBOLIC), /no glyph for a shown code/],
    // Both read a Macintosh subtable under the Mac OS Roman code of the name's character: 0x8E for eacute, which is unmapped, so PDFium draws glyph 0.
    ['a font whose Macintosh subtable holds an empty glyph at the code and none at the name\'s', '(\\351)',
      font([BIG, EMPTY], [{ platform: 1, encoding: 0, map: { 0xe9: 1 } }]), /no glyph for a shown code/],
    // The name's glyph is not in the subtable: PDFium reads it again under what /ToUnicode gives the code.
    ['a font whose /ToUnicode leads PDFium to a glyph the name does not', '(A)',
      font([EMPTY, BIG], [{ platform: 3, encoding: 1, map: { 0x42: 1 } }], { toUnicode: { 0x41: 0x42 } }), /no glyph for a shown code/],
    // A symbolic font that names /WinAnsiEncoding: pdf.js reads the subtable under the code, PDFium under the name's character.
    ['a symbolic font in /WinAnsiEncoding with an empty glyph at the code and another at the name\'s character', '(\\200)',
      font([EMPTY, BIG, EMPTY], [{ platform: 3, encoding: 1, map: { 0x80: 2, 0x20ac: 1 } }], { flags: 4 }), /no glyph for a shown code/],
    ['the same with a small glyph at the code and a large one at the name\'s character', '(\\200)',
      font([EMPTY, BIG, trueTypeBox(SMALL)], [{ platform: 3, encoding: 1, map: { 0x80: 2, 0x20ac: 1 } }], { flags: 4 }), /PDFium's own lookup finds another glyph/],
    ['the same the other way round', '(\\200)',
      font([EMPTY, BIG, trueTypeBox(SMALL)], [{ platform: 3, encoding: 1, map: { 0x80: 1, 0x20ac: 2 } }], { flags: 4 }), /PDFium's own lookup finds another glyph/],
    // FreeType makes a Unicode subtable of the glyph names of a program that has none, and PDFium reads that one.
    ['a font whose glyph names give the code another glyph than its Macintosh subtable', '(A)',
      font([EMPTY, BIG, trueTypeBox(SMALL)], [{ platform: 1, encoding: 0, map: { 0x41: 1 } }], {}, { 2: 'A' }), /PDFium's own lookup finds another glyph/],
    // PDFium reads a TrueType program under another /Subtype by that kind of font's rules.
    ['a TrueType program in a /Type1 font dictionary', '(A)', font([EMPTY, BIG], [{ platform: 3, encoding: 1, map: { 0x41: 1 } }], { subtype: 'Type1' }), /not \/TrueType/],
  ])('refuses %s', async (_name, text, resources, detail) => {
    const result = await verdict(show(text), resources);
    expect(result).toMatchObject(refused);
    expect(result.detail).toMatch(detail);
    expect(await sealOne(await olderCopy(result.bytes)).catch((e: unknown) => e)).toBeInstanceOf(SealedContentStructureError);
  });

  it.each<[string, string, Fonts]>([
    ['a symbolic font whose glyph is at F000 + the code, which both fold', '(A)', font([EMPTY, BIG], [{ platform: 3, encoding: 0, map: { 0xf041: 1 } }], SYMBOLIC)],
    ['a symbolic font whose glyph is at the code', '(A)', font([EMPTY, BIG], [{ platform: 3, encoding: 0, map: { 0x41: 1 } }], SYMBOLIC)],
    ['a font whose Macintosh subtable holds the glyph at the name\'s Mac OS Roman code', '(\\351)', font([EMPTY, BIG], [{ platform: 1, encoding: 0, map: { 0x8e: 1 } }])],
    // macOS writes these: /MacRomanEncoding over a Macintosh subtable, the glyphs named in `post`.
    ['a font in /MacRomanEncoding whose glyph names and Macintosh subtable agree', '(A\\216)',
      font([EMPTY, BIG, trueTypeBox(SMALL)], [{ platform: 1, encoding: 0, map: { 0x41: 1, 0x8e: 2 } }], { encoding: 'MacRomanEncoding' }, { 1: 'A', 2: 'eacute' })],
    ['a font whose /ToUnicode gives the code the character its name stands for', '(A)',
      font([EMPTY, BIG], [{ platform: 3, encoding: 1, map: { 0x41: 1 } }], { toUnicode: { 0x41: 0x41 } })],
    ['a font with no glyph for the code, by its name or by /ToUnicode, and an empty glyph 0', '(AB)',
      font([EMPTY, BIG], [{ platform: 3, encoding: 1, map: { 0x41: 1 } }], { toUnicode: { 0x41: 0x41, 0x42: 0x43 } })],
    ['a symbolic font in /WinAnsiEncoding whose code and name\'s character give one glyph', '(\\200A)',
      font([EMPTY, BIG], [{ platform: 3, encoding: 1, map: { 0x80: 1, 0x20ac: 1, 0x41: 1 } }], { flags: 4 })],
    ['two glyphs of one outline where the two viewers part', '(\\200)',
      font([EMPTY, BIG, BIG], [{ platform: 3, encoding: 1, map: { 0x80: 2, 0x20ac: 1 } }], { flags: 4 })],
    ['a symbolic font with no /Encoding and a Unicode subtable, read under the code by both', '(A)', font([EMPTY, BIG], [{ platform: 3, encoding: 1, map: { 0x41: 1 } }], SYMBOLIC)],
    ['a nonsymbolic font with /Differences that name the glyph', '(A)',
      font([EMPTY, BIG], [{ platform: 3, encoding: 1, map: { 0x20ac: 1 } }], { encoding: { Type: 'Encoding', BaseEncoding: 'WinAnsiEncoding', Differences: [65, 'Euro'] } })],
  ])('accepts %s', async (_name, text, resources) => {
    expect(await verdict(show(text), resources)).toMatchObject(accepted);
  });
});

describe('painting under a clip of text in a font pdf.js has no outlines for is refused', () => {
  /** Clip to a large glyph, then fill the page: pdf.js clips everything away, PDFium fills the glyph. */
  const CLIP = 'q BT 7 Tr /F1 600 Tf 1 0 0 1 20 200 Tm (W) Tj ET 0 g 0 0 600 800 re f Q';
  const junk = (doc: PDFDocument, file = 'A'.repeat(400)): PDFRef => doc.context.register(doc.context.obj({
    Type: 'Font', Subtype: 'TrueType', BaseFont: 'Junk', FirstChar: 87, LastChar: 87, Widths: [944], Encoding: 'WinAnsiEncoding',
    FontDescriptor: doc.context.register(doc.context.obj({
      Type: 'FontDescriptor', FontName: 'Junk', Flags: 32, FontBBox: [0, -200, 1000, 800], ItalicAngle: 0, Ascent: 800, Descent: -200,
      CapHeight: 700, StemV: 80, FontFile2: fontPageStream(doc, file),
    } as never)),
  } as never));

  it.each([
    ['a font that is not embedded', (doc: PDFDocument) => ({ Font: { F1: helveticaFont(doc) } })],
    ['an embedded font pdf.js falls back from', (doc: PDFDocument) => ({ Font: { F1: junk(doc) } })],
  ] as Array<[string, Fonts]>)('%s', async (_name, resources) => {
    expect(await verdict(CLIP, resources)).toMatchObject({ kind: 'clip_text_without_outlines', ...refused });
  });

  it.each(['4', '5', '6', '7'])('in mode %s', async (mode) => {
    const result = await verdict(`BT ${mode} Tr /F1 10 Tf (W) Tj ET 0 0 10 10 re f`, (doc) => ({ Font: { F1: helveticaFont(doc) } }));
    expect(result).toMatchObject({ kind: 'clip_text_without_outlines', ...refused });
  });

  it.each([
    ['a fill', '0 0 600 800 re f'],
    ['a stroke', '0 0 600 800 re S'],
    ['text', 'BT 0 Tr /F1 10 Tf (W) Tj ET'],
    ['a shading', '/Sh0 sh'],
    ['a fill inside a nested state', 'q 0 0 600 800 re f Q'],
  ])('by %s', async (_name, painted) => {
    const result = await verdict(`q BT 7 Tr /F1 600 Tf 1 0 0 1 20 200 Tm (W) Tj ET 0 g ${painted} Q`, (doc) => ({
      Font: { F1: helveticaFont(doc) },
      Shading: { Sh0: { ShadingType: 2, ColorSpace: 'DeviceGray', Coords: [0, 0, 600, 0], Function: { FunctionType: 2, Domain: [0, 1], C0: [0], C1: [0], N: 1 } } },
    }));
    expect(result).toMatchObject({ kind: 'clip_text_without_outlines', ...refused });
  });

  // fpdf2 (`text_mode = 'CLIP'`) and PyMuPDF (`render_mode` 4 to 7) write
  // the text between `q` and `Q` with nothing after it: the clip is dropped
  // before anything is painted, and every viewer draws the same page.
  it.each([
    ['text shown as a clip and dropped at once', 'q BT 7 Tr /F1 12 Tf 30 700 Td (Clip mode text) Tj ET Q 0 g 100 100 200 200 re f'],
    ['with a state saved and restored under the clip', 'q BT 7 Tr /F1 12 Tf 30 700 Td (W) Tj ET q 1 0 0 1 5 5 cm 0 0 10 10 re W n Q Q 0 g 100 100 200 200 re f'],
    ['text that fills and clips, painted before the clip takes hold', 'q BT 4 Tr /F1 12 Tf 30 700 Td (W) Tj 0 Tr (W) Tj ET Q 0 g 100 100 200 200 re f'],
    ['text shown invisibly under the clip', 'q BT 7 Tr /F1 12 Tf 30 700 Td (W) Tj ET BT 3 Tr (W) Tj ET Q 0 g 100 100 200 200 re f'],
  ])('accepts %s', async (_name, content) => {
    const result = await verdict(content, (doc) => ({ Font: { F1: helveticaFont(doc) } }));
    expect(result).toMatchObject(accepted);
  });

  // pdf.js adds a glyph to the clip only when it has one for the code. A
  // text object that shows nothing else sets no clip at all in pdf.js,
  // where PDFium and poppler clip to the outlines they have, which are
  // empty: everything painted next shows on the signing page alone.
  describe('and so is painting under a clip of text pdf.js has no glyph to add to', () => {
    // A simple TrueType font: `A` a rectangle, the space a glyph with no outline, `Z` not mapped (glyph 0 is empty too).
    const spaced: Fonts = (doc) => ({
      Font: { F1: simpleTrueTypeFont(doc, trueTypeFont([EMPTY, trueTypeBox(), EMPTY], { cmap: { 32: 2, 65: 1 } })) },
    });
    const SQUARE = '0 g 100 500 200 200 re f';

    it.each([
      ['a space, which pdf.js unmaps in every TrueType font', `q BT 7 Tr /F1 50 Tf 100 100 Td ( ) Tj ET ${SQUARE} Q`],
      ['a code the font does not map', `q BT 7 Tr /F1 50 Tf 100 100 Td (Z) Tj ET ${SQUARE} Q`],
      ['in a mode that fills and clips', `q BT 4 Tr /F1 50 Tf 100 100 Td ( ) Tj ET ${SQUARE} Q`],
      ['several such codes, with moves between them', `q BT 7 Tr /F1 50 Tf 100 100 Td [( ) -200 (Z ) 30] TJ ET ${SQUARE} Q`],
      ['in a text object after one that did clip', `q BT 7 Tr /F1 5000 Tf -1000 -1000 Td (A) Tj ET BT /F1 50 Tf ( ) Tj ET ${SQUARE} Q`],
      ['a glyph shown at a size of 0, which pdf.js does not show at all', `q BT 7 Tr /F1 0 Tf 100 100 Td (A) Tj ET ${SQUARE} Q`],
      ['inside a form', '/Fx Do'],
    ])('%s', async (_name, content) => {
      const result = await verdict(content, (doc) => ({
        ...spaced(doc),
        XObject: { Fx: fontPageStream(doc, `BT 7 Tr /F1 50 Tf 100 100 Td ( ) Tj ET ${SQUARE}`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Resources: spaced(doc) }) },
      }));
      expect(result).toMatchObject({ kind: 'clip_text_without_outlines', ...refused });
    });

    it.each([
      ['a glyph pdf.js has, which both clip to', `q BT 7 Tr /F1 50 Tf 100 100 Td (A) Tj ET ${SQUARE} Q`],
      ['a space beside such a glyph', `q BT 7 Tr /F1 50 Tf 100 100 Td ( A ) Tj ET ${SQUARE} Q`],
      ['a space in one show and the glyph in the next of the same text object', `q BT 7 Tr /F1 50 Tf 100 100 Td ( ) Tj (A) Tj ET ${SQUARE} Q`],
      ['a space shown as a clip that is dropped before anything is painted', `q BT 7 Tr /F1 50 Tf 100 100 Td ( ) Tj ET Q ${SQUARE}`],
      ['no text at all, an empty string, or moves alone, which no viewer clips to', `q BT 7 Tr /F1 50 Tf 100 100 Td () Tj [100] TJ ET ${SQUARE} Q`],
      ['a space that fills, in a text object of its own', `q BT 7 Tr /F1 50 Tf 100 100 Td (A) Tj ET BT 0 Tr ( ) Tj ET ${SQUARE} Q`],
    ])('accepts %s', async (_name, content) => {
      expect(await verdict(content, spaced)).toMatchObject(accepted);
    });
  });

  it('with the font set by an ExtGState', async () => {
    const result = await verdict('q /G1 gs BT 7 Tr 1 0 0 1 20 200 Tm (W) Tj ET 0 0 600 800 re f Q', (doc) => ({
      ExtGState: { G1: { Type: 'ExtGState', Font: [helveticaFont(doc), 600] } },
    }));
    expect(result).toMatchObject({ kind: 'clip_text_without_outlines', ...refused });
  });

  it('inside a form, which runs in its caller\'s text state', async () => {
    const result = await verdict('BT 7 Tr /F1 10 Tf ET /Fm Do', (doc) => ({
      Font: { F1: helveticaFont(doc) },
      XObject: {
        Fm: fontPageStream(doc, 'q BT 1 0 0 1 20 200 Tm (W) Tj ET 0 0 600 800 re f Q', {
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
          CharProcs: { a: fontPageStream(doc, '1000 0 d0 q BT 7 Tr /H 100 Tf (W) Tj ET 0 0 500 500 re f Q') },
          Encoding: { Type: 'Encoding', Differences: [97, 'a'] }, FirstChar: 97, LastChar: 97, Widths: [1000],
          Resources: { Font: { H: helveticaFont(doc) } },
        } as never),
      },
    }));
    expect((await checked(inGlyph))?.kind).toBe('clip_text_without_outlines');
    const inCell = await fontPagePdf('/Pattern cs /P1 scn 0 0 600 800 re f', (doc) => ({
      Pattern: {
        P1: fontPageStream(doc, 'q BT 7 Tr /H 100 Tf (W) Tj ET 0 0 500 500 re f Q', {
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
    // One whose file is empty, which is no font to any viewer; bytes that
    // are not known to be none are refused with the fonts pdf.js falls back from, below.
    expect(await verdict('BT /F1 10 Tf 100 500 Td (W) Tj ET', (doc) => ({ Font: { F1: junk(doc, '') } }))).toMatchObject(accepted);
    expect(await verdict('BT /F1 10 Tf 100 500 Td 3 Tr (W) Tj ET', (doc) => ({ Font: { F1: junk(doc) } }))).toMatchObject(accepted);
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

describe('a bearing a unit off moves a glyph pdf.js draws from its own outline by more the larger it is shown', () => {
  // Ghostscript writes subsets whose `hmtx` bearing is a unit from the glyph's xMin. FreeType moves the
  // glyph by it; pdf.js, where it clips to text or fills it with a pattern, does not: nothing at 100
  // points, and half the page at 50000, where a clip or a fill then falls beside the one PDFium makes.
  const unitOff: Fonts = (doc) => ({
    Font: { F1: cidTrueTypeFont(doc, trueTypeFont([EMPTY, trueTypeBox()], { bearings: [0, 102] })) },
    Pattern: {
      P1: fontPageStream(doc, '0 g 0 0 1 1 re f', {
        Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 2, 2], XStep: 2, YStep: 2, Resources: {},
      }),
    },
  });

  it.each([
    ['text that clips', 'q BT 7 Tr /F1 100 Tf 100 500 Td <0001> Tj ET Q'],
    ['text filled with a pattern', '/Pattern cs /P1 scn BT /F1 100 Tf 100 500 Td <0001> Tj ET'],
  ])('accepts %s at 100 points, where two units of a thousand are a fifth of a point', async (_name, content) => {
    expect(await verdict(content, unitOff)).toMatchObject(accepted);
  });

  it.each([
    ['text that clips', 'q BT 7 Tr /F1 50000 Tf -5000 -100 Td <0001> Tj ET Q'],
    ['text filled with a pattern', '/Pattern cs /P1 scn BT /F1 50000 Tf -5000 -100 Td <0001> Tj ET'],
    ['text enlarged by a `cm`', 'q 500 0 0 500 0 0 cm /Pattern cs /P1 scn BT /F1 100 Tf -10 -1 Td <0001> Tj ET Q'],
  ])('refuses %s at 50000 points, where they are a hundred points of the page', async (_name, content) => {
    expect(await verdict(content, unitOff)).toMatchObject({ kind: 'font_glyph_differs', ...refused });
  });

  it('still accepts the same text filled plainly at any size: the browser moves the glyph as FreeType does', async () => {
    expect(await verdict('0 g BT /F1 50000 Tf -5000 -100 Td <0001> Tj ET', unitOff)).toMatchObject(accepted);
  });

  // Ghostscript's subset of a font of 1000 units to the em, as it distils a heading Chrome or WeasyPrint
  // filled with a gradient or a pattern: one unit, 0.39 of a point at 390 points and 0.68 at 675. The two
  // viewers then differ in the antialiasing of the glyph's edges and in nothing a reader sees.
  const oneOff: Fonts = (doc) => ({ ...unitOff(doc), Font: { F1: cidTrueTypeFont(doc, trueTypeFont([EMPTY, trueTypeBox()], { bearings: [0, 101] })) } });
  it.each([
    ['text that clips, at 390 points', 'q BT 7 Tr /F1 390 Tf 100 300 Td <0001> Tj ET Q'],
    ['text filled with a pattern, at 390 points', '/Pattern cs /P1 scn BT /F1 390 Tf 100 300 Td <0001> Tj ET'],
    ['text filled with a pattern, at 675 points', '/Pattern cs /P1 scn BT /F1 675 Tf 0 100 Td <0001> Tj ET'],
    ['text filled with a pattern, at 900 pixels through a `cm`', 'q 0.75 0 0 0.75 0 0 cm /Pattern cs /P1 scn BT /F1 900 Tf 0 100 Td <0001> Tj ET Q'],
  ])('accepts a bearing one unit of a thousand off under %s, less than a point of the page', async (_name, content) => {
    expect(await verdict(content, oneOff)).toMatchObject(accepted);
  });

  it.each([
    ['a bearing one unit off at 1200 points', 'q BT 7 Tr /F1 1200 Tf -200 -100 Td <0001> Tj ET Q', oneOff],
    ['a bearing two units off at 675 points', '/Pattern cs /P1 scn BT /F1 675 Tf 0 100 Td <0001> Tj ET', unitOff],
  ])('refuses %s, more than a point of the page', async (_name, content, fonts) => {
    expect(await verdict(content, fonts)).toMatchObject({ kind: 'font_glyph_differs', ...refused });
  });
});

// A simple Type 1 or CFF font finds a glyph by the name its encoding gives
// the code, but PDFium does not always arrive at the name pdf.js does, nor
// stop where the program has no glyph of it.
describe('a code of a simple Type 1 font must find one glyph in pdf.js and in PDFium', () => {
  const BIG: Charstring = [...type1Box(), 'endchar'];
  const SMALL: Charstring = [...type1Box([100, 0, 300, 200]), 'endchar'];
  const NOTDEF: Charstring = [0, 500, 'hsbw', 'endchar'];
  /** A simple font over a Type 1 program of the glyphs `glyphs`, with `over` put over the entries of its dictionary. */
  const named = (glyphs: Record<string, Charstring>, over: Record<string, unknown> = {}, flags?: number): Fonts => (doc) => {
    const ref = type1FontDict(doc, type1Font({ '.notdef': NOTDEF, ...glyphs }));
    const dict = doc.context.lookup(ref, PDFDict);
    for (const [key, value] of Object.entries(over)) {
      if (value === undefined) dict.delete(PDFName.of(key));
      else dict.set(PDFName.of(key), doc.context.obj(value as never));
    }
    dict.set(PDFName.of('FirstChar'), doc.context.obj(0));
    dict.set(PDFName.of('LastChar'), doc.context.obj(255));
    dict.set(PDFName.of('Widths'), doc.context.obj(new Array<number>(256).fill(1000)));
    if (flags !== undefined) doc.context.lookup(dict.get(PDFName.of('FontDescriptor')), PDFDict).set(PDFName.of('Flags'), doc.context.obj(flags));
    return { Font: { F1: ref } };
  };

  // /MacExpertEncoding, given as a name, is /WinAnsiEncoding to PDFium: `1` is `oneoldstyle` to pdf.js and `one` to PDFium.
  it.each<[string, Record<string, Charstring>]>([
    ['the old-style figure in pdf.js and the lining one in PDFium', { one: BIG, oneoldstyle: SMALL }],
    ['nothing in pdf.js, whose glyph is empty, and the lining figure in PDFium', { one: BIG, oneoldstyle: NOTDEF }],
    ['the old-style figure in pdf.js and nothing in PDFium', { oneoldstyle: SMALL }],
  ])('refuses a code under /Encoding /MacExpertEncoding that is %s', async (_name, glyphs) => {
    expect(await verdict(show('(1)'), named(glyphs, { Encoding: 'MacExpertEncoding' }))).toMatchObject({ kind: 'font_glyph_differs', ...refused });
  });

  it('accepts /MacExpertEncoding under an encoding dictionary, which PDFium keeps for a font that is not TrueType', async () => {
    const fonts = named({ one: BIG, oneoldstyle: SMALL }, { Encoding: { Type: 'Encoding', BaseEncoding: 'MacExpertEncoding' } });
    expect(await verdict(show('(1)'), fonts)).toMatchObject(accepted);
  });

  it('accepts a code that /MacExpertEncoding and /WinAnsiEncoding name alike', async () => {
    expect(await verdict(show('(.)'), named({ period: BIG }, { Encoding: 'MacExpertEncoding' }))).toMatchObject(accepted);
  });

  // The program has no glyph of the code's name: pdf.js draws nothing, and PDFium looks the name's
  // character up among the glyph names, as FreeType reads them.
  it.each<[string, string, Fonts]>([
    ['a glyph named `uni0041` under /WinAnsiEncoding', '(A)', named({ uni0041: BIG })],
    ['the same under no /Encoding, which is /StandardEncoding to both', '(A)', named({ uni0041: BIG }, { Encoding: undefined })],
    ['the same in a font flagged symbolic, where PDFium reads the code as a character', '(A)', named({ uni0041: BIG }, { Encoding: undefined }, 4)],
    ['a glyph named `u0041`', '(A)', named({ u0041: BIG })],
    ['a variant, `A.alt`, with no plain `A`', '(A)', named({ 'A.alt': BIG })],
    ['the Euro sign named `uni20AC`', '<80>', named({ uni20AC: BIG })],
    ['a code /Differences names `B`, with a glyph named `uni0042`', '(A)', named({ uni0042: BIG }, { Encoding: { Type: 'Encoding', Differences: [65, 'B'] } })],
    ['digits named by their characters, blank to the signer and plain in Chrome', '(0)', named({ uni0030: BIG })],
  ])('refuses %s', async (_name, text, fonts) => {
    const result = await verdict(show(text), fonts);
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/PDFium/);
  });

  it.each<[string, string, Fonts]>([
    ['a code whose name the program has', '(A)', named({ A: BIG })],
    ['a code /Differences gives a name that stands for no character', '(A)', named({ A: BIG }, { Encoding: { Type: 'Encoding', Differences: [65, 'foo'] } })],
    ['a code /Differences names `uni0042` in a program with `B`, which both find', '(A)', named({ A: SMALL, B: BIG }, { Encoding: { Type: 'Encoding', Differences: [65, 'uni0042'] } })],
    ['a code with no glyph of its name, nor of its character', '(A)', named({ B: BIG })],
    ['a glyph named for the character that has no outline', '(A)', named({ uni0041: NOTDEF })],
  ])('accepts %s', async (_name, text, fonts) => {
    expect(await verdict(show(text), fonts)).toMatchObject(accepted);
  });
});

// pdf.js makes no font of some programs FreeType reads, and then shows the
// text in a system font by its characters, where the other viewers draw
// the program's glyphs, whatever they are.
describe('text in an embedded font pdf.js falls back from is refused where the program draws it', () => {
  /** The program with `indexToLocFormat` set to `format` and, with `extra`, one more `loca` entry than it has glyphs. */
  const withLocFormat = (program: Uint8Array, format: number, extra: boolean): Uint8Array => {
    const view = new DataView(program.buffer, program.byteOffset, program.byteLength);
    const tables = new Map<string, { at: number; offset: number; length: number }>();
    for (let i = 0; i < view.getUint16(4); i++) {
      const at = 12 + 16 * i;
      tables.set(Buffer.from(program.subarray(at, at + 4)).toString('latin1'), { at, offset: view.getUint32(at + 8), length: view.getUint32(at + 12) });
    }
    const out = extra ? new Uint8Array(Buffer.concat([program, new Uint8Array(4)])) : Uint8Array.from(program);
    const edit = new DataView(out.buffer);
    edit.setUint16(tables.get('head')!.offset + 50, format);
    if (extra) {
      // `loca` moved to the end, with its last entry written once more.
      const loca = tables.get('loca')!;
      const last = view.getUint32(loca.offset + loca.length - 4);
      const moved = new Uint8Array(loca.length + 4);
      moved.set(program.subarray(loca.offset, loca.offset + loca.length));
      new DataView(moved.buffer).setUint32(loca.length, last);
      const grown = new Uint8Array(program.length + moved.length);
      grown.set(out.subarray(0, program.length));
      grown.set(moved, program.length);
      const grownView = new DataView(grown.buffer);
      grownView.setUint32(loca.at + 8, program.length);
      grownView.setUint32(loca.at + 12, moved.length);
      return grown;
    }
    return out;
  };
  const program = (cmap: Record<number, number>, glyphs: Uint8Array[]) => trueTypeFont([EMPTY, ...glyphs], { cmap });
  const TEXT = 'BT /F1 100 Tf 100 500 Td (1X) Tj ET';

  it('refuses a program whose `indexToLocFormat` is 2, which FreeType reads as long and pdf.js gives up on', async () => {
    // `1` is a box and `X` nothing in the program; the signer reads the two characters in a system font.
    const fonts: Fonts = (doc) => ({ Font: { F1: simpleTrueTypeFont(doc, withLocFormat(program({ 0x31: 1 }, [trueTypeBox()]), 2, true)) } });
    const result = await verdict(TEXT, fonts);
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/fell back from/);
  });

  it('accepts the same program where pdf.js makes a font of it', async () => {
    const fonts: Fonts = (doc) => ({ Font: { F1: simpleTrueTypeFont(doc, withLocFormat(program({ 0x31: 1, 0x58: 1 }, [trueTypeBox()]), 1, false)) } });
    expect(await verdict(TEXT, fonts)).toMatchObject(accepted);
  });

  it('accepts text in such a font for which the program draws nothing either', async () => {
    const fonts: Fonts = (doc) => ({ Font: { F1: simpleTrueTypeFont(doc, withLocFormat(program({ 0x31: 1 }, [EMPTY]), 2, true)) } });
    expect(await verdict(TEXT, fonts)).toMatchObject(accepted);
    // And in one with an outline, for a code that does not come to it: `X` is the empty glyph 0.
    const inked: Fonts = (doc) => ({ Font: { F1: simpleTrueTypeFont(doc, withLocFormat(program({ 0x31: 1 }, [trueTypeBox()]), 2, true)) } });
    expect(await verdict('BT /F1 100 Tf 100 500 Td (X) Tj ET', inked)).toMatchObject(accepted);
  });

  it('accepts such a font that shows no text', async () => {
    const fonts: Fonts = (doc) => ({ Font: { F1: simpleTrueTypeFont(doc, withLocFormat(program({ 0x31: 1 }, [trueTypeBox()]), 2, true)), F2: boxTextFont(doc) } });
    expect(await verdict('BT /F1 100 Tf /F2 100 Tf 100 500 Td (A) Tj ET', fonts)).toMatchObject(accepted);
  });

  // The text is accepted because the program draws nothing for it, which
  // has to be worked out: where it cannot be, for a program FreeType
  // opens, nothing says what Chrome shows in place of the signer's text.
  const broken = (cmap: Record<number, number>, glyphs: Uint8Array[]) => withLocFormat(program(cmap, glyphs), 2, true);
  const simple = (bytes: Uint8Array, over?: Parameters<typeof simpleTrueTypeFont>[2]): Fonts => (doc) => ({ Font: { F1: simpleTrueTypeFont(doc, bytes, over) } });
  type Subtables = NonNullable<Parameters<typeof trueTypeFont>[1]>['subtables'];
  const withSubtables = (subtables: Subtables) => withLocFormat(trueTypeFont([EMPTY, trueTypeBox()], { subtables }), 2, true);
  /** The program with the table `from` under the tag `to`, so that it has none of the first. */
  const retagged = (bytes: Uint8Array, tags: Record<string, string>): Uint8Array => {
    const out = Uint8Array.from(bytes);
    for (let i = 0; i < new DataView(out.buffer).getUint16(4); i++) {
      const at = 12 + 16 * i;
      const to = tags[Buffer.from(out.subarray(at, at + 4)).toString('latin1')];
      if (to) out.set(Buffer.from(to, 'latin1'), at);
    }
    return out;
  };
  /** A composite glyph of `count` components, each the empty glyph 0. */
  const components = (count: number): Uint8Array => Uint8Array.from([
    0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0,
    ...Array.from({ length: count }, (_, i) => [0x00, i === count - 1 ? 0x01 : 0x21, 0, 0, 0, 0, 0, 0]).flat(),
  ]);

  it.each<[string, string, Fonts, RegExp]>([
    ['under /PDFDocEncoding, whose names for a TrueType font are not carried', TEXT,
      simple(broken({ 0x31: 1 }, [trueTypeBox()]), { encoding: 'PDFDocEncoding' }), /an encoding whose glyph names are not worked out/],
    ['in a /Type1 font dictionary', TEXT, simple(broken({ 0x31: 1 }, [trueTypeBox()]), { subtype: 'Type1' }), /not \/TrueType/],
    ['with more `cmap` subtables than are listed', TEXT,
      simple(withSubtables(Array.from({ length: 65 }, () => ({ platform: 3, encoding: 1, map: { 0x31: 1 } })))), /a cmap this reader does not follow/],
    ['with two Unicode subtables and neither of them (3, 1)', TEXT,
      simple(withSubtables([{ platform: 0, encoding: 3, map: { 0x31: 1 } }, { platform: 3, encoding: 10, map: { 0x31: 1 } }])), /several Unicode subtables/],
    // The glyph of `1` is not read, and so the box of `X` after it never was.
    ['with a glyph of more components than the readers load, shown before one with an outline', TEXT,
      simple(broken({ 0x31: 1, 0x58: 2 }, [components(4097), trueTypeBox()])), /more components than a real one/],
    ['with a table FreeType versions read differently', TEXT, simple(retagged(broken({ 0x31: 1 }, [trueTypeBox()]), { post: 'VARC' })), /a VARC table/],
    ['a composite one, with a code past the end of its /CIDToGIDMap shown before one with an outline', 'BT /F1 100 Tf 100 500 Td <00050001> Tj ET',
      (doc) => ({ Font: { F1: cidTrueTypeFont(doc, broken({}, [trueTypeBox()]), [0, 1]) } }), /past the end of the font's \/CIDToGIDMap/],
  ])('refuses text in such a font %s', async (_name, text, fonts, detail) => {
    const result = await verdict(text, fonts);
    expect(result).toMatchObject({ kind: 'font_glyph_unreadable', ...refused });
    expect(result.detail).toMatch(/fell back from/);
    expect(result.detail).toMatch(detail);
    expect(await sealOne(await olderCopy(result.bytes)).catch((e: unknown) => e)).toBeInstanceOf(SealedContentStructureError);
  });

  it('refuses it once the readers\' work is spent, whatever is shown after', async () => {
    // Glyph 1 is 4,000 components and each of 2 to 255 is glyph 1: none
    // has an outline, and reading them in seven fonts spends the 60 million
    // steps before the last font's box (glyph 256) is asked about.
    const heavy = withLocFormat(trueTypeFont([EMPTY, components(4000), ...new Array<Uint8Array>(254).fill(trueTypeComposite(1)), trueTypeBox()]), 2, true);
    const codes = Array.from({ length: 255 }, (_, i) => (i + 1).toString(16).padStart(4, '0')).join('');
    const names = ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7'];
    const fonts: Fonts = (doc) => ({ Font: Object.fromEntries(names.map((name) => [name, cidTrueTypeFont(doc, heavy)])) });
    const content = `BT 100 500 Td ${names.map((name) => `/${name} 10 Tf <${codes}> Tj`).join(' ')} <0100> Tj ET`;
    const err = await checked(await fontPagePdf(content, fonts));
    expect(err).toMatchObject({ kind: 'font_glyph_unreadable' });
    expect(err?.warning).toMatch(/fell back from.*more work to read/);
  }, 120_000);

  it('accepts invisible text in such a font, which no viewer draws', async () => {
    const fonts = simple(broken({ 0x31: 1 }, [trueTypeBox()]), { encoding: 'PDFDocEncoding' });
    expect(await verdict('BT 3 Tr /F1 100 Tf 100 500 Td (1X) Tj ET', fonts)).toMatchObject(accepted);
  });

  it.each<[string, Uint8Array]>([
    // WeasyPrint embeds a collection whole for some families; pdf.js finds no font of the dictionary's name in it.
    ['a TrueType collection', (() => {
      const face = program({ 0x31: 1 }, [trueTypeBox()]);
      const out = new Uint8Array(16 + face.length);
      out.set([0x74, 0x74, 0x63, 0x66, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 16]);
      out.set(face, 16);
      const view = new DataView(out.buffer);
      for (let i = 0; i < view.getUint16(20); i++) view.setUint32(36 + 16 * i, view.getUint32(36 + 16 * i) + 16);
      return out;
    })()],
    // Chrome and Firefox embed Noto Color Emoji as `CBDT` and `CBLC`, with no `glyf` to hold an outline.
    ['a program of bitmaps alone, with no `glyf` table', retagged(program({ 0x31: 1 }, [trueTypeBox()]), { glyf: 'CBDT', loca: 'CBLC' })],
  ])('still accepts text in %s, which real tools embed and pdf.js makes no font of', async (_name, bytes) => {
    expect(await verdict(TEXT, simple(bytes))).toMatchObject(accepted);
  });

  // A descriptor may name several font files. PDFium 151 loads the first
  // of /FontFile, /FontFile2 and /FontFile3 that is a stream (a big and a
  // small box in each pair of slots, drawn by pypdfium2; a null, a number
  // or a dictionary is stepped over, a stream that is no font is not).
  // Such a font was traced to no program, and so never asked about.
  const JUNK = new Uint8Array([1, 2, 3, 4]);
  type Slot = Uint8Array | 'null' | 'number' | undefined;
  const files = (slots: [Slot, Slot, Slot], over?: Parameters<typeof simpleTrueTypeFont>[2]): Fonts => (doc) => {
    const ref = simpleTrueTypeFont(doc, JUNK, over);
    const descriptor = doc.context.lookup(ref, PDFDict).lookup(PDFName.of('FontDescriptor'), PDFDict);
    ['FontFile', 'FontFile2', 'FontFile3'].forEach((key, i) => {
      const slot = slots[i];
      if (slot === undefined) descriptor.delete(PDFName.of(key));
      else descriptor.set(PDFName.of(key), slot === 'null' ? doc.context.obj(null) : slot === 'number' ? doc.context.obj(5) : doc.context.register(doc.context.stream(slot)));
    });
    return { Font: { F1: ref } };
  };
  const inkedProgram = () => broken({ 0x31: 1 }, [trueTypeBox()]);

  it.each<[string, [Slot, Slot, Slot]]>([
    ['/FontFile, with a second file that is no font under /FontFile2', [inkedProgram(), JUNK, undefined]],
    ['/FontFile2, with a second file under /FontFile3', [undefined, inkedProgram(), JUNK]],
    ['/FontFile3, after a file that is no font', [undefined, JUNK, inkedProgram()]],
    ['/FontFile2, after a /FontFile that is null', ['null', inkedProgram(), undefined]],
    ['/FontFile3, after a /FontFile2 that is a number', [undefined, 'number', inkedProgram()]],
  ])('refuses text the program draws where the descriptor names it under %s', async (_name, slots) => {
    const result = await verdict(TEXT, files(slots));
    expect(result).toMatchObject(refused);
    expect(result.kind).toMatch(/^font_glyph_(differs|unreadable)$/);
    expect(await sealOne(await olderCopy(result.bytes)).catch((e: unknown) => e)).toBeInstanceOf(SealedContentStructureError);
  });

  // What FreeType opens is not told by a list of headers: it asks every
  // driver it was built with, and its TrueType driver takes the tags
  // 0xA5 `kbd` and 0xA5 `lst` (PDFium 151 drew the box under the first).
  // So bytes are no font to any viewer only when there are none.
  const tagged = (bytes: Uint8Array, tag: number[]): Uint8Array => {
    const out = Uint8Array.from(bytes);
    out.set(tag);
    return out;
  };
  it.each<[string, Uint8Array]>([
    ['the sfnt tag 0xA5 `kbd`', tagged(inkedProgram(), [0xa5, 0x6b, 0x62, 0x64])],
    ['the sfnt tag 0xA5 `lst`', tagged(inkedProgram(), [0xa5, 0x6c, 0x73, 0x74])],
    ['a header the readers know no font by', tagged(inkedProgram(), [0x77, 0x4f, 0x46, 0x46])],
    ['bytes that are no font program', new TextEncoder().encode('A'.repeat(400))],
  ])('refuses text in such a font whose program starts with %s', async (_name, bytes) => {
    const result = await verdict(TEXT, simple(bytes));
    expect(result).toMatchObject({ kind: 'font_glyph_unreadable', ...refused });
    expect(result.detail).toMatch(/fell back from/);
    expect(await sealOne(await olderCopy(result.bytes)).catch((e: unknown) => e)).toBeInstanceOf(SealedContentStructureError);
  });

  it('accepts text in a font whose file is empty, or is no font program and shows only invisible text', async () => {
    expect(await verdict(TEXT, simple(EMPTY))).toMatchObject(accepted);
    expect(await verdict('BT 3 Tr /F1 100 Tf 100 500 Td (1X) Tj ET', simple(new TextEncoder().encode('A'.repeat(400))))).toMatchObject(accepted);
  });

  // A stream may be written under a /Predictor, which pdf.js and PDFium
  // undo and pdf-lib, which the font rules decode with, does not. So the
  // bytes read here were not the program the viewers load: under a TIFF
  // predictor of four bytes to a sample the first four stay as they are
  // and the rest are differences, a TrueType program with no table it
  // names, `glyf` included, where PDFium 151 undid it and drew the box.
  type Coded = { raw: Uint8Array; parms: Record<string, number> };
  /** `data` as a TIFF predictor of `colors` bytes to a sample writes it, in one row. */
  const tiff = (data: Uint8Array, colors: number): Coded => {
    const padded = new Uint8Array(Math.ceil(data.length / colors) * colors);
    padded.set(data);
    const raw = Uint8Array.from(padded, (byte, i) => (i < colors ? byte : (byte - padded[i - colors]!) & 0xff));
    return { raw, parms: { Predictor: 2, Colors: colors, BitsPerComponent: 8, Columns: padded.length / colors } };
  };
  /** `data` as a PNG predictor writes it, in one row whose tag says "up": the bytes themselves on a first row. */
  const png = (data: Uint8Array, predictor: number): Coded => ({ raw: Uint8Array.from([2, ...data]), parms: { Predictor: predictor, Colors: 1, BitsPerComponent: 8, Columns: data.length } });
  const coded = (doc: PDFDocument, { raw, parms }: Coded) =>
    doc.context.register(doc.context.stream(deflateSync(raw), { Filter: 'FlateDecode', DecodeParms: parms } as never));
  const predicted = (file: Coded): Fonts => (doc) => {
    const ref = simpleTrueTypeFont(doc, JUNK);
    doc.context.lookup(ref, PDFDict).lookup(PDFName.of('FontDescriptor'), PDFDict).set(PDFName.of('FontFile2'), coded(doc, file));
    return { Font: { F1: ref } };
  };
  /** A composite font over the box program, its /CIDToGIDMap written under a predictor: CID 1 is glyph 0 as written and glyph 1 undone. */
  const predictedMap = (bytes: Uint8Array): Fonts => (doc) => {
    const ref = cidTrueTypeFont(doc, bytes, [0, 0]);
    const descendant = doc.context.lookup(ref, PDFDict).lookup(PDFName.of('DescendantFonts'), PDFArray).lookup(0, PDFDict);
    descendant.set(PDFName.of('CIDToGIDMap'), coded(doc, { raw: Uint8Array.from([0, 1, 0, 0]), parms: { Predictor: 2, Colors: 2, BitsPerComponent: 8, Columns: 2 } }));
    return { Font: { F1: ref } };
  };
  const MAPPED = 'BT /F1 100 Tf 100 500 Td <0001> Tj ET';

  it.each<[string, string, Fonts]>([
    ['file is under a TIFF predictor of four bytes to a sample', TEXT, predicted(tiff(inkedProgram(), 4))],
    ['file is under a TIFF predictor of one', TEXT, predicted(tiff(inkedProgram(), 1))],
    ['file is under a PNG predictor', TEXT, predicted(png(inkedProgram(), 12))],
    ['/CIDToGIDMap is under a predictor', MAPPED, predictedMap(withLocFormat(trueTypeFont([EMPTY, trueTypeBox()]), 2, true))],
    // pdf.js makes a font of these two: its glyphs are not compared with bytes the viewers do not load.
    ['file is under a predictor, in a font pdf.js loads', TEXT, predicted(tiff(program({ 0x31: 1, 0x58: 1 }, [trueTypeBox()]), 4))],
    ['/CIDToGIDMap is under a predictor, in a font pdf.js loads', MAPPED, predictedMap(trueTypeFont([EMPTY, trueTypeBox()]))],
  ])('refuses text in a font whose %s, which is not undone here', async (_name, text, fonts) => {
    const result = await verdict(text, fonts);
    expect(result).toMatchObject({ kind: 'font_glyph_unreadable', ...refused });
    expect(result.detail).toMatch(/\/Predictor/);
    expect(await sealOne(await olderCopy(result.bytes)).catch((e: unknown) => e)).toBeInstanceOf(SealedContentStructureError);
  });

  it('accepts a font file whose parameters name no predictor, and invisible text in one under a predictor', async () => {
    const plain: Fonts = (doc) => {
      const ref = simpleTrueTypeFont(doc, JUNK);
      doc.context.lookup(ref, PDFDict).lookup(PDFName.of('FontDescriptor'), PDFDict).set(PDFName.of('FontFile2'), coded(doc, { raw: inkedProgram(), parms: { Predictor: 1 } }));
      return { Font: { F1: ref } };
    };
    expect(await verdict('BT /F1 100 Tf 100 500 Td (X) Tj ET', plain)).toMatchObject(accepted);
    expect(await verdict(TEXT, plain)).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(await verdict('BT 3 Tr /F1 100 Tf 100 500 Td (1X) Tj ET', predicted(tiff(inkedProgram(), 4)))).toMatchObject(accepted);
  });

  it('accepts text in a font of two files where neither draws anything for it', async () => {
    const blank = () => broken({ 0x31: 1 }, [trueTypeBox()]);
    expect(await verdict('BT /F1 100 Tf 100 500 Td (X) Tj ET', files([undefined, blank(), blank()]))).toMatchObject(accepted);
  });

  // Every code shown is asked about, however many come before it: a
  // composite font has 65,536 of them, and the first 256 were once all
  // that was noted.
  const codes = (from: number, count: number, digits = 4) => Array.from({ length: count }, (_, i) => (from + i).toString(16).padStart(digits, '0')).join('');
  // Glyph 1 is the box; identifiers from 2 on are past the last glyph, which no viewer draws anything for.
  const composite = (glyph: Uint8Array): Fonts => (doc) => ({ Font: { F1: cidTrueTypeFont(doc, withLocFormat(trueTypeFont([EMPTY, glyph]), 2, true)) } });

  it.each([
    ['invisible, before it', `3 Tr <${codes(2, 300)}> Tj 0 Tr <0001> Tj`],
    ['drawn, before it', `<${codes(2, 300)}> Tj <0001> Tj`],
    ['in another text object, before it', `<${codes(2, 150)}> Tj ET BT /F1 100 Tf 3 Tr <${codes(152, 150)}> Tj 0 Tr <0001> Tj`],
    ['after it', `<0001> Tj 3 Tr <${codes(2, 300)}> Tj`],
  ])('refuses a code the program draws among more than 256 it does not, shown %s', async (_name, text) => {
    const result = await verdict(`BT /F1 100 Tf 100 500 Td ${text} ET`, composite(trueTypeBox()));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/fell back from/);
    expect(await sealOne(await olderCopy(result.bytes)).catch((e: unknown) => e)).toBeInstanceOf(SealedContentStructureError);
  });

  it('accepts every other code of such a font, for which the program draws nothing', async () => {
    const text = Array.from({ length: 16 }, (_, i) => `<${i === 0 ? `0000${codes(2, 4094)}` : codes(i * 4096, 4096)}> Tj`).join(' ');
    expect(await verdict(`BT /F1 100 Tf 100 500 Td ${text} ET`, composite(trueTypeBox()))).toMatchObject(accepted);
  }, 60_000);

  it('refuses more distinct codes than a two-byte font has, which are not all noted', async () => {
    // A CMap of three-byte codes, which pdf.js and PDFium cut alike only where no viewer draws the text.
    const fonts: Fonts = (doc) => {
      const font = doc.context.lookup(cidTrueTypeFont(doc, withLocFormat(trueTypeFont([EMPTY, trueTypeBox()]), 2, true)), PDFDict);
      font.set(PDFName.of('Encoding'), doc.context.register(doc.context.stream(
        '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> def '
        + '/CMapName /Fix-H def /CMapType 1 def\n1 begincodespacerange\n<000000> <FFFFFF>\nendcodespacerange\n1 begincidrange\n<000000> <01FFFF> 0\nendcidrange\n'
        + 'endcmap CMapName currentdict /CMap defineresource pop end end',
        { Type: 'CMap', CMapName: 'Fix-H', CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0 } } as never,
      )));
      return { Font: { F1: doc.context.getObjectRef(font)! } };
    };
    // From code 2 on: no glyph of the program is drawn for any.
    const text = (count: number) => `BT /F1 100 Tf 100 500 Td 3 Tr ${Array.from({ length: Math.ceil(count / 4096) }, (_, i) => `<${codes(2 + i * 4096, Math.min(4096, count - i * 4096), 6)}> Tj`).join(' ')} ET`;
    expect(await verdict(text(65_536), fonts)).toMatchObject(accepted);
    const result = await verdict(text(65_537), fonts);
    expect(result).toMatchObject({ kind: 'font_glyph_unreadable', ...refused });
    expect(result.detail).toMatch(/fell back from.*more distinct codes/);
  }, 60_000);
});

describe('text in a font pdf.js could not load is refused where a viewer would draw it', () => {
  // When pdf.js cannot make a font of a dictionary at all it draws nothing
  // for text in it, and only warns; PDFium draws the glyphs of the embedded
  // program. The signer reads a blank where Chrome shows a line.
  const object = (doc: PDFDocument, entries: Record<string, unknown>) => doc.context.register(doc.context.obj(entries as never));
  const program = () => trueTypeFont([EMPTY, trueTypeBox()], { cmap: { 65: 1 } });
  const composite = (encoding: unknown, ordering: string, extra: Record<string, unknown> = {}): Fonts => (doc) => {
    const descendant = object(doc, {
      Type: 'Font', Subtype: 'CIDFontType2', BaseFont: 'FixTT', DW: 1000, CIDToGIDMap: 'Identity',
      CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of(ordering), Supplement: 2 },
      FontDescriptor: object(doc, {
        Type: 'FontDescriptor', FontName: 'FixTT', Flags: 4, FontBBox: [0, -200, 1000, 800], ItalicAngle: 0, Ascent: 800, Descent: -200,
        CapHeight: 700, StemV: 80, FontFile2: doc.context.register(doc.context.stream(program())),
      }),
    });
    return { Font: { F1: object(doc, { Type: 'Font', Subtype: 'Type0', BaseFont: 'FixTT', Encoding: encoding, DescendantFonts: [descendant], ...extra }) } };
  };
  // A simple TrueType font with no /BaseFont and no /FontName: "invalid font name" to pdf.js, a font like any other to PDFium.
  const nameless: Fonts = (doc) => {
    const font = simpleTrueTypeFont(doc, program());
    const dict = doc.context.lookup(font, PDFDict);
    dict.delete(PDFName.of('BaseFont'));
    doc.context.lookup(dict.get(PDFName.of('FontDescriptor')), PDFDict).delete(PDFName.of('FontName'));
    return { Font: { F1: font } };
  };
  const hex = (operators = '') => `0 g BT ${operators} /F1 100 Tf 1 0 0 1 100 500 Tm <0001> Tj ET`;

  it.each<[string, string, Fonts]>([
    // The signing page gives pdf.js no CMap files, so a predefined CMap is one it cannot load.
    ['a composite font under the predefined CMap /UniGB-UCS2-H', hex(), composite('UniGB-UCS2-H', 'GB1')],
    // And without a /ToUnicode it asks for the collection's own, to tell the characters.
    ['an /Identity-H font of the Adobe-Korea1 collection with no /ToUnicode', hex(), composite('Identity-H', 'Korea1')],
    ['one of the Adobe-Japan1 collection', hex(), composite('Identity-H', 'Japan1')],
    ['a simple TrueType font with no name', show('(A)'), nameless],
    ['such text stroked', hex('1 Tr'), composite('UniGB-UCS2-H', 'GB1')],
    ['such text as a clip', `q ${hex('7 Tr')} 0 0 600 800 re f Q`, composite('UniGB-UCS2-H', 'GB1')],
  ])('refuses %s', async (_name, content, fonts) => {
    const result = await verdict(content, fonts);
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/a font pdf\.js could not load/);
    expect(await sealOne(await olderCopy(result.bytes)).catch((e: unknown) => e)).toBeInstanceOf(SealedContentStructureError);
  });

  it.each<[string, string, Fonts]>([
    // A scan's text layer: no viewer draws it, in whatever font it is.
    ['invisible text in such a font, as a scan\'s text layer is', hex('3 Tr'), composite('UniGB-UCS2-H', 'GB1')],
    ['such a font that no text is shown in', '0 g 100 100 200 200 re f', composite('UniGB-UCS2-H', 'GB1')],
    ['the same collection with a /ToUnicode, which pdf.js loads', hex(), (doc) => composite('Identity-H', 'Japan1', {
      ToUnicode: doc.context.register(doc.context.stream('/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /Adobe-Identity-UCS def /CMapType 2 def\n'
        + '1 begincodespacerange <0000> <FFFF> endcodespacerange\n1 beginbfchar\n<0001> <0041>\nendbfchar\nendcmap end end')),
    })(doc)],
    ['the simple font with its names', show('(A)'), (doc) => ({ Font: { F1: simpleTrueTypeFont(doc, program()) } })],
  ])('accepts %s', async (_name, content, fonts) => {
    expect(await verdict(content, fonts)).toMatchObject(accepted);
  });
});

describe('a composite font whose codes or glyphs the two viewers find by different rules is refused', () => {
  const object = (doc: PDFDocument, entries: Record<string, unknown>) => doc.context.register(doc.context.obj(entries as never));
  const SMALL: readonly [number, number, number, number] = [100, 0, 300, 200];
  /** A TrueType program of `count` glyphs, empty but for those of `boxes`. */
  const glyphs = (count: number, boxes: Record<number, Uint8Array>) => trueTypeFont(Array.from({ length: count }, (_unused, i) => boxes[i] ?? EMPTY));
  const descriptor = (doc: PDFDocument, file: Record<string, unknown>) => object(doc, {
    Type: 'FontDescriptor', FontName: 'Fix', Flags: 4, FontBBox: [0, -200, 1000, 800], ItalicAngle: 0, Ascent: 800, Descent: -200, CapHeight: 700, StemV: 80, ...file,
  });
  /** A Type0 font over a TrueType program, with the /Encoding and /CIDToGIDMap given. */
  const composite = (program: Uint8Array, over: { encoding?: (doc: PDFDocument) => unknown; map?: (doc: PDFDocument) => unknown }): Fonts => (doc) => ({
    Font: {
      F1: object(doc, {
        Type: 'Font', Subtype: 'Type0', BaseFont: 'Fix', Encoding: over.encoding?.(doc) ?? 'Identity-H',
        DescendantFonts: [object(doc, {
          Type: 'Font', Subtype: 'CIDFontType2', BaseFont: 'Fix', DW: 1000, CIDToGIDMap: over.map?.(doc) ?? 'Identity',
          CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0 },
          FontDescriptor: descriptor(doc, { FontFile2: doc.context.register(doc.context.stream(program)) }),
        })],
      }),
    },
  });
  const cmap = (body: string) => (doc: PDFDocument) => doc.context.register(doc.context.stream(
    '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> def '
    + `/CMapName /Fix-H def /CMapType 1 def\n${body}\nendcmap CMapName currentdict /CMap defineresource pop end end`,
    { Type: 'CMap', CMapName: 'Fix-H', CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0 } } as never,
  ));
  const hex = (code: string) => `0 g BT /F1 100 Tf 1 0 0 1 100 500 Tm <${code}> Tj ET`;

  // An embedded CMap whose codes are one byte or two. PDFium takes a
  // two-byte code for one of a range as soon as its first byte is the
  // range's, whatever the second; pdf.js compares the whole code, finds
  // 0x8120 below the range, and reads the two bytes as two codes. The
  // signer sees the glyph of code 0x20 and Chrome that of 0x8120.
  const mixed = '2 begincodespacerange\n<00> <7F>\n<8140> <81A0>\nendcodespacerange\n2 begincidrange\n<00> <7F> 0\n<8100> <81FF> 200\nendcidrange';
  const program300 = () => glyphs(300, { 0x20: trueTypeBox(), 232: trueTypeBox(SMALL), 280: trueTypeBox(SMALL) });
  it.each<[string, string, Fonts]>([
    ['a code below a two-byte range whose first byte is the range\'s', hex('8120'), composite(program300(), { encoding: cmap(mixed) })],
    ['a code inside that range, in the same CMap', hex('8150'), composite(program300(), { encoding: cmap(mixed) })],
    ['two ranges of two bytes', hex('0020'), composite(program300(), { encoding: cmap('2 begincodespacerange\n<0000> <7FFF>\n<8000> <FFFF>\nendcodespacerange\n1 begincidrange\n<0000> <FFFF> 0\nendcidrange') })],
    ['one range of two bytes that leaves codes out', hex('0020'), composite(program300(), { encoding: cmap('1 begincodespacerange\n<0020> <FFFF>\nendcodespacerange\n1 begincidrange\n<0020> <FFFF> 32\nendcidrange') })],
    ['a range of three bytes', hex('000020'), composite(program300(), { encoding: cmap('1 begincodespacerange\n<000000> <FFFFFF>\nendcodespacerange\n1 begincidrange\n<000000> <00FFFF> 0\nendcidrange') })],
    ['no range at all', hex('0020'), composite(program300(), { encoding: cmap('1 begincidrange\n<0000> <FFFF> 0\nendcidrange') })],
  ])('refuses text in a font whose CMap has %s', async (_name, content, fonts) => {
    const result = await verdict(content, fonts);
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/cuts a string into codes/);
    expect(await sealOne(await olderCopy(result.bytes)).catch((e: unknown) => e)).toBeInstanceOf(SealedContentStructureError);
  });

  it.each<[string, string, Fonts]>([
    ['/Identity-H', hex('0020'), composite(program300(), {})],
    ['an embedded CMap of every two-byte code', hex('0020'), composite(program300(), { encoding: cmap('1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n1 begincidrange\n<0000> <FFFF> 0\nendcidrange') })],
    ['an embedded CMap of every one-byte code', hex('20'), composite(program300(), { encoding: cmap('1 begincodespacerange\n<00> <FF>\nendcodespacerange\n1 begincidrange\n<00> <FF> 0\nendcidrange') })],
    ['the mixed CMap, where no viewer draws the text', `0 g BT 3 Tr /F1 100 Tf 100 500 Td <8120> Tj ET`, composite(program300(), { encoding: cmap(mixed) })],
  ])('accepts text in a font under %s', async (_name, content, fonts) => {
    expect(await verdict(content, fonts)).toMatchObject(accepted);
  });

  // A /CIDToGIDMap of an odd number of bytes: pdf.js makes a glyph index
  // of the last byte alone (`byte << 8`), PDFium takes the identifier for
  // one past the map and draws nothing.
  const program260 = () => glyphs(260, { 256: trueTypeBox() });
  const map = (bytes: number[]) => (doc: PDFDocument) => doc.context.register(doc.context.stream(Uint8Array.from(bytes)));
  it('refuses text in a font whose /CIDToGIDMap has an odd number of bytes', async () => {
    const result = await verdict(hex('0002'), composite(program260(), { map: map([0, 0, 0, 0, 1]) }));
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/CIDToGIDMap of an odd number of bytes/);
    expect(await sealOne(await olderCopy(result.bytes)).catch((e: unknown) => e)).toBeInstanceOf(SealedContentStructureError);
    // Whatever is shown: the last identifier is one pdf.js alone has a glyph for.
    expect(await verdict(hex('0001'), composite(glyphs(260, { 256: trueTypeBox(), 0: trueTypeBox() }), { map: map([0, 0, 0, 0, 1]) }))).toMatchObject(refused);
  });

  it('accepts the same map with its last byte', async () => {
    expect(await verdict(hex('0002'), composite(program260(), { map: map([0, 0, 0, 0, 1, 0]) }))).toMatchObject(accepted);
  });

  // A /CIDToGIDMap stream belongs to a /CIDFontType2 font. On a
  // /CIDFontType0 one pdf.js ignores it (over a name-keyed CFF program) or
  // reads it the other way round (over a CID-keyed one); PDFium takes each
  // identifier's glyph from it.
  const cffComposite = (program: Uint8Array, cidToGid?: (doc: PDFDocument) => unknown): Fonts => (doc) => ({
    Font: {
      F1: object(doc, {
        Type: 'Font', Subtype: 'Type0', BaseFont: 'Fix', Encoding: 'Identity-H',
        DescendantFonts: [object(doc, {
          Type: 'Font', Subtype: 'CIDFontType0', BaseFont: 'Fix', DW: 1000, ...(cidToGid ? { CIDToGIDMap: cidToGid(doc) } : {}),
          CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0 },
          FontDescriptor: descriptor(doc, { FontFile3: doc.context.register(doc.context.stream(program, { Subtype: 'CIDFontType0C' } as never)) }),
        })],
      }),
    },
  });
  const nameKeyed = () => cffFont([[...type2Box(), 'endchar'], [...type2Box(SMALL), 'endchar']]);
  it.each<[string, Fonts]>([
    ['a name-keyed CFF program', cffComposite(nameKeyed(), map([0, 0, 0, 2]))],
    ['a CID-keyed CFF program', cffComposite(cidCffFont([[...type2Box(), 'endchar'], [...type2Box(SMALL), 'endchar']]), map([0, 0, 0, 2]))],
    ['one that maps every identifier to itself', cffComposite(nameKeyed(), map([0, 0, 0, 1, 0, 2]))],
  ])('refuses text in a /CIDFontType0 font with a /CIDToGIDMap stream, over %s', async (_name, fonts) => {
    const result = await verdict(hex('0001'), fonts);
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/CIDToGIDMap stream on a font that is not \/CIDFontType2/);
    expect(await sealOne(await olderCopy(result.bytes)).catch((e: unknown) => e)).toBeInstanceOf(SealedContentStructureError);
  });

  it.each<[string, Fonts]>([
    ['no /CIDToGIDMap', cffComposite(nameKeyed())],
    ['/CIDToGIDMap /Identity, which neither reads there', cffComposite(nameKeyed(), () => 'Identity')],
  ])('accepts the font with %s', async (_name, fonts) => {
    expect(await verdict(hex('0001'), fonts)).toMatchObject(accepted);
  });
});

describe('a simple Type 1 or CFF font under /PDFDocEncoding is held to the glyph PDFium names for a code', () => {
  // pdf.js knows no /PDFDocEncoding for a font: it goes by the program's
  // own encoding in a font flagged symbolic and by /StandardEncoding in
  // one that is not. PDFium goes by /PDFDocEncoding.
  const object = (doc: PDFDocument, entries: Record<string, unknown>) => doc.context.register(doc.context.obj(entries as never));
  const SMALL: readonly [number, number, number, number] = [100, 0, 300, 200];
  const program = (named: Record<string, Charstring>, encoding = 'StandardEncoding') => type1Program(
    TYPE1_CLEAR_TEXT.replace('/Encoding StandardEncoding def', `/Encoding ${encoding} def`),
    [TYPE1_PRIVATE_START, '/Subrs 0 array\nND\n', type1CharStrings({ '.notdef': [0, 500, 'hsbw', 'endchar'], ...named }), TYPE1_PRIVATE_END],
  );
  const big: Charstring = [...type1Box(), 'endchar'];
  const small: Charstring = [...type1Box(SMALL), 'endchar'];
  const font = (file: ReturnType<typeof program> | Uint8Array, flags: number, encoding: unknown): Fonts => (doc) => ({
    Font: {
      F1: object(doc, {
        Type: 'Font', Subtype: 'Type1', BaseFont: 'Fix', FirstChar: 0, LastChar: 255, Widths: new Array<number>(256).fill(1000),
        ...(encoding === undefined ? {} : { Encoding: encoding }),
        FontDescriptor: object(doc, {
          Type: 'FontDescriptor', FontName: 'Fix', Flags: flags, FontBBox: [0, -200, 1000, 800], ItalicAngle: 0, Ascent: 800, Descent: -200, CapHeight: 700, StemV: 80,
          ...(file instanceof Uint8Array
            ? { FontFile3: doc.context.register(doc.context.stream(file, { Subtype: 'Type1C' } as never)) }
            : { FontFile: doc.context.register(doc.context.stream(file.program, file.lengths as never)) }),
        }),
      }),
    },
  });
  // A program whose own encoding gives code 65 the glyph B and 66 the glyph A.
  const swapped = () => program({ A: small, B: big }, '256 array 0 1 255 {1 index exch /.notdef put} for dup 65 /B put dup 66 /A put readonly');
  const quotes = () => program({ quotesingle: big, quoteright: small, A: small });

  it.each<[string, string, Fonts]>([
    // Measured, pdf.js against PDFium: the large box against the small one.
    ['a symbolic font whose own encoding gives the code another glyph', show('(A)'), font(swapped(), 4, 'PDFDocEncoding')],
    ['the same under an encoding dictionary\'s /BaseEncoding', show('(A)'), font(swapped(), 4, { Type: 'Encoding', BaseEncoding: 'PDFDocEncoding' })],
    // 39 is quoteright in /StandardEncoding, which pdf.js falls back to, and quotesingle in /PDFDocEncoding.
    ['the apostrophe of a font that is not symbolic', show('(\')'), font(quotes(), 32, 'PDFDocEncoding')],
    ['the same under /BaseEncoding', show('(\')'), font(quotes(), 32, { Type: 'Encoding', BaseEncoding: 'PDFDocEncoding' })],
    // PDFium's table has names of its own for five codes (`bullet3` for 128), which no font has a glyph of, and none for three.
    ['a code PDFium has a name of its own for', show('<80>'), font(program({ bullet: big, A: small }), 32, 'PDFDocEncoding')],
    ['a code /PDFDocEncoding leaves undefined', show('<AD>'), font(program({ hyphen: big, A: small }), 32, 'PDFDocEncoding')],
  ])('refuses %s', async (_name, content, fonts) => {
    const result = await verdict(content, fonts);
    expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    expect(result.detail).toMatch(/PDFDocEncoding/);
    expect(await sealOne(await olderCopy(result.bytes)).catch((e: unknown) => e)).toBeInstanceOf(SealedContentStructureError);
  });

  it.each<[string, string, Fonts]>([
    ['a letter, which every encoding names alike, in a font that is not symbolic', show('(A)'), font(program({ A: big }), 32, 'PDFDocEncoding')],
    ['a letter in a symbolic font whose own encoding is the standard one', show('(A)'), font(program({ A: big, B: small }), 4, 'PDFDocEncoding')],
    ['a code /Differences names, which both go by', show('(\')'), font(quotes(), 32, { Type: 'Encoding', BaseEncoding: 'PDFDocEncoding', Differences: [39, 'A'] })],
    ['a CFF program\'s letter', show('(A)'), font(cffFont([[...type2Box(), 'endchar']]), 32, 'PDFDocEncoding')],
    ['the swapped program with no /Encoding, where both go by the program\'s own', show('(A)'), font(swapped(), 4, undefined)],
  ])('accepts %s', async (_name, content, fonts) => {
    expect(await verdict(content, fonts)).toMatchObject(accepted);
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

  // pdf.js keeps one font for two dictionaries over one descriptor when
  // its digest of them is the same, and the digest reads a number and a
  // name in /Differences as the same text, joined by commas: the second
  // dictionary is then drawn with the first one's encoding, where PDFium
  // and poppler use its own.
  describe('two font dictionaries pdf.js draws as one must be one font', () => {
    // Glyph A the box, glyph B a small box in its lower left corner.
    const program = cffFont([[...type2Box(), 'endchar'], [...type2Box([100, 0, 300, 200]), 'endchar']]);
    const pair = (first: unknown[], second: unknown[], over: Record<string, unknown> = {}): Fonts => (doc) => {
      const descriptor = doc.context.lookup(type1CFont(doc, program), PDFDict).get(PDFName.of('FontDescriptor'));
      const font = (differences: unknown[], extra: Record<string, unknown> = {}) => doc.context.register(doc.context.obj({
        Type: 'Font', Subtype: 'Type1', BaseFont: 'Fix', FirstChar: 65, LastChar: 90, Widths: new Array<number>(26).fill(1000),
        Encoding: { Type: 'Encoding', Differences: differences }, FontDescriptor: descriptor, ...extra,
      } as never));
      return { Font: { FA: font(first), FB: font(second, over) } };
    };
    const BOTH = 'BT /FA 1 Tf ET BT /FB 300 Tf 100 300 Td (A) Tj ET';

    it.each<[string, unknown[], unknown[]]>([
      // FA gives code 65 the small box; FB gives it the box, and pdf.js draws FB's `A` as the small box.
      ['a number in one where the other has a name', [65, 'A', 65, 'B'], [65, 'A', '65', 'B']],
      // FB names a glyph the font does not have: nothing in other viewers, the small box in pdf.js.
      ['a name with a comma in one where the other has two names', [65, 'B', 'A'], [65, 'B,A']],
    ])('refuses %s', async (_name, first, second) => {
      const result = await verdict(BOTH, pair(first, second));
      expect(result).toMatchObject({ kind: 'font_glyph_differs', ...refused });
      expect(result.detail).toMatch(/draws as one font/);
    });

    it('refuses a second dictionary that differs where the digest does not look', async () => {
      expect(await verdict(BOTH, pair([65, 'A'], [65, 'A'], { Subtype: 'MMType1' }))).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    });

    it('accepts two dictionaries that are the same font, whatever each is named', async () => {
      expect(await verdict(BOTH, pair([65, 'A'], [65, 'A']))).toMatchObject(accepted);
      expect(await verdict(BOTH, pair([65, 'A'], [65, 'A'], { Name: 'FB' }))).toMatchObject(accepted);
    });

    it('refuses the pair where a page sets only one of them: which pdf.js read is not told', async () => {
      // pdf.js reads the one it meets first, and the check cannot say which
      // that was: no producer writes two dictionaries that differ so.
      expect(await verdict('BT /FB 300 Tf 100 300 Td (A) Tj ET', pair([65, 'A', 65, 'B'], [65, 'A', '65', 'B']))).toMatchObject({ kind: 'font_glyph_differs', ...refused });
    });

    it('accepts two dictionaries over one descriptor that differ where pdf.js tells them apart', async () => {
      expect(await verdict('BT /FA 300 Tf 100 300 Td (A) Tj /FB 300 Tf (A) Tj ET', pair([65, 'A'], [65, 'B']))).toMatchObject(accepted);
    });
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
  it.each([
    ['a CFF glyph pdf.js empties', show('(B)'), cff([-107, 'callsubr', 'endchar'], chain(11, 107, type2Box()))],
    ['a TrueType glyph its repair empties', show('<0002>'), trueType([trueTypeComposite(1, -2)])],
    ['text that clips in a font that is not embedded', 'q BT 7 Tr /F1 600 Tf 1 0 0 1 20 200 Tm (W) Tj ET 0 g 0 0 600 800 re f Q',
      (doc: PDFDocument) => ({ Font: { F1: helveticaFont(doc) } })],
  ] as Array<[string, string, Fonts]>)('%s', async (_name, content, resources) => {
    const stored = await olderCopy(await fontPagePdf(content, resources));
    const err = await sealOne(stored).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SealedContentStructureError);
    // The viewers draw on, each its own glyphs: not content pdf.js stops drawing.
    expect((err as Error).message).toBe("A document's canonical copy has content that viewers would draw differently, so it cannot be sealed.");
  });

  it('seals an older copy whose fonts the viewers read alike', async () => {
    const stored = await olderCopy(await fontPagePdf(`${show('(AB)')} q BT 7 Tr /F2 100 Tf 100 300 Td (A) Tj ET Q`, (doc) => ({
      Font: { F1: type1CFont(doc, cffFont([[...type2Box(), 'endchar'], [...type2Box([300, 300, 400, 400]), 'endchar']])), F2: boxTextFont(doc) },
    })));
    expect((await sealOne(stored)).length).toBeGreaterThan(stored.length);
  });
});
