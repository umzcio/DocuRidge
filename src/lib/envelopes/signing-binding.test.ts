import { describe, expect, it } from 'vitest';
import { envelopeLayout } from '../audit/binding';
import { LayoutBindingError, changesSettledFields, layoutAfterChange, rowsAfterChange, type LayoutRows } from './signing-binding';

/**
 * The layout a change of recipients records is the checked rows with that
 * one change made to them; the rows read after the writes must give exactly
 * that (the database-backed paths are in audited-transitions.test.ts).
 */

const field = (id: string, recipientId: string, extra: Record<string, unknown> = {}) => ({
  id, recipientId, type: 'TEXT', envelopeItemId: 'item1', page: 1, x: 0.1, y: 0.1, w: 0.2, h: 0.05,
  value: null, meta: null, required: false, attachment: null, defaultValue: null, ...extra,
});
const rows: LayoutRows = {
  routingMode: 'SEQUENTIAL',
  recipients: [
    { id: 'signer', recipientRole: 'SIGNER', name: 'Alice', email: 'alice@example.com', signingOrder: 1, meta: null, signatures: [] },
    {
      id: 'cc', recipientRole: 'CC', name: 'Copy', email: 'copy@example.com', signingOrder: 2, meta: null,
      signatures: [{ fieldId: 'signerText', imagePngBase64: null, typedSignature: 'Copy' }],
    },
  ],
  fields: [
    field('signerText', 'signer'),
    field('ccNote', 'cc', { value: 'For your records', attachment: { filename: 'a.pdf', sha256: 'e'.repeat(64), sizeBytes: 3 } }),
  ],
};

describe('rowsAfterChange', () => {
  it('adds a recipient, with their turn, no fields and no marks', () => {
    const after = rowsAfterChange(rows, { kind: 'add', recipient: { id: 'eli', recipientRole: 'CC', name: 'Eli', email: 'eli@example.com', signingOrder: 3 } });
    expect(after.recipients.map((r) => r.id)).toEqual(['signer', 'cc', 'eli']);
    expect(after.recipients[2]).toMatchObject({ signingOrder: 3, meta: null, signatures: [] });
    expect(after.fields).toEqual(rows.fields);
    expect(after.routingMode).toBe('SEQUENTIAL');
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

  it.each([
    ['the routing mode', (r: LayoutRows): LayoutRows => ({ ...r, routingMode: 'PARALLEL' })],
    ['a signing order', (r: LayoutRows): LayoutRows => ({ ...r, recipients: r.recipients.map((x) => (x.id === 'signer' ? { ...x, signingOrder: 5 } : x)) })],
    ['a field\'s default', (r: LayoutRows): LayoutRows => ({ ...r, fields: [{ ...r.fields[0]!, defaultValue: 'preset' }, r.fields[1]!] })],
  ])('refuses %s changed meanwhile', (_what, alter) => {
    const changed = envelopeLayout(rowsAfterChange(alter(rows), change));
    const err = (() => { try { layoutAfterChange(rows, change, changed); return null; } catch (e) { return e; } })();
    expect(err).toBeInstanceOf(LayoutBindingError);
    expect((err as LayoutBindingError).detail).toEqual({ differs: ['routing, turns or field defaults'], when: 'after the change', change: 'rebind' });
  });

  it('refuses a routing condition set or changed meanwhile', () => {
    const conditioned = (r: LayoutRows): LayoutRows => ({
      ...r, recipients: r.recipients.map((x) => (x.id === 'signer' ? { ...x, meta: { condition: { whenFieldId: 'ccNote', equals: 'no' } } } : x)),
    });
    const changed = envelopeLayout(rowsAfterChange(conditioned(rows), change));
    const err = (() => { try { layoutAfterChange(rows, change, changed); return null; } catch (e) { return e; } })();
    expect(err).toBeInstanceOf(LayoutBindingError);
    expect((err as LayoutBindingError).detail).toEqual({ differs: ['routing conditions'], when: 'after the change', change: 'rebind' });
    // A change keeps every recipient's condition as the checked rows hold it.
    const kept = conditioned(rows);
    expect(layoutAfterChange(kept, change, envelopeLayout(rowsAfterChange(kept, change)))).toHaveProperty('routing');
  });

  it('records the turn of a recipient a correction adds', () => {
    const add = { kind: 'add', recipient: { id: 'eli', recipientRole: 'SIGNER', name: 'Eli', email: 'eli@example.com', signingOrder: 3 } } as const;
    const expected = envelopeLayout(rowsAfterChange(rows, add));
    expect(layoutAfterChange(rows, add, expected)).toEqual(expected);
    // Read back with another turn than the one the change made: refused.
    const other = envelopeLayout(rowsAfterChange(rows, { ...add, recipient: { ...add.recipient, signingOrder: 0 } }));
    expect(() => layoutAfterChange(rows, add, other)).toThrow(LayoutBindingError);
  });
});

describe('changesSettledFields: a change of recipients is refused only where it moves what a settled recipient is shown', () => {
  const when = (whenFieldId: string, equals: string) => ({ meta: { condition: { whenFieldId, equals } } });
  const settledRows = (signerFields: ReturnType<typeof field>[]): LayoutRows => ({
    routingMode: 'PARALLEL',
    recipients: [
      { id: 'alice', recipientRole: 'SIGNER', name: 'Alice', email: 'alice@example.com', signingOrder: 1, meta: null, signatures: [] },
      { id: 'carl', recipientRole: 'SIGNER', name: 'Carl', email: 'carl@example.com', signingOrder: 2, meta: null, signatures: [] },
      { id: 'cc', recipientRole: 'CC', name: 'Copy', email: 'copy@example.com', signingOrder: 9, meta: null, signatures: [] },
    ],
    fields: [
      ...signerFields,
      field('ccname', 'cc', { type: 'NAME' }),
      field('ccpick', 'cc', { type: 'DROPDOWN', value: 'Gold' }),
      field('ccnum', 'cc', { type: 'NUMBER', value: '4' }),
      field('cpick', 'carl', { type: 'DROPDOWN' }),
    ],
  });
  const settled = new Set(['alice']);
  const none = new Set<string>();
  const rename = (recipientId: string, name: string) => ({ kind: 'rebind' as const, recipientId, name, email: `${name.toLowerCase()}@example.com` });
  const remove = (recipientId: string) => ({ kind: 'remove' as const, recipientId });

  it('a condition on the copy recipient\'s NAME: a replacement that meets it differently is refused, one that does not is not', () => {
    const rows = settledRows([field('gated', 'alice', when('ccname', 'Copy'))]);
    expect(changesSettledFields(rows, rename('cc', 'Dana'), settled, none)).toBe(true);
    expect(changesSettledFields(rows, rename('cc', 'Copy'), settled, none)).toBe(false);
  });

  it('a condition on the copy recipient\'s sender-filled DROPDOWN: a replacement goes through, a removal is refused', () => {
    const rows = settledRows([field('gated', 'alice', when('ccpick', 'Gold'))]);
    expect(changesSettledFields(rows, rename('cc', 'Dana'), settled, none)).toBe(false);
    expect(changesSettledFields(rows, remove('cc'), settled, none)).toBe(true);
  });

  it('a FORMULA of the settled recipient that reads the copy recipient: refused where its value would change, though nothing is hidden', () => {
    const rows = settledRows([field('total', 'alice', { type: 'FORMULA', meta: { formula: '{ccnum} * 2' } })]);
    expect(changesSettledFields(rows, rename('cc', 'Dana'), settled, none)).toBe(false);
    expect(changesSettledFields(rows, remove('cc'), settled, none)).toBe(true);
  });

  it('a reference that does not count (another signer of a parallel envelope) changes nothing, and nor does anyone unsettled', () => {
    const rows = settledRows([field('aside', 'alice', when('cpick', ''))]);
    expect(changesSettledFields(rows, rename('carl', 'Dora'), settled, none)).toBe(false);
    expect(changesSettledFields(rows, remove('carl'), settled, none)).toBe(false);
    const gated = settledRows([field('gated', 'alice', when('ccname', 'Copy'))]);
    expect(changesSettledFields(gated, rename('cc', 'Dana'), new Set(), none)).toBe(false);
  });

  it('a signer under the earlier rule reads only their own fields: another recipient\'s change never moves theirs', () => {
    const rows = settledRows([field('gated', 'alice', when('ccname', 'Copy'))]);
    expect(changesSettledFields(rows, rename('cc', 'Dana'), settled, new Set(['alice']))).toBe(false);
  });
});
