import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as ed from '@noble/ed25519';

/**
 * A chain is verified, and exported, a page at a time: what is held in
 * memory is one page of events (and, for the export, their JSON), whatever
 * the chain's length. The output is byte for byte what serializing the whole
 * chain at once would give.
 */
const mocks = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown> & { seq: number }>,
  /** The largest number of rows any one read returned, and how many reads there were. */
  largestRead: 0,
  reads: 0,
  key: null as null | { publicKey: Uint8Array },
  /** Key rows of the org that nothing on the key volume vouches for. */
  untrustedKeyIds: [] as string[],
}));

vi.mock('../prisma', () => ({
  prisma: {
    envelope: { findUnique: async ({ where }: { where: { id: string } }) => (where.id === 'missing' ? null : { orgId: 'org1' }) },
    auditEvent: {
      findMany: async ({ where, take }: { where: { seq: { gt: number; lte: number } }; take: number }) => {
        const page = mocks.rows.filter((r) => r.seq > where.seq.gt && r.seq <= where.seq.lte).slice(0, take);
        mocks.reads += 1;
        mocks.largestRead = Math.max(mocks.largestRead, page.length);
        return page.map((r) => ({ ...r }));
      },
      findFirst: async () => {
        const head = mocks.rows.at(-1);
        return head ? { seq: head.seq, eventHash: head.eventHash } : null;
      },
      count: async ({ where }: { where: { seq: { lte: number } } }) => mocks.rows.filter((r) => r.seq <= where.seq.lte).length,
    },
  },
}));
vi.mock('../crypto/org-key', async (actual) => ({
  ...(await actual<typeof import('../crypto/org-key')>()),
  getOrgVerifyKeys: async () => ({
    trusted: new Map(mocks.key ? [['k', { keyId: 'k', fingerprint: 'f', publicKey: mocks.key.publicKey, publicKeyPem: '' }]] : []),
    untrusted: new Set(mocks.untrustedKeyIds),
  }),
}));
vi.mock('../env', () => ({ getEnv: () => ({}) }));

import {
  CHAIN_PAGE_EVENTS,
  ChainVerifyAbortedError,
  NO_TRUSTED_KEY_REASON,
  auditEventPages,
  verifyEnvelopeChain,
  verifyEnvelopeChainPaged,
  verifyEnvelopeChainSlice,
  type StoredAuditEvent,
} from './envelope';
import { AuditExportChangedError, exportStream } from './export';
import { GENESIS_PREV_HASH, hashAuditEventBody, hexToBytes } from './canonical';

const privateKey = ed.utils.randomPrivateKey();

/**
 * `timeSignedFrom`: events from this `seq` on are hashed as events are now
 * (body version 2: the time is in the body). Those before it, all of them by
 * default, as every event was before 2026-11-21 (version 1).
 */
async function seed(length: number, sign = false, timeSignedFrom = Infinity) {
  mocks.rows.length = 0;
  let prev = GENESIS_PREV_HASH;
  for (let seq = 1; seq <= length; seq++) {
    const body = {
      envelopeId: 'env1', seq, type: seq % 7 ? 'envelope.field_added' : 'recipient.opened',
      actorUserId: seq % 7 ? 'u1' : null, actorRecipientId: seq % 7 ? null : 'r1',
      actorEmail: seq % 7 ? null : 'alice@example.com', actorName: seq % 3 ? null : 'Alice "A" \\ Ünïcode\n😀',
      ipAddress: '203.0.113.9', userAgent: 'Mozilla/5.0',
      data: seq % 5 ? { fieldId: `f${seq}`, nested: { list: [1, 'two', null], empty: {} } } : null, prevHash: prev,
    };
    const createdAt = new Date(1_700_000_000_000 + seq * 1000);
    const eventHash = await hashAuditEventBody(seq >= timeSignedFrom ? { ...body, createdAt: createdAt.toISOString() } : body);
    const signature = sign ? Buffer.from(await ed.signAsync(hexToBytes(eventHash), privateKey)).toString('hex') : '';
    mocks.rows.push({ ...body, id: `e${seq}`, eventHash, signature, signedByKeyId: 'k', createdAt });
    prev = eventHash;
  }
}
async function text(stream: ReadableStream<Uint8Array>): Promise<{ text: string; largestChunk: number }> {
  const decoder = new TextDecoder();
  let out = '';
  let largestChunk = 0;
  for (const reader = stream.getReader(); ; ) {
    const { done, value } = await reader.read();
    if (done) return { text: out + decoder.decode(), largestChunk };
    largestChunk = Math.max(largestChunk, value.byteLength);
    out += decoder.decode(value, { stream: true });
  }
}
/** The export as it was made before: everything in memory, serialized at once. */
function wholeExport(head: Record<string, unknown>, chain: Record<string, unknown>) {
  const events = mocks.rows.map((e) => ({
    seq: e.seq, type: e.type, createdAt: (e.createdAt as Date).toISOString(),
    actor: { userId: e.actorUserId, recipientId: e.actorRecipientId, email: e.actorEmail, name: e.actorName },
    ipAddress: e.ipAddress, userAgent: e.userAgent, data: e.data, prevHash: e.prevHash, eventHash: e.eventHash,
    signature: e.signature, signedByKeyId: e.signedByKeyId,
  }));
  return JSON.stringify({ ...head, chain: { ...chain, events } }, null, 2);
}

beforeEach(async () => {
  mocks.rows.length = 0;
  mocks.largestRead = 0;
  mocks.reads = 0;
  // The org's key, as the key volume vouches for it; a test of an org without one sets null.
  mocks.key = { publicKey: await ed.getPublicKeyAsync(privateKey) };
  mocks.untrustedKeyIds = [];
});

describe('SECURITY: event times and the chain (body versions 1 and 2)', () => {
  beforeEach(async () => {
    mocks.key = { publicKey: await ed.getPublicKeyAsync(privateKey) };
  });

  it('REGRESSION: a chain recorded entirely before times were signed verifies as before', async () => {
    await seed(40, true);
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: true });
  });

  it('REGRESSION: a chain that mixes old events and new ones verifies', async () => {
    await seed(40, true, 26);
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: true });
  });

  it('reports a broken chain at the event whose stored createdAt is not the signed one', async () => {
    await seed(40, true, 1);
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: true });
    mocks.rows[29] = { ...mocks.rows[29]!, createdAt: new Date((mocks.rows[29]!.createdAt as Date).getTime() + 1) };
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: false, brokenAtSeq: 30, reason: 'eventHash mismatch' });
  });

  it('in a mixed chain, catches a moved time on a new event; an old event\'s time was never signed and cannot be checked', async () => {
    await seed(40, true, 26);
    // An event from before the change: nothing it signed says when it happened.
    mocks.rows[9] = { ...mocks.rows[9]!, createdAt: new Date(1_600_000_000_000) };
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: true });
    mocks.rows[30] = { ...mocks.rows[30]!, createdAt: new Date(1_600_000_000_000) };
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: false, brokenAtSeq: 31, reason: 'eventHash mismatch' });
  });
});

describe('verifyEnvelopeChainPaged', () => {
  it('SECURITY: reads a long chain a page at a time, never whole', async () => {
    await seed(3 * CHAIN_PAGE_EVENTS + 17, true);
    const verified = await verifyEnvelopeChainPaged('env1');
    expect(verified).toEqual({
      verification: { ok: true },
      length: mocks.rows.length,
      head: { seq: mocks.rows.length, eventHash: mocks.rows.at(-1)!.eventHash },
    });
    expect(mocks.largestRead).toBe(CHAIN_PAGE_EVENTS);
    expect(mocks.reads).toBe(4);
  });

  it('verifies signatures when the org has a key, and reports where a chain breaks, in the words it always used', async () => {
    mocks.key = { publicKey: await ed.getPublicKeyAsync(privateKey) };
    await seed(40, true);
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: true });

    mocks.rows[29] = { ...mocks.rows[29]!, signature: 'ab'.repeat(64) };
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: false, brokenAtSeq: 30, reason: 'event signature invalid' });
    mocks.rows[19] = { ...mocks.rows[19]!, signature: '' };
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: false, brokenAtSeq: 20, reason: 'event signature missing' });
    mocks.rows[9] = { ...mocks.rows[9]!, userAgent: 'forged' };
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: false, brokenAtSeq: 10, reason: 'eventHash mismatch' });
    mocks.rows.splice(4, 1);
    const broken = await verifyEnvelopeChainPaged('env1');
    expect(broken.verification).toEqual({ ok: false, brokenAtSeq: 6, reason: 'prevHash mismatch' });
    // The length and head are the chain's, wherever it broke.
    expect(broken).toMatchObject({ length: 39, head: { seq: 40 } });
  });

  it('SECURITY: never verifies hashes alone: a chain nothing can check the signatures of is not reported as verified', async () => {
    // Hashes and links all in order, and no signature anywhere: what anyone
    // who can insert rows can write.
    await seed(12);
    mocks.key = null;
    const unverifiable = await verifyEnvelopeChainPaged('env1');
    expect(unverifiable.verification).toEqual({ ok: false, reason: NO_TRUSTED_KEY_REASON });
    // Not a break at some event: there is no `brokenAtSeq`, and the chain's own length and head are still told.
    expect(unverifiable).toMatchObject({ length: 12, head: { seq: 12 } });
    // The same with signed events: no trusted key, no verdict of success.
    await seed(12, true);
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: false, reason: NO_TRUSTED_KEY_REASON });
  });

  it('SECURITY: an unsigned event breaks the chain even when every hash is right', async () => {
    await seed(12);
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: false, brokenAtSeq: 1, reason: 'event signature missing' });
  });

  it('SECURITY: checks each event against the key it names, and fails one naming a key the key volume does not hold', async () => {
    await seed(12, true);
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: true });
    // A key row that exists in the table only.
    mocks.untrustedKeyIds = ['planted'];
    mocks.rows[7] = { ...mocks.rows[7]!, signedByKeyId: 'planted' };
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({
      ok: false, brokenAtSeq: 8, reason: 'event signed by a key that is not on the key volume',
    });
    mocks.rows[3] = { ...mocks.rows[3]!, signedByKeyId: 'no-such-row' };
    await expect(verifyEnvelopeChain('env1')).resolves.toEqual({ ok: false, brokenAtSeq: 4, reason: 'event signed by an unknown key' });
  });

  it('answers for an empty chain and an unknown envelope', async () => {
    await expect(verifyEnvelopeChainPaged('env1')).resolves.toEqual({ verification: { ok: true }, length: 0, head: null });
    await expect(verifyEnvelopeChain('missing')).resolves.toEqual({ ok: false, reason: 'envelope not found' });
  });

  it('stops when the request goes away', async () => {
    await seed(400);
    const gone = new AbortController();
    const verifying = verifyEnvelopeChainPaged('env1', { signal: gone.signal });
    gone.abort();
    await expect(verifying).rejects.toBeInstanceOf(ChainVerifyAbortedError);
    expect(mocks.reads).toBeLessThanOrEqual(1);
  });

  it('gives the event loop turns while it verifies', async () => {
    await seed(600, true);
    let turns = 0;
    let counting = true;
    const turn = () => {
      turns += 1;
      if (counting) setImmediate(turn);
    };
    setImmediate(turn);
    await verifyEnvelopeChainPaged('env1');
    counting = false;
    expect(turns).toBeGreaterThanOrEqual(10);
  });

  it('reads through the head it was given, not what was appended since', async () => {
    await seed(30);
    const pages: StoredAuditEvent[][] = [];
    for await (const page of auditEventPages('env1', 20, 8)) pages.push(page);
    expect(pages.map((p) => p.length)).toEqual([8, 8, 4]);
    expect(pages.flat().map((e) => e.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });
});

describe('SECURITY: verifyEnvelopeChainSlice verifies a chain in slices exactly as verifyEnvelopeChainPaged does whole', () => {
  /** Every slice in turn, with the events each read; the last step's verdict. */
  async function inSlices(maxEvents: number) {
    const slices: number[] = [];
    let step = await verifyEnvelopeChainSlice('env1', { maxEvents });
    for (;;) {
      slices.push(step.done ? -1 : step.resume.afterSeq);
      if (step.done) return { chain: step.chain, slices };
      step = await verifyEnvelopeChainSlice('env1', { maxEvents, resume: step.resume });
    }
  }
  const LENGTH = 2 * CHAIN_PAGE_EVENTS + 61;

  it.each([1, 7, CHAIN_PAGE_EVENTS, CHAIN_PAGE_EVENTS + 3, LENGTH, 10 * LENGTH])(
    'reaches the same verdict, length and head in slices of %i, reading no slice past its size',
    async (maxEvents) => {
      await seed(LENGTH, true);
      const whole = await verifyEnvelopeChainPaged('env1');
      expect(whole.verification).toEqual({ ok: true });
      mocks.largestRead = 0;
      const sliced = await inSlices(maxEvents);
      expect(sliced.chain).toEqual(whole);
      expect(sliced.slices).toHaveLength(Math.ceil(LENGTH / maxEvents));
      expect(mocks.largestRead).toBeLessThanOrEqual(Math.min(maxEvents, CHAIN_PAGE_EVENTS));
    },
  );

  it.each([
    ['a changed event', (i: number) => { mocks.rows[i] = { ...mocks.rows[i]!, userAgent: 'forged' }; }],
    ['a forged signature', (i: number) => { mocks.rows[i] = { ...mocks.rows[i]!, signature: 'ab'.repeat(64) }; }],
    ['a missing signature', (i: number) => { mocks.rows[i] = { ...mocks.rows[i]!, signature: '' }; }],
    ['a removed event', (i: number) => { mocks.rows.splice(i, 1); }],
    ['a moved time on an event that signs it', (i: number) => { mocks.rows[i] = { ...mocks.rows[i]!, createdAt: new Date(1_600_000_000_000) }; }],
  ])('breaks at the same event for %s, wherever it falls against the slices', async (_what, tamper) => {
    await seed(CHAIN_PAGE_EVENTS + 10, true, 1);
    const pristine = mocks.rows.map((r) => ({ ...r }));
    for (const at of [0, 99, 100, 101, CHAIN_PAGE_EVENTS + 9]) {
      mocks.rows.splice(0, mocks.rows.length, ...pristine.map((r) => ({ ...r })));
      tamper(at);
      const whole = await verifyEnvelopeChainPaged('env1');
      // (Removing the last event leaves a shorter chain that is whole: truncation is not something a chain can show.)
      expect(whole.verification.ok, `${at}`).toBe(_what === 'a removed event' && at === CHAIN_PAGE_EVENTS + 9);
      for (const maxEvents of [1, 100]) expect((await inSlices(maxEvents)).chain, `${at} in ${maxEvents}`).toEqual(whole);
    }
  }, 60_000);

  it('REGRESSION: a chain recorded before times were signed, and a mixed one, verify in slices as before', async () => {
    await seed(120, true);
    expect((await inSlices(50)).chain.verification).toEqual({ ok: true });
    await seed(120, true, 61);
    expect((await inSlices(50)).chain.verification).toEqual({ ok: true });
  });

  it('holds to the head the first slice read, whatever is appended between slices', async () => {
    await seed(30, true);
    const first = await verifyEnvelopeChainSlice('env1', { maxEvents: 20 });
    if (first.done) throw new Error('expected a second slice');
    // Ten more events are appended (here: a longer chain that extends this one).
    const before = mocks.rows.slice();
    await seed(40, true);
    expect(mocks.rows.slice(0, 30).map((r) => r.eventHash)).toEqual(before.map((r) => r.eventHash));
    const last = await verifyEnvelopeChainSlice('env1', { maxEvents: 20, resume: first.resume });
    expect(last).toEqual({ done: true, chain: { verification: { ok: true }, length: 30, head: { seq: 30, eventHash: before.at(-1)!.eventHash } } });
  });

  it('SECURITY: a slice after the org\'s key is gone from the volume does not report the chain verified', async () => {
    await seed(30, true);
    const first = await verifyEnvelopeChainSlice('env1', { maxEvents: 10 });
    if (first.done) throw new Error('expected a second slice');
    mocks.key = null;
    const next = await verifyEnvelopeChainSlice('env1', { maxEvents: 10, resume: first.resume });
    expect(next).toEqual({ done: true, chain: { verification: { ok: false, reason: NO_TRUSTED_KEY_REASON }, length: 30, head: first.resume.head } });
  });
});

describe('exportStream', () => {
  const head = { version: 1, envelope: { id: 'env1', title: 'Lease "2026"\n', sentAt: null }, recipients: [{ id: 'r1', name: 'Alice' }] };
  const chain = (length: number) => ({ length, head: mocks.rows.at(-1)?.eventHash ?? null, verification: { ok: true } });

  it.each([0, 1, 2, CHAIN_PAGE_EVENTS, CHAIN_PAGE_EVENTS + 1, 3 * CHAIN_PAGE_EVENTS + 17])(
    'SECURITY: writes %i events byte for byte as the whole export was serialized',
    async (length) => {
      await seed(length);
      const stream = exportStream({ ...head, chain: { ...chain(length), events: [] } }, auditEventPages('env1', length));
      const out = await text(stream);
      expect(out.text).toBe(wholeExport(head, chain(length)));
      expect(JSON.parse(out.text).chain.events).toHaveLength(length);
    },
  );

  it('holds a page of output at a time: no chunk grows with the chain', async () => {
    await seed(8 * CHAIN_PAGE_EVENTS);
    const whole = wholeExport(head, chain(mocks.rows.length));
    const out = await text(exportStream({ ...head, chain: { ...chain(mocks.rows.length), events: [] } }, auditEventPages('env1', mocks.rows.length)));
    expect(out.text).toBe(whole);
    expect(out.largestChunk).toBeLessThan(whole.length / 6);
    expect(mocks.largestRead).toBe(CHAIN_PAGE_EVENTS);
  });

  it('refuses a payload whose events are not last and empty, rather than writing something else', () => {
    const empty = (async function* () {})();
    expect(() => exportStream({ chain: { events: [] }, later: true }, empty)).toThrow(/no longer ends with its events/);
  });

  it('stops reading when the client stops', async () => {
    await seed(4 * CHAIN_PAGE_EVENTS);
    const reader = exportStream({ ...head, chain: { ...chain(mocks.rows.length), events: [] } }, auditEventPages('env1', mocks.rows.length)).getReader();
    await reader.read();
    await reader.cancel();
    const readsAtCancel = mocks.reads;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(mocks.reads).toBe(readsAtCancel);
    expect(readsAtCancel).toBeLessThan(4);
  });
});

describe('SECURITY: exportStream holds the rows it writes to the head that was verified', () => {
  const head = { version: 1, envelope: { id: 'env1' }, recipients: [] };
  const payload = () => ({ ...head, chain: { length: mocks.rows.length, head: mocks.rows.at(-1)?.eventHash ?? null, verification: { ok: true }, events: [] as never[] } });
  /** Read the export to its end, or to where it fails. */
  async function read(stream: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder();
    const reader = stream.getReader();
    let out = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return { out, error: null as unknown };
        out += decoder.decode(value, { stream: true });
      }
    } catch (error) {
      return { out, error };
    }
  }
  /** Start an export of the chain as verified now, then change the rows before they are read. */
  async function exportAfter(length: number, tamper: () => void | Promise<void>, timeSignedFrom = Infinity) {
    await seed(length, false, timeSignedFrom);
    const body = payload();
    const whole = JSON.stringify({ ...body, chain: { ...body.chain, events: [] } }, null, 2);
    const changes: Array<{ seq: number | null; reason: string }> = [];
    const verified = { headHash: mocks.rows.at(-1)?.eventHash as string | null ?? null, onChanged: (detail: { seq: number | null; reason: string }) => changes.push(detail) };
    const length0 = mocks.rows.length;
    await tamper();
    const result = await read(exportStream(body, auditEventPages('env1', length0), verified));
    return { ...result, changes, whole };
  }
  const rehash = async (index: number, change: Record<string, unknown>) => {
    const { eventHash: _hash, signature, signedByKeyId, createdAt, id, ...body } = { ...mocks.rows[index]!, ...change } as Record<string, unknown> & { seq: number };
    mocks.rows[index] = { ...body, id, eventHash: await hashAuditEventBody(body as never), signature, signedByKeyId, createdAt } as never;
  };

  it('writes an unchanged chain whole, byte for byte, with the check on', async () => {
    const result = await exportAfter(2 * CHAIN_PAGE_EVENTS + 30, () => undefined);
    expect(result.error).toBeNull();
    expect(result.changes).toEqual([]);
    expect(JSON.parse(result.out).chain.events).toHaveLength(2 * CHAIN_PAGE_EVENTS + 30);
  });

  it.each([
    ['an event\'s content changed', () => { mocks.rows[CHAIN_PAGE_EVENTS + 5] = { ...mocks.rows[CHAIN_PAGE_EVENTS + 5]!, userAgent: 'forged' }; }, CHAIN_PAGE_EVENTS + 6, 'eventHash mismatch'],
    ['an event changed and rehashed', () => rehash(CHAIN_PAGE_EVENTS + 5, { actorName: 'someone else' }), CHAIN_PAGE_EVENTS + 7, 'prevHash mismatch'],
    ['an event removed', () => { mocks.rows.splice(CHAIN_PAGE_EVENTS + 5, 1); }, CHAIN_PAGE_EVENTS + 7, 'an event is missing or out of order'],
    ['the last event changed and rehashed', () => rehash(2 * CHAIN_PAGE_EVENTS + 29, { data: { fieldId: 'other' } }), null, 'the chain no longer ends at the head that was verified'],
    ['the first event changed and rehashed', () => rehash(0, { type: 'envelope.created' }), 2, 'prevHash mismatch'],
  ] as const)('fails the stream, never completing it, when %s between the verdict and the write', async (_what, tamper, seq, reason) => {
    const result = await exportAfter(2 * CHAIN_PAGE_EVENTS + 30, tamper);
    expect(result.error).toBeInstanceOf(AuditExportChangedError);
    expect(result.changes).toEqual([{ seq, reason }]);
    // What reached the client is cut short: not the whole export, and not JSON.
    expect(() => JSON.parse(result.out)).toThrow();
    // Nothing of the page with the changed row was written.
    if (seq !== null && seq > CHAIN_PAGE_EVENTS) expect(result.out).not.toContain(`"seq": ${CHAIN_PAGE_EVENTS + 1},`);
  });

  it('SECURITY: fails the stream when the time of an event that signs its time was moved between the verdict and the write', async () => {
    const moveTime = (index: number) => () => {
      mocks.rows[index] = { ...mocks.rows[index]!, createdAt: new Date(1_600_000_000_000) };
    };
    const result = await exportAfter(30, moveTime(19), 11);
    expect(result.error).toBeInstanceOf(AuditExportChangedError);
    expect(result.changes).toEqual([{ seq: 20, reason: 'eventHash mismatch' }]);
    expect(() => JSON.parse(result.out)).toThrow();
    // Control: a mixed chain nobody touched is written whole.
    const untouched = await exportAfter(30, () => undefined, 11);
    expect(untouched.error).toBeNull();
    expect(JSON.parse(untouched.out).chain.events).toHaveLength(30);
  });

  it('fails when every row is gone, and passes an empty chain that was verified empty', async () => {
    const gone = await exportAfter(5, () => { mocks.rows.length = 0; });
    expect(gone.error).toBeInstanceOf(AuditExportChangedError);
    const empty = await exportAfter(0, () => undefined);
    expect(empty.error).toBeNull();
    expect(JSON.parse(empty.out).chain.events).toEqual([]);
  });
});

