import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ACCEPTED_FORMATS, SECRET_SPECS, SHIPPED_TEMPLATE_TEXT, patternMargins, secretProblem, secretSpec } from './secret-check';

const session = secretSpec('SESSION_SECRET');
const bootstrap = secretSpec('BOOTSTRAP_TOKEN');

const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const UPPER = LOWER.toUpperCase();
const DIGITS = '0123456789';
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const draw = (alphabet: string, length: number) => Array.from({ length }, () => alphabet[randomInt(alphabet.length)]).join('');
const groups = (alphabet: string, size: number, count: number, separator = '-') =>
  Array.from({ length: count }, () => draw(alphabet, size)).join(separator);

/**
 * Step 1, the format. None of these is in a form a generator writes, so each
 * is refused every time, whatever it says and however random it is.
 */
const NOT_A_FORMAT: [string, string][] = [
  ['a placeholder in brackets', '<insert-your-session-secret-here-pls>'],
  ['a URL', 'https://signing.example.com/secret/session'],
  ['a shell variable', '${SESSION_SECRET_FROM_THE_VAULT_PLEASE}'],
  ['words with punctuation', 'P@ssw0rd!2025-AcmeApp-Prod-Session-Key'],
  ['seasons and years', 'Summer2025!Winter2025!Spring2025!Fall25!'],
  ['a keyboard walk with shift held', '!QAZ@WSX#EDC$RFV%TGB^YHN&UJM*IK<'],
  ['a passphrase with dots', 'correct.horse.battery.staple.orbit.velvet'],
  ['a note to self', 'TODO:generate-a-real-secret-before-deploy'],
  ['a random value with punctuation', 'r#8Kq!zT2@vLm9$Xp4^Wc7&Nd1*Hs5(Jb3)Fg6'],
  ['a random value that starts with "#"', `#${randomBytes(32).toString('hex')}`],
  ['hex in both cases with a colon', 'AB:cd:EF:01:23:45:67:89:ab:CD:ef:01:23:45'],
  ['base64 and base64url mixed', `${randomBytes(12).toString('hex')}+/-_${randomBytes(12).toString('hex')}`],
  ['eight groups of hex', groups('0123456789abcdef', 4, 8)],
  ['ten groups of letters', groups(LOWER + UPPER + DIGITS, 5, 10, '_')],
  ['padding in the middle', `${randomBytes(12).toString('hex')}==${randomBytes(12).toString('hex')}`],
  ['too much padding for base64', `${randomBytes(24).toString('base64')}====`],
];

/**
 * Step 2, the models. Each of these is spelled in an accepted format's
 * alphabet (base64url's, or letters and digits), which is why the format
 * alone cannot refuse it.
 */
const TYPED_BY_HAND = [
  // Words and underscores only, as one real deployment's four secrets were.
  'this_is_a_placeholder_session_secret_value',
  'placeholder_signing_token_secret_value_here',
  'placeholder_reset_token_secret_for_now',
  'session_secret_placeholder_value',
  'my_super_long_session_secret_for_acme_app',
  'signing_secret_do_not_share_with_anyone',
  'REPLACE_WITH_32_RANDOM_BYTES_BASE64',
  'CHANGE_ME_TO_A_LONG_RANDOM_STRING_IN_PROD',
  'generate-with-openssl-rand-base64-32',
  'replace-with-output-of-openssl-rand-base64-32',
  'your_session_secret_goes_here_please',
  'TODO-set-a-real-session-secret-here',
  'auto-generated-on-first-boot-if-blank',
  'acme-app-session-secret-2026-production',
  'acme_prod_session_secret_20261120_v2',
  'e2e-session-secret-fake-0000000000',
  // Words run together, a capital marking each.
  'ThisIsMyVerySecretSessionKeyForAcmeApp',
  'AcmeAppSigningTokenSecretForProduction',
  'AcmeWidgetsRiverTeamSigningKey2025',
  'acmeAppSessionSecretProduction2025xyz',
  'supersecretsessionkey1234567890ab',
  // Look-alike characters for letters.
  's3cr3t-k3y-f0r-acm3-pr0duct10n-2024',
  // Passphrases of common words.
  'correct-horse-battery-staple-for-the-team',
  'Correct-Horse-Battery-Staple-Orbit-Velvet7',
  // Runs, along the alphabet and along the keyboard's rows, columns and zigzags.
  'abcdefghijklmnopqrstuvwxyz012345',
  '0123456789abcdef0123456789abcdef',
  'qwertyuiopasdfghjklzxcvbnm1234567890',
  'zxcvbnmasdfghjklqwertyuiop12345678',
  '1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik9',
  'qazwsxedcrfvtgbyhnujmikolp1234567',
  '1q2w3e4r5t6y7u8i9o0p1q2w3e4r5t6y',
  // One thing typed over and over, or one value typed twice.
  'password1234567890password1234567890',
  'changeme-changeme-changeme-changeme-1234',
  'SessionSecretSessionSecretSessionSecret',
  'aB3aB3aB3aB3aB3aB3aB3aB3aB3aB3aB3aB3',
  'deadbeefdeadbeefdeadbeefdeadbeef',
  'Tz7qWm3pKx9vBn2LTz7qWm3pKx9vBn2L',
  // Very few different characters.
  '11111111222222223333333344444444',
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
  'abbadcabcddbacbdaabcdbcadbbacdacbdabcadb',
];

/** The same at the bootstrap token's length. */
const TYPED_TOKENS = [
  'bootstrap-token-here',
  'acme_bootstrap_token_2026',
  'setup_token_placeholder',
  'setup-token-2026-11-20',
  'admin-setup-token-2026',
  'letmein-letmein-letmein',
  '12345678901234567890',
  'abcdefghijklmnopqrstuvwx',
  'qwertyuiopasdfghjklz',
  'Tz7qWm3pKxTz7qWm3pKx',
];

/**
 * What no test of the value alone can tell from generator output, and so is
 * accepted: typed text that was encoded or hashed. SECURITY.md §3.9 says so.
 */
const LOOKS_RANDOM = [
  'dGhpcyBpcyBub3QgYSByZWFsIHNlY3JldCBhdCBhbGw=',
  '057ba03d6c44104863dc7361fe4578965d1887360f90a0895882e58a6248fc86',
];

describe('secretProblem', () => {
  it.each(SECRET_SPECS.map((s) => s.name))('%s: refuses every text a shipped template has carried', (name) => {
    for (const text of SHIPPED_TEMPLATE_TEXT) {
      expect(secretProblem(secretSpec(name), text), text).not.toBeNull();
      // The same text with the comment marker and padding removed or changed.
      expect(secretProblem(secretSpec(name), text.replace(/^#\s*/, '')), text).not.toBeNull();
      expect(secretProblem(secretSpec(name), text.toUpperCase()), text).not.toBeNull();
    }
  });

  it.each([
    ['nothing', '', /is empty/],
    ['a comment', '# 32 random bytes, base64', /starts with "# "/],
    ['a comment after a tab', '#\tset me', /starts with "# "/],
    ['a space', `${randomBytes(16).toString('hex')} ${randomBytes(16).toString('hex')}`, /whitespace/],
    ['a tab', `${randomBytes(32).toString('hex')}\t`, /whitespace/],
    ['a newline', `${randomBytes(32).toString('hex')}\n`, /whitespace/],
    ['a carriage return', `${randomBytes(32).toString('hex')}\r`, /whitespace/],
    ['a trailing comment', `${randomBytes(32).toString('hex')} # rotate yearly`, /whitespace/],
    ['a passphrase with spaces', 'correct horse battery staple orbit velvet', /whitespace/],
    ['a short value', randomBytes(8).toString('hex'), /at least 32 characters/],
  ])('refuses %s', (_label, value, reason) => {
    expect(secretProblem(session, value)).toMatch(reason);
  });

  describe('step 1: only the forms generators write', () => {
    it.each(NOT_A_FORMAT)('refuses %s, and says what is accepted', (_label, value) => {
      for (const spec of [session, bootstrap]) {
        const problem = secretProblem(spec, value)!;
        expect(problem).toMatch(/^is not in a format a secret generator writes\. /);
        expect(problem).toContain(ACCEPTED_FORMATS);
        expect(problem).toContain('openssl rand -base64 32');
      }
      // Nothing about the value is measured: the refusal does not depend on chance.
      expect(patternMargins(value)).toBeNull();
    });

    it('refuses random values in a form that is not accepted, every time', () => {
      const symbols = `${LOWER}${UPPER}${DIGITS}!@#$%^&*()-_=+[]{};:,.<>/?~`;
      for (let i = 0; i < 20_000; i++) {
        // Password-manager output with punctuation. One in a few thousand has
        // no punctuation at all and is letters and digits, an accepted form.
        const value = draw(symbols, 40);
        if (/^[a-zA-Z0-9_-]+$/.test(value) || /^[a-zA-Z0-9+/]+={0,2}$/.test(value)) continue;
        expect(secretProblem(session, value)).toMatch(/not in a format/);
        expect(secretProblem(session, groups('0123456789abcdef', 4, 8))).toMatch(/not in a format/);
      }
    });
  });

  describe('step 2: typed text in an accepted form', () => {
    it.each(TYPED_BY_HAND)('refuses a secret someone typed: %s', (value) => {
      expect(secretProblem(session, value)).toMatch(/reads as words someone typed|is not random/);
    });

    it.each(TYPED_TOKENS)('refuses a bootstrap token someone typed: %s', (value) => {
      expect(secretProblem(bootstrap, value)).toMatch(/reads as words someone typed|is not random|too short for hex digits/);
    });

    it('says which kind of typing it saw, and for words names the generators', () => {
      expect(secretProblem(session, 'your_session_secret_goes_here_please')).toMatch(/reads as words someone typed.*openssl rand/);
      expect(secretProblem(session, '1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik9')).toMatch(/runs through neighbouring characters or keys/);
      expect(secretProblem(session, 'kT9xQLm2kT9xQLm2kT9xQLm2kT9xQLm2kT9xQLm2')).toMatch(/repeats itself/);
      expect(secretProblem(session, 'abbadcabcddbacbdaabcdbcadbbacdacbdabcadb')).toMatch(/only a few different characters/);
    });

    it.each(LOOKS_RANDOM)('cannot tell from generator output, and accepts: %s', (value) => {
      expect(secretProblem(session, value)).toBeNull();
    });
  });

  it('never repeats the value in the reason', () => {
    for (const value of [...SHIPPED_TEMPLATE_TEXT, ...TYPED_BY_HAND, ...NOT_A_FORMAT.map(([, v]) => v), 'short', 'has space in it']) {
      expect(secretProblem(session, value)!).not.toContain(value);
    }
  });

  // An operator with real secrets must never be locked out. For a uniform
  // draw in an accepted format the header's argument puts a wrong refusal
  // below once in 10^10 values; this draws 100,000 of every accepted format
  // and records how far the nearest miss was. (A census of a million of each
  // is in the commit message.)
  describe('accepts what generators write', () => {
    const base32 = (bytes: number, pad: boolean) => {
      const body = draw(BASE32, Math.ceil((bytes * 8) / 5));
      return pad ? body + '='.repeat((8 - (body.length % 8)) % 8) : body;
    };
    const FORMATS: [string, () => string, typeof session][] = [
      ['openssl rand -hex 32', () => randomBytes(32).toString('hex'), session],
      ['openssl rand -hex 16', () => randomBytes(16).toString('hex'), session],
      ['hex in capitals', () => randomBytes(32).toString('hex').toUpperCase(), session],
      ['openssl rand -base64 32', () => randomBytes(32).toString('base64'), session],
      ['openssl rand -base64 24', () => randomBytes(24).toString('base64'), session],
      ['base64url, 32 bytes (the entrypoint)', () => randomBytes(32).toString('base64url'), session],
      ['base64url, 24 bytes (npm run bootstrap-token)', () => randomBytes(24).toString('base64url'), bootstrap],
      ['base64, 16 bytes', () => randomBytes(16).toString('base64'), bootstrap],
      ['base64url, 16 bytes', () => randomBytes(16).toString('base64url'), bootstrap],
      ['base32, 32 bytes, padded', () => base32(32, true), session],
      ['base32, 20 bytes', () => base32(20, false), session],
      ['base32, 16 bytes, small letters', () => base32(16, false).toLowerCase(), bootstrap],
      ['letters and digits, 32', () => draw(LOWER + UPPER + DIGITS, 32), session],
      ['letters and digits, 20', () => draw(LOWER + UPPER + DIGITS, 20), bootstrap],
      ['small letters and digits, 32', () => draw(LOWER + DIGITS, 32), session],
      ['digits, 32', () => draw(DIGITS, 32), session],
      ['a UUID', () => randomUUID(), session],
      ['a UUID in capitals', () => randomUUID().toUpperCase(), bootstrap],
      ['two UUIDs', () => `${randomUUID()}_${randomUUID()}`, session],
    ];

    it.each(FORMATS)('%s: 100,000 values, none refused', (_label, make, spec) => {
      let closest = -Infinity;
      for (let i = 0; i < 100_000; i++) {
        const value = make();
        const problem = secretProblem(spec, value);
        if (problem) throw new Error(`refused: ${problem}`);
        closest = Math.max(closest, ...Object.values(patternMargins(value)!));
      }
      // Not just "passed": passed with room to spare.
      expect(closest).toBeLessThan(spec.patternBits - 10);
    }, 120_000);

    it('accepts shorter random values down to the minimum lengths', () => {
      expect(secretProblem(session, 'b0e61c9f2a7d4c318e5f09a6d27c4b1e')).toBeNull();
      expect(secretProblem(session, 'pT3v-Zq8LmX1yRk7_Wc5NdHs2Jb9FgAe')).toBeNull();
      expect(secretProblem(bootstrap, 'kX7_mQ2-vB9tLw4ZpR6s')).toBeNull();
    });
  });

  describe('the bootstrap token', () => {
    it('is held to the same bar against typed text', () => {
      expect(new Set(SECRET_SPECS.map((s) => s.patternBits))).toEqual(new Set([44]));
    });

    it('may be shorter than the others, but not short enough to be a word or two', () => {
      expect(secretProblem(bootstrap, 'short')).toMatch(/at least 20 characters/);
      expect(secretProblem(bootstrap, 'setup-token-2026')).toMatch(/at least 20 characters/);
      expect(secretProblem(bootstrap, 'Tz7qWm3pTz7qWm3p')).toMatch(/at least 20 characters/);
      // 20 characters is enough for base64 (120 bits), not for hex (80).
      expect(secretProblem(bootstrap, randomBytes(15).toString('base64url'))).toBeNull();
      expect(secretProblem(bootstrap, randomBytes(10).toString('hex'))).toMatch(/too short for hex digits: use at least 28/);
      expect(secretProblem(bootstrap, randomBytes(14).toString('hex'))).toBeNull();
    });
  });
});
