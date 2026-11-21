import { describe, expect, it } from 'vitest';
import { BULK_CSV_MAX_BYTES, BULK_CSV_MAX_COLUMNS, BULK_CSV_MAX_ROWS, bulkRowError, parseBulkCsv } from './csv';

function rowsOf(body: string) {
  const out = parseBulkCsv(body);
  if (!out.ok) throw new Error(out.error);
  return out.rows;
}

function errorOf(body: string): string {
  const out = parseBulkCsv(body);
  if (out.ok) throw new Error('expected a refusal');
  return out.error;
}

describe('parseBulkCsv — reading', () => {
  it('reads name and email by header name, in any column order and letter case', () => {
    expect(rowsOf('Dept, EMAIL ,Name\nMath, ada@example.com , Ada Lovelace\nCS,grace@example.com,Grace Hopper')).toEqual([
      { rowNumber: 2, name: 'Ada Lovelace', email: 'ada@example.com' },
      { rowNumber: 3, name: 'Grace Hopper', email: 'grace@example.com' },
    ]);
  });

  it('takes CRLF line ends and a byte-order mark, and skips blank lines without numbering them', () => {
    expect(rowsOf('﻿name,email\r\n\r\nAda,ada@example.com\r\n   \r\nGrace,grace@example.com\r\n')).toEqual([
      { rowNumber: 2, name: 'Ada', email: 'ada@example.com' },
      { rowNumber: 3, name: 'Grace', email: 'grace@example.com' },
    ]);
  });

  it('gives a short row empty cells, and ignores cells past the last column it reads', () => {
    expect(rowsOf('name,email,note\nAda\n,grace@example.com\nAlan,alan@example.com,x,y,z')).toEqual([
      { rowNumber: 2, name: 'Ada', email: '' },
      { rowNumber: 3, name: '', email: 'grace@example.com' },
      { rowNumber: 4, name: 'Alan', email: 'alan@example.com' },
    ]);
  });

  it('reads the last column of a repeated header name, as the parser it replaced did', () => {
    expect(rowsOf('name,email,name\nFirst,ada@example.com,Second')).toEqual([
      { rowNumber: 2, name: 'Second', email: 'ada@example.com' },
    ]);
  });

  it.each(['', '\n\n', 'name,email', 'name,email\n\n  \n'])('refuses %j: no header plus data row', (body) => {
    expect(errorOf(body)).toBe('CSV must have a header row plus at least one data row.');
  });

  it.each(['name,mail\nAda,ada@example.com', 'email\nada@example.com', 'full name,email\nAda,ada@example.com'])(
    'refuses %j: no name or no email column',
    (body) => {
      expect(errorOf(body)).toBe('CSV must include columns named "name" and "email".');
    },
  );
});

describe('parseBulkCsv — bounds', () => {
  const header = (columns: number) =>
    ['name', 'email', ...Array.from({ length: columns - 2 }, (_, i) => `c${i.toString(36)}`)].join(',');

  it('accepts the most columns and rows allowed, and refuses one more of either', () => {
    const rows = (n: number) => 'Ada,ada@example.com\n'.repeat(n);
    expect(rowsOf(`${header(BULK_CSV_MAX_COLUMNS)}\n${rows(BULK_CSV_MAX_ROWS)}`)).toHaveLength(BULK_CSV_MAX_ROWS);
    expect(errorOf(`${header(BULK_CSV_MAX_COLUMNS + 1)}\n${rows(1)}`)).toBe('CSV has too many columns: the limit is 50.');
    expect(errorOf(`${header(2)}\n${rows(BULK_CSV_MAX_ROWS + 1)}`)).toBe('Bulk send is capped at 200 rows; got 201.');
  });

  it('refuses a body over the size limit before looking at a line of it', () => {
    const body = `name,email\n${'x'.repeat(BULK_CSV_MAX_BYTES)}`;
    expect(errorOf(body)).toBe('CSV file is too large: the limit is 1 MB.');
  });

  it('refuses an oversized header in time linear in the file, whatever its shape', () => {
    // The largest file allowed, shaped as the old rows × columns worst case:
    // half header (distinct columns), half one-character rows. The old parser
    // needed 87,000 × 262,000 property writes for it and died of memory first.
    const columns: string[] = [];
    for (let i = 0, size = 0; size < BULK_CSV_MAX_BYTES / 2; i++) {
      const name = `c${i.toString(36)}`;
      columns.push(name);
      size += name.length + 1;
    }
    const wide = columns.join(',');
    const body = `${wide}\n${'x\n'.repeat((BULK_CSV_MAX_BYTES - wide.length - 1) / 2)}`;
    expect(body.length).toBeLessThanOrEqual(BULK_CSV_MAX_BYTES);
    expect(columns.length).toBeGreaterThan(80_000);

    const started = performance.now();
    expect(errorOf(body)).toBe('CSV has too many columns: the limit is 50.');
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('counts the rows of the largest file allowed without building them', () => {
    const body = `name,email\n${'x\n'.repeat((BULK_CSV_MAX_BYTES - 11) / 2)}`;
    const started = performance.now();
    expect(errorOf(body)).toBe(`Bulk send is capped at 200 rows; got ${(BULK_CSV_MAX_BYTES - 11 - 1) / 2}.`);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('splits a row no further than the cells it reads', () => {
    // 200 rows of 2,500 cells each under a two-column header: the rows are read, their tails are not split.
    const body = `name,email\n${`Ada,ada@example.com${',x'.repeat(2_500)}\n`.repeat(BULK_CSV_MAX_ROWS)}`;
    expect(body.length).toBeLessThanOrEqual(BULK_CSV_MAX_BYTES);
    const started = performance.now();
    const rows = rowsOf(body);
    expect(performance.now() - started).toBeLessThan(500);
    expect(rows).toHaveLength(BULK_CSV_MAX_ROWS);
    expect(rows[199]).toEqual({ rowNumber: 201, name: 'Ada', email: 'ada@example.com' });
  });
});

describe('bulkRowError', () => {
  const row = (name: string, email: string) => ({ rowNumber: 7, name, email });

  it('passes an ordinary row, and names and addresses outside ASCII', () => {
    expect(bulkRowError(row('Ada Lovelace', 'ada@example.com'))).toBeNull();
    expect(bulkRowError(row('Zoë Müller-Łukasz 😀', 'zoë@exämple.com'))).toBeNull();
    expect(bulkRowError(row('N'.repeat(120), `${'a'.repeat(308)}@example.com`))).toBeNull();
  });

  it.each([
    ['', 'ada@example.com', 'Row 7: missing name.'],
    ['Ada', '', 'Row 7: missing email.'],
    ['N'.repeat(121), 'ada@example.com', 'Row 7: name is longer than 120 characters.'],
    ['Ada\u0000', 'ada@example.com', 'Row 7: name contains unsupported characters.'],
    ['Ada\rLovelace', 'ada@example.com', 'Row 7: name contains unsupported characters.'],
    ['Ada', `${'a'.repeat(309)}@example.com`, 'Row 7: email is longer than 320 characters.'],
    ['Ada', 'ada\u0007@example.com', 'Row 7: email contains unsupported characters.'],
    ['Ada', 'ada@example', 'Row 7: "ada@example" is not a valid email.'],
    ['Ada', 'ada @example.com', 'Row 7: "ada @example.com" is not a valid email.'],
  ])('refuses name %j, email %j', (name, email, message) => {
    expect(bulkRowError(row(name, email))).toBe(message);
  });

  it('checks a megabyte of name or address by its length alone', () => {
    const started = performance.now();
    expect(bulkRowError(row('N'.repeat(1_000_000), 'ada@example.com'))).toBe('Row 7: name is longer than 120 characters.');
    expect(bulkRowError(row('Ada', `a@${'.'.repeat(1_000_000)} x`))).toBe('Row 7: email is longer than 320 characters.');
    expect(performance.now() - started).toBeLessThan(100);
  });
});
