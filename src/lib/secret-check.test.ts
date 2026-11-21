import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SECRET_SPECS, SHIPPED_TEMPLATE_TEXT, secretProblem, secretSpec } from './secret-check';

const session = secretSpec('SESSION_SECRET');
const bootstrap = secretSpec('BOOTSTRAP_TOKEN');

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
    ['a comment', `#${randomBytes(32).toString('hex')}`, /starts with "#"/],
    ['a space', `${randomBytes(16).toString('hex')} ${randomBytes(16).toString('hex')}`, /whitespace/],
    ['a tab', `${randomBytes(32).toString('hex')}\t`, /whitespace/],
    ['a newline', `${randomBytes(32).toString('hex')}\n`, /whitespace/],
    ['a trailing comment', `${randomBytes(32).toString('hex')} # rotate yearly`, /whitespace/],
    ['a placeholder', 'changeme-changeme-changeme-changeme-1234', /placeholder/],
    ['a short value', randomBytes(8).toString('hex'), /at least 32 characters/],
    ['one repeated character', 'x'.repeat(48), /not random/],
    ['a short repeated pattern', 'abc123'.repeat(8), /not random/],
  ])('refuses %s', (_label, value, reason) => {
    expect(secretProblem(session, value)).toMatch(reason);
  });

  it('never repeats the value in the reason', () => {
    for (const value of [...SHIPPED_TEMPLATE_TEXT, 'x'.repeat(48), 'short', 'has space in it']) {
      const reason = secretProblem(session, value)!;
      expect(reason).not.toContain(value);
    }
  });

  // An operator with real secrets must never be locked out: every encoding
  // the docs or the entrypoint have suggested, at the documented sizes.
  it('accepts random values in every documented encoding', () => {
    for (let i = 0; i < 2000; i++) {
      for (const spec of SECRET_SPECS) {
        for (const encoding of ['base64', 'base64url', 'hex'] as const) {
          const value = randomBytes(spec.generatedBytes).toString(encoding);
          expect(secretProblem(spec, value), `${spec.name} ${encoding}`).toBeNull();
        }
      }
    }
  });

  it('accepts shorter random values down to the minimum lengths', () => {
    expect(secretProblem(session, 'b0e61c9f2a7d4c318e5f09a6d27c4b1e')).toBeNull();
    expect(secretProblem(session, 'pT3v-Zq8LmX1yRk7_Wc5NdHs2Jb9FgAe')).toBeNull();
    expect(secretProblem(bootstrap, '9f2c7a1e4b8d0536')).toBeNull();
    expect(secretProblem(bootstrap, 'kX7_mQ2-vB9tLw4Z')).toBeNull();
  });

  it('accepts a random value with punctuation from a password manager', () => {
    expect(secretProblem(session, 'r#8Kq!zT2@vLm9$Xp4^Wc7&Nd1*Hs5(Jb3)Fg6')).toBeNull();
  });

  it('holds the bootstrap token to its own, shorter minimum', () => {
    expect(secretProblem(bootstrap, 'short')).toMatch(/at least 16 characters/);
    expect(secretProblem(bootstrap, 'b'.repeat(16))).toMatch(/not random/);
  });
});
