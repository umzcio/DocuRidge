import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { labelledFingerprint, signManifestHash } from '../crypto/ml-dsa';
import { parsePublicKeyFile, verifySealedPdf, type TrustAnchors } from './sealed-pdf';
import { buildSealedPdf, makeTestKey, makeTestPqKey, manifestChain, type TestKey } from './__fixtures__/sealed-pdf';

/**
 * Version 4 manifests, signed with Ed25519 and ML-DSA-65. The forger here is
 * the one the second signature is for: they hold the org's Ed25519 PRIVATE
 * key (what a break of Ed25519 amounts to), not its ML-DSA one.
 */
const pqKey = makeTestPqKey(1);
const forgerPq = makeTestPqKey(2);
let key: TestKey;
let sealed: Uint8Array;
let older: Uint8Array;

const ed = (): TrustAnchors => ({ publicKeys: [], fingerprints: [key.fingerprint], source: '--fingerprint' });
const pq = (): TrustAnchors => ({ publicKeys: [], fingerprints: [], pqFingerprints: [pqKey.fingerprint], source: '--pq-fingerprint' });
const both = (): TrustAnchors => ({ ...ed(), pqFingerprints: [pqKey.fingerprint], source: 'both' });
type Signed = Record<string, unknown> & { signedBy: Record<string, unknown> & { pq?: Record<string, unknown> } };

beforeAll(async () => {
  key = await makeTestKey();
  const events = await manifestChain(key, [{ type: 'envelope.sent', createdAt: '2026-12-30T12:00:00.000Z' }]);
  sealed = await buildSealedPdf({ key, pqKey, events });
  older = await buildSealedPdf({ key, events });
});

describe('a version 4 seal', () => {
  it('verifies against both anchors', async () => {
    const result = await verifySealedPdf(sealed, { trust: both() });
    expect(result.reason).toBeUndefined();
    expect(result).toMatchObject({ ok: true, keyTrusted: true, pqSigned: true, pqKeyTrusted: true, embeddedPqFingerprint: pqKey.fingerprint });
  });

  it('verifies against either alone, and says when the ML-DSA key was not pinned', async () => {
    expect(await verifySealedPdf(sealed, { trust: ed() })).toMatchObject({ ok: true, keyTrusted: true, pqSigned: true, pqKeyTrusted: false });
    expect(await verifySealedPdf(sealed, { trust: pq() })).toMatchObject({ ok: true, keyTrusted: true, pqSigned: true, pqKeyTrusted: true });
    expect(await verifySealedPdf(sealed)).toMatchObject({ ok: true, keyTrusted: false, pqKeyTrusted: false });
  });

  it('verifies against a pinned ML-DSA public key', async () => {
    const { mlDsa65 } = parsePublicKeyFile(`${key.publicKeyPem}\n${pqKey.publicKeyPem}`);
    expect(await verifySealedPdf(sealed, { trust: { ...ed(), pqPublicKeys: mlDsa65 } })).toMatchObject({ ok: true, pqKeyTrusted: true });
  });
});

describe('SECURITY: a forger who can make Ed25519 signatures', () => {
  const refused = async (pdf: Uint8Array, trust: TrustAnchors, code: string) => {
    const result = await verifySealedPdf(pdf, { trust });
    expect(result.ok).toBe(false);
    expect(result.code).toBe(code);
  };

  it('cannot strip the ML-DSA fields and present the file as an older one', async () => {
    // `older` is exactly that forgery: version 3, validly signed with Ed25519.
    await refused(older, both(), 'pq_signature_missing');
    await refused(older, pq(), 'pq_signature_missing');
    // Control: with only the Ed25519 anchor nothing can tell, so it passes as Ed25519-only.
    expect(await verifySealedPdf(older, { trust: ed() })).toMatchObject({ ok: true, pqSigned: false });
  });

  it('cannot put an ML-DSA key of their own in its place', async () => {
    const forged = await buildSealedPdf({ key, pqKey: forgerPq });
    await refused(forged, both(), 'untrusted_pq_key');
    await refused(forged, pq(), 'untrusted_pq_key');
  });

  it('cannot name the org\'s ML-DSA key and sign with another', async () => {
    const forged = await buildSealedPdf({ key, pqKey: { ...pqKey, secretKey: forgerPq.secretKey } });
    await refused(forged, both(), 'pq_manifest_signature');
    await refused(forged, ed(), 'pq_manifest_signature');
  });

  it('cannot carry a genuine ML-DSA signature over to a changed manifest', async () => {
    let genuine: unknown;
    await buildSealedPdf({ key, pqKey, editSigned: (m) => { genuine = m.manifestSignaturePq; } });
    const forged = await buildSealedPdf({ key, pqKey, title: 'Other terms', editSigned: (m) => { m.manifestSignaturePq = genuine; } });
    await refused(forged, both(), 'pq_manifest_signature');
  });

  it('cannot keep version 4 and leave the key or the signature out', async () => {
    const noSignature = await buildSealedPdf({ key, pqKey, editSigned: (m) => { delete m.manifestSignaturePq; } });
    const noKey = await buildSealedPdf({ key, pqKey, editManifest: (m) => { delete (m as Signed).signedBy.pq; } });
    for (const pdf of [noSignature, noKey]) await refused(pdf, ed(), 'pq_signature_missing');
  });
});

describe('SECURITY: other alterations', () => {
  const code = async (edit: { editManifest?: (m: Signed) => void; editSigned?: (m: Signed) => void }) =>
    (await verifySealedPdf(await buildSealedPdf({ key, pqKey, ...(edit as object) }), { trust: ed() })).code;

  it('the Ed25519 signature is still required', async () => {
    expect(await code({ editSigned: (m) => { m.manifestSignature = '00'.repeat(64); } })).toBe('manifest_signature');
    // An ML-DSA anchor alone does not waive it.
    const pdf = await buildSealedPdf({ key, pqKey, editSigned: (m) => { m.manifestSignature = '00'.repeat(64); } });
    expect((await verifySealedPdf(pdf, { trust: pq() })).code).toBe('manifest_signature');
  });

  it('refuses a signature that is not the text a signer writes, which could carry unsigned text', async () => {
    const asArray = (m: Signed) => { m.manifestSignature = [...(m.manifestSignature as string).match(/../g)!, 'UNSIGNED TEXT']; };
    const upper = (m: Signed) => { m.manifestSignature = (m.manifestSignature as string).toUpperCase(); };
    for (const editSigned of [asArray, upper]) expect(await code({ editSigned })).toBe('manifest_signature');
  });

  it('refuses a version it does not know, and ML-DSA fields on one that has none', async () => {
    for (const version of [5, 0, '4', 3.5, null, undefined]) {
      expect(await code({ editManifest: (m) => { m.version = version; } })).toBe('manifest_version');
    }
    expect(await code({ editManifest: (m) => { m.version = 3; } })).toBe('manifest_version');
    expect(await code({ editManifest: (m) => { m.version = 3; delete m.signedBy.pq; } })).toBe('manifest_version');
  });

  it('refuses a malformed second key entry', async () => {
    expect(await code({ editManifest: (m) => { m.signedBy.pq!.algorithm = 'ml-dsa-44'; } })).toBe('manifest_version');
    expect(await code({ editManifest: (m) => { m.signedBy.pq!.publicKeyPem = 'x'; } })).toBe('bad_public_key');
    expect(await code({ editManifest: (m) => { m.signedBy.pq!.fingerprint = forgerPq.fingerprint; } })).toBe('fingerprint_mismatch');
    for (const entry of [null, 'x', 7]) expect(await code({ editManifest: (m) => { m.signedBy.pq = entry as never; } })).toBe('pq_signature_missing');
    for (const entry of [null, 7, {}, '']) expect(await code({ editSigned: (m) => { m.manifestSignaturePq = entry; } })).toBe('pq_manifest_signature');
  });

  it('does not take an ML-DSA signature over other bytes than the manifest hash', async () => {
    expect(await code({ editSigned: (m) => { m.manifestSignaturePq = signManifestHash(pqKey.secretKey, 'ab'.repeat(32)); } })).toBe('pq_manifest_signature');
  });
});

it('says so when the ML-DSA fingerprint is given as the Ed25519 one, where it would check nothing', async () => {
  const trust = { ...ed(), fingerprints: [key.fingerprint, pqKey.fingerprint] };
  expect((await verifySealedPdf(sealed, { trust })).code).toBe('anchor_algorithm');
});

it('verifies a manifest between 16 and 32 MiB, which the seal ceiling admits', async () => {
  const events = await manifestChain(key, [{ type: 'envelope.sent', createdAt: '2026-12-30T12:00:00.000Z', data: { note: 'x'.repeat(20 * 1024 * 1024) } }]);
  const result = await verifySealedPdf(await buildSealedPdf({ key, pqKey, events }), { trust: both() });
  expect(result.reason).toBeUndefined();
}, 60_000);

describe('the verify command, bundled as in the image', () => {
  const root = resolve(__dirname, '../../..');
  const dir = mkdtempSync(join(tmpdir(), 'docuridge-verify-pq-'));
  const bundle = join(dir, 'verify.cjs');
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  beforeAll(() => {
    execFileSync(join(root, 'node_modules/.bin/esbuild'), [
      join(root, 'scripts/verify.ts'), '--bundle', '--platform=node', '--target=node22', '--format=cjs', `--outfile=${bundle}`, '--log-level=error',
    ]);
    writeFileSync(join(dir, 'sealed.pdf'), sealed);
    writeFileSync(join(dir, 'older.pdf'), older);
    writeFileSync(join(dir, 'org.pem'), `${key.publicKeyPem}${pqKey.publicKeyPem}`);
  });
  /** From the temporary directory, which has no node_modules: the bundle needs nothing beside it. */
  const run = (args: string[], opts: { env?: Record<string, string>; input?: Buffer } = {}) => {
    const r = spawnSync(process.execPath, [bundle, ...args], { cwd: dir, encoding: 'utf8', input: opts.input, env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test', ...opts.env } as NodeJS.ProcessEnv });
    return { code: r.status, out: r.stdout + r.stderr };
  };

  it('passes with both anchors, from flags, a key file, the environment and standard input', () => {
    const flags = ['--fingerprint', key.fingerprint, '--pq-fingerprint', pqKey.fingerprint];
    const runs = [
      run([...flags, 'sealed.pdf']),
      run(['--key', 'org.pem', 'sealed.pdf']),
      run(['sealed.pdf'], { env: { DOCURIDGE_VERIFY_FINGERPRINT: key.fingerprint, DOCURIDGE_VERIFY_PQ_FINGERPRINT: pqKey.fingerprint } }),
      run([...flags, '-'], { input: readFileSync(join(dir, 'sealed.pdf')) }),
    ];
    for (const r of runs) {
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain('manifest ML-DSA-65 signature verified');
      expect(r.out).toMatch(/\nVERIFY OK\n/);
      expect(r.out).not.toContain('NOTE');
    }
  });

  it('fails an Ed25519-only file when an ML-DSA key is pinned', () => {
    const r = run(['--key', 'org.pem', 'older.pdf']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('code:   pq_signature_missing');
  });

  it('keeps the ML-DSA check of the environment when a flag names only the Ed25519 key', () => {
    const flags = ['--fingerprint', key.fingerprint, 'older.pdf'];
    const envs: Record<string, string>[] = [{ DOCURIDGE_VERIFY_PQ_FINGERPRINT: pqKey.fingerprint }, { DOCURIDGE_VERIFY_KEY_FILE: 'org.pem' }];
    for (const env of envs) {
      const r = run(flags, { env });
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain('pq_signature_missing');
    }
    // A flag still replaces the environment's key of its own algorithm.
    const other = run(flags, { env: { DOCURIDGE_VERIFY_FINGERPRINT: 'ab'.repeat(32) } });
    expect(other.code, other.out).toBe(0);
  });

  it('refuses a variable that is set and holds nothing', () => {
    const r = run(['sealed.pdf'], { env: { DOCURIDGE_VERIFY_FINGERPRINT: key.fingerprint, DOCURIDGE_VERIFY_PQ_FINGERPRINT: ',' } });
    expect(r.code, r.out).toBe(2);
  });

  it('refuses a key file with a damaged block instead of leaving that key out', () => {
    const good = `# our keys\n${key.publicKeyPem}`;
    const damaged = {
      truncated: `${pqKey.publicKeyPem.slice(0, 900)}\n`,
      dash: pqKey.publicKeyPem.replace('-----BEGIN', '\u2014BEGIN'),
      label: pqKey.publicKeyPem.replaceAll('DOCURIDGE ML-DSA-65 PUBLIC KEY', 'docuridge ml-dsa-65 public key'),
    };
    for (const [name, block] of Object.entries(damaged)) {
      writeFileSync(join(dir, `${name}.pem`), good + block);
      writeFileSync(join(dir, `${name}-first.pem`), block + good);
      for (const file of [`${name}.pem`, `${name}-first.pem`]) {
        const r = run(['--key', file, 'older.pdf']);
        expect(r.code, `${file}\n${r.out}`).toBe(2);
      }
    }
    writeFileSync(join(dir, 'good.pem'), good);
    expect(run(['--key', 'good.pem', 'older.pdf']).code).toBe(0);
  });

  it('takes a labelled ML-DSA fingerprint as one, whichever flag or variable carries it', () => {
    const label = labelledFingerprint(pqKey.fingerprint);
    const ways = (file: string) => [
      run(['--fingerprint', key.fingerprint, '--fingerprint', label, file]),
      run(['--fingerprint', key.fingerprint, '--pq-fingerprint', label, file]),
      run([file], { env: { DOCURIDGE_VERIFY_FINGERPRINT: `${key.fingerprint},${label}` } }),
    ];
    for (const r of ways('sealed.pdf')) expect(r.code, r.out).toBe(0);
    for (const r of ways('older.pdf')) expect(r.out).toContain('pq_signature_missing');
  });

  it('says when a bare fingerprint matched nothing, as an ML-DSA one given as Ed25519 does', () => {
    const r = run(['--fingerprint', key.fingerprint, '--fingerprint', pqKey.fingerprint, 'older.pdf']);
    expect(r.out).toContain(`not a key of this document: ${pqKey.fingerprint}`);
  });

  it('notes a result that rests on Ed25519 alone', () => {
    expect(run(['--fingerprint', key.fingerprint, 'sealed.pdf']).out).toContain('rests on Ed25519 alone');
    expect(run(['--fingerprint', key.fingerprint, 'older.pdf']).out).toContain('signed with Ed25519 only');
  });
});
