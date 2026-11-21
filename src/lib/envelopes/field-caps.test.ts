import { describe, expect, it } from 'vitest';
import {
  FieldCapError,
  assertCanAddField,
  assertFieldCaps,
  assertPatternFieldCap,
  fieldMetaPattern,
  getFieldCaps,
  getPatternFieldCap,
  submittedKeysAreOwnFields,
} from './field-caps';

/** `count` fields spread over pages of one document, `perPage` to a page. */
const spread = (count: number, perPage = 100, document: string | number = 'd1') =>
  Array.from({ length: count }, (_, i) => ({ document, page: Math.floor(i / perPage) + 1 }));

describe('field caps', () => {
  it('defaults to 2000 per envelope and 200 per page', () => {
    expect(getFieldCaps()).toEqual({ perEnvelope: 2000, perPage: 200 });
  });

  it('passes at the envelope cap and refuses one past it', () => {
    expect(() => assertFieldCaps(spread(2000))).not.toThrow();
    expect(() => assertFieldCaps(spread(2001))).toThrow(new FieldCapError('An envelope can have at most 2000 fields.'));
  });

  it('refuses 201 fields on one page of one document', () => {
    expect(() => assertFieldCaps(spread(201, 201))).toThrow('A page can have at most 200 fields.');
  });

  it('counts a page per document', () => {
    const fields = [...spread(200, 200, 'd1'), ...spread(200, 200, 'd2')];
    expect(() => assertFieldCaps(fields)).not.toThrow();
  });

  it('reads the caps from the environment', () => {
    process.env.ENVELOPE_MAX_FIELDS = '5';
    try {
      expect(getFieldCaps().perEnvelope).toBe(5);
    } finally {
      delete process.env.ENVELOPE_MAX_FIELDS;
    }
  });

  it('checks one more field against existing counts', () => {
    expect(() => assertCanAddField({ envelopeCount: 1999, pageCount: 199 })).not.toThrow();
    expect(() => assertCanAddField({ envelopeCount: 2000, pageCount: 0 })).toThrow(/at most 2000 fields/);
    expect(() => assertCanAddField({ envelopeCount: 10, pageCount: 200 })).toThrow(/at most 200 fields/);
  });
});

describe('patterned fields per recipient', () => {
  const patterned = (n: number, recipient: string) =>
    Array.from({ length: n }, () => ({ recipient, pattern: '^\\d+$' as string | undefined }));

  it('passes at the cap and refuses one past it, per recipient', () => {
    expect(() => assertPatternFieldCap([...patterned(200, 'r1'), ...patterned(200, 'r2')])).not.toThrow();
    expect(() => assertPatternFieldCap([...patterned(200, 'r1'), ...patterned(201, 'r2')]))
      .toThrow(new FieldCapError('A recipient can have at most 200 fields with a validation pattern.'));
  });

  it('counts only fields that carry a pattern', () => {
    const plain = Array.from({ length: 2000 }, () => ({ recipient: 'r1', pattern: undefined }));
    expect(() => assertPatternFieldCap([...plain, ...patterned(200, 'r1')])).not.toThrow();
  });

  it('reads the cap from the environment', () => {
    process.env.ENVELOPE_MAX_PATTERN_FIELDS_PER_RECIPIENT = '3';
    try {
      expect(getPatternFieldCap()).toBe(3);
      expect(() => assertPatternFieldCap(patterned(4, 'r1'))).toThrow(/at most 3 fields/);
    } finally {
      delete process.env.ENVELOPE_MAX_PATTERN_FIELDS_PER_RECIPIENT;
    }
  });

  it('reads a pattern only from stored meta that holds one as text', () => {
    expect(fieldMetaPattern({ pattern: '^a$' })).toBe('^a$');
    expect(fieldMetaPattern({ pattern: '' })).toBeUndefined();
    expect(fieldMetaPattern({ pattern: 5 })).toBeUndefined();
    expect(fieldMetaPattern(null)).toBeUndefined();
    expect(fieldMetaPattern('^a$')).toBeUndefined();
  });
});

describe('submittedKeysAreOwnFields', () => {
  const own = new Set(['f1', 'f2']);

  it('accepts any subset of the recipient\'s own field ids', () => {
    expect(submittedKeysAreOwnFields({}, own)).toBe(true);
    expect(submittedKeysAreOwnFields({ f2: 'x' }, own)).toBe(true);
    expect(submittedKeysAreOwnFields({ f1: 'x', f2: '' }, own)).toBe(true);
  });

  it('refuses a foreign key, and names an Object.prototype member no field', () => {
    expect(submittedKeysAreOwnFields({ f1: 'x', f3: 'x' }, own)).toBe(false);
    expect(submittedKeysAreOwnFields(JSON.parse('{"__proto__":"x"}'), own)).toBe(false);
    expect(submittedKeysAreOwnFields({ toString: 'x' }, own)).toBe(false);
  });
});
