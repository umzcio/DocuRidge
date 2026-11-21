import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Script, createContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FIELD_PATTERN_WORKER_URL, checkPatternOffThread } from './pattern-client';

const WORKER_FILE = path.join(process.cwd(), 'public', 'field-pattern.worker.js');

/**
 * Stands in for the browser's Worker: runs the real worker file in a vm
 * context and answers on a later tick. A pattern in `hangs` never answers,
 * as one deep in backtracking would not.
 */
class FakeWorker {
  static created: FakeWorker[] = [];
  static hangs = new Set<string>();
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  terminated = false;
  private scope: { onmessage?: (event: { data: unknown }) => void; postMessage: (data: unknown) => void };

  constructor(readonly url: string) {
    FakeWorker.created.push(this);
    this.scope = {
      postMessage: (data) => setTimeout(() => { if (!this.terminated) this.onmessage?.({ data }); }, 0),
    };
    new Script(readFileSync(WORKER_FILE, 'utf8')).runInContext(createContext({ self: this.scope }));
  }

  postMessage(data: { pattern: string }): void {
    if (FakeWorker.hangs.has(data.pattern)) return;
    this.scope.onmessage?.({ data });
  }

  terminate(): void {
    this.terminated = true;
  }
}

// `created` is kept across the tests: the module keeps a worker that answered
// for the next check, so a test may be handed one an earlier test started.
beforeEach(() => {
  FakeWorker.hangs = new Set();
  vi.stubGlobal('Worker', FakeWorker);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('checkPatternOffThread', () => {
  it('answers from the worker file served under the base path, and keeps the worker', async () => {
    expect(await checkPatternOffThread('^\\d{5}$', '59812').result).toBe('match');
    expect(await checkPatternOffThread('^\\d{5}$', '5981').result).toBe('mismatch');
    expect(await checkPatternOffThread('^(a', 'a').result).toBe('invalid');
    expect(FakeWorker.created).toHaveLength(1);
    expect(FakeWorker.created[0]!.url).toBe(FIELD_PATTERN_WORKER_URL);
    expect(FakeWorker.created[0]!.terminated).toBe(false);
  });

  it('ends a pattern that does not answer in time, and does not hold the signer up', async () => {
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

  it('ends the worker when the check is cancelled', async () => {
    FakeWorker.hangs.add('^slow$');
    const check = checkPatternOffThread('^slow$', 'x', 60_000);
    check.cancel();
    expect(await check.result).toBe('unchecked');
    expect(FakeWorker.created.at(-1)!.terminated).toBe(true);
  });

  it('answers unchecked where there is no Worker', async () => {
    // Use up the worker an earlier test left idle.
    FakeWorker.hangs.add('^drain$');
    await checkPatternOffThread('^drain$', 'x', 1).result;
    vi.stubGlobal('Worker', undefined);
    expect(await checkPatternOffThread('^a$', 'a').result).toBe('unchecked');
  });
});
