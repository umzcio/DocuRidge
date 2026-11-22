import { describe, expect, it } from 'vitest';
import { envelopeLayout } from '../audit/binding';
import { LayoutBindingError, layoutAfterChange, rowsAfterChange, type LayoutRows } from './signing-binding';

/**
 * The layout a change of recipients records is the checked rows with that
 * one change made to them; the rows read after the writes must give exactly
 * that (the database-backed paths are in audited-transitions.test.ts).
 */

const field = (id: string, recipientId: string, extra: Record<string, unknown> = {}) => ({
  id, recipientId, type: 'TEXT', envelopeItemId: 'item1', page: 1, x: 0.1, y: 0.1, w: 0.2, h: 0.05,
  value: null, meta: null, required: false, attachment: null, ...extra,
});
const rows: LayoutRows = {
  recipients: [
    { id: 'signer', recipientRole: 'SIGNER', name: 'Alice', email: 'alice@example.com', signatures: [] },
    {
      id: 'cc', recipientRole: 'CC', name: 'Copy', email: 'copy@example.com',
      signatures: [{ fieldId: 'signerText', imagePngBase64: null, typedSignature: 'Copy' }],
    },
  ],
  fields: [
    field('signerText', 'signer'),
    field('ccNote', 'cc', { value: 'For your records', attachment: { filename: 'a.pdf', sha256: 'e'.repeat(64), sizeBytes: 3 } }),
  ],
};

describe('rowsAfterChange', () => {
  it('adds a recipient with no fields and no marks', () => {
    const after = rowsAfterChange(rows, { kind: 'add', recipient: { id: 'eli', recipientRole: 'CC', name: 'Eli', email: 'eli@example.com' } });
    expect(after.recipients.map((r) => r.id)).toEqual(['signer', 'cc', 'eli']);
    expect(after.recipients[2]!.signatures).toEqual([]);
    expect(after.fields).toEqual(rows.fields);
  });

  it('points a recipient at someone else, and takes the files off their fields only', () => {
    const after = rowsAfterChange(rows, { kind: 'rebind', recipientId: 'cc', name: 'Dana', email: 'dana@example.com' });
    expect(after.recipients[1]).toMatchObject({ id: 'cc', recipientRole: 'CC', name: 'Dana', email: 'dana@example.com' });
    expect(after.recipients[0]).toEqual(rows.recipients[0]);
    expect(after.fields.find((f) => f.id === 'ccNote')).toMatchObject({ value: 'For your records', attachment: null });
    expect(after.fields.find((f) => f.id === 'signerText')).toEqual(rows.fields[0]);
  });

  it('removes a recipient with their fields, and unanchors a mark that named one of them', () => {
    const after = rowsAfterChange(rows, { kind: 'remove', recipientId: 'signer' });
    expect(after.recipients.map((r) => r.id)).toEqual(['cc']);
    expect(after.recipients[0]!.signatures).toEqual([{ fieldId: null, imagePngBase64: null, typedSignature: 'Copy' }]);
    expect(after.fields.map((f) => f.id)).toEqual(['ccNote']);
  });
});

describe('layoutAfterChange', () => {
  const change = { kind: 'rebind', recipientId: 'cc', name: 'Dana', email: 'dana@example.com' } as const;

  it('records the checked rows plus the change, when the rows read after the writes give exactly that', () => {
    const expected = envelopeLayout(rowsAfterChange(rows, change));
    expect(layoutAfterChange(rows, change, expected)).toEqual(expected);
  });

  it('refuses rows that changed in any other way meanwhile, naming only what differs', () => {
    const moved = envelopeLayout(rowsAfterChange({ ...rows, fields: [{ ...rows.fields[0]!, y: 0.9 }, rows.fields[1]!] }, change));
    const err = (() => { try { layoutAfterChange(rows, change, moved); return null; } catch (e) { return e; } })();
    expect(err).toBeInstanceOf(LayoutBindingError);
    expect((err as LayoutBindingError).detail).toEqual({ differs: ['field placement'], when: 'after the change', change: 'rebind' });
  });
});
