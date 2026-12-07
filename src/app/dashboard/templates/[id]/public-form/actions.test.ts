import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Authorization and audit of the public-form (PowerForms) toggle. A public
 * form creates and sends envelopes as the template's author, so publishing,
 * rotating or withdrawing it is the author's (or an admin's) decision, and
 * who did it is recorded in the template's audit chain. Prisma and the audit
 * writer are mocked so a refused caller can be shown to write nothing.
 */
const mocks = vi.hoisted(() => ({
  session: {
    user: { id: 'u_owner', name: 'Owner', email: 'owner@example.com' },
    orgId: 'org_1',
    role: 'SENDER' as 'ADMIN' | 'SENDER' | 'VIEWER',
  },
  envelopeFindFirst: vi.fn(),
  envelopeUpdate: vi.fn(),
  txEnvelopeUpdateMany: vi.fn(),
  txEnvelopeCount: vi.fn(),
  commitWithEnvelopeEvents: vi.fn(),
  record: vi.fn(),
  allowed: true,
  rateKeys: [] as Array<[string, string]>,
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/logger', () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/lib/audit/envelope', () => ({ commitWithEnvelopeEvents: mocks.commitWithEnvelopeEvents }));
vi.mock('@/lib/ratelimit', () => ({
  checkRateLimit: async (key: string, action: string) => {
    mocks.rateKeys.push([key, action]);
    return { allowed: mocks.allowed, count: 11, limit: 10, retryAfterSeconds: 30 };
  },
}));
vi.mock('@/lib/prisma', () => ({
  prisma: { envelope: { findFirst: mocks.envelopeFindFirst, update: mocks.envelopeUpdate } },
}));

import { togglePublicFormAction } from './actions';
import { EnvelopeEventBudgetError } from '@/lib/audit/chain-budget';

type Role = 'ADMIN' | 'SENDER' | 'VIEWER';
function actAs(userId: string, role: Role) {
  mocks.session = { user: { id: userId, name: userId, email: `${userId}@example.com` }, orgId: 'org_1', role };
}

function template(overrides: Record<string, unknown> = {}) {
  return {
    id: 'tpl_1',
    orgId: 'org_1',
    createdById: 'u_owner',
    publicFormEnabled: false,
    publicFormToken: null,
    recipients: [{ recipientRole: 'SIGNER' }],
    ...overrides,
  };
}

function toggleForm(enable: boolean): FormData {
  const data = new FormData();
  data.set('templateId', 'tpl_1');
  data.set('enable', enable ? '1' : '0');
  return data;
}

function expectNothingWritten() {
  expect(mocks.commitWithEnvelopeEvents).not.toHaveBeenCalled();
  expect(mocks.txEnvelopeUpdateMany).not.toHaveBeenCalled();
  expect(mocks.envelopeUpdate).not.toHaveBeenCalled();
  expect(mocks.record).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  actAs('u_owner', 'SENDER');
  mocks.envelopeFindFirst.mockImplementation(async () => template());
  mocks.txEnvelopeUpdateMany.mockResolvedValue({ count: 1 });
  mocks.txEnvelopeCount.mockResolvedValue(1);
  mocks.allowed = true;
  mocks.rateKeys = [];
  mocks.commitWithEnvelopeEvents.mockImplementation(
    async (_id: string, fn: (tx: unknown, record: unknown) => Promise<unknown>) =>
      fn({ envelope: { updateMany: mocks.txEnvelopeUpdateMany, count: mocks.txEnvelopeCount } }, mocks.record),
  );
});

describe('togglePublicFormAction — ownership', () => {
  it.each([true, false])(
    'SECURITY: a SENDER cannot publish or withdraw a colleague\'s public form (enable=%s)',
    async (enable) => {
      actAs('u_colleague', 'SENDER');
      mocks.envelopeFindFirst.mockResolvedValue(template({ publicFormEnabled: !enable, publicFormToken: enable ? null : 'old' }));
      const result = await togglePublicFormAction({ ok: false }, toggleForm(enable));
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/only the template's creator or an org admin/i);
      expect(result.token).toBeUndefined();
      expectNothingWritten();
    },
  );

  it('reads the template\'s creator for the ownership check', async () => {
    await togglePublicFormAction({ ok: false }, toggleForm(true));
    expect(mocks.envelopeFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'tpl_1', orgId: 'org_1', deletedAt: null, type: 'TEMPLATE' }),
      select: expect.objectContaining({ createdById: true }),
    }));
  });

  it('a VIEWER cannot publish, even a template they created', async () => {
    actAs('u_owner', 'VIEWER');
    const result = await togglePublicFormAction({ ok: false }, toggleForm(true));
    expect(result.ok).toBe(false);
    expectNothingWritten();
  });

  it('the template\'s creator (SENDER) can publish it', async () => {
    const result = await togglePublicFormAction({ ok: false }, toggleForm(true));
    expect(result.ok).toBe(true);
    expect(result.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(mocks.txEnvelopeUpdateMany).toHaveBeenCalledWith({
      where: { id: 'tpl_1', orgId: 'org_1', deletedAt: null, type: 'TEMPLATE' },
      data: { publicFormEnabled: true, publicFormToken: result.token },
    });
  });

  it('an org ADMIN can publish and withdraw a colleague\'s public form', async () => {
    actAs('u_admin', 'ADMIN');
    await expect(togglePublicFormAction({ ok: false }, toggleForm(true))).resolves.toMatchObject({ ok: true });
    await expect(togglePublicFormAction({ ok: false }, toggleForm(false))).resolves.toEqual({ ok: true, token: null });
  });

  it('reports a template deleted since it was read, and records nothing', async () => {
    mocks.txEnvelopeUpdateMany.mockResolvedValue({ count: 0 });
    const result = await togglePublicFormAction({ ok: false }, toggleForm(true));
    expect(result).toEqual({ ok: false, error: 'Template not found.' });
    expect(mocks.record).not.toHaveBeenCalled();
  });
});

describe('togglePublicFormAction — audit', () => {
  it('records template.public_form_changed with the acting user, in the same transaction as the update', async () => {
    actAs('u_admin', 'ADMIN');
    await togglePublicFormAction({ ok: false }, toggleForm(true));
    expect(mocks.commitWithEnvelopeEvents).toHaveBeenCalledWith('tpl_1', expect.any(Function));
    expect(mocks.record).toHaveBeenCalledTimes(1);
    expect(mocks.record).toHaveBeenCalledWith({
      envelopeId: 'tpl_1',
      type: 'template.public_form_changed',
      actorUserId: 'u_admin',
      data: { templateId: 'tpl_1', enabled: true, rotated: false },
    });
  });

  it('records a re-enable of a published form as a rotation', async () => {
    mocks.envelopeFindFirst.mockResolvedValue(template({ publicFormEnabled: true, publicFormToken: 'old' }));
    await togglePublicFormAction({ ok: false }, toggleForm(true));
    expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({
      type: 'template.public_form_changed',
      actorUserId: 'u_owner',
      data: { templateId: 'tpl_1', enabled: true, rotated: true },
    }));
  });

  it('records withdrawing the form', async () => {
    mocks.envelopeFindFirst.mockResolvedValue(template({ publicFormEnabled: true, publicFormToken: 'old' }));
    await togglePublicFormAction({ ok: false }, toggleForm(false));
    expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({
      data: { templateId: 'tpl_1', enabled: false, rotated: false },
    }));
  });
});

// A template is never sealed, so nothing else bounds its chain: the user's
// rate, and the chain's own limits on the type (chain-budget.ts, tested
// against Postgres in envelopes/[id]/audit-reads.integration.test.ts).
describe('togglePublicFormAction — bounds', () => {
  it('is limited per user: past the limit, refused with nothing written', async () => {
    mocks.allowed = false;
    const result = await togglePublicFormAction({ ok: false }, toggleForm(true));
    expect(result).toEqual({ ok: false, error: 'Too many public form changes in a short time. Wait a minute, then try again.' });
    expect(mocks.rateKeys).toEqual([['public-form:org_1:u_owner', 'public_form_change']]);
    expectNothingWritten();
  });

  it('refused by the chain\'s limits: the change is not made and the person is told why', async () => {
    const message = "This template's public form has been changed 20 times in the last 24 hours. Try again tomorrow.";
    mocks.record.mockRejectedValue(new EnvelopeEventBudgetError('tpl_1', 'template.public_form_changed', message));
    const result = await togglePublicFormAction({ ok: false }, toggleForm(true));
    expect(result).toEqual({ ok: false, error: message });
  });

  it('a withdrawal changes only a live form, so it cannot be repeated to grow the chain', async () => {
    await togglePublicFormAction({ ok: false }, toggleForm(false));
    expect(mocks.txEnvelopeUpdateMany).toHaveBeenCalledWith({
      where: { id: 'tpl_1', orgId: 'org_1', deletedAt: null, type: 'TEMPLATE', publicFormEnabled: true },
      data: { publicFormEnabled: false, publicFormToken: null },
    });
  });

  it('withdrawing a form that is not live answers as before and records nothing', async () => {
    mocks.txEnvelopeUpdateMany.mockResolvedValue({ count: 0 });
    mocks.txEnvelopeCount.mockResolvedValue(1);
    expect(await togglePublicFormAction({ ok: false }, toggleForm(false))).toEqual({ ok: true, token: null });
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it('withdrawing the form of a template deleted since it was read is reported', async () => {
    mocks.txEnvelopeUpdateMany.mockResolvedValue({ count: 0 });
    mocks.txEnvelopeCount.mockResolvedValue(0);
    expect(await togglePublicFormAction({ ok: false }, toggleForm(false))).toEqual({ ok: false, error: 'Template not found.' });
    expect(mocks.record).not.toHaveBeenCalled();
  });
});
