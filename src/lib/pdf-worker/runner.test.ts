import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PdfComplexityError } from '../pdf/seal-limits';
import { PdfDecodeLimitError } from '../pdf/decode-limits';
import { SealedContentStructureError } from '../pdf/page-tree';

const logs = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn() }));
vi.mock('../logger', () => ({
  getLogger: () => ({ warn: logs.warn, info: vi.fn(), error: logs.error, debug: vi.fn() }),
}));

import { PdfWorkerError, reviveError } from './errors';
import { DEFAULT_PDF_RESIDENT_BYTES, forgetResidentBytesUse, reserveResidentBytes, residentBytesHeld } from '../resident-bytes';
import { serializeError } from './protocol';
import {
  IMAGE_SET_LARGE_MAX_PIXELS,
  IMAGE_SET_LARGE_QUEUE_MS,
  IMAGE_SET_QUEUE_MS,
  IMAGE_SET_SMALL_PIXELS,
  inspectionTimeoutMs,
} from '../signing/image-set';
import {
  DEFAULT_PDF_JOB_TIMEOUT_SEAL_MS,
  DEFAULT_PDF_JOB_TIMEOUT_UPLOAD_MS,
  DEFAULT_PDF_WORKER_QUEUE_MS,
  PDF_WORKER_LANES,
  PDF_WORKER_MAX_WAITING_PER_ORG,
  acquirePdfWorkerSlot,
  forgetPdfWorkerLaneUse,
  forgetPdfWorkerSlotUse,
  pdfWorkerSlotsState,
  pdfWorkerChildEnv,
  pdfWorkerExecArgv,
  pdfWorkerLaneState,
  retirePdfWorkerStandby,
  runPdfJob,
} from './runner';

const SAVED_ENV = { ...process.env };

function restoreEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in SAVED_ENV)) delete process.env[key];
  }
  Object.assign(process.env, SAVED_ENV);
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('expected the job to reject');
}

async function workerReason(promise: Promise<unknown>): Promise<string> {
  const err = await rejection(promise);
  expect(err).toBeInstanceOf(PdfWorkerError);
  return (err as PdfWorkerError).reason;
}

/** Linux: the pids of this process's live children, read from /proc. */
function childPids(): number[] {
  const pids: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      // pid (comm) state ppid ... ; comm may contain spaces, so split after ')'.
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      if (ppid === process.pid) pids.push(Number(name));
    } catch {
      // the process exited while we were listing
    }
  }
  return pids;
}

afterAll(restoreEnv);

describe('runPdfJob in process mode', () => {
  beforeEach(() => {
    restoreEnv();
    process.env.PDF_WORKER_MODE = 'process';
    process.env.PDF_WORKER_DIAGNOSTICS = '1';
    logs.warn.mockClear();
    logs.error.mockClear();
  });
  afterEach(restoreEnv);

  it('round-trips a 25 MB buffer', async () => {
    const bytes = new Uint8Array(25 * 1024 * 1024);
    for (let i = 0; i < bytes.length; i += 4093) bytes[i] = i % 251;
    bytes[bytes.length - 1] = 7;
    const started = Date.now();
    const out = await runPdfJob('diagnostic', { op: 'echo', bytes });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(out.bytes).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(out.bytes!).equals(Buffer.from(bytes))).toBe(true);
  }, 20_000);

  it('kills a job at its time limit', async () => {
    let ticks = 0;
    let last = Date.now();
    let maxGap = 0;
    const timer = setInterval(() => {
      const now = Date.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
      ticks++;
    }, 10);
    try {
      const started = Date.now();
      const reason = await workerReason(runPdfJob('diagnostic', { op: 'spin' }, { timeoutMs: 1000 }));
      const elapsed = Date.now() - started;
      expect(reason).toBe('timeout');
      expect(elapsed).toBeGreaterThanOrEqual(900);
      expect(elapsed).toBeLessThan(2500);
      // The parent's event loop kept running while the child spun.
      expect(ticks).toBeGreaterThanOrEqual(20);
      expect(maxGap).toBeLessThan(500);
    } finally {
      clearInterval(timer);
    }
  }, 10_000);

  it('reports out of memory', async () => {
    // The cap leaves room to start the child, so the OOM below is the job's.
    expect((await runPdfJob('diagnostic', { op: 'pid' }, { heapMb: 64 })).pid).toEqual(expect.any(Number));
    const reason = await workerReason(runPdfJob('diagnostic', { op: 'allocate' }, { heapMb: 64 }));
    expect(reason).toBe('out_of_memory');
    expect(logs.warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'out_of_memory', stderrTail: expect.stringMatching(/heap/i) }),
      'PDF worker job failed',
    );
  }, 20_000);

  it('reports a crash', async () => {
    const reason = await workerReason(runPdfJob('diagnostic', { op: 'exit', code: 3 }));
    expect(reason).toBe('crashed');
  }, 10_000);

  it('reports a child that exits before it is ready as unavailable, not a crash, and logs why', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pdf-worker-entry-'));
    try {
      const entry = path.join(dir, 'exits-at-once.cjs');
      writeFileSync(entry, "process.stderr.write('cannot start: missing module\\n'); process.exit(3);\n");
      process.env.PDF_WORKER_ENTRY = entry;

      const err = await rejection(runPdfJob('diagnostic', { op: 'pid' }));

      expect(err).toBeInstanceOf(PdfWorkerError);
      expect((err as PdfWorkerError).reason).toBe('unavailable');
      expect(logs.error).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'unavailable', exitCode: 3, stderrTail: expect.stringContaining('cannot start') }),
        'The PDF worker exited before it was ready',
      );
      expect(logs.warn).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10_000);

  it('shares one slot pool between two instances of the runner module', async () => {
    // Next compiles server modules once per layer, so production holds two.
    process.env.PDF_WORKER_CONCURRENCY = '1';
    process.env.PDF_WORKER_QUEUE_MS = '300';
    vi.resetModules();
    const a = await import('./runner');
    vi.resetModules();
    const b = await import('./runner');
    expect(a.runPdfJob).not.toBe(b.runPdfJob);

    const holder = a.runPdfJob('diagnostic', { op: 'spin' }, { timeoutMs: 1500 });
    const started = Date.now();
    const err = await rejection(b.runPdfJob('diagnostic', { op: 'pid' }));
    expect((err as { reason?: unknown }).reason).toBe('busy');
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(((await rejection(holder)) as { reason?: unknown }).reason).toBe('timeout');

    // Released by A, the slot admits B's next job.
    expect((await b.runPdfJob('diagnostic', { op: 'pid' })).pid).toEqual(expect.any(Number));
  }, 15_000);

  it('never passes secrets', async () => {
    process.env.DATABASE_URL = 'postgresql://user:pw@db:5432/x';
    process.env.SESSION_SECRET = 'session-secret-value';
    process.env.JWS_SIGNING_TOKEN_SECRET = 'jws-secret-value';
    process.env.KEYS_DIR = '/data/keys';
    process.env.PDF_MAX_PAGES = '1234';
    process.env.ENVELOPE_MAX_FIELDS = '77';
    const out = await runPdfJob('diagnostic', { op: 'env' });
    const env = out.env!;
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.SESSION_SECRET).toBeUndefined();
    expect(env.JWS_SIGNING_TOKEN_SECRET).toBeUndefined();
    expect(env.KEYS_DIR).toBeUndefined();
    expect(env.PDF_MAX_PAGES).toBe('1234');
    expect(env.ENVELOPE_MAX_FIELDS).toBe('77');
    const values = Object.values(env).join('\n');
    expect(values).not.toContain('session-secret-value');
    expect(values).not.toContain('jws-secret-value');
  }, 10_000);

  it('uses a fresh process per job', async () => {
    const a = await runPdfJob('diagnostic', { op: 'pid' });
    const b = await runPdfJob('diagnostic', { op: 'pid' });
    expect(a.pid).toEqual(expect.any(Number));
    expect(b.pid).toEqual(expect.any(Number));
    expect(a.pid).not.toBe(b.pid);
    expect(a.pid).not.toBe(process.pid);
  }, 10_000);

  it('answers child requests', async () => {
    const out = await runPdfJob('diagnostic', { op: 'ask', question: 'hi' }, {
      onRequest: async (q) => `${String(q)}!`,
    });
    expect(out.answer).toBe('hi!');
  }, 10_000);

  it('passes an onRequest failure back to the child as an error', async () => {
    const err = await rejection(
      runPdfJob('diagnostic', { op: 'ask', question: 'hi' }, {
        onRequest: async () => {
          throw new Error('parent refused');
        },
      }),
    );
    expect(err).not.toBeInstanceOf(PdfWorkerError);
    // Parent internals do not cross the boundary: the child sees a generic message.
    expect((err as Error).message).toBe('The parent could not answer the PDF job request');
  }, 10_000);

  it('passes a PDF limit error from onRequest through intact', async () => {
    const err = await rejection(
      runPdfJob('diagnostic', { op: 'ask', question: 'hi' }, {
        onRequest: async () => {
          throw new PdfComplexityError('seal_bytes', 'too many bytes');
        },
      }),
    );
    expect(err).toBeInstanceOf(PdfComplexityError);
    expect((err as PdfComplexityError).limit).toBe('seal_bytes');
    expect((err as Error).message).toBe('too many bytes');
  }, 10_000);

  it('rejects promptly when onRequest returns a value that cannot cross IPC', async () => {
    const started = Date.now();
    const err = await rejection(
      runPdfJob('diagnostic', { op: 'ask', question: 'hi' }, {
        timeoutMs: 15_000,
        onRequest: async () => () => 'a function cannot be cloned',
      }),
    );
    expect(err).not.toBeInstanceOf(PdfWorkerError);
    expect((err as Error).message).toMatch(/could not be sent to the PDF worker/);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 20_000);

  it.each([
    ['a fail without an error', { t: 'fail', error: null }],
    ['a fail whose error has no message', { t: 'fail', error: { name: 'Error' } }],
    ['a done without output', { t: 'done' }],
    ['a req with a non-numeric id', { t: 'req', id: 'x', body: 1 }],
    ['an unknown message type', { t: 'nope' }],
    ['a non-object', 'garbage'],
  ])('treats %s as a crash and frees the slot', async (_label, message) => {
    process.env.PDF_WORKER_CONCURRENCY = '1';
    process.env.PDF_WORKER_QUEUE_MS = '5000';
    const started = Date.now();
    const reason = await workerReason(runPdfJob('diagnostic', { op: 'send', message }, { timeoutMs: 15_000 }));
    expect(reason).toBe('crashed');
    expect(Date.now() - started).toBeLessThan(5000);
    // The slot was released: the next job runs.
    expect((await runPdfJob('diagnostic', { op: 'pid' })).pid).toEqual(expect.any(Number));
  }, 20_000);

  it('rebuilds a fail with a bogus limit as a plain Error and frees the slot', async () => {
    process.env.PDF_WORKER_CONCURRENCY = '1';
    process.env.PDF_WORKER_QUEUE_MS = '5000';
    const message = { t: 'fail', error: { name: 'PdfComplexityError', message: 'forged', limit: '__proto__' } };
    const err = await rejection(runPdfJob('diagnostic', { op: 'send', message }, { timeoutMs: 15_000 }));
    expect(err).not.toBeInstanceOf(PdfComplexityError);
    expect(err).not.toBeInstanceOf(PdfWorkerError);
    expect((err as Error).message).toBe('forged');
    expect((await runPdfJob('diagnostic', { op: 'pid' })).pid).toEqual(expect.any(Number));
  }, 20_000);

  it('has no diagnostic handler when NODE_ENV is production', async () => {
    (process.env as Record<string, string>).NODE_ENV = 'production';
    // Production never falls back to the source entry; name it explicitly.
    process.env.PDF_WORKER_ENTRY = 'src/lib/pdf-worker/child.ts';
    const err = await rejection(runPdfJob('diagnostic', { op: 'pid' }));
    expect((err as Error).message).toMatch(/no PDF job handler is registered for "diagnostic"/i);
  }, 10_000);

  it.skipIf(process.platform !== 'linux')('rejects crashed when the child dies while a request is pending', async () => {
    const before = new Set(childPids());
    const started = Date.now();
    const reason = await workerReason(
      runPdfJob('diagnostic', { op: 'ask', question: 'hi' }, {
        timeoutMs: 15_000,
        onRequest: () => {
          for (const pid of childPids()) if (!before.has(pid)) process.kill(pid, 'SIGKILL');
          return new Promise(() => {}); // never answers
        },
      }),
    );
    expect(reason).toBe('crashed');
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);

  it('queues beyond concurrency and refuses after the queue limit', async () => {
    process.env.PDF_WORKER_CONCURRENCY = '1';
    process.env.PDF_WORKER_QUEUE_MS = '300';
    const spin = runPdfJob('diagnostic', { op: 'spin' }, { timeoutMs: 1000 });
    const second = runPdfJob('diagnostic', { op: 'pid' });
    const started = Date.now();
    expect(await workerReason(second)).toBe('busy');
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(250);
    expect(waited).toBeLessThan(1000);
    expect(await workerReason(spin)).toBe('timeout');
  }, 10_000);

  it('admits a queued job once a slot frees', async () => {
    process.env.PDF_WORKER_CONCURRENCY = '1';
    process.env.PDF_WORKER_QUEUE_MS = '10000';
    const first = runPdfJob('diagnostic', { op: 'pid' });
    const second = runPdfJob('diagnostic', { op: 'pid' });
    const [a, b] = await Promise.all([first, second]);
    expect(a.pid).not.toBe(b.pid);
  }, 15_000);

  it('rejects unavailable when the worker entry cannot be found', async () => {
    process.env.PDF_WORKER_ENTRY = '/nonexistent/pdf-worker.cjs';
    expect(await workerReason(runPdfJob('diagnostic', { op: 'pid' }))).toBe('unavailable');
  });

  it('rejects a kind with no registered handler', async () => {
    delete process.env.PDF_WORKER_DIAGNOSTICS;
    const err = await rejection(runPdfJob('diagnostic', { op: 'pid' }));
    expect(err).not.toBeInstanceOf(PdfWorkerError);
    expect((err as Error).message).toMatch(/no PDF job handler is registered for "diagnostic"/i);
  }, 10_000);

  it('turns a job error into a plain Error with its message', async () => {
    const err = await rejection(
      runPdfJob('diagnostic', { op: 'echo', bytes: 'not bytes' as unknown as Uint8Array }),
    );
    expect(err).not.toBeInstanceOf(PdfWorkerError);
    expect((err as Error).message).toMatch(/echo needs a Uint8Array/);
  }, 10_000);
});

describe('runPdfJob lanes', () => {
  beforeEach(() => {
    restoreEnv();
    process.env.PDF_WORKER_MODE = 'process';
    process.env.PDF_WORKER_DIAGNOSTICS = '1';
    logs.warn.mockClear();
    logs.error.mockClear();
  });
  afterEach(restoreEnv);

  const pid = (opts: Parameters<typeof runPdfJob>[2]) => runPdfJob('diagnostic', { op: 'pid' }, opts).then((o) => o.pid!);
  const spin = (opts: Parameters<typeof runPdfJob>[2]) => runPdfJob('diagnostic', { op: 'spin' }, opts).catch((e: unknown) => e);
  async function standbyReady(): Promise<number> {
    for (let i = 0; i < 400; i++) {
      const { standbyPid } = pdfWorkerLaneState('images');
      if (standbyPid !== null) return standbyPid;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('the lane never had a child waiting');
  }

  it('a lane job is not delayed by jobs holding every main slot (as seals do), nor are they by it', async () => {
    process.env.PDF_WORKER_CONCURRENCY = '2';
    const seals = [spin({ timeoutMs: 4000, forSeal: true }), spin({ timeoutMs: 4000, forSeal: true })];
    await new Promise((r) => setTimeout(r, 200));
    // The main pool is full: a third main job, of either kind, waits out its queue and is refused...
    expect(await workerReason(runPdfJob('diagnostic', { op: 'pid' }, { queueMs: 300 }))).toBe('busy');
    expect(await workerReason(runPdfJob('diagnostic', { op: 'pid' }, { queueMs: 300, forSeal: true }))).toBe('busy');
    // ...while a lane job runs at once.
    const started = Date.now();
    await pid({ lane: 'images', caller: 'sign:r1', queueMs: 300 });
    expect(Date.now() - started).toBeLessThan(2500);
    for (const seal of await Promise.all(seals)) expect((seal as PdfWorkerError).reason).toBe('timeout');
  }, 20_000);

  it('keeps a child started for the next job in the images lane: one job each, replaced when used', async () => {
    await pid({ lane: 'images', caller: 'sign:r1' });
    const waiting = await standbyReady();
    expect(childPids()).toContain(waiting);
    // The next job runs in that child, at once, and another is started behind it.
    const started = performance.now();
    expect(await pid({ lane: 'images', caller: 'sign:r1' })).toBe(waiting);
    const warm = performance.now() - started;
    const next = await standbyReady();
    expect(next).not.toBe(waiting);
    expect(await pid({ lane: 'images', caller: 'sign:r2' })).toBe(next);
    // No process start in its path: far under what forking one costs here.
    const cold = performance.now();
    await pid({ lane: 'images-large', caller: 'sign:r1' });
    expect(warm).toBeLessThan(Math.max(60, (performance.now() - cold) / 2));
  }, 30_000);

  it('a waiting child that has died is not used', async () => {
    await pid({ lane: 'images', caller: 'sign:r1' });
    const waiting = await standbyReady();
    process.kill(waiting, 'SIGKILL');
    await new Promise((r) => setTimeout(r, 200));
    const used = await pid({ lane: 'images', caller: 'sign:r1' });
    expect(used).not.toBe(waiting);
  }, 20_000);

  it('applies the time limit to a job in a waiting child, from when it gets the job', async () => {
    await pid({ lane: 'images', caller: 'sign:r1' });
    await standbyReady();
    const started = Date.now();
    expect(await workerReason(runPdfJob('diagnostic', { op: 'spin' }, { lane: 'images', caller: 'sign:r1', timeoutMs: 400 }))).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(2000);
  }, 20_000);

  it('one caller runs one job at a time in a lane and cannot fill it; another caller is not held up', async () => {
    expect(PDF_WORKER_LANES.images.concurrency).toBe(2);
    const first = spin({ lane: 'images', caller: 'sign:greedy', timeoutMs: 1500 });
    await new Promise((r) => setTimeout(r, 150));
    // Its next jobs wait behind its own, though a slot is free...
    const second = pid({ lane: 'images', caller: 'sign:greedy', queueMs: 5000 });
    const third = pid({ lane: 'images', caller: 'sign:greedy', queueMs: 5000 });
    await new Promise((r) => setTimeout(r, 50));
    expect(pdfWorkerLaneState('images')).toMatchObject({ active: 1, waiting: 2 });
    // ...one more than it may have waiting is refused at once...
    const started = Date.now();
    expect(await workerReason(pid({ lane: 'images', caller: 'sign:greedy', queueMs: 5000 }))).toBe('busy');
    expect(Date.now() - started).toBeLessThan(100);
    // ...and another caller takes the free slot now.
    await pid({ lane: 'images', caller: 'sign:other', queueMs: 300 });
    expect(((await first) as PdfWorkerError).reason).toBe('timeout');
    await second;
    await third;
    expect(pdfWorkerLaneState('images')).toMatchObject({ active: 0, waiting: 0 });
  }, 30_000);

  it('a caller that has used the lane waits behind one that has not, however early it asked', async () => {
    forgetPdfWorkerLaneUse();
    // `busy` has just had 300 ms of the lane; both slots are then taken by others.
    await spin({ lane: 'images', caller: 'sign:busy', timeoutMs: 300 });
    const holders = [spin({ lane: 'images', caller: 'sign:h1', timeoutMs: 1200 }), spin({ lane: 'images', caller: 'sign:h2', timeoutMs: 1200 })];
    await new Promise((r) => setTimeout(r, 150));
    const order: string[] = [];
    const again = pid({ lane: 'images', caller: 'sign:busy' }).then(() => order.push('busy'));
    await new Promise((r) => setTimeout(r, 30));
    const fresh = pid({ lane: 'images', caller: 'sign:fresh' }).then(() => order.push('fresh'));
    await Promise.all([again, fresh, ...holders]);
    expect(order[0]).toBe('fresh');
  }, 30_000);

  it('a full lane makes room for a newcomer by putting out the newest job of the caller with the most waiting', async () => {
    forgetPdfWorkerLaneUse();
    const { maxWaiting, waitingPerCaller } = PDF_WORKER_LANES.images;
    // Both slots held, and enough callers queued at their own cap to fill the lane's wait.
    const holders = [spin({ lane: 'images', caller: 'sign:h1', timeoutMs: 1500 }), spin({ lane: 'images', caller: 'sign:h2', timeoutMs: 1500 })];
    await new Promise((r) => setTimeout(r, 150));
    const outcomes: Array<Promise<string>> = [];
    for (let k = 0; k < maxWaiting / waitingPerCaller; k++) {
      for (let i = 0; i < waitingPerCaller; i++) {
        outcomes.push(pid({ lane: 'images', caller: `sign:a${k}`, queueMs: 8000 }).then(() => 'ran', (e: PdfWorkerError) => e.reason));
      }
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(pdfWorkerLaneState('images').waiting).toBe(maxWaiting);
    // A signer who has nothing waiting is not refused: one of the queued callers' newest jobs is.
    const started = Date.now();
    const signer = pid({ lane: 'images', caller: 'sign:signer', queueMs: 8000 });
    await new Promise((r) => setTimeout(r, 30));
    expect(pdfWorkerLaneState('images').waiting).toBe(maxWaiting);
    await signer;
    // And it runs as soon as a slot frees, ahead of everything queued before it by callers no fresher than it.
    expect(Date.now() - started).toBeLessThan(4000);
    const results = await Promise.all(outcomes);
    // One job was put out, and it was the second of a caller's two: no caller lost its only one.
    expect(results.filter((r) => r === 'busy')).toHaveLength(1);
    const lost = results.indexOf('busy');
    expect(lost % waitingPerCaller).toBe(waitingPerCaller - 1);
    await Promise.all(holders);
  }, 60_000);

  it("never puts out a caller's only waiting job for a newcomer: the newcomer is refused, having lost nothing yet", async () => {
    forgetPdfWorkerLaneUse();
    const { maxWaiting } = PDF_WORKER_LANES.images;
    // A signer whose submission was refused further on a moment ago, and who is trying again: it has
    // used the lane lately, more than anyone waiting.
    await spin({ lane: 'images', caller: 'sign:retrying', timeoutMs: 300 });
    const holders = [spin({ lane: 'images', caller: 'sign:h1', timeoutMs: 1500 }), spin({ lane: 'images', caller: 'sign:h2', timeoutMs: 1500 })];
    await new Promise((r) => setTimeout(r, 150));
    // The wait is full of callers with one job each, the retrying signer among them.
    const waiting: Array<Promise<string>> = [];
    const outcome = (caller: string) =>
      pid({ lane: 'images', caller, queueMs: 8000 }).then(() => 'ran', (e: PdfWorkerError) => e.reason);
    waiting.push(outcome('sign:retrying'));
    for (let k = 1; k < maxWaiting; k++) waiting.push(outcome(`sign:w${k}`));
    await new Promise((r) => setTimeout(r, 30));
    expect(pdfWorkerLaneState('images').waiting).toBe(maxWaiting);

    // Newcomers, each fresh (no use of the lane at all): each used to put out the waiting job of
    // the caller with the most recent use, which is the signer. Now each is refused, at once.
    for (let n = 0; n < 5; n++) {
      const started = Date.now();
      expect(await workerReason(pid({ lane: 'images', caller: `sign:new${n}`, queueMs: 8000 }))).toBe('busy');
      expect(Date.now() - started).toBeLessThan(100);
    }
    expect(pdfWorkerLaneState('images').waiting).toBe(maxWaiting);
    // Everyone who was waiting runs, the signer included.
    expect(await Promise.all(waiting)).toEqual(Array.from({ length: maxWaiting }, () => 'ran'));
    await Promise.all(holders);
  }, 60_000);

  it("may put out the only waiting job of a caller that holds a slot, for a newcomer that holds nothing", async () => {
    forgetPdfWorkerLaneUse();
    const { maxWaiting } = PDF_WORKER_LANES.images;
    const holders = [spin({ lane: 'images', caller: 'sign:h1', timeoutMs: 1500 }), spin({ lane: 'images', caller: 'sign:h2', timeoutMs: 1500 })];
    await new Promise((r) => setTimeout(r, 150));
    const outcome = (caller: string) =>
      pid({ lane: 'images', caller, queueMs: 8000 }).then(() => 'ran', (e: PdfWorkerError) => e.reason);
    // One of the callers running a job has another waiting; the rest of the wait is one job each.
    const second = outcome('sign:h1');
    const others = Array.from({ length: maxWaiting - 1 }, (_, k) => outcome(`sign:w${k}`));
    await new Promise((r) => setTimeout(r, 30));
    expect(pdfWorkerLaneState('images').waiting).toBe(maxWaiting);
    // It is being served already: its second job gives way to someone who has had nothing.
    const newcomer = outcome('sign:newcomer');
    expect(await second).toBe('busy');
    expect(await newcomer).toBe('ran');
    expect(await Promise.all(others)).toEqual(others.map(() => 'ran'));
    await Promise.all(holders);
  }, 60_000);

  it('SECURITY: 18 callers of one organisation cannot fill the images lane against another organisation\'s signer', async () => {
    forgetPdfWorkerLaneUse();
    const { concurrency, maxWaiting } = PDF_WORKER_LANES.images;
    const outcome = (caller: string, party: string, queueMs = 8000) =>
      pid({ lane: 'images', caller, party, queueMs }).then(() => 'ran', (e: PdfWorkerError) => e.reason);
    // Its callers take both slots, then one job each for every waiting place (recipients it minted).
    const holders = Array.from({ length: concurrency }, (_, k) =>
      spin({ lane: 'images', caller: `sign:h${k}`, party: 'org:attacker', timeoutMs: 1500 }),
    );
    await new Promise((r) => setTimeout(r, 150));
    const theirs = Array.from({ length: maxWaiting }, (_, k) => outcome(`sign:a${k}`, 'org:attacker'));
    await new Promise((r) => setTimeout(r, 30));
    // Another organisation's signer is queued, not refused, and served when the first slot frees,
    // within the wait a signing submission has.
    const started = Date.now();
    expect(await outcome('sign:victim', 'org:victim', 5000)).toBe('ran');
    expect(Date.now() - started).toBeLessThan(4000);
    await Promise.all([...holders, ...theirs]);
  }, 60_000);

  it('SECURITY: a full lane puts out a job of the party with the most waiting, though each of its callers has one', async () => {
    forgetPdfWorkerLaneUse();
    const { concurrency, maxWaiting } = PDF_WORKER_LANES.images;
    const outcome = (caller: string, party: string) =>
      pid({ lane: 'images', caller, party, queueMs: 8000 }).then(() => 'ran', (e: PdfWorkerError) => e.reason);
    const holders = Array.from({ length: concurrency }, (_, k) =>
      spin({ lane: 'images', caller: `sign:h${k}`, party: 'org:h', timeoutMs: 1500 }),
    );
    await new Promise((r) => setTimeout(r, 150));
    // Two parties fill the wait, one job per caller: the larger has most of it.
    const big: Array<Promise<string>> = [];
    const small: Array<Promise<string>> = [];
    for (let k = 0; big.length + small.length < maxWaiting; k++) {
      if (big.length < PDF_WORKER_LANES.images.maxWaitingPerParty) big.push(outcome(`sign:a${k}`, 'org:big'));
      else small.push(outcome(`sign:b${k}`, 'org:small'));
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(pdfWorkerLaneState('images').waiting).toBe(maxWaiting);
    expect(await outcome('sign:newcomer', 'org:new')).toBe('ran');
    const bigResults = await Promise.all(big);
    // The job put out was the larger party's newest; the smaller party lost nothing.
    expect(bigResults.filter((r) => r === 'busy')).toEqual(['busy']);
    expect(bigResults[bigResults.length - 1]).toBe('busy');
    expect(await Promise.all(small)).toEqual(small.map(() => 'ran'));
    await Promise.all(holders);
  }, 60_000);

  it('SECURITY: one organisation cannot fill the large-images lane against another organisation', async () => {
    forgetPdfWorkerLaneUse();
    const { maxWaiting } = PDF_WORKER_LANES['images-large'];
    const holder = spin({ lane: 'images-large', caller: 'sign:h', party: 'org:attacker', timeoutMs: 1000 });
    await new Promise((r) => setTimeout(r, 150));
    let theirsRan = 0;
    const theirs = Array.from({ length: maxWaiting }, (_, k) =>
      pid({ lane: 'images-large', caller: `sign:a${k}`, party: 'org:attacker', queueMs: 20_000 }).then(
        () => void theirsRan++,
        (e: unknown) => e,
      ),
    );
    await new Promise((r) => setTimeout(r, 30));
    // Queued, not refused, and served when the running job ends, ahead of everything the first
    // organisation queued.
    await pid({ lane: 'images-large', caller: 'sign:victim', party: 'org:victim', queueMs: 20_000 });
    expect(theirsRan).toBe(0);
    await holder;
    await Promise.all(theirs);
  }, 60_000);

  it('a job held to the longest an image set may run leaves a caller queued at its start served, not refused', async () => {
    forgetPdfWorkerLaneUse();
    // The most any set may declare (image-set.ts), as one job of that time limit that never finishes early.
    const longest = inspectionTimeoutMs(IMAGE_SET_LARGE_MAX_PIXELS);
    expect(longest).toBeLessThan(IMAGE_SET_LARGE_QUEUE_MS);
    expect(inspectionTimeoutMs(IMAGE_SET_SMALL_PIXELS)).toBeLessThan(IMAGE_SET_QUEUE_MS);
    const holder = spin({ lane: 'images-large', caller: 'user:sender', party: 'org:a', timeoutMs: longest });
    await new Promise((r) => setTimeout(r, 50));
    await pid({ lane: 'images-large', caller: 'sign:other', party: 'org:b', queueMs: IMAGE_SET_LARGE_QUEUE_MS });
    expect(((await holder) as PdfWorkerError).reason).toBe('timeout');
  }, 60_000);

  it('a child ended for idling is not handed to a job that arrives before its exit is reported', async () => {
    await pid({ lane: 'images', caller: 'sign:r1' });
    const waiting = await standbyReady();
    // The idle timer fires: the child is told to die, and in the same turn, before its
    // exit or disconnect is reported, a job arrives.
    retirePdfWorkerStandby('images');
    expect(pdfWorkerLaneState('images').standbyPid).toBeNull();
    expect(await pid({ lane: 'images', caller: 'sign:r1' })).not.toBe(waiting);
  }, 30_000);

  it('a job in the lane for large image sets does not hold up the lane for short ones', async () => {
    const large = spin({ lane: 'images-large', caller: 'sign:a', timeoutMs: 1500 });
    await new Promise((r) => setTimeout(r, 150));
    // The large lane has one slot: the next large job waits and is refused...
    expect(await workerReason(pid({ lane: 'images-large', caller: 'sign:b', queueMs: 200 }))).toBe('busy');
    // ...while short jobs go through.
    await pid({ lane: 'images', caller: 'sign:b', queueMs: 300 });
    expect(((await large) as PdfWorkerError).reason).toBe('timeout');
  }, 20_000);
});

describe('SECURITY: whose job gets a main slot', () => {
  // The finding: every main job stood in one line, first come first served,
  // and accounts are free to open. Six of them previewing slow files held
  // both slots and filled the line, so other organisations' uploads were
  // refused as busy and their completed envelopes failed to seal.
  const UPLOAD_MS = DEFAULT_PDF_JOB_TIMEOUT_UPLOAD_MS;
  const QUEUE_MS = DEFAULT_PDF_WORKER_QUEUE_MS;
  /** The fenced seal attempt's wait for a worker (lifecycle.ts). */
  const FENCED_QUEUE_MS = 10_000;

  let stopped = false;
  /** One account that keeps a job of `ms` in the line for as long as the test runs, as `work`. */
  function hammer(caller: string, ms: number, work: 'seal' | 'prepare' = 'prepare'): void {
    void (async () => {
      while (!stopped) {
        try {
          const release = await acquirePdfWorkerSlot(work, caller, QUEUE_MS);
          await new Promise((r) => setTimeout(r, ms));
          release();
        } catch {
          // Refused as busy: it asks again at once.
        }
      }
    })();
  }
  /** How long `caller` waits for a slot, or 'busy'. */
  async function waitFor(work: 'seal' | 'prepare', caller: string, queueMs: number, holdMs = 0): Promise<number | 'busy'> {
    const asked = performance.now();
    try {
      const release = await acquirePdfWorkerSlot(work, caller, queueMs);
      const waited = performance.now() - asked;
      if (holdMs > 0) await new Promise((r) => setTimeout(r, holdMs));
      release();
      return waited;
    } catch (err) {
      expect((err as PdfWorkerError).reason).toBe('busy');
      return 'busy';
    }
  }

  beforeEach(() => {
    restoreEnv();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    stopped = false;
    forgetPdfWorkerSlotUse();
  });
  afterEach(async () => {
    stopped = true;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    vi.useRealTimers();
    restoreEnv();
    expect(pdfWorkerSlotsState()).toEqual({ active: 0, waiting: 0 });
    forgetPdfWorkerSlotUse();
  });

  it.each([2, 3, 4])(
    'six accounts previewing maximal files without pause: another organisation\'s upload waits for one job to end, never for the line (%i slots)',
    async (concurrency) => {
      process.env.PDF_WORKER_CONCURRENCY = String(concurrency);
      for (let i = 0; i < 6; i++) hammer(`attacker-${i}`, UPLOAD_MS);
      // Long enough for every account to have run and to be waiting again.
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      // No seal is waiting, so the seals' slot is lent to them as well.
      expect(pdfWorkerSlotsState().active).toBe(concurrency);
      expect(pdfWorkerSlotsState().waiting).toBeGreaterThanOrEqual(6 - concurrency);

      // Victims arrive at every phase of the running jobs, each a new
      // organisation: the worst case, an instant after a job began, too.
      const waits: Array<number | 'busy'> = [];
      for (let i = 0; i < 40; i++) {
        const victim = waitFor('prepare', `victim-${i}`, QUEUE_MS, 2000);
        await vi.advanceTimersByTimeAsync(UPLOAD_MS + 2000 + 1 + i * 997);
        waits.push(await victim);
      }
      expect(waits).not.toContain('busy');
      // What is left of one running job at most, never the line behind it
      // (six jobs of 30 s). The longest is a victim that asks in the very
      // instant a job begins: a whole job, which is the whole queue wait.
      expect(Math.max(...(waits as number[]))).toBeLessThanOrEqual(UPLOAD_MS);
      expect((waits as number[]).filter((ms) => ms < UPLOAD_MS).length).toBeGreaterThanOrEqual(38);
      // The same organisation coming back is still served: it has used 2 s
      // where every attacker has used minutes.
      await vi.advanceTimersByTimeAsync(137);
      const back = waitFor('prepare', 'victim-0', QUEUE_MS, 2000);
      await vi.advanceTimersByTimeAsync(UPLOAD_MS + 2001);
      expect(await back).toBeLessThan(UPLOAD_MS);
    },
  );

  it('a completed envelope\'s seal, while uploads and previews hold every slot (its own lent to them): the next slot to come free is the seal\'s, whatever the line', async () => {
    process.env.PDF_WORKER_CONCURRENCY = '2';
    for (let i = 0; i < 6; i++) hammer(`attacker-${i}`, UPLOAD_MS);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(pdfWorkerSlotsState()).toEqual({ active: 2, waiting: 4 });
    const waits: Array<number | 'busy'> = [];
    for (let i = 0; i < 20; i++) {
      // The seal, and the check of an older stored copy that runs before it (`forSeal`).
      const seal = waitFor('seal', `victim-${i}`, QUEUE_MS, 3000);
      await vi.advanceTimersByTimeAsync(UPLOAD_MS + 3000 + i * 1777);
      waits.push(await seal);
    }
    // Nothing is taken back from a job that has a slot, so the bound is one
    // job: what is left of the upload or preview that ends first. Never the
    // four in line, none of which gets a slot while the seal waits.
    expect(waits).not.toContain('busy');
    expect(Math.max(...(waits as number[]))).toBeLessThanOrEqual(UPLOAD_MS);
  });

  it('the other way round: seals that hold every slot keep an upload waiting for one seal to end, and no longer', async () => {
    process.env.PDF_WORKER_CONCURRENCY = '2';
    const SEAL_MS = DEFAULT_PDF_JOB_TIMEOUT_SEAL_MS;
    for (let i = 0; i < 6; i++) hammer(`attacker-${i}`, SEAL_MS, 'seal');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(pdfWorkerSlotsState().active).toBe(2);
    const waits: Array<number | 'busy'> = [];
    for (let i = 0; i < 20; i++) {
      // Waiting as long as a seal may run, to measure the wait. (An upload
      // gives up after PDF_WORKER_QUEUE_MS, half a seal's limit: one that
      // asks in the first half of two maximal seals begun together is
      // refused, and its retry is served. SECURITY.md says so.)
      const upload = waitFor('prepare', `victim-${i}`, SEAL_MS, 3000);
      await vi.advanceTimersByTimeAsync(SEAL_MS + 3000 + i * 1777);
      waits.push(await upload);
    }
    expect(waits).not.toContain('busy');
    expect(Math.max(...(waits as number[]))).toBeLessThanOrEqual(SEAL_MS);
  });

  it('among seals too the next worker goes to the organisation that has had least: a victim\'s seal waits for one seal, not six', async () => {
    process.env.PDF_WORKER_CONCURRENCY = '2';
    for (let i = 0; i < 6; i++) hammer(`attacker-${i}`, 20_000, 'seal');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const seal = waitFor('seal', 'victim', QUEUE_MS, 1000);
    await vi.advanceTimersByTimeAsync(QUEUE_MS);
    expect(await seal).toBeLessThanOrEqual(20_000);
  });

  it('the attack as the app runs it (room for the copy first, then a worker): the victim\'s upload and seal both get through', async () => {
    process.env.PDF_WORKER_CONCURRENCY = '2';
    delete process.env.PDF_RESIDENT_BYTES;
    forgetResidentBytesUse();
    const COPY = DEFAULT_PDF_RESIDENT_BYTES / 6; // PDF_MAX_SEAL_BYTES at the defaults
    /** `prepareUploadedPdf`, or a seal's check of a stored copy: how long until it had room and a worker, or 'busy'. */
    const work = async (kind: 'seal' | 'prepare', caller: string, jobMs: number) => {
      const asked = performance.now();
      let lease;
      try {
        lease = await reserveResidentBytes(COPY, QUEUE_MS, { caller, forSeal: kind === 'seal' });
      } catch {
        return 'busy' as const;
      }
      try {
        const release = await acquirePdfWorkerSlot(kind, caller, QUEUE_MS);
        const waited = performance.now() - asked;
        await new Promise((r) => setTimeout(r, jobMs));
        release();
        return waited;
      } catch {
        return 'busy' as const;
      } finally {
        lease.release();
      }
    };
    for (let i = 0; i < 6; i++) {
      void (async () => {
        while (!stopped) await work('prepare', `attacker-${i}`, UPLOAD_MS);
      })();
    }
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 3000);
    // Every byte uploads may have is reserved, by jobs running or in line.
    expect(residentBytesHeld()).toBe(5 * COPY);
    for (let i = 0; i < 12; i++) {
      // A seal's check and its seal: room at once (that reserve is never
      // lent), and the next worker to come free.
      const seal = work('seal', `victim-${i}`, 3000);
      // An upload: room when one of the six lets go, then the next worker.
      const upload = work('prepare', `victim-${i}`, 2000);
      await vi.advanceTimersByTimeAsync(2 * QUEUE_MS + 2000 + i * 1373);
      const sealed = await seal;
      expect(sealed).not.toBe('busy');
      expect(sealed).toBeLessThanOrEqual(UPLOAD_MS);
      const waited = await upload;
      expect(waited).not.toBe('busy');
      expect(waited).toBeLessThanOrEqual(2 * QUEUE_MS);
    }
    stopped = true;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(residentBytesHeld()).toBe(0);
  });

  // What the first version of this got wrong: it kept a slot for each kind
  // and held each organisation to its share whether or not anyone else
  // wanted the slot, so the default two slots ran one seal at a time, and
  // one upload at a time, on a process doing nothing else.
  describe('nothing is kept idle that nobody else is waiting for', () => {
    /** How many jobs of `work` for `caller` are given a slot at once, of `asked`. */
    async function runsAtOnce(work: 'seal' | 'prepare', caller: string, asked: number): Promise<Array<() => void>> {
      const releases: Array<() => void> = [];
      for (let i = 0; i < asked; i++) {
        void acquirePdfWorkerSlot(work, caller, 60_000).then((release) => releases.push(release), () => undefined);
      }
      await vi.advanceTimersByTimeAsync(0);
      return releases;
    }

    it.each([1, 2, 3, 4])('one organisation alone, %i slot(s): its uploads, or its seals, run in every slot', async (concurrency) => {
      process.env.PDF_WORKER_CONCURRENCY = String(concurrency);
      for (const work of ['prepare', 'seal'] as const) {
        const running = await runsAtOnce(work, 'org-a', concurrency + 2);
        expect(running).toHaveLength(concurrency);
        expect(pdfWorkerSlotsState()).toEqual({ active: concurrency, waiting: 2 });
        // And they all finish: the two that waited run as slots come free.
        while (running.length > 0) {
          running.pop()!();
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(pdfWorkerSlotsState()).toEqual({ active: 0, waiting: 0 });
      }
    });

    it('two slots, nothing else running: two completions at once both seal, of one organisation or of two', async () => {
      process.env.PDF_WORKER_CONCURRENCY = '2';
      const a = await acquirePdfWorkerSlot('seal', 'org-a', 150);
      const b = await acquirePdfWorkerSlot('seal', 'org-b', 150);
      a();
      b();
      const same = await runsAtOnce('seal', 'org-a', 2);
      expect(same).toHaveLength(2);
      for (const release of same) release();
    });

    it('a slot lent is not taken back: the kind it is kept for waits for one job to end, and has the first slot that comes free', async () => {
      process.env.PDF_WORKER_CONCURRENCY = '2';
      // Two uploads of one organisation, the second in the seals' slot; a third in line.
      const first = await acquirePdfWorkerSlot('prepare', 'org-a', 60_000);
      await vi.advanceTimersByTimeAsync(10_000);
      const second = await acquirePdfWorkerSlot('prepare', 'org-a', 60_000);
      let third: (() => void) | undefined;
      void acquirePdfWorkerSlot('prepare', 'org-a', 60_000).then((release) => (third = release));
      await vi.advanceTimersByTimeAsync(1000);
      // A seal arrives. It waits: nothing is taken from a job that has a slot.
      let seal: (() => void) | undefined;
      void acquirePdfWorkerSlot('seal', 'org-b', 60_000).then((release) => (seal = release));
      await vi.advanceTimersByTimeAsync(5000);
      expect(seal).toBeUndefined();
      // The first job to end frees a slot: the seal's, not the upload's that asked before it.
      first();
      await vi.advanceTimersByTimeAsync(0);
      expect(seal).toBeDefined();
      expect(third).toBeUndefined();
      // While that seal runs, the upload in line is held to the slot uploads
      // are sure of; once no seal runs or waits, it may have either.
      second();
      await vi.advanceTimersByTimeAsync(0);
      expect(third).toBeDefined();
      seal!();
      third!();
    });

    it('an organisation past its share is given no more once another waits: what comes free is the other\'s, however early the first asked', async () => {
      process.env.PDF_WORKER_CONCURRENCY = '4';
      // Alone, org-a has all four slots (its share, when another wants them, is two of the three uploads can use).
      const mine = await runsAtOnce('prepare', 'org-a', 5);
      expect(mine).toHaveLength(4);
      let other: (() => void) | undefined;
      void acquirePdfWorkerSlot('prepare', 'org-b', 60_000).then((release) => (other = release));
      await vi.advanceTimersByTimeAsync(0);
      expect(pdfWorkerSlotsState()).toEqual({ active: 4, waiting: 2 });
      // One job to wait for, and the slot is org-b's: org-a's fifth asked first.
      mine.pop()!();
      await vi.advanceTimersByTimeAsync(0);
      expect(other).toBeDefined();
      expect(mine).toHaveLength(3);
      // Still past its share with org-b served and nobody else waiting: its fifth runs when the next slot frees.
      mine.pop()!();
      await vi.advanceTimersByTimeAsync(0);
      expect(mine).toHaveLength(3);
      other!();
      for (const release of mine) release();
    });
  });

  it('refuses at once the job of an organisation that already has a full line of its own, and nobody else\'s', async () => {
    process.env.PDF_WORKER_CONCURRENCY = '2';
    const held = await Promise.all([acquirePdfWorkerSlot('prepare', 'org-a', 1000), acquirePdfWorkerSlot('prepare', 'org-a', 1000)]);
    const line = Array.from({ length: PDF_WORKER_MAX_WAITING_PER_ORG }, () =>
      acquirePdfWorkerSlot('prepare', 'org-a', 1000).then((release) => release(), () => 'busy'),
    );
    await expect(acquirePdfWorkerSlot('prepare', 'org-a', 1000)).rejects.toMatchObject({ reason: 'busy' });
    const other = acquirePdfWorkerSlot('prepare', 'org-b', 1000);
    held[0]!();
    // The slot is org-b's, not one of the thirty-two before it.
    (await other)();
    held[1]!();
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all(line);
  });

  it('with one slot there is nothing to keep apart: seals and uploads take turns by who has had least', async () => {
    process.env.PDF_WORKER_CONCURRENCY = '1';
    const first = await acquirePdfWorkerSlot('prepare', 'org-a', 1000);
    const seal = acquirePdfWorkerSlot('seal', 'org-b', 1000);
    await vi.advanceTimersByTimeAsync(500);
    expect(pdfWorkerSlotsState()).toEqual({ active: 1, waiting: 1 });
    first();
    (await seal)();
  });
});

describe('the main slots, with real children', () => {
  beforeEach(() => {
    restoreEnv();
    process.env.PDF_WORKER_MODE = 'process';
    process.env.PDF_WORKER_DIAGNOSTICS = '1';
  });
  afterEach(restoreEnv);

  const spin = (opts: Parameters<typeof runPdfJob>[2]) => runPdfJob('diagnostic', { op: 'spin' }, opts).catch((e: unknown) => e);

  it('SECURITY: accounts that fill the line with slow jobs do not keep another organisation\'s job, or a seal, from a worker', async () => {
    process.env.PDF_WORKER_CONCURRENCY = '2';
    // Two accounts that have been at it a while (accounts nobody has seen
    // are served in the order they ask, like anyone)...
    await Promise.all(['a', 'b'].map((who) => spin({ timeoutMs: 400, caller: `attacker-${who}` })));
    // ...each with jobs that run to their limit, and more waiting behind.
    const slow = ['a', 'b', 'a', 'b'].map((who) => spin({ timeoutMs: 1500, caller: `attacker-${who}`, queueMs: 10_000 }));
    await new Promise((r) => setTimeout(r, 300));
    // A seal waits for the first of the running jobs to end (1.5 s), not
    // for the two in line before it as well (3 s, where it gives up after 2.5 s)...
    const seal = await runPdfJob('diagnostic', { op: 'pid' }, { caller: 'victim', forSeal: true, queueMs: 2500 });
    expect(seal.pid).toEqual(expect.any(Number));
    // ...and so does another organisation's upload.
    const upload = await runPdfJob('diagnostic', { op: 'pid' }, { caller: 'another-org', queueMs: 2500 });
    expect(upload.pid).toEqual(expect.any(Number));
    for (const job of await Promise.all(slow)) expect((job as PdfWorkerError).reason).toBe('timeout');
  }, 30_000);

  it('ordinary use: two jobs of one organisation run at once in two slots, of either kind, and a burst of them all finish', async () => {
    process.env.PDF_WORKER_CONCURRENCY = '2';
    for (const forSeal of [false, true]) {
      const pair = [spin({ timeoutMs: 1200, caller: 'org-a', forSeal }), spin({ timeoutMs: 1200, caller: 'org-a', forSeal })];
      await new Promise((r) => setTimeout(r, 300));
      expect(pdfWorkerSlotsState()).toEqual({ active: 2, waiting: 0 });
      for (const job of await Promise.all(pair)) expect((job as PdfWorkerError).reason).toBe('timeout');
    }
    const jobs = [
      runPdfJob('diagnostic', { op: 'pid' }, { caller: 'org-a' }),
      runPdfJob('diagnostic', { op: 'pid' }, { caller: 'org-a' }),
      runPdfJob('diagnostic', { op: 'pid' }, { caller: 'org-a', forSeal: true }),
      runPdfJob('diagnostic', { op: 'pid' }),
      runPdfJob('diagnostic', { op: 'pid' }),
    ];
    const pids = (await Promise.all(jobs)).map((o) => o.pid);
    expect(new Set(pids).size).toBe(5);
    expect(pdfWorkerSlotsState()).toEqual({ active: 0, waiting: 0 });
  }, 30_000);
});

describe('runPdfJob in inline mode', () => {
  beforeEach(() => {
    restoreEnv();
    process.env.PDF_WORKER_MODE = 'inline';
    process.env.PDF_WORKER_DIAGNOSTICS = '1';
  });
  afterEach(restoreEnv);

  it('runs the handler in this process', async () => {
    const out = await runPdfJob('diagnostic', { op: 'pid' });
    expect(out.pid).toBe(process.pid);
  });

  it('routes child requests to onRequest', async () => {
    const out = await runPdfJob('diagnostic', { op: 'ask', question: 'hi' }, {
      onRequest: async (q) => `${String(q)}!`,
    });
    expect(out.answer).toBe('hi!');
  });

  it('refuses the destructive diagnostics outside a child', async () => {
    const err = await rejection(runPdfJob('diagnostic', { op: 'exit', code: 3 }));
    expect((err as Error).message).toMatch(/only runs in a worker process/);
  });

  it('is refused when NODE_ENV is production', async () => {
    (process.env as Record<string, string>).NODE_ENV = 'production';
    const err = await rejection(runPdfJob('diagnostic', { op: 'pid' }));
    expect(err).toBeInstanceOf(PdfWorkerError);
    expect((err as PdfWorkerError).reason).toBe('unavailable');
    expect((err as Error).message).toBe('PDF_WORKER_MODE=inline is test-only');
  });

  it('is refused outside vitest', async () => {
    delete process.env.VITEST;
    const err = await rejection(runPdfJob('diagnostic', { op: 'pid' }));
    expect(err).toBeInstanceOf(PdfWorkerError);
    expect((err as PdfWorkerError).reason).toBe('unavailable');
  });

  it('gives onRequest failures the same generic message as process mode', async () => {
    const err = await rejection(
      runPdfJob('diagnostic', { op: 'ask', question: 'hi' }, {
        onRequest: async () => {
          throw new Error('parent refused');
        },
      }),
    );
    expect((err as Error).message).toBe('The parent could not answer the PDF job request');
  });

  it('rejects a kind with no registered handler', async () => {
    const err = await rejection(runPdfJob('unregistered' as 'diagnostic', { op: 'pid' }));
    expect((err as Error).message).toMatch(/no PDF job handler is registered for "unregistered"/i);
  });
});

describe('job error serialization', () => {
  it('rebuilds PdfComplexityError with its limit', () => {
    const err = reviveError(serializeError(new PdfComplexityError('parse_objects', 'too many objects')));
    expect(err).toBeInstanceOf(PdfComplexityError);
    expect((err as PdfComplexityError).limit).toBe('parse_objects');
    expect((err as PdfComplexityError).code).toBe('pdf_too_complex');
    expect(err.message).toBe('too many objects');
  });

  it('rebuilds PdfDecodeLimitError with its limit', () => {
    const original = new PdfDecodeLimitError('total', 1024);
    const err = reviveError(serializeError(original));
    expect(err).toBeInstanceOf(PdfDecodeLimitError);
    expect((err as PdfDecodeLimitError).limit).toBe('total');
    expect((err as PdfDecodeLimitError).limitBytes).toBe(1024);
    expect(err.message).toBe(original.message);
  });

  it('rebuilds SealedContentStructureError with its code', () => {
    const err = reviveError(serializeError(new SealedContentStructureError('bad tree')));
    expect(err).toBeInstanceOf(SealedContentStructureError);
    expect((err as SealedContentStructureError).code).toBe('sealed_content_page_tree');
    expect(err.message).toBe('bad tree');
  });

  it('carries the kind of fault a copy check found, when it is one it knows', () => {
    const err = reviveError(serializeError(new SealedContentStructureError('child text', 'draws_differently')));
    expect(err).toBeInstanceOf(SealedContentStructureError);
    expect((err as SealedContentStructureError).copyFault).toBe('draws_differently');
    for (const fault of ['made up', '__proto__', 7]) {
      const other = reviveError({ name: 'SealedContentStructureError', message: 'x', copyFault: fault });
      expect((other as SealedContentStructureError).copyFault).toBeUndefined();
    }
    expect((reviveError(serializeError(new SealedContentStructureError('bad tree'))) as SealedContentStructureError).copyFault).toBeUndefined();
  });

  it('turns a PdfComplexityError with an unknown limit into a plain Error', () => {
    for (const limit of ['bogus', '__proto__', 'constructor', 42]) {
      const err = reviveError({ name: 'PdfComplexityError', message: 'x', limit });
      expect(err.constructor).toBe(Error);
      expect(err.message).toBe('x');
    }
  });

  it('never throws on a malformed error', () => {
    for (const bad of [null, undefined, 'str', 7, {}, { name: 1, message: 'x' }, { name: 'E' }]) {
      const err = reviveError(bad);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toBe('PDF job failed');
    }
  });

  it('turns anything else into a plain Error', () => {
    class Custom extends Error {
      code = 'custom';
    }
    const err = reviveError(serializeError(new Custom('boom')));
    expect(err.constructor).toBe(Error);
    expect(err.message).toBe('boom');
    expect(reviveError(serializeError('a string')).message).toBe('a string');
  });
});

describe('pdfWorkerChildEnv', () => {
  it('keeps only the allowlist', () => {
    const env = pdfWorkerChildEnv({
      NODE_ENV: 'production',
      TZ: 'UTC',
      PATH: '/usr/bin',
      HOME: '/home/x',
      DATABASE_URL: 'postgresql://x',
      PDF_MAX_PAGES: '10',
      PDF_WORKER_DIAGNOSTICS: '1',
      MAX_IMAGE_DIMENSION: '1',
      MAX_IMAGE_PIXELS: '2',
      MAX_SIGNATURE_IMAGE_BYTES: '3',
      SEAL_MAX_IMAGE_PIXELS: '4',
      ENVELOPE_MAX_FIELDS: '5',
      ENVELOPE_MAX_FIELDS_PER_PAGE: '6',
      MAX_UPLOAD_BYTES: '7',
      NODE_OPTIONS: '--require /evil.js',
      PDF_SECRET_X: 'secret',
      PDF_SIGNING_KEY: 'key',
      PDF_API_TOKEN: 'token',
      PDF_STORE_PASSWORD: 'pw',
      PDF_S3_CREDENTIALS: 'creds',
      pdf_lowercase_key: 'not a PDF_ name',
    });
    expect(Object.keys(env).sort()).toEqual(
      [
        'ENVELOPE_MAX_FIELDS',
        'ENVELOPE_MAX_FIELDS_PER_PAGE',
        'MAX_IMAGE_DIMENSION',
        'MAX_IMAGE_PIXELS',
        'MAX_SIGNATURE_IMAGE_BYTES',
        'NODE_ENV',
        'PDF_MAX_PAGES',
        'PDF_WORKER_DIAGNOSTICS',
        'SEAL_MAX_IMAGE_PIXELS',
        'TZ',
      ].sort(),
    );
  });
});

describe('the bundled worker under the permission model', () => {
  const bundle = path.resolve('dist/pdf-worker.cjs');
  let buildError = '';
  let tmp = '';

  beforeAll(() => {
    try {
      execFileSync('npm', ['run', '--silent', 'build:pdf-worker'], { stdio: 'pipe' });
      execFileSync('npm', ['run', '--silent', 'build:pdf-flatten-worker'], { stdio: 'pipe' });
    } catch (err) {
      buildError = String((err as { stderr?: unknown }).stderr ?? err);
    }
    tmp = mkdtempSync(path.join(os.tmpdir(), 'pdf-worker-test-'));
  }, 60_000);
  afterAll(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach((ctx) => {
    restoreEnv();
    if (!existsSync(bundle)) ctx.skip(); // `npm run build:pdf-worker` failed: see buildError
    process.env.PDF_WORKER_MODE = 'process';
    process.env.PDF_WORKER_DIAGNOSTICS = '1';
    process.env.PDF_WORKER_ENTRY = bundle;
  });
  afterEach(restoreEnv);

  it('built the bundle', () => {
    expect(buildError).toBe('');
  });

  it('refuses reads outside the bundle inside the child, and the job completes', async () => {
    const secret = path.join(tmp, 'private.key');
    writeFileSync(secret, 'not for the worker');
    const out = await runPdfJob('diagnostic', { op: 'readFile', path: secret });
    expect(out.readError).toBe('ERR_ACCESS_DENIED');
    expect(out.bytes).toBeUndefined();
  }, 10_000);

  it('still runs ordinary jobs in the sandbox', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    expect(Buffer.from((await runPdfJob('diagnostic', { op: 'echo', bytes })).bytes!)).toEqual(Buffer.from(bytes));
    const out = await runPdfJob('diagnostic', { op: 'ask', question: 'hi' }, { onRequest: async (q) => `${String(q)}!` });
    expect(out.answer).toBe('hi!');
  }, 10_000);

  it('inspects images in the sandbox: a maximal PNG is decompressed in the child while this process keeps turning', async () => {
    const { deflateSync } = await import('node:zlib');
    const { makePng, maximalPng } = await import('../signing/__fixtures__/images');
    // Eight distinct images at the pixel cap (the seal's whole pixel budget) and one that inflates past its size.
    const images = [
      ...Array.from({ length: 8 }, (_, i) => new Uint8Array(maximalPng(`n${i}`))),
      new Uint8Array(makePng({ width: 10, height: 10, idat: deflateSync(Buffer.alloc(4 * 1024 * 1024)) })),
    ];
    let turns = 0;
    let longest = 0;
    let last = performance.now();
    const ticking = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
      turns++;
    }, 1);
    const out = await runPdfJob('inspectImages', { images });
    clearInterval(ticking);
    expect(out.results).toMatchObject([
      ...Array.from({ length: 8 }, () => ({ ok: true, width: 4096, height: 2048 })),
      { ok: false },
    ]);
    // Each comes back as the image to store: a plain 8-bit RGBA PNG.
    for (const result of out.results.slice(0, 8)) {
      expect(result.ok && Buffer.from(result.bytes.subarray(0, 8)).toString('latin1')).toBe('\x89PNG\r\n\x1a\n');
      expect(result.ok && [result.bytes[24], result.bytes[25]]).toEqual([8, 6]);
    }
    // Half a second of inflating, none of it here: run in this process it would be one gap of that length.
    expect(turns).toBeGreaterThan(20);
    expect(longest).toBeLessThan(200);
  }, 20_000);

  it('refuses, in the sandbox and at once, the PNGs pdf-lib\'s decoder cannot be trusted with', async () => {
    const { deflateSync } = await import('node:zlib');
    const { makePng } = await import('../signing/__fixtures__/images');
    const whole = deflateSync(Buffer.alloc((40 * 4 + 1) * 20));
    const badFilter = Buffer.alloc((40 * 4 + 1) * 20);
    badFilter[0] = 9;
    const images = [
      // Image data cut to three bytes: the decoder never returned from this, and a seal died at its time limit.
      makePng({ width: 40, height: 20, idat: whole.subarray(0, 3) }),
      makePng({ width: 40, height: 20, idat: deflateSync(Buffer.alloc((40 * 4 + 1) * 10)) }),
      makePng({ width: 40, height: 20, idat: deflateSync(badFilter) }),
      makePng({ width: 40, height: 20, colorType: 3 }),
      makePng({ width: 40, height: 20 }),
    ].map((png) => new Uint8Array(png));
    const started = Date.now();
    const out = await runPdfJob('inspectImages', { images }, { timeoutMs: 5000 });
    expect(Date.now() - started).toBeLessThan(4000);
    expect(out.results).toMatchObject([{ ok: false }, { ok: false }, { ok: false }, { ok: false }, { ok: true, width: 40, height: 20 }]);
  }, 20_000);

  it('decodes a JPEG in the sandbox and hands back a PNG of its pixels', async () => {
    const { realJpeg } = await import('../signing/__fixtures__/images');
    const out = await runPdfJob('inspectImages', { images: [new Uint8Array(realJpeg())] }, { timeoutMs: 8000 });
    expect(out.results).toMatchObject([{ ok: true, width: 16, height: 12 }]);
    const stored = out.results[0]!;
    expect(stored.ok && Buffer.from(stored.bytes.subarray(1, 4)).toString('latin1')).toBe('PNG');
  }, 20_000);

  it('flattens an upload with the embedded PDFium in the flatten bundle\'s sandbox, without reading files', async () => {
    const { parseCanonicalizeResult } = await import('../pdf/canonical-result');
    const { contentPdf, font, textPdf } = await import('../flatten/__fixtures__/flatten-pdfs');
    const { resolvePdfWorkerEntry } = await import('./entry');
    // The sibling of PDF_WORKER_ENTRY, run under the same permission model.
    expect(resolvePdfWorkerEntry('flatten')).toMatchObject({ file: path.resolve('dist/pdf-flatten-worker.cjs'), sandboxed: true });
    const drawn = parseCanonicalizeResult(await runPdfJob('canonicalize', { bytes: contentPdf('0 g 100 100 200 200 re f') }));
    expect(drawn).toMatchObject({ ok: true, pageCount: 1 });
    const refused = await runPdfJob('canonicalize', { bytes: textPdf(font('Calibri')) });
    expect(refused).toEqual({ ok: false, key: 'unembedded_font', font: 'Calibri', version: expect.any(Number) });
  }, 20_000);

  it('answers the ping smoke jobs in production, with diagnostics off', async () => {
    (process.env as Record<string, string>).NODE_ENV = 'production';
    delete process.env.PDF_WORKER_DIAGNOSTICS;
    expect(await runPdfJob('ping', {})).toBe('pong');
    expect(await runPdfJob('flattenPing', {})).toBe('pong');
  }, 10_000);

  it.skipIf(process.platform !== 'linux')('raises the child\'s oom_score_adj to 1000', async () => {
    const before = new Set(childPids());
    let score = '';
    await runPdfJob('diagnostic', { op: 'ask', question: 'score?' }, {
      onRequest: async () => {
        const pid = childPids().find((p) => !before.has(p));
        score = pid ? readFileSync(`/proc/${pid}/oom_score_adj`, 'utf8').trim() : 'no child';
        return score;
      },
    });
    expect(score).toBe('1000');
  }, 10_000);
});

describe('pdfWorkerExecArgv', () => {
  it('sandboxes a bundled entry: read its own file, write only oom_score_adj', () => {
    const args = pdfWorkerExecArgv({ file: '/app/pdf-worker.cjs', execArgv: [], sandboxed: true }, 512);
    expect(args).toContain('--max-old-space-size=512');
    expect(args.some((a) => a === '--permission' || a === '--experimental-permission')).toBe(true);
    expect(args).toContain('--allow-fs-read=/app/pdf-worker.cjs');
    expect(args).toContain('--allow-fs-write=/proc/self/oom_score_adj');
    expect(args.filter((a) => a.startsWith('--allow-'))).toHaveLength(2);
  });

  it('leaves the tsx source entry unsandboxed', () => {
    const args = pdfWorkerExecArgv({ file: '/src/child.ts', execArgv: ['--import', 'tsx'], sandboxed: false }, 64);
    expect(args).toEqual(['--import', 'tsx', '--max-old-space-size=64']);
  });
});
