import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkFieldPattern, MAX_FIELD_PATTERN_LENGTH, MAX_PATTERNED_VALUE_LENGTH } from './pattern';
import { probeUnitsFor, probeValues } from './pattern-probe';
import {
  FIELD_PATTERN_BUDGET_MS,
  FIELD_PATTERN_CONCURRENCY,
  FIELD_PATTERN_COOLDOWN_MAX_MS,
  FIELD_PATTERN_COOLDOWN_MS,
  FIELD_PATTERN_SAVE_MS,
  FIELD_PATTERN_SLOW_SENDER_CLIENTS,
  FIELD_PATTERN_SLOW_SENDER_CONCURRENCY,
  FIELD_PATTERN_SLOW_SENDER_MS,
  FIELD_PATTERN_WALL_MS,
  PROBE_LENGTHS,
  _resetFieldPatternLimits,
  checkFieldPatternSpeeds,
  evaluateFieldPatterns,
  timeFieldPatterns,
} from './pattern-server';

const P = String.raw;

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
    // A digit after a backslash inside a class is not a backreference.
    '^[\\1-9]+$',
    // Whether a pattern is slow is not decided here: it is measured.
    '^\\d{1,3}(,\\d{3})*$',
    '^(a+)+$',
  ])('accepts %s', (pattern) => {
    expect(checkFieldPattern(pattern)).toEqual({ ok: true });
  });

  it.each([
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

describe('the values a pattern is timed on', () => {
  it('are built from its own classes and literals: each repeated, neighbours alternating, and the pattern\'s shape', () => {
    const units = probeUnitsFor(P`^\d+[ -]?\d+$`);
    expect(units).toEqual(expect.arrayContaining(['1', ' ', '-', '1 ', '1 1']));
    const values = probeValues(units, 64);
    expect(values).toContain(`${'1'.repeat(63)}!`);
    expect(values).toContain('1'.repeat(64));
    expect(values.every((value) => value.length === 64)).toBe(true);
  });

  it('are bounded in number whatever the pattern', () => {
    const everything = Array.from({ length: 60 }, (_, i) => `[${String.fromCharCode(0x21 + i)}x]`).join('').slice(0, MAX_FIELD_PATTERN_LENGTH);
    expect(probeUnitsFor(everything).length).toBeLessThanOrEqual(40);
    expect(probeUnitsFor('').length).toBeGreaterThan(0);
  });
});

// Everyday rules, most of them from a list of patterns people publish for
// these jobs. Several repeat a group that holds a repeat, which a rule over
// the syntax used to refuse; none is slow.
const EVERYDAY = [
  P`^[^@\s]+@[^@\s]+\.[^@\s]+$`, P`^[\w.+-]+@[\w-]+\.[\w.-]+$`, P`^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$`, P`^\S+@\S+\.\S+$`,
  P`^[a-z0-9]+(\.[a-z0-9]+)*@[a-z0-9]+(\.[a-z0-9]+)+$`, P`^[\w-\.]+@([\w-]+\.)+[\w-]{2,4}$`, P`^(?!.*\.\.)[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$`,
  P`^\d{3}-\d{3}-\d{4}$`, P`^\+?1?\s?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}$`, P`^\+?[0-9\s\-()]{7,20}$`, P`^(\+\d{1,3}\s?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}$`,
  P`^\d{5}(-\d{4})?$`, P`^[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}$`, P`^(0[1-9]|1[0-2])/(0[1-9]|[12]\d|3[01])/\d{4}$`, P`^\d{1,2}:\d{2}\s?(AM|PM|am|pm)$`,
  P`^\d{3}-\d{2}-\d{4}$`, P`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`, P`^\d{4} ?\d{4} ?\d{4} ?\d{4}$`, P`^(\d{4}[- ]?){3}\d{4}$`,
  P`^\d{9}$|^\d{3}-\d{2}-\d{4}$`, P`^[A-Za-z ]+$`, P`^[A-Za-z]+ [A-Za-z]+$`, P`^[A-Za-z ]+ [A-Za-z ]+ [A-Za-z ]+$`, P`^[A-Z][a-z]+(?: [A-Z][a-z]+)*$`,
  P`^[A-Za-z]+(?:[ '-][A-Za-z]+)*$`, P`^.{1,100}$`, P`^\S.*\S$`, P`^(Mr|Mrs|Ms|Dr)\.? [A-Za-z]+$`, P`^[a-zA-Z]+(\s[a-zA-Z]+)?$`,
  P`^https?://\S+$`, P`^https?://[^\s/$.?#].[^\s]*$`, P`^https?:\/\/[\w.-]+(?:\.[\w\.-]+)+[\w\-\._~:/?#[\]@!\$&'\(\)\*\+,;=.]+$`,
  P`^\$?\d+(\.\d{2})?$`, P`^\$?\d{1,3}(,\d{3})*(\.\d{2})?$`, P`^-?\d*\.?\d+$`, P`^\d{1,3}(?:,\d{3})*$`, P`^\$\s?\d+(?:,\d{3})*(?:\.\d{2})?$`,
  P`^-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?$`, P`^(?=.*[A-Z])(?=.*\d).{8,}$`, P`^\d+(-\d+)*$`, P`^[\w ]+, [A-Z]{2} \d{5}$`,
  P`^\d{1,5} [\w .]+ (St|Ave|Rd|Blvd|Dr|Ln)\.?$`, P`^\d+\s+\w+\s+\w+$`,
];

// Each takes from a quarter of a second to longer than anyone would wait on
// a 256-character value. The first six look like rules for phone numbers,
// amounts and names: their separators are optional, so the repeats on either
// side share the same digits or letters.
const SLOW = [
  P`^\d+[ -]?\d+[ -]?\d+[ -]?\d+$`,
  P`^\d+,?\d+,?\d+,?\d+(\.\d\d)?$`,
  P`^[A-Za-z]+ ?[A-Za-z]+ ?[A-Za-z]+ ?[A-Za-z]+$`,
  P`^\+?\d+[\s-]?\d+[\s-]?\d+[\s-]?\d+$`,
  P`^(\d+|x)(\d+|x)(\d+|x)(\d+|x)$`,
  P`^\d*(?=\d*\d*\d*x)`,
  P`^\d*\d*\d*\d*x$`,
  P`^[A-Za-z ]+ [A-Za-z ]+ [A-Za-z ]+ [A-Za-z ]+$`,
  P`^.*,.*,.*,.*$`,
  P`^(a+)+$`,
  P`^(a|aa)+$`,
  P`^(a?b?)+$`,
  P`^(\d+\s*)+$`,
  `^${'a?'.repeat(30)}a{30}$`,
];

describe('timing a pattern before it is saved or used', () => {
  afterEach(() => _resetFieldPatternLimits());

  it('finds none of the everyday rules slow', async () => {
    for (const pattern of EVERYDAY) expect(checkFieldPattern(pattern)).toEqual({ ok: true });
    expect(await checkFieldPatternSpeeds(EVERYDAY)).toEqual({ slow: [], untimed: [] });
    const speeds = await timeFieldPatterns(EVERYDAY);
    for (const pattern of EVERYDAY) {
      expect(speeds.get(pattern)!.maxLength).toBe(MAX_PATTERNED_VALUE_LENGTH);
      expect(speeds.get(pattern)!.worstMs).toBeLessThan(FIELD_PATTERN_SAVE_MS);
    }
  });

  it.each(SLOW)('finds %s slow, without running it on this thread', async (pattern) => {
    const cpu = (process as { threadCpuUsage?: () => { user: number; system: number } }).threadCpuUsage;
    const used = () => (typeof cpu === 'function' ? (cpu.call(process).user + cpu.call(process).system) / 1000 : null);
    const before = used();
    const started = performance.now();
    expect(await checkFieldPatternSpeeds([pattern])).toEqual({ slow: [pattern], untimed: [] });
    // Three lengths, each ended by a watchdog at most; nowhere near the
    // seconds or minutes the pattern itself would run.
    expect(performance.now() - started).toBeLessThan(3000);
    const after = used();
    if (before !== null && after !== null) expect(after - before).toBeLessThan(100);
  });

  it('keeps the longest length a slow pattern is still quick at', async () => {
    const speeds = await timeFieldPatterns([P`^\d+[ -]?\d+[ -]?\d+[ -]?\d+$`, P`^(a+)+$`, P`^\d{5}$`]);
    // A phone rule that is slow on 256 digits is quick on any real number.
    expect(speeds.get(P`^\d+[ -]?\d+[ -]?\d+[ -]?\d+$`)!.maxLength).toBe(64);
    // Exponential: slow even at the shortest length timed.
    expect(speeds.get(P`^(a+)+$`)!.maxLength).toBe(0);
    expect(speeds.get(P`^\d{5}$`)!.maxLength).toBe(MAX_PATTERNED_VALUE_LENGTH);
    expect(PROBE_LENGTHS.at(-1)).toBe(MAX_PATTERNED_VALUE_LENGTH);
  });

  it('times a pattern once', async () => {
    await timeFieldPatterns([P`^(a+)+$`]);
    const started = performance.now();
    expect((await timeFieldPatterns([P`^(a+)+$`])).get(P`^(a+)+$`)!.maxLength).toBe(0);
    expect(performance.now() - started).toBeLessThan(10);
  });
});

// Quick enough to be saved (three repeats sharing the digits), and against
// SLOW_VALUE, which is inside the matched length, it backtracks for
// milliseconds before its second branch matches.
const SLOW_MATCHING_PATTERN = '^\\d*\\d*\\d*y|x$';
const SLOW_VALUE = `${'1'.repeat(250)}x`;
// Built to get past the timing: its eight repeats share only `q`, which is
// neither among the first members of its classes nor the last, so no value
// it is timed on is slow. On a run of `q` it does not finish. What the
// timing misses, the limits on the worker are for.
const CATASTROPHIC = {
  pattern: '^[a-cq~]+[n-sq}]+[a-cq~]+[n-sq}]+[a-cq~]+[n-sq}]+[a-cq~]+[n-sq}]+x$',
  value: 'q'.repeat(80),
};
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

  it('holds the patterns the tests below rely on to pass the timing', async () => {
    expect(await checkFieldPatternSpeeds([SLOW_MATCHING_PATTERN, CATASTROPHIC.pattern])).toEqual({ slow: [], untimed: [] });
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
    // 2,000 different patterns, none seen before, are first timed: as send
    // does for an envelope's patterns, so that a signer need not wait for it.
    // On a host with little CPU to spare that takes more than one run, each
    // keeping what it timed.
    const patterns = jobs.map((job) => job.pattern);
    for (let run = 0; run < 10 && (await timeFieldPatterns(patterns)).size < patterns.length; run++);
    const outcome = await evaluateFieldPatterns(jobs);
    expect(outcome.status).toBe('ok');
    // What the patterns cost as the budget counts it: CPU time of the worker
    // where Node reports it, so a busy host does not move it. A watchdog per
    // pattern made this about 250 ms.
    if (outcome.status === 'ok' && cpuMs() !== null) expect(outcome.spentMs).toBeLessThan(FIELD_PATTERN_BUDGET_MS / 5);
  }, 120_000);

  it('counts values of the longest matched length for 2,000 fields as ordinary too', async () => {
    const jobs = Array.from({ length: 2000 }, (_, i) => ({
      pattern: '^[^x]*$',
      value: `${'a'.repeat(MAX_PATTERNED_VALUE_LENGTH)}${i}`.slice(-MAX_PATTERNED_VALUE_LENGTH),
    }));
    const outcome = await evaluateFieldPatterns(jobs);
    expect(outcome.status).toBe('ok');
    if (outcome.status === 'ok' && cpuMs() !== null) expect(outcome.spentMs).toBeLessThan(FIELD_PATTERN_BUDGET_MS / 5);
  });

  it('matches a stored pattern that is slow only against values short enough for it, and passes none unchecked', async () => {
    const phone = P`^\d+[ -]?\d+[ -]?\d+[ -]?\d+$`;
    // A real phone number is checked, and a wrong one refused, as ever.
    expect(await evaluateFieldPatterns([{ pattern: phone, value: '555 123 4567' }])).toMatchObject({ status: 'ok' });
    expect(await evaluateFieldPatterns([{ pattern: phone, value: '555 123 456x' }])).toEqual({ status: 'mismatch', index: 0 });
    // A value long enough to make it slow is not matched, and fails; so
    // does a long value that would have matched.
    const started = performance.now();
    expect(await evaluateFieldPatterns([ORDINARY, { pattern: phone, value: `${'1'.repeat(200)}!` }]))
      .toEqual({ status: 'unmatchable', index: 1, maxLength: 64 });
    expect(await evaluateFieldPatterns([{ pattern: phone, value: '1'.repeat(65) }]))
      .toEqual({ status: 'unmatchable', index: 0, maxLength: 64 });
    expect(performance.now() - started).toBeLessThan(FIELD_PATTERN_WALL_MS);
    // A pattern slow at every length is matched against nothing.
    expect(await evaluateFieldPatterns([{ pattern: P`^(a+)+$`, value: 'aaa' }]))
      .toEqual({ status: 'unmatchable', index: 0, maxLength: 0 });
    // That is the rule's doing, not the signer's: nobody is cooled down.
    const who = { sender: 'sender-u', recipient: 'signer-u', client: 'client-u', envelope: 'env-u' };
    expect(await evaluateFieldPatterns([{ pattern: phone, value: '1'.repeat(200) }], who)).toMatchObject({ status: 'unmatchable' });
    expect(await evaluateFieldPatterns([{ pattern: phone, value: '555 123 4567' }], who)).toMatchObject({ status: 'ok' });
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
  const starve = (opts: { sender?: string; recipient?: string; client?: string; envelope?: string } = {}) =>
    evaluateFieldPatterns([CATASTROPHIC], { ...opts, timeoutMs: 60_000, budgetMs: 60_000, wallMs: 700 });

  it("reports a worker the wall-clock limit ended with its CPU limits unspent as the host's condition", async () => {
    const who = { sender: 'sender-w', recipient: 'signer-w', client: 'client-w', envelope: 'env-w' };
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

  it('cools down the recipient, and the client address for that envelope only, after a submission ran out of time', async () => {
    const slow = { sender: 'sender-c', recipient: 'signer-1', client: '198.51.100.7', envelope: 'env-1' };
    expect(await evaluateFieldPatterns([CATASTROPHIC], slow)).toEqual({ status: 'timeout', index: 0 });
    // No worker is started for their next one.
    expect(await evaluateFieldPatterns([CATASTROPHIC], { ...slow, timeoutMs: 60_000, budgetMs: 60_000, wallMs: 60_000 }))
      .toEqual({ status: 'cooldown' });
    // Nor for the recipient from another address, nor for that address as
    // another recipient of the same envelope.
    expect(await evaluateFieldPatterns([ORDINARY], { ...slow, client: '203.0.113.1' })).toEqual({ status: 'cooldown' });
    expect(await evaluateFieldPatterns([ORDINARY], { ...slow, recipient: 'signer-1b' })).toEqual({ status: 'cooldown' });

    // Everyone else at that address is checked as usual: a colleague signing
    // another sender's envelope, and one signing another of this sender's.
    expect(await evaluateFieldPatterns([ORDINARY], { sender: 'sender-d', recipient: 'colleague', client: '198.51.100.7', envelope: 'env-2' }))
      .toMatchObject({ status: 'ok' });
    expect(await evaluateFieldPatterns([ORDINARY], { sender: 'sender-c', recipient: 'colleague-2', client: '198.51.100.7', envelope: 'env-3' }))
      .toMatchObject({ status: 'ok' });
    // An address with no envelope named is not a key at all.
    expect(await evaluateFieldPatterns([ORDINARY], { sender: 'sender-d', recipient: 'colleague-3', client: '198.51.100.7' }))
      .toMatchObject({ status: 'ok' });
    // Another signer of the same envelope, elsewhere, is checked as usual.
    expect(await evaluateFieldPatterns([ORDINARY], { ...slow, recipient: 'signer-2', client: '203.0.113.2' }))
      .toMatchObject({ status: 'ok' });
    // A mismatch is the signer's own typo and starts no cool-down.
    const typo = { sender: 'sender-c', recipient: 'signer-3', client: '203.0.113.3', envelope: 'env-1' };
    expect(await evaluateFieldPatterns([{ pattern: '^b$', value: 'a' }], typo)).toEqual({ status: 'mismatch', index: 0 });
    expect(await evaluateFieldPatterns([ORDINARY], typo)).toMatchObject({ status: 'ok' });

    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + FIELD_PATTERN_COOLDOWN_MS + 1);
    expect(await evaluateFieldPatterns([ORDINARY], slow)).toMatchObject({ status: 'ok' });
  });

  it('never lets one address keep the others there from signing, however often it runs out of time', async () => {
    const office = '198.51.100.7';
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    // Someone at the address runs out of time again and again, as a new
    // recipient of a new envelope each time (a public form's visitor).
    for (let i = 0; i < 6; i++) {
      expect(await evaluateFieldPatterns([CATASTROPHIC], { sender: 'sender-evil', recipient: `a${i}`, client: office, envelope: `evil-env-${i}` }))
        .toEqual({ status: 'timeout', index: 0 });
      // A colleague, signing something else, is never refused.
      expect(await evaluateFieldPatterns([ORDINARY], { sender: 'sender-innocent', recipient: 'b', client: office, envelope: 'other-env' }))
        .toMatchObject({ status: 'ok' });
      now += 1000;
    }
  });

  it('doubles the cool-down each time the same recipient runs out of time again, up to a ceiling', async () => {
    const slow = { sender: 'sender-e', recipient: 'signer-e', client: 'client-e', envelope: 'env-e' };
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
