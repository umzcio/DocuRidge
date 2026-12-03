import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  updateUsers: vi.fn(),
  /** What happened, in order: the signing transaction's end, the defaults' write. */
  order: [] as string[],
  /** The accounts there are. */
  users: [{ id: 'victim-user', email: 'victim@example.com' }, { id: 'attacker-user', email: 'attacker@example.com' }],
}));

vi.mock('../prisma', () => ({
  prisma: {
    recipient: {
      findUnique: async () => ({
        id: 'r1', envelopeId: 'env1', email: 'victim@example.com', name: 'Victim',
        recipientRole: 'SIGNER',
        envelope: {
          recipients: [],
          fields: [{ id: 'sig', recipientId: 'r1', type: 'SIGNATURE', required: true, value: null, defaultValue: null, meta: null }],
          items: [],
        },
      }),
    },
    fieldAttachment: { findMany: async () => [] },
    user: { updateMany: mocks.updateUsers },
    // Routing after the commit: where these tests stop.
    envelope: {
      findUnique: async () => {
        throw new Error('stop after signing');
      },
    },
  },
}));
vi.mock('../audit/envelope', () => {
  const tx = {
    field: { update: vi.fn(), findMany: async () => [] },
    signature: { create: vi.fn(), findMany: async () => [] },
    recipient: { updateMany: vi.fn(async () => ({ count: 1 })), findUnique: async () => ({ name: 'Signer', email: 'signer@example.com', signingStatus: 'SIGNED', signedAt: new Date() }) },
    envelope: { updateMany: vi.fn(async () => ({ count: 1 })) },
    // No `user`: the signing transaction never touches an account row.
    fieldAttachment: { findMany: async () => [] },
  };
  return {
    recordEnvelopeEvent: vi.fn(),
    commitWithEnvelopeEvents: async (_envelopeId: string, fn: (t: unknown, record: unknown) => unknown) => {
      const released = await fn(tx, vi.fn());
      mocks.order.push('committed');
      return released;
    },
  };
});
vi.mock('../mail', () => ({ sendMail: vi.fn() }));
vi.mock('../env', () => ({ getEnv: () => ({ PUBLIC_URL: 'https://docs.example.edu' }) }));
vi.mock('../pdf/seal', () => ({ buildSealedEnvelope: vi.fn(), persistSealedEnvelope: vi.fn() }));

import { completeRecipientSigning } from './lifecycle';

const submit = {
  envelopeId: 'env1',
  recipientId: 'r1',
  jti: 'jti1',
  ipAddress: '203.0.113.9',
  userAgent: 'vitest',
  fieldValues: {},
  typedSignature: 'Someone Else',
  typedInitials: 'SE',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.order.length = 0;
  // updateMany as Postgres runs it: only rows matching every condition.
  mocks.updateUsers.mockImplementation(async ({ where }: { where: { id: string; email: string } }) => {
    mocks.order.push('defaults');
    return { count: mocks.users.filter((u) => u.id === where.id && u.email === where.email).length };
  });
});

const updatedAccounts = async () =>
  (await Promise.all(mocks.updateUsers.mock.results.map((r) => r.value as Promise<{ count: number }>))).reduce((n, r) => n + r.count, 0);

describe('saving adopted marks as account defaults', () => {
  it('does not touch a registered user when the signer has no session', async () => {
    await expect(completeRecipientSigning(submit)).rejects.toThrow('stop after signing');
    expect(mocks.updateUsers).not.toHaveBeenCalled();
  });

  it('does not touch a registered user from someone else\'s session', async () => {
    await expect(completeRecipientSigning({ ...submit, sessionUserId: 'attacker-user' })).rejects.toThrow('stop after signing');
    expect(await updatedAccounts()).toBe(0);
  });

  it('saves the marks for the signed-in recipient, after the signing transaction has committed', async () => {
    await expect(completeRecipientSigning({ ...submit, sessionUserId: 'victim-user' })).rejects.toThrow('stop after signing');
    expect(mocks.updateUsers).toHaveBeenCalledWith({
      where: { id: 'victim-user', email: 'victim@example.com' },
      data: {
        defaultSignaturePngBase64: null,
        defaultTypedSignature: 'Someone Else',
        defaultInitialsPngBase64: null,
        defaultTypedInitials: 'SE',
      },
    });
    expect(await updatedAccounts()).toBe(1);
    // Not inside it: the account row is never locked across the per-field appends.
    expect(mocks.order).toEqual(['committed', 'defaults']);
  });

  it('goes on to routing when the defaults cannot be saved: the signature stands', async () => {
    mocks.updateUsers.mockRejectedValue(new Error('row busy'));
    await expect(completeRecipientSigning({ ...submit, sessionUserId: 'victim-user' })).rejects.toThrow('stop after signing');
    expect(mocks.updateUsers).toHaveBeenCalledOnce();
  });
});
