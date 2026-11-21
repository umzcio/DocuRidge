import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The audit chain is append-only, signed per event, and read whole by the
 * seal. These tests hold the two ends of that: nobody with only a signing
 * link, a share link or read access can grow one envelope's chain without
 * bound, and a chain that is too large anyway is refused by one aggregate
 * query before any of it is loaded.
 */

type Row = Record<string, unknown> & { seq: number; type: string };

const mocks = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown> & { seq: number; type: string }>,
  /** Added to what the footprint query reports, to stand in for a chain too large to build in a test. */
  extra: { events: 0, bytes: 0 },
}));

function matches(row: Row, where: Record<string, unknown>): boolean {
  for (const [key, want] of Object.entries(where)) {
    if (key === 'OR') {
      if (!(want as Array<Record<string, unknown>>).some((w) => matches(row, w))) return false;
    } else if (key === 'data') {
      const { path, equals } = want as { path: string[]; equals: unknown };
      if ((row.data as Record<string, unknown> | null)?.[path[0]!] !== equals) return false;
    } else if (key === 'seq' && typeof want === 'object' && want !== null) {
      if (!(row.seq > (want as { gt: number }).gt)) return false;
    } else if (row[key] !== want) {
      return false;
    }
  }
  return true;
}

vi.mock('../prisma', () => {
  const text = (v: unknown) => (typeof v === 'string' ? Buffer.byteLength(v) : 0);
  const tx = {
    $executeRaw: async () => 0,
    $queryRaw: async (strings: TemplateStringsArray) => {
      // The seal-fence check reads "envelope"; the footprint reads "audit_event".
      if (!strings.join('').includes('"audit_event"')) return [];
      const bytes = mocks.rows.reduce(
        (n, r) => n + text(r.userAgent) + text(r.actorEmail) + text(r.actorName) + text(r.ipAddress)
          + (r.data ? Buffer.byteLength(JSON.stringify(r.data)) : 0),
        0,
      );
      return [{ events: mocks.rows.length + mocks.extra.events, bytes: bytes + mocks.extra.bytes }];
    },
    envelope: { findUnique: async () => ({ orgId: 'org1' }) },
    auditEvent: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        [...mocks.rows].reverse().find((r) => matches(r, where)) ?? null,
      count: async ({ where }: { where: Record<string, unknown> }) => mocks.rows.filter((r) => matches(r, where)).length,
      create: async ({ data }: { data: Row }) => {
        mocks.rows.push({ ...data, data: (data.data as unknown) ?? null });
        return data;
      },
    },
  };
  return { prisma: { ...tx, $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } };
});
vi.mock('../crypto/org-key', () => ({
  getOrCreateOrgKey: async () => ({ keyId: 'k1' }),
  signHexWithKey: async () => 'sig',
}));
vi.mock('../webhooks/dispatch', () => ({ dispatchWebhooks: vi.fn() }));

import { recordEnvelopeEvent, type RecordEnvelopeEventArgs } from './envelope';
import { GENESIS_PREV_HASH, hashAuditEventBody } from './canonical';
import {
  AuditChainTooLargeError,
  CHAIN_APPEND_MAX,
  CHAIN_SEAL_MAX,
  CHAIN_SEND_MAX,
  EnvelopeChainFullError,
  EnvelopeEventBudgetError,
  REPEAT_BUDGETS,
  assertChainSealable,
  assertChainSendable,
} from './chain-budget';
import { USER_AGENT_MAX_LENGTH } from '../util';

const ofType = (type: string) => mocks.rows.filter((r) => r.type === type);
const opened = (over: Partial<RecordEnvelopeEventArgs> = {}): RecordEnvelopeEventArgs => ({
  envelopeId: 'env1', type: 'recipient.opened', actorRecipientId: 'r1', ipAddress: '203.0.113.9', userAgent: 'Mozilla/5.0', ...over,
});

beforeEach(() => {
  mocks.rows.length = 0;
  mocks.extra = { events: 0, bytes: 0 };
});

describe('what a request can put into one event', () => {
  it('cuts an oversized User-Agent to a fixed length before it is hashed and stored', async () => {
    await recordEnvelopeEvent(opened({ userAgent: 'A'.repeat(16 * 1024) }));
    const [row] = mocks.rows;
    expect(row!.userAgent).toBe('A'.repeat(USER_AGENT_MAX_LENGTH));
    // The hash covers the stored text, so the chain still verifies.
    const expected = await hashAuditEventBody({
      envelopeId: 'env1', seq: 1, type: 'recipient.opened', actorUserId: null, actorRecipientId: 'r1',
      actorEmail: null, actorName: null, ipAddress: '203.0.113.9', userAgent: 'A'.repeat(USER_AGENT_MAX_LENGTH),
      data: null, prevHash: GENESIS_PREV_HASH,
    });
    expect(row!.eventHash).toBe(expected);
  });

  it('cuts the address and the actor text too, and repairs a surrogate pair cut in half', async () => {
    await recordEnvelopeEvent(opened({
      ipAddress: '9'.repeat(5000),
      actorName: 'n'.repeat(5000),
      actorEmail: 'e'.repeat(5000),
      userAgent: 'A'.repeat(USER_AGENT_MAX_LENGTH - 1) + '😀',
    }));
    const [row] = mocks.rows;
    expect((row!.ipAddress as string).length).toBe(64);
    expect((row!.actorName as string).length).toBe(320);
    expect((row!.actorEmail as string).length).toBe(320);
    expect(row!.userAgent).toBe('A'.repeat(USER_AGENT_MAX_LENGTH - 1) + '�');
  });

  it('leaves an ordinary User-Agent as sent', async () => {
    const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';
    await recordEnvelopeEvent(opened({ userAgent: ua }));
    expect(mocks.rows[0]!.userAgent).toBe(ua);
  });
});

describe('events a link holder or reader can repeat', () => {
  it('records a recipient\'s first views, and nothing more however often the page is reloaded', async () => {
    for (let i = 0; i < 500; i++) await recordEnvelopeEvent(opened({ userAgent: 'B'.repeat(8192) }));
    const max = REPEAT_BUDGETS['recipient.opened']!.max;
    expect(ofType('recipient.opened')).toHaveLength(max);
    const stored = mocks.rows.reduce((n, r) => n + (r.userAgent as string).length, 0);
    expect(stored).toBe(max * USER_AGENT_MAX_LENGTH);
  });

  it('keeps an unbroken chain when events are left out', async () => {
    for (let i = 0; i < 15; i++) await recordEnvelopeEvent(opened());
    await recordEnvelopeEvent({ envelopeId: 'env1', type: 'recipient.signed', actorRecipientId: 'r1' });
    let prev = GENESIS_PREV_HASH;
    mocks.rows.forEach((r, i) => {
      expect(r.seq).toBe(i + 1);
      expect(r.prevHash).toBe(prev);
      prev = r.eventHash as string;
    });
    expect(mocks.rows.at(-1)!.type).toBe('recipient.signed');
  });

  it('gives each recipient a budget of their own', async () => {
    for (let i = 0; i < 50; i++) await recordEnvelopeEvent(opened());
    await recordEnvelopeEvent(opened({ actorRecipientId: 'r2' }));
    expect(mocks.rows.filter((r) => r.actorRecipientId === 'r2')).toHaveLength(1);
  });

  it('records the first view of the person a row is reassigned to, or replaced with', async () => {
    for (let i = 0; i < 50; i++) await recordEnvelopeEvent(opened());
    await recordEnvelopeEvent({ envelopeId: 'env1', type: 'recipient.reassigned', actorRecipientId: 'r1' });
    await recordEnvelopeEvent(opened());
    const max = REPEAT_BUDGETS['recipient.opened']!.max;
    expect(ofType('recipient.opened')).toHaveLength(max + 1);
    await recordEnvelopeEvent({
      envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1', actorRecipientId: 'r1',
      data: { operation: 'replaceRecipient' },
    });
    await recordEnvelopeEvent(opened());
    expect(ofType('recipient.opened')).toHaveLength(max + 2);
  });

  it.each([
    ['recipient.access_code_unlocked', { actorRecipientId: 'r1' }],
    ['recipient.access_code_locked', { actorRecipientId: 'r1' }],
    ['recipient.consent_given', { actorRecipientId: 'r1' }],
    ['envelope.downloaded', { actorUserId: 'u1' }],
    ['envelope.verified', { actorUserId: 'u1' }],
    ['envelope.cloned', { actorUserId: 'u1' }],
    ['envelope.share_viewed', {}],
    ['envelope.seal_failed', {}],
  ] as const)('stops recording %s at its budget, without failing the request', async (type, actor) => {
    const max = REPEAT_BUDGETS[type]!.max;
    for (let i = 0; i < max + 40; i++) await recordEnvelopeEvent({ envelopeId: 'env1', type, ...actor });
    expect(ofType(type)).toHaveLength(max);
  });

  it('counts each dashboard user\'s downloads apart', async () => {
    const max = REPEAT_BUDGETS['envelope.downloaded']!.max;
    for (let i = 0; i < max + 5; i++) await recordEnvelopeEvent({ envelopeId: 'env1', type: 'envelope.downloaded', actorUserId: 'viewer' });
    await recordEnvelopeEvent({ envelopeId: 'env1', type: 'envelope.downloaded', actorUserId: 'owner' });
    expect(mocks.rows.filter((r) => r.actorUserId === 'owner')).toHaveLength(1);
  });

  it('refuses a link holder\'s reassignments past the limit, until the sender replaces the recipient', async () => {
    const reassign = () => recordEnvelopeEvent({ envelopeId: 'env1', type: 'recipient.reassigned', actorRecipientId: 'r1' });
    const max = REPEAT_BUDGETS['recipient.reassigned']!.max;
    for (let i = 0; i < max; i++) await reassign();
    await expect(reassign()).rejects.toBeInstanceOf(EnvelopeEventBudgetError);
    expect(ofType('recipient.reassigned')).toHaveLength(max);
    await recordEnvelopeEvent({
      envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1', actorRecipientId: 'r1',
      data: { operation: 'replaceRecipient' },
    });
    await reassign();
    expect(ofType('recipient.reassigned')).toHaveLength(max + 1);
  });

  it('refuses a recipient\'s comments past the limit, and never limits the sender\'s by count', async () => {
    const max = REPEAT_BUDGETS['comment.added']!.max;
    const comment = (actor: Partial<RecordEnvelopeEventArgs>) => recordEnvelopeEvent({ envelopeId: 'env1', type: 'comment.added', ...actor });
    for (let i = 0; i < max; i++) await comment({ actorRecipientId: 'r1' });
    await expect(comment({ actorRecipientId: 'r1' })).rejects.toThrow(/comment limit/);
    for (let i = 0; i < max + 10; i++) await comment({ actorUserId: 'u1' });
    expect(ofType('comment.added')).toHaveLength(2 * max + 10);
  });

  it('never leaves out what a signing records', async () => {
    for (let i = 0; i < 300; i++) {
      await recordEnvelopeEvent({ envelopeId: 'env1', type: 'recipient.field_filled', actorRecipientId: 'r1', data: { fieldId: `f${i}` } });
    }
    await recordEnvelopeEvent({ envelopeId: 'env1', type: 'recipient.signed', actorRecipientId: 'r1' });
    expect(ofType('recipient.field_filled')).toHaveLength(300);
    expect(ofType('recipient.signed')).toHaveLength(1);
  });
});

describe('a chain at the append ceiling', () => {
  it.each(['envelope.corrected', 'comment.added', 'recipient.reassigned', 'recipient.attachment_uploaded'] as const)(
    'refuses %s, writing nothing',
    async (type) => {
      mocks.extra.events = CHAIN_APPEND_MAX.events;
      await expect(recordEnvelopeEvent({ envelopeId: 'env1', type, actorUserId: 'u1' })).rejects.toBeInstanceOf(EnvelopeChainFullError);
      expect(mocks.rows).toHaveLength(0);
    },
  );

  it('refuses a capped change by bytes as well as by count', async () => {
    mocks.extra.bytes = CHAIN_APPEND_MAX.bytes;
    await expect(
      recordEnvelopeEvent({ envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1' }),
    ).rejects.toBeInstanceOf(EnvelopeChainFullError);
  });

  it('still records signing, declining, voiding, completion failures and a first view', async () => {
    mocks.extra = { events: CHAIN_SEAL_MAX.events * 5, bytes: CHAIN_SEAL_MAX.bytes * 5 };
    const types = [
      'recipient.opened', 'recipient.consent_given', 'recipient.field_filled', 'recipient.signed',
      'recipient.declined', 'envelope.voided_by_sender', 'envelope.expired', 'envelope.seal_failed', 'envelope.sealed',
    ] as const;
    for (const type of types) await recordEnvelopeEvent({ envelopeId: 'env1', type, actorRecipientId: 'r1' });
    expect(mocks.rows.map((r) => r.type)).toEqual([...types]);
  });

  it('takes ordinary changes on an ordinary chain', async () => {
    for (const type of ['envelope.corrected', 'comment.added', 'recipient.attachment_uploaded'] as const) {
      await recordEnvelopeEvent({ envelopeId: 'env1', type, actorUserId: 'u1' });
    }
    expect(mocks.rows).toHaveLength(3);
  });
});

describe('measuring a chain before sending or sealing it', () => {
  it('accepts an ordinary chain for both', async () => {
    for (let i = 0; i < 20; i++) await recordEnvelopeEvent({ envelopeId: 'env1', type: 'envelope.field_added', actorUserId: 'u1' });
    await expect(assertChainSendable('env1')).resolves.toBeUndefined();
    await expect(assertChainSealable('env1')).resolves.toBeUndefined();
  });

  it('refuses to send a draft whose chain is over the send ceiling', async () => {
    mocks.extra.events = CHAIN_SEND_MAX.events + 1;
    await expect(assertChainSendable('env1')).rejects.toBeInstanceOf(AuditChainTooLargeError);
    // Still under the seal ceiling: an envelope sent before the ceilings existed seals.
    await expect(assertChainSealable('env1')).resolves.toBeUndefined();
  });

  it('refuses to seal a chain over the seal ceiling, by count or by bytes', async () => {
    mocks.extra.events = CHAIN_SEAL_MAX.events + 1;
    await expect(assertChainSealable('env1')).rejects.toMatchObject({ stage: 'seal', code: 'audit_chain_too_large' });
    mocks.extra = { events: 10, bytes: CHAIN_SEAL_MAX.bytes };
    await expect(assertChainSealable('env1')).rejects.toBeInstanceOf(AuditChainTooLargeError);
  });

  it('keeps the ceilings in order, with room above the append ceiling for a full signing', () => {
    expect(CHAIN_SEND_MAX.events).toBeLessThan(CHAIN_APPEND_MAX.events);
    expect(CHAIN_APPEND_MAX.events).toBeLessThan(CHAIN_SEAL_MAX.events);
    expect(CHAIN_SEND_MAX.bytes).toBeLessThan(CHAIN_APPEND_MAX.bytes);
    expect(CHAIN_APPEND_MAX.bytes).toBeLessThan(CHAIN_SEAL_MAX.bytes);
    // One field_filled per field (ENVELOPE_MAX_FIELDS, 2000 by default) at the longest User-Agent.
    const signing = 2000 * (512 + USER_AGENT_MAX_LENGTH + 64 + 64);
    expect(CHAIN_SEAL_MAX.bytes - CHAIN_APPEND_MAX.bytes).toBeGreaterThan(signing);
    expect(CHAIN_SEAL_MAX.events - CHAIN_APPEND_MAX.events).toBeGreaterThan(2000);
  });
});
