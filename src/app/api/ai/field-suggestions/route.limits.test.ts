/**
 * What one set of tenants can do to the others through the shared AI
 * provider: the route with the real rate limiter (its table in memory) and
 * the real provider gate, the provider replaced by a stub that answers when
 * told.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ session: vi.fn(), rows: new Map<string, number>() }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    rateLimit: {
      upsert: async ({ where }: { where: { key_action_bucket: { key: string; action: string; bucket: Date } } }) => {
        const { key, action, bucket } = where.key_action_bucket;
        const id = `${key}|${action}|${bucket.toISOString()}`;
        const count = (mocks.rows.get(id) ?? 0) + 1;
        mocks.rows.set(id, count);
        return { key, action, bucket, count };
      },
      findUnique: async ({ where }: { where: { key_action_bucket: { key: string; action: string; bucket: Date } } }) => {
        const { key, action, bucket } = where.key_action_bucket;
        const count = mocks.rows.get(`${key}|${action}|${bucket.toISOString()}`);
        return count === undefined ? null : { count };
      },
      updateMany: async ({ where }: { where: { key: string; action: string; bucket: Date } }) => {
        const id = `${where.key}|${where.action}|${where.bucket.toISOString()}`;
        const count = mocks.rows.get(id) ?? 0;
        if (count <= 0) return { count: 0 };
        mocks.rows.set(id, count - 1);
        return { count: 1 };
      },
      deleteMany: async () => ({ count: 0 }),
    },
  },
}));

/** What the hourly AI buckets hold now (the test's clock sits inside one hour). */
const hourly = (key: string, action: string) =>
  [...mocks.rows].filter(([id]) => id.startsWith(`${key}|${action}|`)).reduce((n, [, c]) => n + c, 0);
vi.mock('@/lib/env', () => ({ getEnv: () => ({ RATELIMIT_CLEANUP_INTERVAL_MINUTES: 15 }) }));

import { POST } from './route';
import { aiCallsInFlight, forgetAiUse } from '@/lib/ai/admission';
import { DEFAULT_AI_CONCURRENCY } from '@/lib/ai/limits';

/** Provider calls made, by page number, and the way to answer each. */
const calls: Array<{ page: number; answer: () => void }> = [];
const answered = () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"suggestions":[]}' } }] });

function pageOf(init: RequestInit | undefined): number {
  const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: unknown }> };
  const text = JSON.stringify(body.messages[1]!.content);
  return Number(/Analyze page (\d+)/.exec(text)![1]);
}

/** One page posted by `user` of `org`. */
function post(org: string, user: string, page = 1): Promise<Response> {
  mocks.session.mockResolvedValueOnce({ user: { id: user }, orgId: org, role: 'SENDER' });
  return POST(
    new Request('http://internal/api/ai/field-suggestions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://docs.example' },
      body: JSON.stringify({ image: 'data:image/jpeg;base64,/9j/2Q==', text: '', page }),
    }),
  );
}

beforeEach(() => {
  mocks.rows.clear();
  calls.length = 0;
  forgetAiUse();
  vi.stubEnv('PUBLIC_URL', 'https://docs.example/DocuRidge');
  vi.stubEnv('DOCURIDGE_AI_BASE_URL', 'https://provider.example/v1');
  vi.stubEnv('DOCURIDGE_AI_MODEL', 'vision-test');
  vi.stubEnv('DOCURIDGE_AI_CONCURRENCY', '');
  vi.stubEnv('DOCURIDGE_AI_ORG_PER_HOUR', '');
  vi.stubEnv('DOCURIDGE_AI_PER_HOUR', '');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  expect(aiCallsInFlight()).toEqual({ held: 0, waiting: 0 });
});

describe('SECURITY: the AI provider is shared fairly between organisations', () => {
  it('one account with its full allowance of slow pages holds one call; a second organisation\'s page is forwarded at once (was: about fifteen calls held, the rest queued at the provider)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((resolve) => calls.push({ page: pageOf(init), answer: () => resolve(answered()) }))),
    );
    // Its whole per-minute allowance (20), all at once, each answered only when the test says.
    const flood = Array.from({ length: 20 }, () => post('o-busy', 'u-busy', 1));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toHaveLength(1);
    // One in flight, one waiting; the rest were answered busy at once, without reaching the provider.
    expect(aiCallsInFlight()).toEqual({ held: 1, waiting: 1 });
    const early = await Promise.all(flood.slice(2).map((p) => p.then((r) => r.status)));
    expect(early).toEqual(Array.from({ length: 18 }, () => 503));

    // A second organisation, and a second account of the first: the first is forwarded at once.
    const started = Date.now();
    const other = post('o-other', 'u-other', 99);
    const colleague = post('o-busy', 'u-colleague', 7);
    await vi.waitFor(() => expect(calls.map((c) => c.page)).toContain(99), { timeout: 1000, interval: 5 });
    expect(Date.now() - started).toBeLessThan(1000);
    // The busy organisation still has one call in flight: all but one slot is the most it holds.
    expect(calls.filter((c) => c.page !== 99)).toHaveLength(1);
    expect(DEFAULT_AI_CONCURRENCY).toBe(2);

    // Answer everything; the waiting ones are forwarded in turn.
    for (;;) {
      const next = calls.shift();
      if (next) next.answer();
      else if (aiCallsInFlight().held === 0 && aiCallsInFlight().waiting === 0) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    expect((await other).status).toBe(200);
    expect((await colleague).status).toBe(200);
    expect((await flood[0]!).status).toBe(200);
    expect((await flood[1]!).status).toBe(200);
  });

  it('a page whose browser goes away while it waits leaves the line at once', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((resolve) => calls.push({ page: pageOf(init), answer: () => resolve(answered()) }))),
    );
    const first = post('o1', 'u1', 1);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const controller = new AbortController();
    mocks.session.mockResolvedValueOnce({ user: { id: 'u1' }, orgId: 'o1', role: 'SENDER' });
    const second = POST(
      new Request('http://internal/api/ai/field-suggestions', {
        method: 'POST',
        signal: controller.signal,
        headers: { 'content-type': 'application/json', origin: 'https://docs.example' },
        body: JSON.stringify({ image: 'data:image/jpeg;base64,/9j/2Q==', text: '', page: 2 }),
      }),
    );
    await vi.waitFor(() => expect(aiCallsInFlight().waiting).toBe(1));
    controller.abort();
    expect((await second).status).toBe(499);
    expect(aiCallsInFlight()).toEqual({ held: 1, waiting: 0 });
    calls.shift()!.answer();
    expect((await first).status).toBe(200);
  });
});

describe('SECURITY: provider calls are bounded per hour, per organisation and for the deployment, however many accounts ask', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-06T10:05:00Z'));
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push({ page: pageOf(init), answer: () => undefined });
      return answered();
    }));
  });

  it('N accounts in several new organisations together never pass the ceilings; ordinary use within them is answered', async () => {
    vi.stubEnv('DOCURIDGE_AI_ORG_PER_HOUR', '5');
    vi.stubEnv('DOCURIDGE_AI_PER_HOUR', '12');
    const statuses = new Map<string, number[]>();
    // Four organisations of three accounts each, every account well within its own 20 a minute.
    for (let round = 0; round < 4; round++) {
      for (let o = 0; o < 4; o++) {
        for (let u = 0; u < 3; u++) {
          const org = `org${o}`;
          const res = await post(org, `${org}-user${u}`, o * 100 + u * 10 + round + 1);
          statuses.set(org, [...(statuses.get(org) ?? []), res.status]);
        }
      }
    }
    const forwarded = (o: number) => calls.filter((c) => Math.floor(c.page / 100) === o).length;
    expect(calls).toHaveLength(12);
    for (let o = 0; o < 4; o++) expect(forwarded(o)).toBeLessThanOrEqual(5);
    // The first pages of every organisation were answered; past its allowance an organisation gets 429,
    // past the deployment's every organisation gets 503, each with Retry-After.
    for (const [, list] of statuses) expect(list[0]).toBe(200);
    expect([...statuses.values()].flat().filter((s) => s === 200)).toHaveLength(12);
    expect([...statuses.values()].flat().every((s) => [200, 429, 503].includes(s))).toBe(true);
    const refused = await post('org-new', 'someone', 999);
    expect(refused.status).toBe(503);
    expect(refused.headers.get('retry-after')).toBe(String(55 * 60));

    // The next hour starts afresh.
    vi.setSystemTime(new Date('2026-12-06T11:00:01Z'));
    expect((await post('org0', 'org0-user0', 2)).status).toBe(200);
  });

  it('one organisation\'s accounts share its allowance: a new account is refused once the organisation has used it', async () => {
    vi.stubEnv('DOCURIDGE_AI_ORG_PER_HOUR', '3');
    for (let u = 0; u < 3; u++) expect((await post('greedy', `account${u}`, 1)).status).toBe(200);
    const refused = await post('greedy', 'account-fresh', 1);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: "Your organization has used this hour's AI analysis allowance. Try again later." });
    // Another organisation is not affected.
    expect((await post('other', 'someone', 1)).status).toBe(200);
    expect(calls).toHaveLength(4);
  });

  it('a call refused at the deployment\'s ceiling costs its organisation nothing; a call made is charged to each once', async () => {
    vi.stubEnv('DOCURIDGE_AI_PER_HOUR', '2');
    expect((await post('a', 'ua', 1)).status).toBe(200);
    expect(hourly('ai-org:a', 'ai_field_suggestions_org')).toBe(1);
    expect(hourly('ai-all', 'ai_field_suggestions_all')).toBe(1);
    expect((await post('b', 'ub', 2)).status).toBe(200);
    expect(hourly('ai-all', 'ai_field_suggestions_all')).toBe(2);
    // The deployment is full: refused, and neither count moves (was: the organisation was charged).
    for (let i = 0; i < 3; i++) expect((await post('b', 'ub', 3 + i)).status).toBe(503);
    expect(hourly('ai-org:b', 'ai_field_suggestions_org')).toBe(1);
    expect(hourly('ai-all', 'ai_field_suggestions_all')).toBe(2);
    expect(calls).toHaveLength(2);
  });

  it('when another call takes the deployment\'s last room between the look and the charge, the organisation\'s charge is given back', async () => {
    vi.stubEnv('DOCURIDGE_AI_PER_HOUR', '1');
    // Two organisations at once: both see room, both charge their organisation, one gets the last of the deployment's.
    const both = await Promise.all([post('x', 'ux', 1), post('y', 'uy', 2)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 503]);
    expect(hourly('ai-org:x', 'ai_field_suggestions_org') + hourly('ai-org:y', 'ai_field_suggestions_org')).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it('the defaults leave room for real use: a sender analysing several long documents in an hour', async () => {
    for (let page = 1; page <= 150; page++) {
      if (page % 20 === 1) vi.setSystemTime(new Date(Date.now() + 61_000));
      expect((await post('o1', 'u1', page)).status).toBe(200);
    }
  });
});
