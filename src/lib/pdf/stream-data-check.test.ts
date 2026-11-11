/**
 * Stream data pdf.js (the signer's view) and PDFium (Chrome, Edge) read
 * differently is refused at upload and at seal time: lenient Flate and LZW
 * data, LZW /EarlyChange, /F on any stream, images whose data ends early or
 * fails to decode, and sample sizes PDFium does not draw. The readings in comments were measured with
 * pdf.js 4.10 and pypdfium2 on the copies an earlier canonicalizer accepted
 * (see __fixtures__/stream-data-pdf.ts).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { PDFDocument, PDFNull, PDFNumber, PDFString } from 'pdf-lib';
import { canonicalizeUploadedPdf, type CanonicalizeResult } from './canonicalize';
import { PdfDecodeLimitError } from './decode-limits';
import { isolatePageContents } from './page-content';
import { SealedContentStructureError, pageTreeLeaves } from './page-tree';
import { ResourceDrawError, assertImagesDecodeAlike, assertResourcesDrawAlike } from './resource-check';
import { renderSealedEnvelope, type SealRenderInput } from './seal-render';
import { assertStreamDataReadsAlike } from './stream-data-check';
import { appendUprightPages } from './upright-page';
import { solidPng } from '../verify/__fixtures__/sealed-pdf';
import { SQUARE_REGION } from './__fixtures__/divergence-pdf';
import { pageInk } from './__fixtures__/raster';
import {
  BLACK_JPEG, BLACK_SQUARE, DRAW_IMAGE, LzwCodes, asciiHex, filled, flate, flateThenBadBlocks, flateWithBadEmptyEnd,
  flateWithEarlyMatch, formPdf, imagePdf, lzwEncoded, lzwEndThenStored, lzwForEarlyChange2, lzwLiterals,
  lzwStartingInTable, pagePdf, runLength, streamOf, withWrongChecksum,
} from './__fixtures__/stream-data-pdf';

const latin1 = (text: string) => Buffer.from(text, 'latin1');
const REFUSED = { ok: false, key: 'unreadable_pdf' };
const RESOURCES_MESSAGE = "A document's canonical copy has content that viewers would draw differently, so it cannot be sealed.";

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

/**
 * A canonical copy as an earlier version wrote it, before these checks:
 * each page's content form, drawn upright, every stream as uploaded.
 */
async function olderCopy(original: Uint8Array): Promise<Uint8Array> {
  const source = await PDFDocument.load(original);
  isolatePageContents(source, pageTreeLeaves(source, { mode: 'source', maxPages: 10 }));
  const drawn = await PDFDocument.create({ updateMetadata: false });
  await appendUprightPages(drawn, source.getPages());
  const out = await PDFDocument.create({ updateMetadata: false });
  for (const page of await out.copyPages(drawn, drawn.getPageIndices())) out.addPage(page);
  return out.save({ useObjectStreams: false });
}

/** Seal `bytes` as the one document of an envelope; `contentChecked` as for a copy the current canonicalizer wrote. */
function seal(bytes: Uint8Array, contentChecked = false): Promise<Uint8Array> {
  const input: SealRenderInput = {
    fieldFont: 'sans',
    items: [{
      bytes, ...(contentChecked ? { contentChecked } : {}),
      fields: [{ type: 'SIGNATURE', page: 1, x: 0.6, y: 0.1, w: 0.3, h: 0.1, value: null, recipientId: 'r1' }],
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
  return renderSealedEnvelope(input, async () => new TextEncoder().encode('{}'));
}

/** The seal of an older copy of `pdf` fails with `message`; with `always`, a copy marked as checked fails too. */
async function sealRefuses(pdf: Pdf, message = RESOURCES_MESSAGE, always = false): Promise<void> {
  const older = await olderCopy(await pdf());
  const err = await seal(older).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(SealedContentStructureError);
  expect((err as Error).message).toBe(message);
  if (always) await expect(seal(older, true)).rejects.toThrow(message);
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
    ['a Flate CMYK image of its size', half({ ...CMYK, Filter: 'FlateDecode' }, flate(filled(1600, 0xff))), 1],
    ['a PNG-predicted image of its rows', half({ ...G, Filter: 'FlateDecode', DecodeParms: { Predictor: 12, Columns: 40 } }, flate(filled(40 * 41, 0))), 1],
  ]);

  it('refuses them at seal time in a copy an earlier canonicalizer wrote', async () => {
    await sealRefuses(cases[0]![1]);
    await sealRefuses(cases[3]![1]);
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
});
