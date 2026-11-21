import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The audit JSON export: what it costs is decided before anything of the
 * chain is read (measured, then a place in the verification gate), it holds
 * a page of the chain at a time, and its bytes are what they always were.
 */
const mocks = vi.hoisted(() => ({
  allowed: true,
  recordEnvelopeEvent: vi.fn(),
  /** Everything the route did, in order. */
  log: [] as string[],
  events: [] as Array<Record<string, unknown>>,
  /** What the chain's footprint query reports. */
  chain: { events: 3, bytes: 3000 },
  verification: { ok: true } as Record<string, unknown>,
  /** Set to hold the verification open until released. */
  hold: null as null | Promise<void>,
  session: { user: { id: 'u1' }, orgId: 'org1', role: 'VIEWER' },
}));

vi.mock('@/lib/auth/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    envelope: {
      findFirst: async () => ({
        id: 'env1', orgId: mocks.session.orgId, createdById: 'owner', title: 'Contract', status: 'IN_PROGRESS',
        routingMode: 'PARALLEL', createdAt: new Date('2026-01-05T09:00:00.000Z'), sentAt: null, completedAt: null, voidedAt: null, declinedAt: null,
      }),
    },
    $queryRaw: async () => {
      mocks.log.push('measure');
      return [mocks.chain];
    },
    recipient: {
      findMany: async () => {
        mocks.log.push('recipients');
        return [{ id: 'r1', name: 'Alice', email: 'alice@example.com', signingOrder: 1, signingStatus: 'NOT_SIGNED', signedAt: null, declinedAt: null, ipAddress: null, userAgent: null }];
      },
    },
  },
}));
vi.mock('@/lib/audit/envelope', () => ({
  recordEnvelopeEvent: mocks.recordEnvelopeEvent,
  ChainVerifyAbortedError: class ChainVerifyAbortedError extends Error {},
  verifyEnvelopeChainPaged: async (_id: string, options: { signal?: AbortSignal }) => {
    mocks.log.push('verify');
    if (mocks.hold) await mocks.hold;
    if (options.signal?.aborted) throw new (await import('@/lib/audit/envelope')).ChainVerifyAbortedError();
    const last = mocks.events.at(-1);
    return { verification: mocks.verification, length: mocks.events.length, head: last ? { seq: last.seq, eventHash: last.eventHash } : null };
  },
  auditEventPages: async function* (_id: string, throughSeq: number) {
    for (let at = 0; at < throughSeq; at += 2) {
      mocks.log.push('page');
      yield mocks.events.slice(at, Math.min(at + 2, throughSeq));
    }
  },
}));
vi.mock('@/lib/ratelimit', () => ({
  checkRateLimit: async () => ({ allowed: mocks.allowed, count: 11, limit: 10, retryAfterSeconds: 42 }),
}));
vi.mock('@/lib/env', () => ({ getEnv: () => ({}) }));

import { GET } from './route';
import { EnvelopeChainFullError, getChainSealMax } from '@/lib/audit/chain-budget';
import { CHAIN_VERIFY_WAIT_MS, chainVerificationsInFlight } from '@/lib/audit/verify-gate';

const get = (signal?: AbortSignal) =>
  GET(new Request('https://docs.example.edu/dashboard/envelopes/env1/audit.json', { signal }) as never, {
    params: Promise.resolve({ id: 'env1' }),
  });
function chainOf(length: number) {
  mocks.events = Array.from({ length }, (_, i) => ({
    seq: i + 1, type: 'envelope.field_added', createdAt: new Date(1_700_000_000_000 + i * 1000),
    actorUserId: 'u1', actorRecipientId: null, actorEmail: null, actorName: 'Ünï "quoted"\nname',
    ipAddress: '203.0.113.9', userAgent: 'vitest', data: i % 2 ? { fieldId: `f${i}`, list: [1, 2] } : null,
    prevHash: `p${i}`, eventHash: `h${i + 1}`, signature: 'sig', signedByKeyId: 'k1',
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.allowed = true;
  mocks.chain = { events: 3, bytes: 3000 };
  mocks.verification = { ok: true };
  mocks.hold = null;
  mocks.log.length = 0;
  mocks.session = { user: { id: 'u1' }, orgId: 'org1', role: 'VIEWER' };
  chainOf(3);
});
afterEach(() => {
  vi.useRealTimers();
  expect(chainVerificationsInFlight()).toEqual({ active: 0, waiting: 0 });
});

describe('GET audit.json', () => {
  it('serves the trail and records envelope.verified', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="Contract.audit.json"');
    const body = JSON.parse(await res.text());
    expect(body.chain).toMatchObject({ length: 3, head: 'h3', verification: { ok: true } });
    expect(body.chain.events.map((e: { seq: number }) => e.seq)).toEqual([1, 2, 3]);
    expect(mocks.recordEnvelopeEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'envelope.verified', data: { verification: { ok: true } } }));
  });

  it.each([0, 1, 5])('writes %i events byte for byte as the export always was', async (length) => {
    chainOf(length);
    mocks.verification = { ok: false, brokenAtSeq: 2, reason: 'eventHash mismatch' };
    const text = await (await get()).text();
    const expected = JSON.stringify({
      version: 1,
      envelope: {
        id: 'env1', title: 'Contract', orgId: 'org1', status: 'IN_PROGRESS', routingMode: 'PARALLEL',
        createdAt: '2026-01-05T09:00:00.000Z', sentAt: null, completedAt: null, voidedAt: null, declinedAt: null,
      },
      recipients: [{ id: 'r1', name: 'Alice', email: 'alice@example.com', signingOrder: 1, signingStatus: 'NOT_SIGNED', signedAt: null, declinedAt: null, ipAddress: null, userAgent: null }],
      chain: {
        length,
        head: length ? `h${length}` : null,
        verification: mocks.verification,
        events: mocks.events.map((e) => ({
          seq: e.seq, type: e.type, createdAt: (e.createdAt as Date).toISOString(),
          actor: { userId: e.actorUserId, recipientId: e.actorRecipientId, email: e.actorEmail, name: e.actorName },
          ipAddress: e.ipAddress, userAgent: e.userAgent, data: e.data, prevHash: e.prevHash, eventHash: e.eventHash,
          signature: e.signature, signedByKeyId: e.signedByKeyId,
        })),
      },
    }, null, 2);
    expect(text).toBe(expected);
  });

  it('SECURITY: measures, then takes its place, then verifies, and reads the events only as it writes them', async () => {
    chainOf(5);
    const res = await get();
    // No event is read before the verdict; then the stream reads ahead a page at most.
    expect(mocks.log.slice(0, 3)).toEqual(['measure', 'verify', 'recipients']);
    expect(mocks.log.filter((step) => step === 'page').length).toBeLessThanOrEqual(1);
    await res.text();
    expect(mocks.log).toEqual(['measure', 'verify', 'recipients', 'page', 'page', 'page']);
  });

  it('answers 429 without appending to the chain once the rate limit is spent', async () => {
    mocks.allowed = false;
    const limited = await get();
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('42');
    expect(mocks.log).toEqual([]);
    expect(mocks.recordEnvelopeEvent).not.toHaveBeenCalled();
  });

  it('answers 409, serving nothing, when the chain cannot record the export', async () => {
    mocks.recordEnvelopeEvent.mockRejectedValueOnce(new EnvelopeChainFullError('env1', 'This download cannot be recorded and is not served.'));
    const res = await get();
    expect(res.status).toBe(409);
    expect(await res.text()).toBe('This download cannot be recorded and is not served.');
    expect(mocks.log).not.toContain('page');
  });

  it('still fails on any other error', async () => {
    mocks.recordEnvelopeEvent.mockRejectedValueOnce(new Error('database is down'));
    await expect(get()).rejects.toThrow('database is down');
  });

  it('SECURITY: does not read a chain over the seal ceiling into the process: 409, nothing verified, read or recorded', async () => {
    for (const chain of [{ events: getChainSealMax().events + 1, bytes: 1000 }, { events: 10, bytes: getChainSealMax().bytes + 1 }]) {
      mocks.chain = chain;
      const res = await get();
      expect(res.status).toBe(409);
      expect(await res.text()).toMatch(/too large to export here/);
    }
    expect(mocks.log).toEqual(['measure', 'measure']);
    expect(mocks.recordEnvelopeEvent).not.toHaveBeenCalled();
  });

  describe('while another export of the same organisation is being verified', () => {
    let release!: () => void;
    let first: Promise<Response>;
    beforeEach(async () => {
      mocks.hold = new Promise<void>((resolve) => { release = resolve; });
      first = get();
      while (!mocks.log.includes('verify')) await new Promise((resolve) => setTimeout(resolve, 1));
      mocks.log.length = 0;
    });
    const finishFirst = async () => {
      release();
      await (await first).text();
    };

    it('SECURITY: a request with no place has read nothing when it is answered 503', async () => {
      // One of this user's may wait; the next is turned away at once.
      const waiting = get();
      await new Promise((resolve) => setTimeout(resolve, 5));
      const refused = await get();
      expect(refused.status).toBe(503);
      expect(refused.headers.get('retry-after')).toBe('30');
      // Both measured the chain (one aggregate query); neither verified, read or recorded anything.
      expect(mocks.log).toEqual(['measure', 'measure']);
      expect(mocks.recordEnvelopeEvent).not.toHaveBeenCalled();
      await finishFirst();
      await (await waiting).text();
    });

    it('SECURITY: a waiting request gives up at its deadline, having read nothing', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const waiting = get();
      await vi.advanceTimersByTimeAsync(CHAIN_VERIFY_WAIT_MS + 5);
      const res = await waiting;
      expect(res.status).toBe(503);
      expect(mocks.log).toEqual(['measure']);
      vi.useRealTimers();
      await finishFirst();
    });

    it('SECURITY: a waiting request whose client goes away leaves the line', async () => {
      const gone = new AbortController();
      const waiting = get(gone.signal);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(chainVerificationsInFlight()).toEqual({ active: 1, waiting: 1 });
      gone.abort();
      expect((await waiting).status).toBe(499);
      expect(chainVerificationsInFlight()).toEqual({ active: 1, waiting: 0 });
      expect(mocks.log).toEqual(['measure']);
      await finishFirst();
    });

    it('SECURITY: another organisation\'s export does not wait for it', async () => {
      mocks.session = { user: { id: 'u9' }, orgId: 'org2', role: 'ADMIN' };
      mocks.hold = null;
      const res = await get();
      expect(res.status).toBe(200);
      await res.text();
      await finishFirst();
    });
  });
});
