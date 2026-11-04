import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { PDFDocument, PDFName, PDFRef } from 'pdf-lib';
import { canonicalizeUploadedPdf, type CanonicalizeResult } from './canonicalize';
import { assertEncryptedOriginalAgreement, assertXrefAgreement, withUploadXrefRecord } from './upload-xref';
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
  private parts: string[];
  private pos: number;

  /** `header` starts the file: offsets count from its first byte. */
  constructor(header = '%PDF-1.7\n') {
    this.parts = [header];
    this.pos = header.length;
  }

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
    return this.bytes();
  }

  /** What has been written, with no `startxref`. */
  bytes(): Uint8Array {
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

  it('checks an encrypted file without reading its object streams with pdf-lib (they are ciphertext until decrypted)', async () => {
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
    // Its encryption dictionary is a placeholder the empty user password does not open.
    expect(await canonicalizeUploadedPdf(bytes, { ignoreEncryption: true })).toEqual({ ok: false, key: 'password_protected' });
  });
});

describe('the first object pdf.js reads as a linearization dictionary', () => {
  /** Object 10 first (its text given), the section after it naming page 7 as /O, then the tree with page 3. */
  function withFirst(first: (end: number) => string, header = '%PDF-1.7\n'): Uint8Array {
    let offsets = new Map<number, number>();
    let length = 0;
    for (let pass = 0; pass < 4; pass++) {
      const parts: string[] = [header];
      const next = new Map<number, number>();
      const at = () => parts.join('').length;
      const obj = (num: number, body: string) => {
        next.set(num, at());
        parts.push(`${num} 0 obj\n${body}\nendobj\n`);
      };
      obj(10, first(length));
      const xref = at();
      const nums = [1, 2, 3, 4, 7, 8, 10];
      parts.push(`xref\n0 1\n0000000000 65535 f \n${nums.map((n) => `${n} 1\n${String(offsets.get(n) ?? 0).padStart(10, '0')} 00000 n \n`).join('')}`);
      parts.push('trailer\n<< /Size 11 /Root 1 0 R >>\n');
      obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
      obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
      obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 4 0 R >>');
      obj(4, `<< /Length ${RIGHT_SQUARE.length} >>\nstream\n${RIGHT_SQUARE}\nendstream`);
      obj(7, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 8 0 R >>');
      obj(8, `<< /Length ${LEFT_SQUARE.length} >>\nstream\n${LEFT_SQUARE}\nendstream`);
      parts.push(`startxref\n${xref}\n%%EOF\n`);
      const text = parts.join('');
      const settled = text.length === length && [...next].every(([n, o]) => offsets.get(n) === o);
      offsets = next;
      length = text.length;
      if (settled) return new Uint8Array(Buffer.from(text, 'latin1'));
    }
    throw new Error('the fixture did not settle');
  }

  it.each([
    ['a stream (pdf.js reads its dictionary)', (end: number) => `<< /Linearized 1 /L ${end} /H [1 1] /O 7 /E 1 /N 1 /T 1 /Length 1 >>\nstream\n \nendstream`],
    ['a dictionary pdf-lib cannot parse (pdf.js keeps the keys before the fault)', (end: number) => `<< /Linearized 1 /L ${end} /H [1 1] /O 7 /E 1 /N 1 /T 1 /Foo >>`],
  ])('refuses a first object naming /Linearized that pdf-lib did not parse as a dictionary: %s', async (_name, first) => {
    const bytes = withFirst(first);
    expect(await inks(bytes)).toEqual([1, 0]);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it.each([
    ['inside a string', (end: number) => `<< /S (endobj) /Foo >> /Linearized 1 /L ${end} /H [1 1] /O 7 /E 1 /N 1 /T 1 >>`],
    ['inside a comment', (end: number) => `%endobj\n<< /Foo >> /Linearized 1 /L ${end} /H [1 1] /O 7 /E 1 /N 1 /T 1 >>`],
    ['inside a string that goes on with a table', (end: number) =>
      `<< /S (endobj\nxref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 11 /Root 1 0 R >>\n) /Foo >> /Linearized 1 /L ${end} /H [1 1] /O 7 /E 1 /N 1 /T 1 >>`],
  ])('reads past `endobj` bytes %s, as pdf.js does, to a /Linearized beyond them', async (_name, first) => {
    expect(await canonicalizeUploadedPdf(withFirst(first))).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses a linearization dictionary pdf.js would accept whose first `endobj` bytes are not its end', async () => {
    // pdf-lib parses a plain dictionary; the string holds the bytes pdf.js's startXRef stops at.
    const bytes = withFirst((end) => `<< /Linearized 1 /L ${end} /H [1 1] /O 3 /E 1 /N 1 /T 1 /S (endobj) >>`);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('reads a first object on the header line, where pdf.js\'s lexer starts after the version', async () => {
    const bytes = withFirst((end) => `<< /Linearized 1 /L ${end} /H [1 1] /O 7 /E 1 /N 1 /T 1 >>`, '%PDF-1.7 ');
    expect(await inks(bytes)).toEqual([1, 0]);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('does not read a first object pdf.js never reaches, after a version longer than the 7 bytes it reads', async () => {
    // pdf.js reads `1.7AAAA`, drops the next byte, and lexes `A` where the object should start.
    const bytes = withFirst((end) => `<< /Linearized 1 /L ${end} /H [1 1] /O 7 /E 1 /N 1 /T 1 >>`, '%PDF-1.7AAAAAA\n');
    expect(await inks(bytes)).toEqual([0, 1]);
    expect(await inks(ok(await canonicalizeUploadedPdf(bytes)).bytes)).toEqual([0, 1]);
  });

  it('refuses /Linearized after a key with no value (pdf.js takes the `>>` as its value and reads on)', async () => {
    const bytes = withFirst((end) => `<< /Foo >> /Linearized 1 /L ${end} /H [1 1] /O 7 /E 1 /N 1 /T 1 >>`);
    expect(await inks(bytes)).toEqual([1, 0]);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses a first object that names /Linearized other than as its dictionary\'s key', async () => {
    const bytes = withFirst(() => '<< /Note (/Lineari#7aed) /Kind /Linearized >>');
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('accepts a first object that is not a dictionary and does not name /Linearized', async () => {
    const bytes = withFirst(() => `<< /Length 1 >>\nstream\n \nendstream`);
    expect(await inks(bytes)).toEqual([0, 1]);
    expect(await inks(ok(await canonicalizeUploadedPdf(bytes)).bytes)).toEqual([0, 1]);
  });

  it('refuses a reachable object pdf-lib could not parse (pdf.js may read it)', async () => {
    const w = new Writer();
    const entries = base(w, '5 0 R');
    entries.set(4, w.stream(4, RIGHT_SQUARE));
    entries.set(5, w.obj(5, '<< /XObject << >> /Foo >>'));
    const bytes = w.end(w.xref(entries, '/Size 6 /Root 1 0 R'));
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });
});

/** RC4 (OpenSSL 3 no longer offers it by default). */
function rc4(key: Uint8Array, data: Uint8Array): Buffer {
  const s = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i]! + key[i % key.length]!) & 255;
    [s[i], s[j]] = [s[j]!, s[i]!];
  }
  const out = Buffer.alloc(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = (i + 1) & 255;
    j = (j + s[i]!) & 255;
    [s[i], s[j]] = [s[j]!, s[i]!];
    out[n] = data[n]! ^ s[(s[i]! + s[j]!) & 255]!;
  }
  return out;
}

/**
 * An encrypted original (RC4 40-bit, empty user password) whose page's
 * /Resources is object 6, compressed in object stream 5 next to object 9:
 * the dictionary at member 0 names the left square's form, the one at
 * member 1 the right square's. The table puts 6 at index 0 and 9 at index
 * 1; with `swapped`, the stream's header numbers its members 9 then 6, so
 * pdf.js (by index) reads 6 as the left one and qpdf (by header) as the right.
 */
function encryptedObjectStreamPdf(swapped: boolean, options: {
  userPassword?: string; trailer?: string; twice?: 'first' | 'last';
  /** More keys for object stream 5's dictionary. */
  objectStream?: string;
  /**
   * End with a classic table whose /XRefStm is the xref stream; with
   * `prev`, the stream leaves out object 7 (the left square's form) and
   * its /Prev names a section that alone lists it; with `self`, its /Prev
   * names itself (pdf.js and qpdf then read the same entries).
   */
  hybrid?: 'plain' | 'self' | 'prev';
} = {}): Uint8Array {
  const md5 = (...parts: Buffer[]) => createHash('md5').update(Buffer.concat(parts)).digest();
  const PAD = Buffer.from('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A', 'hex');
  const id = Buffer.from(Array.from({ length: 16 }, (_, i) => i));
  // /R 2: O from the (empty) owner password over the padded user password.
  const user = Buffer.concat([Buffer.from(options.userPassword ?? '', 'latin1'), PAD]).subarray(0, 32);
  const o = rc4(md5(PAD).subarray(0, 5), user);
  const p = Buffer.alloc(4);
  p.writeInt32LE(-4);
  const key = md5(user, o, p, id).subarray(0, 5);
  const u = rc4(key, PAD);
  const objectKey = (num: number) => md5(key, Buffer.from([num & 255, (num >> 8) & 255, 0, 0, 0])).subarray(0, 10);
  const parts: Buffer[] = [Buffer.from('%PDF-1.7\n', 'latin1')];
  const at: number[] = [];
  const size = () => parts.reduce((n, b) => n + b.length, 0);
  const obj = (num: number, body: string) => {
    at[num] = size();
    parts.push(Buffer.from(`${num} 0 obj\n${body}\nendobj\n`, 'latin1'));
  };
  const stream = (num: number, dict: string, data: string) => {
    at[num] = size();
    const sealed = rc4(objectKey(num), Buffer.from(data, 'latin1'));
    parts.push(Buffer.from(`${num} 0 obj\n<< ${dict} /Length ${sealed.length} >>\nstream\n`, 'latin1'), sealed, Buffer.from('\nendstream\nendobj\n', 'latin1'));
  };
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources 6 0 R /Contents 4 0 R >>');
  stream(4, '', '/X Do');
  const firstContent = at[4]!;
  if (options.twice) stream(4, '', '/X Do');
  // The table names the first definition, or the last (as an incremental update does).
  if (options.twice === 'first') at[4] = firstContent;
  const [left, right] = ['<< /XObject << /X 7 0 R >> >>', '<< /XObject << /X 8 0 R >> >>'];
  const header = swapped ? `9 0 6 ${left.length + 1}` : `6 0 9 ${left.length + 1}`;
  const first = header.length + 1;
  stream(5, `/Type /ObjStm /N 2 /First ${first} ${options.objectStream ?? ''}`, `${header}\n${left}\n${right}`);
  stream(7, '/Type /XObject /Subtype /Form /BBox [0 0 612 792]', LEFT_SQUARE);
  stream(8, '/Type /XObject /Subtype /Form /BBox [0 0 612 792]', RIGHT_SQUARE);
  const rows: [number, number, number][] = [
    [0, 0, 255], [1, at[1]!, 0], [1, at[2]!, 0], [1, at[3]!, 0], [1, at[4]!, 0], [1, at[5]!, 0], [2, 5, 0],
    [1, at[7]!, 0], [1, at[8]!, 0], [2, 5, 1], [1, 0, 0],
  ];
  let index = '';
  let prev = '';
  if (options.hybrid === 'prev') {
    prev = ` /Prev ${size()}`;
    parts.push(Buffer.from(`xref\n7 1\n${String(at[7]).padStart(10, '0')} 00000 n \ntrailer\n<< /Size 11 >>\n`, 'latin1'));
    rows.splice(7, 1);
    index = ' /Index [0 7 8 3]';
  }
  const xrefAt = size();
  rows[rows.length - 1] = [1, xrefAt, 0];
  if (options.hybrid === 'self') prev = ` /Prev ${xrefAt}`;
  const data = Buffer.from(rows.flatMap(([t, off, g]) => [t, (off >> 8) & 255, off & 255, g]));
  const encrypt = `/Encrypt << /Filter /Standard /V 1 /R 2 /Length 40 /P -4 /O <${o.toString('hex')}> /U <${u.toString('hex')}> >>`;
  const ids = `/ID [<${id.toString('hex')}> <${id.toString('hex')}>]`;
  parts.push(
    Buffer.from(`10 0 obj\n<< /Type /XRef ${options.trailer ?? '/Size 11'}${index}${prev} /W [1 2 1] /Root 1 0 R ${encrypt} ${ids} /Length ${data.length} >>\nstream\n`, 'latin1'),
    data, Buffer.from('\nendstream\nendobj\n', 'latin1'),
  );
  let startxref = xrefAt;
  if (options.hybrid) {
    startxref = size();
    parts.push(Buffer.from(`xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 11 /Root 1 0 R ${encrypt} ${ids} /XRefStm ${xrefAt} >>\n`, 'latin1'));
  }
  parts.push(Buffer.from(`startxref\n${startxref}\n%%EOF\n`, 'latin1'));
  return new Uint8Array(Buffer.concat(parts));
}

describe('an encrypted original is checked before qpdf rewrites it', () => {
  it('sends an encrypted original whose object streams list what the table names on to be decrypted', async () => {
    const bytes = encryptedObjectStreamPdf(false);
    expect(await inks(bytes)).toEqual([1, 0]);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'encrypted' });
  });

  it('refuses one whose object stream numbers a member otherwise than the table (pdf.js and qpdf part ways)', async () => {
    const bytes = encryptedObjectStreamPdf(true);
    expect(await inks(bytes)).toEqual([1, 0]);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('sends an encrypted original whose table names the last of two definitions on to be decrypted (an incremental update)', async () => {
    expect(await canonicalizeUploadedPdf(encryptedObjectStreamPdf(false, { twice: 'last' }))).toEqual({ ok: false, key: 'encrypted' });
  });

  it('refuses as password protected an original only its user password opens, though qpdf would open it with the empty owner password', async () => {
    const bytes = encryptedObjectStreamPdf(false, { userPassword: 'x' });
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'password_protected' });
  });

  it.each([
    ['/DP << /Predictor 12 /Columns 40 >>'], ['/F /FlateDecode'], ['/DP null'], ['/FDecodeParms << >>'], ['/DecodeParms null'],
  ])('refuses an encrypted original whose object stream carries %s (pdf.js decodes by it, qpdf does not)', async (keys) => {
    expect(await canonicalizeUploadedPdf(encryptedObjectStreamPdf(false, { objectStream: keys }))).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('sends a hybrid encrypted original on to be decrypted, its /XRefStm stream\'s /Prev too when qpdf, not following it, reads the same entries', async () => {
    for (const hybrid of ['plain', 'self'] as const) {
      expect(await canonicalizeUploadedPdf(encryptedObjectStreamPdf(false, { hybrid }))).toEqual({ ok: false, key: 'encrypted' });
    }
  });

  it('refuses a hybrid encrypted original whose /XRefStm stream\'s /Prev alone lists an object (qpdf does not follow it)', async () => {
    const bytes = encryptedObjectStreamPdf(false, { hybrid: 'prev' });
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
    const { result, record } = await withUploadXrefRecord(() => PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false }));
    expect(() => assertEncryptedOriginalAgreement(bytes, result, record)).toThrow(/pdf\.js and qpdf read object 7/);
  });

  it.each([
    ['an object defined twice, the table naming the first definition', { twice: 'first' as const }],
    ['no /Size', { trailer: '' }],
    ['a /Size by reference', { trailer: '/Size 2 0 R' }],
    ['an entry past /Size', { trailer: '/Size 10 /Index [0 11]' }],
  ])('refuses an encrypted original that qpdf would treat as damaged and rebuild: %s', async (_name, options) => {
    expect(await canonicalizeUploadedPdf(encryptedObjectStreamPdf(false, options))).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it.each([
    ['an encrypted original with a /Prev by reference', 'prevref'],
    ['an encrypted original whose linearization /O is not the tree\'s first page', 'linearized'],
  ])('refuses %s instead of decrypting it', async (_name, shape) => {
    const plain = shape === 'prevref'
      ? (() => {
        const w = new Writer();
        const entries = base(w);
        entries.set(4, w.stream(4, RIGHT_SQUARE));
        const prev = w.xref(new Map([[4, entries.get(4)!]]), '/Size 5 /Root 1 0 R');
        w.obj(9, String(prev));
        return w.end(w.xref(entries, '/Size 10 /Root 1 0 R /Prev 9 0 R /Encrypt << /Filter /Standard /V 1 /R 2 /O <00> /U <00> /P -4 >> /ID [<00> <00>]'));
      })()
      : withLinearizedEncrypt();
    expect(await canonicalizeUploadedPdf(plain)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  /** The linearized /O fixture with an /Encrypt dictionary in its trailer. */
  function withLinearizedEncrypt(): Uint8Array {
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
      obj(10, `<< /Linearized 1 /L ${length} /H [1 1] /O 7 /E 1 /N 1 /T 1 >>`);
      const xref = at();
      const nums = [1, 2, 3, 7, 10];
      parts.push(`xref\n0 1\n0000000000 65535 f \n${nums.map((n) => `${n} 1\n${String(offsets.get(n) ?? 0).padStart(10, '0')} 00000 n \n`).join('')}`);
      parts.push('trailer\n<< /Size 11 /Root 1 0 R /Encrypt << /Filter /Standard /V 1 /R 2 /O <00> /U <00> /P -4 >> /ID [<00> <00>] >>\n');
      obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
      obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
      obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>');
      obj(7, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>');
      parts.push(`startxref\n${xref}\n%%EOF\n`);
      const text = parts.join('');
      const settled = text.length === length && [...next].every(([n, o]) => offsets.get(n) === o);
      offsets = next;
      length = text.length;
      if (settled) return new Uint8Array(Buffer.from(text, 'latin1'));
    }
    throw new Error('the fixture did not settle');
  }
});

describe('when pdf.js rebuilds its index, and files ordinary writers make', () => {
  /** A one-page file drawing `square`, as pdf-lib writes it (classic table). */
  async function simple(square = RIGHT_SQUARE): Promise<Uint8Array> {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]).node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(square)));
    return doc.save({ useObjectStreams: false });
  }
  const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');
  const mode = async (bytes: Uint8Array) => {
    const { result, record } = await withUploadXrefRecord(() => PDFDocument.load(bytes, { updateMetadata: false }));
    return assertXrefAgreement(bytes, result, record);
  };

  it('follows pdf.js to its rebuilt index when startxref points nowhere usable', async () => {
    const bytes = await simple();
    const at = text(bytes).lastIndexOf('startxref');
    const offset = Number(/startxref\s+(\d+)/.exec(text(bytes).slice(at))![1]);
    const off = new Uint8Array(Buffer.from(text(bytes).slice(0, at) + `startxref\n${offset + 3}\n%%EOF\n`, 'latin1'));
    expect(await inks(off)).toEqual([0, 1]);
    expect(await mode(off)).toBe('rebuilt');
    expect(await inks(ok(await canonicalizeUploadedPdf(off)).bytes)).toEqual([0, 1]);
  });

  /** `bytes` with `tail` appended and startxref pointed at its offset plus `skip`. */
  const pointed = (bytes: Uint8Array, tail: string, skip = 0) => {
    const t = text(bytes);
    const end = t.lastIndexOf('startxref');
    return new Uint8Array(Buffer.from(`${t.slice(0, end)}${tail}startxref\n${end + skip}\n%%EOF\n`, 'latin1'));
  };

  it('refuses an xref stream pdf.js reads whose dictionary the PDF library cannot parse (no rebuild followed)', async () => {
    // pdf.js never checks /Type /XRef and reads `{` as a command; pdf-lib keeps an invalid
    // object, and the rebuild scan finds no /XRef. pdf.js trusts the stream: the left square.
    let t = '%PDF-1.7\n';
    const at = new Map<number, number>();
    const obj = (num: number, body: string) => {
      if (!at.has(num)) at.set(num, t.length);
      t += `${num} 0 obj\n${body}\nendobj\n`;
    };
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
    obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 4 0 R >>');
    obj(4, `<< /Length ${LEFT_SQUARE.length} >>\nstream\n${LEFT_SQUARE}\nendstream`);
    obj(4, `<< /Length ${RIGHT_SQUARE.length} >>\nstream\n${RIGHT_SQUARE}\nendstream`);
    const x = t.length;
    const rows: Array<[number, number, number]> = [[0, 0, 65535], [1, at.get(1)!, 0], [1, at.get(2)!, 0], [1, at.get(3)!, 0], [1, at.get(4)!, 0], [1, x, 0]];
    const data = rows.map(([type, o, g]) => String.fromCharCode(type, (o >> 24) & 255, (o >> 16) & 255, (o >> 8) & 255, o & 255, g >> 8, g & 255)).join('');
    t += `5 0 obj\n<< /W [1 4 2] /Size 6 /Root 1 0 R /Foo { /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`;
    t += `startxref\n${x}\n%%EOF\n`;
    const bytes = new Uint8Array(Buffer.from(t, 'latin1'));
    expect(await inks(bytes)).toEqual([1, 0]);
    await expect(mode(bytes)).rejects.toThrow(/cannot parse/);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses when startxref names an object that is not a stream, rather than follow a rebuild', async () => {
    const bytes = pointed(await simple(), '9 0 obj\n<< /Size 10 >>\nendobj\n');
    await expect(mode(bytes)).rejects.toThrow(/cannot be read cleanly \(not a stream\)/);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses when startxref names a table that cannot be read, rather than follow a rebuild', async () => {
    const original = await simple();
    const root = /\/Root (\d+ \d+ R)/.exec(text(original))![1];
    // A first entry in use: pdf-lib reads past it, the check here cannot.
    const bytes = pointed(original, `xref\n0 1\n0000000009 00000 n \ntrailer\n<< /Size 10 /Root ${root} >>\n`);
    await expect(mode(bytes)).rejects.toThrow(/cannot be read cleanly \(first object\)/);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses when startxref names what pdf.js reads as a number but not an object header', async () => {
    const bytes = pointed(await simple(), '% x\n+9 0 obj\n<< /Size 10 >>\nendobj\n');
    await expect(mode(bytes)).rejects.toThrow(/cannot be read cleanly \(header\)/);
  });

  it('still follows the rebuild when startxref names neither a table nor an object', async () => {
    const bytes = pointed(await simple(), 'trailer\n<< /Size 10 >>\n');
    expect(await mode(bytes)).toBe('rebuilt');
    expect(await inks(ok(await canonicalizeUploadedPdf(bytes)).bytes)).toEqual([0, 1]);
  });

  it('refuses an unencrypted file with any object the PDF library cannot parse, reached or not', async () => {
    const make = (extra: boolean) => {
      const w = new Writer();
      const entries = base(w);
      entries.set(4, w.stream(4, RIGHT_SQUARE));
      if (extra) entries.set(9, w.obj(9, '<< /Foo { /Bar 1 >>'));
      return w.end(w.xref(entries, '/Size 10 /Root 1 0 R'));
    };
    expect(await inks(ok(await canonicalizeUploadedPdf(make(false))).bytes)).toEqual([0, 1]);
    await expect(mode(make(true))).rejects.toThrow(/cannot parse the object at offset/);
    expect(await canonicalizeUploadedPdf(make(true))).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  /** `simple()` with object `num`'s table entry moved `by` bytes. */
  async function misplaced(num: number, by: number): Promise<Uint8Array> {
    const t = text(await simple());
    const xref = t.lastIndexOf('xref\n0 ');
    const line = xref + 'xref\n0 N\n'.length + String(/xref\n0 (\d+)/.exec(t.slice(xref))![1]).length - 1 + 20 * num;
    const entry = Number(t.slice(line, line + 10));
    return new Uint8Array(Buffer.from(t.slice(0, line) + String(entry + by).padStart(10, '0') + t.slice(line + 10), 'latin1'));
  }

  it('refuses a wrong entry for a node on the way to the first page (whether pdf.js rebuilds is not followed)', async () => {
    const doc = await PDFDocument.load(await simple());
    const pageNum = doc.getPage(0).ref.objectNumber;
    expect(await canonicalizeUploadedPdf(await misplaced(pageNum, 2))).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  /** Objects written in order with their offsets, then `tail(offsets)` appended. */
  function assemble(objects: Array<[number, string]>, tail: (at: Map<number, number>, end: number) => string): Uint8Array {
    let text = '%PDF-1.7\n';
    const at = new Map<number, number>();
    for (const [num, body] of objects) {
      if (!at.has(num)) at.set(num, text.length);
      text += `${num} 0 obj\n${body}\nendobj\n`;
    }
    return new Uint8Array(Buffer.from(text + tail(at, text.length), 'latin1'));
  }
  const streamBody = (data: string) => `<< /Length ${data.length} >>\nstream\n${data}\nendstream`;

  it('refuses a linearized file whose page tree pdf.js never walks, when a node on it is listed wrongly', async () => {
    // pdf.js takes page 1 from /O 3 and, with /N 1, walks no tree; node 5's entry points at the
    // catalog; object 4 is defined twice and the table names the first (left square).
    const row = (n?: number) => (n === undefined ? '0000000000 65535 f \n' : `${String(n).padStart(10, '0')} 00000 n \n`);
    let offsets = new Map<number, number>();
    let length = 0;
    for (let pass = 0; pass < 6; pass++) {
      let text = '%PDF-1.7\n';
      const next = new Map<number, number>();
      const obj = (num: number, body: string) => {
        if (!next.has(num)) next.set(num, text.length);
        text += `${num} 0 obj\n${body}\nendobj\n`;
      };
      obj(10, `<< /Linearized 1 /L ${length} /H [1 1] /O 3 /E 1 /N 1 /T 1 >>`);
      const xref = text.length;
      text += `xref\n0 11\n${row()}${row(offsets.get(1))}${row(offsets.get(2))}${row(offsets.get(3))}${row(offsets.get(4))}${row(offsets.get(1))}`;
      text += `${row()}${row()}${row()}${row()}${row(offsets.get(10))}trailer\n<< /Size 11 /Root 1 0 R >>\nstartxref\n0\n%%EOF\n`;
      obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
      obj(2, '<< /Type /Pages /Kids [5 0 R] /Count 1 >>');
      obj(5, '<< /Type /Pages /Parent 2 0 R /Kids [3 0 R] /Count 1 >>');
      obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 4 0 R >>');
      obj(4, streamBody(LEFT_SQUARE));
      obj(4, streamBody(RIGHT_SQUARE));
      text += `startxref\n${xref}\n%%EOF\n`;
      const settled = text.length === length && [...next].every(([n, o]) => offsets.get(n) === o);
      offsets = next;
      length = text.length;
      if (settled) {
        const bytes = new Uint8Array(Buffer.from(text, 'latin1'));
        expect(await inks(bytes)).toEqual([1, 0]);
        expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
        return;
      }
    }
    throw new Error('the fixture did not settle');
  });

  it('refuses a node on the way to the last page listed in a free object stream (pdf.js does not rebuild for that)', async () => {
    const bytes = assemble([
      [1, '<< /Type /Catalog /Pages 2 0 R >>'], [2, '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>'],
      [3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 4 0 R >>'],
      [4, streamBody(LEFT_SQUARE)], [4, streamBody(RIGHT_SQUARE)],
      [5, '<< /Type /Pages /Parent 2 0 R /Kids [6 0 R] /Count 1 >>'],
      [6, '<< /Type /Page /Parent 5 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 7 0 R >>'],
      [7, streamBody('')],
    ], (at, end) => {
      const rows: Array<[number, number, number, number]> = [
        [0, 0, 0, 65535], [1, 1, at.get(1)!, 0], [2, 1, at.get(2)!, 0], [3, 1, at.get(3)!, 0], [4, 1, at.get(4)!, 0],
        [5, 2, 9, 0], [6, 1, at.get(6)!, 0], [7, 1, at.get(7)!, 0], [10, 1, end, 0],
      ];
      const data = rows.map(([, t, o, g]) => String.fromCharCode(t, (o >> 24) & 255, (o >> 16) & 255, (o >> 8) & 255, o & 255, g >> 8, g & 255)).join('');
      const index = rows.map(([n]) => `${n} 1`).join(' ');
      return `10 0 obj\n<< /Type /XRef /Size 11 /Index [${index}] /W [1 4 2] /Root 1 0 R /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\nstartxref\n${end}\n%%EOF\n`;
    });
    expect(await inks(bytes)).toEqual([1, 0]);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses a wrong entry pdf.js only fails to fetch (it does not rebuild for it)', async () => {
    const doc = await PDFDocument.load(await simple());
    const contents = doc.getPage(0).node.get(PDFName.of('Contents')) as PDFRef;
    const bytes = await misplaced(contents.objectNumber, 2);
    // pdf.js draws nothing of it (the page fails to render).
    expect(await inks(bytes).catch(() => [0, 0])).toEqual([0, 0]);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('keeps the rebuilt-index check linear in the number of chained cross-reference streams', async () => {
    const w = new Writer();
    const entries = base(w);
    entries.set(4, w.stream(4, LEFT_SQUARE));
    let prev: number | undefined;
    for (let i = 0; i < 4000; i++) {
      const at = w.obj(10 + i, `<< /Type /XRef /Size 0 /W [1 1 1] /Length 0${prev === undefined ? '' : ` /Prev ${prev}`} >>\nstream\n\nendstream`);
      prev = at;
    }
    entries.set(1, entries.get(2)!); // a wrong catalog entry: pdf.js rebuilds
    const bytes = w.end(w.xref(entries, '/Size 5 /Root 1 0 R'));
    const started = Date.now();
    await canonicalizeUploadedPdf(bytes);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('reads a hybrid file (an empty newest table, its /XRefStm naming compressed objects, an older table listing them free)', async () => {
    const parts: string[] = ['%PDF-1.7\n'];
    const at: number[] = [];
    const size = () => parts.join('').length;
    const obj = (num: number, body: string) => {
      at[num] = size();
      parts.push(`${num} 0 obj\n${body}\nendobj\n`);
    };
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
    obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources 6 0 R /Contents 4 0 R >>');
    obj(4, `<< /Length 5 >>\nstream\n/X Do\nendstream`);
    const member = '<< /XObject << /X 7 0 R >> >>';
    obj(5, `<< /Type /ObjStm /N 1 /First 4 /Length ${4 + member.length} >>\nstream\n6 0 ${member}\nendstream`);
    obj(7, `<< /Type /XObject /Subtype /Form /BBox [0 0 612 792] /Length ${RIGHT_SQUARE.length} >>\nstream\n${RIGHT_SQUARE}\nendstream`);
    const main = size();
    const row = (n: number | 'f') => (n === 'f' ? '0000000000 65535 f \n' : `${String(n).padStart(10, '0')} 00000 n \n`);
    parts.push(`xref\n0 8\n${row('f')}${row(at[1]!)}${row(at[2]!)}${row(at[3]!)}${row(at[4]!)}${row(at[5]!)}${row('f')}${row(at[7]!)}`);
    parts.push('trailer\n<< /Size 9 /Root 1 0 R >>\n');
    const stm = size();
    const data = String.fromCharCode(2, 0, 5, 0);
    parts.push(`8 0 obj\n<< /Type /XRef /Size 9 /W [1 2 1] /Index [6 1] /Length 4 >>\nstream\n${data}\nendstream\nendobj\n`);
    const newest = size();
    parts.push(`xref\n0 0\ntrailer\n<< /Size 9 /Root 1 0 R /Prev ${main} /XRefStm ${stm} >>\nstartxref\n${newest}\n%%EOF\n`);
    const bytes = new Uint8Array(Buffer.from(parts.join(''), 'latin1'));
    expect(await inks(bytes)).toEqual([0, 1]);
    expect(await inks(ok(await canonicalizeUploadedPdf(bytes)).bytes)).toEqual([0, 1]);
  });
});

describe('cross-reference readings that follow pdf.js to the byte', () => {
  type Row = number | 'f' | [stream: number, index: number];
  /** `w`'s objects with an xref stream (object `num`, `dict` added) listing `entries` and itself, as the only section. */
  function withXrefStream(w: Writer, entries: Map<number, Row>, num: number, dict = ''): Uint8Array {
    const at = Buffer.from(w.bytes()).length;
    const all = new Map(entries).set(num, at);
    const size = Math.max(...all.keys()) + 1;
    const rows: number[] = [];
    for (let n = 0; n < size; n++) {
      const e = all.get(n) ?? 'f';
      const [type, field, gen] = e === 'f' ? [0, 0, n === 0 ? 255 : 0] : typeof e === 'number' ? [1, e, 0] : [2, e[0], e[1]];
      rows.push(type, (field >>> 24) & 255, (field >>> 16) & 255, (field >>> 8) & 255, field & 255, gen);
    }
    const data = Buffer.from(rows).toString('latin1');
    w.obj(num, `<< /Type /XRef /Size ${size} /W [1 4 1] /Root 1 0 R ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`);
    return w.end(at);
  }

  /** The page, then an unreferenced stream whose data holds a later `hidden 0 obj` drawing the left square. */
  function hiddenLater(hidden: number): { w: Writer; entries: Map<number, Row> } {
    const w = new Writer();
    const entries: Map<number, Row> = base(w);
    entries.set(4, w.stream(4, RIGHT_SQUARE));
    entries.set(9, w.stream(9, `${hidden} 0 obj\n<< /Length ${LEFT_SQUARE.length} >>\nstream\n${LEFT_SQUARE}\nendstream\nendobj\n`));
    return { w, entries };
  }

  it('refuses an xref stream whose /Index is not an array (pdf.js reads no entries from it, and rebuilds)', async () => {
    const control = hiddenLater(4);
    const listed = withXrefStream(control.w, control.entries, 10, '/Index [0 11]');
    expect(await inks(listed)).toEqual([0, 1]);
    expect(await inks(ok(await canonicalizeUploadedPdf(listed)).bytes)).toEqual([0, 1]);
    for (const index of ['/Index 5', '/Index null', '/Index << >>']) {
      const { w, entries } = hiddenLater(4);
      const bytes = withXrefStream(w, entries, 10, index);
      if (index === '/Index 5') expect(await inks(bytes)).toEqual([1, 0]);
      expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
    }
  });

  it('files a rebuilt definition under the number pdf.js truncates it to (4294967300 is 4)', async () => {
    const { w, entries } = hiddenLater(2 ** 32 + 4);
    const bytes = w.end(w.xref(entries as Map<number, number | 'f'>, '/Size 10 /Root 1 0 R') + 3);
    // pdf.js's rebuilt entry for object 4 is the hidden header, which it
    // then fails to fetch as object 4: the page loses the square pdf-lib draws.
    await expect(inks(bytes)).rejects.toThrow(/Bad \(uncompressed\) XRef entry/);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses an object numbered past 32 bits, which pdf.js cannot find where pdf-lib does', async () => {
    const w = new Writer();
    const huge = 2 ** 32 + 500;
    const entries = base(w, `<< /XObject << /Fm1 ${huge} 0 R >> >>`);
    entries.set(4, w.stream(4, '/Fm1 Do'));
    w.stream(huge, LEFT_SQUARE, '/Type /XObject /Subtype /Form /BBox [0 0 612 792]');
    const bytes = w.end(w.xref(entries, '/Size 5 /Root 1 0 R') + 3);
    expect(await inks(bytes)).toEqual([0, 0]);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('follows a startxref before the header, as pdf.js\'s backwards scan does', async () => {
    const w = new Writer('%PDF-1.7\nfoo\n');
    const entries = base(w);
    entries.set(4, w.stream(4, LEFT_SQUARE));
    w.stream(4, RIGHT_SQUARE);
    const table = w.xref(entries, '/Size 5 /Root 1 0 R');
    const bytes = new Uint8Array(Buffer.concat([Buffer.from(`startxref\n${table}\n%%EOF\n`, 'latin1'), w.bytes()]));
    expect(await inks(bytes)).toEqual([1, 0]);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  /** A page whose /Resources is object 6, the one member of object stream 5 (`dict` added). */
  function objectStreamFile(dict: string, xrefDict = ''): Uint8Array {
    const w = new Writer();
    const entries: Map<number, Row> = new Map([[0, 'f']]);
    entries.set(1, w.obj(1, '<< /Type /Catalog /Pages 2 0 R >>'));
    entries.set(2, w.obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'));
    entries.set(3, w.obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources 6 0 R /Contents 4 0 R >>'));
    entries.set(4, w.stream(4, '/X Do'));
    const member = '<< /XObject << /X 7 0 R >> >>';
    entries.set(5, w.stream(5, `6 0 ${member}`, `/Type /ObjStm /N 1 /First 4 ${dict}`));
    entries.set(6, [5, 0]);
    entries.set(7, w.stream(7, RIGHT_SQUARE, '/Type /XObject /Subtype /Form /BBox [0 0 612 792]'));
    return withXrefStream(w, entries, 8, xrefDict);
  }

  it('reads a plain object stream, but refuses one pdf.js may decode otherwise than pdf-lib', async () => {
    const plain = objectStreamFile('');
    expect(await inks(plain)).toEqual([0, 1]);
    expect(await inks(ok(await canonicalizeUploadedPdf(plain)).bytes)).toEqual([0, 1]);
    for (const dict of ['/DP << /Predictor 12 /Columns 4 >>', '/F null', '/DecodeParms << /Predictor 1 >>', '/FFilter /FlateDecode', '/N 1 0 R']) {
      expect(await canonicalizeUploadedPdf(objectStreamFile(dict))).toEqual({ ok: false, key: 'unreadable_pdf' });
    }
  });

  it('refuses an xref stream carrying a key pdf.js decodes it by in place of /Filter or /DecodeParms', async () => {
    for (const dict of ['/DP null', '/F /FlateDecode', '/FDecodeParms << >>']) {
      expect(await canonicalizeUploadedPdf(objectStreamFile('', dict))).toEqual({ ok: false, key: 'unreadable_pdf' });
    }
  });
});

describe('stream data pdf.js takes from the same bytes as pdf-lib', () => {
  /** A page whose content is object 4 written as `body` (a dictionary, `stream`, data, `endstream`); `extra` adds objects. */
  function page(body: string, extra: (w: Writer, entries: Map<number, number | 'f'>) => void = () => {}): Uint8Array {
    const w = new Writer();
    const entries = base(w);
    entries.set(4, w.obj(4, body));
    extra(w, entries);
    return w.end(w.xref(entries, '/Size 10 /Root 1 0 R'));
  }
  const withLength = (length: number) => (w: Writer, entries: Map<number, number | 'f'>) => entries.set(5, w.obj(5, String(length)));

  it('accepts the framings ordinary writers use: an indirect /Length, CRLF or space-CRLF after stream, a /Length counting the EOL', async () => {
    for (const body of [
      `<< /Length 5 0 R >>\nstream\n${RIGHT_SQUARE}\nendstream`,
      `<< /Length ${RIGHT_SQUARE.length} >>\nstream\r\n${RIGHT_SQUARE}\r\nendstream`,
      `<< /Length ${RIGHT_SQUARE.length} >>\nstream \r\n${RIGHT_SQUARE}\nendstream`,
      `<< /Length ${RIGHT_SQUARE.length + 1} >>\nstream\n${RIGHT_SQUARE}\nendstream`,
      `<< /Length 5 0 R >>\nstream\n${RIGHT_SQUARE}\r\nendstream`,
    ]) {
      const bytes = page(body, withLength(RIGHT_SQUARE.length));
      expect(await inks(bytes)).toEqual([0, 1]);
      expect(await inks(ok(await canonicalizeUploadedPdf(bytes)).bytes)).toEqual([0, 1]);
    }
  });

  /** An LZW content stream one bit short of a byte: the LF pdf-lib drops before endstream completes code 266, "f\\n", which paints the square. */
  function lzwShortByLf(): string {
    let text = `%abcdefgf\n${RIGHT_SQUARE.replace(/ f$/, '')}\n`;
    while (text.length % 8 !== 7) text += ' ';
    const bits = [...text].flatMap((c) => Array.from({ length: 9 }, (_, i) => (c.charCodeAt(0) >> (8 - i)) & 1)).concat(1);
    const lzw = Buffer.alloc(bits.length / 8);
    bits.forEach((bit, i) => { lzw[i >> 3]! |= bit << (7 - (i & 7)); });
    return lzw.toString('latin1');
  }

  it('gives a filtered stream the line end pdf-lib drops before endstream, which is decoder input (it completes an LZW code)', async () => {
    const data = lzwShortByLf();
    const bytes = page(`<< /Filter /LZWDecode /Length 5 0 R >>\nstream\n${data}\nendstream`, withLength(data.length + 1));
    expect(await inks(bytes)).toEqual([0, 1]);
    expect(await inks(ok(await canonicalizeUploadedPdf(bytes)).bytes)).toEqual([0, 1]);
  });

  it('gives a raw image the line end pdf-lib drops before endstream: a 1x1 white mask whose one byte is LF still covers the clause', async () => {
    const w = new Writer();
    const entries = base(w, '<< /XObject << /Im 5 0 R >> >>');
    const cover = `${RIGHT_SQUARE} q 1 1 1 rg 200 0 0 200 350 100 cm /Im Do Q`;
    entries.set(4, w.stream(4, cover));
    entries.set(5, w.obj(5, '<< /Type /XObject /Subtype /Image /ImageMask true /Width 1 /Height 1 /BitsPerComponent 1 /Length 6 0 R >>\nstream\n\nendstream'));
    entries.set(6, w.obj(6, '1'));
    const bytes = w.end(w.xref(entries, '/Size 7 /Root 1 0 R'));
    expect(await inks(bytes)).toEqual([0, 0]);
    expect(await inks(ok(await canonicalizeUploadedPdf(bytes)).bytes)).toEqual([0, 0]);
  });

  it('refuses a filtered object stream pdf-lib read one line end short (it parsed the members from those bytes)', async () => {
    const w = new Writer();
    const entries: Map<number, number | 'f'> = base(w, '<< >>');
    entries.set(4, w.stream(4, RIGHT_SQUARE));
    const members = '9 0 << /X 1 >>';
    const flate = (globalThis as unknown as { Buffer: typeof Buffer }).Buffer.from(members, 'latin1');
    entries.set(5, w.obj(5, `<< /Type /ObjStm /N 1 /First 4 /Filter /ASCIIHexDecode /Length 6 0 R >>\nstream\n${flate.toString('hex')}\nendstream`));
    entries.set(6, w.obj(6, String(flate.length * 2 + 1)));
    expect(await canonicalizeUploadedPdf(w.end(w.xref(entries, '/Size 7 /Root 1 0 R')))).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses an indirect /Length past a `% endstream` comment, where pdf-lib\'s scan stops (it drops the second square)', async () => {
    const data = `${LEFT_SQUARE}\n% endstream\n${RIGHT_SQUARE}`;
    const bytes = page(`<< /Length 5 0 R >>\nstream\n${data}\nendstream`, withLength(data.length));
    expect(await inks(bytes)).toEqual([1, 1]);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses an indirect /Length before a `% stream` comment, which pdf-lib\'s scan counts as a nested stream', async () => {
    // pdf-lib's count closes only at the `% endstream` in object 11, so
    // object 4's data runs on through object 11's operators.
    const data = `${LEFT_SQUARE}\n% stream`;
    const w = new Writer();
    const entries = base(w);
    entries.set(5, w.obj(5, String(data.length)));
    entries.set(4, w.obj(4, `<< /Length 5 0 R >>\nstream\n${data}\nendstream`));
    w.obj(11, `${RIGHT_SQUARE}\n% endstream\nnull`);
    const bytes = w.end(w.xref(entries, '/Size 10 /Root 1 0 R'));
    expect(await inks(bytes)).toEqual([1, 0]);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses operators on the stream line, which pdf.js skips and pdf-lib reads as data', async () => {
    const data = `${LEFT_SQUARE}      `;
    const bytes = page(`<< /Length ${data.length} >>\nstream ${RIGHT_SQUARE}\n${data}\nendstream`);
    expect(await inks(bytes)).toEqual([1, 0]);
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it.each([
    ['a /Length too short (pdf.js scans for endstream)', `<< /Length ${RIGHT_SQUARE.length - 4} >>\nstream\n${RIGHT_SQUARE}\nendstream`],
    ['spaces then LF after stream', `<< /Length ${RIGHT_SQUARE.length} >>\nstream  \n${RIGHT_SQUARE}\nendstream`],
    ['a comment after stream', `<< /Length ${RIGHT_SQUARE.length} >>\nstream%x\n${RIGHT_SQUARE}\nendstream`],
    ['no /Length', `<< >>\nstream\n${RIGHT_SQUARE}\nendstream`],
    ['endstream run into the next token', `<< /Length ${RIGHT_SQUARE.length} >>\nstream\n${RIGHT_SQUARE}\nendstreamx`],
  ])('refuses a stream pdf.js and pdf-lib may frame apart: %s', async (_name, body) => {
    expect(await canonicalizeUploadedPdf(page(body))).toEqual({ ok: false, key: 'unreadable_pdf' });
  });

  it('refuses a stream nested in an array, which only an indirect object may be', async () => {
    const bytes = page(`<< /Length ${RIGHT_SQUARE.length} >>\nstream\n${RIGHT_SQUARE}\nendstream`, (w, entries) => {
      entries.set(9, w.obj(9, `[<< /Length 3 >>\nstream\nabc\nendstream]`));
    });
    expect(await canonicalizeUploadedPdf(bytes)).toEqual({ ok: false, key: 'unreadable_pdf' });
  });
});
