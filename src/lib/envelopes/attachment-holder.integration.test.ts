import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Who uploaded a recipient attachment, read from a real chain in Postgres:
 * the change-of-hands lookup's `OR` with a JSON-path filter on the event
 * data, and the uploads since it. attachment-holder.test.ts covers the rules
 * with these queries re-implemented in memory.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/envelopes/attachment-holder.integration.test.ts
 *
 * Use a throwaway database: audit events cannot be deleted (the table is
 * append-only by trigger), so every run leaves its few rows behind, under an
 * organisation and envelopes of its own.
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  // Before anything imports the Prisma client, which reads DATABASE_URL.
  if (url) process.env.DATABASE_URL = url;
  return url;
});

// The events go through the append path (the lock, the policy, the hash);
// the org's signing key is not what is under test.
vi.mock('../crypto/org-key', () => ({
  getOrCreateOrgKey: async () => ({ keyId: 'integration-test-key' }),
  signHexWithKey: async (_key: unknown, hexHash: string) => `test-signature-${hexHash.slice(0, 16)}`,
}));
vi.mock('../webhooks/dispatch', () => ({ dispatchWebhooks: () => undefined }));

import { prisma } from '../prisma';
import { recordEnvelopeEvent, type EnvelopeEventType, type RecordEnvelopeEventArgs } from '../audit/envelope';
import { inheritedAttachmentFields, lastChangeOfHands } from './attachment-holder';

const run = randomUUID().slice(0, 8);
let orgId = '';
let userId = '';
let envelopeId = '';

const record = (type: EnvelopeEventType, over: Partial<RecordEnvelopeEventArgs> = {}) =>
  recordEnvelopeEvent({ envelopeId, type, ...over });
const seqOfLast = async (type: string) =>
  (await prisma.auditEvent.findFirst({ where: { envelopeId, type }, orderBy: { seq: 'desc' }, select: { seq: true } }))!.seq;
const upload = (recipientId: string, fieldId: string, sha256: string) =>
  record('recipient.attachment_uploaded', {
    actorRecipientId: recipientId, actorEmail: `${recipientId}@example.com`,
    data: { fieldId, filename: `${fieldId}.pdf`, sha256, sizeBytes: 3 },
  });
const sha = (c: string) => c.repeat(64);

describe.skipIf(!TEST_DATABASE_URL)('who uploaded a recipient attachment, against Postgres', () => {
  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `attachment-holder ${run}`, slug: `attachment-holder-${run}` } });
    const user = await prisma.user.create({ data: { email: `attachment-holder-${run}@example.com`, name: 'Attachment Holder' } });
    orgId = org.id;
    userId = user.id;
  });
  beforeEach(async () => {
    const envelope = await prisma.envelope.create({
      data: { orgId, createdById: userId, type: 'DOCUMENT', title: `attachment-holder ${run}` },
    });
    envelopeId = envelope.id;
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('finds the latest change of hands of a row: a reassignment, or a correction whose operation is replaceRecipient', async () => {
    expect(await lastChangeOfHands(prisma, envelopeId, 'r1')).toBeNull();
    // Corrections of other operations, and changes of another row, are not the row's change of hands.
    await record('envelope.corrected', { actorUserId: userId, actorRecipientId: 'r1', data: { operation: 'updateMessage', before: null, after: 'x' } });
    await record('envelope.corrected', { actorUserId: userId, actorRecipientId: 'r2', data: { operation: 'replaceRecipient', recipientId: 'r2' } });
    await record('recipient.reassigned', { actorRecipientId: 'r2', data: { fromEmail: 'a@example.com', toEmail: 'b@example.com' } });
    expect(await lastChangeOfHands(prisma, envelopeId, 'r1')).toBeNull();
    // An operation spelled only like it (a nested key, another value) does not match the JSON path either.
    await record('envelope.corrected', { actorUserId: userId, actorRecipientId: 'r1', data: { change: { operation: 'replaceRecipient' } } });
    await record('envelope.corrected', { actorUserId: userId, actorRecipientId: 'r1', data: { operation: 'replaceRecipients' } });
    expect(await lastChangeOfHands(prisma, envelopeId, 'r1')).toBeNull();

    await record('envelope.corrected', {
      actorUserId: userId, actorRecipientId: 'r1', data: { operation: 'replaceRecipient', recipientId: 'r1', from: {}, to: {} },
    });
    const replaced = await seqOfLast('envelope.corrected');
    expect(await lastChangeOfHands(prisma, envelopeId, 'r1')).toBe(replaced);

    await record('recipient.reassigned', { actorRecipientId: 'r1', data: { fromEmail: 'r1@example.com', toEmail: 'c@example.com' } });
    const reassigned = await seqOfLast('recipient.reassigned');
    expect(reassigned).toBeGreaterThan(replaced);
    expect(await lastChangeOfHands(prisma, envelopeId, 'r1')).toBe(reassigned);
    // Another envelope's chain is its own.
    expect(await lastChangeOfHands(prisma, 'no-such-envelope', 'r1')).toBeNull();
  });

  it('tells the files a row\'s current holder uploaded from those it inherited across a change of hands', async () => {
    const stored = [{ fieldId: 'f1', sha256: sha('a') }, { fieldId: 'f2', sha256: sha('b') }, { fieldId: 'f3', sha256: sha('c') }];
    // Before any change of hands every file is the holder's own, uploaded or not.
    await upload('r1', 'f1', sha('a'));
    expect(await inheritedAttachmentFields(prisma, envelopeId, 'r1', stored)).toEqual(new Set());

    await record('envelope.corrected', { actorUserId: userId, actorRecipientId: 'r1', data: { operation: 'replaceRecipient', recipientId: 'r1' } });
    // f1 was uploaded before it: inherited, like the two never recorded.
    expect(await inheritedAttachmentFields(prisma, envelopeId, 'r1', stored)).toEqual(new Set(['f1', 'f2', 'f3']));

    // The new holder uploads f2 (that very file), and another row uploads f3: only f2 becomes theirs.
    await upload('r1', 'f2', sha('b'));
    await upload('r2', 'f3', sha('c'));
    // An upload of other bytes to f1 does not make the stored f1 theirs.
    await upload('r1', 'f1', sha('d'));
    expect(await inheritedAttachmentFields(prisma, envelopeId, 'r1', stored)).toEqual(new Set(['f1', 'f3']));

    // A later reassignment hands everything on again.
    await record('recipient.reassigned', { actorRecipientId: 'r1', data: { fromEmail: 'r1@example.com', toEmail: 'e@example.com' } });
    expect(await inheritedAttachmentFields(prisma, envelopeId, 'r1', stored)).toEqual(new Set(['f1', 'f2', 'f3']));
    expect(await inheritedAttachmentFields(prisma, envelopeId, 'r1', [])).toEqual(new Set());
  });
});
