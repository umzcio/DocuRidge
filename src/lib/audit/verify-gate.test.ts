import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Verifying a chain costs a hash and a signature check per event: seconds
 * for a chain at the seal ceiling. So verifications run one at a time, a
 * few more may wait, and the rest are turned away to retry.
 */
const mocks = vi.hoisted(() => ({
  reads: 0,
  running: 0,
  mostRunning: 0,
  /** Resolvers of the reads in flight: a verification that loads its own rows stays in flight until released. */
  release: [] as Array<() => void>,
  stored: [] as Array<Record<string, unknown>>,
}));

vi.mock('../prisma', () => ({
  prisma: {
    envelope: { findUnique: async () => ({ orgId: 'org1' }) },
    auditEvent: {
      findMany: async () => {
        mocks.reads += 1;
        mocks.running += 1;
        mocks.mostRunning = Math.max(mocks.mostRunning, mocks.running);
        await new Promise<void>((resolve) => mocks.release.push(resolve));
        mocks.running -= 1;
        return mocks.stored;
      },
    },
  },
}));
// No key registered: the chain's hashes are verified, which is all this needs.
vi.mock('../crypto/org-key', () => ({ getOrgKeyForVerify: async () => null, getOrCreateOrgKey: vi.fn(), signHexWithKey: vi.fn() }));

import { CHAIN_VERIFY_CONCURRENCY, CHAIN_VERIFY_MAX_WAITING, ChainVerifyBusyError, verifyEnvelopeChain } from './envelope';
import { GENESIS_PREV_HASH, hashAuditEventBody } from './canonical';

type Stored = Parameters<typeof verifyEnvelopeChain>[1] extends readonly (infer R)[] | undefined ? R : never;

async function chain(length: number): Promise<Stored[]> {
  const rows: Stored[] = [];
  let prev = GENESIS_PREV_HASH;
  for (let seq = 1; seq <= length; seq++) {
    const body = {
      envelopeId: 'env1', seq, type: 'envelope.field_added', actorUserId: 'u1', actorRecipientId: null,
      actorEmail: null, actorName: null, ipAddress: null, userAgent: null, data: { fieldId: `f${seq}` }, prevHash: prev,
    };
    const eventHash = await hashAuditEventBody(body);
    rows.push({ ...body, id: `e${seq}`, eventHash, signature: '', signedByKeyId: '', createdAt: new Date() } as Stored);
    prev = eventHash;
  }
  return rows;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

beforeEach(() => {
  mocks.reads = 0;
  mocks.running = 0;
  mocks.mostRunning = 0;
  mocks.release.length = 0;
  mocks.stored = [];
});

describe('verifyEnvelopeChain', () => {
  it('verifies the rows it is given without reading them again, across many turns of the event loop', async () => {
    const rows = await chain(450);
    let turns = 0;
    let counting = true;
    const turn = () => {
      turns += 1;
      if (counting) setImmediate(turn);
    };
    setImmediate(turn);
    await expect(verifyEnvelopeChain('env1', rows)).resolves.toEqual({ ok: true });
    counting = false;
    expect(mocks.reads).toBe(0);
    // It gave way every hundred events rather than holding the loop throughout.
    expect(turns).toBeGreaterThanOrEqual(3);
  });

  it('still finds a changed event in rows it is given', async () => {
    const rows = await chain(20);
    rows[11] = { ...rows[11]!, data: { fieldId: 'forged' } };
    await expect(verifyEnvelopeChain('env1', rows)).resolves.toMatchObject({ ok: false, brokenAtSeq: 12, reason: expect.stringMatching(/eventHash mismatch/) });
  });

  it('SECURITY: runs one at a time, lets a few wait, and turns the rest away', async () => {
    const asked = CHAIN_VERIFY_CONCURRENCY + CHAIN_VERIFY_MAX_WAITING;
    const admitted = Array.from({ length: asked }, () => verifyEnvelopeChain('env1'));
    await settle();
    // One is reading; the others wait their turn, holding nothing.
    expect(mocks.running).toBe(CHAIN_VERIFY_CONCURRENCY);

    await expect(verifyEnvelopeChain('env1')).rejects.toBeInstanceOf(ChainVerifyBusyError);
    await expect(verifyEnvelopeChain('env1')).rejects.toThrow(/Try again shortly/);

    for (let done = 0; done < asked; done++) {
      while (mocks.release.length === 0) await settle();
      mocks.release.shift()!();
    }
    await expect(Promise.all(admitted)).resolves.toHaveLength(asked);
    expect(mocks.mostRunning).toBe(CHAIN_VERIFY_CONCURRENCY);
    expect(mocks.reads).toBe(asked);

    // The places are given back: the next one runs at once.
    const next = verifyEnvelopeChain('env1');
    await settle();
    expect(mocks.running).toBe(1);
    mocks.release.shift()!();
    await expect(next).resolves.toEqual({ ok: true });
  });

  it('gives its place back when a verification fails', async () => {
    const failing = verifyEnvelopeChain('env1', [{ prevHash: 'x' } as Stored]);
    await expect(failing).resolves.toMatchObject({ ok: false });
    await expect(verifyEnvelopeChain('env1', [])).resolves.toEqual({ ok: true });
  });
});
