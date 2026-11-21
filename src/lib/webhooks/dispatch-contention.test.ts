/**
 * What one set of tenants can do to another through the dispatcher.
 *
 * Run with every time limit at one fifth of production (`SCALE`), against a
 * real local receiver, so that hostile receivers "answering 200 after 4.9 s"
 * and whole fair-queuing rounds fit in a test. Bounds below are written in
 * production units and scaled.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const SCALE = 5;

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  callCreate: vi.fn(),
  dnsLookup: vi.fn(),
}));
vi.mock('./limits', async (importOriginal) => {
  const real = await importOriginal<typeof import('./limits')>();
  return {
    ...real,
    WEBHOOK_QUICK_MS: real.WEBHOOK_QUICK_MS / 5,
    WEBHOOK_DELIVERY_TIMEOUT_MS: real.WEBHOOK_DELIVERY_TIMEOUT_MS / 5,
    WEBHOOK_LOAD_TIMEOUT_MS: real.WEBHOOK_LOAD_TIMEOUT_MS / 5,
    WEBHOOK_DNS_GATE_WAIT_MS: real.WEBHOOK_DNS_GATE_WAIT_MS / 5,
  };
});
vi.mock('node:dns/promises', () => ({ lookup: mocks.dnsLookup, default: { lookup: mocks.dnsLookup } }));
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
  _webhookQueueIdle,
  _webhookQueueStats,
  _webhookSubscriptionState,
} from './dispatch';
import {
  WEBHOOK_DELIVERY_TIMEOUT_MS,
  WEBHOOK_GLOBAL_QUEUE_EVENTS,
  WEBHOOK_ORG_QUEUE_EVENTS,
  WEBHOOK_ORG_SLOW_BACKLOG,
  WEBHOOK_QUICK_CONCURRENCY,
  WEBHOOK_QUICK_MS,
  WEBHOOK_SLOW_CONCURRENCY,
  WEBHOOK_STRUCK_QUICK_SLOTS,
  WEBHOOK_SUSPEND_AFTER_FAILURES,
} from './limits';

const RECEIVER = 'receiver.example.com';
/** Production milliseconds, as the scaled test sees them. */
const ms = (production: number) => production / SCALE;
const sleep = (t: number) => new Promise((r) => setTimeout(r, t));

let server: http.Server;
let port: number;
/** Requests seen, by first path segment (the org). */
const hits = new Map<string, number>();
/** How the receiver behaves for a path: delay before a 200, or never answer. */
let behaviour: (path: string) => number | 'never';
const open = new Set<http.ServerResponse>();

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = req.url ?? '';
    const org = path.split('/')[1] ?? '';
    hits.set(org, (hits.get(org) ?? 0) + 1);
    req.resume();
    open.add(res);
    res.on('close', () => open.delete(res));
    const delay = behaviour(path);
    if (delay === 'never') return;
    if (delay === 0) res.end('ok');
    else setTimeout(() => res.end('ok'), delay);
  });
  server.maxConnections = 1000;
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  for (const res of open) res.destroy();
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  hits.clear();
  behaviour = () => 0;
  mocks.findMany.mockReset();
  mocks.callCreate.mockReset().mockResolvedValue({});
  mocks.dnsLookup.mockReset().mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
  process.env.WEBHOOK_ALLOWED_INTERNAL_HOSTS = RECEIVER;
  _resetWebhookHealth();
});

afterEach(async () => {
  _dropWebhookQueues();
  for (const res of open) res.destroy();
  await _webhookQueueIdle();
});

function subsOf(orgId: string, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `${orgId}_sub_${i}`,
    url: `http://${RECEIVER}:${port}/${orgId}/${i}`,
    secret: 'shh',
    events: [] as string[],
  }));
}

/** Every org has `perOrg` subscriptions unless listed in `special`. */
function everyOrgHolds(perOrg: number, special: Record<string, ReturnType<typeof subsOf>> = {}) {
  mocks.findMany.mockImplementation(async (args: { where: { orgId: string }; take?: number }) =>
    (special[args.where.orgId] ?? subsOf(args.where.orgId, perOrg)).slice(0, args.take),
  );
}

function eventFor(orgId: string, n = 0) {
  return { type: 'envelope.sent', envelopeId: `env_${n}`, orgId, occurredAt: new Date('2026-01-01T00:00:00Z') };
}

/** History rows as `[subscriptionId, error | status]`. */
function history(): Array<[string, string | number | null]> {
  return mocks.callCreate.mock.calls.map(([arg]) => {
    const data = (arg as { data: { subscriptionId: string; payload: { error?: string }; responseStatus: number | null } }).data;
    return [data.subscriptionId, data.payload.error ?? data.responseStatus];
  });
}
const historyOf = (prefix: string) => history().filter(([id]) => id.startsWith(prefix)).map(([, what]) => what);

async function timed(run: () => Promise<void>): Promise<number> {
  const started = performance.now();
  await run();
  return performance.now() - started;
}

/**
 * `count` hostile orgs, 10 subscriptions each, every receiver answering 200
 * just inside the deadline (so nothing ever suspends them), each org with a
 * full queue of events.
 */
function hostileOrgsFlood(count: number) {
  behaviour = (path) => (path.startsWith('/evil') ? ms(4900) : 0);
  for (let o = 0; o < count; o++) {
    for (let i = 0; i < WEBHOOK_ORG_QUEUE_EVENTS; i++) dispatchWebhooks(eventFor(`evil${o}`, i));
  }
}

describe.each([12, 200])('SECURITY: %i hostile orgs with slow receivers and full queues', (hostile) => {
  it('do not get a well-behaved org\'s events dropped, and delay them by a bounded time', async () => {
    everyOrgHolds(10);
    hostileOrgsFlood(hostile);
    // The total is bounded however many orgs flood: room came out of the fullest queues.
    expect(_webhookQueueStats().queuedEvents).toBe(Math.min(hostile * WEBHOOK_ORG_QUEUE_EVENTS, WEBHOOK_GLOBAL_QUEUE_EVENTS));

    // The well-behaved org arrives last, with no record: the worst place to start from.
    // No hostile org has overrun yet, so each is level with it and gets one quick-lane
    // turn first, WEBHOOK_QUICK_MS long, on the slots not kept for struck orgs.
    const first = await timed(() => deliverWebhookEvent(eventFor('victim', 0)));
    const turns = Math.ceil(hostile / (WEBHOOK_QUICK_CONCURRENCY - WEBHOOK_STRUCK_QUICK_SLOTS));
    const firstBound = ms((turns + 5) * 1000);

    // From then on every hostile org is struck and the victim is behind none of them:
    // each of its 10 deliveries (2 at a time) waits at most for a quick-lane slot to
    // come free, which takes at most WEBHOOK_QUICK_MS.
    const later: number[] = [];
    for (let n = 1; n <= 15; n++) {
      later.push(await timed(() => deliverWebhookEvent(eventFor('victim', n))));
      await sleep(20);
    }
    const laterBound = ms(5 * 1000);
    later.sort((a, b) => a - b);
    // Measured on the reference host, in production seconds: first event 2.1 s (12 orgs)
    // and 33.3 s (200 orgs); later events 0.04 s median, 0.06 s worst, in both.
    expect(first).toBeLessThan(firstBound);
    expect(later.at(-1)!).toBeLessThan(laterBound);
    // Nothing of the victim's was dropped, skipped or ended early: 16 events to 10 subscriptions, all 200.
    expect(hits.get('victim')).toBe(160);
    expect(historyOf('victim_')).toEqual(Array.from({ length: 160 }, () => 200));
    // The hostile orgs are still being served, in the slow lane, and it is their own events that were dropped.
    expect(_webhookQueueStats().activeSlow).toBe(WEBHOOK_SLOW_CONCURRENCY);
    expect(_webhookQueueStats().queuedEvents).toBeLessThanOrEqual(WEBHOOK_GLOBAL_QUEUE_EVENTS);
  }, 60_000);
});

describe('SECURITY: the queue is shared out, not first come first served', () => {
  it('an arrival from an org with little waiting is let in when the total is full; the fullest org loses its newest event', async () => {
    // Loading never finishes for the flooders, so their queues only fill (the reviewer's reproduction).
    mocks.findMany.mockImplementation(({ where }: { where: { orgId: string } }) =>
      where.orgId.startsWith('evil') ? new Promise(() => undefined) : Promise.resolve(subsOf(where.orgId, 1)),
    );
    const flooders = WEBHOOK_GLOBAL_QUEUE_EVENTS / WEBHOOK_ORG_QUEUE_EVENTS + 2;
    for (let o = 0; o < flooders; o++) {
      for (let i = 0; i < WEBHOOK_ORG_QUEUE_EVENTS; i++) dispatchWebhooks(eventFor(`evil${o}`, i));
    }
    await new Promise((r) => setImmediate(r));
    for (let o = 0; o < flooders; o++) for (let i = 0; i < 5; i++) dispatchWebhooks(eventFor(`evil${o}`, 1000 + i));
    expect(_webhookQueueStats().queuedEvents).toBe(WEBHOOK_GLOBAL_QUEUE_EVENTS);

    // Was: resolved at once as dropped, with no query for the victim's subscriptions.
    const took = await timed(() => deliverWebhookEvent(eventFor('victim')));

    expect(hits.get('victim')).toBe(1);
    expect(historyOf('victim_')).toEqual([200]);
    expect(_webhookQueueStats().queuedEvents).toBeLessThanOrEqual(WEBHOOK_GLOBAL_QUEUE_EVENTS);
    // Even with every flooder's load hanging until its timeout, the victim's turn comes within
    // one round of them: ceil(orgs / quick slots) load timeouts.
    expect(took).toBeLessThan(ms((Math.ceil(flooders / WEBHOOK_QUICK_CONCURRENCY) + 1) * 5000));
  }, 30_000);

  it('an org that itself has the most waiting has its own arrival refused, and the count reaches its history', async () => {
    everyOrgHolds(1);
    behaviour = () => 'never';
    for (let i = 0; i < WEBHOOK_ORG_QUEUE_EVENTS + 7; i++) dispatchWebhooks(eventFor('greedy', i));
    expect(_webhookQueueStats().queuedEvents).toBe(WEBHOOK_ORG_QUEUE_EVENTS);
    await sleep(50);
    expect(historyOf('greedy_')).toContain('not delivered: 7 events dropped, delivery queue full');
  });
});

describe('SECURITY: congestion is never the receiver\'s failure', () => {
  /** Fill the slow lane with other orgs' deliveries that will sit there for the full deadline. */
  async function fillSlowLane(round: number) {
    for (let o = 0; o < WEBHOOK_SLOW_CONCURRENCY; o++) dispatchWebhooks(eventFor(`stuck${round}_${o}`));
    await sleep(WEBHOOK_QUICK_MS + 60);
    expect(_webhookQueueStats().activeSlow).toBe(WEBHOOK_SLOW_CONCURRENCY);
  }

  it('a delivery ended because the slow lane was full is recorded as not delivered, and never suspends the subscription', async () => {
    everyOrgHolds(1);
    // The victim's receiver answers, but takes longer than the quick lane allows.
    behaviour = (path) => (path.startsWith('/stuck') ? 'never' : ms(1500));

    for (let round = 0; round < WEBHOOK_SUSPEND_AFTER_FAILURES + 2; round++) {
      await fillSlowLane(round);
      await deliverWebhookEvent(eventFor('victim', round));
      // Let the stuck deliveries run out their deadline before the next round.
      await sleep(WEBHOOK_DELIVERY_TIMEOUT_MS);
      if (round === 0) {
        expect(historyOf('victim_')).toEqual([
          'not delivered: no answer within 0.2 s and every slot for slower receivers was in use',
        ]);
        // From now on it queues for the slow lane instead of being ended.
        expect(_webhookSubscriptionState('victim_sub_0')).toEqual({ lane: 'slow', failures: 0 });
      }
    }
    expect(_webhookSubscriptionState('victim_sub_0').failures).toBe(0);
    expect(historyOf('victim_').filter((what) => what === 200).length).toBeGreaterThan(0);
  }, 30_000);

  it('a receiver that never answers is given the full deadline in the slow lane, recorded, and its slot freed', async () => {
    everyOrgHolds(1);
    behaviour = () => 'never';
    const took = await timed(() => deliverWebhookEvent(eventFor('org_1')));
    expect(took).toBeGreaterThanOrEqual(WEBHOOK_DELIVERY_TIMEOUT_MS - 20);
    expect(took).toBeLessThan(WEBHOOK_DELIVERY_TIMEOUT_MS + 400);
    expect(historyOf('org_1_')).toEqual(['no response within 1 s']);
    expect(_webhookSubscriptionState('org_1_sub_0')).toEqual({ lane: 'slow', failures: 1 });
    await _webhookQueueIdle();
    expect(_webhookQueueStats().active).toBe(0);
  });

  it('the wait for a system-lookup slot is not the receiver\'s time, and getting none is not its failure', async () => {
    everyOrgHolds(1);
    // Two other orgs' allowlisted names take the two system-lookup slots and do not return.
    const stuck: Array<(v: unknown) => void> = [];
    mocks.dnsLookup.mockImplementation((hostname: string) =>
      stuck.length < 2 ? new Promise((resolve) => stuck.push(resolve)) : Promise.resolve([{ address: '127.0.0.1', family: 4 }]),
    );
    dispatchWebhooks(eventFor('slowdns1'));
    dispatchWebhooks(eventFor('slowdns2'));
    await sleep(30);

    // No slot within the gate's wait: ended without a lookup, as congestion.
    for (let n = 0; n < WEBHOOK_SUSPEND_AFTER_FAILURES + 1; n++) await deliverWebhookEvent(eventFor('victim', n));
    expect(historyOf('victim_')).toEqual(
      Array.from({ length: WEBHOOK_SUSPEND_AFTER_FAILURES + 1 }, () => 'not delivered: name resolution busy'),
    );
    expect(_webhookSubscriptionState('victim_sub_0').failures).toBe(0);
    expect(mocks.dnsLookup).toHaveBeenCalledTimes(2);

    // A slot that comes free late: the receiver still gets its whole deadline from that moment.
    // It answers after 4 s; with the 1.5 s spent waiting counted, that would have been a timeout.
    behaviour = (path) => (path.startsWith('/victim') ? ms(4000) : 0);
    setTimeout(() => stuck[0]!([{ address: '127.0.0.1', family: 4 }]), ms(1500));
    await deliverWebhookEvent(eventFor('victim', 99));
    expect(historyOf('victim_').at(-1)).toBe(200);
    for (const settle of stuck) settle([{ address: '127.0.0.1', family: 4 }]);
  }, 30_000);
});

describe('lanes', () => {
  it('a subscription that overran returns to the quick lane after answering quickly twice in a row', async () => {
    everyOrgHolds(1);
    behaviour = () => ms(1500);
    await deliverWebhookEvent(eventFor('org_1', 0));
    expect(historyOf('org_1_')).toEqual([200]); // moved to a free slow-lane slot, not ended
    expect(_webhookSubscriptionState('org_1_sub_0').lane).toBe('slow');

    behaviour = () => 0;
    await deliverWebhookEvent(eventFor('org_1', 1));
    expect(_webhookSubscriptionState('org_1_sub_0').lane).toBe('slow');
    await deliverWebhookEvent(eventFor('org_1', 2));
    expect(_webhookSubscriptionState('org_1_sub_0').lane).toBe('quick');

    // The second time it takes four.
    behaviour = () => ms(1500);
    await deliverWebhookEvent(eventFor('org_1', 3));
    behaviour = () => 0;
    for (let n = 4; n < 7; n++) await deliverWebhookEvent(eventFor('org_1', n));
    expect(_webhookSubscriptionState('org_1_sub_0').lane).toBe('slow');
    await deliverWebhookEvent(eventFor('org_1', 7));
    expect(_webhookSubscriptionState('org_1_sub_0').lane).toBe('quick');
  });

  it('SECURITY: an org\'s slow subscription does not hold up its quick ones; past a small backlog its events are skipped and noted', async () => {
    everyOrgHolds(3);
    // Subscription 0 answers after 3 s; 1 and 2 at once.
    behaviour = (path) => (path.endsWith('/0') ? ms(3000) : 0);
    const events = 60;
    const took = await timed(async () => {
      const done: Promise<void>[] = [];
      for (let n = 0; n < events; n++) done.push(deliverWebhookEvent(eventFor('mixed', n)));
      // The quick subscriptions have every event long before the slow one has worked through a few.
      while (historyOf('mixed_sub_1').length < events || historyOf('mixed_sub_2').length < events) await sleep(10);
    });
    expect(took).toBeLessThan(ms(3000) * 3);
    expect(historyOf('mixed_sub_1')).toEqual(Array.from({ length: events }, () => 200));

    // The slow one keeps a bounded backlog; what did not fit is counted and reaches its history.
    await sleep(ms(3000) + 100);
    const slow = historyOf('mixed_sub_0');
    const skipped = slow.find((what) => typeof what === 'string' && what.includes('skipped'));
    expect(skipped).toMatch(/^not delivered: \d+ events skipped, the receiver answers more slowly than events arrive$/);
    const count = Number(/(\d+) events/.exec(String(skipped))![1]);
    expect(count).toBeGreaterThanOrEqual(events - WEBHOOK_ORG_SLOW_BACKLOG - 4);
  }, 30_000);
});
