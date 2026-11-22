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
vi.mock('@/lib/prisma', () => ({ prisma: {} }));
// The real messages (describeResend) and the real chain errors; only the run itself is stubbed.
vi.mock('@/lib/envelopes/resend-links', async (original) => ({
  ...(await original<typeof import('@/lib/envelopes/resend-links')>()),
  resendSigningLinks: mocks.resend,
}));
vi.mock('@/lib/ratelimit', () => ({
  checkRateLimit: async (key: string, action: string) => {
    mocks.rateLimitKeys.push(`${action} ${key}`);
    return mocks.rateLimit;
  },
}));

import { EnvelopeChainFullError, EnvelopeEventBudgetError } from '@/lib/audit/chain-budget';
import { resendLinksAction } from './resend-links-actions';

function submit(envelopeId = 'env_1') {
  const data = new FormData();
  data.set('envelopeId', envelopeId);
  return resendLinksAction({ ok: false }, data);
}

const none = { sent: [], failed: [], sentUnrecorded: [], recentlyMailed: [], changed: [], notRecordable: [], inProgress: [], notReached: [] };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.session = { user: { id: 'u_owner' }, orgId: 'org_1', role: 'SENDER' };
  mocks.rateLimit = { allowed: true, retryAfterSeconds: 42 };
  mocks.rateLimitKeys = [];
  mocks.resend.mockResolvedValue({ ...none, sent: ['A', 'B'] });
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

  it('reports a partly failed run as done, naming who has no new link', async () => {
    mocks.resend.mockResolvedValue({ ...none, sent: ['A'], failed: ['B'], notRecordable: ['Dana'] });
    const result = await submit();
    expect(result.ok).toBe(true);
    expect(result.messageText).toContain('The email to B was not delivered.');
    expect(result.messageText).toContain('Dana: not mailed');
  });

  it('is an error when no one was mailed, and does not claim anyone "already received" a link', async () => {
    mocks.resend.mockResolvedValue({ ...none, failed: ['A', 'B'] });
    const result = await submit();
    expect(result.ok).toBe(false);
    expect(result.error).toContain('The email to A, B was not delivered. No new link reached them');
    expect(result.error).not.toMatch(/already received/);
  });

  it('says a delivered mail was delivered even when it could not be recorded', async () => {
    mocks.resend.mockResolvedValue({ ...none, sentUnrecorded: ['A'] });
    const result = await submit();
    expect(result.error ?? result.messageText).toContain('A new signing link was also delivered to A');
    expect(result.error ?? result.messageText).not.toMatch(/not delivered/);
  });

  it("tells the sender what still works when the day's resends are used up", async () => {
    const message = 'The signing links of this document have been sent again 3 times in the last 24 hours. Try again tomorrow.';
    mocks.resend.mockRejectedValue(new EnvelopeEventBudgetError('env_1', 'email.sent', message));
    expect(await submit()).toEqual({
      ok: false,
      error: `${message} Send reminder still mails one signer per click: the first whose email failed, otherwise the first who has not signed.`,
    });
  });

  it("shows the audit chain's own message when no signer can be recorded", async () => {
    mocks.resend.mockRejectedValue(new EnvelopeChainFullError('env_1', "This document's audit trail is full."));
    expect(await submit()).toEqual({ ok: false, error: "This document's audit trail is full." });
  });

  it('shows why the envelope refused', async () => {
    mocks.resend.mockRejectedValue(new Error('Signing links can only be resent while the envelope is awaiting signature.'));
    expect(await submit()).toEqual({ ok: false, error: 'Signing links can only be resent while the envelope is awaiting signature.' });
  });
});
