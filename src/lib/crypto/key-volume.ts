import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { getEnv } from '../env';

/** What the org key modules (org-key.ts, org-pq-key.ts) share about names and bytes on the key volume, KEYS_DIR. */

export const FINGERPRINT_HEX = /^[0-9a-f]{64}$/;

/**
 * An organisation id as it may appear in a file name on the key volume:
 * letters, digits, `_` and `-`, which is every id the application makes.
 * Every path these modules build from an org id goes through `keyVolumePath`,
 * so an id written into the database with a path separator or `..` in it can
 * neither read nor create a file outside KEYS_DIR.
 */
export const ORG_ID_IN_FILENAME = /^[A-Za-z0-9_-]+$/;

export function keyVolumePath(orgId: string, filename: string): string {
  if (!ORG_ID_IN_FILENAME.test(orgId) || !/^[A-Za-z0-9_.-]+$/.test(filename) || filename.includes('..')) {
    throw new Error('Refusing a key file name that is not a plain file name on the key volume.');
  }
  return join(getEnv().KEYS_DIR, filename);
}

export function publicKeyRecordName(orgId: string, fingerprint: string): string {
  return `org_${orgId}_${fingerprint}.pub`;
}

export function fingerprintOf(publicKey: Uint8Array): string {
  return createHash('sha256').update(publicKey).digest('hex');
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && Buffer.from(a).equals(Buffer.from(b));
}
