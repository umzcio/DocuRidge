import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * A signing submitted by a signed-in signer, against Postgres: while its
 * transaction appends one audit event per field, the signer's account row is
 * not locked, so a sign-in for that account reserves its lockout attempt at
 * once (lockout.ts) instead of waiting out the transaction. The adopted
 * marks are still saved as the account's defaults, after the commit.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/envelopes/signing-account-row.integration.test.ts
 *
 * Use a throwaway database: audit events cannot be deleted, so every run
 * leaves its rows behind under an organisation of its own.
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  if (url) {
    process.env.DATABASE_URL = url;
    process.env.PUBLIC_URL ??= 'https://docs.example.edu/DocuRidge';
    const secret = () => Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    for (const name of ['SESSION_SECRET', 'JWS_SIGNING_TOKEN_SECRET', 'JWS_RESET_TOKEN_SECRET']) process.env[name] ??= secret();
  }
  return url;
});

const probe = vi.hoisted(() => ({
  /** Run inside the signing transaction, at its first per-field append. */
  atFirstFieldAppend: null as null | (() => Promise<void>),
}));

vi.mock('../crypto/org-key', () => ({
  getOrCreateOrgKey: async () => ({ keyId: 'integration-test-key' }),
  signHexWithKey: async (_key: unknown, hexHash: string) => `test-signature-${hexHash.slice(0, 16)}`,
}));
vi.mock('../webhooks/dispatch', () => ({ dispatchWebhooks: () => undefined }));
vi.mock('../mail', () => ({ sendMail: async () => undefined }));
vi.mock('../audit/envelope', async (importOriginal) => {
  const real = await importOriginal<typeof import('../audit/envelope')>();
  return {
    ...real,
    commitWithEnvelopeEvents: ((envelopeId, fn, options) =>
      real.commitWithEnvelopeEvents(
        envelopeId,
        (tx, record, recordPrepared) =>
          fn(
            tx,
            async (args) => {
              if (args.type === 'recipient.field_filled' && probe.atFirstFieldAppend) {
                const check = probe.atFirstFieldAppend;
                probe.atFirstFieldAppend = null;
                await check();
              }
              return record(args);
            },
            recordPrepared,
          ),
        options,
      )) as typeof real.commitWithEnvelopeEvents,
  };
});

import { prisma } from '../prisma';
import { completeRecipientSigning } from './lifecycle';
import { giveBackLoginAttempt, reserveLoginAttempt, type LoginAttemptReservation } from '../auth/lockout';

const run = randomUUID().slice(0, 8);
const FIELDS = 200;

describe.skipIf(!TEST_DATABASE_URL)('a signed-in signing and the signer\'s account row, against Postgres', () => {
  let userId = '';
  let envelopeId = '';
  let recipientId = '';
  const jti = `jti-${run}`;
  const fieldValues: Record<string, string> = {};

  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `signing-row ${run}`, slug: `signing-row-${run}` } });
    const user = await prisma.user.create({
      data: { email: `signer-${run}@example.com`, name: 'Signer', emailVerifiedAt: new Date() },
    });
    userId = user.id;
    const file = await prisma.documentFile.create({
      data: { orgId: org.id, storagePath: `uploads/${run}.pdf`, mimeType: 'application/pdf', sizeBytes: 1, sha256: 'a'.repeat(64) },
    });
    const envelope = await prisma.envelope.create({
      data: { orgId: org.id, createdById: user.id, type: 'DOCUMENT', title: `signing-row ${run}`, status: 'SENT' },
    });
    envelopeId = envelope.id;
    const item = await prisma.envelopeItem.create({
      data: { envelopeId, documentFileId: file.id, order: 0, title: 'a.pdf', pageCount: 1 },
    });
    const signer = await prisma.recipient.create({
      data: { envelopeId, email: user.email, name: 'Signer', signingOrder: 1, tokenJti: jti, sendStatus: 'SENT' },
    });
    recipientId = signer.id;
    // A second signer, so routing after the commit only notifies (no seal).
    await prisma.recipient.create({
      data: { envelopeId, email: `next-${run}@example.com`, name: 'Next', signingOrder: 2 },
    });
    await prisma.field.createMany({
      data: Array.from({ length: FIELDS }, (_, i) => ({
        id: `f${i}-${run}`, envelopeId, envelopeItemId: item.id, recipientId, type: 'TEXT' as const, page: 1,
        x: 0.1, y: 0.001 + i * 0.004, w: 0.2, h: 0.003, required: false, order: i,
      })),
    });
    for (let i = 0; i < FIELDS; i++) fieldValues[`f${i}-${run}`] = `value ${i}`;
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('reserves a sign-in attempt for the signer at once while the signing appends its per-field events', async () => {
    let reserved: LoginAttemptReservation | 'still waiting' | Error | null = null;
    let waitedMs = -1;
    probe.atFirstFieldAppend = async () => {
      const started = Date.now();
      reserved = await Promise.race([
        reserveLoginAttempt(userId).catch((e: Error) => e),
        new Promise<'still waiting'>((r) => setTimeout(() => r('still waiting'), 3_000)),
      ]);
      waitedMs = Date.now() - started;
    };

    await completeRecipientSigning({
      envelopeId, recipientId, jti, ipAddress: '203.0.113.20', userAgent: 'vitest',
      fieldValues: { ...fieldValues }, typedSignature: 'Signer', sessionUserId: userId,
    }).catch((err: unknown) => err); // routing after the commit is not under test

    expect(probe.atFirstFieldAppend).toBeNull(); // the probe ran, inside the transaction
    expect(reserved).toMatchObject({ allowed: true, attempts: 1 });
    expect(waitedMs).toBeLessThan(500);
    await giveBackLoginAttempt(userId, reserved as unknown as Extract<LoginAttemptReservation, { allowed: true }>);

    // The signing committed, and the marks were saved as the account's defaults after it.
    expect((await prisma.recipient.findUniqueOrThrow({ where: { id: recipientId } })).signingStatus).toBe('SIGNED');
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.defaultTypedSignature).toBe('Signer');
    expect(user.failedAttempts).toBe(0);
    expect(await prisma.auditEvent.count({ where: { envelopeId, type: 'recipient.field_filled' } })).toBe(FIELDS);
  });
});
