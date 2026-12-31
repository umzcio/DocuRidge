import { createHash } from 'node:crypto';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

/**
 * ML-DSA-65 (FIPS 204), the post-quantum signature a sealed manifest carries
 * beside its Ed25519 one. Pure functions, no database, key volume or
 * environment: the app signs with them (org-pq-key.ts, pdf/seal.ts) and the
 * offline verifier checks with them.
 *
 * The library is JavaScript because node:crypto has ML-DSA only from Node
 * 24.6. It has no independent audit, so nothing rests on it alone: both
 * signatures of a manifest must verify, and ml-dsa.test.ts holds it to
 * NIST's published vectors.
 */
export const ML_DSA_65 = 'ml-dsa-65';
export const ML_DSA_65_SEED_BYTES = 32;
export const ML_DSA_65_PUBLIC_KEY_BYTES = 1952;
export const ML_DSA_65_SIGNATURE_BYTES = 3309;

/**
 * FIPS 204 context string of a manifest signature. It is part of what is
 * signed, so a signature this key makes for any other purpose, under another
 * context, never passes as a manifest's.
 */
const MANIFEST_CONTEXT = new TextEncoder().encode('docuridge/manifest/v4');

const SHA256_HEX = /^[0-9a-f]{64}$/;
const SIGNATURE_HEX = new RegExp(`^[0-9a-f]{${ML_DSA_65_SIGNATURE_BYTES * 2}}$`);

export function mlDsaKeyPair(seed: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array } {
  if (seed.length !== ML_DSA_65_SEED_BYTES) throw new Error(`Invalid ML-DSA-65 seed length: ${seed.length} bytes`);
  return ml_dsa65.keygen(seed);
}

/** Sign a manifest's SHA-256 (hex). Returns the signature as lower-case hex. */
export function signManifestHash(secretKey: Uint8Array, manifestSha256: string): string {
  if (!SHA256_HEX.test(manifestSha256)) throw new Error('A manifest hash is 64 lower-case hex characters');
  return Buffer.from(ml_dsa65.sign(Buffer.from(manifestSha256, 'hex'), secretKey, { context: MANIFEST_CONTEXT })).toString('hex');
}

/** False for anything but a valid signature, whatever type or length it has: it comes from the file under test. */
export function verifyManifestHash(args: { publicKey: Uint8Array; manifestSha256: unknown; signature: unknown }): boolean {
  const { publicKey, manifestSha256, signature } = args;
  if (typeof manifestSha256 !== 'string' || !SHA256_HEX.test(manifestSha256)) return false;
  if (typeof signature !== 'string' || !SIGNATURE_HEX.test(signature)) return false;
  try {
    return ml_dsa65.verify(Buffer.from(signature, 'hex'), Buffer.from(manifestSha256, 'hex'), publicKey, { context: MANIFEST_CONTEXT });
  } catch {
    return false;
  }
}

/** SHA-256 of the raw public key, hex: what relying parties pin, as for the Ed25519 key. */
export function mlDsaFingerprint(publicKey: Uint8Array): string {
  return createHash('sha256').update(publicKey).digest('hex');
}

/**
 * The fingerprint as the app shows it. The prefix is part of it: a bare hash
 * does not say which algorithm it is of, and one taken for an Ed25519
 * fingerprint would check nothing.
 */
export function labelledFingerprint(fingerprint: string): string {
  return `${ML_DSA_65}:${fingerprint}`;
}

const PEM_LABEL = 'DOCURIDGE ML-DSA-65 PUBLIC KEY';
const PEM = new RegExp(`^-----BEGIN ${PEM_LABEL}-----\\n([A-Za-z0-9+/=\\n]+)\\n-----END ${PEM_LABEL}-----$`);

/** The raw public key in the same minimal container as the Ed25519 key's (org-key.ts), under its own label. */
export function mlDsaPublicKeyToPem(publicKey: Uint8Array): string {
  return `-----BEGIN ${PEM_LABEL}-----\n${Buffer.from(publicKey).toString('base64')}\n-----END ${PEM_LABEL}-----\n`;
}

export function mlDsaPublicKeyFromPem(pem: unknown): Uint8Array {
  const match = typeof pem === 'string' ? PEM.exec(pem.replace(/\r\n/g, '\n').trim()) : null;
  if (!match) throw new Error('Not an ML-DSA-65 public key PEM block');
  // One line as written, or wrapped by whatever carried it.
  const b64 = match[1]!.replace(/\n/g, '');
  const raw = Buffer.from(b64, 'base64');
  if (raw.toString('base64') !== b64) throw new Error('Not an ML-DSA-65 public key PEM block');
  if (raw.length !== ML_DSA_65_PUBLIC_KEY_BYTES) throw new Error(`Invalid ML-DSA-65 public key length: ${raw.length} bytes`);
  return new Uint8Array(raw);
}
