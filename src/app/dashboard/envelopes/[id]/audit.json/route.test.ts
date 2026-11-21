import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  allowed: true,
  recordEnvelopeEvent: vi.fn(),
  verifyEnvelopeChain: vi.fn(),
  findEvents: vi.fn(),
  /** What the chain's footprint query reports. */
  chain: { events: 3, bytes: 3000 },
}));

vi.mock('@/lib/auth/session', () => ({
  getSession: async () => ({ user: { id: 'u1' }, orgId: 'org1', role: 'VIEWER' }),
}));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    envelope: {
      findFirst: async () => ({
        id: 'env1', orgId: 'org1', createdById: 'owner', title: 'Contract', status: 'IN_PROGRESS',
        routingMode: 'PARALLEL', createdAt: new Date(), sentAt: null, completedAt: null, voidedAt: null, declinedAt: null,
      }),
    },
    auditEvent: { findMany: mocks.findEvents },
    $queryRaw: async () => [mocks.chain],
    recipient: { findMany: async () => [] },
  },
}));
vi.mock('@/lib/audit/envelope', () => ({
  recordEnvelopeEvent: mocks.recordEnvelopeEvent,
  verifyEnvelopeChain: mocks.verifyEnvelopeChain,
  ChainVerifyBusyError: class ChainVerifyBusyError extends Error {},
}));
vi.mock('@/lib/ratelimit', () => ({
  checkRateLimit: async () => ({ allowed: mocks.allowed, count: 11, limit: 10, retryAfterSeconds: 42 }),
}));

import { GET } from './route';
import { ChainVerifyBusyError } from '@/lib/audit/envelope';
import { getChainSealMax } from '@/lib/audit/chain-budget';
import { EnvelopeChainFullError } from '@/lib/audit/chain-budget';

const get = () =>
  GET(new Request('https://docs.example.edu/dashboard/envelopes/env1/audit.json') as never, {
    params: Promise.resolve({ id: 'env1' }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.allowed = true;
  mocks.chain = { events: 3, bytes: 3000 };
  mocks.findEvents.mockResolvedValue([]);
  mocks.verifyEnvelopeChain.mockResolvedValue({ ok: true });
});

describe('GET audit.json', () => {
  it('serves the trail and records envelope.verified', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(mocks.recordEnvelopeEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'envelope.verified' }));
  });

  it('answers 429 without appending to the chain once the rate limit is spent', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    mocks.recordEnvelopeEvent.mockClear();
    mocks.allowed = false;
    const limited = await get();
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('42');
    expect(mocks.recordEnvelopeEvent).not.toHaveBeenCalled();
  });

  it('answers 409, serving nothing, when the chain cannot record the export', async () => {
    mocks.recordEnvelopeEvent.mockRejectedValueOnce(new EnvelopeChainFullError('env1', 'This download cannot be recorded and is not served.'));
    const res = await get();
    expect(res.status).toBe(409);
    expect(await res.text()).toBe('This download cannot be recorded and is not served.');
  });

  it('still fails on any other error', async () => {
    mocks.recordEnvelopeEvent.mockRejectedValueOnce(new Error('database is down'));
    await expect(get()).rejects.toThrow('database is down');
  });

  it('SECURITY: does not read a chain over the seal ceiling into the process: 409, nothing loaded, verified or recorded', async () => {
    for (const chain of [{ events: getChainSealMax().events + 1, bytes: 1000 }, { events: 10, bytes: getChainSealMax().bytes + 1 }]) {
      mocks.chain = chain;
      const res = await get();
      expect(res.status).toBe(409);
      expect(await res.text()).toMatch(/too large to export here/);
    }
    expect(mocks.findEvents).not.toHaveBeenCalled();
    expect(mocks.verifyEnvelopeChain).not.toHaveBeenCalled();
    expect(mocks.recordEnvelopeEvent).not.toHaveBeenCalled();
  });

  it('exports a chain at the ceiling, verifying the rows it read rather than reading them again', async () => {
    // As many events as the ceiling allows (the measure adds a fixed part per event to these bytes).
    mocks.chain = { events: getChainSealMax().events, bytes: 1000 };
    const rows = [{ seq: 1, type: 'envelope.created', createdAt: new Date(), eventHash: 'h1' }];
    mocks.findEvents.mockResolvedValue(rows);
    const res = await get();
    expect(res.status).toBe(200);
    expect(mocks.findEvents).toHaveBeenCalledTimes(1);
    expect(mocks.verifyEnvelopeChain).toHaveBeenCalledWith('env1', rows);
  });

  it('answers 503 with Retry-After, recording nothing, when too many verifications are waiting', async () => {
    mocks.verifyEnvelopeChain.mockRejectedValueOnce(new ChainVerifyBusyError());
    const res = await get();
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('30');
    expect(mocks.recordEnvelopeEvent).not.toHaveBeenCalled();
  });
});
