import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { FlattenedCopyError, formatPoints, readFlattenedCopy, writeFlattenedCopy, type FlattenedPage } from './writer';
import { flattenedCopyCost } from './limits';
import { assertSealCost } from '../pdf/seal-limits';

const page = (over: Partial<FlattenedPage> = {}): FlattenedPage => ({
  widthPt: 612,
  heightPt: 792,
  width: 4,
  height: 3,
  gray: false,
  predictor: false,
  data: deflateSync(Buffer.alloc(4 * 3 * 3, 0x80), { level: 6 }),
  ...over,
});

const MAX = { maxPages: 2000 };

describe('writeFlattenedCopy', () => {
  it('writes the same bytes for the same pages', () => {
    const pages = [page(), page({ gray: true, width: 2, height: 2, data: deflateSync(Buffer.alloc(4), { level: 1 }) })];
    const a = writeFlattenedCopy(pages);
    const b = writeFlattenedCopy(pages.map((p) => ({ ...p, data: Buffer.from(p.data) })));
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });

  it('reads back exactly what it wrote', () => {
    const pages = [
      page({ widthPt: 595.276, heightPt: 841.89 }),
      page({ gray: true, predictor: true, width: 3, height: 1, data: deflateSync(Buffer.from([2, 1, 2, 3]), { level: 6 }) }),
    ];
    const bytes = writeFlattenedCopy(pages);
    const read = readFlattenedCopy(bytes, MAX);
    expect(read.pages.map(({ data, ...rest }) => ({ ...rest, data: Buffer.from(data).toString('hex') }))).toEqual(
      pages.map(({ data, ...rest }) => ({ ...rest, data: Buffer.from(data).toString('hex') })),
    );
    expect(read.imageBytes).toBe(pages[0]!.data.byteLength + pages[1]!.data.byteLength);
  });

  it('is a PDF pdf-lib reads, page by page at the written size, holding one image each', async () => {
    const bytes = writeFlattenedCopy([page(), page({ widthPt: 200.5, heightPt: 100 })]);
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    expect(doc.getPageCount()).toBe(2);
    expect(doc.getPage(1).getSize()).toEqual({ width: 200.5, height: 100 });
    // The seal cost the parent computes from the pages is what the seal counts.
    expect(assertSealCost(doc)).toEqual(flattenedCopyCost(readFlattenedCopy(bytes, MAX).pages));
  });

  it('counts the seal cost of a page with the predictor as the seal does', async () => {
    const bytes = writeFlattenedCopy([page({ predictor: true }), page()]);
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    expect(assertSealCost(doc)).toEqual(flattenedCopyCost(readFlattenedCopy(bytes, MAX).pages));
  });

  it('writes page sizes with at most three decimals and never an exponent', () => {
    expect(formatPoints(612)).toBe('612');
    expect(formatPoints(595.2756)).toBe('595.276');
    expect(formatPoints(1)).toBe('1');
    expect(formatPoints(999999.9994)).toBe('999999.999');
    expect(() => formatPoints(0.5)).toThrow(RangeError);
    expect(() => formatPoints(1e6)).toThrow(RangeError);
    expect(() => formatPoints(Number.NaN)).toThrow(RangeError);
  });
});

describe('readFlattenedCopy', () => {
  const bytes = writeFlattenedCopy([page(), page({ gray: true, width: 2, height: 2, data: deflateSync(Buffer.alloc(4)) })]);
  const text = Buffer.from(bytes).toString('latin1');
  const edit = (from: string, to: string) => {
    expect(text.includes(from)).toBe(true);
    return new Uint8Array(Buffer.from(text.replace(from, to), 'latin1'));
  };
  const refused = (b: Uint8Array, limits = MAX) => expect(() => readFlattenedCopy(b, limits)).toThrow(FlattenedCopyError);

  it('refuses anything another writer could have added', () => {
    refused(edit('/Type /Catalog /Pages 2 0 R', '/Type /Catalog /Pages 2 0 R /OpenAction 9 0 R'));
    refused(edit('/Contents 4 0 R >>', '/Contents 4 0 R /Annots [] >>'));
    refused(edit('/XObject << /Im0 5 0 R >>', '/XObject << /Im0 5 0 R >> /Font << >>'));
    refused(edit('q 612 0 0 792 0 0 cm /Im0 Do Q', 'q 612 0 0 792 9 0 cm /Im0 Do Q'));
    refused(edit('/Producer (DocuRidge)', '/Producer (Other!!!)'));
    refused(edit('/BitsPerComponent 8 /Filter /FlateDecode /Length', '/BitsPerComponent 8 /Filter /FlateDecode /SMask 1 0 R /Length'));
  });

  it('refuses a page tree whose kids, count or page values do not agree', () => {
    refused(edit('/Count 2', '/Count 1'));
    refused(edit('/Kids [3 0 R 6 0 R]', '/Kids [6 0 R 3 0 R]'));
    refused(edit('/MediaBox [0 0 612 792]', '/MediaBox [0 0 612.0 792]'));
    refused(edit('/MediaBox [0 0 612 792]', '/MediaBox [0 0 0612 792]'));
  });

  it('refuses a copy with more pages than the cap, before reading them', () => {
    refused(bytes, { maxPages: 1 });
  });

  it('refuses extra bytes, a moved offset, or image data that is not the compressor’s', () => {
    refused(new Uint8Array([...bytes, 0x0a]));
    refused(new Uint8Array([0x20, ...bytes]));
    refused(edit('startxref\n', 'startxref\n1'));
    const data = Buffer.from(bytes);
    const at = data.indexOf('stream\n', data.indexOf('/Subtype /Image')) + 'stream\n'.length;
    const changed = Buffer.from(data);
    changed[at + 1] = 0xda; // level 9's header
    refused(new Uint8Array(changed));
  });

  it('refuses an image length that runs past the file', () => {
    refused(edit(/\/Length (\d+) >>\nstream\n\x78/.exec(text)![0], '/Length 99999999 >>\nstream\n\x78'));
  });
});
