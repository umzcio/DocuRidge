/**
 * Which bulk-send jobs run, and in what order. One request to start a job
 * returns at once and leaves a loop behind it: per row, a transaction that
 * copies the template (one insert per field), signed audit events under the
 * envelope's advisory lock, and an email. Measured against a database double
 * at 1 ms a round trip and 50 ms a mail, a 200-row job holds its place for
 * 17 s with a 3-field template and 7 minutes with a 2,000-field one. Left
 * unbounded, those loops stack on the database pool, the audit chain and the
 * mail transport that every tenant shares.
 *
 * The bound is BULK_SEND_MAX_RUNNING jobs across the process:
 *
 *  - an organisation runs BULK_SEND_MAX_RUNNING_PER_ORG job at a time, so
 *    one organisation's jobs never hold every place;
 *  - a job that cannot start waits, and a free place goes to the job that
 *    has waited longest among those whose organisation is not already
 *    running one: first come, first served. Nothing that arrives later is
 *    ever put ahead, whoever it belongs to, so accounts that restart their
 *    jobs the moment they end go to the back, and a stream of brand-new
 *    organisations cannot keep an earlier job from starting;
 *  - a user has one job running or waiting, an organisation
 *    BULK_SEND_MAX_WAITING_PER_ORG waiting, the process
 *    BULK_SEND_MAX_WAITING; past those a job is refused before anything is
 *    written;
 *  - a job that has held a place for its `maxRunMs` loses it whether or not
 *    its loop has returned, so a loop stuck on an await cannot keep a place
 *    until the next restart.
 *
 * The bound that follows: a job with k jobs ahead of it when it is queued
 * starts after at most k of them have started and one more place has come
 * free, that is within (floor(k / BULK_SEND_MAX_RUNNING) + 1) holds of at
 * most `maxRunMs` each, plus, if its own organisation is running a job,
 * that job's hold. k is under BULK_SEND_MAX_WAITING and does not grow once
 * the job is queued. A job still waiting after BULK_SEND_MAX_WAIT_MS is
 * ended as not started rather than left to start hours after it was asked
 * for; with holds at their measured sizes that is not reached.
 *
 * What this does not solve: registration is open, so many throwaway
 * organisations can each queue jobs ahead of whoever arrives next, and can
 * fill the waiting places so that the next job is refused. Each has to wait
 * its own turn, and none gets ahead of a job already waiting.
 *
 * In-process, like the PDF worker's slots (one app process per deployment):
 * a restart empties it. The jobs it held stay in the database as PENDING or
 * RUNNING; runner.ts ends those as interrupted when they are next looked at.
 * No job is ever started from the database.
 */

/** Jobs sending at once across the process. Each sends its rows one after another. */
export const BULK_SEND_MAX_RUNNING = 2;
/** Of those, how many one organisation may hold: fewer than all of them. */
export const BULK_SEND_MAX_RUNNING_PER_ORG = 1;
/**
 * Jobs waiting for a place across the process, and per organisation. The
 * total is twenty organisations' worth, so a few organisations with several
 * senders each cannot take every waiting place.
 */
export const BULK_SEND_MAX_WAITING = 40;
export const BULK_SEND_MAX_WAITING_PER_ORG = 2;
/** Longest a job waits for a place before it is ended as not started. */
export const BULK_SEND_MAX_WAIT_MS = 2 * 60 * 60_000;

export const BULK_SEND_USER_BUSY_MESSAGE =
  'Another bulk send of yours is still waiting or running. Wait for it to finish, or cancel it, then start this one.';
export const BULK_SEND_ORG_BUSY_MESSAGE =
  'Your organisation already has bulk sends waiting to start. Wait for one to finish, then start this one.';
export const BULK_SEND_SERVER_BUSY_MESSAGE =
  'Too many bulk sends are waiting to start. Try again in a few minutes.';

/** What a running job's loop is handed: true once the job was cancelled or lost its place. */
export interface BulkSendSignal {
  stopped: () => boolean;
}

export interface BulkSendWork {
  /** The job's loop. Called once, when the job gets a place. */
  run: (signal: BulkSendSignal) => Promise<void>;
  /** Called instead of `run` when the job waited BULK_SEND_MAX_WAIT_MS without getting a place. */
  onWaitExpired: () => Promise<void>;
  /** Longest the job may hold a place; past it the place is freed and `signal.stopped()` turns true. */
  maxRunMs: number;
  /** Called with anything `run` or `onWaitExpired` throws. */
  onError: (err: unknown) => void;
}

export interface BulkSendTicket {
  /** Queue the written job. Returns whether it started at once or waits. */
  start: (jobId: string, work: BulkSendWork) => 'running' | 'waiting';
  /** Give the reservation back: the job was never written. */
  release: () => void;
}

export type BulkSendAdmission = { ok: true; ticket: BulkSendTicket } | { ok: false; error: string };

interface Entry {
  userId: string;
  orgId: string;
  jobId: string | null;
  /** `expiring`: off the queue for good, its `onWaitExpired` still writing the job's end. */
  state: 'reserved' | 'waiting' | 'running' | 'expiring';
  /** Order of arrival: the order of service. */
  seq: number;
  work: BulkSendWork | null;
  timer: ReturnType<typeof setTimeout> | null;
  stopped: boolean;
}

interface QueueState {
  /** One entry per user: the user's reservation, waiting job or running job. */
  entries: Map<string, Entry>;
  seq: number;
}

// Shared through globalThis: Next can hold several instances of this module.
const STATE = Symbol.for('docuridge.bulkSend.queue.v2');
const state: QueueState = ((globalThis as Record<symbol, unknown>)[STATE] ??= {
  entries: new Map<string, Entry>(),
  seq: 0,
}) as QueueState;

function count(test: (e: Entry) => boolean): number {
  let n = 0;
  for (const e of state.entries.values()) if (test(e)) n += 1;
  return n;
}

function entryOf(jobId: string): Entry | null {
  for (const entry of state.entries.values()) if (entry.jobId === jobId) return entry;
  return null;
}

/**
 * Reserve a place in the queue for a job of `userId` in `orgId`, before the
 * job is written, or say why it is refused. The ticket either starts the
 * written job or is released.
 */
export function admitBulkSend(who: { userId: string; orgId: string }): BulkSendAdmission {
  if (state.entries.has(who.userId)) return { ok: false, error: BULK_SEND_USER_BUSY_MESSAGE };
  const notRunning = (e: Entry) => e.state !== 'running';
  // Jobs of this organisation run one at a time, so a second one waits by
  // definition; only so many may.
  if (count((e) => e.orgId === who.orgId && notRunning(e)) >= BULK_SEND_MAX_WAITING_PER_ORG) {
    return { ok: false, error: BULK_SEND_ORG_BUSY_MESSAGE };
  }
  if (count(notRunning) >= BULK_SEND_MAX_WAITING) return { ok: false, error: BULK_SEND_SERVER_BUSY_MESSAGE };

  const entry: Entry = {
    userId: who.userId,
    orgId: who.orgId,
    jobId: null,
    state: 'reserved',
    seq: (state.seq += 1),
    work: null,
    timer: null,
    stopped: false,
  };
  state.entries.set(who.userId, entry);
  return {
    ok: true,
    ticket: {
      start: (jobId, work) => {
        if (entry.state !== 'reserved' || state.entries.get(entry.userId) !== entry) {
          throw new Error('bulk send ticket used twice');
        }
        entry.jobId = jobId;
        entry.work = work;
        entry.state = 'waiting';
        entry.timer = setTimeout(() => expire(entry), BULK_SEND_MAX_WAIT_MS);
        entry.timer.unref?.();
        pump();
        // pump() may have given it a place at once.
        return (entry.state as Entry['state']) === 'running' ? 'running' : 'waiting';
      },
      release: () => {
        if (entry.state === 'reserved') remove(entry);
      },
    },
  };
}

function remove(entry: Entry): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = null;
  if (state.entries.get(entry.userId) === entry) state.entries.delete(entry.userId);
}

function expire(entry: Entry): void {
  if (entry.state !== 'waiting') return;
  const work = entry.work!;
  // Held, not removed, until the job's end is written: a job this process
  // still answers for is not one a restart left behind (runner.ts).
  entry.state = 'expiring';
  entry.timer = null;
  void work
    .onWaitExpired()
    .catch(work.onError)
    .finally(() => {
      remove(entry);
      pump();
    });
}

/**
 * Give free places to waiting jobs, the longest-waiting first. A job whose
 * organisation is already running one is passed over until that one ends;
 * nothing else is ever put ahead of an earlier arrival.
 */
function pump(): void {
  for (;;) {
    if (count((e) => e.state === 'running') >= BULK_SEND_MAX_RUNNING) return;
    let next: Entry | null = null;
    for (const e of state.entries.values()) {
      if (e.state !== 'waiting' || e.stopped) continue;
      if (count((r) => r.state === 'running' && r.orgId === e.orgId) >= BULK_SEND_MAX_RUNNING_PER_ORG) continue;
      if (!next || e.seq < next.seq) next = e;
    }
    if (!next) return;
    begin(next);
  }
}

function begin(entry: Entry): void {
  const work = entry.work!;
  if (entry.timer) clearTimeout(entry.timer);
  entry.state = 'running';

  let over = false;
  const end = () => {
    if (over) return;
    over = true;
    entry.stopped = true;
    remove(entry);
    pump();
  };
  // The place is given back when the loop returns or when its time is up,
  // whichever is first: a loop stuck on an await is told to stop (it will
  // see that if it ever resumes) and no longer counts.
  entry.timer = setTimeout(end, work.maxRunMs);
  entry.timer.unref?.();
  // Not in this tick: the caller that queued the job finishes its own work first.
  void Promise.resolve()
    .then(() => work.run({ stopped: () => entry.stopped }))
    .catch(work.onError)
    .finally(end);
}

/**
 * Tell a job this process holds to stop, without letting go of it: a
 * running one's signal is set, so its loop starts no further send; a
 * waiting one will not be given a place. The job stays held (and so is not
 * mistaken for one a restart left behind) until its loop returns or
 * `stopBulkSend` takes it off the queue. Says what state it was in.
 */
export function signalBulkSend(jobId: string): 'waiting' | 'running' | 'absent' {
  const entry = entryOf(jobId);
  if (!entry || entry.state === 'reserved' || entry.state === 'expiring') return 'absent';
  entry.stopped = true;
  return entry.state;
}

/**
 * Stop a job this process holds: a waiting one leaves the queue (its `run`
 * is never called), a running one has its signal set so its loop stops
 * before the next send. Says which, or 'absent' when no such job is held.
 */
export function stopBulkSend(jobId: string): 'dequeued' | 'signalled' | 'absent' {
  const entry = entryOf(jobId);
  if (!entry || entry.state === 'reserved' || entry.state === 'expiring') return 'absent';
  if (entry.state === 'waiting') {
    remove(entry);
    pump();
    return 'dequeued';
  }
  entry.stopped = true;
  return 'signalled';
}

/** Whether this process holds `jobId`, waiting or running. */
export function isBulkSendLive(jobId: string): boolean {
  return entryOf(jobId) !== null;
}

/** How many jobs are ahead of waiting job `jobId` in the queue, or null when it is not waiting here. */
export function bulkSendJobsAhead(jobId: string): number | null {
  const entry = entryOf(jobId);
  if (!entry || entry.state !== 'waiting') return null;
  return count((e) => e.state === 'waiting' && e.seq < entry.seq);
}

/** Whether `userId` holds a reservation or a job here: a job of theirs in the database may be one just being written. */
export function hasBulkSendEntry(userId: string): boolean {
  return state.entries.has(userId);
}

/** Test-only: forget every job. */
export function _resetBulkSendQueue(): void {
  for (const entry of state.entries.values()) if (entry.timer) clearTimeout(entry.timer);
  state.entries.clear();
  state.seq = 0;
}
