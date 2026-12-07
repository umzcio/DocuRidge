import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Using a template from the dashboard copies up to 2,000 field rows in a
 * transaction and then sends: each call is counted against the user's and
 * the organisation's rate, and a user runs one at a time. Both refusals come
 * before the template is read or any transaction opens.
 */
const mocks = vi.hoisted(() => ({
  session: { user: { id: 'u1' }, orgId: 'org1', role: 'SENDER' as const },
  checkRateLimit: vi.fn(),
  instantiateTemplate: vi.fn(),
  sendEnvelope: vi.fn(),
}));

vi.mock('next/navigation', () => ({ redirect: (url: string) => { throw new Error(`REDIRECT:${url}`); } }));
vi.mock('@/lib/auth/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/logger', () => ({ childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('@/lib/ratelimit', () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock('@/lib/templates/service', () => ({ instantiateTemplate: mocks.instantiateTemplate }));
vi.mock('@/lib/envelopes/lifecycle', () => ({ sendEnvelope: mocks.sendEnvelope }));

import { instantiateTemplateAction } from './actions';
import { beginDocumentWork, DOCUMENT_WORK_BUSY_MESSAGE } from '@/lib/envelopes/document-work';

const use = () => {
  const data = new FormData();
  data.set('templateId', 'tpl1');
  data.set('roleMappings', JSON.stringify({ r1: { name: 'Ada', email: 'ada@example.com' } }));
  return instantiateTemplateAction({ ok: false }, data);
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.checkRateLimit.mockResolvedValue({ allowed: true });
  mocks.instantiateTemplate.mockResolvedValue({ envelopeId: 'env1' });
  mocks.sendEnvelope.mockResolvedValue({ warnings: [] });
});

describe('instantiateTemplateAction', () => {
  it('makes and sends the envelope, counted against the user and the organisation (control)', async () => {
    await expect(use()).rejects.toThrow('REDIRECT:/dashboard/envelopes/env1');
    expect(mocks.checkRateLimit).toHaveBeenCalledWith('template:org1:u1', 'template_copy');
    expect(mocks.checkRateLimit).toHaveBeenCalledWith('org:org1', 'template_copy_org');
    expect(mocks.instantiateTemplate).toHaveBeenCalledOnce();
    expect(mocks.sendEnvelope).toHaveBeenCalledWith({ ctx: { userId: 'u1', orgId: 'org1', role: 'SENDER' }, envelopeId: 'env1' });
    // The user's slot was given back: another call may run.
    const end = beginDocumentWork('u1');
    expect(end).not.toBeNull();
    end!();
  });

  it('is refused past the user\'s rate, before the template is read', async () => {
    mocks.checkRateLimit.mockImplementation(async (_key: string, action: string) => ({ allowed: action !== 'template_copy' }));
    expect(await use()).toEqual({ ok: false, error: expect.stringMatching(/^Too many templates/) });
    expect(mocks.instantiateTemplate).not.toHaveBeenCalled();
    expect(mocks.sendEnvelope).not.toHaveBeenCalled();
  });

  it('is refused past the organisation\'s rate, before the template is read', async () => {
    mocks.checkRateLimit.mockImplementation(async (_key: string, action: string) => ({ allowed: action !== 'template_copy_org' }));
    expect(await use()).toEqual({ ok: false, error: expect.stringMatching(/^Too many templates/) });
    expect(mocks.instantiateTemplate).not.toHaveBeenCalled();
  });

  it('refuses a user\'s concurrent calls rather than running them side by side', async () => {
    let finish!: () => void;
    mocks.instantiateTemplate.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ envelopeId: 'env1' });
    }));
    const first = use();
    await vi.waitFor(() => expect(mocks.instantiateTemplate).toHaveBeenCalledOnce());
    const others = await Promise.all([use(), use(), use()]);
    for (const r of others) expect(r).toEqual({ ok: false, error: DOCUMENT_WORK_BUSY_MESSAGE });
    expect(mocks.instantiateTemplate).toHaveBeenCalledOnce();
    finish();
    await expect(first).rejects.toThrow('REDIRECT:/dashboard/envelopes/env1');
  });

  it('gives the slot back when the copy fails', async () => {
    mocks.instantiateTemplate.mockRejectedValueOnce(new Error('Template not found'));
    expect(await use()).toEqual({ ok: false, error: 'Template not found' });
    await expect(use()).rejects.toThrow('REDIRECT:/dashboard/envelopes/env1');
  });
});
