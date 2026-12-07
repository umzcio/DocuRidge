import { describe, expect, it } from 'vitest';
import { initialFieldValues } from './initial-values';

const pat = { name: 'Pat Signer', email: 'pat@example.com', jobTitle: 'Clerk', company: 'Acme' };

describe('SECURITY: the signing page starts a field only with text it shows as the field\'s value', () => {
  it('starts no ATTACHMENT, CHECKBOX, SIGNATURE, APPROVE, FORMULA or DRAWING with a sender default (they show an upload, a box, a mark), so submits none', () => {
    const fields = ['ATTACHMENT', 'CHECKBOX', 'SIGNATURE', 'INITIALS', 'APPROVE', 'FORMULA', 'DRAWING', 'STAMP']
      .map((type) => ({ id: type, type, defaultValue: 'Clause 5 is void', readOnly: false }));
    expect(initialFieldValues(fields, pat)).toEqual({});
  });

  it('starts no DATE with a default that is not a date, nor an unlocked DATE with one (the server dates it)', () => {
    expect(initialFieldValues([
      { id: 'text', type: 'DATE', defaultValue: 'Clause 5 is void', readOnly: false },
      { id: 'unlocked', type: 'DATE', defaultValue: '2026-01-31', readOnly: false },
    ], pat)).toEqual({});
  });

  it('control: a locked date, text defaults, the recipient\'s name and email and their profile start as before', () => {
    expect(initialFieldValues([
      { id: 'd', type: 'DATE', defaultValue: '2026-01-31', readOnly: true },
      { id: 't', type: 'TEXT', defaultValue: 'Net 30' },
      { id: 'o', type: 'DROPDOWN', defaultValue: 'Yes' },
      { id: 'n', type: 'NAME', defaultValue: 'Someone else' },
      { id: 'e', type: 'EMAIL' },
      { id: 'j', type: 'JOB_TITLE' },
      { id: 'c', type: 'COMPANY', defaultValue: 'Locked Co', readOnly: true },
    ], pat)).toEqual({ d: '2026-01-31', t: 'Net 30', o: 'Yes', n: 'Pat Signer', e: 'pat@example.com', j: 'Clerk', c: 'Locked Co' });
  });
});
