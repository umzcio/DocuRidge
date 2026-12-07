import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createDraft: vi.fn(), addEnvelopeFile: vi.fn(), addRecipient: vi.fn(),
  addField: vi.fn(), sendEnvelope: vi.fn(), previewEnvelopeFile: vi.fn(),
  envelopeUpdate: vi.fn(), metaUpsert: vi.fn(), fieldUpdate: vi.fn(), recipientUpdate: vi.fn(),
}));
const auth = vi.hoisted(() => ({
  session: null as null | { user: { id: string }; orgId: string; role: string },
  checkRateLimit: vi.fn(),
  prepareUploadedPdf: vi.fn(),
}));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/navigation', () => ({ redirect: (url: string) => { throw new Error(`REDIRECT:${url}`); } }));
const afterResponse = vi.hoisted(() => [] as Array<() => void>);
vi.mock('next/server', () => ({ after: (fn: () => void) => { afterResponse.push(fn); } }));
vi.mock('@/lib/auth/session', () => ({
  getSession: async () => auth.session,
  captureClientContext: () => ({ ipAddress: '127.0.0.1' }),
}));
vi.mock('@/lib/envelopes/service', () => mocks);
vi.mock('@/lib/envelopes/lifecycle', () => ({ sendEnvelope: mocks.sendEnvelope }));
vi.mock('@/lib/prisma', () => ({ prisma: {
  envelope: { update: mocks.envelopeUpdate }, envelopeMeta: { upsert: mocks.metaUpsert },
  // The second pass, which rewrites conditions and formulas to stored ids.
  field: { findUnique: async () => ({ meta: {} }), update: mocks.fieldUpdate },
  recipient: { update: mocks.recipientUpdate },
} }));
vi.mock('@/lib/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/storage')>()),
  prepareUploadedPdf: auth.prepareUploadedPdf,
}));
vi.mock('@/lib/ratelimit', () => ({ checkRateLimit: auth.checkRateLimit }));
vi.mock('@/lib/logger', () => ({ childLogger: () => ({ warn: vi.fn(), error: vi.fn() }) }));
// The organisation's stamp budget: the check before anything is written, and a
// refusal (stamp-budget.ts). The charge itself is addField's, with each row.
const budget = vi.hoisted(() => ({ charge: vi.fn(), room: vi.fn() }));
vi.mock('@/lib/envelopes/stamp-budget', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/envelopes/stamp-budget')>()),
  chargeOrgStampBytes: budget.charge,
  assertOrgStampRoom: budget.room,
}));
// The real timing, counted: a request refused for what it says should never get as far.
const timing = vi.hoisted(() => ({ calls: 0 }));
vi.mock('@/lib/fields/pattern-server', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/fields/pattern-server')>();
  return {
    ...real,
    checkFieldPatternSpeeds: (...args: Parameters<typeof real.checkFieldPatternSpeeds>) => {
      timing.calls++;
      return real.checkFieldPatternSpeeds(...args);
    },
  };
});

import { createAndSendEnvelopeAction, previewDocumentAction } from './actions';
import { MAX_RULE_CHAIN_LINKS } from '@/lib/fields/rules';
import { MAX_FORMULA_LENGTH, MAX_TYPED_FORMULA_LENGTH, formulaReferences } from '@/lib/formula/eval';
import { OUT_OF_TIME_MESSAGE, UploadValidationError } from '@/lib/storage';
import { reserveResidentBytes, residentBytesHeld } from '@/lib/resident-bytes';
import type { RequestDeadline } from '@/lib/request-deadline';
import { z } from 'zod';
import { makePng, maximalPng } from '@/lib/signing/__fixtures__/images';

/** The sha256 of the canonical copy the builder reviewed. */
const REVIEWED = 'c'.repeat(64);
const signer = { clientId: 'signer', name: 'Test Signer', email: 'signer@example.com', signingOrder: 1, role: 'SIGNER' };
const approver = { clientId: 'approver', name: 'Test Approver', email: 'approver@example.com', signingOrder: 2, role: 'APPROVER' };
const field = { id: 'field', documentClientId: 'document', recipientClientId: 'signer', type: 'SIGNATURE', page: 1, x: 0.1, y: 0.2, w: 0.2, h: 0.1, required: true };

function submission(options: { recipients?: object[]; fields?: object[]; intent?: string; autoReminders?: string } = {}) {
  const data = new FormData();
  data.set('document', new File(['%PDF-test'], 'test.pdf', { type: 'application/pdf' }));
  data.set('documents', JSON.stringify([{ clientId: 'document', filename: 'test.pdf', pageCount: 1, order: 1, canonicalSha256: REVIEWED }]));
  data.set('recipients', JSON.stringify(options.recipients ?? [signer]));
  data.set('fields', JSON.stringify(options.fields ?? [field]));
  data.set('title', 'Signing test');
  data.set('intent', options.intent ?? 'send');
  data.set('autoReminders', options.autoReminders ?? 'true');
  return data;
}

beforeEach(() => {
  vi.resetAllMocks();
  timing.calls = 0;
  auth.session = { user: { id: 'user' }, orgId: 'org', role: 'ADMIN' };
  auth.checkRateLimit.mockResolvedValue({ allowed: true, count: 1, limit: 30, retryAfterSeconds: 60 });
  // The canonical copy made at save is the one the builder reviewed.
  auth.prepareUploadedPdf.mockImplementation(async (buffer: Buffer) => ({
    buffer, canonical: { bytes: new Uint8Array(), sha256: REVIEWED, pageCount: 1, sealCost: { pages: 1, objects: 1, bytes: 1 } },
    release: vi.fn(),
  }));
  mocks.createDraft.mockResolvedValue({ id: 'envelope' });
  mocks.addEnvelopeFile.mockResolvedValue({ item: { id: 'item', pageCount: 1 } });
  mocks.addRecipient.mockResolvedValue({ id: 'recipient' });
  mocks.addField.mockResolvedValue({ id: 'field-db' });
});

describe('create-and-send validation before persistence', () => {
  it('rejects an all-optional AI field set before creating a draft or sending mail', async () => {
    const result = await createAndSendEnvelopeAction({ ok: false }, submission({ fields: [{ ...field, required: false }] }));
    expect(result.error).toMatch(/required/i);
    expect(mocks.createDraft).not.toHaveBeenCalled();
    expect(mocks.sendEnvelope).not.toHaveBeenCalled();
  });

  it('allows approvers without fields alongside a signer', async () => {
    await expect(createAndSendEnvelopeAction({ ok: false }, submission({ recipients: [signer, approver] })))
      .rejects.toThrow('REDIRECT:/dashboard/envelopes/envelope');
    expect(mocks.sendEnvelope).toHaveBeenCalledOnce();
  });

  it('allows an approval-only envelope without artificial signature fields', async () => {
    await expect(createAndSendEnvelopeAction({ ok: false }, submission({ recipients: [approver], fields: [] })))
      .rejects.toThrow('REDIRECT:/dashboard/envelopes/envelope');
    expect(mocks.sendEnvelope).toHaveBeenCalledOnce();
  });

  it('rejects CC-only sends before creating a draft', async () => {
    const result = await createAndSendEnvelopeAction({ ok: false }, submission({ recipients: [{ ...signer, role: 'CC' }] }));
    expect(result.error).toMatch(/signer|approver/i);
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('rejects more than 2000 fields before creating a draft', async () => {
    const data = submission({
      fields: Array.from({ length: 2001 }, (_, i) => ({ ...field, id: `f${i}`, page: (i % 20) + 1 })),
    });
    data.set('documents', JSON.stringify([{ clientId: 'document', filename: 'test.pdf', pageCount: 20, order: 1, canonicalSha256: REVIEWED }]));
    await expect(createAndSendEnvelopeAction({ ok: false }, data)).resolves.toEqual({
      ok: false,
      error: 'An envelope can have at most 2000 fields.',
    });
    expect(mocks.createDraft).not.toHaveBeenCalled();
    expect(mocks.sendEnvelope).not.toHaveBeenCalled();
  });

  it('rejects more than 200 fields on one page before creating a draft', async () => {
    const result = await createAndSendEnvelopeAction(
      { ok: false },
      submission({ fields: Array.from({ length: 201 }, (_, i) => ({ ...field, id: `f${i}` })) }),
    );
    expect(result).toEqual({ ok: false, error: 'A page can have at most 200 fields.' });
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('rejects more than 200 patterned fields for one recipient before creating a draft', async () => {
    const patterned = (n: number) => Array.from({ length: n }, (_, i) => ({
      ...field, id: `f${i}`, type: 'TEXT', page: (i % 2) + 1, pattern: '^\\d{5}$',
    }));
    const documents = JSON.stringify([{ clientId: 'document', filename: 'test.pdf', pageCount: 2, order: 1, canonicalSha256: REVIEWED }]);
    const over = submission({ fields: patterned(201) });
    over.set('documents', documents);
    await expect(createAndSendEnvelopeAction({ ok: false }, over)).resolves.toEqual({
      ok: false,
      error: 'A recipient can have at most 200 fields with a validation pattern.',
    });
    expect(mocks.createDraft).not.toHaveBeenCalled();

    const atCap = submission({ fields: patterned(200).map((f) => ({ ...f, page: 1 })) });
    await expect(createAndSendEnvelopeAction({ ok: false }, atCap)).rejects.toThrow('REDIRECT:');
    expect(mocks.createDraft).toHaveBeenCalledOnce();
  });

  it('rejects an off-page field before uploading any document', async () => {
    const result = await createAndSendEnvelopeAction({ ok: false }, submission({ fields: [{ ...field, x: 0.95 }] }));
    expect(result.error).toMatch(/page bounds/i);
    expect(mocks.createDraft).not.toHaveBeenCalled();
    expect(mocks.addEnvelopeFile).not.toHaveBeenCalled();
  });

  it('keeps incomplete drafts saveable', async () => {
    await expect(createAndSendEnvelopeAction({ ok: false }, submission({ recipients: [], fields: [], intent: 'save' })))
      .rejects.toThrow('REDIRECT:/dashboard/envelopes/envelope');
    expect(mocks.sendEnvelope).not.toHaveBeenCalled();
  });

  describe('conditions and formulas the server could not enforce', () => {
    const bob = { ...signer, clientId: 'bob', name: 'Bob', email: 'bob@example.com', signingOrder: 2 };
    const at = (o: Record<string, unknown>) => ({ ...field, required: false, ...o });

    it.each(['NOTE', 'DECLINE', 'LINE', 'STAMP'])('refuses a condition on a %s field before creating a draft', async (type) => {
      const result = await createAndSendEnvelopeAction({ ok: false }, submission({
        fields: [field, at({ id: 'src', type, y: 0.4 }), at({ id: 'dep', type: 'TEXT', y: 0.6, condition: { whenFieldId: 'src', equals: '' } })],
      }));
      expect(result.error).toMatch(/holds no value to compare/);
      expect(mocks.createDraft).not.toHaveBeenCalled();
    });

    it.each([
      ['a text default on an ATTACHMENT', { type: 'ATTACHMENT', defaultValue: 'Clause 5 is void' }, /cannot have a default value or be read-only/],
      ['a read-only DATE whose default is not a date', { type: 'DATE', defaultValue: 'Clause 5 is void', readOnly: true }, /YYYY-MM-DD/],
    ])('SECURITY: refuses %s before creating a draft, on save too', async (_what, over, message) => {
      const result = await createAndSendEnvelopeAction({ ok: false }, submission({
        intent: 'save', fields: [field, at({ id: 'x', y: 0.4, ...over })],
      }));
      expect(result.error).toMatch(message);
      expect(mocks.createDraft).not.toHaveBeenCalled();
    });

    it("refuses a formula reading a later signer's field by its data label, on save too", async () => {
      const result = await createAndSendEnvelopeAction({ ok: false }, submission({
        intent: 'save',
        recipients: [signer, bob],
        fields: [
          field,
          at({ id: 'bnum', recipientClientId: 'bob', type: 'NUMBER', y: 0.4, dataLabel: 'amount' }),
          at({ id: 'tot', type: 'FORMULA', y: 0.6, formula: '{ amount } * 2' }),
        ],
      }));
      expect(result.error).toMatch(/does not sign before/);
      expect(mocks.createDraft).not.toHaveBeenCalled();
    });

    it.each(['{'.repeat(2000), '{ amount } * {', '{} + 1', '{amount} % 2'])(
      'refuses a formula the evaluator cannot read (%j) before creating a draft, on save too',
      async (formula) => {
        const result = await createAndSendEnvelopeAction({ ok: false }, submission({
          intent: 'save',
          fields: [field, at({ id: 'num', type: 'NUMBER', y: 0.4, dataLabel: 'amount' }), at({ id: 'tot', type: 'FORMULA', y: 0.6, formula })],
        }));
        expect(result.error).toMatch(/^A formula cannot be read as written \(/);
        expect(mocks.createDraft).not.toHaveBeenCalled();
      },
    );

    it('stores a formula naming a field by its data label with the field\'s stored id, the rest of its text as written', async () => {
      await expect(createAndSendEnvelopeAction({ ok: false }, submission({
        fields: [field, at({ id: 'num', type: 'NUMBER', y: 0.4, dataLabel: 'amount' }), at({ id: 'tot', type: 'FORMULA', y: 0.6, formula: ' ( { amount } + {num}) * 2 + {gone}' })],
      }))).rejects.toThrow('REDIRECT:/dashboard/envelopes/envelope');
      const formulas = mocks.fieldUpdate.mock.calls.map((c) => (c[0] as { data: { meta: { formula?: string } } }).data.meta.formula);
      // Every stored field is `field-db` here (addField's mock); an unknown name is kept.
      expect(formulas).toEqual([' ( {field-db} + {field-db}) * 2 + {gone}']);
    });

    it('saves a total over 80 fields named by data label, which grows past the typing limit once stored', async () => {
      let n = 0;
      // Stored ids are cuids, 25 characters.
      mocks.addField.mockImplementation(async () => ({ id: `c${String(++n).padStart(24, '0')}` }));
      const qs = Array.from({ length: 80 }, (_, i) => at({ id: `q${i + 1}`, type: 'NUMBER', y: 0.006 * i, h: 0.005, dataLabel: `q${i + 1}` }));
      const typed = qs.map((_, i) => `{q${i + 1}}`).join('+');
      expect(typed.length).toBeLessThan(MAX_TYPED_FORMULA_LENGTH);
      await expect(createAndSendEnvelopeAction({ ok: false }, submission({
        fields: [field, ...qs, at({ id: 'total', type: 'FORMULA', y: 0.6, formula: typed })],
      }))).rejects.toThrow('REDIRECT:/dashboard/envelopes/envelope');
      const stored = mocks.fieldUpdate.mock.calls.map((c) => (c[0] as { data: { meta: { formula?: string } } }).data.meta.formula)[0]!;
      expect(stored.length).toBeGreaterThan(MAX_TYPED_FORMULA_LENGTH);
      expect(stored.length).toBeLessThanOrEqual(MAX_FORMULA_LENGTH);
      // The signature is field 1, so q1..q80 are 2..81.
      expect(formulaReferences(stored)).toEqual(qs.map((_, i) => `c${String(i + 2).padStart(24, '0')}`));
    });

    it('refuses formulas that fit the envelope\'s limit as typed but not as stored, before creating a draft', async () => {
      const num = at({ id: 'num', type: 'NUMBER', y: 0.1, dataLabel: 'a' });
      // 40 formulas of 500 references each: 80,000 characters typed, 560,000 stored.
      const typed = Array.from({ length: 500 }, () => '{a}').join('+');
      const formulas = Array.from({ length: 40 }, (_, i) => at({ id: `t${i}`, type: 'FORMULA', y: 0.2 + 0.01 * i, h: 0.005, formula: typed }));
      const result = await createAndSendEnvelopeAction({ ok: false }, submission({ intent: 'save', fields: [field, num, ...formulas] }));
      expect(result.error).toMatch(/at most 100,000 characters in all/);
      expect(mocks.createDraft).not.toHaveBeenCalled();
    });

    it('refuses a chain of conditions longer than the limit before creating a draft, on save too', async () => {
      const chain = Array.from({ length: MAX_RULE_CHAIN_LINKS + 2 }, (_, i) => at({
        id: `c${i}`, type: 'CHECKBOX', y: 0.005 * i, h: 0.005,
        ...(i > 0 ? { condition: { whenFieldId: `c${i - 1}`, equals: 'true' } } : {}),
      }));
      const result = await createAndSendEnvelopeAction({ ok: false }, submission({ intent: 'save', fields: [field, ...chain] }));
      expect(result.error).toMatch(/chain of more than 100 references/);
      expect(mocks.createDraft).not.toHaveBeenCalled();
    });

    it("stores a condition on an earlier signer's checkbox", async () => {
      await expect(createAndSendEnvelopeAction({ ok: false }, submission({
        recipients: [signer, bob],
        fields: [
          field,
          at({ id: 'cb', type: 'CHECKBOX', y: 0.4 }),
          { ...field, id: 'bsig', recipientClientId: 'bob', condition: { whenFieldId: 'cb', equals: 'true' } },
        ],
      }))).rejects.toThrow('REDIRECT:/dashboard/envelopes/envelope');
      expect(mocks.fieldUpdate).toHaveBeenCalledOnce();
    });
  });

  it('persists auto-reminders disabled when the form posts the string false', async () => {
    await expect(createAndSendEnvelopeAction({ ok: false }, submission({ autoReminders: 'false' })))
      .rejects.toThrow('REDIRECT:/dashboard/envelopes/envelope');
    expect(mocks.metaUpsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ reminderSettings: { daysBeforeFirst: 0, daysBetween: 0, maxReminders: 0 } }),
    }));
  });

  it.each(['upload', 'field', 'upload-validation'])('returns the existing envelope for recovery after %s failure', async (stage) => {
    if (stage === 'field') mocks.addField.mockRejectedValue(new Error('Field write failed'));
    else if (stage === 'upload-validation') mocks.addEnvelopeFile.mockRejectedValue(new UploadValidationError('unreadable_pdf', 'PDF unreadable'));
    else mocks.addEnvelopeFile.mockRejectedValue(new Error('Storage unavailable'));

    const result = await createAndSendEnvelopeAction({ ok: false }, submission());
    expect(result).toEqual({ ok: false, envelopeId: 'envelope', error: expect.stringMatching(/review.*existing envelope/i) });
    expect(mocks.createDraft).toHaveBeenCalledOnce();
    expect(mocks.sendEnvelope).not.toHaveBeenCalled();
  });

  it('page count comes from the canonical file, not the client', async () => {
    // The client claims 7 pages; the stored item (from the canonical file) has 2.
    mocks.addEnvelopeFile.mockResolvedValue({ item: { id: 'item', pageCount: 2 } });
    const data = submission({ fields: [{ ...field, page: 2 }, { ...field, id: 'field-3', page: 3 }] });
    data.set('documents', JSON.stringify([{ clientId: 'document', filename: 'test.pdf', pageCount: 7, order: 1, canonicalSha256: REVIEWED }]));

    const result = await createAndSendEnvelopeAction({ ok: false }, data);

    expect(mocks.addEnvelopeFile).toHaveBeenCalledOnce();
    expect(result).toEqual({
      ok: false,
      envelopeId: 'envelope',
      error: expect.stringContaining('Field on page 3 of test.pdf, but that document has 2 pages.'),
    });
    expect(result.error).toMatch(/review.*existing envelope/i);
    expect(mocks.addField).not.toHaveBeenCalled();
    expect(mocks.sendEnvelope).not.toHaveBeenCalled();
  });

  it('accepts fields within the stored page count, whatever the client sent', async () => {
    mocks.addEnvelopeFile.mockResolvedValue({ item: { id: 'item', pageCount: 3 } });
    const data = submission({ fields: [{ ...field, page: 3 }] });
    data.set('documents', JSON.stringify([{ clientId: 'document', filename: 'test.pdf', pageCount: 1, order: 1, canonicalSha256: REVIEWED }]));

    await expect(createAndSendEnvelopeAction({ ok: false }, data)).rejects.toThrow('REDIRECT:/dashboard/envelopes/envelope');
    expect(mocks.addField).toHaveBeenCalledWith(expect.objectContaining({ page: 3 }));
  });

  it('does not return an envelope link when draft creation failed', async () => {
    mocks.createDraft.mockRejectedValue(new Error('Database unavailable'));
    const result = await createAndSendEnvelopeAction({ ok: false }, submission());
    expect(result).toEqual({ ok: false, error: 'Database unavailable' });
    expect(result.envelopeId).toBeUndefined();
    expect(mocks.sendEnvelope).not.toHaveBeenCalled();
  });

  it('accepts the Drawing field offered by the builder and supported by signing', async () => {
    await expect(createAndSendEnvelopeAction({ ok: false }, submission({ fields: [{ ...field, type: 'DRAWING' }] })))
      .rejects.toThrow('REDIRECT:/dashboard/envelopes/envelope');
    expect(mocks.addField).toHaveBeenCalledWith(expect.objectContaining({ type: 'DRAWING' }));
    expect(mocks.sendEnvelope).toHaveBeenCalledOnce();
  });

  it('identifies the invalid recipient and property without discarding the builder', async () => {
    const result = await createAndSendEnvelopeAction({ ok: false }, submission({ recipients: [signer, { ...approver, email: 'bad-address' }] }));
    expect(result.error).toMatch(/Recipients 2.*email.*valid email/i);
    expect(result.error).not.toMatch(/reload|bad-address/i);
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('identifies invalid field bounds from schema validation', async () => {
    const result = await createAndSendEnvelopeAction({ ok: false }, submission({ fields: [{ ...field, w: 0 }] }));
    expect(result.error).toMatch(/Fields 1.*w.*0\.005/i);
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('rejects a validation pattern with catastrophic backtracking before creating a draft', async () => {
    const result = await createAndSendEnvelopeAction({ ok: false }, submission({ fields: [{ ...field, type: 'TEXT', pattern: '^(a+)+$' }] }));
    expect(result.error).toMatch(/^The validation pattern \^\(a\+\)\+\$ takes too long to check on a long value/);
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('rejects a phone rule whose optional separators make it slow, and says how to bound it', async () => {
    // Timed, not read off its syntax: a second on 256 digits.
    const pattern = '^\\d+[ -]?\\d+[ -]?\\d+[ -]?\\d+$';
    const result = await createAndSendEnvelopeAction({ ok: false }, submission({ fields: [{ ...field, type: 'TEXT', pattern }] }));
    expect(result).toEqual({
      ok: false,
      error: `The validation pattern ${pattern} takes too long to check on a long value: it has several repeats that can match the same text. Bound them (for example \\d{1,4} in place of \\d+), or make what stands between them required.`,
    });
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('stores the same rule once its repeats are bounded, and one that repeats a group', async () => {
    for (const pattern of ['^\\d{1,4}[ -]?\\d{1,4}[ -]?\\d{1,4}[ -]?\\d{1,4}$', '^\\d{1,3}(,\\d{3})*$']) {
      vi.clearAllMocks();
      await expect(createAndSendEnvelopeAction({ ok: false }, submission({ fields: [{ ...field, type: 'TEXT', pattern }] })))
        .rejects.toThrow('REDIRECT:/dashboard/envelopes/envelope');
      expect(mocks.addField).toHaveBeenCalledWith(expect.objectContaining({ meta: expect.objectContaining({ pattern }) }));
    }
  });

  it.each([
    ['an unknown document', { documentClientId: 'nowhere' }, [signer], 'A field references an unknown document.'],
    ['an unknown recipient', { recipientClientId: 'nobody' }, [signer], 'A field references an unknown recipient.'],
    ['a place past the page', { x: 0.9, w: 0.2 }, [signer], 'A field on page 1 of test.pdf extends past page bounds. Move or resize it before continuing.'],
    ['a signer with no fields', {}, [signer, { ...signer, clientId: 'idle', email: 'idle@example.com', signingOrder: 2 }], 'Recipient "Test Signer" has no fields assigned.'],
  ])('refuses a patterned field set with %s before timing any pattern', async (_, change, recipients, error) => {
    // Patterns nobody has timed, which would hold the timing lane for seconds.
    const fields = Array.from({ length: 20 }, (_, i) => ({ ...field, id: `f${i}`, type: 'TEXT', pattern: `^(a+)+${'b'.repeat(i + 1)}$`, ...change }));
    const result = await createAndSendEnvelopeAction({ ok: false }, submission({ fields, recipients }));
    expect(result).toEqual({ ok: false, error });
    expect(timing.calls).toBe(0);
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('stores an ordinary validation pattern', async () => {
    await expect(createAndSendEnvelopeAction({ ok: false }, submission({ fields: [{ ...field, type: 'TEXT', pattern: '^\\d{5}$' }] })))
      .rejects.toThrow('REDIRECT:/dashboard/envelopes/envelope');
    expect(mocks.addField).toHaveBeenCalledWith(expect.objectContaining({ meta: expect.objectContaining({ pattern: '^\\d{5}$' }) }));
  });

  it('reports malformed document JSON without including submitted content', async () => {
    const data = submission();
    data.set('documents', '{private-content');
    const result = await createAndSendEnvelopeAction({ ok: false }, data);
    expect(result.error).toMatch(/Documents.*could not be read/i);
    expect(result.error).not.toContain('private-content');
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });
});

describe('the reviewed canonical copy', () => {
  it('passes each document\'s reviewed sha256 and its prepared copy (one canonicalize job) to addEnvelopeFile', async () => {
    await expect(createAndSendEnvelopeAction({ ok: false }, submission())).rejects.toThrow('REDIRECT:/dashboard/envelopes/envelope');
    expect(auth.prepareUploadedPdf).toHaveBeenCalledOnce();
    const prepared = await auth.prepareUploadedPdf.mock.results[0]!.value;
    expect(mocks.addEnvelopeFile).toHaveBeenCalledWith(expect.objectContaining({ reviewedCanonicalSha256: REVIEWED, prepared }));
  });

  it('refuses a document with no reviewed sha256 before creating a draft', async () => {
    const data = submission();
    data.set('documents', JSON.stringify([{ clientId: 'document', filename: 'test.pdf', pageCount: 1, order: 1 }]));
    const result = await createAndSendEnvelopeAction({ ok: false }, data);
    expect(result.error).toMatch(/add it again/i);
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('refuses a copy other than the reviewed one before creating anything, and leaves the builder free to retry', async () => {
    auth.prepareUploadedPdf.mockImplementation(async (buffer: Buffer) => ({
      buffer, canonical: { bytes: new Uint8Array(), sha256: 'e'.repeat(64), pageCount: 1, sealCost: { pages: 1, objects: 1, bytes: 1 } },
      release: vi.fn(),
    }));
    const result = await createAndSendEnvelopeAction({ ok: false }, submission());
    // No envelopeId: the builder does not block its Save/Send buttons.
    expect(result).toEqual({ ok: false, error: 'test.pdf: This document changed since you reviewed it. Add it again.' });
    expect(mocks.createDraft).not.toHaveBeenCalled();
    expect(mocks.metaUpsert).not.toHaveBeenCalled();
    expect(mocks.envelopeUpdate).not.toHaveBeenCalled();
    expect(mocks.addEnvelopeFile).not.toHaveBeenCalled();
    expect(mocks.addRecipient).not.toHaveBeenCalled();
    expect(mocks.sendEnvelope).not.toHaveBeenCalled();
  });

  it('answers an upload refusal at save before creating anything, naming the document', async () => {
    auth.prepareUploadedPdf.mockRejectedValue(new UploadValidationError('busy', 'DocuRidge is busy processing other documents. Try again in a minute.'));
    const result = await createAndSendEnvelopeAction({ ok: false }, submission());
    expect(result).toEqual({ ok: false, error: 'test.pdf: DocuRidge is busy processing other documents. Try again in a minute.' });
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });
});

describe('previewDocumentAction', () => {
  const pdf = () => {
    const data = new FormData();
    data.set('document', new File(['%PDF-original'], 'contract.pdf', { type: 'application/pdf' }));
    return data;
  };

  it('returns the canonical bytes, sha256 and page count for the uploaded file', async () => {
    mocks.previewEnvelopeFile.mockResolvedValue({ bytes: Buffer.from('%PDF-canonical'), sha256: REVIEWED, pageCount: 3, release: vi.fn() });
    const result = await previewDocumentAction(pdf());
    expect(result).toEqual({ ok: true, canonical: new Uint8Array(Buffer.from('%PDF-canonical')), sha256: REVIEWED, pageCount: 3 });
    expect(mocks.previewEnvelopeFile).toHaveBeenCalledWith({
      ctx: { userId: 'user', orgId: 'org', role: 'ADMIN' }, buffer: Buffer.from('%PDF-original'), deadline: expect.anything(),
    });
    expect(auth.checkRateLimit).toHaveBeenCalledWith('preview:org:user', 'document_preview');
    // Nothing is created.
    expect(mocks.createDraft).not.toHaveBeenCalled();
    expect(mocks.addEnvelopeFile).not.toHaveBeenCalled();
  });

  it('refuses without a session, or for a role that cannot create envelopes, before any work', async () => {
    auth.session = null;
    expect(await previewDocumentAction(pdf())).toEqual({ ok: false, error: 'Sign in required.' });
    auth.session = { user: { id: 'user' }, orgId: 'org', role: 'VIEWER' };
    expect(await previewDocumentAction(pdf())).toEqual({ ok: false, error: 'You do not have permission to prepare envelopes.' });
    expect(auth.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.previewEnvelopeFile).not.toHaveBeenCalled();
  });

  it('is rate-limited per user', async () => {
    auth.checkRateLimit.mockResolvedValue({ allowed: false, count: 31, limit: 30, retryAfterSeconds: 20 });
    const result = await previewDocumentAction(pdf());
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/wait a minute/i) });
    expect(mocks.previewEnvelopeFile).not.toHaveBeenCalled();
  });

  it('answers a refusal with the save path\'s message, and anything else with a fixed text', async () => {
    mocks.previewEnvelopeFile.mockRejectedValueOnce(new UploadValidationError('not_pdf', 'File does not look like a PDF.'));
    expect(await previewDocumentAction(pdf())).toEqual({ ok: false, error: 'File does not look like a PDF.' });
    mocks.previewEnvelopeFile.mockRejectedValueOnce(new Error('ENOENT /srv/private/path'));
    expect(await previewDocumentAction(pdf())).toEqual({ ok: false, error: 'This PDF could not be prepared for review. Try adding it again.' });
  });

  it('asks for a file when none was sent', async () => {
    expect(await previewDocumentAction(new FormData())).toEqual({ ok: false, error: 'Attach a PDF.' });
    expect(mocks.previewEnvelopeFile).not.toHaveBeenCalled();
  });
});

describe('what a builder request holds', () => {
  const MiB = 1024 * 1024;

  /** `count` documents, each reviewed as REVIEWED, with one signature field on the first. */
  function documents(count: number) {
    const data = submission();
    data.delete('document');
    for (let i = 0; i < count; i++) data.append('document', new File(['%PDF-test'], `d${i}.pdf`, { type: 'application/pdf' }));
    data.set('documents', JSON.stringify(Array.from({ length: count }, (_, i) => ({
      clientId: i === 0 ? 'document' : `document-${i}`, filename: `d${i}.pdf`, order: i + 1, canonicalSha256: REVIEWED,
    }))));
    return data;
  }

  /** Prepared copies of `bytes` seal bytes each, tracking how many are held (not yet released) at once. */
  function trackCopies(bytes: number) {
    const track = { held: 0, peak: 0, releases: [] as Array<ReturnType<typeof vi.fn>> };
    auth.prepareUploadedPdf.mockImplementation(async (buffer: Buffer) => {
      track.held++;
      track.peak = Math.max(track.peak, track.held);
      const release = vi.fn(() => { track.held--; });
      track.releases.push(release);
      return {
        buffer,
        canonical: { bytes: new Uint8Array(), sha256: REVIEWED, pageCount: 1, sealCost: { pages: 1, objects: 1, bytes } },
        release,
      };
    });
    return track;
  }

  it('refuses 25 copies near the per-document cap once their sum passes the envelope cap, holding about two', async () => {
    const track = trackCopies(120 * MiB);
    const result = await createAndSendEnvelopeAction({ ok: false }, documents(25));

    // 2 x 120 MiB fit the 256 MiB envelope cap; the third does not, and nothing more is prepared.
    expect(auth.prepareUploadedPdf).toHaveBeenCalledTimes(3);
    expect(track.peak).toBe(3);
    expect(result).toEqual({
      ok: false,
      error: "d2.pdf: This envelope is too large to seal: The envelope's documents together reach more than 268435456 bytes of stream data. Remove documents or split them across several envelopes.",
    });
    expect(mocks.createDraft).not.toHaveBeenCalled();
    // Every copy it held is let go.
    expect(track.held).toBe(0);
    for (const release of track.releases) expect(release).toHaveBeenCalled();
  });

  it('lets each copy go once addEnvelopeFile has stored it, and none is held at the redirect', async () => {
    const track = trackCopies(1);
    let heldAtEachStore: number[] = [];
    mocks.addEnvelopeFile.mockImplementation(async () => {
      heldAtEachStore = [...heldAtEachStore, track.held];
      return { item: { id: 'item', pageCount: 1 } };
    });
    await expect(createAndSendEnvelopeAction({ ok: false }, documents(3))).rejects.toThrow('REDIRECT:/dashboard/envelopes/envelope');
    expect(heldAtEachStore).toEqual([3, 2, 1]);
    expect(track.held).toBe(0);
  });

  it.each([
    ['a refused copy', () => { mocks.addEnvelopeFile.mockRejectedValue(new UploadValidationError('unreadable_pdf', 'PDF unreadable')); }],
    ['a thrown error', () => { mocks.addEnvelopeFile.mockRejectedValue(new Error('Storage unavailable')); }],
    ['a draft that could not be created', () => { mocks.createDraft.mockRejectedValue(new Error('Database unavailable')); }],
  ])('releases every copy after %s', async (_name, arrange) => {
    const track = trackCopies(1);
    arrange();
    await createAndSendEnvelopeAction({ ok: false }, documents(3));
    expect(track.held).toBe(0);
  });

  it('releases the copies already held when a later preparation throws', async () => {
    const track = trackCopies(1);
    const tracked = auth.prepareUploadedPdf.getMockImplementation()!;
    auth.prepareUploadedPdf.mockImplementation(async (buffer: Buffer) => {
      if (track.releases.length === 2) throw new TypeError('a bug');
      return tracked(buffer);
    });
    await expect(createAndSendEnvelopeAction({ ok: false }, documents(3))).rejects.toThrow('a bug');
    expect(track.held).toBe(0);
    // The user may start another request.
    auth.prepareUploadedPdf.mockImplementation(tracked);
    await expect(createAndSendEnvelopeAction({ ok: false }, documents(1))).rejects.toThrow('REDIRECT:');
  });

  it('is rate-limited per user before preparing any document', async () => {
    auth.checkRateLimit.mockResolvedValue({ allowed: false, count: 6, limit: 5, retryAfterSeconds: 20 });
    const result = await createAndSendEnvelopeAction({ ok: false }, submission());
    expect(result).toEqual({ ok: false, error: 'Too many envelopes saved or sent in a short time. Wait a minute, then try again.' });
    expect(auth.checkRateLimit).toHaveBeenCalledWith('create:org:user', 'envelope_create');
    expect(auth.prepareUploadedPdf).not.toHaveBeenCalled();
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('runs one request per user at a time; a second (Save, Send or preview) is refused until it ends', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((r) => { finish = r; });
    trackCopies(1);
    mocks.createDraft.mockImplementation(async () => { await gate; return { id: 'envelope' }; });

    const first = createAndSendEnvelopeAction({ ok: false }, submission());
    await new Promise((r) => setTimeout(r, 5));
    const busy = 'Another of your documents is still being prepared. Wait for it to finish, then try again.';
    expect(await createAndSendEnvelopeAction({ ok: false }, submission())).toEqual({ ok: false, error: busy });
    const preview = new FormData();
    preview.set('document', new File(['%PDF-original'], 'contract.pdf', { type: 'application/pdf' }));
    expect(await previewDocumentAction(preview)).toEqual({ ok: false, error: busy });
    expect(auth.prepareUploadedPdf).toHaveBeenCalledOnce();
    expect(mocks.previewEnvelopeFile).not.toHaveBeenCalled();

    // Another user is not held up.
    auth.session = { user: { id: 'other' }, orgId: 'org', role: 'ADMIN' };
    mocks.previewEnvelopeFile.mockResolvedValue({ bytes: Buffer.from('%PDF-canonical'), sha256: REVIEWED, pageCount: 1, release: vi.fn() });
    expect(await previewDocumentAction(preview)).toMatchObject({ ok: true });

    finish();
    await expect(first).rejects.toThrow('REDIRECT:/dashboard/envelopes/envelope');
    auth.session = { user: { id: 'user' }, orgId: 'org', role: 'ADMIN' };
    expect(await previewDocumentAction(preview)).toMatchObject({ ok: true });
  });

  it('takes the per-user slot before the rate limit, so a refused preview spends none of it', async () => {
    let finish!: () => void;
    mocks.createDraft.mockImplementation(async () => { await new Promise<void>((r) => { finish = r; }); return { id: 'envelope' }; });
    const first = createAndSendEnvelopeAction({ ok: false }, submission());
    await new Promise((r) => setTimeout(r, 5));
    auth.checkRateLimit.mockClear();
    const preview = new FormData();
    preview.set('document', new File(['%PDF-original'], 'contract.pdf', { type: 'application/pdf' }));

    expect(await previewDocumentAction(preview)).toEqual({
      ok: false, error: 'Another of your documents is still being prepared. Wait for it to finish, then try again.',
    });
    expect(auth.checkRateLimit).not.toHaveBeenCalled();
    finish();
    await expect(first).rejects.toThrow('REDIRECT:');
  });

  it('frees the user for the next request after a refusal or a thrown preview', async () => {
    const preview = new FormData();
    preview.set('document', new File(['%PDF-original'], 'contract.pdf', { type: 'application/pdf' }));
    auth.checkRateLimit.mockResolvedValueOnce({ allowed: false, count: 31, limit: 30, retryAfterSeconds: 20 });
    expect(await previewDocumentAction(preview)).toMatchObject({ ok: false });
    mocks.previewEnvelopeFile.mockRejectedValueOnce(new Error('boom'));
    expect(await previewDocumentAction(preview)).toMatchObject({ ok: false });
    mocks.previewEnvelopeFile.mockResolvedValue({ bytes: Buffer.from('%PDF-canonical'), sha256: REVIEWED, pageCount: 1, release: vi.fn() });
    expect(await previewDocumentAction(preview)).toMatchObject({ ok: true });
  });
});

describe('a preview\'s copy', () => {
  it('is released after two minutes even if the response never finishes', async () => {
    vi.useFakeTimers();
    try {
      afterResponse.length = 0;
      const release = vi.fn();
      mocks.previewEnvelopeFile.mockResolvedValue({ bytes: Buffer.from('%PDF-canonical'), sha256: REVIEWED, pageCount: 1, release });
      const data = new FormData();
      data.set('document', new File(['%PDF-original'], 'contract.pdf', { type: 'application/pdf' }));
      expect(await previewDocumentAction(data)).toMatchObject({ ok: true });
      vi.advanceTimersByTime(2 * 60_000 - 1);
      expect(release).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(release).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  const pdf = () => {
    const data = new FormData();
    data.set('document', new File(['%PDF-original'], 'contract.pdf', { type: 'application/pdf' }));
    return data;
  };

  it('stays counted until the response has been sent, and the user is free at once', async () => {
    afterResponse.length = 0;
    const release = vi.fn();
    mocks.previewEnvelopeFile.mockResolvedValue({ bytes: Buffer.from('%PDF-canonical'), sha256: REVIEWED, pageCount: 1, release });

    expect(await previewDocumentAction(pdf())).toMatchObject({ ok: true });
    expect(release).not.toHaveBeenCalled();
    // The next preview is not refused meanwhile.
    expect(await previewDocumentAction(pdf())).toMatchObject({ ok: true });
    for (const fn of afterResponse) fn();
    expect(release).toHaveBeenCalledTimes(2);
  });
});

describe('the room a Save/Send request reserves', () => {
  it('shrinks after each document to what could still come', async () => {
    const MiB = 1024 * 1024;
    const before = residentBytesHeld();
    const reservedAtEach: number[] = [];
    const sealBytes = [10 * MiB, 200 * MiB, 10 * MiB, 1];
    auth.prepareUploadedPdf.mockImplementation(async (buffer: Buffer) => {
      reservedAtEach.push((residentBytesHeld() - before) / MiB);
      const bytes = sealBytes[reservedAtEach.length - 1]!;
      return { buffer, canonical: { bytes: new Uint8Array(), sha256: REVIEWED, pageCount: 1, sealCost: { pages: 1, objects: 1, bytes } }, release: vi.fn() };
    });
    const data = submission({ intent: 'save' });
    data.delete('document');
    for (let i = 0; i < 4; i++) data.append('document', new File(['%PDF-test'], `d${i}.pdf`, { type: 'application/pdf' }));
    data.set('documents', JSON.stringify([0, 1, 2, 3].map((i) => ({
      clientId: i === 0 ? 'document' : `document-${i}`, filename: `d${i}.pdf`, order: i + 1, canonicalSha256: REVIEWED,
    }))));
    await expect(createAndSendEnvelopeAction({ ok: false }, data)).rejects.toThrow('REDIRECT:');
    // 4 documents of at most 128 MiB, envelope cap 256 MiB: min(4 x 128, 256 + 128) = 384 up front;
    // then min(3 x 128, 256 - 10 + 128) = 374; min(2 x 128, 256 - 210 + 128) = 174; min(128, 256 - 220 + 128) = 128.
    expect(reservedAtEach).toEqual([384, 374, 174, 128]);
    expect(residentBytesHeld()).toBe(before);
  });

  it('is reserved for the whole request before any document is prepared, and refused as busy without holding anything', async () => {
    vi.stubEnv('PDF_RESIDENT_BYTES', String(residentBytesHeld() + 100));
    vi.stubEnv('PDF_WORKER_QUEUE_MS', '20');
    const other = await reserveResidentBytes(50, 10);
    try {
      const result = await createAndSendEnvelopeAction({ ok: false }, submission());
      expect(result).toEqual({ ok: false, error: 'DocuRidge is busy processing other documents. Try again in a minute.' });
      expect(auth.prepareUploadedPdf).not.toHaveBeenCalled();
      expect(mocks.createDraft).not.toHaveBeenCalled();
    } finally {
      other.release();
      vi.unstubAllEnvs();
    }
  });

  it('covers every document it prepares, and is given back when the request ends', async () => {
    const before = residentBytesHeld();
    let during = 0;
    auth.prepareUploadedPdf.mockImplementation(async (buffer: Buffer, opts: { group?: unknown }) => {
      expect(opts.group).toBeDefined();
      during = residentBytesHeld() - before;
      return { buffer, canonical: { bytes: new Uint8Array(), sha256: REVIEWED, pageCount: 1, sealCost: { pages: 1, objects: 1, bytes: 1 } }, release: vi.fn() };
    });
    await expect(createAndSendEnvelopeAction({ ok: false }, submission())).rejects.toThrow('REDIRECT:');
    // One document: the per-document maximum (128 MiB by default).
    expect(during).toBe(128 * 1024 * 1024);
    expect(residentBytesHeld()).toBe(before);
  });
});

describe('the overall time limit of a builder request', () => {
  const pdf = () => {
    const data = new FormData();
    data.set('document', new File(['%PDF-original'], 'contract.pdf', { type: 'application/pdf' }));
    return data;
  };
  afterEach(() => { vi.unstubAllEnvs(); });

  it('gives a preview one job\'s wait and time limit in all, and its work runs under it', async () => {
    mocks.previewEnvelopeFile.mockResolvedValue({ bytes: Buffer.from('%PDF-canonical'), sha256: REVIEWED, pageCount: 1, release: vi.fn() });
    expect(await previewDocumentAction(pdf())).toMatchObject({ ok: true });
    const { deadline } = mocks.previewEnvelopeFile.mock.calls[0]![0] as { deadline: RequestDeadline };
    expect(deadline.ms).toBe(60_000);
    expect(deadline.remaining()).toBeGreaterThan(59_000);
  });

  it('gives a Save/Send 100 s in all, under which every document is prepared', async () => {
    const deadlines: RequestDeadline[] = [];
    const prepare = auth.prepareUploadedPdf.getMockImplementation()!;
    auth.prepareUploadedPdf.mockImplementation(async (buffer: Buffer, opts: { deadline: RequestDeadline }) => {
      deadlines.push(opts.deadline);
      return prepare(buffer);
    });
    await expect(createAndSendEnvelopeAction({ ok: false }, submission())).rejects.toThrow('REDIRECT:');
    expect(deadlines).toHaveLength(1);
    expect(deadlines[0]!.ms).toBe(100_000);
  });

  it('ends a Save/Send whose time is up before its documents are prepared, holding nothing, and frees the user', async () => {
    // A preview may take 20 ms here (10 ms wait + 10 ms job); a Save/Send 30 ms.
    vi.stubEnv('PDF_WORKER_QUEUE_MS', '10');
    vi.stubEnv('PDF_JOB_TIMEOUT_UPLOAD_MS', '10');
    vi.stubEnv('BUILDER_SAVE_TIMEOUT_MS', '30');
    const before = residentBytesHeld();
    auth.checkRateLimit.mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 50));
      return { allowed: true, count: 1, limit: 20, retryAfterSeconds: 60 };
    });
    expect(await createAndSendEnvelopeAction({ ok: false }, submission())).toEqual({ ok: false, error: OUT_OF_TIME_MESSAGE });
    expect(auth.prepareUploadedPdf).not.toHaveBeenCalled();
    expect(mocks.createDraft).not.toHaveBeenCalled();
    expect(residentBytesHeld()).toBe(before);
    // The user's slot is free again.
    mocks.previewEnvelopeFile.mockResolvedValue({ bytes: Buffer.from('%PDF-canonical'), sha256: REVIEWED, pageCount: 1, release: vi.fn() });
    expect(await previewDocumentAction(pdf())).toMatchObject({ ok: true });
  });

  it('lets go of every copy and its reservation when a document runs out of the request\'s time', async () => {
    const before = residentBytesHeld();
    const release = vi.fn();
    let calls = 0;
    auth.prepareUploadedPdf.mockImplementation(async (buffer: Buffer) => {
      if (++calls === 2) throw new UploadValidationError('busy', OUT_OF_TIME_MESSAGE);
      return { buffer, canonical: { bytes: new Uint8Array(), sha256: REVIEWED, pageCount: 1, sealCost: { pages: 1, objects: 1, bytes: 1 } }, release };
    });
    const data = submission();
    data.append('document', new File(['%PDF-test'], 'second.pdf', { type: 'application/pdf' }));
    data.set('documents', JSON.stringify([
      { clientId: 'document', filename: 'test.pdf', order: 1, canonicalSha256: REVIEWED },
      { clientId: 'second', filename: 'second.pdf', order: 2, canonicalSha256: REVIEWED },
    ]));
    expect(await createAndSendEnvelopeAction({ ok: false }, data)).toEqual({ ok: false, error: `second.pdf: ${OUT_OF_TIME_MESSAGE}` });
    expect(release).toHaveBeenCalled();
    expect(residentBytesHeld()).toBe(before);
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });
});

describe('Save/Send: who may ask, how often, and what its stamp images may cost', () => {
  const stamp = (bytes: Buffer, over: object = {}) => ({
    ...field,
    type: 'STAMP',
    stampImageBase64: bytes.toString('base64'),
    stampMimeType: 'image/png',
    ...over,
  });
  /** A request whose `fields` part is not even JSON: whatever answers it before parsing never notices. */
  const unparsed = () => {
    const data = submission();
    data.set('fields', '{ not json');
    return data;
  };

  it('refuses a VIEWER before parsing anything, counting nothing and preparing nothing', async () => {
    auth.session = { user: { id: 'user' }, orgId: 'org', role: 'VIEWER' };
    const denied = { ok: false, error: 'You do not have permission to prepare envelopes.' };
    expect(await createAndSendEnvelopeAction({ ok: false }, unparsed())).toEqual(denied);
    // A well-formed request fares no better, and runs no worker job.
    expect(await createAndSendEnvelopeAction({ ok: false }, submission({ fields: [stamp(makePng())] }))).toEqual(denied);
    expect(auth.checkRateLimit).not.toHaveBeenCalled();
    expect(auth.prepareUploadedPdf).not.toHaveBeenCalled();
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('counts every request against the limiter before parsing it, the ones validation refuses included', async () => {
    const result = await createAndSendEnvelopeAction({ ok: false }, unparsed());
    expect(result.error).toMatch(/^Fields could not be read/);
    expect(auth.checkRateLimit).toHaveBeenCalledTimes(1);
    expect(auth.checkRateLimit).toHaveBeenCalledWith('create:org:user', 'envelope_create');

    // Past the limit the request is refused unparsed.
    auth.checkRateLimit.mockResolvedValue({ allowed: false, count: 21, limit: 20, retryAfterSeconds: 20 });
    expect(await createAndSendEnvelopeAction({ ok: false }, unparsed())).toEqual({
      ok: false,
      error: 'Too many envelopes saved or sent in a short time. Wait a minute, then try again.',
    });
  });

  it('a request refused for running beside another of the same user is not counted', async () => {
    let finish!: () => void;
    mocks.createDraft.mockImplementation(async () => { await new Promise<void>((r) => { finish = r; }); return { id: 'envelope' }; });
    const first = createAndSendEnvelopeAction({ ok: false }, submission());
    await new Promise((r) => setTimeout(r, 5));
    auth.checkRateLimit.mockClear();
    expect((await createAndSendEnvelopeAction({ ok: false }, submission())).error).toMatch(/still being prepared/);
    expect(auth.checkRateLimit).not.toHaveBeenCalled();
    finish();
    await expect(first).rejects.toThrow('REDIRECT:');
  });

  it('refuses a fields array over the field cap by its length, before parsing an element', async () => {
    // Elements no schema would accept: only the count is looked at.
    const data = submission();
    data.set('fields', JSON.stringify(Array.from({ length: 2001 }, () => 0)));
    expect(await createAndSendEnvelopeAction({ ok: false }, data)).toEqual({
      ok: false,
      error: 'An envelope can have at most 2000 fields.',
    });
  });

  it('refuses hundreds of maximal stamp images in bounded time, without decoding them or preparing a document', async () => {
    // About what one 50 MB request body can carry.
    const one = stamp(maximalPng());
    const data = submission({ fields: Array.from({ length: 600 }, (_, i) => ({ ...one, id: `f${i}`, page: (i % 20) + 1 })) });
    const started = performance.now();
    const result = await createAndSendEnvelopeAction({ ok: false }, data);
    // Decoded one by one this took over half a minute of the event loop.
    expect(performance.now() - started).toBeLessThan(3000);
    expect(result).toEqual({
      ok: false,
      error: 'Fields: The stamp images on this envelope take too much room together (each field keeps its own copy). Use a stamp with smaller pixel dimensions, or put it on fewer fields.',
    });
    expect(auth.prepareUploadedPdf).not.toHaveBeenCalled();
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('refuses distinct maximal stamps past the pixel budget the same way', async () => {
    const fields = Array.from({ length: 40 }, (_, i) => ({ ...stamp(maximalPng(`n${i}`)), id: `f${i}` }));
    const started = performance.now();
    const result = await createAndSendEnvelopeAction({ ok: false }, submission({ fields }));
    expect(performance.now() - started).toBeLessThan(1500);
    expect(result.error).toMatch(/^Fields: The stamp images on this envelope take too much room together/);
    expect(auth.prepareUploadedPdf).not.toHaveBeenCalled();
  });

  it('names the field of a stamp that cannot be read or is mislabelled, as before', async () => {
    const message = 'Stamp image could not be read, or does not match its declared file type.';
    const good = stamp(makePng({ width: 20, height: 20 }));
    for (const bad of [
      stamp(Buffer.from('not an image')),
      stamp(makePng({ width: 20, height: 20, idat: Buffer.from('corrupt') })),
      { ...good, stampMimeType: 'image/jpeg' },
    ]) {
      const result = await createAndSendEnvelopeAction({ ok: false }, submission({ fields: [good, { ...bad, id: 'second' }] }));
      expect(result).toEqual({ ok: false, error: `Fields 2 · stampImageBase64: ${message}` });
    }
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('saves an envelope with ordinary stamps, the same image on many fields included', async () => {
    const seal = stamp(makePng({ width: 300, height: 300 }));
    const fields = [field, ...Array.from({ length: 30 }, (_, i) => ({ ...seal, id: `s${i}`, y: 0.02 * i }))];
    await expect(createAndSendEnvelopeAction({ ok: false }, submission({ fields }))).rejects.toThrow(
      'REDIRECT:/dashboard/envelopes/envelope',
    );
    expect(mocks.addField).toHaveBeenCalledTimes(31);
    expect(mocks.addField.mock.calls[1]![0].meta).toMatchObject({
      stampImageBase64: seal.stampImageBase64,
      stampMimeType: 'image/png',
    });
    expect(mocks.sendEnvelope).toHaveBeenCalledOnce();
    // Every copy it will store is held to the organisation's budget before
    // anything is written; the action itself charges nothing (addField does, per row).
    expect(budget.room).toHaveBeenCalledOnce();
    expect(budget.room).toHaveBeenCalledWith(expect.any(String), 30 * seal.stampImageBase64.length);
    expect(budget.room.mock.invocationCallOrder[0]!).toBeLessThan(mocks.createDraft.mock.invocationCallOrder[0]!);
    expect(budget.charge).not.toHaveBeenCalled();
  });

  it('charges nothing for a Save whose document is refused after the draft exists', async () => {
    mocks.addEnvelopeFile.mockRejectedValue(new UploadValidationError('unreadable_pdf', 'PDF unreadable'));
    const seal = stamp(makePng({ width: 30, height: 30 }));
    const result = await createAndSendEnvelopeAction({ ok: false }, submission({ fields: [field, { ...seal, id: 's1' }] }));
    expect(result.ok).toBe(false);
    expect(mocks.addField).not.toHaveBeenCalled();
    expect(budget.charge).not.toHaveBeenCalled();
  });

  it('refuses stamps past the organisation\'s stamp budget before anything is written', async () => {
    const { StampBudgetError } = await import('@/lib/envelopes/stamp-budget');
    budget.room.mockRejectedValueOnce(new StampBudgetError(1024 ** 3));
    const seal = stamp(makePng({ width: 30, height: 30 }));
    const result = await createAndSendEnvelopeAction({ ok: false }, submission({ fields: [field, { ...seal, id: 's1' }] }));
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/^Your organisation has used its storage for stamp images \(1 GiB\)/) });
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('refuses client ids too long to be used as lookup keys', async () => {
    // 2,000 fields naming 2,000 distinct 20,000-character documents: as Map keys these took seconds to tell apart.
    const long = 'd'.repeat(20_000);
    const fields = Array.from({ length: 2000 }, (_, i) => ({ ...field, id: `f${i}`, documentClientId: `${long}${i}`.slice(-20_000) }));
    const started = performance.now();
    const result = await createAndSendEnvelopeAction({ ok: false }, submission({ fields }));
    expect(performance.now() - started).toBeLessThan(1500);
    expect(result.error).toMatch(/^Fields 1 · documentClientId: /);
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('stores a stamp in normal form with the MIME type its bytes are, whatever form it was posted in', async () => {
    const png = makePng({ width: 60, height: 60 });
    const b64 = png.toString('base64');
    const posted = { ...field, id: 's1', type: 'STAMP', stampImageBase64: b64.replace(/(.{76})/g, '$1\r\n'), stampMimeType: 'image/png' };
    await expect(createAndSendEnvelopeAction({ ok: false }, submission({ fields: [field, posted] }))).rejects.toThrow('REDIRECT:');
    expect(mocks.addField.mock.calls[1]![0].meta).toMatchObject({ stampImageBase64: b64, stampMimeType: 'image/png' });
  });
});

describe('the JSON sections are bounded before any element is validated', () => {
  /** Calls of zod's object and string parsers while `run` runs: the per-element work. */
  async function zodWork(run: () => Promise<unknown>) {
    const objects = vi.spyOn(z.ZodObject.prototype, '_parse');
    const strings = vi.spyOn(z.ZodString.prototype, '_parse');
    try {
      const result = await run();
      return { result, calls: objects.mock.calls.length + strings.mock.calls.length };
    } finally {
      objects.mockRestore();
      strings.mockRestore();
    }
  }
  const recipient = (i: number) => ({ ...signer, clientId: `r${i}`, email: `r${i}@example.com`, signingOrder: Math.min(50, i + 1) });

  it('refuses more recipients than an envelope can have by the count, without validating any of them', async () => {
    const { result, calls } = await zodWork(() => createAndSendEnvelopeAction(
      { ok: false },
      submission({ intent: 'save', recipients: Array.from({ length: 51 }, (_, i) => recipient(i)) }),
    ));
    expect(result).toEqual({ ok: false, error: 'Recipients: An envelope can have at most 50 recipients.' });
    expect(calls).toBe(0);
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it.each([
    ['a million invalid elements', () => JSON.stringify(new Array(1_000_000).fill(0))],
    ['ten thousand valid recipients', () => JSON.stringify(Array.from({ length: 10_000 }, (_, i) => recipient(i)))],
  ])('refuses a recipients section of %s by its size, without validating any of them', async (_name, text) => {
    const data = submission({ intent: 'save' });
    data.set('recipients', text());
    const { result, calls } = await zodWork(() => createAndSendEnvelopeAction({ ok: false }, data));
    expect(result).toEqual({
      ok: false,
      error: 'Recipients holds more than an envelope can. Review this section before trying again.',
    });
    expect(calls).toBe(0);
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('refuses more document descriptors than files before validating any', async () => {
    const data = submission();
    const descriptor = { clientId: 'document', filename: 'test.pdf', order: 1, canonicalSha256: REVIEWED };
    data.set('documents', JSON.stringify([descriptor, { ...descriptor, clientId: 'other', order: 2 }]));
    const { result, calls } = await zodWork(() => createAndSendEnvelopeAction({ ok: false }, data));
    expect(result).toEqual({ ok: false, error: 'Document mismatch: got 1 files but 2 document descriptors.' });
    expect(calls).toBe(0);
  });

  it('refuses a documents section of a million elements by its size, without validating any', async () => {
    const data = submission();
    data.set('documents', JSON.stringify(new Array(1_000_000).fill(0)));
    const { result, calls } = await zodWork(() => createAndSendEnvelopeAction({ ok: false }, data));
    expect(result).toEqual({ ok: false, error: 'Documents holds more than an envelope can. Review this section before trying again.' });
    expect(calls).toBe(0);
  });

  it.each([
    ['invalid', 0],
    ['valid', 'Yes'],
  ])('refuses a field with a hundred thousand %s options by their count, without validating any', async (_name, option) => {
    const dropdown = { ...field, id: 'dd', type: 'DROPDOWN', y: 0.5, required: false, options: new Array(100_000).fill(option) };
    const { result, calls } = await zodWork(() => createAndSendEnvelopeAction({ ok: false }, submission({ fields: [field, dropdown] })));
    expect(result).toEqual({ ok: false, error: 'Fields 2 · options: A field can have at most 50 options.' });
    expect(calls).toBe(0);
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('refuses a fields section holding more values than any envelope can, without parsing it', async () => {
    const data = submission();
    const text = JSON.stringify([{ ...field, junk: new Array(1_000_000).fill(0) }]);
    data.set('fields', text);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const result = await createAndSendEnvelopeAction({ ok: false }, data);
      expect(result).toEqual({ ok: false, error: 'Fields holds more than an envelope can. Review this section before trying again.' });
      expect(parse.mock.calls.some(([arg]) => arg === text)).toBe(false);
    } finally {
      parse.mockRestore();
    }
  });

  it('saves an envelope with as many recipients as the builder allows, every one with a condition', async () => {
    const recipients = Array.from({ length: 50 }, (_, i) => ({
      ...recipient(i), clientId: i === 0 ? 'signer' : `r${i}`,
      name: 'N'.repeat(120), accessCode: 'ABCDEF123456', role: i === 0 ? 'SIGNER' : 'CC',
      ...(i > 0 ? { condition: { whenFieldId: 'cb', equals: 'true' } } : {}),
    }));
    const fields = [field, { ...field, id: 'cb', type: 'CHECKBOX', y: 0.5, required: false }];
    await expect(createAndSendEnvelopeAction({ ok: false }, submission({ intent: 'save', recipients, fields })))
      .rejects.toThrow('REDIRECT:/dashboard/envelopes/envelope');
    expect(mocks.addRecipient).toHaveBeenCalledTimes(50);
  });
});

describe('document names', () => {
  const withName = (filename: string) => {
    const data = submission({ intent: 'save' });
    data.set('documents', JSON.stringify([{ clientId: 'document', filename, order: 1, canonicalSha256: REVIEWED }]));
    return data;
  };

  it('refuses a name over 255 characters before preparing any document or creating a draft', async () => {
    const result = await createAndSendEnvelopeAction({ ok: false }, withName(`${'a'.repeat(252)}.pdf`));
    expect(result).toEqual({
      ok: false,
      error: 'Documents 1 · filename: A document name can be at most 255 characters. Rename the file and add it again.',
    });
    expect(auth.prepareUploadedPdf).not.toHaveBeenCalled();
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('refuses a name of megabytes by the section size', async () => {
    const result = await createAndSendEnvelopeAction({ ok: false }, withName('a'.repeat(10_000_000)));
    expect(result.error).toBe('Documents holds more than an envelope can. Review this section before trying again.');
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it.each([
    ['255 characters', `${'a'.repeat(251)}.pdf`],
    ['255 characters outside the BMP', `${'😀'.repeat(251)}.pdf`],
  ])('stores a name of %s', async (_name, filename) => {
    await expect(createAndSendEnvelopeAction({ ok: false }, withName(filename))).rejects.toThrow('REDIRECT:');
    expect(mocks.addEnvelopeFile).toHaveBeenCalledWith(expect.objectContaining({ filename }));
  });
});
