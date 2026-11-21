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
 *   - Each pattern gets at most `FIELD_PATTERN_TIMEOUT_MS`, and all of them
 *     together at most `FIELD_PATTERN_BUDGET_MS`. V8's backtracking engine
 *     honours the vm watchdog, so the worker stops a pattern itself and can
 *     say which one it was.
 *   - The parent ends the worker `FIELD_PATTERN_WALL_MS` after starting it,
 *     whatever it is doing (`terminate()` interrupts a running match too).
 *   - At most `FIELD_PATTERN_CONCURRENCY` workers run at once; a later
 *     submission waits up to `FIELD_PATTERN_QUEUE_MS` for a slot.
 *
 * A thread and not the PDF worker's child process: that pool's two slots are
 * held for up to a minute by seals, and a signer's format check should not
 * queue behind them or take a slot from them. The worker is given no
 * environment and nothing but the patterns and values.
 */

import { Worker } from 'node:worker_threads';

/** Longest one pattern may run against one value. */
export const FIELD_PATTERN_TIMEOUT_MS = 50;
/** Longest all the patterns of one submission may run, added together. */
export const FIELD_PATTERN_BUDGET_MS = 500;
/** Wall-clock limit on the worker from its start, start-up included. */
export const FIELD_PATTERN_WALL_MS = 2000;
/** Workers running at once, process-wide. */
export const FIELD_PATTERN_CONCURRENCY = 2;
/** Longest wait for a free worker slot. */
export const FIELD_PATTERN_QUEUE_MS = 5000;

/** V8 old-space cap for the worker; it holds one submission's values. */
const WORKER_HEAP_MB = 128;

export interface FieldPatternJob {
  pattern: string;
  value: string;
}

/**
 * The outcome for a submission's patterns, checked in order:
 *   ok           every value matched (a pattern that does not compile is
 *                skipped: it can never match, and that is the sender's slip)
 *   mismatch     `jobs[index]`'s value does not match; nothing after it ran
 *   timeout      `jobs[index]`'s pattern ran its full per-pattern limit on
 *                its value without an answer
 *   budget       the submission's total ran out before every pattern was
 *                checked; no one pattern is to blame
 *   busy         no worker slot within the queue wait
 *   unavailable  the worker could not start, or died without an answer
 */
export type FieldPatternOutcome =
  | { status: 'ok' }
  | { status: 'mismatch'; index: number }
  | { status: 'timeout'; index: number }
  | { status: 'budget' }
  | { status: 'busy' }
  | { status: 'unavailable' };

export interface EvaluateFieldPatternsOptions {
  timeoutMs?: number;
  budgetMs?: number;
  wallMs?: number;
  queueMs?: number;
}

// Plain CommonJS, run with `eval: true`, so no build step has to ship a
// worker file. One vm context serves every pattern: only its two globals
// change, and `pattern.test(value)` runs no code of the sender's.
const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { Script, createContext } = require('node:vm');
const { performance } = require('node:perf_hooks');

const { jobs, timeoutMs, budgetMs } = workerData;
const sandbox = createContext({ pattern: null, value: '' });
const evaluate = new Script('pattern.test(value)');
const deadline = performance.now() + budgetMs;

function run() {
  for (let index = 0; index < jobs.length; index++) {
    const remaining = deadline - performance.now();
    if (remaining < 1) return { status: 'budget' };
    let compiled;
    try {
      compiled = new RegExp(jobs[index].pattern);
    } catch {
      continue;
    }
    const limit = Math.max(1, Math.floor(Math.min(timeoutMs, remaining)));
    sandbox.pattern = compiled;
    sandbox.value = jobs[index].value;
    try {
      if (!evaluate.runInContext(sandbox, { timeout: limit })) return { status: 'mismatch', index };
    } catch (err) {
      if (!err || err.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw err;
      return limit >= timeoutMs ? { status: 'timeout', index } : { status: 'budget' };
    }
  }
  return { status: 'ok' };
}

parentPort.postMessage(run());
`;

// ─── Slots ──────────────────────────────────────────────────────────────

interface SlotPool {
  active: number;
  waiting: Array<() => void>;
}

// Shared through globalThis, as the PDF worker's slots are: Next can hold
// several instances of this module, and the limit is process-wide.
const SLOTS = Symbol.for('docuridge.fieldPattern.slots');
const slots: SlotPool = ((globalThis as Record<symbol, unknown>)[SLOTS] ??= {
  active: 0,
  waiting: [],
}) as SlotPool;

function admitWaiting(): void {
  while (slots.waiting.length > 0 && slots.active < FIELD_PATTERN_CONCURRENCY) slots.waiting.shift()!();
}

/** Resolves with a one-shot release once a slot is free, or null after `queueMs`. */
function acquireSlot(queueMs: number): Promise<(() => void) | null> {
  return new Promise((resolve) => {
    const grant = () => {
      clearTimeout(timer);
      slots.active++;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        slots.active--;
        admitWaiting();
      });
    };
    const timer = setTimeout(() => {
      const at = slots.waiting.indexOf(grant);
      if (at >= 0) slots.waiting.splice(at, 1);
      resolve(null);
    }, queueMs);
    slots.waiting.push(grant);
    admitWaiting();
  });
}

// ─── Worker ─────────────────────────────────────────────────────────────

function parseOutcome(message: unknown, jobCount: number): FieldPatternOutcome {
  const m = message as { status?: unknown; index?: unknown } | null;
  if (m && (m.status === 'ok' || m.status === 'budget')) return { status: m.status };
  if (
    m && (m.status === 'mismatch' || m.status === 'timeout') &&
    typeof m.index === 'number' && Number.isInteger(m.index) && m.index >= 0 && m.index < jobCount
  ) {
    return { status: m.status, index: m.index };
  }
  return { status: 'unavailable' };
}

async function runInWorker(
  jobs: ReadonlyArray<FieldPatternJob>,
  limits: { timeoutMs: number; budgetMs: number; wallMs: number },
): Promise<FieldPatternOutcome> {
  let worker: Worker;
  try {
    worker = new Worker(WORKER_SOURCE, {
      eval: true,
      env: {},
      workerData: {
        jobs: jobs.map((j) => ({ pattern: j.pattern, value: j.value })),
        timeoutMs: limits.timeoutMs,
        budgetMs: limits.budgetMs,
      },
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
    });
  } catch {
    return { status: 'unavailable' };
  }
  try {
    return await new Promise<FieldPatternOutcome>((resolve) => {
      // The worker stops itself at the budget; this is for one that cannot
      // (slow to start on a loaded host, or stuck outside a match).
      const timer = setTimeout(() => resolve({ status: 'budget' }), limits.wallMs);
      const settle = (outcome: FieldPatternOutcome) => {
        clearTimeout(timer);
        resolve(outcome);
      };
      worker.once('message', (message) => settle(parseOutcome(message, jobs.length)));
      worker.once('error', () => settle({ status: 'unavailable' }));
      worker.once('exit', () => settle({ status: 'unavailable' }));
    });
  } finally {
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
  if (jobs.length === 0) return { status: 'ok' };
  const release = await acquireSlot(opts.queueMs ?? FIELD_PATTERN_QUEUE_MS);
  if (!release) return { status: 'busy' };
  try {
    return await runInWorker(jobs, {
      timeoutMs: opts.timeoutMs ?? FIELD_PATTERN_TIMEOUT_MS,
      budgetMs: opts.budgetMs ?? FIELD_PATTERN_BUDGET_MS,
      wallMs: opts.wallMs ?? FIELD_PATTERN_WALL_MS,
    });
  } finally {
    release();
  }
}
