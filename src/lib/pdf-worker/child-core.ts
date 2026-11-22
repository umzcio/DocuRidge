/**
 * The PDF worker child's side of the protocol (protocol.ts), shared by both
 * worker bundles: the main one (child.ts, `dist/pdf-worker.cjs`) and the
 * flatten one (flatten-child.ts, `dist/pdf-flatten-worker.cjs`, which embeds
 * PDFium and runs only the jobs that need it). Each bundle imports only its
 * own handlers, so a job of one kind never loads the other's code.
 *
 * Runs exactly one job and is then killed by the runner (see protocol.ts for
 * the IPC exchange). It has no secrets in its environment and must not read
 * user data from disk: everything it needs arrives in the job input, and
 * anything only the parent can do goes through `askParent`.
 */

import { writeFileSync } from 'node:fs';
import {
  OOM_SCORE_ADJ_PATH, isMessage, serializeError, type ChildMessage, type ParentMessage, type PdfJobHandler, type PdfJobKind,
} from './protocol';

/** The handler table of one worker bundle: the main one (jobs.ts) or the flatten one (flatten-jobs.ts). */
export type PdfJobHandlerLookup = <K extends PdfJobKind>(kind: K) => PdfJobHandler<K>;

let getHandler: PdfJobHandlerLookup | null = null;

const pending = new Map<number, { resolve(value: unknown): void; reject(err: Error): void }>();
let nextRequestId = 1;
let started = false;

function sendToParent(msg: ChildMessage, done?: (err: Error | null) => void): void {
  if (!process.send || !process.connected) {
    done?.(new Error('PDF worker: the IPC channel to the parent is closed'));
    return;
  }
  try {
    process.send(msg, undefined, {}, (err) => done?.(err ?? null));
  } catch (err) {
    // The structured clone could not copy the message.
    done?.(err instanceof Error ? err : new Error(String(err)));
  }
}

/**
 * Ask the parent process a question (it answers through the runner's
 * `onRequest`). Only works inside a worker child; job handlers should use
 * `ctx.askParent`, which is this function in a child.
 */
export function askParent(body: unknown): Promise<unknown> {
  if (!process.send || !process.connected) {
    return Promise.reject(new Error('askParent() only works inside a PDF worker child'));
  }
  const id = nextRequestId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    sendToParent({ t: 'req', id, body }, (err) => {
      if (err && pending.delete(id)) reject(err);
    });
  });
}

async function runJob(kind: Extract<ParentMessage, { t: 'job' }>['kind'], input: unknown): Promise<void> {
  let reply: ChildMessage;
  try {
    if (!getHandler) throw new Error('PDF worker: no job handlers');
    const handler = getHandler(kind);
    const output = await handler(input as never, { askParent, isolated: true });
    reply = { t: 'done', output };
  } catch (err) {
    reply = { t: 'fail', error: serializeError(err) };
  }
  // The runner kills this process once it has the reply; exit anyway.
  sendToParent(reply, (err) => {
    if (!err || reply.t === 'fail') return process.exit(0);
    // An output the structured clone cannot copy is a job failure.
    sendToParent(
      { t: 'fail', error: { name: 'Error', message: 'The PDF job produced a result that cannot be sent' } },
      () => process.exit(0),
    );
  });
}

/**
 * Make this process the kernel's first choice under memory pressure, so a
 * cgroup OOM kills the PDF job and not the server. Best effort. Under the
 * permission model the runner grants write access to exactly this path.
 */
function raiseOomScore(): void {
  try {
    writeFileSync(OOM_SCORE_ADJ_PATH, '1000');
  } catch {
    // not Linux, or not permitted: the heap cap still bounds the job
  }
}

function onMessage(msg: unknown): void {
  if (!isMessage(msg)) return;
  const m = msg as ParentMessage;
  if (m.t === 'job') {
    if (started) return; // one job per process
    started = true;
    void runJob(m.kind, m.input);
  } else if (m.t === 'res') {
    const waiter = pending.get(m.id);
    if (!waiter) return;
    pending.delete(m.id);
    if (m.error) {
      // Keep the fields serializeError carries, so a PDF limit error from the
      // parent fails the job as that same error.
      const err = Object.assign(new Error(String(m.error.message)), {
        limit: m.error.limit,
        limitBytes: m.error.limitBytes,
        code: m.error.code,
      });
      err.name = String(m.error.name);
      waiter.reject(err);
    } else {
      waiter.resolve(m.body);
    }
  }
}

/**
 * Run this process as a PDF worker child with `handlers`: report ready,
 * take one job, answer it. Called by each bundle's entry (child.ts,
 * flatten-child.ts) when it runs as a program.
 */
export function runPdfWorkerChild(handlers: PdfJobHandlerLookup): void {
  getHandler = handlers;
  if (typeof process.send !== 'function') {
    process.stderr.write('pdf-worker: must be started by the PDF worker runner (no IPC channel)\n');
    process.exit(2);
  }
  raiseOomScore();
  process.on('message', onMessage);
  // The parent is gone: nobody can use the result.
  process.on('disconnect', () => process.exit(0));
  sendToParent({ t: 'ready' });
}
