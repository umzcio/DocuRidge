import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * SECURITY: a signing link's requests do not bring a recipient's stamp
 * images into the app process. The session every request loads reads no
 * field `meta` at all; the signing page reads each field's meta without its
 * image and the image's digest, worked out by Postgres; one image is read
 * only by the stamp route. Against Postgres, with twelve STAMP fields of
 * 2 MB each (the copies a sender can store, at the envelope's image budget).
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/signing/field-meta.integration.test.ts
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  if (url) process.env.DATABASE_URL = url;
  return url;
});

vi.mock('../env', () => ({
  getEnv: () => ({ PUBLIC_URL: 'https://docs.example.edu', JWS_SIGNING_TOKEN_SECRET: 'test-signing-secret-test-signing-secret' }),
}));
vi.mock('../logger', () => {
  const quiet = (): Record<string, unknown> => ({ info() {}, warn() {}, error() {}, debug() {}, child: quiet });
  return { childLogger: quiet, getLogger: quiet };
});

import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { loadSigningSession } from '../envelopes/lifecycle';
import { mintSigningToken } from './token';
import { isOthersStampShown } from './others-content';
import {
  FIELD_META_UNGATED_BYTES,
  loadFieldMetaByIds,
  loadOneSigningFieldMeta,
  loadSigningFieldMeta,
  readSigningStamp,
  storedFieldMetaBytes,
  storedFieldMetaBytesByIds,
} from './field-meta';

const run = randomUUID().slice(0, 8);
const STAMPS = 12;
/**
 * A stored stamp of 2 MB of base64. Random, as a stored stamp is: the
 * worker's PNG, compressed data that Postgres cannot compress further.
 */
const stamps = new Map<number, string>();
const stamp = (n: number) => {
  if (!stamps.has(n)) stamps.set(n, randomBytes(1_500_000).toString('base64'));
  return stamps.get(n)!;
};
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

describe.skipIf(!TEST_DATABASE_URL)('SECURITY: signing-link requests do not read stamp images into the process', () => {
  let envelopeId: string;
  let bobId: string;
  let aliceId: string;
  let token: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `field-meta ${run}`, slug: `field-meta-${run}` } });
    const user = await prisma.user.create({ data: { email: `field-meta-${run}@example.com`, name: 'Field Meta' } });
    const file = await prisma.documentFile.create({
      data: { orgId: org.id, storagePath: `uploads/${run}.pdf`, mimeType: 'application/pdf', sizeBytes: 1, sha256: 'c'.repeat(64) },
    });
    const envelope = await prisma.envelope.create({
      data: { orgId: org.id, createdById: user.id, type: 'DOCUMENT', status: 'SENT', title: `field-meta ${run}`, routingMode: 'PARALLEL' },
    });
    envelopeId = envelope.id;
    const item = await prisma.envelopeItem.create({
      data: { envelopeId, documentFileId: file.id, order: 0, title: 'a.pdf', pageCount: 1 },
    });
    const alice = await prisma.recipient.create({
      data: { envelopeId, email: `alice-${run}@example.com`, name: 'Alice', signingOrder: 1 },
    });
    aliceId = alice.id;
    const minted = await mintSigningToken({ envelopeId, recipientId: aliceId });
    await prisma.recipient.update({ where: { id: aliceId }, data: { tokenJti: minted.jti, currentTokenExpiresAt: minted.expiresAt } });
    token = minted.token;
    const bob = await prisma.recipient.create({
      data: { envelopeId, email: `bob-${run}@example.com`, name: 'Bob', signingOrder: 1 },
    });
    bobId = bob.id;
    const at = (i: number) => ({ page: 1, x: 0.1, y: 0.05 * i, w: 0.1, h: 0.04 });
    const make = async (name: string, recipientId: string, type: string, meta: unknown, i: number) => {
      const f = await prisma.field.create({
        data: {
          envelopeId, envelopeItemId: item.id, recipientId, type: type as never, required: false,
          ...(meta === undefined ? {} : { meta: meta as never }), ...at(i),
        },
      });
      ids[name] = f.id;
    };
    // The same image on half the stamps, a distinct one on each of the rest.
    for (let i = 0; i < STAMPS; i++) {
      await make(`stamp${i}`, aliceId, 'STAMP', { stampImageBase64: stamp(i < STAMPS / 2 ? 0 : i), stampMimeType: 'image/png', readOnly: true }, i);
    }
    await make('attachment', aliceId, 'ATTACHMENT', { allowedMimes: ['application/pdf'], stampImageBase64: stamp(99) }, 13);
    await make('jsonNull', aliceId, 'TEXT', Prisma.JsonNull, 14);
    await make('array', aliceId, 'TEXT', ['x'], 15);
    await make('none', aliceId, 'TEXT', undefined, 16);
    await make('bobs', bobId, 'STAMP', { stampImageBase64: stamp(1) }, 17);
  }, 60_000);

  afterAll(async () => {
    if (!envelopeId) return;
    await prisma.field.deleteMany({ where: { envelopeId } });
    await prisma.recipient.deleteMany({ where: { envelopeId } });
    await prisma.envelopeItem.deleteMany({ where: { envelopeId } });
    await prisma.envelope.delete({ where: { id: envelopeId } });
    await prisma.$disconnect();
  });

  it('the session every request loads holds no field meta, whatever the stamps', async () => {
    const session = await loadSigningSession(token);
    expect(session.ok).toBe(true);
    if (!session.ok) return;
    expect(session.envelope.fields).toHaveLength(STAMPS + 4);
    for (const f of session.envelope.fields) expect(f).not.toHaveProperty('meta');
    // 24 MB of stamps stored for this recipient; what reached the process is a few KB.
    expect(JSON.stringify(session).length).toBeLessThan(64 * 1024);
  });

  it("the page's read: each field's meta without its image, and the image's digest from Postgres", async () => {
    const meta = await loadSigningFieldMeta(envelopeId, aliceId);
    expect(meta.size).toBe(STAMPS + 4);
    expect(JSON.stringify([...meta.values()]).length).toBeLessThan(64 * 1024);
    for (let i = 0; i < STAMPS; i++) {
      expect(meta.get(ids[`stamp${i}`]!)).toEqual({
        meta: { stampMimeType: 'image/png', readOnly: true },
        stampDigest: sha256(stamp(i < STAMPS / 2 ? 0 : i)),
      });
    }
    // The same image, the same digest: the page names it once.
    expect(new Set([...meta.values()].map((m) => m.stampDigest).filter(Boolean)).size).toBe(1 + STAMPS / 2);
    // An image on a field that is not a STAMP is not shown, and not read out either.
    expect(meta.get(ids.attachment!)).toEqual({ meta: { allowedMimes: ['application/pdf'] }, stampDigest: null });
    expect(meta.get(ids.jsonNull!)).toEqual({ meta: null, stampDigest: null });
    expect(meta.get(ids.array!)).toEqual({ meta: ['x'], stampDigest: null });
    expect(meta.get(ids.none!)).toEqual({ meta: null, stampDigest: null });
    expect(meta.has(ids.bobs!)).toBe(false);
  });

  it("tells from the rows alone that a recipient's meta is large, so the page reads it holding a read slot", async () => {
    expect(await storedFieldMetaBytes(envelopeId, aliceId)).toBeGreaterThan(FIELD_META_UNGATED_BYTES);
    expect(await storedFieldMetaBytes(envelopeId, 'nobody')).toBe(0);
  });

  it("one field's meta, for the attachment action, without its image", async () => {
    expect(await loadOneSigningFieldMeta(envelopeId, aliceId, ids.attachment!)).toEqual({ allowedMimes: ['application/pdf'] });
    expect(await loadOneSigningFieldMeta(envelopeId, aliceId, ids.bobs!)).toBeUndefined();
  });

  it("the stamp route's read: one STAMP field's image on this envelope, and nothing else", async () => {
    const one = await readSigningStamp(envelopeId, ids.stamp7!);
    expect(one).toEqual({ stamp: stamp(7), digest: sha256(stamp(7)) });
    // An image on a field that is not a STAMP is never served.
    expect(await readSigningStamp(envelopeId, ids.attachment!)).toBeNull();
    // Nor another envelope's field.
    expect(await readSigningStamp('another-envelope', ids.stamp7!)).toBeNull();
  });

  it("other recipients' fields, by id, as the page shows the sender's content placed for them", async () => {
    const meta = await loadFieldMetaByIds(envelopeId, [ids.bobs!, ids.stamp3!]);
    expect(meta.get(ids.bobs!)).toEqual({ meta: {}, stampDigest: sha256(stamp(1)) });
    expect(meta.get(ids.stamp3!)?.stampDigest).toBe(sha256(stamp(0)));
    expect(JSON.stringify([...meta.values()]).length).toBeLessThan(4096);
    expect(await loadFieldMetaByIds(envelopeId, [])).toEqual(new Map());
    expect(await storedFieldMetaBytesByIds(envelopeId, [ids.bobs!])).toBeGreaterThan(FIELD_META_UNGATED_BYTES);
    expect(await storedFieldMetaBytesByIds(envelopeId, [ids.none!])).toBeLessThan(1024);
  });

  it("the stamp route serves a signer another signer's STAMP only, never their own non-STAMP fields' images", async () => {
    expect(await isOthersStampShown(envelopeId, aliceId, ids.bobs!)).toBe(true);
    expect(await isOthersStampShown(envelopeId, bobId, ids.stamp0!)).toBe(true);
    // Not "another's" when it is one's own (the route checks those from the session), nor a field that is no STAMP.
    expect(await isOthersStampShown(envelopeId, aliceId, ids.stamp0!)).toBe(false);
    expect(await isOthersStampShown(envelopeId, bobId, ids.attachment!)).toBe(false);
    await prisma.recipient.update({ where: { id: bobId }, data: { signingStatus: 'SKIPPED' } });
    try {
      expect(await isOthersStampShown(envelopeId, aliceId, ids.bobs!)).toBe(false);
    } finally {
      await prisma.recipient.update({ where: { id: bobId }, data: { signingStatus: 'NOT_SIGNED' } });
    }
  });
});
