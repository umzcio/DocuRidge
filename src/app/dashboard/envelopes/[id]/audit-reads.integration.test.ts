import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The envelope page's reads of the audit chain, and the bound on a
 * template's chain, against Postgres: on a chain thousands of events long
 * the page reads a page of events, one hash or one event; the last resend
 * read with three bounded queries is the one `lastResend` finds in the whole
 * chain; a template's public-form changes stop at their limits (a withdrawal
 * of a live form excepted); and a template id is not an envelope page's.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run 'src/app/dashboard/envelopes/[id]/audit-reads.integration.test.ts'
 *
 * Use a throwaway database: audit events cannot be deleted, so every run
 * leaves its rows behind (a few thousand events).
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  if (url) process.env.DATABASE_URL = url;
  return url;
});

// As in chain-budget.integration.test.ts: a stand-in for the org's key, which
// is not what is under test.
vi.mock('@/lib/crypto/org-key', () => ({
  getOrCreateOrgKey: async () => ({ keyId: 'integration-test-key' }),
  signHexWithKey: async (_key: unknown, hexHash: string) => `test-signature-${hexHash.slice(0, 16)}`,
}));
vi.mock('@/lib/webhooks/dispatch', () => ({ dispatchWebhooks: () => undefined }));

import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { recordEnvelopeEvent, type EnvelopeEventType, type RecordEnvelopeEventArgs } from '@/lib/audit/envelope';
import { GENESIS_PREV_HASH, hashAuditEventBody } from '@/lib/audit/canonical';
import {
  EnvelopeEventBudgetError,
  PUBLIC_FORM_CHANGES_MAX,
  PUBLIC_FORM_CHANGES_PER_DAY,
} from '@/lib/audit/chain-budget';
import { lastResend, loadLastResend } from '@/lib/envelopes/resend-links';
import { getEnvelopeForOwner } from '@/lib/envelopes/service';
import { ACTIVITY_PAGE_SIZE, activityPage, findLastSealFailure, latestEventHash } from './audit-reads';

const run = randomUUID().slice(0, 8);
const HOUR = 3_600_000;
let orgId = '';
let userId = '';

async function envelope(type: 'DOCUMENT' | 'TEMPLATE'): Promise<string> {
  const e = await prisma.envelope.create({ data: { orgId, createdById: userId, type, title: `audit-reads ${run}` } });
  return e.id;
}

type Seeded = Pick<RecordEnvelopeEventArgs, 'actorUserId' | 'actorRecipientId' | 'data'> & { type: EnvelopeEventType; at?: Date };

/** Append real rows, hashed in order as the append path hashes them, in bulk (see chain-budget.integration.test.ts). */
async function seed(envelopeId: string, events: Seeded[]): Promise<void> {
  const head = await prisma.auditEvent.findFirst({ where: { envelopeId }, orderBy: { seq: 'desc' }, select: { seq: true, eventHash: true } });
  let prev = head?.eventHash ?? GENESIS_PREV_HASH;
  let seq = head?.seq ?? 0;
  const old = new Date(Date.now() - 48 * HOUR);
  let batch: Prisma.AuditEventCreateManyInput[] = [];
  for (const e of events) {
    seq += 1;
    const body = {
      envelopeId, seq, type: e.type, actorUserId: e.actorUserId ?? null, actorRecipientId: e.actorRecipientId ?? null,
      actorEmail: null, actorName: null, ipAddress: null, userAgent: null, data: e.data ?? null, prevHash: prev,
    };
    const eventHash = await hashAuditEventBody(body);
    batch.push({
      ...body, data: body.data ? (body.data as Prisma.InputJsonValue) : Prisma.JsonNull,
      eventHash, signature: `test-signature-${eventHash.slice(0, 16)}`, signedByKeyId: 'integration-test-key', createdAt: e.at ?? old,
    });
    prev = eventHash;
    if (batch.length === 1000) {
      await prisma.auditEvent.createMany({ data: batch });
      batch = [];
    }
  }
  if (batch.length) await prisma.auditEvent.createMany({ data: batch });
}

// Watches the page's reads (it calls through); never restored, as the client's delegate cannot be put back.
const realFindMany = prisma.auditEvent.findMany.bind(prisma.auditEvent) as (args: unknown) => Promise<unknown[]>;
const findMany = vi.spyOn(prisma.auditEvent, 'findMany').mockImplementation(((args: unknown) => realFindMany(args)) as never);

describe.skipIf(!TEST_DATABASE_URL)('the envelope page\'s chain reads against Postgres', () => {
  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `audit-reads ${run}`, slug: `audit-reads-${run}` } });
    const user = await prisma.user.create({ data: { email: `audit-reads-${run}@example.com`, name: 'Audit Reads' } });
    orgId = org.id;
    userId = user.id;
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('on a chain of 3,000 events, reads a page of the activity, one hash and one seal failure', async () => {
    const id = await envelope('DOCUMENT');
    await seed(id, Array.from({ length: 3000 }, (_, i) => (
      i === 10
        ? { type: 'envelope.seal_failed', data: { message: 'first' } }
        : i === 1500
          ? { type: 'envelope.seal_failed', data: { message: 'latest', verdict: 'stored' } }
          : { type: 'recipient.opened', actorRecipientId: 'r1', data: { padding: 'p'.repeat(2048) } }
    )));
    findMany.mockClear();
    const newest = await activityPage(id);
    expect(newest.events).toHaveLength(ACTIVITY_PAGE_SIZE);
    expect(newest.events[0]!.seq).toBe(3000);
    expect(newest.olderBefore).toBe(3000 - ACTIVITY_PAGE_SIZE + 1);
    expect(Object.keys(newest.events[0]!)).not.toContain('data');
    const rowsRead = (await findMany.mock.results[0]!.value as unknown[]).length;
    expect(rowsRead).toBe(ACTIVITY_PAGE_SIZE + 1);

    const first = await activityPage(id, 21);
    expect(first.events.map((e) => e.seq)).toEqual(Array.from({ length: 20 }, (_, i) => 20 - i));
    expect(first.olderBefore).toBeNull();

    const head = await prisma.auditEvent.findFirstOrThrow({ where: { envelopeId: id, seq: 3000 } });
    expect(await latestEventHash(id)).toBe(head.eventHash);
    expect(await findLastSealFailure(id)).toEqual({ data: { message: 'latest', verdict: 'stored' } });
    expect(await findLastSealFailure(await envelope('DOCUMENT'))).toBeUndefined();
    expect(await latestEventHash(await envelope('DOCUMENT'))).toBeNull();
  });

  it('loadLastResend finds what lastResend finds in the whole chain, from a bounded read', async () => {
    const id = await envelope('DOCUMENT');
    const t = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min));
    const mail = (type: 'email.sent' | 'email.failed', recipient: string, at: Date, run?: { id: string; started?: string }, by = userId): Seeded => ({
      type, actorUserId: by, actorRecipientId: recipient, at,
      data: run ? { resend: true, resendId: run.id, ...(run.started ? { resendStartedAt: run.started } : {}) } : { invite: true },
    });
    const events: Seeded[] = [
      mail('email.sent', 'r1', t(0)),
      mail('email.sent', 'r2', t(0)),
      mail('email.sent', 'r3', t(0)),
      // Run A begins at 10:05; run B at 10:07; one of A's mails is recorded after B's (a slow send).
      mail('email.failed', 'r1', t(5), { id: 'runA', started: t(5).toISOString() }),
      mail('email.sent', 'r1', t(7), { id: 'runB', started: t(7).toISOString() }),
      mail('email.failed', 'r2', t(7), { id: 'runB', started: t(7).toISOString() }),
      mail('email.sent', 'r2', t(8), { id: 'runA', started: t(5).toISOString() }),
      // A run written before runs carried their start: its first event's time stands in.
      mail('email.sent', 'r3', t(6), { id: 'runOld' }),
      // A later reminder that reached r2 after B's failure: r2 counts as delivered.
      mail('email.sent', 'r2', t(9)),
      { type: 'recipient.opened', actorRecipientId: 'r1', at: t(9) },
    ];
    await seed(id, events);
    const whole = await prisma.auditEvent.findMany({ where: { envelopeId: id }, orderBy: { seq: 'asc' } });
    const expected = lastResend(whole);
    expect(expected).toMatchObject({ byUserId: userId, delivered: ['r1', 'r2'], undelivered: [] });
    expect(expected!.at.toISOString()).toBe(t(7).toISOString());
    expect(await loadLastResend(id)).toEqual(expected);

    // A run with the same start as B that appears later in the chain wins, in both.
    await seed(id, [mail('email.failed', 'r3', t(10), { id: 'runC', started: t(7).toISOString() })]);
    const whole2 = await prisma.auditEvent.findMany({ where: { envelopeId: id }, orderBy: { seq: 'asc' } });
    expect(lastResend(whole2)).toMatchObject({ undelivered: ['r3'] });
    expect(await loadLastResend(id)).toEqual(lastResend(whole2));

    // No resend at all.
    const none = await envelope('DOCUMENT');
    await seed(none, [mail('email.sent', 'r1', t(0))]);
    expect(await loadLastResend(none)).toBeNull();
  });

  it('SECURITY: a template\'s public-form changes stop at their limits, a withdrawal of a live form excepted', async () => {
    const tpl = await envelope('TEMPLATE');
    const change = (enabled: boolean) => recordEnvelopeEvent({
      envelopeId: tpl, type: 'template.public_form_changed', actorUserId: userId, data: { templateId: tpl, enabled, rotated: false },
    });
    const outcomes = await Promise.allSettled(Array.from({ length: PUBLIC_FORM_CHANGES_PER_DAY + 5 }, () => change(true)));
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(PUBLIC_FORM_CHANGES_PER_DAY);
    for (const o of outcomes) if (o.status === 'rejected') expect(o.reason).toBeInstanceOf(EnvelopeEventBudgetError);
    await expect(change(true)).rejects.toThrow(`changed ${PUBLIC_FORM_CHANGES_PER_DAY} times in the last 24 hours`);
    // Withdrawing is never refused by the limits (the action records one only while the form is live).
    await change(false);
    expect(await prisma.auditEvent.count({ where: { envelopeId: tpl } })).toBe(PUBLIC_FORM_CHANGES_PER_DAY + 1);

    // In all: older changes up to the number, then nothing but a withdrawal.
    const old = await envelope('TEMPLATE');
    await seed(old, Array.from({ length: PUBLIC_FORM_CHANGES_MAX }, (_, i) => ({
      type: 'template.public_form_changed' as const, actorUserId: userId, data: { templateId: old, enabled: i % 2 === 0, rotated: false },
    })));
    const changeOld = (enabled: boolean) => recordEnvelopeEvent({
      envelopeId: old, type: 'template.public_form_changed', actorUserId: userId, data: { templateId: old, enabled, rotated: false },
    });
    await expect(changeOld(true)).rejects.toThrow(`changed ${PUBLIC_FORM_CHANGES_MAX} times, as often as one template's can be`);
    await changeOld(false);
    expect(await prisma.auditEvent.count({ where: { envelopeId: old } })).toBe(PUBLIC_FORM_CHANGES_MAX + 1);
  });

  it('a template id is not found as an envelope page', async () => {
    const ctx = { userId, orgId, role: 'ADMIN' as const };
    const tpl = await envelope('TEMPLATE');
    const doc = await envelope('DOCUMENT');
    expect(await getEnvelopeForOwner(ctx, tpl)).toBeNull();
    expect((await getEnvelopeForOwner(ctx, doc))?.id).toBe(doc);
  });
});
