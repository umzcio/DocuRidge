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
];

/** The same for the shorter bootstrap token. */
const TYPED_TOKENS = [
  'docuridge_bootstrap_token',
  'bootstrap-token-here',
  'setup_token_placeholder',
  'bootstrap_placeholder',
  'admin-setup-token-2026',
  'letmein-letmein-letmein',
  '1234567890123456',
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
    ['a comment', `#${randomBytes(32).toString('hex')}`, /starts with "#"/],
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

  it.each(TYPED_TOKENS)('refuses a bootstrap token someone typed: %s', (value) => {
    expect(secretProblem(bootstrap, value)).toMatch(/reads as words someone typed|is not random/);
  });

  it('says which kind of typing it saw', () => {
    expect(secretProblem(session, 'your_session_secret_goes_here_please')).toMatch(/reads as words someone typed/);
    expect(secretProblem(session, 'qwertyuiopasdfghjklzxcvbnm1234567890')).toMatch(/runs through neighbouring characters/);
    expect(secretProblem(session, 'kT9x!Lm2kT9x!Lm2kT9x!Lm2kT9x!Lm2kT9x!Lm2')).toMatch(/repeats itself/);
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
      ['password manager, with punctuation', () => draw(`${lower}${lower.toUpperCase()}${digits}!@#$%^&*()-_=+[]{};:,.<>/?~`, 40)],
      ['16 random bytes, hex', () => randomBytes(16).toString('hex')],
    ];
    for (const [label, make] of kinds) {
      for (let i = 0; i < 20_000; i++) {
        const value = make();
        // A draw from a small alphabet can start with '#' only in the last kind.
        if (value.startsWith('#')) continue;
        expect(secretProblem(session, value), `${label}: ${value}`).toBeNull();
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
});
