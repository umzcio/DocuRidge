import { randomBytes, randomInt } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SECRET_SPECS, SHIPPED_TEMPLATE_TEXT, patternMargins, secretProblem, secretSpec } from './secret-check';

const session = secretSpec('SESSION_SECRET');
const bootstrap = secretSpec('BOOTSTRAP_TOKEN');

/** Values a person would type into a 32+ character secret. None is in any list the code holds. */
const TYPED_BY_HAND = [
  'REPLACE_WITH_32_RANDOM_BYTES_BASE64',
  'generate-with-openssl-rand-base64-32',
  'your_session_secret_goes_here_please',
  'TODO-set-a-real-session-secret-here',
  'supersecretsessionkey1234567890ab',
  'docuridge-session-secret-2026-production',
  'password1234567890password1234567890',
  '32-byte-random-base64-server-side-session-signing',
  'auto-generated-on-first-boot-if-blank',
  'abcdefghijklmnopqrstuvwxyz012345',
  '0123456789abcdef0123456789abcdef',
  'e2e-session-secret-fake-0000000000',
  // Words and underscores only, as one real deployment's four secrets were.
  'this_is_a_placeholder_session_secret_value',
  'placeholder_signing_token_secret_value_here',
  'placeholder_reset_token_secret_for_now',
  'session_secret_placeholder_value',
  'my_super_long_session_secret_for_docuridge',
  'signing_secret_do_not_share_with_anyone',
  'ThisIsMySessionSecretForProduction2026',
  'correct-horse-battery-staple-docuridge',
  'changeme-changeme-changeme-changeme-1234',
  'SessionSecretSessionSecretSessionSecret',
  'qwertyuiopasdfghjklzxcvbnm1234567890',
  'zxcvbnmasdfghjklqwertyuiop12345678',
  'asdfghjklasdfghjklasdfghjklasdfgh',
  'aB3aB3aB3aB3aB3aB3aB3aB3aB3aB3aB3aB3',
  'deadbeefdeadbeefdeadbeefdeadbeef',
  '11111111222222223333333344444444',
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
  // Words run together, capitals marking each, and phrases dressed up with
  // look-alike characters, years and punctuation.
  'ThisIsMyVerySecretSessionKeyForAcmeApp',
  'AcmeAppSigningTokenSecretForProduction',
  'AcmeWidgetsRiverTeamSigningKey2025',
  'StateCollegeOfAcmeAppSessionKey1!',
  'acmeAppSessionSecretProduction2025xyz',
  'P@ssw0rd!2025-AcmeApp-Prod-Session-Key',
  'Summer2025!Winter2025!Spring2025!Fall25!',
  's3cr3t-k3y-f0r-acm3-pr0duct10n-2024!!',
  'Password123!Password456!Password789!Pass',
  'correct-horse-battery-staple-for-the-team',
  'CHANGE_ME_TO_A_LONG_RANDOM_STRING_IN_PROD',
  'replace-with-output-of-openssl-rand-base64-32',
  // A random value's worth of length, but drawn from four characters.
  'abbadcabcddbacbdaabcdbcadbbacdacbdabcadb',
];

/**
 * What no test of the value alone can tell from generator output, and so is
 * accepted: typed text that was encoded or hashed, a pronounceable password
 * from a generator, a passphrase of uncommon words. SECURITY.md §3.9 says so.
 */
const LOOKS_RANDOM = [
  'dGhpcyBpcyBub3QgYSByZWFsIHNlY3JldCBhdCBhbGw=',
  '057ba03d6c44104863dc7361fe4578965d1887360f90a0895882e58a6248fc86',
  'dulhiwrijRurHemsEvnudvoonUgyaloy',
  'quiver-anthem-plaza-gravel-mosaic-thunder',
];

/** The same for the shorter bootstrap token. */
const TYPED_TOKENS = [
  'docuridge_bootstrap_token',
  'bootstrap-token-here',
  'setup_token_placeholder',
  'bootstrap_placeholder',
  'admin-setup-token-2026',
  'letmein-letmein-letmein',
  '12345678901234567890',
  'abcdefghijklmnop',
  'qwertyuiopasdfgh',
  'bbbbbbbbbbbbbbbb',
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
    ['a short value', randomBytes(8).toString('hex'), /at least 32 characters/],
  ])('refuses %s', (_label, value, reason) => {
    expect(secretProblem(session, value)).toMatch(reason);
  });

  it.each(TYPED_BY_HAND)('refuses a secret someone typed: %s', (value) => {
    expect(secretProblem(session, value)).toMatch(/reads as words someone typed|is not random/);
  });

  it.each(LOOKS_RANDOM)('cannot tell from generator output, and accepts: %s', (value) => {
    expect(secretProblem(session, value)).toBeNull();
  });

  // One random value in ninety starts with "#" when the generator has
  // symbols. Only "#" followed by whitespace is a template comment.
  it('accepts random values that start with "#"', () => {
    const symbols = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*()-_=+[]{};:,.<>/?~';
    for (let i = 0; i < 20_000; i++) {
      const value = `#${Array.from({ length: 31 }, () => symbols[randomInt(symbols.length)]).join('')}`;
      expect(secretProblem(session, value), value).toBeNull();
      expect(secretProblem(bootstrap, value.slice(0, 16)), value).toBeNull();
    }
  });

  it.each(TYPED_TOKENS)('refuses a bootstrap token someone typed: %s', (value) => {
    expect(secretProblem(bootstrap, value)).toMatch(/reads as words someone typed|is not random/);
  });

  it('says which kind of typing it saw', () => {
    expect(secretProblem(session, 'your_session_secret_goes_here_please')).toMatch(/reads as words someone typed/);
    expect(secretProblem(session, 'qwertyuiopasdfghjklzxcvbnm1234567890')).toMatch(/runs through neighbouring characters/);
    expect(secretProblem(session, 'kT9x!Lm2kT9x!Lm2kT9x!Lm2kT9x!Lm2kT9x!Lm2')).toMatch(/repeats itself/);
    expect(secretProblem(session, 'abbadcabcddbacbdaabcdbcadbbacdacbdabcadb')).toMatch(/only a few different characters/);
  });

  it('never repeats the value in the reason', () => {
    for (const value of [...SHIPPED_TEMPLATE_TEXT, ...TYPED_BY_HAND, 'short', 'has space in it']) {
      expect(secretProblem(session, value)!).not.toContain(value);
    }
  });

  // An operator with real secrets must never be locked out. The bound in
  // secret-check.ts puts a wrong refusal below once in 10^9 values per secret
  // (10^5 for the bootstrap token); this draws 100,000 of every encoding the
  // docs or the entrypoint have suggested, at the documented sizes, and
  // records how far the nearest miss was.
  it.each(['base64', 'base64url', 'hex'] as const)(
    'accepts 100,000 random %s values for each secret',
    (encoding) => {
      for (const spec of [session, bootstrap]) {
        let closest = -Infinity;
        for (let i = 0; i < 100_000; i++) {
          const value = randomBytes(spec.generatedBytes).toString(encoding);
          const problem = secretProblem(spec, value);
          if (problem) throw new Error(`${spec.name} ${encoding} refused: ${problem}`);
          const m = patternMargins(value);
          closest = Math.max(closest, m.words, m.run, m.repeat);
        }
        // Not just "passed": passed with room to spare.
        expect(closest).toBeLessThan(spec.patternBits - 10);
      }
    },
    120_000,
  );

  it('accepts random values from other generators', () => {
    const draw = (alphabet: string, length: number) =>
      Array.from({ length }, () => alphabet[randomInt(alphabet.length)]).join('');
    const lower = 'abcdefghijklmnopqrstuvwxyz';
    const digits = '0123456789';
    const kinds: [string, () => string][] = [
      ['uuid', () => crypto.randomUUID()],
      ['uppercase hex', () => randomBytes(32).toString('hex').toUpperCase()],
      ['base32', () => draw('ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', 52)],
      ['lowercase letters', () => draw(lower, 40)],
      ['letters and digits', () => draw(lower + lower.toUpperCase() + digits, 40)],
      ['lowercase and digits', () => draw(lower + digits, 40)],
      ['digits', () => draw(digits, 48)],
      ['16 digits', () => draw(digits, 16)],
      ['symbols only', () => draw('!@#$%^&*()-_=+[]{};:,.<>/?~', 32)],
      ['padded base32', () => `${draw('ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', 26)}======`],
      ['password manager, with punctuation', () => draw(`${lower}${lower.toUpperCase()}${digits}!@#$%^&*()-_=+[]{};:,.<>/?~`, 40)],
      ['16 random bytes, hex', () => randomBytes(16).toString('hex')],
    ];
    for (const [label, make] of kinds) {
      for (let i = 0; i < 20_000; i++) {
        const value = make();
        // The 16-character kinds are bootstrap tokens; everything is held to the same bar.
        expect(secretProblem(value.length < 32 ? bootstrap : session, value), `${label}: ${value}`).toBeNull();
      }
    }
  }, 120_000);

  it('accepts shorter random values down to the minimum lengths', () => {
    expect(secretProblem(session, 'b0e61c9f2a7d4c318e5f09a6d27c4b1e')).toBeNull();
    expect(secretProblem(session, 'pT3v-Zq8LmX1yRk7_Wc5NdHs2Jb9FgAe')).toBeNull();
    expect(secretProblem(bootstrap, '9f2c7a1e4b8d0536')).toBeNull();
    expect(secretProblem(bootstrap, 'kX7_mQ2-vB9tLw4Z')).toBeNull();
  });

  it('holds the bootstrap token to its own, shorter minimum', () => {
    expect(secretProblem(bootstrap, 'short')).toMatch(/at least 16 characters/);
  });

  it('holds all four to the same bar against typed text', () => {
    expect(new Set(SECRET_SPECS.map((s) => s.patternBits))).toEqual(new Set([44]));
  });
});
