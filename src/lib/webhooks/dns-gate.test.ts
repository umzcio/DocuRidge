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

import { caresLookup, saveTimeResolver, webhookResolver, _dnsGateStats } from './dns-gate';
import { WEBHOOK_DNS_GATE_WAIT_MS, WEBHOOK_DNS_TIMEOUT_MS, WEBHOOK_DNS_TRIES } from './limits';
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

    const clock = { pause: vi.fn(), resume: vi.fn() };
    const waiting = webhookResolver('org_c', never(), { systemLookup: lookup, clock });
    const started = Date.now();
    await expect(waiting.resolve('internal.example.com')).rejects.toThrow(/resolver busy/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(WEBHOOK_DNS_GATE_WAIT_MS - 50);
    expect(waiting.starved()).toBe(true);
    expect(clock.pause).toHaveBeenCalledTimes(1);
    expect(clock.resume).toHaveBeenCalledTimes(1);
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
