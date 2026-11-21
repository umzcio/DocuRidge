import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The audit chain's bounds against a real Postgres: real chains of real
 * length, the footprint in events and bytes, every query that counts a
 * key's earlier events (JSON-path filters included), each threshold up to
 * the seal ceiling, and the chain lock under concurrent appends.
 * chain-budget.test.ts covers the rules themselves with these queries
 * re-implemented in memory.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/audit/chain-budget.integration.test.ts
 *
 * Use a throwaway database: audit events cannot be deleted (the table is
 * append-only by trigger), so every run leaves its rows behind (about
 * 25,000 events), under an organisation and envelopes of its own.
 *
 * Every event in these chains is a real row with the hash the append path
 * would give it. Events under test go through the append path itself
 * (`recordEnvelopeEvent`: the lock, the policy, the hash). The thousands of
 * rows that only make a chain long are written by `seedChain`, a bulk insert
 * that computes the same hashes in the same order, because 10,000 appends
 * of several statements each would take minutes; each seeded chain is then
 * verified end to end by `verifyEnvelopeChain`, so a seeding mistake fails
 * the test instead of passing it.
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  // Before anything imports the Prisma client, which reads DATABASE_URL.
  if (url) process.env.DATABASE_URL = url;
  return url;
});

// The org's signing key lives in a key directory this test has no business
// with; the chain's hashes and order are what is under test, not signatures
// (verification falls back to hashes alone for an org with no key).
const signature = (hexHash: string) => `test-signature-${hexHash.slice(0, 16)}`;
vi.mock('../crypto/org-key', () => ({
  getOrCreateOrgKey: async () => ({ keyId: 'integration-test-key' }),
  signHexWithKey: async (_key: unknown, hexHash: string) => `test-signature-${hexHash.slice(0, 16)}`,
  getOrgKeyForVerify: async () => null,
  verifyHexSignature: async () => true,
}));
vi.mock('../webhooks/dispatch', () => ({ dispatchWebhooks: () => undefined }));

import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import {
  recordEnvelopeEvent,
  verifyEnvelopeChain,
  verifyEnvelopeChainPaged,
  type EnvelopeEventType,
  type RecordEnvelopeEventArgs,
} from './envelope';
import { GENESIS_PREV_HASH, hashAuditEventBody } from './canonical';
import {
  CHAIN_APPEND_MAX,
  CHAIN_SEND_MAX,
  CHAIN_SIGNER_FLOOR,
  EVENT_FIXED_BYTES,
  EnvelopeChainFullError,
  EnvelopeEventBudgetError,
  FORWARDS_PER_DAY,
  MAILS_RESERVED_PER_RECIPIENT,
  SHARE_VIEWER_FIRSTS_PER_DAY,
  admitEnvelopeEvent,
  assertBulkResendAllowed,
  assertChainSealable,
  assertChainSendable,
  assertReinviteAllowed,
  envelopeChainFootprint,
  eventTextBytes,
  getChainSealMax,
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

type Seeded = Pick<RecordEnvelopeEventArgs, 'actorUserId' | 'actorRecipientId' | 'actorEmail' | 'actorName' | 'ipAddress' | 'userAgent' | 'data'> & {
  type: EnvelopeEventType;
};

/**
 * Lengthen the chain to `length` events with real rows, each hashed after
 * the one before as the append path does, written in bulk. `make` gives the
 * event for a `seq`; the default is the builder adding a field. Stamped two
 * days back, so no window of the thinning rules sees them as recent.
 */
async function seedChain(length: number, make: (seq: number) => Seeded = (seq) => ({
  type: 'envelope.field_added', actorUserId: userId, data: { fieldId: `field-${seq}`, type: 'TEXT', page: 1, recipientId: 'r1' },
})): Promise<void> {
  const head = await prisma.auditEvent.findFirst({ where: { envelopeId }, orderBy: { seq: 'desc' }, select: { seq: true, eventHash: true } });
  let prev = head?.eventHash ?? GENESIS_PREV_HASH;
  const createdAt = new Date(Date.now() - 48 * HOUR);
  let batch: Prisma.AuditEventCreateManyInput[] = [];
  for (let seq = (head?.seq ?? 0) + 1; seq <= length; seq++) {
    const e = make(seq);
    const body = {
      envelopeId, seq, type: e.type, actorUserId: e.actorUserId ?? null, actorRecipientId: e.actorRecipientId ?? null,
      actorEmail: e.actorEmail ?? null, actorName: e.actorName ?? null, ipAddress: e.ipAddress ?? null,
      userAgent: e.userAgent ?? null, data: e.data ?? null, prevHash: prev,
    };
    const eventHash = await hashAuditEventBody(body);
    batch.push({
      ...body, data: body.data ? (body.data as Prisma.InputJsonValue) : Prisma.JsonNull,
      eventHash, signature: signature(eventHash), signedByKeyId: 'integration-test-key', createdAt,
    });
    prev = eventHash;
    if (batch.length === 1000 || seq === length) {
      await prisma.auditEvent.createMany({ data: batch });
      batch = [];
    }
  }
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
    await expect(verifyEnvelopeChain(envelopeId)).resolves.toEqual({ ok: true });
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

  it('SECURITY: counts the day\'s forwards under the lock: concurrent forwards cannot pass the number together', async () => {
    const forwards = (n: number) => Promise.allSettled(
      Array.from({ length: n }, () =>
        record('envelope.forwarded', { actorUserId: userId, data: { recipientCount: 1, expiresAt: new Date().toISOString() } })),
    );
    // Two bursts (so the connection pool is not what limits them); the second straddles the day's number.
    const outcomes = [...(await forwards(FORWARDS_PER_DAY - 6)), ...(await forwards(12))];
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(FORWARDS_PER_DAY);
    for (const o of outcomes) if (o.status === 'rejected') expect(o.reason).toBeInstanceOf(EnvelopeEventBudgetError);
    expect(await rows('envelope.forwarded')).toHaveLength(FORWARDS_PER_DAY);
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

  it('keys a signing-link view by the holder of the recipient row', async () => {
    for (let i = 0; i < 3; i++) {
      await record('recipient.opened', alice);
      await record('recipient.opened', { actorRecipientId: 'r1', actorEmail: 'mallory@example.com' });
      await record('recipient.opened', { actorRecipientId: 'r2', actorEmail: 'alice@example.com' });
    }
    expect(await rows('recipient.opened')).toHaveLength(3);
    expect(await admitted('recipient.opened', alice, new Date(Date.now() + 61 * 60_000))).toBe(true);
    expect(await admitted('recipient.opened', alice, new Date(Date.now() + 30 * 60_000))).toBe(false);
  });

  it('SECURITY: records a share link\'s views by link and address, from the last RECORDED view, as the page offers them', async () => {
    // What src/app/share/[token]/page.tsx records on every view.
    const view = (shareId: string, ipAddress: string, viewCount: number) =>
      record('envelope.share_viewed', { ipAddress, userAgent: 'Mozilla/5.0', data: { shareId, viewCount } });
    let views = 0;
    for (let i = 0; i < 3; i++) {
      await view('share-a', '198.51.100.7', ++views);
      await view('share-a', '203.0.113.9', ++views);
      await view('share-b', '198.51.100.7', ++views);
    }
    expect((await rows('envelope.share_viewed')).map((e) => [(e.data as { shareId: string }).shareId, e.ipAddress])).toEqual([
      ['share-a', '198.51.100.7'], ['share-a', '203.0.113.9'], ['share-b', '198.51.100.7'],
    ]);
    const again = { ipAddress: '198.51.100.7', data: { shareId: 'share-a', viewCount: 99 } };
    expect(await admitted('envelope.share_viewed', again, new Date(Date.now() + 59 * 60_000))).toBe(false);
    expect(await admitted('envelope.share_viewed', again, new Date(Date.now() + 61 * 60_000))).toBe(true);

    // Addresses are the viewer's to choose: a link takes so many a day, then thins new ones by its own window.
    for (let i = 0; i < SHARE_VIEWER_FIRSTS_PER_DAY + 15; i++) await view('share-a', `2001:db8::${i.toString(16)}`, ++views);
    const recorded = (await rows('envelope.share_viewed')).filter((e) => (e.data as { shareId: string }).shareId === 'share-a');
    expect(recorded).toHaveLength(SHARE_VIEWER_FIRSTS_PER_DAY);
    const stranger = { ipAddress: '192.0.2.44', data: { shareId: 'share-a', viewCount: 1 } };
    expect(await admitted('envelope.share_viewed', stranger, new Date())).toBe(false);
    expect(await admitted('envelope.share_viewed', stranger, new Date(Date.now() + 61 * 60_000))).toBe(true);
    // The other link is not affected.
    expect(await admitted('envelope.share_viewed', { ipAddress: '192.0.2.44', data: { shareId: 'share-b' } }, new Date())).toBe(true);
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
    // The shapes the app records (comments/service.ts, lifecycle.ts reassignRecipient, the correction action).
    const comment = (actor: Partial<RecordEnvelopeEventArgs>, i: number) =>
      record('comment.added', { ...actor, actorName: 'Commenter', data: { commentId: `c${i}`, preview: 'hello' } });
    const reassign = (i: number) => record('recipient.reassigned', {
      actorRecipientId: 'r1', ipAddress: '203.0.113.9', userAgent: 'Mozilla/5.0',
      data: { fromEmail: `m${i - 1}@example.com`, fromName: 'From', toEmail: `m${i}@example.com`, toName: 'To', reason: null },
    });
    for (let i = 0; i < 50; i++) await comment(alice, i);
    await expect(comment(alice, 50)).rejects.toBeInstanceOf(EnvelopeEventBudgetError);
    await comment({ actorRecipientId: 'r1', actorEmail: 'mallory@example.com' }, 51);
    await comment({ actorUserId: userId, actorEmail: 'sender@example.com' }, 52);
    expect(await rows('comment.added')).toHaveLength(52);

    for (let i = 1; i <= 5; i++) await reassign(i);
    await expect(reassign(6)).rejects.toBeInstanceOf(EnvelopeEventBudgetError);
    // Another correction does not reset the count; the sender's replacement of this row does.
    await record('envelope.corrected', { actorUserId: userId, data: { operation: 'updateMessage', before: null, after: 'Please sign' } });
    await expect(reassign(6)).rejects.toBeInstanceOf(EnvelopeEventBudgetError);
    await record('envelope.corrected', {
      actorUserId: userId, actorRecipientId: 'r1',
      data: { operation: 'replaceRecipient', recipientId: 'r1', from: { name: 'To', email: 'm5@example.com' }, to: { name: 'Bob', email: 'bob@example.com' } },
    });
    await reassign(6);
    expect(await rows('recipient.reassigned')).toHaveLength(6);
  });

  it('SECURITY: at the append ceiling, a chain of that many real events refuses changes and still takes what a signer needs', async () => {
    await record('recipient.attachment_uploaded', {
      actorRecipientId: 'r1', data: { fieldId: 'f-early', recipientId: 'r1', filename: 'a.pdf', sha256: 'a'.repeat(64), sizeBytes: 10, mimeType: 'application/pdf' },
    });
    await seedChain(CHAIN_APPEND_MAX.events);
    // The chain is what it claims to be: that many events, each hashed after the last.
    expect((await envelopeChainFootprint(prisma, envelopeId)).events).toBe(CHAIN_APPEND_MAX.events);
    await expect(verifyEnvelopeChain(envelopeId)).resolves.toEqual({ ok: true });

    await expect(record('envelope.corrected', { actorUserId: userId, data: { operation: 'updateMessage', before: null, after: 'x' } }))
      .rejects.toBeInstanceOf(EnvelopeChainFullError);
    await expect(record('comment.added', { actorUserId: userId, data: { commentId: 'c1', preview: 'x' } })).rejects.toBeInstanceOf(EnvelopeChainFullError);
    await expect(record('envelope.forwarded', { actorUserId: userId, data: { recipientCount: 1 } })).rejects.toBeInstanceOf(EnvelopeChainFullError);
    // A replacement upload is a change; the first upload to another field is not.
    const upload = (fieldId: string) => record('recipient.attachment_uploaded', {
      actorRecipientId: 'r1', data: { fieldId, recipientId: 'r1', filename: 'b.pdf', sha256: 'b'.repeat(64), sizeBytes: 10, mimeType: 'application/pdf' },
    });
    await expect(upload('f-early')).rejects.toBeInstanceOf(EnvelopeChainFullError);
    await upload('f-late');
    await record('recipient.opened', alice);
    await record('recipient.field_filled', { ...alice, data: { fieldId: 'f-late', type: 'ATTACHMENT' } });
    await record('recipient.signed', { ...alice, data: { hasDrawnSignature: false, hasTypedSignature: true, hasDrawnInitials: false, hasTypedInitials: false } });

    const after = (await rows()).filter((e) => e.seq > CHAIN_APPEND_MAX.events);
    expect(after.map((e) => e.type)).toEqual([
      'recipient.attachment_uploaded', 'recipient.opened', 'recipient.field_filled', 'recipient.signed',
    ]);
    expect(after.map((e) => e.seq)).toEqual([1, 2, 3, 4].map((n) => CHAIN_APPEND_MAX.events + n));
    // A repeat is left out here even after its window.
    expect(await admitted('recipient.opened', alice, new Date(Date.now() + 48 * HOUR))).toBe(false);

    // A pending signer can still be sent a link: a fixed number of mails per row, then no more.
    for (let i = 0; i < MAILS_RESERVED_PER_RECIPIENT; i++) {
      await assertReinviteAllowed(envelopeId, 'r2');
      await record(i === 0 ? 'email.failed' : 'email.sent', {
        actorUserId: userId, actorRecipientId: 'r2', actorEmail: 'bob@example.com', data: { reminder: true, messageId: `m${i}` },
      });
    }
    await expect(assertReinviteAllowed(envelopeId, 'r2')).rejects.toBeInstanceOf(EnvelopeChainFullError);
    // A resend to all pending signers mails those with a reserved mail left, marked so its uses can be counted.
    const grant = await assertBulkResendAllowed(envelopeId, ['r2', 'r3', 'r4']);
    expect(grant).toEqual({ recipientIds: ['r3', 'r4'], eventData: { bulkResend: true } });
    for (let use = 0; use < 3; use++) {
      for (const row of grant.recipientIds) {
        await record('email.sent', { actorUserId: userId, actorRecipientId: row, data: { ...grant.eventData, messageId: `b${use}` } });
      }
    }
    await expect(assertBulkResendAllowed(envelopeId, ['r3', 'r4'])).rejects.toBeInstanceOf(EnvelopeEventBudgetError);
    await expect(verifyEnvelopeChain(envelopeId)).resolves.toEqual({ ok: true });
  }, 120_000);

  it('SECURITY: the append ceiling in bytes: a short chain of large changes refuses the next change, and nothing a signer needs', async () => {
    // 240 corrections of a 26 KB message: over 6 MiB in a chain a fraction of the event ceiling long.
    const big = 'm'.repeat(13_000);
    await seedChain(240, (seq) => ({
      type: 'envelope.corrected', actorUserId: userId, data: { operation: 'updateMessage', before: `${seq}${big}`, after: `${seq + 1}${big}` },
    }));
    const footprint = await envelopeChainFootprint(prisma, envelopeId);
    expect(footprint.events).toBe(240);
    expect(footprint.bytes).toBeGreaterThan(CHAIN_APPEND_MAX.bytes);
    expect(footprint.bytes).toBeGreaterThanOrEqual(240 * (2 * 13_000 + EVENT_FIXED_BYTES));
    await expect(verifyEnvelopeChain(envelopeId)).resolves.toEqual({ ok: true });

    await expect(record('envelope.corrected', { actorUserId: userId, data: { operation: 'updateMessage', before: 'a', after: 'b' } }))
      .rejects.toBeInstanceOf(EnvelopeChainFullError);
    await expect(record('comment.added', { ...alice, data: { commentId: 'c1', preview: 'x' } })).rejects.toBeInstanceOf(EnvelopeChainFullError);
    // The byte ceiling is for changes: what a signer does, and a reminder's mail, are small and counted in events.
    await record('recipient.opened', alice);
    await record('recipient.signed', alice);
    await expect(assertReinviteAllowed(envelopeId, 'r1')).resolves.toBeUndefined();
    expect((await rows()).slice(-2).map((e) => e.type)).toEqual(['recipient.opened', 'recipient.signed']);
    // Such a draft is not sent; such a sent envelope still seals.
    await expect(assertChainSendable(envelopeId)).rejects.toMatchObject({ stage: 'send' });
    await expect(assertChainSealable(envelopeId)).resolves.toBeUndefined();
  }, 120_000);

  it('SECURITY: refuses to send a draft over the send ceiling in events', async () => {
    await seedChain(CHAIN_SEND_MAX.events);
    await expect(assertChainSendable(envelopeId)).resolves.toBeUndefined();
    await record('envelope.field_added', { actorUserId: userId, data: { fieldId: 'one-more' } });
    await expect(assertChainSendable(envelopeId)).rejects.toMatchObject({ stage: 'send', code: 'audit_chain_too_large' });
  }, 120_000);

  it('SECURITY: at the signer floor, a user\'s first download is refused (the routes answer 409), a signer still finishes, and a sealed envelope serves again', async () => {
    await record('envelope.downloaded', { actorUserId: 'early-user', data: { itemId: 'i1', variant: 'original' } });
    await seedChain(CHAIN_SIGNER_FLOOR);
    expect((await envelopeChainFootprint(prisma, envelopeId)).events).toBe(CHAIN_SIGNER_FLOOR);

    const download = { actorUserId: userId, data: { itemId: 'i1', variant: 'original' } };
    await expect(record('envelope.downloaded', download)).rejects.toThrow(/cannot be recorded and is not served/);
    await expect(record('envelope.verified', { actorUserId: userId, data: { verification: { ok: true } } })).rejects.toBeInstanceOf(EnvelopeChainFullError);
    // A clone is never refused, and a user who was recorded before is not refused a repeat (it is left out).
    await expect(record('envelope.cloned', { actorUserId: userId, data: { newEnvelopeId: 'x' } })).resolves.toBeUndefined();
    await expect(record('envelope.downloaded', { actorUserId: 'early-user', data: { itemId: 'i1', variant: 'original' } })).resolves.toBeUndefined();
    expect((await rows()).filter((e) => e.seq > CHAIN_SIGNER_FLOOR)).toHaveLength(0);

    // Everything a signer does to finish is recorded.
    const signing: EnvelopeEventType[] = ['recipient.opened', 'recipient.consent_given', 'recipient.field_filled', 'recipient.signed', 'envelope.completed'];
    for (const type of signing) await record(type, { ...alice, data: { fieldId: 'f1' } });
    expect((await rows()).filter((e) => e.seq > CHAIN_SIGNER_FLOOR).map((e) => e.type)).toEqual(signing);

    // Once sealed, nothing depends on the chain's length: the download is recorded and served.
    const file = await prisma.documentFile.create({
      data: { orgId, storagePath: `sealed/${run}-${envelopeId}.pdf`, mimeType: 'application/pdf', sizeBytes: 1, sha256: 'c'.repeat(64) },
    });
    await prisma.sealedDocument.create({ data: { envelopeId, documentFileId: file.id, manifestJson: {}, chainHeadHash: 'd'.repeat(64) } });
    await record('envelope.downloaded', download);
    await record('envelope.forwarded', { actorUserId: userId, data: { recipientCount: 1 } });
    expect((await rows()).slice(-2).map((e) => e.type)).toEqual(['envelope.downloaded', 'envelope.forwarded']);
    await expect(verifyEnvelopeChain(envelopeId)).resolves.toEqual({ ok: true });
  }, 120_000);

  it('SECURITY: seals a chain of exactly the seal ceiling\'s real events, read back a page at a time, and refuses one event more', async () => {
    const ceiling = getChainSealMax();
    await seedChain(ceiling.events);
    const footprint = await envelopeChainFootprint(prisma, envelopeId);
    expect(footprint.events).toBe(ceiling.events);
    expect(footprint.bytes).toBeLessThan(ceiling.bytes);
    await expect(assertChainSealable(envelopeId)).resolves.toBeUndefined();

    // The whole chain verifies, read in pages through its head.
    const verified = await verifyEnvelopeChainPaged(envelopeId);
    expect(verified.verification).toEqual({ ok: true });
    expect(verified.length).toBe(ceiling.events);
    expect(verified.head?.seq).toBe(ceiling.events);

    // One more event (a signer's, which is never refused) and the seal is.
    await record('recipient.signed', alice);
    await expect(assertChainSealable(envelopeId)).rejects.toMatchObject({ stage: 'seal', footprint: { events: ceiling.events + 1 } });
  }, 180_000);
});
