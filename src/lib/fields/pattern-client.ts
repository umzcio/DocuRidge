/**
 * The signing page's as-you-type check of a value against a sender's field
 * pattern. The pattern is the sender's and the save-time screen (pattern.ts)
 * lets polynomial ones through, so run on the page's own thread one could
 * freeze the signer's tab on an ordinary value. It runs in a Web Worker that
 * is ended after `CLIENT_PATTERN_TIMEOUT_MS`.
 *
 * This check is a convenience: the server checks every value again at
 * submission (pattern-server.ts). So whenever it cannot answer (no Worker,
 * the worker file did not load, the pattern ran out of time) the answer is
 * `unchecked` and the signer is not held up here.
 *
 * Client-safe: no Node imports.
 */

export const CLIENT_PATTERN_TIMEOUT_MS = 100;

/** Served from `public/`, under the app's base path (as the pdf.js worker is). */
export const FIELD_PATTERN_WORKER_URL = '/DocuRidge/field-pattern.worker.js';

export type ClientPatternResult = 'match' | 'mismatch' | 'invalid' | 'unchecked';

export interface ClientPatternCheck {
  result: Promise<ClientPatternResult>;
  /** Abandon the check (the value changed); `result` resolves `unchecked`. */
  cancel: () => void;
}

let idle: Worker | null = null;
let nextId = 1;

function takeWorker(): Worker | null {
  if (idle) {
    const worker = idle;
    idle = null;
    return worker;
  }
  if (typeof Worker === 'undefined') return null;
  try {
    return new Worker(FIELD_PATTERN_WORKER_URL);
  } catch {
    return null;
  }
}

/**
 * Check `value` against `pattern` in the worker. A worker that answers in
 * time is kept for the next check; one that does not is terminated, which
 * stops the match it is in.
 */
export function checkPatternOffThread(
  pattern: string,
  value: string,
  timeoutMs = CLIENT_PATTERN_TIMEOUT_MS,
): ClientPatternCheck {
  const worker = takeWorker();
  if (!worker) return { result: Promise.resolve('unchecked'), cancel: () => undefined };

  const id = nextId++;
  let finish: (result: ClientPatternResult, reusable: boolean) => void = () => undefined;
  const result = new Promise<ClientPatternResult>((resolve) => {
    let done = false;
    const timer = setTimeout(() => finish('unchecked', false), timeoutMs);
    finish = (outcome, reusable) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      worker.onmessage = null;
      worker.onerror = null;
      if (reusable && !idle) idle = worker;
      else worker.terminate();
      resolve(outcome);
    };
    worker.onmessage = (event: MessageEvent) => {
      const data = event.data as { id?: unknown; result?: unknown } | null;
      if (!data || data.id !== id) return;
      const answer = data.result;
      finish(answer === 'match' || answer === 'mismatch' || answer === 'invalid' ? answer : 'unchecked', true);
    };
    worker.onerror = () => finish('unchecked', false);
    worker.postMessage({ id, pattern, value });
  });
  return { result, cancel: () => finish('unchecked', false) };
}
