/**
 * Who may verify an audit chain right now.
 *
 * Verifying costs a hash and a signature check per event, about 1.2 ms each:
 * seconds of CPU for a long chain, and a long chain is cheap to make (one
 * builder save of a draft with 2,000 fields appends 2,000 events; anyone may
 * register an organisation). So verifications that serve requests run in
 * CHAIN_VERIFY_PLACES places, process-wide, and the places are shared out by
 * what each organisation has cost lately, not by who asked first or most.
 *
 * Two places, two kinds of job. A job is `short` when its chain has at most
 * CHAIN_VERIFY_SHORT_EVENTS events (about 1.2 s), else `long` (up to the
 * seal ceiling: about 12 s).
 *   - The short place runs short jobs only, so a short job never waits for a
 *     long one to finish: at worst for one short job, 1.2 s.
 *   - The other place runs long jobs, and short ones when no long job waits,
 *     so long jobs are not starved by a stream of short ones.
 *   - An organisation runs one job at a time.
 *
 * Who is next. Each organisation has a figure for the verification time it
 * has used lately: the time its jobs have held a place, the one in flight
 * included up to now, with what is older halving every
 * CHAIN_VERIFY_USE_HALF_LIFE_MS. It is remembered after its jobs end (for
 * the CHAIN_VERIFY_USE_REMEMBERED organisations seen most recently), so
 * finishing and asking again does not make an organisation new. A waiting
 * job's rank is that figure plus the time this job is expected to take (its
 * events at CHAIN_VERIFY_MS_PER_EVENT), and a place that comes free goes to
 * the waiting job of lowest rank that may use it (the one that asked first,
 * among equals).
 *
 * What that guarantees an organisation that has used nothing lately, asking
 * for a job expected to take `c`, against any number N of others: a job is
 * ahead of it only if its organisation's used time plus its own cost is at
 * most `c`. So each other organisation can put at most `c` of work ahead of
 * it (per half-life, as its figure decays), whatever it queues and however
 * often it comes back, and the wait is at most
 *
 *     one job already running in the place (1.2 s short, 12 s long) + N x c.
 *
 * For the 41 events of the longest real chain (c = 0.05 s) that is 1.3 s
 * with 2 hostile organisations, 1.7 s with 10 and 11 s with 200. For a
 * short job at the limit (c = 1.2 s) it is 3.6 s, 13 s and 4 minutes: past
 * the CHAIN_VERIFY_WAIT_MS deadline the request is answered 503, and the
 * organisation's next request ranks the same, so the bound is on the total.
 * What this does not do is tell one organisation from many: organisations
 * nobody has seen all count as having used nothing.
 *
 * The line is bounded per organisation and per user, never in total short
 * of a backstop, so nobody is refused because others are waiting. A request
 * waits holding nothing (it has read nothing yet), for at most
 * CHAIN_VERIFY_WAIT_MS, and leaves the line when its client goes away.
 */

/** Places in which verifications run, process-wide: one for short jobs only, one for long jobs first. */
export const CHAIN_VERIFY_PLACES = 2;
/** Verifications one organisation runs at once. */
export const CHAIN_VERIFY_PER_ORG = 1;
/** A job on a chain of at most this many events is short. */
export const CHAIN_VERIFY_SHORT_EVENTS = 1000;
/** What an event costs to verify, for ranking a job before it runs (measured: 11 to 12 s for 10,000). */
export const CHAIN_VERIFY_MS_PER_EVENT = 1.2;
/** Requests that may wait their turn, per organisation and per user; and in all, as a backstop only. */
export const CHAIN_VERIFY_MAX_WAITING_PER_ORG = 2;
export const CHAIN_VERIFY_MAX_WAITING_PER_USER = 1;
export const CHAIN_VERIFY_MAX_WAITING = 4096;
/** Longest a request waits for its turn. */
export const CHAIN_VERIFY_WAIT_MS = 15_000;
/** How fast an organisation's used time is forgotten: it halves in this long. */
export const CHAIN_VERIFY_USE_HALF_LIFE_MS = 5 * 60_000;
/** Organisations whose used time is remembered once they have nothing running (the most recently seen). */
export const CHAIN_VERIFY_USE_REMEMBERED = 10_000;

/** No place for this verification now: its organisation or user has its share of the line already, or its wait ran out. Answer 503 and let the caller retry. */
export class ChainVerifyBusyError extends Error {
  constructor() {
    super('The audit trail is being verified for other requests. Try again shortly.');
    this.name = 'ChainVerifyBusyError';
  }
}

/** The request went away while it waited its turn. */
export class ChainVerifyAbandonedError extends Error {
  constructor() {
    super('The request was abandoned while it waited to verify the audit trail.');
    this.name = 'ChainVerifyAbandonedError';
  }
}

export interface ChainVerifyCaller {
  orgId: string;
  userId: string;
}

interface Job extends ChainVerifyCaller {
  /** Expected time, from the chain's length. */
  costMs: number;
  long: boolean;
  /** Order of asking, for ties. */
  asked: number;
  startedAt?: number;
  grant?: () => void;
}

/** An organisation's used time: `ms` as of `at`, halving with age. Time in flight is added from the running job. */
interface Use {
  ms: number;
  at: number;
}

const gate = {
  active: [] as Job[],
  waiting: [] as Job[],
  /** Insertion order is recency: the first key is the one seen longest ago. */
  used: new Map<string, Use>(),
  asked: 0,
};

function decayed(use: Use | undefined, now: number): number {
  if (!use) return 0;
  return use.ms * 0.5 ** (Math.max(0, now - use.at) / CHAIN_VERIFY_USE_HALF_LIFE_MS);
}

/** The verification time `orgId` has used lately, the job it is running included up to `now`. */
function usedMs(orgId: string, now: number): number {
  let ms = decayed(gate.used.get(orgId), now);
  for (const job of gate.active) if (job.orgId === orgId) ms += now - (job.startedAt ?? now);
  return ms;
}

function charge(orgId: string, ms: number, now: number): void {
  const total = decayed(gate.used.get(orgId), now) + ms;
  gate.used.delete(orgId);
  gate.used.set(orgId, { ms: total, at: now });
  while (gate.used.size > CHAIN_VERIFY_USE_REMEMBERED) gate.used.delete(gate.used.keys().next().value as string);
}

/** Whether a place is free for `job` now: its organisation is not running one, and the place it may use is free. */
function runnable(job: Job): boolean {
  if (gate.active.filter((a) => a.orgId === job.orgId).length >= CHAIN_VERIFY_PER_ORG) return false;
  if (gate.active.length >= CHAIN_VERIFY_PLACES) return false;
  // One place is for short jobs only: a long job runs when no other long one does.
  return !job.long || !gate.active.some((a) => a.long);
}

function start(job: Job, now: number): void {
  job.startedAt = now;
  gate.active.push(job);
}

/**
 * Give free places to those waiting. A long job that may run (no other long
 * one is running) goes first: the place it takes is the one long jobs alone
 * wait for, and the other place stays the short jobs'. Otherwise the job of
 * lowest rank that may run; among equals, the one that asked first.
 */
function admitWaiting(): void {
  for (;;) {
    const now = Date.now();
    const ranked = gate.waiting
      .filter(runnable)
      .map((job) => ({ job, rank: usedMs(job.orgId, now) + job.costMs }))
      .sort((a, b) => a.rank - b.rank || a.job.asked - b.job.asked);
    if (ranked.length === 0) return;
    const next = (ranked.find((r) => r.job.long) ?? ranked[0]!).job;
    gate.waiting.splice(gate.waiting.indexOf(next), 1);
    start(next, now);
    next.grant?.();
  }
}

function waitForTurn(job: Job, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (
      gate.waiting.length >= CHAIN_VERIFY_MAX_WAITING ||
      gate.waiting.filter((w) => w.orgId === job.orgId).length >= CHAIN_VERIFY_MAX_WAITING_PER_ORG ||
      gate.waiting.filter((w) => w.userId === job.userId).length >= CHAIN_VERIFY_MAX_WAITING_PER_USER
    ) {
      return reject(new ChainVerifyBusyError());
    }
    const leave = (err: Error) => {
      const at = gate.waiting.indexOf(job);
      if (at === -1) return; // granted meanwhile
      gate.waiting.splice(at, 1);
      settle();
      reject(err);
    };
    const onAbort = () => leave(new ChainVerifyAbandonedError());
    const timer = setTimeout(() => leave(new ChainVerifyBusyError()), CHAIN_VERIFY_WAIT_MS);
    const settle = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    job.grant = () => {
      settle();
      resolve();
    };
    gate.waiting.push(job);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Run `work` (a chain verification) in one of the places, waiting for one if
 * need be. `events`: the chain's length, measured beforehand, which ranks
 * the job and says whether it is short (unknown: taken for the longest).
 * Rejects with `ChainVerifyBusyError` when the caller's share of the line is
 * taken or the wait runs out, and with `ChainVerifyAbandonedError` when
 * `signal` fires first; in both cases `work` never started. Take the place
 * before reading anything of the chain: a request that is turned away
 * should have cost nothing.
 */
export async function withChainVerification<T>(
  who: ChainVerifyCaller,
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
  events: number = Number.POSITIVE_INFINITY,
): Promise<T> {
  if (signal?.aborted) throw new ChainVerifyAbandonedError();
  const long = !(events <= CHAIN_VERIFY_SHORT_EVENTS);
  const job: Job = {
    ...who,
    long,
    // A chain of unknown length is ranked as the longest there can be.
    costMs: (Number.isFinite(events) ? Math.max(0, events) : 10_000) * CHAIN_VERIFY_MS_PER_EVENT,
    asked: gate.asked++,
  };
  // Anyone waiting who could run was given a place when one came free, so a
  // free place this job may use is free for it.
  if (runnable(job)) start(job, Date.now());
  else await waitForTurn(job, signal);
  try {
    return await work();
  } finally {
    const now = Date.now();
    gate.active.splice(gate.active.indexOf(job), 1);
    charge(job.orgId, now - (job.startedAt ?? now), now);
    admitWaiting();
  }
}

/** Verifications running and waiting right now (tests and diagnostics). */
export function chainVerificationsInFlight(): { active: number; waiting: number } {
  return { active: gate.active.length, waiting: gate.waiting.length };
}

/** Forget every organisation's used time (tests). */
export function forgetChainVerificationUse(): void {
  gate.used.clear();
}
