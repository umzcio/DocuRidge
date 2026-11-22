/**
 * Runs sender-written field patterns against a recipient's submitted values,
 * off the request thread and inside one time budget for the whole submission.
 *
 * A pattern is whatever a sender stored, so nothing here trusts the patterns
 * or their number. Whether a pattern is slow is measured (below), once per
 * pattern, and a slow one is not run on a value long enough to make it so.
 * What still runs out of time does so on a value the signer sent; so what
 * follows falls on whoever sent the value, and on the sender only when
 * several of them agree:
 *
 *   - Timing a pattern. In a worker like the one that matches, the pattern
 *     is run against values of the longest length that is matched, built
 *     from the pattern itself (pattern-probe.ts; worked out in that worker
 *     too, as that runs expressions made from the pattern's parts, and a
 *     request's worth of it was most of a second), and is slow when one of
 *     them takes more than `FIELD_PATTERN_SLOW_MS`. The answer is kept by
 *     pattern text. A sender may not save a pattern whose worst value takes
 *     more than `FIELD_PATTERN_SAVE_MS` (`checkFieldPatternSpeeds`); the gap
 *     between the two keeps a pattern that was saved from being counted slow
 *     later by a noisier measurement.
 *   - The timing says a pattern CAN be slow on some value. At signing the
 *     question is whether it is slow on THIS value, and for nearly every
 *     value a signer really types it is not: `^(\d+\s*)+$` never finishes on
 *     a long run of digits ending in `!`, and matches `12 34 56` in
 *     microseconds. So a stored pattern known to be slow is still run on the
 *     value, under `FIELD_PATTERN_SLOW_RULE_MS` in place of the general
 *     per-pattern limit. A value answered inside it gets its real answer; one
 *     that is not fails the field's format check, and what that costs falls
 *     on the recipient who sent it, never on the sender's standing. No value
 *     is passed unchecked.
 *   - Timing for a sender (a save, a send) has workers of its own
 *     (`PROBE_CONCURRENCY`), so a signer never waits behind a sender's
 *     pattern being timed. They go to the waiting sender that has lately
 *     held them least, one per sender while another waits (fair-gate.ts),
 *     not first come, first served. A pattern first met at signing is timed
 *     in the signing submission's own worker slot.
 *   - Timings are kept per pattern text, for every sender that used them,
 *     and when there are too many the senders that keep the most give up
 *     theirs first: one organisation timing pattern after pattern cannot
 *     push out what another's stored patterns rely on.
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
 *     the recipient, and the client address it came from for that envelope
 *     only: they are refused without a worker for
 *     `FIELD_PATTERN_COOLDOWN_MS`, doubling with each repeat up to
 *     `FIELD_PATTERN_COOLDOWN_MAX_MS`. An address is never cooled down
 *     across envelopes or senders: many people share one (an office, a VPN,
 *     a campus network), and one of them must not be able to stop the rest
 *     from signing anything else. Others at that address signing the same
 *     envelope do wait with them.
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
import { fairGate, newFairGateState, type FairGateState } from '../fair-gate';
import { MAX_PATTERNED_VALUE_LENGTH, slowStoredPatternWarning, type SlowPatternContext } from './pattern';
import { PROBE_TAILS, PROBE_UNITS_SOURCE } from './pattern-probe';

/** Longest one pattern may run against one value (CPU time where reported). */
export const FIELD_PATTERN_TIMEOUT_MS = 50;
/** Longest all the patterns of one submission may run, added together (CPU time where reported). */
export const FIELD_PATTERN_BUDGET_MS = 500;
/**
 * Longest a pattern known to be slow may run against one value (CPU time
 * where reported). A value a signer types is answered in well under a
 * millisecond even by a pattern that is catastrophic on other values (0.03
 * ms for the four measured), so this only has to be far above that and far
 * below the general limit. The request thread enforces it by looking every
 * few milliseconds at a CPU clock that moves in 4 ms ticks, so a value is in
 * fact ended between 10 and about 20 ms.
 */
export const FIELD_PATTERN_SLOW_RULE_MS = 10;
/**
 * Time one value may take, with the pattern compiled, before a stored pattern
 * counts as slow. Measured on 256 characters: of 108 everyday
 * patterns 103 take under 0.3 ms; patterns with three repeats sharing the
 * same text take 3 to 5 ms; and the next slowest found (four such repeats, or
 * three with optional separators between) 60 ms and up, so the limits sit in
 * a wide gap. Signing runs a pattern once, interpreted, at up to five times
 * these times: about 20 ms for the three-repeat patterns.
 */
export const FIELD_PATTERN_SLOW_MS = 24;
/** Time one value may take at the full length for a sender to save the pattern. */
export const FIELD_PATTERN_SAVE_MS = 12;
/** What a reading of the thread CPU clock may be over by: one scheduler tick. */
const CPU_CLOCK_TICK_MS = 4;
/** Wall-clock limit on timing one pattern at one length; past it with the CPU limit unspent, the host was busy. */
const PROBE_LEVEL_WALL_MS = 400;
/** Wall-clock limit on one timing run for a sender, however many patterns it was given. */
export const PROBE_WALL_MS = 4000;
/** Timing runs for senders at once, process-wide. Apart from the workers that check signers' values. */
export const PROBE_CONCURRENCY = 2;
/** Timing runs at once for one sender, while another sender waits for one. */
export const PROBE_SENDER_CONCURRENCY = 1;
/** Timing runs one sender may have waiting for the lane; one more is told the patterns could not be checked just now. */
export const PROBE_MAX_WAITING_PER_SENDER = 32;
/** Timing runs waiting in all, a backstop on the list's length. */
const PROBE_MAX_WAITING = 4096;
/**
 * How fast a sender's use of the timing lane is forgotten: it halves in this
 * long. Long next to a run (4 s at most), so a sender that keeps the lane
 * busy stays behind one that used it for a moment, however many senders
 * take turns at keeping it busy.
 */
const PROBE_USE_HALF_LIFE_MS = 60_000;
/**
 * Timings kept, counted once for each sender that has used them (a pattern
 * two organisations use counts twice). When there are more, each sender
 * keeps those it used most recently, as many as it has up to an even share:
 * the senders with the most give theirs up first (`trimSpeeds`).
 */
export const SPEEDS_KEPT = 10_000;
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
 *                its value without an answer; `knownSlow` when the pattern
 *                had been timed as slow and so ran under the shorter limit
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
  | { status: 'timeout'; index: number; knownSlow: boolean }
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
   * Where the submission came from (the client address): what a sender's
   * slowness is counted over, and, together with `envelope`, cooled down
   * with the recipient.
   */
  client?: string;
  /** The envelope submitted to. An address is cooled down for this envelope only. */
  envelope?: string;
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
  if (current >= 0 && now - currentStarted >= jobs[current].limitMs) outcome = { status: 'timeout', index: current };
  else if (current >= 0 && now - started >= budgetMs) outcome = { status: 'budget' };
  else outcome = { status: 'starved' };
}
parentPort.postMessage(outcome);
`;

// Times patterns (see the header). For each: the units of its probe values
// are worked out here (pattern-probe.ts), never on the request thread, and
// the values built from them. One vm call per pattern and length, for its
// watchdog: a pattern that is slow enough never returns from one value, and
// the watchdog is what ends it. Stopped by the watchdog with the CPU limit
// unspent, the host was busy and the pattern is left untimed. Working out
// the units is under the run's wall-clock limit, which the parent enforces
// by ending the worker: a pattern not reached by then is left untimed. Each
// result is posted as it is known, so a run the parent ends early keeps what
// it found.
const PROBE_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { Script, createContext } = require('node:vm');
${PROBE_UNITS_SOURCE}

const { patterns, length, tails, slowMs, levelWallMs, tickMs } = workerData;
const clock = typeof process.threadCpuUsage === 'function'
  ? () => { const used = process.threadCpuUsage(); return (used.user + used.system) / 1000; }
  : () => performance.now();

let compiled = null;
let values = [];
let worst = 0;

// One value's time. The thread's CPU clock moves in scheduler ticks (4 ms
// here), too coarse alone; the wall clock is exact but also counts time the
// host gave to others. Each is an upper bound on the match's own time (the
// CPU reading once a tick is allowed for), so the lower of the two is used.
function runLevel() {
  for (const value of values) {
    const before = clock();
    const beforeWall = performance.now();
    compiled.test(value);
    const took = Math.min(performance.now() - beforeWall, clock() - before + tickMs);
    if (took > worst) worst = took;
    if (worst > slowMs) return;
  }
}
const level = new Script('runLevel()');
const box = createContext({ runLevel });

// The same units (a digit, a letter, a space) recur across patterns.
const made = new Map();
function valuesAt(units, length) {
  const out = [];
  for (const unit of units) {
    const key = length + ':' + unit;
    let forUnit = made.get(key);
    if (!forUnit) {
      const body = unit.repeat(Math.ceil(length / unit.length));
      forUnit = tails.map((tail) => body.slice(0, Math.max(0, length - tail.length)) + tail);
      if (made.size < 4000) made.set(key, forUnit);
    }
    for (const value of forUnit) out.push(value);
  }
  return out;
}

for (let index = 0; index < patterns.length; index++) {
  try {
    compiled = new RegExp(patterns[index]);
  } catch {
    // Never matched (the matcher skips it), so never slow.
    parentPort.postMessage({ index, slow: false, worstMs: 0 });
    continue;
  }
  // V8 interprets a pattern the first time it runs and compiles it on the
  // second, several times faster. Timed values would otherwise differ by
  // where in the list they fell, so every one is timed compiled: two runs on
  // one character of each string width first. (Signing runs a pattern once,
  // interpreted; the limits are set with that in mind.)
  compiled.test('a');
  compiled.test('a');
  compiled.test('\u4e2d');
  compiled.test('\u4e2d');
  values = valuesAt(probeUnitsFor(patterns[index]), length);
  worst = 0;
  const started = clock();
  try {
    level.runInContext(box, { timeout: levelWallMs });
  } catch (err) {
    if (!err || err.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw err;
    // With the limit's worth of CPU unspent, the host was busy: untimed.
    if (clock() - started < slowMs) continue;
    worst = Infinity;
  }
  parentPort.postMessage({ index, slow: worst > slowMs, worstMs: worst });
}
parentPort.postMessage({ done: true });
`;

// ─── Slots ──────────────────────────────────────────────────────────────

/** How a pattern timed: whether some value makes it slow, and its worst value's time (Infinity if it never returned). */
export interface FieldPatternSpeed {
  slow: boolean;
  worstMs: number;
}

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
const SLOTS = Symbol.for('docuridge.fieldPattern.slots.v4');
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

// ─── Timings kept ───────────────────────────────────────────────────────

/**
 * How patterns timed, by pattern text, and which senders each is kept for.
 * One map of timings for everyone, so a pattern is timed once whoever uses
 * it; but what is kept is counted per sender, and a sender's flood of new
 * patterns only ever pushes out its own (and those of senders with more):
 * the timings another organisation's stored patterns rely on stay, and its
 * saves and sends are answered from them without a turn in the lane.
 */
interface SpeedCache {
  /** Pattern text → how it timed, and how many senders it is kept for. */
  speeds: Map<string, { speed: FieldPatternSpeed; senders: number }>;
  /** Sender → the patterns kept for it, the one it used least recently first. */
  bySender: Map<string, Set<string>>;
  /** Patterns kept, added up over the senders. */
  kept: number;
}
const SPEEDS = Symbol.for('docuridge.fieldPattern.speeds');
const cache: SpeedCache = ((globalThis as Record<symbol, unknown>)[SPEEDS] ??= {
  speeds: new Map(),
  bySender: new Map(),
  kept: 0,
}) as SpeedCache;

/** Who a timing is kept for when the caller names no sender. */
const NO_SENDER = '';

function hasSpeed(pattern: string): boolean {
  return cache.speeds.has(pattern);
}

/** Keep `pattern` for `sender`, as the one it used most recently. */
function keepFor(sender: string | undefined, pattern: string): void {
  const key = sender ?? NO_SENDER;
  let mine = cache.bySender.get(key);
  if (!mine) cache.bySender.set(key, (mine = new Set()));
  if (mine.delete(pattern)) {
    mine.add(pattern);
    return;
  }
  mine.add(pattern);
  cache.speeds.get(pattern)!.senders++;
  cache.kept++;
}

/** How `pattern` timed, if it is known; it is then kept for `sender`. */
function speedFor(pattern: string, sender: string | undefined): FieldPatternSpeed | undefined {
  const entry = cache.speeds.get(pattern);
  if (!entry) return undefined;
  keepFor(sender, pattern);
  return entry.speed;
}

/** Each of `patterns` once, with how it timed if that is known (kept for `sender` then). */
function knownSpeeds(patterns: Iterable<string>, sender: string | undefined): Map<string, FieldPatternSpeed | undefined> {
  const out = new Map<string, FieldPatternSpeed | undefined>();
  for (const pattern of patterns) if (!out.has(pattern)) out.set(pattern, speedFor(pattern, sender));
  return out;
}

function rememberSpeed(pattern: string, speed: FieldPatternSpeed, sender: string | undefined): void {
  const entry = cache.speeds.get(pattern);
  if (entry) entry.speed = speed;
  else cache.speeds.set(pattern, { speed, senders: 0 });
  keepFor(sender, pattern);
}

/**
 * When over `SPEEDS_KEPT`, back to nine tenths of it (so the work is not
 * done again for every pattern added): every sender keeps as many of its
 * patterns as it has, up to one level, the highest that fits, and gives up
 * those it used least recently past it. So a sender that keeps less than an
 * even share loses nothing, however many patterns others time. Called once a
 * caller has read what it asked for.
 */
function trimSpeeds(): void {
  if (cache.kept <= SPEEDS_KEPT) return;
  const sizes = [...cache.bySender.values()].map((mine) => mine.size).sort((a, b) => a - b);
  let room = Math.floor(SPEEDS_KEPT * 0.9);
  let level = Infinity;
  for (let i = 0; i < sizes.length; i++) {
    const share = Math.floor(room / (sizes.length - i));
    if (sizes[i]! > share) {
      level = share;
      break;
    }
    room -= sizes[i]!;
  }
  for (const [key, mine] of cache.bySender) {
    for (const pattern of mine) {
      if (mine.size <= level) break;
      mine.delete(pattern);
      cache.kept--;
      const entry = cache.speeds.get(pattern)!;
      if (--entry.senders === 0) cache.speeds.delete(pattern);
    }
    if (mine.size === 0) cache.bySender.delete(key);
  }
}

const recipientKey = (recipient: string | undefined) => (recipient === undefined ? undefined : `r:${recipient}`);
// An address on its own is never a key: it is cooled down per envelope.
const clientKey = (client: string | undefined, envelope: string | undefined) =>
  client === undefined || envelope === undefined ? undefined : `c:${envelope.length}:${envelope}:${client}`;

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

/** Forget every cool-down, slow-sender record, use of the slots and the lane, and pattern timing. Tests only. */
export function _resetFieldPatternLimits(): void {
  cache.speeds.clear();
  cache.bySender.clear();
  cache.kept = 0;
  probeLane.forgetUse();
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
    return m.status === 'timeout'
      ? { status: 'timeout', index: m.index, knownSlow: false }
      : { status: 'mismatch', index: m.index };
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
  jobs: ReadonlyArray<FieldPatternJob & { limitMs: number }>,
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
        jobs: jobs.map((j) => ({ pattern: j.pattern, value: j.value, limitMs: j.limitMs })),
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
          } else if (now - seenAt >= jobs[index]!.limitMs) {
            settle({ status: 'timeout', index, knownSlow: false });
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
 * Time the patterns among `patterns` that have no timing yet, in one worker,
 * keep what it finds for `sender`, and resolve with it: the caller answers
 * from that, so another request trimming what is kept meanwhile never takes
 * away this run's answer. The caller holds a slot. A pattern the run could
 * not time (the host was busy, or the run's wall-clock limit came first) is
 * left without one, for the next call.
 */
async function timePatterns(
  patterns: Iterable<string>,
  wallMs: number,
  sender: string | undefined,
): Promise<Map<string, FieldPatternSpeed>> {
  const timed = new Map<string, FieldPatternSpeed>();
  // The patterns go to the worker as they are: working out what to time
  // them on runs regular expressions built from them (pattern-probe.ts), and
  // a request's worth of that is most of a second, so it is the worker's.
  const work = [...new Set(patterns)].filter((pattern) => !hasSpeed(pattern));
  if (work.length === 0) return timed;
  let worker: Worker;
  try {
    worker = new Worker(PROBE_WORKER_SOURCE, {
      eval: true,
      env: {},
      workerData: {
        patterns: work,
        length: MAX_PATTERNED_VALUE_LENGTH,
        tails: PROBE_TAILS,
        slowMs: FIELD_PATTERN_SLOW_MS,
        levelWallMs: PROBE_LEVEL_WALL_MS,
        tickMs: CPU_CLOCK_TICK_MS,
      },
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
    });
  } catch {
    return timed;
  }
  try {
    await new Promise<void>((resolve) => {
      const wall = setTimeout(resolve, wallMs);
      const end = () => {
        clearTimeout(wall);
        resolve();
      };
      worker.on('message', (message: unknown) => {
        const m = message as { done?: unknown; index?: unknown; slow?: unknown; worstMs?: unknown } | null;
        if (!m || m.done === true) return end();
        const at = typeof m.index === 'number' ? work[m.index] : undefined;
        if (!at || typeof m.slow !== 'boolean' || typeof m.worstMs !== 'number') return;
        const speed = { slow: m.slow, worstMs: m.worstMs };
        timed.set(at, speed);
        rememberSpeed(at, speed, sender);
      });
      worker.once('error', end);
      worker.once('exit', end);
    });
  } finally {
    await worker.terminate().catch(() => undefined);
  }
  return timed;
}

// Timing runs for senders: a lane of their own, so that no number of senders
// saving patterns that take long to time can hold the workers signers' values
// are checked in. Its two slots are shared between organisations as the PDF
// worker's are (fair-gate.ts): a free slot goes to the waiting sender that
// has lately held the lane for the least time (slot time, halving every
// minute), never to whoever queued first or most, and a sender holds one
// slot while another sender waits. However many organisations keep the lane
// full with runs that last their whole wall-clock limit, one that has used
// little of it waits for one run to end (4 s at most), inside the 5 s a save
// waits.
class ProbeLaneBusy extends Error {}
const PROBE_LANE = Symbol.for('docuridge.fieldPattern.probeLane.v2');
const probeLane = fairGate<'timing'>(
  ((globalThis as Record<symbol, unknown>)[PROBE_LANE] ??= newFairGateState()) as FairGateState,
  {
    capacity: () => PROBE_CONCURRENCY,
    reserved: () => ({}),
    sharePerCaller: () => PROBE_SENDER_CONCURRENCY,
    maxWaitingPerShare: PROBE_MAX_WAITING_PER_SENDER,
    maxWaiting: PROBE_MAX_WAITING,
    useHalfLifeMs: PROBE_USE_HALF_LIFE_MS,
    useRemembered: 10_000,
    busy: () => new ProbeLaneBusy(),
  },
);

/** Resolves with a one-shot release once the lane has room for `sender`, or null after `queueMs` (or at once when its share of the wait list is full). */
async function acquireProbeSlot(sender: string | undefined, queueMs: number): Promise<(() => void) | null> {
  try {
    const held = await probeLane.acquire({ key: sender ?? NO_SENDER, cls: 'timing', units: 1, queueMs });
    return () => held.release();
  } catch (err) {
    if (err instanceof ProbeLaneBusy) return null;
    throw err;
  }
}

/**
 * How each of `patterns` timed, timing first those not yet timed, for a
 * sender (a save, a send): in the senders' lane, never in a worker slot a
 * signer's check could want. A pattern is missing from the answer when it
 * could not be timed now (no room in the lane within the queue wait, or the
 * host was too busy).
 */
export async function timeFieldPatterns(
  patterns: Iterable<string>,
  opts: { sender?: string; queueMs?: number; wallMs?: number } = {},
): Promise<Map<string, FieldPatternSpeed>> {
  // Patterns timed already, for this sender or any other, need no turn in
  // the lane. Read before any wait, so that what others trim meanwhile is
  // not missed from the answer.
  const out = knownSpeeds(patterns, opts.sender);
  const missing = [...out].filter(([, speed]) => !speed).map(([pattern]) => pattern);
  if (missing.length > 0) {
    const release = await acquireProbeSlot(opts.sender, opts.queueMs ?? FIELD_PATTERN_QUEUE_MS);
    if (release) {
      try {
        const timed = await timePatterns(missing, opts.wallMs ?? PROBE_WALL_MS, opts.sender);
        // Timed here, or by another request meanwhile.
        for (const pattern of missing) out.set(pattern, timed.get(pattern) ?? speedFor(pattern, opts.sender));
      } finally {
        release();
      }
    }
  }
  trimSpeeds();
  const answered = new Map<string, FieldPatternSpeed>();
  for (const [pattern, speed] of out) if (speed) answered.set(pattern, speed);
  return answered;
}

/**
 * For patterns a sender is saving: those measured as too slow to save, and
 * those that could not be measured now. Both must be empty for the save.
 */
export async function checkFieldPatternSpeeds(
  patterns: Iterable<string>,
  opts: { sender?: string; queueMs?: number; wallMs?: number } = {},
): Promise<{ slow: string[]; untimed: string[] }> {
  const wanted = [...new Set(patterns)];
  const speeds = await timeFieldPatterns(wanted, opts);
  const slow: string[] = [];
  const untimed: string[] = [];
  for (const pattern of wanted) {
    const speed = speeds.get(pattern);
    if (!speed) untimed.push(pattern);
    else if (speed.slow || speed.worstMs > FIELD_PATTERN_SAVE_MS) slow.push(pattern);
  }
  return { slow, untimed };
}

/**
 * For patterns already stored on fields (a template's, a clone's), when
 * they are sent or shown to the sender: one sentence for each field whose
 * pattern is timed as slow, naming the field by `where`. Nothing is refused:
 * signing still runs such a pattern on each value, under the short limit.
 * Never throws; a pattern that cannot be timed now yields no warning.
 */
export async function slowStoredPatternWarnings(
  fields: ReadonlyArray<{ where: string; pattern: string }>,
  opts: { sender?: string; queueMs?: number; wallMs?: number; context?: SlowPatternContext } = {},
): Promise<string[]> {
  if (fields.length === 0) return [];
  let speeds: Map<string, FieldPatternSpeed>;
  try {
    speeds = await timeFieldPatterns(fields.map((f) => f.pattern), opts);
  } catch {
    return [];
  }
  return fields
    .filter((f) => speeds.get(f.pattern)?.slow)
    .map((f) => slowStoredPatternWarning(f.where, f.pattern, opts.context));
}

/**
 * Check each job's value against its pattern, in order, stopping at the first
 * that does not pass. Never throws and never runs a pattern on the calling
 * thread; resolves within `queueMs + 2 * wallMs` and a moment, whatever the patterns are.
 */
export async function evaluateFieldPatterns(
  jobs: ReadonlyArray<FieldPatternJob>,
  opts: EvaluateFieldPatternsOptions = {},
): Promise<FieldPatternOutcome> {
  if (jobs.length === 0) return { status: 'ok', spentMs: 0 };
  const cooled = [recipientKey(opts.recipient), clientKey(opts.client, opts.envelope)];
  if (cooled.some(isCooling)) return { status: 'cooldown' };
  const release = await acquireSlot(opts.sender, opts.queueMs ?? FIELD_PATTERN_QUEUE_MS);
  if (!release) return { status: 'busy' };
  try {
    // Again: another submission of theirs may have run out of time while
    // this one waited.
    if (cooled.some(isCooling)) return { status: 'cooldown' };
    // A pattern met for the first time is timed before it is matched, in
    // this submission's own slot and inside the wall-clock limit a check
    // has. One that could not be timed now is the server's condition, like
    // a worker the host starved.
    const timeoutMs = opts.timeoutMs ?? FIELD_PATTERN_TIMEOUT_MS;
    const wallMs = opts.wallMs ?? FIELD_PATTERN_WALL_MS;
    const known = knownSpeeds(jobs.map((job) => job.pattern), opts.sender);
    const missing = [...known].filter(([, speed]) => !speed).map(([pattern]) => pattern);
    if (missing.length > 0) {
      const timed = await timePatterns(missing, wallMs, opts.sender);
      for (const pattern of missing) known.set(pattern, timed.get(pattern) ?? speedFor(pattern, opts.sender));
    }
    trimSpeeds();
    const speeds = jobs.map((job) => known.get(job.pattern));
    const limited: Array<FieldPatternJob & { limitMs: number; knownSlow: boolean }> = [];
    for (const [i, job] of jobs.entries()) {
      const speed = speeds[i];
      if (!speed) return { status: 'starved' };
      limited.push({
        pattern: job.pattern,
        value: job.value,
        knownSlow: speed.slow,
        limitMs: speed.slow ? Math.min(timeoutMs, FIELD_PATTERN_SLOW_RULE_MS) : timeoutMs,
      });
    }
    const answer = await runInWorker(limited, { timeoutMs, budgetMs: opts.budgetMs ?? FIELD_PATTERN_BUDGET_MS, wallMs });
    const outcome: FieldPatternOutcome =
      answer.status === 'timeout' ? { ...answer, knownSlow: limited[answer.index]!.knownSlow } : answer;
    // Out of the patterns' own time, on this value: the cost falls on who
    // sent the value. It says something about the sender's patterns only
    // once several different clients have met it.
    if (outcome.status === 'timeout' || outcome.status === 'budget') {
      for (const key of cooled) coolDown(key);
      // A pattern already known to be slow running out of its short limit
      // says nothing new about the sender; only the value was the signer's.
      if (!(outcome.status === 'timeout' && outcome.knownSlow)) {
        noteRanOutOfTime(opts.sender, opts.client ?? opts.recipient);
      }
    }
    return outcome;
  } finally {
    release();
  }
}
