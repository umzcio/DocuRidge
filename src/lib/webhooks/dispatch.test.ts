import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHmac } from 'node:crypto';

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  callCreate: vi.fn(),
  callFindMany: vi.fn(),
  callDeleteMany: vi.fn(),
  dnsLookup: vi.fn(),
}));
vi.mock('node:dns/promises', () => ({ lookup: mocks.dnsLookup, default: { lookup: mocks.dnsLookup } }));
vi.mock('../prisma', () => ({
  prisma: {
    webhookSubscription: { findMany: mocks.findMany },
    webhookCall: { create: mocks.callCreate, findMany: mocks.callFindMany, deleteMany: mocks.callDeleteMany },
  },
}));
vi.mock('../logger', () => ({ childLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn() }) }));

import {
  deliverWebhookEvent,
  dispatchWebhooks,
  _resetWebhookHealth,
  _webhookQueueIdle,
  _webhookQueueStats,
} from './dispatch';
import {
  WEBHOOK_DELIVERY_TIMEOUT_MS,
  WEBHOOK_GLOBAL_CONCURRENCY,
  WEBHOOK_HISTORY_KEEP,
  WEBHOOK_ORG_CONCURRENCY,
  WEBHOOK_ORG_QUEUE_EVENTS,
  WEBHOOK_SUSPEND_AFTER_FAILURES,
} from './limits';

const EVENT = {
  type: 'envelope.sent',
  envelopeId: 'env_1',
  orgId: 'org_1',
  occurredAt: new Date('2026-01-01T00:00:00Z'),
};

function sub(url: string) {
  return { id: `sub_${url}`, url, secret: 'shh', events: [] as string[], enabled: true, orgId: 'org_1' };
}

let server: http.Server;
let port: number;
const hits: { headers: http.IncomingHttpHeaders; body: string; path: string }[] = [];
let respond: (res: http.ServerResponse) => void;
let inFlight = 0;
let maxInFlight = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    res.on('close', () => inFlight--);
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      hits.push({ headers: req.headers, body, path: req.url ?? '' });
      respond(res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  hits.length = 0;
  respond = (res) => res.end('ok');
  mocks.findMany.mockReset();
  mocks.callCreate.mockReset().mockResolvedValue({});
  mocks.callFindMany.mockReset().mockResolvedValue([]);
  mocks.callDeleteMany.mockReset().mockResolvedValue({ count: 0 });
  mocks.dnsLookup.mockReset();
  delete process.env.WEBHOOK_ALLOWED_INTERNAL_HOSTS;
  delete process.env.WEBHOOK_MAX_SUBSCRIPTIONS_PER_ORG;
  _resetWebhookHealth();
  inFlight = 0;
  maxInFlight = 0;
});

afterEach(async () => {
  await _webhookQueueIdle();
  vi.restoreAllMocks();
});

function failurePayloads() {
  return mocks.callCreate.mock.calls
    .map(([arg]) => (arg as { data: { payload: { error?: string } } }).data.payload.error)
    .filter(Boolean);
}

describe('deliverWebhookEvent — SSRF refusal at delivery time', () => {
  it('refuses a stored URL whose name resolves to a private address', async () => {
    mocks.findMany.mockResolvedValue([sub(`http://10.0.0.1.nip.io:${port}/`)]);
    mocks.dnsLookup.mockResolvedValue([{ address: '10.0.0.1', family: 4 }]);
    await deliverWebhookEvent(EVENT);
    expect(failurePayloads()).toEqual(['refused target (private_address)']);
    expect(hits).toHaveLength(0);
  });

  it('refuses a name that rebinds to loopback', async () => {
    mocks.findMany.mockResolvedValue([sub(`http://rebind.example.com:${port}/`)]);
    mocks.dnsLookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    await deliverWebhookEvent(EVENT);
    expect(failurePayloads()).toEqual(['refused target (loopback)']);
    expect(hits).toHaveLength(0);
  });

  it('refuses a stored IPv4-mapped IPv6 literal without connecting', async () => {
    mocks.findMany.mockResolvedValue([sub(`http://[::ffff:7f00:1]:${port}/`)]);
    await deliverWebhookEvent(EVENT);
    expect(failurePayloads()).toEqual(['refused target (loopback)']);
    expect(mocks.dnsLookup).not.toHaveBeenCalled();
    expect(hits).toHaveLength(0);
  });

  it('refuses a stored Docker service name without looking it up', async () => {
    mocks.findMany.mockResolvedValue([sub('http://docuridge_mailhog.docuridge_internal:8025/api/v2/jim')]);
    await deliverWebhookEvent(EVENT);
    expect(failurePayloads()).toEqual(['refused target (non_public_hostname)']);
    expect(mocks.dnsLookup).not.toHaveBeenCalled();
  });
});

describe('deliverWebhookEvent — delivery to a vetted target', () => {
  it('POSTs the signed body to the pinned address of an allowlisted receiver', async () => {
    process.env.WEBHOOK_ALLOWED_INTERNAL_HOSTS = 'receiver.example.com';
    mocks.findMany.mockResolvedValue([sub(`http://receiver.example.com:${port}/hook`)]);
    mocks.dnsLookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    await deliverWebhookEvent(EVENT);

    expect(hits).toHaveLength(1);
    const hit = hits[0]!;
    const expectedSig = createHmac('sha256', 'shh').update(hit.body).digest('hex');
    expect(hit.headers['x-docuridge-signature']).toBe(`sha256=${expectedSig}`);
    expect(hit.headers['x-docuridge-event']).toBe('envelope.sent');
    expect(hit.headers.host).toBe(`receiver.example.com:${port}`);
    expect(JSON.parse(hit.body)).toMatchObject({ event: 'envelope.sent', envelopeId: 'env_1' });
    expect(mocks.callCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ responseStatus: 200 }),
    });
    expect(mocks.dnsLookup).toHaveBeenCalledTimes(1);
  });

  it('records a redirect as a failure instead of following it', async () => {
    process.env.WEBHOOK_ALLOWED_INTERNAL_HOSTS = 'receiver.example.com';
    respond = (res) => {
      res.statusCode = 307;
      res.setHeader('location', 'http://127.0.0.1:1/');
      res.end();
    };
    mocks.findMany.mockResolvedValue([sub(`http://receiver.example.com:${port}/hook`)]);
    mocks.dnsLookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    await deliverWebhookEvent(EVENT);
    expect(hits).toHaveLength(1);
    expect(failurePayloads()).toEqual(['HTTP 307']);
  });
});

// ─── Bounds ─────────────────────────────────────────────────────────────

const RECEIVER = 'receiver.example.com';

/** `count` enabled subscriptions of `orgId`, oldest first, each with its own path on the local receiver. */
function subsOf(orgId: string, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `${orgId}_sub_${i}`,
    url: `http://${RECEIVER}:${port}/${orgId}/${i}`,
    secret: 'shh',
    events: [] as string[],
    enabled: true,
    orgId,
  }));
}

/** Answer `findMany` the way the database would: the org's rows, cut to `take`. */
function holdSubscriptions(byOrg: Record<string, ReturnType<typeof subsOf>>) {
  mocks.findMany.mockImplementation(async (args: { where: { orgId: string }; take?: number }) =>
    (byOrg[args.where.orgId] ?? []).slice(0, args.take),
  );
}

function allowReceiver() {
  process.env.WEBHOOK_ALLOWED_INTERNAL_HOSTS = RECEIVER;
  mocks.dnsLookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
}

function eventFor(orgId: string, n = 0) {
  return { ...EVENT, orgId, envelopeId: `env_${n}` };
}

describe('deliverWebhookEvent — fan-out is bounded whatever the subscription count', () => {
  it('SECURITY: one event in an org holding 200 subscriptions opens at most the per-org number of connections', async () => {
    allowReceiver();
    holdSubscriptions({ org_1: subsOf('org_1', 200) });
    respond = (res) => setTimeout(() => res.end('ok'), 15);

    await deliverWebhookEvent(eventFor('org_1'));

    // Was: 200 requests, 167 in flight at once, 200 lookups, 200 history rows.
    expect(hits).toHaveLength(10);
    expect(maxInFlight).toBeLessThanOrEqual(WEBHOOK_ORG_CONCURRENCY);
    expect(mocks.dnsLookup).toHaveBeenCalledTimes(10);
    expect(mocks.callCreate).toHaveBeenCalledTimes(10);
  });

  it('an org over the limit keeps delivering to its oldest enabled subscriptions', async () => {
    allowReceiver();
    holdSubscriptions({ org_1: subsOf('org_1', 14) });

    await deliverWebhookEvent(eventFor('org_1'));

    expect(mocks.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId: 'org_1', enabled: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 10,
      }),
    );
    expect(hits.map((h) => h.path).sort()).toEqual(
      Array.from({ length: 10 }, (_, i) => `/org_1/${i}`).sort(),
    );
  });

  it('honours WEBHOOK_MAX_SUBSCRIPTIONS_PER_ORG', async () => {
    process.env.WEBHOOK_MAX_SUBSCRIPTIONS_PER_ORG = '3';
    allowReceiver();
    holdSubscriptions({ org_1: subsOf('org_1', 200) });
    await deliverWebhookEvent(eventFor('org_1'));
    expect(hits).toHaveLength(3);
  });

  it('SECURITY: many orgs at once stay under the process-wide connection limit, and every delivery still arrives', async () => {
    allowReceiver();
    const orgs = Array.from({ length: 12 }, (_, i) => `org_${i}`);
    holdSubscriptions(Object.fromEntries(orgs.map((o) => [o, subsOf(o, 10)])));
    respond = (res) => setTimeout(() => res.end('ok'), 15);

    await Promise.all(orgs.map((o) => deliverWebhookEvent(eventFor(o))));

    expect(hits).toHaveLength(120);
    expect(maxInFlight).toBeLessThanOrEqual(WEBHOOK_GLOBAL_CONCURRENCY);
    // Control: the limit is used, not just respected by running one at a time.
    expect(maxInFlight).toBeGreaterThan(WEBHOOK_ORG_CONCURRENCY);
  });

  it('SECURITY: name lookups in flight stay at two for the process and one per org', async () => {
    process.env.WEBHOOK_ALLOWED_INTERNAL_HOSTS = RECEIVER;
    let lookups = 0;
    let maxLookups = 0;
    mocks.dnsLookup.mockImplementation(async () => {
      lookups++;
      maxLookups = Math.max(maxLookups, lookups);
      await new Promise((r) => setTimeout(r, 10));
      lookups--;
      return [{ address: '127.0.0.1', family: 4 }];
    });
    const orgs = ['org_a', 'org_b', 'org_c', 'org_d', 'org_e'];
    holdSubscriptions(Object.fromEntries(orgs.map((o) => [o, subsOf(o, 4)])));

    await Promise.all(orgs.map((o) => deliverWebhookEvent(eventFor(o))));

    expect(hits).toHaveLength(20);
    expect(maxLookups).toBe(2);
  });
});

describe('dispatchWebhooks — a bounded queue off the request path', () => {
  it("starts no database or network work on the caller's stack", async () => {
    allowReceiver();
    holdSubscriptions({ org_1: subsOf('org_1', 1) });

    dispatchWebhooks(eventFor('org_1'));

    expect(mocks.findMany).not.toHaveBeenCalled();
    expect(_webhookQueueStats().queuedEvents).toBe(1);
    await _webhookQueueIdle();
    expect(hits).toHaveLength(1);
    expect(_webhookQueueStats()).toEqual({ active: 0, queuedEvents: 0, queuedBytes: 0, orgs: 0 });
  });

  it('never throws into the caller, even for an event that cannot be serialized', () => {
    const data: Record<string, unknown> = {};
    data.self = data;
    expect(() => dispatchWebhooks({ ...eventFor('org_1'), data })).not.toThrow();
    expect(_webhookQueueStats().queuedEvents).toBe(0);
  });

  it('SECURITY: events arriving faster than they drain are dropped past the per-org bound, and the drop is recorded', async () => {
    allowReceiver();
    holdSubscriptions({ org_1: subsOf('org_1', 1), org_2: subsOf('org_2', 1) });

    for (let i = 0; i < WEBHOOK_ORG_QUEUE_EVENTS + 50; i++) dispatchWebhooks(eventFor('org_1', i));

    expect(_webhookQueueStats().queuedEvents).toBe(WEBHOOK_ORG_QUEUE_EVENTS);
    // One org's full queue is its own: another org's event is still accepted.
    dispatchWebhooks(eventFor('org_2', 0));
    expect(_webhookQueueStats().queuedEvents).toBe(WEBHOOK_ORG_QUEUE_EVENTS + 1);

    await _webhookQueueIdle();
    expect(hits.filter((h) => h.path.startsWith('/org_1/'))).toHaveLength(WEBHOOK_ORG_QUEUE_EVENTS);
    expect(hits.filter((h) => h.path.startsWith('/org_2/'))).toHaveLength(1);
    expect(failurePayloads()).toEqual(['not delivered: 50 events dropped, delivery queue full']);
  });

  it("SECURITY: one org's backlog does not hold up another org's event", async () => {
    allowReceiver();
    holdSubscriptions({ org_busy: subsOf('org_busy', 2), org_quiet: subsOf('org_quiet', 1) });
    respond = (res) => setTimeout(() => res.end('ok'), 10);

    for (let i = 0; i < 60; i++) dispatchWebhooks(eventFor('org_busy', i));
    await deliverWebhookEvent(eventFor('org_quiet'));

    // The quiet org's event is done while most of the busy org's are still waiting.
    expect(_webhookQueueStats().queuedEvents).toBeGreaterThan(40);
    expect(hits.filter((h) => h.path.startsWith('/org_quiet/'))).toHaveLength(1);
    await _webhookQueueIdle();
    expect(hits).toHaveLength(121);
  });
});

describe('deliverWebhookEvent — the response body is never read', () => {
  it('SECURITY: a large body on a 200 is a delivered event, not megabytes held in memory', async () => {
    allowReceiver();
    holdSubscriptions({ org_1: subsOf('org_1', 1) });
    respond = (res) => res.end(Buffer.alloc(3 * 1024 * 1024, 0x61));

    await deliverWebhookEvent(eventFor('org_1'));

    expect(failurePayloads()).toEqual([]);
    expect(mocks.callCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ responseStatus: 200 }) });
  });

  it('a receiver that never finishes its body does not hold the delivery slot', async () => {
    allowReceiver();
    holdSubscriptions({ org_1: subsOf('org_1', 1) });
    const open: http.ServerResponse[] = [];
    respond = (res) => {
      res.writeHead(200);
      res.write('still going');
      open.push(res);
    };

    const started = Date.now();
    await deliverWebhookEvent(eventFor('org_1'));

    expect(Date.now() - started).toBeLessThan(2000);
    expect(mocks.callCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ responseStatus: 200 }) });
    for (const res of open) res.destroy();
  });
});

describe('deliverWebhookEvent — one deadline per delivery', () => {
  it('gives up on a receiver that never answers, records it and frees the slot', async () => {
    allowReceiver();
    holdSubscriptions({ org_1: subsOf('org_1', 1) });
    const open: http.ServerResponse[] = [];
    respond = (res) => open.push(res);

    const started = Date.now();
    await deliverWebhookEvent(eventFor('org_1'));

    expect(Date.now() - started).toBeLessThan(WEBHOOK_DELIVERY_TIMEOUT_MS + 1500);
    expect(failurePayloads()).toEqual(['no response within 5 s']);
    await _webhookQueueIdle();
    expect(_webhookQueueStats().active).toBe(0);
    for (const res of open) res.destroy();
  }, 10_000);

  it('SECURITY: a delivery that gets no lookup slot before its deadline fails without a lookup, and is not held against the receiver', async () => {
    process.env.WEBHOOK_ALLOWED_INTERNAL_HOSTS = RECEIVER;
    // Two other orgs' receiver names resolve so slowly that their lookups outlive the deadline.
    const stuck: Array<(v: unknown) => void> = [];
    mocks.dnsLookup.mockImplementation(() => new Promise((resolve) => stuck.push(resolve)));
    holdSubscriptions({ org_slow1: subsOf('org_slow1', 1), org_slow2: subsOf('org_slow2', 1), org_victim: subsOf('org_victim', 1) });

    const slow = [deliverWebhookEvent(eventFor('org_slow1')), deliverWebhookEvent(eventFor('org_slow2'))];
    await new Promise((r) => setTimeout(r, 50));
    await deliverWebhookEvent(eventFor('org_victim'));
    await Promise.all(slow);

    // Only the two slots' worth of lookups ever started.
    expect(mocks.dnsLookup).toHaveBeenCalledTimes(2);
    expect(failurePayloads().sort()).toEqual([
      'no response within 5 s',
      'no response within 5 s',
      'not delivered: name resolution busy',
    ]);
    for (const settle of stuck) settle([{ address: '127.0.0.1', family: 4 }]);
  }, 15_000);
});

describe('deliverWebhookEvent — failing subscriptions are suspended', () => {
  it('SECURITY: stops calling a receiver after repeated failures, then tries once per back-off period', async () => {
    allowReceiver();
    holdSubscriptions({ org_1: subsOf('org_1', 1) });
    respond = (res) => {
      res.statusCode = 500;
      res.end();
    };
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const rows = () =>
      mocks.callCreate.mock.calls.map(([arg]) => (arg as { data: { payload: Record<string, unknown> } }).data.payload);

    for (let i = 0; i < WEBHOOK_SUSPEND_AFTER_FAILURES; i++) await deliverWebhookEvent(eventFor('org_1', i));
    expect(hits).toHaveLength(WEBHOOK_SUSPEND_AFTER_FAILURES);
    expect(rows().at(-1)).toEqual({ error: 'HTTP 500', suspendedForSeconds: 60 });

    // Suspended: further events cost neither a request nor a history row.
    for (let i = 0; i < 20; i++) await deliverWebhookEvent(eventFor('org_1', 100 + i));
    expect(hits).toHaveLength(WEBHOOK_SUSPEND_AFTER_FAILURES);
    expect(rows()).toHaveLength(WEBHOOK_SUSPEND_AFTER_FAILURES);

    // After the suspension one delivery goes through; it fails, and the next suspension is twice as long.
    now += 61_000;
    await deliverWebhookEvent(eventFor('org_1', 200));
    await deliverWebhookEvent(eventFor('org_1', 201));
    expect(hits).toHaveLength(WEBHOOK_SUSPEND_AFTER_FAILURES + 1);
    expect(rows().at(-1)).toEqual({ error: 'HTTP 500', suspendedForSeconds: 120 });

    // A receiver that recovers is delivered to normally again.
    respond = (res) => res.end('ok');
    now += 121_000;
    await deliverWebhookEvent(eventFor('org_1', 300));
    await deliverWebhookEvent(eventFor('org_1', 301));
    expect(hits).toHaveLength(WEBHOOK_SUSPEND_AFTER_FAILURES + 3);
    expect(rows().at(-1)).toEqual({ event: 'envelope.sent', envelopeId: 'env_301' });
  });

  it('does not suspend a receiver that fails now and then', async () => {
    allowReceiver();
    holdSubscriptions({ org_1: subsOf('org_1', 1) });
    for (let i = 0; i < 12; i++) {
      respond = (res) => {
        res.statusCode = i % 2 === 0 ? 500 : 200;
        res.end();
      };
      await deliverWebhookEvent(eventFor('org_1', i));
    }
    expect(hits).toHaveLength(12);
  });
});

describe('deliverWebhookEvent — delivery history is pruned', () => {
  it('SECURITY: keeps only the newest rows of a subscription', async () => {
    allowReceiver();
    holdSubscriptions({ org_1: subsOf('org_1', 1) });
    const cutoff = new Date('2026-01-01T00:00:00Z');
    mocks.callFindMany.mockResolvedValue([{ createdAt: cutoff }]);

    for (let i = 0; i < 45; i++) await deliverWebhookEvent(eventFor('org_1', i));

    // On the first row after a start, then once per 20 rows.
    expect(mocks.callFindMany).toHaveBeenCalledTimes(3);
    expect(mocks.callFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { subscriptionId: 'org_1_sub_0' }, skip: WEBHOOK_HISTORY_KEEP - 1, take: 1 }),
    );
    expect(mocks.callDeleteMany).toHaveBeenCalledWith({
      where: { subscriptionId: 'org_1_sub_0', createdAt: { lt: cutoff } },
    });
  });

  it('a failing history write does not fail the delivery or leak its slot', async () => {
    allowReceiver();
    holdSubscriptions({ org_1: subsOf('org_1', 3) });
    mocks.callCreate.mockRejectedValue(new Error('db down'));
    await deliverWebhookEvent(eventFor('org_1'));
    expect(hits).toHaveLength(3);
    await _webhookQueueIdle();
    expect(_webhookQueueStats().active).toBe(0);
  });
});
