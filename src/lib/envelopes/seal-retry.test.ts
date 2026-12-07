import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../logger', () => {
  const quiet = () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} });
  return { getLogger: quiet, childLogger: quiet };
});

import { PdfWorkerError } from '../pdf-worker/errors';
import { CanonicalCheckDeferredError } from '../pdf/seal-errors';
import { BUSY_SEAL_RETRY_DELAYS_MS, busySealRetriesPending, clearBusySealRetries, isBusySealFailure, scheduleBusySealRetry } from './seal-retry';

beforeEach(() => {
  vi.useFakeTimers();
  clearBusySealRetries();
});
afterEach(() => {
  clearBusySealRetries();
  vi.useRealTimers();
});

describe('busy seals tried again by themselves', () => {
  it('knows a busy build from every other failure', () => {
    expect(isBusySealFailure(new PdfWorkerError('busy'))).toBe(true);
    expect(isBusySealFailure(new PdfWorkerError('timeout'))).toBe(false);
    expect(isBusySealFailure(new Error('busy'))).toBe(false);
    const deferred = Object.create(CanonicalCheckDeferredError.prototype) as PdfWorkerError;
    expect(isBusySealFailure(deferred)).toBe(false);
  });

  it('runs a try after its wait, one pending at a time, and gives up after the last', async () => {
    let busy = true;
    const run = vi.fn(async () => {
      // As completion does: a try that is busy again schedules the next.
      if (busy) scheduleBusySealRetry('env1', run, Date.now());
    });
    expect(scheduleBusySealRetry('env1', run, Date.now())).toBe(true);
    // A second failure while one is pending adds nothing.
    expect(scheduleBusySealRetry('env1', run, Date.now())).toBe(true);
    for (const delay of BUSY_SEAL_RETRY_DELAYS_MS) {
      expect(busySealRetriesPending()).toEqual(['env1']);
      await vi.advanceTimersByTimeAsync(delay - 1);
      const before = run.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1);
      expect(run.mock.calls.length).toBe(before + 1);
    }
    expect(run).toHaveBeenCalledTimes(BUSY_SEAL_RETRY_DELAYS_MS.length);
    expect(busySealRetriesPending()).toEqual([]);
    busy = false;
  });

  it('stops trying once a try succeeds', async () => {
    const run = vi.fn(async () => undefined);
    scheduleBusySealRetry('env1', run);
    await vi.advanceTimersByTimeAsync(BUSY_SEAL_RETRY_DELAYS_MS[0]!);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
