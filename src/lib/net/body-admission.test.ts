import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  BODY_BUSY_RETRY_AFTER_SECONDS,
  BODY_MAX_WAITING,
  BODY_MAX_WAITING_PER_ADDRESS,
  COUNTED_BODY_MIN,
  admitBody,
  admitRequest,
  bodiesWaiting,
  bodyAdmissionTimes,
  bodyBytesInFlight,
  bodyInFlightLimits,
  installBodyAdmission,
  resetBodiesInFlight,
  setBodyAdmissionTimesForTests,
} from './body-admission';
import { builderPreviewTimeoutMs, builderSaveTimeoutMs } from '../envelopes/document-work';

/**
 * Request bodies in flight are bounded for the whole process and per client
 * address, at the HTTP server, where a request's end is seen as well as its
 * beginning.
 */

const MiB = 1024 * 1024;
/** Shaped like a signing token; it verifies as nothing. */
const TOKEN =
  'eyJhbGciOiJIUzI1NiJ9.eyJlbnZlbG9wZUlkIjoiZTEiLCJyZWNpcGllbnRJZCI6InIxIiwianRpIjoiajEiLCJpYXQiOjEsImV4cCI6Mn0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

beforeEach(() => {
  resetBodiesInFlight();
});
afterEach(() => {
  delete process.env.BODY_IN_FLIGHT_MAX_BYTES;
  delete process.env.BODY_IN_FLIGHT_PER_ADDRESS_BYTES;
  delete process.env.TRUSTED_PROXY_HOPS;
  setBodyAdmissionTimesForTests(null);
});

describe('admitBody', () => {
  it('holds all addresses together to the total, and each to its share', async () => {
    expect(bodyInFlightLimits()).toEqual({ total: 256 * MiB, perAddress: 100 * MiB });
    // One address: two uploads of the largest size, and no third.
    const first = await admitBody('198.51.100.1', 50 * MiB);
    const second = await admitBody('198.51.100.1', 50 * MiB);
    expect(first.ok && second.ok).toBe(true);
    expect(await admitBody('198.51.100.1', 1 * MiB)).toEqual({ ok: false });
    expect(bodyBytesInFlight('198.51.100.1')).toBe(100 * MiB);
    // Others still have room, until the total is reached.
    const others = await Promise.all(['198.51.100.2', '198.51.100.3', '198.51.100.4'].map((address) => admitBody(address, 50 * MiB)));
    expect(others.map((o) => o.ok)).toEqual([true, true, true]);
    expect(bodyBytesInFlight()).toBe(250 * MiB);
    expect(await admitBody('198.51.100.5', 6 * MiB)).toEqual({ ok: true, release: expect.any(Function) });
    // Whatever many addresses declare, never more than the total is admitted: one more waits for room.
    const waiting = admitBody('198.51.100.6', 50 * MiB);
    await new Promise((r) => setTimeout(r, 5));
    expect(bodiesWaiting()).toBe(1);
    expect(bodyBytesInFlight()).toBe(256 * MiB);

    // Released once, however often the release is called, and the room goes to the one waiting.
    if (!first.ok) throw new Error('not admitted');
    first.release();
    first.release();
    expect((await waiting).ok).toBe(true);
    expect(bodyBytesInFlight()).toBe(256 * MiB);
    expect(bodyBytesInFlight('198.51.100.1')).toBe(50 * MiB);
  });

  it('sizes how long a body may be held from the builder\'s own limits, and waits longer than that', () => {
    // A preview: one job's wait and its time limit (30 s + 30 s); a Save/Send: 100 s.
    expect(builderPreviewTimeoutMs()).toBe(60_000);
    expect(builderSaveTimeoutMs()).toBe(100_000);
    expect(bodyAdmissionTimes()).toEqual({ holdMs: 120_000, waitMs: 130_000 });
  });

  it('keeps a signing body\'s room from builder requests, and gives it to a signer at once', async () => {
    // Builder requests from four addresses: four fit (200 MiB); a fifth would reach into the 36 MiB kept for others.
    const builders = await Promise.all(['198.51.100.11', '198.51.100.12', '198.51.100.13', '198.51.100.14'].map((a) => admitBody(a, 50 * MiB, 'builder')));
    expect(builders.every((b) => b.ok)).toBe(true);
    const fifth = admitBody('198.51.100.15', 50 * MiB, 'builder');
    await new Promise((r) => setTimeout(r, 5));
    expect(bodiesWaiting()).toBe(1);
    // A signing submission of the largest size fits at once.
    const signer = await admitBody('198.51.100.16', 36 * MiB, 'other');
    expect(signer.ok).toBe(true);
    expect(bodyBytesInFlight()).toBe(236 * MiB);
    for (const b of [...builders, signer]) if (b.ok) b.release();
    expect((await fifth).ok).toBe(true);
  });

  it('admits a signer at once, and queues a tenant, while tiny builder-kind posts fill the wait list', async () => {
    setBodyAdmissionTimesForTests({ holdMs: 120_000, waitMs: 2_000 });
    // Builder requests hold the builder's area: the 256 MiB less the 36 MiB kept for others.
    const holders = await Promise.all(
      ['198.51.100.21', '198.51.100.22', '198.51.100.23', '198.51.100.24'].map((a) => admitBody(a, 50 * MiB, 'builder')),
    );
    holders.push(await admitBody('198.51.100.25', 20 * MiB, 'builder'));
    expect(holders.every((h) => h.ok)).toBe(true);
    // 32 addresses, 16 smallest counted builder-kind posts each (any session cookie value makes one): the list is full.
    const stuffed: Array<Promise<{ ok: boolean }>> = [];
    for (let a = 0; a < BODY_MAX_WAITING / BODY_MAX_WAITING_PER_ADDRESS; a++) {
      for (let i = 0; i < BODY_MAX_WAITING_PER_ADDRESS; i++) stuffed.push(admitBody(`203.0.113.${a + 1}`, COUNTED_BODY_MIN + 1, 'builder'));
    }
    await new Promise((r) => setTimeout(r, 5));
    expect(bodiesWaiting()).toBe(BODY_MAX_WAITING);
    // A signer's 1 MiB submission fits the room kept for others: admitted at once.
    const signer = await admitBody('192.0.2.77', 1 * MiB, 'other');
    expect(signer.ok).toBe(true);
    // A tenant's builder upload does not fit yet: it is queued, at the expense of an address with sixteen waiting.
    const tenant = admitBody('192.0.2.78', 10 * MiB, 'builder');
    await new Promise((r) => setTimeout(r, 5));
    expect(bodiesWaiting()).toBe(BODY_MAX_WAITING);
    expect((await Promise.race(stuffed.map((p) => p.then((o) => o.ok)))) as boolean).toBe(false);
    for (const h of [...holders, signer]) if (h.ok) h.release();
    const admitted = await tenant;
    expect(admitted.ok).toBe(true);
    if (admitted.ok) admitted.release();
    for (const s of await Promise.all(stuffed)) if (s.ok) (s as { ok: true; release: () => void }).release();
    expect(bodyBytesInFlight()).toBe(0);
  });

  it('cannot be configured below the largest body one path takes', () => {
    process.env.BODY_IN_FLIGHT_MAX_BYTES = '1000';
    process.env.BODY_IN_FLIGHT_PER_ADDRESS_BYTES = '10';
    expect(bodyInFlightLimits()).toEqual({ total: 50 * MiB, perAddress: 50 * MiB });
    process.env.BODY_IN_FLIGHT_MAX_BYTES = String(80 * MiB);
    process.env.BODY_IN_FLIGHT_PER_ADDRESS_BYTES = String(500 * MiB);
    expect(bodyInFlightLimits()).toEqual({ total: 80 * MiB, perAddress: 80 * MiB });
  });
});

describe('the HTTP server with the bound installed', () => {
  // A server whose handler answers when told to, like an action that is still working.
  const pending: Array<() => void> = [];
  /** Which requests reached the handler, by their `x-id`, in order. */
  const reached: string[] = [];
  /** The answer of each request that reached the handler with an `x-id`. */
  const answers = new Map<string, () => void>();
  let handled = 0;
  let server: http.Server;
  let port = 0;

  beforeAll(async () => {
    installBodyAdmission(http);
    // Twice is once.
    installBodyAdmission(http);
    server = http.createServer((req, res) => {
      handled++;
      const id = String(req.headers['x-id'] ?? '');
      reached.push(id);
      req.resume();
      const answer = () => res.end('handled');
      pending.push(answer);
      if (id) answers.set(id, answer);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    answerAll();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  beforeEach(() => {
    handled = 0;
    reached.length = 0;
  });

  const answerAll = () => pending.splice(0).forEach((answer) => answer());

  interface Sent {
    /** The answer, or null when the connection ended without one. */
    response: Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string } | null>;
    /** Drop the connection, as a client that goes away does. */
    drop: () => void;
  }
  /**
   * Declare a body of `length` to `path` and send none of it: the headers are
   * all the bound goes by. `address`: as the proxy reports the client (null:
   * no proxy headers at all).
   */
  function declare(path: string, length: number, address: string | null, cookie?: string, id?: string): Sent {
    const request = http.request({
      host: '127.0.0.1',
      port,
      path,
      method: 'POST',
      // A connection of its own, so that dropping one is dropping that one.
      agent: false,
      headers: {
        'content-length': String(length),
        ...(address ? { 'x-real-ip': address, 'x-forwarded-for': address } : {}),
        ...(cookie ? { cookie } : {}),
        ...(id ? { 'x-id': id } : {}),
      },
    });
    const response = new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string } | null>((resolve) => {
      request.on('response', (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => (body += chunk.toString()));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        res.on('error', () => resolve(null));
      });
      request.on('error', () => resolve(null));
    });
    request.flushHeaders();
    return { response, drop: () => request.destroy() };
  }
  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 400 && !condition(); i++) await new Promise((r) => setTimeout(r, 5));
    expect(condition()).toBe(true);
  };
  /** Answer every request as it reaches the handler, until all of `sents` have their answers. */
  const settle = async (sents: Sent[]) => {
    let done = false;
    const all = Promise.all(sents.map((sent) => sent.response)).finally(() => (done = true));
    while (!done) {
      answerAll();
      await new Promise((r) => setTimeout(r, 5));
    }
    return all;
  };
  const builder = '/dashboard/envelopes/new';
  // Any value at all: the middleware cannot tell.
  const anyCookie = 'docuridge_session=not-a-session';

  it('refuses, unread, what would take one address past its share, with 503 and Retry-After; others are served', async () => {
    const held = [declare(builder, 50 * MiB, '203.0.113.7', anyCookie), declare(`/sign/${TOKEN}`, 36 * MiB, '203.0.113.7')];
    await until(() => handled === 2);
    expect(bodyBytesInFlight('203.0.113.7')).toBe(86 * MiB);

    const refused = await declare(builder, 50 * MiB, '203.0.113.7', anyCookie).response;
    expect(refused).toMatchObject({ status: 503, body: expect.stringMatching(/Try again shortly/) });
    expect(refused!.headers['retry-after']).toBe(String(BODY_BUSY_RETRY_AFTER_SECONDS));
    expect(refused!.headers.connection).toBe('close');
    // It never reached the handler, and holds nothing.
    expect(handled).toBe(2);
    expect(bodyBytesInFlight('203.0.113.7')).toBe(86 * MiB);

    // Another address is not affected.
    const other = declare(builder, 50 * MiB, '203.0.113.8', anyCookie);
    await until(() => handled === 3);
    expect(bodyBytesInFlight()).toBe(136 * MiB);

    // When the responses are done, the bytes are given back, and the address is served again.
    answerAll();
    for (const sent of [...held, other]) expect((await sent.response)?.status).toBe(200);
    await until(() => bodyBytesInFlight() === 0);
    const again = declare(builder, 50 * MiB, '203.0.113.7', anyCookie);
    await until(() => handled === 4);
    answerAll();
    expect((await again.response)?.status).toBe(200);
    for (const sent of [...held, other, again]) sent.drop();
    await until(() => bodyBytesInFlight() === 0);
  });

  it('holds every address together to the total: one over it waits, unread, and is served when room comes free', async () => {
    process.env.BODY_IN_FLIGHT_MAX_BYTES = String(136 * MiB);
    const held = [declare(builder, 50 * MiB, '203.0.113.20', anyCookie, 'a'), declare(builder, 50 * MiB, '203.0.113.21', anyCookie, 'b')];
    await until(() => handled === 2);
    // A third address, with a share of its own to spare, is over the total: it waits.
    const third = declare(builder, 50 * MiB, '203.0.113.30', anyCookie, 'c');
    await until(() => bodiesWaiting() === 1);
    expect(handled).toBe(2);
    // A smaller one, not the builder's, still fits (36 MiB are kept for those).
    const small = declare(`/sign/${TOKEN}`, 20 * MiB, '203.0.113.30');
    await until(() => handled === 3);
    expect(bodyBytesInFlight()).toBe(120 * MiB);
    // One holding ends: the one waiting is served.
    answers.get('a')!();
    expect((await held[0]!.response)?.status).toBe(200);
    await until(() => handled === 4);
    expect(reached.at(-1)).toBe('c');
    await settle([...held, third, small]);
    for (const sent of [...held, third, small]) sent.drop();
    await until(() => bodyBytesInFlight() === 0);
  });

  it('serves another tenant and a signer while six accounts on three addresses hold the builder\'s largest requests', async () => {
    // Two 50 MiB Save/Sends per address, each answered only when told, as a request still preparing its documents.
    const attackers = ['203.0.113.60', '203.0.113.61', '203.0.113.62'];
    const held: Sent[] = [];
    for (const round of ['a', 'b']) {
      for (const [i, address] of attackers.entries()) {
        const before = handled + bodiesWaiting();
        held.push(declare(builder, 50 * MiB, address, `docuridge_session=attacker-${i}${round}`, `attacker-${i}${round}`));
        await until(() => handled + bodiesWaiting() === before + 1);
      }
    }
    // Four fit (200 MiB); two wait, as the room left is kept for others than the builder.
    expect(handled).toBe(4);
    expect(bodiesWaiting()).toBe(2);
    // A signer's submission of the largest size is not kept waiting at all.
    const signer = declare(`/sign/${TOKEN}`, 36 * MiB, '198.51.100.70', undefined, 'signer');
    await until(() => reached.includes('signer'));
    // Another tenant's upload waits for room, and is not refused.
    const tenant = declare(builder, 50 * MiB, '198.51.100.71', 'docuridge_session=tenant', 'tenant');
    await until(() => bodiesWaiting() === 3);
    // The first attacker request to end gives its room to the tenant, ahead of the attackers'
    // waiting ones: their addresses have held room all along, the tenant's none.
    const first = reached.find((id) => id.startsWith('attacker'))!;
    answers.get(first)!();
    await until(() => reached.includes('tenant'));
    expect(reached.filter((id) => id.startsWith('attacker'))).toHaveLength(4);
    for (const answer of await settle([...held, signer, tenant])) expect(answer?.status).toBe(200);
    for (const sent of [...held, signer, tenant]) sent.drop();
    await until(() => bodyBytesInFlight() === 0 && bodiesWaiting() === 0);
  });

  it('cuts off a request that holds its room past the hold limit, and gives that room to the one waiting', async () => {
    setBodyAdmissionTimesForTests({ holdMs: 300, waitMs: 5_000 });
    process.env.BODY_IN_FLIGHT_MAX_BYTES = String(86 * MiB);
    // Never answered: an action that would run on for ever.
    const stuck = declare(builder, 50 * MiB, '203.0.113.80', anyCookie, 'stuck');
    await until(() => handled === 1);
    const next = declare(builder, 50 * MiB, '203.0.113.81', anyCookie, 'next');
    await until(() => bodiesWaiting() === 1);
    // At the hold limit the stuck request's connection is closed, unanswered.
    expect(await stuck.response).toBeNull();
    await until(() => reached.includes('next'));
    expect(bodyBytesInFlight()).toBe(50 * MiB);
    answerAll();
    expect((await next.response)?.status).toBe(200);
    next.drop();
    await until(() => bodyBytesInFlight() === 0);
  });

  it('answers 503 once a request has waited its whole wait with no room', async () => {
    setBodyAdmissionTimesForTests({ holdMs: 60_000, waitMs: 100 });
    process.env.BODY_IN_FLIGHT_MAX_BYTES = String(86 * MiB);
    const holder = declare(builder, 50 * MiB, '203.0.113.90', anyCookie);
    await until(() => handled === 1);
    const refused = await declare(builder, 50 * MiB, '203.0.113.91', anyCookie).response;
    expect(refused).toMatchObject({ status: 503, body: expect.stringMatching(/Try again shortly/) });
    expect(refused!.headers['retry-after']).toBe(String(BODY_BUSY_RETRY_AFTER_SECONDS));
    expect(handled).toBe(1);
    expect(bodiesWaiting()).toBe(0);
    answerAll();
    await holder.response;
    holder.drop();
    await until(() => bodyBytesInFlight() === 0);
  });

  it('withdraws a waiting request whose client goes away: it holds nothing and keeps nobody waiting', async () => {
    // Room for two builder bodies, which two addresses hold.
    process.env.BODY_IN_FLIGHT_MAX_BYTES = String(136 * MiB);
    const holders = [declare(builder, 50 * MiB, '203.0.113.94', anyCookie), declare(builder, 50 * MiB, '203.0.113.95', anyCookie)];
    await until(() => handled === 2);
    const gone = declare(builder, 50 * MiB, '203.0.113.96', anyCookie);
    await until(() => bodiesWaiting() === 1);
    gone.drop();
    await until(() => bodiesWaiting() === 0);
    // Its address's share is whole again: two more of its uploads (its whole 100 MiB) may wait.
    const again = [declare(builder, 50 * MiB, '203.0.113.96', anyCookie), declare(builder, 50 * MiB, '203.0.113.96', anyCookie)];
    await until(() => bodiesWaiting() === 2);
    for (const answer of await settle([...holders, ...again])) expect(answer?.status).toBe(200);
    expect(handled).toBe(4);
    for (const sent of [...holders, gone, ...again]) sent.drop();
    await until(() => bodyBytesInFlight() === 0);
  });

  it('gives the bytes back when the client goes away without finishing', async () => {
    const gone = declare(builder, 50 * MiB, '203.0.113.40', anyCookie);
    await until(() => handled === 1);
    expect(bodyBytesInFlight()).toBe(50 * MiB);
    gone.drop();
    await until(() => bodyBytesInFlight() === 0);
    answerAll();
  });

  it('refuses a body its path will not take here, unread: 413, and it never reaches the handler', async () => {
    // No session cookie; not a signing token; not an upload path; over its path's limit. The
    // middleware has the same rule, but Next reads the whole body (twice over) before it uses the
    // middleware's answer: the 413 came only after 40 MiB had been sent and held.
    const stray = [
      declare(builder, 40 * MiB, '203.0.113.50'),
      declare('/sign/anything', 30 * MiB, '203.0.113.50'),
      declare(`/sign/${TOKEN}/document`, 30 * MiB, '203.0.113.50'),
      declare('/login', 40 * MiB, '203.0.113.50', anyCookie),
      declare(builder, 60 * MiB, '203.0.113.50', anyCookie),
      declare('/api/v1/envelopes', 2 * MiB, '203.0.113.50'),
    ];
    // None of the bodies is ever sent: each is answered from its headers alone.
    for (const sent of stray) {
      const answer = await sent.response;
      expect(answer).toMatchObject({ status: 413, body: 'Request body too large' });
      expect(answer!.headers.connection).toBe('close');
    }
    expect(handled).toBe(0);
    expect(bodyBytesInFlight()).toBe(0);
    // So such requests cannot use up the room of real uploads, however many there are.
    const real = declare(builder, 50 * MiB, '203.0.113.50', anyCookie);
    await until(() => handled === 1);
    real.drop();
    answerAll();
    await until(() => bodyBytesInFlight() === 0);
  });

  it('refuses a body with no declared length (411) and a length that is not a number (400) here too', async () => {
    const raw = (headers: http.OutgoingHttpHeaders) =>
      new Promise<number | null>((resolve) => {
        const request = http.request({ host: '127.0.0.1', port, path: builder, method: 'POST', agent: false, headers });
        request.on('response', (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        });
        request.on('error', () => resolve(null));
        request.flushHeaders();
        setTimeout(() => request.destroy(), 1000);
      });
    expect(await raw({ 'transfer-encoding': 'chunked', cookie: anyCookie })).toBe(411);
    expect(handled).toBe(0);
  });

  it('does not count small bodies, and counts a real one from its path alone', async () => {
    // A form, a JSON call: not counted, however many.
    const forms = Array.from({ length: 20 }, () => declare('/login', COUNTED_BODY_MIN, '203.0.113.50'));
    await until(() => handled === 20);
    expect(bodyBytesInFlight()).toBe(0);
    // Whatever its query and other cookies.
    const real = declare(`${builder}?x=1`, 2 * MiB, '203.0.113.50', `other=1; ${anyCookie}`);
    await until(() => handled === 21);
    expect(bodyBytesInFlight('203.0.113.50')).toBe(2 * MiB);
    for (const sent of [...forms, real]) sent.drop();
    answerAll();
    await until(() => bodyBytesInFlight() === 0);
  });

  it('counts every address of one IPv6 /64 as one client: one share between them, and another /64 has its own', async () => {
    const held = [
      declare(builder, 50 * MiB, '2001:db8:aa:1::1', anyCookie),
      declare(builder, 50 * MiB, '2001:db8:aa:1:ffff::2', anyCookie),
    ];
    await until(() => handled === 2);
    expect(bodyBytesInFlight('2001:db8:aa:1::/64')).toBe(100 * MiB);
    // A third address of the same /64 is past the share, though it never sent before.
    expect((await declare(builder, 50 * MiB, '2001:db8:aa:1::3', anyCookie).response)?.status).toBe(503);
    // An IPv4 address written as IPv6 is that IPv4 address; another /64 is another client.
    const others = [declare(builder, 50 * MiB, '2001:db8:aa:2::1', anyCookie), declare(`/sign/${TOKEN}`, 30 * MiB, '::ffff:198.51.100.9')];
    await until(() => handled === 4);
    expect(bodyBytesInFlight('198.51.100.9')).toBe(30 * MiB);
    for (const sent of [...held, ...others]) sent.drop();
    answerAll();
    await until(() => bodyBytesInFlight() === 0);
  });

  it('counts clients whose address cannot be believed as one', async () => {
    // No proxy headers at all (the app reached directly): every such client is "unknown", one share between them.
    const held = [declare(builder, 50 * MiB, null, anyCookie), declare(builder, 50 * MiB, null, anyCookie)];
    await until(() => handled === 2);
    expect(bodyBytesInFlight('unknown')).toBe(100 * MiB);
    expect((await declare(builder, 50 * MiB, null, anyCookie).response)?.status).toBe(503);
    for (const sent of held) sent.drop();
    answerAll();
    await until(() => bodyBytesInFlight() === 0);
  });
});

describe('admitRequest', () => {
  it('lets through a request with no body to speak of, and answers one whose length cannot be held to anything', () => {
    const answered: number[] = [];
    const res = { writeHead: (status: number) => answered.push(status), end: () => undefined, once: () => undefined } as unknown as http.ServerResponse;
    const request = (headers: object) => ({ method: 'POST', url: '/dashboard/envelopes/new', headers }) as unknown as http.IncomingMessage;
    let handled = 0;
    // No body declared at all, or none to speak of: on it goes, at once.
    for (const headers of [{}, { 'content-length': '0' }, { 'content-length': '512' }]) admitRequest(request(headers), res, () => handled++);
    expect(handled).toBe(3);
    // What the path's rule refuses is answered here.
    for (const headers of [{ 'content-length': 'many' }, { 'content-length': '-5' }, { 'transfer-encoding': 'chunked' }]) {
      admitRequest(request(headers), res, () => handled++);
    }
    expect(handled).toBe(3);
    expect(answered).toEqual([400, 400, 411]);
    expect(bodyBytesInFlight()).toBe(0);
  });
});
