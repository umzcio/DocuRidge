import { describe, it, expect } from 'vitest';
import {
  MAX_FORMULA_LENGTH,
  MAX_FORMULA_NESTING,
  evaluateFormula,
  formatFormulaValue,
  formulaReferences,
  formulaSyntaxError,
  renameFormulaReferences,
} from './eval';

describe('evaluateFormula', () => {
  it('adds two numeric refs', () => {
    expect(evaluateFormula('{a} + {b}', { a: '3', b: '4' })).toEqual({ ok: true, value: 7 });
  });

  it('respects operator precedence', () => {
    expect(evaluateFormula('2 + 3 * 4', {})).toEqual({ ok: true, value: 14 });
  });

  it('honors parentheses', () => {
    expect(evaluateFormula('(2 + 3) * 4', {})).toEqual({ ok: true, value: 20 });
  });

  it('handles unary minus', () => {
    expect(evaluateFormula('-5 + 10', {})).toEqual({ ok: true, value: 5 });
    expect(evaluateFormula('-(2 + 3)', {})).toEqual({ ok: true, value: -5 });
  });

  it('handles decimal arithmetic', () => {
    const r = evaluateFormula('{p} * 0.07', { p: '100' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toBeCloseTo(7);
  });

  it('reports missing refs as not-finite', () => {
    const r = evaluateFormula('{a} + 1', {});
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe('eval');
  });

  it('reports empty-string refs as not-finite', () => {
    const r = evaluateFormula('{a} + 1', { a: '' });
    expect(r.ok).toBe(false);
  });

  it('reports non-numeric refs as not-finite', () => {
    const r = evaluateFormula('{a} + 1', { a: 'hello' });
    expect(r.ok).toBe(false);
  });

  it('rejects unbalanced parens', () => {
    const r = evaluateFormula('(1 + 2', {});
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe('parse');
  });

  it('rejects unknown operators', () => {
    const r = evaluateFormula('1 ^ 2', {});
    expect(r.ok).toBe(false);
  });

  it('does not eval JS', () => {
    // Catches the obvious "naive Function() implementation" footgun.
    const r = evaluateFormula('process.exit(1)', {});
    expect(r.ok).toBe(false);
  });

  it('rejects empty formula', () => {
    expect(evaluateFormula('', {}).ok).toBe(false);
    expect(evaluateFormula('   ', {}).ok).toBe(false);
  });

  it('rejects empty {} ref', () => {
    expect(evaluateFormula('{} + 1', {}).ok).toBe(false);
  });

  it('rejects trailing tokens', () => {
    expect(evaluateFormula('1 + 2 3', {}).ok).toBe(false);
  });
});

describe('formatFormulaValue', () => {
  it('drops trailing fractional zeros for integers', () => {
    expect(formatFormulaValue(7)).toBe('7');
    expect(formatFormulaValue(0)).toBe('0');
  });

  it('preserves meaningful fractional part', () => {
    expect(formatFormulaValue(3.14)).toBe('3.14');
  });

  it('handles negatives', () => {
    expect(formatFormulaValue(-2)).toBe('-2');
    expect(formatFormulaValue(-0.5)).toBe('-0.5');
  });

  it('returns empty string for non-finite', () => {
    expect(formatFormulaValue(NaN)).toBe('');
    expect(formatFormulaValue(Infinity)).toBe('');
  });
});

/** How references were read before: a backtracking match per `{`, quadratic on a run of unclosed ones. */
function legacyRefs(formula: string): string[] {
  const refs: string[] = [];
  for (const m of formula.matchAll(/\{([^}]*)\}/g)) {
    const ref = m[1]!.trim();
    if (ref) refs.push(ref);
  }
  return refs;
}

/** How the builder and clone renamed references before (`{ref}` trimmed, every brace pair). */
function legacyRename(formula: string, rename: (ref: string) => string): string {
  return formula.replace(/\{([^}]+)\}/g, (_m, raw: string) => `{${rename(raw.trim())}}`);
}

/** The keys `evaluateFormula` looks up in its values, each answered with "1". */
function lookups(formula: string): { keys: string[]; ok: boolean } {
  const keys: string[] = [];
  const values = new Proxy({} as Record<string, string>, {
    get: (_t, key) => { keys.push(String(key)); return '1'; },
  });
  return { keys, ok: evaluateFormula(formula, values).ok };
}

/** A small deterministic PRNG, so a failure can be replayed. */
function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('formulaReferences: exactly what the evaluator reads', () => {
  it.each([
    ['{a} + {b}', ['a', 'b']],
    ['{ a } * { a }', ['a', 'a']],
    ['  {a b}  ', ['a b']],
    ['{a{b} + 1', ['a{b']],
    [' {a} ', ['a']],
    // Refused by the tokenizer, so read as nothing (the evaluator reads no value of them).
    ['{'.repeat(2000), []],
    ['{a} + {', []],
    ['{} + {a}', []],
    ['{ } + {a}', []],
    ['{a} $ {b}', []],
    ['{a} + {b}', []],
    ['} {a}', []],
    ['', []],
  ])('%j names %j', (formula, refs) => {
    expect(formulaReferences(formula)).toEqual(refs);
  });

  it('names what the old reading named for every formula the evaluator reads, and nothing for any other, over random text', () => {
    const alphabet = ['{', '}', '{', '}', ' ', '\t', '\n', 'a', 'b', 'id', '1', '.', '+', '-', '*', '/', '(', ')', '$', ' ', 'é', '\u{1F600}'];
    const rand = prng(20261202);
    let readable = 0;
    for (let i = 0; i < 20_000; i++) {
      const length = Math.floor(rand() * 24);
      let formula = '';
      for (let j = 0; j < length; j++) formula += alphabet[Math.floor(rand() * alphabet.length)];
      const refs = formulaReferences(formula);
      const seen = lookups(formula);
      if (formulaSyntaxError(formula) === null) {
        readable++;
        expect(refs, JSON.stringify(formula)).toEqual(legacyRefs(formula));
        // The evaluator looks up only these, and all of them when it works the formula out.
        for (const key of seen.keys) expect(refs, JSON.stringify(formula)).toContain(key);
        if (seen.ok) expect(new Set(seen.keys), JSON.stringify(formula)).toEqual(new Set(refs));
        const rename = (ref: string) => `r${ref.length}`;
        const renamed = renameFormulaReferences(formula, rename);
        expect(renamed, JSON.stringify(formula)).toBe(legacyRename(formula, rename));
        expect(formulaSyntaxError(renamed!)).toBeNull();
        expect(formulaReferences(renamed!)).toEqual(refs.map(rename));
      } else {
        expect(refs, JSON.stringify(formula)).toEqual([]);
        expect(seen, JSON.stringify(formula)).toEqual({ keys: [], ok: false });
        expect(renameFormulaReferences(formula, (r) => r)).toBeNull();
      }
    }
    // Both kinds were tried, many times.
    expect(readable).toBeGreaterThan(2000);
    expect(20_000 - readable).toBeGreaterThan(2000);
  });

  it('keeps the text around the references as it was when renaming them', () => {
    expect(renameFormulaReferences('  ( {a} + { b } ) * 2 ', (r) => r.toUpperCase())).toBe('  ( {A} + {B} ) * 2 ');
    expect(renameFormulaReferences('{a} + {', (r) => r)).toBeNull();
  });

  it(`reads a formula of up to ${MAX_FORMULA_LENGTH} characters, and no longer one`, () => {
    const at = '1+'.repeat(MAX_FORMULA_LENGTH / 2 - 2) + '{a}';
    expect(at.length).toBeLessThanOrEqual(MAX_FORMULA_LENGTH);
    expect(formulaReferences(at)).toEqual(['a']);
    expect(evaluateFormula(at, { a: '1' })).toEqual({ ok: true, value: MAX_FORMULA_LENGTH / 2 - 1 });
    const over = at + ' '.repeat(MAX_FORMULA_LENGTH - at.length + 1);
    expect(over.length).toBe(MAX_FORMULA_LENGTH + 1);
    expect(formulaSyntaxError(over)?.message).toBe(`A formula can be at most ${MAX_FORMULA_LENGTH} characters.`);
    expect(formulaReferences(over)).toEqual([]);
    expect(lookups(over)).toEqual({ keys: [], ok: false });
    expect(renameFormulaReferences(over, (r) => r)).toBeNull();
  });

  it(`works out a formula nested ${MAX_FORMULA_NESTING} deep, and not one deeper`, () => {
    const nest = (n: number) => '('.repeat(n) + '{a}' + ')'.repeat(n);
    expect(evaluateFormula(nest(MAX_FORMULA_NESTING), { a: '2' })).toEqual({ ok: true, value: 2 });
    expect(evaluateFormula(nest(MAX_FORMULA_NESTING + 1), { a: '2' }))
      .toMatchObject({ ok: false, error: { message: 'Formula is nested too deeply' } });
    expect(evaluateFormula('-'.repeat(MAX_FORMULA_NESTING) + '3', {})).toEqual({ ok: true, value: 3 });
    expect(evaluateFormula('-'.repeat(MAX_FORMULA_NESTING + 1) + '3', {}).ok).toBe(false);
    // Depth is how deep, not how many: side by side they are fine.
    expect(evaluateFormula(Array.from({ length: 200 }, () => '(-1)').join('+'), {})).toEqual({ ok: true, value: -200 });
    // Still tokenized, so its references are still named.
    expect(formulaReferences(nest(MAX_FORMULA_NESTING + 1))).toEqual(['a']);
  });
});

describe('SECURITY: reading a formula takes time linear in its length', () => {
  /** One timing of `reps` calls, in ms. */
  function timed(fn: () => unknown, reps: number): number {
    const t0 = performance.now();
    for (let i = 0; i < reps; i++) fn();
    return performance.now() - t0;
  }

  const median = (xs: number[]) => xs.sort((a, b) => a - b)[xs.length >> 1]!;

  /**
   * How much longer reading `make(n)` takes than `make(n / 2)`, for n =
   * MAX_FORMULA_LENGTH, with `read`: medians of timings taken in turn, so a
   * busy machine slows both alike.
   */
  function growth(make: (n: number) => string, read: (formula: string) => unknown): number {
    const half = make(MAX_FORMULA_LENGTH / 2);
    const full = make(MAX_FORMULA_LENGTH);
    // Enough calls that the shorter text takes some milliseconds.
    let reps = 1;
    while (timed(() => read(half), reps) < 4 && reps < 1 << 22) reps *= 2;
    const halves: number[] = [];
    const fulls: number[] = [];
    for (let r = 0; r < 9; r++) {
      halves.push(timed(() => read(half), reps));
      fulls.push(timed(() => read(full), reps));
    }
    return median(fulls) / median(halves);
  }

  const shapes: Array<[string, (n: number) => string]> = [
    ['opening braces only', (n) => '{'.repeat(n)],
    ['unclosed references', (n) => '{a'.repeat(n / 2)],
    ['blank references', (n) => '{ '.repeat(n / 2)],
    ['a run of braces closed at the end', (n) => '{'.repeat(n - 1) + '}'],
    ['many references', (n) => '{a}+'.repeat(n / 4 - 1) + '{a} '],
    ['many numbers', (n) => '1+'.repeat(n / 2 - 1) + '1 '],
  ];

  it.each(shapes)('%s, at the longest a formula may be: doubling the length about doubles the time', (_name, make) => {
    expect(make(MAX_FORMULA_LENGTH).length).toBe(MAX_FORMULA_LENGTH);
    for (const read of [formulaReferences, formulaSyntaxError, (f: string) => renameFormulaReferences(f, (r) => r)]) {
      // Linear: 2; quadratic: 4.
      expect(growth(make, read)).toBeLessThan(3);
    }
  });

  it('would have caught the old reading, which took four times as long', () => {
    expect(growth((n) => '{'.repeat(n), legacyRefs)).toBeGreaterThan(3);
  });
});
