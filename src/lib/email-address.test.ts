import { describe, expect, it } from 'vitest';
import { EMAIL_ADDRESS_MAX, isEmailAddress } from './email-address';

/** The pattern isEmailAddress replaced; kept here only to pin the same answers on short input. */
const OLD_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

describe('isEmailAddress', () => {
  it.each([
    'ada@example.com',
    'a@b.co',
    'first.last+tag@sub.example.org',
    '.@a.b',
    'a@b..c',
    'a@b.c.',
  ])('accepts %s', (value) => {
    expect(isEmailAddress(value)).toBe(true);
  });

  it.each([
    '',
    'not-an-email',
    '@example.com',
    'ada@',
    'ada@example',
    'ada@.com',
    'ada@example.',
    'ada@@example.com',
    'ada@exa@mple.com',
    'ada @example.com',
    'ada@exam ple.com',
    'ada@example.com\n',
    'ada@example.com\r\nBcc: x@example.com',
    'ada\t@example.com',
    'ada@example .com',
  ])('refuses %j', (value) => {
    expect(isEmailAddress(value)).toBe(false);
  });

  it('answers as the pattern it replaced did, on every short string over a small alphabet', () => {
    const alphabet = ['a', '.', '@', ' ', '\n'];
    const check = (s: string) => expect(isEmailAddress(s), JSON.stringify(s)).toBe(OLD_PATTERN.test(s));
    const walk = (prefix: string, left: number) => {
      check(prefix);
      if (left === 0) return;
      for (const ch of alphabet) walk(prefix + ch, left - 1);
    };
    walk('', 7);
  });

  it('accepts an address of exactly the maximum length and refuses one character more', () => {
    const domain = '@example.com';
    const atMax = 'a'.repeat(EMAIL_ADDRESS_MAX - domain.length) + domain;
    expect(atMax.length).toBe(EMAIL_ADDRESS_MAX);
    expect(isEmailAddress(atMax)).toBe(true);
    expect(isEmailAddress(`a${atMax}`)).toBe(false);
  });

  it('refuses megabytes of the input the old pattern backtracked on, without scanning it', () => {
    // 'a@' + n dots + ' x' cost the old pattern n² steps: 5 s at 80 KB, hours here.
    for (const evil of [
      `a@${'.'.repeat(4_000_000)} x`,
      `a@${'.'.repeat(4_000_000)}@`,
      `a@${'a.'.repeat(2_000_000)}\t`,
    ]) {
      const started = performance.now();
      expect(isEmailAddress(evil)).toBe(false);
      expect(performance.now() - started).toBeLessThan(100);
    }
  });

  it('takes linear time on the worst input that fits under the cap', () => {
    const evil = `a@${'.'.repeat(EMAIL_ADDRESS_MAX - 4)} x`;
    expect(evil.length).toBe(EMAIL_ADDRESS_MAX);
    const started = performance.now();
    for (let i = 0; i < 10_000; i++) expect(isEmailAddress(evil)).toBe(false);
    // 10,000 addresses is fifty full bulk-send files; the old pattern needed about 1 s for them.
    expect(performance.now() - started).toBeLessThan(500);
  });
});
