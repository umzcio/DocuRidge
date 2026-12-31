import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as ed from '@noble/ed25519';

/**
 * An audit event's time is part of what is signed (body version 2), so the
 * instant hashed when an event is appended must be, to the character, the
 * one every reader recomputes the hash with: the row's `createdAt` as
 * Postgres gives it back, and the string a seal's manifest lists for it.
 * Nothing but a real database shows that: a mock keeps the very Date object
 * the append made. This appends events through `recordEnvelopeEvent`, reads
 * the rows back, lists them the way a seal does (`buildManifest`, seal.ts),
 * signs that manifest into a sealed file and verifies it offline; and runs
 * the in-app verification over the same rows.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/audit/chain-roundtrip.integration.test.ts
 *
 * Use a throwaway database: one test lifts the audit table's append-only
 * trigger for a moment, as someone with the owner's role could, to move a
 * stored time.
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  // Before anything imports the Prisma client, which reads DATABASE_URL.
  if (url) process.env.DATABASE_URL = url;
  return url;
});

// A real Ed25519 key, held here: the key volume is not this test's subject,
// the signatures are checked in earnest.
const key = vi.hoisted(() => ({
  material: null as unknown as {
    keyId: string; fingerprint: string; algorithm: 'ed25519'; privateKey: Uint8Array; publicKey: Uint8Array; publicKeyPem: string;
  },
}));
vi.mock('../crypto/org-key', async () => {
  const { hexToBytes } = await import('./canonical');
  const sign = async (hex: string) => Buffer.from(await ed.signAsync(hexToBytes(hex), key.material.privateKey)).toString('hex');
  return {
    getOrCreateOrgKey: async () => key.material,
    signHexWithKey: async (_key: unknown, hex: string) => sign(hex),
    signHex: async (_orgId: string, hex: string) => sign(hex),
    getOrgVerifyKeys: async () => ({
      trusted: new Map([[key.material.keyId, { ...key.material }]]),
      untrusted: new Set(),
    }),
  };
});
vi.mock('../webhooks/dispatch', () => ({ dispatchWebhooks: () => undefined }));

import { prisma } from '../prisma';
import { recordEnvelopeEvent, verifyEnvelopeChain } from './envelope';
import { auditEventHashVersion, auditEventTime, storedAuditEventBody } from './canonical';
import { buildManifest } from '../pdf/seal';
import { verifySealedPdf } from '../verify/sealed-pdf';
import { buildSealedPdf, makeTestKey, makeTestPqKey, type TestKey } from '../verify/__fixtures__/sealed-pdf';

const run = randomUUID().slice(0, 8);
let testKey: TestKey;
let orgId = '';
let userId = '';
let envelopeId = '';

const stored = () => prisma.auditEvent.findMany({ where: { envelopeId }, orderBy: { seq: 'asc' } });

/** The stored chain as a seal lists it, in a file signed with the test key, verified offline against that key. */
async function sealedAndVerified() {
  const envelope = await prisma.envelope.findUniqueOrThrow({ where: { id: envelopeId } });
  const pqKey = makeTestPqKey();
  const manifest = await buildManifest(
    { ...envelope, items: [], recipients: [], auditEvents: await stored() },
    { keyId: key.material.keyId, fingerprint: testKey.fingerprint, algorithm: 'ed25519', publicKeyPem: testKey.publicKeyPem },
    pqKey,
    { algorithm: 'sha256', digestVersion: 4, pageCount: 1, pageDigests: ['0'.repeat(64)] } as never,
    [],
  );
  const { sealedContent: _replaced, ...body } = manifest;
  const pdf = await buildSealedPdf({ key: testKey, pqKey, manifestFrom: body });
  const result = await verifySealedPdf(pdf, { trust: { publicKeys: [], fingerprints: [testKey.fingerprint], source: 'test' } });
  return { manifest, result };
}

/** Change stored audit rows as someone holding the table owner's role could: the trigger off, the statement, the trigger back. */
async function behindTheTrigger(change: () => Promise<unknown>): Promise<void> {
  await prisma.$executeRawUnsafe('ALTER TABLE "audit_event" DISABLE TRIGGER audit_event_no_update');
  try {
    await change();
  } finally {
    await prisma.$executeRawUnsafe('ALTER TABLE "audit_event" ENABLE TRIGGER audit_event_no_update');
  }
}

describe.skipIf(!TEST_DATABASE_URL)('event times round-trip through Postgres, the manifest and the offline verifier', () => {
  beforeAll(async () => {
    testKey = await makeTestKey();
    key.material = {
      keyId: `roundtrip-key-${run}`, fingerprint: testKey.fingerprint, algorithm: 'ed25519', privateKey: testKey.privateKey,
      publicKey: await ed.getPublicKeyAsync(testKey.privateKey), publicKeyPem: testKey.publicKeyPem,
    };
    const org = await prisma.organisation.create({ data: { name: `chain-roundtrip ${run}`, slug: `chain-roundtrip-${run}` } });
    const user = await prisma.user.create({ data: { email: `chain-roundtrip-${run}@example.com`, name: 'Chain Roundtrip' } });
    orgId = org.id;
    userId = user.id;
  });
  beforeEach(async () => {
    const envelope = await prisma.envelope.create({
      data: { orgId, createdById: userId, type: 'DOCUMENT', title: `chain-roundtrip ${run}` },
    });
    envelopeId = envelope.id;
    // The kinds of event a real chain holds: with and without data, text
    // outside ASCII, nested data, every actor column.
    await recordEnvelopeEvent({ envelopeId, type: 'envelope.created', actorUserId: userId, ipAddress: '203.0.113.9', userAgent: 'Mozilla/5.0' });
    await recordEnvelopeEvent({ envelopeId, type: 'envelope.field_added', actorUserId: userId, data: { fieldId: 'f1', type: 'TEXT', page: 1, nested: { list: [1, 'two', null], empty: {} } } });
    await recordEnvelopeEvent({ envelopeId, type: 'recipient.consent_given', actorRecipientId: 'r1', actorEmail: 'alice@example.com', actorName: 'Alice Ünïcode "A" 😀', data: { disclosureVersion: 'v1' } });
    await recordEnvelopeEvent({ envelopeId, type: 'recipient.field_filled', actorRecipientId: 'r1', ipAddress: '2001:db8::1', userAgent: 'vitest', data: { fieldId: 'f1', type: 'TEXT', valueSha256: 'ab'.repeat(32) } });
    await recordEnvelopeEvent({ envelopeId, type: 'envelope.completed' });
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('every stored event is hashed over the time its row holds, to the millisecond the column keeps', async () => {
    const rows = await stored();
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      // Body version 2, with the row's own createdAt as read back: no rounding, zone or format in between.
      expect(await auditEventHashVersion(storedAuditEventBody(row), auditEventTime(row.createdAt), row.eventHash), `seq ${row.seq}`).toBe(2);
    }
    // What the column holds is what was signed, whatever session zone reads it: the text Postgres prints, at UTC.
    const printed = await prisma.$queryRaw<Array<{ seq: number; at: string }>>`
      SELECT "seq", to_char("createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "at" FROM "audit_event" WHERE "envelopeId" = ${envelopeId} ORDER BY "seq"`;
    expect(printed.map((p) => p.at)).toEqual(rows.map((r) => auditEventTime(r.createdAt)));
  });

  it('in-app verification passes on the rows as stored', async () => {
    await expect(verifyEnvelopeChain(envelopeId)).resolves.toEqual({ ok: true });
  });

  it('a manifest built from the stored rows the way the seal builds it verifies offline, every event time signed', async () => {
    const { manifest, result } = await sealedAndVerified();
    expect(manifest.auditChain.events.map((e: { createdAt: string }) => e.createdAt)).toEqual((await stored()).map((r) => auditEventTime(r.createdAt)));
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.eventTimesSigned).toBe(5);
    expect(result.checks).toContain('5 audit event signature(s) verified');
  });

  it('SECURITY: a stored createdAt moved behind the trigger breaks the chain there, in the app and in a seal made afterwards', async () => {
    const [, , third] = await stored();
    // The trigger refuses it as things are.
    await expect(prisma.auditEvent.update({ where: { id: third!.id }, data: { createdAt: new Date(third!.createdAt.getTime() - 86_400_000) } }))
      .rejects.toThrow();
    await behindTheTrigger(() =>
      prisma.auditEvent.update({ where: { id: third!.id }, data: { createdAt: new Date(third!.createdAt.getTime() - 86_400_000) } }));

    await expect(verifyEnvelopeChain(envelopeId)).resolves.toEqual({ ok: false, brokenAtSeq: 3, reason: 'eventHash mismatch' });
    const { result } = await sealedAndVerified();
    expect(result.ok).toBe(false);
    expect(result.code).toBe('event_hash');
    expect(result.reason).toContain('Event 3 (recipient.consent_given) eventHash mismatch');
  });

  it('SECURITY: by one millisecond, too', async () => {
    const [first] = await stored();
    await behindTheTrigger(() =>
      prisma.auditEvent.update({ where: { id: first!.id }, data: { createdAt: new Date(first!.createdAt.getTime() + 1) } }));
    await expect(verifyEnvelopeChain(envelopeId)).resolves.toEqual({ ok: false, brokenAtSeq: 1, reason: 'eventHash mismatch' });
    expect((await sealedAndVerified()).result).toMatchObject({ ok: false, code: 'event_hash' });
  });
});
