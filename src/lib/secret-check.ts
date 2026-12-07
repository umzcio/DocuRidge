/**
 * Is a configured secret the output of a random generator?
 *
 * One rule set for every place that accepts the four secrets: the container
 * entrypoint (scripts/boot-secrets.ts, before migrations and bootstrap) and
 * `getEnv()`. Length alone is not a test: `.env.example` once wrote each
 * secret as an empty value followed by a same-line comment, Docker Compose
 * passed the comment text on as the value, and all four comments were long
 * enough. A deployment that copied the template then signed tokens with text
 * anyone can read in the repository.
 *
 * The rule has two steps.
 *
 * 1. Format. A secret must be in one of the forms generators write, and
 *    nothing else is accepted, however random it may be:
 *      - hex digits in one case (`openssl rand -hex 32`),
 *      - base64 or base64url, with or without padding (`openssl rand -base64 32`),
 *      - base32, with or without padding,
 *      - letters and digits only,
 *      - one or more UUIDs.
 *    This step is exact: a value with a space, punctuation, brackets or a
 *    URL, or of eight or more equal groups joined by "-" or "_", is refused
 *    every time, and a value a named generator wrote is passed on every time.
 *
 * 2. Not typed. Words can be spelled in base64url's alphabet
 *    ("my_session_secret") or in letters ("ThisIsOurSigningKey"), so a value
 *    in an accepted format is then scored by small models of how people type
 *    secrets (words and phrases, runs and keyboard walks along rows and
 *    columns, a pattern repeated, a handful of characters), and refused when
 *    one predicts it 2^44 times better than a uniform draw from the format's
 *    alphabet would.
 *
 *    What that guarantees: for a value whose characters really are
 *    independent uniform draws from the format's alphabet, whatever a model
 *    is, the chance that it beats the uniform draw by 2^k is at most 2^-k
 *    (Markov's inequality on the likelihood ratio). The alphabet a value is
 *    measured against is the smallest accepted one that holds it, so never
 *    larger than the one it was drawn from; only the last character of
 *    base64 or base32 text carries up to 4 bits less than a full one. So
 *    each of the 44 models wrongly refuses at most once in 2^40 values, and
 *    all of them together less than once in 10^10. Step 1 never refuses such
 *    a value. A UUID is measured as its 122 random bits.
 *
 * What step 2 cannot do. It is a statistical test of the value alone:
 *   - Text that was typed and then encoded or hashed (base64 of a sentence,
 *     an MD5 of a password) is generator output as far as any such test can
 *     tell, and is accepted.
 *   - A passphrase of dictionary words, a pronounceable password, or a few
 *     groups joined by "-" (fewer than eight) is never an accepted kind of
 *     secret, but whether one is refused depends on how it is written. With
 *     spaces, dots or other punctuation: always (step 1). Written in
 *     letters, digits, "-" and "_" alone it has the shape of base64url text,
 *     which must be accepted, and no rule can then refuse it every time
 *     without sometimes refusing real base64url text: all that tells
 *     "correct-horse-battery" from a random value is that it is small
 *     letters, and one random base64url value of 32 characters in 10^7 is
 *     that too. Step 2 refuses such a value when it recognises the words.
 *     Measured on a million random six-word passphrases of each spelling:
 *     joined by "-", 100 to 160 in a million are ACCEPTED; with a capital
 *     on each word and nothing between, about 2 in 100 are accepted; run
 *     together in small letters, about 3 in 4 are accepted (73% to 89%,
 *     by word list). Passphrases are not supported: the docs say not to
 *     use one, and the refusal message names the generators.
 *
 * There is deliberately no switch to accept a refused value. The remedy is
 * always available (empty the line and one is generated).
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

// The same bar for all four. The bootstrap token may be shorter (it is typed
// into a form once), but not short enough to be a word or two: at 20
// characters of base64 it is 120 bits.
export const SECRET_SPECS: readonly SecretSpec[] = [
  { name: 'SESSION_SECRET', minLength: 32, patternBits: 44, generatedBytes: 32 },
  { name: 'JWS_SIGNING_TOKEN_SECRET', minLength: 32, patternBits: 44, generatedBytes: 32 },
  { name: 'JWS_RESET_TOKEN_SECRET', minLength: 32, patternBits: 44, generatedBytes: 32 },
  { name: 'BOOTSTRAP_TOKEN', minLength: 20, patternBits: 44, generatedBytes: 24 },
];

export const SECRET_NAMES: readonly string[] = SECRET_SPECS.map((s) => s.name);

/** The least a secret must be worth if every character is a full draw from its format's alphabet. */
export const MIN_SECRET_BITS = 112;

/** What a refusal tells the operator to use instead. */
export const ACCEPTED_FORMATS =
  'Accepted: the output of `openssl rand -base64 32` or `openssl rand -hex 32` (hex, base64, base64url or base32 ' +
  'text, letters and digits only, or UUIDs). Not accepted: spaces, punctuation, words, or groups joined by separators';

/**
 * Every value a template in this repository has ever given POSTGRES_PASSWORD.
 * Public: the database refuses to start with one (docker-compose.yml lists
 * them too, and a test holds the two lists alike) and the app refuses a
 * DATABASE_URL that carries one (database-password.ts). Never remove one.
 */
export const SHIPPED_DATABASE_PASSWORDS: readonly string[] = [
  // .env.example up to 2026-12.
  'change-me-in-real-deploy',
  // .env.e2e.example up to 2026-12.
  'e2e-only-not-a-real-secret',
];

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
  ...SHIPPED_DATABASE_PASSWORDS,
];

function normalise(value: string): string {
  return value.trim().replace(/^#\s*/, '').toLowerCase();
}

const SHIPPED_NORMALISED = new Set(SHIPPED_TEMPLATE_TEXT.map(normalise));

// ── Step 1: format ─────────────────────────────────────────────────────────

/**
 * The alphabets of the accepted formats, smallest first: [what the value
 * (less padding) must consist of, the size of the alphabet it is measured
 * against, the size its strength is counted with]. A value is measured
 * against the first that holds it, which is never larger than the alphabet
 * it was drawn from. Its strength is counted generously (a value of digits
 * alone may be hex; one of capitals and digits may be base64), so that a
 * random value which happens to lack a character class is not called weak:
 * only a value of hex digits alone is held to hex's four bits a character.
 */
const FORMAT_ALPHABETS: readonly (readonly [RegExp, number, number])[] = [
  [/^[0-9]+$/, 10, 16],
  [/^[0-9a-f]+$/, 16, 16],
  [/^[0-9A-F]+$/, 16, 16],
  [/^[A-Z2-7]+$/, 32, 64],
  [/^[a-z2-7]+$/, 32, 64],
  [/^[a-z0-9]+$/, 36, 64],
  [/^[A-Z0-9]+$/, 36, 64],
  [/^[a-zA-Z0-9]+$/, 62, 64],
  [/^[a-zA-Z0-9+/]+$/, 64, 64],
  [/^[a-zA-Z0-9_-]+$/, 64, 64],
];

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const UUIDS = new RegExp(`^${UUID}([-_]?${UUID})*$`);

/** Groups this many or more, all of one length and joined by one separator, are a grouped value and not base64url. */
const GROUPS_MIN = 8;

/**
 * "ab12-cd34-ef56-…": equal groups joined by "-" or "_". Such a value is in
 * base64url's alphabet, but it is not base64url text, and counting its
 * separators as random characters would overstate it. From GROUPS_MIN groups
 * on it can be told apart for certain: random base64url text has its 7 or
 * more separators exactly there, all alike, and none elsewhere less than
 * once in 2^42 values. With fewer groups it cannot, and such a value is
 * measured as base64url text (see the header on what is not guaranteed).
 */
function isGrouped(body: string): boolean {
  for (const separator of ['-', '_']) {
    const groups = body.split(separator);
    if (groups.length < GROUPS_MIN) continue;
    const size = groups[0]!.length;
    if (size > 0 && groups.every((g) => g.length === size && /^[a-zA-Z0-9]+$/.test(g))) return true;
  }
  return false;
}

interface Shape {
  /** The characters the models score: the value less padding (for UUIDs, less the separators). */
  body: string;
  /** Bits of a uniform draw of `body` from the alphabet it is measured against. */
  chanceBits: number;
  /** Bits the value is worth at most, for the strength floor. */
  strengthBits: number;
}

/** The accepted format `value` is in, or null when it is in none. */
function shapeOf(value: string): Shape | null {
  if (UUIDS.test(value)) {
    // A random UUID is 122 random bits; its hyphens and version digits are fixed.
    const body = value.replace(/[-_]/g, '');
    const bits = 122 * (body.length / 32);
    return { body, chanceBits: bits, strengthBits: bits };
  }
  // Padding: base64's one or two "=", base32's up to six. It says nothing.
  const body = value.replace(/={1,6}$/, '');
  const padding = value.length - body.length;
  const alphabet = FORMAT_ALPHABETS.find(([chars]) => chars.test(body));
  if (!alphabet || isGrouped(body)) return null;
  // Only base32 pads with more than two.
  if (padding > 2 && alphabet[1] > 32) return null;
  return {
    body,
    chanceBits: body.length * Math.log2(alphabet[1]),
    strengthBits: body.length * Math.log2(alphabet[2]),
  };
}

// ── Step 2: the models ─────────────────────────────────────────────────────

/** Printable ASCII: what each model spreads its "anything else" share over. */
const ANY_CHAR_BITS = Math.log2(95);
const LETTERS = 'abcdefghijklmnopqrstuvwxyz';

/**
 * How English words are spelled: for each letter (rows: the start of a word,
 * then a to z), the cost of each letter that may follow it (columns a to z),
 * in thirds of a bit, one base-36 digit each. Counted from the letter pairs
 * of a dictionary's words; "q" is followed by "u" at no cost, and by "z" at
 * the most the table holds. Only the statistics are here, not the words.
 */
const LETTER_PAIR_COSTS =
  'ccaceefeejkfchgbnc9dgiguoq' +
  'uecenkfmftj9e8tft9c8hikohm' +
  '8epo8tysaoy8pq9uzaelbstzjz' +
  '8yiwazz9bzbewx7yrcjbdzzzjw' +
  'blof5ohn7nwellboydcpemlziu' +
  'dle9gjjoktqcfalhp77enjkilr' +
  'artv9att7yxatt9vzbheazwzgz' +
  '9qys7rdbaxvbkecrz9cnczpziu' +
  '7msq6owr8wujjk8ryfhedzlzfy' +
  'eibfbhfvuwodf6chqfabogxqzg' +
  '6vvv8svvbvsvvv6rvrrv6ssvvv' +
  'cjqo5mqh7smdlefmzi9mhzkzfz' +
  '9nmh7mns7zl9loamzsegemtxaz' +
  '7dnu7ozt8zzndl9ayreudvuzkz' +
  'cocb9j6nbqimphepqoa9ilqvmr' +
  'hhffkjfohujcc7det9ddbgfmlp' +
  '9qss7sucaztbqr9cz9eedzszkz' +
  'nsvvvvvvmvvovvsvvvss0vsvvv' +
  '8jhf7mio8ujiggajvfadflozgx' +
  'dodq9orbaxifgiedmra6dujzjz' +
  'apju7otc6zyhnobrzbbeexmzgp' +
  'efefejfteuoac8ley99bwpxpsn' +
  '8zxt3zxw6zzrzxbwzqpujpzznz' +
  '6jqi8nqc8zlfnd9nzedmpyrzmt' +
  'crbw8prf7wwnqre8rrq8fjnhht' +
  'bgdgakhkarndccdbwe8fishntm' +
  '9pts3yvl7yrfopdpvsrpjppyib';

/** LETTER_BITS[previous letter, or '' at the start of a word][letter] = bits to name the letter. Each row is a distribution. */
const LETTER_BITS: Record<string, Record<string, number>> = {};
['', ...LETTERS].forEach((previous, row) => {
  const weights = Array.from(LETTERS, (_, column) => 2 ** (-parseInt(LETTER_PAIR_COSTS[row * 26 + column]!, 36) / 3));
  const total = weights.reduce((sum, w) => sum + w, 0);
  LETTER_BITS[previous] = Object.fromEntries(Array.from(LETTERS, (letter, i) => [letter, -Math.log2(weights[i]! / total)]));
});

// Model 1: running words. Characters come in the stretches typed text has (a
// word, a separator, a number that counts up or repeats), and the letters of
// a word follow each other as English letters do.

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

const bits = (chance: number) => -Math.log2(chance);

/** After a digit: the next one up (45%), the same again (15%), the one below (10%), and 3% for each of the ten. */
const nextDigitBits = (previous: string, char: string): number => {
  const step = (Number(char) - Number(previous) + 10) % 10;
  return bits(0.03 + (step === 1 ? 0.45 : step === 0 ? 0.15 : step === 9 ? 0.1 : 0));
};

/** Three spellings of running words: small letters, CAPITALS (the first with cases swapped), camelCase. */
const WORD_MODELS: readonly ((value: string) => number)[] = [
  (value) => wordsBits(value, CLASS_AFTER, false),
  (value) => wordsBits(swapCase(value), CLASS_AFTER, false),
  (value) => wordsBits(value, CLASS_AFTER_CAMEL, true),
];

function wordsBits(value: string, classAfter: ClassTable, capitalStartsWord: boolean): number {
  let cost = 0;
  let previousClass: CharClass | 'start' = 'start';
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    const cls = classOf(char);
    cost += bits(classAfter[previousClass][cls]);
    if (cls === 'lower' || cls === 'upper') {
      const inWord =
        (previousClass === 'lower' || previousClass === 'upper') &&
        !(capitalStartsWord && cls === 'upper' && previousClass === 'lower');
      cost += LETTER_BITS[inWord ? value[i - 1]!.toLowerCase() : '']![char.toLowerCase()]!;
    } else if (cls === 'digit') {
      cost += previousClass === 'digit' ? nextDigitBits(value[i - 1]!, char) : Math.log2(10);
    } else if (cls === 'separator') {
      cost += Math.log2(3);
    } else {
      // 95 printable characters less 62 letters and digits and 3 separators.
      cost += Math.log2(30);
    }
    previousClass = cls;
  }
  return cost;
}

// Model 2: phrases. A value is a string of tokens, each chosen independently:
// a word from a small vocabulary of what people put in secrets, the same with
// letters swapped for look-alikes ("p4ssw0rd"), any other word spelled letter
// by letter, a year, a number, or a symbol. A word comes in small letters,
// CAPITALS or Capitalised, chosen once per word, so "MySigningKey" costs no
// more than "my_signing_key". The value's cost is that of its cheapest split
// into tokens. Token chances sum to at most 1 and every token is at least one
// character, so this is a (sub)distribution over values of each length, as
// the bound in the header needs.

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
      'version final auto blank correct horse battery staple output file dont insert enter here goes type ' +
      // The commonest English words.
      'the be to of and in that have it for not on with he as you do at this but his by from they we say her she ' +
      'or an will my one all would there their what so up out if about who get which go me when make can like ' +
      'time no just him know take people into year your good some could them see other than then now look only ' +
      'come its over think also back after use two how our work first well way even new want because any these ' +
      'give day most us is are was were been has had did very where through much before right too mean ' +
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
  // Half the time a symbol is the one used last ("a-b-c").
  return bits(TOKEN.symbol * (previous === undefined ? plain : 0.5 * plain + (char === previous ? 0.5 : 0)));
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
    const symbol = isPrintable(char) && !isLower(char) && !isUpper(char) && !isDigit(char);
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
      if (symbol) reach(i + 1, here + symbolBits(char, lastSymbol));
    }
    if (symbol) lastSymbol = char;
  }
  return best[n]!;
}

// Model 3: runs. Each character is the one before it, or its neighbour in
// some ordering, and a run mostly keeps going the way it was going.

/** Where a character stands in an ordering, and how long the ordering is when it wraps round (9 is next to 0). */
interface Ordering {
  position: (char: string) => number | undefined;
  wraps?: number;
}
const along = (keys: string): Ordering => ({
  position: (char) => {
    const at = keys.indexOf(char.toLowerCase());
    return at < 0 ? undefined : at;
  },
});
const ORDERINGS: readonly Ordering[] = [
  // Character codes: "abcd", "4321".
  { position: (char) => char.charCodeAt(0) },
  // The keyboard, along its rows: "qwerty", "asdf".
  along('1234567890qwertyuiopasdfghjklzxcvbnm'),
  // Down its columns, slanting right ("1qaz2wsx") and left ("0okm9ijn").
  along('1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik9ol0p'),
  along('0okm9ijn8uhb7ygv6tfc5rdx4esz3wa2q1p'),
  // The same without the digit row, and the digit and top rows in zigzag.
  along('qazwsxedcrfvtgbyhnujmikolp'),
  along('1q2w3e4r5t6y7u8i9o0p'),
  // Digits, wrapping: "7890123".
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
  let cost = ANY_CHAR_BITS;
  let previousStep: number | undefined;
  for (let i = 1; i < value.length; i++) {
    const step = stepBetween(value[i - 1]!, value[i]!);
    // 90% on the three continuations: 80/5/5 when the run has a direction,
    // 30 each when it has none. 10% spread over every character.
    let chance = 0.1 / 95;
    if (step !== undefined) chance += previousStep === undefined ? 0.3 : step === previousStep ? 0.8 : 0.05;
    cost += bits(chance);
    previousStep = step;
  }
  return cost;
}

// Model 4: repeats. After the first `period` characters, each one copies the
// character `period` places back ("abc123abc123…", one value typed twice).

const MAX_PERIOD = 32;

function repeatBits(value: string, period: number): number {
  let cost = period * ANY_CHAR_BITS;
  for (let i = period; i < value.length; i++) {
    cost += bits(value[i] === value[i - period] ? 0.9 + 0.1 / 95 : 0.1 / 95);
  }
  return cost;
}

// Model 5: few characters. Pick how many different characters to use (1 to
// 95, each equally likely), pick which, then draw every character from those.

function fewBits(value: string): number {
  const distinct = new Set(value).size;
  // log2 of the number of ways to choose `distinct` of 95 characters.
  let choose = 0;
  for (let k = 1; k <= distinct; k++) choose += Math.log2((95 - distinct + k) / k);
  return ANY_CHAR_BITS + choose + value.length * Math.log2(distinct);
}

export type TypedPattern = 'words' | 'run' | 'repeat' | 'few';

/**
 * Each kind of model's best margin over a uniform draw from the value's
 * format, in bits; null when the value is in no accepted format. There are
 * 44 models: 3 spellings of running words, 1 of phrases, 7 runs, up to 32
 * repeats, 1 of few characters.
 */
export function patternMargins(value: string): Record<TypedPattern, number> | null {
  const shape = shapeOf(value);
  if (!shape) return null;
  const { body, chanceBits } = shape;
  const periods = Array.from({ length: Math.min(MAX_PERIOD, body.length >> 1) }, (_, i) => i + 1);
  return {
    words: chanceBits - Math.min(phraseBits(body), ...WORD_MODELS.map((model) => model(body))),
    run: chanceBits - Math.min(...ORDERINGS.map((ordering) => runBits(body, ordering))),
    repeat: chanceBits - Math.min(Infinity, ...periods.map((period) => repeatBits(body, period))),
    few: chanceBits - fewBits(body),
  };
}

/**
 * Why `value` cannot be used as the secret `spec`, or null when it can. The
 * text is safe to log: it never repeats the value.
 */
export function secretProblem(spec: SecretSpec, value: string): string | null {
  if (value === '') return 'is empty';
  // A template comment reaches the container as "#", a space and words.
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
  const shape = shapeOf(value);
  if (!shape) {
    return `is not in a format a secret generator writes. ${ACCEPTED_FORMATS}`;
  }
  if (value.length < spec.minLength) {
    return `must be at least ${spec.minLength} characters`;
  }
  if (shape.strengthBits < MIN_SECRET_BITS) {
    return `is too short for hex digits: use at least ${Math.ceil(MIN_SECRET_BITS / 4)} of them`;
  }
  const margins = patternMargins(value)!;
  const kind = (['words', 'run', 'repeat', 'few'] as const).find((k) => margins[k] >= spec.patternBits);
  switch (kind) {
    case 'words':
      return `reads as words someone typed, not as the output of a random generator. ${ACCEPTED_FORMATS}`;
    case 'run':
    case 'repeat':
      return 'is not random: it repeats itself or runs through neighbouring characters or keys';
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
