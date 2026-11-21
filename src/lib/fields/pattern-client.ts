/**
 * The signing page's as-you-type check of a value against a sender's field
 * pattern. The pattern is the sender's and the save-time screen (pattern.ts)
 * lets polynomial ones through, so run on the page's own thread one could
 * freeze the signer's tab on an ordinary value. It runs in a Web Worker that
 * is ended once a match has run for `CLIENT_PATTERN_TIMEOUT_MS`.
 *
 * One worker is kept for the page. The limit is on the match alone: it starts
 * when the worker has said it is ready (or at once, for a worker already
 * running), so a slow network does not use it up fetching the script. A check
 * made before the worker is ready waits `CLIENT_PATTERN_LOAD_WAIT_MS` for it
 * and then gives up without ending it; the worker goes on loading for the
 * next check.
 *
 * This check is a convenience: the server checks every value again at
 * submission (pattern-server.ts). So whenever it cannot answer (no Worker,
 * the worker file did not load, the pattern ran out of time) the answer is
 * `unchecked` and the signer is not held up here.
 *
 * Client-safe: no Node imports.
 */

export const CLIENT_PATTERN_TIMEOUT_MS = 100;
/** Longest one check waits for a worker that is still being fetched. */
export const CLIENT_PATTERN_LOAD_WAIT_MS = 1500;

/** Served from `public/`, under the app's base path (as the pdf.js worker is). */
export const FIELD_PATTERN_WORKER_URL = '/DocuRidge/field-pattern.worker.js';

export type ClientPatternResult = 'match' | 'mismatch' | 'invalid' | 'unchecked';

export interface ClientPatternCheck {
  result: Promise<ClientPatternResult>;
  /** Abandon the check (the value changed); `result` resolves `unchecked`. */
  cancel: () => void;
}

interface Running {
  worker: Worker;
  ready: boolean;
  /** The check this worker is serving or about to serve. */
  job: {
    id: number;
    /** Called when the worker becomes ready, if the check was made before. */
    start: () => void;
    answer: (result: ClientPatternResult) => void;
  } | null;
}

let running: Running | null = null;
/** The worker file failed to load once: do not ask for it at every keystroke. */
let unavailable = false;
let nextId = 1;

function drop(target: Running): void {
  target.worker.onmessage = null;
  target.worker.onerror = null;
  target.worker.terminate();
  if (running === target) running = null;
}

function startWorker(): Running | null {
  if (unavailable || typeof Worker === 'undefined') return null;
  let worker: Worker;
  try {
    worker = new Worker(FIELD_PATTERN_WORKER_URL);
  } catch {
    unavailable = true;
    return null;
  }
  const started: Running = { worker, ready: false, job: null };
  worker.onmessage = (event: MessageEvent) => {
    const data = event.data as { ready?: unknown; id?: unknown; result?: unknown } | null;
    if (!data) return;
    if (data.ready === true) {
      started.ready = true;
      started.job?.start();
      return;
    }
    const job = started.job;
    if (!job || data.id !== job.id) return;
    const answer = data.result;
    job.answer(answer === 'match' || answer === 'mismatch' || answer === 'invalid' ? answer : 'unchecked');
  };
  worker.onerror = () => {
    // Before it was ever ready, the file itself did not load or run.
    if (!started.ready) unavailable = true;
    const job = started.job;
    drop(started);
    job?.answer('unchecked');
  };
  return started;
}

/**
 * Check `value` against `pattern` in the page's worker. A worker that answers
 * is kept for the next check; one whose match runs past `timeoutMs`, or whose
 * check is cancelled mid-match, is terminated, which stops the match.
 */
export function checkPatternOffThread(
  pattern: string,
  value: string,
  timeoutMs = CLIENT_PATTERN_TIMEOUT_MS,
  loadWaitMs = CLIENT_PATTERN_LOAD_WAIT_MS,
): ClientPatternCheck {
  // A worker still on another check's match (that check was not cancelled)
  // cannot serve this one; it is left to finish and this value to the server.
  if (running?.job) return { result: Promise.resolve('unchecked'), cancel: () => undefined };
  const target = running ?? (running = startWorker());
  if (!target) return { result: Promise.resolve('unchecked'), cancel: () => undefined };

  const id = nextId++;
  let finish: (result: ClientPatternResult, matchAbandoned: boolean) => void = () => undefined;
  const result = new Promise<ClientPatternResult>((resolve) => {
    let done = false;
    let posted = false;
    let timer: ReturnType<typeof setTimeout>;
    finish = (outcome, matchAbandoned) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (target.job?.id === id) target.job = null;
      // Only a worker left inside a match has to go; one still loading, or
      // one that answered, serves the next check.
      if (matchAbandoned && posted && running === target) drop(target);
      resolve(outcome);
    };
    const start = () => {
      if (done) return;
      posted = true;
      clearTimeout(timer);
      timer = setTimeout(() => finish('unchecked', true), timeoutMs);
      target.worker.postMessage({ id, pattern, value });
    };
    target.job = { id, start, answer: (outcome) => finish(outcome, false) };
    if (target.ready) start();
    else timer = setTimeout(() => finish('unchecked', false), loadWaitMs);
  });
  return { result, cancel: () => finish('unchecked', true) };
}

/** Forget the page's worker and that it failed to load. Tests only. */
export function _resetPatternWorker(): void {
  if (running) drop(running);
  unavailable = false;
}
