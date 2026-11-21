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
 * The main test is positive, not a list of bad values. A value is scored by
 * a few small models of how people type secrets (words and phrases, runs and
 * keyboard walks, a pattern repeated, a handful of characters) and refused
 * when one of them predicts it far better than chance would. "Far better" is
 * `patternBits`: a model must make the value 2^44 times more likely than a
 * uniform draw from the value's own alphabet.
 *
 * What that guarantees. Take a generator that draws each character
 * independently and uniformly from an alphabet made of whole character
 * classes (digits, hex digits, base32, letters of one case or both) plus any
 * set of symbols: `openssl rand -hex`/`-base64`, base64url, base32, a
 * password manager with or without symbols. For its output, whatever a model
 * is, the chance that the model beats the uniform draw by 2^k is at most
 * 2^-k (Markov's inequality on the likelihood ratio). The alphabet a value
 * is measured against is never larger than the one it was drawn from (see
 * `chanceBits`), except that the last character of base64 or base32 text
 * carries up to 4 bits less than a full one. So each model wrongly refuses
 * at most once in 2^40 values, and the 40 of them together less than once in
 * 10^10. The other rules (comment, whitespace, shipped text, length) cannot
 * fire on such a value at all. The census in secret-check.test.ts draws a
 * million values of each kind and records how close the nearest came.
 * UUIDs are counted as their 122 random bits. An alphabet that drops a few
 * look-alike characters (base58) loses a few of the 40 bits, not the bound.
 *
 * What it does not catch: text that was typed and then encoded or hashed
 * (base64 of a sentence, an MD5 of a password) looks like generator output
 * to any test of the value alone; so does a pronounceable password from a
 * generator; and a short run of letters with nothing else can pass, because
 * letters alone carry too little evidence at these lengths.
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
  /**
   * How much better than chance a typing model must predict a value before
   * the value is refused, in bits (see typedPattern).
   */
  patternBits: number;
  /** Random bytes behind a value the entrypoint generates (base64url). */
  generatedBytes: number;
}

// The same bar for all four. The bootstrap token is validated wherever it is
// used (see ./secret-store), so a wrongly refused one is not free either.
export const SECRET_SPECS: readonly SecretSpec[] = [
  { name: 'SESSION_SECRET', minLength: 32, patternBits: 44, generatedBytes: 32 },
  { name: 'JWS_SIGNING_TOKEN_SECRET', minLength: 32, patternBits: 44, generatedBytes: 32 },
  { name: 'JWS_RESET_TOKEN_SECRET', minLength: 32, patternBits: 44, generatedBytes: 32 },
  { name: 'BOOTSTRAP_TOKEN', minLength: 16, patternBits: 44, generatedBytes: 24 },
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
 * Letter-and-digit alphabets generators draw from, smallest first. The
 * letters and digits of a value are measured against the smallest one that
 * holds them, which is never larger than the one they were drawn from.
 */
const ALNUM_ALPHABETS: readonly (readonly [RegExp, number])[] = [
  [/^$/, 0],
  [/^[0-9]+$/, 10],
  [/^[0-9a-f]+$/, 16],
  [/^[0-9A-F]+$/, 16],
  [/^[0-9a-fA-F]+$/, 22],
  [/^[a-z]+$/, 26],
  [/^[A-Z]+$/, 26],
  [/^[A-Z2-7]+$/, 32],
  [/^[a-z2-7]+$/, 32],
  [/^[a-z0-9]+$/, 36],
  [/^[A-Z0-9]+$/, 36],
  [/^[a-zA-Z]+$/, 52],
];

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const UUIDS = new RegExp(`^${UUID}(-?${UUID})*$`);

/**
 * Bits of a uniform draw of this value from its own alphabet: its letters
 * and digits from the smallest alphabet above that holds them, plus one
 * symbol for each different symbol it uses. Counting only the symbols seen
 * keeps the alphabet no larger than the true one whatever set of symbols the
 * generator has, and typed text, which uses one or two, gains nothing by it.
 */
function chanceBits(value: string): number {
  // A random UUID is 122 random bits in 36 characters; its hyphens and
  // version digits are fixed.
  if (UUIDS.test(value)) return 122 * Math.round((value.length + 1) / 37);
  const alnum = value.replace(/[^a-zA-Z0-9]/g, '');
  const size =
    (ALNUM_ALPHABETS.find(([shape]) => shape.test(alnum))?.[1] ?? 62) + new Set(value.replace(/[a-zA-Z0-9]/g, '')).size;
  return value.length * Math.log2(Math.max(size, 2));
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
/** Where a character stands in an ordering, and how long the ordering is when it wraps round (9 is next to 0). */
interface Ordering {
  position: (char: string) => number | undefined;
  wraps?: number;
}
const ORDERINGS: readonly Ordering[] = [
  { position: (char) => char.charCodeAt(0) },
  {
    position: (char) => {
      const at = KEYBOARD.indexOf(char.toLowerCase());
      return at < 0 ? undefined : at;
    },
  },
  { position: (char) => (char >= '0' && char <= '9' ? Number(char) : undefined), wraps: 10 },
];

function runBits(value: string, { position, wraps }: Ordering): number {
  const stepBetween = (from: string, to: string): number | undefined => {
    if (from === to) return 0;
    const a = position(from);
    const b = position(to);
    if (a === undefined || b === undefined) return undefined;
    const step = wraps ? ((b - a + wraps + 1) % wraps) - 1 : b - a;
    return Math.abs(step) === 1 ? step : undefined;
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

// ── Model 4: phrases ───────────────────────────────────────────────────────
// A value is a string of tokens, each chosen independently: a word from a
// small vocabulary of what people put in secrets, the same with letters
// swapped for look-alikes ("p@ssw0rd"), any other word spelled letter by
// letter, a year, a number, or a symbol. A word comes in small letters,
// CAPITALS or Capitalised, chosen once per word, so "MySigningKey" costs no
// more than "my_signing_key". The value's cost is that of its cheapest
// split into tokens. Token chances sum to at most 1 and every token is at
// least one character, so this is a (sub)distribution over values of each
// length, as the bound in the header needs.

const VOCABULARY: readonly string[] = [
  ...new Set(
    (
      // What secrets, placeholders and this product get called.
      'secret secrets session sessions signing sign signed signer signature token tokens key keys prod production ' +
      'password passwd pass passphrase admin administrator docuridge docu ridge app application api jwt jws hmac ' +
      'reset bootstrap setup private public test testing dev development staging stage live default changeme ' +
      'example sample placeholder replace value string random server service web site company org user login auth ' +
      'master root data database db email mail summer winter spring autumn hello love super share please temp ' +
      'temporary demo local internal secure security safe strong generate generated openssl rand base64 hex bytes ' +
      'byte todo fixme none null true false yes abc xyz qwerty letmein welcome iloveyou monkey dragon id env config ' +
      'deploy docker compose node university college office legal team corp inc llc ltd acme widgets document ' +
      'documents doc docs pdf envelope access code verify verification account system instance host domain name ' +
      'version final auto blank correct horse battery staple output file dont ' +
      // The commonest English words.
      'the be to of and in that have it for not on with he as you do at this but his by from they we say her she ' +
      'or an will my one all would there their what so up out if about who get which go me when make can like ' +
      'time no just him know take people into year your good some could them see other than then now look only ' +
      'come its over think also back after use two how our work first well way even new want because any these ' +
      'give day most us is are was were been has had did goes here very where through much before right too mean ' +
      'old same tell boy follow came show around form three small set put end does another large must big such ' +
      'turn why ask went men read need land different home move try kind hand picture again change off play spell ' +
      'air away animal house point page letter mother answer found study still learn should world high every near ' +
      'add food between own below country plant last school father keep tree never start city earth eye light ' +
      'thought head under story saw left few while along might close something seem next hard open begin life ' +
      'always those both paper together got group often run important until children side feet car mile night ' +
      'walk white sea began grow took river four carry state once book hear stop without second later miss idea ' +
      'enough eat face watch far real almost let above girl sometimes mountain cut young talk soon list song ' +
      'being leave family long little best great top fall'
    ).split(' '),
  ),
];
const VOCABULARY_BY_FIRST: Record<string, string[]> = {};
for (const word of VOCABULARY) (VOCABULARY_BY_FIRST[word[0]!] ??= []).push(word);

/** Look-alike characters and the letter each stands for. */
const LOOK_ALIKES: Record<string, string> = { '@': 'a', '4': 'a', '3': 'e', '1': 'i', '!': 'i', '0': 'o', $: 's', '5': 's', '7': 't' };
/** How many look-alikes each letter has. */
const LOOK_ALIKE_COUNT: Record<string, number> = {};
for (const letter of Object.values(LOOK_ALIKES)) LOOK_ALIKE_COUNT[letter] = (LOOK_ALIKE_COUNT[letter] ?? 0) + 1;

const bits = (chance: number) => -Math.log2(chance);

// Chance of each kind of token. Sums to 1.
const TOKEN = { vocabulary: 0.34, lookAlike: 0.08, spelled: 0.2, year: 0.05, digits: 0.13, symbol: 0.2 };
/** One of three spellings per word. */
const STYLE_BITS = Math.log2(3);
const VOCABULARY_BITS = bits(TOKEN.vocabulary / VOCABULARY.length) + STYLE_BITS;
/** A spelled word's length L has chance 0.15 x 0.85^(L-1); longer than this is not considered. */
const SPELLED_MAX = 24;
const SPELLED_START_BITS = bits(TOKEN.spelled) + STYLE_BITS + bits(0.15);
const SPELLED_MORE_BITS = bits(0.85);
/** A number's length L has chance 0.4 x 0.6^(L-1). */
const DIGITS_START_BITS = bits(TOKEN.digits) + bits(0.4) + bits(0.1);
const DIGITS_MORE_BITS = bits(0.6);
/** 1950 to 2049. */
const YEAR_BITS = bits(TOKEN.year / 100);
/** Six symbols take 12% each; the other 27 printable ones share the rest. */
const COMMON_SYMBOLS = '-_.!@#';
const symbolBits = (char: string, previous: string | undefined): number => {
  const plain = COMMON_SYMBOLS.includes(char) ? 0.12 : 0.28 / 27;
  // Half the time a symbol is the one used last ("a-b-c", "x!y!z!").
  return bits(TOKEN.symbol * (previous === undefined ? plain : 0.5 * plain + (char === previous ? 0.5 : 0)));
};
/** After a digit: the next one up (45%), the same again (15%), the one below (10%), and 3% for each of the ten. */
const nextDigitBits = (previous: string, char: string): number => {
  const step = (Number(char) - Number(previous) + 10) % 10;
  return bits(0.03 + (step === 1 ? 0.45 : step === 0 ? 0.15 : step === 9 ? 0.1 : 0));
};

const isLower = (c: string) => c >= 'a' && c <= 'z';
const isUpper = (c: string) => c >= 'A' && c <= 'Z';
const isDigit = (c: string) => c >= '0' && c <= '9';
const isPrintable = (c: string) => c > ' ' && c <= '~';

/** One spelling for the whole of value[from, to): small, CAPITALS or Capitalised. */
function oneStyle(value: string, from: number, to: number): boolean {
  let lower = 0;
  let upper = 0;
  for (let i = from; i < to; i++) {
    if (isLower(value[i]!)) lower++;
    else if (isUpper(value[i]!)) upper++;
  }
  return upper === 0 || lower === 0 || (upper === 1 && isUpper(value[from]!));
}

function phraseBits(value: string): number {
  const n = value.length;
  const lower = value.toLowerCase();
  // The value with look-alikes read as letters.
  const folded = Array.from(lower, (c) => LOOK_ALIKES[c] ?? c).join('');
  const best = new Array<number>(n + 1).fill(Infinity);
  best[0] = 0;
  const reach = (to: number, cost: number) => {
    if (cost < best[to]!) best[to] = cost;
  };
  let lastSymbol: string | undefined;
  for (let i = 0; i < n; i++) {
    const here = best[i]!;
    const char = value[i]!;
    if (here < Infinity) {
      for (const word of VOCABULARY_BY_FIRST[folded[i]!] ?? []) {
        const end = i + word.length;
        if (end > n) continue;
        if (lower.startsWith(word, i)) {
          if (oneStyle(value, i, end)) reach(end, here + VOCABULARY_BITS);
        } else if (folded.startsWith(word, i) && oneStyle(value, i, end)) {
          // Each letter that has look-alikes is kept (50%) or swapped for one of them.
          let cost = bits(TOKEN.lookAlike / VOCABULARY.length) + STYLE_BITS;
          for (let k = 0; k < word.length; k++) {
            const options = LOOK_ALIKE_COUNT[word[k]!];
            if (options) cost += bits(lower[i + k] === word[k] ? 0.5 : 0.5 / options);
          }
          reach(end, here + cost);
        }
      }
      if (isLower(char) || isUpper(char)) {
        let cost = here + SPELLED_START_BITS;
        for (let end = i + 1; end <= Math.min(n, i + SPELLED_MAX); end++) {
          const letter = lower[end - 1]!;
          if (!isLower(letter) || !oneStyle(value, i, end)) break;
          cost += LETTER_BITS[end - 1 === i ? '' : lower[end - 2]!]![letter]! + (end - 1 === i ? 0 : SPELLED_MORE_BITS);
          reach(end, cost);
        }
      } else if (isDigit(char)) {
        const year = Number(value.slice(i, i + 4));
        if (/^\d{4}$/.test(value.slice(i, i + 4)) && year >= 1950 && year <= 2049) reach(i + 4, here + YEAR_BITS);
        let cost = here + DIGITS_START_BITS;
        for (let end = i + 1; end <= n && isDigit(value[end - 1]!); end++) {
          if (end - 1 > i) cost += DIGITS_MORE_BITS + nextDigitBits(value[end - 2]!, value[end - 1]!);
          reach(end, cost);
        }
      }
      if (isPrintable(char) && !isLower(char) && !isUpper(char) && !isDigit(char)) {
        reach(i + 1, here + symbolBits(char, lastSymbol));
      }
    }
    if (isPrintable(char) && !isLower(char) && !isUpper(char) && !isDigit(char)) lastSymbol = char;
  }
  return best[n]!;
}

// ── Model 5: few characters ────────────────────────────────────────────────
// Pick how many different characters to use (1 to 95, each equally likely),
// pick which, then draw every character from those. A value made of three or
// four characters is predicted well; one that uses most of its alphabet is not.

function fewBits(value: string): number {
  const distinct = new Set(value).size;
  // log2 of the number of ways to choose `distinct` of 95 characters.
  let choose = 0;
  for (let k = 1; k <= distinct; k++) choose += Math.log2((95 - distinct + k) / k);
  return ANY_CHAR_BITS + choose + value.length * Math.log2(distinct);
}

export type TypedPattern = 'words' | 'run' | 'repeat' | 'few';

/**
 * Which kind of model, if any, predicts `value` at least `patternBits`
 * better than a uniform draw from its alphabet. There are 40 models: 3
 * spellings of running words, 1 of phrases, 3 runs, up to 32 repeats, 1 of
 * few characters. See the header for what the threshold guarantees.
 */
export function typedPattern(value: string, patternBits: number): TypedPattern | null {
  const margins = patternMargins(value);
  return (['words', 'run', 'repeat', 'few'] as const).find((kind) => margins[kind] >= patternBits) ?? null;
}

/** Each kind of model's best margin over chance, in bits. */
export function patternMargins(value: string): Record<TypedPattern, number> {
  // Base64 and base32 padding says nothing; it would only count as a symbol.
  const body = value.replace(/=+$/, '');
  const chance = chanceBits(body);
  const periods = Array.from({ length: Math.min(MAX_PERIOD, body.length >> 1) }, (_, i) => i + 1);
  return {
    words: chance - Math.min(phraseBits(body), ...WORD_MODELS.map((model) => model(body))),
    run: chance - Math.min(...ORDERINGS.map((ordering) => runBits(body, ordering))),
    repeat: chance - Math.min(Infinity, ...periods.map((period) => repeatBits(body, period))),
    few: chance - fewBits(body),
  };
}

/**
 * Why `value` cannot be used as the secret `spec`, or null when it can. The
 * text is safe to log: it never repeats the value.
 */
export function secretProblem(spec: SecretSpec, value: string): string | null {
  if (value === '') return 'is empty';
  // A template comment reaches the container as "#", a space and words. A
  // "#" alone proves nothing: one random value in ninety starts with one
  // when the generator has symbols.
  const hasWhitespace = /[\s\u0000-\u001f\u007f]/.test(value);
  if (value.startsWith('#') && hasWhitespace) {
    return 'starts with "# ": this is a comment from the env template, not a secret';
  }
  if (hasWhitespace) {
    return 'contains whitespace: a secret is one unbroken random string';
  }
  if (SHIPPED_NORMALISED.has(normalise(value))) {
    return 'is example text shipped with DocuRidge, which is public';
  }
  if (value.length < spec.minLength) {
    return `must be at least ${spec.minLength} characters`;
  }
  switch (typedPattern(value, spec.patternBits)) {
    case 'words':
      return 'reads as words someone typed, not as the output of a random generator';
    case 'run':
    case 'repeat':
      return 'is not random: it repeats itself or runs through neighbouring characters';
    case 'few':
      return 'is not random: it is made of only a few different characters';
    default:
      return null;
  }
}

export function secretSpec(name: string): SecretSpec {
  const spec = SECRET_SPECS.find((s) => s.name === name);
  if (!spec) throw new Error(`unknown secret ${name}`);
  return spec;
}
