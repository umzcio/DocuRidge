import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkFieldPattern, MAX_FIELD_PATTERN_LENGTH } from './pattern';
import {
  FIELD_PATTERN_BUDGET_MS,
  FIELD_PATTERN_CONCURRENCY,
  FIELD_PATTERN_COOLDOWN_MS,
  FIELD_PATTERN_SLOW_SENDER_CONCURRENCY,
  FIELD_PATTERN_SLOW_SENDER_MS,
  FIELD_PATTERN_WALL_MS,
  _resetFieldPatternLimits,
  evaluateFieldPatterns,
} from './pattern-server';

describe('checkFieldPattern', () => {
  it.each([
    '^\\d{3}-\\d{4}$',
    '^[A-Z]{2}\\d+$',
    '^(\\+1)?\\d{10}$',
    '^[^@\\s]+@[^@\\s]+\\.[a-z]{2,}$',
    '^(abc)+$',
    '^(?:AL|AK|AZ)$',
    '^\\p{Lu}{2}$',
    '^[(+]\\d+$',
    'a{2}',
    '^\\$\\d+(\\.\\d{2})?$',
  ])('accepts %s', (pattern) => {
    expect(checkFieldPattern(pattern)).toEqual({ ok: true });
  });

  it.each([
    ['^(a+)+$', /nested/i],
    ['^(a*)*$', /nested/i],
    ['^(\\d+){2,}$', /nested/i],
    ['^(?:x\\d*)+$', /nested/i],
    ['^((ab)*c)+$', /nested/i],
    ['^(a|a)*$', /alternat/i],
    ['^(a|aa){1,30}$', /alternat/i],
    ['^(\\u{2,})+$', /nested/i],
    ['^(a)\\1$', /back-?reference/i],
    ['^(?<x>a)\\k<x>$', /back-?reference/i],
    ['^(a', /valid regular expression/i],
    ['x'.repeat(MAX_FIELD_PATTERN_LENGTH + 1), /characters or fewer/i],
  ])('rejects %s', (pattern, reason) => {
    const result = checkFieldPattern(pattern);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(reason);
  });
});

// Passes the save-time screen, and against SLOW_VALUE backtracks for
// milliseconds (cubic in the digits) before its second branch matches.
const SLOW_MATCHING_PATTERN = '^\\d*\\d*\\d*y|x$';
const SLOW_VALUE = `${'1'.repeat(250)}x`;
const CATASTROPHIC = { pattern: '^(a+)+$', value: `${'a'.repeat(60)}!` };
const ORDINARY = { pattern: '^a$', value: 'a' };

// Where this Node reports a thread's CPU time, the budget counts that and
// the tests measure with it, so neither depends on how busy the host is.
const threadCpu = (process as { threadCpuUsage?: () => { user: number; system: number } }).threadCpuUsage;
const cpuMs = (): number | null => {
  if (typeof threadCpu !== 'function') return null;
  const used = threadCpu.call(process);
  return (used.user + used.system) / 1000;
};

/**
 * Run `work` and report how long it took, how much CPU this thread spent
 * meanwhile, and what share of the 10 ms timer ticks due in that time fired.
 */
async function watchThisThread<T>(work: () => Promise<T>) {
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 10);
  const cpuBefore = cpuMs();
  const started = performance.now();
  try {
    const result = await work();
    const elapsed = performance.now() - started;
    const cpuAfter = cpuMs();
    return {
      result,
      elapsed,
      cpu: cpuBefore === null || cpuAfter === null ? null : cpuAfter - cpuBefore,
      tickShare: ticks / Math.max(1, elapsed / 10),
    };
  } finally {
    clearInterval(timer);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  _resetFieldPatternLimits();
});

describe('evaluateFieldPatterns', () => {
  it('passes values that match and names the first that does not', async () => {
    expect(await evaluateFieldPatterns([])).toMatchObject({ status: 'ok' });
    expect(await evaluateFieldPatterns([{ pattern: '^\\d{5}$', value: '59812' }])).toMatchObject({ status: 'ok' });
    expect(await evaluateFieldPatterns([
      { pattern: '^\\d{5}$', value: '59812' },
      { pattern: '^\\d{5}$', value: '5981' },
      { pattern: '^[A-Z]{2}$', value: 'mt' },
    ])).toEqual({ status: 'mismatch', index: 1 });
  });

  it('skips a pattern that does not compile', async () => {
    expect(await evaluateFieldPatterns([
      { pattern: '^(a', value: 'a' },
      { pattern: '^b$', value: 'a' },
    ])).toEqual({ status: 'mismatch', index: 1 });
  });

  it('stops a catastrophic pattern at the per-pattern limit and says which it was', async () => {
    const started = performance.now();
    expect(await evaluateFieldPatterns([{ pattern: '^a+$', value: 'aaa' }, CATASTROPHIC]))
      .toEqual({ status: 'timeout', index: 1 });
    // Short of the wall-clock limit, which would have answered `budget`.
    expect(performance.now() - started).toBeLessThan(FIELD_PATTERN_WALL_MS);
  });

  it('holds the screened pattern the tests below rely on to be slow and to match', async () => {
    expect(checkFieldPattern(SLOW_MATCHING_PATTERN)).toEqual({ ok: true });
    const started = performance.now();
    expect(new RegExp(SLOW_MATCHING_PATTERN).test(SLOW_VALUE)).toBe(true);
    expect(performance.now() - started).toBeGreaterThan(2);
  });

  it('spends one budget on a whole submission, however many slow patterns it holds, on another thread', async () => {
    // Each of these alone is inside the per-pattern limit; 2,000 of them one
    // after another were seconds on the thread that serves every request.
    const jobs = Array.from({ length: 2000 }, () => ({ pattern: SLOW_MATCHING_PATTERN, value: SLOW_VALUE }));
    const watched = await watchThisThread(() => evaluateFieldPatterns(jobs));
    expect(watched.result).toEqual({ status: 'budget' });
    // The hard bound, with room for a loaded host to end the worker late.
    expect(watched.elapsed).toBeLessThan(FIELD_PATTERN_WALL_MS + 1500);
    // This thread ran none of it: it spent a fraction of what the patterns
    // cost (the budget alone is 500 ms of CPU), and its timers kept firing.
    if (watched.cpu !== null) expect(watched.cpu).toBeLessThan(FIELD_PATTERN_BUDGET_MS / 4);
    expect(watched.tickShare).toBeGreaterThan(0.25);
  });

  it('checks 2,000 ordinary patterns for a small part of the budget', async () => {
    const jobs = Array.from({ length: 2000 }, (_, i) => ({ pattern: `^\\d{5}(-${i})?$`, value: '59812' }));
    const outcome = await evaluateFieldPatterns(jobs);
    expect(outcome.status).toBe('ok');
    // What the patterns cost as the budget counts it: CPU time of the worker
    // where Node reports it, so a busy host does not move it. A watchdog per
    // pattern made this about 250 ms.
    if (outcome.status === 'ok' && cpuMs() !== null) expect(outcome.spentMs).toBeLessThan(FIELD_PATTERN_BUDGET_MS / 5);
  });

  it('counts 10,000-character values for 2,000 fields as ordinary too', async () => {
    const jobs = Array.from({ length: 2000 }, (_, i) => ({ pattern: '^[^x]*$', value: 'a'.repeat(9990) + i }));
    const outcome = await evaluateFieldPatterns(jobs);
    expect(outcome.status).toBe('ok');
    if (outcome.status === 'ok' && cpuMs() !== null) expect(outcome.spentMs).toBeLessThan(FIELD_PATTERN_BUDGET_MS / 5);
  });

  it('ends a worker that does not answer by the wall-clock limit', async () => {
    const started = performance.now();
    const outcome = await evaluateFieldPatterns([CATASTROPHIC], { timeoutMs: 60_000, budgetMs: 60_000, wallMs: 300 });
    expect(outcome).toEqual({ status: 'budget' });
    expect(performance.now() - started).toBeLessThan(300 + 1500);
  });

  const hold = (sender?: string) =>
    evaluateFieldPatterns([CATASTROPHIC], { sender, timeoutMs: 60_000, budgetMs: 60_000, wallMs: 700 });

  it('runs a set number at once and refuses a submission that finds no slot in time', async () => {
    const holders = Array.from({ length: FIELD_PATTERN_CONCURRENCY }, (_, i) => hold(`holder-${i}`));
    expect(await evaluateFieldPatterns([ORDINARY], { queueMs: 50 })).toEqual({ status: 'busy' });
    // One that waits gets the slot when a holder is ended.
    expect(await evaluateFieldPatterns([ORDINARY])).toMatchObject({ status: 'ok' });
    expect(await Promise.all(holders)).toEqual(holders.map(() => ({ status: 'budget' })));
  });

  it("gives one sender's patterns one slot, and other senders the rest meanwhile", async () => {
    let held = true;
    const holder = hold('sender-a').finally(() => { held = false; });
    // The same sender's next submission waits behind it, whoever submits it.
    expect(await evaluateFieldPatterns([ORDINARY], { sender: 'sender-a', recipient: 'other-signer', queueMs: 50 }))
      .toEqual({ status: 'busy' });
    // Another sender's runs at once, while the first is still held.
    expect(await evaluateFieldPatterns([ORDINARY], { sender: 'sender-b' })).toMatchObject({ status: 'ok' });
    expect(held).toBe(true);
    // And the same sender's is run once the holder is done, if it waits.
    expect(await evaluateFieldPatterns([ORDINARY], { sender: 'sender-a' })).toMatchObject({ status: 'ok' });
    expect(await holder).toEqual({ status: 'budget' });
  });

  it('refuses a recipient for a few seconds after its submission ran out of time, and nobody else', async () => {
    const slow = { sender: 'sender-c', recipient: 'signer-1' };
    expect(await evaluateFieldPatterns([CATASTROPHIC], slow)).toEqual({ status: 'timeout', index: 0 });
    // No worker is started for the next one.
    expect(await evaluateFieldPatterns([CATASTROPHIC], { ...slow, timeoutMs: 60_000, budgetMs: 60_000, wallMs: 60_000 }))
      .toEqual({ status: 'cooldown' });
    // Another signer of the same sender's envelope is checked as usual.
    expect(await evaluateFieldPatterns([ORDINARY], { sender: 'sender-c', recipient: 'signer-2' }))
      .toMatchObject({ status: 'ok' });
    // A mismatch is the signer's own typo and starts no cool-down.
    const typo = { sender: 'sender-c', recipient: 'signer-3' };
    expect(await evaluateFieldPatterns([{ pattern: '^b$', value: 'a' }], typo)).toEqual({ status: 'mismatch', index: 0 });
    expect(await evaluateFieldPatterns([ORDINARY], typo)).toMatchObject({ status: 'ok' });

    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + FIELD_PATTERN_COOLDOWN_MS + 1);
    expect(await evaluateFieldPatterns([ORDINARY], slow)).toMatchObject({ status: 'ok' });
  });

  it('keeps senders whose patterns ran out of time to a share of the slots, however many they are', async () => {
    const slowSenders = Array.from({ length: FIELD_PATTERN_SLOW_SENDER_CONCURRENCY + 1 }, (_, i) => `slow-sender-${i}`);
    for (const sender of slowSenders) {
      expect(await evaluateFieldPatterns([CATASTROPHIC], { sender })).toEqual({ status: 'timeout', index: 0 });
    }
    const last = slowSenders.pop()!;
    let held = true;
    const holders = Promise.all(slowSenders.map((sender) => hold(sender))).finally(() => { held = false; });
    // Slots are free, but not for one more such sender.
    expect(FIELD_PATTERN_CONCURRENCY).toBeGreaterThan(FIELD_PATTERN_SLOW_SENDER_CONCURRENCY);
    expect(await evaluateFieldPatterns([ORDINARY], { sender: last, queueMs: 50 })).toEqual({ status: 'busy' });
    // A sender with no such record is run at once.
    expect(await evaluateFieldPatterns([ORDINARY], { sender: 'fresh-sender' })).toMatchObject({ status: 'ok' });
    expect(held).toBe(true);
    await holders;

    // The record lapses.
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + FIELD_PATTERN_SLOW_SENDER_MS + 1);
    const others = slowSenders.map((sender) => hold(sender));
    expect(await evaluateFieldPatterns([ORDINARY], { sender: last, queueMs: 50 })).toMatchObject({ status: 'ok' });
    await Promise.all(others);
  });
});
