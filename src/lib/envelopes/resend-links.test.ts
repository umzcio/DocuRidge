import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * resendSigningLinks against a small in-memory recipient table, with the
 * real mint/pin/mail path of lifecycle.ts underneath (only the token signer,
 * the mail backend and the audit writer are stubbed), so the tests see which
 * people were mailed, with which link, and what was recorded.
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
  lastReminderSentAt: Date | null;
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
  expire: vi.fn(),
  minted: 0,
}));

function matches(row: Row, where: Record<string, unknown>): boolean {
  for (const [key, want] of Object.entries(where)) {
    if (key === 'OR') {
      if (!(want as Record<string, unknown>[]).some((alt) => matches(row, alt))) return false;
    } else if (key === 'lastReminderSentAt' && want && typeof want === 'object' && !(want instanceof Date)) {
      const lt = (want as { lt: Date }).lt;
      if (!(row.lastReminderSentAt && row.lastReminderSentAt < lt)) return false;
    } else if ((row as unknown as Record<string, unknown>)[key] !== want) return false;
  }
  return true;
}

vi.mock('../prisma', () => ({
  prisma: {
    envelope: {
      findFirst: async ({ where }: { where: { id: string; orgId: string } }) =>
        mocks.envelope && mocks.envelope.id === where.id && mocks.envelope.orgId === where.orgId
          ? { ...mocks.envelope, recipients: mocks.rows.map((r) => ({ ...r })) }
          : null,
    },
    recipient: {
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
        const hit = mocks.rows.filter((r) => matches(r, where));
        for (const row of hit) Object.assign(row, data);
        return { count: hit.length };
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<Row> }) =>
        Object.assign(mocks.rows.find((r) => r.id === where.id)!, data),
      findUnique: async ({ where }: { where: { id: string } }) => mocks.rows.find((r) => r.id === where.id) ?? null,
    },
    user: { findUnique: async () => ({ name: 'Sam Sender' }) },
    organisation: { findUnique: async () => null },
    // The chain's head, read by assertChainOpenForChange.
    auditEvent: {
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
import { resendSigningLinks, RESEND_COOLDOWN_MS } from './resend-links';

const owner = { userId: 'u_owner', orgId: 'org_1', role: 'SENDER' as const };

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
    lastReminderSentAt: null,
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

const mailedTo = () => mocks.sendMail.mock.calls.map(([mail]) => mail.to as string);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.minted = 0;
  mocks.chainSeq = 10;
  mocks.bulkToday = {};
  mocks.reservedUsed = {};
  mocks.budgetChecks = 0;
  mocks.sendMail.mockResolvedValue({ delivered: true, refusedByAllowlist: false, messageId: 'm' });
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

    expect(result).toEqual({ sent: ['Signer 1', 'Signer 3', 'Signer 5'], failed: [], skipped: [], notRecordable: [] });
    expect(mailedTo()).toEqual(['signer1@example.com', 'signer3@example.com', 'signer5@example.com']);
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

  it('records each mail with its recipient row, the user who asked, and the mark the daily limit counts', async () => {
    setEnvelope('PARALLEL', [recipient(1), recipient(2)]);
    await resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
    expect(mocks.event).toHaveBeenCalledTimes(2);
    expect(mocks.event).toHaveBeenCalledWith({
      envelopeId: 'env_1',
      type: 'email.sent',
      actorUserId: 'u_owner',
      actorRecipientId: 'r1',
      actorEmail: 'signer1@example.com',
      data: { resend: true, bulkResend: true, messageId: 'm', refusedByAllowlist: false },
    });
  });

  it('mails only the signer whose turn it is when the envelope goes in order', async () => {
    setEnvelope('SEQUENTIAL', [recipient(1, { signingStatus: 'SIGNED' }), recipient(2), recipient(3, { tokenJti: null, sendStatus: 'NOT_SENT' })]);
    const result = await resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
    expect(result.sent).toEqual(['Signer 2']);
    expect(mailedTo()).toEqual(['signer2@example.com']);
    expect(mocks.rows[2]!.tokenJti).toBeNull();
  });

  it('does not mail anyone a second time within the cooldown, however often or concurrently it is asked', async () => {
    setEnvelope('PARALLEL', [recipient(1), recipient(2), recipient(3)]);
    const [a, b] = await Promise.all([
      resendSigningLinks({ ctx: owner, envelopeId: 'env_1' }),
      resendSigningLinks({ ctx: owner, envelopeId: 'env_1' }),
    ]);
    expect([...a.sent, ...b.sent].sort()).toEqual(['Signer 1', 'Signer 2', 'Signer 3']);
    expect(mailedTo().sort()).toEqual(['signer1@example.com', 'signer2@example.com', 'signer3@example.com']);

    const again = await resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
    expect(again).toEqual({ sent: [], failed: [], skipped: ['Signer 1', 'Signer 2', 'Signer 3'], notRecordable: [] });
    expect(mocks.sendMail).toHaveBeenCalledTimes(3);

    // After the cooldown it works again.
    const later = new Date(Date.now() + RESEND_COOLDOWN_MS + 1000);
    expect((await resendSigningLinks({ ctx: owner, envelopeId: 'env_1', now: later })).sent).toHaveLength(3);
  });

  it('leaves alone a signer who was just sent a reminder', async () => {
    setEnvelope('PARALLEL', [recipient(1, { lastReminderSentAt: new Date(Date.now() - 60_000) }), recipient(2)]);
    const result = await resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
    expect(result.sent).toEqual(['Signer 2']);
    expect(result.skipped).toEqual(['Signer 1']);
  });

  it('reports a mail the backend refused, and still replaces that link', async () => {
    setEnvelope('PARALLEL', [recipient(1), recipient(2)]);
    mocks.sendMail.mockResolvedValueOnce({ delivered: false, refusedByAllowlist: true });
    const result = await resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
    expect(result.failed).toEqual(['Signer 1']);
    expect(result.sent).toEqual(['Signer 2']);
    expect(mocks.rows[0]!.sendStatus).toBe('FAILED');
    expect(mocks.event).toHaveBeenCalledWith(expect.objectContaining({ type: 'email.failed', actorUserId: 'u_owner' }));
  });

  it('skips a recipient who signed or was replaced while it ran', async () => {
    setEnvelope('PARALLEL', [recipient(1), recipient(2)]);
    mocks.sendMail.mockImplementationOnce(async () => {
      mocks.rows[1]!.signingStatus = 'SIGNED';
      return { delivered: true, refusedByAllowlist: false };
    });
    const result = await resendSigningLinks({ ctx: owner, envelopeId: 'env_1' });
    expect(result.sent).toEqual(['Signer 1']);
    expect(result.skipped).toEqual(['Signer 2']);
    expect(mailedTo()).toEqual(['signer1@example.com']);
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
      expect(result).toEqual({ sent: ['Signer 1', 'Signer 3'], failed: [], skipped: [], notRecordable: ['Signer 2'] });
      expect(mailedTo()).toEqual(['signer1@example.com', 'signer3@example.com']);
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

  it.each([
    ['another org', { userId: 'u_x', orgId: 'org_2', role: 'ADMIN' as const }, /not found/i],
    ['a viewer', { userId: 'u_v', orgId: 'org_1', role: 'VIEWER' as const }, /./],
  ])('refuses %s before anything is mailed', async (_label, ctx, message) => {
    setEnvelope('PARALLEL', [recipient(1)]);
    await expect(resendSigningLinks({ ctx, envelopeId: 'env_1' })).rejects.toThrow(message);
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.rows[0]!.tokenJti).toBe('old-jti-1');
  });

  it('lets an admin of the org resend for a colleague', async () => {
    setEnvelope('PARALLEL', [recipient(1)]);
    const result = await resendSigningLinks({ ctx: { userId: 'u_admin', orgId: 'org_1', role: 'ADMIN' }, envelopeId: 'env_1' });
    expect(result.sent).toEqual(['Signer 1']);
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
