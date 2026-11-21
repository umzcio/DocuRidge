import { describe, it, expect, vi } from 'vitest';
import { gatedResolver, _dnsGateStats } from './dns-gate';
import type { ResolvedAddress } from '../net/outbound';

const ANSWER: ResolvedAddress[] = [{ address: '93.184.215.14', family: 4 }];

/** A lookup the test settles by hand, like a `getaddrinfo` call that has not returned yet. */
function slowLookup() {
  const settle: Array<(answer: ResolvedAddress[]) => void> = [];
  const lookup = vi.fn((_hostname: string) => new Promise<ResolvedAddress[]>((resolve) => settle.push(resolve)));
  return { lookup, settle };
}

const tick = () => new Promise((r) => setImmediate(r));

describe('gatedResolver', () => {
  it('SECURITY: runs at most two lookups for the process and one per org', async () => {
    const { lookup, settle } = slowLookup();
    const never = new AbortController().signal;
    const a1 = gatedResolver('org_a', never, lookup).resolve('a1.example.com');
    const a2 = gatedResolver('org_a', never, lookup).resolve('a2.example.com');
    const b1 = gatedResolver('org_b', never, lookup).resolve('b1.example.com');
    const c1 = gatedResolver('org_c', never, lookup).resolve('c1.example.com');
    await tick();

    // org_a's second lookup waits behind its first; org_b takes the other slot; org_c waits.
    expect(lookup.mock.calls.map(([h]) => h)).toEqual(['a1.example.com', 'b1.example.com']);
    expect(_dnsGateStats()).toEqual({ active: 2, waiting: 2 });

    settle[0]!(ANSWER);
    await expect(a1).resolves.toEqual(ANSWER);
    await tick();
    expect(lookup.mock.calls.map(([h]) => h)).toEqual(['a1.example.com', 'b1.example.com', 'a2.example.com']);

    settle[1]!(ANSWER);
    settle[2]!(ANSWER);
    await Promise.all([a2, b1]);
    await tick();
    settle[3]!(ANSWER);
    await expect(c1).resolves.toEqual(ANSWER);
    await tick();
    expect(_dnsGateStats()).toEqual({ active: 0, waiting: 0 });
  });

  it('SECURITY: a lookup its delivery gave up on keeps its slot until it really returns', async () => {
    const { lookup, settle } = slowLookup();
    const never = new AbortController().signal;
    // Two deliveries start lookups and then time out; nothing can cancel getaddrinfo.
    void gatedResolver('org_a', never, lookup).resolve('slow1.example.com');
    void gatedResolver('org_b', never, lookup).resolve('slow2.example.com');
    await tick();

    const deadline = new AbortController();
    const waiting = gatedResolver('org_c', deadline.signal, lookup);
    const result = waiting.resolve('victim.example.com');
    await tick();
    expect(lookup).toHaveBeenCalledTimes(2);

    // Its own deadline passes while still waiting: it fails without ever starting a lookup.
    deadline.abort();
    await expect(result).rejects.toThrow(/resolver busy/);
    expect(waiting.starved()).toBe(true);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(_dnsGateStats()).toEqual({ active: 2, waiting: 0 });

    settle[0]!(ANSWER);
    settle[1]!(ANSWER);
    await tick();
    expect(_dnsGateStats()).toEqual({ active: 0, waiting: 0 });
  });

  it('frees the slot when the lookup fails, and reports the failure', async () => {
    const lookup = vi.fn(async () => {
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    });
    const gated = gatedResolver('org_a', new AbortController().signal, lookup);
    await expect(gated.resolve('nowhere.example.com')).rejects.toThrow('ENOTFOUND');
    expect(gated.starved()).toBe(false);
    await tick();
    expect(_dnsGateStats()).toEqual({ active: 0, waiting: 0 });
  });
});
