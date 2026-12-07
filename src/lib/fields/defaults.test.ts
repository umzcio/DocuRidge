import { describe, expect, it } from 'vitest';
import { DEFAULT_FIELD_TYPES, fieldDefault, fieldDefaultsProblem, fieldReadOnly, isStoredDate, storedFieldDefaults } from './defaults';
import { assertFieldDefaultsAllowed, FieldRuleError } from './rules';

describe('isStoredDate', () => {
  it('takes YYYY-MM-DD days the calendar has, and nothing else', () => {
    for (const v of ['2026-12-06', '2024-02-29', '1999-01-31']) expect(isStoredDate(v), v).toBe(true);
    for (const v of ['2025-02-29', '2026-13-01', '2026-00-10', '2026-04-31', '2026-12-6', 'December 6, 2026', '2026-12-06T00:00', ' 2026-12-06', 'Clause 5 is void', '']) {
      expect(isStoredDate(v), v).toBe(false);
    }
  });
});

describe('SECURITY: defaults and the read-only flag only where the signing page shows the value as text', () => {
  const NO_TEXT = ['SIGNATURE', 'INITIALS', 'CHECKBOX', 'NAME', 'EMAIL', 'FORMULA', 'ATTACHMENT', 'APPROVE', 'DECLINE', 'NOTE', 'LINE', 'STAMP', 'DRAWING'];

  it.each(NO_TEXT)('refuses a default, or the read-only flag, on a %s field', (type) => {
    expect(fieldDefaultsProblem([{ type, defaultValue: 'Clause 5 is void' }])).toMatch(/cannot have a default value or be read-only/);
    expect(fieldDefaultsProblem([{ type, readOnly: true }])).toMatch(/cannot have a default value or be read-only/);
    expect(fieldDefault(type, 'Clause 5 is void')).toBeUndefined();
    expect(fieldReadOnly(type, { readOnly: true }, 'Clause 5 is void')).toBe(false);
  });

  it('refuses a DATE default that is not a date as stored', () => {
    expect(fieldDefaultsProblem([{ type: 'DATE', defaultValue: 'Clause 5 is void', readOnly: true }])).toMatch(/YYYY-MM-DD/);
    expect(fieldDefaultsProblem([{ type: 'DATE', defaultValue: 'December 6, 2026' }])).toMatch(/YYYY-MM-DD/);
    expect(fieldDefault('DATE', 'Clause 5 is void')).toBeUndefined();
    expect(fieldReadOnly('DATE', { readOnly: true }, 'Clause 5 is void')).toBe(false);
  });

  it('control: the defaults the builder offers, and a locked date, are allowed', () => {
    for (const type of DEFAULT_FIELD_TYPES) {
      const value = type === 'DATE' ? '2026-12-06' : 'Net 30';
      expect(fieldDefaultsProblem([{ type, defaultValue: value, readOnly: true }]), type).toBeNull();
      expect(fieldDefault(type, value)).toBe(value);
      expect(fieldReadOnly(type, { readOnly: true }, value)).toBe(true);
    }
    // Fields as the builder posts them: no default, the flag off.
    expect(fieldDefaultsProblem([{ type: 'SIGNATURE', readOnly: false }, { type: 'DATE', defaultValue: '' }])).toBeNull();
  });

  it('reads stored rows, the flag from their meta, and throws for send', () => {
    const rows = [{ type: 'ATTACHMENT', defaultValue: null, meta: { readOnly: true } }];
    expect(storedFieldDefaults(rows)).toEqual([{ type: 'ATTACHMENT', defaultValue: null, readOnly: true }]);
    expect(() => assertFieldDefaultsAllowed(rows)).toThrow(FieldRuleError);
    expect(() => assertFieldDefaultsAllowed([{ type: 'TEXT', defaultValue: 'x', meta: null }])).not.toThrow();
  });
});
