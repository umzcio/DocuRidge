/**
 * Tiny formula evaluator for FORMULA fields.
 *
 * Grammar (recursive-descent):
 *   expr   := term   (('+' | '-') term)*
 *   term   := factor (('*' | '/') factor)*
 *   factor := NUMBER | REF | '(' expr ')' | '-' factor
 *   REF    := '{' [^}]+ '}'
 *
 * Refs resolve to a runtime values map. Empty / non-numeric refs produce NaN
 * which makes the whole expression NaN; the caller renders that as "" so the
 * formula displays blank until all dependencies are filled.
 *
 * Strings are NOT supported. Numbers only — multiplication, addition, etc.
 * Comparison / boolean / function calls are not supported. The evaluator is
 * deterministic, has no I/O, no globals, and no `eval` — safe to run on user
 * input on both client and server.
 */

export interface FormulaError { kind: 'parse' | 'eval'; message: string; at?: number }

export type FormulaResult =
  | { ok: true; value: number }
  | { ok: false; error: FormulaError };

/** `pos` and `end`: where the token's text starts and ends (exclusive) in the source, a ref's braces included. */
interface Token { kind: 'num' | 'ref' | 'op' | 'lparen' | 'rparen'; value: string; pos: number; end: number }

/**
 * The longest formula a sender may type, in UTF-16 code units: the
 * builder's limit on its input since formulas began.
 */
export const MAX_TYPED_FORMULA_LENGTH = 2000;

/**
 * The length of a stored field id (a cuid). The builder stores a formula
 * with each reference to one of the envelope's fields, typed by its data
 * label or its builder id, rewritten to this many characters.
 */
export const STORED_FIELD_ID_LENGTH = 25;

/**
 * The longest formula a field may hold as stored, in UTF-16 code units
 * (18,000): what the longest typed formula can become once its references
 * are rewritten to stored ids, the shortest reference (`{a}`, 3
 * characters) growing to STORED_FIELD_ID_LENGTH + 2. So no formula the
 * builder ever stored is longer. A longer one is refused when saved or sent
 * and, wherever one is read (`evaluateFormula`, `formulaReferences`), is
 * treated as one the evaluator refuses: it names nothing and works out to
 * nothing. What reading one field's formula costs is bounded by this,
 * whatever was stored, and an envelope's formulas in all by
 * MAX_ENVELOPE_FORMULA_CHARS (fields/visibility.ts).
 */
export const MAX_FORMULA_LENGTH = (MAX_TYPED_FORMULA_LENGTH / 3) * (STORED_FIELD_ID_LENGTH + 2);

/**
 * One pass over `src`, each character looked at a bounded number of times:
 * a ref's closing brace is found with one forward `indexOf` from its opening
 * brace and the scan resumes after it, so no text is read twice. (A
 * backtracking match per `{`, as the reference readers once used, reads a
 * run of unclosed braces quadratically.)
 */
function tokenize(src: string): Token[] | FormulaError {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }
    if (c === '+' || c === '-' || c === '*' || c === '/') {
      tokens.push({ kind: 'op', value: c, pos: i, end: i + 1 });
      i++;
      continue;
    }
    if (c === '(') { tokens.push({ kind: 'lparen', value: c, pos: i, end: i + 1 }); i++; continue; }
    if (c === ')') { tokens.push({ kind: 'rparen', value: c, pos: i, end: i + 1 }); i++; continue; }
    if (c === '{') {
      const close = src.indexOf('}', i + 1);
      if (close < 0) return { kind: 'parse', message: 'Unclosed { …', at: i };
      const ref = src.slice(i + 1, close).trim();
      if (!ref) return { kind: 'parse', message: 'Empty {} reference', at: i };
      tokens.push({ kind: 'ref', value: ref, pos: i, end: close + 1 });
      i = close + 1;
      continue;
    }
    if ((c >= '0' && c <= '9') || c === '.') {
      let j = i;
      while (j < src.length && (
        (src[j]! >= '0' && src[j]! <= '9') || src[j] === '.'
      )) j++;
      tokens.push({ kind: 'num', value: src.slice(i, j), pos: i, end: j });
      i = j;
      continue;
    }
    return { kind: 'parse', message: `Unexpected character "${c}"`, at: i };
  }
  return tokens;
}

/**
 * The deepest a formula may nest: parentheses and unary minuses, each of
 * which the parser below goes one call deeper for. Far past what anyone
 * writes by hand; it keeps a formula of MAX_FORMULA_LENGTH characters made
 * of nothing but `(` from costing a call per character, and an error thrown
 * from the bottom of that stack.
 */
export const MAX_FORMULA_NESTING = 100;

class Parser {
  private i = 0;
  private depth = 0;
  /** Whether parsing stopped at MAX_FORMULA_NESTING (`formulaReadAsBefore`). */
  nestedTooDeeply = false;
  constructor(private tokens: Token[], private values: Record<string, string>) {}

  private deeper(): void {
    if (++this.depth > MAX_FORMULA_NESTING) {
      this.nestedTooDeeply = true;
      throw new Error('Formula is nested too deeply');
    }
  }

  parseExpr(): number { return this.parseAddSub(); }

  private peek(): Token | undefined { return this.tokens[this.i]; }

  private consume(): Token | undefined { return this.tokens[this.i++]; }

  private parseAddSub(): number {
    let left = this.parseMulDiv();
    while (true) {
      const t = this.peek();
      if (!t || t.kind !== 'op' || (t.value !== '+' && t.value !== '-')) break;
      this.consume();
      const right = this.parseMulDiv();
      left = t.value === '+' ? left + right : left - right;
    }
    return left;
  }

  private parseMulDiv(): number {
    let left = this.parseUnary();
    while (true) {
      const t = this.peek();
      if (!t || t.kind !== 'op' || (t.value !== '*' && t.value !== '/')) break;
      this.consume();
      const right = this.parseUnary();
      left = t.value === '*' ? left * right : left / right;
    }
    return left;
  }

  private parseUnary(): number {
    const t = this.peek();
    if (t && t.kind === 'op' && t.value === '-') {
      this.consume();
      this.deeper();
      const v = -this.parseUnary();
      this.depth--;
      return v;
    }
    return this.parseAtom();
  }

  private parseAtom(): number {
    const t = this.consume();
    if (!t) throw new Error('Unexpected end of expression');
    if (t.kind === 'num') return Number(t.value);
    if (t.kind === 'ref') {
      const v = this.values[t.value];
      if (v === undefined || v === '') return NaN;
      const n = Number(v);
      return Number.isFinite(n) ? n : NaN;
    }
    if (t.kind === 'lparen') {
      this.deeper();
      const v = this.parseExpr();
      this.depth--;
      const close = this.consume();
      if (!close || close.kind !== 'rparen') throw new Error('Expected )');
      return v;
    }
    throw new Error(`Unexpected token "${t.value}"`);
  }

  finished(): boolean { return this.i >= this.tokens.length; }
}

/**
 * `formula`'s tokens as `evaluateFormula` reads them: the text trimmed, then
 * tokenized, with `pos` and `end` counted from `offset`, where the trimmed
 * text starts in `formula`. Or why it refuses to read it: it is longer than
 * MAX_FORMULA_LENGTH, or the tokenizer refuses it. Linear in the formula's
 * length, and never more than MAX_FORMULA_LENGTH of it is looked at.
 */
function readFormula(formula: string): { tokens: Token[]; offset: number } | FormulaError {
  if (formula.length > MAX_FORMULA_LENGTH) {
    return { kind: 'parse', message: `A formula can be at most ${MAX_FORMULA_LENGTH.toLocaleString('en-US')} characters.` };
  }
  const trimmed = formula.trim();
  const tokens = tokenize(trimmed);
  if (!Array.isArray(tokens)) return tokens;
  return { tokens, offset: formula.length - formula.trimStart().length };
}

/**
 * Why `evaluateFormula` refuses to read `formula` at all (too long, or text
 * its tokenizer refuses: an unclosed or empty `{}`, a character it does not
 * know), or null if it reads it. Such a formula never works out to a value
 * and names no field (`formulaReferences`), so it is refused when an
 * envelope is saved or sent (fields/rules.ts). An empty one is not refused
 * here: it names nothing, and a field may hold no formula yet.
 */
export function formulaSyntaxError(formula: string): FormulaError | null {
  const read = readFormula(formula);
  return 'tokens' in read ? null : read;
}

/**
 * The references `evaluateFormula` reads `formula`'s values by: its
 * tokenizer's refs, in order (repeats kept), each trimmed as it trims them.
 * None for a formula it refuses to read (`formulaSyntaxError`), which reads
 * no value. Every reader of a formula's references (visibility, the field
 * rules checked at save and send, the fields loaded for a signing page)
 * takes them from here, so they name exactly what the evaluator reads.
 */
export function formulaReferences(formula: string): string[] {
  const read = readFormula(formula);
  if (!('tokens' in read)) return [];
  const refs: string[] = [];
  for (const t of read.tokens) if (t.kind === 'ref') refs.push(t.value);
  return refs;
}

/**
 * Whether the evaluator before 2026-12-02 read `formula` exactly as this one
 * does: the same references and, for any values, the same result. That
 * release refused to read a formula longer than MAX_FORMULA_LENGTH or
 * nested deeper than MAX_FORMULA_NESTING (the earlier one worked both out),
 * and took a formula's references from its tokenizer (the earlier one took
 * every non-empty `{…}` by a pattern, even in a formula its tokenizer
 * refused). Everything else is unchanged: the same tokenizer and grammar,
 * and on a formula the tokenizer accepts the pattern found the same
 * references. A formula the tokenizer refuses works out to nothing either
 * way, so it is read alike when the pattern found no reference in it.
 * Reads no more than MAX_FORMULA_LENGTH of the text.
 */
export function formulaReadAsBefore(formula: string): boolean {
  if (formula.length > MAX_FORMULA_LENGTH) return false;
  const read = readFormula(formula);
  if (!('tokens' in read)) return !hasPatternReference(formula);
  if (read.tokens.length === 0) return true;
  const parser = new Parser(read.tokens, {});
  try {
    parser.parseExpr();
  } catch {
    // Refused for its grammar: refused before 2026-12-02 too, unless for its depth.
  }
  return !parser.nestedTooDeeply;
}

/**
 * Whether the earlier reference pattern (`/\{([^}]*)\}/g`, each match
 * trimmed, empty ones dropped) finds a reference in `text`. Its matches do
 * not overlap and each runs from a `{` to the first `}` after it, so one
 * forward pass finds them.
 */
function hasPatternReference(text: string): boolean {
  let at = 0;
  for (;;) {
    const open = text.indexOf('{', at);
    if (open < 0) return false;
    const close = text.indexOf('}', open + 1);
    if (close < 0) return false;
    if (text.slice(open + 1, close).trim()) return true;
    at = close + 1;
  }
}

/**
 * `formula` with each reference `{ref}` replaced by `{rename(ref)}` (`ref`
 * trimmed, as `formulaReferences` gives it) and the rest of its text as it
 * was; null if the evaluator refuses to read it (`formulaSyntaxError`).
 * `rename` must return a non-empty name without `}`, so the result reads
 * the same way with the new names.
 */
export function renameFormulaReferences(formula: string, rename: (ref: string) => string): string | null {
  const read = readFormula(formula);
  if (!('tokens' in read)) return null;
  const parts: string[] = [];
  let at = 0;
  for (const t of read.tokens) {
    if (t.kind !== 'ref') continue;
    parts.push(formula.slice(at, read.offset + t.pos), `{${rename(t.value)}}`);
    at = read.offset + t.end;
  }
  parts.push(formula.slice(at));
  return parts.join('');
}

/**
 * Evaluate `formula` with `values` (keyed by reference name).
 * Returns `{ ok: false }` if the formula is syntactically broken or refers
 * to non-numeric data; the caller decides whether to surface this as "" to
 * the recipient or as an error to the sender (in the builder).
 */
export function evaluateFormula(
  formula: string,
  values: Record<string, string>,
): FormulaResult {
  const read = readFormula(formula);
  if (!('tokens' in read)) return { ok: false, error: read };
  const toks = read.tokens;
  // Trimmed, only an empty text has no tokens.
  if (toks.length === 0) return { ok: false, error: { kind: 'parse', message: 'Empty formula' } };
  const parser = new Parser(toks, values);
  try {
    const result = parser.parseExpr();
    if (!parser.finished()) {
      return { ok: false, error: { kind: 'parse', message: 'Unexpected tokens after expression' } };
    }
    if (!Number.isFinite(result)) {
      return { ok: false, error: { kind: 'eval', message: 'Result is not finite (missing or non-numeric reference)' } };
    }
    return { ok: true, value: result };
  } catch (err) {
    return { ok: false, error: { kind: 'parse', message: err instanceof Error ? err.message : String(err) } };
  }
}

/**
 * Format a numeric formula result for stamping. Trims trailing zeros for
 * non-integer results so "100" renders as "100" not "100.0000000000001".
 */
export function formatFormulaValue(n: number): string {
  if (!Number.isFinite(n)) return '';
  if (Number.isInteger(n)) return String(n);
  return Number(n.toFixed(6)).toString();
}
