import { describe, expect, it } from 'vitest';
import {
  BUILDER_MAX_RECIPIENTS,
  BuilderSectionTooLargeError,
  MAX_FIELD_OPTIONS,
  countJsonValues,
  documentsBudget,
  fieldWithTooManyOptions,
  fieldsBudget,
  parseBoundedJson,
  recipientsBudget,
} from './builder-input';
import { DEFAULT_ENVELOPE_MAX_FIELDS } from './field-caps';
import { MAX_DOCUMENT_TITLE_LENGTH, documentTitleTooLong } from './document-title';
import { MAX_TYPED_FORMULA_LENGTH } from '../formula/eval';

/** How many values JSON.parse builds from `text`, counted on what it built. */
function valuesBuilt(text: string): number {
  const walk = (v: unknown): number =>
    Array.isArray(v) ? 1 + v.reduce((n: number, x) => n + walk(x), 0)
      : v !== null && typeof v === 'object' ? 1 + Object.values(v).reduce((n: number, x) => n + walk(x), 0)
        : 1;
  return walk(JSON.parse(text));
}

describe('countJsonValues', () => {
  it.each([
    '[]', '{}', '0', '"a,b"', '[1,2,3]', '[[],[],{}]', '{"a":[1,2],"b":{"c":"]"}}',
    '["\\"", ",", "\\\\", "\\\\\\"[,{", "\\u0022,"]',
    JSON.stringify({ s: 'x'.repeat(100_000), list: ['a', 'b', ['c', { d: 'e,f' }]] }),
  ])('is never fewer than the values JSON.parse builds (%#)', (text) => {
    expect(countJsonValues(text, Number.MAX_SAFE_INTEGER)).toBeGreaterThanOrEqual(valuesBuilt(text));
  });

  it('counts nothing inside strings, escaped quotes included', () => {
    expect(countJsonValues(JSON.stringify(['",[{,'.repeat(1000)]), 10)).toBeLessThanOrEqual(2);
  });

  it('stops as soon as the count passes the limit', () => {
    expect(countJsonValues(`[${'0,'.repeat(1_000_000)}0]`, 100)).toBe(101);
  });

  it('counts text holding more strings than JSON could as over the limit', () => {
    expect(countJsonValues(`[${'"a"'.repeat(1_000_000)}]`, 100)).toBe(101);
  });
});

describe('parseBoundedJson', () => {
  it('parses a section within its budget', () => {
    expect(parseBoundedJson('Fields', '[{"a":[1]}]', { maxChars: 100, maxValues: 4 })).toEqual([{ a: [1] }]);
  });

  it.each([
    ['too long', '[1]', { maxChars: 2, maxValues: 100 }],
    ['too many values', '[1,2,3]', { maxChars: 100, maxValues: 3 }],
  ])('refuses a section %s, naming it', (_name, text, budget) => {
    expect(() => parseBoundedJson('Fields', text, budget)).toThrow(BuilderSectionTooLargeError);
    expect(() => parseBoundedJson('Fields', text, budget)).toThrow(/^Fields holds more than an envelope can\./);
  });
});

describe('the budgets fit the largest sections a sender can make', () => {
  const within = (text: string, budget: { maxChars: number; maxValues: number }) => {
    expect(text.length).toBeLessThanOrEqual(budget.maxChars);
    expect(countJsonValues(text, budget.maxValues)).toBeLessThanOrEqual(budget.maxValues);
  };
  const id = (i: number) => `${'0'.repeat(28)}${String(i).padStart(8, '0')}`; // a UUID's length

  it('documents: names of control characters at the longest', () => {
    const files = 25;
    const docs = Array.from({ length: files }, (_, i) => ({
      clientId: id(i), filename: '\u0001'.repeat(MAX_DOCUMENT_TITLE_LENGTH), pageCount: 2000, order: i + 1, canonicalSha256: 'f'.repeat(64),
    }));
    within(JSON.stringify(docs), documentsBudget(files));
  });

  it('recipients: every string at its limit, every recipient with a condition', () => {
    const recipients = Array.from({ length: BUILDER_MAX_RECIPIENTS }, (_, i) => ({
      clientId: id(i), name: 'N'.repeat(120), email: `${'e'.repeat(64)}@${'d'.repeat(240)}.example`.slice(0, 320),
      signingOrder: i + 1, role: 'IN_PERSON_SIGNER', accessCode: 'ABCDEF123456',
      condition: { whenFieldId: id(i), equals: 'v'.repeat(2000) },
    }));
    within(JSON.stringify(recipients), recipientsBudget());
  });

  it('fields: every field with every property and the most options', () => {
    const fields = Array.from({ length: DEFAULT_ENVELOPE_MAX_FIELDS }, (_, i) => ({
      id: id(i), documentClientId: id(0), recipientClientId: id(1), type: 'DROPDOWN', page: 1,
      x: 0.1, y: 0.1, w: 0.1, h: 0.1, required: true, defaultValue: 'd', readOnly: false, charLimit: 10,
      pattern: '^a$', patternMessage: 'm', min: 0, max: 1, dataLabel: 'l',
      options: Array.from({ length: MAX_FIELD_OPTIONS }, (_, o) => `option ${o}`),
      formula: '{a}'.repeat(MAX_TYPED_FORMULA_LENGTH / 3), noteText: 'n', stampImageBase64: 'AAAA', stampMimeType: 'image/png',
      condition: { whenFieldId: id(2), equals: 'x' },
    }));
    within(JSON.stringify(fields), fieldsBudget(DEFAULT_ENVELOPE_MAX_FIELDS));
  });
});

describe('fieldWithTooManyOptions', () => {
  it('names the first field over the limit, and none at it', () => {
    const at = { options: new Array(MAX_FIELD_OPTIONS).fill('x') };
    const over = { options: new Array(MAX_FIELD_OPTIONS + 1).fill('x') };
    expect(fieldWithTooManyOptions([at, null, 3, { options: 'x' }])).toBe(-1);
    expect(fieldWithTooManyOptions([at, over, over])).toBe(1);
  });
});

describe('documentTitleTooLong', () => {
  it.each([
    ['', false],
    ['a'.repeat(255), false],
    ['a'.repeat(256), true],
    ['😀'.repeat(255), false],
    ['😀'.repeat(256), true],
    [`${'😀'.repeat(200)}${'a'.repeat(56)}`, true],
    ['a'.repeat(10_000_000), true],
  ])('%#', (title, tooLong) => {
    expect(documentTitleTooLong(title)).toBe(tooLong);
  });
});
