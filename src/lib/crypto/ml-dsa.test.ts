import { describe, expect, it } from 'vitest';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import vectors from './__fixtures__/ml-dsa-65-nist.json';
import {
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  mlDsaKeyPair,
  mlDsaPublicKeyFromPem,
  mlDsaPublicKeyToPem,
  signManifestHash,
  verifyManifestHash,
} from './ml-dsa';

const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'));
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

describe('ML-DSA-65 against NIST ACVP vectors', () => {
  it.each(vectors.keyGen)('keyGen $tcId: the seed gives the published public key', (v) => {
    expect(hex(mlDsaKeyPair(bytes(v.seed)).publicKey)).toBe(v.pk);
  });

  it.each(vectors.sigGen)('sigGen $tcId: deterministic signing gives the published signature', (v) => {
    const signature = ml_dsa65.sign(bytes(v.message), bytes(v.sk), { context: bytes(v.context), extraEntropy: false });
    expect(hex(signature)).toBe(v.signature);
  });

  it.each(vectors.sigVer)('sigVer $tcId: $reason', (v) => {
    let verified: boolean;
    try {
      verified = ml_dsa65.verify(bytes(v.signature), bytes(v.message), bytes(v.pk), { context: bytes(v.context) });
    } catch {
      verified = false;
    }
    expect(verified).toBe(v.testPassed);
  });

  it('the fixture holds both outcomes', () => {
    expect(new Set(vectors.sigVer.map((v) => v.testPassed))).toEqual(new Set([true, false]));
  });
});

describe('manifest signatures', () => {
  const key = mlDsaKeyPair(new Uint8Array(32).fill(7));
  const manifestSha256 = 'ab'.repeat(32);
  const signature = signManifestHash(key.secretKey, manifestSha256);
  const check = (over: Partial<Parameters<typeof verifyManifestHash>[0]> = {}) =>
    verifyManifestHash({ publicKey: key.publicKey, manifestSha256, signature, ...over });

  it('round-trips at the published sizes', () => {
    expect(key.publicKey).toHaveLength(ML_DSA_65_PUBLIC_KEY_BYTES);
    expect(signature).toHaveLength(ML_DSA_65_SIGNATURE_BYTES * 2);
    expect(check()).toBe(true);
  });

  it('refuses another hash, another key and an altered signature', () => {
    expect(check({ manifestSha256: 'ac'.repeat(32) })).toBe(false);
    expect(check({ publicKey: mlDsaKeyPair(new Uint8Array(32).fill(8)).publicKey })).toBe(false);
    expect(check({ signature: (signature[0] === '0' ? '1' : '0') + signature.slice(1) })).toBe(false);
  });

  it('refuses the same bytes signed without the manifest context', () => {
    expect(check({ signature: hex(ml_dsa65.sign(bytes(manifestSha256), key.secretKey)) })).toBe(false);
  });

  it('answers false, never throws, for a value of the wrong type, length or spelling', () => {
    for (const bad of [undefined, null, 5, {}, '', signature.slice(2), `${signature}00`, signature.toUpperCase(), 'zz'.repeat(ML_DSA_65_SIGNATURE_BYTES)]) {
      expect(check({ signature: bad })).toBe(false);
    }
    for (const bad of [undefined, 7, 'ab', manifestSha256.toUpperCase()]) expect(check({ manifestSha256: bad })).toBe(false);
    expect(check({ publicKey: new Uint8Array(3) })).toBe(false);
  });
});

describe('ML-DSA-65 public key PEM', () => {
  const { publicKey } = mlDsaKeyPair(new Uint8Array(32).fill(7));

  it('round-trips, with either line ending', () => {
    const pem = mlDsaPublicKeyToPem(publicKey);
    expect(hex(mlDsaPublicKeyFromPem(pem))).toBe(hex(publicKey));
    expect(hex(mlDsaPublicKeyFromPem(pem.replace(/\n/g, '\r\n')))).toBe(hex(publicKey));
    // Wrapped at 64 columns, as mail and other tools do to a long line.
    expect(hex(mlDsaPublicKeyFromPem(pem.replace(/[A-Za-z0-9+/=]{64}/g, '$&\n')))).toBe(hex(publicKey));
  });

  it('refuses another label, another length and anything that is not text', () => {
    expect(() => mlDsaPublicKeyFromPem(mlDsaPublicKeyToPem(publicKey).replaceAll('ML-DSA-65', 'ED25519'))).toThrow();
    expect(() => mlDsaPublicKeyFromPem(mlDsaPublicKeyToPem(publicKey.slice(1)))).toThrow(/length/);
    expect(() => mlDsaPublicKeyFromPem(undefined)).toThrow();
  });
});
