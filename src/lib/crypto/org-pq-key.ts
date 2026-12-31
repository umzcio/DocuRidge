import { randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { prisma } from '../prisma';
import { getEnv } from '../env';
import { childLogger } from '../logger';
import { FINGERPRINT_HEX, ORG_ID_IN_FILENAME, fingerprintOf, keyVolumePath, publicKeyRecordName, sameBytes } from './key-volume';
import { ML_DSA_65, ML_DSA_65_SEED_BYTES, mlDsaKeyPair, mlDsaPublicKeyFromPem, mlDsaPublicKeyToPem } from './ml-dsa';

const log = childLogger({ module: 'org-pq-key' });

/**
 * An org's ML-DSA-65 key, which signs its sealed manifests beside the
 * Ed25519 key (org-key.ts). Audit events are signed with Ed25519 only.
 *
 * The trust anchor is the key volume, exactly as for the Ed25519 key: the
 * 32-byte seed in `org_<orgId>_mldsa65.key` (or `..._mldsa65_<16 hex>.key`
 * for a key made after a rotation), and the public key record
 * `org_<orgId>_<fingerprint>.pub`. An `org_signing_key` row with algorithm
 * `ml-dsa-65` only points into it, and one the volume does not bear out is
 * refused.
 */
export interface OrgPqVerifier {
  keyId: string;
  fingerprint: string;
  publicKeyPem: string;
}

export interface OrgPqKey extends OrgPqVerifier {
  secretKey: Uint8Array;
}

const cache = new Map<string, OrgPqKey>();
/** One load or creation per org at a time: envelopes completing together get one key. */
const loading = new Map<string, Promise<OrgPqKey>>();

const defaultKeyFilename = (orgId: string) => `org_${orgId}_mldsa65.key`;

function isPqKeyFilename(orgId: string, filename: string): boolean {
  if (filename === defaultKeyFilename(orgId)) return true;
  const prefix = `org_${orgId}_mldsa65_`;
  return filename.startsWith(prefix) && /^[0-9a-f]{16}\.key$/.test(filename.slice(prefix.length));
}

function readSeed(orgId: string, filename: string): Uint8Array {
  const raw = readFileSync(keyVolumePath(orgId, filename));
  if (raw.length !== ML_DSA_65_SEED_BYTES) throw new Error(`Invalid ML-DSA-65 key file length (${raw.length} bytes): ${filename}`);
  return new Uint8Array(raw);
}

/**
 * Put a file on the key volume whole or not at all, never over one that is
 * there: written under a temporary name, then linked to its own. False when
 * the name is taken.
 */
function placeFile(orgId: string, filename: string, contents: Uint8Array | string): boolean {
  const staged = keyVolumePath(orgId, `${filename}.${randomBytes(8).toString('hex')}.partial`);
  writeFileSync(staged, contents, { mode: 0o600, flag: 'wx' });
  try {
    linkSync(staged, keyVolumePath(orgId, filename));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  } finally {
    unlinkSync(staged);
  }
}

/** Best effort: the key file vouches for the key while it is there. */
function writePublicKeyRecord(orgId: string, publicKey: Uint8Array): void {
  const fingerprint = fingerprintOf(publicKey);
  try {
    if (existsSync(keyVolumePath(orgId, publicKeyRecordName(orgId, fingerprint)))) return;
    placeFile(orgId, publicKeyRecordName(orgId, fingerprint), mlDsaPublicKeyToPem(publicKey));
  } catch (err) {
    log.warn({ orgId, fingerprint, err: err instanceof Error ? err.message : String(err) }, 'could not write the ML-DSA public key record to the key volume');
  }
}

interface KeyRow {
  id: string;
  publicKeyPem: string;
  fingerprint: string;
}

/** Whether what a row says about its key is the key `publicKey`. */
function rowMatches(row: KeyRow, publicKey: Uint8Array): boolean {
  if (row.fingerprint !== fingerprintOf(publicKey)) return false;
  try {
    return sameBytes(mlDsaPublicKeyFromPem(row.publicKeyPem), publicKey);
  } catch {
    return false;
  }
}

function material(orgId: string, row: KeyRow, seed: Uint8Array): OrgPqKey {
  const { publicKey, secretKey } = mlDsaKeyPair(seed);
  if (!rowMatches(row, publicKey)) {
    log.error({ orgId, keyId: row.id, rowFingerprint: row.fingerprint }, 'ML-DSA signing key row does not match its key file on the key volume; refusing to use it');
    throw new Error(`ML-DSA signing key row ${row.id} does not match its key file on the key volume. Refusing to sign with it: investigate before continuing.`);
  }
  writePublicKeyRecord(orgId, publicKey);
  return { keyId: row.id, fingerprint: row.fingerprint, publicKeyPem: mlDsaPublicKeyToPem(publicKey), secretKey };
}

/**
 * Get-or-create the org's ML-DSA-65 key. Rotation is the Ed25519 key's: mark
 * the row revoked and restart; the next use makes a new key in a file of its
 * own, and the old key's record stays on the volume.
 */
export async function getOrCreateOrgPqKey(orgId: string): Promise<OrgPqKey> {
  const cached = cache.get(orgId);
  if (cached) return cached;
  let load = loading.get(orgId);
  if (!load) {
    load = loadOrCreate(orgId).finally(() => loading.delete(orgId));
    loading.set(orgId, load);
  }
  const key = await load;
  cache.set(orgId, key);
  return key;
}

async function loadOrCreate(orgId: string): Promise<OrgPqKey> {
  if (!ORG_ID_IN_FILENAME.test(orgId)) {
    throw new Error('This organisation id cannot be used for a signing key file. Refusing to create one: investigate before continuing.');
  }
  const existing = await prisma.orgSigningKey.findFirst({
    where: { orgId, revokedAt: null, algorithm: ML_DSA_65 },
    orderBy: { createdAt: 'desc' },
  });
  if (existing) {
    if (!isPqKeyFilename(orgId, existing.keyFilename)) {
      throw new Error(`ML-DSA signing key row ${existing.id} names a key file that is not this organisation's. Refusing to sign with it: investigate before continuing.`);
    }
    if (!existsSync(keyVolumePath(orgId, existing.keyFilename))) {
      throw new Error(`ML-DSA signing key file missing on disk: ${existing.keyFilename}. Refusing to silently regenerate: investigate before continuing.`);
    }
    return material(orgId, existing, readSeed(orgId, existing.keyFilename));
  }

  const { KEYS_DIR } = getEnv();
  if (!existsSync(KEYS_DIR)) mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
  let keyFilename = defaultKeyFilename(orgId);
  let seed: Uint8Array = new Uint8Array(randomBytes(ML_DSA_65_SEED_BYTES));
  if (!placeFile(orgId, keyFilename, seed)) {
    // A key file with no active row. Either its row is revoked, and the org
    // gets a new key beside it; or its row was never written (a process that
    // died in between, or another one creating it now), and it is the key.
    const found = readSeed(orgId, keyFilename);
    const fingerprint = fingerprintOf(mlDsaKeyPair(found).publicKey);
    if (await prisma.orgSigningKey.findFirst({ where: { orgId, algorithm: ML_DSA_65, fingerprint, NOT: { revokedAt: null } } })) {
      keyFilename = `org_${orgId}_mldsa65_${fingerprintOf(mlDsaKeyPair(seed).publicKey).slice(0, 16)}.key`;
      if (!placeFile(orgId, keyFilename, seed)) throw new Error(`Refusing to replace a key file that is already there: ${keyFilename}`);
    } else {
      seed = found;
    }
  }
  const { publicKey } = mlDsaKeyPair(seed);
  const fingerprint = fingerprintOf(publicKey);
  let row: KeyRow;
  try {
    row = await prisma.orgSigningKey.create({
      data: { orgId, algorithm: ML_DSA_65, publicKeyPem: mlDsaPublicKeyToPem(publicKey), keyFilename, fingerprint },
    });
    log.info({ orgId, keyId: row.id, fingerprint }, 'ML-DSA-65 org signing key generated');
  } catch (err) {
    // The fingerprint is unique: another process recorded this same key first.
    if ((err as { code?: unknown }).code !== 'P2002') throw err;
    const theirs = await prisma.orgSigningKey.findFirst({ where: { orgId, algorithm: ML_DSA_65, fingerprint, revokedAt: null } });
    if (!theirs) throw err;
    row = theirs;
  }
  return material(orgId, row, seed);
}

/**
 * One ML-DSA key of the org, for showing its fingerprint: null when there is
 * no such row, or the key volume does not vouch for what it says. Relying
 * parties pin what is shown, so the table's word alone never is.
 */
export async function getOrgPqKeyOnVolume(orgId: string, keyId: string): Promise<OrgPqVerifier | null> {
  if (!keyId) return null;
  const row = await prisma.orgSigningKey.findFirst({ where: { id: keyId, orgId, algorithm: ML_DSA_65 } });
  if (!row) return null;
  const publicKey = publicKeyOnVolume(orgId, row);
  if (!publicKey || !rowMatches(row, publicKey)) {
    log.error({ orgId, keyId, fingerprint: row.fingerprint }, 'ML-DSA signing key row is not trusted: the key volume does not hold the key it describes');
    return null;
  }
  return { keyId: row.id, fingerprint: row.fingerprint, publicKeyPem: mlDsaPublicKeyToPem(publicKey) };
}

function publicKeyOnVolume(orgId: string, row: KeyRow & { keyFilename: string }): Uint8Array | null {
  if (!ORG_ID_IN_FILENAME.test(orgId) || !FINGERPRINT_HEX.test(row.fingerprint)) return null;
  try {
    return mlDsaPublicKeyFromPem(readFileSync(keyVolumePath(orgId, publicKeyRecordName(orgId, row.fingerprint)), 'utf8'));
  } catch {
    // no usable record: the key file itself, if it is there
  }
  if (!isPqKeyFilename(orgId, row.keyFilename)) return null;
  try {
    return mlDsaKeyPair(readSeed(orgId, row.keyFilename)).publicKey;
  } catch {
    return null;
  }
}

/** What a restart does. For tests. */
export function forgetCachedOrgPqKeys(): void {
  cache.clear();
  loading.clear();
}
