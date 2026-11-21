/**
 * Sender-written field validation patterns run against recipient input, so a
 * pattern that backtracks catastrophically (`^(a+)+$`) could stall the single
 * Node process. Patterns are screened when a sender saves them, and none is
 * ever run on a thread that serves anything else: the server runs a
 * submission's patterns in a worker inside one time budget (see
 * pattern-server.ts) and the signing page in a Web Worker it can end (see
 * pattern-client.ts), because patterns stored before this check existed are
 * never re-screened and the screen is an estimate.
 *
 * Two things bound what a pattern can cost, and they are set together:
 *
 *   - A value is matched against a pattern only up to
 *     `MAX_PATTERNED_VALUE_LENGTH` characters; a longer one fails the format
 *     rule without being matched. Backtracking cost is a power of the value's
 *     length, and the signer chooses the value, so this is the bound a signer
 *     cannot move. 256 holds what a typed, format-checked field takes (the
 *     longest email address is 254 characters).
 *   - The screen refuses a pattern it estimates could take more than
 *     `MAX_ESTIMATED_STEPS` backtracking steps on a value of that length.
 *
 * The screen:
 *   - Star height: a group repeated by `*`, `+` or `{n,m}` may not itself
 *     contain a repeat or an alternation, and backreferences are refused. It
 *     has false positives (`([a-z]+\.)+` is refused).
 *   - A group repeated more than a few times may hold at most one optional
 *     part, which nothing else in the group can match: `(a?b?)+` and `(aa?)+`
 *     split a value in exponentially many ways, `(\d{4} ?)+` in one.
 *   - Adjacent repeats that can match the same text (`\d*\d*\d*\d*`,
 *     `[a-z ]+ [a-z ]+ [a-z ]+ [a-z ]+`) multiply: n characters shared out
 *     among k of them is about n^k / k! steps, and a pattern not anchored
 *     with `^` is retried from every position, which counts as one more.
 *     Three such repeats on 256 characters are allowed: the three-word-name
 *     rule `^[A-Za-z ]+ [A-Za-z ]+ [A-Za-z ]+$` takes 1 to 3 ms at worst and
 *     `^\d*\d*\d*x$`, with nothing between its repeats, about 20 ms. Four
 *     take a quarter of a second and are refused. Optional parts in the same
 *     run double the estimate each (`a?a?a?...` against `aaa...`), and a
 *     step of theirs was measured at several times the cost.
 *
 * What two parts "can match" is decided by trying each against a fixed set
 * of probe characters (printable ASCII and a few others), so an overlap only
 * outside that set is missed; the time bounds where patterns run are for
 * that, and for stored patterns.
 *
 * Client-safe: no Node imports.
 */

export const MAX_FIELD_PATTERN_LENGTH = 200;
export const MAX_FIELD_VALUE_LENGTH = 10_000;
/** Longest value that is matched against a pattern at all. */
export const MAX_PATTERNED_VALUE_LENGTH = 256;
/**
 * Most backtracking steps the screen lets a pattern be estimated at, on a
 * value of `MAX_PATTERNED_VALUE_LENGTH`. Just above three overlapping
 * unbounded repeats (256^3 / 3! = 2.8 million: about 20 ms the first time a
 * pattern runs, measured); four are 180 million and 260 ms.
 */
export const MAX_ESTIMATED_STEPS = 3_000_000;
/**
 * How much more a step of a run with optional parts costs than a step of
 * unbounded repeats alone (18 optional parts, 2^18 steps: 16 ms; 20: 65 ms).
 */
const OPTIONAL_STEP_WEIGHT = 8;

/** What a signer is told when a patterned field's value is over the length that is matched. */
export function patternedValueTooLongMessage(fieldLabel: string): string {
  return `${fieldLabel} must be ${MAX_PATTERNED_VALUE_LENGTH} characters or fewer to be checked against its required format.`;
}

export type FieldPatternCheck = { ok: true } | { ok: false; reason: string };

/** A repeat whose count can vary by this much or more is costed as unbounded. */
const WIDE_RANGE = 16;
/** A group repeated more times than this is held to the one-optional-part rule. */
const FEW_REPEATS = 4;

const NESTED = 'Pattern may not repeat a group that contains a repeat (nested quantifiers).';
const REPEATED_ALTERNATION = 'Pattern may not repeat a group that contains alternation (|).';
const REPEATED_OPTIONAL =
  'Pattern may not repeat a group whose parts can match the same text in more than one way (for example (a?b?)+).';
const ADJACENT_REPEATS =
  'Pattern has too many adjacent repeats that can match the same text (for example \\d*\\d*\\d*\\d*). Separate them with a character they cannot match.';

// The characters parts of a pattern are compared on.
const PROBES = (() => {
  let chars = '\t\n\r';
  for (let code = 0x20; code <= 0x7e; code++) chars += String.fromCharCode(code);
  return chars + ' éßĀΩя٣中';
})();

type CharSet = Uint8Array;

/** One matching step of the pattern, groups flattened. `set` is null for a part that matches no character (`^`, `\b`). */
interface Part {
  set: CharSet | null;
  min: number;
  max: number;
  /** Inside a `(...)?`: may be skipped altogether. */
  optional: boolean;
  /** An alternation bar: parts on either side are not adjacent. */
  bar?: true;
}

interface GroupFrame {
  hasRepeat: boolean;
  hasAlternation: boolean;
  /** Index in `parts` of the group's first part. */
  start: number;
  lookaround: boolean;
}

const BOUNDED_QUANTIFIER = /^\{(\d+)(,(\d*))?\}/;

function charSetOf(source: string, cache: Map<string, CharSet>): CharSet {
  const known = cache.get(source);
  if (known) return known;
  const set = new Uint8Array(PROBES.length);
  let one: RegExp | null = null;
  try {
    one = new RegExp(`^(?:${source})$`);
  } catch {
    // Not a part that stands alone: count it as matching everything.
  }
  for (let p = 0; p < PROBES.length; p++) set[p] = !one || one.test(PROBES[p]!) ? 1 : 0;
  cache.set(source, set);
  return set;
}

function intersects(a: CharSet, b: CharSet): boolean {
  for (let p = 0; p < a.length; p++) if (a[p] && b[p]) return true;
  return false;
}

function unionOf(parts: ReadonlyArray<Part>): CharSet | null {
  let out: CharSet | null = null;
  for (const part of parts) {
    if (!part.set) continue;
    out ??= new Uint8Array(PROBES.length);
    for (let p = 0; p < out.length; p++) if (part.set[p]) out[p] = 1;
  }
  return out;
}

const isVariable = (part: Part): boolean => part.optional || part.max > part.min;

/**
 * Whether a group repeated many times splits a value in more than one way:
 * more than one optional part, an optional part something else in the group
 * can match, or nothing in it that must match.
 */
function repeatedGroupIsAmbiguous(inner: ReadonlyArray<Part>): boolean {
  const matching = inner.filter((part) => part.set !== null);
  const variable = matching.filter(isVariable);
  if (variable.length === 0) return false;
  if (variable.length > 1 || variable.length === matching.length) return true;
  const only = variable[0]!;
  return matching.some((part) => part !== only && intersects(part.set!, only.set!));
}

/**
 * The largest estimate of backtracking steps over the pattern's runs of
 * variable parts that can match the same text.
 */
function estimateSteps(parts: ReadonlyArray<Part>, unanchored: boolean): number {
  const n = MAX_PATTERNED_VALUE_LENGTH;
  let worst = 0;
  let run: Part[] = [];
  // A part that must match, and that the run's last member cannot, came since.
  let fenced = false;
  const close = () => {
    if (run.length === 0) return;
    let wide = unanchored ? 1 : 0;
    let steps = 1;
    for (const part of run) {
      const range = part.max - part.min;
      if (range >= WIDE_RANGE) wide += 1;
      else steps *= range + 1 + (part.optional && part.min > 0 ? 1 : 0);
    }
    if (steps > 1) steps *= OPTIONAL_STEP_WEIGHT;
    for (let k = 1; k <= wide; k++) steps *= n / k;
    worst = Math.max(worst, steps);
    run = [];
    fenced = false;
  };
  for (const part of parts) {
    if (part.bar) {
      close();
      continue;
    }
    if (!part.set) continue;
    const last = run[run.length - 1];
    if (isVariable(part)) {
      if (last && (fenced || !intersects(last.set!, part.set))) close();
      run.push(part);
      fenced = false;
    } else if (last && !intersects(last.set!, part.set)) {
      fenced = true;
    }
  }
  close();
  return worst;
}

const checked = new Map<string, FieldPatternCheck>();
const CHECKED_KEPT = 200;

/** Screen a pattern a sender wants to save. The result for a pattern is remembered. */
export function checkFieldPattern(pattern: string): FieldPatternCheck {
  const known = checked.get(pattern);
  if (known) return known;
  const result = screen(pattern);
  if (checked.size >= CHECKED_KEPT) checked.clear();
  checked.set(pattern, result);
  return result;
}

function screen(pattern: string): FieldPatternCheck {
  if (pattern.length > MAX_FIELD_PATTERN_LENGTH) {
    return { ok: false, reason: `Pattern must be ${MAX_FIELD_PATTERN_LENGTH} characters or fewer.` };
  }
  try {
    new RegExp(pattern);
  } catch {
    return { ok: false, reason: 'Pattern is not a valid regular expression.' };
  }

  const sets = new Map<string, CharSet>();
  const parts: Part[] = [];
  // A lookaround consumes nothing, so what it holds is not adjacent to what
  // is around it: each is estimated on its own.
  const lookarounds: Part[][] = [];
  const stack: GroupFrame[] = [{ hasRepeat: false, hasAlternation: false, start: 0, lookaround: false }];
  // Whether every top-level alternative starts with `^`.
  let unanchored = pattern[0] !== '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    let closedGroup: GroupFrame | null = null;
    // The source of the single part read in this turn, if it was one.
    let source: string | null = null;
    let matchesNothing = false;

    if (ch === '\\') {
      const next = pattern[i + 1] ?? '';
      if (/[1-9]/.test(next) || (next === 'k' && pattern[i + 2] === '<')) {
        return { ok: false, reason: 'Pattern may not use backreferences.' };
      }
      source = pattern.slice(i, i + 2);
      matchesNothing = next === 'b' || next === 'B';
      i += 2;
    } else if (ch === '[') {
      const from = i;
      i += 1;
      if (pattern[i] === '^') i += 1;
      if (pattern[i] === ']') i += 1;
      while (i < pattern.length && pattern[i] !== ']') i += pattern[i] === '\\' ? 2 : 1;
      i += 1;
      source = pattern.slice(from, i);
    } else if (ch === '(') {
      const frame: GroupFrame = { hasRepeat: false, hasAlternation: false, start: parts.length, lookaround: false };
      stack.push(frame);
      i += 1;
      if (pattern[i] === '?') {
        const named = /^\?<[A-Za-z_$][\w$]*>/.exec(pattern.slice(i));
        frame.lookaround = !named && /^\?<?[=!]/.test(pattern.slice(i));
        i += named ? named[0].length : pattern[i + 1] === '<' ? 3 : 2;
      }
      continue;
    } else if (ch === ')') {
      closedGroup = stack.pop()!;
      i += 1;
    } else if (ch === '|') {
      stack[stack.length - 1]!.hasAlternation = true;
      parts.push({ set: null, min: 1, max: 1, optional: false, bar: true });
      i += 1;
      if (stack.length === 1 && pattern[i] !== '^') unanchored = true;
      continue;
    } else {
      source = ch;
      matchesNothing = ch === '^' || ch === '$';
      i += 1;
    }

    const { repeats, min, max, length } = readQuantifier(pattern, i);
    i += length;
    const frame = stack[stack.length - 1]!;
    if (closedGroup) {
      if (repeats && closedGroup.hasRepeat) return { ok: false, reason: NESTED };
      if (repeats && closedGroup.hasAlternation) return { ok: false, reason: REPEATED_ALTERNATION };
      frame.hasRepeat ||= closedGroup.hasRepeat;
      frame.hasAlternation ||= closedGroup.hasAlternation;

      const inner = parts.splice(closedGroup.start);
      if (repeats) {
        if (max > FEW_REPEATS && repeatedGroupIsAmbiguous(inner)) return { ok: false, reason: REPEATED_OPTIONAL };
        // From outside, the repeated group is one repeat of whatever it holds.
        parts.push({ set: unionOf(inner), min, max, optional: false });
      } else if (closedGroup.lookaround) {
        lookarounds.push(inner);
      } else if (min === 0) {
        if (!inner.some((part) => part.bar || isVariable(part))) {
          parts.push({ set: unionOf(inner), min: 0, max: 1, optional: false });
        } else {
          for (const part of inner) parts.push(part.bar ? part : { ...part, optional: true });
        }
      } else {
        parts.push(...inner);
      }
    } else if (source !== null) {
      parts.push({ set: matchesNothing ? null : charSetOf(source, sets), min, max, optional: false });
    }
    frame.hasRepeat ||= repeats;
  }
  for (const sequence of [parts, ...lookarounds]) {
    if (estimateSteps(sequence, unanchored) > MAX_ESTIMATED_STEPS) return { ok: false, reason: ADJACENT_REPEATS };
  }
  return { ok: true };
}

export function isSafeFieldPattern(pattern: string): boolean {
  return checkFieldPattern(pattern).ok;
}

function readQuantifier(
  pattern: string,
  at: number,
): { repeats: boolean; min: number; max: number; length: number } {
  const ch = pattern[at];
  let min = 1;
  let max = 1;
  let length = 0;
  if (ch === '*' || ch === '+') {
    min = ch === '*' ? 0 : 1;
    max = Infinity;
    length = 1;
  } else if (ch === '?') {
    min = 0;
    length = 1;
  } else if (ch === '{') {
    const m = BOUNDED_QUANTIFIER.exec(pattern.slice(at));
    if (m) {
      min = Number(m[1]);
      max = m[2] ? (m[3] ? Number(m[3]) : Infinity) : min;
      length = m[0].length;
    }
  }
  if (length > 0 && pattern[at + length] === '?') length += 1;
  return { repeats: max > 1, min, max, length };
}
