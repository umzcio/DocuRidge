import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkFieldPattern, MAX_FIELD_PATTERN_LENGTH, MAX_PATTERNED_VALUE_LENGTH } from './pattern';
import {
  FIELD_PATTERN_BUDGET_MS,
  FIELD_PATTERN_CONCURRENCY,
  FIELD_PATTERN_COOLDOWN_MAX_MS,
  FIELD_PATTERN_COOLDOWN_MS,
  FIELD_PATTERN_SLOW_SENDER_CLIENTS,
  FIELD_PATTERN_TIMEOUT_MS,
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
    // Repeats that can match the same text, few enough to be cheap on a
    // value of the length that is matched.
    '^[A-Za-z ]+ [A-Za-z ]+$',
    '^[A-Za-z ]+ [A-Za-z ]+ [A-Za-z ]+$',
    '[^@\\s]+@[^@\\s]+\\.[a-z]{2,}',
    '^[\\w.+-]+@[\\w-]+\\.[\\w.-]+$',
    '^\\w+\\s*\\w+\\s*\\w+$',
    // Any number of repeats that something between them keeps apart.
    '^[A-Z][a-z]+ [A-Z][a-z]+ [A-Z][a-z]+ [A-Z][a-z]+$',
    '^\\d+-\\d+-\\d+-\\d+$',
    '^[^,]*,[^,]*,[^,]*,[^,]*$',
    // Lookaheads are matched one at a time, not multiplied together.
    '^(?=.*\\d)(?=.*[a-z]).{8,}$',
    '^(https?://)?[\\w.-]+(/[\\w./-]*)?$',
    '^(ab?)+$',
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
    // Four repeats sharing out the same characters, or three retried from
    // every position: a quarter of a second on 256 characters.
    ['^\\d*\\d*\\d*\\d*x$', /adjacent repeats/i],
    ['\\d*\\d*\\d*x', /adjacent repeats/i],
    ['^\\d*\\d*\\d*y|x$', /adjacent repeats/i],
    ['^[A-Za-z ]+ [A-Za-z ]+ [A-Za-z ]+ [A-Za-z ]+$', /adjacent repeats/i],
    ['^.*,.*,.*,.*$', /adjacent repeats/i],
    ['^\\d{0,20}\\d{0,20}\\d{0,20}\\d{0,20}\\d{0,20}x$', /adjacent repeats/i],
    // Optional parts double the ways each: exponential in the pattern.
    [`^${'a?'.repeat(30)}a{30}$`, /adjacent repeats/i],
    ['^(a?b?)+$', /more than one way/i],
    ['^(aa?)+$', /more than one way/i],
    ['^(a?)+$', /more than one way/i],
  ])('rejects %s', (pattern, reason) => {
    const result = checkFieldPattern(pattern);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(reason);
  });

  // The screen estimates; this measures. Each allowed pattern here is run,
  // new, against the value of the matched length that is worst for it.
  it.each([
    ['^[A-Za-z ]+ [A-Za-z ]+ [A-Za-z ]+$', 'a '],
    ['^\\d*\\d*\\d*x$', '1'],
    ['\\d*\\d*x', '1'],
    ['^\\w+\\s*\\w+\\s*\\w+$', 'a'],
    ['[^@\\s]+@[^@\\s]+\\.[a-z]{2,}', 'a.'],
    [`^${'a?'.repeat(15)}a{15}$`, 'a'],
  ])('allows %s, which stays inside the per-pattern limit on the longest value matched', (pattern, unit) => {
    expect(checkFieldPattern(pattern)).toEqual({ ok: true });
    const value = `${unit.repeat(MAX_PATTERNED_VALUE_LENGTH).slice(0, MAX_PATTERNED_VALUE_LENGTH - 1)}!`;
    const cpu = (process as { threadCpuUsage?: () => { user: number; system: number } }).threadCpuUsage;
    const clock = () => {
      if (typeof cpu !== 'function') return performance.now();
      const used = cpu.call(process);
      return (used.user + used.system) / 1000;
    };
    const started = clock();
    new RegExp(pattern).test(value);
    expect(clock() - started).toBeLessThan(FIELD_PATTERN_TIMEOUT_MS);
  });
});

// A pattern as one stored before the screen refused it: against SLOW_VALUE,
// which is inside the matched length, it backtracks for milliseconds (cubic
// in the digits) before its second branch matches.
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

  it('holds the stored pattern the tests below rely on to be slow and to match', async () => {
    expect(checkFieldPattern(SLOW_MATCHING_PATTERN).ok).toBe(false);
    expect(SLOW_VALUE.length).toBeLessThanOrEqual(MAX_PATTERNED_VALUE_LENGTH);
    const started = performance.now();
    expect(new RegExp(SLOW_MATCHING_PATTERN).test(SLOW_VALUE)).toBe(true);
    expect(performance.now() - started).toBeGreaterThan(2);
  });

  it('spends one budget on a whole submission, however many slow patterns it holds, on another thread', async () => {
    // Each of these alone is inside the per-pattern limit; 2,000 of them one
    // after another were seconds on the thread that serves every request.
    const jobs = Array.from({ length: 2000 }, () => ({ pattern: SLOW_MATCHING_PATTERN, value: SLOW_VALUE }));
    const watched = await watchThisThread(() => evaluateFieldPatterns(jobs));
    // Refused either way: out of its CPU budget, or, on a host too busy to
    // give the worker 500 ms of CPU inside the wall-clock limit, as starved.
    expect(['budget', 'starved']).toContain(watched.result.status);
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

  it('counts values of the longest matched length for 2,000 fields as ordinary too', async () => {
    const jobs = Array.from({ length: 2000 }, (_, i) => ({
      pattern: '^[^x]*$',
      value: `${'a'.repeat(MAX_PATTERNED_VALUE_LENGTH)}${i}`.slice(-MAX_PATTERNED_VALUE_LENGTH),
    }));
    const outcome = await evaluateFieldPatterns(jobs);
    expect(outcome.status).toBe('ok');
    if (outcome.status === 'ok' && cpuMs() !== null) expect(outcome.spentMs).toBeLessThan(FIELD_PATTERN_BUDGET_MS / 5);
  });

  it('does not match a value over the matched length: it fails its rule, whatever the pattern', async () => {
    const tooLong = 'a'.repeat(MAX_PATTERNED_VALUE_LENGTH + 1);
    expect(await evaluateFieldPatterns([ORDINARY, { pattern: '^a+$', value: tooLong }])).toEqual({ status: 'mismatch', index: 1 });
    // The pattern a reviewer found: 20 s on 10,000 characters. Not run at all.
    const started = performance.now();
    expect(await evaluateFieldPatterns([{ pattern: '^[A-Za-z ]+ [A-Za-z ]+ [A-Za-z ]+$', value: `${'a '.repeat(4999)}1` }]))
      .toEqual({ status: 'mismatch', index: 0 });
    expect(performance.now() - started).toBeLessThan(FIELD_PATTERN_WALL_MS);
    // And at the longest value that is matched, it is an ordinary pattern.
    const atCap = `${'a '.repeat(MAX_PATTERNED_VALUE_LENGTH).slice(0, MAX_PATTERNED_VALUE_LENGTH - 1)}1`;
    expect(await evaluateFieldPatterns([{ pattern: '^[A-Za-z ]+ [A-Za-z ]+ [A-Za-z ]+$', value: atCap }]))
      .toEqual({ status: 'mismatch', index: 0 });
  });

  // A worker the clock ends with neither CPU limit spent: what a host that
  // gives the worker no CPU looks like from here.
  const starve = (opts: { sender?: string; recipient?: string; client?: string } = {}) =>
    evaluateFieldPatterns([CATASTROPHIC], { ...opts, timeoutMs: 60_000, budgetMs: 60_000, wallMs: 700 });

  it("reports a worker the wall-clock limit ended with its CPU limits unspent as the host's condition", async () => {
    const who = { sender: 'sender-w', recipient: 'signer-w', client: 'client-w' };
    const started = performance.now();
    expect(await evaluateFieldPatterns([CATASTROPHIC], { ...who, timeoutMs: 60_000, budgetMs: 60_000, wallMs: 300 }))
      .toEqual({ status: 'starved' });
    expect(performance.now() - started).toBeLessThan(300 + 1500);
    // Nobody is cooled down for it: the same signer is checked at once.
    expect(await evaluateFieldPatterns([ORDINARY], who)).toMatchObject({ status: 'ok' });
    // Nor is it held against the sender, however many clients meet it.
    for (let i = 0; i < FIELD_PATTERN_SLOW_SENDER_CLIENTS + 1; i++) {
      expect(await evaluateFieldPatterns([CATASTROPHIC], {
        sender: 'sender-w', recipient: `signer-w${i}`, client: `client-w${i}`, timeoutMs: 60_000, budgetMs: 60_000, wallMs: 100,
      })).toEqual({ status: 'starved' });
    }
    const holders = Array.from({ length: FIELD_PATTERN_SLOW_SENDER_CONCURRENCY }, (_, i) => starve({ sender: `other-slow-${i}` }));
    expect(await evaluateFieldPatterns([ORDINARY], { sender: 'sender-w', queueMs: 50 })).toMatchObject({ status: 'ok' });
    await Promise.all(holders);
  });

  it('runs a set number at once and refuses a submission that finds no slot in time', async () => {
    const holders = Array.from({ length: FIELD_PATTERN_CONCURRENCY }, (_, i) => starve({ sender: `holder-${i}` }));
    expect(await evaluateFieldPatterns([ORDINARY], { queueMs: 50 })).toEqual({ status: 'busy' });
    // One that waits gets the slot when a holder is ended.
    expect(await evaluateFieldPatterns([ORDINARY])).toMatchObject({ status: 'ok' });
    expect(await Promise.all(holders)).toEqual(holders.map(() => ({ status: 'starved' })));
  });

  it("gives one sender's patterns one slot, and other senders the rest meanwhile", async () => {
    let held = true;
    const holder = starve({ sender: 'sender-a' }).finally(() => { held = false; });
    // The same sender's next submission waits behind it, whoever submits it.
    expect(await evaluateFieldPatterns([ORDINARY], { sender: 'sender-a', recipient: 'other-signer', queueMs: 50 }))
      .toEqual({ status: 'busy' });
    // Another sender's runs at once, while the first is still held.
    expect(await evaluateFieldPatterns([ORDINARY], { sender: 'sender-b' })).toMatchObject({ status: 'ok' });
    expect(held).toBe(true);
    // And the same sender's is run once the holder is done, if it waits.
    expect(await evaluateFieldPatterns([ORDINARY], { sender: 'sender-a' })).toMatchObject({ status: 'ok' });
    expect(await holder).toEqual({ status: 'starved' });
  });

  it('cools down the recipient and client whose submission ran out of time, and nobody else', async () => {
    const slow = { sender: 'sender-c', recipient: 'signer-1', client: 'client-1' };
    expect(await evaluateFieldPatterns([CATASTROPHIC], slow)).toEqual({ status: 'timeout', index: 0 });
    // No worker is started for their next one.
    expect(await evaluateFieldPatterns([CATASTROPHIC], { ...slow, timeoutMs: 60_000, budgetMs: 60_000, wallMs: 60_000 }))
      .toEqual({ status: 'cooldown' });
    // Nor for the same client as another recipient (a public form makes a
    // new recipient of every submission), nor the recipient from elsewhere.
    expect(await evaluateFieldPatterns([ORDINARY], { sender: 'sender-c', recipient: 'signer-1b', client: 'client-1' }))
      .toEqual({ status: 'cooldown' });
    expect(await evaluateFieldPatterns([ORDINARY], { sender: 'sender-c', recipient: 'signer-1', client: 'client-9' }))
      .toEqual({ status: 'cooldown' });
    // Another signer of the same sender's envelope is checked as usual.
    expect(await evaluateFieldPatterns([ORDINARY], { sender: 'sender-c', recipient: 'signer-2', client: 'client-2' }))
      .toMatchObject({ status: 'ok' });
    // A mismatch is the signer's own typo and starts no cool-down.
    const typo = { sender: 'sender-c', recipient: 'signer-3', client: 'client-3' };
    expect(await evaluateFieldPatterns([{ pattern: '^b$', value: 'a' }], typo)).toEqual({ status: 'mismatch', index: 0 });
    expect(await evaluateFieldPatterns([ORDINARY], typo)).toMatchObject({ status: 'ok' });

    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + FIELD_PATTERN_COOLDOWN_MS + 1);
    expect(await evaluateFieldPatterns([ORDINARY], slow)).toMatchObject({ status: 'ok' });
  });

  it('doubles the cool-down each time the same recipient or client runs out of time again, up to a ceiling', async () => {
    const slow = { sender: 'sender-e', recipient: 'signer-e', client: 'client-e' };
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let wait = FIELD_PATTERN_COOLDOWN_MS;
    for (let strike = 0; strike < 7; strike++) {
      expect(await evaluateFieldPatterns([CATASTROPHIC], slow)).toEqual({ status: 'timeout', index: 0 });
      now += wait - 1;
      expect(await evaluateFieldPatterns([ORDINARY], slow)).toEqual({ status: 'cooldown' });
      now += 2;
      wait = Math.min(FIELD_PATTERN_COOLDOWN_MAX_MS, wait * 2);
    }
    expect(wait).toBe(FIELD_PATTERN_COOLDOWN_MAX_MS);
    clock.mockRestore();
  });

  it('does not count a sender as slow for what one signer sends, however often', async () => {
    const hostile = { sender: 'innocent-sender', recipient: 'hostile-signer', client: 'hostile-client' };
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    for (let i = 0; i < 4; i++) {
      // As a new recipient each time, as a public form's visitor is.
      expect(await evaluateFieldPatterns([CATASTROPHIC], { ...hostile, recipient: `hostile-signer-${i}` }))
        .toEqual({ status: 'timeout', index: 0 });
      now += FIELD_PATTERN_COOLDOWN_MAX_MS + 1;
    }
    // The slots slow senders share are full; the innocent sender is not one of them.
    const holders = Array.from({ length: FIELD_PATTERN_SLOW_SENDER_CONCURRENCY }, (_, i) => `slow-sender-x${i}`);
    for (const sender of holders) {
      for (let c = 0; c < FIELD_PATTERN_SLOW_SENDER_CLIENTS; c++) {
        expect(await evaluateFieldPatterns([CATASTROPHIC], { sender, client: `${sender}-client-${c}` }))
          .toEqual({ status: 'timeout', index: 0 });
      }
    }
    const held = Promise.all(holders.map((sender) => starve({ sender })));
    expect(await evaluateFieldPatterns([ORDINARY], { sender: 'innocent-sender', recipient: 'genuine-signer', client: 'genuine-client', queueMs: 50 }))
      .toMatchObject({ status: 'ok' });
    await held;
  });

  it('keeps senders whose patterns ran out of time for several clients to a share of the slots, however many they are', async () => {
    const slowSenders = Array.from({ length: FIELD_PATTERN_SLOW_SENDER_CONCURRENCY + 1 }, (_, i) => `slow-sender-${i}`);
    for (const sender of slowSenders) {
      for (let c = 0; c < FIELD_PATTERN_SLOW_SENDER_CLIENTS; c++) {
        expect(await evaluateFieldPatterns([CATASTROPHIC], { sender, client: `${sender}-client-${c}` }))
          .toEqual({ status: 'timeout', index: 0 });
      }
    }
    const last = slowSenders.pop()!;
    let held = true;
    const holders = Promise.all(slowSenders.map((sender) => starve({ sender }))).finally(() => { held = false; });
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
    const others = slowSenders.map((sender) => starve({ sender }));
    expect(await evaluateFieldPatterns([ORDINARY], { sender: last, queueMs: 50 })).toMatchObject({ status: 'ok' });
    await Promise.all(others);
  });
});
