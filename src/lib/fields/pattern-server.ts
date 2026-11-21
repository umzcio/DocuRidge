/**
 * Runs sender-written field patterns against a recipient's submitted values,
 * off the request thread and inside one time budget for the whole submission.
 *
 * A pattern is whatever a sender stored: the save-time screen (pattern.ts)
 * is an estimate, and rows written before the screen or the per-recipient
 * cap existed are never re-checked. So nothing here trusts the patterns or
 * their number. A value, though, is whatever the signer sent, and how long a
 * pattern takes is decided by the value as much as by the pattern; so what
 * follows a slow check falls on whoever sent the value, and on the sender
 * only when several of them agree:
 *
 *   - Every pattern of a submission runs in one disposable `worker_threads`
 *     worker. The request thread compiles and runs none of them, so it keeps
 *     serving other requests however long they take.
 *   - The worker runs the patterns in a plain loop, so an ordinary pattern
 *     costs what matching it costs (2,000 of them, about 10 ms). A vm
 *     watchdog per pattern cost twenty times the matching and, measured in
 *     wall time, refused real submissions on a busy host.
 *   - Each pattern gets at most `FIELD_PATTERN_TIMEOUT_MS` and all of them
 *     together at most `FIELD_PATTERN_BUDGET_MS`, both in CPU time of the
 *     worker's thread where this Node reports it (`process.threadCpuUsage`,
 *     `worker.cpuUsage`; wall time otherwise). A host that starves the worker
 *     does not use up the budget; only the patterns' own work does.
 *   - The worker cannot interrupt a match itself, so the parent watches it:
 *     the worker writes the index of the pattern it is on to shared memory,
 *     and the parent, every few milliseconds, ends a worker that has spent
 *     the per-pattern limit on one index and names that pattern.
 *   - A value longer than `MAX_PATTERNED_VALUE_LENGTH` is not matched at
 *     all: it fails its format rule (the caller says so before it gets here).
 *   - Two wall-clock bounds hold whatever the host or the parent is doing:
 *     the worker runs its whole loop under one vm watchdog of
 *     `FIELD_PATTERN_WALL_MS`, and the parent ends a worker that has not
 *     answered a little after that (`terminate()` interrupts a running
 *     match). A worker stopped by the clock with its CPU limits unspent was
 *     starved by the host: that is `starved`, the server's condition, and
 *     nobody is cooled down or reclassified for it.
 *   - At most `FIELD_PATTERN_CONCURRENCY` workers run at once, and at most
 *     one of them for any one sender: however many envelopes, recipients or
 *     addresses submit a sender's patterns, they hold one slot and the rest
 *     wait behind it, not in front of other senders. A free slot goes to
 *     the waiting sender whose patterns have lately held slots for the least
 *     time, not to whoever queued first or most: a sender whose checks take
 *     milliseconds goes ahead of ones whose checks take the whole budget,
 *     however many submissions those keep waiting. A submission waits up to
 *     `FIELD_PATTERN_QUEUE_MS` for a slot.
 *   - A submission that ran out of time (`timeout` or `budget`) cools down
 *     the recipient and the client address it came from, and nobody else:
 *     they are refused without a worker for `FIELD_PATTERN_COOLDOWN_MS`,
 *     doubling with each repeat up to `FIELD_PATTERN_COOLDOWN_MAX_MS`. One
 *     signer cannot shut out another.
 *   - A sender is counted as slow only when submissions from
 *     `FIELD_PATTERN_SLOW_SENDER_CLIENTS` different clients ran out of time
 *     on its patterns within `FIELD_PATTERN_SLOW_SENDER_MS`; one signer with
 *     a slow value is not evidence about the sender. A slow sender is held,
 *     until that long after the evidence stops, to the
 *     `FIELD_PATTERN_SLOW_SENDER_CONCURRENCY` slots such senders share, so
 *     the other slots only ever run senders with no such record.
 *
 * A thread and not the PDF worker's child process: that pool's two slots are
 * held for up to a minute by seals, and a signer's format check should not
 * queue behind them or take a slot from them. The worker is given no
 * environment and nothing but the patterns and values.
 */

import { Worker } from 'node:worker_threads';
import { MAX_PATTERNED_VALUE_LENGTH } from './pattern';

/** Longest one pattern may run against one value (CPU time where reported). */
export const FIELD_PATTERN_TIMEOUT_MS = 50;
/** Longest all the patterns of one submission may run, added together (CPU time where reported). */
export const FIELD_PATTERN_BUDGET_MS = 500;
/** Wall-clock limit on the worker from its start, start-up included. */
export const FIELD_PATTERN_WALL_MS = 2000;
/** Workers running at once, process-wide. */
export const FIELD_PATTERN_CONCURRENCY = 4;
/** Workers running at once for one sender's patterns. */
export const FIELD_PATTERN_SENDER_CONCURRENCY = 1;
/** Workers running at once for all senders whose patterns lately ran out of time. */
export const FIELD_PATTERN_SLOW_SENDER_CONCURRENCY = 2;
/** Different clients whose submissions must run out of time on a sender's patterns before it counts as one of those. */
export const FIELD_PATTERN_SLOW_SENDER_CLIENTS = 3;
/** The window those submissions fall in, and how long the sender then counts as slow. */
export const FIELD_PATTERN_SLOW_SENDER_MS = 60_000;
/** Longest wait for a free worker slot. */
export const FIELD_PATTERN_QUEUE_MS = 5000;
/** How long a recipient and client whose submission ran out of time are refused unchecked, the first time. */
export const FIELD_PATTERN_COOLDOWN_MS = 3000;
/** The most that doubles to. */
export const FIELD_PATTERN_COOLDOWN_MAX_MS = 60_000;
/** How long after its last cool-down a recipient or client starts from the first again. */
export const FIELD_PATTERN_STRIKE_MEMORY_MS = 10 * 60_000;
/** How long past the worker's own wall-clock watchdog the parent waits for its answer. */
const WALL_GRACE_MS = 250;

/** V8 old-space cap for the worker; it holds one submission's values. */
const WORKER_HEAP_MB = 128;
/** How often the parent looks at the worker's progress. */
const SUPERVISE_EVERY_MS = 5;
/** Cool-down or slow-sender entries kept before expired ones are swept. */
const SWEEP_AT = 1000;
/** A sender's slot time counts half as much for every this long that passes. */
const USE_HALF_LIFE_MS = 10_000;
/** Clients remembered per sender as evidence; more than the threshold needs. */
const EVIDENCE_KEPT = 16;

export interface FieldPatternJob {
  pattern: string;
  value: string;
}

/**
 * The outcome for a submission's patterns, checked in order:
 *   ok           every value matched (a pattern that does not compile is
 *                skipped: it can never match, and that is the sender's slip);
 *                `spentMs` is what the patterns cost, as the budget counts it
 *   mismatch     `jobs[index]`'s value does not match; nothing after it ran
 *   timeout      `jobs[index]`'s pattern ran its full per-pattern limit on
 *                its value without an answer
 *   budget       the submission's total ran out before every pattern was
 *                checked; no one pattern is to blame
 *   cooldown     this recipient's or client's last submission ran out of
 *                time less than its cool-down ago; nothing was run
 *   busy         no worker slot within the queue wait
 *   starved      the wall-clock limit ended the worker with its CPU limits
 *                unspent: the host was too busy, and nobody is to blame
 *   unavailable  the worker could not start, or died without an answer
 */
export type FieldPatternOutcome =
  | { status: 'ok'; spentMs: number }
  | { status: 'mismatch'; index: number }
  | { status: 'timeout'; index: number }
  | { status: 'budget' }
  | { status: 'cooldown' }
  | { status: 'busy' }
  | { status: 'starved' }
  | { status: 'unavailable' };

export interface EvaluateFieldPatternsOptions {
  /**
   * Whose patterns these are (the envelope's organisation). Submissions with
   * the same sender share `FIELD_PATTERN_SENDER_CONCURRENCY` slots; without
   * one, only the process-wide limit applies.
   */
  sender?: string;
  /** Who is submitting; the cool-down after a `timeout` or `budget` is theirs. */
  recipient?: string;
  /**
   * Where the submission came from (the client address). Cooled down with
   * the recipient, since a public form gives every submission a new
   * recipient; and what a sender's slowness is counted over.
   */
  client?: string;
  timeoutMs?: number;
  budgetMs?: number;
  wallMs?: number;
  queueMs?: number;
}

// Plain CommonJS, run with `eval: true`, so no build step has to ship a
// worker file. `progress[0]` is the index of the pattern being run (-1 until
// the loop starts): all the parent needs to time one pattern. The single vm
// call is there for its watchdog; `run` is this realm's function and a
// pattern's `test` runs no code of the sender's.
const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { Script, createContext } = require('node:vm');

const { jobs, timeoutMs, budgetMs, wallMs, maxValueLength } = workerData;
const progress = new Int32Array(workerData.progress);
const clock = typeof process.threadCpuUsage === 'function'
  ? () => { const used = process.threadCpuUsage(); return (used.user + used.system) / 1000; }
  : () => performance.now();

let started = 0;
let current = -1;
let currentStarted = 0;

function run() {
  started = clock();
  for (let index = 0; index < jobs.length; index++) {
    Atomics.store(progress, 0, index);
    current = index;
    currentStarted = clock();
    if (currentStarted - started > budgetMs) return { status: 'budget' };
    if (jobs[index].value.length > maxValueLength) return { status: 'mismatch', index };
    let compiled;
    try {
      compiled = new RegExp(jobs[index].pattern);
    } catch {
      continue;
    }
    if (!compiled.test(jobs[index].value)) return { status: 'mismatch', index };
  }
  Atomics.store(progress, 0, jobs.length);
  return { status: 'ok', spentMs: clock() - started };
}

let outcome;
try {
  outcome = new Script('run()').runInContext(createContext({ run }), { timeout: wallMs });
} catch (err) {
  if (!err || err.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw err;
  // Stopped by the clock. Whose time was it? The pattern's, the
  // submission's, or (neither limit spent) the host's.
  const now = clock();
  if (current >= 0 && now - currentStarted >= timeoutMs) outcome = { status: 'timeout', index: current };
  else if (current >= 0 && now - started >= budgetMs) outcome = { status: 'budget' };
  else outcome = { status: 'starved' };
}
parentPort.postMessage(outcome);
`;

// ─── Slots ──────────────────────────────────────────────────────────────

interface Waiter {
  sender: string | undefined;
  grant: () => void;
}

interface SlotPool {
  active: number;
  /** Running workers per sender. */
  bySender: Map<string, number>;
  waiting: Waiter[];
  /** Recipient or client → its cool-down (times in ms since the epoch). */
  cooling: Map<string, { until: number; strikes: number }>;
  /** Sender → the clients whose submissions lately ran out of time on its patterns, and when. */
  evidence: Map<string, Map<string, number>>;
  /** Sender → until when it counts as slow (ms since the epoch). */
  slow: Map<string, number>;
  /** Running workers that were started for a slow sender. */
  slowActive: number;
  /** Sender → the time its patterns have held slots, as of `at` (it decays). */
  used: Map<string, { ms: number; at: number }>;
}

// Shared through globalThis, as the PDF worker's slots are: Next can hold
// several instances of this module, and the limits are process-wide.
const SLOTS = Symbol.for('docuridge.fieldPattern.slots.v3');
const slots: SlotPool = ((globalThis as Record<symbol, unknown>)[SLOTS] ??= {
  active: 0,
  bySender: new Map(),
  waiting: [],
  cooling: new Map(),
  evidence: new Map(),
  slow: new Map(),
  slowActive: 0,
  used: new Map(),
}) as SlotPool;

const recipientKey = (recipient: string | undefined) => (recipient === undefined ? undefined : `r:${recipient}`);
const clientKey = (client: string | undefined) => (client === undefined ? undefined : `c:${client}`);

function isCooling(key: string | undefined): boolean {
  if (key === undefined) return false;
  const entry = slots.cooling.get(key);
  return entry !== undefined && entry.until > Date.now();
}

/** Start `key`'s next cool-down: the first length, or double its last if that was recent. */
function coolDown(key: string | undefined): void {
  if (key === undefined) return;
  const now = Date.now();
  if (slots.cooling.size >= SWEEP_AT) {
    for (const [k, entry] of slots.cooling) {
      if (entry.until + FIELD_PATTERN_STRIKE_MEMORY_MS <= now) slots.cooling.delete(k);
    }
  }
  const last = slots.cooling.get(key);
  const strikes = last && last.until + FIELD_PATTERN_STRIKE_MEMORY_MS > now ? last.strikes + 1 : 1;
  const length = Math.min(FIELD_PATTERN_COOLDOWN_MAX_MS, FIELD_PATTERN_COOLDOWN_MS * 2 ** (strikes - 1));
  slots.cooling.set(key, { until: now + length, strikes });
}

function isSlow(sender: string | undefined): boolean {
  if (sender === undefined) return false;
  const until = slots.slow.get(sender);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  slots.slow.delete(sender);
  return false;
}

/**
 * Note that a submission from `client` ran out of time on `sender`'s
 * patterns, and count the sender as slow once enough different clients have.
 */
function noteRanOutOfTime(sender: string | undefined, client: string | undefined): void {
  if (sender === undefined || client === undefined) return;
  const now = Date.now();
  if (slots.evidence.size >= SWEEP_AT) {
    for (const [k, clients] of slots.evidence) {
      let live = false;
      for (const at of clients.values()) if (at + FIELD_PATTERN_SLOW_SENDER_MS > now) live = true;
      if (!live) slots.evidence.delete(k);
    }
  }
  let clients = slots.evidence.get(sender);
  if (!clients) slots.evidence.set(sender, (clients = new Map()));
  for (const [k, at] of clients) if (at + FIELD_PATTERN_SLOW_SENDER_MS <= now) clients.delete(k);
  clients.delete(client);
  clients.set(client, now);
  while (clients.size > EVIDENCE_KEPT) clients.delete(clients.keys().next().value as string);
  if (clients.size >= FIELD_PATTERN_SLOW_SENDER_CLIENTS) {
    if (slots.slow.size >= SWEEP_AT) {
      for (const [k, until] of slots.slow) if (until <= now) slots.slow.delete(k);
    }
    slots.slow.set(sender, now + FIELD_PATTERN_SLOW_SENDER_MS);
  }
}

function senderHasRoom(sender: string | undefined): boolean {
  if (sender === undefined) return true;
  if ((slots.bySender.get(sender) ?? 0) >= FIELD_PATTERN_SENDER_CONCURRENCY) return false;
  return !isSlow(sender) || slots.slowActive < FIELD_PATTERN_SLOW_SENDER_CONCURRENCY;
}

/** The time `sender`'s patterns have lately held slots, older time counting for less. */
function recentUse(sender: string | undefined, now: number): number {
  const entry = sender === undefined ? undefined : slots.used.get(sender);
  return entry ? entry.ms * 0.5 ** ((now - entry.at) / USE_HALF_LIFE_MS) : 0;
}

function addUse(sender: string | undefined, ms: number): void {
  if (sender === undefined) return;
  const now = Date.now();
  if (slots.used.size >= SWEEP_AT) {
    for (const key of slots.used.keys()) if (recentUse(key, now) < 1) slots.used.delete(key);
  }
  slots.used.set(sender, { ms: recentUse(sender, now) + ms, at: now });
}

/**
 * Give free slots to waiters whose sender has room: first the sender whose
 * patterns have lately held slots for the least time, and among one sender's
 * waiters the first to arrive.
 */
function admitWaiting(): void {
  while (slots.active < FIELD_PATTERN_CONCURRENCY) {
    const now = Date.now();
    let pick = -1;
    let pickUse = Infinity;
    for (let i = 0; i < slots.waiting.length; i++) {
      const { sender } = slots.waiting[i]!;
      if (!senderHasRoom(sender)) continue;
      const use = recentUse(sender, now);
      if (use < pickUse) {
        pick = i;
        pickUse = use;
      }
    }
    if (pick < 0) return;
    slots.waiting.splice(pick, 1)[0]!.grant();
  }
}

/** Resolves with a one-shot release once a slot is free, or null after `queueMs`. */
function acquireSlot(sender: string | undefined, queueMs: number): Promise<(() => void) | null> {
  return new Promise((resolve) => {
    const waiter: Waiter = {
      sender,
      grant: () => {
        clearTimeout(timer);
        slots.active++;
        if (sender !== undefined) slots.bySender.set(sender, (slots.bySender.get(sender) ?? 0) + 1);
        const asSlow = isSlow(sender);
        if (asSlow) slots.slowActive++;
        const granted = performance.now();
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          addUse(sender, performance.now() - granted);
          slots.active--;
          if (asSlow) slots.slowActive--;
          if (sender !== undefined) {
            const left = (slots.bySender.get(sender) ?? 1) - 1;
            if (left > 0) slots.bySender.set(sender, left);
            else slots.bySender.delete(sender);
          }
          admitWaiting();
        });
      },
    };
    const timer = setTimeout(() => {
      const at = slots.waiting.indexOf(waiter);
      if (at >= 0) slots.waiting.splice(at, 1);
      resolve(null);
    }, queueMs);
    slots.waiting.push(waiter);
    admitWaiting();
  });
}

/** Forget every cool-down and slow-sender record. Tests only. */
export function _resetFieldPatternLimits(): void {
  slots.cooling.clear();
  slots.evidence.clear();
  slots.slow.clear();
  slots.used.clear();
}

// ─── Worker ─────────────────────────────────────────────────────────────

function parseOutcome(message: unknown, jobCount: number): FieldPatternOutcome {
  const m = message as { status?: unknown; index?: unknown; spentMs?: unknown } | null;
  if (m && m.status === 'ok') {
    return { status: 'ok', spentMs: typeof m.spentMs === 'number' && Number.isFinite(m.spentMs) ? m.spentMs : 0 };
  }
  if (m && (m.status === 'budget' || m.status === 'starved')) return { status: m.status };
  if (
    m && (m.status === 'mismatch' || m.status === 'timeout') &&
    typeof m.index === 'number' && Number.isInteger(m.index) && m.index >= 0 && m.index < jobCount
  ) {
    return { status: m.status, index: m.index };
  }
  return { status: 'unavailable' };
}

type WorkerWithCpu = Worker & { cpuUsage?: () => Promise<{ user: number; system: number }> };

/** The worker thread's CPU time in ms, or wall time where this Node cannot report it. */
async function workerClock(worker: WorkerWithCpu): Promise<number> {
  if (typeof worker.cpuUsage !== 'function') return performance.now();
  const used = await worker.cpuUsage();
  return (used.user + used.system) / 1000;
}

async function runInWorker(
  jobs: ReadonlyArray<FieldPatternJob>,
  limits: { timeoutMs: number; budgetMs: number; wallMs: number },
): Promise<FieldPatternOutcome> {
  const shared = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const progress = new Int32Array(shared);
  progress[0] = -1;
  let worker: WorkerWithCpu;
  try {
    worker = new Worker(WORKER_SOURCE, {
      eval: true,
      env: {},
      workerData: {
        jobs: jobs.map((j) => ({ pattern: j.pattern, value: j.value })),
        timeoutMs: limits.timeoutMs,
        budgetMs: limits.budgetMs,
        wallMs: limits.wallMs,
        maxValueLength: MAX_PATTERNED_VALUE_LENGTH,
        progress: shared,
      },
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
    });
  } catch {
    return { status: 'unavailable' };
  }
  let supervisor: NodeJS.Timeout | undefined;
  try {
    return await new Promise<FieldPatternOutcome>((resolve) => {
      let settled = false;
      const settle = (outcome: FieldPatternOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(wall);
        resolve(outcome);
      };
      // The worker's own watchdog fires first and says whose time ran out.
      // This is for a worker that cannot answer even then: one the host has
      // not let start, which is the host's condition too.
      const wall = setTimeout(() => settle({ status: 'starved' }), limits.wallMs + WALL_GRACE_MS);

      // One pattern's time: from when the parent first saw the worker on an
      // index to now, on the worker's clock. A look is skipped while the
      // last one is still waiting for the clock.
      let seenIndex = -1;
      let seenAt = 0;
      let looking = false;
      supervisor = setInterval(() => {
        if (looking || settled) return;
        const index = Atomics.load(progress, 0);
        if (index < 0 || index >= jobs.length) return;
        looking = true;
        workerClock(worker).then((now) => {
          looking = false;
          if (settled || Atomics.load(progress, 0) !== index) return;
          if (index !== seenIndex) {
            seenIndex = index;
            seenAt = now;
          } else if (now - seenAt >= limits.timeoutMs) {
            settle({ status: 'timeout', index });
          }
        }, () => {
          // The worker is gone; its exit settles this.
          looking = false;
        });
      }, SUPERVISE_EVERY_MS);

      worker.once('message', (message) => settle(parseOutcome(message, jobs.length)));
      worker.once('error', () => settle({ status: 'unavailable' }));
      worker.once('exit', () => settle({ status: 'unavailable' }));
    });
  } finally {
    clearInterval(supervisor);
    // Before the slot is given back, so the limit counts threads really running.
    await worker.terminate().catch(() => undefined);
  }
}

/**
 * Check each job's value against its pattern, in order, stopping at the first
 * that does not pass. Never throws and never runs a pattern on the calling
 * thread; resolves within `queueMs + wallMs` and a moment, whatever the patterns are.
 */
export async function evaluateFieldPatterns(
  jobs: ReadonlyArray<FieldPatternJob>,
  opts: EvaluateFieldPatternsOptions = {},
): Promise<FieldPatternOutcome> {
  if (jobs.length === 0) return { status: 'ok', spentMs: 0 };
  const cooled = [recipientKey(opts.recipient), clientKey(opts.client)];
  if (cooled.some(isCooling)) return { status: 'cooldown' };
  const release = await acquireSlot(opts.sender, opts.queueMs ?? FIELD_PATTERN_QUEUE_MS);
  if (!release) return { status: 'busy' };
  try {
    // Again: another submission of theirs may have run out of time while
    // this one waited.
    if (cooled.some(isCooling)) return { status: 'cooldown' };
    const outcome = await runInWorker(jobs, {
      timeoutMs: opts.timeoutMs ?? FIELD_PATTERN_TIMEOUT_MS,
      budgetMs: opts.budgetMs ?? FIELD_PATTERN_BUDGET_MS,
      wallMs: opts.wallMs ?? FIELD_PATTERN_WALL_MS,
    });
    // Out of the patterns' own time, on this value: the cost falls on who
    // sent the value. It says something about the sender's patterns only
    // once several different clients have met it.
    if (outcome.status === 'timeout' || outcome.status === 'budget') {
      for (const key of cooled) coolDown(key);
      noteRanOutOfTime(opts.sender, opts.client ?? opts.recipient);
    }
    return outcome;
  } finally {
    release();
  }
}
