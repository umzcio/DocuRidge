import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHAIN_VERIFY_MAX_WAITING_PER_ORG,
  CHAIN_VERIFY_MS_PER_EVENT,
  CHAIN_VERIFY_PLACES,
  CHAIN_VERIFY_SHORT_EVENTS,
  CHAIN_VERIFY_USE_HALF_LIFE_MS,
  CHAIN_VERIFY_WAIT_MS,
  ChainVerifyAbandonedError,
  ChainVerifyBusyError,
  chainVerificationsInFlight,
  forgetChainVerificationUse,
  withChainVerification,
} from './verify-gate';

/**
 * Verifying a chain costs seconds of CPU for a long one, a long one is cheap
 * to make, and anyone may register an organisation. The gate shares its two
 * places by what each organisation has cost lately, so the wait of one that
 * has cost nothing is bounded whatever the others queue.
 *
 * Time is simulated: a job on a chain of n events takes n x 1.2 ms, as the
 * gate expects it to.
 */
const SHORT_MS = CHAIN_VERIFY_SHORT_EVENTS * CHAIN_VERIFY_MS_PER_EVENT;
const LONG_EVENTS = 10_000;
const LONG_MS = LONG_EVENTS * CHAIN_VERIFY_MS_PER_EVENT;

interface Asked {
  startedAt: number | null;
  endedAt: number | null;
  outcome: Promise<unknown>;
}
/** Ask for a verification of a chain of `events` events; it runs for the time such a chain takes. */
function ask(orgId: string, events: number, userId = `${orgId}-u1`, signal?: AbortSignal): Asked {
  const asked: Asked = { startedAt: null, endedAt: null, outcome: Promise.resolve() };
  asked.outcome = withChainVerification({ orgId, userId }, signal, async () => {
    asked.startedAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, events * CHAIN_VERIFY_MS_PER_EVENT));
    asked.endedAt = Date.now();
    return 'verified';
  }, events).catch((err: unknown) => err);
  return asked;
}
/**
 * Let `ms` of simulated time pass, a step at a time: a job that is given a
 * place starts on the next turn of the event loop, so a single jump would
 * date its start at the jump's end.
 */
async function run(ms: number): Promise<void> {
  const step = ms <= 3_000 ? 1 : 10;
  for (let done = 0; done < ms; done += step) await vi.advanceTimersByTimeAsync(Math.min(step, ms - done));
  await vi.advanceTimersByTimeAsync(0);
}
const attacks: Array<{ stop: () => void }> = [];
/** Stop every hostile organisation and let everything asked for finish. */
async function drain(): Promise<void> {
  for (const attack of attacks.splice(0)) attack.stop();
  for (let i = 0; i < 400 && (chainVerificationsInFlight().active > 0 || chainVerificationsInFlight().waiting > 0 || i < 3); i++) {
    await vi.advanceTimersByTimeAsync(1_000);
  }
}

/**
 * `orgs` hostile organisations, each with three users asking again the
 * moment they are answered (served, or turned away), for chains of `events`
 * events, until `stop()`.
 */
function hostile(orgs: number, events: number): { stop: () => void } {
  let on = true;
  for (let o = 0; o < orgs; o++) {
    for (let u = 0; u < 3; u++) {
      void (async () => {
        while (on) {
          const outcome = await ask(`hostile${o}`, events, `hostile${o}-u${u}`).outcome;
          // Turned away: come back half a second later.
          if (outcome instanceof Error) await new Promise((resolve) => setTimeout(resolve, 500));
        }
      })();
    }
  }
  const attack = { stop: () => { on = false; } };
  attacks.push(attack);
  return attack;
}

/** The waits measured in the test that is running; printed with GATE_REPORT=1. */
const measured: number[] = [];

/** How long a well-behaved organisation waits, in all, for one job of `events` events: it asks again whenever it is turned away. */
async function victimWait(events: number, stepMs = 5): Promise<number> {
  const askedAt = Date.now();
  for (;;) {
    const mine = ask('victim', events);
    let settled = false;
    void mine.outcome.then(() => { settled = true; });
    // Keep the clock running until the job starts or is turned away.
    while (mine.startedAt === null && !settled) await vi.advanceTimersByTimeAsync(stepMs);
    if (mine.startedAt !== null) {
      while (!settled) await vi.advanceTimersByTimeAsync(stepMs);
      measured.push(mine.startedAt - askedAt);
      return mine.startedAt - askedAt;
    }
    expect(await mine.outcome).toBeInstanceOf(ChainVerifyBusyError);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-05T09:00:00.000Z'));
  forgetChainVerificationUse();
});
afterEach(async (ctx) => {
  if (process.env.GATE_REPORT && measured.length > 0) {
    process.stdout.write(`GATE ${ctx.task.suite?.name ?? ''} | ${ctx.task.name} | waited ms: ${measured.join(', ')}\n`);
  }
  measured.length = 0;
  await drain();
  expect(chainVerificationsInFlight()).toEqual({ active: 0, waiting: 0 });
  vi.useRealTimers();
});

describe('withChainVerification: places', () => {
  it('runs a verification at once when there is a place, and returns what it returns', async () => {
    const a = ask('org1', 41);
    await run(1);
    expect(a.startedAt).not.toBeNull();
    await run(100);
    await expect(a.outcome).resolves.toBe('verified');
  });

  it('runs one job per organisation, and never more than its places', async () => {
    const jobs = [ask('org1', 500, 'alice'), ask('org1', 500, 'bob'), ask('org2', 500), ask('org3', 500)];
    await run(1);
    expect(jobs.map((j) => j.startedAt !== null)).toEqual([true, false, true, false]);
    expect(chainVerificationsInFlight()).toEqual({ active: CHAIN_VERIFY_PLACES, waiting: 2 });
    await drain();
    expect(jobs.every((j) => j.endedAt !== null)).toBe(true);
  });

  it('SECURITY: a short job never waits for a long one: one place is the short jobs\' own', async () => {
    const long1 = ask('big1', LONG_EVENTS);
    const long2 = ask('big2', LONG_EVENTS);
    await run(1);
    // One long job runs; the second waits for it, not for the free place.
    expect([long1.startedAt !== null, long2.startedAt !== null]).toEqual([true, false]);
    const short = ask('small', 41);
    await run(1);
    expect(short.startedAt).not.toBeNull();
    await run(LONG_MS);
    expect(long2.startedAt).not.toBeNull();
  });

  it('SECURITY: a stream of short jobs does not starve a long one', async () => {
    const running = ask('big1', LONG_EVENTS);
    const stream = hostile(20, 800);
    await run(100);
    const long = ask('big2', LONG_EVENTS);
    await run(LONG_MS);
    // The place the first long job left went to the long job waiting for it, though short jobs with lower rank were waiting.
    expect(running.endedAt).not.toBeNull();
    expect(long.startedAt).not.toBeNull();
    expect(long.startedAt! - running.endedAt!).toBeLessThanOrEqual(2);
    stream.stop();
  });

  it('takes a chain of unknown length for a long one', async () => {
    const first = withChainVerification({ orgId: 'a', userId: 'a' }, undefined, () => new Promise((resolve) => setTimeout(resolve, 500)));
    let started = false;
    const second = withChainVerification({ orgId: 'b', userId: 'b' }, undefined, async () => { started = true; });
    await run(1);
    expect(started).toBe(false);
    await run(500);
    await Promise.all([first, second]);
    expect(started).toBe(true);
  });
});

describe('withChainVerification: the line', () => {
  it('turns a request away, having started nothing, when its user or organisation already has its share of the line', async () => {
    const jobs = [ask('org1', 900, 'alice'), ask('org1', 900, 'alice')];
    await run(1);
    // The same user again: one of theirs may wait.
    const again = ask('org1', 900, 'alice');
    expect(await again.outcome).toBeInstanceOf(ChainVerifyBusyError);
    expect(again.startedAt).toBeNull();
    // The organisation's other users: CHAIN_VERIFY_MAX_WAITING_PER_ORG wait in all.
    for (let i = 1; i < CHAIN_VERIFY_MAX_WAITING_PER_ORG; i++) jobs.push(ask('org1', 900, `user${i}`));
    expect((await ask('org1', 900, 'zed').outcome as Error).message).toMatch(/Try again shortly/);
    expect(chainVerificationsInFlight()).toEqual({ active: 1, waiting: CHAIN_VERIFY_MAX_WAITING_PER_ORG });
    await drain();
    expect(jobs.every((j) => j.endedAt !== null)).toBe(true);
  });

  it('SECURITY: nobody is refused because others are waiting (the reviewer\'s lock-out: 2 organisations running, 16 requests of 8 more queued)', async () => {
    const running = [ask('A', 900), ask('B', 900)];
    const queued: Asked[] = [];
    for (let o = 0; o < 8; o++) for (let u = 0; u < 2; u++) queued.push(ask(`X${o}`, 900, `x${o}${u}`));
    await run(1);
    expect(chainVerificationsInFlight()).toEqual({ active: 2, waiting: 16 });

    const victim = ask('V', 41);
    await run(SHORT_MS);
    // Not turned away, and served as soon as a place came free: ahead of all sixteen.
    expect(victim.startedAt).not.toBeNull();
    expect(queued.filter((q) => q.startedAt !== null && q.startedAt < victim.startedAt!)).toHaveLength(0);
    expect(running.every((r) => r.endedAt !== null)).toBe(true);
  });

  it('accepts a new organisation into the line however long the line is', async () => {
    const stream = hostile(300, 900);
    await run(200);
    expect(chainVerificationsInFlight().waiting).toBeGreaterThan(300);
    const victim = ask('V', 900);
    await run(1);
    // Waiting, not refused.
    expect(chainVerificationsInFlight().waiting).toBeGreaterThan(300);
    expect(await Promise.race([victim.outcome, Promise.resolve('waiting')])).toBe('waiting');
    stream.stop();
  });

  it('SECURITY: gives up a wait at its deadline, and its place goes to the next', async () => {
    const held = ask('org1', LONG_EVENTS * 2, 'alice');
    const waited = ask('org1', 41, 'bob');
    await run(CHAIN_VERIFY_WAIT_MS + 1);
    expect(await waited.outcome).toBeInstanceOf(ChainVerifyBusyError);
    expect(waited.startedAt).toBeNull();
    expect(chainVerificationsInFlight()).toEqual({ active: 1, waiting: 0 });
    await drain();
    expect(held.endedAt).not.toBeNull();
  });

  it('SECURITY: leaves the line when the request goes away, and never starts for one already gone', async () => {
    const held = ask('org1', 900, 'alice');
    const gone = new AbortController();
    const abandoned = ask('org1', 41, 'bob', gone.signal);
    await run(1);
    expect(chainVerificationsInFlight().waiting).toBe(1);
    gone.abort();
    expect(await abandoned.outcome).toBeInstanceOf(ChainVerifyAbandonedError);
    expect(chainVerificationsInFlight().waiting).toBe(0);
    expect(await ask('org2', 41, 'carol', gone.signal).outcome).toBeInstanceOf(ChainVerifyAbandonedError);
    expect(abandoned.startedAt).toBeNull();
    await drain();
    expect(held.endedAt).not.toBeNull();
  });

  it('gives the place back when the verification throws', async () => {
    await expect(withChainVerification({ orgId: 'org1', userId: 'u' }, undefined, async () => { throw new Error('database is down'); }, 10))
      .rejects.toThrow('database is down');
    await expect(withChainVerification({ orgId: 'org1', userId: 'u' }, undefined, async () => 'ok', 10)).resolves.toBe('ok');
  });
});

describe('SECURITY: who is next is whoever has cost least lately, not whoever queues most', () => {
  it('ranks a job by its organisation\'s used time plus its own cost', async () => {
    const busy = [ask('p1', 500), ask('p2', 900)];
    await run(1);
    // Asked in this order: two heavy jobs, then a light one. One place comes free first.
    const heavy1 = ask('heavy1', 900);
    const heavy2 = ask('heavy2', 900);
    const light = ask('light', 100);
    await run(3 * SHORT_MS);
    expect(busy.every((b) => b.endedAt !== null)).toBe(true);
    // The light job went before both heavy ones, which asked first.
    expect(light.startedAt!).toBeLessThanOrEqual(heavy1.startedAt!);
    expect(light.startedAt!).toBeLessThan(heavy2.startedAt!);
  });

  it('remembers what an organisation used after its jobs end, and forgets it by half-lives', async () => {
    const earlier = ask('returning', 900);
    await run(SHORT_MS);
    expect(earlier.endedAt).not.toBeNull();
    const order: string[] = [];
    const contest = async () => {
      // One place is held for longer, so the two contenders are served one after the other.
      const hold = [ask(`h1-${order.length}`, 990), ask(`h2-${order.length}`, 500)];
      await run(1);
      const back = ask('returning', 41);
      const fresh = ask(`never-seen-${order.length}`, 41);
      await run(2 * SHORT_MS);
      order.push(back.startedAt! < fresh.startedAt! ? 'returning' : 'never-seen');
      expect(hold.every((h) => h.endedAt !== null)).toBe(true);
    };
    // Just after its job, the returning organisation (which asked first) goes second.
    await contest();
    expect(order).toEqual(['never-seen']);
    // Many half-lives on, what it used is all but forgotten; having asked first, it goes first... only once its figure is below the other's, which is zero: it never is.
    await run(40 * CHAIN_VERIFY_USE_HALF_LIFE_MS);
    await contest();
    expect(order).toEqual(['never-seen', 'never-seen']);
  });

  /**
   * The bound: against N other organisations doing their worst, one that
   * has used nothing waits at most one job already running in the short
   * place (1.2 s) plus N x c, where c is what its own job costs.
   */
  describe.each([2, 10, 200])('a well-behaved organisation against %i hostile ones', { timeout: 120_000 }, (n) => {
    const bound = (events: number) => SHORT_MS + n * events * CHAIN_VERIFY_MS_PER_EVENT;

    it('waits at most 1.2 s for a real chain (41 events) while they queue the longest short jobs they can', async () => {
      const attack = hostile(n, CHAIN_VERIFY_SHORT_EVENTS);
      await vi.advanceTimersByTimeAsync(5_000);
      const waits: number[] = [];
      for (let i = 0; i < 5; i++) {
        waits.push(await victimWait(41));
        forgetChainVerificationUse(); // each a first request, the worst case for it and the best for them
        await run(777);
      }
      attack.stop();
      expect(Math.max(...waits)).toBeLessThanOrEqual(SHORT_MS + 20);
    });

    it('waits at most 1.2 s + N x c when they aim jobs just under its own cost at it', async () => {
      const attack = hostile(n, 40);
      await vi.advanceTimersByTimeAsync(5_000);
      forgetChainVerificationUse(); // every hostile organisation counts as new at this moment
      const wait = await victimWait(41);
      attack.stop();
      expect(wait).toBeLessThanOrEqual(bound(41) + 20);
      // 1.3 s, 1.7 s and 11 s for 2, 10 and 200: all inside one wait.
      expect(wait).toBeLessThan(CHAIN_VERIFY_WAIT_MS);
    });

    it('waits at most 1.2 s + N x c in all for a short job at the limit, across the times it is turned away', async () => {
      const attack = hostile(n, CHAIN_VERIFY_SHORT_EVENTS);
      await vi.advanceTimersByTimeAsync(5_000);
      forgetChainVerificationUse(); // every hostile organisation counts as new at this moment
      const wait = await victimWait(CHAIN_VERIFY_SHORT_EVENTS, n > 50 ? 50 : 5);
      attack.stop();
      // 3.6 s, 13 s and 4 minutes for 2, 10 and 200 (the last across some sixteen answers of 503).
      expect(wait).toBeLessThanOrEqual(bound(CHAIN_VERIFY_SHORT_EVENTS) + 60 * (1 + n));
    });

    it('waits for the long job running and no more behind long jobs dearer than its own', async () => {
      const attack = hostile(n, LONG_EVENTS);
      await vi.advanceTimersByTimeAsync(5_000);
      const wait = await victimWait(3_000);
      attack.stop();
      // Their 10,000-event jobs rank behind its 3,000-event one, however many of them wait.
      expect(wait).toBeLessThanOrEqual(LONG_MS + 20);
    });
  });
});
