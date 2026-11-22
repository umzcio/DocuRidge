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

  it('holds one caller to its share, and lets a caller that holds nothing have one request of any size', async () => {
    make({ capacity: () => 10, reserved: () => ({}), sharePerCaller: () => 4 });
    // Larger than the share: granted, since the caller holds nothing.
    const big = await ask('a', { units: 6 });
    const more = ask('a', { units: 1 });
    await flush();
    expect(gate.inFlight()).toEqual({ held: 6, waiting: 1 });
    // Another caller has the rest.
    const b = await ask('b', { units: 4 });
    big.resize(3);
    (await more).release();
    b.release();
    big.release();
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
    // The same caller's other kind of work has a share of its own.
    const seal = await ask('org', { share: 'seal\norg', cls: 'seal' });
    const second = ask('org', { share: 'other\norg', name: 'second' });
    await flush();
    expect(granted).not.toContain('second');
    upload.release();
    (await second).release();
    seal.release();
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
