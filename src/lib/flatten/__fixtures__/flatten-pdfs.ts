/**
 * Test fixtures for the flattener: small PDFs written byte for byte
 * (raw-pdf.ts), each showing one thing PDFium must draw, or one place a
 * font can be used.
 */

import { inflateSync } from 'node:zlib';
import { rawPdf } from '../../pdf/__fixtures__/raw-pdf';

const CATALOG = '<< /Type /Catalog /Pages 2 0 R >>';
const PAGES = '<< /Type /Pages /Kids [3 0 R] /Count 1 >>';

/** A simple font dictionary, not embedded. */
export const font = (baseFont: string, subtype: 'Type1' | 'TrueType' = 'Type1') =>
  `<< /Type /Font /Subtype /${subtype} /BaseFont /${baseFont} /Encoding /WinAnsiEncoding >>`;

/** One page of text in font 4 0 R; `page` adds entries to the page dictionary. */
export function textPdf(fontDict: string, options: { text?: string; page?: string; mode?: number } = {}): Uint8Array {
  const text = options.text ?? 'Signed and sealed 123';
  const mode = options.mode !== undefined ? `${options.mode} Tr ` : '';
  return rawPdf([
    CATALOG,
    PAGES,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 120] ${options.page ?? ''} /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>`,
    fontDict,
    { dict: '', data: `BT ${mode}/F1 20 Tf 10 50 Td (${text}) Tj ET` },
  ]);
}

/** One page whose only content is `content` (no resources). */
export function contentPdf(content: string, page = ''): Uint8Array {
  return rawPdf([
    CATALOG,
    PAGES,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 120] ${page} /Contents 4 0 R >>`,
    { dict: '', data: content },
  ]);
}

/** Text in `fontDict`, drawn only from inside a Form XObject inside another. */
export function nestedFormFontPdf(fontDict: string): Uint8Array {
  return rawPdf([
    CATALOG,
    PAGES,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 120] /Resources << /XObject << /X1 5 0 R >> >> /Contents 4 0 R >>',
    { dict: '', data: '/X1 Do' },
    { dict: '/Type /XObject /Subtype /Form /BBox [0 0 300 120] /Resources << /XObject << /X2 6 0 R >> >>', data: '/X2 Do' },
    { dict: '/Type /XObject /Subtype /Form /BBox [0 0 300 120] /Resources << /Font << /F1 7 0 R >> >>', data: 'BT /F1 20 Tf 10 50 Td (Inside) Tj ET' },
    fontDict,
  ]);
}

/** A Stamp annotation whose appearance draws text in `fontDict`; `flags` is its /F. */
export function annotationFontPdf(fontDict: string, flags = 4): Uint8Array {
  return rawPdf([
    CATALOG,
    PAGES,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 120] /Annots [5 0 R] /Contents 4 0 R >>',
    { dict: '', data: '0 0 1 rg 10 10 20 20 re f' },
    `<< /Type /Annot /Subtype /Stamp /Rect [50 20 250 100] /F ${flags} /AP << /N 6 0 R >> >>`,
    { dict: '/Type /XObject /Subtype /Form /BBox [0 0 200 80] /Resources << /Font << /F1 7 0 R >> >>', data: 'BT /F1 20 Tf 10 30 Td (Stamped) Tj ET' },
    fontDict,
  ]);
}

/** An AcroForm text field whose widget appearance draws its value in `fontDict`. */
export function widgetFontPdf(fontDict: string, extraForm = ''): Uint8Array {
  return rawPdf([
    `<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R] /DR << /Font << /F1 7 0 R >> >> /DA (/F1 12 Tf 0 g) ${extraForm} >> >>`,
    PAGES,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 120] /Annots [5 0 R] /Contents 4 0 R >>',
    { dict: '', data: '' },
    '<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (Jane Doe) /Rect [20 40 280 80] /F 4 /P 3 0 R /DA (/F1 12 Tf 0 g) /AP << /N 6 0 R >> >>',
    { dict: '/Type /XObject /Subtype /Form /BBox [0 0 260 40] /Resources << /Font << /F1 7 0 R >> >>', data: '/Tx BMC BT /F1 12 Tf 0 g 2 15 Td (Jane Doe) Tj ET EMC' },
    fontDict,
  ]);
}

/** A Type3 font whose glyph `a` draws the letter A in `innerFont`. */
export function type3FontPdf(innerFont: string): Uint8Array {
  return rawPdf([
    CATALOG,
    PAGES,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 120] /Resources << /Font << /T3 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a 6 0 R >>' +
      ' /Encoding << /Type /Encoding /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [1000] /Resources << /Font << /G 7 0 R >> >> >>',
    { dict: '', data: 'BT /T3 40 Tf 10 40 Td (aaa) Tj ET' },
    { dict: '', data: '1000 0 d0 BT /G 800 Tf 0 100 Td (A) Tj ET' },
    innerFont,
  ]);
}

/** An AcroForm that carries an XFA packet; `needsRendering` makes it a full XFA form. */
export function xfaPdf(needsRendering: boolean): Uint8Array {
  return rawPdf([
    `<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [] /XFA 5 0 R >>${needsRendering ? ' /NeedsRendering true' : ''} >>`,
    PAGES,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 120] /Contents 4 0 R >>',
    { dict: '', data: '0 g 10 10 50 50 re f' },
    { dict: '', data: '<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/"></xdp:xdp>' },
  ]);
}

/** `pages` pages, each showing its number, in Helvetica. */
export function manyPagesPdf(pages: number, mediaBox = '0 0 612 792'): Uint8Array {
  const objects: Array<string | { dict: string; data: string }> = [CATALOG];
  const kids = Array.from({ length: pages }, (_, i) => `${4 + 2 * i} 0 R`).join(' ');
  objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`);
  objects.push(font('Helvetica'));
  for (let i = 0; i < pages; i++) {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [${mediaBox}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`);
    objects.push({ dict: '', data: `BT /F1 36 Tf 72 700 Td (Page ${i + 1}) Tj ET 0 0 1 rg 72 72 100 100 re f` });
  }
  return rawPdf(objects);
}

/** A flattened page's pixels, decompressed and with the predictor undone (1 or 3 bytes a pixel). */
export function decodeFlattenedPage(page: { width: number; height: number; gray: boolean; predictor: boolean; data: Uint8Array }): Buffer {
  const data = inflateSync(page.data);
  const stride = page.width * (page.gray ? 1 : 3);
  if (!page.predictor) return data;
  const out = Buffer.alloc(stride * page.height);
  for (let y = 0; y < page.height; y++) {
    if (data[y * (stride + 1)] !== 2) throw new Error('not the Up filter');
    for (let x = 0; x < stride; x++) {
      out[y * stride + x] = (data[y * (stride + 1) + 1 + x]! + (y > 0 ? out[(y - 1) * stride + x]! : 0)) & 0xff;
    }
  }
  return out;
}

/** Places PDFium draws text that its page-object API does not reach, each in `fontDict`. */
export function hiddenTextPdfs(fontDict: string): Record<string, Uint8Array> {
  const CAT = '<< /Type /Catalog /Pages 2 0 R >>';
  const PAGES2 = '<< /Type /Pages /Kids [3 0 R] /Count 1 >>';
  return {
    // A Type3 font with no /Resources: its glyph takes /F2 from the page's.
    type3PageResources: rawPdf([
      CAT, PAGES2,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 120] /Resources << /Font << /T3 4 0 R /F2 7 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type3 /FontBBox [0 0 6000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a 6 0 R >>' +
        ' /Encoding << /Type /Encoding /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [6000] >>',
      { dict: '', data: 'BT /T3 30 Tf 10 40 Td (a) Tj ET' },
      { dict: '', data: '6000 0 d0 BT /F2 800 Tf 0 100 Td (Hidden text) Tj ET' },
      fontDict,
    ]),
    // A tiling pattern whose cell shows text, filling the page.
    patternCell: rawPdf([
      CAT, PAGES2,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 120] /Resources << /Pattern << /P1 5 0 R >> >> /Contents 4 0 R >>',
      { dict: '', data: '/Pattern cs /P1 scn 0 0 300 120 re f' },
      { dict: '/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 300 120] /XStep 300 /YStep 120 /Resources << /Font << /F1 6 0 R >> >>', data: '0 g BT /F1 30 Tf 10 50 Td (Pattern text) Tj ET' },
      fontDict,
    ]),
    // A luminosity soft mask whose group shows text: a black square shows through the glyphs.
    softMaskGroup: rawPdf([
      CAT, PAGES2,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 120] /Resources << /ExtGState << /G1 5 0 R >> >> /Contents 4 0 R >>',
      { dict: '', data: '/G1 gs 0 g 0 0 300 120 re f' },
      '<< /Type /ExtGState /SMask << /Type /Mask /S /Luminosity /G 6 0 R >> >>',
      { dict: '/Type /XObject /Subtype /Form /BBox [0 0 300 120] /Group << /S /Transparency /CS /DeviceGray >> /Resources << /Font << /F1 7 0 R >> >>', data: '1 g BT /F1 30 Tf 10 50 Td (Masked text) Tj ET' },
      fontDict,
    ]),
  };
}

/** Text in a composite Identity-H font named `name` whose descendant embeds nothing. */
export function unembeddedCidPdf(name: string): Uint8Array {
  return rawPdf([
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 120] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    `<< /Type /Font /Subtype /Type0 /BaseFont /${name} /Encoding /Identity-H /DescendantFonts [6 0 R] >>`,
    { dict: '', data: 'BT /F1 24 Tf 10 50 Td <002B0048004F004F0052> Tj ET' },
    `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${name} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 7 0 R /DW 600 >>`,
    `<< /Type /FontDescriptor /FontName /${name} /Flags 32 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 900 /Descent -200 /CapHeight 700 /StemV 80 >>`,
  ]);
}
