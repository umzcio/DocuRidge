/**
 * Runs PDF jobs in a disposable child process: one fresh `fork` per job, with
 * a V8 heap cap, a wall-clock limit, an allowlisted environment (no secrets)
 * and bytes in, bytes out. At most `PDF_WORKER_CONCURRENCY` children run at
 * once; later jobs wait up to `PDF_WORKER_QUEUE_MS` for a slot.
 *
 * Whose job gets a slot (fair-gate.ts). Jobs are of two kinds: `seal` (the
 * seal of a completed envelope, and the checks it runs on its documents
 * first: `forSeal`) and `prepare` (everything else: uploads, previews,
 * copies made or checked for a send or a reader). Each job names the
 * organisation it is for (`caller`). Accounts are free to open and a job
 * may hold its slot for its whole time limit, so with one line for all of
 * them a few accounts that kept previewing slow files held every slot,
 * and other organisations' uploads were refused and their envelopes left
 * unsealed. Now, with two slots or more:
 *   - each kind is sure of one slot: once a job of a kind is waiting, no
 *     job of the other kind is given the last slot that kind does not
 *     hold. Slots beyond those two go to either kind;
 *   - when another organisation is waiting for a slot, one organisation is
 *     given no more than all but one of the slots its kind of job is sure
 *     of or shares (one, when that is all there is);
 *   - a slot that comes free goes to the waiting job whose organisation
 *     has used the least slot time lately (job time, halving every
 *     PDF_WORKER_USE_HALF_LIFE_MS and remembered after its jobs end),
 *     then to the job that has waited longest. An organisation that keeps
 *     its jobs coming does not stand ahead of one that has had nothing.
 * None of that keeps a slot idle that nobody else is waiting for. While no
 * job of the other kind waits, a kind uses that kind's slot too, and while
 * no other organisation waits, an organisation runs past its share: one
 * organisation alone runs PDF_WORKER_CONCURRENCY uploads at once, or as
 * many seals, as it did before any of this.
 *
 * What a job waits for, then. Nothing is taken back from a job that has a
 * slot, so a seal that arrives while uploads hold every slot, its own lent
 * to them, waits for the first of them to end, and has that slot whatever
 * the line: at most one upload job's time limit (PDF_JOB_TIMEOUT_UPLOAD_MS).
 * An upload that arrives while seals hold every slot waits for the first
 * seal to end: at most PDF_JOB_TIMEOUT_SEAL_MS, which by default is longer
 * than the wait before a job is refused, so it can be refused once where
 * two maximal seals began together. And another organisation's job waits
 * for one running job to end, never for the jobs in line before it.
 * With one slot there is nothing to keep apart, and only the order holds.
 * What this does not do: tell one person from many (organisations nobody
 * has seen are served in the order they asked), or take a slot back from
 * a job that has it.
 *
 * Every setting is read from `process.env` per call, so tests can switch
 * `PDF_WORKER_MODE` (`process` | `inline`) between cases. Inline mode runs
 * the handler in this process (unit tests only); it shares the error
 * round trip, so callers see the same error classes in both modes.
 *
 * Lanes. A job given a `lane` does not use those slots at all. It has the
 * lane's own few, so work a person is waiting on a page for (checking the
 * images of a signing submission) neither queues behind seals, which hold
 * the main slots for up to a minute each, nor takes a slot from them:
 *   images        image sets declaring little (an ordinary signature):
 *                 short jobs. One child is kept started and waiting, so a
 *                 job costs its own work and not a process start (about
 *                 120 ms); it is replaced as soon as it is used, still one
 *                 job per child, and ended after a few idle minutes.
 *   images-large  image sets declaring more, which take up to seconds, kept
 *                 apart so they cannot hold up the short ones.
 * In a lane each `caller` runs one job at a time and may have a few waiting.
 * A free slot goes to the waiting job, of a caller with none running, whose
 * caller has used the least of the lane's time lately (job time, halving
 * every PDF_WORKER_LANE_USE_HALF_LIFE_MS and remembered after the job ends),
 * then to the job that has waited longest: a caller that keeps asking does
 * not stand ahead of one that has had nothing. The jobs waiting in a lane
 * are bounded in all; when a job arrives at a full lane, room is made for
 * it only at the expense of a caller that is better off than it would be:
 * one with more jobs waiting than the newcomer would have, or one with as
 * many that also has a job running where the newcomer has none. That
 * caller's newest waiting job is put out (refused as busy). Otherwise the
 * newcomer is the one refused: it has lost nothing yet, whereas the job it
 * would displace is the only one some caller has (a signer who was served
 * a moment ago and is submitting again is such a caller, and fresh
 * arrivals used to put its job out, one after another). So a few callers
 * cannot fill a lane's wait against the rest, and no caller's only job is
 * given up for someone who arrived later.
 *
 * Failures of the worker itself reject with PdfWorkerError:
 *   timeout        the job ran past its limit; the child got SIGKILL
 *   out_of_memory  the child died of a V8 heap OOM (stderr / SIGABRT / 134)
 *   crashed        any other exit or disconnect before a result
 *   busy           no slot within PDF_WORKER_QUEUE_MS, or too many of the
 *                  caller's jobs waiting for one already
 *   unavailable    no worker entry (see entry.ts), or a child that could not
 *                  start: it failed to spawn or exited before sending `ready`.
 *                  That is the deployment's fault, not the PDF's.
 * An error the job itself threw rejects with that error, rebuilt.
 */

import { fork, type ChildProcess } from 'node:child_process';
import { fairGate, newFairGateState, type FairGateState } from '../fair-gate';
import { getLogger } from '../logger';
import { resolvePdfWorkerEntry, type PdfWorkerEntry } from './entry';
import { PdfWorkerError, reviveError, serializeErrorForChild, type PdfWorkerFailure } from './errors';
import { getPdfJobHandler } from './jobs';
import {
  OOM_SCORE_ADJ_PATH,
  parseChildMessage,
  pdfJobBundle,
  serializeError,
  type ParentMessage,
  type PdfJobHandler,
  type PdfJobInput,
  type PdfJobKind,
  type PdfJobOutput,
  type SerializedError,
} from './protocol';

export { resolvePdfWorkerEntry, type PdfWorkerEntry } from './entry';
export { PdfWorkerError, type PdfWorkerFailure } from './errors';
export { OOM_SCORE_ADJ_PATH, type PdfJobInput, type PdfJobKind, type PdfJobOutput } from './protocol';

export const DEFAULT_PDF_WORKER_HEAP_MB = 512;
export const DEFAULT_PDF_WORKER_CONCURRENCY = 2;
export const DEFAULT_PDF_WORKER_QUEUE_MS = 30_000;
export const DEFAULT_PDF_JOB_TIMEOUT_UPLOAD_MS = 30_000;
export const DEFAULT_PDF_JOB_TIMEOUT_SEAL_MS = 60_000;

/** Bytes of child stderr kept to classify an exit. */
const STDERR_TAIL_BYTES = 8192;

export interface RunPdfJobOptions {
  /** Wall-clock limit from spawn; default by kind (PDF_JOB_TIMEOUT_*_MS). */
  timeoutMs?: number;
  /** Longest wait for a free slot before rejecting `busy`; default PDF_WORKER_QUEUE_MS. */
  queueMs?: number;
  /** V8 old-space cap for the child; default PDF_WORKER_HEAP_MB. */
  heapMb?: number;
  /** Answers the child's `askParent(body)`. */
  onRequest?: (req: unknown) => Promise<unknown>;
  /** Run in this lane's own slots, not the main ones (see the lanes above). */
  lane?: PdfWorkerLane;
  /**
   * Who the job is for. With `lane`: one caller runs one job at a time in
   * it. Without: the organisation whose document or envelope it is, which
   * its share of the main slots and its turn go by; jobs that name nobody
   * are counted together as one caller.
   */
  caller?: string;
  /** A job a seal waits on (the check of one of its documents): it runs in the slots seals may use. */
  forSeal?: boolean;
}

export type PdfWorkerLane = 'images' | 'images-large';

interface LaneRules {
  /** Children running at once. */
  concurrency: number;
  /** Jobs one caller may have waiting behind its running one; one more is refused as busy. */
  waitingPerCaller: number;
  /** Jobs waiting in the lane in all. */
  maxWaiting: number;
  /** Keep one child started and waiting. */
  warm: boolean;
}

export const PDF_WORKER_LANES: Record<PdfWorkerLane, LaneRules> = {
  images: { concurrency: 2, waitingPerCaller: 2, maxWaiting: 16, warm: true },
  'images-large': { concurrency: 1, waitingPerCaller: 1, maxWaiting: 8, warm: false },
};

/** How fast a caller's use of a lane is forgotten: it halves in this long. */
export const PDF_WORKER_LANE_USE_HALF_LIFE_MS = 30_000;
/** Callers whose use of a lane is remembered (the most recently seen). */
const LANE_USE_REMEMBERED = 10_000;

/** How long a started child waits unused before it is ended. */
export const PDF_WORKER_STANDBY_IDLE_MS = 5 * 60_000;

function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function defaultTimeoutMs(kind: PdfJobKind): number {
  // A stored copy is checked with the time a seal has: it was within the
  // upload limit when an earlier version made it, and this version's checks
  // of the same file cost more.
  return kind === 'seal' || kind === 'checkCopy'
    ? positiveInt('PDF_JOB_TIMEOUT_SEAL_MS', DEFAULT_PDF_JOB_TIMEOUT_SEAL_MS)
    : positiveInt('PDF_JOB_TIMEOUT_UPLOAD_MS', DEFAULT_PDF_JOB_TIMEOUT_UPLOAD_MS);
}

const CHILD_ENV_NAMES = new Set([
  'NODE_ENV',
  'TZ',
  'MAX_IMAGE_DIMENSION',
  'MAX_IMAGE_PIXELS',
  'MAX_SIGNATURE_IMAGE_BYTES',
  'SEAL_MAX_IMAGE_PIXELS',
  'ENVELOPE_MAX_FIELDS',
  'ENVELOPE_MAX_FIELDS_PER_PAGE',
]);

/** Names that look like secrets; never forwarded, even with a PDF_ prefix. */
const SECRET_NAME = /KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL/i;

/**
 * The child's whole environment: NODE_ENV, TZ, every PDF_* variable whose
 * name does not look like a secret, and the image/field caps the PDF code
 * reads. Nothing else (no DATABASE_URL, keys dir, session secrets,
 * NODE_OPTIONS or PATH).
 */
export function pdfWorkerChildEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (CHILD_ENV_NAMES.has(name) || (name.startsWith('PDF_') && !SECRET_NAME.test(name))) env[name] = value;
  }
  return env;
}

/** Cheap readiness check: resolves both bundles' entries by existence tests; spawns nothing. */
export function isPdfWorkerAvailable(): boolean {
  return resolvePdfWorkerEntry('main') !== null && resolvePdfWorkerEntry('flatten') !== null;
}

// ─── Slots ──────────────────────────────────────────────────────────────

/** The kinds of job the main slots tell apart: a seal (and what it waits on), and everything else. */
export type PdfWorkerWork = 'seal' | 'prepare';

/** Jobs one organisation may have waiting for a main slot, of one kind; one more is refused as busy at once. */
export const PDF_WORKER_MAX_WAITING_PER_ORG = 32;
/** Jobs waiting for a main slot in all, a backstop on the list's length. */
export const PDF_WORKER_MAX_WAITING = 4096;
/** How fast an organisation's use of the main slots is forgotten: it halves in this long. */
export const PDF_WORKER_USE_HALF_LIFE_MS = 5 * 60_000;

/** The slots one kind of job can use: all of them but the one kept for the other kind. */
function slotsForOneKind(concurrency: number): number {
  return concurrency >= 2 ? concurrency - 1 : 1;
}

// Shared through globalThis: Next compiles server modules once per layer
// (route handlers, server actions), so a production build can hold several
// instances of this module. One pool keeps PDF_WORKER_CONCURRENCY a
// process-wide limit.
const SLOTS = Symbol.for('docuridge.pdfWorker.mainSlots');
const slots = fairGate<PdfWorkerWork>(
  ((globalThis as Record<symbol, unknown>)[SLOTS] ??= newFairGateState()) as FairGateState,
  {
    capacity: () => positiveInt('PDF_WORKER_CONCURRENCY', DEFAULT_PDF_WORKER_CONCURRENCY),
    reserved: (concurrency) => (concurrency >= 2 ? { seal: 1, prepare: 1 } : {}),
    sharePerCaller: (concurrency) => Math.max(1, slotsForOneKind(concurrency) - 1),
    // A job ends within its time limit, so a kind whose slot was lent waits
    // that long at most for it; kept unlent, the default two slots ran one
    // seal at a time on a process doing nothing else.
    lendReserves: true,
    maxWaitingPerShare: PDF_WORKER_MAX_WAITING_PER_ORG,
    maxWaiting: PDF_WORKER_MAX_WAITING,
    useHalfLifeMs: PDF_WORKER_USE_HALF_LIFE_MS,
    useRemembered: 10_000,
    busy: () => new PdfWorkerError('busy'),
  },
);

/** The configured slot wait (PDF_WORKER_QUEUE_MS). */
export function pdfWorkerQueueMs(): number {
  return positiveInt('PDF_WORKER_QUEUE_MS', DEFAULT_PDF_WORKER_QUEUE_MS);
}

/** The configured seal job limit (PDF_JOB_TIMEOUT_SEAL_MS). */
export function pdfSealJobTimeoutMs(): number {
  return defaultTimeoutMs('seal');
}

/**
 * A main slot for a job of kind `work` for `caller` (see the top of this
 * file): a one-shot release, or `busy` after `queueMs`, or at once when the
 * caller has PDF_WORKER_MAX_WAITING_PER_ORG jobs of the kind waiting.
 * Exported for tests: `runPdfJob` is the caller.
 */
export async function acquirePdfWorkerSlot(work: PdfWorkerWork, caller: string, queueMs: number): Promise<() => void> {
  const held = await slots.acquire({
    key: caller,
    // By kind: an organisation's seal is not kept waiting by its own upload.
    share: `${work}\n${caller}`,
    cls: work,
    units: 1,
    queueMs,
  });
  return () => held.release();
}

/** Main slots held and jobs waiting for one right now (tests and diagnostics). */
export function pdfWorkerSlotsState(): { active: number; waiting: number } {
  const { held, waiting } = slots.inFlight();
  return { active: held, waiting };
}

/** Forget every organisation's use of the main slots (tests). */
export function forgetPdfWorkerSlotUse(): void {
  slots.forgetUse();
}

// ─── Lanes ──────────────────────────────────────────────────────────────

interface Standby {
  child: ChildProcess;
  ready: boolean;
  dead: boolean;
  idle: ReturnType<typeof setTimeout>;
  /** End it for having waited unused too long (what the idle timer does). */
  retire(): void;
  detach(): void;
}

interface LaneWaiting {
  caller: string;
  grant: () => void;
  /** Put this job out of the wait: it is refused as busy. */
  evict: () => void;
}

interface LanePool {
  active: number;
  /** Callers with a job running. */
  running: Set<string>;
  waiting: LaneWaiting[];
  /** Job time each caller has used in the lane (`ms` as of `at`, halving with age), most recently seen last. */
  used: Map<string, { ms: number; at: number }>;
  standby: Standby | null;
}

// Shared through globalThis, like the main slots.
const LANE_POOLS = Symbol.for('docuridge.pdfWorker.lanes');
const lanePools: Partial<Record<PdfWorkerLane, LanePool>> = ((globalThis as Record<symbol, unknown>)[LANE_POOLS] ??=
  {}) as Partial<Record<PdfWorkerLane, LanePool>>;

function lanePool(lane: PdfWorkerLane): LanePool {
  return (lanePools[lane] ??= { active: 0, running: new Set(), waiting: [], used: new Map(), standby: null });
}

function laneUse(pool: LanePool, caller: string, at: number): number {
  const past = pool.used.get(caller);
  return past ? past.ms * 0.5 ** ((at - past.at) / PDF_WORKER_LANE_USE_HALF_LIFE_MS) : 0;
}

function recordLaneUse(pool: LanePool, caller: string, ms: number): void {
  const at = performance.now();
  const total = laneUse(pool, caller, at) + ms;
  pool.used.delete(caller);
  pool.used.set(caller, { ms: total, at });
  if (pool.used.size > LANE_USE_REMEMBERED) {
    for (const oldest of pool.used.keys()) {
      pool.used.delete(oldest);
      if (pool.used.size <= LANE_USE_REMEMBERED) break;
    }
  }
}

/** Each free slot to the waiting job, of a caller with none running, whose caller has used the lane least lately; then the earliest. */
function admitLaneWaiting(lane: PdfWorkerLane): void {
  const pool = lanePool(lane);
  while (pool.active < PDF_WORKER_LANES[lane].concurrency && pool.waiting.length > 0) {
    const at = performance.now();
    let next = -1;
    let least = Infinity;
    for (let i = 0; i < pool.waiting.length; i++) {
      const caller = pool.waiting[i]!.caller;
      if (pool.running.has(caller)) continue;
      const use = laneUse(pool, caller, at);
      if (use < least) {
        next = i;
        least = use;
        if (use === 0) break;
      }
    }
    if (next < 0) return;
    pool.waiting.splice(next, 1)[0]!.grant();
  }
}

/**
 * A slot in `lane` for `caller`: a one-shot release, or `busy` after
 * `queueMs`, at once past the caller's own waiting cap, or when the job is
 * put out of a full lane (see the lanes above).
 */
function acquireLaneSlot(lane: PdfWorkerLane, caller: string, queueMs: number): Promise<() => void> {
  const pool = lanePool(lane);
  const rules = PDF_WORKER_LANES[lane];
  return new Promise((resolve, reject) => {
    const waitingOf = (who: string) => pool.waiting.reduce((n, w) => n + (w.caller === who ? 1 : 0), 0);
    const mine = waitingOf(caller);
    if (mine >= rules.waitingPerCaller) return reject(new PdfWorkerError('busy'));
    if (pool.waiting.length >= rules.maxWaiting) {
      // Full. This job would give its caller `mine + 1` waiting. Room is
      // made only by a caller better off than that: more waiting, or as
      // many and a job running besides, where this caller has none running.
      // Of those, the one with the most waiting gives up its newest (then
      // the one that holds a slot, then the one that has used the lane
      // most). If there is none, this job is the one refused.
      const counts = new Map<string, number>();
      for (const w of pool.waiting) counts.set(w.caller, (counts.get(w.caller) ?? 0) + 1);
      const at = performance.now();
      const holdsSlot = (who: string) => pool.running.has(who);
      let heaviest: string | null = null;
      let most = 0;
      for (const [who, n] of counts) {
        if (who === caller) continue;
        const betterOff = n > mine + 1 || (n === mine + 1 && holdsSlot(who) && !holdsSlot(caller));
        if (!betterOff) continue;
        const ahead =
          heaviest === null ||
          n > most ||
          (n === most &&
            (holdsSlot(who) !== holdsSlot(heaviest)
              ? holdsSlot(who)
              : laneUse(pool, who, at) > laneUse(pool, heaviest, at)));
        if (ahead) {
          heaviest = who;
          most = n;
        }
      }
      if (heaviest === null) return reject(new PdfWorkerError('busy'));
      for (let i = pool.waiting.length - 1; i >= 0; i--) {
        if (pool.waiting[i]!.caller === heaviest) {
          pool.waiting.splice(i, 1)[0]!.evict();
          break;
        }
      }
    }
    const entry: LaneWaiting = {
      caller,
      grant: () => {
        clearTimeout(timer);
        pool.active++;
        pool.running.add(caller);
        const started = performance.now();
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          pool.active--;
          pool.running.delete(caller);
          recordLaneUse(pool, caller, performance.now() - started);
          admitLaneWaiting(lane);
        });
      },
      evict: () => {
        clearTimeout(timer);
        reject(new PdfWorkerError('busy'));
      },
    };
    const timer = setTimeout(() => {
      const at = pool.waiting.indexOf(entry);
      if (at >= 0) pool.waiting.splice(at, 1);
      reject(new PdfWorkerError('busy'));
    }, queueMs);
    pool.waiting.push(entry);
    admitLaneWaiting(lane);
  });
}

function forkChild(entry: PdfWorkerEntry, heapMb: number): ChildProcess {
  return fork(entry.file, [], {
    execArgv: pdfWorkerExecArgv(entry, heapMb),
    env: pdfWorkerChildEnv() as NodeJS.ProcessEnv,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    serialization: 'advanced',
  });
}

type Unrefable = { ref?: () => void; unref?: () => void } | null | undefined;

/** Let this process exit (or not) while `child` is alive: the child, its IPC channel and its pipes. */
function holdOpen(child: ChildProcess, hold: boolean): void {
  const handles: Unrefable[] = [child, child.channel as Unrefable, child.stdout as Unrefable, child.stderr as Unrefable];
  for (const handle of handles) {
    if (hold) handle?.ref?.();
    else handle?.unref?.();
  }
}

/**
 * Start the lane's waiting child, unless it has one. It is the same child a
 * job would fork, stopped at `ready`; it never keeps this process alive, and
 * it exits with it (the child ends when its IPC channel closes).
 */
function prewarmLane(lane: PdfWorkerLane, entry: PdfWorkerEntry, heapMb: number): void {
  const pool = lanePool(lane);
  if (pool.standby && !pool.standby.dead) return;
  let child: ChildProcess;
  try {
    child = forkChild(entry, heapMb);
  } catch {
    return; // the next job forks its own, and reports why it cannot
  }
  holdOpen(child, false);
  child.stdout?.resume();
  child.stderr?.resume();
  const gone = () => {
    standby.dead = true;
    clearTimeout(standby.idle);
    if (pool.standby === standby) pool.standby = null;
  };
  const retire = () => {
    // No longer the lane's child from this moment, not from when its exit
    // is reported: a job arriving in between must not be handed a child
    // that has been told to die (its channel still reads as connected).
    gone();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  const onMessage = (raw: unknown) => {
    if (parseChildMessage(raw)?.t === 'ready') standby.ready = true;
    else if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  const standby: Standby = {
    child,
    ready: false,
    dead: false,
    idle: setTimeout(() => retire(), PDF_WORKER_STANDBY_IDLE_MS),
    retire: () => retire(),
    detach: () => {
      child.off('message', onMessage);
      child.off('exit', gone);
      child.off('error', gone);
      child.off('disconnect', gone);
    },
  };
  standby.idle.unref?.();
  child.on('message', onMessage);
  child.on('exit', gone);
  child.on('error', gone);
  child.on('disconnect', gone);
  pool.standby = standby;
}

/** The lane's waiting child, if it is started and ready: now the caller's, to run one job. */
function takeStandby(lane: PdfWorkerLane): ChildProcess | null {
  const pool = lanePool(lane);
  const standby = pool.standby;
  if (!standby || standby.dead || !standby.ready || !standby.child.connected) return null;
  pool.standby = null;
  clearTimeout(standby.idle);
  standby.detach();
  holdOpen(standby.child, true);
  return standby.child;
}

/** End a lane's waiting child as its idle timer would (tests). */
export function retirePdfWorkerStandby(lane: PdfWorkerLane): void {
  lanePool(lane).standby?.retire();
}

/** Forget every caller's use of the lanes (tests). */
export function forgetPdfWorkerLaneUse(): void {
  for (const pool of Object.values(lanePools)) pool?.used.clear();
}

/** A lane's state (tests and diagnostics). */
export function pdfWorkerLaneState(lane: PdfWorkerLane): { active: number; waiting: number; standbyPid: number | null } {
  const pool = lanePool(lane);
  const standby = pool.standby;
  return {
    active: pool.active,
    waiting: pool.waiting.length,
    standbyPid: standby && !standby.dead && standby.ready ? (standby.child.pid ?? null) : null,
  };
}

// ─── Child flags ────────────────────────────────────────────────────────

/** Node's permission-model flag for the running Node, or null if it has none. */
function permissionFlag(): string | null {
  const flags = process.allowedNodeEnvironmentFlags;
  if (flags.has('--permission')) return '--permission';
  if (flags.has('--experimental-permission')) return '--experimental-permission';
  return null;
}

let warnedNoPermission = false;

/**
 * Node flags for the child: the entry's own, the heap cap, and for a bundled
 * entry Node's permission model. Sandboxed, the child may read only its own
 * bundle and write only OOM_SCORE_ADJ_PATH; it may not spawn processes,
 * start workers or load addons (none of --allow-child-process,
 * --allow-worker, --allow-addons). The tsx source entry (dev and tests) runs
 * without it, because tsx reads the source tree and node_modules to compile.
 */
export function pdfWorkerExecArgv(entry: PdfWorkerEntry, heapMb: number): string[] {
  const args = [...entry.execArgv, `--max-old-space-size=${heapMb}`];
  if (!entry.sandboxed) return args;
  const flag = permissionFlag();
  if (!flag) {
    if (!warnedNoPermission) {
      warnedNoPermission = true;
      getLogger().warn(
        { node: process.version },
        'This Node has no permission model; the PDF worker runs without a filesystem sandbox',
      );
    }
    return args;
  }
  return [...args, flag, `--allow-fs-read=${entry.file}`, `--allow-fs-write=${OOM_SCORE_ADJ_PATH}`];
}

// ─── Public entry point ─────────────────────────────────────────────────

export async function runPdfJob<K extends PdfJobKind>(
  kind: K,
  input: PdfJobInput<K>,
  opts: RunPdfJobOptions = {},
): Promise<PdfJobOutput<K>> {
  if (process.env.PDF_WORKER_MODE === 'inline') {
    // Inline runs the job in this process: no heap cap, no time limit and the
    // full environment. Unit tests only, never a deployment.
    if (!process.env.VITEST || process.env.NODE_ENV === 'production') {
      throw new PdfWorkerError('unavailable', 'PDF_WORKER_MODE=inline is test-only');
    }
    return runInline(kind, input, opts);
  }
  const entry = resolvePdfWorkerEntry(pdfJobBundle(kind));
  if (!entry) throw new PdfWorkerError('unavailable');
  const lane = opts.lane;
  if (!lane) {
    const release = await acquirePdfWorkerSlot(
      kind === 'seal' || opts.forSeal ? 'seal' : 'prepare',
      opts.caller ?? '',
      opts.queueMs ?? pdfWorkerQueueMs(),
    );
    try {
      return (await runInChild(entry, kind, input, opts)) as PdfJobOutput<K>;
    } finally {
      release();
    }
  }
  const release = await acquireLaneSlot(lane, opts.caller ?? '', opts.queueMs ?? pdfWorkerQueueMs());
  try {
    const heapMb = opts.heapMb ?? positiveInt('PDF_WORKER_HEAP_MB', DEFAULT_PDF_WORKER_HEAP_MB);
    const started = PDF_WORKER_LANES[lane].warm ? takeStandby(lane) : null;
    // The next job's child starts now, while this one runs.
    if (PDF_WORKER_LANES[lane].warm) prewarmLane(lane, entry, heapMb);
    return (await runInChild(entry, kind, input, opts, started ?? undefined)) as PdfJobOutput<K>;
  } finally {
    release();
  }
}

/**
 * A flatten-bundle handler, for inline mode (unit tests) only. Loaded when
 * first asked for, by a name no bundler or file tracer follows, so neither
 * the app's server build nor the bundles that import this runner hold
 * PDFium's glue; in a worker child the flatten bundle has its own table
 * (flatten-child.ts).
 */
async function flattenJobHandler<K extends PdfJobKind>(kind: K) {
  const specifier = ['.', 'flatten-jobs'].join('/');
  const { getFlattenJobHandler } = (await import(/* webpackIgnore: true */ specifier)) as {
    getFlattenJobHandler<J extends PdfJobKind>(kind: J): PdfJobHandler<J>;
  };
  return getFlattenJobHandler(kind);
}

function askWith(opts: RunPdfJobOptions): (body: unknown) => Promise<unknown> {
  return async (body) => {
    if (!opts.onRequest) throw new Error('This PDF job asked the parent a question, but the caller set no onRequest');
    return opts.onRequest(body);
  };
}

async function runInline<K extends PdfJobKind>(
  kind: K,
  input: PdfJobInput<K>,
  opts: RunPdfJobOptions,
): Promise<PdfJobOutput<K>> {
  const ask = askWith(opts);
  try {
    const handler = pdfJobBundle(kind) === 'flatten' ? await flattenJobHandler(kind) : getPdfJobHandler(kind);
    return await handler(input, {
      // Same round trip as IPC: the handler sees what a child would.
      askParent: (body) =>
        ask(body).catch((err: unknown) => Promise.reject(reviveError(serializeErrorForChild(err)))),
      isolated: false,
    });
  } catch (err) {
    throw reviveError(serializeError(err));
  }
}

type Outcome =
  | { kind: 'output'; output: unknown }
  | { kind: 'error'; error: SerializedError }
  | { kind: 'worker'; reason: PdfWorkerFailure; detail: string };

type SendResult = 'sent' | 'closed' | 'unsendable';

/**
 * Run one job in a child and end it. `started`: a child already forked and
 * past `ready` (a lane's waiting child), which gets the job at once; the
 * time limit then counts from here.
 */
function runInChild(
  entry: PdfWorkerEntry,
  kind: PdfJobKind,
  input: unknown,
  opts: RunPdfJobOptions,
  started?: ChildProcess,
): Promise<unknown> {
  const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs(kind);
  const heapMb = opts.heapMb ?? positiveInt('PDF_WORKER_HEAP_MB', DEFAULT_PDF_WORKER_HEAP_MB);
  const ask = askWith(opts);

  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = started ?? forkChild(entry, heapMb);
    } catch (err) {
      getLogger().error(
        { kind, reason: 'unavailable', err: err instanceof Error ? err.message : String(err) },
        'The PDF worker could not be started',
      );
      reject(new PdfWorkerError('unavailable', 'The PDF worker could not be started'));
      return;
    }

    // Everything the child sends is untrusted: it parses untrusted PDFs.
    let outcome: Outcome | null = null;
    let ready = false;
    let jobSent = false;
    let timedOut = false;
    let settled = false;
    let stderrTail = '';

    // Drain both pipes so a chatty child can never block on a full pipe.
    child.stdout?.resume();
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
    });

    const kill = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    };
    const failWorker = (reason: PdfWorkerFailure, detail: string) => {
      if (!outcome) outcome = { kind: 'worker', reason, detail };
      kill();
    };
    // child.send serializes synchronously and throws on values the
    // structured clone cannot copy; report that instead of throwing.
    const trySend = (msg: ParentMessage): SendResult => {
      if (!child.connected) return 'closed';
      try {
        child.send(msg, (err) => {
          // The child went away mid-send; its exit decides the outcome.
          if (err) kill();
        });
        return 'sent';
      } catch {
        return 'unsendable';
      }
    };
    const reply = (id: number, msg: ParentMessage) => {
      if (outcome) return;
      if (trySend(msg) === 'unsendable') {
        trySend({
          t: 'res',
          id,
          error: { name: 'Error', message: "The parent's answer could not be sent to the PDF worker" },
        });
      }
    };

    const timer = setTimeout(() => {
      if (outcome) return;
      timedOut = true;
      kill();
    }, timeoutMs);

    child.on('message', (raw: unknown) => {
      if (outcome) return;
      const m = parseChildMessage(raw);
      if (!m) return failWorker('crashed', 'malformed message from the PDF worker');
      switch (m.t) {
        case 'ready':
          ready = true;
          if (jobSent) return;
          jobSent = true;
          if (trySend({ t: 'job', kind, input }) !== 'sent') failWorker('crashed', 'the job could not be sent');
          return;
        case 'req':
          ask(m.body).then(
            (body) => reply(m.id, { t: 'res', id: m.id, body }),
            (err: unknown) => reply(m.id, { t: 'res', id: m.id, error: serializeErrorForChild(err) }),
          );
          return;
        case 'done':
          outcome = { kind: 'output', output: m.output };
          kill();
          return;
        case 'fail':
          outcome = { kind: 'error', error: m.error };
          kill();
          return;
      }
    });

    // A child that drops IPC without a result cannot finish the job.
    child.on('disconnect', () => {
      if (!outcome) kill();
    });

    // Spawn failure; 'close' may never follow.
    child.on('error', () => {
      if (child.pid === undefined) finish(null, null);
      else kill();
    });

    // 'close' fires after exit and after stdio is drained, so the stderr
    // tail is complete when the exit is classified.
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => finish(code, signal));

    if (started) {
      // Already past `ready`: the job goes now. A child that died while it
      // waited fails the send, and the exit that follows reports it.
      ready = true;
      jobSent = true;
      if (started.exitCode !== null || started.signalCode !== null) finish(started.exitCode, started.signalCode);
      else if (trySend({ t: 'job', kind, input }) !== 'sent') failWorker('crashed', 'the job could not be sent');
    }

    function finish(code: number | null, signal: NodeJS.Signals | null): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (outcome?.kind === 'output') return resolve(outcome.output);
        if (outcome?.kind === 'error') return reject(reviveError(outcome.error));
        const reason =
          outcome?.kind === 'worker' ? outcome.reason : classifyExit({ timedOut, ready, code, signal, stderr: stderrTail });
        const details = {
          kind,
          reason,
          detail: outcome?.kind === 'worker' ? outcome.detail : undefined,
          exitCode: code,
          signal,
          stderrTail: stderrTail.slice(-2048),
        };
        if (reason === 'unavailable') {
          // Every job will fail the same way until the deployment is fixed.
          getLogger().error(details, 'The PDF worker exited before it was ready');
          return reject(new PdfWorkerError(reason, 'The PDF worker could not be started'));
        }
        getLogger().warn(details, 'PDF worker job failed');
        reject(new PdfWorkerError(reason));
      } catch {
        reject(new PdfWorkerError('crashed'));
      }
    }
  });
}

function classifyExit(exit: {
  timedOut: boolean;
  ready: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}): PdfWorkerFailure {
  const { timedOut, ready, code, signal, stderr } = exit;
  if (timedOut) return 'timeout';
  // It never got the job, so the PDF cannot be to blame.
  if (!ready) return 'unavailable';
  if (/heap out of memory|Reached heap limit/i.test(stderr) || signal === 'SIGABRT' || code === 134) {
    return 'out_of_memory';
  }
  return 'crashed';
}
