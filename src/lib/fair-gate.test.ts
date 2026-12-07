import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fairGate, newFairGateState, type FairGate, type FairGateHolding, type FairGateRules } from './fair-gate';

class Busy extends Error {}

type Kind = 'seal' | 'other';

const RULES: FairGateRules<Kind> = {
  capacity: () => 4,
  reserved: () => ({ seal: 1, other: 1 }),
  sharePerCaller: () => 2,
  maxWaitingPerShare: 3,
  maxWaiting: 10,
  useHalfLifeMs: 60_000,
  useRemembered: 100,
  busy: () => new Busy(),
};

let gate: FairGate<Kind>;
const make = (rules: Partial<FairGateRules<Kind>> = {}) => {
  gate = fairGate<Kind>(newFairGateState(), { ...RULES, ...rules });
};

/** Ask, and note the order in which requests are granted. */
const granted: string[] = [];
function ask(key: string, opts: { cls?: Kind; units?: number; queueMs?: number; name?: string; share?: string } = {}) {
  const promise = gate.acquire({ key, share: opts.share, cls: opts.cls ?? 'other', units: opts.units ?? 1, queueMs: opts.queueMs ?? 1000 });
  void promise.then(() => granted.push(opts.name ?? key), () => undefined);
  return promise;
}
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  granted.length = 0;
  make();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('fairGate', () => {
  it('grants while there is room and makes the next wait for a release', async () => {
    make({ reserved: () => ({}), sharePerCaller: () => 4 });
    const held = await Promise.all([ask('a'), ask('b'), ask('c'), ask('d')]);
    const waiting = ask('e');
    await flush();
    expect(gate.inFlight()).toEqual({ held: 4, waiting: 1 });
    held[0]!.release();
    (await waiting).release();
    for (const h of held) h.release();
    expect(gate.inFlight()).toEqual({ held: 0, waiting: 0 });
  });

  it('refuses a request as busy after its wait, and at once past its share of the wait list', async () => {
    make({ capacity: () => 1, reserved: () => ({}) });
    const holder = await ask('a');
    const refused = ask('b', { queueMs: 300 });
    const outcome = refused.then(() => 'granted', (err: unknown) => err);
    await vi.advanceTimersByTimeAsync(299);
    expect(gate.inFlight().waiting).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toBeInstanceOf(Busy);
    expect(gate.inFlight().waiting).toBe(0);

    const three = [ask('c'), ask('c'), ask('c')];
    for (const p of three) p.catch(() => undefined);
    await expect(ask('c')).rejects.toBeInstanceOf(Busy);
    // Another caller is not refused because that one's share of the list is full.
    const other = ask('d');
    other.catch(() => undefined);
    await flush();
    expect(gate.inFlight().waiting).toBe(4);
    holder.release();
    await vi.advanceTimersByTimeAsync(2000);
  });

  it('withdraws a waiting request when its signal aborts: refused as busy, and no longer keeping others to their shares', async () => {
    make({ capacity: () => 10, reserved: () => ({}), sharePerCaller: () => 4 });
    const big = await ask('a', { units: 6 });
    // `b` waits for more than is left, so `a` is held to its share...
    const gone = new AbortController();
    const withdrawn = gate.acquire({ key: 'b', cls: 'other', units: 5, queueMs: 60_000, signal: gone.signal });
    const outcome = withdrawn.then(() => 'granted', (err: unknown) => err);
    const more = ask('a', { units: 1, name: 'a-more' });
    await flush();
    expect(gate.inFlight()).toEqual({ held: 6, waiting: 2 });
    // ...until `b` goes away: it is refused at once, and `a` has its unit.
    gone.abort();
    expect(await outcome).toBeInstanceOf(Busy);
    (await more).release();
    expect(gate.inFlight()).toEqual({ held: 6, waiting: 0 });
    // An aborted signal is refused before it waits at all.
    await expect(gate.acquire({ key: 'c', cls: 'other', units: 1, queueMs: 1000, signal: gone.signal })).rejects.toBeInstanceOf(Busy);
    big.release();
  });

  it('holds a caller to its share once another caller waits, and lets a caller that holds nothing have one request of any size', async () => {
    make({ capacity: () => 10, reserved: () => ({}), sharePerCaller: () => 4 });
    // Larger than the share: granted, since the caller holds nothing.
    const big = await ask('a', { units: 6 });
    // Another caller waits for more than is left.
    const other = ask('b', { units: 5 });
    // So `a`, past its share, is given no more, though one unit would fit:
    // what is free is the start of what `b` waits for.
    const more = ask('a', { units: 1, name: 'a-more' });
    await flush();
    expect(gate.inFlight()).toEqual({ held: 6, waiting: 2 });
    big.resize(3);
    const b = await other;
    // Within its share again (3 + 1), `a` has its unit.
    (await more).release();
    b.release();
    big.release();
  });

  it('a caller alone is held to nothing but the capacity: a share leaves nothing idle that no one else waits for', async () => {
    make({ capacity: () => 10, reserved: () => ({}), sharePerCaller: () => 4 });
    const held = await Promise.all([ask('a', { units: 2 }), ask('a', { units: 6 }), ask('a', { units: 2 })]);
    expect(gate.inFlight()).toEqual({ held: 10, waiting: 0 });
    for (const h of held) h.release();
  });

  it('lends a kind\'s reserve only where the resource says so, and only while no request of that kind waits', async () => {
    make({ capacity: () => 2, reserved: () => ({ seal: 1, other: 1 }), sharePerCaller: () => 1, lendReserves: true });
    // Two of a kind in two units, the second in the other kind's.
    const first = await ask('a');
    const second = await ask('b');
    const third = ask('c', { name: 'c', queueMs: 60_000 });
    const seal = ask('d', { cls: 'seal', name: 'seal', queueMs: 60_000 });
    await flush();
    expect(gate.inFlight()).toEqual({ held: 2, waiting: 2 });
    // Nothing is taken back; the first unit given back is the seal's, though `c` asked before it.
    first.release();
    await flush();
    expect(granted).toEqual(['a', 'b', 'seal']);
    second.release();
    (await third).release();
    (await seal).release();
  });

  it('keeps each kind of work its reserve: neither kind takes the units the other is sure of', async () => {
    // 4 units, one kept for each kind: three of a kind at most.
    const others = await Promise.all([ask('a'), ask('b'), ask('c')]);
    const fourth = ask('d');
    await flush();
    expect(gate.inFlight()).toEqual({ held: 3, waiting: 1 });
    // The seal's unit is there for it, at once.
    const seal = await ask('e', { cls: 'seal' });
    // And only for a seal: `d` still waits, with nothing free.
    await flush();
    expect(granted).not.toContain('d');
    seal.release();
    await flush();
    expect(granted).not.toContain('d');
    others[0]!.release();
    (await fourth).release();
    others[1]!.release();
    others[2]!.release();

    // The other way round: seals leave the other kind its unit.
    const seals = await Promise.all([ask('a', { cls: 'seal' }), ask('b', { cls: 'seal' }), ask('c', { cls: 'seal' })]);
    const fourthSeal = ask('d', { cls: 'seal', name: 'd-seal' });
    await flush();
    expect(granted).not.toContain('d-seal');
    (await ask('e')).release();
    seals[0]!.release();
    (await fourthSeal).release();
    seals[1]!.release();
    seals[2]!.release();
  });

  it('gives what comes free to the caller that has used least lately, however early the others asked', async () => {
    make({ capacity: () => 1, reserved: () => ({}), sharePerCaller: () => 1 });
    // `a` holds the unit for 10 s and gives it back: it has used 10 s.
    const first = await ask('a');
    await vi.advanceTimersByTimeAsync(10_000);
    first.release();
    const holder = await ask('z');
    // `a` asks again first, then `b`, which nobody has seen.
    const again = ask('a', { name: 'a-again', queueMs: 60_000 });
    const fresh = ask('b', { queueMs: 60_000 });
    await vi.advanceTimersByTimeAsync(1000);
    holder.release();
    const b = await fresh;
    expect(granted).not.toContain('a-again');
    b.release();
    (await again).release();
  });

  it('counts what a caller holds now as use, so holding on does not keep it ahead', async () => {
    make({ capacity: () => 2, reserved: () => ({}), sharePerCaller: () => 2 });
    const long = await ask('a');
    const other = await ask('b');
    await vi.advanceTimersByTimeAsync(5000);
    // `a` (still holding, 5 s so far) and `c` (nothing) wait for b's unit.
    const more = ask('a', { name: 'a-more', queueMs: 60_000 });
    const fresh = ask('c', { queueMs: 60_000 });
    await flush();
    other.release();
    const c = await fresh;
    expect(granted).not.toContain('a-more');
    c.release();
    (await more).release();
    long.release();
  });

  it('forgets use with age: it halves every half-life', async () => {
    make({ capacity: () => 1, reserved: () => ({}), sharePerCaller: () => 1 });
    const held = await ask('a');
    await vi.advanceTimersByTimeAsync(8000);
    held.release();
    expect(gate.use('a')).toBeCloseTo(8000, 0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(gate.use('a')).toBeCloseTo(4000, 0);
    gate.forgetUse();
    expect(gate.use('a')).toBe(0);
  });

  it('SECURITY: a request that never fits does not hold back one that does, though its caller ranks first for good', async () => {
    make({ capacity: () => 10, reserved: () => ({}), sharePerCaller: () => 10 });
    const holder = await ask('a', { units: 6 });
    // `greedy` asks for more than is left, again and again: it is never
    // granted, so it has never used anything and ranks ahead of everyone.
    const greedy = ask('greedy', { units: 5, queueMs: 500 });
    greedy.catch(() => undefined);
    const small = await ask('b', { units: 4 });
    expect(gate.inFlight()).toEqual({ held: 10, waiting: 1 });
    small.release();
    holder.release();
    (await greedy).release();
  });

  it('remembers a bounded number of callers, the most recently seen', async () => {
    make({ capacity: () => 1, reserved: () => ({}), sharePerCaller: () => 1, useRemembered: 3 });
    for (const key of ['a', 'b', 'c', 'd']) {
      const held = await ask(key);
      await vi.advanceTimersByTimeAsync(100);
      held.release();
    }
    expect(gate.use('a')).toBe(0);
    expect(gate.use('d')).toBeGreaterThan(0);
  });

  it('counts a share under the name it is given, apart from the caller its rank goes by', async () => {
    make({ capacity: () => 4, reserved: () => ({}), sharePerCaller: () => 1 });
    const upload = await ask('org', { share: 'other\norg' });
    // Another caller waits (for everything), so shares are in force.
    const all = ask('x', { units: 4, name: 'x', queueMs: 60_000 });
    // The same caller's other kind of work has a share of its own: within it.
    const seal = await ask('org', { share: 'seal\norg', cls: 'seal', name: 'org-seal' });
    // A second of the first kind is past that share.
    const second = ask('org', { share: 'other\norg', name: 'second', queueMs: 60_000 });
    await flush();
    expect(granted).toEqual(['org', 'org-seal']);
    // Within it again once the first is given back.
    upload.release();
    (await second).release();
    seal.release();
    (await all).release();
  });

  it("holds a share's many callers together to the share, and ranks each by its own use", async () => {
    make({ capacity: () => 4, reserved: () => ({}), sharePerCaller: () => 2 });
    // One party's callers fill everything while nobody else waits.
    const theirs = await Promise.all([0, 1, 2, 3].map((i) => ask(`a${i}`, { share: 'A' })));
    // Fresh callers of the same party, nobody has seen, wait with another party's caller.
    const more = [0, 1, 2].map((i) => ask(`a-new${i}`, { share: 'A', name: `a-new${i}`, queueMs: 60_000 }));
    const mine = [ask('b0', { share: 'B', queueMs: 60_000 }), ask('b1', { share: 'B', queueMs: 60_000 })];
    await flush();
    // What comes free goes to the other party until the first is down to its share, however light its new callers are.
    theirs[0]!.release();
    theirs[1]!.release();
    await flush();
    expect(granted.slice(4)).toEqual(['b0', 'b1']);
    for (const h of [...theirs.slice(2), ...(await Promise.all(mine))]) h.release();
    for (const h of await Promise.all(more)) h.release();
  });

  it('holds a key to `perKey` whatever is free, and gives the rest to other keys', async () => {
    make({ capacity: () => 4, reserved: () => ({}), sharePerCaller: () => 4, perKey: 2 });
    const mine = await Promise.all([ask('a'), ask('a')]);
    const third = ask('a', { name: 'a-third', queueMs: 60_000 });
    // The key's third waits with units free; another key of the same share is not held up by it.
    const other = await ask('b', { share: 'a' });
    await flush();
    expect(granted).not.toContain('a-third');
    mine[0]!.release();
    (await third).release();
    mine[1]!.release();
    other.release();
  });

  it('refuses at once past `maxWaitingPerKey`, and no other key for it', async () => {
    make({ capacity: () => 1, reserved: () => ({}), maxWaitingPerKey: 1, maxWaitingPerShare: 10 });
    const holder = await ask('z');
    const waiting = ask('a', { share: 'S' });
    waiting.catch(() => undefined);
    await expect(ask('a', { share: 'S' })).rejects.toBeInstanceOf(Busy);
    const other = ask('b', { share: 'S' });
    other.catch(() => undefined);
    await flush();
    expect(gate.inFlight().waiting).toBe(2);
    holder.release();
    (await waiting).release();
    (await other).release();
  });

  it('holds a share to its ceiling with nobody waiting, so another share is served at once', async () => {
    make({ capacity: () => 4, reserved: () => ({}), sharePerCaller: () => 2, shareCeiling: () => 3 });
    const theirs = await Promise.all([ask('a0', { share: 'A' }), ask('a1', { share: 'A' }), ask('a2', { share: 'A' })]);
    const fourth = ask('a3', { share: 'A', name: 'a3', queueMs: 60_000 });
    await flush();
    expect(gate.inFlight()).toEqual({ held: 3, waiting: 1 });
    // The unit left is another share's, at once.
    const mine = await ask('b', { share: 'B' });
    for (const h of theirs) h.release();
    (await fourth).release();
    mine.release();
  });

  it('a request whose signal aborts leaves the wait list at once, and one aborted already is refused', async () => {
    class Aborted extends Error {}
    make({ capacity: () => 1, reserved: () => ({}), aborted: () => new Aborted() });
    const holder = await ask('a');
    const gone = new AbortController();
    const waiting = gate.acquire({ key: 'b', cls: 'other', units: 1, queueMs: 60_000, signal: gone.signal });
    const outcome = waiting.then(() => 'granted', (err: unknown) => err);
    await flush();
    expect(gate.inFlight().waiting).toBe(1);
    gone.abort();
    expect(await outcome).toBeInstanceOf(Aborted);
    expect(gate.inFlight().waiting).toBe(0);
    await expect(gate.acquire({ key: 'c', cls: 'other', units: 1, queueMs: 60_000, signal: gone.signal })).rejects.toBeInstanceOf(Aborted);
    holder.release();
  });

  it('does not count the time a holding spends in `whileWaiting` as its caller\'s use', async () => {
    make({ useHalfLifeMs: 1e12 });
    const held = await ask('a');
    await vi.advanceTimersByTimeAsync(1000);
    let done!: () => void;
    const waited = held.whileWaiting(() => new Promise<void>((resolve) => (done = resolve)));
    await vi.advanceTimersByTimeAsync(5000);
    expect(gate.use('a')).toBeCloseTo(1000, 0);
    done();
    await waited;
    await vi.advanceTimersByTimeAsync(500);
    expect(gate.use('a')).toBeCloseTo(1500, 0);
    held.release();
    expect(gate.use('a')).toBeCloseTo(1500, 0);
  });

  it('`makeRoom`: a full list puts out the newest request of the share with the most waiting, and never a share\'s only one', async () => {
    make({ capacity: () => 1, reserved: () => ({}), maxWaiting: 4, maxWaitingPerShare: 4, makeRoom: true });
    const holder = await ask('z');
    // One share's three callers, one request each, and another share's one.
    const outcome = (key: string, share: string) => ask(key, { share, queueMs: 60_000 }).then((h) => (h.release(), 'ran'), (e: unknown) => (e instanceof Busy ? 'busy' : e));
    const big = [outcome('a1', 'A'), outcome('a2', 'A'), outcome('a3', 'A')];
    const small = outcome('b1', 'B');
    await flush();
    expect(gate.inFlight().waiting).toBe(4);
    // A newcomer of a third share is queued: A's newest goes, though each of A's callers had only that.
    const newcomer = outcome('c1', 'C');
    await flush();
    expect(gate.inFlight().waiting).toBe(4);
    expect(await big[2]).toBe('busy');
    // A has two now, B and C one: a second of B's (it would have two, as A has) puts out nothing.
    await expect(ask('b2', { share: 'B', queueMs: 60_000 })).rejects.toBeInstanceOf(Busy);
    // A newcomer of a fourth share does: A's newest again, leaving one each.
    const fourth = outcome('d1', 'D');
    await flush();
    expect(await big[1]).toBe('busy');
    // Now no share is better off than a newcomer would be: the newcomer is refused, at once.
    await expect(ask('e1', { share: 'E', queueMs: 60_000 })).rejects.toBeInstanceOf(Busy);
    holder.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(await Promise.all([big[0], small, newcomer, fourth])).toEqual(['ran', 'ran', 'ran', 'ran']);
  });

  it("a request that fits now is granted though the wait list, its share's or its key's is full: the caps are on waiting", async () => {
    make({ capacity: () => 4, reserved: () => ({ seal: 1 }), sharePerCaller: () => 4, maxWaiting: 3, maxWaitingPerShare: 2, maxWaitingPerKey: 2 });
    // Everything but the seal reserve is held; three requests of another kind wait for room.
    const holder = await ask('z', { units: 3 });
    const queued = [ask('a'), ask('a'), ask('b')];
    for (const p of queued) p.catch(() => undefined);
    await flush();
    expect(gate.inFlight()).toEqual({ held: 3, waiting: 3 });
    // The list is full, and so are a's share and key: a seal request of a's fits the reserve, and is granted.
    const seal = await ask('a', { cls: 'seal' });
    expect(gate.inFlight()).toEqual({ held: 4, waiting: 3 });
    // One that would wait is still refused at once, and the list stays as it was.
    await expect(ask('c')).rejects.toBeInstanceOf(Busy);
    await expect(ask('a')).rejects.toBeInstanceOf(Busy);
    expect(gate.inFlight()).toEqual({ held: 4, waiting: 3 });
    seal.release();
    holder.release();
    for (const p of queued) (await p).release();
    expect(gate.inFlight()).toEqual({ held: 0, waiting: 0 });
  });

  it("`rankByShare`: a party's fresh callers, queued first, do not stand ahead of another party's caller each time the party holds nothing", async () => {
    const run = async (rankByShare: boolean) => {
      make({ capacity: () => 1, reserved: () => ({}), sharePerCaller: () => 1, rankByShare });
      granted.length = 0;
      const first = await ask('a0', { share: 'A', name: 'a0' });
      const all = [1, 2, 3].map((i) => ask(`a${i}`, { share: 'A', name: `a${i}`, queueMs: 60_000 }));
      all.push(ask('b', { share: 'B', name: 'b', queueMs: 60_000 }));
      await vi.advanceTimersByTimeAsync(1000);
      first.release();
      await flush();
      const next = granted[1];
      // Each holding is given back as it is granted, until all have run.
      for (const p of all) void p.then((h) => h.release());
      await Promise.all(all);
      return next;
    };
    // Ranked by caller alone, A's fresh callers (asking first) go ahead each time A holds nothing.
    expect(await run(false)).toBe('a1');
    // Ranked by party first: b is next, A having used the unit for a second.
    expect(await run(true)).toBe('b');
  });

  it('a holding gives back once, and a resize after that changes nothing', async () => {
    const held: FairGateHolding = await ask('a', { units: 2 });
    held.release();
    held.release();
    held.resize(3);
    expect(held.units).toBe(0);
    expect(gate.inFlight()).toEqual({ held: 0, waiting: 0 });
  });
});

describe('fairGate: room is kept for a request that smaller ones keep passing', () => {
  // The resident-bytes shape: six units, one kept for seals, a share of three.
  const SIX = { capacity: () => 6, reserved: () => ({ seal: 1 }), sharePerCaller: () => 3 } as const;

  /** Units the cyclers have given back. */
  let releases = 0;
  /** `key` holds one unit for `holdMs`, gives it back and asks again at once, until `stop()`; returns its grant count. */
  function cycle(key: string, holdMs: number, startAfterMs = 0) {
    let running = true;
    const count = { grants: 0, stop: () => (running = false) };
    void (async () => {
      await new Promise((r) => setTimeout(r, startAfterMs));
      while (running) {
        const held = await gate.acquire({ key, cls: 'other', units: 1, queueMs: 60_000 }).catch(() => null);
        if (!held) continue;
        count.grants++;
        await new Promise((r) => setTimeout(r, holdMs));
        releases++;
        held.release();
      }
    })();
    return count;
  }

  it('SECURITY: callers keeping one-unit requests cycling do not keep out a two- or three-unit request within its share (was: refused after its wait, every time)', async () => {
    make(SIX);
    // Five callers of three parties, one unit each, staggered: one comes free every 200 ms, and its caller asks again.
    const cyclers = [0, 1, 2, 3, 4].map((i) => cycle(`atk${i % 3}`, 1000, i * 200));
    await vi.advanceTimersByTimeAsync(5000);
    expect(gate.inFlight()).toEqual({ held: 5, waiting: 0 });
    for (const units of [2, 3, 2, 3]) {
      const asked = releases;
      let after: number | 'busy' | undefined;
      const want = gate.acquire({ key: 'victim', cls: 'other', units, queueMs: 2000 });
      void want.then(() => (after = releases - asked), () => (after = 'busy'));
      await vi.advanceTimersByTimeAsync(2000);
      // Passed once by the next one-unit request; after that, the room that comes free is kept for it:
      // one release to pass it, then one per unit it is short.
      expect(after, `${units} units`).toBeLessThanOrEqual(units + 1);
      (await want).release();
      await vi.advanceTimersByTimeAsync(1000);
    }
    // Room is no longer kept: the one-unit callers fill the five units again, and kept being served throughout.
    await vi.advanceTimersByTimeAsync(2000);
    expect(gate.inFlight()).toEqual({ held: 5, waiting: 0 });
    const before = cyclers.map((c) => c.grants);
    await vi.advanceTimersByTimeAsync(2000);
    expect(cyclers.every((c, i) => c.grants > before[i]!)).toBe(true);
    for (const c of cyclers) c.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(gate.inFlight()).toEqual({ held: 0, waiting: 0 });
  });

  it('the control: one smaller request is still let in ahead of a larger one that does not fit, and a seal out of its own reserve always is', async () => {
    make(SIX);
    const held = await Promise.all([1, 2, 3, 4].map((i) => ask(`h${i}`)));
    const large = ask('large', { units: 2, queueMs: 60_000 });
    // The first smaller one fits and is granted: the larger one is passed once.
    const small = await ask('small');
    // From now on room is kept for the larger one, but not the seals' reserve, which it can never have.
    const seal = await ask('sealer', { cls: 'seal' });
    const next = ask('next', { queueMs: 60_000 });
    held[0]!.release();
    await flush();
    expect(granted).not.toContain('next');
    held[1]!.release();
    await flush();
    expect(granted.slice(-1)).toEqual(['large']);
    (await large).release();
    (await next).release();
    for (const h of [...held.slice(2), small, seal]) h.release();
  });

  it('keeps no room for a request larger than a share (asked by a caller that holds nothing), so it cannot hold the rest idle', async () => {
    make(SIX);
    const cyclers = [0, 1, 2, 3, 4].map((i) => cycle(`c${i}`, 1000, i * 200));
    await vi.advanceTimersByTimeAsync(5000);
    const outcome = gate.acquire({ key: 'big', cls: 'other', units: 5, queueMs: 3000 }).then(
      () => 'granted',
      (err: unknown) => err,
    );
    const before = cyclers.reduce((n, c) => n + c.grants, 0);
    await vi.advanceTimersByTimeAsync(3000);
    // The others were served all the while, and the five units were never left free for it.
    expect(cyclers.reduce((n, c) => n + c.grants, 0) - before).toBeGreaterThanOrEqual(14);
    expect(await outcome).toBeInstanceOf(Busy);
    for (const c of cyclers) c.stop();
    await vi.advanceTimersByTimeAsync(5000);
  });

  it('keeps room only while the request waits: once it is refused or withdrawn, what was kept goes to the others', async () => {
    make(SIX);
    const held = await Promise.all([1, 2, 3, 4, 5].map((i) => ask(`h${i}`)));
    const controller = new AbortController();
    const large = gate.acquire({ key: 'large', cls: 'other', units: 3, queueMs: 60_000, signal: controller.signal });
    large.catch(() => undefined);
    held[0]!.release();
    const small = await ask('small');
    // Passed once: room is kept for it now, and the next unit given back stays free.
    const later = ask('later', { queueMs: 60_000 });
    held[1]!.release();
    await flush();
    expect(gate.inFlight()).toEqual({ held: 4, waiting: 2 });
    controller.abort();
    await expect(large).rejects.toBeInstanceOf(Busy);
    (await later).release();
    for (const h of [...held.slice(2), small]) h.release();
    expect(gate.inFlight()).toEqual({ held: 0, waiting: 0 });
  });
});
