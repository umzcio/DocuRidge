/**
 * Does a configured secret look like the output of a random generator?
 *
 * One rule set for every place that accepts the four secrets: the container
 * entrypoint (scripts/boot-secrets.ts, before migrations and bootstrap) and
 * `getEnv()`. Length alone is not a test: `.env.example` once wrote each
 * secret as an empty value followed by a same-line comment, Docker Compose
 * passed the comment text on as the value, and all four comments were long
 * enough. A deployment that copied the template then signed tokens with text
 * anyone can read in the repository.
 *
 * The main test is positive, not a list of bad words. A value is scored by
 * a few small models of how people type secrets (English-like words, runs
 * and keyboard walks, a pattern repeated), and refused when one of them
 * predicts it far better than chance would. "Far better" is `patternBits`: a
 * model must make the value 2^40 times more likely than a uniform draw from
 * the value's own alphabet. For a value that really is such a draw, the
 * chance of that is below 2^-40 per model whatever the models are (Markov's
 * inequality on the likelihood ratio), so across all of them a random secret
 * is refused less than once in 10^9 times, by construction and not by
 * tuning. The models only decide how much typed text gets caught.
 *
 * There is deliberately no switch to accept a refused value. The remedy is
 * always available (empty the line and one is generated), and a secret a
 * person composed is one another person can guess. Passphrases of random
 * dictionary words are refused too: use the generators the docs name.
 *
 * No dependencies and no Node APIs: this module is bundled into the
 * entrypoint helper and must stay cheap to import anywhere.
 */

export interface SecretSpec {
  name: string;
  /** Shortest accepted value, in characters. */
  minLength: number;
  /** Fewest distinct characters accepted. */
  minDistinct: number;
  /**
   * How much better than chance a typing model must predict a value before
   * the value is refused, in bits (see typedPattern).
   */
  patternBits: number;
  /** Random bytes behind a value the entrypoint generates (base64url). */
  generatedBytes: number;
}

// minDistinct: a cheap floor under the models below. A random 32-digit hex
// string has fewer than 6 distinct digits about once in 10^12 draws, 48
// random decimal digits about as rarely, and a random 16-digit hex string
// fewer than 5 about once in 10^6.
// patternBits: 40 puts a wrongly refused random secret below once in 10^9
// (37 models x 4 x 2^-40). The bootstrap token gets 24, below once in 10^5
// by the same bound and far rarer in practice: it is shorter, so typed text
// has less room to show itself, and a wrongly refused token costs nothing
// (it guards only the one-time /setup, and a new one replaces it at once).
export const SECRET_SPECS: readonly SecretSpec[] = [
  { name: 'SESSION_SECRET', minLength: 32, minDistinct: 6, patternBits: 40, generatedBytes: 32 },
  { name: 'JWS_SIGNING_TOKEN_SECRET', minLength: 32, minDistinct: 6, patternBits: 40, generatedBytes: 32 },
  { name: 'JWS_RESET_TOKEN_SECRET', minLength: 32, minDistinct: 6, patternBits: 40, generatedBytes: 32 },
  { name: 'BOOTSTRAP_TOKEN', minLength: 16, minDistinct: 5, patternBits: 24, generatedBytes: 24 },
];

export const SECRET_NAMES: readonly string[] = SECRET_SPECS.map((s) => s.name);

/**
 * Every value a template in this repository has ever given one of the four
 * secrets (or a password), as the container received it. Public, so never a
 * secret. The general rules catch each of them too; the list stays so that a
 * template value is refused even if a rule is later relaxed. Add to it when a
 * template changes; never remove.
 */
export const SHIPPED_TEMPLATE_TEXT: readonly string[] = [
  // .env.example up to 2026-11: Compose turned each comment into the value.
  '# 32-byte random base64 — server-side session signing',
  '# 32-byte random base64 — signs recipient signing tokens',
  '# 32-byte random base64 — signs password-reset/email-verify tokens',
  '# auto-generated on first boot if blank',
  // .env.e2e.example up to 2026-11.
  'e2e-session-secret-not-real-0000000000',
  'e2e-signing-secret-not-real-000000000',
  'e2e-reset-secret-not-real-00000000000',
  'e2e-bootstrap-token-not-real',
  'e2e-only-not-a-real-secret',
  // POSTGRES_PASSWORD in .env.example.
  'change-me-in-real-deploy',
];

function normalise(value: string): string {
  return value.trim().replace(/^#\s*/, '').toLowerCase();
}

const SHIPPED_NORMALISED = new Set(SHIPPED_TEMPLATE_TEXT.map(normalise));

/** Printable ASCII: what each model spreads its "anything else" share over. */
const ANY_CHAR_BITS = Math.log2(95);

/**
 * The alphabets secret generators draw from, smallest first. A value is
 * compared with a uniform draw from the smallest one that holds it, so a
 * value really drawn from that alphabet or any larger one keeps the bound.
 * Anything else counts as base64's 64 symbols.
 */
const ALPHABETS: readonly (readonly [RegExp, number])[] = [
  [/^[0-9]+$/, 10],
  [/^[0-9a-f]+$/, 16],
  [/^[0-9A-F]+$/, 16],
  // A UUID, or several.
  [/^[0-9a-f-]+$/, 17],
  [/^[0-9A-F-]+$/, 17],
  [/^[0-9a-fA-F]+$/, 22],
  [/^[a-z]+$/, 26],
  [/^[A-Z]+$/, 26],
  [/^[A-Z2-7]+$/, 32],
  [/^[a-z2-7]+$/, 32],
  [/^[a-z0-9]+$/, 36],
  [/^[A-Z0-9]+$/, 36],
  [/^[a-zA-Z]+$/, 52],
  [/^[a-zA-Z0-9]+$/, 62],
];

/** Bits of a uniform draw of this value from its alphabet. */
function chanceBits(value: string): number {
  const size = ALPHABETS.find(([shape]) => shape.test(value))?.[1] ?? 64;
  return value.length * Math.log2(size);
}

// ── Model 1: words ─────────────────────────────────────────────────────────
// Letters follow English letter frequencies, leaning towards the pairs
// English is mostly made of; characters come in the stretches typed text has
// (a word, a separator, a number that counts up or repeats).

const LETTER_FREQUENCY: Record<string, number> = {
  e: 12.7, t: 9.1, a: 8.2, o: 7.5, i: 7.0, n: 6.7, s: 6.3, h: 6.1, r: 6.0, d: 4.3, l: 4.0, c: 2.8, u: 2.8,
  m: 2.4, w: 2.4, f: 2.2, g: 2.0, y: 2.0, p: 1.9, b: 1.5, v: 1.0, k: 0.8, j: 0.15, x: 0.15, q: 0.1, z: 0.07,
};
const LETTERS = Object.keys(LETTER_FREQUENCY);
const COMMON_PAIRS = new Set(
  (
    'th he in er an re on at en nd ti es or te of ed is it al ar st to nt ng se ha as ou io le ve co me de hi ri ' +
    'ro ic ne ea ra ce li ch ll be ma si om ur ca el ta la ns di fo ho pe ec pr no ct us ac ot il tr ly nc et ut ' +
    'ss so rs un lo wa ge ie wh ee wi em ad ol rt po we na ul ni ts mo ow pa im mi ai sh'
  ).split(' '),
);
/** How much likelier a common pair's second letter is than its plain frequency says. */
const COMMON_PAIR_WEIGHT = 6;

/** LETTER_BITS[previous letter, or '' at the start of a word][letter] = bits to name the letter. */
const LETTER_BITS: Record<string, Record<string, number>> = {};
for (const previous of ['', ...LETTERS]) {
  const weight = (letter: string) =>
    LETTER_FREQUENCY[letter]! * (COMMON_PAIRS.has(previous + letter) ? COMMON_PAIR_WEIGHT : 1);
  const total = LETTERS.reduce((sum, letter) => sum + weight(letter), 0);
  LETTER_BITS[previous] = Object.fromEntries(LETTERS.map((letter) => [letter, -Math.log2(weight(letter) / total)]));
}

type CharClass = 'lower' | 'upper' | 'digit' | 'separator' | 'other';

function classOf(char: string): CharClass {
  if (char >= 'a' && char <= 'z') return 'lower';
  if (char >= 'A' && char <= 'Z') return 'upper';
  if (char >= '0' && char <= '9') return 'digit';
  return char === '-' || char === '_' || char === '.' ? 'separator' : 'other';
}

type ClassTable = Record<CharClass | 'start', Record<CharClass, number>>;

/** Chance of each class given the one before ('start' for the first character). Rows sum to 1. */
const CLASS_AFTER: ClassTable = {
  start: { lower: 0.5, upper: 0.3, digit: 0.15, separator: 0.02, other: 0.03 },
  lower: { lower: 0.82, upper: 0.04, digit: 0.03, separator: 0.1, other: 0.01 },
  upper: { lower: 0.5, upper: 0.4, digit: 0.04, separator: 0.05, other: 0.01 },
  digit: { lower: 0.1, upper: 0.07, digit: 0.7, separator: 0.12, other: 0.01 },
  separator: { lower: 0.6, upper: 0.2, digit: 0.18, separator: 0.01, other: 0.01 },
  other: { lower: 0.4, upper: 0.2, digit: 0.2, separator: 0.1, other: 0.1 },
};

/** The same for wordsRunTogetherLikeThis: a capital is common after a small letter and starts a word. */
const CLASS_AFTER_CAMEL: ClassTable = {
  ...CLASS_AFTER,
  lower: { lower: 0.72, upper: 0.16, digit: 0.05, separator: 0.06, other: 0.01 },
  upper: { lower: 0.85, upper: 0.08, digit: 0.03, separator: 0.03, other: 0.01 },
};

function swapCase(value: string): string {
  return value.replace(/[a-zA-Z]/g, (c) => (c >= 'a' ? c.toUpperCase() : c.toLowerCase()));
}

/** Three spellings of typed words: small letters, CAPITALS (the first with cases swapped), camelCase. */
const WORD_MODELS: readonly ((value: string) => number)[] = [
  (value) => wordsBits(value, CLASS_AFTER, false),
  (value) => wordsBits(swapCase(value), CLASS_AFTER, false),
  (value) => wordsBits(value, CLASS_AFTER_CAMEL, true),
];

function wordsBits(value: string, classAfter: ClassTable, capitalStartsWord: boolean): number {
  let bits = 0;
  let previousClass: CharClass | 'start' = 'start';
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    const cls = classOf(char);
    bits -= Math.log2(classAfter[previousClass][cls]);
    if (cls === 'lower' || cls === 'upper') {
      const letter = char.toLowerCase();
      const inWord =
        (previousClass === 'lower' || previousClass === 'upper') &&
        !(capitalStartsWord && cls === 'upper' && previousClass === 'lower');
      const before = inWord ? value[i - 1]!.toLowerCase() : '';
      bits += LETTER_BITS[before]![letter]!;
    } else if (cls === 'digit') {
      // After a digit: the next one up (45%), the same again (15%), the one
      // below (10%), and 3% for each of the ten.
      const step = previousClass === 'digit' ? (Number(char) - Number(value[i - 1]) + 10) % 10 : -1;
      bits -= Math.log2(0.03 + (step === 1 ? 0.45 : step === 0 ? 0.15 : step === 9 ? 0.1 : previousClass === 'digit' ? 0 : 0.07));
    } else if (cls === 'separator') {
      bits += Math.log2(3);
    } else {
      // 95 printable characters less 62 letters and digits and 3 separators.
      bits += Math.log2(30);
    }
    previousClass = cls;
  }
  return bits;
}

// ── Model 2: runs ──────────────────────────────────────────────────────────
// Each character is the one before it, or its neighbour in some ordering
// (character codes: "abcd", "4321"; the keyboard: "qwerty", "asdf"), and a
// run mostly keeps going the way it was going.

const KEYBOARD = '1234567890qwertyuiopasdfghjklzxcvbnm';
const ORDERINGS: readonly ((char: string) => number | undefined)[] = [
  (char) => char.charCodeAt(0),
  (char) => {
    const at = KEYBOARD.indexOf(char.toLowerCase());
    return at < 0 ? undefined : at;
  },
];

function runBits(value: string, position: (char: string) => number | undefined): number {
  const stepBetween = (from: string, to: string): number | undefined => {
    if (from === to) return 0;
    const a = position(from);
    const b = position(to);
    return a !== undefined && b !== undefined && Math.abs(b - a) === 1 ? b - a : undefined;
  };
  let bits = ANY_CHAR_BITS;
  let previousStep: number | undefined;
  for (let i = 1; i < value.length; i++) {
    const step = stepBetween(value[i - 1]!, value[i]!);
    // 90% on the three continuations: 80/5/5 when the run has a direction,
    // 30 each when it has none. 10% spread over every character.
    let chance = 0.1 / 95;
    if (step !== undefined) chance += previousStep === undefined ? 0.3 : step === previousStep ? 0.8 : 0.05;
    bits -= Math.log2(chance);
    previousStep = step;
  }
  return bits;
}

// ── Model 3: repeats ───────────────────────────────────────────────────────
// After the first `period` characters, each one copies the character
// `period` places back ("abc123abc123…", one word typed three times).

const MAX_PERIOD = 32;

function repeatBits(value: string, period: number): number {
  let bits = period * ANY_CHAR_BITS;
  for (let i = period; i < value.length; i++) {
    bits -= Math.log2(value[i] === value[i - period] ? 0.9 + 0.1 / 95 : 0.1 / 95);
  }
  return bits;
}

/**
 * Which model, if any, predicts `value` at least `patternBits` better than a
 * uniform draw from its alphabet. Models: 3 for words + 2 for runs + up to
 * 32 repeats = 37, so a truly random value is named here with probability
 * under 37 x 2^-patternBits (and 4 times that for padded base64, whose last
 * character carries 4 bits, not 6).
 */
export function typedPattern(value: string, patternBits: number): 'words' | 'run' | 'repeat' | null {
  const margins = patternMargins(value);
  if (margins.words >= patternBits) return 'words';
  if (margins.run >= patternBits) return 'run';
  return margins.repeat >= patternBits ? 'repeat' : null;
}

/** Each kind of model's best margin over chance, in bits. */
export function patternMargins(value: string): { words: number; run: number; repeat: number } {
  // Base64 padding says nothing; it would only be counted as a symbol.
  const body = value.replace(/={1,2}$/, '');
  const chance = chanceBits(body);
  const periods = Array.from({ length: Math.min(MAX_PERIOD, body.length >> 1) }, (_, i) => i + 1);
  return {
    words: chance - Math.min(...WORD_MODELS.map((model) => model(body))),
    run: chance - Math.min(...ORDERINGS.map((position) => runBits(body, position))),
    repeat: chance - Math.min(Infinity, ...periods.map((period) => repeatBits(body, period))),
  };
}

/**
 * Why `value` cannot be used as the secret `spec`, or null when it can. The
 * text is safe to log: it never repeats the value.
 */
export function secretProblem(spec: SecretSpec, value: string): string | null {
  if (value === '') return 'is empty';
  if (value.startsWith('#')) {
    return 'starts with "#": this is a comment from the env template, not a secret';
  }
  if (/[\s\u0000-\u001f\u007f]/.test(value)) {
    return 'contains whitespace: a secret is one unbroken random string';
  }
  if (SHIPPED_NORMALISED.has(normalise(value))) {
    return 'is example text shipped with DocuRidge, which is public';
  }
  if (value.length < spec.minLength) {
    return `must be at least ${spec.minLength} characters`;
  }
  if (new Set(value).size < spec.minDistinct) {
    return 'is not random: it repeats a few characters';
  }
  const pattern = typedPattern(value, spec.patternBits);
  if (pattern === 'words') {
    return 'reads as words someone typed, not as the output of a random generator';
  }
  if (pattern) {
    return 'is not random: it repeats itself or runs through neighbouring characters';
  }
  return null;
}

export function secretSpec(name: string): SecretSpec {
  const spec = SECRET_SPECS.find((s) => s.name === name);
  if (!spec) throw new Error(`unknown secret ${name}`);
  return spec;
}
