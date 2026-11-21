import { describe, it, expect, vi, beforeEach } from 'vitest';

interface Row {
  id: string;
  orgId: string;
  url: string;
  enabled: boolean;
}

const mocks = vi.hoisted(() => {
  // A stand-in for the table and for Postgres' transaction-scoped advisory
  // lock: `$executeRaw` (the only raw statement these actions run) waits for
  // the lock, and the lock is released when the transaction callback ends.
  const db = { rows: [] as Row[], lockTail: Promise.resolve() as Promise<unknown>, lockStatements: [] as string[] };
  const tick = () => new Promise((r) => setTimeout(r, 1));
  const matches = (row: Row, where: Partial<Row>) =>
    Object.entries(where).every(([k, v]) => row[k as keyof Row] === v);
  const subCreate = vi.fn(async ({ data }: { data: Omit<Row, 'id'> }) => {
    await tick();
    const row = { id: `sub_${db.rows.length + 1}`, ...data };
    db.rows.push(row);
    return row;
  });
  const subUpdate = vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
    const row = db.rows.find((r) => r.id === where.id)!;
    Object.assign(row, data);
    return row;
  });
  const table = {
    create: subCreate,
    update: subUpdate,
    count: async ({ where }: { where: Partial<Row> }) => {
      await tick();
      return db.rows.filter((r) => matches(r, where)).length;
    },
    findFirst: async ({ where }: { where: Partial<Row> }) => db.rows.find((r) => matches(r, where)) ?? null,
  };
  const prisma = {
    webhookSubscription: table,
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      let release: () => void = () => undefined;
      const tx = {
        webhookSubscription: table,
        $executeRaw: async (strings: TemplateStringsArray) => {
          db.lockStatements.push(strings.join('?'));
          const held = db.lockTail;
          db.lockTail = new Promise<void>((r) => (release = r));
          await held;
        },
      };
      try {
        return await fn(tx);
      } finally {
        release();
      }
    },
  };
  return {
    db,
    prisma,
    subCreate,
    subUpdate,
    dnsLookup: vi.fn(),
    checkRateLimit: vi.fn(),
    purge: vi.fn(),
    role: 'ADMIN' as string,
  };
});
vi.mock('node:dns/promises', () => {
  // Names off the allowlist are resolved with a c-ares `Resolver`; this one
  // answers from the same mock as `lookup`, one call per lookup, and a
  // cancelled one rejects like the real thing.
  class Resolver {
    private answer?: Promise<Array<{ address: string; family: number }>>;
    cancel: () => void = () => undefined;
    private cancelled = new Promise<never>((_, reject) => {
      this.cancel = () => reject(Object.assign(new Error('cancelled'), { code: 'ECANCELLED' }));
    });
    private ask(hostname: string) {
      this.cancelled.catch(() => undefined);
      this.answer ??= Promise.resolve().then(() => mocks.dnsLookup(hostname));
      return Promise.race([this.answer, this.cancelled]);
    }
    async resolve4(hostname: string) {
      return (await this.ask(hostname)).filter((a) => a.family === 4).map((a) => a.address);
    }
    async resolve6(hostname: string) {
      return (await this.ask(hostname)).filter((a) => a.family === 6).map((a) => a.address);
    }
  }
  return { lookup: mocks.dnsLookup, Resolver, default: { lookup: mocks.dnsLookup, Resolver } };
});
vi.mock('@/lib/webhooks/limits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/webhooks/limits')>()),
  // The save-time lookup's deadline, shortened so a test can wait it out.
  WEBHOOK_SAVE_VET_TIMEOUT_MS: 150,
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({
  getSession: async () => ({ user: { id: 'user_1' }, orgId: 'org_1', role: mocks.role }),
}));
vi.mock('@/lib/prisma', () => ({ prisma: mocks.prisma }));
vi.mock('@/lib/ratelimit', () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock('@/lib/webhooks/dispatch', () => ({ purgeWebhookSubscription: mocks.purge }));
vi.mock('@/lib/logger', () => ({ childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

import { createWebhookAction, toggleWebhookAction } from './webhook-actions';
import { WEBHOOK_TARGET_REFUSED_MESSAGE } from '@/lib/webhooks/url-guard';
import { _clearWebhookDnsCache } from '@/lib/webhooks/dns-gate';

function form(url: string) {
  const data = new FormData();
  data.set('url', url);
  return data;
}

beforeEach(() => {
  mocks.role = 'ADMIN';
  mocks.subCreate.mockClear();
  mocks.subUpdate.mockClear();
  mocks.purge.mockReset();
  mocks.db.rows = [];
  mocks.db.lockStatements = [];
  mocks.checkRateLimit.mockReset().mockResolvedValue({ allowed: true, count: 1, limit: 10, retryAfterSeconds: 30 });
  mocks.dnsLookup.mockReset();
  delete process.env.WEBHOOK_ALLOWED_INTERNAL_HOSTS;
  delete process.env.WEBHOOK_MAX_SUBSCRIPTIONS_PER_ORG;
  _clearWebhookDnsCache();
});

/** Give `orgId` this many stored subscriptions, the first `enabled` of them enabled. */
function hold(orgId: string, count: number, enabled = count) {
  for (let i = 0; i < count; i++) {
    mocks.db.rows.push({ id: `${orgId}_${i}`, orgId, url: `https://hooks.example.com/${i}`, enabled: i < enabled });
  }
}

function idForm(id: string) {
  const data = new FormData();
  data.set('id', id);
  return data;
}

describe('createWebhookAction — SSRF targets are refused at save time', () => {
  it.each([
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[::ffff:172.18.0.2]/',
    'http://[::ffff:169.254.169.254]/',
    'http://[::]/',
    'http://docuridge_mailhog.docuridge_internal:8025/',
    'http://docuridge_mailhog.:8025/',
  ])('refuses the literal / internal name %s', async (url) => {
    const result = await createWebhookAction({ ok: false }, form(url));
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/public host/i);
    expect(mocks.subCreate).not.toHaveBeenCalled();
  });

  it('refuses a public-looking name that resolves to a private address', async () => {
    mocks.dnsLookup.mockResolvedValue([{ address: '10.0.0.1', family: 4 }]);
    const result = await createWebhookAction({ ok: false }, form('http://10.0.0.1.nip.io/'));
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/public host/i);
    expect(mocks.subCreate).not.toHaveBeenCalled();
  });

  it('refuses a name that does not resolve with the generic refusal text', async () => {
    mocks.dnsLookup.mockRejectedValue(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }));
    const result = await createWebhookAction({ ok: false }, form('https://nowhere.example.com/hook'));
    expect(result).toEqual({ ok: false, error: WEBHOOK_TARGET_REFUSED_MESSAGE });
    expect(mocks.subCreate).not.toHaveBeenCalled();
  });

  it('saves a public URL and reveals the secret once', async () => {
    mocks.dnsLookup.mockResolvedValue([{ address: '93.184.215.14', family: 4 }]);
    const result = await createWebhookAction({ ok: false }, form('https://hooks.example.com/hook'));
    expect(result.ok).toBe(true);
    expect(result.revealedSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(mocks.subCreate).toHaveBeenCalledOnce();
  });

  it('refuses non-admins before validating anything', async () => {
    mocks.role = 'SENDER';
    const result = await createWebhookAction({ ok: false }, form('https://hooks.example.com/hook'));
    expect(result.ok).toBe(false);
    expect(mocks.dnsLookup).not.toHaveBeenCalled();
    expect(mocks.subCreate).not.toHaveBeenCalled();
  });
});

describe('createWebhookAction — refusals are not a DNS oracle', () => {
  const notFound = () => Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });

  it('SECURITY: a nonexistent host and hosts resolving to internal ranges get identical responses', async () => {
    const outcomes: Array<() => void> = [
      () => mocks.dnsLookup.mockRejectedValue(notFound()),
      () => mocks.dnsLookup.mockRejectedValue(Object.assign(new Error('ENODATA'), { code: 'ENODATA' })),
      () => mocks.dnsLookup.mockResolvedValue([]),
      () => mocks.dnsLookup.mockResolvedValue([{ address: '10.1.2.3', family: 4 }]),
      () => mocks.dnsLookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]),
      () => mocks.dnsLookup.mockResolvedValue([{ address: '169.254.169.254', family: 4 }]),
      () => mocks.dnsLookup.mockResolvedValue([{ address: '240.0.0.1', family: 4 }]),
      () => mocks.dnsLookup.mockResolvedValue([{ address: '192.168.1.10', family: 4 }]),
      () => mocks.dnsLookup.mockResolvedValue([{ address: '::1', family: 6 }]),
      () => mocks.dnsLookup.mockResolvedValue([{ address: 'fd00::1', family: 6 }]),
    ];
    const results = [];
    for (const arrange of outcomes) {
      mocks.dnsLookup.mockReset();
      arrange();
      results.push(await createWebhookAction({ ok: false }, form('https://guessed-name.corp.example.com/x')));
    }
    for (const r of results) expect(r).toEqual({ ok: false, error: WEBHOOK_TARGET_REFUSED_MESSAGE });
    expect(mocks.subCreate).not.toHaveBeenCalled();
  });

  it('pre-resolution refusals (literals, internal-style names) use the same text', async () => {
    for (const url of ['http://127.0.0.1/', 'http://10.0.0.1/', 'http://docuridge_mailhog.docuridge_internal/']) {
      const result = await createWebhookAction({ ok: false }, form(url));
      expect(result).toEqual({ ok: false, error: WEBHOOK_TARGET_REFUSED_MESSAGE });
    }
  });
});

describe('createWebhookAction — an org holds a bounded number of subscriptions', () => {
  const PUBLIC = [{ address: '93.184.215.14', family: 4 }];

  it('SECURITY: refuses to create a subscription beyond the limit', async () => {
    mocks.dnsLookup.mockResolvedValue(PUBLIC);
    hold('org_1', 10);
    const result = await createWebhookAction({ ok: false }, form('https://hooks.example.com/one-more'));
    expect(result).toEqual({
      ok: false,
      error: 'An organisation can have at most 10 webhooks. Delete one to add another.',
    });
    expect(mocks.subCreate).not.toHaveBeenCalled();
  });

  it('counts paused subscriptions and only the caller\'s org', async () => {
    mocks.dnsLookup.mockResolvedValue(PUBLIC);
    hold('org_1', 10, 2);
    hold('org_2', 3);
    expect((await createWebhookAction({ ok: false }, form('https://hooks.example.com/x'))).ok).toBe(false);

    mocks.db.rows = [];
    hold('org_2', 50);
    hold('org_1', 9);
    const result = await createWebhookAction({ ok: false }, form('https://hooks.example.com/tenth'));
    expect(result.ok).toBe(true);
    expect(mocks.db.rows.filter((r) => r.orgId === 'org_1')).toHaveLength(10);
  });

  it('SECURITY: concurrent creations cannot exceed the limit', async () => {
    mocks.dnsLookup.mockResolvedValue(PUBLIC);
    hold('org_1', 7);
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => createWebhookAction({ ok: false }, form(`https://hooks.example.com/r${i}`))),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    expect(mocks.db.rows).toHaveLength(10);
    // Each attempt counted and wrote under the org's advisory lock.
    expect(mocks.db.lockStatements).toHaveLength(12);
    expect(mocks.db.lockStatements[0]).toMatch(/pg_advisory_xact_lock/);
  });

  it('honours WEBHOOK_MAX_SUBSCRIPTIONS_PER_ORG', async () => {
    process.env.WEBHOOK_MAX_SUBSCRIPTIONS_PER_ORG = '2';
    mocks.dnsLookup.mockResolvedValue(PUBLIC);
    hold('org_1', 2);
    const result = await createWebhookAction({ ok: false }, form('https://hooks.example.com/x'));
    expect(result.error).toMatch(/at most 2 webhooks/);
  });

  it('SECURITY: creation is rate limited per org, before any name lookup', async () => {
    mocks.checkRateLimit.mockResolvedValue({ allowed: false, count: 11, limit: 10, retryAfterSeconds: 42 });
    const result = await createWebhookAction({ ok: false }, form('https://hooks.example.com/hook'));
    expect(result).toEqual({ ok: false, error: 'Too many webhooks added. Try again in 42 seconds.' });
    expect(mocks.checkRateLimit).toHaveBeenCalledWith('org:org_1', 'webhook_create');
    expect(mocks.dnsLookup).not.toHaveBeenCalled();
    expect(mocks.subCreate).not.toHaveBeenCalled();
  });

  it('an admin can fill an empty org up to the limit', async () => {
    mocks.dnsLookup.mockResolvedValue(PUBLIC);
    for (let i = 0; i < 10; i++) {
      const result = await createWebhookAction({ ok: false }, form(`https://hooks.example.com/h${i}`));
      expect(result.ok).toBe(true);
    }
    expect(mocks.db.rows).toHaveLength(10);
    expect(mocks.db.rows.every((r) => r.enabled && r.orgId === 'org_1')).toBe(true);
  });
});

describe('toggleWebhookAction — re-enabling respects the limit', () => {
  it('pauses and resumes a subscription in an org within the limit', async () => {
    hold('org_1', 10);
    await toggleWebhookAction(idForm('org_1_3'));
    expect(mocks.db.rows.find((r) => r.id === 'org_1_3')!.enabled).toBe(false);
    await toggleWebhookAction(idForm('org_1_3'));
    expect(mocks.db.rows.find((r) => r.id === 'org_1_3')!.enabled).toBe(true);
  });

  it('SECURITY: an org already over the limit cannot enable more, but can pause and delete its way back', async () => {
    // 14 rows from before the limit existed: 12 enabled, 2 paused.
    hold('org_1', 14, 12);
    await expect(toggleWebhookAction(idForm('org_1_13'))).rejects.toThrow(
      'At most 10 webhooks can be active. Pause or delete one first.',
    );
    expect(mocks.db.rows.find((r) => r.id === 'org_1_13')!.enabled).toBe(false);

    // Pausing is never refused.
    for (const id of ['org_1_0', 'org_1_1', 'org_1_2']) await toggleWebhookAction(idForm(id));
    expect(mocks.db.rows.filter((r) => r.enabled)).toHaveLength(9);
    // Now there is room for one.
    await toggleWebhookAction(idForm('org_1_13'));
    await expect(toggleWebhookAction(idForm('org_1_12'))).rejects.toThrow(/At most 10/);
  });

  it('SECURITY: concurrent resumes cannot exceed the limit', async () => {
    hold('org_1', 14, 8);
    const results = await Promise.allSettled(
      ['org_1_8', 'org_1_9', 'org_1_10', 'org_1_11', 'org_1_12'].map((id) => toggleWebhookAction(idForm(id))),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    expect(mocks.db.rows.filter((r) => r.enabled)).toHaveLength(10);
  });

  it("refuses another org's subscription", async () => {
    hold('org_2', 1);
    await expect(toggleWebhookAction(idForm('org_2_0'))).rejects.toThrow('Webhook not found.');
    expect(mocks.subUpdate).not.toHaveBeenCalled();
    expect(mocks.purge).not.toHaveBeenCalled();
  });

  it('SECURITY: pausing drops the deliveries already queued for the webhook, in the caller\'s org only', async () => {
    hold('org_1', 2);
    await toggleWebhookAction(idForm('org_1_1'));
    expect(mocks.db.rows.find((r) => r.id === 'org_1_1')!.enabled).toBe(false);
    expect(mocks.purge).toHaveBeenCalledTimes(1);
    expect(mocks.purge).toHaveBeenCalledWith('org_1', 'org_1_1');
  });
});

describe('createWebhookAction — the save-time lookup is bounded', () => {
  it('SECURITY: an org at its limit is refused before any name lookup', async () => {
    mocks.dnsLookup.mockResolvedValue([{ address: '93.184.215.14', family: 4 }]);
    hold('org_1', 10);
    for (let i = 0; i < 5; i++) {
      const result = await createWebhookAction({ ok: false }, form(`https://slow-dns-${i}.example.com/hook`));
      expect(result.error).toMatch(/at most 10 webhooks/);
    }
    // Was: one lookup per attempt, on the libuv thread pool, with no deadline.
    expect(mocks.dnsLookup).not.toHaveBeenCalled();
  });

  it('SECURITY: a name whose DNS does not answer is refused at the deadline, like one that does not resolve', async () => {
    mocks.dnsLookup.mockImplementation(() => new Promise(() => undefined));
    const started = Date.now();
    const result = await createWebhookAction({ ok: false }, form('https://tarpit.example.com/hook'));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result).toEqual({ ok: false, error: WEBHOOK_TARGET_REFUSED_MESSAGE });
    expect(mocks.subCreate).not.toHaveBeenCalled();
  });

  it('still resolves an allowlisted internal host with the system resolver (it may only be in /etc/hosts)', async () => {
    process.env.WEBHOOK_ALLOWED_INTERNAL_HOSTS = 'receiver.internal.example.com';
    mocks.dnsLookup.mockResolvedValue([{ address: '10.0.0.7', family: 4 }]);
    const result = await createWebhookAction({ ok: false }, form('http://receiver.internal.example.com/hook'));
    expect(result.ok).toBe(true);
    expect(mocks.dnsLookup).toHaveBeenCalledWith('receiver.internal.example.com', { all: true, verbatim: true });
  });
});
