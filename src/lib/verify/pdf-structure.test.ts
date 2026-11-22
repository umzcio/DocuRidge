import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef } from 'pdf-lib';
import { verifySealedPdf } from './sealed-pdf';
import { checkPdfStructure } from './pdf-structure';
import { sealedContentDigestFromBytes } from '../pdf/content-digest';
import { buildSealedPdf, makeTestKey, type TestKey } from './__fixtures__/sealed-pdf';
import { buildBombPdf, doubleFlate } from '../pdf/__fixtures__/bomb-pdf';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  appendIncrementalUpdate,
  forgedContentStream,
  objectBodies,
  pageContentRef,
  rewriteSingleRevision,
  serialize,
  streamBody,
  writeClassic,
  writeWithObjectStream,
  type ObjectBody,
} from './__fixtures__/pdf-surgery';

const trustOf = (key: TestKey) => ({ publicKeys: [], fingerprints: [key.fingerprint], source: '--fingerprint' });

describe('verifySealedPdf — objects resolved through the cross-reference table', () => {
  let key: TestKey;
  let sealed: Uint8Array;
  let doc: PDFDocument;

  beforeAll(async () => {
    key = await makeTestKey();
    sealed = await buildSealedPdf({ key });
    doc = await PDFDocument.load(sealed);
  });

  it('accepts the genuine seal, which is one revision with an xref stream', async () => {
    await expect(checkPdfStructure(sealed)).resolves.toBeUndefined();
    const result = await verifySealedPdf(sealed, { trust: trustOf(key) });
    expect(result.ok, result.reason).toBe(true);
    expect(result.checks[0]).toMatch(/single revision/);
  });

  it('accepts a single-revision rewrite with a classic xref table', async () => {
    const result = await verifySealedPdf(await rewriteSingleRevision(sealed), { trust: trustOf(key) });
    expect(result.ok, result.reason).toBe(true);
  });

  it('fails with post_seal_revision for an incremental update that shadows a page content stream', async () => {
    // Forged copy first (the new xref points at it, so viewers render it),
    // then a verbatim genuine copy (pdf-lib keeps the last definition).
    const contentRef = pageContentRef(doc);
    const shadowed = await appendIncrementalUpdate(sealed, [
      { num: contentRef.objectNumber, body: forgedContentStream(doc, 'AMOUNT: $1,000,000') },
      { num: contentRef.objectNumber, body: serialize(doc.context.lookup(contentRef)!), listed: false },
    ]);
    // pdf-lib's view, which the digest reads, is unchanged: the digest alone cannot see this.
    expect(await sealedContentDigestFromBytes(shadowed)).toEqual(await sealedContentDigestFromBytes(sealed));

    const result = await verifySealedPdf(shadowed, { trust: trustOf(key), strict: true });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('post_seal_revision');
  });

  it('fails with post_seal_revision for any appended revision, even one that changes nothing visible', async () => {
    const info = doc.context.trailerInfo.Info as unknown as { objectNumber: number };
    const updated = await appendIncrementalUpdate(sealed, [
      { num: info.objectNumber, body: serialize(doc.context.lookup(doc.context.trailerInfo.Info!)!) },
    ]);
    expect((await verifySealedPdf(updated)).code).toBe('post_seal_revision');
  });

  it('fails with post_seal_revision for bytes after the final %%EOF', async () => {
    const trailing = Buffer.concat([Buffer.from(sealed), Buffer.from('\n1 0 obj\n(x)\nendobj\n', 'latin1')]);
    expect((await verifySealedPdf(trailing)).code).toBe('post_seal_revision');
  });

  it('fails with duplicate_object when one revision defines an object twice', async () => {
    // The variant without an incremental update: the forged copy sits before
    // the genuine one and the rebuilt xref points at it.
    const contentRef = pageContentRef(doc);
    const forged = await rewriteSingleRevision(sealed, {
      before: new Map([[contentRef.objectNumber, forgedContentStream(doc, 'AMOUNT: $1,000,000')]]),
    });
    expect(await sealedContentDigestFromBytes(forged)).toEqual(await sealedContentDigestFromBytes(sealed));

    const result = await verifySealedPdf(forged, { trust: trustOf(key), strict: true });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('duplicate_object');
  });

  it('fails with xref_mismatch when the xref resolves an object inside another object\'s stream data', async () => {
    // One definition per object number as pdf-lib parses it; the forged
    // content stream hides inside an unreferenced stream's bytes, where only
    // a reader following the xref offset finds it.
    const contentRef = pageContentRef(doc);
    const hidden = Buffer.concat([
      Buffer.from(`${contentRef.objectNumber} 0 obj\n`, 'latin1'),
      forgedContentStream(doc, 'AMOUNT: $1,000,000'),
      Buffer.from('\nendobj\n', 'latin1'),
    ]);
    const carrier = serialize(doc.context.stream(hidden));
    const carrierNum = doc.context.largestObjectNumber + 1;
    const forged = await rewriteSingleRevision(sealed, {
      extra: [{ num: carrierNum, body: carrier }],
      xrefOffset: (num, offsets) => num === contentRef.objectNumber
        ? offsets.get(`${carrierNum}:extra`)! + `${carrierNum} 0 obj\n`.length + carrier.indexOf(hidden)
        : undefined,
    });
    expect(await sealedContentDigestFromBytes(forged)).toEqual(await sealedContentDigestFromBytes(sealed));

    const result = await verifySealedPdf(forged, { trust: trustOf(key) });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('xref_mismatch');
  });

  it('fails with xref_mismatch when an xref entry does not point at the start of its object', async () => {
    const contentRef = pageContentRef(doc);
    const bytes = await rewriteSingleRevision(sealed, {
      xrefOffset: (num, offsets) => (num === contentRef.objectNumber ? offsets.get(String(num))! + 1 : undefined),
    });
    expect((await verifySealedPdf(bytes)).code).toBe('xref_mismatch');
  });

  it('keeps reporting decode_limit for a decompression bomb, not a structure error', async () => {
    const result = await verifySealedPdf(buildBombPdf('objstm', doubleFlate(160 * 1024 * 1024)));
    expect(result.code).toBe('decode_limit');
  });

  it('applies to legacy digest versions too', async () => {
    for (const digestVersion of [1, 2] as const) {
      const legacy = await buildSealedPdf({ key, digestVersion });
      expect((await verifySealedPdf(legacy, { trust: trustOf(key) })).ok).toBe(true);
      const legacyDoc = await PDFDocument.load(legacy);
      const contentRef = pageContentRef(legacyDoc);
      const shadowed = await appendIncrementalUpdate(legacy, [
        { num: contentRef.objectNumber, body: forgedContentStream(legacyDoc, 'VOID') },
        { num: contentRef.objectNumber, body: serialize(legacyDoc.context.lookup(contentRef)!), listed: false },
      ]);
      expect((await verifySealedPdf(shadowed, { trust: trustOf(key) })).code).toBe('post_seal_revision');
    }
  });
});

/** Rewrite `body` as latin1 text. */
const edit = (body: Buffer, fn: (text: string) => string): Buffer => Buffer.from(fn(body.toString('latin1')), 'latin1');

/** Add entries at the end of a (non-stream) dictionary body. */
const appendToDict = (body: Buffer, entries: string): Buffer => edit(body, (t) => t.replace(/>>\s*$/, `${entries}\n>>`));

describe('verifySealedPdf — shapes pdf.js reads differently from pdf-lib', () => {
  let key: TestKey;
  let sealed: Uint8Array;
  let doc: PDFDocument;
  let objects: ObjectBody[];
  let trailer: string;

  /** The genuine objects with `num`'s body replaced. */
  const withBody = (num: number, fn: (body: Buffer) => Buffer): ObjectBody[] =>
    objects.map((o) => (o.num === num ? { num, body: fn(o.body) } : o));
  const nextNumber = (): number => Math.max(...objects.map((o) => o.num)) + 1;
  const verify = async (bytes: Uint8Array) => verifySealedPdf(bytes, { trust: trustOf(key), strict: true });

  beforeAll(async () => {
    key = await makeTestKey();
    sealed = await buildSealedPdf({ key });
    ({ doc, objects, trailer } = await objectBodies(sealed));
  });

  it('accepts the genuine seal rewritten by these helpers, in either layout', async () => {
    expect((await verify(writeClassic(objects, trailer))).ok).toBe(true);
    const font = fontRef(doc).objectNumber;
    const inStream = writeWithObjectStream(objects.filter((o) => o.num !== font), {
      num: nextNumber(),
      members: [objects.find((o) => o.num === font)!],
    }, trailer);
    const result = await verify(inStream);
    expect(result.ok, result.reason).toBe(true);
  });

  describe('stream framing (stream_framing)', () => {
    const STREAM_EDITS: [string, (body: Buffer) => Buffer][] = [
      ['no EOL after the stream keyword', (b) => edit(b, (t) => t.replace('\nstream\n', '\nstream'))],
      ['a space before the EOL', (b) => edit(b, (t) => t.replace('\nstream\n', '\nstream \r\n'))],
      ['a lone CR after the stream keyword', (b) => edit(b, (t) => t.replace('\nstream\n', '\nstream\r'))],
      // pdf-lib then scans for endstream instead of trusting /Length.
      ['a /Length short of the data', (b) => edit(b, (t) => t.replace(/\/Length (\d+)/, (_m, n: string) => `/Length ${Number(n) - 1}`))],
      ['a comment between the data and endstream', (b) => edit(b, (t) => t.replace(/\nendstream$/, '\n% x\nendstream'))],
      ['bytes between endstream and endobj', (b) => Buffer.concat([b, Buffer.from(' x', 'latin1')])],
    ];

    for (const [name, change] of STREAM_EDITS) {
      it(`refuses ${name} on the page content stream`, async () => {
        const result = await verify(writeClassic(withBody(pageContentRef(doc).objectNumber, change), trailer));
        expect(result.ok).toBe(false);
        expect(result.code).toBe('stream_framing');
      });
    }

    it('refuses endstream run into endobj (pdf.js reads one word and scans the data for endstream), though the digest is unchanged', async () => {
      const content = pageContentRef(doc).objectNumber;
      const genuine = writeClassic(objects, trailer);
      const text = Buffer.from(genuine).toString('latin1');
      const at = text.indexOf('endstream\nendobj\n', text.indexOf(`\n${content} 0 obj\n`));
      const joined = Buffer.from(`${text.slice(0, at)}endstreamendobj\n\n${text.slice(at + 'endstream\nendobj\n'.length)}`, 'latin1');
      expect(joined.length).toBe(genuine.length);
      expect(await sealedContentDigestFromBytes(joined)).toEqual(await sealedContentDigestFromBytes(genuine));
      const result = await verify(joined);
      expect(result.code).toBe('stream_framing');
      expect(result.checks).toEqual([]);
    });

    it('refuses a bare stream keyword even though the digest is unchanged', async () => {
      // pdf-lib still starts the data right after `stream`; pdf.js skips to
      // the first EOL, so it decodes a different window (here: nothing).
      const bare = writeClassic(withBody(pageContentRef(doc).objectNumber, STREAM_EDITS[0]![1]), trailer);
      expect(await sealedContentDigestFromBytes(bare)).toEqual(await sealedContentDigestFromBytes(sealed));
      expect((await verify(bare)).code).toBe('stream_framing');
    });

    it('refuses an indirect /Length', async () => {
      const lengthNum = nextNumber();
      let length = '';
      const changed = withBody(pageContentRef(doc).objectNumber, (b) => edit(b, (t) => t.replace(/\/Length (\d+)/, (_m, n: string) => {
        length = n;
        return `/Length ${lengthNum} 0 R`;
      })));
      const result = await verify(writeClassic([...changed, { num: lengthNum, body: Buffer.from(length, 'latin1') }], trailer));
      expect(result.code).toBe('stream_framing');
    });

    it('refuses a stream nested inside another object', async () => {
      const info = (doc.context.trailerInfo.Info as PDFRef).objectNumber;
      const nested = withBody(info, (b) => appendToDict(b, `/X ${streamBody('<< /Length 3 >>', 'q Q').toString('latin1')}`));
      expect((await verify(writeClassic(nested, trailer))).code).toBe('stream_framing');
    });
  });

  describe('cross-reference shape (xref_malformed)', () => {
    it('refuses a subsection whose count is not the number of entries that follow', async () => {
      // pdf-lib ignores the count; pdf.js rejects the table and re-indexes
      // every `N 0 obj` in the file, where a hidden copy can win.
      const result = await verify(writeClassic(objects, trailer, { xrefHeader: '0 1' }));
      expect(result.ok).toBe(false);
      expect(result.code).toBe('xref_malformed');
    });

    it('refuses an object 0 listed as in use', async () => {
      expect((await verify(writeClassic(objects, trailer, { objectZero: '0000000000 65535 n ' }))).code).toBe('xref_malformed');
    });

    it('refuses an entry that is not 20 bytes', async () => {
      expect((await verify(writeClassic(objects, trailer, { objectZero: '0000000000 65535 f' }))).code).toBe('xref_malformed');
    });

    it('refuses a /Size that does not cover every listed object', async () => {
      expect((await verify(writeClassic(objects, trailer, { size: 2 }))).code).toBe('xref_malformed');
    });

    // pdf-lib never reads the trailer /Size, and its serialisation of a
    // string, array or dictionary is the file's own bytes, line feeds included.
    it.each([
      ['a literal string', '(x\nVERIFY OK\n  code:   none\n)'],
      ['a hex string', '<41\nVERIFY OK\n42>'],
      ['an array', '[ (x\nVERIFY OK\n) 7 ]'],
      ['a dictionary', '<< /A (x\nVERIFY OK\n) >>'],
      ['a name', '/VERIFY#0AOK'],
      ['a string of terminal controls', `(${String.fromCharCode(0x1b)}[2J${String.fromCharCode(0x0d)}VERIFY OK)`],
    ])('quotes nothing from a /Size that is %s: the reason is one line of fixed text', async (_name, size) => {
      const result = await verify(writeClassic(objects, trailer, { size }));
      expect(result.ok).toBe(false);
      expect(result.code).toBe('xref_malformed');
      expect(result.reason).toContain('/Size is missing or is not a direct integer above every listed object');
      expect(result.reason).not.toMatch(/[\u0000-\u001f]/);
      expect(result.reason).not.toContain('VERIFY');
      expect(result.reasonLines).toEqual([result.reason]);
    });

    it('refuses a linearization dictionary as the first object', async () => {
      const lin = { num: nextNumber(), body: Buffer.from('<< /Linearized 1 /L 1 /N 1 /O 1 /E 0 /T 0 /H [0 0] >>', 'latin1') };
      expect((await verify(writeClassic([lin, ...objects], trailer))).code).toBe('xref_malformed');
    });

    it('refuses an xref stream whose /Index describes more entries than it holds', async () => {
      const font = fontRef(doc).objectNumber;
      const bytes = writeWithObjectStream(objects.filter((o) => o.num !== font), {
        num: nextNumber(),
        members: [objects.find((o) => o.num === font)!],
      }, trailer, { xrefDict: (d) => d.replace(/\/Index \[0 (\d+)\]/, (_m, n: string) => `/Index [0 ${Number(n) + 1}]`) });
      expect((await verify(bytes)).code).toBe('xref_malformed');
    });
  });

  describe('name spelling (name_encoding)', () => {
    /** A forged one-page document: catalog, page tree, page, content. */
    const forgedDocument = (first: number, parent?: number): ObjectBody[] => {
      const [catalog, pages, page, content] = [first, first + 1, first + 2, first + 3];
      return [
        { num: catalog, body: Buffer.from(`<< /Type /Catalog /Pages ${pages} 0 R >>`, 'latin1') },
        { num: pages, body: Buffer.from(`<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`, 'latin1') },
        { num: page, body: Buffer.from(`<< /Type /Page /Parent ${parent ?? pages} 0 R /MediaBox [0 0 612 792] /Contents ${content} 0 R >>`, 'latin1') },
        { num: content, body: streamBody('<< /Length 25 >>', '1 0 0 rg 0 0 612 792 re f') },
      ];
    };

    it('refuses a trailer /R#6fot (Root to pdf.js only) pointing at a forged catalog', async () => {
      const first = nextNumber();
      const forged = writeClassic([...objects, ...forgedDocument(first)], `${trailer} /R#6fot ${first} 0 R`);
      expect(await sealedContentDigestFromBytes(forged)).toEqual(await sealedContentDigestFromBytes(sealed));
      const result = await verify(forged);
      expect(result.ok).toBe(false);
      expect(result.code).toBe('name_encoding');
      expect(result.reason).toContain('/R#6fot');
    });

    it('refuses /#4bids on the root /Pages node of a v2 seal', async () => {
      const v2 = await objectBodies(await buildSealedPdf({ key, digestVersion: 2 }));
      const root = (v2.doc.catalog.get(PDFName.of('Pages')) as PDFRef).objectNumber;
      const first = Math.max(...v2.objects.map((o) => o.num)) + 1;
      const forged = [
        ...v2.objects.map((o) => (o.num === root ? { num: root, body: appendToDict(o.body, `/#4bids [${first + 2} 0 R]`) } : o)),
        ...forgedDocument(first, root).slice(2),
      ];
      const result = await verifySealedPdf(writeClassic(forged, v2.trailer), { trust: trustOf(key) });
      expect(result.code).toBe('name_encoding');
    });

    it('refuses /C#6fntents on a page of a v1 seal', async () => {
      const v1 = await objectBodies(await buildSealedPdf({ key, digestVersion: 1 }));
      const page = v1.doc.getPage(0).ref.objectNumber;
      const content = Math.max(...v1.objects.map((o) => o.num)) + 1;
      const forged = [
        ...v1.objects.map((o) => (o.num === page ? { num: page, body: appendToDict(o.body, `/C#6fntents ${content} 0 R`) } : o)),
        { num: content, body: streamBody('<< /Length 25 >>', '1 0 0 rg 0 0 612 792 re f') },
      ];
      const result = await verifySealedPdf(writeClassic(forged, v1.trailer), { trust: trustOf(key) });
      expect(result.code).toBe('name_encoding');
    });

    it('refuses a needless upper-case escape, though pdf-lib reads the same name', async () => {
      const catalog = (doc.context.trailerInfo.Root as PDFRef).objectNumber;
      const escaped = withBody(catalog, (b) => edit(b, (t) => t.replace('/Type', '/T#79pe')));
      expect((await verify(writeClassic(escaped, trailer))).code).toBe('name_encoding');
    });

    it('refuses a dictionary that spells one key twice', async () => {
      const catalog = (doc.context.trailerInfo.Root as PDFRef).objectNumber;
      const twice = withBody(catalog, (b) => appendToDict(b, '/Type /Catalog'));
      const result = await verify(writeClassic(twice, trailer));
      expect(result.code).toBe('name_encoding');
      expect(result.reason).toContain('/Type');
    });
  });

  describe('object-stream slots (object_stream_layout)', () => {
    const inStream = (members: (ObjectBody & { offset?: number; after?: string })[], without: number[]) =>
      writeWithObjectStream(objects.filter((o) => !without.includes(o.num)), { num: nextNumber() + 1, members }, trailer);

    it('refuses an extra object sharing the target\'s offset, which leaves the target an empty slot in pdf.js', async () => {
      const font = objects.find((o) => o.num === fontRef(doc).objectNumber)!;
      const bytes = inStream([font, { num: nextNumber(), body: Buffer.from('null', 'latin1'), offset: 0 }], [font.num]);
      const result = await verify(bytes);
      expect(result.ok).toBe(false);
      expect(result.code).toBe('object_stream_layout');
    });

    it('refuses an object that runs past the next object\'s offset', async () => {
      const font = objects.find((o) => o.num === fontRef(doc).objectNumber)!;
      const bytes = inStream([font, { num: nextNumber(), body: Buffer.from('null', 'latin1'), offset: 2 }], [font.num]);
      expect((await verify(bytes)).code).toBe('object_stream_layout');
    });

    it('refuses a stream stored in an object stream', async () => {
      const font = objects.find((o) => o.num === fontRef(doc).objectNumber)!;
      const bytes = inStream([font, { num: nextNumber(), body: streamBody('<< /Length 3 >>', 'q Q') }], [font.num]);
      expect((await verify(bytes)).code).toBe('object_stream_layout');
    });

    it('refuses a byte other than whitespace between two objects, which pdf.js reads as part of the first', async () => {
      const font = objects.find((o) => o.num === fontRef(doc).objectNumber)!;
      const bytes = inStream([{ ...font, after: '\n)\n' }, { num: nextNumber(), body: Buffer.from('null', 'latin1') }], [font.num]);
      const result = await verify(bytes);
      expect(result.code).toBe('object_stream_layout');
      expect(result.reason).toMatch(/not whitespace/);
    });

    it('refuses a byte other than whitespace after the last object', async () => {
      const font = objects.find((o) => o.num === fontRef(doc).objectNumber)!;
      expect((await verify(inStream([{ ...font, after: '\n)' }], [font.num]))).code).toBe('object_stream_layout');
    });
  });

  /**
   * An unreferenced stream listed in the xref whose data holds `endobj` and
   * then `defs`: harmless to pdf-lib, which skips it by /Length, but a viewer
   * that rebuilds the xref from the raw bytes takes these later copies.
   */
  const carrier = (num: number, defs: ObjectBody[]): ObjectBody => {
    const data = Buffer.concat([
      Buffer.from('endobj\n', 'latin1'),
      ...defs.map((d) => Buffer.concat([Buffer.from(`${d.num} 0 obj\n`, 'latin1'), d.body, Buffer.from('\nendobj\n', 'latin1')])),
    ]);
    return { num, body: streamBody(`<< /Length ${data.length} >>`, data) };
  };
  const forgedPage = (): ObjectBody => ({ num: pageContentRef(doc).objectNumber, body: forgedContentStream(doc, 'AMOUNT: $1,000,000') });
  const bodyOf = (num: number): ObjectBody => objects.find((o) => o.num === num)!;
  /** Refused by the structure check, before any digest is computed, while pdf-lib's view (and so the digest) is the genuine one. */
  const expectRefusedBeforeDigest = async (bytes: Uint8Array, code: string) => {
    expect(await sealedContentDigestFromBytes(bytes)).toEqual(await sealedContentDigestFromBytes(sealed));
    const result = await verify(bytes);
    expect(result.ok).toBe(false);
    expect(result.code).toBe(code);
    expect(result.checks).toEqual([]);
  };

  describe('xref and object stream encoding (stream_filter)', () => {
    const withFontInStream = (opts: Parameters<typeof writeWithObjectStream>[3], extra: ObjectBody[] = []) => {
      const font = bodyOf(fontRef(doc).objectNumber);
      return writeWithObjectStream([...objects.filter((o) => o.num !== font.num), ...extra], { num: nextNumber() + 1, members: [font] }, trailer, opts);
    };

    it('accepts both streams compressed with a plain /FlateDecode, as pdf-lib writes them', async () => {
      const result = await verify(withFontInStream({ flate: true }));
      expect(result.ok, result.reason).toBe(true);
    });

    it('refuses an xref stream with a PNG predictor (pdf.js applies it, pdf-lib does not), even with a carrier of forged objects', async () => {
      // pdf.js un-predicts the rows, finds too few entries, rebuilds the xref
      // from the raw bytes and renders the carrier's forged content stream.
      const bytes = withFontInStream(
        { flate: true, xrefDict: (d) => `${d} /DecodeParms << /Predictor 12 /Columns 7 >>` },
        [carrier(nextNumber(), [forgedPage()])],
      );
      await expectRefusedBeforeDigest(bytes, 'stream_filter');
    });

    const XREF_KEYS: [string, (dict: string) => string][] = [
      ['an /F string (pdf.js reads it in place of /Filter)', (d) => `${d} /F (x)`],
      ['an /F of null', (d) => `${d} /F null`],
      ['a /DP predictor', (d) => `${d} /DP << /Predictor 12 /Columns 7 >>`],
      ['an /FFilter', (d) => `${d} /FFilter /FlateDecode`],
      ['a filter array', (d) => d.replace('/Filter /FlateDecode', '/Filter [/FlateDecode]')],
    ];
    for (const [name, change] of XREF_KEYS) {
      it(`refuses an xref stream with ${name}`, async () => {
        expect((await verify(withFontInStream({ flate: true, xrefDict: change }))).code).toBe('stream_filter');
      });
    }

    it('refuses an object stream with a predictor', async () => {
      const bytes = withFontInStream({ flate: true, objStmDict: (d) => `${d} /DecodeParms << /Predictor 12 /Columns 3 >>` });
      const result = await verify(bytes);
      expect(result.code).toBe('stream_filter');
      expect(result.reason).toMatch(/Object stream/);
    });
  });

  describe('bytes between objects (object_framing)', () => {
    const catalogNum = () => catalogNumOf(doc);
    /** Replace `from` with `to` (same length, so every offset stays put) once in the written file. */
    const patch = (bytes: Uint8Array, from: string, to: string): Uint8Array => {
      expect(to.length).toBe(from.length);
      const text = Buffer.from(bytes).toString('latin1');
      expect(text.indexOf(from)).toBeGreaterThanOrEqual(0);
      return Buffer.from(text.replace(from, to), 'latin1');
    };

    /** Replace `from` with `to` once, where it lies after the xref table (no offset moves). */
    const patchAfterXref = (bytes: Uint8Array, from: string, to: string): Uint8Array => {
      const text = Buffer.from(bytes).toString('latin1');
      expect(text.indexOf(from)).toBeGreaterThan(text.lastIndexOf('\nxref'));
      return Buffer.from(text.replace(from, to), 'latin1');
    };

    it('refuses a ) after the catalog\'s endobj, with a carrier holding a forged page', async () => {
      // pdf-lib skips the stray byte; pdf.js lexes one token past endobj,
      // fails to fetch the catalog, rebuilds the xref from the raw bytes and
      // takes the carrier's later copies.
      const bytes = writeClassic([
        ...objects.map((o) => (o.num === catalogNum() ? { ...o, after: ')' } : o)),
        carrier(nextNumber(), [bodyOf(catalogNum()), forgedPage()]),
      ], trailer);
      await expectRefusedBeforeDigest(bytes, 'object_framing');
    });

    it('refuses a ) after the Form XObject\'s endobj, which pdf.js would drop from the page', async () => {
      const xobjects = doc.getPage(0).node.Resources()!.lookup(PDFName.of('XObject'), PDFDict);
      const xobject = (xobjects.entries()[0]![1] as PDFRef).objectNumber;
      const bytes = writeClassic(objects.map((o) => (o.num === xobject ? { ...o, after: ')' } : o)), trailer);
      await expectRefusedBeforeDigest(bytes, 'object_framing');
    });

    it('refuses a comment between objects', async () => {
      const bytes = writeClassic(objects.map((o) => (o.num === catalogNum() ? { ...o, after: '\n% note' } : o)), trailer);
      expect((await verify(bytes)).code).toBe('object_framing');
    });

    it('refuses a forged page dictionary hidden in a comment inside a signed object', async () => {
      // pdf-lib, and so the digest, skip the comment; a raw-bytes repair
      // indexes the `N 0 obj` in it, and that copy of the page draws an
      // unreferenced stream of plain drawing operators.
      const page = doc.getPage(0).ref.objectNumber;
      const ops = { num: nextNumber(), body: streamBody('<< /Length 25 >>', '1 0 0 rg 0 0 612 792 re f') };
      const forged = bodyOf(page).body.toString('latin1').replace(/\/Contents\s+(\[[^\]]*\]|\d+ 0 R)/, `/Contents ${ops.num} 0 R`).replace(/[\r\n]+/g, ' ');
      const bytes = writeClassic([
        ...withBody(catalogNum(), (b) => edit(b, (t) => t.replace('<<', `<<\n%${page} 0 obj ${forged}\n`))),
        ops,
      ], trailer);
      await expectRefusedBeforeDigest(bytes, 'object_framing');
    });

    it('refuses a comment inside an object of an object stream', async () => {
      const font = bodyOf(fontRef(doc).objectNumber);
      const commented = { num: font.num, body: edit(font.body, (t) => t.replace('<<', `<<\n%${pageContentRef(doc).objectNumber} 0 obj\n`)) };
      const bytes = writeWithObjectStream(objects.filter((o) => o.num !== font.num), { num: nextNumber(), members: [commented] }, trailer);
      const result = await verify(bytes);
      expect(result.code).toBe('object_framing');
      expect(result.reason).toMatch(/comment/);
    });

    it('refuses a comment inside the trailer dictionary', async () => {
      expect((await verify(patchAfterXref(writeClassic(objects, trailer), 'trailer\n<<', 'trailer\n<<\n% x\n'))).code).toBe('object_framing');
    });

    it('accepts a % inside a literal string and inside stream data', async () => {
      const info = (doc.context.trailerInfo.Info as PDFRef).objectNumber;
      const bytes = writeClassic([
        ...withBody(info, (b) => appendToDict(b, '/Note (100% genuine)')),
        { num: nextNumber(), body: streamBody('<< /Length 18 >>', 'q % not a remark Q') },
      ], trailer);
      const result = await verify(bytes);
      expect(result.ok, result.reason).toBe(true);
    });

    it('refuses an object with no endobj', async () => {
      const catalog = bodyOf(catalogNum()).body.toString('latin1');
      const bytes = patch(writeClassic(objects, trailer), `${catalog}\nendobj`, `${catalog}\n      `);
      const result = await verify(bytes);
      expect(result.code).toBe('object_framing');
      expect(result.reason).toMatch(/not closed by endobj/);
    });

    it('refuses bytes between the header and the first object', async () => {
      expect((await verify(patch(writeClassic(objects, trailer), '\n%\xe2', '\n)\xe2'))).code).toBe('object_framing');
    });

    it('refuses bytes between the trailer and startxref', async () => {
      expect((await verify(patch(writeClassic(objects, trailer), '>>\nstartxref', '>>)startxref'))).code).toBe('object_framing');
    });
  });

  describe('unreferenced carriers (unreferenced_payload)', () => {
    it('refuses an unreferenced stream holding forged object copies, with no other trigger', async () => {
      const bytes = writeClassic([...objects, carrier(nextNumber(), [bodyOf(catalogNumOf(doc)), forgedPage()])], trailer);
      await expectRefusedBeforeDigest(bytes, 'unreferenced_payload');
      // Only sealed-PDF verification scans for carriers; the shared structure check alone accepts it.
      await expect(checkPdfStructure(bytes)).resolves.toBeUndefined();
    });

    it('refuses a carrier whose copies show only once its data is decoded', async () => {
      const plain = carrier(nextNumber(), [forgedPage()]).body.toString('latin1');
      const data = deflateSync(Buffer.from(plain.slice(plain.indexOf('stream\n') + 7, plain.lastIndexOf('\nendstream')), 'latin1'));
      const packed = { num: nextNumber(), body: streamBody(`<< /Filter /FlateDecode /Length ${data.length} >>`, data) };
      expect(packed.body.includes('endobj')).toBe(false);
      await expectRefusedBeforeDigest(writeClassic([...objects, packed], trailer), 'unreferenced_payload');
    });

    it('refuses an unreferenced object-stream member holding object syntax', async () => {
      const font = bodyOf(fontRef(doc).objectNumber);
      const bytes = writeWithObjectStream(objects.filter((o) => o.num !== font.num), {
        num: nextNumber() + 1,
        members: [font, { num: nextNumber(), body: Buffer.from('(endobj 7 0 obj)', 'latin1') }],
      }, trailer);
      expect((await verify(bytes)).code).toBe('unreferenced_payload');
    });

    it('accepts unreferenced objects with innocuous data, as pdf-lib leaves in genuine seals', async () => {
      const bytes = writeClassic([
        ...objects,
        { num: nextNumber(), body: streamBody('<< /Length 3 >>', 'q Q') },
        { num: nextNumber() + 1, body: Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', 'latin1') },
      ], trailer);
      const result = await verify(bytes);
      expect(result.ok, result.reason).toBe(true);
    });

    it('accepts object syntax inside a stream of the document graph (a document about PDF syntax)', async () => {
      // Reached from the page, so it is signed content; the structure check
      // alone is asked, since the edit also changes the page's digest.
      const page = doc.getPage(0).ref.objectNumber;
      const note = nextNumber();
      const text = '1 0 obj << >> endobj xref trailer startxref';
      const bytes = writeClassic([
        ...withBody(page, (b) => appendToDict(b, `/PieceInfo ${note} 0 R`)),
        { num: note, body: streamBody(`<< /Length ${text.length} >>`, text) },
      ], trailer);
      await expect(checkPdfStructure(bytes, { unreferencedPayloads: true })).resolves.toBeUndefined();
    });

    for (const [name, sep] of [['no-break spaces (\\xA0)', '\xa0'], ['vertical tabs (\\x0B)', '\x0b']] as const) {
      it(`refuses a carrier whose object headers are separated by ${name}, which pdf.js's repair accepts`, async () => {
        const forged = forgedPage();
        const data = Buffer.concat([Buffer.from(`\n${forged.num}${sep}0${sep}obj\n`, 'latin1'), forged.body, Buffer.from('\n', 'latin1')]);
        expect(data.includes('endobj')).toBe(false);
        const bytes = writeClassic([...objects, { num: nextNumber(), body: streamBody(`<< /Length ${data.length} >>`, data) }], trailer);
        await expectRefusedBeforeDigest(bytes, 'unreferenced_payload');
      });
    }

    it('refuses a carrier hung off the trailer /Info, which the digest does not cover', async () => {
      const info = (doc.context.trailerInfo.Info as PDFRef).objectNumber;
      const note = nextNumber();
      const bytes = writeClassic([
        ...withBody(info, (b) => appendToDict(b, `/Note ${note} 0 R`)),
        carrier(note, [bodyOf(catalogNumOf(doc)), forgedPage()]),
      ], trailer);
      await expectRefusedBeforeDigest(bytes, 'trailer_info');
    });

    it('refuses object syntax in a string of the trailer /Info', async () => {
      const info = (doc.context.trailerInfo.Info as PDFRef).objectNumber;
      const bytes = writeClassic(withBody(info, (b) => appendToDict(b, `/Note (\n${pageContentRef(doc).objectNumber} 0 obj)`)), trailer);
      await expectRefusedBeforeDigest(bytes, 'unreferenced_payload');
    });

    it('refuses object syntax in the manifest attachment, which the seal adds after the digest', async () => {
      const filespec = objects.find((o) => o.body.toString('latin1').includes('/Type /Filespec'))!;
      // /Desc is a key the verifier allows on the manifest's file specification.
      const desc = `/Desc (\n${pageContentRef(doc).objectNumber} 0 obj)`;
      const bytes = writeClassic(withBody(filespec.num, (b) => appendToDict(edit(b, (t) => t.replace(/\/Desc <[0-9A-Fa-f]*>/, '')), desc)), trailer);
      await expectRefusedBeforeDigest(bytes, 'unreferenced_payload');
    });

    it('refuses object syntax in an xref stream\'s dictionary', async () => {
      const font = bodyOf(fontRef(doc).objectNumber);
      const bytes = writeWithObjectStream(objects.filter((o) => o.num !== font.num), { num: nextNumber() + 1, members: [font] }, trailer, {
        xrefDict: (d) => `${d} /Junk (\n${pageContentRef(doc).objectNumber} 0 obj)`,
      });
      expect((await verify(bytes)).code).toBe('unreferenced_payload');
    });
  });

  describe('generation numbers (object_generation)', () => {
    it('refuses the page tree in an object stream of generation 1, with a carrier holding forged pages', async () => {
      // pdf.js fetches an object stream only as generation 0, so it cannot
      // reach /Pages, rebuilds the xref and takes the carrier's copies;
      // pdf-lib reads the object stream at any generation.
      const pages = (doc.catalog.get(PDFName.of('Pages')) as PDFRef).objectNumber;
      const bytes = writeWithObjectStream(
        [...objects.filter((o) => o.num !== pages), carrier(nextNumber(), [bodyOf(pages), forgedPage()])],
        { num: nextNumber() + 1, gen: 1, members: [bodyOf(pages)] },
        trailer,
      );
      await expectRefusedBeforeDigest(bytes, 'object_generation');
    });

    it('refuses a top-level object of generation 1', async () => {
      const info = (doc.context.trailerInfo.Info as PDFRef).objectNumber;
      const bytes = writeClassic(
        objects.map((o) => (o.num === info ? { ...o, gen: 1 } : o)),
        trailer.replace(`/Info ${info} 0 R`, `/Info ${info} 1 R`),
      );
      expect((await verify(bytes)).code).toBe('object_generation');
    });

    it('refuses a reference to generation 1', async () => {
      const bytes = writeClassic(withBody(catalogNumOf(doc), (b) => appendToDict(b, `/X ${fontRef(doc).objectNumber} 1 R`)), trailer);
      const result = await verify(bytes);
      expect(result.code).toBe('object_generation');
      expect(result.reason).toContain(`${fontRef(doc).objectNumber} 1 R`);
    });
  });

  describe('number spelling (number_encoding)', () => {
    /** The page with its first content reference spelled `spelled 0 R`. */
    const respelledContents = (spelled: string): ObjectBody[] => {
      const content = pageContentRef(doc).objectNumber;
      return withBody(doc.getPage(0).ref.objectNumber, (b) => edit(b, (t) => {
        const out = t.replace(new RegExp(`(?<![\\d.])${content} 0 R`), `${spelled} 0 R`);
        expect(out).not.toBe(t);
        return out;
      }));
    };
    /** Replace `from` with `to` (same length, so every offset stays put) once in the written file. */
    const patch = (bytes: Uint8Array, from: string, to: string): Uint8Array => {
      expect(to.length).toBe(from.length);
      const text = Buffer.from(bytes).toString('latin1');
      expect(text.indexOf(from)).toBeGreaterThanOrEqual(0);
      return Buffer.from(text.replace(from, to), 'latin1');
    };

    it('refuses a /Contents reference respelled N.00000000000000000000001 0 R, which pdf.js drops from the page', async () => {
      // pdf-lib reads the token with Number() and resolves object N, so the
      // digest is the genuine one; pdf.js reads a non-integer, makes no
      // reference of it, and draws nothing of that stream.
      const content = pageContentRef(doc).objectNumber;
      await expectRefusedBeforeDigest(writeClassic(respelledContents(`${content}.00000000000000000000001`), trailer), 'number_encoding');
    });

    const RESPELLINGS: [string, (n: number) => string][] = [
      ['N.0', (n) => `${n}.0`],
      ['+N', (n) => `+${n}`],
      ['0N', (n) => `0${n}`],
      ['N.', (n) => `${n}.`],
    ];
    for (const [name, spelled] of RESPELLINGS) {
      it(`refuses a reference whose object number is not plain digits: ${name} 0 R`, async () => {
        await expectRefusedBeforeDigest(writeClassic(respelledContents(spelled(pageContentRef(doc).objectNumber)), trailer), 'number_encoding');
      });
    }

    it('refuses a reference to a negative object number', async () => {
      const result = await verify(writeClassic(respelledContents(`-${pageContentRef(doc).objectNumber}`), trailer));
      expect(result.code).toBe('number_encoding');
      expect(result.reason).toMatch(/plain digits/);
    });

    it('refuses a reference whose generation is spelled 0.0', async () => {
      const content = pageContentRef(doc).objectNumber;
      const bytes = writeClassic(withBody(doc.getPage(0).ref.objectNumber, (b) => edit(b, (t) => t.replace(new RegExp(`(?<![\\d.])${content} 0 R`), `${content} 0.0 R`))), trailer);
      await expectRefusedBeforeDigest(bytes, 'number_encoding');
    });

    it('refuses a respelled reference inside an object stream', async () => {
      const page = doc.getPage(0).ref.objectNumber;
      const member = respelledContents(`${pageContentRef(doc).objectNumber}.00000000000000000000001`).find((o) => o.num === page)!;
      const bytes = writeWithObjectStream(objects.filter((o) => o.num !== page), { num: nextNumber(), members: [member] }, trailer);
      await expectRefusedBeforeDigest(bytes, 'number_encoding');
    });

    it('refuses /Rotate 89.999999999999993, which pdf-lib reads as 90 and pdf.js as a non-multiple of 90 (so 0)', async () => {
      const page = doc.getPage(0).ref.objectNumber;
      const rotated = (value: string) => writeClassic(withBody(page, (b) => appendToDict(b, `/Rotate ${value}`)), trailer);
      expect(await sealedContentDigestFromBytes(rotated('89.999999999999993'))).toEqual(await sealedContentDigestFromBytes(rotated('90')));
      const result = await verify(rotated('89.999999999999993'));
      expect(result.code).toBe('number_encoding');
      expect(result.checks).toEqual([]);
    });

    it('refuses a number pdf-lib writes as is but pdf.js reads as an integer (0.9999999999999999 is 1 to pdf.js)', async () => {
      const catalog = catalogNumOf(doc);
      const result = await verify(writeClassic(withBody(catalog, (b) => appendToDict(b, '/X 0.9999999999999999')), trailer));
      expect(result.code).toBe('number_encoding');
      expect(result.reason).toMatch(/pdf\.js reads the number 0\.9999999999999999 as 1/);
    });

    it('accepts every number as pdf-lib writes it: fractions, negatives, and its rescaled tiny and huge values', async () => {
      // pdf-lib rescales values String() would write with an exponent, and
      // those digits need not be the shortest spelling of the double read back.
      const values = [0.5, -3, -0.25, 612, 0.30000000000000004, -103.33519282824753, -3.4101423812216147e-10, 1.5e-7];
      const spelled = values.map((v) => serialize(PDFNumber.of(v)).toString('latin1'));
      expect(spelled).toContain('-0.0000000003410142381221615');
      expect(PDFNumber.of(Number('-0.0000000003410142381221615')).toString()).not.toBe('-0.0000000003410142381221615');
      const bytes = writeClassic(withBody(catalogNumOf(doc), (b) => appendToDict(b, `/X [${spelled.join(' ')}]`)), trailer);
      await expect(checkPdfStructure(bytes)).resolves.toBeUndefined();
    });

    it('refuses a number run into a minus sign (pdf.js reads 0.5-5000 as 0.55), though the digest is unchanged', async () => {
      const catalog = catalogNumOf(doc);
      const matrix = writeClassic(withBody(catalog, (b) => appendToDict(b, '/X [1 0 0 1 0.5 -5000]')), trailer);
      const merged = patch(matrix, '0.5 -5000]', '0.5-5000 ]');
      expect(await sealedContentDigestFromBytes(merged)).toEqual(await sealedContentDigestFromBytes(matrix));
      await expect(checkPdfStructure(matrix)).resolves.toBeUndefined();
      const result = await verify(merged);
      expect(result.code).toBe('number_encoding');
      expect(result.checks).toEqual([]);
      expect(result.reason).toMatch(/runs straight into/);
    });

    it('refuses a number run into an exponent marker (pdf.js reads 1.5e3 as 1500)', async () => {
      const catalog = catalogNumOf(doc);
      for (const spelled of ['1.5e3', '2E+1']) {
        expect((await verify(writeClassic(withBody(catalog, (b) => appendToDict(b, `/X [${spelled}]`)), trailer))).ok).toBe(false);
      }
    });

    it('refuses a /Kids reference run into the next one (pdf.js reads R12 as one word and loses the pages), though the digest is unchanged', async () => {
      const parsed = await objectBodies(await buildSealedPdf({ key, auditPage: true }));
      const genuine = writeClassic(parsed.objects, parsed.trailer);
      const kids = /\/Kids \[ \d+ 0 R (\d+) 0 R \]/.exec(Buffer.from(genuine).toString('latin1'))!;
      const joined = patch(genuine, kids[0], kids[0].replace(`R ${kids[1]} 0 R ]`, `R${kids[1]} 0 R  ]`));
      expect(await sealedContentDigestFromBytes(joined)).toEqual(await sealedContentDigestFromBytes(genuine));
      expect((await PDFDocument.load(joined)).getPageCount()).toBe(2);
      expect(await pdfJsPagesShown(genuine)).toBe(2);
      expect(await pdfJsPagesShown(joined)).toBeLessThan(2);
      expect((await verify(genuine)).ok).toBe(true);
      const result = await verify(joined);
      expect(result.code).toBe('number_encoding');
      expect(result.checks).toEqual([]);
      expect(result.reason).toMatch(/keyword R runs straight into/);
    });

    it.each(['true', 'false', 'null'])('refuses %s run into a number, which pdf.js reads as one unknown word', async (keyword) => {
      const spaced = writeClassic(withBody(catalogNumOf(doc), (b) => appendToDict(b, `/X [${keyword} 5]`)), trailer);
      await expect(checkPdfStructure(spaced)).resolves.toBeUndefined();
      const result = await verify(patch(spaced, `[${keyword} 5]`, `[${keyword}5 ]`));
      expect(result.code).toBe('number_encoding');
      expect(result.checks).toEqual([]);
      expect(result.reason).toMatch(new RegExp(`keyword ${keyword} runs straight into`));
    });

    it('refuses a run-in R inside an object stream', async () => {
      const catalog = catalogNumOf(doc);
      const font = bodyOf(fontRef(doc).objectNumber);
      const member = { num: font.num, body: appendToDict(font.body, `/X [${catalog} 0 R5]`) };
      const inStream = writeWithObjectStream(objects.filter((o) => o.num !== font.num), { num: nextNumber(), members: [member] }, trailer);
      expect((await verify(inStream)).code).toBe('number_encoding');
    });

    it('refuses a run-in R in the trailer', async () => {
      expect((await verify(writeClassic(objects, `${trailer} /X [${catalogNumOf(doc)} 0 R5]`))).code).toBe('number_encoding');
    });

    it('refuses an object header run into its value (pdf.js reads obj0.95 as one word, and the object as 0)', async () => {
      const num = nextNumber();
      const catalog = catalogNumOf(doc);
      const spaced = writeClassic([...withBody(catalog, (b) => appendToDict(b, `/X ${num} 0 R`)), { num, body: Buffer.from('0.95', 'latin1') }], trailer);
      await expect(checkPdfStructure(spaced)).resolves.toBeUndefined();
      const joined = patch(spaced, `\n${num} 0 obj\n0.95`, `\n${num} 0 obj0.95\n`);
      expect(await sealedContentDigestFromBytes(joined)).toEqual(await sealedContentDigestFromBytes(spaced));
      const result = await verify(joined);
      expect(result.code).toBe('object_framing');
      expect(result.checks).toEqual([]);
      expect(result.reason).toMatch(/runs straight into the object/);
    });

    it('refuses an object header padded past where the header checks look', async () => {
      const num = nextNumber();
      const withX = withBody(catalogNumOf(doc), (b) => appendToDict(b, `/X ${num} 0 R`));
      const padded = writeClassic([...withX, { num, header: `${num} 0${' '.repeat(70)}obj`, body: Buffer.from('0.95', 'latin1') }], trailer);
      expect((await PDFDocument.load(padded)).context.lookup(PDFRef.of(num, 0))!.toString()).toBe('0.95');
      const result = await verify(padded);
      expect(result.code).toBe('object_framing');
      expect(result.reason).toMatch(/header of object/);
    });

    it('accepts keywords ended by a delimiter, which both readers split alike', async () => {
      const catalog = catalogNumOf(doc);
      const bytes = writeClassic(withBody(catalog, (b) => appendToDict(b, `/X [${catalog} 0 R/A true[false]null(s) ${catalog} 0 R<00>]`)), trailer);
      await expect(checkPdfStructure(bytes)).resolves.toBeUndefined();
    });

    it('refuses a leading zero in an object header', async () => {
      const catalog = catalogNumOf(doc);
      const bytes = patch(writeClassic(objects, trailer), `\n${catalog} 0 obj\n`, `\n0${catalog} 0 obj`);
      const result = await verify(bytes);
      expect(result.code).toBe('number_encoding');
      expect(result.reason).toMatch(/object header/);
    });

    it('refuses a leading zero in startxref', async () => {
      const bytes = writeClassic(objects, trailer);
      const at = /startxref\n(\d+)\n%%EOF\n$/.exec(Buffer.from(bytes).toString('latin1'))!;
      const result = await verify(patch(bytes, `startxref\n${at[1]}\n%%EOF\n`, `startxref\n0${at[1]}\n%%EOF`));
      expect(result.code).toBe('number_encoding');
      expect(result.reason).toMatch(/startxref/);
    });

    it('refuses a leading zero in a cross-reference subsection header', async () => {
      const result = await verify(writeClassic(objects, trailer, { xrefHeader: `00 ${nextNumber()}` }));
      expect(result.code).toBe('number_encoding');
      expect(result.reason).toMatch(/subsection header/);
    });

    it('refuses a leading zero in an object stream\'s offset pairs', async () => {
      const font = bodyOf(fontRef(doc).objectNumber);
      const bytes = writeWithObjectStream(objects.filter((o) => o.num !== font.num), { num: nextNumber(), members: [font] }, trailer);
      const result = await verify(patch(bytes, `stream\n${font.num} 0 `, `stream\n${font.num} 00`));
      expect(result.code).toBe('number_encoding');
      expect(result.reason).toMatch(/object stream/);
    });

    it('refuses a respelled /Length or /W, which both readers must take as the same integer', async () => {
      const font = bodyOf(fontRef(doc).objectNumber);
      const bytes = writeWithObjectStream(objects.filter((o) => o.num !== font.num), { num: nextNumber(), members: [font] }, trailer, {
        xrefDict: (d) => d.replace('/W [1 4 2]', '/W [1 4.0 2]'),
      });
      expect((await verify(bytes)).code).toBe('number_encoding');
    });
  });

  describe('encryption (encrypted)', () => {
    const O = '<' + '00'.repeat(32) + '>';
    const ENCRYPT = `<< /Filter /Standard /V 1 /R 2 /O ${O} /U ${O} /P -4 >>`;
    const ID = '[<00112233445566778899aabbccddeeff> <00112233445566778899aabbccddeeff>]';

    it('refuses a trailer /Encrypt dictionary, which viewers apply to the plain streams', async () => {
      await expectRefusedBeforeDigest(writeClassic(objects, `${trailer} /Encrypt ${ENCRYPT} /ID ${ID}`), 'encrypted');
    });

    it('refuses a trailer /Encrypt held in an indirect object', async () => {
      const bytes = writeClassic([...objects, { num: nextNumber(), body: Buffer.from(ENCRYPT, 'latin1') }], `${trailer} /Encrypt ${nextNumber()} 0 R /ID ${ID}`);
      await expectRefusedBeforeDigest(bytes, 'encrypted');
    });

    it('refuses /Encrypt in a cross-reference stream dictionary', async () => {
      const font = bodyOf(fontRef(doc).objectNumber);
      const bytes = writeWithObjectStream(objects.filter((o) => o.num !== font.num), { num: nextNumber(), members: [font] }, `${trailer} /Encrypt ${ENCRYPT} /ID ${ID}`);
      await expectRefusedBeforeDigest(bytes, 'encrypted');
    });

    it('refuses /Encrypt whatever its value, and before any other structural problem', async () => {
      expect((await verify(writeClassic(objects, `${trailer} /Encrypt null`))).code).toBe('encrypted');
      const appended = Buffer.concat([Buffer.from(writeClassic(objects, `${trailer} /Encrypt ${ENCRYPT} /ID ${ID}`)), Buffer.from('\n1 0 obj\n(x)\nendobj\n', 'latin1')]);
      expect((await verify(appended)).code).toBe('encrypted');
    });
  });
});

/**
 * pdf.js finds the cross-reference data by the number after the last
 * `startxref`, skipping only space, tab, CR and LF before it: any other
 * byte there (NUL and form feed are PDF whitespace, which pdf-lib skips)
 * leaves it no digits, it takes offset 0, fails to read a table there and
 * rebuilds its index from the raw bytes, where object definitions hidden in
 * an unsigned string win over the genuine ones. Both halves are closed: the
 * end of the file must be spelled as pdf-lib writes it, and the trailer
 * dictionary, which no digest covers, may hold nothing but what the sealer
 * writes there.
 */
describe('verifySealedPdf — the end of the file and the trailer dictionary', () => {
  const FIXTURES = join(__dirname, '__fixtures__', 'released');
  const fingerprint = readFileSync(join(FIXTURES, 'fingerprint.txt'), 'utf8').trim();
  // Not --strict: the frozen seals carry digest version 3, the current one when they were made.
  const verify = (bytes: Uint8Array) =>
    verifySealedPdf(bytes, { trust: { publicKeys: [], fingerprints: [fingerprint], source: '--fingerprint' } });
  const classic = new Uint8Array(readFileSync(join(FIXTURES, 'digest-v3-classic.pdf')));
  const withStreams = new Uint8Array(readFileSync(join(FIXTURES, 'digest-v3-objstm.pdf')));
  const latin = (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1');
  /** `bytes` with its tail (from the last `startxref`) rewritten by `fn`. */
  const withTail = (bytes: Uint8Array, fn: (tail: string, offset: string) => string): Uint8Array => {
    const text = latin(bytes);
    const at = text.lastIndexOf('startxref');
    const tail = text.slice(at);
    const offset = /^startxref\n(\d+)\n%%EOF$/.exec(tail);
    expect(offset, 'the fixture ends as pdf-lib writes it').not.toBeNull();
    return Buffer.from(text.slice(0, at) + fn(tail, offset![1]!), 'latin1');
  };
  const NUL = String.fromCharCode(0);
  const FF = String.fromCharCode(0x0c);

  /** What pdf.js draws as page 1's text. */
  async function pdfJsText(bytes: Uint8Array): Promise<string> {
    const pdf = await getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
    try {
      const page = await pdf.getPage(1);
      return (await page.getTextContent()).items.map((item) => ('str' in item ? item.str : '')).join('|');
    } finally {
      await pdf.destroy();
    }
  }

  /** A replacement for the first page's content stream, hidden in a trailer string after the bytes `startxref`. */
  async function hiddenInTrailer(): Promise<{ objects: ObjectBody[]; trailer: string; hidden: string }> {
    const { doc, objects, trailer } = await objectBodies(classic);
    const draws = 'BT /F1 30 Tf 60 400 Td (VOID) Tj ET';
    const hidden = `startxref\n${pageContentRef(doc).objectNumber} 0 obj\n<< /Length ${draws.length} >>\nstream\n${draws}\nendstream\nendobj\nnull null null\n`;
    return { objects, trailer, hidden };
  }

  it('the control: both layouts end as pdf-lib writes a file, and verify', async () => {
    for (const bytes of [classic, withStreams]) {
      expect(latin(bytes)).toMatch(/startxref\n\d+\n%%EOF$/);
      expect((await verify(bytes)).ok).toBe(true);
    }
    // A final line end, which tools add and no reader minds, is still accepted.
    expect((await verify(withTail(classic, (tail) => `${tail}\n`))).ok).toBe(true);
    expect((await verify(withTail(classic, (tail) => `${tail}\r\n`))).ok).toBe(true);
  });

  it('pdf.js draws a hidden trailer object once a NUL follows startxref (what the two rules below prevent)', async () => {
    const { objects, trailer, hidden } = await hiddenInTrailer();
    const carrier = writeClassic(objects, `${trailer} /X (${hidden})`);
    expect(await pdfJsText(carrier)).not.toContain('VOID');
    const forged = withTailOf(carrier, (tail) => tail.replace('startxref\n', `startxref${NUL}`));
    expect(await sealedContentDigestFromBytes(forged)).toEqual(await sealedContentDigestFromBytes(classic));
    expect(await pdfJsText(forged)).toContain('VOID');
    expect((await verify(forged)).ok).toBe(false);
  });
  /** As `withTail`, for a file the test helpers wrote (they end it with a line feed). */
  const withTailOf = (bytes: Uint8Array, fn: (tail: string) => string): Uint8Array => {
    const text = latin(bytes);
    const at = text.lastIndexOf('startxref');
    return Buffer.from(text.slice(0, at) + fn(text.slice(at)), 'latin1');
  };

  for (const [name, byte] of [['NUL', NUL], ['form feed', FF]] as const) {
    for (const layout of ['classic', 'object-stream'] as const) {
      const file = (): Uint8Array => (layout === 'classic' ? classic : withStreams);
      it(`refuses a ${name} right after startxref (${layout} layout): pdf.js reads offset 0 there`, async () => {
        const result = await verify(withTail(file(), (_tail, offset) => `startxref${byte}${offset}\n%%EOF`));
        expect(result.ok).toBe(false);
        expect(result.code).toBe('xref_malformed');
        expect(result.checks).toEqual([]);
      });

      it.each([
        ['between startxref and its line end', (offset: string) => `startxref${byte}\n${offset}\n%%EOF`],
        ['before the offset', (offset: string) => `startxref\n${byte}${offset}\n%%EOF`],
        ['after the offset', (offset: string) => `startxref\n${offset}${byte}%%EOF`],
        ['after %%EOF', (offset: string) => `startxref\n${offset}\n%%EOF${byte}`],
        ['after the line end that follows %%EOF', (offset: string) => `startxref\n${offset}\n%%EOF\n${byte}`],
      ])(`refuses a ${name} %s (${layout} layout)`, async (_where, tail) => {
        const result = await verify(withTail(file(), (_tail, offset) => tail(offset)));
        expect(result.ok).toBe(false);
        expect(result.code).toBe('xref_malformed');
      });
    }
  }

  it.each([
    ['a space instead of the line feed after startxref', (offset: string) => `startxref ${offset}\n%%EOF`],
    ['a tab before the offset', (offset: string) => `startxref\n\t${offset}\n%%EOF`],
    ['a blank line before %%EOF', (offset: string) => `startxref\n${offset}\n\n%%EOF`],
    ['a space after %%EOF', (offset: string) => `startxref\n${offset}\n%%EOF `],
  ])('refuses %s: not how pdf-lib ends a file', async (_name, tail) => {
    const result = await verify(withTail(classic, (_tail, offset) => tail(offset)));
    expect(result.ok).toBe(false);
    expect(result.code).toBe('xref_malformed');
  });

  it('still reports data after %%EOF as post_seal_revision', async () => {
    const result = await verify(withTail(classic, (tail) => `${tail}\n1 0 obj\n(x)\nendobj\n`));
    expect(result.code).toBe('post_seal_revision');
  });

  describe('the classic trailer dictionary', () => {
    it('refuses object definitions hidden in a trailer string, with no other change to the file', async () => {
      const { objects, trailer, hidden } = await hiddenInTrailer();
      const result = await verify(writeClassic(objects, `${trailer} /X (${hidden})`));
      expect(result.ok).toBe(false);
      expect(result.code).toBe('unreferenced_payload');
      expect(result.reason).toMatch(/trailer dictionary/);
    });

    it.each([
      ['a key the sealer never writes, holding nothing a repair reads', '/X (harmless)'],
      ['a key holding a reference', '/X 1 0 R'],
      ['/ID that is not two strings', '/ID [ (a) (b) (c) ]'],
      ['/ID holding object syntax', '/ID [ (7 0 obj) (endobj) ]'],
      ['/ID holding the bytes startxref', '/ID [ (startxref) <00> ]'],
      ['/ID holding a dictionary', '/ID [ << /A 1 >> <00> ]'],
    ])('refuses %s', async (_name, extra) => {
      const { objects, trailer } = await objectBodies(classic);
      const result = await verify(writeClassic(objects, `${trailer} ${extra}`));
      expect(result.ok).toBe(false);
      expect(result.code).toBe('unreferenced_payload');
      expect(result.reason).toMatch(/trailer dictionary/);
    });

    it('accepts the keys pdf-lib writes there: /Size, /Root, /Info and an /ID of two strings', async () => {
      const { objects, trailer } = await objectBodies(classic);
      const result = await verify(writeClassic(objects, `${trailer} /ID [ <0123456789ABCDEF0123456789ABCDEF> <0123456789ABCDEF0123456789ABCDEF> ]`));
      expect(result.reason).toBeUndefined();
      expect(result.ok).toBe(true);
    });

    it('is not applied to a canonical copy, which is our own output and is checked without these scans', async () => {
      const { objects, trailer } = await objectBodies(classic);
      await expect(checkPdfStructure(writeClassic(objects, `${trailer} /X (harmless)`))).resolves.toBeUndefined();
    });
  });

  describe('bytes after the compressed data of an object or cross-reference stream', () => {
    // pdf-lib's inflater stops at the end of the zlib stream; what follows it
    // in the stored data is read by nothing, and is in the file as written.
    const HIDDEN = Buffer.from('\n7 0 obj\n<< /Forged true >>\nendobj\n', 'latin1');
    const build = async (trailing: { objStm?: Buffer; xref?: Buffer }, flate = true): Promise<Uint8Array> => {
      const { doc, objects, trailer } = await objectBodies(classic);
      const member = (doc.context.trailerInfo.Info as PDFRef).objectNumber;
      return writeWithObjectStream(
        objects.filter((o) => o.num !== member),
        { num: Math.max(...objects.map((o) => o.num)) + 1, members: [objects.find((o) => o.num === member)!] },
        trailer, { flate, trailing },
      );
    };

    it('the control: the same file without them verifies, compressed or not', async () => {
      for (const flate of [true, false]) {
        const result = await verify(await build({}, flate));
        expect(result.reason).toBeUndefined();
        expect(result.ok).toBe(true);
      }
    });

    it.each([['an object stream', { objStm: HIDDEN }], ['the cross-reference stream', { xref: HIDDEN }]])('refuses them in %s', async (_name, trailing) => {
      const result = await verify(await build(trailing));
      expect(result.ok).toBe(false);
      expect(result.code).toBe('stream_filter');
      expect(result.reason).toMatch(/after the end of its compressed data/);
    });
  });
});

/**
 * pdf.js numbers the entries of a classic subsection on from its header,
 * except that a subsection starting at object 1 whose first entry is free is
 * numbered from 0. pdf-lib numbers every subsection from its header. So a
 * genuine seal renumbered to leave object 1 free, its table written as
 * `0 1` and `1 N` with that free entry first, is the genuine document to
 * pdf-lib and the digest, while pdf.js looks for every object one entry
 * off, fails to fetch the catalog and rebuilds its index from the raw bytes.
 * pdf-lib writes no free entry but object 0's (after a gap it starts a new
 * subsection), so none is accepted, and the table is read with the upload
 * check's own emulation of pdf.js as well.
 */
describe('verifySealedPdf — cross-reference entries pdf-lib would not write', () => {
  const FIXTURES = join(__dirname, '__fixtures__', 'released');
  const fingerprint = readFileSync(join(FIXTURES, 'fingerprint.txt'), 'utf8').trim();
  const verify = (bytes: Uint8Array) =>
    verifySealedPdf(bytes, { trust: { publicKeys: [], fingerprints: [fingerprint], source: '--fingerprint' } });
  const classic = new Uint8Array(readFileSync(join(FIXTURES, 'digest-v3-classic.pdf')));
  const latin = (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1');
  let objects: ObjectBody[];
  let trailer: string;
  let max: number;
  /** The seal's objects with object 1 moved to a new number, every reference following it: the same document, object 1 unused. */
  let freed: { objects: ObjectBody[]; trailer: string };

  beforeAll(async () => {
    ({ objects, trailer } = await objectBodies(classic));
    max = Math.max(...objects.map((o) => o.num));
    const renumber = (text: string): string => text.replace(/\b1 0 R\b/g, `${max + 1} 0 R`);
    freed = {
      objects: objects.map((o) => ({ num: o.num === 1 ? max + 1 : o.num, body: Buffer.from(renumber(o.body.toString('latin1')), 'latin1') })),
      trailer: renumber(trailer),
    };
  });

  /** `bytes` (written by writeClassic) with its table's text rewritten; the table is the last thing before the trailer, so no offset moves. */
  const withTable = (bytes: Uint8Array, fn: (table: string) => string): Uint8Array => {
    const text = latin(bytes);
    const start = text.lastIndexOf('\nxref\n') + 1;
    const end = text.indexOf('trailer\n', start);
    return Buffer.from(text.slice(0, start) + fn(text.slice(start, end)) + text.slice(end), 'latin1');
  };

  async function pdfJsShows(bytes: Uint8Array): Promise<string> {
    const pdf = await getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
    try {
      const page = await pdf.getPage(1);
      return (await page.getTextContent()).items.map((item) => ('str' in item ? item.str : '')).join('|');
    } finally {
      await pdf.destroy();
    }
  }

  it('the control: the renumbered seal verifies when its table is written as pdf-lib writes one (a new subsection after the gap)', async () => {
    const bytes = writeClassic(freed.objects, freed.trailer);
    expect(latin(bytes)).toMatch(/\nxref\n0 1\n0000000000 65535 f \n2 \d+\n/);
    expect(await sealedContentDigestFromBytes(bytes)).toEqual(await sealedContentDigestFromBytes(classic));
    const result = await verify(bytes);
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
  });

  it('refuses a subsection starting at object 1 with a free first entry, which pdf.js numbers from 0', async () => {
    const forged = withTable(writeClassic(freed.objects, freed.trailer), (table) =>
      table.replace(/^xref\n0 1\n0000000000 65535 f \n2 (\d+)\n/, (_m, n: string) => `xref\n0 1\n0000000000 65535 f \n1 ${Number(n) + 1}\n0000000000 00001 f \n`));
    expect(latin(forged)).toMatch(/\n1 \d+\n0000000000 00001 f \n/);
    // The digest is the genuine one; pdf.js cannot use the table (it finds no catalog through it).
    expect(await sealedContentDigestFromBytes(forged)).toEqual(await sealedContentDigestFromBytes(classic));
    const result = await verify(forged);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('xref_malformed');
    expect(result.checks).toEqual([]);
    expect(result.reason).toMatch(/pdf\.js numbers its entries differently from pdf-lib/);
  });

  it('pdf.js, sent to its repair by that table, draws an object hidden where the repair looks (what the rule prevents)', async () => {
    const { doc } = await objectBodies(classic);
    const draws = 'BT /F1 30 Tf 60 400 Td (VOID) Tj ET';
    const content = pageContentRef(doc).objectNumber;
    // Hidden in the data of a stream nothing refers to: found only by a reader of the raw bytes.
    const hidden = `${content === 1 ? max + 1 : content} 0 obj\n<< /Length ${draws.length} >>\nstream\n${draws}\nendstream\nendobj\nnull null null\n`;
    const carrier = { num: max + 2, body: streamBody(`<< /Length ${hidden.length} >>`, hidden) };
    const plain = writeClassic([...freed.objects, carrier], freed.trailer);
    expect(await pdfJsShows(plain)).not.toContain('VOID');
    const forged = withTable(plain, (table) =>
      table.replace(/^xref\n0 1\n0000000000 65535 f \n2 (\d+)\n/, (_m, n: string) => `xref\n0 1\n0000000000 65535 f \n1 ${Number(n) + 1}\n0000000000 00001 f \n`));
    expect(await pdfJsShows(forged)).toContain('VOID');
    // Refused for the table alone, before the scan for such carriers.
    await expect(checkPdfStructure(forged)).rejects.toMatchObject({ code: 'xref_malformed' });
  });

  it('refuses a free entry for an unused object number inside a subsection (pdf-lib would start a new subsection)', async () => {
    const forged = withTable(writeClassic(freed.objects, freed.trailer), (table) =>
      table.replace(/^xref\n0 1\n0000000000 65535 f \n2 (\d+)\n/, (_m, n: string) => `xref\n0 ${Number(n) + 2}\n0000000000 65535 f \n0000000000 00001 f \n`));
    const result = await verify(forged);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('xref_malformed');
    expect(result.reason).toMatch(/object 1 is listed as free/);
  });

  it('refuses a free entry after the last object', async () => {
    const forged = withTable(writeClassic(objects, trailer), (table) =>
      `${table.replace(/^xref\n0 (\d+)\n/, (_m, n: string) => `xref\n0 ${Number(n) + 1}\n`)}0000000000 00001 f \n`);
    const result = await verify(Buffer.from(latin(forged).replace(/\/Size (\d+)/, (_m, n: string) => `/Size ${Number(n) + 1}`), 'latin1'));
    expect(result.ok).toBe(false);
    expect(result.code).toBe('xref_malformed');
  });

  describe('in a cross-reference stream', () => {
    /** The file with its /Info dictionary (a plain object) in an object stream, the rest top-level, under a cross-reference stream. */
    const build = (from: { objects: ObjectBody[]; trailer: string }, opts: Parameters<typeof writeWithObjectStream>[3] = {}): Uint8Array => {
      const info = Number(/\/Info (\d+) 0 R/.exec(from.trailer)![1]);
      return writeWithObjectStream(from.objects.filter((o) => o.num !== info), { num: max + 5, members: [from.objects.find((o) => o.num === info)!] }, from.trailer, opts);
    };

    it('the control: a gap is written as pdf-lib writes it, with /Index, and verifies; so do narrower fields', async () => {
      const bytes = build(freed);
      expect(latin(bytes)).toMatch(/\/Index \[0 1 2 \d+/);
      for (const file of [bytes, build({ objects, trailer }, { w: [1, 2, 2] }), build({ objects, trailer }, { w: [1, 3, 2] })]) {
        const result = await verify(file);
        expect(result.reason).toBeUndefined();
        expect(result.ok).toBe(true);
      }
    });

    it('refuses a free entry for an unused number: its offset and generation bytes are bound to nothing', async () => {
      const result = await verify(build(freed, { freeRows: true }));
      expect(result.ok).toBe(false);
      expect(result.code).toBe('xref_malformed');
      expect(result.reason).toMatch(/object 1 is listed as free/);
    });

    it('refuses an offset field wider than 4 bytes: the bytes shifted out of a 32-bit offset are free text in the file', async () => {
      const forged = build({ objects, trailer }, { w: [1, 12, 2], offsetPad: '7 0 obj ' });
      expect(latin(forged)).toContain('7 0 obj ');
      const result = await verify(forged);
      expect(result.ok).toBe(false);
      expect(result.code).toBe('xref_malformed');
      expect(result.reason).toMatch(/\/W/);
    });

    it.each([
      ['a generation field wider than 2 bytes', [1, 4, 6]],
      ['no type field (every entry then reads as in use)', [0, 4, 2]],
      ['a type field of 2 bytes', [2, 4, 2]],
    ] as [string, [number, number, number]][])('refuses %s', async (_name, w) => {
      const result = await verify(build({ objects, trailer }, { w }));
      expect(result.ok).toBe(false);
      expect(result.code).toBe('xref_malformed');
      expect(result.reason).toMatch(/\/W/);
    });
  });
});

/**
 * pdf-lib holds no object for an object stream or a cross-reference stream:
 * it reads them as containers. A viewer fetches whatever the
 * cross-reference data lists at a number, the container's stream included.
 * So a reference the sealed pages hold to a number nothing defined (copied
 * from an upload that had it) could be given a meaning after sealing: define
 * that number as a container that is also a Form XObject, list it, and the
 * digest, which wrote the same token for "no such object" before and after,
 * still matches, while the viewer draws the form.
 */
describe('verifySealedPdf — a reference the digest read as missing cannot be bound to a container', () => {
  const FIXTURES = join(__dirname, '__fixtures__', 'released');
  const fingerprint = readFileSync(join(FIXTURES, 'fingerprint.txt'), 'utf8').trim();
  const verify = (bytes: Uint8Array) =>
    verifySealedPdf(bytes, { trust: { publicKeys: [], fingerprints: [fingerprint], source: '--fingerprint' } });
  /** A seal of 2026-11-21 whose page resources hold `/Missing 11 0 R`; no object 11 is defined. */
  const sealed = new Uint8Array(readFileSync(join(FIXTURES, 'digest-v3-classic-dangling.pdf')));
  const MISSING = 11;
  const FORM_KEYS = '/Subtype /Form /BBox [ 0 0 612 792 ] /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >>';
  const DRAWS = 'BT /F1 40 Tf 60 400 Td (VOID - AMOUNT WAIVED) Tj ET';
  let objects: ObjectBody[];
  let trailer: string;
  let memberNum: number;

  beforeAll(async () => {
    let doc: PDFDocument;
    ({ doc, objects, trailer } = await objectBodies(sealed));
    memberNum = (doc.context.trailerInfo.Info as PDFRef).objectNumber; // a plain dictionary, to be an object-stream member
    expect(objects.some((o) => o.num === MISSING)).toBe(false);
    expect(objects.some((o) => o.body.includes(`/Missing ${MISSING} 0 R`))).toBe(true);
  });

  /** The objects with the dangling reference pointed at object `num` instead. */
  const missingAt = (num: number): ObjectBody[] =>
    objects.map((o) => ({ num: o.num, body: Buffer.from(o.body.toString('latin1').replace(`/Missing ${MISSING} 0 R`, `/Missing ${num} 0 R`), 'latin1') }));
  const highest = (): number => Math.max(MISSING, ...objects.map((o) => o.num));

  it('the control: the seal still verifies rewritten by these helpers, its reference still naming nothing', async () => {
    for (const bytes of [
      writeClassic(objects, trailer),
      writeWithObjectStream(objects.filter((o) => o.num !== memberNum), { num: highest() + 1, members: [objects.find((o) => o.num === memberNum)!] }, trailer),
      // Renumbering the reference changes no digest: it is the same "no such object".
      writeClassic(missingAt(highest() + 5), trailer),
    ]) {
      const result = await verify(bytes);
      expect(result.reason).toBeUndefined();
      expect(result.ok).toBe(true);
    }
  });

  it('refuses an empty object stream that is also a Form XObject, defined at the missing number (classic layout)', async () => {
    const container = { num: MISSING, body: streamBody(`<< /Type /ObjStm /N 0 /First 0 ${FORM_KEYS} /Length ${DRAWS.length} >>`, DRAWS) };
    const forged = writeClassic([...objects, container], trailer);
    // What is at stake: the digest is the genuine one, and pdf.js fetches the stream at that number.
    expect(await sealedContentDigestFromBytes(forged)).toEqual(await sealedContentDigestFromBytes(sealed));
    const result = await verify(forged);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('object_stream_layout');
    expect(result.reason).toMatch(/classic cross-reference table/);
  });

  it('refuses an object stream with no members in the object-stream layout too', async () => {
    const container = { num: MISSING, body: streamBody(`<< /Type /ObjStm /N 0 /First 0 ${FORM_KEYS} /Length ${DRAWS.length} >>`, DRAWS) };
    const forged = writeWithObjectStream(
      [...objects.filter((o) => o.num !== memberNum), container],
      { num: highest() + 1, members: [objects.find((o) => o.num === memberNum)!] }, trailer,
    );
    const result = await verify(forged);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('object_stream_layout');
    expect(result.reason).toMatch(/holds no objects/);
  });

  it('refuses a reference to an object stream that has members and is also a Form XObject', async () => {
    const stream = highest() + 1;
    const forged = writeWithObjectStream(
      missingAt(stream).filter((o) => o.num !== memberNum),
      { num: stream, members: [objects.find((o) => o.num === memberNum)!] }, trailer,
      { objStmDict: (dict) => `${dict} ${FORM_KEYS}` },
    );
    expect(await sealedContentDigestFromBytes(forged)).toEqual(await sealedContentDigestFromBytes(sealed));
    const result = await verify(forged);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('xref_mismatch');
    expect(result.reason).toMatch(new RegExp(`Object ${stream} is an object stream or a cross-reference stream`));
  });

  it('refuses a reference to the cross-reference stream, given the keys of an Image XObject', async () => {
    const stream = highest() + 1;
    const xref = stream + 1; // writeWithObjectStream numbers the xref stream after every other object
    const forged = writeWithObjectStream(
      missingAt(xref).filter((o) => o.num !== memberNum),
      { num: stream, members: [objects.find((o) => o.num === memberNum)!] }, trailer,
      { xrefDict: (dict) => `${dict} /Subtype /Image /Width 7 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8` },
    );
    expect(await sealedContentDigestFromBytes(forged)).toEqual(await sealedContentDigestFromBytes(sealed));
    const result = await verify(forged);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('xref_mismatch');
    expect(result.reason).toMatch(new RegExp(`Object ${xref} is an object stream or a cross-reference stream`));
  });

  it('walks a document whose graph holds a very large array (the walk used to spread it into one call and overflow the stack)', async () => {
    const big = await PDFDocument.create();
    const page = big.addPage([612, 792]);
    page.node.set(PDFName.of('Resources'), big.context.obj({ Big: big.context.register(big.context.obj(Array.from({ length: 150_000 }, (_, i) => 100000 + i))) }));
    const bytes = await big.save({ useObjectStreams: false });
    await expect(checkPdfStructure(bytes)).resolves.toBeUndefined();
    await expect(checkPdfStructure(bytes, { unreferencedPayloads: true })).resolves.toBeUndefined();
  });

  it('accepts a seal saved with object streams that carries such a reference, as the sealers before 2026-10-24 wrote one', async () => {
    // The copier takes the next free number for the reference and assigns
    // nothing; pdf-lib then numbers its object streams and its
    // cross-reference stream after it, so the reference never lands on one.
    const key = await makeTestKey();
    for (const digestVersion of [2, 3] as const) {
      const seal = await buildSealedPdf({
        key, digestVersion,
        beforeDigest: (doc) => {
          doc.getPage(0).node.Resources()!.lookup(PDFName.of('XObject'), PDFDict).set(PDFName.of('Missing'), doc.context.nextRef());
        },
      });
      const text = Buffer.from(seal).toString('latin1');
      expect(text).toMatch(/\/Type \/XRef/);
      const result = await verifySealedPdf(seal, { trust: trustOf(key) });
      expect(result.reason).toBeUndefined();
      expect(result.ok).toBe(true);
    }
  });

  it('does not refuse a container nothing refers to, nor the same files as canonical copies are checked', async () => {
    const stream = highest() + 1;
    const withStream = writeWithObjectStream(objects.filter((o) => o.num !== memberNum), { num: stream, members: [objects.find((o) => o.num === memberNum)!] }, trailer);
    await expect(checkPdfStructure(withStream)).resolves.toBeUndefined();
    await expect(checkPdfStructure(sealed)).resolves.toBeUndefined();
  });
});

/**
 * The header region. pdf-lib reads `%PDF-x.y`, skips the rest of that line
 * as a comment, and skips comments up to the first object. pdf.js's
 * checkHeader takes at most seven bytes above space after `%PDF-` as the
 * version, and `Linearization.create` lexes on from there: a comment glued
 * to the version is tokens to it. A linearization dictionary there makes
 * pdf.js take its page count from /N and its cross-reference data from after
 * the first `endobj`, while pdf-lib, the digest and the end-of-file rule read
 * the genuine file.
 */
describe('verifySealedPdf — the header region', () => {
  const FIXTURES = join(__dirname, '__fixtures__', 'released');
  const fingerprint = readFileSync(join(FIXTURES, 'fingerprint.txt'), 'utf8').trim();
  const verify = (bytes: Uint8Array) =>
    verifySealedPdf(bytes, { trust: { publicKeys: [], fingerprints: [fingerprint], source: '--fingerprint' }, strict: false });
  const classic = new Uint8Array(readFileSync(join(FIXTURES, 'digest-v3-classic.pdf')));
  let lin: string;
  let objects: ObjectBody[];
  let trailer: string;

  beforeAll(async () => {
    const parsed = await objectBodies(classic);
    ({ objects, trailer } = parsed);
    // As pdf.js accepts one for this file: /L its length, /O its first page, /N one page of its three.
    lin = `999 0 obj <</Linearized 1 /L {L} /H [1 1] /O ${parsed.doc.getPage(0).ref.objectNumber} /E 1 /N 1 /T 1>> endobj`;
  });

  /**
   * The released seal with its `%PDF-1.7` replaced by `header` (`{L}`: the
   * new file's length, in ten digits), every offset in its table and its
   * startxref moved to match: what anyone holding the seal can write.
   */
  const withHeader = (header: string): Uint8Array => {
    const rest = Buffer.from(classic).toString('latin1').slice('%PDF-1.7'.length);
    const head = (length: number) => header.replace('{L}', String(length).padStart(10, '0'));
    const shift = head(0).length - '%PDF-1.7'.length;
    const body = rest
      .replace(/^(\d{10}) (\d{5}) n /gm, (_m, offset: string, gen: string) => `${String(Number(offset) + shift).padStart(10, '0')} ${gen} n `)
      .replace(/startxref\n(\d+)\n%%EOF$/, (_m, offset: string) => `startxref\n${Number(offset) + shift}\n%%EOF`);
    return Buffer.from(head(head(0).length + body.length) + body, 'latin1');
  };
  const pdfJsPageCount = async (bytes: Uint8Array): Promise<number> => {
    const pdf = await getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
    try {
      return pdf.numPages;
    } finally {
      await pdf.destroy();
    }
  };
  const expectRefusedBeforeDigest = async (bytes: Uint8Array, code: string) => {
    expect(await sealedContentDigestFromBytes(bytes)).toEqual(await sealedContentDigestFromBytes(classic));
    const result = await verify(bytes);
    expect(result.ok).toBe(false);
    expect(result.code).toBe(code);
    expect(result.checks).toEqual([]);
  };

  it('the control: the seal moved by this helper verifies, with an ordinary comment after the header too', async () => {
    expect(withHeader('%PDF-1.7')).toEqual(Buffer.from(classic));
    for (const header of ['%PDF-1.7', '%PDF-1.7\n% written by a tool', '%PDF-1.7\r\n%%']) {
      const result = await verify(withHeader(header));
      expect(result.reason).toBeUndefined();
      expect(result.ok).toBe(true);
    }
  });

  it('pdf.js honours a linearization dictionary in a comment glued to the version, and the verifier refuses it', async () => {
    const forged = withHeader(`%PDF-1.7%%%% ${lin}`);
    // pdf.js reports one page of the three (the second document and the
    // audit page are gone); pdf-lib and the digest read the genuine file.
    expect(await pdfJsPageCount(classic)).toBe(3);
    expect(await pdfJsPageCount(forged)).toBe(1);
    await expectRefusedBeforeDigest(forged, 'object_framing');
    await expect(checkPdfStructure(forged)).rejects.toMatchObject({ code: 'object_framing' });
  });

  it.each([
    ['followed by cross-reference syntax', (l: string) => `%PDF-1.7%%%% ${l} xref 0 1 0000000000 65535 f trailer << /Size 1000 /Root 2 0 R >>`],
    ['followed by an object nothing references', (l: string) => `%PDF-1.7%%%% ${l} 998 0 obj (x) endobj`],
    ['after a single %', (l: string) => `%PDF-1.7% ${l}`],
    ['with no linearization dictionary at all', () => '%PDF-1.7%abc'],
  ])('refuses a comment glued to the version %s', async (_name, header) => {
    await expectRefusedBeforeDigest(withHeader(header(lin)), 'object_framing');
  });

  it.each([
    ['a cross-reference table and trailer', '% xref 0 1 0000000000 65535 f trailer << /Size 1000 /Root 2 0 R >>'],
    ['a startxref', '% startxref 116'],
    ['an object definition', '% 5 0 obj << /Type /Page >>'],
    ['an endobj', '% endobj'],
    ['a linearization dictionary', '% {LIN}'],
  ])('refuses a comment line after the header holding %s', async (_name, comment) => {
    await expectRefusedBeforeDigest(withHeader(`%PDF-1.7\n${comment.replace('{LIN}', lin)}`), 'object_framing');
  });

  it.each([
    ['as a value', '<< /Kind /Linearized >>'],
    ['as the key of a nested dictionary', '<< /A << /Linearized 1 >> >>'],
    ['as its own key', '<< /Linearized 1 /L 1 /N 1 /O 1 /E 0 /T 0 /H [1 1] >>'],
  ])('refuses a first object that names /Linearized %s, read as the upload check reads it', async (_name, body) => {
    const first = { num: Math.max(...objects.map((o) => o.num)) + 1, body: Buffer.from(body, 'latin1') };
    const result = await verify(writeClassic([first, ...objects], trailer));
    expect(result.ok).toBe(false);
    expect(result.code).toBe('xref_malformed');
    expect(result.reason).toMatch(/Linearized/);
    // The same objects with that one last are the control.
    expect((await verify(writeClassic([...objects, first], trailer))).ok).toBe(true);
  });
});

/** How many pages pdf.js opens: of the /Count it reports, those it can load. */
async function pdfJsPagesShown(bytes: Uint8Array): Promise<number> {
  const pdf = await getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
  try {
    let shown = 0;
    for (let i = 1; i <= pdf.numPages; i++) shown += await pdf.getPage(i).then(() => 1, () => 0);
    return shown;
  } finally {
    await pdf.destroy();
  }
}

function catalogNumOf(doc: PDFDocument): number {
  return (doc.context.trailerInfo.Root as PDFRef).objectNumber;
}

/** The first font of the sealed page (a plain dictionary object). */
function fontRef(doc: PDFDocument): PDFRef {
  const fonts = doc.getPage(0).node.Resources()!.lookup(PDFName.of('Font'), PDFDict);
  return fonts.entries()[0]![1] as PDFRef;
}
