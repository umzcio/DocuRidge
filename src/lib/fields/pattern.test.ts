import { describe, expect, it } from 'vitest';
import { checkFieldPattern, MAX_FIELD_PATTERN_LENGTH } from './pattern';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import {
  FIELD_PATTERN_BUDGET_MS,
  FIELD_PATTERN_CONCURRENCY,
  FIELD_PATTERN_TIMEOUT_MS,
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

// Passes the save-time screen, and against SLOW_VALUE backtracks for tens of
// milliseconds (cubic in the digits) before its second branch matches.
const SLOW_MATCHING_PATTERN = '^\\d*\\d*\\d*y|x$';
const SLOW_VALUE = `${'1'.repeat(300)}x`;

describe('evaluateFieldPatterns', () => {
  it('passes values that match and names the first that does not', async () => {
    expect(await evaluateFieldPatterns([])).toEqual({ status: 'ok' });
    expect(await evaluateFieldPatterns([{ pattern: '^\\d{5}$', value: '59812' }])).toEqual({ status: 'ok' });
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
    const started = Date.now();
    expect(await evaluateFieldPatterns([
      { pattern: '^a+$', value: 'aaa' },
      { pattern: '^(a+)+$', value: `${'a'.repeat(40)}!` },
    ])).toEqual({ status: 'timeout', index: 1 });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('holds the screened pattern the tests below rely on to be slow and to match', async () => {
    expect(checkFieldPattern(SLOW_MATCHING_PATTERN)).toEqual({ ok: true });
    const started = performance.now();
    expect(new RegExp(SLOW_MATCHING_PATTERN).test(SLOW_VALUE)).toBe(true);
    expect(performance.now() - started).toBeGreaterThan(2);
  });

  it('spends one budget on a whole submission, however many slow patterns it holds', async () => {
    // Each of these alone is inside the per-pattern limit (or is stopped at
    // it); 2,000 of them one after another were about 2,000 limits.
    const jobs = Array.from({ length: 2000 }, () => ({ pattern: SLOW_MATCHING_PATTERN, value: SLOW_VALUE }));
    const loop = monitorEventLoopDelay({ resolution: 5 });
    loop.enable();
    const started = performance.now();
    const outcome = await evaluateFieldPatterns(jobs);
    const elapsed = performance.now() - started;
    loop.disable();
    expect(['budget', 'timeout']).toContain(outcome.status);
    expect(elapsed).toBeLessThan(FIELD_PATTERN_BUDGET_MS + 1000);
    // The calling thread ran none of it: its event loop was never held for
    // even one pattern's limit.
    expect(loop.max / 1e6).toBeLessThan(FIELD_PATTERN_TIMEOUT_MS + 100);
  });

  it('ends a worker that does not answer by the wall-clock limit', async () => {
    const started = performance.now();
    const outcome = await evaluateFieldPatterns(
      [{ pattern: '^(a+)+$', value: `${'a'.repeat(60)}!` }],
      { timeoutMs: 60_000, budgetMs: 60_000, wallMs: 300 },
    );
    expect(outcome).toEqual({ status: 'budget' });
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it('runs a set number at once and refuses a submission that finds no slot in time', async () => {
    const stuck = { pattern: '^(a+)+$', value: `${'a'.repeat(60)}!` };
    const holders = Array.from({ length: FIELD_PATTERN_CONCURRENCY }, () =>
      evaluateFieldPatterns([stuck], { timeoutMs: 60_000, budgetMs: 60_000, wallMs: 600 }));
    expect(await evaluateFieldPatterns([{ pattern: '^a$', value: 'a' }], { queueMs: 50 })).toEqual({ status: 'busy' });
    // One that waits gets the slot when a holder is ended.
    expect(await evaluateFieldPatterns([{ pattern: '^a$', value: 'a' }])).toEqual({ status: 'ok' });
    expect(await Promise.all(holders)).toEqual(holders.map(() => ({ status: 'budget' })));
  });

  it('checks 2,000 ordinary patterns well inside the budget', async () => {
    const jobs = Array.from({ length: 2000 }, (_, i) => ({ pattern: `^\\d{5}(-${i})?$`, value: '59812' }));
    // `ok` is itself the measurement: the worker answers `budget` past it.
    expect(await evaluateFieldPatterns(jobs)).toEqual({ status: 'ok' });
  });
});
