import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The audit chain is append-only, signed per event, and read whole by the
 * seal. These tests hold three things about it: evidence is always recorded
 * and only repeats that add none are thinned; nobody can grow one
 * envelope's chain past what its seal can carry, while a signer can always
 * finish; and a chain that is too large anyway is refused by one aggregate
 * query before any of it is loaded.
 *
 * The database is an in-memory stand-in here (its filters re-implemented
 * below). chain-budget.integration.test.ts runs the same queries, and the
 * chain lock, against a real Postgres.
 */

type Row = Record<string, unknown> & { seq: number; type: string; createdAt: Date };

const mocks = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown> & { seq: number; type: string; createdAt: Date }>,
  /** Added to the bytes the footprint query reports. */
  extraBytes: 0,
  footprintQueries: 0,
  recipients: 1,
  sealed: false,
  /** The envelope's status, as the chain reads it. */
  status: 'IN_PROGRESS',
  /** What getEnv() returns: the settings the budget reads through it. */
  env: {} as Record<string, unknown>,
}));

function matchesData(data: unknown, cond: { path?: string[]; equals: unknown }): boolean {
  if (!cond.path) return data === null || data === undefined; // `equals: Prisma.AnyNull`
  return (data as Record<string, unknown> | null)?.[cond.path[0]!] === cond.equals;
}

function matches(row: Row, where: Record<string, unknown>): boolean {
  for (const [key, want] of Object.entries(where)) {
    if (key === 'OR') {
      if (!(want as Array<Record<string, unknown>>).some((w) => matches(row, w))) return false;
    } else if (key === 'AND') {
      if (!(want as Array<Record<string, unknown>>).every((w) => matches(row, w))) return false;
    } else if (key === 'data') {
      if (!matchesData(row.data, want as { path?: string[]; equals: unknown })) return false;
    } else if (want && typeof want === 'object' && 'in' in want) {
      if (!(want as { in: unknown[] }).in.includes(row[key])) return false;
    } else if (want && typeof want === 'object' && 'gt' in want) {
      const gt = (want as { gt: number | Date }).gt;
      const have = row[key] as number | Date;
      if (!(Number(have) > Number(gt))) return false;
    } else if (row[key] !== want) {
      return false;
    }
  }
  return true;
}

vi.mock('../prisma', () => {
  const text = (v: unknown) => (typeof v === 'string' ? Buffer.byteLength(v) : 0);
  // The rows by type, brought up to date before each read: the store only
  // grows, or is emptied, so a long chain's reads of one type stay quick.
  const byType = { seen: 0, first: undefined as unknown, rows: new Map<string, Row[]>() };
  const pool = (where: Record<string, unknown>): Row[] => {
    const rows = mocks.rows;
    if (rows.length < byType.seen || (byType.seen > 0 && rows[0] !== byType.first)) {
      byType.seen = 0;
      byType.rows.clear();
    }
    byType.first = rows[0];
    for (; byType.seen < rows.length; byType.seen++) {
      const row = rows[byType.seen]!;
      const ofItsType = byType.rows.get(row.type);
      if (ofItsType) ofItsType.push(row);
      else byType.rows.set(row.type, [row]);
    }
    return typeof where.type === 'string' ? byType.rows.get(where.type) ?? [] : rows;
  };
  const select = (where: Record<string, unknown>) => pool(where).filter((r) => matches(r, where));
  const tx = {
    $executeRaw: async () => 0,
    $queryRaw: async (strings: TemplateStringsArray) => {
      // The seal-fence check reads "envelope"; the footprint reads "audit_event".
      if (!strings.join('').includes('"audit_event"')) return [];
      mocks.footprintQueries += 1;
      const bytes = mocks.rows.reduce(
        (n, r) => n + text(r.userAgent) + text(r.actorEmail) + text(r.actorName) + text(r.ipAddress)
          + (r.data ? Buffer.byteLength(JSON.stringify(r.data)) : 0),
        0,
      );
      // A seeded head row stands for a chain as long as its `seq`.
      return [{ events: mocks.rows.at(-1)?.seq ?? 0, bytes: bytes + mocks.extraBytes }];
    },
    envelope: { findUnique: async () => ({ orgId: 'org1', status: mocks.status }) },
    recipient: { count: async () => mocks.recipients },
    sealedDocument: { findUnique: async () => (mocks.sealed ? { id: 'sealed1' } : null) },
    auditEvent: {
      // The last match, as `orderBy: { seq: 'desc' }` gives it: rows are stored in `seq` order.
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        const rows = pool(where);
        for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i]!, where)) return rows[i]!;
        return null;
      },
      count: async ({ where }: { where: Record<string, unknown> }) => select(where).length,
      groupBy: async ({ where }: { where: Record<string, unknown> }) => {
        const groups = new Map<string, { actorRecipientId: unknown; type: string; n: number }>();
        for (const r of select(where)) {
          const key = `${String(r.actorRecipientId)} ${r.type}`;
          const group = groups.get(key) ?? { actorRecipientId: r.actorRecipientId, type: r.type, n: 0 };
          group.n += 1;
          groups.set(key, group);
        }
        return [...groups.values()].map(({ n, ...by }) => ({ ...by, _count: { _all: n } }));
      },
      aggregate: async ({ where }: { where: Record<string, unknown> }) => {
        const found = select(where);
        return { _count: { _all: found.length }, _max: { createdAt: found.at(-1)?.createdAt ?? null } };
      },
      create: async ({ data }: { data: Row }) => {
        const plain = data.data && Object.getPrototypeOf(data.data) === Object.prototype ? data.data : null;
        mocks.rows.push({ ...data, data: plain, createdAt: data.createdAt ?? new Date() });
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
vi.mock('../env', () => ({ getEnv: () => mocks.env }));

import { ENVELOPE_EVENT_TYPES, recordEnvelopeEvent, type EnvelopeEventType, type RecordEnvelopeEventArgs } from './envelope';
import { GENESIS_PREV_HASH, hashAuditEventBody } from './canonical';
import {
  AUDIT_ACTOR_TEXT_MAX_BYTES,
  AUDIT_IP_MAX_BYTES,
  AUDIT_USER_AGENT_MAX_BYTES,
  AuditChainTooLargeError,
  CHAIN_APPEND_MAX,
  CHAIN_SEND_MAX,
  CHAIN_SIGNER_FLOOR,
  ENVELOPE_MAX_RECIPIENTS,
  EVENT_FIXED_BYTES,
  EVENT_POLICY,
  EnvelopeChainFullError,
  EnvelopeEventBudgetError,
  BULK_RESENDS_PER_DAY,
  FORWARDS_MAX,
  FORWARDS_PER_DAY,
  FORWARD_RETRIES,
  MAILS_RESERVED_PER_RECIPIENT,
  BULK_RESEND_FAILED_PER_DAY,
  SHARE_ADDRESSES_RECORDED,
  SHARE_ADDRESSES_RECORDED_PER_ENVELOPE,
  SHARE_REPEATS_RECORDED_PER_ENVELOPE,
  ONCE_EVENT_MAX_BYTES,
  OTHER_EVENT_MAX_BYTES,
  SEAL_FAILED_MAX,
  THIN_STEP,
  SignerReserveError,
  assertBulkResendAllowed,
  assertRecipientCount,
  assertReinviteAllowed,
  assertChainSealable,
  assertChainSendable,
  assertSignerReserve,
  boundEventData,
  envelopeEventRefusal,
  clampAuditText,
  eventMaxBytes,
  eventTextBytes,
  getChainSealMax,
  signerReserveEvents,
  thinWindowMs,
} from './chain-budget';
import { DEFAULT_ENVELOPE_MAX_FIELDS } from '../envelopes/field-caps';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = new Date('2026-01-05T09:00:00.000Z').getTime();

const ofType = (type: string) => mocks.rows.filter((r) => r.type === type);
const record = (type: EnvelopeEventType, over: Partial<RecordEnvelopeEventArgs> = {}) =>
  recordEnvelopeEvent({ envelopeId: 'env1', type, ...over });
const alice = { actorRecipientId: 'r1', actorEmail: 'alice@example.com' };
const opened = (over: Partial<RecordEnvelopeEventArgs> = {}) =>
  record('recipient.opened', { ...alice, ipAddress: '203.0.113.9', userAgent: 'Mozilla/5.0', ...over });
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
/** Make the chain `events` long without building it: one head row carrying that `seq`. */
function seedChain(events: number) {
  mocks.rows.push({
    envelopeId: 'env1', seq: events, type: 'envelope.field_added', eventHash: 'seed', prevHash: 'x',
    actorUserId: 'u0', actorRecipientId: null, data: null, createdAt: new Date(Date.now() - 365 * DAY),
  });
}
/** The longest gap between consecutive recorded events of a type, and from the last to now. */
function longestSilence(type: string): number {
  const times = [...ofType(type).map((r) => r.createdAt.getTime()), Date.now()];
  return Math.max(...times.slice(1).map((t, i) => t - times[i]!));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
  mocks.rows.length = 0;
  mocks.extraBytes = 0;
  mocks.footprintQueries = 0;
  mocks.recipients = 1;
  mocks.sealed = false;
  mocks.status = 'IN_PROGRESS';
  mocks.env = {};
  vi.unstubAllEnvs();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('every event type has a decision', () => {
  /** Changing a type's kind, or adding a type, is a decision: it has to be made here too. */
  const KINDS: Record<EnvelopeEventType, 'always' | 'reserved' | 'change' | 'thinned'> = {
    'envelope.created': 'always',
    'envelope.field_added': 'always',
    'envelope.field_removed': 'always',
    'envelope.field_updated': 'always',
    'envelope.recipient_added': 'always',
    'envelope.recipient_removed': 'always',
    'envelope.recipient_updated': 'always',
    'envelope.sent': 'always',
    'envelope.deleted': 'always',
    'template.public_form_changed': 'always',
    'envelope.share_revoked': 'always',
    'envelope.completed': 'reserved',
    'envelope.sealed': 'reserved',
    'envelope.voided_by_sender': 'reserved',
    'envelope.expired': 'reserved',
    'envelope.seal_failed': 'reserved',
    'envelope.advanced': 'reserved',
    'email.sent': 'reserved',
    'email.failed': 'reserved',
    'recipient.consent_given': 'reserved',
    'recipient.field_filled': 'reserved',
    'recipient.signed': 'reserved',
    'recipient.declined': 'reserved',
    'recipient.skipped_by_condition': 'reserved',
    'envelope.corrected': 'change',
    'envelope.forwarded': 'change',
    'comment.added': 'change',
    'recipient.reassigned': 'change',
    'recipient.attachment_uploaded': 'change',
    'recipient.opened': 'thinned',
    'recipient.access_code_unlocked': 'thinned',
    'recipient.access_code_locked': 'thinned',
    'envelope.viewed_by_sender': 'thinned',
    'envelope.downloaded': 'thinned',
    'envelope.download_not_served': 'thinned',
    'envelope.verified': 'thinned',
    'envelope.cloned': 'thinned',
    'envelope.share_viewed': 'thinned',
    'envelope.share_downloaded': 'thinned',
  };

  it('has exactly one policy per type, each with its bound stated', () => {
    expect(Object.keys(EVENT_POLICY).sort()).toEqual([...ENVELOPE_EVENT_TYPES].sort());
    expect(new Set(ENVELOPE_EVENT_TYPES).size).toBe(ENVELOPE_EVENT_TYPES.length);
    for (const type of ENVELOPE_EVENT_TYPES) expect(EVENT_POLICY[type].bound.length, type).toBeGreaterThan(10);
  });

  it('keeps each type the kind it was decided to be', () => {
    const kinds = Object.fromEntries(ENVELOPE_EVENT_TYPES.map((type) => {
      const p = EVENT_POLICY[type];
      return [type, p.kind === 'always' && p.reserve ? 'reserved' : p.kind];
    }));
    expect(kinds).toEqual(KINDS);
  });

  it('never refuses a first event of a thinned type that a signer causes', () => {
    for (const type of ENVELOPE_EVENT_TYPES) {
      const p = EVENT_POLICY[type];
      if (p.kind === 'thinned' && p.actor === 'recipient') expect(p.unrecordable, type).toBe('skip');
    }
  });
});

describe('what a request can put into one event', () => {
  it('cuts an oversized User-Agent to a fixed length before it is hashed and stored', async () => {
    await opened({ userAgent: 'A'.repeat(16 * 1024) });
    const [row] = mocks.rows;
    expect(row!.userAgent).toBe('A'.repeat(AUDIT_USER_AGENT_MAX_BYTES));
    // The hash covers the stored text, so the chain still verifies.
    const expected = await hashAuditEventBody({
      envelopeId: 'env1', seq: 1, type: 'recipient.opened', actorUserId: null, actorRecipientId: 'r1',
      actorEmail: 'alice@example.com', actorName: null, ipAddress: '203.0.113.9',
      userAgent: 'A'.repeat(AUDIT_USER_AGENT_MAX_BYTES), data: null, prevHash: GENESIS_PREV_HASH,
      createdAt: row!.createdAt.toISOString(),
    });
    expect(row!.eventHash).toBe(expected);
  });

  it('cuts by bytes, on a character boundary, whatever the characters', () => {
    for (const text of ['é'.repeat(5000), '日本語'.repeat(3000), '😀'.repeat(2000), 'A'.repeat(511) + '😀', '\uD83D'.repeat(900)]) {
      const cut = clampAuditText(text, 512);
      expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(512);
      expect(Buffer.byteLength(cut, 'utf8')).toBeGreaterThan(512 - 4);
      expect(text.startsWith(cut)).toBe(true);
    }
    expect(clampAuditText('short', 512)).toBe('short');
    expect(clampAuditText(null, 512)).toBeNull();
  });

  it('cuts the address and the actor text too', async () => {
    await opened({ ipAddress: '9'.repeat(5000), actorName: 'ñ'.repeat(5000), actorEmail: 'e'.repeat(5000) });
    const [row] = mocks.rows;
    expect(Buffer.byteLength(row!.ipAddress as string)).toBe(AUDIT_IP_MAX_BYTES);
    expect(Buffer.byteLength(row!.actorName as string)).toBe(AUDIT_ACTOR_TEXT_MAX_BYTES);
    expect(Buffer.byteLength(row!.actorEmail as string)).toBe(AUDIT_ACTOR_TEXT_MAX_BYTES);
  });

  it('leaves an ordinary User-Agent as sent', async () => {
    const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';
    await opened({ userAgent: ua });
    expect(mocks.rows[0]!.userAgent).toBe(ua);
  });
});

describe('thinned events: the first is always recorded, a repeat when its window has passed', () => {
  it('records one view for a reload loop, however long the header', async () => {
    for (let i = 0; i < 500; i++) await opened({ userAgent: 'B'.repeat(8192) });
    expect(ofType('recipient.opened')).toHaveLength(1);
    expect(mocks.rows[0]!.userAgent).toBe('B'.repeat(AUDIT_USER_AGENT_MAX_BYTES));
  });

  it('keeps an unbroken chain when events are left out', async () => {
    for (let i = 0; i < 15; i++) await opened();
    await record('recipient.signed', alice);
    let prev = GENESIS_PREV_HASH;
    mocks.rows.forEach((r, i) => {
      expect(r.seq).toBe(i + 1);
      expect(r.prevHash).toBe(prev);
      prev = r.eventHash as string;
    });
    expect(mocks.rows.map((r) => r.type)).toEqual(['recipient.opened', 'recipient.signed']);
  });

  it('records a signer\'s views on later days: a view an hour or more after the last recorded one', async () => {
    await opened();
    advance(20 * MINUTE);
    await opened(); // the same sitting
    advance(DAY);
    await opened(); // the next day
    advance(2 * DAY);
    await opened(); // the day they sign
    expect(ofType('recipient.opened')).toHaveLength(3);
  });

  it('widens the window as a holder keeps coming, and never goes silent for longer than the longest window', async () => {
    // A link holder loading the page every ten minutes for 90 days.
    for (let i = 0; i < 90 * 24 * 6; i++) {
      await opened();
      advance(10 * MINUTE);
    }
    const recorded = ofType('recipient.opened').length;
    // Hourly at first, then every 2, 4, ... hours, then weekly: far fewer than the 2160 hours.
    expect(recorded).toBeLessThan(70);
    expect(recorded).toBeGreaterThan(THIN_STEP * 6);
    expect(longestSilence('recipient.opened')).toBeLessThanOrEqual(7 * DAY + 10 * MINUTE);
  });

  it('doubles the window every THIN_STEP recorded events, up to the longest', () => {
    expect(thinWindowMs(0, HOUR, 7 * DAY)).toBe(HOUR);
    expect(thinWindowMs(THIN_STEP - 1, HOUR, 7 * DAY)).toBe(HOUR);
    expect(thinWindowMs(THIN_STEP, HOUR, 7 * DAY)).toBe(2 * HOUR);
    expect(thinWindowMs(3 * THIN_STEP, HOUR, 7 * DAY)).toBe(8 * HOUR);
    expect(thinWindowMs(1000 * THIN_STEP, HOUR, 7 * DAY)).toBe(7 * DAY);
  });

  it('gives each recipient, and each holder of a row, a record of their own', async () => {
    for (let i = 0; i < 50; i++) await opened();
    await opened({ actorRecipientId: 'r2', actorEmail: 'bob@example.com' });
    // The row is reassigned: the same row id, another person.
    await opened({ actorEmail: 'mallory@example.com' });
    expect(ofType('recipient.opened').map((r) => r.actorEmail)).toEqual([
      'alice@example.com', 'bob@example.com', 'mallory@example.com',
    ]);
  });

  it('records every lockout of an ordinary run of wrong guesses', async () => {
    // The lockout itself spaces them: 15 minutes, then 30, then an hour.
    for (const wait of [0, 15 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR]) {
      advance(wait);
      await record('recipient.access_code_locked', { ...alice, data: { lockouts: 1 } });
    }
    expect(ofType('recipient.access_code_locked')).toHaveLength(5);
  });

  it.each(['recipient.access_code_unlocked', 'envelope.verified', 'envelope.cloned', 'envelope.viewed_by_sender'] as const)(
    'thins %s per actor, without failing the request',
    async (type) => {
      const actor = type.startsWith('recipient.') ? alice : { actorUserId: 'u1' };
      const other = type.startsWith('recipient.') ? { actorRecipientId: 'r2', actorEmail: 'bob@example.com' } : { actorUserId: 'u2' };
      for (let i = 0; i < 40; i++) await record(type, actor);
      await record(type, other);
      expect(ofType(type)).toHaveLength(2);
      advance(HOUR);
      await record(type, actor);
      expect(ofType(type)).toHaveLength(3);
    },
  );
});

describe('SECURITY: no actor can spend another actor\'s, or another artifact\'s, record', () => {
  const download = (user: string, data?: Record<string, unknown>) =>
    record('envelope.downloaded', { actorUserId: user, ...(data ? { data } : {}) });

  it('records a member\'s download of the sealed PDF after any number of other downloads by the same member', async () => {
    // Ten minutes of cheap downloads of the uploaded originals...
    for (let i = 0; i < 100; i++) {
      await download('viewer', { itemId: `item${i % 5}`, variant: 'original' });
      advance(6_000);
    }
    expect(ofType('envelope.downloaded')).toHaveLength(5);
    // ...then the sealed PDF, the certificate, and a canonical copy through the API.
    await download('viewer');
    await download('viewer', { artifact: 'completion_certificate' });
    await download('viewer', { itemId: 'item0', variant: 'canonical' });
    expect(ofType('envelope.downloaded')).toHaveLength(8);
    // Another member's first download of any of them is recorded too.
    await download('owner');
    await download('owner', { itemId: 'item0', variant: 'original' });
    expect(ofType('envelope.downloaded').filter((r) => r.actorUserId === 'owner')).toHaveLength(2);
  });

  it('never leaves a member\'s download of one file unrecorded for longer than a day', async () => {
    // The sealed PDF, fetched every 20 minutes for a year.
    for (let i = 0; i < 365 * 72; i++) {
      await download('viewer');
      advance(20 * MINUTE);
    }
    const recorded = ofType('envelope.downloaded').length;
    expect(recorded).toBeGreaterThanOrEqual(360);
    expect(recorded).toBeLessThan(420);
    expect(longestSilence('envelope.downloaded')).toBeLessThanOrEqual(DAY + 20 * MINUTE);
  });

  describe('SECURITY: a download the chain then says was not served', () => {
    const notServed = (user: string, data: Record<string, unknown>) =>
      record('envelope.download_not_served', { actorUserId: user, data: { ...data, reason: 'busy' } });
    const downloadsOf = (user: string) => ofType('envelope.downloaded').filter((r) => r.actorUserId === user);

    it.each([
      ['the sealed file', undefined, { artifact: 'sealed' }],
      ['an uploaded original', { itemId: 'item0', variant: 'original' }, { itemId: 'item0', variant: 'original' }],
      ['the certificate', { artifact: 'completion_certificate' }, { artifact: 'completion_certificate' }],
    ] as const)('records the next download of %s within the window, instead of thinning it against the withdrawn one', async (_what, data, artifact) => {
      await download('viewer', data);
      await notServed('viewer', artifact);
      advance(MINUTE);
      // The same user and file again, well inside the hour: served, so on record.
      await download('viewer', data);
      expect(downloadsOf('viewer')).toHaveLength(2);
      // That one was not withdrawn: repeats of it are thinned as before.
      await download('viewer', data);
      advance(10 * MINUTE);
      await download('viewer', data);
      expect(downloadsOf('viewer')).toHaveLength(2);
      expect(mocks.rows.map((r) => r.type)).toEqual(['envelope.downloaded', 'envelope.download_not_served', 'envelope.downloaded']);
    });

    it('is withdrawn only for its own user and file', async () => {
      await download('viewer');
      await download('viewer', { itemId: 'item0', variant: 'original' });
      await download('owner');
      await notServed('viewer', { itemId: 'item0', variant: 'canonical' });
      await notServed('owner', { artifact: 'sealed' });
      await download('viewer');
      await download('viewer', { itemId: 'item0', variant: 'original' });
      expect(downloadsOf('viewer')).toHaveLength(2);
      await download('owner');
      expect(downloadsOf('owner')).toHaveLength(2);
    });

    it('refuses the next download, instead of serving it unrecorded, when the chain has no room for it', async () => {
      // The download and its correction take the chain to the signer floor.
      seedChain(CHAIN_SIGNER_FLOOR - 2);
      await download('viewer');
      await notServed('viewer', { artifact: 'sealed' });
      await expect(download('viewer')).rejects.toThrow(/cannot be recorded and is not served/);
      expect(downloadsOf('viewer')).toHaveLength(1);
    });

    it('adds at most one download per recorded correction, and corrections are thinned', async () => {
      // A download refused as busy, again and again, for a day.
      for (let i = 0; i < 24 * 12; i++) {
        await download('viewer');
        await notServed('viewer', { artifact: 'sealed' });
        advance(5 * MINUTE);
      }
      const corrections = ofType('envelope.download_not_served').length;
      expect(corrections).toBeLessThanOrEqual(THIN_STEP * 2 + 2);
      expect(downloadsOf('viewer').length).toBeLessThanOrEqual(corrections + 1);
    });
  });

  it('counts a recipient\'s comments per holder, and never the sender\'s', async () => {
    const comment = (actor: Partial<RecordEnvelopeEventArgs>) => record('comment.added', actor);
    for (let i = 0; i < 50; i++) await comment(alice);
    await expect(comment(alice)).rejects.toThrow(/comment limit/);
    await comment({ actorRecipientId: 'r1', actorEmail: 'mallory@example.com' });
    await comment({ actorRecipientId: 'r2', actorEmail: 'bob@example.com' });
    for (let i = 0; i < 60; i++) await comment({ actorUserId: 'u1' });
    expect(ofType('comment.added')).toHaveLength(112);
  });

  it('refuses a link holder\'s reassignments past the limit, until the sender replaces the recipient', async () => {
    const reassign = () => record('recipient.reassigned', { actorRecipientId: 'r1' });
    for (let i = 0; i < 5; i++) await reassign();
    await expect(reassign()).rejects.toBeInstanceOf(EnvelopeEventBudgetError);
    expect(ofType('recipient.reassigned')).toHaveLength(5);
    await record('envelope.corrected', { actorUserId: 'u1', actorRecipientId: 'r1', data: { operation: 'replaceRecipient' } });
    await reassign();
    expect(ofType('recipient.reassigned')).toHaveLength(6);
  });
});

describe('envelope.seal_failed: the last recorded failure is the current cause', () => {
  const fail = (data: Record<string, unknown>) => record('envelope.seal_failed', { data });
  const busy = { stage: 'build', reason: 'worker_busy' };
  const pages = { stage: 'build', reason: 'too_complex', limit: 'pages', message: 'PDF has more than 2000 pages' };

  it('always records a failure whose cause differs from the last recorded one', async () => {
    await fail(busy);
    await fail(pages);
    await fail(busy);
    await fail({ reason: 'worker_busy', stage: 'build' }); // the same cause, keys in another order
    expect(ofType('envelope.seal_failed').map((r) => (r.data as { reason: string }).reason)).toEqual([
      'worker_busy', 'too_complex', 'worker_busy',
    ]);
  });

  it('thins the same cause repeated, and records it again once its window has passed', async () => {
    for (let i = 0; i < 40; i++) await fail(pages);
    expect(ofType('envelope.seal_failed')).toHaveLength(1);
    advance(HOUR);
    await fail(pages);
    expect(ofType('envelope.seal_failed')).toHaveLength(2);
  });

  it('records it past the append ceiling and the signer floor, and at most SEAL_FAILED_MAX times in all', async () => {
    seedChain(CHAIN_SIGNER_FLOOR + 10);
    for (let i = 0; i < SEAL_FAILED_MAX + 50; i++) await fail(i % 2 ? busy : pages);
    expect(ofType('envelope.seal_failed')).toHaveLength(SEAL_FAILED_MAX);
  });
});

describe('an unsealed chain at the append ceiling', () => {
  beforeEach(() => seedChain(CHAIN_APPEND_MAX.events));

  it.each(['envelope.corrected', 'comment.added', 'recipient.reassigned'] as const)('refuses %s, writing nothing', async (type) => {
    await expect(record(type, { actorUserId: 'u1' })).rejects.toBeInstanceOf(EnvelopeChainFullError);
    expect(mocks.rows).toHaveLength(1);
  });

  it('SECURITY: still takes a signer\'s first upload to an ATTACHMENT field, and refuses a replacement', async () => {
    const upload = (fieldId: string) => record('recipient.attachment_uploaded', { actorRecipientId: 'r1', data: { fieldId, filename: 'id.pdf' } });
    await upload('f1');
    await upload('f2');
    await expect(upload('f1')).rejects.toBeInstanceOf(EnvelopeChainFullError);
    expect(ofType('recipient.attachment_uploaded').map((r) => (r.data as { fieldId: string }).fieldId)).toEqual(['f1', 'f2']);
  });

  it('records firsts, and leaves out repeats whose window has passed', async () => {
    await opened();
    await record('envelope.downloaded', { actorUserId: 'u1' });
    await record('envelope.share_viewed', { data: { shareId: 's1' } });
    advance(2 * DAY);
    await opened();
    await record('envelope.downloaded', { actorUserId: 'u1' });
    await record('envelope.share_viewed', { data: { shareId: 's1' } });
    expect(mocks.rows.slice(1).map((r) => r.type)).toEqual(['recipient.opened', 'envelope.downloaded', 'envelope.share_viewed']);
  });

  it('refuses a forward, writing nothing', async () => {
    await expect(record('envelope.forwarded', { actorUserId: 'u1' })).rejects.toBeInstanceOf(EnvelopeChainFullError);
    expect(mocks.rows).toHaveLength(1);
  });

  it('SECURITY: still lets each pending signer be sent a link again, a fixed number of times', async () => {
    const mail = async (row: string, type: 'email.sent' | 'email.failed' = 'email.sent') => {
      await assertReinviteAllowed('env1', row);
      await record(type, { actorUserId: 'u1', actorRecipientId: row, data: { reminder: true } });
    };
    // An invite that failed, then reminders: MAILS_RESERVED_PER_RECIPIENT mails in all.
    await mail('r1', 'email.failed');
    for (let i = 1; i < MAILS_RESERVED_PER_RECIPIENT; i++) await mail('r1');
    await expect(assertReinviteAllowed('env1', 'r1')).rejects.toThrow(/sent again as often as it can still record/);
    // Another signer's are their own.
    await expect(mail('r2')).resolves.toBeUndefined();
    expect(ofType('email.sent').length + ofType('email.failed').length).toBe(MAILS_RESERVED_PER_RECIPIENT + 1);
  });
});

describe('an unsealed chain at the signer floor', () => {
  beforeEach(() => seedChain(CHAIN_SIGNER_FLOOR));

  it('SECURITY: records everything a signer does to finish, and what ends the envelope', async () => {
    const types = [
      'recipient.opened', 'recipient.access_code_unlocked', 'recipient.consent_given', 'recipient.attachment_uploaded',
      'recipient.field_filled', 'recipient.signed', 'envelope.advanced', 'email.sent', 'envelope.seal_failed',
      'envelope.completed', 'envelope.sealed',
    ] as const;
    for (const type of types) await record(type, { ...alice, data: { fieldId: 'f1' } });
    expect(mocks.rows.slice(1).map((r) => r.type)).toEqual([...types]);
  });

  it('records a decline, a void and an expiry', async () => {
    for (const type of ['recipient.declined', 'envelope.voided_by_sender', 'envelope.expired'] as const) await record(type, alice);
    expect(mocks.rows).toHaveLength(4);
  });

  it('refuses a user\'s first download or export instead of serving it unrecorded', async () => {
    await expect(record('envelope.downloaded', { actorUserId: 'u1', data: { itemId: 'i1', variant: 'original' } }))
      .rejects.toThrow(/cannot be recorded and is not served/);
    await expect(record('envelope.verified', { actorUserId: 'u1' })).rejects.toBeInstanceOf(EnvelopeChainFullError);
    expect(mocks.rows).toHaveLength(1);
  });

  it.each(['VOIDED', 'DECLINED', 'EXPIRED'])(
    'SECURITY: records a user\'s first download and export of a %s envelope, which will never be signed or sealed, under their windows',
    async (status) => {
      mocks.status = status;
      await record('envelope.downloaded', { actorUserId: 'u1', data: { itemId: 'i1', variant: 'original' } });
      await record('envelope.verified', { actorUserId: 'u1', data: { verification: { ok: true } } });
      await record('envelope.downloaded', { actorUserId: 'u2' });
      expect(mocks.rows.slice(1).map((r) => [r.type, r.actorUserId])).toEqual([
        ['envelope.downloaded', 'u1'], ['envelope.verified', 'u1'], ['envelope.downloaded', 'u2'],
      ]);
      // Repeats are held to their windows, as on a sealed envelope.
      await record('envelope.verified', { actorUserId: 'u1' });
      expect(ofType('envelope.verified')).toHaveLength(1);
      advance(HOUR);
      await record('envelope.verified', { actorUserId: 'u1' });
      expect(ofType('envelope.verified')).toHaveLength(2);
      // And the export's check before it verifies anything says it would be taken.
      await expect(envelopeEventRefusal({ envelopeId: 'env1', type: 'envelope.verified', actorUserId: 'u3' })).resolves.toBeNull();
    },
  );

  it.each(['SENT', 'IN_PROGRESS', 'COMPLETED'])(
    'still refuses a user\'s first download or export of a %s envelope, which a signer or its seal may still need the room for',
    async (status) => {
      mocks.status = status;
      await expect(record('envelope.downloaded', { actorUserId: 'u1' })).rejects.toBeInstanceOf(EnvelopeChainFullError);
      await expect(record('envelope.verified', { actorUserId: 'u1' })).rejects.toBeInstanceOf(EnvelopeChainFullError);
      expect(mocks.rows).toHaveLength(1);
    },
  );

  it('says, in its refusal, only what such an envelope can still reach', async () => {
    const refusal = await envelopeEventRefusal({ envelopeId: 'env1', type: 'envelope.verified', actorUserId: 'u1' });
    expect(refusal).toMatch(/cannot be recorded and is not served/);
    expect(refusal).toMatch(/no longer out for signature: when it is sealed, or voided, declined or expired/);
    // Deciding it wrote nothing.
    expect(mocks.rows).toHaveLength(1);
    // A first the chain would take, and a repeat it would leave out, are not refusals.
    mocks.sealed = true;
    await expect(envelopeEventRefusal({ envelopeId: 'env1', type: 'envelope.verified', actorUserId: 'u1' })).resolves.toBeNull();
    await record('envelope.verified', { actorUserId: 'u1' });
    await expect(envelopeEventRefusal({ envelopeId: 'env1', type: 'envelope.verified', actorUserId: 'u1' })).resolves.toBeNull();
    expect(ofType('envelope.verified')).toHaveLength(1);
  });

  it('never refuses a clone, which is how a sender recovers such an envelope', async () => {
    await expect(record('envelope.cloned', { actorUserId: 'u1', data: { newEnvelopeId: 'env2' } })).resolves.toBeUndefined();
  });

  it('holds a sealed envelope\'s thinned events to their windows alone', async () => {
    mocks.sealed = true;
    await record('envelope.downloaded', { actorUserId: 'u1' });
    await record('envelope.share_viewed', { data: { shareId: 's1' } });
    advance(DAY);
    await record('envelope.downloaded', { actorUserId: 'u1' });
    await record('envelope.share_viewed', { data: { shareId: 's1' } });
    expect(mocks.rows).toHaveLength(5);
    // A forward is held to its daily number only.
    await record('envelope.forwarded', { actorUserId: 'u1' });
    expect(ofType('envelope.forwarded')).toHaveLength(1);
  });
});

describe('the append ceiling in bytes', () => {
  it('does not measure a short chain: no event is large enough to matter', async () => {
    seedChain(50);
    await record('envelope.corrected', { actorUserId: 'u1' });
    expect(mocks.footprintQueries).toBe(0);
  });

  it('measures a longer chain, and refuses a change that would pass the ceiling', async () => {
    seedChain(1000);
    await record('envelope.corrected', { actorUserId: 'u1' });
    expect(mocks.footprintQueries).toBe(1);
    mocks.extraBytes = CHAIN_APPEND_MAX.bytes;
    await expect(record('envelope.corrected', { actorUserId: 'u1' })).rejects.toBeInstanceOf(EnvelopeChainFullError);
  });
});

describe('SECURITY: the room kept for signers is enough, by the caps on fields and recipients', () => {
  it('orders the thresholds, and keeps exactly the reserve at the caps under the default seal ceiling', () => {
    const seal = getChainSealMax();
    expect(CHAIN_SEND_MAX.events).toBeLessThan(CHAIN_APPEND_MAX.events);
    expect(CHAIN_APPEND_MAX.events).toBeLessThan(CHAIN_SIGNER_FLOOR);
    expect(CHAIN_SIGNER_FLOOR + signerReserveEvents(DEFAULT_ENVELOPE_MAX_FIELDS, ENVELOPE_MAX_RECIPIENTS)).toBe(seal.events);
    expect(CHAIN_SEND_MAX.bytes).toBeLessThan(CHAIN_APPEND_MAX.bytes);
    // Bytes follow from counts: changes are measured against the append
    // ceiling, and no other event is larger than OTHER_EVENT_MAX_BYTES.
    // The eight once-per-envelope types may each be larger, by this much in all.
    const onceExtra = 8 * (ONCE_EVENT_MAX_BYTES - OTHER_EVENT_MAX_BYTES);
    expect(CHAIN_APPEND_MAX.bytes + seal.events * OTHER_EVENT_MAX_BYTES + onceExtra).toBeLessThanOrEqual(seal.bytes);
  });

  it('holds the largest events a signing records to OTHER_EVENT_MAX_BYTES', () => {
    const texts = {
      userAgent: 'U'.repeat(AUDIT_USER_AGENT_MAX_BYTES), ipAddress: '9'.repeat(AUDIT_IP_MAX_BYTES),
      actorEmail: 'e'.repeat(AUDIT_ACTOR_TEXT_MAX_BYTES), actorName: 'n'.repeat(AUDIT_ACTOR_TEXT_MAX_BYTES),
    };
    const cuid = 'c'.repeat(25);
    const largest: Array<Record<string, unknown>> = [
      { fieldId: cuid, type: 'ATTACHMENT' },
      // A filename of 128 four-byte characters, the longest stored.
      { fieldId: cuid, recipientId: cuid, filename: '😀'.repeat(128), sha256: 'f'.repeat(64), sizeBytes: 10_485_760, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
      { stage: 'persist', reason: 'copy_check', fault: 'x'.repeat(40), message: 'm'.repeat(300) },
      { messageId: 'i'.repeat(200), refusedByAllowlist: false, reminder: true },
      { failedAttempts: 5, lockouts: 12, lockedUntil: new Date().toISOString() },
    ];
    for (const data of largest) {
      expect(eventTextBytes({ ...texts, data }) + EVENT_FIXED_BYTES).toBeLessThanOrEqual(OTHER_EVENT_MAX_BYTES);
    }
  });

  it('records a whole signing at the caps on a chain already at the signer floor, and stays under the seal ceiling', async () => {
    // The worst envelope the caps allow: every field an ATTACHMENT field,
    // every recipient behind an access code, every seal attempt failing
    // with a new cause. Fields are spread over the recipients.
    const fields = DEFAULT_ENVELOPE_MAX_FIELDS;
    const recipients = ENVELOPE_MAX_RECIPIENTS;
    seedChain(CHAIN_SIGNER_FLOOR);
    const before = mocks.rows.length;
    for (let r = 0; r < recipients; r++) {
      const who = { actorRecipientId: `r${r}`, actorEmail: `signer${r}@example.com` };
      // The invite, which fails, and every reminder the reserve allows.
      for (let m = 0; m < MAILS_RESERVED_PER_RECIPIENT; m++) {
        await assertReinviteAllowed('env1', who.actorRecipientId);
        await record(m === 0 ? 'email.failed' : 'email.sent', who);
      }
      await expect(assertReinviteAllowed('env1', who.actorRecipientId)).rejects.toBeInstanceOf(EnvelopeChainFullError);
      await record('recipient.access_code_locked', who);
      await record('recipient.access_code_unlocked', who);
      await record('recipient.opened', who);
      await record('recipient.consent_given', who);
      for (let f = r; f < fields; f += recipients) {
        await record('recipient.attachment_uploaded', { ...who, data: { fieldId: `f${f}` } });
        await record('recipient.field_filled', { ...who, data: { fieldId: `f${f}`, type: 'ATTACHMENT' } });
      }
      await record('recipient.signed', who);
      await record('envelope.advanced', who);
    }
    for (let i = 0; i < SEAL_FAILED_MAX + 20; i++) await record('envelope.seal_failed', { data: { stage: 'build', reason: `cause-${i}` } });
    await record('envelope.completed');
    await record('envelope.sealed');

    const appended = mocks.rows.length - before;
    // Nothing a signer did was refused or left out.
    expect(appended).toBe(2 * fields + (6 + MAILS_RESERVED_PER_RECIPIENT) * recipients + SEAL_FAILED_MAX + 2);
    expect(appended).toBeLessThanOrEqual(signerReserveEvents(fields, recipients));
    expect(mocks.rows.at(-1)!.seq).toBeLessThanOrEqual(getChainSealMax().events);
    await expect(assertChainSealable('env1')).resolves.toBeUndefined();
  }, 60_000);

  it('SECURITY: the worst chain the rules admit, in bytes as in events, is under the seal ceiling (the integration test runs the same on Postgres)', async () => {
    const max = { userAgent: 'U'.repeat(512), ipAddress: '9'.repeat(64), actorName: 'n'.repeat(320) };
    const padded = (data: Record<string, unknown>) => ({ ...data, pad: 'p'.repeat(4000) });
    // 1. Changes of the largest size, until the append ceiling in bytes refuses the next.
    const message = 'm'.repeat(15_000);
    let changes = 0;
    for (;;) {
      try {
        await record('envelope.corrected', { actorUserId: 'u1', ...max, data: { operation: 'updateMessage', before: `${changes}${message}`, after: `${changes + 1}${message}` } });
        changes += 1;
      } catch (err) {
        expect(err).toBeInstanceOf(EnvelopeChainFullError);
        break;
      }
    }
    expect(changes).toBeGreaterThan(150);
    // 2. Up to the signer floor with events that are not changes, each at the most one may measure.
    const filler = 'f'.repeat(OTHER_EVENT_MAX_BYTES - 512 - 512 - 64 - 320 - 320 - 64);
    for (let seq = changes + 1; seq <= CHAIN_SIGNER_FLOOR; seq++) {
      mocks.rows.push({
        envelopeId: 'env1', seq, type: 'envelope.downloaded', eventHash: `seed${seq}`, prevHash: 'x', actorUserId: 'u0', actorRecipientId: null,
        actorEmail: 'e'.repeat(320), ...max, data: { itemId: filler, variant: 'original' }, createdAt: new Date(Date.now() - 2 * DAY),
      });
    }
    // 3. A whole signing at the caps, every text at its clamp and every data padded past its size.
    const fields = DEFAULT_ENVELOPE_MAX_FIELDS;
    const recipients = ENVELOPE_MAX_RECIPIENTS;
    for (let r = 0; r < recipients; r++) {
      const who = { actorRecipientId: `recipient-${r}`, actorEmail: `${'e'.repeat(300)}${r}@example.com`, ...max };
      for (let m = 0; m < MAILS_RESERVED_PER_RECIPIENT; m++) {
        await assertReinviteAllowed('env1', who.actorRecipientId);
        await record(m === 0 ? 'email.failed' : 'email.sent', { ...who, actorUserId: 'u1', data: padded({ reminder: true }) });
      }
      for (const type of ['recipient.access_code_locked', 'recipient.access_code_unlocked', 'recipient.opened'] as const) {
        await record(type, { ...who, data: padded({ lockouts: 1 }) });
        await record(type, { ...who, data: padded({ lockouts: 2 }) });
      }
      await record('recipient.consent_given', { ...who, data: padded({ disclosureVersion: 'v1' }) });
      for (let f = r; f < fields; f += recipients) {
        await record('recipient.attachment_uploaded', { ...who, data: padded({ fieldId: `field-${f}`, filename: 'x'.repeat(128) }) });
        await record('recipient.field_filled', { ...who, data: padded({ fieldId: `field-${f}`, type: 'ATTACHMENT' }) });
      }
      await record('recipient.signed', { ...who, data: padded({ hasTypedSignature: true }) });
      await record('envelope.advanced', { ...who, data: padded({ next: r + 1 }) });
    }
    for (let i = 0; i < SEAL_FAILED_MAX + 10; i++) await record('envelope.seal_failed', { data: padded({ stage: 'build', reason: `cause-${i}` }) });
    await record('envelope.completed', { ...max, actorUserId: 'u1' });

    const signing = mocks.rows.filter((r) => r.seq > CHAIN_SIGNER_FLOOR);
    expect(signing).toHaveLength(2 * fields + (6 + MAILS_RESERVED_PER_RECIPIENT) * recipients + SEAL_FAILED_MAX + 1);
    const sizes = signing.map((r) => eventTextBytes(r as never) + EVENT_FIXED_BYTES);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(OTHER_EVENT_MAX_BYTES);
    expect(Math.max(...sizes)).toBeGreaterThan(OTHER_EVENT_MAX_BYTES - 16);

    const ceiling = getChainSealMax();
    const bytes = mocks.rows.reduce((n, r) => n + eventTextBytes(r as never) + EVENT_FIXED_BYTES, 0);
    expect(mocks.rows.at(-1)!.seq).toBeLessThanOrEqual(ceiling.events);
    expect(bytes).toBeLessThanOrEqual(ceiling.bytes);
    // Close to it: the arithmetic is not passing by a wide margin of its own making.
    expect(bytes).toBeGreaterThan(ceiling.bytes * 0.85);
    await expect(assertChainSealable('env1')).resolves.toBeUndefined();
  }, 300_000);

  it('refuses, at send, an envelope with more recipients or fields than the room covers', () => {
    expect(() => assertSignerReserve(DEFAULT_ENVELOPE_MAX_FIELDS, ENVELOPE_MAX_RECIPIENTS)).not.toThrow();
    expect(() => assertSignerReserve(10, ENVELOPE_MAX_RECIPIENTS + 1)).toThrow(/at most 100 recipients/);
    // An operator who raised ENVELOPE_MAX_FIELDS alone: refused until the seal ceiling is raised with it.
    expect(() => assertSignerReserve(5000, 10)).toThrow(SignerReserveError);
    mocks.env = { AUDIT_CHAIN_SEAL_MAX_EVENTS: 20_000 };
    expect(() => assertSignerReserve(5000, 10)).not.toThrow();
  });

  it('refuses a correction that adds a recipient past the cap, writing nothing', async () => {
    const add = () => record('envelope.corrected', { actorUserId: 'u1', data: { operation: 'addRecipient' } });
    mocks.recipients = ENVELOPE_MAX_RECIPIENTS;
    await add();
    mocks.recipients = ENVELOPE_MAX_RECIPIENTS + 1;
    await expect(add()).rejects.toThrow(/at most 100 recipients/);
    expect(ofType('envelope.corrected')).toHaveLength(1);
  });
});

describe('forwards', () => {
  it('takes FORWARDS_PER_DAY in any 24 hours, decided where the event is appended', async () => {
    const forward = () => record('envelope.forwarded', { actorUserId: 'u1', data: { recipientCount: 1 } });
    for (let i = 0; i < FORWARDS_PER_DAY; i++) await forward();
    await expect(forward()).rejects.toThrow(/forwarded 20 times in the last 24 hours/);
    expect(ofType('envelope.forwarded')).toHaveLength(FORWARDS_PER_DAY);
    advance(DAY + MINUTE);
    await forward();
    expect(ofType('envelope.forwarded')).toHaveLength(FORWARDS_PER_DAY + 1);
  });
});

describe('SECURITY: what a sealed envelope\'s chain can gain from its forwards and their share links', () => {
  beforeEach(() => {
    mocks.sealed = true;
    mocks.status = 'COMPLETED';
  });
  const SHARE_TYPES = ['envelope.share_viewed', 'envelope.share_downloaded'] as const;
  const forward = (link: string) => record('envelope.forwarded', { actorUserId: 'sender', data: { shareId: link, recipientCount: 25 } });
  const use = (type: (typeof SHARE_TYPES)[number], link: string, ipAddress: string) =>
    record(type, { ipAddress, userAgent: 'curl/8.5', data: { shareId: link, viewCount: 1 } });
  const flag = (r: Row, name: string) => (r.data as Record<string, unknown> | null)?.[name] === true;
  const ofLink = (type: string, link: string) => ofType(type).filter((r) => (r.data as { shareId?: string }).shareId === link);
  /** A fresh address in a /64 of its own, the cheapest kind to come by. */
  let fresh = 0;
  const freshAddress = () => `2001:db8:${(++fresh).toString(16)}::1`;

  it('takes FORWARDS_MAX forwards in all, FORWARDS_PER_DAY a day, and refuses the next with nothing written', async () => {
    for (let i = 0; i < FORWARDS_MAX; i++) {
      await forward(`link${i}`);
      if (i % FORWARDS_PER_DAY === FORWARDS_PER_DAY - 1) advance(DAY + MINUTE);
    }
    advance(30 * DAY);
    await expect(forward('one-more')).rejects.toThrow(/forwarded 100 times, as often as one document can be/);
    expect(ofType('envelope.forwarded')).toHaveLength(FORWARDS_MAX);
    expect(mocks.rows).toHaveLength(FORWARDS_MAX);
  });

  it('records new addresses as such up to SHARE_ADDRESSES_RECORDED_PER_ENVELOPE over all links, then as one marked use a window', async () => {
    // Eleven links, each used at once from as many fresh addresses as it records.
    for (let l = 0; l < 11; l++) {
      for (let a = 0; a < SHARE_ADDRESSES_RECORDED; a++) await use('envelope.share_viewed', `link${l}`, freshAddress());
    }
    const views = ofType('envelope.share_viewed');
    expect(views.filter((r) => flag(r, 'newAddress'))).toHaveLength(SHARE_ADDRESSES_RECORDED_PER_ENVELOPE);
    // The eleventh link's first use is still recorded (marked), the rest of that window's new addresses share it.
    expect(ofLink('envelope.share_viewed', 'link10').map((r) => flag(r, 'beyondAddressCap'))).toEqual([true]);
    advance(HOUR);
    await use('envelope.share_viewed', 'link10', freshAddress());
    expect(ofLink('envelope.share_viewed', 'link10')).toHaveLength(2);
    // Downloads have a thousand of their own.
    await use('envelope.share_downloaded', 'link0', freshAddress());
    expect(ofType('envelope.share_downloaded').map((r) => flag(r, 'newAddress'))).toEqual([true]);
  }, 60_000);

  it('records at most SHARE_REPEATS_RECORDED_PER_ENVELOPE other uses over all links, and a link\'s first use whatever has been spent', async () => {
    // A hundred links, each used every hour for three days from its own address.
    for (let hour = 0; hour < 3 * 24; hour++) {
      for (let l = 0; l < FORWARDS_MAX; l++) await use('envelope.share_viewed', `link${l}`, `198.51.${Math.floor(l / 250)}.${l % 250}`);
      advance(HOUR);
    }
    const views = ofType('envelope.share_viewed');
    const repeats = views.filter((r) => !flag(r, 'newAddress'));
    expect(repeats).toHaveLength(SHARE_REPEATS_RECORDED_PER_ENVELOPE);
    // Every link was recorded, and spaced as its own window widened, until the envelope's repeats ran out.
    expect(views.filter((r) => flag(r, 'newAddress'))).toHaveLength(FORWARDS_MAX);
    // A link nobody has used yet still has its first use recorded, from a new address or from none it can go by;
    // a new address on a link that has been used, as such (the envelope's thousand are not spent).
    await use('envelope.share_viewed', 'late-a', freshAddress());
    await use('envelope.share_viewed', 'late-b', 'unknown');
    await use('envelope.share_viewed', 'link0', freshAddress());
    expect(ofType('envelope.share_viewed').slice(views.length).map((r) => [(r.data as { shareId: string }).shareId, flag(r, 'newAddress')])).toEqual([
      ['late-a', true], ['late-b', false], ['link0', true],
    ]);
    // But no more repeats, on any link.
    advance(2 * DAY);
    await use('envelope.share_viewed', 'link1', '198.51.0.1');
    await use('envelope.share_viewed', 'late-b', 'unknown');
    expect(ofType('envelope.share_viewed')).toHaveLength(views.length + 3);
  }, 120_000);

  it('a year of forwards and share-link use at the most the rules admit stays far under what the export serves', async () => {
    const before = mocks.rows.length;
    const links: string[] = [];
    // The days of forwarding, hour by hour: twenty forwards a day while they last, each one's mail failing
    // and retried as often as it may be; and every link, from the hour it exists, viewed and downloaded
    // from the address it always uses and from a fresh one, every hour (the shortest window there is).
    const forwardingDays = FORWARDS_MAX / FORWARDS_PER_DAY;
    /** Whether the envelope's numbers for uses of this kind are both spent: then a link that has been used can add nothing more. */
    const spent = (type: string) => {
      const uses = ofType(type);
      const firsts = uses.filter((r) => flag(r, 'newAddress')).length;
      return firsts >= SHARE_ADDRESSES_RECORDED_PER_ENVELOPE && uses.length - firsts >= SHARE_REPEATS_RECORDED_PER_ENVELOPE;
    };
    for (let hour = 0; hour < forwardingDays * 24; hour++) {
      const created = links.length;
      if (hour % 24 === 0) {
        for (let i = 0; i < FORWARDS_PER_DAY && links.length < FORWARDS_MAX; i++) {
          const link = `link${links.length}`;
          await forward(link);
          for (let attempt = 0; attempt <= FORWARD_RETRIES; attempt++) {
            await record('email.failed', { actorUserId: 'sender', data: { forward: true, shareId: link, deliveredCount: 0, failedCount: 25 } });
          }
          links.push(link);
        }
      }
      for (const type of SHARE_TYPES) {
        // (Once a kind's numbers are spent only new links are used, to keep this test quick: the sweeps
        // below try every link again and show that nothing more is recorded.)
        const from = spent(type) ? created : 0;
        for (const [l, link] of links.entries()) {
          if (l < from) continue;
          await use(type, link, `198.51.${Math.floor(l / 250)}.${l % 250}`);
          await use(type, link, freshAddress());
        }
      }
      advance(HOUR);
    }
    await expect(forward('one-more')).rejects.toBeInstanceOf(EnvelopeEventBudgetError);
    const afterForwarding = mocks.rows.length;
    // The rest of the year, a sweep every two months of every link in both ways. Every number the chain
    // holds these to is spent by now and is a number for the envelope's life, not a rate, so nothing the
    // sweeps could do more often would be recorded either: they add nothing.
    for (let sweep = 0; sweep < 6; sweep++) {
      advance(60 * DAY);
      for (const [l, link] of links.entries()) {
        for (const type of SHARE_TYPES) {
          await use(type, link, `198.51.${Math.floor(l / 250)}.${l % 250}`);
          await use(type, link, freshAddress());
        }
      }
    }
    expect(mocks.rows.length).toBe(afterForwarding);

    const gained = mocks.rows.length - before;
    const bound = FORWARDS_MAX * (2 + FORWARD_RETRIES)
      + SHARE_TYPES.length * (FORWARDS_MAX + SHARE_ADDRESSES_RECORDED_PER_ENVELOPE + SHARE_REPEATS_RECORDED_PER_ENVELOPE);
    expect(gained).toBeLessThanOrEqual(bound);
    // Not a bound of its own making: the year comes close to it.
    expect(gained).toBeGreaterThan(bound * 0.9);
    // Well under the export's slice (the seal ceiling): a chain sealed at the ceiling itself and used like
    // this for a year is exported in two slices (audit.json/route.test.ts serves one of three).
    expect(gained).toBeLessThan(getChainSealMax().events / 2);
  }, 300_000);
});

describe('a resend of the signing links of all pending signers', () => {
  const pending = ['r1', 'r2', 'r3'];
  /** One use, as the action makes it: the check, then one mail event per row it returned. */
  async function resend(rows: string[] = pending) {
    const grant = await assertBulkResendAllowed('env1', rows);
    for (const row of grant.recipientIds) {
      await record('email.sent', { actorUserId: 'u1', actorRecipientId: row, data: { ...grant.eventData, messageId: 'm' } });
    }
    return grant.recipientIds;
  }

  it('mails every pending row, BULK_RESENDS_PER_DAY times in any 24 hours', async () => {
    for (let i = 0; i < BULK_RESENDS_PER_DAY; i++) await expect(resend()).resolves.toEqual(pending);
    await expect(resend()).rejects.toThrow(/sent again 3 times in the last 24 hours/);
    expect(ofType('email.sent')).toHaveLength(BULK_RESENDS_PER_DAY * pending.length);
    // Single reminders are not uses of it, and are not held back by it.
    await expect(assertReinviteAllowed('env1', 'r1')).resolves.toBeUndefined();
    advance(DAY + MINUTE);
    await expect(resend()).resolves.toEqual(pending);
  });

  it('SECURITY: a mail that failed is not a use, so a mail backend that is down does not lock the action for a day', async () => {
    const failing = async () => {
      const grant = await assertBulkResendAllowed('env1', pending);
      for (const row of grant.recipientIds) {
        await record('email.failed', { actorUserId: 'u1', actorRecipientId: row, data: { ...grant.eventData, refusedByAllowlist: false } });
      }
    };
    for (let i = 0; i < BULK_RESENDS_PER_DAY + 2; i++) await failing();
    // Mail works again: the day's uses are all still there.
    for (let i = 0; i < BULK_RESENDS_PER_DAY; i++) await expect(resend()).resolves.toEqual(pending);
    await expect(resend()).rejects.toThrow(/sent again 3 times/);
  });

  it('SECURITY: bounds the failures too, so a broken backend cannot be used to grow the chain', async () => {
    for (let i = 0; i < BULK_RESEND_FAILED_PER_DAY; i++) {
      const grant = await assertBulkResendAllowed('env1', pending);
      for (const row of grant.recipientIds) await record('email.failed', { actorRecipientId: row, data: { ...grant.eventData } });
    }
    await expect(assertBulkResendAllowed('env1', pending)).rejects.toThrow(/has failed 10 times in the last 24 hours/);
    expect(ofType('email.failed')).toHaveLength(BULK_RESEND_FAILED_PER_DAY * pending.length);
    advance(DAY + MINUTE);
    await expect(assertBulkResendAllowed('env1', pending)).resolves.toMatchObject({ recipientIds: pending });
  });

  it('asks for nothing, and counts a row once', async () => {
    await expect(assertBulkResendAllowed('env1', [])).resolves.toEqual({ recipientIds: [], eventData: { bulkResend: true } });
    await expect(resend(['r1', 'r1', 'r2'])).resolves.toEqual(['r1', 'r2']);
  });

  it('SECURITY: past the append ceiling mails only the rows with a reserved mail left, and none when there is none', async () => {
    seedChain(CHAIN_APPEND_MAX.events);
    // r1 has used its reserve on reminders already.
    for (let i = 0; i < MAILS_RESERVED_PER_RECIPIENT; i++) await record('email.sent', { actorRecipientId: 'r1', data: { reminder: true } });
    await expect(resend()).resolves.toEqual(['r2', 'r3']);
    await expect(resend(['r1'])).rejects.toBeInstanceOf(EnvelopeChainFullError);
    // The daily number still holds up here.
    await resend();
    await resend();
    await expect(resend()).rejects.toBeInstanceOf(EnvelopeEventBudgetError);
    // And no row is ever mailed past its reserve, whatever mix of resends and reminders got it there.
    advance(2 * DAY);
    await resend();
    await expect(resend()).rejects.toBeInstanceOf(EnvelopeChainFullError);
    for (const row of pending) {
      expect(mocks.rows.filter((r) => r.actorRecipientId === row && r.seq > CHAIN_APPEND_MAX.events)).toHaveLength(MAILS_RESERVED_PER_RECIPIENT);
    }
  });
});

describe('SECURITY: what the chain records of a share link\'s views', () => {
  const view = (ipAddress: string, shareId = 'share-a') =>
    record('envelope.share_viewed', { ipAddress, userAgent: 'Mozilla/5.0', data: { shareId, viewCount: 1 } });
  const views = (shareId = 'share-a') => ofType('envelope.share_viewed').filter((r) => (r.data as { shareId: string }).shareId === shareId);
  const marked = (flag: string) => views().filter((r) => (r.data as Record<string, unknown>)[flag] === true);

  it('records a view in every window in which the link is viewed, however the views are spaced, the window widening to a day', async () => {
    // The spacing that silenced the page's old gate for good: back every 59 minutes.
    for (let i = 0; i < 30 * 24; i++) {
      await view('198.51.100.7');
      advance(59 * MINUTE);
    }
    // Hourly at first, then every 2, 4, ... hours, then daily: at least one a day, never one an hour for a month.
    expect(views().length).toBeGreaterThanOrEqual(30);
    expect(views().length).toBeLessThan(30 + 5 * THIN_STEP);
    expect(longestSilence('envelope.share_viewed')).toBeLessThanOrEqual(DAY + 59 * MINUTE);
  });

  it('records the first view from each address at once, marked, and a known address by the link\'s window', async () => {
    await view('198.51.100.7');
    await view('203.0.113.9');
    await view('198.51.100.7');
    advance(30 * MINUTE);
    await view('2001:db8::1');
    await view('203.0.113.9');
    expect(views().map((r) => [r.ipAddress, (r.data as { newAddress?: boolean }).newAddress])).toEqual([
      ['198.51.100.7', true], ['203.0.113.9', true], ['2001:db8::1', true],
    ]);
    advance(61 * MINUTE);
    await view('198.51.100.7'); // known: the link has not been recorded for an hour
    await view('203.0.113.9'); // known, and the link was just recorded
    expect(views()).toHaveLength(4);
    expect((views().at(-1)!.data as Record<string, unknown>).newAddress).toBeUndefined();
  });

  it('SECURITY: a viewer who keeps the link\'s window busy cannot keep a new viewer\'s first view off the chain', async () => {
    // One holder views every minute for two days, from one address.
    for (let i = 0; i < 2 * 24 * 60; i++) {
      await view('198.51.100.7');
      advance(MINUTE);
      // A new viewer arrives now and then, always inside the window of the holder's last recorded view.
      if (i % 300 === 7) await view(`2001:db8:1:${i.toString(16)}::1`);
    }
    const firsts = marked('newAddress').map((r) => r.ipAddress);
    expect(firsts).toHaveLength(1 + Math.ceil((2 * 24 * 60 - 7) / 300));
    // The holder's own views: one a window, not one a minute.
    expect(views().length - firsts.length).toBeLessThanOrEqual(2 * 24);
  });

  it('SECURITY: an attacker rotating addresses spends the link\'s hundred, visibly, and still cannot silence it or a new viewer', async () => {
    // A thousand addresses in a few minutes, each in a /64 of its own.
    for (let i = 0; i < 1000; i++) {
      await view(`2001:db8:0:${i.toString(16)}::1`);
      if (i % 100 === 99) advance(MINUTE);
    }
    // The first hundred are each recorded; the rest share one marked view a window.
    expect(marked('newAddress')).toHaveLength(SHARE_ADDRESSES_RECORDED);
    expect(marked('beyondAddressCap')).toHaveLength(1);
    expect(views()).toHaveLength(SHARE_ADDRESSES_RECORDED + 1);

    // A genuine new viewer, while the attacker goes on at one fresh address an hour and reloads from a known one.
    advance(HOUR);
    await view('203.0.113.9');
    expect(views().at(-1)).toMatchObject({ ipAddress: '203.0.113.9', data: { beyondAddressCap: true } });
    for (let hour = 0; hour < 48; hour++) {
      advance(HOUR);
      await view(`198.51.100.${hour}`);
      await view('2001:db8:0:1::1');
      // The genuine viewer comes back: known by now, recorded by the link's window when it is free.
      if (hour % 12 === 5) await view('203.0.113.9');
    }
    // The link was never silent for longer than its window, which has widened from an hour to
    // eight in two days (and never passes a day), and every window shows a viewer beyond the cap.
    expect(longestSilence('envelope.share_viewed')).toBeLessThanOrEqual(8 * HOUR + 10 * MINUTE);
    expect(marked('beyondAddressCap').length).toBeGreaterThanOrEqual(3 * THIN_STEP);
    // What all of that stored: the hundred, and at most two a window.
    expect(views().length).toBeLessThanOrEqual(SHARE_ADDRESSES_RECORDED + 2 * 50 + 2);
    // Another link on the envelope is untouched by all of it.
    await view('203.0.113.9', 'share-b');
    expect(views('share-b')[0]).toMatchObject({ data: { newAddress: true } });
  });

  it('SECURITY: counts an IPv6 viewer as its /64, so one host cannot be a hundred viewers', async () => {
    // One /64, a new address in it for every request.
    for (let i = 0; i < 300; i++) await view(`2001:db8:0:1:${i.toString(16)}::${(i * 7).toString(16)}`);
    expect(views()).toHaveLength(1);
    expect(views()[0]).toMatchObject({ ipAddress: '2001:db8:0:1:0::0', data: { viewer: '2001:db8:0:1::/64', newAddress: true } });
    // The same host written as IPv4-in-IPv6 and as IPv4 is one viewer too.
    await view('::ffff:203.0.113.5');
    await view('203.0.113.5');
    await view('::ffff:cb00:7105');
    expect(marked('newAddress').map((r) => (r.data as { viewer: string }).viewer)).toEqual(['2001:db8:0:1::/64', '203.0.113.5']);
    // Another /64 is another viewer.
    await view('2001:db8:0:2::1');
    expect(marked('newAddress')).toHaveLength(3);
  });

  it('SECURITY: goes by the link alone when the address is not one the proxy vouches for', async () => {
    // 'unknown' is what getClientIp answers when the headers disagree or nothing is trusted.
    for (let i = 0; i < 50; i++) await view('unknown');
    expect(views()).toHaveLength(1);
    expect((views()[0]!.data as Record<string, unknown>).newAddress).toBeUndefined();
    // So nobody can use up the hundred, or pass for a known viewer, with addresses of their own invention.
    expect(marked('newAddress')).toHaveLength(0);
    advance(HOUR);
    await view('unknown');
    expect(views()).toHaveLength(2);
  });

  describe('and of the sealed PDF downloaded through it', () => {
    const download = (ipAddress: string, shareId = 'share-a') =>
      record('envelope.share_downloaded', { ipAddress, userAgent: 'curl/8.5', data: { shareId, viewCount: 1 } });
    const downloads = (shareId = 'share-a') =>
      ofType('envelope.share_downloaded').filter((r) => (r.data as { shareId: string }).shareId === shareId);

    it('SECURITY: records a download whether or not the page was viewed, and apart from the views', async () => {
      // Straight to the download URL: the link's first event of any kind.
      await download('198.51.100.7');
      expect(downloads()).toHaveLength(1);
      expect(downloads()[0]).toMatchObject({
        ipAddress: '198.51.100.7', userAgent: 'curl/8.5', data: { shareId: 'share-a', viewer: '198.51.100.7', newAddress: true },
      });
      // A view a moment earlier, from the same address, does not stand in for the download...
      await view('203.0.113.9');
      await download('203.0.113.9');
      expect(downloads().map((r) => r.ipAddress)).toEqual(['198.51.100.7', '203.0.113.9']);
      // ...nor a download for the view.
      await view('198.51.100.7');
      expect(views().map((r) => r.ipAddress)).toEqual(['203.0.113.9', '198.51.100.7']);
    });

    it('SECURITY: a holder who keeps viewing the page cannot keep a download off the chain', async () => {
      for (let i = 0; i < 24 * 60; i++) {
        await view('198.51.100.7');
        advance(MINUTE);
        if (i % 200 === 7) await download(`2001:db8:1:${i.toString(16)}::1`);
      }
      expect(downloads()).toHaveLength(Math.ceil((24 * 60 - 7) / 200));
      expect(downloads().every((r) => (r.data as { newAddress?: boolean }).newAddress === true)).toBe(true);
    });

    it('SECURITY: a burst of downloads adds one event, and a month of them one a window: bounded like the views', async () => {
      for (let i = 0; i < 500; i++) await download('198.51.100.7');
      expect(downloads()).toHaveLength(1);
      for (let i = 0; i < 30 * 24 * 6; i++) {
        advance(10 * MINUTE);
        await download('198.51.100.7');
      }
      expect(downloads().length).toBeLessThanOrEqual(1 + 30 + 5 * THIN_STEP);
      expect(longestSilence('envelope.share_downloaded')).toBeLessThanOrEqual(DAY + 10 * MINUTE);
      // Rotating addresses: the link's hundred, then one marked download a window.
      for (let i = 0; i < 400; i++) await download(`2001:db8:0:${i.toString(16)}::1`);
      const marked = (flag: string) => downloads().filter((r) => (r.data as Record<string, unknown>)[flag] === true);
      // (The first address of all was the link's own first, a hundredth of the hundred.)
      expect(marked('newAddress')).toHaveLength(SHARE_ADDRESSES_RECORDED);
      expect(marked('beyondAddressCap').length).toBeLessThanOrEqual(1);
      // None of which used up the views' own hundred, or another link's.
      await view('192.0.2.1');
      expect(views().at(-1)).toMatchObject({ data: { newAddress: true } });
      await download('192.0.2.1', 'share-b');
      expect(downloads('share-b')[0]).toMatchObject({ data: { newAddress: true } });
    });

    it('stores what it marks, hashed like any event: a chain with one in it verifies as before', async () => {
      await download('198.51.100.7');
      const row = mocks.rows[0]!;
      expect(row.data).toEqual({ shareId: 'share-a', viewCount: 1, viewer: '198.51.100.7', newAddress: true });
      expect(row.eventHash).toBe(await hashAuditEventBody({
        envelopeId: 'env1', seq: 1, type: 'envelope.share_downloaded', actorUserId: null, actorRecipientId: null, actorEmail: null,
        actorName: null, ipAddress: '198.51.100.7', userAgent: 'curl/8.5', data: row.data as Record<string, unknown>, prevHash: GENESIS_PREV_HASH,
        createdAt: row.createdAt.toISOString(),
      }));
    });

    it('is never refused: on a chain with no room it is left out, and the download goes on', async () => {
      seedChain(CHAIN_SIGNER_FLOOR);
      await expect(download('198.51.100.7')).resolves.toBeUndefined();
      expect(downloads()).toHaveLength(0);
      // Sealed (as an envelope with a share link is): held to its window alone.
      mocks.sealed = true;
      await download('198.51.100.7');
      expect(downloads()).toHaveLength(1);
    });
  });

  it('follows SHARE_VIEW_AUDIT_WINDOW_MINUTES for its window', async () => {
    vi.stubEnv('SHARE_VIEW_AUDIT_WINDOW_MINUTES', '5');
    await view('198.51.100.7');
    advance(4 * MINUTE);
    await view('198.51.100.7');
    advance(2 * MINUTE);
    await view('198.51.100.7');
    expect(views()).toHaveLength(2);
  });

  it('stores what it marks: the mark is in the hash', async () => {
    await view('198.51.100.7');
    const row = mocks.rows[0]!;
    expect(row.data).toEqual({ shareId: 'share-a', viewCount: 1, viewer: '198.51.100.7', newAddress: true });
    expect(row.eventHash).toBe(await hashAuditEventBody({
      envelopeId: 'env1', seq: 1, type: 'envelope.share_viewed', actorUserId: null, actorRecipientId: null, actorEmail: null,
      actorName: null, ipAddress: '198.51.100.7', userAgent: 'Mozilla/5.0', data: row.data as Record<string, unknown>, prevHash: GENESIS_PREV_HASH,
      createdAt: row.createdAt.toISOString(),
    }));
  });
});

describe('text is cut on code points, wherever it is cut', () => {
  const wellFormed = (text: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
  const samples = ['a\uD83D\uDE00b', '\uD83D\uDE00\uD83D\uDE00\uD83D\uDE00', 'é\uD83D\uDE00日\uD83D\uDE00', 'ab\uD83D\uDE00', '\uD83D\uDE00'];

  it('SECURITY: never leaves half a surrogate pair, at any byte limit', () => {
    expect(clampAuditText('a\uD83D\uDE00b', 4)).toBe('a');
    expect(clampAuditText('a\uD83D\uDE00b', 5)).toBe('a\uD83D\uDE00');
    for (const text of samples) {
      for (let max = 0; max <= Buffer.byteLength(text) + 1; max++) {
        const cut = clampAuditText(text, max);
        expect(wellFormed(cut), `${JSON.stringify(text)} at ${max}`).toBe(true);
        expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(max);
        expect(text.startsWith(cut)).toBe(true);
        // Nothing more would have fitted: the next code point is too long.
        const next = Array.from(text.slice(cut.length))[0];
        if (next) expect(Buffer.byteLength(cut + next)).toBeGreaterThan(max);
      }
    }
  });

  it('stores data cut to its size with no half pair in it, so the insert cannot fail', async () => {
    for (let pad = 0; pad < 8; pad++) {
      mocks.rows.length = 0;
      await record('recipient.field_filled', { ...alice, data: { fieldId: 'f1', note: 'x'.repeat(pad) + '\uD83D\uDE00'.repeat(2000) } });
      const data = mocks.rows[0]!.data as { note: string; truncated: boolean };
      expect(data.truncated).toBe(true);
      expect(wellFormed(data.note), `pad ${pad}`).toBe(true);
      expect(eventTextBytes(mocks.rows[0] as never) + EVENT_FIXED_BYTES).toBeLessThanOrEqual(OTHER_EVENT_MAX_BYTES);
    }
  });

  it('cuts the header texts of an event the same way', async () => {
    for (let pad = 0; pad < 4; pad++) {
      mocks.rows.length = 0;
      await opened({ userAgent: 'u'.repeat(509 + pad) + '\uD83D\uDE00', actorName: 'n'.repeat(317 + pad) + '\uD83D\uDE00' });
      const row = mocks.rows[0]!;
      expect(wellFormed(row.userAgent as string) && wellFormed(row.actorName as string)).toBe(true);
      expect(row.userAgent as string).not.toContain('\uFFFD');
    }
  });
});

describe('the recipient cap, wherever recipients are added', () => {
  it('has one text', () => {
    expect(() => assertRecipientCount(ENVELOPE_MAX_RECIPIENTS)).not.toThrow();
    expect(() => assertRecipientCount(ENVELOPE_MAX_RECIPIENTS + 1)).toThrow('An envelope can have at most 100 recipients.');
  });
});


describe('measuring a chain before sending or sealing it', () => {
  it('accepts an ordinary chain for both', async () => {
    for (let i = 0; i < 20; i++) await record('envelope.field_added', { actorUserId: 'u1' });
    await expect(assertChainSendable('env1')).resolves.toBeUndefined();
    await expect(assertChainSealable('env1')).resolves.toBeUndefined();
  });

  it('refuses to send a draft whose chain is over the send ceiling', async () => {
    seedChain(CHAIN_SEND_MAX.events + 1);
    await expect(assertChainSendable('env1')).rejects.toBeInstanceOf(AuditChainTooLargeError);
    await expect(assertChainSealable('env1')).resolves.toBeUndefined();
  });

  it('refuses to seal a chain over the seal ceiling, by count or by bytes', async () => {
    seedChain(getChainSealMax().events + 1);
    await expect(assertChainSealable('env1')).rejects.toMatchObject({ stage: 'seal', code: 'audit_chain_too_large' });
    mocks.rows.length = 0;
    seedChain(10);
    mocks.extraBytes = getChainSealMax().bytes;
    await expect(assertChainSealable('env1')).rejects.toBeInstanceOf(AuditChainTooLargeError);
  });

  it('lets an operator raise the seal ceiling (the env loader refuses a lower or malformed one: env.audit-chain.test.ts)', async () => {
    const standard = getChainSealMax();
    seedChain(standard.events + 500);
    await expect(assertChainSealable('env1')).rejects.toBeInstanceOf(AuditChainTooLargeError);
    mocks.env = { AUDIT_CHAIN_SEAL_MAX_EVENTS: standard.events + 1000 };
    await expect(assertChainSealable('env1')).resolves.toBeUndefined();
    // Never below the default, whatever reaches it.
    mocks.env = { AUDIT_CHAIN_SEAL_MAX_EVENTS: 10, AUDIT_CHAIN_SEAL_MAX_BYTES: undefined };
    expect(getChainSealMax()).toEqual(standard);
  });

});

describe('SECURITY: the size the byte arithmetic gives each event is enforced where events are made storable', () => {
  const stored = () => mocks.rows.at(-1)!;
  const measured = (row: Record<string, unknown>) => eventTextBytes(row as never) + EVENT_FIXED_BYTES;

  it('gives every type a size, or measures it as a change', () => {
    for (const type of ENVELOPE_EVENT_TYPES) {
      const max = eventMaxBytes(type);
      // A change is measured against the append ceiling; all but the upload, whose first per field is recorded past it.
      if (EVENT_POLICY[type].kind === 'change' && type !== 'recipient.attachment_uploaded') expect(max, type).toBeNull();
      else expect([OTHER_EVENT_MAX_BYTES, ONCE_EVENT_MAX_BYTES], type).toContain(max);
    }
    expect(eventMaxBytes('recipient.field_filled')).toBe(OTHER_EVENT_MAX_BYTES);
    expect(eventMaxBytes('recipient.declined')).toBe(ONCE_EVENT_MAX_BYTES);
    expect(eventMaxBytes('recipient.attachment_uploaded')).toBe(OTHER_EVENT_MAX_BYTES);
  });

  it('records an event whose data is over its size, cut to fit and marked, rather than refusing a signer', async () => {
    await record('recipient.field_filled', {
      ...alice, userAgent: 'U'.repeat(5000),
      data: { fieldId: 'f1', type: 'TEXT', note: 'x'.repeat(50_000), nested: { more: ['y'.repeat(9000), 'short'] } },
    });
    const row = stored();
    expect(measured(row)).toBeLessThanOrEqual(OTHER_EVENT_MAX_BYTES);
    expect(row.data).toMatchObject({ fieldId: 'f1', type: 'TEXT', truncated: true, nested: { more: [expect.any(String), 'short'] } });
    // What is stored is what was hashed: the chain verifies.
    expect(row.eventHash).toBe(await hashAuditEventBody({
      envelopeId: 'env1', seq: 1, type: 'recipient.field_filled', actorUserId: null, actorRecipientId: 'r1',
      actorEmail: 'alice@example.com', actorName: null, ipAddress: null, userAgent: row.userAgent as string,
      data: row.data as Record<string, unknown>, prevHash: GENESIS_PREV_HASH, createdAt: row.createdAt.toISOString(),
    }));
  });

  it('leaves every shape recorded today untouched', async () => {
    const reason = '\uD83D\uDE00'.repeat(1000); // a decline reason of 2000 UTF-16 units, 4000 bytes
    await record('recipient.declined', { ...alice, data: { reason } });
    expect(stored().data).toEqual({ reason });
    const upload = { fieldId: 'c'.repeat(25), recipientId: 'c'.repeat(25), filename: '\uD83D\uDE00'.repeat(128), sha256: 'f'.repeat(64), sizeBytes: 1, mimeType: 'application/pdf' };
    await record('recipient.attachment_uploaded', { ...alice, data: upload });
    expect(stored().data).toEqual(upload);
    const documents = Array.from({ length: 25 }, (_, i) => ({ itemId: `${'c'.repeat(24)}${i % 10}`, canonicalSha256: 'a'.repeat(64) }));
    await record('envelope.sent', { actorUserId: 'u1', data: { routingMode: 'PARALLEL', recipientCount: 100, documents } });
    expect(stored().data).toEqual({ routingMode: 'PARALLEL', recipientCount: 100, documents });
  });

  it('leaves an upload naming its holder untouched at every text\'s longest', async () => {
    // The upload event carries the holder's email and name (attachment-holder.ts):
    // with each clamped text and the filename at their longest, its data is still not cut.
    const upload = { fieldId: 'c'.repeat(25), recipientId: 'c'.repeat(25), filename: '😀'.repeat(128), sha256: 'f'.repeat(64), sizeBytes: 1, mimeType: 'application/pdf' };
    await record('recipient.attachment_uploaded', {
      actorRecipientId: 'r1', actorEmail: 'e'.repeat(AUDIT_ACTOR_TEXT_MAX_BYTES), actorName: 'n'.repeat(AUDIT_ACTOR_TEXT_MAX_BYTES),
      ipAddress: '9'.repeat(64), userAgent: 'U'.repeat(5000), data: upload,
    });
    expect(stored().data).toEqual(upload);
    expect(measured(stored())).toBeLessThanOrEqual(OTHER_EVENT_MAX_BYTES);
  });

  it('holds a once-per-envelope event to its own, larger size', async () => {
    await record('envelope.voided_by_sender', { actorUserId: 'u1', data: { reason: 'z'.repeat(100_000) } });
    expect(measured(stored())).toBeLessThanOrEqual(ONCE_EVENT_MAX_BYTES);
    expect(measured(stored())).toBeGreaterThan(ONCE_EVENT_MAX_BYTES - 64);
    expect(stored().data).toMatchObject({ truncated: true });
  });

  it('refuses a change too large to record, writing nothing, and takes one of ordinary size', async () => {
    await expect(record('envelope.corrected', { actorUserId: 'u1', data: { operation: 'updateMessage', before: 'a'.repeat(20_000), after: 'b'.repeat(20_000) } }))
      .rejects.toThrow(/too large to record/);
    expect(mocks.rows).toHaveLength(0);
    await record('envelope.corrected', { actorUserId: 'u1', data: { operation: 'updateMessage', before: 'a'.repeat(4000), after: 'b'.repeat(4000) } });
    expect(stored().data).toMatchObject({ before: 'a'.repeat(4000) });
  });

  it('throws, as a programming error, for data over the size with no text left to cut', () => {
    const numbers = Array.from({ length: 2000 }, (_, i) => i);
    expect(() => boundEventData({ envelopeId: 'env1', type: 'recipient.signed', data: { numbers } })).toThrow(/too large to record/);
  });

});
