/**
 * Builds the values a field pattern is timed against (pattern-server.ts runs
 * them, in a worker). Whether a pattern backtracks badly cannot be read off
 * its syntax reliably: an optional separator (`\d+[ -]?\d+[ -]?\d+[ -]?\d+`),
 * an alternation or a lookahead each hide repeats that share the same text.
 * So the pattern is measured, on the values most likely to be its worst.
 *
 * Those are made from the pattern itself. Backtracking blows up on a long
 * run of text that several of the pattern's repeats can each take, usually
 * ending in a character that makes the whole match fail. So, for every
 * character class, escape and literal in the pattern: a value that is one of
 * its members repeated; for every two that stand next to each other: their
 * members alternating; the members of all of them in order, repeated (a value
 * shaped like the pattern); and a few values of no pattern in particular.
 * Each is tried as it is and ending in a character the pattern is unlikely
 * to accept.
 *
 * Client-safe: no Node imports.
 */

/** Characters tried as members of a part of the pattern, likeliest first. */
const MEMBERS = (() => {
  let chars = 'a1A ';
  for (let code = 0x21; code <= 0x7e; code++) {
    const ch = String.fromCharCode(code);
    if (!chars.includes(ch)) chars += ch;
  }
  return chars + '\t\néĀ中';
})();

/** Values of no pattern in particular. */
const GENERIC = ['a', '1', ' ', 'a ', 'a1', 'a.', 'a@a.', 'ab', '1,', '1-'];
/** Endings: none, and three a pattern rarely accepts (`.` and `\S` take `!` but `.` not a line break; nothing ordinary takes U+0001). */
export const PROBE_TAILS: readonly string[] = ['', '!', '\n', '\u0001'];
/** Most different repeating units tried for one pattern. */
const MAX_UNITS = 40;

/** The source of each class, escape and literal in the pattern, in order. */
function partsOf(pattern: string): string[] {
  const parts: string[] = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      parts.push(pattern.slice(i, i + 2));
      i += 2;
    } else if (ch === '[') {
      const from = i;
      i += 1;
      if (pattern[i] === '^') i += 1;
      if (pattern[i] === ']') i += 1;
      while (i < pattern.length && pattern[i] !== ']') i += pattern[i] === '\\' ? 2 : 1;
      i += 1;
      parts.push(pattern.slice(from, i));
    } else if (ch === '{') {
      const quantifier = /^\{\d+(,\d*)?\}/.exec(pattern.slice(i));
      if (quantifier) i += quantifier[0].length;
      else {
        parts.push('\\{');
        i += 1;
      }
    } else if (ch === '(') {
      i += 1;
      if (pattern[i] === '?') {
        const head = /^\?(<[A-Za-z_$][\w$]*>|<[=!]|[:=!])/.exec(pattern.slice(i));
        i += head ? head[0].length : 1;
      }
    } else if ('()|^$?*+'.includes(ch)) {
      i += 1;
    } else {
      parts.push(ch === '.' ? '.' : ch.replace(/[\\\]\/}]/, '\\$&'));
      i += 1;
    }
  }
  return parts;
}

// The same parts (`\d`, `[A-Z]`) recur across patterns; their members are kept.
const memberCache = new Map<string, string[]>();
const MEMBER_CACHE_KEPT = 2000;

/**
 * Up to three characters the part matches (the two likeliest and the last
 * of the candidates), or none if it is not a part that matches one character.
 */
function membersOf(source: string): string[] {
  const cache = memberCache;
  const known = cache.get(source);
  if (known) return known;
  if (cache.size >= MEMBER_CACHE_KEPT) cache.clear();
  const members: string[] = [];
  try {
    const one = new RegExp(`^(?:${source})$`);
    let last = '';
    for (const ch of MEMBERS) {
      if (!one.test(ch)) continue;
      if (members.length < 2) members.push(ch);
      else last = ch;
    }
    if (last) members.push(last);
  } catch {
    // An escape that does not stand alone (`\b`, `\1`): no members.
  }
  cache.set(source, members);
  return members;
}

/**
 * The repeating units `pattern` is timed on: never more than `MAX_UNITS`,
 * whatever the pattern. Only single characters are ever matched here, against
 * one part of the pattern at a time, so this is safe on any thread.
 */
export function probeUnitsFor(pattern: string): string[] {
  const each = partsOf(pattern).map(membersOf).filter((m) => m.length > 0);
  const units = new Set<string>();
  const add = (unit: string) => {
    if (unit !== '' && units.size < MAX_UNITS) units.add(unit);
  };
  // One member repeated.
  for (const members of each) for (const member of members) add(member);
  // A value shaped like the pattern.
  add(each.map((members) => members[0]).join(''));
  // Neighbours alternating.
  for (let i = 0; i + 1 < each.length; i++) {
    add(each[i]![0]! + each[i + 1]![0]!);
    if (each[i + 1]![1]) add(each[i]![0]! + each[i + 1]![1]!);
  }
  for (const unit of GENERIC) add(unit);
  return [...units];
}

/** The values, each `length` characters long, that `units` stand for: each unit repeated, with each ending. */
export function probeValues(units: ReadonlyArray<string>, length: number): string[] {
  const values = new Set<string>();
  for (const unit of units) {
    const body = unit.repeat(Math.ceil(length / unit.length));
    for (const tail of PROBE_TAILS) values.add(body.slice(0, Math.max(0, length - tail.length)) + tail);
  }
  return [...values];
}
