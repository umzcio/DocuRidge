import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/** The completion certificate download: recorded before it is served, and not served when it cannot be recorded. */

const state = vi.hoisted(() => ({
  audit: [] as unknown[],
  auditError: null as Error | null,
}));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    envelope: {
      findFirst: async () => ({
        id: 'e1', orgId: 'org1', createdById: 'u1', title: 'Lease 2026', status: 'COMPLETED', completedAt: new Date(),
        recipients: [], createdBy: { name: 'Sender', email: 'sender@example.com' },
      }),
    },
    sealedDocument: { findUnique: async () => null },
    auditEvent: { findFirst: async () => ({ eventHash: 'a'.repeat(64) }) },
  },
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: async () => ({ user: { id: 'u1' }, orgId: 'org1', role: 'ADMIN' }),
}));
vi.mock('@/lib/request-origin', () => ({ redirectTo: () => new Response(null, { status: 307 }) }));
vi.mock('@/lib/completion-certificate', () => ({ buildCompletionCertificate: async () => new Uint8Array([37, 80, 68, 70]) }));
vi.mock('@/lib/audit/envelope', () => ({
  recordEnvelopeEvent: async (e: unknown) => {
    if (state.auditError) throw state.auditError;
    state.audit.push(e);
  },
}));
vi.mock('@/lib/logger', () => ({ childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

const { GET } = await import('./route');
const { EnvelopeChainFullError } = await import('@/lib/audit/chain-budget');

const get = () =>
  GET(new NextRequest('http://localhost/dashboard/envelopes/e1/certificate'), { params: Promise.resolve({ id: 'e1' }) });

beforeEach(() => {
  state.audit.length = 0;
  state.auditError = null;
});

describe('GET /dashboard/envelopes/[id]/certificate', () => {
  it('serves the certificate and records the download as its own artifact', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(state.audit).toEqual([
      expect.objectContaining({ envelopeId: 'e1', type: 'envelope.downloaded', actorUserId: 'u1', data: { artifact: 'completion_certificate' } }),
    ]);
  });

  it('answers 409 with the chain\'s own text, serving nothing, when the chain cannot record the download', async () => {
    state.auditError = new EnvelopeChainFullError('e1', 'This download cannot be recorded and is not served.');
    const res = await get();
    expect(res.status).toBe(409);
    expect(await res.text()).toBe('This download cannot be recorded and is not served.');
  });

  it('still fails on any other error from the chain', async () => {
    state.auditError = new Error('audit chain unavailable');
    await expect(get()).rejects.toThrow('audit chain unavailable');
  });
});
