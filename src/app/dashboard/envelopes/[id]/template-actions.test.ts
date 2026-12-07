import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Saving an envelope as a template copies up to 2,000 field rows and the
 * envelope's stamp images: each call is counted against the user's and the
 * organisation's rate, and a user runs one at a time. Both refusals come
 * before the source is read or any transaction opens.
 */
const mocks = vi.hoisted(() => ({
  session: { user: { id: 'u1' }, orgId: 'org1', role: 'SENDER' as const },
  checkRateLimit: vi.fn(),
  saveEnvelopeAsTemplate: vi.fn(),
}));

vi.mock('next/navigation', () => ({ redirect: (url: string) => { throw new Error(`REDIRECT:${url}`); } }));
vi.mock('@/lib/auth/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/logger', () => ({ childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('@/lib/ratelimit', () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock('@/lib/templates/service', () => ({ saveEnvelopeAsTemplate: mocks.saveEnvelopeAsTemplate }));

import { saveAsTemplateAction } from './template-actions';
import { DOCUMENT_WORK_BUSY_MESSAGE } from '@/lib/envelopes/document-work';

const save = () => {
  const data = new FormData();
  data.set('envelopeId', 'env1');
  data.set('title', 'Contract template');
  return saveAsTemplateAction({ ok: false }, data);
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.checkRateLimit.mockResolvedValue({ allowed: true });
  mocks.saveEnvelopeAsTemplate.mockResolvedValue({ id: 'tpl1' });
});

describe('saveAsTemplateAction', () => {
  it('saves the template, counted against the user and the organisation (control)', async () => {
    await expect(save()).rejects.toThrow('REDIRECT:/dashboard/templates/tpl1');
    expect(mocks.checkRateLimit).toHaveBeenCalledWith('template:org1:u1', 'template_copy');
    expect(mocks.checkRateLimit).toHaveBeenCalledWith('org:org1', 'template_copy_org');
    expect(mocks.saveEnvelopeAsTemplate).toHaveBeenCalledWith({
      ctx: { userId: 'u1', orgId: 'org1', role: 'SENDER' }, sourceEnvelopeId: 'env1', title: 'Contract template',
    });
  });

  it.each(['template_copy', 'template_copy_org'])('is refused past the %s rate, before the source is read', async (limited) => {
    mocks.checkRateLimit.mockImplementation(async (_key: string, action: string) => ({ allowed: action !== limited }));
    expect(await save()).toEqual({ ok: false, error: expect.stringMatching(/^Too many templates/) });
    expect(mocks.saveEnvelopeAsTemplate).not.toHaveBeenCalled();
  });

  it('refuses a user\'s concurrent calls rather than running them side by side', async () => {
    let finish!: () => void;
    mocks.saveEnvelopeAsTemplate.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ id: 'tpl1' });
    }));
    const first = save();
    await vi.waitFor(() => expect(mocks.saveEnvelopeAsTemplate).toHaveBeenCalledOnce());
    const others = await Promise.all([save(), save(), save()]);
    for (const r of others) expect(r).toEqual({ ok: false, error: DOCUMENT_WORK_BUSY_MESSAGE });
    expect(mocks.saveEnvelopeAsTemplate).toHaveBeenCalledOnce();
    finish();
    await expect(first).rejects.toThrow('REDIRECT:/dashboard/templates/tpl1');
    // The slot was given back.
    await expect(save()).rejects.toThrow('REDIRECT:/dashboard/templates/tpl1');
  });
});
