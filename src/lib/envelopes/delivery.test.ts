import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  recipientUpdate: vi.fn(), recipientUpdateMany: vi.fn(), envelopeFind: vi.fn(), sendMail: vi.fn(), event: vi.fn(),
}));
vi.mock('../prisma', () => ({ prisma: {
  // A reminder claims its throttle (updateMany), then reads the row it claimed.
  recipient: { update: mocks.recipientUpdate, updateMany: mocks.recipientUpdateMany, findFirst: async ({ where }: { where: { id: string } }) => ({ id: where.id, email: where.id === 'failed' ? 'failed@example.com' : 'signer@example.com', name: 'Signer', tokenJti: null }) },
  envelope: { findFirst: mocks.envelopeFind },
  user: { findUnique: async () => ({ name: 'Sender' }) },
  organisation: { findUnique: async () => null },
  // The chain's head, read before a reminder is mailed (chain-budget.ts): an empty chain.
  auditEvent: { findFirst: async () => null },
} }));
vi.mock('../authz/can', () => ({ authorize: vi.fn() }));
vi.mock('../signing/token', () => ({ mintSigningToken: async () => ({ token: 'token', jti: 'jti', expiresAt: new Date() }) }));
vi.mock('../audit/envelope', () => ({ recordEnvelopeEvent: mocks.event }));
vi.mock('../mail', () => ({ sendMail: mocks.sendMail }));
vi.mock('../env', () => ({ getEnv: () => ({ PUBLIC_URL: 'http://localhost:3738/DocuRidge' }) }));
vi.mock('../pdf/seal', () => ({ buildSealedEnvelope: vi.fn(), persistSealedEnvelope: vi.fn() }));

import { dispatchSigningInvite, sendReminderToNextSigner } from './lifecycle';

const dispatch = { envelopeId: 'envelope', orgId: 'org', recipientId: 'recipient', recipientEmail: 'signer@example.com', recipientName: 'Signer', senderName: 'Sender', documentTitle: 'Document' };
const ctx = { userId: 'user', orgId: 'org', role: 'ADMIN' as const };
const recipient = { id: 'recipient', name: 'Signer', email: 'signer@example.com', recipientRole: 'SIGNER', signingStatus: 'NOT_SIGNED', sendStatus: 'SENT', lastReminderSentAt: null };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.sendMail.mockResolvedValue({ delivered: true, refusedByAllowlist: false });
  mocks.recipientUpdateMany.mockResolvedValue({ count: 1 });
  mocks.envelopeFind.mockResolvedValue({ id: 'envelope', orgId: 'org', createdById: 'user', title: 'Document', status: 'IN_PROGRESS', routingMode: 'SEQUENTIAL', recipients: [recipient] });
});

describe('truthful signing invitation delivery status', () => {
  it.each([false, true])('marks undelivered invitation FAILED (allowlist refusal=%s) without reopening create flow', async (refusedByAllowlist) => {
    mocks.sendMail.mockResolvedValue({ delivered: false, refusedByAllowlist });
    // The invite says what it did: it replaced the link, and the mail was refused and recorded as such.
    await expect(dispatchSigningInvite(dispatch)).resolves.toEqual({ pinned: true, jti: 'jti', previousJti: undefined, mail: 'refused', recorded: true });
    // The status is written only while the row still holds the link this invite pinned.
    expect(mocks.recipientUpdateMany).toHaveBeenLastCalledWith({ where: { id: 'recipient', tokenJti: 'jti' }, data: { sendStatus: 'FAILED' } });
    expect(mocks.event).toHaveBeenCalledWith(expect.objectContaining({ type: 'email.failed' }));
  });

  it('only marks SENT after the mail backend confirms delivery', async () => {
    mocks.sendMail.mockImplementation(async () => {
      expect(mocks.recipientUpdateMany.mock.calls.some(([input]) => input.data.sendStatus === 'SENT')).toBe(false);
      return { delivered: true, refusedByAllowlist: false };
    });
    await expect(dispatchSigningInvite(dispatch)).resolves.toMatchObject({ pinned: true, mail: 'accepted', recorded: true });
    expect(mocks.recipientUpdateMany).toHaveBeenLastCalledWith({ where: { id: 'recipient', tokenJti: 'jti' }, data: { sendStatus: 'SENT', sentAt: expect.any(Date) } });
  });

  it('reports a pin that did not apply, and mails nothing', async () => {
    mocks.recipientUpdateMany.mockResolvedValue({ count: 0 });
    await expect(dispatchSigningInvite(dispatch, 'the-jti-i-read')).resolves.toEqual({
      pinned: false, jti: null, previousJti: 'the-jti-i-read', mail: 'none', recorded: false,
    });
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.event).not.toHaveBeenCalled();
  });

  it('reports an accepted mail as accepted even when it cannot be recorded, and does not throw', async () => {
    mocks.event.mockRejectedValue(new Error('chain lock timeout'));
    await expect(dispatchSigningInvite(dispatch)).resolves.toMatchObject({ pinned: true, mail: 'accepted', recorded: false });
  });

  it('reports a mail backend that throws, and does not throw itself', async () => {
    mocks.sendMail.mockRejectedValue(new Error('connection refused'));
    await expect(dispatchSigningInvite(dispatch)).resolves.toMatchObject({ pinned: true, mail: 'threw', recorded: true });
    expect(mocks.event).toHaveBeenCalledWith(expect.objectContaining({ type: 'email.failed' }));
  });

  it('returns a reminder delivery error and persists FAILED instead of a success toast', async () => {
    mocks.sendMail.mockResolvedValue({ delivered: false, refusedByAllowlist: false });
    await expect(sendReminderToNextSigner({ ctx, envelopeId: 'envelope' })).rejects.toThrow(/email.*not.*delivered/i);
    expect(mocks.recipientUpdate).toHaveBeenLastCalledWith({ where: { id: 'recipient' }, data: { sendStatus: 'FAILED' } });
    expect(mocks.event).toHaveBeenCalledWith(expect.objectContaining({ type: 'email.failed' }));
  });

  it('retries the failed parallel recipient before reminding someone already emailed', async () => {
    mocks.envelopeFind.mockResolvedValue({ id: 'envelope', orgId: 'org', createdById: 'user', title: 'Document', status: 'IN_PROGRESS', routingMode: 'PARALLEL', recipients: [recipient, { ...recipient, id: 'failed', email: 'failed@example.com', sendStatus: 'FAILED' }] });
    const result = await sendReminderToNextSigner({ ctx, envelopeId: 'envelope' });
    expect(result.recipientId).toBe('failed');
    expect(mocks.sendMail).toHaveBeenCalledWith(expect.objectContaining({ to: 'failed@example.com' }));
  });
});
