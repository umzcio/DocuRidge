import { describe, expect, it, vi } from 'vitest';
import { FLATTEN_DPI, MAX_PAGE_PIXELS, MAX_RASTER_SIDE, MIN_DPI, encodePage, flattenPdf, pageRaster, pdfiumExactPoints, type FlattenOptions, type FlattenOutcome } from './flatten';
import { PdfiumPinError, loadPdfium } from './pdfium';
import { pdfiumWasmBytes } from './wasm-source';
import { readFlattenedCopy, type FlattenedPage } from './writer';
import {
  annotationFontPdf, contentPdf, decodeFlattenedPage, font, hiddenTextPdfs, manyPagesPdf, nestedFormFontPdf, textPdf, type3FontPdf, unembeddedCidPdf, widgetFontPdf, xfaPdf,
} from './__fixtures__/flatten-pdfs';
import { encryptedPdf } from '../pdf/__fixtures__/encrypted-pdf';
import { rawPdf } from '../pdf/__fixtures__/raw-pdf';

const wasm = pdfiumWasmBytes();
const options = (over: Partial<FlattenOptions> = {}): FlattenOptions => ({
  wasm,
  memoryCapBytes: 512 * 1024 * 1024,
  maxPages: 2000,
  maxImageBytes: () => 1e12,
  ...over,
});

function ok(outcome: FlattenOutcome) {
  if (!outcome.ok) throw new Error(`refused: ${outcome.key} ${outcome.font ?? ''} ${outcome.limit ?? ''}`);
  return outcome;
}

async function pages(bytes: Uint8Array): Promise<FlattenedPage[]> {
  return readFlattenedCopy(ok(await flattenPdf(bytes, options())).bytes, { maxPages: 2000 }).pages;
}

const ink = (pixels: Buffer) => pixels.reduce((n, v) => n + (v !== 255 ? 1 : 0), 0);

describe('flattenPdf', () => {
  it('draws each page at 200 DPI into a copy of our own shape, the same bytes every time', async () => {
    const bytes = manyPagesPdf(3);
    const a = ok(await flattenPdf(bytes, options()));
    const b = ok(await flattenPdf(bytes, options()));
    expect(Buffer.from(a.bytes).equals(Buffer.from(b.bytes))).toBe(true);
    expect(a.pageCount).toBe(3);
    const read = readFlattenedCopy(a.bytes, { maxPages: 2000 });
    expect(read.pages.map((p) => [p.widthPt, p.heightPt, p.width, p.height])).toEqual(
      Array.from({ length: 3 }, () => [612, 792, 1700, 2200]),
    );
    // A blue square on each page: RGB, not grey.
    expect(read.pages.every((p) => !p.gray)).toBe(true);
  });

  it('keeps a page that is all grey as 8-bit grey', async () => {
    const [page] = await pages(textPdf(font('Helvetica')));
    expect(page!.gray).toBe(true);
    expect(ink(decodeFlattenedPage(page!))).toBeGreaterThan(1000);
  });

  it('lays a page out as displayed: crop box, then /Rotate', async () => {
    const [cropped] = await pages(contentPdf('0 g 0 0 300 120 re f', '/CropBox [10 20 110 70]'));
    expect([cropped!.widthPt, cropped!.heightPt, cropped!.width, cropped!.height]).toEqual([100, 50, 278, 139]);
    const [turned] = await pages(contentPdf('0 g 0 0 150 120 re f', '/Rotate 90'));
    expect([turned!.widthPt, turned!.heightPt]).toEqual([120, 300]);
    // Upright: the left half of the unrotated page is now the top half.
    const px = decodeFlattenedPage(turned!);
    const at = (x: number, y: number) => px[y * turned!.width + x]!;
    expect(at(Math.floor(turned!.width / 2), 10)).toBe(0);
    expect(at(Math.floor(turned!.width / 2), turned!.height - 10)).toBe(255);
  });

  it('draws a hidden annotation as PDFium does on screen: not at all', async () => {
    const [shown] = await pages(annotationFontPdf(font('Helvetica')));
    const [hidden] = await pages(annotationFontPdf(font('Helvetica'), 2 | 4));
    expect(ink(decodeFlattenedPage(shown!))).toBeGreaterThan(ink(decodeFlattenedPage(hidden!)));
  });

  it('draws a form field as its appearance', async () => {
    const [page] = await pages(widgetFontPdf(font('Helvetica')));
    expect(ink(decodeFlattenedPage(page!))).toBeGreaterThan(500);
  });
});

describe('flattenPdf: the font rule', () => {
  const refusedFont = async (bytes: Uint8Array) => {
    const outcome = await flattenPdf(bytes, options());
    expect(outcome.ok).toBe(false);
    return outcome.ok ? null : { key: outcome.key, font: outcome.font };
  };

  it('accepts the standard fonts without their programs', async () => {
    for (const name of ['Helvetica', 'Times-Bold', 'Courier-Oblique', 'Symbol', 'ZapfDingbats']) {
      ok(await flattenPdf(textPdf(font(name)), options()));
    }
  });

  it('accepts Arial, Times New Roman and Courier New without their programs: PDFium draws them with the standard faces, pixel for pixel', async () => {
    const pairs: Array<[string, string]> = [
      ['Arial', 'Helvetica'], ['ArialMT', 'Helvetica'], ['Arial,Bold', 'Helvetica-Bold'], ['Arial-BoldMT', 'Helvetica-Bold'],
      ['Arial-ItalicMT', 'Helvetica-Oblique'], ['TimesNewRoman', 'Times-Roman'], ['TimesNewRomanPSMT', 'Times-Roman'],
      ['TimesNewRomanPS-BoldMT', 'Times-Bold'], ['CourierNew', 'Courier'], ['CourierNewPSMT', 'Courier'],
    ];
    for (const [alias, standard] of pairs) {
      for (const subtype of ['Type1', 'TrueType'] as const) {
        const [drawn] = await pages(textPdf(font(alias, subtype)));
        const [reference] = await pages(textPdf(font(standard)));
        expect(decodeFlattenedPage(drawn!).equals(decodeFlattenedPage(reference!)), `${alias} (${subtype})`).toBe(true);
      }
    }
  });

  it('refuses any other font the PDF does not embed, naming it', async () => {
    expect(await refusedFont(textPdf(font('Calibri')))).toEqual({ key: 'unembedded_font', font: 'Calibri' });
    expect(await refusedFont(textPdf(font('Verdana', 'TrueType')))).toEqual({ key: 'unembedded_font', font: 'Verdana' });
    // TrueType "Symbol" is not the standard Symbol to PDFium: it draws a stand-in.
    expect(await refusedFont(textPdf(font('Symbol', 'TrueType')))).toEqual({ key: 'unembedded_font', font: 'Symbol' });
    // A CJK font PDFium would draw blank.
    const cjk = '<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiMin-W3 /Encoding /UniJIS-UCS2-H /DescendantFonts [<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HeiseiMin-W3 /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> /FontDescriptor << /Type /FontDescriptor /FontName /HeiseiMin-W3 /Flags 6 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >> >>] >>';
    expect(await refusedFont(textPdf(cjk, { text: '\x30\x42' }))).toEqual({ key: 'unembedded_font', font: 'HeiseiMin-W3' });
  });

  it('looks inside Form XObjects, annotation appearances and form widgets', async () => {
    expect((await refusedFont(nestedFormFontPdf(font('Calibri'))))?.key).toBe('unembedded_font');
    ok(await flattenPdf(nestedFormFontPdf(font('Helvetica')), options()));
    expect((await refusedFont(annotationFontPdf(font('Calibri'))))?.key).toBe('unembedded_font');
    expect((await refusedFont(widgetFontPdf(font('Calibri'))))?.key).toBe('unembedded_font');
    ok(await flattenPdf(widgetFontPdf(font('Helvetica')), options()));
  });

  it('does not hold a hidden annotation, or invisible text, to the rule', async () => {
    ok(await flattenPdf(annotationFontPdf(font('Calibri'), 2 | 4), options()));
    ok(await flattenPdf(textPdf(font('Calibri'), { mode: 3 }), options()));
    // Clipping text draws its glyph outlines: held to the rule.
    expect((await refusedFont(textPdf(font('Calibri'), { mode: 7 })))?.key).toBe('unembedded_font');
  });

  it('looks inside Type3 glyphs, whose resources PDFium does not expose', async () => {
    expect(await refusedFont(type3FontPdf(font('Calibri')))).toEqual({ key: 'unembedded_font', font: 'Calibri' });
    ok(await flattenPdf(type3FontPdf(font('Helvetica')), options()));
    ok(await flattenPdf(type3FontPdf(font('ArialMT', 'TrueType')), options()));
  });

  it('looks wherever PDFium draws text its page-object API does not reach: a Type3 glyph on the page\'s fonts, a pattern cell, a soft mask', async () => {
    for (const [name, bytes] of Object.entries(hiddenTextPdfs(font('Calibri', 'TrueType')))) {
      expect(await refusedFont(bytes), name).toEqual({ key: 'unembedded_font', font: 'Calibri' });
    }
    for (const [name, bytes] of Object.entries(hiddenTextPdfs(font('Helvetica')))) {
      expect((await flattenPdf(bytes, options())).ok, name).toBe(true);
    }
    // A TrueType "Symbol" in a pattern cell: PDFium draws a stand-in, as on the page.
    expect(await refusedFont(hiddenTextPdfs(font('Symbol', 'TrueType')).patternCell!)).toEqual({ key: 'unembedded_font', font: 'Symbol' });
  });

  it('refuses a composite font that does not embed its program, whatever its name', async () => {
    // Identity-H glyph ids meant for Arial's own program, drawn from the Helvetica face as garbage.
    expect(await refusedFont(unembeddedCidPdf('ArialMT'))).toEqual({ key: 'unembedded_font', font: 'ArialMT' });
  });

  it('refuses a page scaled by a /UserUnit, which PDFium ignores and other viewers apply', async () => {
    expect(await flattenPdf(contentPdf('0 g 10 10 50 50 re f', '/UserUnit 2'), options())).toEqual({ ok: false, key: 'page_size' });
    ok(await flattenPdf(contentPdf('0 g 10 10 50 50 re f', '/UserUnit 1'), options()));
  });

  it('applies the rule to a form whose appearances PDFium makes (NeedAppearances)', async () => {
    expect((await refusedFont(widgetFontPdf(font('Calibri'), '/NeedAppearances true')))?.key).toBe('unembedded_font');
    ok(await flattenPdf(widgetFontPdf(font('Helvetica'), '/NeedAppearances true'), options()));
  });
});

describe('flattenPdf: refusals and limits', () => {
  it('refuses an XFA form', async () => {
    expect(await flattenPdf(xfaPdf(true), options())).toEqual({ ok: false, key: 'xfa_form' });
    expect(await flattenPdf(xfaPdf(false), options())).toEqual({ ok: false, key: 'xfa_form' });
  });

  it('sends an encrypted file back to be decrypted, and refuses what PDFium cannot open', async () => {
    const encrypted = await encryptedPdf('aes');
    expect(await flattenPdf(encrypted, options())).toEqual({ ok: false, key: 'encrypted' });
    expect(await flattenPdf(new TextEncoder().encode('%PDF-1.7\nnot a pdf'), options())).toEqual({ ok: false, key: 'unreadable_pdf' });
    const noPages = rawPdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [] /Count 0 >>']);
    expect(await flattenPdf(noPages, options())).toEqual({ ok: false, key: 'no_pages' });
  });

  it('refuses a file whose object stream is a decompression bomb as too complex, when pdf-lib reads it for its fonts', async () => {
    const { buildBombPdf, doubleFlate } = await import('../pdf/__fixtures__/bomb-pdf');
    const outcome = await flattenPdf(buildBombPdf('objstm', doubleFlate(1024 * 1024 * 1024)), options());
    expect(outcome).toMatchObject({ ok: false, key: 'pdf_too_complex' });
  });

  it('refuses more pages than the cap', async () => {
    expect(await flattenPdf(manyPagesPdf(3), options({ maxPages: 2 }))).toEqual({ ok: false, key: 'pdf_too_complex', limit: 'pages' });
  });

  it('refuses a copy past its byte budget', async () => {
    expect(await flattenPdf(manyPagesPdf(3), options({ maxImageBytes: () => 1000 }))).toEqual({ ok: false, key: 'pdf_too_complex', limit: 'bytes' });
  });

  it('refuses a document PDFium cannot draw within the memory cap, never a partly drawn page', async () => {
    // A 6000 x 6000 point page: 40 megapixels at a lowered DPI, 160 MB of bitmap.
    const big = contentPdf('0 g 0 0 6000 6000 re f', '/MediaBox [0 0 6000 6000]');
    expect(await flattenPdf(big, options({ memoryCapBytes: 96 * 1024 * 1024 }))).toEqual({ ok: false, key: 'pdf_too_complex', limit: 'memory' });
    const drawn = ok(await flattenPdf(big, options()));
    const [page] = readFlattenedCopy(drawn.bytes, { maxPages: 1 }).pages;
    expect(page!.width * page!.height).toBeLessThanOrEqual(MAX_PAGE_PIXELS);
  });

  it('draws a page past the pixel cap at a lower whole DPI, and refuses one that would need less than the floor', () => {
    expect(pageRaster(612, 792)).toEqual({ dpi: FLATTEN_DPI, width: 1700, height: 2200 });
    const big = pageRaster(14400, 14400)!;
    expect(big.dpi).toBeLessThan(FLATTEN_DPI);
    expect(big.dpi).toBeGreaterThanOrEqual(MIN_DPI);
    expect(big.width * big.height).toBeLessThanOrEqual(MAX_PAGE_PIXELS);
    expect(pageRaster(100_000, 100_000)).toBeNull();
    expect(pageRaster(14_400, 14_400)!.dpi).toBeGreaterThanOrEqual(MIN_DPI);
  });

  it('keeps every side of a long thin page\'s picture within what PDFium and browsers draw, and refuses a side past the PDF limits', async () => {
    const strip = (w: number, h: number) => contentPdf(`0 0 1 rg 0 0 ${w} ${h / 2} re f`, `/MediaBox [0 0 ${w} ${h}]`);
    for (const [w, h] of [[14_400, 3], [3, 14_400], [14_400, 100], [14_400, 14_400]] as const) {
      const [page] = readFlattenedCopy(ok(await flattenPdf(strip(w, h), options())).bytes, { maxPages: 1 }).pages;
      expect(Math.max(page!.width, page!.height), `${w} x ${h}`).toBeLessThanOrEqual(MAX_RASTER_SIDE);
      expect(page!.width * page!.height).toBeLessThanOrEqual(MAX_PAGE_PIXELS);
    }
    // 50,000 points long: as a 138,889-pixel picture PDFium drew nothing, while pdf.js drew it.
    for (const [w, h] of [[50_000, 100], [14_402, 100], [100, 2.9]] as const) {
      expect(await flattenPdf(strip(w, h), options()), `${w} x ${h}`).toEqual({ ok: false, key: 'page_size' });
    }
    expect(pageRaster(14_400, 3)!.width).toBeLessThanOrEqual(MAX_RASTER_SIDE);
  });

  it('will not start a PDFium that is not the pinned build', async () => {
    const tampered = new Uint8Array(wasm);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 1;
    await expect(loadPdfium(tampered, 64 * 1024 * 1024)).rejects.toBeInstanceOf(PdfiumPinError);
    await expect(flattenPdf(contentPdf(''), options({ wasm: tampered }))).rejects.toBeInstanceOf(PdfiumPinError);
  });
});

describe('encodePage', () => {
  it('is lossless and the same for the same pixels, on every path', () => {
    const w = 64;
    const h = 48;
    const flat = Buffer.alloc(w * h, 255);
    const noisy = Buffer.alloc(w * h * 3);
    let seed = 1;
    for (let i = 0; i < noisy.length; i++) noisy[i] = (seed = (seed * 1103515245 + 12345) >>> 0) >>> 24;
    for (const [pixels, gray] of [[flat, true], [noisy, false]] as const) {
      const a = encodePage(pixels, w, h, gray);
      const b = encodePage(Buffer.from(pixels), w, h, gray);
      expect(Buffer.from(a.data).equals(Buffer.from(b.data))).toBe(true);
      expect(decodeFlattenedPage({ width: w, height: h, gray, predictor: a.predictor, data: a.data }).equals(pixels)).toBe(true);
    }
  });
});

describe('pdfiumExactPoints', () => {
  // PDFium's float composition, as measured: exact when pixels / side * side does not pass pixels.
  const lands = (side: number, pixels: number) => Math.fround(Math.fround(pixels / Math.fround(side)) * Math.fround(side)) <= pixels;

  it('keeps a side that already draws back pixel for pixel, and moves one that does not by a few thousandths', () => {
    expect(pdfiumExactPoints(595.276, 1654)).toBe(595.276);
    expect(lands(720, 1600)).toBe(false);
    const moved = pdfiumExactPoints(720, 1600);
    expect(Math.abs(moved - 720)).toBeLessThanOrEqual(0.01);
    expect(lands(moved, 1600)).toBe(true);
  });

  it('draws an A0 page at a lowered DPI back one image pixel to one device pixel in PDFium', async () => {
    // 2383.937 x 3370.394 points at 160 DPI: as written, PDFium stretched it by a pixel.
    const big = contentPdf('1 0 0 rg 100 100 2000 3000 re f 0 0 1 rg 300 300 50 50 re f', '/MediaBox [0 0 2383.937 3370.394]');
    const [page] = readFlattenedCopy(ok(await flattenPdf(big, options())).bytes, { maxPages: 1 }).pages;
    expect([page!.width, page!.height]).toEqual([5298, 7490]);
    expect(lands(page!.widthPt, page!.width) && lands(page!.heightPt, page!.height)).toBe(true);
  });
});

describe('canonicalizeByFlattening', () => {
  it('answers as a worker of no version when its PDFium is not the pinned build, so the parent stores nothing', async () => {
    const { canonicalizeByFlattening } = await import('./canonicalize-job');
    const { parseCanonicalizeResult } = await import('../pdf/canonical-result');
    const source = await import('./wasm-source');
    const tampered = new Uint8Array(wasm);
    tampered[0] = tampered[0]! ^ 1;
    const spy = vi.spyOn(source, 'pdfiumWasmBytes').mockReturnValue(tampered);
    try {
      const answer = await canonicalizeByFlattening(contentPdf(''));
      expect(answer.version).toBe(0);
      expect(() => parseCanonicalizeResult(answer)).toThrow(/version 0/);
    } finally {
      spy.mockRestore();
    }
  });
});
