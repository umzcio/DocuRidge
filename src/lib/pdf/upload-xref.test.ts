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

describe('cross-reference shapes pdf.js reads in ways not followed here are refused', () => {
  /** Two definitions of object 4 (left, right squares) and sections naming each; `trailer` ends the newest one. */
  function twoSections(newest: (w: Writer, sections: { a: number; b: number }) => string): Uint8Array {
    const w = new Writer();
    const entries = base(w);
    const a = w.stream(4, LEFT_SQUARE);
    const b = w.stream(4, RIGHT_SQUARE);
    const sa = w.xref(new Map([[4, a]]), '/Size 5 /Root 1 0 R');
    const sb = w.xref(new Map([[4, b]]), '/Size 5 /Root 1 0 R');
    return w.end(w.xref(entries, newest(w, { a: sa, b: sb })));
  }

  it('refuses a /Prev given by reference (pdf.js follows the offset stored in that object)', async () => {
    const bytes = twoSections((w, { a }) => {
      w.obj(9, String(a));
      return '/Size 10 /Root 1 0 R /Prev 9 0 R';
    });
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses an /XRefStm given by reference, or a /Prev that is not a non-negative integer', async () => {
    for (const trailer of ['/Size 5 /Root 1 0 R /XRefStm 9 0 R', '/Size 5 /Root 1 0 R /Prev -1', '/Size 5 /Root 1 0 R /Prev /X']) {
      expect(await canonicalizeUploadedPdf(twoSections(() => trailer))).toEqual({ ok: false, key: 'unreadable_pdf' });
    }
  });

  it('accepts a direct /Prev to a section both read alike', async () => {
    const bytes = twoSections((_w, { b }) => `/Size 5 /Root 1 0 R /Prev ${b}`);
    expect(await inks(bytes)).toEqual([0, 1]);
    expect(await inks(ok(await canonicalizeUploadedPdf(bytes)).bytes)).toEqual([0, 1]);
  });

  it('refuses a chain with a section that does not read cleanly (pdf.js then misreads later tables)', async () => {
    const w = new Writer();
    const entries = base(w);
    entries.set(4, w.stream(4, RIGHT_SQUARE));
    const broken = w.obj(9, '<< >>');
    const bytes = w.end(w.xref(entries, `/Size 10 /Root 1 0 R /XRefStm ${broken}`));
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  /**
   * A linearized file laid out as such files are: object 10 (the
   * dictionary, `lin` its middle) first, the cross-reference section right
   * after it, then the page tree. Written until its offsets and length settle.
   */
  function linearized(lin: (end: number) => string, extraPage: boolean): Uint8Array {
    let offsets = new Map<number, number>();
    let length = 0;
    for (let pass = 0; pass < 4; pass++) {
      const parts: string[] = ['%PDF-1.7\n'];
      const next = new Map<number, number>();
      const at = () => parts.join('').length;
      const obj = (num: number, body: string) => {
        next.set(num, at());
        parts.push(`${num} 0 obj\n${body}\nendobj\n`);
      };
      obj(10, `<< /Linearized 1 ${lin(length)} >>`);
      const xref = at();
      const nums = [1, 2, 3, 4, ...(extraPage ? [7, 8] : []), 10];
      parts.push(`xref\n0 1\n0000000000 65535 f \n${nums.map((n) => `${n} 1\n${String(offsets.get(n) ?? 0).padStart(10, '0')} 00000 n \n`).join('')}`);
      parts.push('trailer\n<< /Size 11 /Root 1 0 R >>\n');
      obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
      obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
      obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 4 0 R >>');
      obj(4, `<< /Length ${RIGHT_SQUARE.length} >>\nstream\n${RIGHT_SQUARE}\nendstream`);
      if (extraPage) {
        obj(7, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 8 0 R >>');
        obj(8, `<< /Length ${LEFT_SQUARE.length} >>\nstream\n${LEFT_SQUARE}\nendstream`);
      }
      parts.push(`startxref\n${xref}\n%%EOF\n`);
      const text = parts.join('');
      const settled = text.length === length && [...next].every(([n, o]) => offsets.get(n) === o);
      offsets = next;
      length = text.length;
      if (settled) return new Uint8Array(Buffer.from(text, 'latin1'));
    }
    throw new Error('the linearized fixture did not settle');
  }

  it('refuses a linearization dictionary whose /O is not the tree\'s first page (pdf.js draws /O)', async () => {
    const bytes = linearized((end) => `/L ${end} /H [1 1] /O 7 /E 1 /N 1 /T 1`, true);
    expect(await inks(bytes)).toEqual([1, 0]);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses a linearization dictionary whose /N is not the page count', async () => {
    const bytes = linearized((end) => `/L ${end} /H [1 1] /O 3 /E 1 /N 2 /T 1`, false);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('accepts a linearization dictionary that names the tree\'s first page and count, and one pdf.js does not accept', async () => {
    for (const lin of [
      (end: number) => `/L ${end} /H [1 1] /O 3 /E 1 /N 1 /T 1`,
      // Wrong /L: pdf.js reads the file as not linearized, and the page tree.
      (end: number) => `/L ${end + 1} /H [1 1] /O 7 /E 1 /N 1 /T 1`,
    ]) {
      const bytes = linearized(lin, true);
      expect(await inks(bytes)).toEqual([0, 1]);
      expect(await inks(ok(await canonicalizeUploadedPdf(bytes)).bytes)).toEqual([0, 1]);
    }
  });

  it('refuses a reachable reference pdf.js would fail to fetch while trusting the table, though pdf-lib has no such object', async () => {
    const w = new Writer();
    const entries = base(w, '<< /XObject << /X 9 0 R >> >>');
    entries.set(4, w.stream(4, RIGHT_SQUARE));
    entries.set(9, entries.get(1)!); // points at object 1's header
    const bytes = w.end(w.xref(entries, '/Size 10 /Root 1 0 R'));
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('reports an encrypted file as encrypted before reading its object streams (they are ciphertext until decrypted)', async () => {
    // Object 6, compressed in object stream 5 whose data is not readable, is reachable.
    const parts: Buffer[] = [Buffer.from('%PDF-1.7\n', 'latin1')];
    const at: number[] = [];
    const add = (b: Buffer, num?: number) => {
      if (num !== undefined) at[num] = parts.reduce((n, p) => n + p.length, 0);
      parts.push(b);
    };
    add(Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'), 1);
    add(Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'), 2);
    add(Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /X 6 0 R >> >> >>\nendobj\n', 'latin1'), 3);
    const garbage = Buffer.from([0x8f, 0x13, 0xa2, 0x00, 0x77, 0xfe, 0x31, 0x09]);
    add(Buffer.concat([Buffer.from(`5 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Length ${garbage.length} >>\nstream\n`, 'latin1'), garbage, Buffer.from('\nendstream\nendobj\n', 'latin1')]), 5);
    add(Buffer.from('7 0 obj\n<< /Filter /Standard /V 1 /R 2 /O <00> /U <00> /P -4 >>\nendobj\n', 'latin1'), 7);
    const rows: number[][] = [[0, 0, 255], [1, at[1]!, 0], [1, at[2]!, 0], [1, at[3]!, 0], [0, 0, 0], [1, at[5]!, 0], [2, 5, 0], [1, at[7]!, 0], [1, 0, 0]];
    const xrefAt = parts.reduce((n, p) => n + p.length, 0);
    rows[8] = [1, xrefAt, 0];
    const data = Buffer.from(rows.flatMap(([t, o, g]) => [t!, (o! >> 8) & 255, o! & 255, g!]));
    add(Buffer.concat([
      Buffer.from(`8 0 obj\n<< /Type /XRef /Size 9 /W [1 2 1] /Root 1 0 R /Encrypt 7 0 R /ID [<00> <00>] /Length ${data.length} >>\nstream\n`, 'latin1'),
      data, Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]));
    add(Buffer.from(`startxref\n${xrefAt}\n%%EOF\n`, 'latin1'));
    const bytes = new Uint8Array(Buffer.concat(parts));
    expect(await canonicalizeUploadedPdf(bytes, { ignoreEncryption: true })).toEqual({ ok: false, key: 'encrypted' });
  });
});
