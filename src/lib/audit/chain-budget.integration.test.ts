import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The audit chain's bounds against a real Postgres: the footprint query, the
 * queries that count a key's earlier events (JSON-path filters included),
 * and the chain lock under concurrent appends. chain-budget.test.ts covers
 * the rules themselves with these queries re-implemented in memory.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/audit/chain-budget.integration.test.ts
 *
 * Use a throwaway database: audit events cannot be deleted (the table is
 * append-only by trigger), so every run leaves its rows behind, under an
 * organisation and envelopes of its own.
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  // Before anything imports the Prisma client, which reads DATABASE_URL.
  if (url) process.env.DATABASE_URL = url;
  return url;
});

// The org's signing key lives in a key directory this test has no business
// with; the chain's hashes and order are what is under test, not signatures.
vi.mock('../crypto/org-key', () => ({
  getOrCreateOrgKey: async () => ({ keyId: 'integration-test-key' }),
  signHexWithKey: async (_key: unknown, hexHash: string) => `test-signature-${hexHash.slice(0, 16)}`,
}));
vi.mock('../webhooks/dispatch', () => ({ dispatchWebhooks: () => undefined }));

import { prisma } from '../prisma';
import { recordEnvelopeEvent, type EnvelopeEventType, type RecordEnvelopeEventArgs } from './envelope';
import { GENESIS_PREV_HASH } from './canonical';
import {
  CHAIN_APPEND_MAX,
  EVENT_FIXED_BYTES,
  EnvelopeChainFullError,
  EnvelopeEventBudgetError,
  admitEnvelopeEvent,
  assertChainOpenForChange,
  assertChainSealable,
  assertForwardAllowed,
  envelopeChainFootprint,
  eventTextBytes,
} from './chain-budget';

const run = randomUUID().slice(0, 8);
const HOUR = 3_600_000;
let orgId = '';
let userId = '';
let envelopeId = '';

const rows = (type?: string) =>
  prisma.auditEvent.findMany({ where: { envelopeId, ...(type ? { type } : {}) }, orderBy: { seq: 'asc' } });
const record = (type: EnvelopeEventType, over: Partial<RecordEnvelopeEventArgs> = {}) =>
  recordEnvelopeEvent({ envelopeId, type, ...over });
const alice = { actorRecipientId: 'r1', actorEmail: 'alice@example.com' };
/** Whether the chain would take `args` at `at`, as an append under the lock decides it. */
async function admitted(type: EnvelopeEventType, over: Partial<RecordEnvelopeEventArgs>, at: Date): Promise<boolean> {
  const head = await prisma.auditEvent.findFirst({ where: { envelopeId }, orderBy: { seq: 'desc' }, select: { seq: true } });
  return admitEnvelopeEvent(prisma, { envelopeId, type, ...over }, head?.seq ?? 0, at);
}
/** Make the chain `events` long: one row carrying that `seq` (rows can be inserted, never changed). */
async function seedChain(events: number): Promise<void> {
  await prisma.auditEvent.create({
    data: {
      envelopeId, seq: events, type: 'envelope.field_added', prevHash: 'seed', signature: 'seed', signedByKeyId: 'seed',
      eventHash: `seed-${randomUUID()}`,
    },
  });
}

describe.skipIf(!TEST_DATABASE_URL)('the audit chain against Postgres', () => {
  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `chain-budget ${run}`, slug: `chain-budget-${run}` } });
    const user = await prisma.user.create({ data: { email: `chain-budget-${run}@example.com`, name: 'Chain Budget' } });
    orgId = org.id;
    userId = user.id;
  });
  beforeEach(async () => {
    const envelope = await prisma.envelope.create({
      data: { orgId, createdById: userId, type: 'DOCUMENT', title: `chain-budget ${run}` },
    });
    envelopeId = envelope.id;
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('measures a chain with one aggregate query, close to what each event measured when appended', async () => {
    const events: Array<Partial<RecordEnvelopeEventArgs>> = [
      { actorUserId: userId, userAgent: 'A'.repeat(100), ipAddress: '203.0.113.9' },
      { ...alice, actorName: 'Alice Ünïcode', userAgent: 'Mozilla/5.0', data: { fieldId: 'f1', type: 'TEXT' } },
      { actorUserId: userId, data: { note: 'é'.repeat(50), nested: { a: [1, 2, 3] } } },
    ];
    for (const e of events) await record('envelope.field_added', e);

    const footprint = await envelopeChainFootprint(prisma, envelopeId);
    const inJs = events.reduce((n, e) => n + eventTextBytes(e), 0) + events.length * EVENT_FIXED_BYTES;

    expect(footprint.events).toBe(3);
    // Postgres prints jsonb with a space after each colon and comma, and a
    // JSON null as four characters: a little more than JSON.stringify, never less.
    expect(footprint.bytes).toBeGreaterThanOrEqual(inJs);
    expect(footprint.bytes).toBeLessThan(inJs + 64);
    await expect(assertChainSealable(envelopeId)).resolves.toBeUndefined();
    expect(await envelopeChainFootprint(prisma, 'no-such-envelope')).toEqual({ events: 0, bytes: 0 });
  });

  it('SECURITY: serializes concurrent appends: one unbroken chain, no seq used twice', async () => {
    await Promise.all(
      Array.from({ length: 12 }, (_, i) => record('envelope.field_added', { actorUserId: userId, data: { fieldId: `f${i}` } })),
    );

    const chain = await rows();
    expect(chain.map((e) => e.seq)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    let prev = GENESIS_PREV_HASH;
    for (const e of chain) {
      expect(e.prevHash).toBe(prev);
      prev = e.eventHash;
    }
  });

  it('SECURITY: decides a repeat under the lock: concurrent identical requests add one event', async () => {
    await Promise.all(Array.from({ length: 10 }, () => record('recipient.opened', { ...alice, userAgent: 'U'.repeat(4000) })));
    await Promise.all(Array.from({ length: 10 }, () => record('envelope.downloaded', { actorUserId: userId })));
    await Promise.all(
      Array.from({ length: 10 }, () => record('envelope.downloaded', { actorUserId: userId, data: { itemId: 'i1', variant: 'original' } })),
    );

    const chain = await rows();
    expect(chain.map((e) => e.type)).toEqual(['recipient.opened', 'envelope.downloaded', 'envelope.downloaded']);
    expect(chain[0]!.userAgent).toBe('U'.repeat(512));
    expect(chain.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it('keys a download by user and artifact, with the JSON filters Postgres runs', async () => {
    const artifacts: Array<Partial<RecordEnvelopeEventArgs>> = [
      {}, // the sealed PDF: no data
      { data: { artifact: 'completion_certificate' } },
      { data: { itemId: 'i1', variant: 'original' } },
      { data: { itemId: 'i1', variant: 'canonical' } },
      { data: { itemId: 'i2', variant: 'original' } },
    ];
    for (let round = 0; round < 3; round++) {
      for (const a of artifacts) await record('envelope.downloaded', { actorUserId: userId, ...a });
    }
    expect(await rows('envelope.downloaded')).toHaveLength(artifacts.length);

    // Another user's first of each is recorded.
    for (const a of artifacts) await record('envelope.downloaded', { actorUserId: 'another-user', ...a });
    expect(await rows('envelope.downloaded')).toHaveLength(2 * artifacts.length);

    // Each key's window is its own: closed ten minutes on, open two hours on.
    for (const a of artifacts) {
      const args = { actorUserId: userId, ...a };
      expect(await admitted('envelope.downloaded', args, new Date(Date.now() + 10 * 60_000))).toBe(false);
      expect(await admitted('envelope.downloaded', args, new Date(Date.now() + 2 * HOUR))).toBe(true);
    }
    // A user and an artifact not seen yet.
    expect(await admitted('envelope.downloaded', { actorUserId: userId, data: { itemId: 'i3', variant: 'original' } }, new Date())).toBe(true);
  });

  it('keys a view by the holder of the recipient row, and a share view by its link', async () => {
    for (let i = 0; i < 3; i++) {
      await record('recipient.opened', alice);
      await record('recipient.opened', { actorRecipientId: 'r1', actorEmail: 'mallory@example.com' });
      await record('recipient.opened', { actorRecipientId: 'r2', actorEmail: 'alice@example.com' });
      await record('envelope.share_viewed', { data: { shareId: 'share-a', viewCount: i + 1 } });
      await record('envelope.share_viewed', { data: { shareId: 'share-b', viewCount: i + 1 } });
    }
    expect(await rows('recipient.opened')).toHaveLength(3);
    expect(await rows('envelope.share_viewed')).toHaveLength(2);
    expect(await admitted('recipient.opened', alice, new Date(Date.now() + 61 * 60_000))).toBe(true);
    expect(await admitted('envelope.share_viewed', { data: { shareId: 'share-a' } }, new Date(Date.now() + 30 * 60_000))).toBe(false);
  });

  it('records a seal failure whose cause changed, comparing the stored JSON whatever its key order', async () => {
    const busy = { stage: 'build', reason: 'worker_busy' };
    const pages = { stage: 'build', reason: 'pdf_too_complex', limit: 'pages', message: 'PDF has more than 2000 pages' };
    await record('envelope.seal_failed', { data: busy });
    await record('envelope.seal_failed', { data: { reason: 'worker_busy', stage: 'build' } });
    await record('envelope.seal_failed', { data: pages });
    await record('envelope.seal_failed', { data: { message: pages.message, limit: 'pages', reason: pages.reason, stage: 'build' } });
    await record('envelope.seal_failed', { data: busy });

    expect((await rows('envelope.seal_failed')).map((e) => (e.data as { reason: string }).reason)).toEqual([
      'worker_busy', 'pdf_too_complex', 'worker_busy',
    ]);
  });

  it('counts a recipient\'s comments per holder and a row\'s reassignments since the sender replaced it', async () => {
    for (let i = 0; i < 50; i++) await record('comment.added', { ...alice, data: { commentId: `c${i}`, preview: 'hello' } });
    await expect(record('comment.added', alice)).rejects.toBeInstanceOf(EnvelopeEventBudgetError);
    await record('comment.added', { actorRecipientId: 'r1', actorEmail: 'mallory@example.com' });
    await record('comment.added', { actorUserId: userId });
    expect(await rows('comment.added')).toHaveLength(52);

    for (let i = 0; i < 5; i++) await record('recipient.reassigned', { actorRecipientId: 'r1', data: { toEmail: `m${i}@example.com` } });
    await expect(record('recipient.reassigned', { actorRecipientId: 'r1' })).rejects.toBeInstanceOf(EnvelopeEventBudgetError);
    // Another correction does not reset the count; the sender's replacement of this row does.
    await record('envelope.corrected', { actorUserId: userId, actorRecipientId: 'r1', data: { operation: 'updateMessage' } });
    await expect(record('recipient.reassigned', { actorRecipientId: 'r1' })).rejects.toBeInstanceOf(EnvelopeEventBudgetError);
    await record('envelope.corrected', { actorUserId: userId, actorRecipientId: 'r1', data: { operation: 'replaceRecipient' } });
    await record('recipient.reassigned', { actorRecipientId: 'r1' });
    expect(await rows('recipient.reassigned')).toHaveLength(6);
  });

  it('SECURITY: at the append ceiling refuses changes, and still takes what a signer needs to finish', async () => {
    await record('recipient.attachment_uploaded', { actorRecipientId: 'r1', data: { fieldId: 'f-early', filename: 'a.pdf' } });
    await seedChain(CHAIN_APPEND_MAX.events);

    await expect(record('envelope.corrected', { actorUserId: userId, data: { operation: 'updateMessage' } }))
      .rejects.toBeInstanceOf(EnvelopeChainFullError);
    await expect(record('comment.added', { actorUserId: userId })).rejects.toBeInstanceOf(EnvelopeChainFullError);
    await expect(assertChainOpenForChange(envelopeId)).rejects.toBeInstanceOf(EnvelopeChainFullError);
    await expect(assertForwardAllowed(envelopeId)).rejects.toBeInstanceOf(EnvelopeChainFullError);
    // A replacement upload is a change; the first upload to another field is not.
    await expect(record('recipient.attachment_uploaded', { actorRecipientId: 'r1', data: { fieldId: 'f-early', filename: 'b.pdf' } }))
      .rejects.toBeInstanceOf(EnvelopeChainFullError);
    await record('recipient.attachment_uploaded', { actorRecipientId: 'r1', data: { fieldId: 'f-late', filename: 'c.pdf' } });
    await record('recipient.opened', alice);
    await record('recipient.field_filled', { ...alice, data: { fieldId: 'f-late', type: 'ATTACHMENT' } });
    await record('recipient.signed', alice);

    const after = (await rows()).filter((e) => e.seq > CHAIN_APPEND_MAX.events);
    expect(after.map((e) => e.type)).toEqual([
      'recipient.attachment_uploaded', 'recipient.opened', 'recipient.field_filled', 'recipient.signed',
    ]);
    expect(after.map((e) => e.seq)).toEqual([1, 2, 3, 4].map((n) => CHAIN_APPEND_MAX.events + n));
    // A repeat is left out here even after its window.
    expect(await admitted('recipient.opened', alice, new Date(Date.now() + 48 * HOUR))).toBe(false);
  });
});
