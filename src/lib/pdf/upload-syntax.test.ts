import { describe, expect, it } from 'vitest';
import { PDFDocument, PDFName, PDFStreamWriter } from 'pdf-lib';
import { canonicalizeUploadedPdf, type CanonicalizeResult } from './canonicalize';
import { numberDivergence, pdfJsNameValue, pdfJsNumberValue, pdfLibNameValue } from './upload-syntax';
import { rasterPage, inkFraction } from './__fixtures__/raster';
import { rawPdf } from './__fixtures__/raw-pdf';

/** The square `100 100 200 200 re` on a 612x792 page, in page pixels. */
const SQUARE = { x: 100, y: 492, width: 200, height: 200 };
const ink = async (bytes: Uint8Array) => inkFraction(await rasterPage(bytes), SQUARE);

function ok(result: CanonicalizeResult): Extract<CanonicalizeResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected a canonical file, got the refusal ${result.key}`);
  return result;
}

/** One Letter page with `resources` drawing `content`; object 5 on is `extra`. */
function page(resources: string, content: string, extra: Array<string | { dict: string; data: string }> = [], pageExtra = '') {
  return rawPdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources ${resources} /Contents 4 0 R ${pageExtra} >>`,
    { dict: '', data: content },
    ...extra,
  ]);
}
const square = { dict: '/Type /XObject /Subtype /Form /BBox [0 0 612 792]', data: '0 0 0 rg 100 100 200 200 re f' };

describe('names: read as pdf.js reads them', () => {
  it.each([
    ['X#6f', 'Xo'], ['X#6F', 'Xo'], ['A#2#41', 'A#2#41'], ['A#zz', 'A#zz'], ['A#', 'A#'], ['A#4', 'A#4'], ['A#c3#a9', 'A\xc3\xa9'],
  ])('pdf.js decodes /%s as %j', (raw, value) => {
    expect(pdfJsNameValue(raw)).toBe(value);
  });

  it('differs from pdf-lib on lower-case escapes and an escape cut short by another', () => {
    expect(pdfLibNameValue('X#6f')).toBe('X#6f');
    expect(pdfLibNameValue('A#2#41')).toBe('A#2A');
    expect(pdfLibNameValue('X#6F')).toBe('Xo');
  });

  it.each([
    ['a resource key with a lower-case escape the content names decoded (hidden in a pdf-lib copy)', page('<< /XObject << /X#6f 5 0 R >> >>', '/Xo Do', [square]), 1],
    ['a resource key whose pdf-lib re-spelling the content names (drawn in a pdf-lib copy)', page('<< /XObject << /X#6f 5 0 R >> >>', '/X#236f Do', [square]), 0],
    ['/Subtype /F#6frm, a Form to pdf.js', page('<< /XObject << /X 5 0 R >> >>', '/X Do', [{ ...square, dict: '/Type /XObject /Subtype /F#6frm /BBox [0 0 612 792]' }]), 1],
  ])('canonicalizes %s as pdf.js draws it', async (_name, original, expected) => {
    expect(await ink(original)).toBe(expected);
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await ink(bytes)).toBe(expected);
  });
});

describe('numbers pdf.js reads otherwise are refused', () => {
  it('reads digits as pdf.js accumulates them', () => {
    expect(Number('89.999999999999993')).toBe(90);
    expect(pdfJsNumberValue('89.999999999999993')).toBe(89.99999999999999);
    expect(pdfJsNumberValue('-.5')).toBe(-0.5);
    expect(pdfJsNumberValue('+12.25')).toBe(12.25);
  });

  it.each([
    ['89.999999999999993', 90, undefined, undefined, /pdf-lib as 90/],
    ['12345678901234567890', 12345678901234567000, undefined, undefined, /pdf-lib as/],
    ['1.5', 1.5, 0x65, 0x33, /exponent/],
    ['1.5', 1.5, 0x2d, 0x33, /minus/],
  ])('%s', (raw, value, next, afterNext, message) => {
    expect(numberDivergence(raw, value, next, afterNext)).toMatch(message);
  });

  it.each([
    ['1.5', 1.5, 0x20], ['0.1000000000000000055511151231257827', 0.1, 0x20], ['007', 7, 0x20], ['5', 5, 0x65],
  ])('accepts %s', (raw, value, next) => {
    expect(numberDivergence(raw, value, next, 0x20)).toBeUndefined();
  });

  it('refuses /Rotate 89.999999999999993 (90 to pdf-lib, no rotation to pdf.js)', async () => {
    const original = page('<< >>', '0 0 0 rg 100 100 200 200 re f', [], '/Rotate 89.999999999999993');
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses a reference whose numbers are not plain digits', async () => {
    const original = rawPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources 6.00000000000000000000001 0 R /Contents 4 0 R >>',
      { dict: '', data: '/X Do' },
      '<< >>',
      '<< /XObject << /X 7 0 R >> >>',
      square,
    ]);
    expect(await ink(original)).toBe(0);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses a /Kids reference run into the next one, which pdf.js reads as one word (two pages to pdf-lib, none to pdf.js)', async () => {
    const twoPages = (kids: string) => rawPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      `<< /Type /Pages /Kids [${kids}] /Count 2 >>`,
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R >>',
      { dict: '', data: '0 0 0 rg 100 100 200 200 re f' },
    ]);
    ok(await canonicalizeUploadedPdf(twoPages('3 0 R 4 0 R')));
    const joined = twoPages('3 0 R4 0 R');
    expect(await ink(joined).catch(() => 0)).toBe(0);
    expect(await canonicalizeUploadedPdf(joined)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it.each(['true', 'false', 'null'])('refuses %s run into a number', async (keyword) => {
    const original = page('<< >>', '0 0 0 rg 100 100 200 200 re f', [], `/X [${keyword}5]`);
    expect(await canonicalizeUploadedPdf(original)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses a run-in R in an object stream member', async () => {
    // pdf-lib's own layout (an xref stream and an object stream, left
    // unencoded so the member can be edited in place).
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.node.set(PDFName.of('X'), doc.context.obj([page.ref, page.ref]));
    const text = Buffer.from(await PDFStreamWriter.forContext(doc.context, 50, false).serializeToBuffer()).toString('latin1');
    const list = /\/X \[ \d+ 0 R \d+ 0 R \]/.exec(text)![0];
    expect(text).toContain('/ObjStm');
    ok(await canonicalizeUploadedPdf(new Uint8Array(Buffer.from(text, 'latin1'))));
    const joined = text.replace(list, list.replace(/ 0 R (\d+) 0 R \]$/, ' 0 R$1 0 R  ]'));
    expect(await canonicalizeUploadedPdf(new Uint8Array(Buffer.from(joined, 'latin1')))).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses an object header run into its value (pdf.js reads obj0.95 as one word, and the object as 0)', async () => {
    const opacity = (obj: string) => {
      const bytes = page('<< /ExtGState << /G 5 0 R >> >>', '/G gs 0 0 0 rg 100 100 200 200 re f', ['<< /ca 6 0 R >>', '0.95']);
      const text = Buffer.from(bytes).toString('latin1');
      return new Uint8Array(Buffer.from(text.replace('\n6 0 obj\n0.95', `\n6 0 ${obj}`), 'latin1'));
    };
    expect(await ink(opacity('obj\n0.95'))).toBeGreaterThan(0.9);
    ok(await canonicalizeUploadedPdf(opacity('obj\n0.95')));
    expect(await ink(opacity('obj0.95\n'))).toBe(0);
    expect((await canonicalizeUploadedPdf(opacity('obj0.95\n'))).ok).toBe(false);
  });

  it('accepts keywords ended by a delimiter, which both readers split alike', async () => {
    const original = page('<< /XObject << /X 5 0 R>> >>', '/X Do', [square], '/X [true/A false[null]5 0 R(s)]');
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await ink(bytes)).toBe(1);
  });

  it('accepts a reference with leading zeros, which both read alike', async () => {
    const original = page('<< /XObject << /X 005 0 R >> >>', '/X Do', [square]);
    const { bytes } = ok(await canonicalizeUploadedPdf(original));
    expect(await ink(bytes)).toBe(1);
  });
});
