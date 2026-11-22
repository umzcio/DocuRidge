import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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
  status: 'IN_PROGRESS',
  /** What the chain would refuse this export's `envelope.verified` with, decided before anything is verified. */
  refusal: null as string | null,
  /** Whether the envelope has its sealed copy. */
  sealed: false,
  /** Each verification slice: the `seq` it started after and the one it ran through, and whether it held a place in the gate. */
  slices: [] as Array<{ after: number; through: number; inPlace: boolean }>,
}));

vi.mock('@/lib/auth/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    envelope: {
      findFirst: async () => ({
        id: 'env1', orgId: mocks.session.orgId, createdById: 'owner', title: 'Contract', status: mocks.status,
        routingMode: 'PARALLEL', createdAt: new Date('2026-01-05T09:00:00.000Z'), sentAt: null, completedAt: null, voidedAt: null, declinedAt: null,
      }),
      findUnique: async () => ({ status: mocks.status }),
    },
    sealedDocument: { findUnique: async () => (mocks.sealed ? { id: 'sealed1' } : null) },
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
  verifyEnvelopeChainSlice: async (
    _id: string,
    options: { signal?: AbortSignal; maxEvents?: number; resume?: { head: { seq: number; eventHash: string }; afterSeq: number } },
  ) => {
    mocks.log.push('verify');
    if (mocks.hold) await mocks.hold;
    if (options.signal?.aborted) throw new (await import('@/lib/audit/envelope')).ChainVerifyAbortedError();
    const last = mocks.events.at(-1);
    const head = options.resume?.head ?? (last ? { seq: last.seq as number, eventHash: last.eventHash as string } : null);
    const after = options.resume?.afterSeq ?? 0;
    const through = Math.min(head?.seq ?? 0, after + (options.maxEvents ?? Infinity));
    const { chainVerificationsInFlight } = await import('@/lib/audit/verify-gate');
    mocks.slices.push({ after, through, inPlace: chainVerificationsInFlight().active === 1 });
    if (head && through < head.seq) {
      return { done: false, resume: { length: mocks.events.length, head, afterSeq: through, prevHash: 'x', verified: through } };
    }
    return { done: true, chain: { verification: mocks.verification, length: mocks.events.length, head } };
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
vi.mock('@/lib/audit/chain-budget', async (actual) => ({
  ...(await actual<typeof import('@/lib/audit/chain-budget')>()),
  envelopeEventRefusal: async (args: { type: string }) => {
    mocks.log.push(`would record ${args.type}`);
    return mocks.refusal;
  },
}));

import { GET } from './route';
import { CHAIN_SEND_MAX, EnvelopeChainFullError, getChainSealMax } from '@/lib/audit/chain-budget';
import { CHAIN_VERIFY_WAIT_MS, chainVerificationsInFlight, forgetChainVerificationUse } from '@/lib/audit/verify-gate';
import { GENESIS_PREV_HASH, hashAuditEventBody } from '@/lib/audit/canonical';

const get = (signal?: AbortSignal) =>
  GET(new Request('https://docs.example.edu/dashboard/envelopes/env1/audit.json', { signal }) as never, {
    params: Promise.resolve({ id: 'env1' }),
  });
/** A chain of `length` events, each hashed after the one before, as stored. */
async function chainOf(length: number) {
  mocks.events = [];
  let prevHash = GENESIS_PREV_HASH;
  for (let i = 0; i < length; i++) {
    const body = {
      envelopeId: 'env1', seq: i + 1, type: 'envelope.field_added', actorUserId: 'u1', actorRecipientId: null,
      actorEmail: null, actorName: 'Ünï "quoted"\nname', ipAddress: '203.0.113.9', userAgent: 'vitest',
      data: i % 2 ? { fieldId: `f${i}`, list: [1, 2] } : null, prevHash,
    };
    const eventHash = await hashAuditEventBody(body);
    mocks.events.push({ ...body, eventHash, signature: 'sig', signedByKeyId: 'k1', createdAt: new Date(1_700_000_000_000 + i * 1000) });
    prevHash = eventHash;
  }
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.allowed = true;
  mocks.chain = { events: 3, bytes: 3000 };
  mocks.verification = { ok: true };
  mocks.hold = null;
  mocks.status = 'IN_PROGRESS';
  mocks.refusal = null;
  mocks.sealed = false;
  mocks.slices.length = 0;
  mocks.log.length = 0;
  mocks.session = { user: { id: 'u1' }, orgId: 'org1', role: 'VIEWER' };
  forgetChainVerificationUse();
  await chainOf(3);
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
    expect(body.chain).toMatchObject({ length: 3, head: mocks.events[2]!.eventHash, verification: { ok: true } });
    expect(body.chain.events.map((e: { seq: number }) => e.seq)).toEqual([1, 2, 3]);
    expect(mocks.recordEnvelopeEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'envelope.verified', data: { verification: { ok: true } } }));
  });

  it.each([0, 1, 5])('writes %i events byte for byte as the export always was', async (length) => {
    await chainOf(length);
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
        head: length ? mocks.events[length - 1]!.eventHash : null,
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
    await chainOf(5);
    const res = await get();
    // No event is read before the verdict; then the stream reads ahead a page at most.
    expect(mocks.log.slice(0, 4)).toEqual(['measure', 'would record envelope.verified', 'verify', 'recipients']);
    expect(mocks.log.filter((step) => step === 'page').length).toBeLessThanOrEqual(1);
    await res.text();
    expect(mocks.log).toEqual(['measure', 'would record envelope.verified', 'verify', 'recipients', 'page', 'page', 'page']);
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

  it('SECURITY: refuses an export the chain would not record before verifying or reading any of the chain', async () => {
    mocks.refusal = "This document's audit trail is full, so this download cannot be recorded and is not served.";
    const res = await get();
    expect(res.status).toBe(409);
    expect(await res.text()).toBe(mocks.refusal);
    // Measured and decided; no place taken in the gate, nothing verified, read or recorded.
    expect(mocks.log).toEqual(['measure', 'would record envelope.verified']);
    expect(chainVerificationsInFlight()).toEqual({ active: 0, waiting: 0 });
    expect(mocks.recordEnvelopeEvent).not.toHaveBeenCalled();
  });

  it('still fails on any other error', async () => {
    mocks.recordEnvelopeEvent.mockRejectedValueOnce(new Error('database is down'));
    await expect(get()).rejects.toThrow('database is down');
  });

  it.each(['IN_PROGRESS', 'COMPLETED'])(
    'SECURITY: does not read the chain of a %s envelope over the seal ceiling, which its bounds keep under it: 409, nothing verified, read or recorded',
    async (status) => {
      mocks.status = status;
      for (const chain of [{ events: getChainSealMax().events + 1, bytes: 1000 }, { events: 10, bytes: getChainSealMax().bytes + 1 }]) {
        mocks.chain = chain;
        const res = await get();
        expect(res.status).toBe(409);
        expect(await res.text()).toMatch(/too large to export while the document is out for signature or awaiting its seal/);
      }
      expect(mocks.log).toEqual(['measure', 'measure']);
      expect(mocks.recordEnvelopeEvent).not.toHaveBeenCalled();
    },
  );

  describe('SECURITY: a settled envelope\'s chain, which may grow past the seal ceiling, is exported whatever its length', () => {
    const ceiling = getChainSealMax().events;
    // Two ceilings' worth and one more event: what years of a sealed document's
    // use can add to a chain that was already at the ceiling when it was sealed.
    const LONG = 2 * ceiling + 1;
    let long: Array<Record<string, unknown>> = [];
    beforeAll(async () => {
      await chainOf(LONG);
      long = mocks.events;
    }, 60_000);

    it.each([
      ['sealed', 'COMPLETED', true],
      ['voided', 'VOIDED', false],
      ['declined', 'DECLINED', false],
      ['expired', 'EXPIRED', false],
    ] as const)('serves a %s envelope\'s, verified in slices of the ceiling, each in a place of its own', async (_what, status, sealed) => {
      mocks.status = status;
      mocks.sealed = sealed;
      mocks.events = long;
      mocks.chain = { events: LONG, bytes: getChainSealMax().bytes * 2 };
      const res = await get();
      expect(res.status).toBe(200);
      expect(mocks.slices).toEqual([
        { after: 0, through: ceiling, inPlace: true },
        { after: ceiling, through: 2 * ceiling, inPlace: true },
        { after: 2 * ceiling, through: LONG, inPlace: true },
      ]);
      const body = JSON.parse(await res.text());
      expect(body.chain).toMatchObject({ length: LONG, head: long.at(-1)!.eventHash, verification: { ok: true } });
      expect(body.chain.events).toHaveLength(LONG);
      expect(mocks.recordEnvelopeEvent).toHaveBeenCalledTimes(1);
    }, 60_000);

    it('gives its place back between slices: another organisation\'s export waiting for it runs in between', async () => {
      mocks.status = 'COMPLETED';
      mocks.sealed = true;
      mocks.events = long;
      mocks.chain = { events: LONG, bytes: 1000 };
      // Hold the first slice, then queue another organisation's long export behind it.
      let release!: () => void;
      mocks.hold = new Promise<void>((resolve) => { release = resolve; });
      const first = get();
      while (mocks.slices.length === 0 && !mocks.log.includes('verify')) await new Promise((resolve) => setTimeout(resolve, 1));
      mocks.session = { user: { id: 'u9' }, orgId: 'org2', role: 'ADMIN' };
      const other = get();
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(chainVerificationsInFlight()).toEqual({ active: 1, waiting: 1 });
      mocks.hold = null;
      release();
      const [a, b] = await Promise.all([first, other]);
      expect([a.status, b.status]).toEqual([200, 200]);
      // Its first slice ran before this one's second: the place went back to the line between
      // slices, and from there the two exports take turns, a slice each.
      expect(mocks.slices.map((s) => s.after)).toEqual([0, 0, ceiling, ceiling, 2 * ceiling, 2 * ceiling]);
      await Promise.all([a.text(), b.text()]);
    }, 60_000);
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
      expect(mocks.log).toEqual(['measure', 'would record envelope.verified', 'measure', 'would record envelope.verified']);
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
      expect(mocks.log).toEqual(['measure', 'would record envelope.verified']);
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
      expect(mocks.log).toEqual(['measure', 'would record envelope.verified']);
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

  it('SECURITY: does not export a DRAFT over the send ceiling, which is the cheap way to a long chain', async () => {
    mocks.status = 'DRAFT';
    mocks.chain = { events: CHAIN_SEND_MAX.events + 1, bytes: 1000 };
    const res = await get();
    expect(res.status).toBe(409);
    expect(await res.text()).toMatch(/Clone it/);
    expect(mocks.log).toEqual(['measure']);
    // A draft under it, and a sent envelope of the same length, are exported.
    mocks.chain = { events: CHAIN_SEND_MAX.events, bytes: 1000 };
    expect((await get()).status).toBe(200);
    mocks.status = 'IN_PROGRESS';
    mocks.chain = { events: CHAIN_SEND_MAX.events + 1, bytes: 1000 };
    expect((await get()).status).toBe(200);
  });

  describe('SECURITY: rows that change between the verification and the export never ship as verified', () => {
    const read = async (res: Response) => {
      try {
        return { text: await res.text(), failed: false };
      } catch {
        return { text: '', failed: true };
      }
    };

    /** Replace the event at `index` by a changed one that hashes correctly on its own. */
    const replace = async (index: number, change: Record<string, unknown>) => {
      const { eventHash: _hash, signature, signedByKeyId, createdAt, ...body } = { ...mocks.events[index]!, ...change };
      mocks.events[index] = { ...body, eventHash: await hashAuditEventBody(body as never), signature, signedByKeyId, createdAt };
    };

    it.each([
      ['an event\'s content is changed', async () => { mocks.events[3] = { ...mocks.events[3]!, userAgent: 'forged' }; }],
      ['an event is removed', async () => { mocks.events.splice(3, 1); }],
      ['an event is replaced by one that hashes correctly on its own', () => replace(3, { actorName: 'someone else' })],
      ['the last event is replaced, so the chain ends at another head', () => replace(5, { data: { fieldId: 'other' } })],
    ])('cuts the download short when %s', async (_what, tamper) => {
      await chainOf(6);
      // The verdict (ok) and the head in the answer are those of the rows as they are now...
      const res = await get();
      expect(res.status).toBe(200);
      // ...and the rows change before they are written (the stream has read its first page of two events at most).
      await tamper();
      const out = await read(res);
      expect(out.failed).toBe(true);
    });

    it('writes a chain that did not change, whole', async () => {
      await chainOf(6);
      const out = await read(await get());
      expect(out.failed).toBe(false);
      expect(JSON.parse(out.text).chain.events).toHaveLength(6);
    });

    it('exports a chain whose verdict is not ok as it is, without the check', async () => {
      await chainOf(6);
      mocks.events[3] = { ...mocks.events[3]!, userAgent: 'forged' };
      mocks.verification = { ok: false, brokenAtSeq: 4, reason: 'eventHash mismatch' };
      const out = await read(await get());
      expect(out.failed).toBe(false);
      expect(JSON.parse(out.text).chain).toMatchObject({ verification: { ok: false, brokenAtSeq: 4 } });
    });
  });
});
