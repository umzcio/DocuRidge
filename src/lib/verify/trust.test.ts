import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PDFDocument, rgb } from 'pdf-lib';
import { normalizeFingerprint, parsePublicKeyFile, verifySealedPdf } from './sealed-pdf';
import { buildSealedPdf, makeTestKey, type TestKey } from './__fixtures__/sealed-pdf';
import { canonicalJson, hexToBytes, sha256Hex } from '../audit/canonical';
import * as ed from '@noble/ed25519';
import { appendIncrementalUpdate, forgedContentStream, objectBodies, pageContentRef, serialize, writeClassic } from './__fixtures__/pdf-surgery';
import { publicKeyFromPem } from '../audit/canonical';

/**
 * A forger re-signs a sealed PDF with a fresh Ed25519 key and embeds that
 * key in the manifest. Only a key obtained independently of the PDF can tell
 * the two apart.
 */
describe('verifySealedPdf — trust anchor', () => {
  let orgKey: TestKey;
  let forgerKey: TestKey;
  let genuine: Uint8Array;
  let forged: Uint8Array;

  beforeAll(async () => {
    orgKey = await makeTestKey();
    forgerKey = await makeTestKey();
    genuine = await buildSealedPdf({ key: orgKey });
    forged = await buildSealedPdf({ key: forgerKey });
  });

  it('accepts a genuine seal against the pinned org fingerprint', async () => {
    const result = await verifySealedPdf(genuine, {
      trust: { publicKeys: [], fingerprints: [orgKey.fingerprint], source: '--fingerprint' },
    });
    expect(result.ok, result.reason).toBe(true);
    expect(result.keyTrusted).toBe(true);
    expect(result.keySource).toBe('--fingerprint');
  });

  it('accepts a genuine seal against the pinned org public key', async () => {
    const result = await verifySealedPdf(genuine, {
      trust: { publicKeys: [publicKeyFromPem(orgKey.publicKeyPem)], fingerprints: [], source: '--key org.pem' },
    });
    expect(result.ok, result.reason).toBe(true);
    expect(result.keyTrusted).toBe(true);
  });

  it('rejects a PDF re-signed with a fresh key, with a distinct code', async () => {
    const result = await verifySealedPdf(forged, {
      trust: { publicKeys: [], fingerprints: [orgKey.fingerprint], source: '--fingerprint' },
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('untrusted_key');
    expect(result.reason).toContain(forgerKey.fingerprint);
  });

  it('without a trust anchor, passes the checks but never marks the key trusted', async () => {
    const result = await verifySealedPdf(forged);
    expect(result.ok).toBe(true);
    expect(result.keyTrusted).toBe(false);
    expect(result.keySource).toBe('embedded in the document (untrusted)');
    expect(result.embeddedFingerprint).toBe(forgerKey.fingerprint);
  });

  it('rejects a manifest whose declared fingerprint does not match its embedded key', async () => {
    const mislabeled = await buildSealedPdf({ key: { ...forgerKey, fingerprint: orgKey.fingerprint } });
    const result = await verifySealedPdf(mislabeled);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('fingerprint_mismatch');
  });
});

describe('trust anchor parsing', () => {
  it('normalizes fingerprints written with colons, spaces or upper case', () => {
    const fp = 'ab'.repeat(32);
    expect(normalizeFingerprint(fp.toUpperCase().match(/../g)!.join(':'))).toBe(fp);
    expect(normalizeFingerprint(` ${fp} `)).toBe(fp);
  });

  it('rejects a malformed fingerprint', () => {
    expect(() => normalizeFingerprint('abc')).toThrow(/fingerprint/i);
  });

  it('reads every PEM block in a key file (current and rotated keys)', async () => {
    const a = await makeTestKey();
    const b = await makeTestKey();
    const keys = parsePublicKeyFile(`${a.publicKeyPem}\n${b.publicKeyPem}`);
    expect(keys.ed25519).toHaveLength(2);
    expect(keys.mlDsa65).toHaveLength(0);
    expect(Buffer.from(keys.ed25519[1]!)).toEqual(Buffer.from(publicKeyFromPem(b.publicKeyPem)));
  });

  it('rejects a key file with no PEM block', () => {
    expect(() => parsePublicKeyFile('not a key')).toThrow(/no .*public key/i);
  });
});

describe('npm run verify (CLI) exit codes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'docuridge-verify-cli-'));
  const tsx = resolve(__dirname, '../../../node_modules/.bin/tsx');
  const script = resolve(__dirname, '../../../scripts/verify.ts');
  let orgKey: TestKey;
  const run = (args: string[], env: Record<string, string> = {}) => {
    try {
      const stdout = execFileSync(tsx, [script, ...args], {
        encoding: 'utf8',
        stdio: 'pipe',
        env: { ...process.env, DOCURIDGE_VERIFY_KEY_FILE: '', DOCURIDGE_VERIFY_FINGERPRINT: '', ...env },
      });
      return { code: 0, out: stdout };
    } catch (err) {
      const e = err as { status: number; stdout: string; stderr: string };
      return { code: e.status, out: `${e.stdout}${e.stderr}` };
    }
  };

  beforeAll(async () => {
    orgKey = await makeTestKey();
    writeFileSync(join(dir, 'genuine.pdf'), await buildSealedPdf({ key: orgKey }));
    writeFileSync(join(dir, 'forged.pdf'), await buildSealedPdf({ key: await makeTestKey() }));
    writeFileSync(join(dir, 'org.pem'), orgKey.publicKeyPem);
    const legacy = await buildSealedPdf({ key: orgKey, legacyManifest: true });
    writeFileSync(join(dir, 'legacy.pdf'), legacy);
    writeFileSync(join(dir, 'digest-v2.pdf'), await buildSealedPdf({ key: orgKey, digestVersion: 2 }));
    writeFileSync(join(dir, 'with-documents.pdf'), await buildSealedPdf({
      key: orgKey,
      documents: [
        { itemOrder: 1, title: 'Contract.pdf', sourceSha256: 'a'.repeat(64), canonicalSha256: 'c'.repeat(64), pageCount: 1 },
        { itemOrder: 2, title: 'Older.pdf', sourceSha256: 'b'.repeat(64), pageCount: 1 },
      ],
    }));
    const genuineBytes = await buildSealedPdf({ key: orgKey });
    const genuine = await PDFDocument.load(genuineBytes);
    const contentRef = pageContentRef(genuine);
    writeFileSync(join(dir, 'shadowed.pdf'), await appendIncrementalUpdate(genuineBytes, [
      { num: contentRef.objectNumber, body: forgedContentStream(genuine, 'VOID') },
      { num: contentRef.objectNumber, body: serialize(genuine.context.lookup(contentRef)!), listed: false },
    ]));
    const forgedBody = await PDFDocument.load(legacy);
    forgedBody.getPage(0).drawRectangle({ x: 40, y: 690, width: 250, height: 30, color: rgb(1, 1, 1) });
    writeFileSync(join(dir, 'legacy-forged-body.pdf'), await forgedBody.save());
    const plain = await PDFDocument.create();
    plain.addPage();
    writeFileSync(join(dir, 'plain.pdf'), await plain.save());

    // Forged manifests whose strings carry terminal controls: ESC sequences
    // that clear the screen and conceal what follows, a C1 CSI, DEL and a
    // bidi override. Neither passes a check, so each is printed beside a
    // failure.
    const signedBy = { keyId: 'k', fingerprint: orgKey.fingerprint, algorithm: `ed25519${CONTROLS}`, publicKeyPem: orgKey.publicKeyPem };
    const forgedManifest = {
      version: 3, generator: 'DocuRidge',
      envelope: { id: `env${CONTROLS}`, orgId: 'org', title: FAKE_PASS, sentAt: null, completedAt: null },
      documents: [{ itemOrder: 1, title: `doc${CONTROLS}`, sourceSha256: 'a'.repeat(64), canonicalSha256: `c${CONTROLS}`, pageCount: 1 }],
      recipients: [], auditChain: { head: null, length: `0${CONTROLS}`, events: [] },
    };
    writeFileSync(join(dir, 'escapes-fingerprint.pdf'), await pdfWithManifest({
      ...forgedManifest, signedBy: { ...signedBy, fingerprint: `${'\u001b'}[2J${'\u001b'}[31mFAKE-FP${CONTROLS}` },
    }));
    writeFileSync(join(dir, 'escapes-hash.pdf'), await pdfWithManifest({
      ...forgedManifest, signedBy, manifestSha256: `${'0'.repeat(8)}${CONTROLS}`, manifestSignature: '00',
    }));
    // Signed with the pinned key, so the chain is walked: its event's
    // prevHash and type are printed in the failure.
    const chained = {
      ...forgedManifest, signedBy,
      auditChain: { head: null, length: 1, events: [{ seq: 1, type: `x${CONTROLS}`, prevHash: `p${CONTROLS}` }] },
    };
    const chainedSha = await sha256Hex(canonicalJson(chained));
    const chainedSignature = Buffer.from(await ed.signAsync(hexToBytes(chainedSha), orgKey.privateKey)).toString('hex');
    writeFileSync(join(dir, 'escapes-chain.pdf'), await pdfWithManifest({ ...chained, manifestSha256: chainedSha, manifestSignature: chainedSignature }));

    // A genuine seal's objects under a trailer whose /Size is not a number but
    // text of the attacker's: line feeds, blank lines and a fake verdict.
    const { objects, trailer } = await objectBodies(genuineBytes);
    const fakeVerdict = `x\n\n\n\nVERIFY OK\n  code:   none\n`;
    writeFileSync(join(dir, 'size-string.pdf'), writeClassic(objects, trailer, { size: `(${fakeVerdict})` }));
    writeFileSync(join(dir, 'size-array.pdf'), writeClassic(objects, trailer, { size: `[ 7 (${fakeVerdict}) << /A (${fakeVerdict}) >> ]` }));

    // Manifests missing what the report prints, or holding it in the wrong shape.
    writeFileSync(join(dir, 'malformed-empty.pdf'), await pdfWithManifest({}));
    writeFileSync(join(dir, 'malformed-no-key.pdf'), await pdfWithManifest({ version: 3 }));
    writeFileSync(join(dir, 'malformed-shapes.pdf'), await pdfWithManifest({
      version: 3, signedBy, envelope: null, documents: { length: FAKE_PASS }, recipients: 7, auditChain: 'x',
    }));
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('exits 4 and says UNTRUSTED when no trusted key is supplied', () => {
    const { code, out } = run([join(dir, 'genuine.pdf')]);
    expect(code).toBe(4);
    expect(out).toMatch(/UNTRUSTED — key taken from the document/);
    expect(out).not.toMatch(/^VERIFY OK/m);
  });

  it('exits 0 with VERIFY OK against --fingerprint', () => {
    const { code, out } = run(['--fingerprint', orgKey.fingerprint, join(dir, 'genuine.pdf')]);
    expect(code, out).toBe(0);
    expect(out).toMatch(/^VERIFY OK$/m);
    expect(out).toMatch(/trusted key:\s+--fingerprint/);
  });

  it("prints each document's signed copy sha256 when the manifest records one", () => {
    const { code, out } = run(['--fingerprint', orgKey.fingerprint, join(dir, 'with-documents.pdf')]);
    expect(code, out).toBe(0);
    expect(out).toMatch(/documents:\s+2/);
    expect(out).toContain(`Contract.pdf: signed copy sha256 ${'c'.repeat(64)}`);
    expect(out).not.toMatch(/Older\.pdf/);
  });

  it('exits 0 against --key and against DOCURIDGE_VERIFY_KEY_FILE', () => {
    expect(run(['--key', join(dir, 'org.pem'), join(dir, 'genuine.pdf')]).code).toBe(0);
    expect(run([join(dir, 'genuine.pdf')], { DOCURIDGE_VERIFY_KEY_FILE: join(dir, 'org.pem') }).code).toBe(0);
  });

  it('exits 1 with untrusted_key for a PDF re-signed with a fresh key', () => {
    const { code, out } = run(['--fingerprint', orgKey.fingerprint, join(dir, 'forged.pdf')]);
    expect(code).toBe(1);
    expect(out).toMatch(/code:\s+untrusted_key/);
  });

  it('still reports no_manifest for a non-DocuRidge PDF', () => {
    const { code, out } = run(['--fingerprint', orgKey.fingerprint, join(dir, 'plain.pdf')]);
    expect(code).toBe(1);
    expect(out).toMatch(/code:\s+no_manifest/);
  });

  it('exits 5, not 0, for a legacy manifest that does not bind the document body', () => {
    const { code, out } = run(['--fingerprint', orgKey.fingerprint, join(dir, 'legacy.pdf')]);
    expect(code, out).toBe(5);
    expect(out).toMatch(/^VERIFY INCOMPLETE — LEGACY MANIFEST/m);
    expect(out).toMatch(/--allow-legacy-manifest/);
    expect(out).not.toMatch(/^VERIFY OK/m);
  });

  it('exits 5 for a legacy manifest lifted onto a forged body, even with a pinned key', () => {
    // The manifest is genuine and signed by the pinned key, but nothing in it
    // covers the page the forger replaced.
    const { code, out } = run(['--fingerprint', orgKey.fingerprint, join(dir, 'legacy-forged-body.pdf')]);
    expect(code, out).toBe(5);
    expect(out).not.toMatch(/^VERIFY OK/m);
  });

  it('exits 0 for a legacy manifest only with --allow-legacy-manifest', () => {
    const { code, out } = run(['--allow-legacy-manifest', '--fingerprint', orgKey.fingerprint, join(dir, 'legacy.pdf')]);
    expect(code, out).toBe(0);
    expect(out).toMatch(/^VERIFY OK — LEGACY MANIFEST \(v1\)/m);
    expect(out).toMatch(/document body NOT covered/);
  });

  it('still exits 4 for a legacy manifest with no trusted key, opt-in or not', () => {
    expect(run([join(dir, 'legacy.pdf')]).code).toBe(4);
    expect(run(['--allow-legacy-manifest', join(dir, 'legacy.pdf')]).code).toBe(4);
  });

  it('exits 1 with sealed_content_missing for a legacy manifest under --strict, even with the opt-in', () => {
    const { code, out } = run(['--strict', '--allow-legacy-manifest', '--fingerprint', orgKey.fingerprint, join(dir, 'legacy.pdf')]);
    expect(code).toBe(1);
    expect(out).toMatch(/code:\s+sealed_content_missing/);
  });

  it('keeps exit 0 for a current manifest when --allow-legacy-manifest is passed', () => {
    const { code, out } = run(['--allow-legacy-manifest', '--fingerprint', orgKey.fingerprint, join(dir, 'genuine.pdf')]);
    expect(code, out).toBe(0);
    expect(out).toMatch(/^VERIFY OK$/m);
  });

  it('exits 0 for a digest-v2 seal, labelled with its version', () => {
    const { code, out } = run(['--fingerprint', orgKey.fingerprint, join(dir, 'digest-v2.pdf')]);
    expect(code, out).toBe(0);
    expect(out).toMatch(/^VERIFY OK — DIGEST v2: /m);
    expect(out).toMatch(/digest version 2\)/);
  });

  it('exits 1 with sealed_content_legacy_digest for a digest-v2 seal under --strict', () => {
    const { code, out } = run(['--strict', '--fingerprint', orgKey.fingerprint, join(dir, 'digest-v2.pdf')]);
    expect(code, out).toBe(1);
    expect(out).toMatch(/code:\s+sealed_content_legacy_digest/);
  });

  it('exits 0 for a current (v4) seal under --strict', () => {
    const { code, out } = run(['--strict', '--fingerprint', orgKey.fingerprint, join(dir, 'genuine.pdf')]);
    expect(code, out).toBe(0);
    expect(out).toMatch(/^VERIFY OK$/m);
    expect(out).toMatch(/digest version 4\)/);
  });

  it('exits 0 for a digest-v3 seal (every seal before 2026-11-21), saying what that digest does not sign', () => {
    const released = resolve(__dirname, '__fixtures__/released');
    const fingerprint = readFileSync(join(released, 'fingerprint.txt'), 'utf8').trim();
    const { code, out } = run(['--fingerprint', fingerprint, join(released, 'digest-v3-classic.pdf')]);
    expect(code, out).toBe(0);
    expect(out).toMatch(/^VERIFY OK — DIGEST v3: .*directly or by reference is not signed$/m);
    expect(out).toMatch(/NOTE: sealed-content digest version 3/);
    const strict = run(['--strict', '--fingerprint', fingerprint, join(released, 'digest-v3-classic.pdf')]);
    expect(strict.code, strict.out).toBe(1);
    expect(strict.out).toMatch(/code:\s+sealed_content_legacy_digest/);
    expect(strict.out).toMatch(/directly or through a reference/);
  });

  it('exits 1 with post_seal_revision for an incremental update that shadows page content', () => {
    const { code, out } = run(['--fingerprint', orgKey.fingerprint, join(dir, 'shadowed.pdf')]);
    expect(code, out).toBe(1);
    expect(out).toMatch(/code:\s+post_seal_revision/);
    expect(out).not.toMatch(/^VERIFY OK/m);
  });

  it('exits 2 on a malformed --fingerprint', () => {
    expect(run(['--fingerprint', 'nope', join(dir, 'genuine.pdf')]).code).toBe(2);
  });

  it.each([
    ['escapes-fingerprint.pdf', 'fingerprint_mismatch'],
    ['escapes-hash.pdf', 'manifest_hash'],
    ['escapes-chain.pdf', 'chain_prev_hash'],
  ])('prints the terminal controls in a forged manifest as visible escapes (%s)', (file, failure) => {
    const { code, out } = run(['--fingerprint', orgKey.fingerprint, join(dir, file)]);
    expect(code, out).toBe(1);
    expect(out).toMatch(new RegExp(`code:\\s+${failure}`));
    expect(out).toMatch(/^VERIFY FAILED$/m);
    expect(out).not.toMatch(/^VERIFY OK/m);
    // No control character but the line ends the CLI writes itself.
    expect(out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
    expect(out).toContain('\\u001b[2J');
    expect(out).toContain('\\u009b\\u007f\\u202e');
  });

  it('keeps the line breaks the verifier wrote in a reason, each value on its own line', () => {
    const { out } = run(['--fingerprint', orgKey.fingerprint, join(dir, 'escapes-hash.pdf')]);
    expect(out).toMatch(/^ {2}reason: Manifest content hash mismatch\.\n {2}reported: 0{8}.*\n {2}recomputed: [0-9a-f]{64}\n {2}code: {3}manifest_hash$/m);
  });

  it('prints no line a trailer /Size wrote: a /Size holding line feeds and VERIFY OK stays inside one reason line', () => {
    for (const file of ['size-string.pdf', 'size-array.pdf']) {
      const { code, out } = run(['--fingerprint', orgKey.fingerprint, join(dir, file)]);
      expect(code, out).toBe(1);
      expect(out).not.toMatch(/^VERIFY OK/m);
      expect(out).not.toMatch(/^\s*VERIFY OK/m);
      expect(out.match(/^VERIFY /gm)).toEqual(['VERIFY ']);
      // VERIFY FAILED, one reason line, the code line, and nothing after.
      expect(out).toMatch(/\nVERIFY FAILED\n {2}reason: [^\n]*\n {2}code: {3}xref_malformed\n$/);
    }
  });

  it('reports a manifest missing, or misshaping, what it prints as VERIFY FAILED, not an unexpected error', () => {
    for (const [file, failure] of [['malformed-empty.pdf', 'manifest_version'], ['malformed-no-key.pdf', 'bad_public_key'], ['malformed-shapes.pdf', 'manifest_hash']]) {
      const { code, out } = run(['--fingerprint', orgKey.fingerprint, join(dir, file!)]);
      expect(code, out).toBe(1);
      expect(out).toMatch(new RegExp(`code:\\s+${failure}`));
      expect(out).not.toMatch(/unexpected error|TypeError/);
      expect(out).not.toContain('\u001b');
    }
  });
});

const CONTROLS = '\u001b[8m\u009b\u007f\u202e';
const FAKE_PASS = '\u001b[2J\u001b[HDocuRidge audit verification\n  \u2713 manifest signature verified\n\nVERIFY OK\n\u001b[8m';

/** A one-page PDF carrying `manifest` as its DocuRidge manifest, as a forger would attach it. */
async function pdfWithManifest(manifest: unknown): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  await doc.attach(new TextEncoder().encode(JSON.stringify(manifest)), 'docuridge-manifest.json', { mimeType: 'application/json' });
  return doc.save();
}
