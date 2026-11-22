import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import * as ed from '@noble/ed25519';
import { sha512 } from '@noble/hashes/sha512';
import { prisma } from '../prisma';
import { getEnv } from '../env';
import { childLogger } from '../logger';

// @noble/ed25519 v2 needs SHA-512 wired in for sync usage. Both sync and async
// paths benefit from this; failure to wire it makes signing throw.
ed.etc.sha512Sync = (...m) => sha512(ed.etc.concatBytes(...m));

const log = childLogger({ module: 'org-key' });

export interface OrgKeyMaterial {
  keyId: string;             // OrgSigningKey row id
  fingerprint: string;       // sha256 of public key (hex)
  algorithm: 'ed25519';
  privateKey: Uint8Array;    // 32 bytes
  publicKey: Uint8Array;     // 32 bytes
  publicKeyPem: string;      // unwrapped raw — see PEM helpers below
}

export interface OrgKeyVerifier {
  keyId: string;
  fingerprint: string;
  publicKey: Uint8Array;
  publicKeyPem: string;
}

const cache = new Map<string, OrgKeyMaterial>();

/**
 * The trust anchor for everything this application says about an org's key
 * is the key volume (KEYS_DIR), never the `org_signing_key` table.
 *
 * The table is ordinary, writable application data: whoever can write the
 * database can add a row holding a key of their own, mark the real row
 * revoked, or change a row's fingerprint. The key volume is a separate
 * store that only this process and the operator reach. So a key counts only
 * when the volume vouches for it, in one of two ways:
 *
 *  - its private key file (`org_<orgId>_ed25519.key`, or
 *    `org_<orgId>_ed25519_<16 hex>.key` for a key made after a rotation),
 *    from which the public key is derived; or
 *  - its public key record, `org_<orgId>_<fingerprint>.pub`: the public key
 *    in PEM, written beside the private key when the key is generated or
 *    first loaded. The record is what keeps a rotated-out key verifiable
 *    once its private key file is gone, and what an operator copies to
 *    restore trust in a key from a backup.
 *
 * A row is a pointer into that store, used to find the key an event's
 * `signedByKeyId` names; what it says about the key (PEM, fingerprint) is
 * checked against the volume every time and refused on any difference.
 */
const FINGERPRINT_HEX = /^[0-9a-f]{64}$/;
/** Verified public keys by `${orgId}:${fingerprint}`: a fingerprint fixes the key, so a hit never goes stale. */
const recordCache = new Map<string, Uint8Array>();
/** Rows already reported as having nothing on the key volume, so a page of events does not log one line each. */
const reportedUntrusted = new Set<string>();

function fingerprintOf(publicKey: Uint8Array): string {
  return createHash('sha256').update(publicKey).digest('hex');
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && Buffer.from(a).equals(Buffer.from(b));
}

/**
 * An organisation id as it may appear in a file name on the key volume:
 * letters, digits, `_` and `-`, which is every id the application makes.
 * Every path this module builds from an org id goes through `keyVolumePath`,
 * so an id written into the database with a path separator or `..` in it can
 * neither read nor create a file outside KEYS_DIR.
 */
const ORG_ID_IN_FILENAME = /^[A-Za-z0-9_-]+$/;

function keyVolumePath(orgId: string, filename: string): string {
  if (!ORG_ID_IN_FILENAME.test(orgId) || !/^[A-Za-z0-9_.-]+$/.test(filename) || filename.includes('..')) {
    throw new Error('Refusing a key file name that is not a plain file name on the key volume.');
  }
  return join(getEnv().KEYS_DIR, filename);
}

function defaultKeyFilename(orgId: string): string {
  return `org_${orgId}_ed25519.key`;
}

/** Whether a row's `keyFilename` is a name this module gives an org's private key: a bare file name in KEYS_DIR, of this org. */
function isOrgKeyFilename(orgId: string, filename: string): boolean {
  if (filename === defaultKeyFilename(orgId)) return true;
  const prefix = `org_${orgId}_ed25519_`;
  return filename.startsWith(prefix) && /^[0-9a-f]{16}\.key$/.test(filename.slice(prefix.length));
}

function publicKeyRecordName(orgId: string, fingerprint: string): string {
  return `org_${orgId}_${fingerprint}.pub`;
}

/** The public key the key volume records under `fingerprint` for this org, or null. A record that does not hold the key its name gives is refused. */
function readPublicKeyRecord(orgId: string, fingerprint: string): Uint8Array | null {
  if (!FINGERPRINT_HEX.test(fingerprint) || !ORG_ID_IN_FILENAME.test(orgId)) return null;
  const cached = recordCache.get(`${orgId}:${fingerprint}`);
  if (cached) return cached;
  let pem: string;
  try {
    pem = readFileSync(keyVolumePath(orgId, publicKeyRecordName(orgId, fingerprint)), 'utf8');
  } catch {
    return null;
  }
  let publicKey: Uint8Array;
  try {
    publicKey = publicKeyFromPem(pem);
  } catch {
    log.error({ orgId, fingerprint }, 'public key record on the key volume is not a public key; ignored');
    return null;
  }
  if (fingerprintOf(publicKey) !== fingerprint) {
    log.error({ orgId, fingerprint }, 'public key record on the key volume does not hold the key its name gives; ignored');
    return null;
  }
  recordCache.set(`${orgId}:${fingerprint}`, publicKey);
  return publicKey;
}

/** Record a key this process read or made from its private key file. Best effort: the private key file vouches for the key while it is there. */
function writePublicKeyRecord(orgId: string, publicKey: Uint8Array): void {
  const fingerprint = fingerprintOf(publicKey);
  recordCache.set(`${orgId}:${fingerprint}`, publicKey);
  try {
    const path = keyVolumePath(orgId, publicKeyRecordName(orgId, fingerprint));
    if (existsSync(path)) return;
    writeFileSync(path, wrapPem(Buffer.from(publicKey).toString('base64')), { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'EEXIST') return;
    log.warn({ orgId, fingerprint, err: err instanceof Error ? err.message : String(err) }, 'could not write the public key record to the key volume');
  }
}

/** The public key of the private key file a row names, or null when the name is not this org's, or no such key file is there. */
async function publicKeyOfKeyFile(orgId: string, keyFilename: string): Promise<Uint8Array | null> {
  if (!isOrgKeyFilename(orgId, keyFilename)) return null;
  let raw: Buffer;
  try {
    raw = readFileSync(keyVolumePath(orgId, keyFilename));
  } catch {
    return null;
  }
  if (raw.length !== 32) return null;
  return ed.getPublicKeyAsync(new Uint8Array(raw));
}

interface KeyRow {
  id: string;
  orgId: string;
  publicKeyPem: string;
  keyFilename: string;
  fingerprint: string;
}

/**
 * The verifying key a row stands for, taken from the key volume, or null
 * (logged once per row) when the volume does not vouch for the row: it has
 * neither a public key record nor a key file for that fingerprint, or the
 * row's PEM is not that key.
 */
async function verifierOnVolume(row: KeyRow): Promise<OrgKeyVerifier | null> {
  const refuse = (why: string): null => {
    if (!reportedUntrusted.has(row.id)) {
      reportedUntrusted.add(row.id);
      log.error({ orgId: row.orgId, keyId: row.id, fingerprint: row.fingerprint }, `org signing key row is not trusted: ${why}`);
    }
    return null;
  };
  let publicKey = readPublicKeyRecord(row.orgId, row.fingerprint);
  if (!publicKey) {
    // A key from before records were written: its private key file vouches for it.
    const fromFile = await publicKeyOfKeyFile(row.orgId, row.keyFilename);
    if (!fromFile || fingerprintOf(fromFile) !== row.fingerprint) return refuse('the key volume holds no key with its fingerprint');
    writePublicKeyRecord(row.orgId, fromFile);
    publicKey = fromFile;
  }
  let rowKey: Uint8Array | null = null;
  try {
    rowKey = publicKeyFromPem(row.publicKeyPem);
  } catch {
    // refused below
  }
  if (!rowKey || !sameBytes(rowKey, publicKey)) return refuse('its public key is not the one the key volume holds for its fingerprint');
  return {
    keyId: row.id,
    fingerprint: row.fingerprint,
    publicKey,
    publicKeyPem: wrapPem(Buffer.from(publicKey).toString('base64')),
  };
}

/**
 * Get-or-create the org's Ed25519 signing key.
 *
 * On first call for a new org:
 *   - Generates a fresh keypair via @noble/ed25519
 *   - Persists private key to KEYS_DIR/org_<orgId>_ed25519.key with mode 0o600
 *   - Records OrgSigningKey row (publicKey, fingerprint, filename)
 *
 * On subsequent calls: reads the file from disk, derives public key, returns.
 * The fingerprint and PEM returned (which the seal embeds in manifests) are
 * computed from the key file, not read from the row; a row that says
 * anything else about the key is refused and logged, never used.
 *
 * Rotation: mark the active row revoked (`revokedAt`) and restart the app.
 * The next use generates a new key in a file of its own; the old key's file
 * and public key record stay on the volume, so events it signed still
 * verify (`getOrgVerifyKeys`).
 *
 * Cache is per-process. Restart picks up the file from disk again.
 */
export async function getOrCreateOrgKey(orgId: string): Promise<OrgKeyMaterial> {
  const cached = cache.get(orgId);
  if (cached) return cached;
  // Before anything is looked up or written for it: an org id that is not a
  // plain name gets no key file (`keyVolumePath` refuses each path as well).
  if (!ORG_ID_IN_FILENAME.test(orgId)) {
    log.error({ orgId }, 'organisation id is not usable in a key file name; refusing to load or create a signing key for it');
    throw new Error('This organisation id cannot be used for a signing key file. Refusing to create one: investigate before continuing.');
  }

  const env = getEnv();
  if (!existsSync(env.KEYS_DIR)) {
    mkdirSync(env.KEYS_DIR, { recursive: true, mode: 0o700 });
  }

  const existing = await prisma.orgSigningKey.findFirst({
    where: { orgId, revokedAt: null, algorithm: 'ed25519' },
    orderBy: { createdAt: 'desc' },
  });

  if (existing) {
    if (!isOrgKeyFilename(orgId, existing.keyFilename)) {
      log.error({ orgId, keyId: existing.id }, 'org signing key row names a file that is not this org\'s key file; refusing to use it');
      throw new Error(
        `Org signing key row ${existing.id} names a key file that is not this organisation's. Refusing to sign with it: investigate before continuing.`,
      );
    }
    const path = keyVolumePath(orgId, existing.keyFilename);
    if (!existsSync(path)) {
      throw new Error(
        `Org signing key file missing on disk: ${existing.keyFilename}. Refusing to silently regenerate — investigate before continuing.`,
      );
    }
    const raw = readFileSync(path);
    if (raw.length !== 32) {
      throw new Error(`Invalid Ed25519 private key length (${raw.length} bytes) at ${path}`);
    }
    const privateKey = new Uint8Array(raw);
    const publicKey = await ed.getPublicKeyAsync(privateKey);
    // What the row says about the key is checked against the key itself on
    // every load: the fingerprint this process shows, prints on certificates
    // and embeds in manifests is the key file's, whatever the table holds.
    const fingerprint = fingerprintOf(publicKey);
    let rowKey: Uint8Array | null = null;
    try {
      rowKey = publicKeyFromPem(existing.publicKeyPem);
    } catch {
      // refused below
    }
    if (existing.fingerprint !== fingerprint || !rowKey || !sameBytes(rowKey, publicKey)) {
      log.error(
        { orgId, keyId: existing.id, rowFingerprint: existing.fingerprint, keyFileFingerprint: fingerprint },
        'org signing key row does not match the key file on the key volume; refusing to use it',
      );
      throw new Error(
        `Org signing key row ${existing.id} does not match its key file on the key volume (${existing.keyFilename}). Refusing to sign with it or to show its fingerprint: investigate before continuing.`,
      );
    }
    writePublicKeyRecord(orgId, publicKey);
    const material: OrgKeyMaterial = {
      keyId: existing.id,
      fingerprint,
      algorithm: 'ed25519',
      privateKey,
      publicKey,
      publicKeyPem: wrapPem(Buffer.from(publicKey).toString('base64')),
    };
    cache.set(orgId, material);
    return material;
  }

  // Generate new keypair. Never over a key file that is already there (an
  // earlier key of this org, whose row was revoked or lost): the new key
  // gets a file of its own, and `wx` refuses to replace anything.
  const privateKey = ed.utils.randomPrivateKey();
  const publicKey = await ed.getPublicKeyAsync(privateKey);
  const fingerprint = fingerprintOf(publicKey);
  const keyFilename = existsSync(keyVolumePath(orgId, defaultKeyFilename(orgId)))
    ? `org_${orgId}_ed25519_${fingerprint.slice(0, 16)}.key`
    : defaultKeyFilename(orgId);
  const path = keyVolumePath(orgId, keyFilename);
  writeFileSync(path, Buffer.from(privateKey), { mode: 0o600, flag: 'wx' });
  chmodSync(path, 0o600);
  writePublicKeyRecord(orgId, publicKey);
  const publicKeyPem = wrapPem(Buffer.from(publicKey).toString('base64'));

  const row = await prisma.orgSigningKey.create({
    data: {
      orgId,
      algorithm: 'ed25519',
      publicKeyPem,
      keyFilename,
      fingerprint,
    },
  });

  log.info({ orgId, keyId: row.id, fingerprint }, 'org signing key generated');

  const material: OrgKeyMaterial = {
    keyId: row.id,
    fingerprint,
    algorithm: 'ed25519',
    privateKey,
    publicKey,
    publicKeyPem,
  };
  cache.set(orgId, material);
  return material;
}

/** Drop what this process remembers of keys (the signing key per org, verified records): what a restart does. For tests. */
export function forgetCachedOrgKeys(): void {
  cache.clear();
  recordCache.clear();
  reportedUntrusted.clear();
}

/**
 * Sign a hex string (i.e. an event hash) with the org's private key.
 * Returns the signature as a 128-char hex string (Ed25519 produces 64 bytes).
 */
export async function signHex(orgId: string, hexHash: string): Promise<string> {
  return signHexWithKey(await getOrCreateOrgKey(orgId), hexHash);
}

/** Sign with key material already in hand; touches no database or disk. */
export async function signHexWithKey(key: OrgKeyMaterial, hexHash: string): Promise<string> {
  const sig = await ed.signAsync(hexToBytes(hexHash), key.privateKey);
  return Buffer.from(sig).toString('hex');
}

/** Verify a signature using the org's PUBLIC key. Returns false on any error. */
export async function verifyHexSignature(args: {
  publicKey: Uint8Array;
  hexHash: string;
  hexSignature: string;
}): Promise<boolean> {
  try {
    return await ed.verifyAsync(
      hexToBytes(args.hexSignature),
      hexToBytes(args.hexHash),
      args.publicKey,
    );
  } catch {
    return false;
  }
}

/** The keys in-app verification may check an org's events against, by the key id events carry (`signedByKeyId`). */
export interface OrgVerifyKeys {
  /** Rows the key volume vouches for, active or revoked. */
  trusted: Map<string, OrgKeyVerifier>;
  /** Rows of this org that exist in the table but that nothing on the key volume vouches for. */
  untrusted: Set<string>;
}

/**
 * The org's verifying keys for in-app audit-chain verification: every key
 * row of the org, active or revoked, whose key the key volume vouches for
 * (see the note on the trust anchor above), with its public key taken from
 * the volume. Never the table's word alone: a row added by someone who can
 * write the database but not the key volume is listed under `untrusted`,
 * and events that name it fail verification.
 *
 * A revoked row stays trusted, so a chain that spans a rotation verifies:
 * each event is checked against the key it names. Revoking the real row
 * therefore neither hides forged events (there is no check that is skipped
 * for want of a key) nor invalidates genuine ones.
 *
 * The offline verify command (scripts/verify.ts) does not use this, or the
 * database: it trusts only a fingerprint or public key supplied with
 * --fingerprint / --key, never the key embedded in the PDF under test.
 */
export async function getOrgVerifyKeys(orgId: string): Promise<OrgVerifyKeys> {
  const rows = await prisma.orgSigningKey.findMany({ where: { orgId, algorithm: 'ed25519' } });
  const keys: OrgVerifyKeys = { trusted: new Map(), untrusted: new Set() };
  for (const row of rows) {
    const verifier = await verifierOnVolume(row);
    if (verifier) keys.trusted.set(row.id, verifier);
    else keys.untrusted.add(row.id);
  }
  return keys;
}

/**
 * One key of the org, for showing its fingerprint (the envelope page, the
 * completion certificate): the row `keyId` of this org, with fingerprint and
 * public key from the key volume, or null when there is no such row or the
 * volume does not vouch for it. A fingerprint read from the table alone is
 * never shown as the org's: relying parties pin what these pages print.
 */
export async function getOrgKeyOnVolume(orgId: string, keyId: string): Promise<OrgKeyVerifier | null> {
  if (!keyId) return null;
  const row = await prisma.orgSigningKey.findFirst({ where: { id: keyId, orgId, algorithm: 'ed25519' } });
  return row ? verifierOnVolume(row) : null;
}

// ─── PEM helpers (raw 32-byte public key wrapped/unwrapped, no DER) ────────
//
// We use a minimal PEM container that holds a base64 of the raw 32-byte
// public key. This is non-standard (real X.509 SubjectPublicKeyInfo wraps
// the bytes in DER), but it's self-describing for our verify command and
// for embedded-in-manifest verification. Production may swap to a real
// X.509 PEM if the key is signed by a CA.

function wrapPem(b64: string): string {
  return `-----BEGIN DOCURIDGE ED25519 PUBLIC KEY-----\n${b64}\n-----END DOCURIDGE ED25519 PUBLIC KEY-----\n`;
}

export function publicKeyFromPem(pem: string): Uint8Array {
  const b64 = pem
    .split('\n')
    .filter((line) => line && !line.includes('-----'))
    .join('')
    .trim();
  const buf = Buffer.from(b64, 'base64');
  if (buf.length !== 32) {
    throw new Error(`Invalid Ed25519 public key length: ${buf.length} bytes`);
  }
  return new Uint8Array(buf);
}

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error('hex string must have even length');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  return out;
}
