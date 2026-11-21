/**
 * Runs sender-written field patterns against a recipient's submitted values,
 * off the request thread and inside one time budget for the whole submission.
 *
 * A pattern is whatever a sender stored: the save-time screen (pattern.ts)
 * lets polynomial patterns through, and rows written before the screen or the
 * per-recipient cap existed are never re-checked. So nothing here trusts the
 * patterns or their number:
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
 *   - Two wall-clock bounds hold whatever the host or the parent is doing:
 *     the parent ends the worker `FIELD_PATTERN_WALL_MS` after starting it
 *     (`terminate()` interrupts a running match), and the worker runs its
 *     whole loop under one vm watchdog of the same length, in case the
 *     parent's event loop is not turning.
 *   - At most `FIELD_PATTERN_CONCURRENCY` workers run at once, and at most
 *     one of them for any one sender: however many envelopes, recipients or
 *     addresses submit a sender's patterns, they hold one slot and the rest
 *     wait behind it, not in front of other senders. A submission waits up
 *     to `FIELD_PATTERN_QUEUE_MS` for a slot.
 *   - A sender whose patterns ran out of time is held, for
 *     `FIELD_PATTERN_SLOW_SENDER_MS` after the last time, to the
 *     `FIELD_PATTERN_SLOW_SENDER_CONCURRENCY` slots such senders share. So
 *     however many accounts submit slow patterns, the other slots only ever
 *     run patterns of senders with no such record, which take milliseconds.
 *   - A recipient whose submission ran out of time (`timeout` or `budget`)
 *     is refused without a worker for `FIELD_PATTERN_COOLDOWN_MS`. It is
 *     held per recipient, so one signer cannot shut out another.
 *
 * A thread and not the PDF worker's child process: that pool's two slots are
 * held for up to a minute by seals, and a signer's format check should not
 * queue behind them or take a slot from them. The worker is given no
 * environment and nothing but the patterns and values.
 */

import { Worker } from 'node:worker_threads';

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
/** How long after a `timeout` or `budget` a sender counts as one of those. */
export const FIELD_PATTERN_SLOW_SENDER_MS = 60_000;
/** Longest wait for a free worker slot. */
export const FIELD_PATTERN_QUEUE_MS = 5000;
/** How long a recipient whose submission ran out of time is refused unchecked. */
export const FIELD_PATTERN_COOLDOWN_MS = 3000;

/** V8 old-space cap for the worker; it holds one submission's values. */
const WORKER_HEAP_MB = 128;
/** How often the parent looks at the worker's progress. */
const SUPERVISE_EVERY_MS = 5;
/** Cool-down or slow-sender entries kept before expired ones are swept. */
const SWEEP_AT = 1000;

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
 *   cooldown     this recipient's last submission ran out of time less than
 *                the cool-down ago; nothing was run
 *   busy         no worker slot within the queue wait
 *   unavailable  the worker could not start, or died without an answer
 */
export type FieldPatternOutcome =
  | { status: 'ok'; spentMs: number }
  | { status: 'mismatch'; index: number }
  | { status: 'timeout'; index: number }
  | { status: 'budget' }
  | { status: 'cooldown' }
  | { status: 'busy' }
  | { status: 'unavailable' };

export interface EvaluateFieldPatternsOptions {
  /**
   * Whose patterns these are (the envelope's organisation). Submissions with
   * the same sender share `FIELD_PATTERN_SENDER_CONCURRENCY` slots; without
   * one, only the process-wide limit applies.
   */
  sender?: string;
  /** Who is submitting; the cool-down after a `timeout` or `budget` is theirs alone. */
  recipient?: string;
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

const { jobs, budgetMs, wallMs } = workerData;
const progress = new Int32Array(workerData.progress);
const clock = typeof process.threadCpuUsage === 'function'
  ? () => { const used = process.threadCpuUsage(); return (used.user + used.system) / 1000; }
  : () => performance.now();

function run() {
  const started = clock();
  for (let index = 0; index < jobs.length; index++) {
    Atomics.store(progress, 0, index);
    if (clock() - started > budgetMs) return { status: 'budget' };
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
  outcome = { status: 'budget' };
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
  /** Recipient → when its cool-down ends (ms since the epoch). */
  cooling: Map<string, number>;
  /** Sender → until when it counts as slow (ms since the epoch). */
  slow: Map<string, number>;
  /** Running workers that were started for a slow sender. */
  slowActive: number;
}

// Shared through globalThis, as the PDF worker's slots are: Next can hold
// several instances of this module, and the limits are process-wide.
const SLOTS = Symbol.for('docuridge.fieldPattern.slots.v2');
const slots: SlotPool = ((globalThis as Record<symbol, unknown>)[SLOTS] ??= {
  active: 0,
  bySender: new Map(),
  waiting: [],
  cooling: new Map(),
  slow: new Map(),
  slowActive: 0,
}) as SlotPool;

/** Whether `key`'s entry in a map of expiry times is still running; drops one that is not. */
function unexpired(until: Map<string, number>, key: string | undefined): boolean {
  if (key === undefined) return false;
  const at = until.get(key);
  if (at === undefined) return false;
  if (at > Date.now()) return true;
  until.delete(key);
  return false;
}

function setExpiry(until: Map<string, number>, key: string | undefined, ms: number): void {
  if (key === undefined) return;
  const now = Date.now();
  if (until.size >= SWEEP_AT) {
    for (const [k, at] of until) if (at <= now) until.delete(k);
  }
  until.set(key, now + ms);
}

function senderHasRoom(sender: string | undefined): boolean {
  if (sender === undefined) return true;
  if ((slots.bySender.get(sender) ?? 0) >= FIELD_PATTERN_SENDER_CONCURRENCY) return false;
  return !unexpired(slots.slow, sender) || slots.slowActive < FIELD_PATTERN_SLOW_SENDER_CONCURRENCY;
}

/** Admit waiters in arrival order, passing over those whose sender already holds its share. */
function admitWaiting(): void {
  for (let i = 0; i < slots.waiting.length && slots.active < FIELD_PATTERN_CONCURRENCY; ) {
    const waiter = slots.waiting[i]!;
    if (!senderHasRoom(waiter.sender)) {
      i++;
      continue;
    }
    slots.waiting.splice(i, 1);
    waiter.grant();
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
        const asSlow = unexpired(slots.slow, sender);
        if (asSlow) slots.slowActive++;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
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
  slots.slow.clear();
}

// ─── Worker ─────────────────────────────────────────────────────────────

function parseOutcome(message: unknown, jobCount: number): FieldPatternOutcome {
  const m = message as { status?: unknown; index?: unknown; spentMs?: unknown } | null;
  if (m && m.status === 'ok') {
    return { status: 'ok', spentMs: typeof m.spentMs === 'number' && Number.isFinite(m.spentMs) ? m.spentMs : 0 };
  }
  if (m && m.status === 'budget') return { status: 'budget' };
  if (
    m && m.status === 'mismatch' &&
    typeof m.index === 'number' && Number.isInteger(m.index) && m.index >= 0 && m.index < jobCount
  ) {
    return { status: 'mismatch', index: m.index };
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
        budgetMs: limits.budgetMs,
        wallMs: limits.wallMs,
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
      // The worker's own watchdog fires at the same time; this is for one
      // that cannot answer (slow to start on a loaded host, or out of memory).
      const wall = setTimeout(() => settle({ status: 'budget' }), limits.wallMs);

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
 * thread; resolves within `queueMs + wallMs` whatever the patterns are.
 */
export async function evaluateFieldPatterns(
  jobs: ReadonlyArray<FieldPatternJob>,
  opts: EvaluateFieldPatternsOptions = {},
): Promise<FieldPatternOutcome> {
  if (jobs.length === 0) return { status: 'ok', spentMs: 0 };
  if (unexpired(slots.cooling, opts.recipient)) return { status: 'cooldown' };
  const release = await acquireSlot(opts.sender, opts.queueMs ?? FIELD_PATTERN_QUEUE_MS);
  if (!release) return { status: 'busy' };
  try {
    // Again: another submission of this recipient may have run out of time
    // while this one waited.
    if (unexpired(slots.cooling, opts.recipient)) return { status: 'cooldown' };
    const outcome = await runInWorker(jobs, {
      timeoutMs: opts.timeoutMs ?? FIELD_PATTERN_TIMEOUT_MS,
      budgetMs: opts.budgetMs ?? FIELD_PATTERN_BUDGET_MS,
      wallMs: opts.wallMs ?? FIELD_PATTERN_WALL_MS,
    });
    if (outcome.status === 'timeout' || outcome.status === 'budget') {
      setExpiry(slots.cooling, opts.recipient, FIELD_PATTERN_COOLDOWN_MS);
      setExpiry(slots.slow, opts.sender, FIELD_PATTERN_SLOW_SENDER_MS);
    }
    return outcome;
  } finally {
    release();
  }
}
