import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * resendSigningLinks against a small in-memory recipient table, with the
 * real mint/pin/mail path of lifecycle.ts underneath (only the token signer,
 * the mail backend and the audit writer are stubbed), so the tests see which
 * people were mailed, with which link, and what was recorded. The table
 * evaluates the `where` of every statement, including the conditions on the
 * envelope, as Postgres would at that moment.
 */
interface Row {
  id: string;
  envelopeId: string;
  name: string;
  email: string;
  recipientRole: string;
  signingStatus: string;
  signingOrder: number;
  sendStatus: string;
  tokenJti: string | null;
  currentTokenExpiresAt: Date | null;
  lastReminderSentAt: Date | null;
  sentAt: Date | null;
}

const mocks = vi.hoisted(() => ({
  rows: [] as Row[],
  envelope: null as Record<string, unknown> | null,
  chainSeq: 0,
  /** Mails carrying `bulkResend` in the last 24 hours, per recipient row. */
  bulkToday: {} as Record<string, number>,
  /** Mails recorded past the append ceiling, per recipient row. */
  reservedUsed: {} as Record<string, number>,
  budgetChecks: 0,
  sendMail: vi.fn(),
  event: vi.fn(),
  minted: 0,
}));

type Where = Record<string, unknown>;

/** One Prisma scalar filter against one value. */
function test(value: unknown, want: unknown): boolean {
  if (want && typeof want === 'object' && !(want instanceof Date)) {
    const f = want as { in?: unknown[]; lt?: Date; gt?: Date };
    if (f.in) return f.in.includes(value);
    if (f.lt) return value instanceof Date && value < f.lt;
    if (f.gt) return value instanceof Date && value > f.gt;
  }
  if (want instanceof Date) return value instanceof Date && value.getTime() === want.getTime();
  return value === want;
}

function matches(record: Record<string, unknown>, where: Where): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return (want as Where[]).some((alt) => matches(record, alt));
    if (key === 'AND') return (want as Where[]).every((part) => matches(record, part));
    if (key === 'envelope') return !!mocks.envelope && matches(mocks.envelope, want as Where);
    return test(record[key], want);
  });
}
const rowMatches = (row: Row, where: Where) => matches(row as unknown as Record<string, unknown>, where);

vi.mock('../prisma', () => ({
  prisma: {
    envelope: {
      findFirst: async ({ where }: { where: { id: string; orgId: string } }) =>
        mocks.envelope && mocks.envelope.id === where.id && mocks.envelope.orgId === where.orgId
          ? { ...mocks.envelope, recipients: mocks.rows.map((r) => ({ ...r })) }
          : null,
    },
    recipient: {
      updateMany: async ({ where, data }: { where: Where; data: Partial<Row> }) => {
        const hit = mocks.rows.filter((r) => rowMatches(r, where));
        for (const row of hit) Object.assign(row, data);
        return { count: hit.length };
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<Row> }) =>
        Object.assign(mocks.rows.find((r) => r.id === where.id)!, data),
      findUnique: async ({ where }: { where: { id: string } }) => mocks.rows.find((r) => r.id === where.id) ?? null,
      findFirst: async ({ where }: { where: Where }) => mocks.rows.find((r) => rowMatches(r, where)) ?? null,
    },
    user: { findUnique: async () => ({ name: 'Sam Sender' }) },
    organisation: { findUnique: async () => null },
    auditEvent: {
      // The chain's head.
      findFirst: async () => (mocks.chainSeq ? { seq: mocks.chainSeq } : null),
      // assertBulkResendAllowed's two counts: the day's resends (filtered on
      // data), and the reserved mails used (filtered on seq).
      groupBy: async ({ where }: { where: { data?: unknown; actorRecipientId?: { in: string[] } } }) => {
        if (where.data) mocks.budgetChecks++;
        const counts = where.data ? mocks.bulkToday : mocks.reservedUsed;
        return Object.entries(counts)
          .filter(([id]) => !where.actorRecipientId || where.actorRecipientId.in.includes(id))
          .map(([actorRecipientId, n]) => ({ actorRecipientId, _count: { _all: n } }));
      },
    },
  },
}));
vi.mock('../signing/token', () => ({
  mintSigningToken: async ({ recipientId }: { recipientId: string }) => {
    mocks.minted++;
    return { token: `token-${recipientId}-${mocks.minted}`, jti: `jti-${recipientId}-${mocks.minted}`, expiresAt: new Date(Date.now() + 86_400_000) };
  },
}));
vi.mock('../audit/envelope', () => ({ recordEnvelopeEvent: mocks.event }));
vi.mock('../mail', () => ({ sendMail: mocks.sendMail }));
vi.mock('../env', () => ({ getEnv: () => ({ PUBLIC_URL: 'http://localhost:3738/DocuRidge' }) }));
vi.mock('../pdf/seal', () => ({ buildSealedEnvelope: vi.fn(), persistSealedEnvelope: vi.fn() }));

import { BULK_RESENDS_PER_DAY, CHAIN_APPEND_MAX, MAILS_RESERVED_PER_RECIPIENT } from '../audit/chain-budget';
import {
  describeResend,
  lastResend,
  resendSigningLinks,
  RESEND_BUDGET_MS,
  RESEND_CONCURRENCY,
  RESEND_COOLDOWN_MS,
  RESEND_MAIL_WAIT_MS,
  type ResendLinksResult,
} from './resend-links';

const owner = { userId: 'u_owner', orgId: 'org_1', role: 'SENDER' as const };
const OLD_EXPIRY = new Date('2030-01-01T00:00:00Z');

function recipient(n: number, over: Partial<Row> = {}): Row {
  return {
    id: `r${n}`,
    envelopeId: 'env_1',
    name: `Signer ${n}`,
    email: `signer${n}@example.com`,
    recipientRole: 'SIGNER',
    signingStatus: 'NOT_SIGNED',
    signingOrder: n,
    sendStatus: 'SENT',
    tokenJti: `old-jti-${n}`,
    currentTokenExpiresAt: OLD_EXPIRY,
    lastReminderSentAt: null,
    sentAt: new Date(Date.now() - 3 * 86_400_000),
    ...over,
  };
}

function setEnvelope(routingMode: 'PARALLEL' | 'SEQUENTIAL', rows: Row[], over: Record<string, unknown> = {}) {
  mocks.rows = rows;
  mocks.envelope = {
    id: 'env_1', orgId: 'org_1', createdById: 'u_owner', title: 'Lease', status: 'IN_PROGRESS', routingMode,
    message: null, expiresAt: null, meta: null, deletedAt: null, ...over,
  };
}

const empty: ResendLinksResult = { sent: [], failed: [], recentlyMailed: [], changed: [], notRecordable: [], inProgress: [], notReached: [] };
const mailedTo = () => mocks.sendMail.mock.calls.map(([mail]) => mail.to as string);
const delivered = { delivered: true, refusedByAllowlist: false, messageId: 'm' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  mocks.minted = 0;
  mocks.chainSeq = 10;
  mocks.bulkToday = {};
  mocks.reservedUsed = {};
  mocks.budgetChecks = 0;
  mocks.sendMail.mockResolvedValue(delivered);
});

describe('resendSigningLinks', () => {
  it('mails every pending signer of a parallel envelope once, each with a link that replaces the old one', async () => {
    setEnvelope('PARALLEL', [
      recipient(1),
      recipient(2, { signingStatus: 'SIGNED' }),
      recipient(3),
      recipient(4, { recipientRole: 'CC' }),
      recipient(5, { recipientRole: 'APPROVER' }),
    ]);
    const result = await resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });

    expect(result).toEqual({ ...empty, sent: ['Signer 1', 'Signer 3', 'Signer 5'] });
    expect(mailedTo().sort()).toEqual(['signer1@example.com', 'signer3@example.com', 'signer5@example.com']);
    // The chain's rule is asked once for the whole resend, not per mail.
    expect(mocks.budgetChecks).toBe(1);
    for (const n of [1, 3, 5]) {
      const row = mocks.rows.find((r) => r.id === `r${n}`)!;
      expect(row.tokenJti).toMatch(new RegExp(`^jti-r${n}-`));
      const mail = mocks.sendMail.mock.calls.find(([m]) => m.to === row.email)![0];
      expect(mail.text).toContain(`/sign/token-r${n}-`);
    }
    // The signed and the copied recipient keep what they had.
    expect(mocks.rows[1]!.tokenJti).toBe('old-jti-2');
    expect(mocks.rows[3]!.tokenJti).toBe('old-jti-4');
  });

  it('records each mail with its recipient row, the user who asked, the run, and the mark the daily limit counts', async () => {
    setEnvelope('PARALLEL', [recipient(1), recipient(2)]);
    await resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
    expect(mocks.event).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.event.mock.calls.map(([e]) => e);
    expect(first).toEqual({
      envelopeId: 'env_1',
      type: 'email.sent',
      actorUserId: 'u_owner',
      actorRecipientId: expect.stringMatching(/^r[12]$/),
      actorEmail: expect.stringMatching(/^signer[12]@example\.com$/),
      data: { resend: true, resendId: expect.stringMatching(/^[A-Za-z0-9_-]{12}$/), bulkResend: true, messageId: 'm', refusedByAllowlist: false },
    });
    // One id for the run.
    expect(second.data.resendId).toBe(first.data.resendId);
  });

  it('mails only the signer whose turn it is when the envelope goes in order', async () => {
    setEnvelope('SEQUENTIAL', [recipient(1, { signingStatus: 'SIGNED' }), recipient(2), recipient(3, { tokenJti: null, sendStatus: 'NOT_SENT' })]);
    const result = await resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
    expect(result.sent).toEqual(['Signer 2']);
    expect(mailedTo()).toEqual(['signer2@example.com']);
    expect(mocks.rows[2]!.tokenJti).toBeNull();
  });

  describe('each signer once', () => {
    it('does not mail anyone a second time within the cooldown, however often or concurrently it is asked', async () => {
      setEnvelope('PARALLEL', [recipient(1), recipient(2), recipient(3)]);
      const [a, b] = await Promise.all([
        resendSigningLinks({ ctx: owner, envelopeId: 'env_1' }),
        resendSigningLinks({ ctx: owner, envelopeId: 'env_1' }),
      ]);
      expect([...a.sent, ...b.sent].sort()).toEqual(['Signer 1', 'Signer 2', 'Signer 3']);
      expect(mailedTo().sort()).toEqual(['signer1@example.com', 'signer2@example.com', 'signer3@example.com']);

      const again = await resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
      expect(again).toEqual({ ...empty, recentlyMailed: ['Signer 1', 'Signer 2', 'Signer 3'] });
      expect(mocks.sendMail).toHaveBeenCalledTimes(3);

      // After the cooldown it works again.
      const later = () => new Date(Date.now() + RESEND_COOLDOWN_MS + 1000);
      expect((await resendSigningLinks({ ctx: owner, envelopeId: 'env_1', now: later })).sent).toHaveLength(3);
    });

    it('leaves alone a signer who was just sent a reminder, and one whose invitation just went out', async () => {
      const justNow = new Date(Date.now() - 60_000);
      setEnvelope('PARALLEL', [
        recipient(1, { lastReminderSentAt: justNow }),
        // Send, advance and correction set sentAt, not lastReminderSentAt.
        recipient(2, { sentAt: justNow }),
        recipient(3),
      ]);
      const result = await resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
      expect(result.sent).toEqual(['Signer 3']);
      expect(result.recentlyMailed).toEqual(['Signer 1', 'Signer 2']);
      expect(mailedTo()).toEqual(['signer3@example.com']);
    });

    it('writes the time of each claim, not the time the run began', async () => {
      setEnvelope('PARALLEL', Array.from({ length: RESEND_CONCURRENCY + 1 }, (_, i) => recipient(i + 1)));
      let tick = 0;
      const base = Date.now();
      const clock = () => new Date(base + 1000 * tick++);
      await resendSigningLinks({ ctx: owner, envelopeId: 'env_1', now: clock });
      const times = mocks.rows.map((r) => r.lastReminderSentAt!.getTime());
      expect(new Set(times).size).toBe(times.length);
      // The last one was claimed in a later batch, after the first batch's mail.
      expect(times[times.length - 1]! - times[0]!).toBeGreaterThanOrEqual(RESEND_CONCURRENCY * 1000);
    });
  });

  describe('an envelope that closes while the run is under way', () => {
    // Voiding, a decline and expiry change the envelope, not its other
    // recipient rows, which stay NOT_SIGNED.
    it.each([
      ['voided', { status: 'VOIDED' }],
      ['declined by one signer', { status: 'DECLINED' }],
      ['past its deadline', { expiresAt: new Date(Date.now() - 1000) }],
    ])('%s: nobody further is claimed, pinned, mailed or recorded', async (_label, change) => {
      setEnvelope('PARALLEL', Array.from({ length: RESEND_CONCURRENCY + 3 }, (_, i) => recipient(i + 1)));
      let mails = 0;
      mocks.sendMail.mockImplementation(async () => {
        // The envelope closes while the first batch is with the mail server.
        if (++mails === 1) Object.assign(mocks.envelope!, change);
        return delivered;
      });
      const result = await resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
      expect(mocks.sendMail.mock.calls.length).toBeLessThanOrEqual(RESEND_CONCURRENCY);
      expect(result.changed).toEqual(['Signer 9', 'Signer 10', 'Signer 11']);
      for (const row of mocks.rows.slice(RESEND_CONCURRENCY)) {
        expect(row).toMatchObject({ tokenJti: expect.stringMatching(/^old-jti-/), lastReminderSentAt: null });
      }
      expect(mocks.event).toHaveBeenCalledTimes(mocks.sendMail.mock.calls.length);
    });

    it('a link is not pinned, and no mail sent, when the envelope closes between a claim and its pin', async () => {
      setEnvelope('PARALLEL', [recipient(1)]);
      // Closes right after the claim: the mint is the next thing that happens.
      const token = await import('../signing/token');
      const mint = vi.spyOn(token, 'mintSigningToken').mockImplementationOnce(async () => {
        mocks.envelope!.status = 'VOIDED';
        return { token: 't', jti: 'new-jti', expiresAt: new Date(Date.now() + 1000) } as never;
      });
      const result = await resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
      mint.mockRestore();
      expect(result).toEqual({ ...empty, changed: ['Signer 1'] });
      expect(mocks.sendMail).not.toHaveBeenCalled();
      expect(mocks.rows[0]).toMatchObject({ tokenJti: 'old-jti-1', lastReminderSentAt: null });
    });
  });

  describe('a mail the backend does not accept', () => {
    it('leaves that signer exactly as they were: old link, old cooldown; and is tried again by the next click', async () => {
      setEnvelope('PARALLEL', [recipient(1), recipient(2)]);
      mocks.sendMail.mockImplementation(async (mail: { to: string }) =>
        mail.to === 'signer1@example.com' ? { delivered: false, refusedByAllowlist: false } : delivered,
      );
      const result = await resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
      expect(result).toEqual({ ...empty, failed: ['Signer 1'], sent: ['Signer 2'] });
      expect(mocks.rows[0]).toMatchObject({
        tokenJti: 'old-jti-1',
        currentTokenExpiresAt: OLD_EXPIRY,
        lastReminderSentAt: null,
        sendStatus: 'FAILED',
      });
      expect(mocks.event).toHaveBeenCalledWith(expect.objectContaining({ type: 'email.failed', actorUserId: 'u_owner', actorRecipientId: 'r1' }));

      // A second click, well inside the cooldown, retries the failed one and only that one.
      mocks.sendMail.mockResolvedValue(delivered);
      const again = await resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
      expect(again).toEqual({ ...empty, sent: ['Signer 1'], recentlyMailed: ['Signer 2'] });
    });

    it('treats a mail backend that throws the same way', async () => {
      setEnvelope('PARALLEL', [recipient(1)]);
      mocks.sendMail.mockRejectedValue(new Error('connection refused'));
      const result = await resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
      expect(result).toEqual({ ...empty, failed: ['Signer 1'] });
      expect(mocks.rows[0]).toMatchObject({ tokenJti: 'old-jti-1', lastReminderSentAt: null });
    });

    it('stops after a batch in which nothing got through, and says who was not tried', async () => {
      setEnvelope('PARALLEL', Array.from({ length: RESEND_CONCURRENCY * 3 }, (_, i) => recipient(i + 1)));
      mocks.sendMail.mockResolvedValue({ delivered: false, refusedByAllowlist: false });
      const result = await resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
      expect(mocks.sendMail).toHaveBeenCalledTimes(RESEND_CONCURRENCY);
      expect(result.failed).toHaveLength(RESEND_CONCURRENCY);
      expect(result.notReached).toHaveLength(RESEND_CONCURRENCY * 2);
      expect(mocks.rows.every((r) => r.tokenJti!.startsWith('old-jti-') && r.lastReminderSentAt === null)).toBe(true);
    });
  });

  describe('bounded in time', () => {
    it('sends RESEND_CONCURRENCY at a time', async () => {
      setEnvelope('PARALLEL', Array.from({ length: 20 }, (_, i) => recipient(i + 1)));
      let inFlight = 0;
      let most = 0;
      mocks.sendMail.mockImplementation(async () => {
        most = Math.max(most, ++inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        return delivered;
      });
      const result = await resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
      expect(result.sent).toHaveLength(20);
      expect(most).toBe(RESEND_CONCURRENCY);
    });

    it('with 100 signers and a mail server that never answers, returns within the stated worst case, having started one batch', async () => {
      vi.useFakeTimers();
      setEnvelope('PARALLEL', Array.from({ length: 100 }, (_, i) => recipient(i + 1)));
      mocks.sendMail.mockImplementation(() => new Promise(() => undefined));
      const started = Date.now();
      const run = resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
      await vi.advanceTimersByTimeAsync(RESEND_MAIL_WAIT_MS + 10);
      const result = await run;
      expect(Date.now() - started).toBeLessThanOrEqual(RESEND_BUDGET_MS + RESEND_MAIL_WAIT_MS);
      expect(result.inProgress).toHaveLength(RESEND_CONCURRENCY);
      expect(result.notReached).toHaveLength(100 - RESEND_CONCURRENCY);
      expect(mocks.sendMail).toHaveBeenCalledTimes(RESEND_CONCURRENCY);
    });

    it('starts no new mail once the time budget is used up, even while mail is getting through', async () => {
      vi.useFakeTimers();
      setEnvelope('PARALLEL', Array.from({ length: 100 }, (_, i) => recipient(i + 1)));
      // Every mail takes 10 s and is delivered.
      mocks.sendMail.mockImplementation(() => new Promise((r) => setTimeout(() => r(delivered), 10_000)));
      const started = Date.now();
      const run = resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
      await vi.advanceTimersByTimeAsync(RESEND_BUDGET_MS + RESEND_MAIL_WAIT_MS);
      const result = await run;
      expect(Date.now() - started).toBeLessThanOrEqual(RESEND_BUDGET_MS + RESEND_MAIL_WAIT_MS);
      expect(result.sent).toHaveLength(RESEND_CONCURRENCY * 3);
      expect(result.notReached).toHaveLength(100 - RESEND_CONCURRENCY * 3);
    });
  });

  it('is refused, with no one claimed or mailed, once the envelope has had its resends for the day', async () => {
    setEnvelope('PARALLEL', [recipient(1), recipient(2)]);
    mocks.bulkToday = { r1: BULK_RESENDS_PER_DAY, r2: 1 };
    await expect(resendSigningLinks({ ctx: owner, envelopeId: 'env_1' })).rejects.toThrow(
      /sent again 3 times in the last 24 hours\. Try again tomorrow\./,
    );
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.rows.every((r) => r.lastReminderSentAt === null && r.tokenJti!.startsWith('old-'))).toBe(true);
  });

  describe('on a chain at its append ceiling', () => {
    beforeEach(() => {
      mocks.chainSeq = CHAIN_APPEND_MAX.events;
    });

    it('still mails signers who have a reserved mail left, and names the ones who do not', async () => {
      setEnvelope('PARALLEL', [recipient(1), recipient(2), recipient(3)]);
      mocks.reservedUsed = { r2: MAILS_RESERVED_PER_RECIPIENT, r3: MAILS_RESERVED_PER_RECIPIENT - 1 };
      const result = await resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
      expect(result).toEqual({ ...empty, sent: ['Signer 1', 'Signer 3'], notRecordable: ['Signer 2'] });
      expect(mailedTo().sort()).toEqual(['signer1@example.com', 'signer3@example.com']);
      // The one left out keeps the link and the cooldown they had.
      expect(mocks.rows[1]).toMatchObject({ tokenJti: 'old-jti-2', lastReminderSentAt: null });
    });

    it('mails no one when no signer can have another mail recorded', async () => {
      setEnvelope('PARALLEL', [recipient(1), recipient(2)]);
      mocks.reservedUsed = { r1: MAILS_RESERVED_PER_RECIPIENT, r2: MAILS_RESERVED_PER_RECIPIENT };
      await expect(resendSigningLinks({ ctx: owner, envelopeId: 'env_1' })).rejects.toThrow(/audit trail is full/);
      expect(mocks.sendMail).not.toHaveBeenCalled();
      expect(mocks.rows.every((r) => r.lastReminderSentAt === null)).toBe(true);
    });
  });

  describe('who may', () => {
    it.each([
      ['another org', { userId: 'u_x', orgId: 'org_2', role: 'ADMIN' as const }, /not found/i],
      ['a viewer', { userId: 'u_v', orgId: 'org_1', role: 'VIEWER' as const }, /./],
      // Any sender may send their own envelopes; this one is a colleague's.
      ['a sender of the same org who does not own the envelope', { userId: 'u_other', orgId: 'org_1', role: 'SENDER' as const }, /./],
    ])('refuses %s before anything is mailed', async (_label, ctx, message) => {
      setEnvelope('PARALLEL', [recipient(1)]);
      await expect(resendSigningLinks({ ctx, envelopeId: 'env_1' })).rejects.toThrow(message);
      expect(mocks.sendMail).not.toHaveBeenCalled();
      expect(mocks.budgetChecks).toBe(0);
      expect(mocks.rows[0]).toMatchObject({ tokenJti: 'old-jti-1', lastReminderSentAt: null });
    });

    it.each([
      ['the sender', owner],
      ['an admin of the org', { userId: 'u_admin', orgId: 'org_1', role: 'ADMIN' as const }],
    ])('lets %s', async (_label, ctx) => {
      setEnvelope('PARALLEL', [recipient(1)]);
      expect((await resendSigningLinks({ ctx, envelopeId: 'env_1' })).sent).toEqual(['Signer 1']);
    });
  });

  it.each(['DRAFT', 'COMPLETED', 'VOIDED', 'DECLINED', 'EXPIRED'])('refuses a %s envelope', async (status) => {
    setEnvelope('PARALLEL', [recipient(1)], { status });
    await expect(resendSigningLinks({ ctx: owner, envelopeId: 'env_1' })).rejects.toThrow(/awaiting signature/);
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it('says so when no one is waiting', async () => {
    setEnvelope('PARALLEL', [recipient(1, { signingStatus: 'SIGNED' })]);
    await expect(resendSigningLinks({ ctx: owner, envelopeId: 'env_1' })).rejects.toThrow(/No pending signer/);
  });
});

describe('describeResend', () => {
  it('says exactly who has a new link and who does not', () => {
    const text = describeResend({
      sent: ['Ann', 'Bo'],
      failed: ['Cy'],
      recentlyMailed: ['Di'],
      changed: ['Ed'],
      notRecordable: ['Flo'],
      inProgress: ['Gus'],
      notReached: ['Hal', 'Ida'],
    });
    expect(text).toContain('New signing links sent to 2 signers. Their earlier links no longer work.');
    expect(text).toContain('The email to Cy was not delivered. No new link reached them, and the link they had before was left as it was: it works only if it worked before. Use Send reminder to mail each of them a new one.');
    expect(text).toContain('The email to Gus is still being delivered.');
    expect(text).toContain('Hal, Ida: not mailed, because the mail server was not accepting mail. Their links are unchanged.');
    expect(text).toContain('Di: not mailed again, because an email with a signing link was sent to them in the last 10 minutes.');
    expect(text).toContain('Ed: not mailed, because they signed, were replaced, or the document was closed in the meantime.');
    expect(text).toContain("Flo: not mailed, because this document's audit trail is full and cannot record another email to them. Their links are unchanged. If those links no longer work, void the document and send a new copy.");
    // Never the two claims that were false: that a failed signer "already
    // received a link", or that a link from before a rotation still works.
    expect(text).not.toMatch(/already received/);
    expect(text).not.toMatch(/can use the latest link/);
  });

  it('blames time, not the mail server, when everything tried got through', () => {
    expect(describeResend({ ...empty, sent: ['Ann'], notReached: ['Bo'] })).toContain('Bo: not mailed, because this took too long.');
  });
});

describe('lastResend', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
  const mail = (type: string, row: string, resendId: string | null, s: number) => ({
    type, createdAt: at(s), actorUserId: 'u_owner', actorRecipientId: row, data: resendId ? { resend: true, resendId } : { reminder: true },
  });

  it('is null when the envelope has never had one', () => {
    expect(lastResend([mail('email.sent', 'r1', null, 1), { ...mail('email.sent', 'r1', null, 2), type: 'envelope.sent' }])).toBeNull();
  });

  it('reports the most recent run only: who was mailed and whose mail failed', () => {
    const events = [
      mail('email.sent', 'r1', 'run-a', 1),
      mail('email.sent', 'r2', 'run-a', 2),
      mail('email.sent', 'r1', null, 3),
      mail('email.sent', 'r1', 'run-b', 10),
      mail('email.failed', 'r2', 'run-b', 11),
      mail('email.sent', 'r3', 'run-b', 12),
    ];
    expect(lastResend(events)).toEqual({ at: at(10), byUserId: 'u_owner', sent: ['r1', 'r3'], failed: ['r2'] });
  });
});
