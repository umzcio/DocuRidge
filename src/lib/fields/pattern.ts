/**
 * Sender-written field validation patterns run against recipient input, so a
 * pattern that backtracks catastrophically (`^(a+)+$`) could stall the single
 * Node process. No pattern is ever run on a thread that serves anything else:
 * the server runs them in a worker inside time limits (pattern-server.ts) and
 * the signing page in a Web Worker it can end (pattern-client.ts).
 *
 * Two things bound what a pattern can cost:
 *
 *   - A value is matched against a pattern only up to
 *     `MAX_PATTERNED_VALUE_LENGTH` characters; a longer one fails the format
 *     rule without being matched. Backtracking cost is a power of the value's
 *     length, and the signer chooses the value, so this is the bound a signer
 *     cannot move. 256 holds what a typed, format-checked field takes (the
 *     longest email address is 254 characters).
 *   - Whether a pattern is slow on a value of that length is measured, not
 *     read off its syntax: when a sender saves a pattern the server times it
 *     against values built from the pattern itself (pattern-probe.ts) and
 *     refuses one that is slow, and a stored pattern is timed the same way
 *     before it is first used. Rules over the syntax both missed slow
 *     patterns (`\d+[ -]?\d+[ -]?\d+[ -]?\d+`, a phone rule, took a second)
 *     and refused fast ones (`^\d{1,3}(,\d{3})*$`).
 *
 * What is checked here, without running anything, is only what makes a
 * pattern unusable whatever it is timed at: its length, whether it compiles,
 * and backreferences, whose cost the timing's values are not built to find.
 *
 * Client-safe: no Node imports.
 */

export const MAX_FIELD_PATTERN_LENGTH = 200;
export const MAX_FIELD_VALUE_LENGTH = 10_000;
/** Longest value that is matched against a pattern at all. */
export const MAX_PATTERNED_VALUE_LENGTH = 256;

/** What a signer is told when a patterned field's value is over the length that is matched. */
export function patternedValueTooLongMessage(fieldLabel: string): string {
  return `${fieldLabel} must be ${MAX_PATTERNED_VALUE_LENGTH} characters or fewer to be checked against its required format.`;
}

/** What a sender is told when a pattern they are saving is measured as slow. */
export function slowPatternMessage(pattern: string): string {
  return `The validation pattern ${pattern} takes too long to check on a long value: it has several repeats that can match the same text. Bound them (for example \\d{1,4} in place of \\d+), or make what stands between them required.`;
}

/** Where a sender is reading a slow-pattern warning, which decides what they can do about it. */
export type SlowPatternContext = 'sent' | 'draft' | 'template';

const SLOW_PATTERN_FIX: Record<SlowPatternContext, string> = {
  sent: "A sent envelope's fields cannot be changed: to fix it, void this envelope and send it again with the rule's repeats bounded, for example \\d{1,4} in place of \\d+.",
  draft: "To fix it before sending, bound the rule's repeats, for example \\d{1,4} in place of \\d+.",
  template: "To fix it, bound the rule's repeats in the template, for example \\d{1,4} in place of \\d+. Envelopes already sent from it cannot be changed: void them and send again.",
};

/**
 * What a sender is told when a pattern already stored on a field (a
 * template's, a clone's) is timed as slow. `where` names the field, its page
 * and its document.
 */
export function slowStoredPatternWarning(where: string, pattern: string, context: SlowPatternContext = 'sent'): string {
  return `The format rule on ${where} (${pattern}) can take too long to check, so a signer who enters a long value there may be refused. ${SLOW_PATTERN_FIX[context]}`;
}

export type FieldPatternCheck = { ok: true } | { ok: false; reason: string };

/** Check what can be checked about a pattern without running it. */
export function checkFieldPattern(pattern: string): FieldPatternCheck {
  if (pattern.length > MAX_FIELD_PATTERN_LENGTH) {
    return { ok: false, reason: `Pattern must be ${MAX_FIELD_PATTERN_LENGTH} characters or fewer.` };
  }
  try {
    new RegExp(pattern);
  } catch {
    return { ok: false, reason: 'Pattern is not a valid regular expression.' };
  }
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '[') {
      // A class holds no backreference; skip to its end.
      i += 1;
      if (pattern[i] === '^') i += 1;
      if (pattern[i] === ']') i += 1;
      while (i < pattern.length && pattern[i] !== ']') i += pattern[i] === '\\' ? 2 : 1;
    } else if (ch === '\\') {
      const next = pattern[i + 1] ?? '';
      if (/[1-9]/.test(next) || (next === 'k' && pattern[i + 2] === '<')) {
        return { ok: false, reason: 'Pattern may not use backreferences.' };
      }
      i += 1;
    }
  }
  return { ok: true };
}

export function isSafeFieldPattern(pattern: string): boolean {
  return checkFieldPattern(pattern).ok;
}
