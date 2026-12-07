import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Every path that puts a signing link on a recipient goes through
 * `pinSigningToken`, whose statement requires the envelope to be open. These
 * tests hold the paths that used to pin on their own (a replacement or
 * reassignment, the advance to the next signer) to that, against a tiny
 * table that evaluates the statement's conditions.
 */
const db = vi.hoisted(() => ({
  envelope: {} as Record<string, unknown>,
  recipient: {} as Record<string, unknown>,
  events: [] as Array<{ type: string }>,
  sendMail: null as unknown as ReturnType<typeof import('vitest')['vi']['fn']>,
  expire: null as unknown as ReturnType<typeof import('vitest')['vi']['fn']>,
}));

type EnvelopeFilter = { status?: { in: string[] }; OR?: [{ expiresAt: null }, { expiresAt: { gt: Date } }] };
function envelopeMatches(filter: EnvelopeFilter | undefined): boolean {
  if (!filter) return true;
  const expiresAt = db.envelope.expiresAt as Date | null;
  return (!filter.status || filter.status.in.includes(db.envelope.status as string))
    && (!filter.OR || !expiresAt || expiresAt > filter.OR[1].expiresAt.gt);
}

vi.mock('../prisma', () => {
  const client = {
    recipient: {
      updateMany: async ({ where: full, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const { envelope, ...where } = full as { envelope?: EnvelopeFilter };
        if (!envelopeMatches(envelope)) return { count: 0 };
        if (Object.entries(where).some(([k, v]) => db.recipient[k] !== v)) return { count: 0 };
        Object.assign(db.recipient, data);
        return { count: 1 };
      },
    },
    envelope: {
      findFirst: async ({ where }: { where: EnvelopeFilter }) => (envelopeMatches(where) ? { id: db.envelope.id } : null),
    },
    // The row holds no attachment for a change of hands to remove.
    fieldAttachment: { findMany: async () => [] },
  };
  return { prisma: client };
});
// The envelope's layout is read, and the rows held to the chain's, with the
// chain lock held, by queries these stand-ins do not model; what it holds is under test in audited-transitions.test.ts.
vi.mock('./signing-binding', async (actual) => ({
  ...(await actual<typeof import('./signing-binding')>()),
  envelopeLayoutInTx: async () => ({ v: 1, roster: 'a'.repeat(64), fields: 'b'.repeat(64), standing: 'c'.repeat(64) }),
  assertRowsMatchLayoutInTx: async (tx: unknown, envelopeId: string) => ({ tx, envelopeId }),
  // Nobody has signed here, so no settled recipient's rules read the row.
  assertNotASettledRuleInputInTx: async () => undefined,
}));
vi.mock('../audit/envelope', async () => {
  const { prisma } = await import('../prisma');
  return {
    recordEnvelopeEvent: async (e: { type: string }) => { db.events.push(e); },
    commitWithEnvelopeEvents: async (_id: string, fn: (tx: unknown, record: (e: { type: string }) => Promise<void>) => Promise<unknown>) => {
      // One transaction: its events are kept only if it does not throw.
      const pending: Array<{ type: string }> = [];
      const result = await fn(prisma, async (e) => { pending.push(e); });
      db.events.push(...pending);
      return result;
    },
  };
});
vi.mock('../signing/token', () => ({
  mintSigningToken: async () => ({ token: 'token', jti: 'new-jti', expiresAt: new Date(Date.now() + 86_400_000) }),
}));
vi.mock('../mail', () => ({ sendMail: (...a: unknown[]) => db.sendMail(...a) }));
vi.mock('../env', () => ({ getEnv: () => ({ PUBLIC_URL: 'http://localhost:3738/DocuRidge' }) }));
vi.mock('../pdf/seal', () => ({ buildSealedEnvelope: vi.fn(), persistSealedEnvelope: vi.fn() }));

import { pinSigningToken, rebindRecipient } from './lifecycle';

const invite = { envelopeId: 'env', orgId: 'org', senderName: 'Sender', documentTitle: 'Lease' };
const rebind = () =>
  rebindRecipient({
    recipientId: 'r1',
    from: { email: 'old@example.com' },
    to: { email: 'new@example.com', name: 'New Person' },
    event: { envelopeId: 'env', type: 'envelope.corrected', actorUserId: 'u' },
    invite,
  });

beforeEach(() => {
  db.envelope = { id: 'env', status: 'IN_PROGRESS', expiresAt: null };
  db.recipient = { id: 'r1', envelopeId: 'env', signingStatus: 'NOT_SIGNED', email: 'old@example.com', name: 'Old', tokenJti: 'old-jti' };
  db.events = [];
  db.sendMail = vi.fn().mockResolvedValue({ delivered: true, refusedByAllowlist: false });
});

describe('a replacement or reassignment (rebindRecipient)', () => {
  it('on an open envelope: new holder, new link, invite mailed, and it says so', async () => {
    await expect(rebind()).resolves.toMatchObject({ pinned: true, jti: 'new-jti', mail: 'accepted', recorded: true });
    expect(db.recipient).toMatchObject({ email: 'new@example.com', tokenJti: 'new-jti' });
    expect(db.sendMail).toHaveBeenCalledWith(expect.objectContaining({ to: 'new@example.com' }));
    expect(db.events.map((e) => e.type)).toEqual(['envelope.corrected', 'email.sent']);
  });

  it.each([
    ['voided', { status: 'VOIDED' }],
    ['declined', { status: 'DECLINED' }],
    ['completed', { status: 'COMPLETED' }],
    ['past its deadline', { expiresAt: new Date(Date.now() - 1000) }],
  ])('on an envelope that was %s first: nothing changes hands, no event, no "please sign" mail', async (_label, change) => {
    // The caller checked the status before this serialised section; the
    // void or decline committed in between.
    Object.assign(db.envelope, change);
    await expect(rebind()).rejects.toThrow(/no longer awaiting signature/);
    expect(db.recipient).toMatchObject({ email: 'old@example.com', tokenJti: 'old-jti' });
    expect(db.sendMail).not.toHaveBeenCalled();
    expect(db.events).toEqual([]);
  });

  it('refuses a new address longer than any address, whoever the caller: nothing changes hands, no event, no mail', async () => {
    for (const email of [`${'n'.repeat(309)}@example.com`, `${'n'.repeat(4 * 1024 * 1024)}@example.com`]) {
      const err = await rebindRecipient({
        recipientId: 'r1',
        from: { email: 'old@example.com' },
        to: { email, name: 'New Person' },
        event: { envelopeId: 'env', type: 'envelope.corrected', actorUserId: 'u' },
        invite,
      }).catch((e: unknown) => e);
      expect((err as Error).message).toBe('An email address can be at most 320 characters.');
    }
    expect(db.recipient).toMatchObject({ email: 'old@example.com', tokenJti: 'old-jti' });
    expect(db.sendMail).not.toHaveBeenCalled();
    expect(db.events).toEqual([]);
  });

  it('still tells a changed recipient apart from a closed envelope', async () => {
    db.recipient.signingStatus = 'SIGNED';
    await expect(rebind()).rejects.toThrow(/already signed or was changed/);
  });
});

describe('pinSigningToken', () => {
  const pin = (minted: { jti: string; expiresAt: Date } | null) =>
    pinSigningToken({ envelopeId: 'env', recipientId: 'r1', expect: { email: 'old@example.com', tokenJti: 'old-jti' }, minted });

  it('pins on an open envelope and refuses on a closed or expired one, also when it would only clear the link', async () => {
    db.envelope.status = 'VOIDED';
    expect(await pin({ jti: 'x', expiresAt: new Date() })).toBe(false);
    expect(await pin(null)).toBe(false);
    expect(db.recipient.tokenJti).toBe('old-jti');
    db.envelope.status = 'SENT';
    db.envelope.expiresAt = new Date(Date.now() - 1);
    expect(await pin({ jti: 'x', expiresAt: new Date() })).toBe(false);
    db.envelope.expiresAt = new Date(Date.now() + 60_000);
    expect(await pin({ jti: 'x', expiresAt: new Date() })).toBe(true);
    expect(db.recipient.tokenJti).toBe('x');
  });

  it('is conditional on the address and the link the caller read', async () => {
    db.recipient.tokenJti = 'someone-elses-newer-jti';
    expect(await pin({ jti: 'x', expiresAt: new Date() })).toBe(false);
    expect(db.recipient.tokenJti).toBe('someone-elses-newer-jti');
  });
});
