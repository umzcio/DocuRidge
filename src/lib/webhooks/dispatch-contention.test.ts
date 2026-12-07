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
import { createHmac } from 'node:crypto';

interface Row {
  id: string;
  orgId: string;
  url: string;
  secret: string;
  events: string[];
  enabled: boolean;
}
const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  findUnique: vi.fn(),
  callCreate: vi.fn(),
  /** The subscription rows the dispatcher has been shown, as the database would hold them. */
  rows: new Map<string, Row>(),
  /** What a test has done to a row since: a changed row, or null for deleted. */
  changed: new Map<string, Row | null>(),
}));
vi.mock('../prisma', () => ({
  prisma: {
    webhookSubscription: {
      findMany: async (args: { where: { orgId: string } }) => {
        const found = (await mocks.findMany(args)) as Array<Omit<Row, 'orgId' | 'enabled'>>;
        for (const row of found) mocks.rows.set(row.id, { ...row, orgId: args.where.orgId, enabled: true });
        return found;
      },
      findUnique: mocks.findUnique,
    },
    webhookCall: { create: mocks.callCreate, findMany: async () => [], deleteMany: async () => ({ count: 0 }) },
  },
}));
vi.mock('../logger', () => ({ childLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn() }) }));

import {
  deliverWebhookEvent,
  dispatchWebhooks,
  purgeWebhookSubscription,
  _dropWebhookQueues,
  _moveToSlowLane,
  _receiverClock,
  _resetWebhookHealth,
  _setWebhookTransport,
  _webhookOrgState,
  _webhookQueueStats,
  _webhookSubscriptionState,
  _webhookTurnedAway,
} from './dispatch';
import { _clearWebhookDnsCache } from './dns-gate';
import type { ResolvedAddress } from '../net/outbound';
import {
  WEBHOOK_DELIVERY_TIMEOUT_MS,
  WEBHOOK_DNS_AAAA_GRACE_MS,
  WEBHOOK_DNS_CACHE_MS,
  WEBHOOK_DNS_GATE_WAIT_MS,
  WEBHOOK_EVENT_MAX_BYTES,
  WEBHOOK_GLOBAL_QUEUE_BYTES,
  WEBHOOK_GLOBAL_QUEUE_EVENTS,
  WEBHOOK_NOTE_INTERVAL_MS,
  WEBHOOK_ORG_FLOOR_BYTES,
  WEBHOOK_ORG_FLOOR_EVENTS,
  WEBHOOK_ORG_OVERRUN_DECAY_MS,
  WEBHOOK_ORG_QUEUE_EVENTS,
  WEBHOOK_ORG_SLOW_BACKLOG,
  WEBHOOK_ORG_SLOW_CONCURRENCY,
  WEBHOOK_QUEUE_ORGS,
  WEBHOOK_QUICK_CONCURRENCY,
  WEBHOOK_QUICK_DNS_MS,
  WEBHOOK_QUICK_MS,
  WEBHOOK_SLOW_CONCURRENCY,
  WEBHOOK_STRUCK_AT,
  WEBHOOK_STRUCK_QUICK_SLOTS,
  WEBHOOK_SUBSCRIPTION_READ_RETRY_MS,
  WEBHOOK_SUBSCRIPTION_READ_TIMEOUT_MS,
  WEBHOOK_SUB_OVERRUN_DECAY_MS,
  WEBHOOK_TURNED_AWAY_ORGS,
  WEBHOOK_TURNED_AWAY_PER_PASS,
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
const requests: Array<{
  org: string;
  sub: number;
  at: number;
  deliveryId: string;
  url: string;
  signature: string;
  body: string;
  envelopeId: string;
}> = [];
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
  const body = String(init.body);
  requests.push({
    org,
    sub,
    at: Date.now(),
    deliveryId: headers['x-docuridge-delivery']!,
    url: raw,
    signature: headers['x-docuridge-signature']!,
    body,
    envelopeId: (JSON.parse(body) as { envelopeId: string }).envelopeId,
  });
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
  mocks.rows.clear();
  mocks.changed.clear();
  mocks.findUnique.mockReset().mockImplementation(async (args: { where: { id: string } }) =>
    mocks.changed.has(args.where.id) ? mocks.changed.get(args.where.id) : (mocks.rows.get(args.where.id) ?? null),
  );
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

/** What an org holds beyond its floor when it holds as much as it may: 200 - 16. */
const ORG_SHARED_MAX = WEBHOOK_ORG_QUEUE_EVENTS - WEBHOOK_ORG_FLOOR_EVENTS;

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
    for (let waited = 0; _webhookQueueStats().queuedEvents > 0; waited += 30_000) {
      if (waited > 6 * 60 * 60_000) throw new Error('setup never drained');
      await advance(30_000);
    }
    for (let o = 0; o < count; o++) expect(_webhookSubscriptionState(`${prefix}${o}_sub_0`).lane).toBe('slow');
    // Then exactly a backlog's worth each.
    for (let o = 0; o < count; o++) {
      for (let i = 0; i < WEBHOOK_ORG_SLOW_BACKLOG; i++) dispatchWebhooks(eventFor(`${prefix}${o}`, 10 + i, padding));
    }
    await advance(10);
  }

  /** `count` orgs, one subscription answering 200 after 4.9 s, each with as many waiting events as an org may hold. */
  function hostileOrgsWithFullQueues(prefix: string, count: number) {
    for (let o = 0; o < count; o++) {
      for (let i = 0; i < WEBHOOK_ORG_QUEUE_EVENTS; i++) dispatchWebhooks(eventFor(`${prefix}${o}`, i));
    }
  }

  it('2000 orgs whose work all sits in slow-lane backlogs fill the shared total: arriving orgs are let in, at the backlogs\' expense (the second review\'s reproduction)', async () => {
    orgsHold(1, { victim: VICTIM_SUBS });
    behaviour = (org) => (org.startsWith('evil') ? { answer: 4900 } : { answer: 30 });
    await hostileOrgsWithFullBacklogs('evil', 2000);

    // 20 each: 16 in each org's floor, 4 against the shared total, which is exactly used up.
    // And nothing is "waiting": it is all queued deliveries.
    const full = _webhookQueueStats();
    expect(full.sharedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);
    expect(full.floorEvents).toBe(2000 * WEBHOOK_ORG_FLOOR_EVENTS);
    expect(full.waitingEvents).toBe(0);

    // Was: returned in 0.08 ms as dropped, no request, no history row.
    for (let n = 0; n < 20; n++) expect(await timeToDeliver(eventFor('victim', n))).toBe(VICTIM_ALONE_MS);
    expect(historyOf('victim_')).toEqual(Array.from({ length: 20 * VICTIM_SUBS }, () => 200));

    // A burst beyond its floor needs shared room, and gets it out of the backlogs: the
    // hostile orgs hold 4 each against the total, so an org holding fewer is let in.
    mocks.callCreate.mockClear();
    for (let n = 0; n < WEBHOOK_ORG_FLOOR_EVENTS + 4; n++) dispatchWebhooks(eventFor('solo', n));
    expect(_webhookOrgState('solo').held).toBe(WEBHOOK_ORG_FLOOR_EVENTS + 4);
    expect(_webhookQueueStats().sharedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);
    // The 21st would make it hold as much as the fullest: that one is its own loss.
    dispatchWebhooks(eventFor('solo', 99));
    expect(_webhookOrgState('solo').held).toBe(WEBHOOK_ORG_FLOOR_EVENTS + 4);

    await advance(WEBHOOK_NOTE_INTERVAL_MS + 2 * WEBHOOK_DELIVERY_TIMEOUT_MS);
    expect(requests.filter((r) => r.org === 'solo').map((r) => r.envelopeId)).toEqual(
      Array.from({ length: WEBHOOK_ORG_FLOOR_EVENTS + 4 }, (_, n) => `env_${n}`),
    );
    // The four backlogs that paid for it have it in their history, counted.
    const paid = historyOf('evil').filter((what) => typeof what === 'string' && what.includes('dropped'));
    expect(paid).toEqual(Array.from({ length: 4 }, () => 'not delivered: 1 event dropped, delivery queue full'));
    expect(historyOf('solo_').filter((what) => typeof what === 'string')).toEqual([
      'not delivered: 1 event dropped, delivery queue full',
    ]);
  });

  it('420 orgs with full queues of waiting events: the same', async () => {
    orgsHold(1, { victim: VICTIM_SUBS });
    behaviour = (org) => (org.startsWith('evil') ? { answer: 4900 } : { answer: 30 });
    hostileOrgsWithFullQueues('evil', 420);
    expect(_webhookQueueStats().sharedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);
    // Let every hostile org use up its standing first, so what is measured is the queue, not the order.
    await advance(10 * 60_000 - 1);

    for (let n = 0; n < 20; n++) expect(await timeToDeliver(eventFor('victim', n))).toBe(VICTIM_ALONE_MS);
    expect(historyOf('victim_')).toEqual(Array.from({ length: 20 * VICTIM_SUBS }, () => 200));
    expect(_webhookQueueStats().sharedEvents).toBeLessThanOrEqual(WEBHOOK_GLOBAL_QUEUE_EVENTS);
  });

  it('mixed: 600 orgs with backlogs and 210 with waiting events', async () => {
    orgsHold(1, { victim: VICTIM_SUBS });
    behaviour = (org) => (org.startsWith('evil') || org.startsWith('flood') ? { answer: 4900 } : { answer: 30 });
    await hostileOrgsWithFullBacklogs('evil', 600);
    hostileOrgsWithFullQueues('flood', 210);
    expect(_webhookQueueStats().sharedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);
    await advance(10 * 60_000 - 1);

    for (let n = 0; n < 20; n++) expect(await timeToDeliver(eventFor('victim', n))).toBe(VICTIM_ALONE_MS);
    expect(historyOf('victim_')).toEqual(Array.from({ length: 20 * VICTIM_SUBS }, () => 200));
  });

  it('room is taken from the orgs charged the most, not from an org holding a little beyond its floor', async () => {
    orgsHold(1);
    behaviour = (org) => (org.startsWith('evil') ? { answer: 4900 } : org === 'small' ? { answer: 600 } : { answer: 30 });
    hostileOrgsWithFullQueues('evil', 50);
    expect(_webhookQueueStats().sharedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);
    // An org with a receiver that takes its time (within the quick lane's second) and 3 events beyond its floor.
    for (let n = 0; n < WEBHOOK_ORG_FLOOR_EVENTS + 3; n++) dispatchWebhooks(eventFor('small', n));
    expect(_webhookOrgState('small').held).toBe(WEBHOOK_ORG_FLOOR_EVENTS + 3);

    // 20 more orgs each need shared room for one event beyond their floors.
    for (let o = 0; o < 20; o++) {
      for (let n = 0; n <= WEBHOOK_ORG_FLOOR_EVENTS; n++) dispatchWebhooks(eventFor(`late${o}`, n));
    }
    expect(_webhookOrgState('small').held).toBe(WEBHOOK_ORG_FLOOR_EVENTS + 3);
    expect(_webhookQueueStats().sharedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);
    await advance(20_000);
    expect(historyOf('small_')).toEqual(Array.from({ length: WEBHOOK_ORG_FLOOR_EVENTS + 3 }, () => 200));
    expect(historyOf('late').filter((what) => what === 200)).toHaveLength(20 * (WEBHOOK_ORG_FLOOR_EVENTS + 1));
  });

  it('SECURITY: large events from 80 orgs fill the byte total; small and large arrivals are still let in', async () => {
    orgsHold(1, { victim: VICTIM_SUBS });
    behaviour = (org) => (org.startsWith('evil') ? { answer: 4900 } : { answer: 30 });
    // 20 events of 30 KB each per org in slow backlogs: 80 x 600 KB is nearly three times the byte total.
    await hostileOrgsWithFullBacklogs('evil', 80, 30_000);
    const full = _webhookQueueStats();
    expect(full.sharedBytes).toBeGreaterThan(WEBHOOK_GLOBAL_QUEUE_BYTES - 31_000);
    expect(full.sharedBytes).toBeLessThanOrEqual(WEBHOOK_GLOBAL_QUEUE_BYTES);
    expect(full.sharedEvents).toBeLessThan(WEBHOOK_GLOBAL_QUEUE_EVENTS / 10);

    expect(await timeToDeliver(eventFor('victim', 0))).toBe(VICTIM_ALONE_MS);
    expect(await timeToDeliver(eventFor('victim', 1, 1400))).toBe(VICTIM_ALONE_MS);
    // Too large for its floor: this one needs shared room, and is given it.
    expect(await timeToDeliver(eventFor('victim', 2, WEBHOOK_EVENT_MAX_BYTES - 500))).toBe(VICTIM_ALONE_MS);
    expect(historyOf('victim_')).toEqual(Array.from({ length: 3 * VICTIM_SUBS }, () => 200));
    expect(_webhookQueueStats().sharedBytes).toBeLessThanOrEqual(WEBHOOK_GLOBAL_QUEUE_BYTES);
  });

  it('SECURITY: an arrival that needs many small events dropped gets them dropped (was: refused after 9)', async () => {
    orgsHold(1, { victim: VICTIM_SUBS });
    behaviour = (org) => (org.startsWith('evil') ? { answer: 'never' } : { answer: 30 });
    // 4 KB events: an org's queue is about 800 KB, so 22 orgs pass the byte total with the event total half used.
    for (let o = 0; o < 22; o++) {
      for (let i = 0; i < WEBHOOK_ORG_QUEUE_EVENTS; i++) dispatchWebhooks(eventFor(`evil${o}`, i, 3900));
    }
    const before = _webhookQueueStats();
    expect(before.sharedBytes).toBeGreaterThan(WEBHOOK_GLOBAL_QUEUE_BYTES - 4100);
    expect(before.sharedEvents).toBeLessThan(WEBHOOK_GLOBAL_QUEUE_EVENTS * 0.6);

    // 60 KB needs 15 of them gone.
    dispatchWebhooks(eventFor('victim', 0, 60_000));
    const after = _webhookQueueStats();
    expect(_webhookOrgState('victim').held).toBe(1);
    expect(after.sharedBytes).toBeLessThanOrEqual(WEBHOOK_GLOBAL_QUEUE_BYTES);
    expect(before.sharedEvents + 1 - after.sharedEvents).toBeGreaterThanOrEqual(14);
    expect(before.sharedEvents + 1 - after.sharedEvents).toBeLessThanOrEqual(16);
  });

  it('an org that itself holds the most has its own arrival refused, and nobody else pays for it', async () => {
    orgsHold(1);
    behaviour = () => ({ answer: 'never' });
    hostileOrgsWithFullQueues('evil', 50);
    // 50 x 184 would be 9200: each holds its floor and 160 of the 8000.
    expect(_webhookQueueStats().sharedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);
    const held = WEBHOOK_ORG_FLOOR_EVENTS + WEBHOOK_GLOBAL_QUEUE_EVENTS / 50;
    expect(held).toBeLessThan(WEBHOOK_ORG_FLOOR_EVENTS + ORG_SHARED_MAX);
    for (let o = 0; o < 50; o++) expect(_webhookOrgState(`evil${o}`).held).toBe(held);
    // None is charged less than another, so each further arrival is its sender's loss.
    for (let o = 0; o < 50; o++) dispatchWebhooks(eventFor(`evil${o}`, 999));
    expect(_webhookQueueStats().sharedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);
    for (let o = 0; o < 50; o++) expect(_webhookOrgState(`evil${o}`).held).toBe(held);
  });

  it('SECURITY: dropped events always reach the history of the org that lost them, counted', async () => {
    orgsHold(1);
    behaviour = (org) => (org.startsWith('evil') ? { answer: 4900 } : { answer: 30 });
    // The shared total exactly used up, with nothing dropped yet: 43 full queues and one of 88 beyond its floor.
    hostileOrgsWithFullQueues('evil', 43);
    for (let i = 0; i < WEBHOOK_ORG_FLOOR_EVENTS + WEBHOOK_GLOBAL_QUEUE_EVENTS - 43 * ORG_SHARED_MAX; i++) {
      dispatchWebhooks(eventFor('evil_last', i));
    }
    expect(_webhookQueueStats().sharedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);
    // 5 orgs each need shared room for one event; it comes from the fullest, which of them is the dispatcher's choice.
    for (let o = 0; o < 5; o++) {
      for (let n = 0; n <= WEBHOOK_ORG_FLOOR_EVENTS; n++) dispatchWebhooks(eventFor(`late${o}`, n));
    }
    // Their queues are far from quiet, so the note comes the first time each is worked after the interval.
    await advance(WEBHOOK_NOTE_INTERVAL_MS + 5 * 60_000);
    const notes = historyOf('evil').filter((what) => typeof what === 'string' && what.includes('dropped'));
    expect(notes.length).toBeGreaterThanOrEqual(1);
    const counted = notes.reduce<number>((sum, what) => sum + Number(/(\d+) events?/.exec(String(what))![1]), 0);
    expect(counted).toBe(5);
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

describe('SECURITY: every org has a floor that no other org can use up', () => {
  it('8000 single-event orgs: a victim bursts 10 events while its first is in flight, and all 10 are queued and delivered in order', async () => {
    orgsHold(1);
    behaviour = (org) => (org.startsWith('evil') ? { answer: 4900 } : { answer: 400 });
    for (let o = 0; o < 8000; o++) dispatchWebhooks(eventFor(`evil${o}`));
    // Past the one-off turn each of them may take ahead of an org arriving later (see section 2):
    // from here on they hold their one event each, in the slow lane's queue, for hours.
    await advance(30 * 60_000);
    expect(_webhookQueueStats().orgs).toBeGreaterThan(6000);

    dispatchWebhooks(eventFor('victim', 0));
    await advance(100);
    expect(requests.filter((r) => r.org === 'victim')).toHaveLength(1); // the first is in flight
    for (let n = 1; n < 10; n++) dispatchWebhooks(eventFor('victim', n));
    // Was: with in-flight work counted and thousands of orgs holding one event each, all but one were refused.
    expect(_webhookOrgState('victim').held).toBe(10);

    await advance(10 * 400 + 100);
    expect(requests.filter((r) => r.org === 'victim').map((r) => r.envelopeId)).toEqual(
      Array.from({ length: 10 }, (_, n) => `env_${n}`),
    );
    expect(historyOf('victim_')).toEqual(Array.from({ length: 10 }, () => 200));
  });

  it('the same with the shared total full as well: the floor is not part of it', async () => {
    orgsHold(1);
    behaviour = (org) => (org.startsWith('evil') ? { answer: 'never' } : { answer: 400 });
    for (let o = 0; o < 50; o++) {
      for (let i = 0; i < WEBHOOK_ORG_QUEUE_EVENTS; i++) dispatchWebhooks(eventFor(`evil${o}`, i));
    }
    expect(_webhookQueueStats().sharedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);

    for (let n = 0; n < WEBHOOK_ORG_FLOOR_EVENTS; n++) dispatchWebhooks(eventFor('victim', n));
    expect(_webhookOrgState('victim').held).toBe(WEBHOOK_ORG_FLOOR_EVENTS);
    // Not one hostile event was dropped for them, and the shared total is untouched.
    expect(_webhookQueueStats().sharedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);
    for (let o = 0; o < 50; o++) expect(_webhookOrgState(`evil${o}`).held).toBe(WEBHOOK_ORG_FLOOR_EVENTS + 160);

    await advance(60_000);
    expect(requests.filter((r) => r.org === 'victim').map((r) => r.envelopeId)).toEqual(
      Array.from({ length: WEBHOOK_ORG_FLOOR_EVENTS }, (_, n) => `env_${n}`),
    );
  });

  it('is small and bounded: 16 events in 8 KiB an org, never dropped to make room for anyone', async () => {
    orgsHold(1);
    behaviour = () => ({ answer: 'never' });
    for (let n = 0; n < 30; n++) dispatchWebhooks(eventFor('org_a', n));
    expect(_webhookQueueStats()).toMatchObject({ floorEvents: WEBHOOK_ORG_FLOOR_EVENTS, sharedEvents: 14 });
    // An event that does not fit what is left of the floor's bytes goes to the shared total.
    dispatchWebhooks(eventFor('org_b', 0, 3000));
    dispatchWebhooks(eventFor('org_b', 1, 3000));
    dispatchWebhooks(eventFor('org_b', 2, 3000));
    const stats = _webhookQueueStats();
    expect(stats.floorEvents).toBe(WEBHOOK_ORG_FLOOR_EVENTS + 2);
    expect(stats.sharedEvents).toBe(15);
    expect(stats.floorBytes).toBeLessThanOrEqual(2 * WEBHOOK_ORG_FLOOR_BYTES);

    // Fill the shared total past its bound from elsewhere: the floors are not what gives.
    for (let o = 0; o < 50; o++) {
      for (let i = 0; i < WEBHOOK_ORG_QUEUE_EVENTS; i++) dispatchWebhooks(eventFor(`evil${o}`, i));
    }
    expect(_webhookQueueStats().sharedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);
    expect(_webhookOrgState('org_a').held).toBeGreaterThanOrEqual(WEBHOOK_ORG_FLOOR_EVENTS);
    expect(_webhookOrgState('org_b').held).toBeGreaterThanOrEqual(2);
    expect(_webhookQueueStats().floorEvents).toBe((50 + 1) * WEBHOOK_ORG_FLOOR_EVENTS + 2);
  });

  it('SECURITY: the number of orgs holding queue state is bounded, which bounds the floors, and no org is put out of the table for another', async () => {
    orgsHold(1);
    behaviour = (org) => (org === 'quiet' ? { answer: 'never' } : { answer: 30 });
    // An org that has delivered before, has fast receivers, and has gone quiet.
    expect(await timeToDeliver(eventFor('known'))).toBe(30);
    expect(_webhookQueueStats().orgs).toBe(0);

    // A quiet org with a few events in its floor, and then enough other orgs to fill the table.
    for (let n = 0; n < 5; n++) dispatchWebhooks(eventFor('quiet', n));
    for (let o = 1; o < WEBHOOK_QUEUE_ORGS; o++) dispatchWebhooks(eventFor(`other${o}`));
    expect(_webhookQueueStats()).toMatchObject({ orgs: WEBHOOK_QUEUE_ORGS, floorEvents: WEBHOOK_QUEUE_ORGS + 4 });

    // The table is full. Was: the org with deliveries on record took the place of one without,
    // whose floor events were dropped with nothing in its history.
    dispatchWebhooks(eventFor('known', 1));
    dispatchWebhooks(eventFor('known', 2));
    dispatchWebhooks(eventFor('fresh', 0));
    expect(_webhookOrgState('known').held).toBe(0);
    expect(_webhookOrgState('fresh').held).toBe(0);
    expect(_webhookOrgState('quiet').held).toBe(5);
    expect(_webhookQueueStats()).toMatchObject({ orgs: WEBHOOK_QUEUE_ORGS, floorEvents: WEBHOOK_QUEUE_ORGS + 4 });
    expect(_webhookTurnedAway()).toEqual({ orgs: 2, uncounted: 0 });

    // The bound on what is held, whatever anyone sends.
    const stats = _webhookQueueStats();
    expect(stats.queuedBytes).toBeLessThanOrEqual(WEBHOOK_GLOBAL_QUEUE_BYTES + WEBHOOK_QUEUE_ORGS * WEBHOOK_ORG_FLOOR_BYTES);

    // Places come free as the others' events go out. An org turned away that then gets one
    // has what it lost noted with its next delivery...
    await advance(500);
    expect(_webhookQueueStats().orgs).toBeLessThan(WEBHOOK_QUEUE_ORGS);
    dispatchWebhooks(eventFor('fresh', 1));
    expect(_webhookOrgState('fresh').held).toBe(1);
    expect(_webhookTurnedAway()).toEqual({ orgs: 1, uncounted: 0 });
    // ...and one that sends nothing more has it written to its history all the same, within the interval.
    await advance(WEBHOOK_NOTE_INTERVAL_MS);
    expect(historyOf('known_')).toEqual([
      200,
      'not delivered: 2 events dropped, too many organisations had deliveries queued',
    ]);
    expect(_webhookTurnedAway()).toEqual({ orgs: 0, uncounted: 0 });
    await advance(60_000);
    expect(historyOf('fresh_')).toEqual(['not delivered: 1 event dropped, delivery queue full', 200]);
  });

  it('turned-away events are counted per org for a bounded number of orgs; past that they are only logged', async () => {
    orgsHold(1);
    for (let o = 0; o < WEBHOOK_QUEUE_ORGS; o++) dispatchWebhooks(eventFor(`holder${o}`));
    for (let o = 0; o < WEBHOOK_TURNED_AWAY_ORGS + 10; o++) dispatchWebhooks(eventFor(`late${o}`));
    dispatchWebhooks(eventFor('late0', 1));
    expect(_webhookTurnedAway()).toEqual({ orgs: WEBHOOK_TURNED_AWAY_ORGS, uncounted: 10 });

    // One bounded pass per interval writes the oldest counts.
    mocks.callCreate.mockClear();
    await advance(WEBHOOK_NOTE_INTERVAL_MS + 100);
    expect(_webhookTurnedAway().orgs).toBe(WEBHOOK_TURNED_AWAY_ORGS - WEBHOOK_TURNED_AWAY_PER_PASS);
    expect(historyOf('late0_')).toEqual(['not delivered: 2 events dropped, too many organisations had deliveries queued']);
    expect(historyOf('late').filter((what) => typeof what === 'string')).toHaveLength(WEBHOOK_TURNED_AWAY_PER_PASS);
  });
});

// ─── 1b. A delivery is sent to the webhook as it is now ─────────────────

describe('SECURITY: a queued delivery follows its webhook\'s current settings', () => {
  /** An org whose one subscription is in the slow lane with `queued` deliveries waiting behind one in flight. */
  async function slowOrgWithBacklog(queued: number) {
    orgsHold(1);
    behaviour = () => ({ answer: 3000 });
    await timeToDeliver(eventFor('org', 0));
    await timeToDeliver(eventFor('org', 1));
    expect(_webhookSubscriptionState('org_sub_0').lane).toBe('slow');
    requests.length = 0;
    mocks.callCreate.mockClear();
    for (let n = 0; n <= queued; n++) dispatchWebhooks(eventFor('org', 10 + n));
    await advance(100);
    expect(requests).toHaveLength(1);
    expect(_webhookOrgState('org').held).toBe(queued + 1);
  }

  it('paused: nothing more is sent, and the history says how many events it missed', async () => {
    await slowOrgWithBacklog(5);
    mocks.changed.set('org_sub_0', { ...mocks.rows.get('org_sub_0')!, enabled: false });
    await advance(60_000);
    // Was: all five went out, minutes later under contention.
    expect(requests).toHaveLength(1);
    expect(historyOf('org_')).toEqual([200, 'not delivered: 5 events dropped, the webhook was paused or deleted']);
  });

  it('deleted: nothing more is sent', async () => {
    await slowOrgWithBacklog(5);
    mocks.changed.set('org_sub_0', null);
    await advance(60_000);
    expect(requests).toHaveLength(1);
  });

  it('given a new URL and secret: what is still queued goes to the new URL, signed with the new secret', async () => {
    await slowOrgWithBacklog(3);
    mocks.changed.set('org_sub_0', { ...mocks.rows.get('org_sub_0')!, url: 'https://7.org.example.com/new', secret: 'rotated' });
    await advance(60_000);
    expect(requests.map((r) => r.url)).toEqual([
      'https://0.org.example.com/hook',
      'https://7.org.example.com/new',
      'https://7.org.example.com/new',
      'https://7.org.example.com/new',
    ]);
    const signed = (secret: string, body: string) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    expect(requests[0]!.signature).toBe(signed('shh', requests[0]!.body));
    for (const sent of requests.slice(1)) expect(sent.signature).toBe(signed('rotated', sent.body));
    // The new name is resolved (and checked, in the real transport) like any receiver's.
    expect(lookups).toContain('7.org.example.com');
  });

  it('a delivery cut off and waiting to be sent again is not sent again once its webhook is paused', async () => {
    orgsHold(1);
    behaviour = (org) => (org.startsWith('stuck') ? { answer: 'never' } : { answer: 2000 });
    for (let o = 0; o < WEBHOOK_SLOW_CONCURRENCY; o++) dispatchWebhooks(eventFor(`stuck${o}`));
    await advance(WEBHOOK_QUICK_MS + 10);
    dispatchWebhooks(eventFor('victim'));
    await advance(WEBHOOK_QUICK_MS + 10);
    expect(requests.filter((r) => r.org === 'victim')).toHaveLength(1); // cut off, queued for the slow lane
    mocks.changed.set('victim_sub_0', { ...mocks.rows.get('victim_sub_0')!, enabled: false });
    await advance(60_000);
    expect(requests.filter((r) => r.org === 'victim')).toHaveLength(1);
    expect(historyOf('victim_')).toEqual(['not delivered: 1 event dropped, the webhook was paused or deleted']);
  });

  it('a quick-lane delivery is checked too: one read by primary key per send, nothing wider', async () => {
    orgsHold(1);
    await timeToDeliver(eventFor('org', 0));
    await timeToDeliver(eventFor('org', 1));
    expect(mocks.findUnique).toHaveBeenCalledTimes(2);
    expect(mocks.findUnique).toHaveBeenLastCalledWith(expect.objectContaining({ where: { id: 'org_sub_0' } }));
  });

  it('purgeWebhookSubscription drops what is queued for one webhook at once, and gives back the room', async () => {
    await slowOrgWithBacklog(5);
    expect(purgeWebhookSubscription('org', 'org_sub_0')).toBe(5);
    expect(_webhookOrgState('org').held).toBe(1); // the one in flight
    expect(purgeWebhookSubscription('org', 'org_sub_0')).toBe(0);
    expect(purgeWebhookSubscription('nobody', 'org_sub_0')).toBe(0);
    await advance(60_000);
    expect(requests).toHaveLength(1);
    // Noted at once (the queue is quiet); the delivery in flight then ends as it would have.
    expect(historyOf('org_')).toEqual(['not delivered: 5 events dropped, the webhook was paused or deleted', 200]);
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
    // Each holds its floor of 16 and, of the other 184, what the shared total leaves it.
    expect(_webhookQueueStats().sharedEvents).toBe(
      Math.min(hostile * (WEBHOOK_ORG_QUEUE_EVENTS - WEBHOOK_ORG_FLOOR_EVENTS), WEBHOOK_GLOBAL_QUEUE_EVENTS),
    );
    expect(_webhookQueueStats().floorEvents).toBe(hostile * WEBHOOK_ORG_FLOOR_EVENTS);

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
    expect(_webhookQueueStats().sharedEvents).toBeLessThanOrEqual(WEBHOOK_GLOBAL_QUEUE_EVENTS);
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

describe('SECURITY: a delivery that has ended leaves nothing behind that can touch the lanes', () => {
  /**
   * The reproduction: org `atk` holds its one slow-lane slot with one
   * receiver, while another of its receivers has a name whose AAAA query is
   * answered and whose A query is dropped. Its delivery overruns the quick
   * lane's allowance for resolving, cannot move to the slow lane (the org's
   * slot is taken) and is cut off. The lookup then answers after all, the way
   * c-ares did once its pending A query was cancelled: with the AAAA answer,
   * at the end of the grace wait. Was: that late answer re-armed the quick
   * lane's timer on the finished delivery, which a second later moved the
   * long-released slot into the slow lane: one slow-lane slot gone for good,
   * the quick lane's count below zero, and overruns counted that never
   * happened.
   */
  it('a lookup that answers after the delivery was cut off changes no counter, and the lanes go back to zero', async () => {
    orgsHold(2);
    const lateOnce = new Set<string>();
    _setWebhookTransport({
      fetch: fakeFetch,
      publicLookup: (hostname, signal) => {
        if (!lateOnce.delete(hostname)) return lookup(hostname, signal);
        lookups.push(hostname);
        // Never fails: answers once its caller has given up, after the AAAA grace wait.
        return new Promise((resolve) => {
          signal.addEventListener(
            'abort',
            () => setTimeout(() => resolve(PUBLIC.map((a) => ({ ...a }))), WEBHOOK_DNS_AAAA_GRACE_MS),
            { once: true },
          );
        });
      },
    });

    // Event 0: receiver 0 answers after 2 s, so it overruns at 1 s and moves into the org's slow-lane slot.
    behaviour = (_org, sub) => ({ answer: sub === 0 ? 2000 : 30 });
    dispatchWebhooks(eventFor('atk', 0));
    await advance(WEBHOOK_QUICK_MS + 10);
    expect(_webhookQueueStats()).toMatchObject({ activeQuick: 0, activeSlow: 1 });

    // Event 1, names looked up afresh: receiver 1's lookup is the one that answers late.
    _clearWebhookDnsCache();
    lookups.length = 0;
    lateOnce.add('1.atk.example.com');
    behaviour = () => ({ answer: 30 });
    dispatchWebhooks(eventFor('atk', 1));
    await advance(WEBHOOK_QUICK_DNS_MS + 2 * WEBHOOK_DNS_AAAA_GRACE_MS);
    // Cut off (no slow-lane slot for the org) and queued for the slow lane; its lookup has answered since.
    expect(lookups.filter((h) => h === '1.atk.example.com')).toHaveLength(1);
    const sub = _webhookSubscriptionState('atk_sub_1');
    const org = _webhookOrgState('atk').overruns;
    expect(sub).toMatchObject({ overruns: 1, lane: 'quick' });
    expect(org).toBe(2);

    // Past the slow receiver's answer, the re-send, and well past a quick-lane second after the late answer.
    for (let i = 0; i < 10; i++) {
      await advance(WEBHOOK_QUICK_MS);
      const stats = _webhookQueueStats();
      expect(stats.activeQuick).toBeGreaterThanOrEqual(0);
      expect(stats.activeSlow).toBeGreaterThanOrEqual(0);
      expect(stats.activeSlow).toBeLessThanOrEqual(1);
    }
    // Event 0, and event 1 once, from the slow lane.
    expect(historyOf('atk_sub_1')).toEqual([200, 200]);
    expect(requests.filter((r) => r.sub === 1 && r.envelopeId === 'env_1')).toHaveLength(1);
    expect(_webhookSubscriptionState('atk_sub_1')).toEqual(sub);
    expect(_webhookOrgState('atk').overruns).toBe(org);
    expect(_webhookQueueStats()).toMatchObject({ activeQuick: 0, activeSlow: 0, orgs: 0 });

    // And the slow lane still has all its slots: four other orgs' overruns move into it at once.
    behaviour = () => ({ answer: 2000 });
    for (let o = 0; o < WEBHOOK_SLOW_CONCURRENCY; o++) dispatchWebhooks(eventFor(`after${o}`));
    await advance(WEBHOOK_QUICK_MS + 10);
    expect(_webhookQueueStats()).toMatchObject({ activeQuick: 0, activeSlow: WEBHOOK_SLOW_CONCURRENCY });
  });

  /**
   * A transport whose Promise never settles and which ignores its signal:
   * what `guardedFetch` did for a receiver answering `101 Switching
   * Protocols`. Was: the deadline only asked for an abort, so every such
   * delivery held its slot for the life of the process, and four orgs with
   * three such receivers each held all twelve.
   */
  it('SECURITY: a transport that never settles still ends its delivery by the deadline; slot, lane and charge come back, the failure counts, other orgs are served', async () => {
    orgsHold(3);
    const ignored: Array<Promise<Response>> = [];
    _setWebhookTransport({
      fetch: async (raw, init, opts) => {
        const { hostname } = new URL(raw);
        if (!partsOf(hostname).org.startsWith('hang')) return fakeFetch(raw, init, opts);
        await opts!.resolve!(hostname);
        requests.push({ org: partsOf(hostname).org, sub: partsOf(hostname).sub, at: Date.now() } as (typeof requests)[0]);
        const never = new Promise<Response>(() => undefined);
        ignored.push(never);
        return never;
      },
      publicLookup: lookup,
    });

    for (let o = 0; o < 4; o++) dispatchWebhooks(eventFor(`hang${o}`));
    await advance(WEBHOOK_QUICK_MS + 10);
    // Each org: one delivery moved into its slow-lane slot, one cut off (its quick slot given back,
    // though its request never ends), and the third started in the slot that freed.
    expect(_webhookQueueStats()).toMatchObject({ activeQuick: 4, activeSlow: WEBHOOK_SLOW_CONCURRENCY });

    // Another org is served while they hang, in its own good time plus the wait for a quick slot.
    const took = await timeToDeliver(eventFor('good'));
    expect(historyOf('good_')).toEqual([200, 200, 200]);
    expect(took).toBeLessThanOrEqual(WEBHOOK_QUICK_DNS_MS + WEBHOOK_QUICK_MS + 100);

    // Every hanging delivery ends by its deadline: three per org, through the org's one slow-lane slot.
    await advance(3 * (WEBHOOK_DELIVERY_TIMEOUT_MS + WEBHOOK_QUICK_MS) + 1000);
    expect(_webhookQueueStats()).toMatchObject({ active: 0, activeQuick: 0, activeSlow: 0, queuedEvents: 0, orgs: 0 });
    for (let o = 0; o < 4; o++) {
      expect(_webhookOrgState(`hang${o}`)).toMatchObject({ held: 0, heldBytes: 0 });
      // Recorded against each subscription, and counted toward suspension.
      for (let s = 0; s < 3; s++) {
        expect(historyOf(`hang${o}_sub_${s}`)).toEqual([`no response within ${WEBHOOK_DELIVERY_TIMEOUT_MS / 1000} s`]);
        expect(_webhookSubscriptionState(`hang${o}_sub_${s}`).failures).toBe(1);
      }
    }
    expect(ignored.length).toBeGreaterThanOrEqual(12);

    // And the lanes are whole: four other orgs' overruns move into the slow lane at once.
    behaviour = () => ({ answer: 2000 });
    for (let o = 0; o < WEBHOOK_SLOW_CONCURRENCY; o++) dispatchWebhooks(eventFor(`after${o}`));
    await advance(WEBHOOK_QUICK_MS + 10);
    expect(_webhookQueueStats().activeSlow).toBe(WEBHOOK_SLOW_CONCURRENCY);
  });

  it('a transport that settles only after its delivery has ended is ignored: one outcome, the deadline\'s, and the slot given back once', async () => {
    orgsHold(1);
    let settleLate: (res: Response) => void = () => undefined;
    _setWebhookTransport({
      fetch: async (raw, _init, opts) => {
        await opts!.resolve!(new URL(raw).hostname);
        return new Promise<Response>((resolve) => (settleLate = resolve));
      },
      publicLookup: lookup,
    });
    // It overruns its quick-lane second and moves into the slow lane, so only the deadline ends it.
    dispatchWebhooks(eventFor('late'));
    await advance(WEBHOOK_QUICK_MS + 10);
    expect(_webhookQueueStats()).toMatchObject({ activeQuick: 0, activeSlow: 1 });
    await advance(WEBHOOK_DELIVERY_TIMEOUT_MS);
    expect(_webhookQueueStats()).toMatchObject({ active: 0, orgs: 0 });
    expect(historyOf('late_')).toEqual([`no response within ${WEBHOOK_DELIVERY_TIMEOUT_MS / 1000} s`]);

    settleLate(new Response(null, { status: 200 }));
    await advance(100);
    expect(historyOf('late_')).toHaveLength(1);
    expect(_webhookSubscriptionState('late_sub_0').failures).toBe(1);
    expect(_webhookQueueStats()).toMatchObject({ active: 0, activeQuick: 0, activeSlow: 0, orgs: 0 });
  });

  it('a stopped clock arms nothing, whatever it is told afterwards', async () => {
    const onOverrun = vi.fn();
    const onDeadline = vi.fn();
    const slot = { lane: 'quick' } as Parameters<typeof _receiverClock>[0];
    const stopped = _receiverClock(slot, true, onOverrun, onDeadline);
    stopped.resume();
    stopped.stop();
    const timers = vi.getTimerCount();
    stopped.resolved();
    stopped.resume();
    stopped.pause();
    stopped.resume();
    expect(vi.getTimerCount()).toBe(timers);
    await advance(2 * WEBHOOK_DELIVERY_TIMEOUT_MS);
    expect(onOverrun).not.toHaveBeenCalled();
    expect(onDeadline).not.toHaveBeenCalled();

    // The control: the same calls on a running clock do arm it.
    const running = _receiverClock(slot, true, onOverrun, onDeadline);
    running.resume();
    running.resolved();
    await advance(WEBHOOK_QUICK_MS);
    expect(onOverrun).toHaveBeenCalledTimes(1);
    await advance(WEBHOOK_DELIVERY_TIMEOUT_MS);
    expect(onDeadline).toHaveBeenCalledTimes(1);
    running.stop();
  });

  it('a released slot is never moved between lanes', () => {
    const org = { active: { quick: 0, slow: 0 }, standing: { tag: { quick: 0, slow: 0 } } };
    const slot = { org, lane: 'quick', startedAt: 0, charged: 0, overrun: false, released: true } as unknown as Parameters<
      typeof _moveToSlowLane
    >[0];
    expect(_moveToSlowLane(slot)).toBe(false);
    expect(org.active).toEqual({ quick: 0, slow: 0 });
    expect(_webhookQueueStats()).toMatchObject({ activeQuick: 0, activeSlow: 0 });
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

describe('SECURITY: no org with queued work waits for ever behind orgs of better standing', () => {
  const ATTACKER_ANSWER_MS = 900;
  const STRUCK_SUBS = 3;

  /** Org `struck` with three overruns on record (each of its receivers overran once, so all are still in the quick lane). */
  async function struckOrg() {
    behaviour = () => ({ answer: 1500 });
    await timeToDeliver(eventFor('struck', 0));
    expect(_webhookOrgState('struck').overruns).toBeGreaterThanOrEqual(WEBHOOK_STRUCK_AT);
    for (let s = 0; s < STRUCK_SUBS; s++) expect(_webhookSubscriptionState(`struck_sub_${s}`).lane).toBe('quick');
  }

  /** `prefix0..` orgs with one overrun each, full queues and ten receivers answering inside the quick lane's second. */
  async function attackers(prefix: string, count: number) {
    behaviour = (org, sub) => (org.startsWith(prefix) && sub === 0 ? { answer: 1500 } : { answer: 30 });
    for (let o = 0; o < count; o++) await timeToDeliver(eventFor(`${prefix}${o}`, 0));
    for (let o = 0; o < count; o++) expect(_webhookOrgState(`${prefix}${o}`).overruns).toBe(1);
    behaviour = (org) => (org.startsWith(prefix) ? { answer: ATTACKER_ANSWER_MS } : { answer: 30 });
    for (let o = 0; o < count; o++) {
      for (let i = 1; i < WEBHOOK_ORG_QUEUE_EVENTS; i++) dispatchWebhooks(eventFor(`${prefix}${o}`, i));
    }
    // Under way: every slot they may have is taken, and they have hundreds of events still to go.
    await advance(3 * ATTACKER_ANSWER_MS);
  }

  it.each([1, 2])(
    'with %i org(s) at a count of 1 keeping the reserved slots busy, a struck org\'s event is loaded and delivered within a bounded number of turns (was: not while they had work)',
    async (count) => {
      orgsHold(10, { struck: STRUCK_SUBS });
      await struckOrg();
      await attackers('busy', count);
      const before = requests.length;

      const took = await timeToDeliver(eventFor('struck', 1));
      // One load and three deliveries. Each is started within `count` turns of the
      // longest-waiting rule, which comes every other start: so at most
      // (2 x count + 1) starts of the busy orgs each, every one ending within its answer.
      const tasks = 1 + STRUCK_SUBS;
      const turns = tasks * (2 * count + 1);
      expect(requests.length - before - STRUCK_SUBS).toBeLessThanOrEqual(turns);
      expect(took).toBeLessThanOrEqual(turns * ATTACKER_ANSWER_MS);
      expect(historyOf('struck_').slice(-STRUCK_SUBS)).toEqual(Array.from({ length: STRUCK_SUBS }, () => 200));
      // The busy orgs still have most of their queues: this was not just waiting for them to finish.
      for (let o = 0; o < count; o++) expect(_webhookOrgState(`busy${o}`).held).toBeGreaterThan(WEBHOOK_ORG_QUEUE_EVENTS / 2);
      expect(_webhookOrgState('struck').overruns).toBeGreaterThanOrEqual(WEBHOOK_STRUCK_AT);
    },
  );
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

describe('SECURITY: a database blip does not cost deliveries', () => {
  const DOWN = () => Promise.reject(new Error('db down'));
  /** The reads fail `times` times, then answer as usual. */
  function readsFail(times: number) {
    for (let i = 0; i < times; i++) mocks.findUnique.mockImplementationOnce(DOWN);
  }
  const [FIRST_WAIT, SECOND_WAIT, THIRD_WAIT] = WEBHOOK_SUBSCRIPTION_READ_RETRY_MS;

  it('one failed read: the delivery waits a moment and goes out (was: dropped for good)', async () => {
    orgsHold(1);
    readsFail(1);
    expect(await timeToDeliver(eventFor('org'))).toBe(FIRST_WAIT + 30);
    expect(requests).toHaveLength(1);
    expect(historyOf('org_')).toEqual([200]);
    expect(_webhookSubscriptionState('org_sub_0')).toMatchObject({ failures: 0, overruns: 0, lane: 'quick' });
    expect(_webhookOrgState('org').overruns).toBe(0);
  });

  it('three failed reads: still delivered, after the three waits', async () => {
    orgsHold(1);
    readsFail(3);
    expect(await timeToDeliver(eventFor('org'))).toBe(FIRST_WAIT + SECOND_WAIT + THIRD_WAIT + 30);
    expect(historyOf('org_')).toEqual([200]);
  });

  it('four failed reads: only then is it given up, with a counted note; the next event is not affected', async () => {
    orgsHold(1);
    readsFail(4);
    expect(await timeToDeliver(eventFor('org', 0))).toBe(FIRST_WAIT + SECOND_WAIT + THIRD_WAIT);
    expect(requests).toHaveLength(0);
    expect(await timeToDeliver(eventFor('org', 1))).toBe(30);
    await advance(100);
    expect(historyOf('org_')).toEqual([
      'not delivered: 1 event dropped, the settings of the webhook could not be read',
      200,
    ]);
  });

  it('a read that hangs is given up after two seconds and tried again', async () => {
    orgsHold(1);
    mocks.findUnique.mockImplementationOnce(() => new Promise(() => undefined));
    expect(await timeToDeliver(eventFor('org'))).toBe(WEBHOOK_SUBSCRIPTION_READ_TIMEOUT_MS + FIRST_WAIT + 30);
    expect(historyOf('org_')).toEqual([200]);
  });

  it('SECURITY: while it waits the delivery keeps its place, holds no slot, and nothing is counted against anyone', async () => {
    orgsHold(1);
    behaviour = () => ({ answer: 30 });
    // Three events for one webhook; the first one's read fails twice.
    readsFail(1);
    for (let n = 0; n < 3; n++) dispatchWebhooks(eventFor('org', n));
    await advance(10);
    // Waiting for its second read: no slot is held for it, and another org is served meanwhile.
    expect(_webhookQueueStats()).toMatchObject({ active: 0 });
    expect(await timeToDeliver(eventFor('other'))).toBe(30);
    expect(requests.map((r) => r.org)).toEqual(['other']);

    await advance(FIRST_WAIT + 200);
    // In the order they were queued.
    expect(requests.filter((r) => r.org === 'org').map((r) => r.envelopeId)).toEqual(['env_0', 'env_1', 'env_2']);
    expect(historyOf('org_')).toEqual([200, 200, 200]);
    expect(_webhookOrgState('org').overruns).toBe(0);
  });

  it('a database down for 4 seconds delays every org\'s deliveries and loses none', async () => {
    orgsHold(2);
    let down = true;
    mocks.findUnique.mockImplementation(async (args: { where: { id: string } }) => {
      if (down) throw new Error('db down');
      return mocks.rows.get(args.where.id) ?? null;
    });
    setTimeout(() => (down = false), 4000);
    for (let o = 0; o < 40; o++) dispatchWebhooks(eventFor(`org${o}`));
    await advance(4000 + FIRST_WAIT + SECOND_WAIT + THIRD_WAIT + 1000);
    expect(requests).toHaveLength(80);
    expect(historyOf('org')).toEqual(Array.from({ length: 80 }, () => 200));
  });
});
