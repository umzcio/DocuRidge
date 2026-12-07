import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  allowed: true,
  rateKeys: [] as Array<[string, string]>,
  instantiate: vi.fn(),
  send: vi.fn(),
  redirect: vi.fn(),
}));

vi.mock('next/navigation', () => ({ redirect: mocks.redirect }));
vi.mock('@/lib/auth/session', () => ({ getSession: async () => ({ user: { id: 'u1' }, orgId: 'org1', role: 'SENDER' }) }));
vi.mock('@/lib/templates/service', () => ({ instantiateTemplate: mocks.instantiate }));
vi.mock('@/lib/envelopes/lifecycle', () => ({ sendEnvelope: mocks.send }));
vi.mock('@/lib/ratelimit', () => ({
  checkRateLimit: async (key: string, action: string) => {
    mocks.rateKeys.push([key, action]);
    return { allowed: mocks.allowed, count: 21, limit: 20, retryAfterSeconds: 30 };
  },
}));

import { instantiateTemplateAction } from './actions';

function form(): FormData {
  const fd = new FormData();
  fd.set('templateId', 'tpl1');
  fd.set('roleMappings', JSON.stringify({ role1: { name: 'Ada', email: 'ada@example.com' } }));
  return fd;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.allowed = true;
  mocks.rateKeys = [];
  mocks.instantiate.mockResolvedValue({ envelopeId: 'env1' });
});

describe('instantiateTemplateAction', () => {
  it('counts against the builder\'s envelope_create limit, per user', async () => {
    await instantiateTemplateAction({ ok: false }, form());
    expect(mocks.rateKeys).toEqual([['create:org1:u1', 'envelope_create']]);
    expect(mocks.instantiate).toHaveBeenCalledTimes(1);
    expect(mocks.redirect).toHaveBeenCalledWith('/dashboard/envelopes/env1');
  });

  it('past the limit, refuses before making anything', async () => {
    mocks.allowed = false;
    const state = await instantiateTemplateAction({ ok: false }, form());
    expect(state).toEqual({ ok: false, error: 'Too many envelopes saved or sent in a short time. Wait a minute, then try again.' });
    expect(mocks.instantiate).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });
});
