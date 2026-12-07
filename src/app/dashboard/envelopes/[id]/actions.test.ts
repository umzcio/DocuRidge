import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Authorization of the envelope-detail server actions. Everything below the
 * action (prisma, lifecycle, audit, mail) is mocked so the tests can assert
 * that a refused caller never reaches a write, an invite or an audit event.
 */
const mocks = vi.hoisted(() => ({
  session: {
    user: { id: 'u_owner', name: 'Owner', email: 'owner@example.com' },
    orgId: 'org_1',
    role: 'SENDER' as 'ADMIN' | 'SENDER' | 'VIEWER',
  },
  envelopeFindFirst: vi.fn(),
  envelopeFindMany: vi.fn(),
  envelopeUpdateMany: vi.fn(),
  txEnvelopeUpdate: vi.fn(),
  txEnvelopeUpdateMany: vi.fn(),
  txRecipientCreate: vi.fn(),
  commitWithEnvelopeEvents: vi.fn(),
  recordEnvelopeEvent: vi.fn(),
  record: vi.fn(),
  rebindRecipient: vi.fn(),
  removePendingRecipient: vi.fn(),
  dispatchSigningInvite: vi.fn(),
  voidEnvelope: vi.fn(),
  sendReminderToNextSigner: vi.fn(),
  retryEnvelopeSealing: vi.fn(),
  expireEnvelope: vi.fn(),
  rateLimit: { allowed: true, retryAfterSeconds: 60 },
  rateLimitKeys: [] as string[],
  shareCreate: vi.fn(),
  retryableForward: vi.fn(),
  claimForwardMails: vi.fn(),
  settleForwardMail: vi.fn(),
  forwardMails: [] as Array<{ id: string; toAddress: string }>,
  sendMail: vi.fn(),
  mayMailRecipient: vi.fn(),
  forwardTemplate: vi.fn(),
  revokeShare: vi.fn(),
  reclaim: vi.fn(async (_orgId: string, _ids: readonly string[]) => ({ rows: 0, files: 0, bytes: 0, kept: 0 })),
}));

vi.mock('next/navigation', () => ({ redirect: (url: string) => { throw new Error(`REDIRECT:${url}`); } }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/logger', () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/lib/storage', () => ({ UploadValidationError: class UploadValidationError extends Error {} }));
vi.mock('@/lib/storage-reclaim', () => ({ reclaimDeletedEnvelopes: mocks.reclaim }));
vi.mock('@/lib/envelopes/service', () => ({
  createDraft: vi.fn(), addEnvelopeFile: vi.fn(), addRecipient: vi.fn(),
  addField: vi.fn(),
}));
vi.mock('@/lib/envelopes/lifecycle', () => ({
  voidEnvelope: mocks.voidEnvelope,
  sendReminderToNextSigner: mocks.sendReminderToNextSigner,
  dispatchSigningInvite: mocks.dispatchSigningInvite,
  rebindRecipient: mocks.rebindRecipient,
  removePendingRecipient: mocks.removePendingRecipient,
  retryEnvelopeSealing: mocks.retryEnvelopeSealing,
  expireEnvelope: mocks.expireEnvelope,
  // The layout an added recipient's event carries, and the check of the rows before it, are lifecycle's (tested there).
  checkLayoutBeforeChange: async (tx: unknown, envelopeId: string) => ({ tx, envelopeId }),
  withLayout: async (_tx: unknown, event: unknown) => event,
}));
vi.mock('@/lib/ratelimit', () => ({
  checkRateLimit: async (key: string, action: string) => {
    mocks.rateLimitKeys.push(`${action} ${key}`);
    return mocks.rateLimit;
  },
}));
vi.mock('@/lib/audit/envelope', () => ({
  commitWithEnvelopeEvents: mocks.commitWithEnvelopeEvents,
  recordEnvelopeEvent: mocks.recordEnvelopeEvent,
}));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    envelope: {
      findFirst: mocks.envelopeFindFirst,
      findMany: mocks.envelopeFindMany,
      updateMany: mocks.envelopeUpdateMany,
    },
  },
}));
vi.mock('@/lib/mail', () => ({ sendMail: mocks.sendMail, mayMailRecipient: mocks.mayMailRecipient }));
vi.mock('@/lib/share/forward-retry', async (actual) => ({
  ...(await actual<typeof import('@/lib/share/forward-retry')>()),
  retryableForward: mocks.retryableForward,
  // Where each address's mail stands: queued with the share, claimed to be mailed, settled after.
  queueForwardMails: async (_tx: unknown, args: { addresses: string[] }) => {
    mocks.forwardMails = args.addresses.map((toAddress, i) => ({ id: `mail_${i}`, toAddress }));
  },
  claimForwardMails: mocks.claimForwardMails,
  settleForwardMail: mocks.settleForwardMail,
}));
vi.mock('@/lib/email/templates', () => ({ envelopeForwardTemplate: mocks.forwardTemplate }));
vi.mock('@/lib/env', () => ({ getEnv: () => ({ PUBLIC_URL: 'https://sign.example.com' }) }));
// Who may revoke and what it writes are revoke.ts's (revoke.integration.test.ts, against Postgres).
vi.mock('@/lib/share/revoke', async (actual) => ({
  ...(await actual<typeof import('@/lib/share/revoke')>()),
  revokeShare: mocks.revokeShare,
}));

import {
  bulkDeleteDraftsAction,
  bulkVoidAction,
  correctEnvelopeAction,
  forwardCompletedAction,
  retrySealingAction,
  sendReminderAction,
  revokeShareAction,
  voidEnvelopeAction,
} from './actions';
import { ShareNotFoundError } from '@/lib/share/revoke';
import { AuthorizationError } from '@/lib/authz/can';
import { VOID_REASON_MAX } from '@/lib/envelopes/void-reason';
import { EnvelopeEventBudgetError } from '@/lib/audit/chain-budget';

type Role = 'ADMIN' | 'SENDER' | 'VIEWER';
function actAs(userId: string, role: Role) {
  mocks.session = { user: { id: userId, name: userId, email: `${userId}@example.com` }, orgId: 'org_1', role };
}

function inFlightEnvelope(status: 'SENT' | 'IN_PROGRESS' = 'SENT') {
  return {
    id: 'env_1',
    orgId: 'org_1',
    createdById: 'u_owner',
    type: 'DOCUMENT',
    status,
    title: 'Contract',
    message: 'Please sign',
    expiresAt: new Date('2099-01-01T00:00:00.000Z'),
    meta: null,
    org: null,
    createdBy: { name: 'Owner' },
    recipients: [
      { id: 'r1', name: 'Ada', email: 'ada@example.com', recipientRole: 'SIGNER', signingStatus: 'NOT_SIGNED', signingOrder: 1 },
      { id: 'r2', name: 'Bob', email: 'bob@example.com', recipientRole: 'SIGNER', signingStatus: 'NOT_SIGNED', signingOrder: 2 },
    ],
  };
}

const OPERATIONS: Record<string, Record<string, string>> = {
  updateDetails: { message: 'Rewritten by someone else', expiration: '2000-01-01' },
  addRecipient: { name: 'Mallory', email: 'mallory@example.com', role: 'SIGNER' },
  replaceRecipient: { recipientId: 'r1', name: 'Mallory', email: 'mallory@example.com' },
  removeRecipient: { recipientId: 'r1' },
};

function correctionForm(operation: string): FormData {
  const data = new FormData();
  data.set('envelopeId', 'env_1');
  data.set('operation', operation);
  for (const [k, v] of Object.entries(OPERATIONS[operation]!)) data.set(k, v);
  return data;
}

function expectNoSideEffects() {
  expect(mocks.commitWithEnvelopeEvents).not.toHaveBeenCalled();
  expect(mocks.recordEnvelopeEvent).not.toHaveBeenCalled();
  expect(mocks.record).not.toHaveBeenCalled();
  expect(mocks.txEnvelopeUpdate).not.toHaveBeenCalled();
  expect(mocks.txRecipientCreate).not.toHaveBeenCalled();
  expect(mocks.rebindRecipient).not.toHaveBeenCalled();
  expect(mocks.removePendingRecipient).not.toHaveBeenCalled();
  expect(mocks.dispatchSigningInvite).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rateLimit = { allowed: true, retryAfterSeconds: 60 };
  mocks.rateLimitKeys.length = 0;
  mocks.retryableForward.mockResolvedValue(null);
  mocks.forwardMails = [];
  mocks.claimForwardMails.mockImplementation(async () => mocks.forwardMails);
  mocks.settleForwardMail.mockResolvedValue(undefined);
  mocks.shareCreate.mockResolvedValue({ id: 'share_1' });
  mocks.sendMail.mockResolvedValue({ delivered: true, refusedByAllowlist: false });
  mocks.forwardTemplate.mockReturnValue({ subject: 'Forwarded', text: 'text', html: '<p>html</p>' });
  actAs('u_owner', 'SENDER');
  mocks.envelopeFindFirst.mockImplementation(async () => inFlightEnvelope());
  mocks.txRecipientCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'r_new', ...data,
  }));
  mocks.txEnvelopeUpdateMany.mockResolvedValue({ count: 1 });
  mocks.commitWithEnvelopeEvents.mockImplementation(
    async (_id: string, fn: (tx: unknown, record: unknown) => Promise<unknown>) =>
      fn(
        {
          envelope: { update: mocks.txEnvelopeUpdate, updateMany: mocks.txEnvelopeUpdateMany },
          recipient: { create: mocks.txRecipientCreate },
          envelopeShare: { create: mocks.shareCreate },
        },
        mocks.record,
      ),
  );
});

describe('correctEnvelopeAction — ownership', () => {
  describe.each(Object.keys(OPERATIONS))('%s', (operation) => {
    it.each(['SENT', 'IN_PROGRESS'] as const)(
      'SECURITY: a SENDER cannot correct a colleague\'s %s envelope',
      async (status) => {
        actAs('u_colleague', 'SENDER');
        mocks.envelopeFindFirst.mockResolvedValue(inFlightEnvelope(status));
        const result = await correctEnvelopeAction({ ok: false }, correctionForm(operation));
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/only the envelope's sender or an org admin/i);
        expectNoSideEffects();
      },
    );

    it('a VIEWER cannot correct', async () => {
      actAs('u_viewer', 'VIEWER');
      const result = await correctEnvelopeAction({ ok: false }, correctionForm(operation));
      expect(result.ok).toBe(false);
      expectNoSideEffects();
    });

    it('the envelope\'s creator (SENDER) can correct', async () => {
      actAs('u_owner', 'SENDER');
      const result = await correctEnvelopeAction({ ok: false }, correctionForm(operation));
      expect(result).toMatchObject({ ok: true, corrected: true });
    });

    it('an org ADMIN can correct a colleague\'s envelope', async () => {
      actAs('u_admin', 'ADMIN');
      const result = await correctEnvelopeAction({ ok: false }, correctionForm(operation));
      expect(result).toMatchObject({ ok: true, corrected: true });
    });
  });
});

// A correction that issues a signing link says what the invite did, and an
// envelope past its deadline (not yet swept to EXPIRED) gets no new recipient:
// the pin would refuse the link, and the sender must not be told it was sent.
describe('correctEnvelopeAction — the invite a correction sends', () => {
  const sent = { pinned: true, jti: 'j', previousJti: undefined, mail: 'accepted', recorded: true };

  it.each([
    ['delivered', sent, 'Added Mallory and sent the signing invite.'],
    ['refused by the mail backend', { ...sent, mail: 'refused' }, 'Added Mallory, but the invitation email was not delivered. Use Send reminder to try again.'],
    ['not pinned: the document closed meanwhile', { ...sent, pinned: false, jti: null, mail: 'none', recorded: false },
      'Added Mallory, but no invitation was sent: the document stopped awaiting signature in the meantime.'],
  ])('addRecipient, invite %s', async (_label, outcome, message) => {
    mocks.dispatchSigningInvite.mockResolvedValue(outcome);
    const result = await correctEnvelopeAction({ ok: false }, correctionForm('addRecipient'));
    expect(result).toMatchObject({ ok: true, corrected: true, messageText: message });
  });

  it('replaceRecipient reports the invite the same way', async () => {
    mocks.rebindRecipient.mockResolvedValue({ ...sent, mail: 'threw' });
    const result = await correctEnvelopeAction({ ok: false }, correctionForm('replaceRecipient'));
    expect(result.messageText).toBe(
      'Replaced ada@example.com with mallory@example.com, but the invitation email was not delivered. Use Send reminder to try again.',
    );
    mocks.rebindRecipient.mockResolvedValue(sent);
    expect((await correctEnvelopeAction({ ok: false }, correctionForm('replaceRecipient'))).messageText).toBe(
      'Replaced ada@example.com with mallory@example.com and sent the signing invite.',
    );
  });

  it.each(['addRecipient', 'replaceRecipient'])('%s on an envelope past its deadline: expired first, nothing written, nothing mailed', async (operation) => {
    mocks.envelopeFindFirst.mockResolvedValue({ ...inFlightEnvelope(), expiresAt: new Date(Date.now() - 60_000) });
    const result = await correctEnvelopeAction({ ok: false }, correctionForm(operation));
    expect(result).toEqual({ ok: false, error: 'This envelope has expired, so its recipients can no longer be changed.' });
    expect(mocks.expireEnvelope).toHaveBeenCalledWith('env_1');
    expectNoSideEffects();
  });
});

describe('bulkDeleteDraftsAction — per-item authorization', () => {
  const rows = [
    { id: 'd_own', orgId: 'org_1', type: 'DOCUMENT', createdById: 'u_sender' },
    { id: 'd_colleague', orgId: 'org_1', type: 'DOCUMENT', createdById: 'u_colleague' },
    { id: 't_own', orgId: 'org_1', type: 'TEMPLATE', createdById: 'u_sender' },
    { id: 't_admin', orgId: 'org_1', type: 'TEMPLATE', createdById: 'u_admin' },
  ];

  function deleteForm(ids: string[]): FormData {
    const data = new FormData();
    for (const id of ids) data.append('ids', id);
    return data;
  }

  function deletedIds(): string[] {
    return mocks.txEnvelopeUpdateMany.mock.calls.map(
      (call) => (call[0] as { where: { id: string } }).where.id,
    );
  }

  beforeEach(() => {
    mocks.envelopeFindMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
      rows.filter((r) => where.id.in.includes(r.id)),
    );
  });

  it('only loads DRAFT rows in the caller\'s org that are not already deleted', async () => {
    actAs('u_sender', 'SENDER');
    await bulkDeleteDraftsAction(deleteForm(['d_own']));
    expect(mocks.envelopeFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ orgId: 'org_1', deletedAt: null, status: 'DRAFT' }),
      }),
    );
  });

  it('SECURITY: a SENDER cannot delete a colleague\'s draft or template; their own are deleted', async () => {
    actAs('u_sender', 'SENDER');
    await bulkDeleteDraftsAction(deleteForm(rows.map((r) => r.id)));
    expect(deletedIds().sort()).toEqual(['d_own', 't_own']);
    // Nothing bypasses the per-row check with an unscoped bulk write.
    expect(mocks.envelopeUpdateMany).not.toHaveBeenCalled();
  });

  it('SECURITY: a batch of only colleagues\' rows deletes nothing', async () => {
    actAs('u_sender', 'SENDER');
    await bulkDeleteDraftsAction(deleteForm(['d_colleague', 't_admin']));
    expect(mocks.txEnvelopeUpdateMany).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
    expect(mocks.envelopeUpdateMany).not.toHaveBeenCalled();
  });

  it('a VIEWER cannot delete anything, not even rows they created', async () => {
    actAs('u_sender', 'VIEWER');
    await bulkDeleteDraftsAction(deleteForm(rows.map((r) => r.id)));
    expect(mocks.txEnvelopeUpdateMany).not.toHaveBeenCalled();
    expect(mocks.envelopeUpdateMany).not.toHaveBeenCalled();
  });

  it('gives back the storage of what it deleted, in the caller\'s organisation, and a failure there fails nothing', async () => {
    actAs('u_sender', 'SENDER');
    mocks.reclaim.mockReset().mockResolvedValue({ rows: 0, files: 0, bytes: 0, kept: 0 });
    await bulkDeleteDraftsAction(deleteForm(rows.map((r) => r.id)));
    expect(mocks.reclaim).toHaveBeenCalledTimes(1);
    expect(mocks.reclaim.mock.calls[0]![0]).toBe('org_1');
    expect([...mocks.reclaim.mock.calls[0]![1]].sort()).toEqual(['d_own', 't_own']);
    mocks.reclaim.mockRejectedValue(new Error('disk'));
    await expect(bulkDeleteDraftsAction(deleteForm(['d_own']))).resolves.toBeUndefined();
  });

  it('an ADMIN can delete every draft and template in the org', async () => {
    actAs('u_admin', 'ADMIN');
    await bulkDeleteDraftsAction(deleteForm(rows.map((r) => r.id)));
    expect(deletedIds().sort()).toEqual(['d_colleague', 'd_own', 't_admin', 't_own']);
  });

  it('records an envelope.deleted audit event for each deleted row', async () => {
    actAs('u_sender', 'SENDER');
    await bulkDeleteDraftsAction(deleteForm(['d_own', 't_own']));
    expect(mocks.record).toHaveBeenCalledTimes(2);
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({ envelopeId: 'd_own', type: 'envelope.deleted', actorUserId: 'u_sender' }),
    );
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({ envelopeId: 't_own', type: 'envelope.deleted', actorUserId: 'u_sender' }),
    );
  });

  it('re-checks DRAFT status and org inside the write, so a row sent meanwhile is untouched', async () => {
    actAs('u_sender', 'SENDER');
    mocks.txEnvelopeUpdateMany.mockResolvedValue({ count: 0 });
    await bulkDeleteDraftsAction(deleteForm(['d_own']));
    expect(mocks.txEnvelopeUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'd_own', orgId: 'org_1', deletedAt: null, status: 'DRAFT' }),
      }),
    );
    expect(mocks.record).not.toHaveBeenCalled();
  });
});

describe('forwardCompletedAction — send permission', () => {
  function forwardForm(): FormData {
    const data = new FormData();
    data.set('envelopeId', 'env_1');
    data.set('emails', 'outsider@example.com');
    return data;
  }

  it('refuses a VIEWER before loading the envelope or mailing anything', async () => {
    actAs('u_viewer', 'VIEWER');
    const result = await forwardCompletedAction({ ok: false }, forwardForm());
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/permission to forward/);
    expect(mocks.envelopeFindFirst).not.toHaveBeenCalled();
    expect(mocks.recordEnvelopeEvent).not.toHaveBeenCalled();
  });

  it.each(['SENDER', 'ADMIN'] as const)('lets a %s past the permission check', async (role) => {
    actAs('u_owner', role);
    const result = await forwardCompletedAction({ ok: false }, forwardForm());
    expect(result.error ?? '').not.toMatch(/permission to forward/);
    expect(mocks.envelopeFindFirst).toHaveBeenCalled();
  });
});

describe('forwardCompletedAction — recipient list', () => {
  function forwardForm(emails: string): FormData {
    const data = new FormData();
    data.set('envelopeId', 'env_1');
    data.set('emails', emails);
    return data;
  }

  function expectNothingSharedOrMailed() {
    expect(mocks.shareCreate).not.toHaveBeenCalled();
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.recordEnvelopeEvent).not.toHaveBeenCalled();
  }

  beforeEach(() => {
    mocks.envelopeFindFirst.mockImplementation(async () => ({ ...inFlightEnvelope(), status: 'COMPLETED' }));
    mocks.mayMailRecipient.mockReturnValue(true);
  });

  it('forwards to each address once, however it is separated or cased', async () => {
    const result = await forwardCompletedAction(
      { ok: false },
      forwardForm('Finance@Example.com, hr@example.com;\nfinance@example.com\n legal@example.com ,'),
    );
    expect(result).toMatchObject({ ok: true, success: 'Forwarded to 3 recipients.' });
    expect(mocks.shareCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        envelopeId: 'env_1',
        recipientEmails: 'finance@example.com, hr@example.com, legal@example.com',
      }),
    });
    expect(mocks.sendMail.mock.calls.map(([mail]) => mail.to)).toEqual([
      'finance@example.com', 'hr@example.com', 'legal@example.com',
    ]);
  });

  it('creates the share and records the forward in one transaction, before any mail', async () => {
    const order: string[] = [];
    mocks.shareCreate.mockImplementation(async () => { order.push('share'); return { id: 'share_1' }; });
    mocks.record.mockImplementation(async (e: { type: string }) => { order.push(e.type); });
    mocks.sendMail.mockImplementation(async () => { order.push('mail'); return { delivered: true, refusedByAllowlist: false }; });
    await forwardCompletedAction({ ok: false }, forwardForm('finance@example.com, hr@example.com'));
    expect(order).toEqual(['share', 'envelope.forwarded', 'mail', 'mail']);
    expect(mocks.commitWithEnvelopeEvents).toHaveBeenCalledTimes(1);
    // Nothing is recorded outside that transaction.
    expect(mocks.recordEnvelopeEvent).not.toHaveBeenCalled();
  });

  it('mails nobody when the chain refuses the forward (the 21st of a day, decided under its lock)', async () => {
    mocks.record.mockRejectedValueOnce(
      new EnvelopeEventBudgetError('env_1', 'envelope.forwarded', 'This document has been forwarded 20 times in the last 24 hours. Try again tomorrow.'),
    );
    const result = await forwardCompletedAction({ ok: false }, forwardForm('finance@example.com'));
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/forwarded 20 times in the last 24 hours/) });
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it('SECURITY: tells the sender which addresses the mail did not reach, and records the failure', async () => {
    mocks.sendMail.mockImplementation(async ({ to }: { to: string }) => {
      if (to === 'hr@example.com') throw new Error('connection refused');
      return { delivered: to !== 'legal@example.com', refusedByAllowlist: false };
    });
    const result = await forwardCompletedAction({ ok: false }, forwardForm('finance@example.com, hr@example.com, legal@example.com'));
    expect(result).toMatchObject({ ok: false, delivered: ['finance@example.com'], failed: ['hr@example.com', 'legal@example.com'] });
    expect(result.error).toMatch(/Forwarded to 1 recipient, but the email to hr@example.com, legal@example.com could not be sent/);
    expect(result.error).toMatch(/does not count as another forward/);
    // A thrown error did not stop the rest from being mailed.
    expect(mocks.sendMail).toHaveBeenCalledTimes(3);
    expect(mocks.recordEnvelopeEvent).toHaveBeenCalledWith({
      envelopeId: 'env_1', type: 'email.failed', actorUserId: 'u_owner',
      data: { forward: true, shareId: 'share_1', deliveredCount: 1, failedCount: 2 },
    });
    // Each address's state is settled as its mail goes: what a retry will go by.
    expect(mocks.settleForwardMail.mock.calls).toEqual([['mail_0', true], ['mail_1', false], ['mail_2', false]]);
  });

  it('records nothing more than the forward when every mail was delivered', async () => {
    const result = await forwardCompletedAction({ ok: false }, forwardForm('finance@example.com'));
    expect(result).toEqual({ ok: true, delivered: ['finance@example.com'], failed: [], success: 'Forwarded to 1 recipient.' });
    expect(mocks.recordEnvelopeEvent).not.toHaveBeenCalled();
  });

  it('SECURITY: a retry reuses the share whose mail failed: no new share, no second envelope.forwarded, only those it failed for', async () => {
    mocks.retryableForward.mockResolvedValue({
      shareId: 'share_1', token: 'tok-of-share-1', expiresAt: new Date('2099-01-01T00:00:00.000Z'), note: 'see attached',
    });
    // The one address the first attempt did not reach is what the claim returns.
    mocks.claimForwardMails.mockResolvedValue([{ id: 'mail_1', toAddress: 'hr@example.com' }]);
    const result = await forwardCompletedAction({ ok: false }, forwardForm('finance@example.com, hr@example.com'));
    expect(mocks.retryableForward).toHaveBeenCalledWith({ envelopeId: 'env_1', userId: 'u_owner', addresses: ['finance@example.com', 'hr@example.com'] });
    expect(result).toEqual({ ok: true, delivered: ['hr@example.com'], failed: [], success: 'Sent again to 1 recipient.' });
    expect(mocks.shareCreate).not.toHaveBeenCalled();
    expect(mocks.commitWithEnvelopeEvents).not.toHaveBeenCalled();
    expect(mocks.sendMail.mock.calls.map(([mail]) => mail.to)).toEqual(['hr@example.com']);
    // That it got through is recorded, so the same form sent once more is a new forward.
    expect(mocks.recordEnvelopeEvent).toHaveBeenCalledWith({
      envelopeId: 'env_1', type: 'email.sent', actorUserId: 'u_owner',
      data: { forward: true, shareId: 'share_1', deliveredCount: 1, failedCount: 0, retry: true },
    });
  });

  it('SECURITY: a retry submitted twice mails nobody twice: the request that claimed nothing says so and sends nothing', async () => {
    mocks.retryableForward.mockResolvedValue({ shareId: 'share_1', token: 'tok', expiresAt: new Date('2099-01-01T00:00:00.000Z'), note: null });
    mocks.claimForwardMails.mockResolvedValue([]);
    const result = await forwardCompletedAction({ ok: false }, forwardForm('finance@example.com, hr@example.com'));
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/being mailed by another request/) });
    expect(mocks.claimForwardMails).toHaveBeenCalledWith({ envelopeId: 'env_1', shareId: 'share_1' });
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.recordEnvelopeEvent).not.toHaveBeenCalled();
  });

  it('names an address that is not one', async () => {
    const result = await forwardCompletedAction({ ok: false }, forwardForm('finance@example.com, hr.example.com'));
    expect(result).toEqual({ ok: false, error: '"hr.example.com" is not a valid email address.' });
    expectNothingSharedOrMailed();
  });

  it('refuses an over-long address by its length, before any pattern reads it and without echoing it back', async () => {
    // 'a@' + n dots + ' x' made the old pattern backtrack n² steps (5 s at
    // 80 KB). This one fits under the size limit of the whole list.
    const evil = `a@${'.'.repeat(9_000)} x`;
    const result = await forwardCompletedAction({ ok: false }, forwardForm(`finance@example.com, ${evil}`));
    expect(result).toEqual({ ok: false, error: 'An email address can be at most 320 characters.' });
    expectNothingSharedOrMailed();
  });
});

describe('forwardCompletedAction — who the mail says shared the document', () => {
  function forwardForm(): FormData {
    const data = new FormData();
    data.set('envelopeId', 'env_1');
    data.set('emails', 'outsider@example.com');
    data.set('note', 'Here is the signed lease.');
    return data;
  }

  beforeEach(() => {
    // Created by u_owner ("Owner"), forwarded below by a colleague.
    mocks.envelopeFindFirst.mockImplementation(async () => ({ ...inFlightEnvelope(), status: 'COMPLETED' }));
    mocks.mayMailRecipient.mockReturnValue(true);
  });

  it.each(['SENDER', 'ADMIN'] as const)(
    'SECURITY: names the %s who forwards as the sharer and the note\'s author, and the creator only as the original sender',
    async (role) => {
      actAs('u_colleague', role);
      const result = await forwardCompletedAction({ ok: false }, forwardForm());
      expect(result.ok).toBe(true);
      expect(mocks.forwardTemplate).toHaveBeenCalledWith(expect.objectContaining({
        forwarderName: 'u_colleague',
        originalSenderName: 'Owner',
        note: 'Here is the signed lease.',
      }));
      // The share the mail links to is the forwarder's too, as the share page says.
      expect(mocks.shareCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ createdById: 'u_colleague' }) });
    },
  );

  it('SECURITY: a retry of the forward names the forwarder as well', async () => {
    actAs('u_colleague', 'SENDER');
    mocks.retryableForward.mockResolvedValue({ shareId: 'share_1', token: 'tok', expiresAt: new Date('2099-01-01'), note: 'Retry note' });
    mocks.forwardMails = [{ id: 'mail_0', toAddress: 'outsider@example.com' }];
    await forwardCompletedAction({ ok: false }, forwardForm());
    expect(mocks.shareCreate).not.toHaveBeenCalled();
    expect(mocks.forwardTemplate).toHaveBeenCalledWith(expect.objectContaining({ forwarderName: 'u_colleague', note: 'Retry note' }));
  });

  it('names the creator once, as the sharer, when the creator forwards', async () => {
    mocks.session = { user: { id: 'u_owner', name: 'Owner', email: 'owner@example.com' }, orgId: 'org_1', role: 'SENDER' };
    await forwardCompletedAction({ ok: false }, forwardForm());
    expect(mocks.forwardTemplate).toHaveBeenCalledWith(expect.objectContaining({ forwarderName: 'Owner' }));
    expect(mocks.forwardTemplate.mock.calls[0]![0].originalSenderName).toBeUndefined();
  });

  it('SECURITY: never puts a member\'s email address in mail to outside recipients when they have no name', async () => {
    mocks.session = { user: { id: 'u_colleague', name: '  ', email: 'colleague@example.com' }, orgId: 'org_1', role: 'SENDER' };
    mocks.envelopeFindFirst.mockImplementation(async () => ({ ...inFlightEnvelope(), status: 'COMPLETED', createdBy: { name: '' } }));
    await forwardCompletedAction({ ok: false }, forwardForm());
    const args = mocks.forwardTemplate.mock.calls[0]![0];
    expect(args.forwarderName).toBe('A DocuRidge user');
    expect(args.originalSenderName).toBe('A DocuRidge user');
    expect(JSON.stringify(args)).not.toContain('colleague@example.com');
  });
});

describe('forwardCompletedAction — size of the recipient list', () => {
  function forwardForm(emails: string): FormData {
    const data = new FormData();
    data.set('envelopeId', 'env_1');
    data.set('emails', emails);
    return data;
  }
  const distinct = (n: number) => Array.from({ length: n }, (_, i) => `${i.toString(36)}@a.b`);

  function expectNothingSharedOrMailed() {
    expect(mocks.shareCreate).not.toHaveBeenCalled();
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.recordEnvelopeEvent).not.toHaveBeenCalled();
  }

  beforeEach(() => {
    mocks.envelopeFindFirst.mockImplementation(async () => ({ ...inFlightEnvelope(), status: 'COMPLETED' }));
    mocks.mayMailRecipient.mockReturnValue(true);
  });

  it('refuses a list longer than the size limit at once, before the envelope is loaded', async () => {
    // 40,000 distinct addresses (311 KB): the old valid.includes() scan took
    // 1.4 s to reach its 25-recipient error, 17 s at four times the size.
    const started = performance.now();
    const result = await forwardCompletedAction({ ok: false }, forwardForm(distinct(40_000).join(',')));
    expect(performance.now() - started).toBeLessThan(200);
    expect(result).toEqual({
      ok: false,
      error: 'The recipient list is too long. Forward to at most 25 recipients per share.',
    });
    expect(mocks.envelopeFindFirst).not.toHaveBeenCalled();
    expectNothingSharedOrMailed();
  });

  it('counts the addresses before it checks any of them', async () => {
    // As many distinct entries as fit under the size limit, none of them an address.
    const entries = Array.from({ length: 2_000 }, (_, i) => i.toString(36).padStart(3, '0'));
    const list = entries.join(',');
    expect(list.length).toBeLessThanOrEqual(10_000);
    const result = await forwardCompletedAction({ ok: false }, forwardForm(list));
    expect(result).toEqual({ ok: false, error: 'Forward to at most 25 recipients per share.' });
    expectNothingSharedOrMailed();
  });

  it('refuses 26 distinct addresses and accepts 25, repeats not counted', async () => {
    const tooMany = await forwardCompletedAction({ ok: false }, forwardForm(distinct(26).join(', ')));
    expect(tooMany).toEqual({ ok: false, error: 'Forward to at most 25 recipients per share.' });
    expectNothingSharedOrMailed();

    const twentyFive = distinct(25);
    const result = await forwardCompletedAction(
      { ok: false },
      forwardForm([...twentyFive, ...twentyFive.map((e) => e.toUpperCase())].join('\n')),
    );
    expect(result).toMatchObject({ ok: true, success: 'Forwarded to 25 recipients.' });
    expect(mocks.sendMail).toHaveBeenCalledTimes(25);
  });

  it('accepts 25 addresses of the greatest length', async () => {
    const longest = (i: number) => `${String(i).padStart(2, '0')}${'a'.repeat(306)}@example.com`;
    const list = Array.from({ length: 25 }, (_, i) => longest(i)).join(',\n');
    expect(longest(0).length).toBe(320);
    expect(list.length).toBeLessThanOrEqual(10_000);
    const result = await forwardCompletedAction({ ok: false }, forwardForm(list));
    expect(result).toMatchObject({ ok: true, success: 'Forwarded to 25 recipients.' });
  });
});

describe('revokeShareAction', () => {
  const form = (fields: Record<string, string> = { envelopeId: 'env_1', shareId: 'share_1' }) => {
    const data = new FormData();
    for (const [k, v] of Object.entries(fields)) data.set(k, v);
    return data;
  };

  it('revokes the share named, for the envelope named, as the signed-in member', async () => {
    mocks.revokeShare.mockResolvedValue('revoked');
    expect(await revokeShareAction({ ok: false }, form())).toEqual({ ok: true, messageText: 'Link revoked. It no longer opens the document.' });
    expect(mocks.revokeShare).toHaveBeenCalledWith({
      ctx: { userId: 'u_owner', orgId: 'org_1', role: 'SENDER' }, envelopeId: 'env_1', shareId: 'share_1',
    });
    // Never held back by a rate limit.
    expect(mocks.rateLimitKeys).toEqual([]);
  });

  it('says so when the link was already revoked', async () => {
    mocks.revokeShare.mockResolvedValue('already_revoked');
    expect(await revokeShareAction({ ok: false }, form())).toEqual({ ok: true, messageText: 'This link was already revoked.' });
  });

  it('tells a member who may not revoke it who can, and a missing share that it is not found', async () => {
    actAs('u_colleague', 'SENDER');
    mocks.revokeShare.mockRejectedValueOnce(
      new AuthorizationError('envelope:revoke_share', { userId: 'u_colleague', orgId: 'org_1', role: 'SENDER' }),
    );
    expect((await revokeShareAction({ ok: false }, form())).error).toBe(
      'Only the member who forwarded this link, the envelope\'s sender or an org admin can revoke it.',
    );
    mocks.revokeShare.mockRejectedValueOnce(new ShareNotFoundError());
    expect(await revokeShareAction({ ok: false }, form())).toEqual({ ok: false, error: 'Share link not found.' });
  });

  it('refuses a form without both ids before revoking anything', async () => {
    expect((await revokeShareAction({ ok: false }, form({ envelopeId: 'env_1' }))).ok).toBe(false);
    expect(mocks.revokeShare).not.toHaveBeenCalled();
  });
});

describe('void reason — bounded on the single and the bulk path', () => {
  function bulkForm(reason?: string): FormData {
    const data = new FormData();
    data.append('ids', 'env_1');
    data.append('ids', 'env_2');
    if (reason !== undefined) data.set('reason', reason);
    return data;
  }

  beforeEach(() => {
    mocks.envelopeFindMany.mockResolvedValue([{ id: 'env_1' }, { id: 'env_2' }]);
  });

  it('SECURITY: bulk void refuses a reason over VOID_REASON_MAX before loading or voiding anything', async () => {
    // The voidReason column and the audit chain keep it for good, and the
    // dashboard lists reload it on every render.
    await expect(bulkVoidAction(bulkForm('x'.repeat(VOID_REASON_MAX + 1)))).rejects.toThrow(/at most 1000 characters/);
    expect(mocks.envelopeFindMany).not.toHaveBeenCalled();
    expect(mocks.voidEnvelope).not.toHaveBeenCalled();
  });

  it('bulk void passes a reason of exactly VOID_REASON_MAX characters, trimmed', async () => {
    const reason = 'y'.repeat(VOID_REASON_MAX);
    await bulkVoidAction(bulkForm(`  ${reason}  `));
    expect(mocks.voidEnvelope).toHaveBeenCalledTimes(2);
    for (const call of mocks.voidEnvelope.mock.calls) expect((call[0] as { reason: string }).reason).toBe(reason);
  });

  it('bulk void with no reason, or only spaces, uses the default reason', async () => {
    await bulkVoidAction(bulkForm());
    await bulkVoidAction(bulkForm('   '));
    expect(mocks.voidEnvelope).toHaveBeenCalledTimes(4);
    for (const call of mocks.voidEnvelope.mock.calls) {
      expect((call[0] as { reason: string }).reason).toBe('Voided in bulk by sender');
    }
  });

  it('single void refuses a reason over VOID_REASON_MAX', async () => {
    const data = new FormData();
    data.set('envelopeId', 'env_1');
    data.set('reason', 'x'.repeat(VOID_REASON_MAX + 1));
    const result = await voidEnvelopeAction({ ok: false }, data);
    expect(result.ok).toBe(false);
    expect(mocks.voidEnvelope).not.toHaveBeenCalled();
  });
});

describe('sendReminderAction — owner-scoped (envelope:remind, decided in sendReminderToNextSigner)', () => {
  const form = () => {
    const data = new FormData();
    data.set('envelopeId', 'env_1');
    return data;
  };

  it('tells a SENDER who did not create the envelope who may remind, not the internal refusal', async () => {
    actAs('u_colleague', 'SENDER');
    mocks.sendReminderToNextSigner.mockRejectedValue(
      new AuthorizationError('envelope:remind', { userId: 'u_colleague', orgId: 'org_1', role: 'SENDER' }),
    );
    const result = await sendReminderAction({ ok: false }, form());
    expect(result).toEqual({ ok: false, error: "Only the envelope's sender or an org admin can send a reminder." });
  });

  it('reports the reminder it sent', async () => {
    mocks.sendReminderToNextSigner.mockResolvedValue({ recipientId: 'r1', recipientName: 'Ada' });
    expect(await sendReminderAction({ ok: false }, form())).toEqual({ ok: true, messageText: 'Reminder sent to Ada.' });
    expect(mocks.sendReminderToNextSigner).toHaveBeenCalledWith({
      ctx: { userId: 'u_owner', orgId: 'org_1', role: 'SENDER' }, envelopeId: 'env_1',
    });
  });
});

describe('retrySealingAction — each attempt is a full seal build and may append envelope.seal_failed', () => {
  const retry = () => {
    const data = new FormData();
    data.set('envelopeId', 'env_1');
    return retrySealingAction({ ok: false }, data);
  };

  it('runs the retry under a limit of its own, per user and envelope, which downloads and comments do not spend', async () => {
    mocks.retryEnvelopeSealing.mockResolvedValue('sealed');

    await expect(retry()).resolves.toMatchObject({ ok: true });

    expect(mocks.rateLimitKeys).toEqual(['seal_retry u_owner:env_1']);
    expect(mocks.retryEnvelopeSealing).toHaveBeenCalledOnce();
  });

  it('refuses once the limit is spent, without starting a seal', async () => {
    mocks.rateLimit = { allowed: false, retryAfterSeconds: 42 };

    await expect(retry()).resolves.toEqual({ ok: false, error: 'Too many attempts. Try again in 42 seconds.' });

    expect(mocks.retryEnvelopeSealing).not.toHaveBeenCalled();
  });
});
