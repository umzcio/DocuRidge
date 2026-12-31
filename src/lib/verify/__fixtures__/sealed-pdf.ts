/**
 * Test fixtures: a sealed PDF built the way src/lib/pdf/seal.ts builds one
 * (source page embedded as a Form XObject, digest taken from the saved body,
 * signed manifest attached afterwards), signed with a throwaway key.
 */
import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import * as ed from '@noble/ed25519';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { GENESIS_PREV_HASH, hashAuditEventBody, hexToBytes, manifestContentHash } from '../../audit/canonical';
import { ML_DSA_65, mlDsaFingerprint, mlDsaKeyPair, mlDsaPublicKeyToPem, signManifestHash } from '../../crypto/ml-dsa';
import { appendUprightPage } from '../../pdf/upright-page';
import {
  CURRENT_SEALED_CONTENT_DIGEST_VERSION,
  sealedContentDigestFromBytes,
  type SealedContentDigestVersion,
} from '../../pdf/content-digest';

export interface TestKey {
  privateKey: Uint8Array;
  publicKeyPem: string;
  fingerprint: string;
}

export async function makeTestKey(): Promise<TestKey> {
  const privateKey = ed.utils.randomPrivateKey();
  const publicKey = await ed.getPublicKeyAsync(privateKey);
  const b64 = Buffer.from(publicKey).toString('base64');
  return {
    privateKey,
    publicKeyPem: `-----BEGIN DOCURIDGE ED25519 PUBLIC KEY-----\n${b64}\n-----END DOCURIDGE ED25519 PUBLIC KEY-----\n`,
    fingerprint: createHash('sha256').update(publicKey).digest('hex'),
  };
}

export interface TestPqKey {
  keyId: string;
  secretKey: Uint8Array;
  publicKeyPem: string;
  fingerprint: string;
}

/** An ML-DSA-65 key; another `seed` byte gives another key. */
export function makeTestPqKey(seed = 1): TestPqKey {
  const { publicKey, secretKey } = mlDsaKeyPair(new Uint8Array(32).fill(seed));
  return { keyId: 'pq_test', secretKey, publicKeyPem: mlDsaPublicKeyToPem(publicKey), fingerprint: mlDsaFingerprint(publicKey) };
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** A tiny solid-colour RGB PNG. */
export function solidPng(r: number, g: number, b: number, size = 4): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => [r, g, b]).flat())]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Source document: text in Helvetica plus an image, as an uploaded contract would have. */
async function buildSource(): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const image = await doc.embedPng(solidPng(0, 0, 255));
  const page = doc.addPage([612, 792]);
  page.drawText('CONTRACT AMOUNT: $10,000', { x: 50, y: 700, size: 14, font, color: rgb(0, 0, 0) });
  page.drawImage(image, { x: 50, y: 600, width: 40, height: 40 });
  return PDFDocument.load(await doc.save());
}

export interface ManifestChainEvent {
  seq: number;
  type: string;
  createdAt: string;
  actor: { userId: string | null; recipientId: string | null; email: string | null; name: string | null };
  ipAddress: string | null;
  userAgent: string | null;
  data: unknown;
  prevHash: string;
  eventHash: string;
  signature: string;
  signedByKeyId: string;
}

/**
 * A signed audit chain as a manifest lists it, for the fixture's envelope
 * (`env_test`). `timeSigned: false` hashes an event the way every event was
 * hashed before 2026-11-21 (body version 1: no time in the body), which is
 * how the chains of all files sealed until then were made; the default is the
 * current rule (version 2).
 */
export async function manifestChain(
  key: TestKey,
  specs: Array<{ type: string; createdAt: string; timeSigned?: boolean; recipientId?: string | null; userId?: string | null; data?: unknown }>,
): Promise<ManifestChainEvent[]> {
  const events: ManifestChainEvent[] = [];
  let prevHash = GENESIS_PREV_HASH;
  for (const [i, spec] of specs.entries()) {
    const actor = { userId: spec.userId ?? null, recipientId: spec.recipientId ?? null, email: null, name: null };
    const eventHash = await hashAuditEventBody({
      envelopeId: 'env_test', seq: i + 1, type: spec.type, actorUserId: actor.userId, actorRecipientId: actor.recipientId,
      actorEmail: null, actorName: null, ipAddress: '203.0.113.9', userAgent: 'vitest', data: spec.data ?? null, prevHash,
      ...(spec.timeSigned === false ? {} : { createdAt: spec.createdAt }),
    });
    events.push({
      seq: i + 1, type: spec.type, createdAt: spec.createdAt, actor, ipAddress: '203.0.113.9', userAgent: 'vitest',
      data: spec.data ?? null, prevHash, eventHash,
      signature: Buffer.from(await ed.signAsync(hexToBytes(eventHash), key.privateKey)).toString('hex'),
      signedByKeyId: 'key_test',
    });
    prevHash = eventHash;
  }
  return events;
}

export async function buildSealedPdf(opts: {
  key: TestKey;
  /** Seal as version 4, signed with this ML-DSA key too. Without it: version 3, as sealed before ML-DSA. */
  pqKey?: TestPqKey;
  /** Edit the manifest before it is hashed and signed (what a holder of the signing keys could write). */
  editManifest?: (manifest: Record<string, unknown>) => void;
  /** Edit the signed manifest before it is attached (what anyone could write). */
  editSigned?: (manifest: Record<string, unknown>) => void;
  digestVersion?: SealedContentDigestVersion;
  /** Override the signed manifest's digestVersion (to simulate unknown versions). */
  declaredDigestVersion?: number;
  /** Build a legacy (v1) manifest: no sealedContent, so the body is not bound. */
  legacyManifest?: boolean;
  /** Append a second page, as the sealer's audit page. */
  auditPage?: boolean;
  /** The manifest's `documents` (default none). */
  documents?: Array<Record<string, unknown>>;
  /** Edit the sealed body before its digest is taken (what the sealer itself might have written). */
  beforeDigest?: (doc: PDFDocument) => void;
  /** The manifest's audit chain (default empty), e.g. from `manifestChain`. */
  events?: ManifestChainEvent[];
  /** The manifest's `recipients` (default none). */
  recipients?: Array<Record<string, unknown>>;
  /** The manifest's envelope title (default `Test`). */
  title?: string;
  /**
   * A manifest made elsewhere (the seal's own `buildManifest`), used whole in
   * place of the fixture's: only its `sealedContent` is this file's.
   */
  manifestFrom?: Record<string, unknown>;
}): Promise<Uint8Array> {
  const source = await buildSource();
  const out = await PDFDocument.create();
  const page = await appendUprightPage(out, source.getPage(0));
  const helv = await out.embedFont(StandardFonts.Helvetica);
  page.drawText('Signed: Test Signer', { x: 300, y: 100, size: 12, font: helv });
  const signature = await out.embedPng(solidPng(20, 20, 20, 8));
  page.drawImage(signature, { x: 300, y: 120, width: 80, height: 30 });
  if (opts.auditPage) {
    out.addPage([612, 792]).drawText('Audit trail: completed', { x: 50, y: 700, size: 12, font: helv });
  }

  // The body as saved; `beforeDigest` edits it as loaded from that save (images and fonts are objects by then).
  let doc = out;
  let body = await out.save();
  if (opts.beforeDigest) {
    doc = await PDFDocument.load(body, { updateMetadata: false });
    opts.beforeDigest(doc);
    body = await doc.save();
  }
  const sealedContent: Record<string, unknown> = {
    ...(await sealedContentDigestFromBytes(body, opts.digestVersion ?? CURRENT_SEALED_CONTENT_DIGEST_VERSION)),
  };
  if (opts.declaredDigestVersion !== undefined) sealedContent.digestVersion = opts.declaredDigestVersion;

  const manifest: Record<string, unknown> = opts.manifestFrom ? { ...opts.manifestFrom, sealedContent } : {
    version: opts.legacyManifest ? 1 : opts.pqKey ? 4 : 3,
    generator: 'DocuRidge',
    envelope: { id: 'env_test', orgId: 'org_test', title: opts.title ?? 'Test', sentAt: null, completedAt: null },
    signedBy: { keyId: 'key_test', fingerprint: opts.key.fingerprint, algorithm: 'ed25519', publicKeyPem: opts.key.publicKeyPem,
      ...(opts.pqKey ? { pq: { keyId: opts.pqKey.keyId, fingerprint: opts.pqKey.fingerprint, algorithm: ML_DSA_65, publicKeyPem: opts.pqKey.publicKeyPem } } : {}),
    },
    documents: opts.documents ?? [],
    ...(opts.legacyManifest ? {} : { sealedContent }),
    recipients: opts.recipients ?? [],
    auditChain: { head: opts.events?.at(-1)?.eventHash ?? null, length: opts.events?.length ?? 0, events: opts.events ?? [] },
  };
  opts.editManifest?.(manifest);
  const manifestSha256 = await manifestContentHash(manifest);
  const manifestSignature = Buffer.from(await ed.signAsync(hexToBytes(manifestSha256), opts.key.privateKey)).toString('hex');
  const signed: Record<string, unknown> = {
    ...manifest, manifestSha256, manifestSignature,
    ...(opts.pqKey ? { manifestSignaturePq: signManifestHash(opts.pqKey.secretKey, manifestSha256) } : {}),
  };
  opts.editSigned?.(signed);
  await doc.attach(
    new TextEncoder().encode(JSON.stringify(signed)),
    'docuridge-manifest.json',
    { mimeType: 'application/json' },
  );
  return doc.save();
}
