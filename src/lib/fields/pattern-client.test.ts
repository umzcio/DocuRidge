import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Script, createContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FIELD_PATTERN_WORKER_URL, _resetPatternWorker, checkPatternOffThread } from './pattern-client';

const WORKER_FILE = path.join(process.cwd(), 'public', 'field-pattern.worker.js');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Stands in for the browser's Worker: "fetches" the real worker file for
 * `loadMs`, then runs it in a vm context and delivers its messages on a
 * later tick. A pattern in `hangs` never answers, as one deep in
 * backtracking would not; with `fails`, the file does not load.
 */
class FakeWorker {
  static created: FakeWorker[] = [];
  static hangs = new Set<string>();
  static loadMs = 0;
  static fails = false;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  terminated = false;
  posted: Array<{ pattern: string }> = [];
  private scope: { onmessage?: (event: { data: unknown }) => void; postMessage: (data: unknown) => void };

  constructor(readonly url: string) {
    FakeWorker.created.push(this);
    this.scope = {
      postMessage: (data) => setTimeout(() => { if (!this.terminated) this.onmessage?.({ data }); }, 0),
    };
    const fails = FakeWorker.fails;
    setTimeout(() => {
      if (this.terminated) return;
      if (fails) this.onerror?.();
      else new Script(readFileSync(WORKER_FILE, 'utf8')).runInContext(createContext({ self: this.scope }));
    }, FakeWorker.loadMs);
  }

  postMessage(data: { pattern: string }): void {
    this.posted.push(data);
    if (FakeWorker.hangs.has(data.pattern)) return;
    this.scope.onmessage?.({ data });
  }

  terminate(): void {
    this.terminated = true;
  }
}

beforeEach(() => {
  FakeWorker.created = [];
  FakeWorker.hangs = new Set();
  FakeWorker.loadMs = 0;
  FakeWorker.fails = false;
  vi.stubGlobal('Worker', FakeWorker);
});

afterEach(() => {
  _resetPatternWorker();
  vi.unstubAllGlobals();
});

describe('checkPatternOffThread', () => {
  it('answers from the worker file served under the base path, and keeps one worker', async () => {
    expect(await checkPatternOffThread('^\\d{5}$', '59812').result).toBe('match');
    expect(await checkPatternOffThread('^\\d{5}$', '5981').result).toBe('mismatch');
    expect(await checkPatternOffThread('^(a', 'a').result).toBe('invalid');
    expect(FakeWorker.created).toHaveLength(1);
    expect(FakeWorker.created[0]!.url).toBe(FIELD_PATTERN_WORKER_URL);
    expect(FakeWorker.created[0]!.terminated).toBe(false);
  });

  it('times the match from when the worker is ready, not from when its file was asked for', async () => {
    // The file takes longer to arrive than a match may run.
    FakeWorker.loadMs = 150;
    expect(await checkPatternOffThread('^\\d{5}$', '59812', 50).result).toBe('match');
    expect(FakeWorker.created).toHaveLength(1);
  });

  it('gives up on a worker that is slow to load without ending it, and uses it once it is ready', async () => {
    FakeWorker.loadMs = 150;
    // Each keystroke: the last check is cancelled and a new one made.
    for (const value of ['5', '59', '598']) {
      const check = checkPatternOffThread('^\\d{5}$', value, 50, 20);
      await sleep(5);
      check.cancel();
      expect(await check.result).toBe('unchecked');
    }
    expect(await checkPatternOffThread('^\\d{5}$', '5981', 50, 20).result).toBe('unchecked');
    expect(FakeWorker.created).toHaveLength(1);
    expect(FakeWorker.created[0]!.terminated).toBe(false);
    // Nothing was posted to it for the checks that gave up.
    await sleep(200);
    expect(FakeWorker.created[0]!.posted).toHaveLength(0);
    expect(await checkPatternOffThread('^\\d{5}$', '59812', 50, 20).result).toBe('match');
    expect(FakeWorker.created).toHaveLength(1);
  });

  it('ends a match that does not answer in time, and does not hold the signer up', async () => {
    FakeWorker.hangs.add('^\\d*\\d*\\d*\\d*\\d*\\d*x$');
    const started = Date.now();
    expect(await checkPatternOffThread('^\\d*\\d*\\d*\\d*\\d*\\d*x$', '1'.repeat(60), 50).result).toBe('unchecked');
    expect(Date.now() - started).toBeLessThan(1000);
    const stuck = FakeWorker.created.at(-1)!;
    expect(stuck.terminated).toBe(true);
    // The next check starts a new worker rather than waiting on the old one.
    expect(await checkPatternOffThread('^a$', 'a').result).toBe('match');
    expect(FakeWorker.created.at(-1)).not.toBe(stuck);
  });

  it('ends the worker when a check is cancelled mid-match', async () => {
    expect(await checkPatternOffThread('^a$', 'a').result).toBe('match');
    FakeWorker.hangs.add('^slow$');
    const check = checkPatternOffThread('^slow$', 'x', 60_000);
    check.cancel();
    expect(await check.result).toBe('unchecked');
    expect(FakeWorker.created.at(-1)!.terminated).toBe(true);
  });

  it('stops asking for a worker file that does not load', async () => {
    FakeWorker.fails = true;
    expect(await checkPatternOffThread('^a$', 'a').result).toBe('unchecked');
    expect(await checkPatternOffThread('^a$', 'a').result).toBe('unchecked');
    expect(await checkPatternOffThread('^a$', 'a').result).toBe('unchecked');
    expect(FakeWorker.created).toHaveLength(1);
  });

  it('answers unchecked where there is no Worker', async () => {
    vi.stubGlobal('Worker', undefined);
    expect(await checkPatternOffThread('^a$', 'a').result).toBe('unchecked');
  });
});
