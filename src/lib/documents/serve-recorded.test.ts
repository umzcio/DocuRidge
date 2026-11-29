import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A recorded download and its repeats (`recordDownload`, `serveRecorded`):
 * whatever the order in which overlapping downloads of one user and one
 * artifact are served or refused, a delivered body is never followed by a
 * chain whose last word on that download is `envelope.download_not_served`
 * before it. The chain here is a stand-in that thins and un-thins as the
 * policy does (chain-budget.ts: a repeat within the window is left out, and
 * recorded as a first once the last recorded download is corrected), with
 * commits one at a time, as the chain's lock has them.
 */

type Event = { envelopeId: string; type: string; actorUserId?: string | null; data?: Record<string, unknown> };
const chain = vi.hoisted(() => ({
  events: [] as Event[],
  commits: 0,
  lock: Promise.resolve(),
  /** Refuse a first download as the chain does from the signer floor on. */
  full: false,
  /** What a commit made `promptly` meets: the chain's lock held past its short wait, or a seal fence up. */
  prompt: null as null | 'busy' | 'fenced',
  /** Run as a commit is granted the chain (after any wait for it). */
  granted: null as null | (() => void),
  /** Each commit's `promptly` option, in order. */
  promptly: [] as boolean[],
}));

vi.mock('../audit/envelope', async () => {
  const { EnvelopeChainFullError } = await import('../audit/chain-budget');
  const artifactOf = (e: Event) => {
    const { reason: _reason, ...artifact } = e.data ?? {};
    return JSON.stringify(Object.keys(artifact).length ? artifact : { artifact: 'sealed' });
  };
  const same = (a: Event, b: Event) => a.actorUserId === b.actorUserId && artifactOf(a) === artifactOf(b);
  const record = async (e: Event): Promise<boolean> => {
    const last = chain.events.findLastIndex((o) => o.type === e.type && same(o, e));
    if (e.type === 'envelope.downloaded') {
      const withdrawn = last >= 0 && chain.events.slice(last + 1).some((o) => o.type === 'envelope.download_not_served' && same(o, e));
      if (last >= 0 && !withdrawn) return false;
      if (chain.full) throw new EnvelopeChainFullError(e.envelopeId, 'This download cannot be recorded and is not served.');
    } else if (last >= 0) {
      return false;
    }
    chain.events.push(e);
    return true;
  };
  class EnvelopeChainBusyError extends Error {}
  class EnvelopeSealFencedError extends Error {}
  return {
    EnvelopeChainBusyError,
    EnvelopeSealFencedError,
    commitWithEnvelopeEvents: async (
      envelopeId: string,
      fn: (tx: null, rec: (e: Event) => Promise<boolean>) => Promise<unknown>,
      options?: { collect?: unknown[]; promptly?: boolean },
    ) => {
      chain.promptly.push(options?.promptly === true);
      const run = chain.lock.then(async () => {
        if (options?.promptly && chain.prompt === 'busy') throw new EnvelopeChainBusyError('busy');
        if (options?.promptly && chain.prompt === 'fenced') throw new EnvelopeSealFencedError('fenced');
        chain.granted?.();
        chain.commits++;
        return fn(null, async (e) => {
          const stored = await record(e);
          if (stored) options?.collect?.push({ type: e.type, envelopeId, orgId: 'org1' });
          return stored;
        });
      });
      chain.lock = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    lockEnvelopeChain: async () => undefined,
    publishEnvelopeEvents: async () => undefined,
  };
});
vi.mock('../prisma', () => ({ prisma: {} }));
vi.mock('../env', () => ({ getEnv: () => ({ UPLOADS_DIR: '/nonexistent', SEALED_DIR: '/nonexistent' }) }));
vi.mock('../ratelimit', () => ({ checkRateLimit: async () => ({ allowed: true, count: 1, limit: 0, retryAfterSeconds: 0 }) }));
vi.mock('../logger', () => ({ childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

const { recordDownload, serveRecorded, downloadsInFlight } = await import('./serve');
type Body = import('./stored-pdf').StoredPdfBody;

const download = { envelopeId: 'e1', actorUserId: 'u1', data: { itemId: 'i1', variant: 'original' } };
const types = () => chain.events.map((e) => e.type);

function body(): Body & { discarded: boolean; released: boolean } {
  const b = {
    size: 3,
    stream: new ReadableStream<Uint8Array>(),
    discarded: false,
    released: false,
    arm() {},
    discard() {
      b.discarded = true;
      b.released = true;
    },
  };
  return b;
}
/** A serve whose outcome the test decides, after it has started. */
function deferredServe<T>() {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((r) => (settle = r));
  return { serve: () => promise, settle };
}

beforeEach(() => {
  chain.events.length = 0;
  chain.commits = 0;
  chain.full = false;
  chain.prompt = null;
  chain.granted = null;
  chain.promptly.length = 0;
});
afterEach(() => expect(downloadsInFlight()).toBe(0));

describe('a thinned repeat and the download it stands on', () => {
  it('first refused (busy, not its own load), then the repeat served: the repeat is recorded in its own right', async () => {
    const a = await recordDownload(download);
    const b = await recordDownload(download);
    expect([a.appended, b.appended]).toEqual([true, false]);
    const servedB = deferredServe<{ ok: true; body: Body }>();
    const pendingB = serveRecorded(b, servedB.serve);

    expect((await serveRecorded(a, async () => ({ ok: false as const, status: 503 as const }))).ok).toBe(false);
    expect(types()).toEqual(['envelope.downloaded', 'envelope.download_not_served']);
    servedB.settle({ ok: true, body: body() });
    expect((await pendingB).ok).toBe(true);
    expect(types()).toEqual(['envelope.downloaded', 'envelope.download_not_served', 'envelope.downloaded']);
  });

  it('the repeat served first, then the download it stood on refused: no correction, the record stands', async () => {
    const a = await recordDownload(download);
    const b = await recordDownload(download);
    const servedA = deferredServe<{ ok: false; status: 503 }>();
    const pendingA = serveRecorded(a, servedA.serve);

    const b1 = body();
    expect((await serveRecorded(b, async () => ({ ok: true as const, body: b1 }))).ok).toBe(true);
    expect(b1.discarded).toBe(false);
    servedA.settle({ ok: false, status: 503 });
    await pendingA;
    // The user holds the file; the chain says downloaded, and nothing after it says otherwise.
    expect(types()).toEqual(['envelope.downloaded']);
  });

  it('refuses the repeat, dropping its body unsent, when the record it stood on was corrected and the chain cannot record it', async () => {
    const a = await recordDownload(download);
    const b = await recordDownload(download);
    await serveRecorded(a, async () => ({ ok: false as const, status: 503 as const }));
    chain.full = true;
    const b1 = body();
    const served = await serveRecorded(b, async () => ({ ok: true as const, body: b1 }));
    expect(served).toEqual({ ok: false, status: 409 });
    expect(b1.discarded).toBe(true);
    expect(types()).toEqual(['envelope.downloaded', 'envelope.download_not_served']);
  });

  it('two repeats on one corrected record: each is recorded or served on a record that stands', async () => {
    const a = await recordDownload(download);
    const b = await recordDownload(download);
    const c = await recordDownload(download);
    await serveRecorded(a, async () => ({ ok: false as const, status: 503 as const }));
    await Promise.all([serveRecorded(b, async () => ({ ok: true as const, body: body() })), serveRecorded(c, async () => ({ ok: true as const, body: body() }))]);
    expect(types()).toEqual(['envelope.downloaded', 'envelope.download_not_served', 'envelope.downloaded']);
  });
});

describe('a repeat that cannot be confirmed promptly holds its read slot no longer', () => {
  // The repeat holds a read slot (its body) while it asks the chain, so it
  // neither waits out a seal fence nor waits long for the chain's lock.
  it.each([
    ['the chain\'s lock is held past its short wait', 'busy'],
    ['a seal fence is up', 'fenced'],
  ] as const)('refused 503 when %s, its body dropped unsent, and the record it stood on is not relied on', async (_what, outcome) => {
    const a = await recordDownload(download);
    const b = await recordDownload(download);
    const servedA = deferredServe<{ ok: false; status: 503 }>();
    const pendingA = serveRecorded(a, servedA.serve);

    chain.prompt = outcome;
    const b1 = body();
    const served = await serveRecorded(b, async () => ({ ok: true as const, body: b1 }));
    expect(served).toMatchObject({ ok: false, status: 503 });
    expect(b1.discarded).toBe(true);
    expect(chain.promptly.at(-1)).toBe(true);

    // The download it stood on, refused after, is corrected: nobody holds the file.
    chain.prompt = null;
    servedA.settle({ ok: false, status: 503 });
    await pendingA;
    expect(types()).toEqual(['envelope.downloaded', 'envelope.download_not_served']);
  });

  it('refused when its read slot was given back while it asked the chain, and the record it stood on is not relied on', async () => {
    const a = await recordDownload(download);
    const b = await recordDownload(download);
    const servedA = deferredServe<{ ok: false; status: 503 }>();
    const pendingA = serveRecorded(a, servedA.serve);

    const b1 = body();
    // The slot runs out (read-gate.ts) while the repeat waits for the chain.
    chain.granted = () => { b1.released = true; };
    const served = await serveRecorded(b, async () => ({ ok: true as const, body: b1 }));
    expect(served).toMatchObject({ ok: false, status: 503 });

    chain.granted = null;
    servedA.settle({ ok: false, status: 503 });
    await pendingA;
    expect(types()).toEqual(['envelope.downloaded', 'envelope.download_not_served']);
  });

  it('a repeat whose slot was already given back asks nothing of the chain', async () => {
    const a = await recordDownload(download);
    const b = await recordDownload(download);
    const servedA = deferredServe<{ ok: false; status: 503 }>();
    const pendingA = serveRecorded(a, servedA.serve);
    const commits = chain.commits;

    const b1 = body();
    b1.released = true;
    expect(await serveRecorded(b, async () => ({ ok: true as const, body: b1 }))).toMatchObject({ ok: false, status: 503 });
    expect(chain.commits).toBe(commits);

    servedA.settle({ ok: false, status: 503 });
    await pendingA;
    expect(types()).toEqual(['envelope.downloaded', 'envelope.download_not_served']);
  });
});

describe('what is unchanged', () => {
  it('a repeat after a served download asks nothing more of the chain', async () => {
    await serveRecorded(await recordDownload(download), async () => ({ ok: true as const, body: body() }));
    const commits = chain.commits;
    const repeat = await recordDownload(download);
    expect(repeat.appended).toBe(false);
    await serveRecorded(repeat, async () => ({ ok: true as const, body: body() }));
    expect(chain.commits).toBe(commits + 1);
    expect(types()).toEqual(['envelope.downloaded']);
  });

  it('a recorded download that is refused on its own is still corrected', async () => {
    await serveRecorded(await recordDownload(download), async () => ({ ok: false as const, status: 503 as const }));
    expect(types()).toEqual(['envelope.downloaded', 'envelope.download_not_served']);
  });

  it('another artifact or another user is not a repeat of this one', async () => {
    const a = await recordDownload(download);
    const other = await recordDownload({ ...download, data: { itemId: 'i1', variant: 'canonical' } });
    const otherUser = await recordDownload({ ...download, actorUserId: 'u2' });
    expect([a.appended, other.appended, otherUser.appended]).toEqual([true, true, true]);
    for (const r of [a, other, otherUser]) await serveRecorded(r, async () => ({ ok: true as const, body: body() }));
  });

  it('a download the chain refuses to record is counted out of flight', async () => {
    chain.full = true;
    await expect(recordDownload(download)).rejects.toThrow('cannot be recorded');
  });
});
