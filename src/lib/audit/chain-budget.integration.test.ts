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
 * 35,000 events, 60 MB), under an organisation and envelopes of its own. The
 * last test alone appends some 5,300 events one transaction at a time and
 * takes a minute or more.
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
// with; the chain's hashes and order are what is under test, not Ed25519.
// Verification never skips signatures, so the stand-in key "signs" with a
// mark derived from the hash, and the stand-in check accepts exactly that.
const signature = (hexHash: string) => `test-signature-${hexHash.slice(0, 16)}`;
vi.mock('../crypto/org-key', () => ({
  getOrCreateOrgKey: async () => ({ keyId: 'integration-test-key' }),
  signHexWithKey: async (_key: unknown, hexHash: string) => `test-signature-${hexHash.slice(0, 16)}`,
  getOrgVerifyKeys: async () => ({
    trusted: new Map([['integration-test-key', { keyId: 'integration-test-key', fingerprint: '', publicKey: new Uint8Array(32), publicKeyPem: '' }]]),
    untrusted: new Set(),
  }),
}));
vi.mock('./canonical', async (actual) => ({
  ...(await actual<typeof import('./canonical')>()),
  verifyHexSignature: async (args: { hexHash: string; hexSignature: string }) =>
    args.hexSignature === `test-signature-${args.hexHash.slice(0, 16)}`,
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
import { DEFAULT_ENVELOPE_MAX_FIELDS } from '../envelopes/field-caps';
import { claimForwardMails, queueForwardMails, settleForwardMail } from '../share/forward-retry';
import {
  CHAIN_APPEND_MAX,
  CHAIN_SEND_MAX,
  CHAIN_SIGNER_FLOOR,
  EVENT_FIXED_BYTES,
  EnvelopeChainFullError,
  EnvelopeEventBudgetError,
  FORWARDS_PER_DAY,
  ENVELOPE_MAX_RECIPIENTS,
  MAILS_RESERVED_PER_RECIPIENT,
  OTHER_EVENT_MAX_BYTES,
  SEAL_FAILED_MAX,
  SHARE_ADDRESSES_RECORDED,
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
  // An event the chain would record with a mark added counts as recorded.
  return (await admitEnvelopeEvent(prisma, { envelopeId, type, ...over }, head?.seq ?? 0, at)) !== false;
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

  it('finds the correction of a download (envelope.download_not_served) with the JSON filters Postgres runs, for its user and artifact only', async () => {
    // Each artifact as the download names it, and as its correction does (documents/serve.ts: the
    // download's data, or `artifact: 'sealed'` for the sealed file, whose download has none; plus `reason`).
    const artifacts: Array<{ download: Partial<RecordEnvelopeEventArgs>; notServed: Record<string, unknown> }> = [
      { download: {}, notServed: { artifact: 'sealed' } },
      { download: { data: { artifact: 'completion_certificate' } }, notServed: { artifact: 'completion_certificate' } },
      { download: { data: { itemId: 'i1', variant: 'original' } }, notServed: { itemId: 'i1', variant: 'original' } },
      { download: { data: { itemId: 'i1', variant: 'canonical' } }, notServed: { itemId: 'i1', variant: 'canonical' } },
    ];
    const now = () => new Date();
    for (const a of artifacts) await record('envelope.downloaded', { actorUserId: userId, ...a.download });
    // A repeat now is thinned, for every artifact.
    for (const a of artifacts) expect(await admitted('envelope.downloaded', { actorUserId: userId, ...a.download }, now())).toBe(false);

    // Corrections that are not this user's, or not this artifact's, withdraw nothing.
    await record('envelope.download_not_served', { actorUserId: 'another-user', data: { artifact: 'sealed', reason: 'busy' } });
    await record('envelope.download_not_served', { actorUserId: userId, data: { itemId: 'i1', variant: 'derived', reason: 'busy' } });
    await record('envelope.download_not_served', { actorUserId: userId, data: { itemId: 'i2', variant: 'original', reason: 'busy' } });
    for (const a of artifacts) expect(await admitted('envelope.downloaded', { actorUserId: userId, ...a.download }, now())).toBe(false);

    // Each artifact's own correction makes its next download a first again, and only its.
    for (const [i, a] of artifacts.entries()) {
      await record('envelope.download_not_served', { actorUserId: userId, data: { ...a.notServed, reason: 'gone' } });
      expect(await rows('envelope.download_not_served')).toHaveLength(4 + i);
      for (const [j, b] of artifacts.entries()) {
        expect(await admitted('envelope.downloaded', { actorUserId: userId, ...b.download }, now())).toBe(j <= i);
      }
    }
    // The corrected download recorded again: a repeat after it is thinned once more (the correction preceded it).
    await record('envelope.downloaded', { actorUserId: userId, ...artifacts[0]!.download });
    expect(await rows('envelope.downloaded')).toHaveLength(artifacts.length + 1);
    expect(await admitted('envelope.downloaded', { actorUserId: userId, ...artifacts[0]!.download }, now())).toBe(false);
    expect(await admitted('envelope.downloaded', { actorUserId: userId, ...artifacts[1]!.download }, now())).toBe(true);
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

  it('SECURITY: records a share link\'s first view from each address, a view per window, and marked views past its hundred addresses', async () => {
    // What src/app/share/[token]/page.tsx offers on every view.
    const view = (shareId: string, ipAddress: string, viewCount: number) =>
      record('envelope.share_viewed', { ipAddress, userAgent: 'Mozilla/5.0', data: { shareId, viewCount } });
    const stored = async (shareId: string) => (await rows('envelope.share_viewed')).filter((e) => (e.data as { shareId: string }).shareId === shareId);
    let views = 0;
    for (let i = 0; i < 3; i++) {
      await view('share-a', '198.51.100.7', ++views);
      await view('share-a', '203.0.113.9', ++views);
      await view('share-b', '198.51.100.7', ++views);
    }
    expect((await rows('envelope.share_viewed')).map((e) => [(e.data as { shareId: string }).shareId, e.ipAddress, (e.data as { newAddress?: boolean }).newAddress])).toEqual([
      ['share-a', '198.51.100.7', true], ['share-a', '203.0.113.9', true], ['share-b', '198.51.100.7', true],
    ]);
    // A known address: recorded when the link has not been for a window.
    const again = { ipAddress: '198.51.100.7', data: { shareId: 'share-a', viewCount: 99 } };
    expect(await admitted('envelope.share_viewed', again, new Date(Date.now() + 59 * 60_000))).toBe(false);
    expect(await admitted('envelope.share_viewed', again, new Date(Date.now() + 61 * 60_000))).toBe(true);
    // An address the proxy does not vouch for is no address: the link's window alone.
    expect(await admitted('envelope.share_viewed', { ipAddress: 'unknown', data: { shareId: 'share-a' } }, new Date())).toBe(false);

    // Rotating addresses: the link's hundred are each recorded, then one marked view a window.
    for (let i = 0; i < SHARE_ADDRESSES_RECORDED + 20; i++) await view('share-a', `2001:db8:0:${i.toString(16)}::1`, ++views);
    // One /64 is one viewer, however many of its addresses view.
    for (let i = 0; i < 20; i++) await view('share-b', `2001:db8:ffff:1::${i.toString(16)}`, ++views);
    expect(await stored('share-b')).toHaveLength(2);
    const a = await stored('share-a');
    expect(a.filter((e) => (e.data as { newAddress?: boolean }).newAddress)).toHaveLength(SHARE_ADDRESSES_RECORDED);
    expect(a.filter((e) => (e.data as { beyondAddressCap?: boolean }).beyondAddressCap)).toHaveLength(1);
    expect(a).toHaveLength(SHARE_ADDRESSES_RECORDED + 1);
    // A genuine new viewer past the cap: thinned within the window of the last marked view, recorded after it.
    const stranger = { ipAddress: '192.0.2.44', data: { shareId: 'share-a', viewCount: 1 } };
    expect(await admitEnvelopeEvent(prisma, { envelopeId, type: 'envelope.share_viewed', ...stranger }, views, new Date())).toBe(false);
    expect(await admitEnvelopeEvent(prisma, { envelopeId, type: 'envelope.share_viewed', ...stranger }, views, new Date(Date.now() + 61 * 60_000)))
      .toEqual({ data: { viewer: '192.0.2.44', beyondAddressCap: true } });
    // The other link is not affected.
    expect(await admitEnvelopeEvent(prisma, { envelopeId, type: 'envelope.share_viewed', ipAddress: '192.0.2.44', data: { shareId: 'share-b' } }, views, new Date()))
      .toEqual({ data: { viewer: '192.0.2.44', newAddress: true } });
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

  it('SECURITY: the worst chain the rules admit, in bytes as in events, still seals, and no signer was refused on the way', async () => {
    // Every text at its clamp, every `data` padded past its size (so it is cut to exactly its bound).
    const max = { userAgent: 'U'.repeat(512), ipAddress: '9'.repeat(64), actorName: 'n'.repeat(320) };
    const padded = (data: Record<string, unknown>) => ({ ...data, pad: 'p'.repeat(4000) });
    const holder = (r: number) => ({ actorRecipientId: `recipient-${r}`, actorEmail: `${'e'.repeat(300)}${r}@example.com` });

    // 1. Changes, through the append path, until the append ceiling in bytes refuses the next: corrections of the largest size a change may have.
    const message = 'm'.repeat(15_000);
    let changes = 0;
    for (;;) {
      try {
        await record('envelope.corrected', { actorUserId: userId, ...max, data: { operation: 'updateMessage', before: `${changes}${message}`, after: `${changes + 1}${message}` } });
        changes += 1;
      } catch (err) {
        expect(err).toBeInstanceOf(EnvelopeChainFullError);
        break;
      }
    }
    expect(changes).toBeGreaterThan(150);
    const afterChanges = await envelopeChainFootprint(prisma, envelopeId);
    expect(afterChanges.bytes).toBeGreaterThan(CHAIN_APPEND_MAX.bytes - 40_000);
    expect(afterChanges.bytes).toBeLessThanOrEqual(CHAIN_APPEND_MAX.bytes);

    // 2. Up to the signer floor with events that are not changes, each at the most such an event may measure (seeded: nothing decides on these).
    const filler = 'f'.repeat(OTHER_EVENT_MAX_BYTES - 512 - 512 - 64 - 320 - 320 - 64);
    await seedChain(CHAIN_SIGNER_FLOOR, () => ({
      type: 'envelope.downloaded', actorUserId: userId, actorEmail: 'e'.repeat(320), ...max, data: { itemId: filler, variant: 'original' },
    }));
    const atFloor = await envelopeChainFootprint(prisma, envelopeId);
    expect(atFloor.events).toBe(CHAIN_SIGNER_FLOOR);
    expect(atFloor.bytes / atFloor.events).toBeGreaterThan(OTHER_EVENT_MAX_BYTES - 32);

    // 3. From the signer floor, a whole signing at the caps on fields and recipients, through the append path:
    //    every decision the chain makes about a signer is made here, on a chain as full as it gets.
    const fields = DEFAULT_ENVELOPE_MAX_FIELDS;
    const recipients = ENVELOPE_MAX_RECIPIENTS;
    for (let r = 0; r < recipients; r++) {
      const who = { ...holder(r), ...max };
      // The invite and every link sent again (decided by assertReinviteAllowed), then one more, refused.
      for (let m = 0; m < MAILS_RESERVED_PER_RECIPIENT; m++) {
        await assertReinviteAllowed(envelopeId, who.actorRecipientId);
        await record(m === 0 ? 'email.failed' : 'email.sent', { ...who, actorUserId: userId, data: padded({ reminder: true, messageId: `m${m}` }) });
      }
      await expect(assertReinviteAllowed(envelopeId, who.actorRecipientId)).rejects.toBeInstanceOf(EnvelopeChainFullError);
      // Thinned types: each holder's first is recorded (a decision on the key's earlier events), a repeat is not.
      for (const type of ['recipient.access_code_locked', 'recipient.access_code_unlocked', 'recipient.opened'] as const) {
        await record(type, { ...who, data: padded({ lockouts: 1 }) });
        await record(type, { ...who, data: padded({ lockouts: 2 }) });
      }
      await record('recipient.consent_given', { ...who, data: padded({ disclosureVersion: 'v1' }) });
      for (let f = r; f < fields; f += recipients) {
        // The first upload to each ATTACHMENT field is taken on a full chain (a decision on the field's earlier uploads).
        await record('recipient.attachment_uploaded', { ...who, data: padded({ fieldId: `field-${f}`, recipientId: who.actorRecipientId, filename: 'x'.repeat(128), sha256: 'a'.repeat(64), sizeBytes: 10_485_760, mimeType: 'application/pdf' }) });
        await record('recipient.field_filled', { ...who, data: padded({ fieldId: `field-${f}`, type: 'ATTACHMENT' }) });
      }
      await record('recipient.signed', { ...who, data: padded({ hasTypedSignature: true }) });
      await record('envelope.advanced', { ...who, data: padded({ nextRecipientId: `recipient-${r + 1}` }) });
    }
    // A replacement upload is still a change, refused up here.
    await expect(record('recipient.attachment_uploaded', { ...holder(0), data: { fieldId: 'field-0', filename: 'again.pdf' } })).rejects.toBeInstanceOf(EnvelopeChainFullError);
    // Every seal attempt fails with a new cause, as often as the chain records; then it completes and seals.
    for (let i = 0; i < SEAL_FAILED_MAX + 10; i++) await record('envelope.seal_failed', { data: padded({ stage: 'build', reason: `cause-${i}` }) });
    await record('envelope.completed', { ...max, actorUserId: userId });

    const signing = (await rows()).filter((e) => e.seq > CHAIN_SIGNER_FLOOR);
    const count = (type: string) => signing.filter((e) => e.type === type).length;
    // Nothing a signer did was refused or left out; repeats were.
    expect(count('recipient.attachment_uploaded')).toBe(fields);
    expect(count('recipient.field_filled')).toBe(fields);
    expect(count('email.sent') + count('email.failed')).toBe(recipients * MAILS_RESERVED_PER_RECIPIENT);
    for (const type of ['recipient.access_code_locked', 'recipient.access_code_unlocked', 'recipient.opened', 'recipient.consent_given', 'recipient.signed', 'envelope.advanced']) {
      expect(count(type), type).toBe(recipients);
    }
    expect(count('envelope.seal_failed')).toBe(SEAL_FAILED_MAX);
    expect(signing).toHaveLength(2 * fields + (6 + MAILS_RESERVED_PER_RECIPIENT) * recipients + SEAL_FAILED_MAX + 1);
    // Each of them is as large as its type may be, and no larger.
    const largest = Math.max(...signing.map((e) => eventTextBytes({ ...e, data: (e.data ?? undefined) as Record<string, unknown> | undefined }) + EVENT_FIXED_BYTES));
    expect(largest).toBeLessThanOrEqual(OTHER_EVENT_MAX_BYTES);
    expect(largest).toBeGreaterThan(OTHER_EVENT_MAX_BYTES - 16);

    // 4. The chain is under the seal ceiling in both measures, close to it in bytes, and verifies.
    const ceiling = getChainSealMax();
    const end = await envelopeChainFootprint(prisma, envelopeId);
    expect(end.events).toBeLessThanOrEqual(ceiling.events);
    expect(end.events).toBe(CHAIN_SIGNER_FLOOR + signing.length);
    expect(end.bytes).toBeLessThanOrEqual(ceiling.bytes);
    expect(end.bytes).toBeGreaterThan(ceiling.bytes * 0.85);
    await expect(assertChainSealable(envelopeId)).resolves.toBeUndefined();
    await expect(verifyEnvelopeChain(envelopeId)).resolves.toEqual({ ok: true });
  }, 900_000);

  it('SECURITY: claims a forward\'s mails once: concurrent retries mail nobody twice, and a retry mails only those not reached', async () => {
    const addresses = Array.from({ length: 25 }, (_, i) => `${'x'.repeat(200)}${i}@example.com`);
    await queueForwardMails(prisma, { orgId, envelopeId, shareId: `share-${run}`, addresses });
    await queueForwardMails(prisma, { orgId, envelopeId, shareId: `other-${run}`, addresses: ['elsewhere@example.com'] });

    const claims = await Promise.all(Array.from({ length: 6 }, () => claimForwardMails({ envelopeId, shareId: `share-${run}` })));
    const claimed = claims.flat();
    expect(claimed.map((c) => c.toAddress).sort()).toEqual([...addresses].sort());
    expect(new Set(claimed.map((c) => c.id)).size).toBe(25);

    // Every fifth mail fails; a retry is offered exactly those, once.
    for (const [i, mail] of claimed.entries()) await settleForwardMail(mail.id, i % 5 !== 0);
    const failed = claimed.filter((_, i) => i % 5 === 0).map((c) => c.toAddress).sort();
    const retries = (await Promise.all(Array.from({ length: 4 }, () => claimForwardMails({ envelopeId, shareId: `share-${run}` })))).flat();
    expect(retries.map((c) => c.toAddress).sort()).toEqual(failed);
    for (const mail of retries) await settleForwardMail(mail.id, true);
    expect(await claimForwardMails({ envelopeId, shareId: `share-${run}` })).toEqual([]);
    // A claim nobody settled is not taken over at once, and is after its time.
    const other = await claimForwardMails({ envelopeId, shareId: `other-${run}` });
    expect(other.map((c) => c.toAddress)).toEqual(['elsewhere@example.com']);
    expect(await claimForwardMails({ envelopeId, shareId: `other-${run}` })).toEqual([]);
    expect(await claimForwardMails({ envelopeId, shareId: `other-${run}`, now: new Date(Date.now() + 10 * 60_000) })).toHaveLength(1);
  });
});
