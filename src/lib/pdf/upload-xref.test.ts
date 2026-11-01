import { describe, expect, it } from 'vitest';
import { PDFDocument, PDFName } from 'pdf-lib';
import { canonicalizeUploadedPdf, type CanonicalizeResult } from './canonicalize';
import { assertXrefAgreement, withUploadXrefRecord } from './upload-xref';
import { rasterPage, inkFraction } from './__fixtures__/raster';

/** Squares `x 100 200 200 re` on a 612x792 page, in page pixels. */
const LEFT = { x: 50, y: 492, width: 200, height: 200 };
const RIGHT = { x: 350, y: 492, width: 200, height: 200 };
const LEFT_SQUARE = '0 0 0 rg 50 100 200 200 re f';
const RIGHT_SQUARE = '0 0 0 rg 350 100 200 200 re f';

const inks = async (bytes: Uint8Array) => {
  const r = await rasterPage(bytes);
  return [inkFraction(r, LEFT), inkFraction(r, RIGHT)];
};

function ok(result: CanonicalizeResult): Extract<CanonicalizeResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected a canonical file, got the refusal ${result.key}`);
  return result;
}

/**
 * A PDF written piece by piece: `obj` appends a definition and returns its
 * offset; `xref` appends a classic section listing `entries` (number to
 * offset, or 'f' for free) and a trailer, and returns the section's offset.
 */
class Writer {
  private parts: string[] = ['%PDF-1.7\n'];
  private pos = this.parts[0]!.length;

  private add(text: string): number {
    const at = this.pos;
    this.parts.push(text);
    this.pos += Buffer.byteLength(text, 'latin1');
    return at;
  }

  obj(num: number, body: string): number {
    return this.add(`${num} 0 obj\n${body}\nendobj\n`);
  }

  stream(num: number, data: string, dict = ''): number {
    return this.add(`${num} 0 obj\n<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`);
  }

  xref(entries: Map<number, number | 'f'>, trailer: string): number {
    const nums = [...entries.keys()].sort((a, b) => a - b);
    let table = 'xref\n';
    for (const num of nums) {
      const e = entries.get(num)!;
      table += `${num} 1\n${e === 'f' ? '0000000000 65535 f' : `${String(e).padStart(10, '0')} 00000 n`} \n`;
    }
    return this.add(`${table}trailer\n<< ${trailer} >>\n`);
  }

  end(startxref: number): Uint8Array {
    this.add(`startxref\n${startxref}\n%%EOF\n`);
    return new Uint8Array(Buffer.from(this.parts.join(''), 'latin1'));
  }
}

/** Catalog, page tree and a page drawing object 4, written at the given offsets of `w`. */
function base(w: Writer, resources = '<< >>'): Map<number, number | 'f'> {
  const entries = new Map<number, number | 'f'>([[0, 'f']]);
  entries.set(1, w.obj(1, '<< /Type /Catalog /Pages 2 0 R >>'));
  entries.set(2, w.obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'));
  entries.set(3, w.obj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources ${resources} /Contents 4 0 R >>`));
  return entries;
}

describe('objects pdf.js reads through the cross-reference data', () => {
  it('refuses an object defined twice whose table names the first definition (pdf-lib keeps the last)', async () => {
    const w = new Writer();
    const entries = base(w);
    entries.set(4, w.stream(4, LEFT_SQUARE));
    w.stream(4, RIGHT_SQUARE);
    const bytes = w.end(w.xref(entries, '/Size 5 /Root 1 0 R'));
    expect(await inks(bytes)).toEqual([1, 0]);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('accepts an incremental update that redefines an object, as both read the later revision', async () => {
    const w = new Writer();
    const entries = base(w);
    entries.set(4, w.stream(4, LEFT_SQUARE));
    const first = w.xref(entries, '/Size 5 /Root 1 0 R');
    w.end(first);
    const update = new Map<number, number | 'f'>([[4, w.stream(4, RIGHT_SQUARE)]]);
    const bytes = w.end(w.xref(update, `/Size 5 /Root 1 0 R /Prev ${first}`));
    expect(await inks(bytes)).toEqual([0, 1]);
    const { bytes: canonical } = ok(await canonicalizeUploadedPdf(bytes));
    expect(await inks(canonical)).toEqual([0, 1]);
  });

  it('refuses an entry that points at a definition hidden in another stream\'s data', async () => {
    const w = new Writer();
    const entries = base(w);
    entries.set(4, w.stream(4, LEFT_SQUARE));
    const hiddenData = `4 0 obj\n<< /Length ${RIGHT_SQUARE.length} >>\nstream\n${RIGHT_SQUARE}\nendstream\nendobj\n`;
    const carrier = w.stream(5, hiddenData);
    entries.set(5, carrier);
    const head = `5 0 obj\n<<  /Length ${hiddenData.length} >>\nstream\n`;
    entries.set(4, carrier + head.length);
    const bytes = w.end(w.xref(entries, '/Size 6 /Root 1 0 R'));
    expect(await inks(bytes)).toEqual([0, 1]);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses a reachable object the table marks free (pdf.js reads it as missing)', async () => {
    const w = new Writer();
    const entries = base(w, '<< /XObject << /X 5 0 R >> >>');
    entries.set(4, w.stream(4, '/X Do'));
    w.stream(5, RIGHT_SQUARE, '/Type /XObject /Subtype /Form /BBox [0 0 612 792]');
    entries.set(5, 'f');
    const bytes = w.end(w.xref(entries, '/Size 6 /Root 1 0 R'));
    expect(await inks(bytes)).toEqual([0, 0]);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('accepts a table pdf.js cannot use when the index it rebuilds names the definitions pdf-lib kept', async () => {
    const w = new Writer();
    const entries = base(w);
    entries.set(4, w.stream(4, LEFT_SQUARE));
    w.stream(4, RIGHT_SQUARE);
    // Every offset 3 bytes off: pdf.js fails the catalog and rebuilds, keeping the last definition.
    const shifted = new Map([...entries].map(([n, e]) => [n, e === 'f' ? e : e + 3] as const));
    const bytes = w.end(w.xref(shifted, '/Size 5 /Root 1 0 R'));
    expect(await inks(bytes)).toEqual([0, 1]);
    const { bytes: canonical } = ok(await canonicalizeUploadedPdf(bytes));
    expect(await inks(canonical)).toEqual([0, 1]);
  });

  it('reads files pdf-lib writes, object and cross-reference streams included, through their table', async () => {
    for (const useObjectStreams of [false, true]) {
      const doc = await PDFDocument.create();
      const page = doc.addPage([612, 792]);
      page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.flateStream(RIGHT_SQUARE)));
      const bytes = await doc.save({ useObjectStreams });
      const { result, record } = await withUploadXrefRecord(() => PDFDocument.load(bytes));
      expect(assertXrefAgreement(bytes, result, record)).toBe('table');
      expect(await inks(ok(await canonicalizeUploadedPdf(bytes)).bytes)).toEqual([0, 1]);
    }
  });
});
