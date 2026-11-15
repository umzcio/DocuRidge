/**
 * Stream data pdf.js (the signer's view) and PDFium (Chrome, Edge) read
 * differently is refused at upload and at seal time: lenient Flate and LZW
 * data, LZW /EarlyChange, /F on any stream, images and inline images whose
 * data ends early, fails to decode or ends in the wrong place, and sample
 * sizes PDFium does not draw. The readings in comments were measured with
 * pdf.js 4.10 and pypdfium2 on the copies an earlier canonicalizer accepted
 * (see __fixtures__/stream-data-pdf.ts).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { PDFDocument, PDFNull, PDFNumber, PDFString } from 'pdf-lib';
import { canonicalizeUploadedPdf, type CanonicalizeResult } from './canonicalize';
import { INLINE_IMAGE_BITS, graphicsStateBalance, inlineImagesOf } from './content-lexer';
import { PdfDecodeLimitError } from './decode-limits';
import { SealedContentStructureError } from './page-tree';
import { PdfjsContentError, assertPdfjsDrawsAllContent, pdfjsEvaluatorWarnings } from './pdfjs-content-check';
import { IMAGE_BITS, ResourceDrawError, assertImagesDecodeAlike, assertResourcesDrawAlike } from './resource-check';
import { assertStreamDataReadsAlike } from './stream-data-check';
import { SQUARE_REGION } from './__fixtures__/divergence-pdf';
import { pageInk } from './__fixtures__/raster';
import {
  BLACK_JPEG, BLACK_SQUARE, DRAW_IMAGE, LzwCodes, ascii85, asciiHex, contentPdf, filled, flate, flateThenBadBlocks, flateWithBadEmptyEnd,
  flateWithEarlyMatch, formPdf, imagePdf, inlineImage, lzwEncoded, lzwEndThenStored, lzwForEarlyChange2, lzwLiterals,
  lzwStartingInTable, lzwThenCodes, pagePdf, runLength, streamOf, withWrongChecksum,
} from './__fixtures__/stream-data-pdf';
import { olderCopy, sealOne } from './__fixtures__/stored-copy';

const latin1 = (text: string) => Buffer.from(text, 'latin1');
const REFUSED = { ok: false, key: 'unreadable_pdf' };
const RESOURCES_MESSAGE = "A document's canonical copy has content that viewers would draw differently, so it cannot be sealed.";
const GRAPHICS_MESSAGE =
  "A document's canonical copy has content that would hide or move the signatures and field values drawn on it, so it cannot be sealed.";

function accepted(result: CanonicalizeResult): Uint8Array {
  if (!result.ok) throw new Error(`expected a canonical file, got the refusal ${result.key}`);
  return result.bytes;
}

type Pdf = () => Promise<Uint8Array>;

/** Every `[name, pdf]` is refused at upload as unreadable. */
function refusesEach(cases: Array<[string, Pdf]>): void {
  it.each(cases)('refuses %s', async (_name, pdf) => {
    expect(await canonicalizeUploadedPdf(await pdf())).toEqual(REFUSED);
  });
}

/** Every `[name, pdf, ink]` is accepted, and its copy inks that much of the square in pdf.js. */
function acceptsEach(cases: Array<[string, Pdf, number]>): void {
  it.each(cases)('accepts %s', async (_name, pdf, ink) => {
    expect(await pageInk(accepted(await canonicalizeUploadedPdf(await pdf())), SQUARE_REGION)).toBeCloseTo(ink, 1);
  });
}

/** The seal of an older copy of `pdf` fails with `message`; with `always`, a copy marked as checked fails too. */
async function sealRefuses(pdf: Pdf, message = RESOURCES_MESSAGE, always = false): Promise<void> {
  const older = await olderCopy(await pdf());
  const err = await sealOne(older).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(SealedContentStructureError);
  expect((err as Error).message).toBe(message);
  if (always) await expect(sealOne(older, true)).rejects.toThrow(message);
}

const GRAY = { BitsPerComponent: 8, ColorSpace: 'DeviceGray' };
const FORM = { Filter: 'FlateDecode' };
const square = latin1(BLACK_SQUARE);

/** A page whose /Indexed image looks its two colours up in `lookup(doc)`. */
const lookupPdf = (lookup: (doc: PDFDocument) => unknown): Pdf => () => imagePdf(filled(8, 0), (doc) => ({
  Width: 8, Height: 8, BitsPerComponent: 1, ColorSpace: ['Indexed', 'DeviceRGB', 1, lookup(doc)],
}));
const PALETTE = Uint8Array.of(0, 0, 0, 255, 255, 255);

/** A page showing text in a TrueType font whose program stream is `program(doc)`. */
const fontPdf = (program: (doc: PDFDocument) => unknown): Pdf => () => pagePdf((doc) => ({
  content: `${BLACK_SQUARE}BT /F1 10 Tf (x) Tj ET`,
  resources: {
    Font: {
      F1: doc.context.register(doc.context.obj({
        Type: 'Font', Subtype: 'TrueType', BaseFont: 'X', FirstChar: 32, LastChar: 32, Widths: [500],
        FontDescriptor: {
          Type: 'FontDescriptor', FontName: 'X', Flags: 32, FontBBox: [0, 0, 1000, 1000], ItalicAngle: 0, Ascent: 800, Descent: -200,
          CapHeight: 700, StemV: 80, FontFile2: program(doc),
        },
      } as never)),
    },
  },
}));

describe('Flate and LZW data zlib and PDFium\'s LZW reader stop at (find_01DbekPShkSvzf66qK4Brsy3)', () => {
  refusesEach([
    // pdf.js 1.00, PDFium 0.00: zlib puts out nothing before "invalid distance too far back".
    ['a form whose Flate data opens with a match before any output', () => formPdf(flateWithEarlyMatch(square), FORM)],
    // pdf.js 0.00, PDFium 1.00.
    ['an image mask of such Flate data', () => imagePdf(flateWithEarlyMatch(filled(797, 0xff)), {
      ImageMask: true, Width: 80, Height: 80, Filter: 'FlateDecode',
    }, `0 g ${DRAW_IMAGE}`)],
    ['a gray image of such Flate data', () => imagePdf(flateWithEarlyMatch(filled(6397, 0xff)), { ...GRAY, Width: 80, Height: 80, Filter: 'FlateDecode' })],
    // pdf.js 1.00, PDFium 0.00: its LZW reader fails, and it runs the stored bytes.
    ['a form whose LZW data starts with a table code', () => formPdf(lzwStartingInTable(square), { Filter: 'LZWDecode' })],
    ['an image mask whose LZW data starts with a table code', () => imagePdf(lzwStartingInTable(filled(799, 0xff)), {
      ImageMask: true, Width: 80, Height: 80, Filter: 'LZWDecode',
    }, `0 g ${DRAW_IMAGE}`)],
    // pdf.js 0.00 (nothing decoded), PDFium 1.00 (the stored operators run).
    ['a form whose LZW data is an end-of-data code and then stored operators', () => formPdf(lzwEndThenStored(square), { Filter: 'LZWDecode' })],
    ['a form whose LZW data has no end-of-data code, which pdf.js pads with zero bytes', () => formPdf(lzwLiterals(square, 1, false), { Filter: 'LZWDecode' })],
    ['a form whose LZW data names a code past its table', () => formPdf(
      new LzwCodes().put(48, 9).put(32, 9).put(300, 9).put(257, 9).done(), { Filter: 'LZWDecode' },
    )],
    ['a form whose Flate data is cut off inside its last block', () => { const z = flate(square); return formPdf(z.subarray(0, z.length - 8), FORM); }],
    // Streams no check decoded before: a lookup table, a font program.
    ['an /Indexed lookup table of Flate data that opens with a match', lookupPdf((doc) => streamOf(doc, flateWithEarlyMatch(PALETTE.subarray(3)), FORM))],
    ['a font program of Flate data that opens with a match', fontPdf((doc) => streamOf(doc, flateWithEarlyMatch(filled(40, 1)), FORM))],
    ['a Flate stage under ASCIIHex that opens with a match', () => formPdf(asciiHex(flateWithEarlyMatch(square)), { Filter: ['ASCIIHexDecode', 'FlateDecode'] })],
    // A filter pdf.js decodes and PDFium leaves to an image decoder it never
    // runs for such a stream (pdf.js 1.00, PDFium 0.00), and names pdf-lib
    // does not decode.
    ['an /Indexed lookup table with an image filter', lookupPdf((doc) => streamOf(doc, BLACK_JPEG, { Filter: 'DCTDecode' }))],
    ['an /Indexed lookup table under an abbreviated filter name', lookupPdf((doc) => streamOf(doc, flate(PALETTE), { Filter: 'Fl' }))],
    ['a font program under an unknown filter', fontPdf((doc) => streamOf(doc, filled(40, 1), { Filter: 'NoSuchDecode' }))],
  ]);

  acceptsEach([
    ['a form of sound Flate data', () => formPdf(flate(square), FORM), 1],
    ['a form of sound LZW data, each byte its own code', () => formPdf(lzwLiterals(square), { Filter: 'LZWDecode' }), 1],
    ['a form of sound LZW data that uses its table', () => formPdf(lzwEncoded(latin1(BLACK_SQUARE.repeat(200))), { Filter: 'LZWDecode' }), 1],
    ['a form of LZW data under /EarlyChange 0', () => formPdf(lzwEncoded(latin1(BLACK_SQUARE.repeat(200)), 0), {
      Filter: 'LZWDecode', DecodeParms: { EarlyChange: 0 },
    }), 1],
    // zlib reports the checksum last, after all the data: PDFium has it all.
    ['a form whose Flate checksum is wrong', () => formPdf(withWrongChecksum(flate(square)), FORM), 1],
    ['a form whose Flate checksum is missing', () => { const z = flate(square); return formPdf(z.subarray(0, z.length - 4), FORM); }, 1],
    // pdf.js issue 1277: both read all the data before the bad empty block.
    ['a form whose Flate data ends with an empty stored block of a bad length', () => formPdf(flateWithBadEmptyEnd(square), FORM), 1],
    ['an image whose Flate data ends with such a block', () => imagePdf(flateWithBadEmptyEnd(filled(6400, 0)), { ...GRAY, Width: 80, Height: 80, Filter: 'FlateDecode' }), 1],
    ['an image whose Flate checksum is wrong', () => imagePdf(withWrongChecksum(flate(filled(6400, 0))), { ...GRAY, Width: 80, Height: 80, Filter: 'FlateDecode' }), 1],
    ['an image with more Flate data than it needs, then a bad block neither viewer reaches', () => imagePdf(
      flateThenBadBlocks(filled(6500, 0)), { ...GRAY, Width: 80, Height: 80, Filter: 'FlateDecode' },
    ), 1],
    ['an /Indexed lookup table of sound Flate data', lookupPdf((doc) => streamOf(doc, flate(PALETTE), FORM)), 1],
    ['a stream with a filter and no data, which is no data to every viewer', lookupPdf((doc) => {
      streamOf(doc, new Uint8Array(0), FORM);
      return PDFString.of('\x00\x00\x00\xff\xff\xff');
    }), 1],
  ]);

  it('refuses them at seal time in a copy an earlier canonicalizer wrote', async () => {
    await sealRefuses(() => formPdf(flateWithEarlyMatch(square), FORM));
    await sealRefuses(() => formPdf(lzwEndThenStored(square), { Filter: 'LZWDecode' }));
    await sealRefuses(() => imagePdf(flateWithEarlyMatch(filled(6397, 0xff)), { ...GRAY, Width: 80, Height: 80, Filter: 'FlateDecode' }));
    await sealRefuses(lookupPdf((doc) => streamOf(doc, flateWithEarlyMatch(PALETTE.subarray(3)), FORM)));
  });

  describe('its decode budget', () => {
    const saved = process.env.PDF_MAX_DECODED_TOTAL_BYTES;
    afterEach(() => {
      if (saved === undefined) delete process.env.PDF_MAX_DECODED_TOTAL_BYTES;
      else process.env.PDF_MAX_DECODED_TOTAL_BYTES = saved;
    });

    it('counts both readings of a stream, against twice the document total', async () => {
      const doc = await PDFDocument.load(await formPdf(flate(filled(100_000, 0x20)), FORM));
      // The form decodes to 100,000 bytes, twice: pdf-lib's decoder asks
      // for 65,537 of them (its buffer doubles), zlib puts out all 100,000.
      // Within 2 x 100,000; past 2 x 70,000, which pdf-lib's share alone is not.
      process.env.PDF_MAX_DECODED_TOTAL_BYTES = '100000';
      await assertStreamDataReadsAlike(doc);
      process.env.PDF_MAX_DECODED_TOTAL_BYTES = '70000';
      await expect(assertStreamDataReadsAlike(doc)).rejects.toBeInstanceOf(PdfDecodeLimitError);
    });
  });
});

describe('LZW /EarlyChange and parameters the viewers read differently (find_015L9rwweZ65ovKJEboTbR2a)', () => {
  const image = (data: Uint8Array, parms: unknown): Pdf => () => imagePdf(data, (doc) => ({
    ...GRAY, Width: 20, Height: 38, Filter: 'LZWDecode', ...(parms === undefined ? {} : { DecodeParms: typeof parms === 'function' ? parms(doc) : parms }),
  }));
  const plain = lzwLiterals(new Uint8Array([...filled(253, 255), ...filled(507, 90)]));
  const early0 = lzwLiterals(new Uint8Array([...filled(300, 255), ...filled(460, 90)]), 0);
  const cases: Array<[string, Pdf]> = [
    // pdf.js reads its codes a bit late (0.00), PDFium takes 2 for 1 (0.67).
    ['an LZW image with /EarlyChange 2', image(lzwForEarlyChange2(0xff, 90, 760), { EarlyChange: 2 })],
    // pdf-lib reads 1 where pdf.js and PDFium read 0: the checks would run on bytes no viewer sees.
    ['an LZW image with /EarlyChange null', image(early0, { EarlyChange: PDFNull })],
    ['an LZW image with /EarlyChange a reference', image(plain, (doc: PDFDocument) => ({ EarlyChange: doc.context.register(PDFNumber.of(1)) }))],
    ['an LZW image with /EarlyChange 0.5', image(plain, { EarlyChange: PDFNumber.of(0.5) })],
    ['an LZW image with /EarlyChange (2)', image(plain, { EarlyChange: PDFString.of('2') })],
    ['an LZW image with /EarlyChange true', image(plain, { EarlyChange: true })],
    ['an LZW form with /EarlyChange 2', () => formPdf(lzwLiterals(square), { Filter: 'LZWDecode', DecodeParms: { EarlyChange: 2 } })],
    // pdf.js gives such a stream no data at all (0.00), PDFium decodes it (1.00).
    ['an LZW form whose /DecodeParms is an array', () => formPdf(lzwLiterals(square), { Filter: 'LZWDecode', DecodeParms: [{}] })],
    ['an LZW form whose /DecodeParms is a name', () => formPdf(lzwLiterals(square), { Filter: 'LZWDecode', DecodeParms: 'None' })],
    ['an LZW stage in a chain with /EarlyChange 2', () => formPdf(asciiHex(lzwLiterals(square)), {
      Filter: ['ASCIIHexDecode', 'LZWDecode'], DecodeParms: [PDFNull, { EarlyChange: 2 }],
    })],
  ];
  refusesEach(cases);

  acceptsEach([
    ['an LZW image with no /EarlyChange', image(plain, undefined), 0.67],
    ['an LZW image with /EarlyChange 1', image(plain, { EarlyChange: 1 }), 0.67],
    ['an LZW image with /EarlyChange 0', image(early0, { EarlyChange: 0 }), 0.6],
    ['an LZW form with /DecodeParms null', () => formPdf(lzwLiterals(square), { Filter: 'LZWDecode', DecodeParms: PDFNull }), 1],
  ]);

  it('refuses each by its dictionary, so at every seal', async () => {
    for (const [, pdf] of cases) {
      const doc = await PDFDocument.load(await pdf());
      expect(() => assertResourcesDrawAlike(doc)).toThrow(ResourceDrawError);
    }
    await sealRefuses(cases[0]![1], RESOURCES_MESSAGE, true);
    await sealRefuses(cases[7]![1], RESOURCES_MESSAGE, true);
  });
});

describe('/F and /DP on any stream, which only pdf.js decodes by (find_011dXYP6GozvGGe8uhxTTh8c)', () => {
  const hexPalette = latin1('000000FFFFFF>');
  const cases: Array<[string, Pdf]> = [
    // pdf.js decodes the table by /F and has a black and a white entry
    // (0.00 here); PDFium reads the hex digits as the colours (1.00).
    ['an /Indexed lookup table with /F /AHx', lookupPdf((doc) => streamOf(doc, hexPalette, { F: 'AHx' }))],
    // The other way round: /F null hides the /Filter from pdf.js alone.
    ['an /Indexed lookup table with /F null beside its /Filter', lookupPdf((doc) => streamOf(doc, hexPalette, { F: PDFNull, Filter: 'ASCIIHexDecode' }))],
    ['a font program with /F', fontPdf((doc) => streamOf(doc, flate(filled(40, 1)), { F: 'FlateDecode' }))],
    ['a function stream with /DP', () => pagePdf((doc) => ({
      content: `/Cs0 cs 0 scn ${BLACK_SQUARE.slice(4)}`,
      resources: {
        ColorSpace: {
          Cs0: ['Separation', 'Spot', 'DeviceGray', streamOf(doc, '{ }', { FunctionType: 4, Domain: [0, 1], Range: [0, 1], DP: PDFNull })],
        },
      },
    }))],
    ['a form with /FFilter', () => formPdf(flate(square), { ...FORM, FFilter: 'FlateDecode' })],
    ['a form with /FDecodeParms null', () => formPdf(flate(square), { ...FORM, FDecodeParms: PDFNull })],
  ];
  refusesEach(cases);

  it('refuses each by its dictionary, so at every seal', async () => {
    for (const [, pdf] of cases) {
      const doc = await PDFDocument.load(await pdf());
      expect(() => assertResourcesDrawAlike(doc)).toThrow(ResourceDrawError);
    }
    await sealRefuses(cases[0]![1], RESOURCES_MESSAGE, true);
    await sealRefuses(cases[1]![1], RESOURCES_MESSAGE, true);
  });
});

describe('decodable stages before an image filter (find_01CeLxP4Am7v8inMdBSxhvz1)', () => {
  const jpeg = (data: Uint8Array, filters: unknown): Pdf => () => imagePdf(data, { ...GRAY, Width: 64, Height: 64, Filter: filters });
  refusesEach([
    // pdf.js throws at the bad block and drops the image (0.00); PDFium
    // inflated the whole JPEG before it and draws it (1.00).
    ['a [/FlateDecode /DCTDecode] image whose Flate data ends in bad blocks', jpeg(flateThenBadBlocks(BLACK_JPEG), ['FlateDecode', 'DCTDecode'])],
    ['a [/FlateDecode /DCTDecode] image whose Flate data opens with a match', jpeg(flateWithEarlyMatch(BLACK_JPEG), ['FlateDecode', 'DCTDecode'])],
    ['a [/LZWDecode /DCTDecode] image whose LZW data has no end', jpeg(lzwLiterals(BLACK_JPEG, 1, false), ['LZWDecode', 'DCTDecode'])],
    // PDFium decodes nothing of a chain with an image filter anywhere but last.
    ['an image filter that is not the last', jpeg(BLACK_JPEG, ['DCTDecode', 'ASCIIHexDecode'])],
    ['two image filters', jpeg(BLACK_JPEG, ['DCTDecode', 'DCTDecode'])],
  ]);

  acceptsEach([
    ['a [/FlateDecode /DCTDecode] image of sound data', jpeg(flate(BLACK_JPEG), ['FlateDecode', 'DCTDecode']), 1],
    ['an [/ASCIIHexDecode /DCTDecode] image', jpeg(asciiHex(BLACK_JPEG), ['ASCIIHexDecode', 'DCTDecode']), 1],
    ['a DCT image', jpeg(BLACK_JPEG, 'DCTDecode'), 1],
  ]);

  it('refuses them at seal time in an older copy, and charges the stages to the image budget', async () => {
    await sealRefuses(jpeg(flateThenBadBlocks(BLACK_JPEG), ['FlateDecode', 'DCTDecode']));
    const doc = await PDFDocument.load(await jpeg(flate(BLACK_JPEG), ['FlateDecode', 'DCTDecode'])());
    const shared = { remaining: 10_000 };
    await assertImagesDecodeAlike(doc, shared);
    // The JPEG's bytes as zlib inflates them, on top of what pdf-lib's decoder asked for.
    expect(10_000 - shared.remaining).toBeGreaterThanOrEqual(BLACK_JPEG.length);
  });
});

describe('image data that ends early (find_01W3jQAwKgGbLehCegvgeZak)', () => {
  const half = (dict: Record<string, unknown>, data: Uint8Array): Pdf => () => imagePdf(data, { BitsPerComponent: 8, ...dict });
  const G = { Width: 40, Height: 40, ColorSpace: 'DeviceGray' };
  const RGB = { Width: 20, Height: 20, ColorSpace: 'DeviceRGB' };
  const CMYK = { Width: 20, Height: 20, ColorSpace: 'DeviceCMYK' };
  const cases: Array<[string, Pdf]> = [
    // Measured, pdf.js against PDFium: 0.50 against 0.00.
    ['a Flate CMYK image with half its rows', half({ ...CMYK, Filter: 'FlateDecode' }, flate(filled(800, 0)))],
    ['a RunLength gray image with half its rows', half({ ...G, Filter: 'RunLengthDecode' }, runLength(filled(800, 0xff)))],
    ['a Flate gray image under /Decode [1 0] with half its rows', half({ ...G, Filter: 'FlateDecode', Decode: [1, 0] }, flate(filled(800, 0)))],
    // The browser build of pdf.js drops this one; PDFium draws it.
    ['an unfiltered RGB image with half its rows', half(RGB, filled(600, 0xff))],
    // Both pad these black today; the rule does not depend on it.
    ['an unfiltered gray image with half its rows', half(G, filled(800, 0xff))],
    ['an ASCIIHex RGB image with half its rows', half({ ...RGB, Filter: 'ASCIIHexDecode' }, asciiHex(filled(600, 0xff)))],
    ['a Flate gray image with half its rows', half({ ...G, Filter: 'FlateDecode' }, flate(filled(800, 0xff)))],
    ['an LZW gray image with half its rows', half({ ...G, Filter: 'LZWDecode' }, lzwLiterals(filled(800, 0xff)))],
    ['an LZW image short of its size and with no end-of-data code, which pdf.js alone pads with zeros', half({ ...G, Filter: 'LZWDecode' }, lzwLiterals(filled(1500, 0), 1, false))],
    ['an unfiltered image one byte short', half(G, filled(1599, 0))],
    ['an unfiltered image mask one byte short', () => imagePdf(filled(199, 0), { ImageMask: true, Width: 40, Height: 40 }, `0 g ${DRAW_IMAGE}`)],
    ['an image whose /SMask is short', () => imagePdf(filled(1600, 0), (doc) => ({
      ...G, BitsPerComponent: 8, SMask: streamOf(doc, filled(800, 0xff), { ...G, BitsPerComponent: 8 }),
    }))],
    ['an image whose /Mask stream is short', () => imagePdf(filled(1600, 0), (doc) => ({
      ...G, BitsPerComponent: 8, Mask: streamOf(doc, filled(100, 0), { ImageMask: true, Width: 40, Height: 40 }),
    }))],
    ['a PNG-predicted image short of a row', half({ ...G, Filter: 'FlateDecode', DecodeParms: { Predictor: 12, Columns: 40 } }, flate(filled(39 * 41, 0)))],
    // Its 1600 bytes are sound; PDFium reads on, fails at the code after the clear and draws the stored bytes: pdf.js 1.00, PDFium 0.23.
    ['an LZW image of its size whose data goes wrong after it', half({ ...G, Filter: 'LZWDecode' }, lzwThenCodes(filled(1600, 0x55), [0x55, 256, 258]))],
  ];
  refusesEach(cases);

  acceptsEach([
    ['an unfiltered gray image of exactly its size', half(G, filled(1600, 0)), 1],
    ['an unfiltered gray image with bytes to spare', half(G, filled(1700, 0)), 1],
    ['an unfiltered image mask of exactly its size', () => imagePdf(filled(200, 0), { ImageMask: true, Width: 40, Height: 40 }, `0 g ${DRAW_IMAGE}`), 1],
    ['an ASCIIHex RGB image of its size', half({ ...RGB, Filter: 'ASCIIHexDecode' }, asciiHex(filled(1200, 0))), 1],
    ['a RunLength gray image of its size', half({ ...G, Filter: 'RunLengthDecode' }, runLength(filled(1600, 0))), 1],
    ['an LZW gray image of its size', half({ ...G, Filter: 'LZWDecode' }, lzwEncoded(filled(1600, 0))), 1],
    ['an LZW gray image of its size with no end-of-data code', half({ ...G, Filter: 'LZWDecode' }, lzwLiterals(filled(1600, 0), 1, false)), 1],
    ['an LZW gray image with sound data to spare', half({ ...G, Filter: 'LZWDecode' }, lzwThenCodes(filled(1600, 0), [0, 0, 258, 256, 0])), 1],
    ['a Flate CMYK image of its size', half({ ...CMYK, Filter: 'FlateDecode' }, flate(filled(1600, 0xff))), 1],
    ['a PNG-predicted image of its rows', half({ ...G, Filter: 'FlateDecode', DecodeParms: { Predictor: 12, Columns: 40 } }, flate(filled(40 * 41, 0))), 1],
  ]);

  it('refuses them at seal time in a copy an earlier canonicalizer wrote', async () => {
    await sealRefuses(cases[0]![1]);
    await sealRefuses(cases[3]![1]);
  });
});

describe('an image sized by a fraction, or with a side the browser cannot draw', () => {
  const half = (dict: Record<string, unknown>, data: Uint8Array): Pdf => () => imagePdf(data, { BitsPerComponent: 8, ...dict });
  const G = { Width: 40, ColorSpace: 'DeviceGray' };
  const CMYK = { Width: 20, ColorSpace: 'DeviceCMYK' };
  const tall = (height: number): Pdf => half({ Width: 1, Height: height, ColorSpace: 'DeviceGray', Filter: 'FlateDecode' }, flate(filled(height, 0)));
  // pdf.js sizes the data by the fraction and pads what is missing black;
  // PDFium by the whole number, and pads white after RunLength, in CMYK or
  // under /Decode [1 0]. No rule held the data to a size: measured, pdf.js
  // against PDFium, 0.50 against 0.00 for the first three.
  const cases: Array<[string, Pdf]> = [
    ['a Flate CMYK image of /Height 20.5 with half its rows', half({ ...CMYK, Height: PDFNumber.of(20.5), Filter: 'FlateDecode' }, flate(filled(800, 0)))],
    ['a Flate CMYK image of /Width 20.5 with half its rows', half({ ...CMYK, Width: PDFNumber.of(20.5), Height: 20, Filter: 'FlateDecode' }, flate(filled(800, 0)))],
    ['a RunLength gray image of /Height 40.5 with half its rows', half({ ...G, Height: PDFNumber.of(40.5), Filter: 'RunLengthDecode' }, runLength(filled(800, 0xff)))],
    // The browser build of pdf.js drops this one; PDFium draws it.
    ['an unfiltered RGB image of /Height 20.5 with half its rows', half({ Width: 20, Height: PDFNumber.of(20.5), ColorSpace: 'DeviceRGB' }, filled(600, 0xff))],
    ['a Flate gray image of /Height 40.5 with all its rows', half({ ...G, Height: PDFNumber.of(40.5), Filter: 'FlateDecode' }, flate(filled(1640, 0)))],
    // Measured: the browser's pdf.js 0.00, PDFium 1.00 (and node's pdf.js, which the upload check runs, 1.00).
    ['a black image one pixel wide and 65536 high', tall(65536)],
    ['a black image one pixel wide and 131071 high', tall(131071)],
    ['a black image 65536 wide and one pixel high', half({ Width: 65536, Height: 1, ColorSpace: 'DeviceGray', Filter: 'FlateDecode' }, flate(filled(65536, 0)))],
  ];
  refusesEach(cases);

  acceptsEach([
    ['a black image one pixel wide and 65535 high', tall(65535), 1],
  ]);

  it('refuses them at every seal, whatever version wrote the copy', async () => {
    await sealRefuses(cases[0]![1], RESOURCES_MESSAGE, true);
    await sealRefuses(cases[5]![1], RESOURCES_MESSAGE, true);
  });
});

describe('predictors, which both viewers undo (Ghostscript writes its Flate images with one)', () => {
  const inPage = (content: Uint8Array): Pdf => () => contentPdf(content);
  const PNG_INLINE = '/W 10 /H 10 /CS /G /BPC 8 /F /Fl';
  /** `rows` PNG rows of `row` zero bytes, each under `tag`, and `rest` bytes of one more. */
  const pngRows = (rows: number, row: number, rest = 0, tag = 2) => {
    const out = new Uint8Array(rows * (row + 1) + (rest > 0 ? rest + 1 : 0));
    for (let at = 0; at < out.length; at += row + 1) out[at] = tag;
    return out;
  };
  // Ghostscript gives the predictor the image's /Columns and no
  // /BitsPerComponent, so below 8 bits its rows are wider than the image's
  // and the last one is only begun: 200 x 121 at 2 bits is 6050 bytes, 30
  // rows of 200 and 50 of the next. Both viewers read the predictor's
  // output as one run of bytes (measured alike, row for row).
  const TWO_BIT = { Width: 200, Height: 121, BitsPerComponent: 2, ColorSpace: 'DeviceGray', Filter: 'FlateDecode', DecodeParms: { Predictor: 15, Columns: 200 } };
  const tiff = (bits: number, extra: Record<string, unknown> = {}) => ({
    Width: 8, Height: 8, BitsPerComponent: bits, ColorSpace: 'DeviceGray', Filter: 'FlateDecode',
    DecodeParms: { Predictor: 2, Columns: 8, BitsPerComponent: bits, ...extra },
  });

  acceptsEach([
    ['an inline image with a PNG /Predictor', inPage(inlineImage(`${PNG_INLINE} /DP << /Predictor 15 /Columns 10 >>`, flate(pngRows(10, 10)))), 1],
    ['an inline RGB image with one, as Ghostscript writes it', inPage(inlineImage(
      '/W 4 /H 4 /CS /RGB /BPC 8 /F /Fl /DP << /Predictor 15 /Columns 4 /Colors 3 >>', flate(pngRows(4, 12)),
    )), 1],
    ['an inline image with a TIFF /Predictor at 8 bits', inPage(inlineImage(`${PNG_INLINE} /DP << /Predictor 2 /Columns 10 >>`, flate(filled(100, 0)))), 1],
    ['a 2-bit image whose last predictor row is only begun', () => imagePdf(flate(pngRows(30, 200, 50)), TWO_BIT), 1],
    ['an inline 2-bit image like it', inPage(inlineImage(
      '/W 20 /H 13 /CS /G /BPC 2 /F /Fl /DP << /Predictor 15 /Columns 20 >>', flate(pngRows(3, 20, 5)),
    )), 1],
    ['an image with a TIFF predictor at 8 bits', () => imagePdf(flate(filled(64, 0)), tiff(8)), 1],
    ['a 1-bit image with a TIFF predictor over whole bytes', () => imagePdf(flate(filled(800, 0)), { ...tiff(1, { Columns: 80 }), Width: 80, Height: 80 }), 1],
  ]);

  refusesEach([
    ['a 2-bit image one byte short of the row it begins', () => imagePdf(flate(pngRows(30, 200, 49)), TWO_BIT)],
    ['an inline image with a PNG /Predictor one byte short', inPage(inlineImage(`${PNG_INLINE} /DP << /Predictor 15 /Columns 10 >>`, flate(pngRows(9, 10, 9))))],
    // pdf.js drops an image at a row tagged above 4, PDFium copies the row.
    ['an inline image whose PNG row has an unknown tag', inPage(inlineImage(`${PNG_INLINE} /DP << /Predictor 15 /Columns 10 >>`, flate(pngRows(10, 10, 0, 5))))],
    ['an inline image with /Predictor 3', inPage(inlineImage(`${PNG_INLINE} /DP << /Predictor 3 >>`, flate(filled(100, 0))))],
    ['an inline image with a fractional /Predictor', inPage(inlineImage(`${PNG_INLINE} /DP << /Predictor 2.5 >>`, flate(filled(100, 0))))],
    ['an inline image whose predictor has /BPC, which pdf.js alone reads', inPage(inlineImage(`${PNG_INLINE} /DP << /Predictor 15 /Columns 10 /BPC 8 >>`, flate(pngRows(10, 10))))],
    ['an inline image whose predictor has /Columns 0', inPage(inlineImage(`${PNG_INLINE} /DP << /Predictor 15 /Columns 0 >>`, flate(pngRows(10, 10))))],
    ['an inline image with a predictor before its last filter', inPage(inlineImage(
      '/W 10 /H 10 /CS /G /BPC 8 /F [/Fl /AHx] /DP [<< /Predictor 15 /Columns 10 >> null]', flate(asciiHex(pngRows(10, 10))),
    ))],
    // A TIFF predictor below 8 bits: pdf.js adds sample to sample, PDFium
    // byte to byte (0.00 against 0.98 measured at 2 and 4 bits).
    ['an image with a TIFF predictor at 4 bits', () => imagePdf(flate(filled(32, 0x11)), tiff(4))],
    ['an image with a TIFF predictor at 2 bits', () => imagePdf(flate(filled(16, 0x55)), tiff(2))],
    ['a 1-bit image with a TIFF predictor of three colours', () => imagePdf(flate(filled(24, 0)), { ...tiff(1, { Colors: 3 }), ColorSpace: 'DeviceRGB' })],
    ['a 1-bit image with a TIFF predictor whose rows end inside a byte', () => imagePdf(flate(filled(8, 0)), tiff(1, { Columns: 5 }))],
    ['an inline image with a TIFF predictor at 4 bits', inPage(inlineImage(
      '/W 8 /H 8 /CS /G /BPC 4 /F /Fl /DP << /Predictor 2 /Columns 8 /BitsPerComponent 4 >>', flate(filled(32, 0x11)),
    ))],
    ['an /Indexed lookup table with a TIFF predictor at 4 bits', lookupPdf((doc) => streamOf(doc, flate(PALETTE), {
      Filter: 'FlateDecode', DecodeParms: { Predictor: 2, Columns: 6, BitsPerComponent: 4 },
    }))],
  ]);

  // A row of 2^31 bits or more. pdf.js works a row's bytes out in 32 bits,
  // so /Columns 2^29 + 40 at 8 bits is a row of 40 bytes to it; PDFium
  // refuses parameters whose product does not fit an integer and draws
  // nothing. Measured on a black square: pdf.js 1.00, PDFium 0.00.
  const WRAP = 2 ** 29;
  const wide = (parms: Record<string, unknown>, data: Uint8Array): Pdf => () => imagePdf(flate(data), {
    Width: 40, Height: 40, BitsPerComponent: 8, ColorSpace: 'DeviceGray', Filter: 'FlateDecode', DecodeParms: parms,
  });
  refusesEach([
    ['an image whose PNG predictor row passes 2^31 bits in /Columns', wide({ Predictor: 15, Columns: WRAP + 40 }, pngRows(40, 40))],
    ['one whose TIFF predictor row does', wide({ Predictor: 2, Columns: WRAP + 40 }, filled(1600, 0))],
    ['one whose row passes it in /Colors', wide({ Predictor: 15, Columns: 40, Colors: WRAP / 40 + 1 }, pngRows(40, 40))],
    ['one whose row passes it only as a product', wide({ Predictor: 15, Columns: 2 ** 16, Colors: 2 ** 13, BitsPerComponent: 4 }, pngRows(40, 40))],
    ['one whose row is seven bits short of it, past what PDFium takes', wide({ Predictor: 15, Columns: 2 ** 31 - 7, BitsPerComponent: 1 }, pngRows(40, 40))],
    ['an inline image whose PNG predictor row passes 2^31 bits', inPage(inlineImage(
      `${PNG_INLINE} /DP << /Predictor 15 /Columns ${WRAP + 10} >>`, flate(pngRows(10, 10)),
    ))],
    ['an /Indexed lookup table under such a predictor', lookupPdf((doc) => streamOf(doc, flate(Uint8Array.of(0, ...PALETTE)), {
      Filter: 'FlateDecode', DecodeParms: { Predictor: 12, Columns: WRAP + PALETTE.length },
    }))],
  ]);

  it('refuses the TIFF ones at seal time, in any copy', async () => {
    await sealRefuses(() => imagePdf(flate(filled(32, 0x11)), tiff(4)), RESOURCES_MESSAGE, true);
  });

  it('and a row past 2^31 bits likewise', async () => {
    await sealRefuses(wide({ Predictor: 2, Columns: WRAP + 40 }, filled(1600, 0)), RESOURCES_MESSAGE, true);
  });
});

describe('ASCII85, ASCIIHex and RunLength data the viewers end or read differently', () => {
  const A85 = { Filter: 'ASCII85Decode' };
  const G = { Width: 40, Height: 40, BitsPerComponent: 8, ColorSpace: 'DeviceGray' };
  const WHITE_COVER = '1 g 0 0 600 800 re f ';
  /** The square, then bytes pdf.js reads on through and PDFium stops at, then a white cover only pdf.js reaches. */
  const stopsAt = (bytes: string) => Buffer.concat([ascii85(square, false), latin1(bytes), ascii85(latin1(WHITE_COVER))]);
  const cases: Array<[string, Pdf]> = [
    // pdf.js 0.00 (it takes any byte for a digit and reads the cover), PDFium 1.00 (it stops at a byte above `u`).
    ['a form whose ASCII85 data holds a byte above `u`', () => formPdf(stopsAt('}'), A85)],
    ['a form whose ASCII85 data holds a control byte', () => formPdf(stopsAt('\0'), A85)],
    ['a form whose ASCII85 data has `z` inside a group', () => formPdf(Buffer.concat([latin1('!!z!!'), ascii85(square)]), A85)],
    ['an image whose ASCII85 data holds a byte above `u`', () => imagePdf(
      Buffer.concat([ascii85(filled(800, 0), false), latin1('{'), ascii85(filled(800, 0xff))]), { ...G, ...A85 },
    )],
    ['an ASCII85 stage under Flate with such a byte', () => formPdf(
      Buffer.concat([ascii85(flate(square), false), latin1('|!!')]), { Filter: ['ASCII85Decode', 'FlateDecode'] },
    )],
    // An odd digit with no end mark: pdf.js drops it, PDFium makes a byte of it (0.00 against 1.00 for a lookup table).
    ['an /Indexed lookup table of ASCIIHex data that ends on an odd digit', lookupPdf((doc) => streamOf(doc, latin1('000000FFFFF'), { Filter: 'ASCIIHexDecode' }))],
    // A run cut off: PDFium fills it with zero bytes, pdf.js ends the data.
    ['an image whose RunLength data ends on a run\'s length byte', () => imagePdf(Uint8Array.from([...runLength(filled(1500, 0)).subarray(0, -1), 99]), { ...G, Filter: 'RunLengthDecode' })],
    ['an image whose RunLength data ends on a repeat with no byte to repeat', () => imagePdf(Uint8Array.from([...runLength(filled(1500, 0)).subarray(0, -1), 157]), { ...G, Filter: 'RunLengthDecode' })],
  ];
  refusesEach(cases);

  acceptsEach([
    ['a form of sound ASCII85 data', () => formPdf(ascii85(square), A85), 1],
    ['a form of ASCII85 data with no end mark', () => formPdf(ascii85(square, false), A85), 1],
    ['a form of ASCII85 data broken into lines', () => formPdf(latin1(Buffer.from(ascii85(square)).toString('latin1').replace(/(.{10})/g, '$1\r\n \t')), A85), 1],
    ['an image of ASCII85 data with `z` groups', () => imagePdf(ascii85(filled(1600, 0)), { ...G, ...A85 }), 1],
    ['an /Indexed lookup table of ASCIIHex data with an odd digit before its end mark', lookupPdf((doc) => streamOf(doc, latin1('000000FFFFF>'), { Filter: 'ASCIIHexDecode' })), 1],
    ['an /Indexed lookup table of ASCIIHex data with no end mark', lookupPdf((doc) => streamOf(doc, latin1('000000 FFFFFF'), { Filter: 'ASCIIHexDecode' })), 1],
    ['an image of RunLength data with no end-of-data byte', () => imagePdf(runLength(filled(1600, 0)).subarray(0, -1), { ...G, Filter: 'RunLengthDecode' }), 1],
  ]);

  it('refuses them at seal time in a copy an earlier canonicalizer wrote', async () => {
    await sealRefuses(cases[0]![1]);
    await sealRefuses(cases[5]![1]);
  });
});

describe('/BitsPerComponent PDFium does not draw (find_019jiPqsWkjQLWikdZEG7FED)', () => {
  const white = (bits: unknown, extra: Record<string, unknown> = {}, data = flate(filled(64, 0xff))): Pdf => () => imagePdf(data, {
    Width: 8, Height: 8, ColorSpace: 'DeviceGray', Filter: 'FlateDecode', ...(bits === undefined ? {} : { BitsPerComponent: bits }), ...extra,
  }, BLACK_SQUARE + DRAW_IMAGE);
  const cases: Array<[string, Pdf]> = [
    // A white image over the black square: pdf.js draws it (0.00), PDFium drops it (1.00).
    ['a Flate image of 3 bits per component', white(3)],
    ['an unfiltered image of 3 bits per component', () => imagePdf(filled(24, 0xff), { Width: 8, Height: 8, ColorSpace: 'DeviceGray', BitsPerComponent: 3 }, BLACK_SQUARE + DRAW_IMAGE)],
    ['an image of 7 bits per component', white(7)],
    ['an image of 32 bits per component', white(32, {}, flate(filled(256, 0xff)))],
    ['an image of 8.5 bits per component', white(PDFNumber.of(8.5))],
    ['an image whose /BitsPerComponent is a reference', () => imagePdf(flate(filled(64, 0xff)), (doc) => ({
      Width: 8, Height: 8, ColorSpace: 'DeviceGray', Filter: 'FlateDecode', BitsPerComponent: doc.context.register(PDFNumber.of(8)),
    }))],
    ['an image whose /BitsPerComponent is null', white(PDFNull)],
    // pdf.js drops an image with none (0.00); PDFium knows a JPEG is 8 bits and draws it (1.00).
    ['a DCT image with no /BitsPerComponent', () => imagePdf(BLACK_JPEG, { Width: 64, Height: 64, ColorSpace: 'DeviceGray', Filter: 'DCTDecode' })],
    // pdf.js paints the mask (1.00); PDFium drops one whose value is past 16 (0.00).
    ['an image mask of 32 bits per component', () => imagePdf(filled(8, 0), { ImageMask: true, Width: 8, Height: 8, BitsPerComponent: 32 }, `0 g ${DRAW_IMAGE}`)],
    ['an image whose /SMask has 3 bits per component', () => imagePdf(filled(64, 0), (doc) => ({
      ...GRAY, Width: 8, Height: 8, SMask: streamOf(doc, filled(24, 0xff), { Width: 8, Height: 8, ColorSpace: 'DeviceGray', BitsPerComponent: 3 }),
    }))],
    // pdf.js looks no name up for an XObject and draws it in gray (1.00); PDFium draws nothing (0.00).
    ['an image in a colour space named through the resources', () => pagePdf((doc) => ({
      content: DRAW_IMAGE,
      resources: {
        ColorSpace: { Cs1: 'DeviceGray' },
        XObject: { Im0: streamOf(doc, filled(64, 0), { Type: 'XObject', Subtype: 'Image', Width: 8, Height: 8, BitsPerComponent: 8, ColorSpace: 'Cs1' }) },
      },
    }))],
  ];
  refusesEach(cases);

  acceptsEach([
    ['an image of 4 bits per component', white(4, {}, flate(filled(32, 0xff))), 0],
    ['an image of 16 bits per component', white(16, {}, flate(filled(128, 0xff))), 0],
    ['an image mask with /BitsPerComponent 1', () => imagePdf(filled(8, 0), { ImageMask: true, Width: 8, Height: 8, BitsPerComponent: 1 }, `0 g ${DRAW_IMAGE}`), 1],
    ['an image mask with no /BitsPerComponent', () => imagePdf(filled(8, 0), { ImageMask: true, Width: 8, Height: 8 }, `0 g ${DRAW_IMAGE}`), 1],
  ]);

  it('refuses each by its dictionary, before any data is decoded, so at every seal', async () => {
    for (const [, pdf] of cases) {
      const doc = await PDFDocument.load(await pdf());
      expect(() => assertResourcesDrawAlike(doc)).toThrow(ResourceDrawError);
    }
    await sealRefuses(cases[0]![1], RESOURCES_MESSAGE, true);
  });

  it('keeps the two lists of sample sizes equal', () => {
    expect([...INLINE_IMAGE_BITS]).toEqual([...IMAGE_BITS]);
  });
});

const GRAY_INLINE = '/CS /G /BPC 8';

describe('inline image data (find_01Xac5K2b47BbVx1RjVdfsZe, find_01BjBE4oWgqkA4HN7RYz2yFy)', () => {
  const inPage = (content: Uint8Array): Pdf => () => contentPdf(content);
  const inForm = (content: Uint8Array): Pdf => () => contentPdf(content, { inForm: true });
  const shortFlate = inlineImage(`/W 40 /H 40 ${GRAY_INLINE} /F /Fl`, flate(filled(800, 0xff)));
  const early2 = inlineImage(`/W 20 /H 38 ${GRAY_INLINE} /F /LZW /DP << /EarlyChange 2 >>`, lzwForEarlyChange2(0xff, 90, 760));
  const corrupt = inlineImage(`/W 100 /H 100 ${GRAY_INLINE} /F /Fl`, flateThenBadBlocks(filled(5000, 0)));
  const corruptSmall = inlineImage(`/W 10 /H 10 ${GRAY_INLINE} /F /Fl`, flateThenBadBlocks(filled(50, 0)));
  const cases: Array<[string, Pdf]> = [
    // pdf.js 0.00, PDFium 0.67.
    ['an inline LZW image with /EarlyChange 2', inPage(early2)],
    ['one inside a Form XObject', inForm(early2)],
    ['an inline LZW image with /EarlyChange null', inPage(inlineImage(`/W 20 /H 38 ${GRAY_INLINE} /F /LZW /DP << /EarlyChange null >>`, lzwLiterals(filled(760, 0))))],
    ['an inline LZW image whose /DP is an array', inPage(inlineImage(`/W 20 /H 38 ${GRAY_INLINE} /F /LZW /DP [ << >> ]`, lzwLiterals(filled(760, 0))))],
    // Short data: pdf.js pads white (0.00), PDFium black (0.50).
    ['an inline Flate gray image with half its rows', inPage(shortFlate)],
    ['one inside a Form XObject', inForm(shortFlate)],
    ['an inline Flate RGB image with half its rows', inPage(inlineImage('/W 20 /H 20 /CS /RGB /BPC 8 /F /Fl', flate(filled(600, 0xff))))],
    ['an inline Flate CMYK image with half its rows', inPage(inlineImage('/W 20 /H 20 /CS /CMYK /BPC 8 /F /Fl', flate(filled(800, 0))))],
    ['an inline LZW gray image with half its rows', inPage(inlineImage(`/W 40 /H 40 ${GRAY_INLINE} /F /LZW`, lzwLiterals(filled(800, 0xff))))],
    ['an inline RunLength gray image with half its rows', inPage(inlineImage(`/W 40 /H 40 ${GRAY_INLINE} /F /RL`, runLength(filled(800, 0xff))))],
    ['an inline ASCIIHex gray image with half its rows', inPage(inlineImage(`/W 40 /H 40 ${GRAY_INLINE} /F /AHx`, asciiHex(filled(800, 0xff))))],
    // Corrupt Flate data: pdf.js drops the image (0.00), PDFium draws the rows before the fault (1.00).
    ['an inline Flate image whose data ends in bad blocks', inPage(corrupt)],
    ['one inside a Form XObject', inForm(corrupt)],
    ['a small one, which pdf.js decodes inside the operator list', inPage(corruptSmall)],
    ['an inline Flate image whose data opens with a match before any output', inPage(inlineImage(`/W 80 /H 80 ${GRAY_INLINE} /F /Fl`, flateWithEarlyMatch(filled(6397, 0xff))))],
    ['an inline LZW image whose data starts with a table code', inPage(inlineImage(`/W 20 /H 20 ${GRAY_INLINE} /F /LZW`, lzwStartingInTable(filled(399, 0))))],
    ['an inline Flate image with a wrong checksum, which PDFium would read on past', inPage(inlineImage(`/W 10 /H 10 ${GRAY_INLINE} /F /Fl`, withWrongChecksum(flate(filled(100, 0)))))],
    // Filters PDFium cannot size inline data by, or does not know there.
    ['an inline image under /JBIG2Decode', inPage(inlineImage(`/W 10 /H 10 ${GRAY_INLINE} /F /JBIG2Decode`, filled(100, 0)))],
    ['an inline image under an unknown filter', inPage(inlineImage(`/W 10 /H 10 ${GRAY_INLINE} /F /Nope`, filled(100, 0)))],
    ['an inline image with an image filter that is not the last', inPage(inlineImage(`/W 10 /H 10 ${GRAY_INLINE} /F [/DCT /AHx]`, asciiHex(filled(100, 0))))],
    ['an inline image of 3 bits per component', inPage(inlineImage('/W 8 /H 8 /CS /G /BPC 3 /F /Fl', flate(filled(24, 0xff)), { before: BLACK_SQUARE }))],
    ['an inline image mask of 8 bits per component', inPage(inlineImage('/IM true /W 8 /H 8 /BPC 8', filled(8, 0), { before: '0 g ' }))],
    ['an inline image with a fractional width', inPage(inlineImage(`/W 2.5 /H 2 ${GRAY_INLINE}`, filled(6, 0)))],
  ];
  refusesEach(cases);

  acceptsEach([
    ['an inline Flate image', inPage(inlineImage(`/W 100 /H 100 ${GRAY_INLINE} /F /Fl`, flate(filled(10000, 0)))), 1],
    ['one inside a Form XObject', inForm(inlineImage(`/W 100 /H 100 ${GRAY_INLINE} /F /Fl`, flate(filled(10000, 0)))), 1],
    ['an inline LZW image', inPage(inlineImage(`/W 40 /H 40 ${GRAY_INLINE} /F /LZW`, lzwEncoded(filled(1600, 0)))), 1],
    ['an inline LZW image under /EarlyChange 0', inPage(inlineImage(`/W 40 /H 40 ${GRAY_INLINE} /F /LZW /DP << /EarlyChange 0 >>`, lzwEncoded(filled(1600, 0), 0))), 1],
    ['an inline RunLength image', inPage(inlineImage(`/W 40 /H 40 ${GRAY_INLINE} /F /RL`, runLength(filled(1600, 0)))), 1],
    ['an inline ASCIIHex image', inPage(inlineImage(`/W 40 /H 40 ${GRAY_INLINE} /F /AHx`, asciiHex(filled(1600, 0)))), 1],
    ['an inline ASCIIHex over Flate image, by its full filter names', inPage(inlineImage(
      `/W 40 /H 40 ${GRAY_INLINE} /Filter [/ASCIIHexDecode /FlateDecode]`, asciiHex(flate(filled(1600, 0))),
    )), 1],
    ['an inline DCT image, left to the viewers', inPage(inlineImage(`/W 64 /H 64 ${GRAY_INLINE} /F /DCT`, BLACK_JPEG)), 1],
  ]);

  it('refuses them at seal time in a copy an earlier canonicalizer wrote', async () => {
    await sealRefuses(inPage(shortFlate));
    // The data rule comes before pdf.js's own warning for the image it drops.
    await sealRefuses(inForm(corrupt));
    // A rule of the content lexer's own fails the content check before either.
    await sealRefuses(inPage(early2), GRAPHICS_MESSAGE);
  });

  it('takes pdf.js\'s word for an inline image it drops, and not for the stub of an Image XObject', async () => {
    // pdf.js warns from the image's decode, apart from the operator list.
    const large = await contentPdf(corrupt);
    const largeErr = await assertPdfjsDrawsAllContent(large, await PDFDocument.load(large)).catch((e: unknown) => e);
    expect(largeErr).toBeInstanceOf(PdfjsContentError);
    expect((largeErr as PdfjsContentError).kind).toBe('inline_image_dropped');
    expect((largeErr as PdfjsContentError).warning).toBe('Unable to decode image "img_p0_1": "FormatError: Unknown block type in flate stream".');
    // A small one in page content is decoded inside the operator list.
    const small = await contentPdf(corruptSmall);
    const smallErr = await assertPdfjsDrawsAllContent(small, await PDFDocument.load(small)).catch((e: unknown) => e);
    expect((smallErr as PdfjsContentError).kind).toBe('inline_image_dropped');
    expect((smallErr as PdfjsContentError).warning).toBe('Unable to decode inline image: "FormatError: Unknown block type in flate stream".');
    // An honest Image XObject is checked through a one-pixel stub of 64
    // bytes of its data, which fails the same way and says nothing of it.
    const honest = await imagePdf(flate(filled(300 * 200, 0x80).map((v, i) => (v + i * 7) & 0xff)), { ...GRAY, Width: 300, Height: 200, Filter: 'FlateDecode' });
    const doc = await PDFDocument.load(honest);
    expect((await pdfjsEvaluatorWarnings(honest, doc)).some((warning) => warning.startsWith('Unable to decode image "'))).toBe(true);
    await assertPdfjsDrawsAllContent(honest, doc);
    // Nor when pdf.js paints the image many times through one operator, which does not carry its size.
    const tiled = await imagePdf(flate(filled(300 * 200, 0x80).map((v, i) => (v + i * 7) & 0xff)), {
      ...GRAY, Width: 300, Height: 200, Filter: 'FlateDecode',
    }, Array.from({ length: 12 }, (_, i) => `q 20 0 0 20 ${100 + 20 * i} 100 cm /Im0 Do Q`).join(' '));
    await assertPdfjsDrawsAllContent(tiled, await PDFDocument.load(tiled));
    accepted(await canonicalizeUploadedPdf(tiled));
  });
});

describe('where an inline image ends (find_01Fy6ApcyDCzyTa9xxm33T4c)', () => {
  const balance = (content: string | Uint8Array) => graphicsStateBalance(typeof content === 'string' ? latin1(content) : content);
  /** 60 bytes of stored data that hold an `EI`, operators and a comment. */
  const planted = (space: string) => {
    const inner = 'aa EI 0 g 100 100 200 200 re f %';
    return Buffer.concat([latin1(`q 1 0 0 1 0 0 cm BI /W 60 /H 1 /CS ${space} /BPC 8 ID ${inner}${'x'.repeat(60 - inner.length)}`), latin1(' EI Q\n')]);
  };
  // A one-component space only resources can name, black at 0 (colour-check.ts refuses /CalGray).
  const named = (doc: PDFDocument) => ({
    ColorSpace: { Cs1: ['Separation', 'Spot', 'DeviceGray', doc.context.obj({ FunctionType: 2, Domain: [0, 1], C0: [0], C1: [1], N: 1 })] },
  });
  refusesEach([
    // pdf.js ends the image at the planted `EI` and paints the square
    // (1.00); PDFium takes the 60 bytes the dictionary sizes (0.00).
    ['stored data with an `EI` and operators planted inside its size', () => contentPdf(planted('/G'))],
    ['the same inside a Form XObject', () => contentPdf(planted('/G'), { inForm: true })],
    ['the same in a colour space named through the resources', () => contentPdf(planted('/Cs1'), { resources: named })],
    // The reverse: PDFium ends at the first `EI` and runs what follows;
    // pdf.js reads on through the byte that is not text.
    ['stored data of its size, then an `EI` pdf.js reads past', () => contentPdf(latin1(
      `q 1 0 0 1 0 0 cm BI /W 4 /H 1 ${GRAY_INLINE} ID abcd EI \xff ${BLACK_SQUARE}\nEI Q\n`,
    ))],
    // pdf.js leaves out the byte after `ID` whatever it is (white pixel,
    // 0.00); PDFium only white space, and reads `(` as the pixel (1.00).
    ['data that starts right after ID, with no white space', () => contentPdf(inlineImage(`/W 1 /H 1 ${GRAY_INLINE}`, Uint8Array.of(0xff), { id: 'ID(', tail: ' EI Q\n' }))],
    ['stored data longer than its size', () => contentPdf(inlineImage(`/W 2 /H 2 ${GRAY_INLINE}`, filled(6, 0x41)))],
    ['stored data shorter than its size', () => contentPdf(inlineImage(`/W 2 /H 2 ${GRAY_INLINE}`, filled(3, 0)))],
    ['Flate data with more than white space before the EI', () => contentPdf(inlineImage(`/W 10 /H 10 ${GRAY_INLINE} /F /Fl`, flate(filled(100, 0)), { tail: ' xx\nEI Q\n' }))],
    ['RunLength data with no end-of-data byte', () => contentPdf(inlineImage(`/W 10 /H 10 ${GRAY_INLINE} /F /RL`, runLength(filled(100, 0)).subarray(0, 101)))],
    ['LZW data with no end-of-data code', () => contentPdf(inlineImage(`/W 10 /H 10 ${GRAY_INLINE} /F /LZW`, lzwLiterals(filled(100, 0), 1, false)))],
    ['ASCII85 data whose end mark is spaced out', () => contentPdf(inlineImage(`/W 1 /H 4 ${GRAY_INLINE} /F /A85`, latin1('!!!!!~ >')))],
    ['a colour space the content\'s own resources do not hold', () => contentPdf(inlineImage('/W 2 /H 2 /CS /Cs9 /BPC 8', filled(4, 0)), { resources: named })],
    ['a colour space named /I, which PDFium looks up as /Indexed', () => contentPdf(inlineImage('/W 2 /H 2 /CS /I /BPC 8', filled(4, 0)), {
      resources: () => ({ ColorSpace: { I: 'DeviceGray', Indexed: 'DeviceRGB' } }),
    })],
  ]);

  acceptsEach([
    ['stored data of exactly its size', () => contentPdf(inlineImage(`/W 2 /H 2 ${GRAY_INLINE}`, filled(4, 0))), 1],
    ['stored data in a colour space named through the resources', () => contentPdf(inlineImage('/W 2 /H 2 /CS /Cs1 /BPC 8', filled(4, 0)), { resources: named }), 1],
    ['the same inside a Form XObject with resources of its own', () => contentPdf(inlineImage('/W 2 /H 2 /CS /Cs1 /BPC 8', filled(4, 0)), { resources: named, inForm: true }), 1],
    ['stored data that holds `EI` followed by a byte that is not text, as binary data may', () => contentPdf(
      inlineImage(`/W 8 /H 1 ${GRAY_INLINE}`, latin1('\x00 EI \xff\x00\x00'), { before: '' }),
    ), 0.875],
    ['a form that ends with its inline image\'s EI', () => pagePdf((doc) => ({
      content: '/X0 Do',
      resources: {
        XObject: {
          X0: streamOf(doc, latin1(`q 200 0 0 200 100 100 cm BI /W 1 /H 1 ${GRAY_INLINE} ID \x00\nEI`), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800] }),
        },
      },
    })), 1],
    // As Ghostscript 10 writes small images: an 8x8 mask, a gray image, an RGB one.
    ['an image mask as Ghostscript writes one', () => contentPdf(latin1(
      '0 g q 200 0 0 200 100 100 cm\nBI\n/IM true\n/W 8\n/H 8\n/BPC 1\n/D[1\n0]\nID \xff\xff\xff\xff\xff\xff\xff\xff\nEI Q\n',
    )), 1],
    ['a gray image as Ghostscript writes one', () => contentPdf(latin1(
      `q 200 0 0 200 100 100 cm\nBI\n/CS/G\n/W 4\n/H 4\n/BPC 8\nID ${'\x00'.repeat(16)}\nEI Q\n`,
    )), 1],
    ['an RGB image as Ghostscript writes one', () => contentPdf(latin1(
      `q 200 0 0 200 100 100 cm\nBI\n/CS/RGB\n/W 2\n/H 2\n/BPC 8\nID ${'\x00'.repeat(12)}\nEI Q\n`,
    )), 1],
  ]);

  // The same at upload. pdf.js draws the twelve bytes as the 2 x 2 RGB image
  // they are under `A#41` (1.00); the four bytes that would fill the twin's
  // one component are not that image.
  describe('in a colour space whose name holds `#` and two hex digits once decoded, next to a key that is the name decoded again', () => {
    const twins = (doc: PDFDocument) => ({ ColorSpace: { 'A#2341': 'DeviceRGB', AA: named(doc).ColorSpace.Cs1 } });
    refusesEach([['stored data sized for the twin', () => contentPdf(inlineImage('/W 2 /H 2 /CS /A#2341 /BPC 8', filled(4, 0)), { resources: twins })]]);
    acceptsEach([['stored data sized for the space the viewers find', () => contentPdf(inlineImage('/W 2 /H 2 /CS /A#2341 /BPC 8', filled(12, 1)), { resources: twins }), 1]]);
  });

  // `/A#2341` is the name `A#41` to the lexer and to both viewers; decoded
  // a second time it would be `AA`, a key the resources may hold as well.
  it('sizes stored data by the colour space under the name as the viewers decode it, not under that name decoded again', async () => {
    const spaces = () => ({ ColorSpace: { 'A#2341': 'DeviceRGB', AA: 'DeviceGray' } });
    const check = async (data: Uint8Array, resources: () => Record<string, unknown> = spaces) =>
      assertStreamDataReadsAlike(await PDFDocument.load(await contentPdf(inlineImage('/W 2 /H 2 /CS /A#2341 /BPC 8', data), { resources })));
    // Four bytes are a 2 x 2 image in the twin's /DeviceGray, a third of one in the /DeviceRGB both viewers find.
    await expect(check(filled(4, 0))).rejects.toThrow('An inline image\'s data is not the bytes its dictionary sizes');
    // Not zeros: those past the size would pass for the white space before an `EI`.
    await check(filled(12, 1));
    await expect(check(filled(4, 0), () => ({ ColorSpace: { AA: 'DeviceGray' } })))
      .rejects.toThrow('An inline image names a colour space its content stream\'s own resources do not hold');
  });

  it('reads each inline image where pdf.js reads it, and holds its end to the dictionary\'s size', () => {
    const content = latin1(`q BI /W 3 /H 1 ${GRAY_INLINE} ID abc\nEI Q q BI /IM true /W 8 /H 2 /F /AHx ID 00ff>\nEI Q`);
    expect(inlineImagesOf(content)).toMatchObject([
      { start: 32, length: 3, end: 36, filters: [], width: 3, height: 1, bits: 8, components: 1 },
      { length: 5, filters: ['ASCIIHexDecode'], early: [1], width: 8, height: 2, bits: 1, components: 1 },
    ]);
    expect(inlineImagesOf(latin1(`BI /W 1 /H 1 /CS /Cs1 /BPC 8 ID x EI`))).toMatchObject([{ space: 'Cs1', length: 1 }]);
    expect(balance(`q BI /W 3 /H 1 ${GRAY_INLINE} ID abc\nEI Q`)).toBe('balanced');
    for (const bad of [
      `q BI /W 3 /H 1 ${GRAY_INLINE} ID abcd\nEI Q`, // one byte over
      `q BI /W 3 /H 1 ${GRAY_INLINE} ID ab\nEI Q`, // one byte under
      `q BI /W 3 /H 1 ${GRAY_INLINE} ID/abc\nEI Q`, // no white space after ID
      `q BI /W 3 /H 1 ${GRAY_INLINE} ID abc`, // no EI: pdf.js makes one up at the end
      `q BI /W 3 /H 1 ${GRAY_INLINE} /F /AHx ID 616263>EIQ`, // an EI run into the next token
    ]) {
      expect(balance(bad)).toBe('unreadable');
      expect(inlineImagesOf(latin1(bad))).toBeUndefined();
    }
  });

  it('refuses the planted `EI` at seal time in a copy an earlier canonicalizer wrote', async () => {
    await sealRefuses(() => contentPdf(planted('/G')), GRAPHICS_MESSAGE);
    await sealRefuses(() => contentPdf(planted('/Cs1'), { resources: named }));
  });
});

describe('a canonical copy holding none of these still seals', () => {
  it('checks a copy with images, a lookup table and inline images, and seals it', async () => {
    const original = await pagePdf((doc) => ({
      content: Buffer.concat([
        latin1(`${DRAW_IMAGE} `), inlineImage(`/W 4 /H 4 ${GRAY_INLINE} /F /Fl`, flate(filled(16, 0))),
        inlineImage('/IM true /W 8 /H 8', filled(8, 0), { before: '0 g ' }),
      ]),
      resources: {
        XObject: {
          Im0: streamOf(doc, flate(filled(64, 0)), {
            Type: 'XObject', Subtype: 'Image', Width: 8, Height: 8, BitsPerComponent: 8, Filter: 'FlateDecode',
            ColorSpace: ['Indexed', 'DeviceRGB', 1, streamOf(doc, lzwEncoded(PALETTE), { Filter: 'LZWDecode' })],
          }),
        },
      },
    }));
    const canonical = accepted(await canonicalizeUploadedPdf(original));
    expect(await pageInk(canonical, SQUARE_REGION)).toBeCloseTo(1, 1);
    await sealOne(canonical);
    await sealOne(await olderCopy(original));
  });
});
