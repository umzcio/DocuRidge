import { createHash } from 'node:crypto';
import * as ed from '@noble/ed25519';
import { sha512 } from '@noble/hashes/sha512';

// @noble/ed25519 v2 needs SHA-512 wired in for sync usage. Both sync and async
// paths benefit from this; failure to wire it makes signing throw.
ed.etc.sha512Sync = (...m) => sha512(ed.etc.concatBytes(...m));

/**
 * Genesis `prevHash` for the first event in an envelope's audit chain.
 */
export const GENESIS_PREV_HASH = '0'.repeat(64);

/**
 * Canonical JSON serializer: keys sorted alphabetically at every nesting level,
 * `undefined` values stripped so spread-with-explicit-undefined keys don't
 * show up. Required so the SAME logical event/manifest always produces the
 * same hash regardless of how it was constructed.
 *
 * This is the single implementation, shared by the app and the standalone
 * verifier — changing it changes the hash of every existing sealed PDF.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${parts.join(',')}}`;
}

export async function sha256Hex(input: string): Promise<string> {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * The hash a manifest's signatures are made over: every field but the hash
 * and the signatures themselves. Versions before 4 have no
 * `manifestSignaturePq`; the verifier refuses one that does.
 */
export async function manifestContentHash(manifest: object): Promise<string> {
  return sha256Hex(canonicalJson({ ...manifest, manifestSha256: undefined, manifestSignature: undefined, manifestSignaturePq: undefined }));
}

export interface AuditEventBodyInput {
  envelopeId: string;
  seq: number;
  type: string;
  actorUserId: string | null;
  actorRecipientId: string | null;
  actorEmail: string | null;
  actorName: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  data: unknown;
  prevHash: string;
  /**
   * The event's instant, as `auditEventTime` writes it. Present: the body is
   * version 2 and the hash covers it. Absent: version 1, see
   * `buildAuditEventBody`.
   */
  createdAt?: string;
}

/**
 * The body version every event recorded now is hashed and signed in. Version
 * 1 (events recorded before 2026-11-21) left the event's time out, so the
 * time of such an event is covered by nothing until a seal's manifest copies
 * it. Version 2 adds `createdAt` and `v`.
 */
export const AUDIT_EVENT_BODY_VERSION = 2;
export type AuditEventBodyVersion = 1 | 2;

/** An event's instant as its body carries it: UTC, to the millisecond (what the row stores and the manifest prints). */
export function auditEventTime(at: Date): string {
  return at.toISOString();
}

/**
 * The body an event's hash is taken over. Two versions exist, and a stored
 * event keeps the one it was signed in for good: nothing rewrites it.
 *
 *   1: the eleven fields below, no time.
 *   2: the same, plus `createdAt` (the instant the application fixed before
 *      hashing) and `v: 2`.
 *
 * No version-1 body has a `v` or `createdAt` key, so no body is valid under
 * both rules, and a reader does not need to be told which one an event was
 * signed in (`auditEventHashVersion`).
 */
export function buildAuditEventBody(input: AuditEventBodyInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    envelopeId: input.envelopeId,
    seq: input.seq,
    type: input.type,
    actorUserId: input.actorUserId ?? null,
    actorRecipientId: input.actorRecipientId ?? null,
    actorEmail: input.actorEmail ?? null,
    actorName: input.actorName ?? null,
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? null,
    data: input.data ?? null,
    prevHash: input.prevHash,
  };
  if (input.createdAt !== undefined) {
    body.v = AUDIT_EVENT_BODY_VERSION;
    body.createdAt = input.createdAt;
  }
  return body;
}

export async function hashAuditEventBody(input: AuditEventBodyInput): Promise<string> {
  return sha256Hex(canonicalJson(buildAuditEventBody(input)));
}

/**
 * Which body version `eventHash` is the hash of, for an event read back with
 * the time `createdAt` (a stored row's, or a manifest's): 2 when the hash
 * covers that time, 1 when it is the hash of the body without any time (an
 * event recorded before times were signed), null when it is neither, which
 * is what a changed field, or a changed time on a version-2 event, gives.
 *
 * The hash is what the org key signed, so this decides nothing an attacker
 * could choose: reading a version-2 event as version 1 yields another hash,
 * not the signed one.
 */
export async function auditEventHashVersion(
  body: Omit<AuditEventBodyInput, 'createdAt'>,
  createdAt: unknown,
  eventHash: unknown,
): Promise<AuditEventBodyVersion | null> {
  if (typeof createdAt === 'string' && (await hashAuditEventBody({ ...body, createdAt })) === eventHash) return 2;
  if ((await hashAuditEventBody({ ...body, createdAt: undefined })) === eventHash) return 1;
  return null;
}

/** A stored event row's hashed fields, without its time (`auditEventHashVersion` takes that apart). */
export function storedAuditEventBody(e: Omit<AuditEventBodyInput, 'createdAt' | 'data'> & { data?: unknown }): Omit<AuditEventBodyInput, 'createdAt'> {
  return {
    envelopeId: e.envelopeId,
    seq: e.seq,
    type: e.type,
    actorUserId: e.actorUserId,
    actorRecipientId: e.actorRecipientId,
    actorEmail: e.actorEmail,
    actorName: e.actorName,
    ipAddress: e.ipAddress,
    userAgent: e.userAgent,
    data: e.data ?? null,
    prevHash: e.prevHash,
  };
}

export function publicKeyFromPem(pem: string): Uint8Array {
  const b64 = pem
    .split('\n')
    .filter((line) => line && !line.includes('-----'))
    .join('')
    .trim();
  const buf = Buffer.from(b64, 'base64');
  if (buf.length !== 32) {
    throw new Error(`Invalid Ed25519 public key length: ${buf.length}`);
  }
  return new Uint8Array(buf);
}

export async function verifyHexSignature(args: {
  publicKey: Uint8Array;
  hexHash: string;
  hexSignature: string;
}): Promise<boolean> {
  // Exactly the text a signer writes: "hex" that merely parses to the same
  // bytes (an array, other characters between the digits) would let a file
  // that verifies carry text nobody signed.
  if (typeof args.hexSignature !== 'string' || !/^[0-9a-f]{128}$/.test(args.hexSignature)) return false;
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

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error('hex string must have even length');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}
