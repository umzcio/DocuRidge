import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHAIN_VERIFY_CONCURRENCY,
  CHAIN_VERIFY_MAX_WAITING,
  CHAIN_VERIFY_MAX_WAITING_PER_ORG,
  CHAIN_VERIFY_PER_ORG,
  CHAIN_VERIFY_WAIT_MS,
  ChainVerifyAbandonedError,
  ChainVerifyBusyError,
  chainVerificationsInFlight,
  withChainVerification,
} from './verify-gate';

/**
 * Verifying a chain costs seconds of CPU for a long one, and a long one is
 * cheap to make. The gate bounds how many run at once, keeps one tenant
 * from holding every place, and never leaves a request waiting without end.
 */

/** A verification that runs until released. */
function job() {
  let release!: () => void;
  const done = new Promise<void>((resolve) => { release = resolve; });
  const started = vi.fn();
  return { release, started, work: async () => { started(); await done; return 'verified'; } };
}
const who = (org: string, user = `${org}-u1`) => ({ orgId: org, userId: user });
const tick = () => Promise.resolve().then(() => Promise.resolve());

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  expect(chainVerificationsInFlight()).toEqual({ active: 0, waiting: 0 });
  vi.useRealTimers();
});

describe('withChainVerification', () => {
  it('runs a verification at once when there is a place, and returns what it returns', async () => {
    const a = job();
    const running = withChainVerification(who('org1'), undefined, a.work);
    await tick();
    expect(a.started).toHaveBeenCalledOnce();
    a.release();
    await expect(running).resolves.toBe('verified');
  });

  it('SECURITY: one organisation holds one place, so its long chains cannot keep another organisation waiting', async () => {
    expect(CHAIN_VERIFY_PER_ORG).toBeLessThan(CHAIN_VERIFY_CONCURRENCY);
    const first = job();
    const second = job();
    const other = job();
    const p1 = withChainVerification(who('org1', 'alice'), undefined, first.work);
    const p2 = withChainVerification(who('org1', 'bob'), undefined, second.work);
    const p3 = withChainVerification(who('org2'), undefined, other.work);
    await tick();
    // org1's second waits behind its first; org2 runs beside it at once.
    expect(first.started).toHaveBeenCalledOnce();
    expect(second.started).not.toHaveBeenCalled();
    expect(other.started).toHaveBeenCalledOnce();
    expect(chainVerificationsInFlight()).toEqual({ active: 2, waiting: 1 });

    first.release();
    await p1;
    await tick();
    expect(second.started).toHaveBeenCalledOnce();
    second.release();
    other.release();
    await Promise.all([p2, p3]);
  });

  it('never runs more than CHAIN_VERIFY_CONCURRENCY at once, across organisations', async () => {
    const jobs = Array.from({ length: CHAIN_VERIFY_CONCURRENCY + 3 }, () => job());
    const running = jobs.map((j, i) => withChainVerification(who(`org${i}`), undefined, j.work));
    await tick();
    expect(jobs.filter((j) => j.started.mock.calls.length).length).toBe(CHAIN_VERIFY_CONCURRENCY);
    for (const j of jobs) {
      j.release();
      await tick();
    }
    await Promise.all(running);
    expect(jobs.every((j) => j.started.mock.calls.length === 1)).toBe(true);
  });

  it('turns a request away, having started nothing, when its user or organisation already has its share of the line', async () => {
    const jobs = [job()];
    const admitted = [withChainVerification(who('org1', 'alice'), undefined, jobs[0]!.work)];
    const wait = (user: string) => {
      const j = job();
      jobs.push(j);
      admitted.push(withChainVerification(who('org1', user), undefined, j.work));
    };
    wait('alice');
    await tick();
    // The same user again: one of theirs may wait.
    const again = job();
    await expect(withChainVerification(who('org1', 'alice'), undefined, again.work)).rejects.toBeInstanceOf(ChainVerifyBusyError);
    expect(again.started).not.toHaveBeenCalled();
    // The organisation's other users: CHAIN_VERIFY_MAX_WAITING_PER_ORG wait in all.
    for (let i = 1; i < CHAIN_VERIFY_MAX_WAITING_PER_ORG; i++) wait(`user${i}`);
    await expect(withChainVerification(who('org1', 'zed'), undefined, again.work)).rejects.toThrow(/Try again shortly/);
    expect(chainVerificationsInFlight()).toEqual({ active: 1, waiting: CHAIN_VERIFY_MAX_WAITING_PER_ORG });
    // Another organisation is not turned away by any of it.
    await expect(withChainVerification(who('org2'), undefined, async () => 'ok')).resolves.toBe('ok');

    for (const j of jobs) {
      j.release();
      await tick();
      await tick();
    }
    await expect(Promise.all(admitted)).resolves.toHaveLength(jobs.length);
  });

  it('bounds the whole line', async () => {
    const holders = Array.from({ length: CHAIN_VERIFY_CONCURRENCY }, (_, i) => {
      const j = job();
      return { j, p: withChainVerification(who(`holder${i}`), undefined, j.work) };
    });
    const line = Array.from({ length: CHAIN_VERIFY_MAX_WAITING }, (_, i) => withChainVerification(who(`org${i}`), undefined, async () => 'ok'));
    await tick();
    expect(chainVerificationsInFlight()).toEqual({ active: CHAIN_VERIFY_CONCURRENCY, waiting: CHAIN_VERIFY_MAX_WAITING });
    await expect(withChainVerification(who('late'), undefined, async () => 'ok')).rejects.toBeInstanceOf(ChainVerifyBusyError);
    for (const h of holders) h.j.release();
    await expect(Promise.all(line)).resolves.toHaveLength(CHAIN_VERIFY_MAX_WAITING);
    await Promise.all(holders.map((h) => h.p));
  });

  it('SECURITY: gives up a wait at its deadline, and the place it would have had goes to the next', async () => {
    const held = job();
    const running = withChainVerification(who('org1', 'alice'), undefined, held.work);
    const late = job();
    const waited = withChainVerification(who('org1', 'bob'), undefined, late.work);
    const outcome = waited.catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(CHAIN_VERIFY_WAIT_MS + 1);
    expect(await outcome).toBeInstanceOf(ChainVerifyBusyError);
    expect(late.started).not.toHaveBeenCalled();
    expect(chainVerificationsInFlight()).toEqual({ active: 1, waiting: 0 });
    held.release();
    await running;
  });

  it('SECURITY: leaves the line when the request goes away, and never starts for one already gone', async () => {
    const held = job();
    const running = withChainVerification(who('org1', 'alice'), undefined, held.work);
    const gone = new AbortController();
    const abandoned = job();
    const waited = withChainVerification(who('org1', 'bob'), gone.signal, abandoned.work).catch((err: unknown) => err);
    await tick();
    expect(chainVerificationsInFlight().waiting).toBe(1);
    gone.abort();
    expect(await waited).toBeInstanceOf(ChainVerifyAbandonedError);
    expect(chainVerificationsInFlight().waiting).toBe(0);
    expect(abandoned.started).not.toHaveBeenCalled();

    await expect(withChainVerification(who('org2'), gone.signal, abandoned.work)).rejects.toBeInstanceOf(ChainVerifyAbandonedError);
    expect(abandoned.started).not.toHaveBeenCalled();
    held.release();
    await running;
  });

  it('gives the place back when the verification throws', async () => {
    await expect(withChainVerification(who('org1'), undefined, async () => { throw new Error('database is down'); }))
      .rejects.toThrow('database is down');
    await expect(withChainVerification(who('org1'), undefined, async () => 'ok')).resolves.toBe('ok');
  });
});
