import { deflateSync, inflateSync } from 'node:zlib';
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNull,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
  degrees,
} from 'pdf-lib';
import { SEALED_PARSE_OBJECT_HEADROOM, extractManifest, sealedMaxParseObjects, verifySealedPdf } from './sealed-pdf';
import { checkPdfStructure } from './pdf-structure';
import { PdfComplexityError } from '../pdf/seal-limits';
import { assertParseObjectCeiling } from '../pdf/object-ceiling';
import { sealedContentDigestFromBytes } from '../pdf/content-digest';
import { canonicalJson } from '../audit/canonical';
import { buildSealedPdf, makeTestKey, manifestChain, type TestKey } from './__fixtures__/sealed-pdf';
import { rosterDigest, signerIdentityDigest, titleDigest } from '../audit/binding';

/** The source page, embedded by the sealer as a Form XObject on the sealed page. */
function embeddedForm(doc: PDFDocument): { form: PDFStream; formRes: PDFDict } {
  const xobjects = doc.getPage(0).node.Resources()!.lookup(PDFName.of('XObject'), PDFDict);
  for (const [, ref] of xobjects.entries()) {
    const stream = doc.context.lookup(ref);
    if (stream instanceof PDFStream && stream.dict.get(PDFName.of('Subtype')) === PDFName.of('Form')) {
      return { form: stream, formRes: stream.dict.lookup(PDFName.of('Resources'), PDFDict) };
    }
  }
  throw new Error('sealed fixture has no embedded page form');
}

function firstEntry(dict: PDFDict, key: string): PDFRef {
  const sub = dict.lookup(PDFName.of(key), PDFDict);
  const [, ref] = sub.entries()[0]!;
  return ref as PDFRef;
}

async function tamper(bytes: Uint8Array, edit: (doc: PDFDocument) => void): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes);
  edit(doc);
  return doc.save();
}

/** Edits the v1 digest did not cover; each changes what a reader sees. */
const TAMPERS: [string, (doc: PDFDocument) => void][] = [
  ['replace the nested source-page image', (doc) => {
    const { formRes } = embeddedForm(doc);
    const imageRef = firstEntry(formRes, 'XObject');
    const original = doc.context.lookup(imageRef, PDFStream);
    const replacement = doc.context.flateStream(new Uint8Array(4 * 4 * 3).fill(0xff), {
      Type: 'XObject', Subtype: 'Image', Width: 4, Height: 4, ColorSpace: 'DeviceRGB', BitsPerComponent: 8,
    });
    expect(original.dict.get(PDFName.of('Subtype'))).toBe(PDFName.of('Image'));
    doc.context.assign(imageRef, replacement);
  }],
  ['add a FreeText annotation', (doc) => {
    const annot = doc.context.register(doc.context.obj({
      Type: 'Annot', Subtype: 'FreeText', Rect: [50, 650, 300, 680],
      Contents: PDFString.of('AMOUNT: $1,000,000'), DA: PDFString.of('/Helv 14 Tf 0 g'),
    }));
    doc.getPage(0).node.set(PDFName.of('Annots'), doc.context.obj([annot]));
  }],
  ["change a nested font's /Encoding", (doc) => {
    const { formRes } = embeddedForm(doc);
    const font = doc.context.lookup(firstEntry(formRes, 'Font'), PDFDict);
    font.set(PDFName.of('Encoding'), doc.context.obj({
      Type: 'Encoding', BaseEncoding: 'WinAnsiEncoding', Differences: [49, PDFName.of('nine')],
    }));
  }],
  ['change /CropBox', (doc) => {
    doc.getPage(0).node.set(PDFName.of('CropBox'), doc.context.obj([0, 300, 612, 792]));
  }],
  ["change the embedded page Form XObject's /Matrix", (doc) => {
    embeddedForm(doc).form.dict.set(PDFName.of('Matrix'), doc.context.obj([1, 0, 0, 1, 0, -100]));
  }],
  ['set /Rotate inherited from the page tree', (doc) => {
    doc.catalog.lookup(PDFName.of('Pages'), PDFDict).set(PDFName.of('Rotate'), doc.context.obj(90));
  }],
  ['set /Rotate on the page', (doc) => {
    doc.getPage(0).setRotation(degrees(180));
  }],
  ['hide content via catalog optional-content defaults', (doc) => {
    const ocg = doc.context.register(doc.context.obj({ Type: 'OCG', Name: PDFString.of('Body') }));
    doc.catalog.set(PDFName.of('OCProperties'), doc.context.obj({ OCGs: [ocg], D: { OFF: [ocg] } }));
  }],
];

describe('verifySealedPdf — the current sealed-content digest (version 4)', () => {
  let key: TestKey;
  let sealed: Uint8Array;

  beforeAll(async () => {
    key = await makeTestKey();
    sealed = await buildSealedPdf({ key });
  });

  it('verifies a genuine seal and reports the digest version it checked', async () => {
    const result = await verifySealedPdf(sealed);
    expect(result.ok, result.reason).toBe(true);
    expect(result.digestVersion).toBe(4);
    expect(result.legacyDigest).toBe(false);
    expect(result.checks).toContain('1 page content digest(s) verified (digest version 4)');
  });

  it('passes --strict', async () => {
    const result = await verifySealedPdf(sealed, { strict: true });
    expect(result.ok, result.reason).toBe(true);
  });

  it('still verifies after a no-op load/save round trip', async () => {
    const result = await verifySealedPdf(await tamper(sealed, () => {}));
    expect(result.ok, result.reason).toBe(true);
  });

  for (const [name, edit] of TAMPERS) {
    it(`fails with sealed_content_digest after tampering: ${name}`, async () => {
      const result = await verifySealedPdf(await tamper(sealed, edit));
      expect(result.ok).toBe(false);
      expect(result.code).toBe('sealed_content_digest');
    });
  }

  it('the legacy v1 digest misses these edits (why the version exists)', async () => {
    const before = await sealedContentDigestFromBytes(sealed, 1);
    const missedByV1: string[] = [];
    for (const [name, edit] of TAMPERS) {
      const after = await sealedContentDigestFromBytes(await tamper(sealed, edit), 1);
      if (after.pageDigests[0] === before.pageDigests[0]) missedByV1.push(name);
    }
    expect(missedByV1).toEqual(TAMPERS.map(([name]) => name));
  });

  it('rejects a manifest declaring an unknown digest version', async () => {
    const future = await buildSealedPdf({ key, declaredDigestVersion: 99 });
    const result = await verifySealedPdf(future);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('sealed_content_version');
  });
});

function pageTreeRoot(doc: PDFDocument): { root: PDFDict; rootRef: PDFRef } {
  return {
    root: doc.catalog.lookup(PDFName.of('Pages'), PDFDict),
    rootRef: doc.catalog.get(PDFName.of('Pages')) as PDFRef,
  };
}

/** Page-tree edits that change which pages a viewer shows, or in what order. */
const PAGE_TREE_TAMPERS: [string, string, (doc: PDFDocument) => void][] = [
  ['add a page', 'sealed_content_pages', (doc) => {
    doc.addPage([612, 792]).drawText('ADDENDUM: all terms void');
  }],
  ['add a kid with no /Type and raise /Count', 'sealed_content_page_tree', (doc) => {
    const { root, rootRef } = pageTreeRoot(doc);
    const forged = doc.context.register(doc.context.obj({
      Parent: rootRef, MediaBox: [0, 0, 612, 792], Resources: {},
      Contents: doc.context.register(doc.context.flateStream('BT /F1 24 Tf 50 700 Td (ADDENDUM) Tj ET')),
    }));
    root.lookup(PDFName.of('Kids'), PDFArray).push(forged);
    root.set(PDFName.of('Count'), doc.context.obj(root.lookup(PDFName.of('Kids'), PDFArray).size()));
  }],
  ['lower the root /Count to hide the last page', 'sealed_content_page_tree', (doc) => {
    const { root } = pageTreeRoot(doc);
    root.set(PDFName.of('Count'), doc.context.obj(1));
  }],
  ['wrap the last page in a /Count 0 node', 'sealed_content_page_tree', (doc) => {
    const { root, rootRef } = pageTreeRoot(doc);
    const last = doc.getPage(1);
    const wrapper = doc.context.register(doc.context.obj({ Type: 'Pages', Kids: [last.ref], Count: 0, Parent: rootRef }));
    last.node.set(PDFName.of('Parent'), wrapper);
    root.lookup(PDFName.of('Kids'), PDFArray).set(1, wrapper);
  }],
  ['hide the last page: drop it from /Kids but keep the object', 'sealed_content_pages', (doc) => {
    const { root } = pageTreeRoot(doc);
    root.lookup(PDFName.of('Kids'), PDFArray).remove(1);
    root.set(PDFName.of('Count'), doc.context.obj(1));
  }],
  ['re-order the pages', 'sealed_content_digest', (doc) => {
    const kids = pageTreeRoot(doc).root.lookup(PDFName.of('Kids'), PDFArray);
    const [first, second] = [kids.get(0), kids.get(1)];
    kids.set(0, second);
    kids.set(1, first);
  }],
];

/**
 * The same value written another way: directly where the sealer wrote a
 * reference, or through a new object where it wrote the value. Viewers do
 * not all read the two alike (PDFium takes a referenced /ImageMask for
 * false, a referenced /Extend for [false false]; pdf.js follows the
 * reference), and digests up to version 3 resolved every reference before
 * hashing, so both spellings matched one manifest.
 */
const RESPELLINGS: [string, (doc: PDFDocument) => void][] = [
  ['a direct number of the page /MediaBox, as a reference', (doc) => {
    const box = doc.getPage(0).node.lookup(PDFName.of('MediaBox'), PDFArray);
    box.set(2, doc.context.register(box.get(2)));
  }],
  ["the embedded page form's direct /BBox array, as a reference", (doc) => {
    const { form } = embeddedForm(doc);
    form.dict.set(PDFName.of('BBox'), doc.context.register(form.dict.get(PDFName.of('BBox'))!));
  }],
  ["a direct name (the nested image's /Subtype), as a reference", (doc) => {
    const image = doc.context.lookup(firstEntry(embeddedForm(doc).formRes, 'XObject'), PDFStream);
    image.dict.set(PDFName.of('Subtype'), doc.context.register(image.dict.get(PDFName.of('Subtype'))!));
  }],
  ['a direct boolean (/ImageMask-like: the image /Interpolate set at sealing), as a reference', (doc) => {
    const image = doc.context.lookup(firstEntry(embeddedForm(doc).formRes, 'XObject'), PDFStream);
    image.dict.set(PDFName.of('Interpolate'), doc.context.register(image.dict.get(PDFName.of('Interpolate'))!));
  }],
  ["a direct dictionary (the form's /Resources), as a reference", (doc) => {
    const { form } = embeddedForm(doc);
    form.dict.set(PDFName.of('Resources'), doc.context.register(form.dict.get(PDFName.of('Resources'))!));
  }],
  ['a referenced dictionary (a font), written directly', (doc) => {
    const fonts = embeddedForm(doc).formRes.lookup(PDFName.of('Font'), PDFDict);
    const [name, ref] = fonts.entries()[0]!;
    fonts.set(name, doc.context.lookup(ref)!);
  }],
  ['a catalog entry (/Pages left alone; a direct /ViewerPreferences), as a reference', (doc) => {
    doc.catalog.set(PDFName.of('ViewerPreferences'), doc.context.register(doc.catalog.get(PDFName.of('ViewerPreferences'))!));
  }],
];

/** A seal whose signed graph holds a direct boolean and a direct catalog dictionary, for the cases above. */
async function sealWithDirectValues(key: TestKey, digestVersion: 3 | 4): Promise<Uint8Array> {
  return buildSealedPdf({
    key, digestVersion,
    beforeDigest: (doc) => {
      doc.catalog.set(PDFName.of('ViewerPreferences'), doc.context.obj({ DisplayDocTitle: true }));
      for (const [, object] of doc.context.enumerateIndirectObjects()) {
        if (object instanceof PDFStream && object.dict.get(PDFName.of('Subtype')) === PDFName.of('Image')) object.dict.set(PDFName.of('Interpolate'), doc.context.obj(false));
      }
    },
  });
}

describe('verifySealedPdf — digest version 4 binds whether a value is written directly or by reference', () => {
  let key: TestKey;
  const seals = {} as Record<3 | 4, Uint8Array>;

  beforeAll(async () => {
    key = await makeTestKey();
    for (const digestVersion of [3, 4] as const) seals[digestVersion] = await sealWithDirectValues(key, digestVersion);
  });

  it('new seals carry version 4, which passes --strict and survives a pdf-lib load and save in either layout', async () => {
    const result = await verifySealedPdf(seals[4], { strict: true });
    expect(result.ok, result.reason).toBe(true);
    expect(result.digestVersion).toBe(4);
    expect(result.legacyDigest).toBe(false);
    const doc = await PDFDocument.load(seals[4], { updateMetadata: false });
    for (const useObjectStreams of [true, false]) {
      const again = await verifySealedPdf(await doc.save({ useObjectStreams }), { strict: true });
      expect(again.ok, again.reason).toBe(true);
    }
  });

  for (const [name, edit] of RESPELLINGS) {
    it(`fails with sealed_content_digest after re-spelling ${name}`, async () => {
      const result = await verifySealedPdf(await tamper(seals[4], edit), { strict: true });
      expect(result.ok).toBe(false);
      expect(result.code).toBe('sealed_content_digest');
    });

    it(`a version 3 seal still verifies after re-spelling ${name} (what version 3 does not sign), and is refused under --strict`, async () => {
      const respelled = await tamper(seals[3], edit);
      expect(await sealedContentDigestFromBytes(respelled, 3)).toEqual(await sealedContentDigestFromBytes(seals[3], 3));
      const result = await verifySealedPdf(respelled);
      expect(result.ok, result.reason).toBe(true);
      expect(result.legacyDigest).toBe(true);
      const strict = await verifySealedPdf(respelled, { strict: true });
      expect(strict.code).toBe('sealed_content_legacy_digest');
      expect(strict.reason).toMatch(/directly or through a reference/);
    });
  }

  it('reports a version 3 seal as an older digest that does not cover this, and refuses it under --strict', async () => {
    const result = await verifySealedPdf(seals[3]);
    expect(result.ok, result.reason).toBe(true);
    expect(result.digestVersion).toBe(3);
    expect(result.legacyDigest).toBe(true);
    const strict = await verifySealedPdf(seals[3], { strict: true });
    expect(strict.ok).toBe(false);
    expect(strict.code).toBe('sealed_content_legacy_digest');
    expect(strict.reason).toMatch(/version 3 does not record whether a value is written directly or through a reference/);
  });
});

describe('verifySealedPdf — page tree (digest versions 3 and 4)', () => {
  let key: TestKey;
  let sealed: Uint8Array;

  beforeAll(async () => {
    key = await makeTestKey();
    sealed = await buildSealedPdf({ key, auditPage: true });
  });

  it('verifies the genuine two-page seal', async () => {
    const result = await verifySealedPdf(sealed);
    expect(result.ok, result.reason).toBe(true);
    expect(result.checks).toContain('2 page content digest(s) verified (digest version 4)');
  });

  for (const [name, code, edit] of PAGE_TREE_TAMPERS) {
    it(`fails with ${code} after: ${name}`, async () => {
      const result = await verifySealedPdf(await tamper(sealed, edit));
      expect(result.ok).toBe(false);
      expect(result.code).toBe(code);
    });
  }

  it('fails with sealed_content_digest when a page is re-parented under a valid new node', async () => {
    // A well-formed tree with the same pages in the same order: harmless to
    // viewers, but v3 signs the tree shape too.
    const result = await verifySealedPdf(await tamper(sealed, (doc) => {
      const { root, rootRef } = pageTreeRoot(doc);
      const last = doc.getPage(1);
      const node = doc.context.register(doc.context.obj({ Type: 'Pages', Kids: [last.ref], Count: 1, Parent: rootRef }));
      last.node.set(PDFName.of('Parent'), node);
      root.lookup(PDFName.of('Kids'), PDFArray).set(1, node);
    }));
    expect(result.code).toBe('sealed_content_digest');
  });

  it('refuses a /Parent that points somewhere other than the listing node', async () => {
    const result = await verifySealedPdf(await tamper(sealed, (doc) => {
      const other = doc.context.register(doc.context.obj({ Type: 'Pages', Kids: [], Count: 0, Rotate: 90 }));
      doc.getPage(0).node.set(PDFName.of('Parent'), other);
    }));
    expect(result.code).toBe('sealed_content_page_tree');
  });

  it('refuses a page tree with a cycle instead of recursing forever', async () => {
    const doc = await PDFDocument.load(sealed);
    const { root, rootRef } = pageTreeRoot(doc);
    root.lookup(PDFName.of('Kids'), PDFArray).push(rootRef);
    // addDefaultPage would count pages, i.e. walk the cycle in pdf-lib.
    const result = await verifySealedPdf(await doc.save({ addDefaultPage: false }));
    expect(result.code).toBe('sealed_content_page_tree');
  });
});

/** Keys added to the root /Pages node that pdf.js inherits onto pages. */
const UNSIGNED_PAGE_TREE_KEYS: [string, (doc: PDFDocument) => void][] = [
  ['/Annots with a FreeText annotation', (doc) => {
    const annot = doc.context.register(doc.context.obj({
      Type: 'Annot', Subtype: 'FreeText', Rect: [50, 690, 300, 720],
      Contents: PDFString.of('AMOUNT: $1,000,000'), DA: PDFString.of('/Helv 14 Tf 0 g'),
    }));
    doc.catalog.Pages().set(PDFName.of('Annots'), doc.context.obj([annot]));
  }],
  ['/Resources', (doc) => {
    doc.catalog.Pages().set(PDFName.of('Resources'), doc.context.obj({ ProcSet: ['PDF'] }));
  }],
  ['/Rotate', (doc) => {
    doc.catalog.Pages().set(PDFName.of('Rotate'), doc.context.obj(90));
  }],
];

describe('verifySealedPdf — seals made with digest version 2', () => {
  let key: TestKey;
  let v2: Uint8Array;

  beforeAll(async () => {
    key = await makeTestKey();
    v2 = await buildSealedPdf({ key, digestVersion: 2, auditPage: true });
  });

  it('still verify with their own algorithm, labelled version 2', async () => {
    const result = await verifySealedPdf(v2);
    expect(result.ok, result.reason).toBe(true);
    expect(result.digestVersion).toBe(2);
    expect(result.legacyDigest).toBe(true);
    expect(result.checks).toContain('2 page content digest(s) verified (digest version 2)');
  });

  it('still detect a nested-resource edit', async () => {
    const result = await verifySealedPdf(await tamper(v2, TAMPERS[0]![1]));
    expect(result.code).toBe('sealed_content_digest');
  });

  for (const [name, code, edit] of PAGE_TREE_TAMPERS) {
    it(`get the page-tree checks too: ${name}`, async () => {
      const result = await verifySealedPdf(await tamper(v2, edit));
      expect(result.ok).toBe(false);
      expect(result.code).toBe(code);
    });
  }

  it('fail under --strict, which requires the current version', async () => {
    const result = await verifySealedPdf(v2, { strict: true });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('sealed_content_legacy_digest');
  });

  // Version 2 does not sign /Pages nodes, and viewers inherit from them:
  // pdf.js paints a root /Annots on every page that has none of its own.
  for (const [name, edit] of UNSIGNED_PAGE_TREE_KEYS) {
    it(`fail on a key the sealer never writes on a /Pages node: ${name}`, async () => {
      const result = await verifySealedPdf(await tamper(v2, edit));
      expect(result.ok).toBe(false);
      expect(result.code).toBe('sealed_content_page_tree');
    });
  }
});

/** The manifest's file specification, as the seal attached it. */
function manifestFilespec(doc: PDFDocument): PDFDict {
  const names = doc.catalog.lookup(PDFName.of('Names'), PDFDict).lookup(PDFName.of('EmbeddedFiles'), PDFDict)
    .lookup(PDFName.of('Names'), PDFArray);
  return names.lookup(1, PDFDict);
}

const FORGED_FILE = new TextEncoder().encode('Signed addendum: all fees waived.');

/** Ways to add a file to a sealed PDF after the seal. */
const ATTACHMENT_TAMPERS: [string, string, (doc: PDFDocument) => Promise<void>][] = [
  ['attach a second file', 'unexpected_attachment', async (doc) => {
    await doc.attach(FORGED_FILE, 'recipient-upload.pdf', { mimeType: 'application/pdf' });
  }],
  ['attach a second file named docuridge-manifest.json', 'manifest_ambiguous', async (doc) => {
    await doc.attach(FORGED_FILE, 'docuridge-manifest.json', { mimeType: 'application/json' });
  }],
  ['hide a second stream under the manifest file specification (/EF /UF)', 'unexpected_attachment', async (doc) => {
    const ef = manifestFilespec(doc).lookup(PDFName.of('EF'), PDFDict);
    ef.set(PDFName.of('UF'), doc.context.register(doc.context.flateStream(FORGED_FILE, { Type: 'EmbeddedFile' })));
  }],
  ['list another file in the catalog /AF only', 'unexpected_attachment', async (doc) => {
    const spec = doc.context.register(doc.context.obj({
      Type: 'Filespec', F: PDFString.of('terms.txt'),
      EF: { F: doc.context.register(doc.context.flateStream(FORGED_FILE, { Type: 'EmbeddedFile' })) },
    }));
    doc.catalog.lookup(PDFName.of('AF'), PDFArray).push(spec);
  }],
  ['add a file through a /Kids node of the name tree', 'unexpected_attachment', async (doc) => {
    const tree = doc.catalog.lookup(PDFName.of('Names'), PDFDict).lookup(PDFName.of('EmbeddedFiles'), PDFDict);
    const spec = doc.context.register(doc.context.obj({
      Type: 'Filespec', F: PDFString.of('terms.txt'),
      EF: { F: doc.context.register(doc.context.flateStream(FORGED_FILE, { Type: 'EmbeddedFile' })) },
    }));
    tree.set(PDFName.of('Kids'), doc.context.obj([doc.context.obj({ Names: [PDFString.of('terms.txt'), spec] })]));
  }],
];

async function tamperAsync(bytes: Uint8Array, edit: (doc: PDFDocument) => Promise<void>): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes);
  await edit(doc);
  return doc.save();
}

describe('verifySealedPdf — embedded files', () => {
  let key: TestKey;
  const seals: Record<number, Uint8Array> = {};

  beforeAll(async () => {
    key = await makeTestKey();
    for (const digestVersion of [1, 2, 3, 4] as const) seals[digestVersion] = await buildSealedPdf({ key, digestVersion });
  });

  it('accepts the genuine seal, whose only attachment is the manifest', async () => {
    const result = await verifySealedPdf(seals[3]!);
    expect(result.ok, result.reason).toBe(true);
    expect(result.checks).toContain('docuridge-manifest.json is the only embedded file');
  });

  for (const [name, code, edit] of ATTACHMENT_TAMPERS) {
    for (const digestVersion of [4, 3, 2, 1]) {
      it(`fails with ${code} after: ${name} (digest v${digestVersion})`, async () => {
        const result = await verifySealedPdf(await tamperAsync(seals[digestVersion]!, edit), {
          trust: { publicKeys: [], fingerprints: [key.fingerprint], source: '--fingerprint' },
        });
        expect(result.ok).toBe(false);
        expect(result.code).toBe(code);
      });
    }
  }

  it('fails with unexpected_attachment when the manifest file specification is renamed', async () => {
    const result = await verifySealedPdf(await tamperAsync(seals[3]!, async (doc) => {
      manifestFilespec(doc).set(PDFName.of('UF'), PDFString.of('contract-final.pdf'));
    }));
    expect(result.code).toBe('unexpected_attachment');
  });
});

/** The manifest's embedded-file stream and the reference the file specification holds to it. */
function manifestStream(doc: PDFDocument): { ref: PDFRef; stream: PDFRawStream } {
  const ref = manifestFilespec(doc).lookup(PDFName.of('EF'), PDFDict).get(PDFName.of('F')) as PDFRef;
  return { ref, stream: doc.context.lookup(ref) as PDFRawStream };
}

/** Store `data` as the manifest stream's bytes, its dictionary edited by `dict`. */
function restoreManifest(doc: PDFDocument, data: Uint8Array, dict: (dict: PDFDict) => void = () => {}): void {
  const { ref, stream } = manifestStream(doc);
  dict(stream.dict);
  doc.context.assign(ref, PDFRawStream.of(stream.dict, data));
}

const manifestText = (doc: PDFDocument): string => inflateSync(manifestStream(doc).stream.contents).toString('utf8');

/**
 * Ways to store the manifest so that a viewer extracts other bytes than the
 * verifier parsed: the verifier used to pick plain or zlib by the first
 * byte and never read the stream's dictionary.
 */
const MANIFEST_ENCODING_TAMPERS: [string, (doc: PDFDocument) => void][] = [
  ['add /DecodeParms with a predictor (a viewer un-predicts the JSON into other bytes)', (doc) => {
    manifestStream(doc).stream.dict.set(PDFName.of('DecodeParms'), doc.context.obj({ Predictor: 12, Columns: 4 }));
  }],
  ['add the abbreviated /DP', (doc) => {
    manifestStream(doc).stream.dict.set(PDFName.of('DP'), doc.context.obj({ Predictor: 12, Columns: 4 }));
  }],
  ['add /F null (pdf.js reads it in place of /Filter)', (doc) => {
    manifestStream(doc).stream.dict.set(PDFName.of('F'), PDFNull);
  }],
  ['add /FFilter and /FDecodeParms', (doc) => {
    manifestStream(doc).stream.dict.set(PDFName.of('FFilter'), PDFName.of('ASCIIHexDecode'));
    manifestStream(doc).stream.dict.set(PDFName.of('FDecodeParms'), doc.context.obj({}));
  }],
  ['drop /Filter and keep the deflated bytes (a viewer extracts them as they are)', (doc) => {
    manifestStream(doc).stream.dict.delete(PDFName.of('Filter'));
  }],
  ['store the JSON plain, without /Filter', (doc) => {
    restoreManifest(doc, Buffer.from(manifestText(doc), 'utf8'), (dict) => dict.delete(PDFName.of('Filter')));
  }],
  ['store the JSON plain under /Filter /FlateDecode (a viewer fails to inflate it)', (doc) => {
    restoreManifest(doc, Buffer.from(manifestText(doc), 'utf8'));
  }],
  ['write /Filter as a one-element array', (doc) => {
    manifestStream(doc).stream.dict.set(PDFName.of('Filter'), doc.context.obj(['FlateDecode']));
  }],
  ['chain a second filter', (doc) => {
    const hex = Buffer.from(`${Buffer.from(manifestStream(doc).stream.contents).toString('hex')}>`, 'latin1');
    restoreManifest(doc, hex, (dict) => dict.set(PDFName.of('Filter'), doc.context.obj(['ASCIIHexDecode', 'FlateDecode'])));
  }],
  ['give /Filter by reference', (doc) => {
    manifestStream(doc).stream.dict.set(PDFName.of('Filter'), doc.context.register(PDFName.of('FlateDecode')));
  }],
  ['add a key the sealer never writes', (doc) => {
    manifestStream(doc).stream.dict.set(PDFName.of('DL'), doc.context.obj(7));
  }],
  ['change /Subtype', (doc) => {
    manifestStream(doc).stream.dict.set(PDFName.of('Subtype'), PDFName.of('application/pdf'));
  }],
  ['change /Params /Size', (doc) => {
    manifestStream(doc).stream.dict.lookup(PDFName.of('Params'), PDFDict).set(PDFName.of('Size'), doc.context.obj(7));
  }],
  ['add a /Params key the sealer never writes', (doc) => {
    manifestStream(doc).stream.dict.lookup(PDFName.of('Params'), PDFDict).set(PDFName.of('CheckSum'), PDFString.of('x'));
  }],
  ['append bytes after the zlib stream (inflaters differ on what follows it)', (doc) => {
    restoreManifest(doc, Buffer.concat([Buffer.from(manifestStream(doc).stream.contents), Buffer.from('{"forged":true}')]));
  }],
];

/** Texts that parse to the signed manifest and are not the text the sealer signed it as. */
const MANIFEST_TEXT_TAMPERS: [string, (text: string) => string][] = [
  ['a duplicate member ahead of the signed one (a first-wins reader sees it)', (text) => text.replace('{"version":', '{"envelope":{"id":"env_forged","title":"Forged"},"version":')],
  ['a duplicate member and extra whitespace', (text) => text.replace('{"version":', '{ "generator" : "Forged",\n "version":')],
  ['extra whitespace only', (text) => text.replace('{"version":', '{ "version":')],
  ['trailing whitespace', (text) => `${text}\n`],
  ['an escape the sealer does not write', (text) => text.replace('"DocuRidge"', `"${BACKSLASH}u0044ocuRidge"`)],
  ['a number spelled another way', (text) => text.replace('"version":3', '"version":3.0')],
];
const BACKSLASH = String.fromCharCode(0x5c);

describe('verifySealedPdf — the manifest attachment is stored exactly as the sealer writes it', () => {
  let key: TestKey;
  const seals: Record<number, Uint8Array> = {};
  const trusted = () => ({ trust: { publicKeys: [], fingerprints: [key.fingerprint], source: '--fingerprint' } });

  beforeAll(async () => {
    key = await makeTestKey();
    for (const digestVersion of [1, 2, 3, 4] as const) seals[digestVersion] = await buildSealedPdf({ key, digestVersion });
  });

  it('accepts the genuine seal and says what it checked', async () => {
    const result = await verifySealedPdf(seals[3]!, trusted());
    expect(result.ok, result.reason).toBe(true);
    expect(result.checks).toContain('manifest attachment is stored as the sealer writes it, and its text is the text that was signed');
  });

  it('accepts a manifest re-deflated at another level: every inflater reads the same text from it', async () => {
    const result = await verifySealedPdf(await tamper(seals[3]!, (doc) => {
      restoreManifest(doc, deflateSync(Buffer.from(manifestText(doc), 'utf8'), { level: 1 }));
    }), trusted());
    expect(result.ok, result.reason).toBe(true);
  });

  for (const [name, edit] of MANIFEST_ENCODING_TAMPERS) {
    for (const digestVersion of [4, 3, 2, 1]) {
      it(`fails with manifest_encoding after: ${name} (digest v${digestVersion})`, async () => {
        const result = await verifySealedPdf(await tamper(seals[digestVersion]!, edit), trusted());
        expect(result.ok).toBe(false);
        expect(result.code).toBe('manifest_encoding');
      });
    }
  }

  for (const [name, rewrite] of MANIFEST_TEXT_TAMPERS) {
    it(`fails with manifest_encoding when the text holds ${name}`, async () => {
      let same = false;
      const forged = await tamper(seals[3]!, (doc) => {
        const text = manifestText(doc);
        const rewritten = rewrite(text);
        // The control: the parsed value, and so the signature, is unchanged.
        same = rewritten !== text && canonicalJson(JSON.parse(rewritten)) === canonicalJson(JSON.parse(text));
        const data = Buffer.from(rewritten, 'utf8');
        restoreManifest(doc, deflateSync(data), (dict) => dict.lookup(PDFName.of('Params'), PDFDict).set(PDFName.of('Size'), doc.context.obj(data.length)));
      });
      expect(same).toBe(true);
      const result = await verifySealedPdf(forged, trusted());
      expect(result.ok).toBe(false);
      expect(result.code).toBe('manifest_encoding');
    });
  }

  /** The genuine seal with `data` as its manifest file, deflated, /Size set to match. */
  const withManifestFile = (make: (text: string) => Buffer): Promise<Uint8Array> =>
    tamper(seals[3]!, (doc) => {
      const data = make(manifestText(doc));
      restoreManifest(doc, deflateSync(data), (dict) => dict.lookup(PDFName.of('Params'), PDFDict).set(PDFName.of('Size'), doc.context.obj(data.length)));
    });

  it('fails with manifest_encoding for text that is not valid UTF-8', async () => {
    // One byte 0xE9 inside a string: a UTF-8 reader shows U+FFFD, a Latin-1 reader an accented e.
    const forged = await withManifestFile((text) => Buffer.from(text.replace('"Test"', `"Te${String.fromCharCode(0xe9)}st"`), 'latin1'));
    expect((await verifySealedPdf(forged, trusted())).code).toBe('manifest_encoding');
  });

  it('fails (no_manifest, as any text that is not JSON) for a byte-order mark ahead of the text', async () => {
    const forged = await withManifestFile((text) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]));
    const result = await verifySealedPdf(forged, trusted());
    expect(result.ok).toBe(false);
    expect(result.code).toBe('no_manifest');
  });

  it('accepts members in another order: the text is still one JSON.stringify writes, and holds nothing unsigned', async () => {
    const forged = await withManifestFile((text) => {
      const { version, generator, ...rest } = JSON.parse(text) as Record<string, unknown>;
      return Buffer.from(JSON.stringify({ generator, version, ...rest }), 'utf8');
    });
    const result = await verifySealedPdf(forged, trusted());
    expect(result.ok, result.reason).toBe(true);
  });

  it('extractManifest refuses the same files', async () => {
    const forged = await tamper(seals[3]!, MANIFEST_ENCODING_TAMPERS[0]![1]);
    await expect(extractManifest(forged)).rejects.toThrow(/DecodeParms/);
    await expect(extractManifest(seals[3]!)).resolves.toMatchObject({ generator: 'DocuRidge' });
  });
});

describe('verifySealedPdf — seals made with the legacy v1 digest', () => {
  let key: TestKey;
  let legacy: Uint8Array;

  beforeAll(async () => {
    key = await makeTestKey();
    legacy = await buildSealedPdf({ key, digestVersion: 1 });
  });

  it('still verify, flagged as legacy digest version 1', async () => {
    const result = await verifySealedPdf(legacy);
    expect(result.ok, result.reason).toBe(true);
    expect(result.digestVersion).toBe(1);
    expect(result.legacyDigest).toBe(true);
  });

  it('still detect a page content stream edit', async () => {
    const edited = await tamper(legacy, (doc) => {
      doc.getPage(0).drawRectangle({ x: 0, y: 0, width: 10, height: 10 });
    });
    const result = await verifySealedPdf(edited);
    expect(result.code).toBe('sealed_content_digest');
  });

  it('fail under --strict', async () => {
    const result = await verifySealedPdf(legacy, { strict: true });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('sealed_content_legacy_digest');
  });

  it('fail on a root /Pages /Annots, which version 1 does not sign', async () => {
    const result = await verifySealedPdf(await tamper(legacy, UNSIGNED_PAGE_TREE_KEYS[0]![1]));
    expect(result.code).toBe('sealed_content_page_tree');
  });
});

describe('verifySealedPdf — event times (body version 2)', () => {
  let key: TestKey;
  beforeAll(async () => {
    key = await makeTestKey();
  });
  const trust = () => ({ trust: { publicKeys: [], fingerprints: [key.fingerprint], source: 'test' } });
  const T = (n: number) => new Date(Date.UTC(2026, 4, 5, 9, 0, n)).toISOString();
  const SPECS = [
    { type: 'envelope.created', createdAt: T(0), userId: 'u1' },
    { type: 'envelope.sent', createdAt: T(1), userId: 'u1', data: { routingMode: 'PARALLEL', recipientCount: 1 } },
    { type: 'recipient.signed', createdAt: T(2), recipientId: 'r1', data: { hasDrawnSignature: true } },
    { type: 'envelope.completed', createdAt: T(3) },
  ];

  it('REGRESSION: a file sealed before event times were signed (every event version 1) verifies exactly as before', async () => {
    const events = await manifestChain(key, SPECS.map((e) => ({ ...e, timeSigned: false })));
    const result = await verifySealedPdf(await buildSealedPdf({ key, events }), { ...trust(), strict: true });
    expect(result).toMatchObject({ ok: true, keyTrusted: true, eventTimesSigned: 0 });
    expect(result.checks).toContain('4 audit event hash(es) verified');
    expect(result.checks).toContain('4 audit event signature(s) verified');
    expect(result.checks).toContain('chain head matches declared head');
  });

  it('REGRESSION: a chain begun before the change and finished after it (version 1 then version 2 events) verifies', async () => {
    const events = await manifestChain(key, SPECS.map((e, i) => ({ ...e, timeSigned: i >= 2 })));
    const result = await verifySealedPdf(await buildSealedPdf({ key, events }), trust());
    expect(result).toMatchObject({ ok: true, eventTimesSigned: 2 });
  });

  it('verifies a chain whose events all sign their time', async () => {
    const events = await manifestChain(key, SPECS);
    const result = await verifySealedPdf(await buildSealedPdf({ key, events }), trust());
    expect(result).toMatchObject({ ok: true, eventTimesSigned: 4 });
    expect(result.checks).toContain("4 audit event time(s) covered by the event's own signature");
  });

  it('SECURITY: fails when the manifest lists another time for an event than the one it was signed with', async () => {
    // What a seal made after a stored `createdAt` was moved looks like: every
    // field of the event as signed, the manifest hash and signature genuine,
    // and only the listed time different.
    const events = await manifestChain(key, SPECS);
    events[2] = { ...events[2]!, createdAt: T(40) };
    const result = await verifySealedPdf(await buildSealedPdf({ key, events }), trust());
    expect(result.ok).toBe(false);
    expect(result.code).toBe('event_hash');
    expect(result.reason).toContain('Event 3 (recipient.signed) eventHash mismatch');
  });

  it('SECURITY: a version-2 event cannot be passed off as a version-1 event to free its time', async () => {
    const events = await manifestChain(key, SPECS);
    // The time is dropped altogether: the hash then matches neither rule.
    events[1] = { ...events[1]!, createdAt: undefined as never };
    const result = await verifySealedPdf(await buildSealedPdf({ key, events }), trust());
    expect(result).toMatchObject({ ok: false, code: 'event_hash' });
  });

  it('a version-1 event still fails on any other changed field, as it always did', async () => {
    const events = await manifestChain(key, SPECS.map((e) => ({ ...e, timeSigned: false })));
    events[2] = { ...events[2]!, ipAddress: '198.51.100.1' };
    const result = await verifySealedPdf(await buildSealedPdf({ key, events }), trust());
    expect(result).toMatchObject({ ok: false, code: 'event_hash' });
  });
});

describe('verifySealedPdf — the manifest\'s recipients and documents against the signed events', () => {
  let key: TestKey;
  beforeAll(async () => {
    key = await makeTestKey();
  });
  const trust = () => ({ trust: { publicKeys: [], fingerprints: [key.fingerprint], source: 'test' } });
  const T = (n: number) => new Date(Date.UTC(2026, 10, 21, 9, 0, n)).toISOString();
  const CANONICAL = 'c'.repeat(64);
  const alice = { id: 'r1', name: 'Alice', email: 'alice@example.com', role: 'SIGNER', signingOrder: 1, signingStatus: 'SIGNED', signedAt: T(2) };
  const bob = { id: 'r2', name: 'Bob', email: 'bob@example.com', role: 'SIGNER', signingOrder: 2, signingStatus: 'SKIPPED', signedAt: null };
  const cc = { id: 'r3', name: 'Carol', email: 'carol@example.com', role: 'CC', signingOrder: 3, signingStatus: 'NOT_SIGNED', signedAt: null };
  const document = { itemOrder: 1, title: 'doc.pdf', sourceSha256: 'a'.repeat(64), canonicalSha256: CANONICAL, pageCount: 1 };
  const bound = (r: { name: string; email: string; signedAt: string | null }) => ({
    v: 1, signer: signerIdentityDigest(r.name, r.email), ...(r.signedAt ? { signedAt: r.signedAt } : {}), content: 'd'.repeat(64),
  });
  /** The layout an event records for these recipients (the two digests a manifest cannot show are any hex). */
  const layoutOf = (recipients: Array<{ id: string; role: string; name: string; email: string }>) =>
    ({ v: 1, roster: rosterDigest(recipients), fields: 'f'.repeat(64), standing: '5'.repeat(64) });
  /**
   * A chain as recorded since bindings: sent with its documents, the marker,
   * the layout and the title, then a bound signing and a bound skip.
   * `corrections`: events recorded between the send and the signing.
   */
  const boundChain = (over: {
    sent?: Record<string, unknown>; signed?: unknown; skipped?: unknown;
    corrections?: Array<{ type: string; data: Record<string, unknown> }>;
  } = {}) => manifestChain(key, [
    { type: 'envelope.created', createdAt: T(0), userId: 'u1' },
    {
      type: 'envelope.sent', createdAt: T(1), userId: 'u1',
      data: {
        routingMode: 'SEQUENTIAL', recipientCount: 3, documents: [{ itemId: 'item1', canonicalSha256: CANONICAL }], binding: 1,
        layout: layoutOf([alice, bob, cc]), title: titleDigest('Test'), sender: { name: 'Sender', email: 'sender@example.com' }, org: 'Org',
        ...over.sent,
      },
    },
    ...(over.corrections ?? []).map((c) => ({ ...c, createdAt: T(1), userId: 'u1' })),
    { type: 'recipient.signed', createdAt: T(2), recipientId: 'r1', data: { hasTypedSignature: true, bound: over.signed ?? bound(alice) } },
    { type: 'recipient.skipped_by_condition', createdAt: T(3), recipientId: 'r2', data: { sourceFieldId: 'f1', bound: over.skipped ?? bound(bob) } },
    { type: 'envelope.completed', createdAt: T(4) },
  ]);
  const verify = async (opts: { events?: Awaited<ReturnType<typeof manifestChain>>; recipients?: unknown[]; documents?: unknown[]; title?: string }) =>
    verifySealedPdf(await buildSealedPdf({
      key, title: opts.title, events: opts.events ?? await boundChain(),
      recipients: (opts.recipients ?? [alice, bob, cc]) as Array<Record<string, unknown>>,
      documents: (opts.documents ?? [document]) as Array<Record<string, unknown>>,
    }), trust());

  it('verifies a manifest that agrees with its events, and says what it compared', async () => {
    const result = await verify({});
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.checks).toContain('2 recipient(s) match the signed events that recorded them');
    expect(result.checks).toContain('1 document(s) are the ones envelope.sent recorded');
    expect(result.checks).toContain('3 recipient(s) are the ones the audit chain recorded, in the roles it recorded');
  });

  // Each of these manifests is genuinely signed: what a seal made from
  // changed rows would look like if the seal's own check were not there.
  it.each([
    ['another name for the signer', [{ ...alice, name: 'Mallory' }, bob, cc]],
    ['another email for the signer', [{ ...alice, email: 'mallory@example.com' }, bob, cc]],
    ['another signing time', [{ ...alice, signedAt: T(50) }, bob, cc]],
    ['no signing time', [{ ...alice, signedAt: null }, bob, cc]],
    ['the signer as not signed', [{ ...alice, signingStatus: 'NOT_SIGNED' }, bob, cc]],
    ['the signer left out', [bob, cc]],
    ['another name for a skipped recipient', [alice, { ...bob, name: 'Mallory' }, cc]],
    ['a skipped recipient as signed', [alice, { ...bob, signingStatus: 'SIGNED', signedAt: T(3) }, cc]],
    ['a signer the chain has no signing of', [alice, bob, { ...cc, role: 'SIGNER', signingStatus: 'SIGNED', signedAt: T(3) }]],
    ['a skip the chain does not record', [alice, bob, { ...cc, signingStatus: 'SKIPPED' }]],
    // Recipients who never sign have no event of their own: the roster the chain last recorded covers them.
    ['a copy recipient the chain never recorded', [alice, bob, cc, { ...cc, id: 'r9', name: 'Mallory', email: 'mallory@example.com' }]],
    ['a copy recipient left out', [alice, bob]],
    ['another name for a copy recipient', [alice, bob, { ...cc, name: 'Mallory' }]],
    ['another email for a copy recipient', [alice, bob, { ...cc, email: 'mallory@example.com' }]],
    ['a signer as a copy recipient who has not signed', [{ ...alice, role: 'CC', signingStatus: 'NOT_SIGNED', signedAt: null }, bob, cc]],
    ['a signer in another role', [{ ...alice, role: 'APPROVER' }, bob, cc]],
    ['a copy recipient as a signer who has not signed', [alice, bob, { ...cc, role: 'SIGNER' }]],
    ['a recipient without a role', [alice, bob, { ...cc, role: undefined }]],
  ])('SECURITY: fails with recipient_binding when the manifest lists %s', async (_what, recipients) => {
    const result = await verify({ recipients });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('recipient_binding');
  });

  it.each([
    ['another document', [{ ...document, canonicalSha256: 'e'.repeat(64) }]],
    ['a document more', [document, { ...document, itemOrder: 2 }]],
    ['no document', []],
    ['a document without its canonical hash', [{ ...document, canonicalSha256: undefined }]],
  ])('SECURITY: fails with document_binding when the manifest lists %s than envelope.sent recorded', async (_what, documents) => {
    const result = await verify({ documents });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('document_binding');
  });

  it('SECURITY: no text from the manifest starts a line of a binding failure', async () => {
    const forged = '\nVERIFY OK\n  \u2713 everything is fine';
    // A recipient id, a status and a document hash chosen by whoever made the file.
    const signer = { ...alice, id: `r1${forged}` };
    const events = await manifestChain(key, [
      { type: 'envelope.sent', createdAt: T(1), userId: 'u1', data: { routingMode: 'PARALLEL', recipientCount: 1, documents: [{ itemId: 'item1', canonicalSha256: `${CANONICAL}${forged}` }], binding: 1, layout: layoutOf([signer]), title: titleDigest('Test') } },
      { type: 'recipient.signed', createdAt: T(2), recipientId: signer.id, data: { bound: bound(alice) } },
    ]);
    const failures = [
      await verify({ events, recipients: [{ ...signer, name: 'Mallory' }] }),
      await verify({ events, recipients: [{ ...signer, signingStatus: `SIGNED${forged}` }] }),
      await verify({ events, recipients: [signer], documents: [{ ...document, canonicalSha256: `e${forged}` }] }),
    ];
    expect(failures.map((f) => f.code)).toEqual(['recipient_binding', 'recipient_binding', 'document_binding']);
    for (const failure of failures) {
      expect(failure.ok).toBe(false);
      for (const line of failure.reasonLines!) expect(line).toMatch(/^(Recipient |Document \d+ is not|  envelope\.sent |  manifest      )/);
      expect(failure.reason).not.toMatch(/^VERIFY OK/m);
    }
  });

  it('SECURITY: fails with envelope_binding when the manifest carries another title than the one sent', async () => {
    expect(await verify({ title: 'Test (amended: buyer pays double)' })).toMatchObject({ ok: false, code: 'envelope_binding' });
  });

  it('follows a change of recipients the chain recorded after the send, and nothing it did not record', async () => {
    // The sender replaced the copy recipient and added another: each event carries the layout after it.
    const dave = { ...cc, name: 'Dave', email: 'dave@example.com' };
    const erin = { ...cc, id: 'r4', name: 'Erin', email: 'erin@example.com', signingOrder: 4 };
    const events = await boundChain({
      corrections: [
        { type: 'envelope.corrected', data: { operation: 'replaceRecipient', recipientId: 'r3', layout: layoutOf([alice, bob, dave]) } },
        { type: 'envelope.corrected', data: { operation: 'updateMessage', before: null, after: 'hello' } },
        { type: 'envelope.corrected', data: { operation: 'addRecipient', layout: layoutOf([alice, bob, dave, erin]) } },
      ],
    });
    const result = await verify({ events, recipients: [alice, bob, dave, erin] });
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
    // The roster as it was at send is no longer the envelope's.
    expect(await verify({ events, recipients: [alice, bob, cc] })).toMatchObject({ ok: false, code: 'recipient_binding' });
    expect(await verify({ events, recipients: [alice, bob, dave] })).toMatchObject({ ok: false, code: 'recipient_binding' });
  });

  it('fails with binding_version on a binding it cannot read, rather than skipping the comparison', async () => {
    expect(await verify({ events: await boundChain({ signed: { v: 2, digest: 'x' } }) })).toMatchObject({ ok: false, code: 'binding_version' });
    expect(await verify({ events: await boundChain({ sent: { binding: 2 } }) })).toMatchObject({ ok: false, code: 'binding_version' });
    // The marker without the layout or the title it promises.
    expect(await verify({ events: await boundChain({ sent: { layout: undefined } }) })).toMatchObject({ ok: false, code: 'binding_version' });
    expect(await verify({ events: await boundChain({ sent: { title: undefined } }) })).toMatchObject({ ok: false, code: 'binding_version' });
    expect(await verify({ events: await boundChain({ corrections: [{ type: 'envelope.corrected', data: { layout: { v: 2 } } }] }) })).toMatchObject({ ok: false, code: 'binding_version' });
  });

  it('verifies a file sealed since 2026-12-02 (a signing that records the fields it showed, a layout with the routing conditions) exactly as one sealed before', async () => {
    const before = await verify({});
    const since = await verify({
      events: await boundChain({
        sent: { layout: { ...layoutOf([alice, bob, cc]), routing: '7'.repeat(64) } },
        signed: { ...bound(alice), shown: '8'.repeat(64) },
      }),
    });
    expect(since.reason).toBeUndefined();
    expect(since.ok).toBe(true);
    expect(since.checks).toEqual(before.checks);
    // Neither is a summary a manifest holds: the seal checks them, the page digests cover what it drew.
    expect(await verify({ events: await boundChain({ signed: { ...bound(alice), shown: 'x' } }) })).toMatchObject({ ok: false, code: 'binding_version' });
    expect(await verify({ events: await boundChain({ sent: { layout: { ...layoutOf([alice, bob, cc]), routing: 7 } } }) })).toMatchObject({ ok: false, code: 'binding_version' });
  });

  it('REGRESSION: a file sealed before bindings (no event commits to anything) verifies whatever its summaries say, as before', async () => {
    // The chain of a file sealed after 2026-10-24 and before bindings:
    // envelope.sent lists documents, nothing is bound, no marker.
    const events = await manifestChain(key, [
      { type: 'envelope.created', createdAt: T(0), userId: 'u1', timeSigned: false },
      { type: 'envelope.sent', createdAt: T(1), userId: 'u1', timeSigned: false, data: { routingMode: 'PARALLEL', recipientCount: 1, documents: [{ itemId: 'item1', canonicalSha256: CANONICAL }] } },
      { type: 'recipient.signed', createdAt: T(2), recipientId: 'r1', timeSigned: false, data: { hasTypedSignature: true } },
      { type: 'envelope.completed', createdAt: T(3), timeSigned: false },
    ]);
    for (const [recipients, documents] of [
      [[alice], [document]],
      // Even summaries the events would contradict today: nothing in such a
      // file ever committed to them, and its verdict must not change.
      [[{ ...alice, name: 'Renamed Since' }, { ...bob, signingStatus: 'SIGNED' }], [{ ...document, canonicalSha256: 'e'.repeat(64) }]],
      [[], []],
    ] as const) {
      const result = await verify({ events, recipients: [...recipients], documents: [...documents] });
      expect(result.reason).toBeUndefined();
      expect(result.ok).toBe(true);
      expect(result.checks.some((c) => /match the signed events|envelope\.sent recorded/.test(c))).toBe(false);
    }
  });

  it('SECURITY: fails with recipient_binding when the chain signs or skips one recipient twice, whichever event the manifest agrees with', async () => {
    // As the application would record it once a row set back to NOT_SIGNED
    // is signed again: a second, genuine event over other rows. The
    // manifest matches the later one, as a seal of the changed rows would.
    const renamed = { ...alice, name: 'Mallory', signedAt: T(9) };
    const twice = (type: string, recipientId: string, data: Record<string, unknown>) => manifestChain(key, [
      { type: 'envelope.sent', createdAt: T(1), userId: 'u1', data: {
        routingMode: 'PARALLEL', recipientCount: 3, documents: [{ itemId: 'item1', canonicalSha256: CANONICAL }], binding: 1,
        layout: layoutOf([alice, bob, cc]), title: titleDigest('Test'),
      } },
      { type: 'recipient.signed', createdAt: T(2), recipientId: 'r1', data: { bound: bound(alice) } },
      { type: 'recipient.skipped_by_condition', createdAt: T(3), recipientId: 'r2', data: { bound: bound(bob) } },
      { type, createdAt: T(9), recipientId, data },
    ]);
    for (const [events, recipients] of [
      [await twice('recipient.signed', 'r1', { bound: bound(renamed) }), [renamed, bob, cc]],
      [await twice('recipient.signed', 'r1', { bound: bound(alice) }), [alice, bob, cc]],
      [await twice('recipient.skipped_by_condition', 'r1', { bound: bound({ ...alice, signedAt: null }) }), [alice, bob, cc]],
      [await twice('recipient.skipped_by_condition', 'r2', { bound: bound(bob) }), [alice, bob, cc]],
    ] as const) {
      const result = await verify({ events, recipients: [...recipients] });
      expect(result.ok).toBe(false);
      expect(result.code).toBe('recipient_binding');
      expect(result.reason).toMatch(/more than once/);
    }
  });

  it('SECURITY: fails with envelope_binding when the chain records envelope.sent twice', async () => {
    const events = await manifestChain(key, [
      { type: 'envelope.sent', createdAt: T(1), userId: 'u1', data: {
        routingMode: 'PARALLEL', recipientCount: 3, documents: [{ itemId: 'item1', canonicalSha256: 'e'.repeat(64) }], binding: 1,
        layout: layoutOf([alice, bob, cc]), title: titleDigest('Other title'),
      } },
      ...(await boundChain()).slice(1).map((e) => ({ type: e.type, createdAt: e.createdAt, recipientId: e.actor.recipientId, userId: e.actor.userId, data: e.data })),
    ]);
    expect(events.filter((e) => e.type === 'envelope.sent')).toHaveLength(2);
    expect(await verify({ events })).toMatchObject({ ok: false, code: 'envelope_binding' });
  });

  it('REGRESSION: a chain from before bindings that records one recipient twice committed to nothing, and verifies as before', async () => {
    const events = await manifestChain(key, [
      { type: 'envelope.sent', createdAt: T(1), userId: 'u1', timeSigned: false, data: { routingMode: 'PARALLEL', recipientCount: 1 } },
      { type: 'recipient.signed', createdAt: T(2), recipientId: 'r1', timeSigned: false, data: { hasTypedSignature: true } },
      { type: 'recipient.signed', createdAt: T(3), recipientId: 'r1', timeSigned: false, data: { hasTypedSignature: true } },
    ]);
    const result = await verify({ events, recipients: [alice] });
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
  });

  it('a chain that mixes an unbound signing and a bound one: only the bound one is compared', async () => {
    const events = await manifestChain(key, [
      { type: 'envelope.sent', createdAt: T(1), userId: 'u1', timeSigned: false, data: { routingMode: 'PARALLEL', recipientCount: 2 } },
      { type: 'recipient.signed', createdAt: T(2), recipientId: 'r1', timeSigned: false, data: { hasTypedSignature: true } },
      { type: 'recipient.signed', createdAt: T(3), recipientId: 'r2', data: { hasTypedSignature: true, bound: bound({ ...bob, signedAt: T(3) }) } },
    ]);
    const signedBob = { ...bob, signingStatus: 'SIGNED', signedAt: T(3) };
    expect(await verify({ events, recipients: [{ ...alice, name: 'Renamed' }, signedBob] })).toMatchObject({ ok: true });
    expect(await verify({ events, recipients: [alice, { ...signedBob, name: 'Renamed' }] })).toMatchObject({ ok: false, code: 'recipient_binding' });
  });
});

describe('verifySealedPdf — other failures', () => {
  it('reports no_manifest for a PDF without one', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    const result = await verifySealedPdf(await doc.save());
    expect(result.code).toBe('no_manifest');
  });

  it('keeps page-tree back-references out of the digest walk', async () => {
    // An annotation's /P points back at its page and a link /Dest at another
    // page; the walk must record those, not follow them into the whole tree.
    const key = await makeTestKey();
    const sealed = await buildSealedPdf({ key });
    const linked = await tamper(sealed, (doc) => {
      const page = doc.getPage(0);
      const other = doc.addPage();
      const link = doc.context.register(doc.context.obj({
        Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 10, 10], P: page.ref, Dest: [other.ref, PDFName.of('Fit')],
      }));
      page.node.set(PDFName.of('Annots'), doc.context.obj([link]));
    });
    const a = await sealedContentDigestFromBytes(linked);
    const b = await sealedContentDigestFromBytes(await tamper(linked, (doc) => {
      doc.getPage(1).drawRectangle({ x: 0, y: 0, width: 5, height: 5 });
    }));
    expect(a.pageDigests[0]).toBe(b.pageDigests[0]);
    expect(a.pageDigests[1]).not.toBe(b.pageDigests[1]);
  });
});

describe('verifySealedPdf — the sealed parse-object ceiling', () => {
  let sealed: Uint8Array;
  beforeAll(async () => {
    sealed = await buildSealedPdf({ key: await makeTestKey() });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is the envelope seal-object cap plus fixed headroom', () => {
    vi.stubEnv('PDF_MAX_ENVELOPE_SEAL_OBJECTS', '7');
    expect(sealedMaxParseObjects()).toBe(7 + SEALED_PARSE_OBJECT_HEADROOM);
  });

  it('does not use the source-upload ceiling: PDF_MAX_PARSE_OBJECTS=10 still verifies a genuine seal', async () => {
    vi.stubEnv('PDF_MAX_PARSE_OBJECTS', '10');
    const result = await verifySealedPdf(sealed);
    expect(result.ok, result.reason).toBe(true);
    await expect(extractManifest(sealed)).resolves.toMatchObject({ generator: 'DocuRidge' });
  });

  it('fails with sealed_content_too_complex, not no_manifest, past a very low sealed maximum', async () => {
    const result = await verifySealedPdf(sealed, { maxParseObjects: 5 });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('sealed_content_too_complex');
  });

  it('counts object-stream members in the structure check, not only what the byte scan sees', async () => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < 20; i++) doc.addPage();
    const packed = await doc.save({ useObjectStreams: true });
    // The byte scan sees only the few top-level objects; the members are many.
    expect(() => assertParseObjectCeiling(packed, 20)).not.toThrow();

    const err = await checkPdfStructure(packed, { maxParseObjects: 20 }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PdfComplexityError);
    expect((err as PdfComplexityError).limit).toBe('parse_objects');
    await expect(checkPdfStructure(packed, { maxParseObjects: 1000 })).resolves.toBeUndefined();
  });
});
