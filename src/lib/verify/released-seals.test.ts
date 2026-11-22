import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { extractManifest, verifySealedPdf } from './sealed-pdf';

/**
 * Sealed files frozen as bytes, written by the code as it stood at 86cf507
 * (2026-11-21), before the verifier and the digest gained the rules of that
 * day's fixes. One per shape a released sealer wrote:
 *
 *   manifest-v1-objstm        manifest version 1, no sealedContent (seals to 2026-08-29)
 *   digest-v1-objstm          digest version 1 (from 2026-08-29)
 *   digest-v2-objstm          digest version 2 (2026-10-23)
 *   digest-v3-objstm          digest version 3, still saved with object streams
 *   digest-v3-classic         digest version 3 from `renderSealedEnvelope`: two
 *                             documents, a stamped signature, the audit page, a
 *                             classic cross-reference table (since 2026-10-24)
 *   digest-v3-classic-dangling  the same, of an upload whose /XObject names an
 *                             object the file does not define: the reference
 *                             was copied into the seal as it was
 *
 * The first four come from the test fixture builder, which seals as those
 * sealers did (pdf-lib `save()` with object streams, `attach()` of
 * `JSON.stringify` of the signed manifest). Every one of them must keep
 * verifying, with the result it had then, whatever the verifier learns to
 * refuse: a relying party holds files like these and nothing else.
 */
const DIR = join(__dirname, '__fixtures__', 'released');
const fingerprint = readFileSync(join(DIR, 'fingerprint.txt'), 'utf8').trim();
const trust = { publicKeys: [], fingerprints: [fingerprint], source: '--fingerprint' };
const read = (name: string): Uint8Array => new Uint8Array(readFileSync(join(DIR, `${name}.pdf`)));

const RELEASED: [string, { digestVersion?: number; legacyManifest: boolean; legacyDigest: boolean }][] = [
  ['manifest-v1-objstm', { digestVersion: undefined, legacyManifest: true, legacyDigest: false }],
  ['digest-v1-objstm', { digestVersion: 1, legacyManifest: false, legacyDigest: true }],
  ['digest-v2-objstm', { digestVersion: 2, legacyManifest: false, legacyDigest: true }],
  // Version 3 became an older digest on 2026-11-21 (version 4 also signs direct-or-by-reference): still verified, now labelled so.
  ['digest-v3-objstm', { digestVersion: 3, legacyManifest: false, legacyDigest: true }],
  ['digest-v3-classic', { digestVersion: 3, legacyManifest: false, legacyDigest: true }],
  ['digest-v3-classic-dangling', { digestVersion: 3, legacyManifest: false, legacyDigest: true }],
];

describe('seals made before 2026-11-21 still verify', () => {
  it.each(RELEASED)('%s verifies against the pinned key, as it did when it was sealed', async (name, expected) => {
    const result = await verifySealedPdf(read(name), { trust });
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.keyTrusted).toBe(true);
    expect(result.digestVersion).toBe(expected.digestVersion);
    expect(result.legacyManifest).toBe(expected.legacyManifest);
    expect(result.legacyDigest).toBe(expected.legacyDigest);
    // Their events were hashed without a time and commit to no recipient or
    // document: each is checked by the rule it was signed under, and nothing
    // in the manifest's summaries is compared with them.
    expect(result.eventTimesSigned).toBe(0);
    expect(result.checks.some((c) => /match the signed events|envelope\.sent recorded/.test(c))).toBe(false);
  });

  it.each(RELEASED)('%s still verifies after a pdf-lib load and save', async (name) => {
    const doc = await PDFDocument.load(read(name), { updateMetadata: false });
    for (const useObjectStreams of [false, true]) {
      const result = await verifySealedPdf(await doc.save({ useObjectStreams }), { trust });
      expect(result.reason).toBeUndefined();
      expect(result.ok).toBe(true);
    }
  });

  it.each(RELEASED)('%s: its manifest is still read', async (name) => {
    const manifest = await extractManifest(read(name));
    expect(manifest.generator).toBe('DocuRidge');
    expect(manifest.signedBy.fingerprint).toBe(fingerprint);
  });

  it('the copied dangling reference is in the frozen file (the case is the one it claims)', () => {
    expect(Buffer.from(read('digest-v3-classic-dangling')).toString('latin1')).toMatch(/\/Missing 11 0 R/);
    expect(Buffer.from(read('digest-v3-classic-dangling')).toString('latin1')).not.toMatch(/\n11 0 obj/);
  });
});
