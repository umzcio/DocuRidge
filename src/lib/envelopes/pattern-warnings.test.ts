import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findFields: vi.fn(),
  findItems: vi.fn(),
}));

vi.mock('../prisma', () => ({
  prisma: {
    field: { findMany: mocks.findFields },
    envelopeItem: { findMany: mocks.findItems },
  },
}));

import { _resetFieldPatternLimits } from '../fields/pattern-server';
import { fieldPlace, storedPatternWarnings } from './pattern-warnings';

const P = String.raw;
// A phone rule whose optional separators let its repeats share the digits:
// a second on 256 of them.
const SLOW_PHONE = P`^\d+[ -]?\d+[ -]?\d+[ -]?\d+$`;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findItems.mockResolvedValue([{ id: 'item1', title: 'Lease' }, { id: 'item2', title: 'Addendum' }]);
});

afterEach(() => _resetFieldPatternLimits());

describe('storedPatternWarnings', () => {
  it('names each field whose stored pattern is slow, by type, page and document, and no other field', async () => {
    mocks.findFields.mockResolvedValue([
      { type: 'TEXT', page: 1, envelopeItemId: 'item1', meta: { pattern: P`^\d{5}$` } },
      { type: 'PHONE', page: 2, envelopeItemId: 'item1', meta: { pattern: SLOW_PHONE } },
      { type: 'TEXT', page: 1, envelopeItemId: 'item2', meta: null },
      { type: 'TEXT', page: 3, envelopeItemId: 'item2', meta: { pattern: SLOW_PHONE } },
    ]);
    expect(await storedPatternWarnings({ envelopeId: 'env1', orgId: 'org1', context: 'sent' })).toEqual([
      P`The format rule on the PHONE field on page 2 of "Lease" (${SLOW_PHONE}) can take too long to check, so a signer who enters a long value there may be refused. A sent envelope's fields cannot be changed: to fix it, void this envelope and send it again with the rule's repeats bounded, for example \d{1,4} in place of \d+.`,
      P`The format rule on the TEXT field on page 3 of "Addendum" (${SLOW_PHONE}) can take too long to check, so a signer who enters a long value there may be refused. A sent envelope's fields cannot be changed: to fix it, void this envelope and send it again with the rule's repeats bounded, for example \d{1,4} in place of \d+.`,
    ]);
    // Only this organisation's envelope, and never the fields that hold images.
    expect(mocks.findFields).toHaveBeenCalledWith(expect.objectContaining({
      where: { envelopeId: 'env1', envelope: { orgId: 'org1' }, type: { notIn: ['SIGNATURE', 'INITIALS', 'STAMP', 'DRAWING'] } },
      select: { type: true, page: true, envelopeItemId: true, meta: true },
    }));
  });

  it('says what can be done where the sender is reading it', async () => {
    mocks.findFields.mockResolvedValue([{ type: 'PHONE', page: 2, envelopeItemId: 'item1', meta: { pattern: SLOW_PHONE } }]);
    const [draft] = await storedPatternWarnings({ envelopeId: 'env1', orgId: 'org1', context: 'draft' });
    expect(draft).toMatch(/To fix it before sending, bound the rule's repeats, for example \\d\{1,4\} in place of \\d\+\.$/);
    const [template] = await storedPatternWarnings({ envelopeId: 'tpl1', orgId: 'org1', context: 'template' });
    expect(template).toMatch(/bound the rule's repeats in the template, for example \\d\{1,4\} in place of \\d\+\. Envelopes already sent from it cannot be changed: void them and send again\.$/);
  });

  it('says nothing for an envelope with no slow pattern, and reads no documents for one with no pattern', async () => {
    mocks.findFields.mockResolvedValue([{ type: 'TEXT', page: 1, envelopeItemId: 'item1', meta: { pattern: P`^\d{5}$` } }]);
    expect(await storedPatternWarnings({ envelopeId: 'env1', orgId: 'org1', context: 'sent' })).toEqual([]);
    mocks.findItems.mockClear();
    mocks.findFields.mockResolvedValue([{ type: 'TEXT', page: 1, envelopeItemId: 'item1', meta: { readOnly: true } }]);
    expect(await storedPatternWarnings({ envelopeId: 'env1', orgId: 'org1', context: 'sent' })).toEqual([]);
    expect(mocks.findItems).not.toHaveBeenCalled();
  });

  it('never fails the page it is shown on', async () => {
    mocks.findFields.mockRejectedValue(new Error('database is down'));
    expect(await storedPatternWarnings({ envelopeId: 'env1', orgId: 'org1', context: 'sent' })).toEqual([]);
  });

  it('names a field as sending does', () => {
    expect(fieldPlace('PHONE', 2, 'Lease')).toBe('the PHONE field on page 2 of "Lease"');
    expect(fieldPlace('TEXT', 1, undefined)).toBe('the TEXT field on page 1 of "the document"');
  });
});
