import { describe, it, expect, vi, beforeEach } from 'vitest';

const cares = vi.hoisted(() => ({
  instances: [] as Array<{ options: unknown; cancelled: boolean; settle4: (v: unknown) => void; fail4: (e: unknown) => void; settle6: (v: unknown) => void; fail6: (e: unknown) => void }>,
  systemLookup: vi.fn(),
}));
vi.mock('node:dns/promises', () => {
  class Resolver {
    private record: (typeof cares.instances)[number];
    private p4: Promise<string[]>;
    private p6: Promise<string[]>;
    constructor(options: unknown) {
      const record = { options, cancelled: false } as (typeof cares.instances)[number];
      this.p4 = new Promise((resolve, reject) => { record.settle4 = resolve as never; record.fail4 = reject; });
      this.p6 = new Promise((resolve, reject) => { record.settle6 = resolve as never; record.fail6 = reject; });
      this.record = record;
      cares.instances.push(record);
    }
    resolve4() { return this.p4; }
    resolve6() { return this.p6; }
    cancel() {
      this.record.cancelled = true;
      const cancelled = Object.assign(new Error('cancelled'), { code: 'ECANCELLED' });
      this.record.fail4(cancelled);
      this.record.fail6(cancelled);
    }
  }
  return { lookup: cares.systemLookup, Resolver, default: { lookup: cares.systemLookup, Resolver } };
});

import {
  caresLookup,
  saveTimeResolver,
  webhookResolver,
  _clearWebhookDnsCache,
  _dnsGateStats,
  _webhookDnsCacheStats,
} from './dns-gate';
import {
  WEBHOOK_DNS_AAAA_GRACE_MS,
  WEBHOOK_DNS_CACHE_ENTRIES,
  WEBHOOK_DNS_CACHE_MS,
  WEBHOOK_DNS_CACHE_SWEEP_MS,
  WEBHOOK_DNS_MAX_ADDRESSES,
  WEBHOOK_DNS_GATE_WAIT_MS,
  WEBHOOK_DNS_TIMEOUT_MS,
  WEBHOOK_DNS_TRIES,
} from './limits';
import type { ResolvedAddress } from '../net/outbound';

const ANSWER: ResolvedAddress[] = [{ address: '93.184.215.14', family: 4 }];
const NODATA = () => Object.assign(new Error('ENODATA'), { code: 'ENODATA' });

/** A lookup the test settles by hand, like a `getaddrinfo` call that has not returned yet. */
function slowLookup() {
  const settle: Array<(answer: ResolvedAddress[]) => void> = [];
  const lookup = vi.fn((_hostname: string) => new Promise<ResolvedAddress[]>((resolve) => settle.push(resolve)));
  return { lookup, settle };
}

const tick = () => new Promise((r) => setImmediate(r));
const never = () => new AbortController().signal;

beforeEach(() => {
  cares.instances.length = 0;
  cares.systemLookup.mockReset();
  process.env.WEBHOOK_ALLOWED_INTERNAL_HOSTS = 'internal.example.com,other.example.com';
  _clearWebhookDnsCache();
  vi.restoreAllMocks();
});

describe('caresLookup — names off the allowlist', () => {
  it('asks a resolver of its own with a real timeout, and answers with both families', async () => {
    const result = caresLookup('hooks.example.com', never());
    expect(cares.instances).toHaveLength(1);
    expect(cares.instances[0]!.options).toEqual({ timeout: WEBHOOK_DNS_TIMEOUT_MS, tries: WEBHOOK_DNS_TRIES });
    cares.instances[0]!.settle4(['93.184.215.14']);
    cares.instances[0]!.settle6(['2606:2800:21f:cb07:6820:80da:af6b:8b2c']);
    await expect(result).resolves.toEqual([
      { address: '93.184.215.14', family: 4 },
      { address: '2606:2800:21f:cb07:6820:80da:af6b:8b2c', family: 6 },
    ]);
  });

  it('answers with the family that resolved when the other has no record', async () => {
    const result = caresLookup('v4only.example.com', never());
    cares.instances[0]!.settle4(['93.184.215.14']);
    cares.instances[0]!.fail6(NODATA());
    await expect(result).resolves.toEqual(ANSWER);
  });

  it('SECURITY: does not wait for a slow AAAA answer once the A answer is in', async () => {
    const started = Date.now();
    const result = caresLookup('slow-v6.example.com', never());
    cares.instances[0]!.settle4(['93.184.215.14']);
    // The AAAA query is never answered: was, the lookup lasted until its last retry timed out.
    await expect(result).resolves.toEqual(ANSWER);
    expect(Date.now() - started).toBeLessThan(WEBHOOK_DNS_AAAA_GRACE_MS + 400);
    // And the query left behind is cancelled, not left to run out its retries.
    expect(cares.instances[0]!.cancelled).toBe(true);
  });

  it('waits for AAAA when there is no A record', async () => {
    const result = caresLookup('v6only.example.com', never());
    cares.instances[0]!.fail4(NODATA());
    await new Promise((r) => setTimeout(r, WEBHOOK_DNS_AAAA_GRACE_MS + 30));
    cares.instances[0]!.settle6(['2606:2800:21f:cb07:6820:80da:af6b:8b2c']);
    await expect(result).resolves.toEqual([{ address: '2606:2800:21f:cb07:6820:80da:af6b:8b2c', family: 6 }]);
  });

  it('fails when neither family resolves', async () => {
    const result = caresLookup('nowhere.example.com', never());
    cares.instances[0]!.fail4(NODATA());
    cares.instances[0]!.fail6(NODATA());
    await expect(result).rejects.toMatchObject({ code: 'ENODATA' });
  });

  it('SECURITY: is cancelled the moment its caller\'s deadline passes, leaving nothing running', async () => {
    const deadline = new AbortController();
    const result = caresLookup('slow.example.com', deadline.signal);
    expect(cares.instances[0]!.cancelled).toBe(false);
    deadline.abort();
    await expect(result).rejects.toMatchObject({ code: 'ECANCELLED' });
    expect(cares.instances[0]!.cancelled).toBe(true);
  });

  // Was: cancelling failed only the query still pending, and the lookup went
  // on to answer with the family already in. Its caller had given up, so that
  // answer reached a delivery that had already ended (see dispatch-contention).
  it('SECURITY: aborted with the AAAA answer in and the A query pending, it fails rather than answer with AAAA', async () => {
    const deadline = new AbortController();
    const result = caresLookup('v6-in.example.com', deadline.signal);
    cares.instances[0]!.settle6(['2606:2800:21f:cb07:6820:80da:af6b:8b2c']);
    await tick();
    deadline.abort();
    await expect(result).rejects.toMatchObject({ code: 'ECANCELLED' });
    expect(cares.instances[0]!.cancelled).toBe(true);
  });

  it('SECURITY: aborted with the A answer in, during the AAAA grace wait, it fails rather than answer with A', async () => {
    const deadline = new AbortController();
    const result = caresLookup('v4-in.example.com', deadline.signal);
    cares.instances[0]!.settle4(['93.184.215.14']);
    await tick();
    deadline.abort();
    await expect(result).rejects.toMatchObject({ code: 'ECANCELLED' });
  });
});

describe('webhookResolver', () => {
  it('SECURITY: a name off the allowlist never touches the system resolver or its gate, however many are in flight', async () => {
    const publicLookup = vi.fn(() => new Promise<ResolvedAddress[]>(() => undefined));
    for (let i = 0; i < 50; i++) {
      void webhookResolver('org_a', never(), { publicLookup }).resolve(`slow${i}.example.com`);
    }
    await tick();
    expect(publicLookup).toHaveBeenCalledTimes(50);
    expect(cares.systemLookup).not.toHaveBeenCalled();
    expect(_dnsGateStats()).toEqual({ active: 0, waiting: 0 });
  });

  it('SECURITY: allowlisted names run at most two system lookups for the process and one per org', async () => {
    const { lookup, settle } = slowLookup();
    const resolve = (orgId: string, host: string) => webhookResolver(orgId, never(), { systemLookup: lookup }).resolve(host);
    const a1 = resolve('org_a', 'internal.example.com');
    const a2 = resolve('org_a', 'other.example.com');
    const b1 = resolve('org_b', 'internal.example.com');
    const c1 = resolve('org_c', 'internal.example.com');
    await tick();

    // org_a's second lookup waits behind its first; org_b takes the other slot; org_c waits.
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(_dnsGateStats()).toEqual({ active: 2, waiting: 2 });

    settle[0]!(ANSWER);
    await expect(a1).resolves.toEqual(ANSWER);
    await tick();
    expect(lookup).toHaveBeenCalledTimes(3);

    settle[1]!(ANSWER);
    settle[2]!(ANSWER);
    await Promise.all([a2, b1]);
    await tick();
    settle[3]!(ANSWER);
    await expect(c1).resolves.toEqual(ANSWER);
    await tick();
    expect(_dnsGateStats()).toEqual({ active: 0, waiting: 0 });
  });

  it('SECURITY: a system lookup its caller gave up on keeps its slot until it really returns', async () => {
    const { lookup, settle } = slowLookup();
    const gaveUp = new AbortController();
    const abandoned = webhookResolver('org_a', gaveUp.signal, { systemLookup: lookup }).resolve('internal.example.com');
    void webhookResolver('org_b', never(), { systemLookup: lookup }).resolve('internal.example.com');
    await tick();
    gaveUp.abort();
    await expect(abandoned).rejects.toThrow(/abandoned/);
    expect(_dnsGateStats()).toEqual({ active: 2, waiting: 0 });

    settle[0]!(ANSWER);
    settle[1]!(ANSWER);
    await tick();
    expect(_dnsGateStats()).toEqual({ active: 0, waiting: 0 });
  });

  it('SECURITY: stops the receiver\'s clock while waiting for a slot, and reports starvation after the gate\'s own wait', async () => {
    const { lookup, settle } = slowLookup();
    void webhookResolver('org_a', never(), { systemLookup: lookup }).resolve('internal.example.com');
    void webhookResolver('org_b', never(), { systemLookup: lookup }).resolve('internal.example.com');
    await tick();

    const clock = { pause: vi.fn(), resume: vi.fn(), resolved: vi.fn() };
    const waiting = webhookResolver('org_c', never(), { systemLookup: lookup, clock });
    const started = Date.now();
    await expect(waiting.resolve('internal.example.com')).rejects.toThrow(/resolver busy/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(WEBHOOK_DNS_GATE_WAIT_MS - 50);
    expect(waiting.starved()).toBe(true);
    expect(clock.pause).toHaveBeenCalledTimes(1);
    expect(clock.resume).toHaveBeenCalledTimes(1);
    expect(clock.resolved).not.toHaveBeenCalled();
    // It never started a lookup of its own.
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(_dnsGateStats()).toEqual({ active: 2, waiting: 0 });

    settle[0]!(ANSWER);
    settle[1]!(ANSWER);
    await tick();
  }, 10_000);

  it('frees the slot when the system lookup fails, and reports the failure, not starvation', async () => {
    const lookup = vi.fn(async () => {
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    });
    const gated = webhookResolver('org_a', never(), { systemLookup: lookup });
    await expect(gated.resolve('internal.example.com')).rejects.toThrow('ENOTFOUND');
    expect(gated.starved()).toBe(false);
    await tick();
    expect(_dnsGateStats()).toEqual({ active: 0, waiting: 0 });
  });
});

describe('webhookResolver — the receiver\'s clock', () => {
  it('is told when the name is resolved, on both paths, so the connection attempt is what gets timed', async () => {
    const clock = { pause: vi.fn(), resume: vi.fn(), resolved: vi.fn() };
    const publicLookup = vi.fn(async () => ANSWER);
    await webhookResolver('org_a', never(), { publicLookup, clock }).resolve('hooks.example.com');
    expect(clock.resolved).toHaveBeenCalledTimes(1);
    expect(clock.pause).not.toHaveBeenCalled(); // nothing shared to wait for on the public path

    const systemLookup = vi.fn(async () => ANSWER);
    await webhookResolver('org_a', never(), { systemLookup, clock }).resolve('internal.example.com');
    expect(clock.resolved).toHaveBeenCalledTimes(2);
    expect(clock.pause).toHaveBeenCalledTimes(1);
    expect(clock.resume).toHaveBeenCalledTimes(1);
  });

  it('is not told so when the lookup fails', async () => {
    const clock = { pause: vi.fn(), resume: vi.fn(), resolved: vi.fn() };
    const publicLookup = vi.fn(async () => {
      throw NODATA();
    });
    await expect(webhookResolver('org_a', never(), { publicLookup, clock }).resolve('nowhere.example.com')).rejects.toBeTruthy();
    expect(clock.resolved).not.toHaveBeenCalled();
  });

  it('SECURITY: is not told so, and nothing is kept, when the answer comes after its caller gave up', async () => {
    const clock = { pause: vi.fn(), resume: vi.fn(), resolved: vi.fn() };
    const gaveUp = new AbortController();
    let answer!: (a: ResolvedAddress[]) => void;
    // A lookup that ignores the signal and answers anyway.
    const publicLookup = vi.fn(() => new Promise<ResolvedAddress[]>((resolve) => (answer = resolve)));
    const result = webhookResolver('org_a', gaveUp.signal, { publicLookup, clock }).resolve('late.example.com');
    await tick();
    gaveUp.abort();
    answer(ANSWER);
    await expect(result).rejects.toThrow(/cancelled/);
    expect(clock.resolved).not.toHaveBeenCalled();
    // Not cached either: the next delivery asks again.
    await webhookResolver('org_a', never(), { publicLookup: vi.fn(async () => ANSWER), clock }).resolve('late.example.com');
    expect(clock.resolved).toHaveBeenCalledTimes(1);
    expect(publicLookup).toHaveBeenCalledTimes(1);
  });

  it('SECURITY: the same on the gated system path, and for a cached answer', async () => {
    const clock = { pause: vi.fn(), resume: vi.fn(), resolved: vi.fn() };
    const gone = new AbortController();
    gone.abort();
    await expect(webhookResolver('org_a', gone.signal, { systemLookup: vi.fn(async () => ANSWER), clock }).resolve('internal.example.com')).rejects.toBeTruthy();
    await webhookResolver('org_a', never(), { publicLookup: vi.fn(async () => ANSWER) }).resolve('cached.example.com');
    await expect(webhookResolver('org_a', gone.signal, { clock }).resolve('cached.example.com')).rejects.toThrow(/cancelled/);
    expect(clock.resolved).not.toHaveBeenCalled();
  });
});

describe('webhookResolver — the cache of public answers', () => {
  const INTERNAL: ResolvedAddress[] = [{ address: '10.0.0.5', family: 4 }];
  const resolveWith = (publicLookup: (h: string, s: AbortSignal) => Promise<ResolvedAddress[]>, host: string) =>
    webhookResolver('org_a', never(), { publicLookup }).resolve(host);

  it('reuses an all-public answer for a minute, for every org, and then asks again', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const publicLookup = vi.fn(async () => ANSWER);
    await expect(resolveWith(publicLookup, 'hooks.example.com')).resolves.toEqual(ANSWER);
    await expect(webhookResolver('org_b', never(), { publicLookup }).resolve('hooks.example.com')).resolves.toEqual(ANSWER);
    now += WEBHOOK_DNS_CACHE_MS - 1;
    await resolveWith(publicLookup, 'hooks.example.com');
    expect(publicLookup).toHaveBeenCalledTimes(1);
    now += 1;
    await resolveWith(publicLookup, 'hooks.example.com');
    expect(publicLookup).toHaveBeenCalledTimes(2);
  });

  it('SECURITY: never stores an answer with a non-public address, so a refused name is looked up afresh every time', async () => {
    for (const answer of [INTERNAL, [...ANSWER, ...INTERNAL], [{ address: '::1', family: 6 as const }]]) {
      _clearWebhookDnsCache();
      const publicLookup = vi.fn(async () => answer);
      await expect(resolveWith(publicLookup, 'rebind.example.com')).resolves.toEqual(answer);
      await resolveWith(publicLookup, 'rebind.example.com');
      expect(publicLookup).toHaveBeenCalledTimes(2);
    }
  });

  it('SECURITY: a name rebound to an internal address is refused from the first lookup after its entry expires', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let answer = ANSWER;
    const publicLookup = vi.fn(async () => answer);
    await resolveWith(publicLookup, 'rebind.example.com');
    answer = INTERNAL;
    // While cached, what comes back is still the public address that was checked: the socket is pinned to that.
    await expect(resolveWith(publicLookup, 'rebind.example.com')).resolves.toEqual(ANSWER);
    now += WEBHOOK_DNS_CACHE_MS;
    // After expiry the internal answer is what `guardedFetch` gets to refuse, and it is not kept.
    await expect(resolveWith(publicLookup, 'rebind.example.com')).resolves.toEqual(INTERNAL);
    await expect(resolveWith(publicLookup, 'rebind.example.com')).resolves.toEqual(INTERNAL);
    expect(publicLookup).toHaveBeenCalledTimes(3);
  });

  it('a caller cannot alter what the next caller gets', async () => {
    const publicLookup = vi.fn(async () => ANSWER.map((a) => ({ ...a })));
    const first = await resolveWith(publicLookup, 'hooks.example.com');
    first[0]!.address = '10.0.0.5';
    first.push({ address: '127.0.0.1', family: 4 });
    await expect(resolveWith(publicLookup, 'hooks.example.com')).resolves.toEqual(ANSWER);
  });

  it('does not store failures', async () => {
    const publicLookup = vi.fn(async () => {
      throw NODATA();
    });
    await expect(resolveWith(publicLookup, 'nowhere.example.com')).rejects.toBeTruthy();
    await expect(resolveWith(publicLookup, 'nowhere.example.com')).rejects.toBeTruthy();
    expect(publicLookup).toHaveBeenCalledTimes(2);
  });

  it('SECURITY: never caches an allowlisted name (it is exempt from the address check)', async () => {
    const systemLookup = vi.fn(async () => ANSWER);
    for (let i = 0; i < 3; i++) {
      await webhookResolver('org_a', never(), { systemLookup }).resolve('internal.example.com');
    }
    expect(systemLookup).toHaveBeenCalledTimes(3);
  });

  it('holds a bounded number of names', async () => {
    const publicLookup = vi.fn(async () => ANSWER);
    for (let i = 0; i <= WEBHOOK_DNS_CACHE_ENTRIES; i++) await resolveWith(publicLookup, `h${i}.example.com`);
    expect(publicLookup).toHaveBeenCalledTimes(WEBHOOK_DNS_CACHE_ENTRIES + 1);
    // The oldest was dropped to make room; the newest is still there.
    await resolveWith(publicLookup, `h${WEBHOOK_DNS_CACHE_ENTRIES}.example.com`);
    expect(publicLookup).toHaveBeenCalledTimes(WEBHOOK_DNS_CACHE_ENTRIES + 1);
    await resolveWith(publicLookup, 'h0.example.com');
    expect(publicLookup).toHaveBeenCalledTimes(WEBHOOK_DNS_CACHE_ENTRIES + 2);
  });

  /** `count` distinct public addresses, IPv4 then IPv6, as a name's owner can publish. */
  function huge(count: number): ResolvedAddress[] {
    return Array.from({ length: count }, (_, i) =>
      i % 2 === 0
        ? { address: `93.184.${(i >> 8) & 255}.${i & 255}`, family: 4 as const }
        : { address: `2606:2800:21f:cb07::${i.toString(16)}`, family: 6 as const },
    );
  }

  it('SECURITY: takes at most a fixed number of addresses from one answer, the same ones every time, and stores no more', async () => {
    const answer = huge(5000);
    const publicLookup = vi.fn(async () => answer.map((a) => ({ ...a })));
    // Was: all 5000 returned, vetted, pinned and cached.
    const first = await resolveWith(publicLookup, 'wide.example.com');
    expect(first).toEqual(answer.slice(0, WEBHOOK_DNS_MAX_ADDRESSES));
    expect(_webhookDnsCacheStats()).toEqual({ entries: 1, addresses: WEBHOOK_DNS_MAX_ADDRESSES });
    // From the cache: the same, still within the ceiling.
    await expect(resolveWith(publicLookup, 'wide.example.com')).resolves.toEqual(first);
    expect(publicLookup).toHaveBeenCalledTimes(1);

    // Many such names: what the cache holds follows from the two constants.
    for (let i = 0; i < 50; i++) await resolveWith(publicLookup, `wide${i}.example.com`);
    const stats = _webhookDnsCacheStats();
    expect(stats.addresses).toBe(stats.entries * WEBHOOK_DNS_MAX_ADDRESSES);
    expect(stats.addresses).toBeLessThanOrEqual(WEBHOOK_DNS_CACHE_ENTRIES * WEBHOOK_DNS_MAX_ADDRESSES);
  });

  it('the ceiling applies to an allowlisted name too; an ordinary answer is untouched', async () => {
    const systemLookup = vi.fn(async () => huge(300));
    await expect(webhookResolver('org_a', never(), { systemLookup }).resolve('internal.example.com')).resolves.toHaveLength(
      WEBHOOK_DNS_MAX_ADDRESSES,
    );
    const two = huge(2);
    await expect(resolveWith(vi.fn(async () => two), 'two.example.com')).resolves.toEqual(two);
  });

  it('SECURITY: expired entries are swept within a bounded time even if their names are never looked up again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      _clearWebhookDnsCache();
      const publicLookup = vi.fn(async () => ANSWER);
      for (let i = 0; i < 20; i++) await resolveWith(publicLookup, `gone${i}.example.com`);
      await vi.advanceTimersByTimeAsync(WEBHOOK_DNS_CACHE_MS / 2);
      for (let i = 0; i < 5; i++) await resolveWith(publicLookup, `later${i}.example.com`);
      expect(_webhookDnsCacheStats().entries).toBe(25);

      // Was: all 20 kept until the same names were looked up again or 2000 newer ones arrived.
      await vi.advanceTimersByTimeAsync(WEBHOOK_DNS_CACHE_MS / 2 + WEBHOOK_DNS_CACHE_SWEEP_MS);
      expect(_webhookDnsCacheStats().entries).toBe(5);
      await vi.advanceTimersByTimeAsync(WEBHOOK_DNS_CACHE_MS / 2);
      expect(_webhookDnsCacheStats()).toEqual({ entries: 0, addresses: 0 });
      // With nothing left there is nothing more to sweep.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      _clearWebhookDnsCache();
      vi.useRealTimers();
    }
  });
});

describe('saveTimeResolver', () => {
  it('resolves a public name through c-ares, not the system resolver', async () => {
    const result = saveTimeResolver('org_a')('hooks.example.com');
    await tick();
    cares.instances[0]!.settle4(['93.184.215.14']);
    cares.instances[0]!.fail6(NODATA());
    await expect(result).resolves.toEqual(ANSWER);
    expect(cares.systemLookup).not.toHaveBeenCalled();
  });
});
