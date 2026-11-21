import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  session: { user: { id: 'u_owner' }, orgId: 'org_1', role: 'SENDER' } as { user: { id: string }; orgId: string; role: string } | null,
  resend: vi.fn(),
  rateLimit: { allowed: true, retryAfterSeconds: 42 },
  rateLimitKeys: [] as string[],
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/logger', () => ({ childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('@/lib/envelopes/resend-links', () => ({ resendSigningLinks: mocks.resend }));
vi.mock('@/lib/audit/chain-budget', () => ({
  chainRefusalMessage: (err: unknown) => ((err as { code?: string }).code === 'audit_chain_full' ? (err as Error).message : null),
}));
vi.mock('@/lib/ratelimit', () => ({
  checkRateLimit: async (key: string, action: string) => {
    mocks.rateLimitKeys.push(`${action} ${key}`);
    return mocks.rateLimit;
  },
}));

import { resendLinksAction } from './resend-links-actions';

function submit(envelopeId = 'env_1') {
  const data = new FormData();
  data.set('envelopeId', envelopeId);
  return resendLinksAction({ ok: false }, data);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.session = { user: { id: 'u_owner' }, orgId: 'org_1', role: 'SENDER' };
  mocks.rateLimit = { allowed: true, retryAfterSeconds: 42 };
  mocks.rateLimitKeys = [];
  mocks.resend.mockResolvedValue({ sent: ['A', 'B'], failed: [], skipped: [], chainFull: false });
});

describe('resendLinksAction', () => {
  it('needs a signed-in user', async () => {
    mocks.session = null;
    expect(await submit()).toEqual({ ok: false, error: 'Sign in required.' });
    expect(mocks.resend).not.toHaveBeenCalled();
  });

  it('is rate limited per user and envelope before anything is mailed', async () => {
    mocks.rateLimit = { allowed: false, retryAfterSeconds: 42 };
    expect(await submit()).toEqual({ ok: false, error: 'Too many attempts. Try again in 42 seconds.' });
    expect(mocks.rateLimitKeys).toEqual(['envelope_event u_owner:env_1']);
    expect(mocks.resend).not.toHaveBeenCalled();
  });

  it('passes the session as the acting user and says how many were mailed', async () => {
    const result = await submit();
    expect(mocks.resend).toHaveBeenCalledWith({ ctx: { userId: 'u_owner', orgId: 'org_1', role: 'SENDER' }, envelopeId: 'env_1' });
    expect(result).toEqual({ ok: true, messageText: 'New signing links sent to 2 signers. Their earlier links no longer work.' });
  });

  it('names failed deliveries and counts the ones left alone', async () => {
    mocks.resend.mockResolvedValue({ sent: ['A'], failed: ['B'], skipped: ['C'], chainFull: true });
    const result = await submit();
    expect(result.ok).toBe(true);
    expect(result.messageText).toContain('New signing links sent to 1 signer.');
    expect(result.messageText).toContain('The email to B was not delivered; use Send reminder to try again.');
    expect(result.messageText).toContain('1 signer already received a link in the last 10 minutes and was not mailed again.');
    expect(result.messageText).toContain('audit trail is full');
  });

  it('is an error when no one was mailed', async () => {
    mocks.resend.mockResolvedValue({ sent: [], failed: [], skipped: ['A', 'B'], chainFull: false });
    expect(await submit()).toEqual({
      ok: false,
      error: '2 signers already received a link in the last 10 minutes and were not mailed again.',
    });
  });

  it('shows why the envelope refused', async () => {
    mocks.resend.mockRejectedValue(new Error('Signing links can only be resent while the envelope is awaiting signature.'));
    expect(await submit()).toEqual({ ok: false, error: 'Signing links can only be resent while the envelope is awaiting signature.' });
  });
});
