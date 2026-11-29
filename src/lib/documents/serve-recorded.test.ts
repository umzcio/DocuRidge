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
  return {
    commitWithEnvelopeEvents: async (
      envelopeId: string,
      fn: (tx: null, rec: (e: Event) => Promise<boolean>) => Promise<unknown>,
      options?: { collect?: unknown[] },
    ) => {
      const run = chain.lock.then(async () => {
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

function body(): Body & { discarded: boolean } {
  const b = {
    size: 3,
    stream: new ReadableStream<Uint8Array>(),
    discarded: false,
    arm() {},
    discard() {
      b.discarded = true;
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
