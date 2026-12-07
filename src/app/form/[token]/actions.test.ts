import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * SECURITY: the public form takes a visitor's name and address with no
 * account. An address over EMAIL_ADDRESS_MAX is refused before anything is
 * read, written, mailed or logged, and the visitor is only ever shown text
 * written for them, never an internal error's.
 */

const mocks = vi.hoisted(() => ({
  findTemplate: vi.fn(),
  findRecipient: vi.fn(),
  instantiateTemplate: vi.fn(),
  sendEnvelope: vi.fn(),
  mintFreshTokenForRecipient: vi.fn(),
  checkRateLimit: vi.fn(),
  mayMailRecipient: vi.fn(),
  redirect: vi.fn(),
  logs: [] as unknown[],
}));

vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'user-agent': 'vitest' }) }));
vi.mock('next/navigation', () => ({ redirect: mocks.redirect }));
vi.mock('@/lib/prisma', () => ({
  prisma: { envelope: { findUnique: mocks.findTemplate }, recipient: { findFirst: mocks.findRecipient } },
}));
vi.mock('@/lib/templates/service', () => ({ instantiateTemplate: mocks.instantiateTemplate }));
vi.mock('@/lib/envelopes/lifecycle', () => ({
  sendEnvelope: mocks.sendEnvelope,
  mintFreshTokenForRecipient: mocks.mintFreshTokenForRecipient,
}));
vi.mock('@/lib/mail', () => ({ mayMailRecipient: mocks.mayMailRecipient }));
vi.mock('@/lib/auth/session', () => ({ captureClientContext: () => ({ ipAddress: '203.0.113.9', userAgent: 'vitest' }) }));
vi.mock('@/lib/ratelimit', () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock('@/lib/logger', () => {
  const record = (...args: unknown[]) => { mocks.logs.push(args); };
  return { childLogger: () => ({ info: record, warn: record, error: record, debug: record }) };
});

import { submitPublicFormAction } from './actions';
import { EnvelopeNotSealableError } from '@/lib/pdf/envelope-seal-check';
import { PdfWorkerError } from '@/lib/pdf-worker/runner';

function form(values: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}
const submit = (values: Record<string, string>) =>
  submitPublicFormAction({ ok: false }, form({ token: 'tok', name: 'Visitor', email: 'visitor@example.com', ...values }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.logs.length = 0;
  mocks.checkRateLimit.mockResolvedValue({ allowed: true, count: 1 });
  mocks.mayMailRecipient.mockReturnValue(true);
  mocks.findTemplate.mockResolvedValue({
    id: 'tpl1', orgId: 'org1', createdById: 'u1', type: 'TEMPLATE', publicFormEnabled: true, deletedAt: null,
    recipients: [{ id: 'role1', recipientRole: 'SIGNER' }],
  });
  mocks.instantiateTemplate.mockResolvedValue({ envelopeId: 'env1' });
  mocks.sendEnvelope.mockResolvedValue({});
  mocks.findRecipient.mockResolvedValue({ id: 'rcpt1' });
  mocks.mintFreshTokenForRecipient.mockResolvedValue({ token: 'signing-token' });
});

describe('submitPublicFormAction: the address', () => {
  it('refuses one over 320 characters, of any size, before anything is read, written, mailed or logged', async () => {
    for (const email of [`${'v'.repeat(309)}@example.com`, `${'v'.repeat(8 * 1024 * 1024)}@example.com`]) {
      expect(await submit({ email })).toEqual({ ok: false, error: 'An email address can be at most 320 characters.' });
    }
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.findTemplate).not.toHaveBeenCalled();
    expect(mocks.instantiateTemplate).not.toHaveBeenCalled();
    expect(mocks.logs).toEqual([]);
  });

  it('refuses an over-long name or token the same way', async () => {
    expect((await submit({ name: 'n'.repeat(1024 * 1024) })).ok).toBe(false);
    expect((await submit({ token: 't'.repeat(1024 * 1024) })).ok).toBe(false);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.findTemplate).not.toHaveBeenCalled();
  });

  it('takes one of 320 characters', async () => {
    const email = `${'v'.repeat(308)}@example.com`;
    await submit({ email });
    expect(mocks.instantiateTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ roleMappings: { role1: { name: 'Visitor', email } } }),
    );
    expect(mocks.redirect).toHaveBeenCalledWith('/sign/signing-token');
  });
});

describe('submitPublicFormAction: what the visitor is told when starting fails', () => {
  it('never the text of an internal error', async () => {
    mocks.instantiateTemplate.mockRejectedValue(new Error('Invalid `prisma.recipient.create()` invocation: index row size exceeds btree maximum for index "recipient_email_idx"'));
    const res = await submit({});
    expect(res.ok).toBe(false);
    expect(res.error).not.toMatch(/prisma|index|recipient_email_idx/i);
    expect(res.error).toBe("Signing couldn't be started. Try again in a moment, or contact the sender.");
    // The server log has it.
    expect(JSON.stringify(mocks.logs)).toContain('recipient_email_idx');
  });

  it('that the document cannot be used, or that the server is busy, in words written for them', async () => {
    mocks.instantiateTemplate.mockRejectedValue(new EnvelopeNotSealableError('"Contract.pdf" can\'t be sent: internal detail'));
    expect((await submit({})).error).toBe("This form's document can't be used right now. Contact the sender.");
    mocks.instantiateTemplate.mockRejectedValue(new EnvelopeNotSealableError('worker busy', { retryable: true }));
    expect((await submit({})).error).toBe('DocuRidge is busy. Try again in a moment.');
    mocks.instantiateTemplate.mockResolvedValue({ envelopeId: 'env1' });
    mocks.sendEnvelope.mockRejectedValue(new PdfWorkerError('busy'));
    expect((await submit({})).error).toBe('DocuRidge is busy. Try again in a moment.');
  });
});
