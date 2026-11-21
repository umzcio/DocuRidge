/**
 * What one set of tenants can do to another through the dispatcher.
 *
 * Time and the network belong to the test: fake timers drive every timer the
 * dispatcher sets, and `fetch` and the name lookups are replaced through
 * `_setWebhookTransport`. Nothing here depends on how busy the host is, the
 * limits are the production ones, and the figures asserted are exact.
 *
 * Receiver names are NOT on the allowlist, so resolution goes the way real
 * receivers' does: the c-ares path of `dns-gate.ts`, with its cache, through
 * the injected lookup. (The gated system resolver has its own tests below.)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({ findMany: vi.fn(), callCreate: vi.fn() }));
vi.mock('../prisma', () => ({
  prisma: {
    webhookSubscription: { findMany: mocks.findMany },
    webhookCall: { create: mocks.callCreate, findMany: async () => [], deleteMany: async () => ({ count: 0 }) },
  },
}));
vi.mock('../logger', () => ({ childLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn() }) }));

import {
  deliverWebhookEvent,
  dispatchWebhooks,
  _dropWebhookQueues,
  _resetWebhookHealth,
  _setWebhookTransport,
  _webhookOrgState,
  _webhookQueueStats,
  _webhookSubscriptionState,
} from './dispatch';
import { _clearWebhookDnsCache } from './dns-gate';
import type { ResolvedAddress } from '../net/outbound';
import {
  WEBHOOK_DELIVERY_TIMEOUT_MS,
  WEBHOOK_DNS_CACHE_MS,
  WEBHOOK_DNS_GATE_WAIT_MS,
  WEBHOOK_EVENT_MAX_BYTES,
  WEBHOOK_GLOBAL_QUEUE_BYTES,
  WEBHOOK_GLOBAL_QUEUE_EVENTS,
  WEBHOOK_NOTE_INTERVAL_MS,
  WEBHOOK_ORG_OVERRUN_DECAY_MS,
  WEBHOOK_ORG_QUEUE_EVENTS,
  WEBHOOK_ORG_SLOW_BACKLOG,
  WEBHOOK_ORG_SLOW_CONCURRENCY,
  WEBHOOK_QUICK_CONCURRENCY,
  WEBHOOK_QUICK_DNS_MS,
  WEBHOOK_QUICK_MS,
  WEBHOOK_SLOW_CONCURRENCY,
  WEBHOOK_STRUCK_AT,
  WEBHOOK_STRUCK_QUICK_SLOTS,
  WEBHOOK_SUB_OVERRUN_DECAY_MS,
  WEBHOOK_SUSPEND_AFTER_FAILURES,
} from './limits';

// ─── The simulated world ────────────────────────────────────────────────

type Delay = number | 'never';
interface Behaviour {
  /** How long the name takes to resolve (c-ares path, or system lookup for an allowlisted name). */
  dns?: Delay;
  /** How long after the connection attempt starts the receiver answers. */
  answer: Delay;
  status?: number;
}

/** Receivers are named `<n>.<org>.example.com`; behaviour is chosen by org and subscription number. */
let behaviour: (org: string, sub: number) => Behaviour;
const requests: Array<{ org: string; sub: number; at: number; deliveryId: string }> = [];
const lookups: string[] = [];
let slowLaneSeen = 0;

const PUBLIC: ResolvedAddress[] = [{ address: '93.184.215.14', family: 4 }];

function partsOf(hostname: string): { org: string; sub: number } {
  const [sub, org] = hostname.split('.');
  return { org: org!, sub: Number(sub) };
}

/** Resolve after `delay` of fake time, or reject when `signal` aborts. */
function after(delay: Delay, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('aborted'));
    let timer: NodeJS.Timeout | undefined;
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (delay === 'never') return;
    const done = () => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    if (delay === 0) done();
    else timer = setTimeout(done, delay);
  });
}

async function lookup(hostname: string, signal: AbortSignal): Promise<ResolvedAddress[]> {
  lookups.push(hostname);
  const { org, sub } = partsOf(hostname);
  await after(behaviour(org, sub).dns ?? 0, signal);
  return PUBLIC.map((a) => ({ ...a }));
}

/** Shaped like `guardedFetch`: resolve the name (unless the caller stops waiting), then the request. */
const fakeFetch: Parameters<typeof _setWebhookTransport>[0] extends infer T
  ? T extends { fetch: infer F } ? F : never
  : never = async (raw, init, opts) => {
  const signal = init.signal!;
  const { hostname } = new URL(raw);
  await Promise.race([
    opts!.resolve!(hostname),
    new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })),
  ]);
  const { org, sub } = partsOf(hostname);
  const headers = init.headers as Record<string, string>;
  requests.push({ org, sub, at: Date.now(), deliveryId: headers['x-docuridge-delivery']! });
  const how = behaviour(org, sub);
  await after(how.answer, signal);
  return new Response(null, { status: how.status ?? 200 });
};

function subsOf(orgId: string, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `${orgId}_sub_${i}`,
    url: `https://${i}.${orgId}.example.com/hook`,
    secret: 'shh',
    events: [] as string[],
  }));
}

/** How many subscriptions an org has: by default `perOrg`, or what `special` says for its name's prefix. */
function orgsHold(perOrg: number, special: Record<string, number> = {}) {
  mocks.findMany.mockImplementation(async (args: { where: { orgId: string }; take?: number }) => {
    const prefix = Object.keys(special).find((p) => args.where.orgId.startsWith(p));
    return subsOf(args.where.orgId, prefix ? special[prefix]! : perOrg).slice(0, args.take);
  });
}

function eventFor(orgId: string, n = 0, padding = 0) {
  return {
    type: 'envelope.sent',
    envelopeId: `env_${n}`,
    orgId,
    occurredAt: new Date('2026-01-01T00:00:00Z'),
    data: padding > 0 ? { pad: 'x'.repeat(padding) } : undefined,
  };
}

/** History rows of the subscriptions whose id starts with `prefix`: the error text, or the status. */
function historyOf(prefix: string): Array<string | number | null> {
  return mocks.callCreate.mock.calls
    .map(([arg]) => (arg as { data: { subscriptionId: string; payload: { error?: string }; responseStatus: number | null } }).data)
    .filter((data) => data.subscriptionId.startsWith(prefix))
    .map((data) => data.payload.error ?? data.responseStatus);
}

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** Run fake time forward until `event` has been dealt with; returns how long that took, in fake ms. */
async function timeToDeliver(event: ReturnType<typeof eventFor>): Promise<number> {
  const started = Date.now();
  let ended = -1;
  void deliverWebhookEvent(event).then(() => (ended = Date.now()));
  for (let steps = 0; ended < 0; steps++) {
    if (steps > 2_000_000 || vi.getTimerCount() === 0) throw new Error('event never finished');
    await vi.advanceTimersToNextTimerAsync();
  }
  return ended - started;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'Date', 'performance'] });
  vi.setSystemTime(new Date('2026-03-01T00:00:00Z'));
  requests.length = 0;
  lookups.length = 0;
  slowLaneSeen = 0;
  behaviour = () => ({ answer: 30 });
  mocks.findMany.mockReset();
  mocks.callCreate.mockReset().mockResolvedValue({});
  delete process.env.WEBHOOK_ALLOWED_INTERNAL_HOSTS;
  delete process.env.WEBHOOK_MAX_SUBSCRIPTIONS_PER_ORG;
  _resetWebhookHealth();
  _clearWebhookDnsCache();
  _setWebhookTransport({ fetch: fakeFetch, publicLookup: lookup });
});

afterEach(async () => {
  _dropWebhookQueues();
  // Whatever is in flight ends by its deadline at the latest.
  await advance(2 * WEBHOOK_DELIVERY_TIMEOUT_MS + WEBHOOK_DNS_GATE_WAIT_MS);
  expect(_webhookQueueStats()).toMatchObject({ active: 0, queuedEvents: 0, queuedBytes: 0, orgs: 0 });
  _setWebhookTransport(null);
  vi.useRealTimers();
});

/** A well-behaved org: 10 subscriptions answering in 30 ms, two at a time, so 150 ms an event when nothing is in its way. */
const VICTIM_SUBS = 10;
const VICTIM_ALONE_MS = 150;

// ─── 1. The queue: room for an org that holds little, whatever form the rest is in ──

describe('SECURITY: the total is charged to the orgs that hold the work, in any form', () => {
  /**
   * `count` orgs, each with one subscription whose receiver answers 200 after
   * 4.9 s (so it is never suspended), moved to the slow lane, and each with a
   * full slow backlog: all of their work is queued deliveries, none of it
   * waiting events.
   */
  async function hostileOrgsWithFullBacklogs(prefix: string, count: number, padding = 0) {
    // Two events each: the subscription overruns twice and is delivered through the slow lane from then on.
    for (let round = 0; round < 2; round++) {
      for (let o = 0; o < count; o++) dispatchWebhooks(eventFor(`${prefix}${o}`, round));
    }
    // Until those have all been delivered (4 slow slots, 4.9 s each).
    for (let waited = 0; _webhookQueueStats().queuedEvents > 0; waited += 10_000) {
      if (waited > 2 * 60 * 60_000) throw new Error('setup never drained');
      await advance(10_000);
    }
    for (let o = 0; o < count; o++) expect(_webhookSubscriptionState(`${prefix}${o}_sub_0`).lane).toBe('slow');
    // Then exactly a backlog's worth each.
    for (let o = 0; o < count; o++) {
      for (let i = 0; i < WEBHOOK_ORG_SLOW_BACKLOG; i++) dispatchWebhooks(eventFor(`${prefix}${o}`, 10 + i, padding));
    }
    await advance(10);
  }

  it('420 orgs whose events all sit in slow-lane backlogs: an arriving org is let in and delivered to (the second review\'s reproduction)', async () => {
    orgsHold(1, { victim: VICTIM_SUBS });
    behaviour = (org) => (org.startsWith('evil') ? { answer: 4900 } : { answer: 30 });
    await hostileOrgsWithFullBacklogs('evil', 420);

    // 420 x 20 would be 8400: the total holds, and almost nothing is "waiting" in the old sense.
    const full = _webhookQueueStats();
    expect(full.queuedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);
    expect(full.waitingEvents).toBeLessThan(WEBHOOK_GLOBAL_QUEUE_EVENTS / 100);

    // Was: returned in 0.08 ms as dropped, no request, no history row.
    const took = await timeToDeliver(eventFor('victim', 0));
    expect(took).toBe(VICTIM_ALONE_MS);
    expect(requests.filter((r) => r.org === 'victim')).toHaveLength(VICTIM_SUBS);
    expect(historyOf('victim_')).toEqual(Array.from({ length: VICTIM_SUBS }, () => 200));
    expect(_webhookQueueStats().queuedEvents).toBeLessThanOrEqual(WEBHOOK_GLOBAL_QUEUE_EVENTS);

    // And it keeps getting in: 50 more, one after another, each at the speed of an org alone.
    for (let n = 1; n <= 50; n++) expect(await timeToDeliver(eventFor('victim', n))).toBe(VICTIM_ALONE_MS);
    expect(historyOf('victim_')).toEqual(Array.from({ length: 51 * VICTIM_SUBS }, () => 200));
  });

  it('420 orgs with full queues of waiting events: the same', async () => {
    orgsHold(1, { victim: VICTIM_SUBS });
    behaviour = (org) => (org.startsWith('evil') ? { answer: 4900 } : { answer: 30 });
    for (let o = 0; o < 420; o++) {
      for (let i = 0; i < WEBHOOK_ORG_QUEUE_EVENTS; i++) dispatchWebhooks(eventFor(`evil${o}`, i));
    }
    expect(_webhookQueueStats().queuedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);
    // Let every hostile org use up its standing first, so what is measured is the queue, not the order.
    await advance(10 * 60_000 - 1);

    for (let n = 0; n < 20; n++) expect(await timeToDeliver(eventFor('victim', n))).toBe(VICTIM_ALONE_MS);
    expect(historyOf('victim_')).toEqual(Array.from({ length: 20 * VICTIM_SUBS }, () => 200));
    expect(_webhookQueueStats().queuedEvents).toBeLessThanOrEqual(WEBHOOK_GLOBAL_QUEUE_EVENTS);
  });

  it('mixed: 210 orgs with backlogs and 210 with waiting events', async () => {
    orgsHold(1, { victim: VICTIM_SUBS });
    behaviour = (org) => (org.startsWith('evil') || org.startsWith('flood') ? { answer: 4900 } : { answer: 30 });
    await hostileOrgsWithFullBacklogs('evil', 210);
    for (let o = 0; o < 210; o++) {
      for (let i = 0; i < WEBHOOK_ORG_QUEUE_EVENTS; i++) dispatchWebhooks(eventFor(`flood${o}`, i));
    }
    expect(_webhookQueueStats().queuedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);
    await advance(10 * 60_000 - 1);

    for (let n = 0; n < 20; n++) expect(await timeToDeliver(eventFor('victim', n))).toBe(VICTIM_ALONE_MS);
    expect(historyOf('victim_')).toEqual(Array.from({ length: 20 * VICTIM_SUBS }, () => 200));
  });

  it('room is taken from the orgs charged the most: the ones with backlogs of 20, not an org holding 3', async () => {
    orgsHold(1);
    behaviour = (org) => (org.startsWith('evil') ? { answer: 4900 } : org === 'small' ? { answer: 600 } : { answer: 30 });
    await hostileOrgsWithFullBacklogs('evil', 420);
    // An org holding a few events of its own (its receiver takes its time, within the quick lane's second).
    for (let n = 0; n < 3; n++) dispatchWebhooks(eventFor('small', n));
    expect(_webhookOrgState('small').held).toBe(3);

    // 200 arrivals from other orgs, each needing room.
    for (let o = 0; o < 200; o++) dispatchWebhooks(eventFor(`late${o}`));
    expect(_webhookOrgState('small').held).toBe(3);
    expect(_webhookQueueStats().queuedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);
    await advance(10_000);
    expect(historyOf('small_')).toEqual([200, 200, 200]);
    expect(historyOf('late').filter((what) => what === 200)).toHaveLength(200);
  });

  it('SECURITY: large events from 80 orgs fill the byte total; small and large arrivals are still let in', async () => {
    orgsHold(1, { victim: VICTIM_SUBS });
    behaviour = (org) => (org.startsWith('evil') ? { answer: 4900 } : { answer: 30 });
    // 20 events of 30 KB each per org in slow backlogs: 80 x 600 KB is nearly three times the byte total.
    await hostileOrgsWithFullBacklogs('evil', 80, 30_000);
    const full = _webhookQueueStats();
    expect(full.queuedBytes).toBeGreaterThan(WEBHOOK_GLOBAL_QUEUE_BYTES - 31_000);
    expect(full.queuedBytes).toBeLessThanOrEqual(WEBHOOK_GLOBAL_QUEUE_BYTES);
    expect(full.queuedEvents).toBeLessThan(WEBHOOK_GLOBAL_QUEUE_EVENTS / 10);

    expect(await timeToDeliver(eventFor('victim', 0))).toBe(VICTIM_ALONE_MS);
    expect(await timeToDeliver(eventFor('victim', 1, 1400))).toBe(VICTIM_ALONE_MS);
    expect(await timeToDeliver(eventFor('victim', 2, WEBHOOK_EVENT_MAX_BYTES - 500))).toBe(VICTIM_ALONE_MS);
    expect(historyOf('victim_')).toEqual(Array.from({ length: 3 * VICTIM_SUBS }, () => 200));
    expect(_webhookQueueStats().queuedBytes).toBeLessThanOrEqual(WEBHOOK_GLOBAL_QUEUE_BYTES);
  });

  it('SECURITY: an arrival that needs many small events dropped gets them dropped (was: refused after 9)', async () => {
    orgsHold(1, { victim: VICTIM_SUBS });
    behaviour = (org) => (org.startsWith('evil') ? { answer: 'never' } : { answer: 30 });
    // 4 KB events: 200 an org is 800 KB, so 22 orgs pass the byte total with the event total half used.
    for (let o = 0; o < 22; o++) {
      for (let i = 0; i < WEBHOOK_ORG_QUEUE_EVENTS; i++) dispatchWebhooks(eventFor(`evil${o}`, i, 3900));
    }
    const before = _webhookQueueStats();
    expect(before.queuedBytes).toBeGreaterThan(WEBHOOK_GLOBAL_QUEUE_BYTES - 4100);
    expect(before.queuedEvents).toBeLessThan(WEBHOOK_GLOBAL_QUEUE_EVENTS * 0.6);

    // 60 KB needs 15 of them gone.
    dispatchWebhooks(eventFor('victim', 0, 60_000));
    const after = _webhookQueueStats();
    expect(_webhookOrgState('victim').held).toBe(1);
    expect(after.queuedBytes).toBeLessThanOrEqual(WEBHOOK_GLOBAL_QUEUE_BYTES);
    expect(before.queuedEvents + 1 - after.queuedEvents).toBeGreaterThanOrEqual(14);
    expect(before.queuedEvents + 1 - after.queuedEvents).toBeLessThanOrEqual(16);
  });

  it('what an org cannot count on: with 8000 orgs holding one event each, its room is one event', async () => {
    orgsHold(1);
    for (let o = 0; o < WEBHOOK_GLOBAL_QUEUE_EVENTS; o++) dispatchWebhooks(eventFor(`evil${o}`));
    expect(_webhookQueueStats().queuedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);

    // Holding nothing, it is let in: some org holds more than nothing.
    dispatchWebhooks(eventFor('victim', 0));
    expect(_webhookOrgState('victim').held).toBe(1);
    // Holding one, like everybody else, it is not charged less than anyone: its second event is its own loss.
    dispatchWebhooks(eventFor('victim', 1));
    expect(_webhookOrgState('victim').held).toBe(1);
    expect(_webhookQueueStats().queuedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);

    await advance(60_000);
    // The loss is noted when its queue is next worked, which is when the event it does hold goes out.
    expect(historyOf('victim_')).toEqual(['not delivered: 1 event dropped, delivery queue full', 200]);
  });

  it('an org that itself holds the most has its own arrival refused, and nobody else pays for it', async () => {
    orgsHold(1);
    behaviour = () => ({ answer: 'never' });
    for (let o = 0; o < 40; o++) {
      for (let i = 0; i < WEBHOOK_ORG_QUEUE_EVENTS; i++) dispatchWebhooks(eventFor(`evil${o}`, i));
    }
    expect(_webhookQueueStats().queuedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);
    // Every org holds the most (200): none is charged less than another, so each further arrival is its sender's loss.
    for (let o = 0; o < 40; o++) dispatchWebhooks(eventFor(`evil${o}`, 999));
    expect(_webhookQueueStats().queuedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);
    for (let o = 0; o < 40; o++) expect(_webhookOrgState(`evil${o}`).held).toBe(WEBHOOK_ORG_QUEUE_EVENTS);
  });

  it('SECURITY: dropped events always reach the history of the org that lost them, counted', async () => {
    orgsHold(1);
    behaviour = (org) => (org.startsWith('evil') ? { answer: 4900 } : { answer: 30 });
    await hostileOrgsWithFullBacklogs('evil', 420);
    mocks.callCreate.mockClear();
    // 5 arrivals take room from five of the fullest orgs; which five is the dispatcher's choice.
    for (let o = 0; o < 5; o++) dispatchWebhooks(eventFor(`late${o}`));
    // Their queues are far from quiet, so the note comes with the next interval at the latest.
    await advance(WEBHOOK_NOTE_INTERVAL_MS + 2 * WEBHOOK_DELIVERY_TIMEOUT_MS);
    const notes = historyOf('evil').filter((what) => typeof what === 'string' && what.includes('dropped'));
    expect(notes.length).toBeGreaterThanOrEqual(5);
    expect(new Set(notes)).toEqual(new Set(['not delivered: 1 event dropped, delivery queue full']));
  });

  it('an org over its own bound has the count written as soon as its queue goes quiet', async () => {
    orgsHold(1);
    for (let i = 0; i < WEBHOOK_ORG_QUEUE_EVENTS + 7; i++) dispatchWebhooks(eventFor('greedy', i));
    await advance(WEBHOOK_ORG_QUEUE_EVENTS * 30 + 100);
    expect(historyOf('greedy_').filter((what) => typeof what === 'string')).toEqual([
      'not delivered: 7 events dropped, delivery queue full',
    ]);
  });
});

// ─── 2. The order: slow receivers, however many orgs they are spread over ───

// Hostile orgs, and the turns of one second each that the victim's first event waits behind:
// (hostile orgs + its own turn) / the 6 quick-lane slots not kept for orgs that have overrun.
describe.each([
  [12, 2],
  [200, 33],
  [420, 70],
])('SECURITY: %i hostile orgs, 10 receivers each answering 200 after 4.9 s, full queues', (hostile, turns) => {
  it('a well-behaved org loses nothing, waits once for at most a turn per hostile org, and then not at all', async () => {
    orgsHold(10);
    behaviour = (org) => (org.startsWith('evil') ? { answer: 4900 } : { answer: 30 });
    for (let o = 0; o < hostile; o++) {
      for (let i = 0; i < WEBHOOK_ORG_QUEUE_EVENTS; i++) dispatchWebhooks(eventFor(`evil${o}`, i));
    }
    expect(_webhookQueueStats().queuedEvents).toBe(Math.min(hostile * WEBHOOK_ORG_QUEUE_EVENTS, WEBHOOK_GLOBAL_QUEUE_EVENTS));

    // The worst place to start from: it arrives last and has no record, so every
    // hostile org is level with it and none has overrun yet. Each may hold one
    // quick-lane slot for WEBHOOK_QUICK_MS ahead of it, on the slots not reserved.
    const first = await timeToDeliver(eventFor('victim', 0));
    expect(turns).toBe(Math.floor((hostile + 1) / (WEBHOOK_QUICK_CONCURRENCY - WEBHOOK_STRUCK_QUICK_SLOTS)));
    expect(first).toBe(turns * WEBHOOK_QUICK_MS + VICTIM_ALONE_MS);

    // After that each hostile org has an overrun on record and the victim has none:
    // it is served first, and its events take exactly what they take for an org alone.
    const later: number[] = [];
    for (let n = 1; n <= 30; n++) {
      later.push(await timeToDeliver(eventFor('victim', n)));
      await advance(1000);
    }
    expect(later).toEqual(Array.from({ length: 30 }, () => VICTIM_ALONE_MS));

    expect(requests.filter((r) => r.org === 'victim')).toHaveLength(31 * VICTIM_SUBS);
    expect(historyOf('victim_')).toEqual(Array.from({ length: 31 * VICTIM_SUBS }, () => 200));
    expect(_webhookOrgState('victim').overruns).toBe(0);
    // The hostile orgs are still being served, in the slow lane, and the events dropped are theirs.
    expect(_webhookQueueStats().activeSlow).toBe(WEBHOOK_SLOW_CONCURRENCY);
    expect(_webhookQueueStats().queuedEvents).toBeLessThanOrEqual(WEBHOOK_GLOBAL_QUEUE_EVENTS);
  });
});

describe('SECURITY: the slow lane cannot be taken by one org, and an overrun is not a lost event', () => {
  it('one org\'s overruns move into one slow-lane slot, not all four; another org\'s first overrun still finds one', async () => {
    orgsHold(1, { hog: 8 });
    behaviour = (org) => (org === 'hog' ? { answer: 'never' } : { answer: 3000 });
    const watch = setInterval(() => {
      slowLaneSeen = Math.max(slowLaneSeen, _webhookQueueStats().activeSlow);
    }, 50);

    for (let n = 0; n < 4; n++) dispatchWebhooks(eventFor('hog', n));
    await advance(WEBHOOK_QUICK_MS + 500);
    // Was: all four slow-lane slots held by the one org's overruns.
    expect(_webhookQueueStats().activeSlow).toBe(WEBHOOK_ORG_SLOW_CONCURRENCY);

    // Was: ended as congestion, its event lost.
    const took = await timeToDeliver(eventFor('other'));
    expect(took).toBe(3000);
    expect(historyOf('other_')).toEqual([200]);
    expect(requests.filter((r) => r.org === 'other')).toHaveLength(1);
    await advance(100);
    clearInterval(watch);
    expect(slowLaneSeen).toBeLessThanOrEqual(2);
  });

  it('with the slow lane full, a delivery that overruns is cut off and sent again from the slow lane, with the same delivery id', async () => {
    orgsHold(1);
    // Four other orgs' receivers sit in the slow lane for their whole deadline.
    behaviour = (org) => (org.startsWith('stuck') ? { answer: 'never' } : { answer: 2000 });
    for (let o = 0; o < WEBHOOK_SLOW_CONCURRENCY; o++) dispatchWebhooks(eventFor(`stuck${o}`));
    await advance(WEBHOOK_QUICK_MS + 10);
    expect(_webhookQueueStats().activeSlow).toBe(WEBHOOK_SLOW_CONCURRENCY);

    const took = await timeToDeliver(eventFor('victim'));
    const sent = requests.filter((r) => r.org === 'victim');
    expect(sent).toHaveLength(2);
    expect(sent[1]!.deliveryId).toBe(sent[0]!.deliveryId);
    // Sent 10 ms after the stuck ones overran; cut off after its own second in the quick lane; sent
    // again when the stuck ones reach their deadline (5 s after they started); answered 2 s later.
    const waited = WEBHOOK_DELIVERY_TIMEOUT_MS - (WEBHOOK_QUICK_MS + 10);
    expect(sent[1]!.at - sent[0]!.at).toBe(waited);
    expect(took).toBe(waited + 2000);
    // One outcome in the history, and it is a delivery: the cut-off is not a failure of the receiver.
    expect(historyOf('victim_')).toEqual([200]);
    expect(_webhookSubscriptionState('victim_sub_0')).toMatchObject({ failures: 0, lane: 'quick', overruns: 1 });
  });

  it('SECURITY: being cut off never counts toward suspension, however often it happens', async () => {
    orgsHold(1);
    behaviour = (org) => (org.startsWith('stuck') ? { answer: 'never' } : { answer: 2000 });
    for (let round = 0; round < WEBHOOK_SUSPEND_AFTER_FAILURES + 2; round++) {
      for (let o = 0; o < WEBHOOK_SLOW_CONCURRENCY; o++) dispatchWebhooks(eventFor(`stuck${round}x${o}`));
      await advance(WEBHOOK_QUICK_MS + 10);
      await timeToDeliver(eventFor('victim', round));
      await advance(WEBHOOK_DELIVERY_TIMEOUT_MS);
    }
    expect(historyOf('victim_')).toEqual(Array.from({ length: WEBHOOK_SUSPEND_AFTER_FAILURES + 2 }, () => 200));
    expect(_webhookSubscriptionState('victim_sub_0').failures).toBe(0);
  });
});

// ─── 3. A good tenant is not punished for a slow resolver or one slow answer ──

describe('SECURITY: resolver latency and a single slow answer are not held against a receiver', () => {
  it('time spent resolving the name is not part of the quick-lane second', async () => {
    orgsHold(1);
    // A retried DNS query (400 ms), then an answer 900 ms after the connection attempt starts: 1.3 s in all.
    behaviour = () => ({ dns: 400, answer: 900 });
    expect(await timeToDeliver(eventFor('org'))).toBe(1300);
    // Was: an overrun at 1 s, the subscription demoted and its org struck.
    expect(_webhookSubscriptionState('org_sub_0')).toMatchObject({ lane: 'quick', overruns: 0 });
    expect(_webhookOrgState('org').overruns).toBe(0);
    expect(historyOf('org_')).toEqual([200]);
  });

  it('a resolved name is reused for a minute, then resolved again', async () => {
    orgsHold(1);
    behaviour = () => ({ dns: 100, answer: 30 });
    expect(await timeToDeliver(eventFor('org', 0))).toBe(130);
    expect(await timeToDeliver(eventFor('org', 1))).toBe(30);
    await advance(WEBHOOK_DNS_CACHE_MS - 200);
    expect(await timeToDeliver(eventFor('org', 2))).toBe(30);
    expect(lookups).toEqual(['0.org.example.com']);
    await advance(200);
    expect(await timeToDeliver(eventFor('org', 3))).toBe(130);
    expect(lookups).toEqual(['0.org.example.com', '0.org.example.com']);
  });

  it('a name that resolves too slowly for the quick lane frees its slot but costs the receiver nothing yet', async () => {
    orgsHold(1);
    behaviour = () => ({ dns: WEBHOOK_QUICK_DNS_MS + 300, answer: 30 });
    expect(await timeToDeliver(eventFor('org'))).toBe(WEBHOOK_QUICK_DNS_MS + 330);
    expect(historyOf('org_')).toEqual([200]);
    // Counted once, which changes nothing: still in the quick lane, and its org is not struck.
    expect(_webhookSubscriptionState('org_sub_0')).toMatchObject({ lane: 'quick', overruns: 1, failures: 0 });
    expect(_webhookOrgState('org').overruns).toBeLessThan(WEBHOOK_STRUCK_AT);
  });

  it('one slow answer changes nothing for the subscription; a second moves it to the slow lane; the org is struck only at the third overrun', async () => {
    orgsHold(2);
    behaviour = (_org, sub) => ({ answer: sub === 0 ? 1500 : 30 });
    await timeToDeliver(eventFor('org', 0));
    expect(historyOf('org_')).toEqual([200, 200]); // the slow one moved to a free slow-lane slot and was delivered
    expect(_webhookSubscriptionState('org_sub_0')).toMatchObject({ lane: 'quick', overruns: 1 });
    expect(_webhookOrgState('org').overruns).toBe(1);

    await timeToDeliver(eventFor('org', 1));
    expect(_webhookSubscriptionState('org_sub_0')).toMatchObject({ lane: 'slow', overruns: 2 });
    expect(_webhookOrgState('org').overruns).toBe(2);
    expect(_webhookSubscriptionState('org_sub_1').lane).toBe('quick');

    // In the slow lane it overruns nothing, so the org's count stays where it is.
    await timeToDeliver(eventFor('org', 2));
    expect(_webhookOrgState('org').overruns).toBe(2);
    expect(_webhookOrgState('org').overruns).toBeLessThan(WEBHOOK_STRUCK_AT);
    expect(historyOf('org_')).toEqual([200, 200, 200, 200, 200, 200]);
  });

  it('overrun counts decay: the org\'s by one per ten minutes, the subscription\'s by one per hour', async () => {
    orgsHold(1);
    behaviour = () => ({ answer: 1500 });
    await timeToDeliver(eventFor('org', 0));
    expect(_webhookOrgState('org').overruns).toBe(1);
    await advance(WEBHOOK_ORG_OVERRUN_DECAY_MS - 2000);
    expect(_webhookOrgState('org').overruns).toBe(1);
    await advance(2000);
    expect(_webhookOrgState('org').overruns).toBe(0);
    expect(_webhookSubscriptionState('org_sub_0').overruns).toBe(1);
    await advance(WEBHOOK_SUB_OVERRUN_DECAY_MS);
    expect(_webhookSubscriptionState('org_sub_0').overruns).toBe(0);
    // So an overrun an hour later is a first one again.
    await timeToDeliver(eventFor('org', 1));
    expect(_webhookSubscriptionState('org_sub_0')).toMatchObject({ lane: 'quick', overruns: 1 });
  });

  it('a subscription in the slow lane returns after answering quickly twice in a row', async () => {
    orgsHold(1);
    behaviour = () => ({ answer: 1500 });
    await timeToDeliver(eventFor('org', 0));
    await timeToDeliver(eventFor('org', 1));
    expect(_webhookSubscriptionState('org_sub_0').lane).toBe('slow');

    behaviour = () => ({ answer: 30 });
    await timeToDeliver(eventFor('org', 2));
    expect(_webhookSubscriptionState('org_sub_0').lane).toBe('slow');
    await timeToDeliver(eventFor('org', 3));
    expect(_webhookSubscriptionState('org_sub_0').lane).toBe('quick');
  });

  it('SECURITY: an org with an overrun or two is still served ahead of struck orgs, on the reserved slots', async () => {
    orgsHold(1, { evil: 10 });
    behaviour = (org) => (org.startsWith('evil') ? { answer: 4900 } : { answer: 30 });
    for (let o = 0; o < 50; o++) {
      for (let i = 0; i < WEBHOOK_ORG_QUEUE_EVENTS; i++) dispatchWebhooks(eventFor(`evil${o}`, i));
    }
    await advance(5 * 60_000);
    expect(_webhookOrgState('evil0').overruns).toBeGreaterThanOrEqual(WEBHOOK_STRUCK_AT);

    // A good org has one slow answer...
    behaviour = (org) => (org.startsWith('evil') ? { answer: 4900 } : { answer: 1200 });
    await timeToDeliver(eventFor('good', 0));
    expect(_webhookOrgState('good').overruns).toBe(1);
    // ...and is not among the struck: its next events go out at once.
    behaviour = (org) => (org.startsWith('evil') ? { answer: 4900 } : { answer: 30 });
    for (let n = 1; n <= 10; n++) expect(await timeToDeliver(eventFor('good', n))).toBeLessThanOrEqual(WEBHOOK_QUICK_MS + 30);
    expect(historyOf('good_').slice(1)).toEqual(Array.from({ length: 10 }, () => 200));
  });
});

// ─── 4. An org's own slow receiver, and the gated system resolver ───────

describe('an org\'s slow subscription', () => {
  it('SECURITY: does not hold up its quick ones; past a small backlog its events are skipped, counted and noted', async () => {
    orgsHold(3);
    behaviour = (_org, sub) => ({ answer: sub === 0 ? 3000 : 30 });
    const events = 60;
    for (let n = 0; n < events; n++) dispatchWebhooks(eventFor('mixed', n));
    // Each event's two quick deliveries run together: 30 ms an event, bar the first two events' overruns.
    await advance(events * 30 + 2 * WEBHOOK_QUICK_MS);
    expect(historyOf('mixed_sub_1')).toEqual(Array.from({ length: events }, () => 200));
    expect(historyOf('mixed_sub_2')).toEqual(Array.from({ length: events }, () => 200));

    await advance(WEBHOOK_ORG_SLOW_BACKLOG * 3000 + 5000);
    const slow = historyOf('mixed_sub_0');
    const delivered = slow.filter((what) => what === 200).length;
    const skipped = slow.filter((what) => typeof what === 'string');
    expect(skipped).toHaveLength(2); // written when the queue went quiet, and once more for the last event
    const counted = skipped.reduce<number>((sum, what) => sum + Number(/(\d+) events?/.exec(String(what))![1]), 0);
    for (const what of skipped) expect(what).toMatch(/^not delivered: \d+ events? skipped, the receiver answers more slowly than events arrive$/);
    // Every event is accounted for: delivered, or counted as skipped.
    expect(delivered + counted).toBe(events);
    expect(delivered).toBeGreaterThanOrEqual(WEBHOOK_ORG_SLOW_BACKLOG);
  });
});

describe('SECURITY: the gated system resolver (allowlisted names)', () => {
  const stuck: Array<(answer: ResolvedAddress[]) => void> = [];
  beforeEach(() => {
    stuck.length = 0;
    process.env.WEBHOOK_ALLOWED_INTERNAL_HOSTS = '0.slowdns1.example.com,0.slowdns2.example.com,0.victim.example.com';
    _setWebhookTransport({
      fetch: fakeFetch,
      publicLookup: lookup,
      // The first two lookups do not return until the test says so.
      systemLookup: (hostname) => {
        lookups.push(hostname);
        return stuck.length < 2 ? new Promise((resolve) => stuck.push(resolve)) : Promise.resolve(PUBLIC);
      },
    });
  });

  it('the wait for a lookup slot is not the receiver\'s time, and getting none is not its failure', async () => {
    orgsHold(1);
    dispatchWebhooks(eventFor('slowdns1'));
    dispatchWebhooks(eventFor('slowdns2'));
    await advance(10);

    // No slot within the gate's wait: ended without a lookup, recorded, never counted.
    for (let n = 0; n < WEBHOOK_SUSPEND_AFTER_FAILURES + 1; n++) {
      expect(await timeToDeliver(eventFor('victim', n))).toBe(WEBHOOK_DNS_GATE_WAIT_MS);
    }
    expect(historyOf('victim_')).toEqual(
      Array.from({ length: WEBHOOK_SUSPEND_AFTER_FAILURES + 1 }, () => 'not delivered: name resolution busy'),
    );
    expect(_webhookSubscriptionState('victim_sub_0')).toMatchObject({ failures: 0, lane: 'quick', overruns: 0 });
    expect(_webhookOrgState('victim').overruns).toBe(0);
    expect(lookups).toHaveLength(2);

    // A slot that comes free late: the receiver has its whole deadline from that moment.
    // It answers 4 s after; with the 1.5 s spent waiting counted, that would have been a timeout.
    behaviour = (org) => ({ answer: org === 'victim' ? 4000 : 30 });
    setTimeout(() => stuck[0]!(PUBLIC), 1500);
    expect(await timeToDeliver(eventFor('victim', 99))).toBe(1500 + 4000);
    expect(historyOf('victim_').at(-1)).toBe(200);
    for (const settle of stuck) settle(PUBLIC);
  });
});
