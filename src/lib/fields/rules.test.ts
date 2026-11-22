import { describe, expect, it } from 'vitest';
import { fieldRuleProblem, storedFieldRules, type RuleCheckField, type RuleCheckRecipient } from './rules';

const alice: RuleCheckRecipient = { id: 'a', name: 'Alice', recipientRole: 'SIGNER', signingOrder: 1 };
const bob: RuleCheckRecipient = { id: 'b', name: 'Bob', recipientRole: 'SIGNER', signingOrder: 2 };
const carol: RuleCheckRecipient = { id: 'c', name: 'Carol', recipientRole: 'CC', signingOrder: 3 };

const check = (fields: RuleCheckField[], recipients: RuleCheckRecipient[] = [alice, bob, carol], routingMode = 'SEQUENTIAL') =>
  fieldRuleProblem({ fields, recipients, routingMode });
const dependent = (whenFieldId: string, recipientId = 'b', equals = 'x'): RuleCheckField =>
  ({ id: 'dep', type: 'TEXT', recipientId, condition: { whenFieldId, equals } });

describe('fieldRuleProblem', () => {
  it.each(['NOTE', 'DECLINE', 'LINE', 'STAMP', 'SIGNATURE', 'INITIALS', 'ATTACHMENT', 'DRAWING'])(
    'refuses a condition on a %s field, which holds no value to compare',
    (type) => {
      expect(check([{ id: 'src', type, recipientId: 'b' }, dependent('src')])).toMatch(/holds no value to compare/);
    },
  );

  it.each(['NOTE', 'LINE', 'STAMP', 'DECLINE'])('refuses a formula reference to a %s field', (type) => {
    expect(check([{ id: 'src', type, recipientId: 'b' }, { id: 'f', type: 'FORMULA', recipientId: 'b', formulaRefs: ['src'] }]))
      .toMatch(/holds no value to calculate with/);
  });

  it.each(['FORMULA', 'NAME', 'EMAIL', 'TEXT', 'CHECKBOX', 'DROPDOWN', 'NUMBER', 'DATE', 'APPROVE'])(
    'accepts a condition on a %s field, whose value the server settles itself',
    (type) => {
      expect(check([{ id: 'src', type, recipientId: 'b' }, dependent('src', 'b', type === 'CHECKBOX' ? 'true' : 'x')])).toBeNull();
    },
  );

  it("accepts a condition on an earlier signer's field, or a CC's, in a sequential envelope", () => {
    expect(check([{ id: 'src', type: 'TEXT', recipientId: 'a' }, dependent('src')])).toBeNull();
    expect(check([{ id: 'src', type: 'TEXT', recipientId: 'c' }, dependent('src')])).toBeNull();
  });

  it("refuses a condition or formula on a later signer's field", () => {
    expect(check([{ id: 'src', type: 'TEXT', recipientId: 'b' }, dependent('src', 'a')])).toMatch(/does not sign before/);
    expect(check([{ id: 'src', type: 'NUMBER', recipientId: 'b' }, { id: 'f', type: 'FORMULA', recipientId: 'a', formulaRefs: ['src'] }]))
      .toMatch(/does not sign before/);
  });

  it("refuses a condition on another signer's field in a parallel envelope, and accepts the signer's own", () => {
    expect(check([{ id: 'src', type: 'TEXT', recipientId: 'a' }, dependent('src')], undefined, 'PARALLEL')).toMatch(/does not sign before/);
    expect(check([{ id: 'src', type: 'TEXT', recipientId: 'b' }, dependent('src')], undefined, 'PARALLEL')).toBeNull();
  });

  it("refuses a CC's field conditioned on a signer's, whose value is not settled when it is shown", () => {
    expect(check([{ id: 'src', type: 'TEXT', recipientId: 'a' }, dependent('src', 'c')])).toMatch(/does not sign before/);
  });

  it('refuses conditions and formulas that refer to one another in a loop', () => {
    expect(check([{ id: 'f', type: 'FORMULA', recipientId: 'b', formulaRefs: ['f'] }])).toMatch(/loop/);
    expect(check([
      { id: 'x', type: 'TEXT', recipientId: 'b', condition: { whenFieldId: 'y', equals: '' } },
      { id: 'y', type: 'TEXT', recipientId: 'b', condition: { whenFieldId: 'x', equals: '' } },
    ])).toMatch(/loop/);
    expect(check([
      { id: 'f', type: 'FORMULA', recipientId: 'b', formulaRefs: ['g'] },
      { id: 'g', type: 'FORMULA', recipientId: 'b', formulaRefs: ['f'] },
    ])).toMatch(/loop/);
  });

  it('leaves a reference to a field the envelope does not hold alone', () => {
    expect(check([dependent('elsewhere'), { id: 'f', type: 'FORMULA', recipientId: 'b', formulaRefs: ['gone'] }])).toBeNull();
  });

  it("refuses routing on a field of the recipient's own, of a later one, or of a valueless type", () => {
    const fields: RuleCheckField[] = [
      { id: 'atext', type: 'TEXT', recipientId: 'a' },
      { id: 'anote', type: 'NOTE', recipientId: 'a' },
      { id: 'btext', type: 'TEXT', recipientId: 'b' },
    ];
    const route = (whenFieldId: string) => check(fields, [alice, { ...bob, condition: { whenFieldId, equals: 'yes' } }]);
    expect(route('atext')).toBeNull();
    expect(route('btext')).toMatch(/does not sign before them/);
    expect(route('anote')).toMatch(/holds no value to compare/);
    expect(check(fields, [{ ...alice, condition: { whenFieldId: 'btext', equals: 'yes' } }, bob])).toMatch(/does not sign before them/);
  });

  it('reads stored rows, whose rules name fields by id', () => {
    expect(fieldRuleProblem(storedFieldRules({
      fields: [
        { id: 'n', type: 'NOTE', recipientId: 'a', meta: { noteText: 'hi' } },
        { id: 't', type: 'FORMULA', recipientId: 'a', meta: { formula: '{ n } + 1' } },
      ],
      recipients: [{ ...alice, recipientRole: 'SIGNER', signingOrder: 1, name: 'Alice', meta: null }],
      routingMode: 'SEQUENTIAL',
    }))).toMatch(/holds no value to calculate with/);
  });
});

describe('fieldRuleProblem on checkbox conditions', () => {
  const box: RuleCheckField = { id: 'cb', type: 'CHECKBOX', recipientId: 'a' };

  it.each(['true', 'false', ''])('accepts %j, which a box can meet', (equals) => {
    expect(check([box, dependent('cb', 'a', equals)])).toBeNull();
    expect(check([box], [alice, { ...bob, condition: { whenFieldId: 'cb', equals } }])).toBeNull();
  });

  it.each(['yes', 'TRUE', 'checked', 'on'])('refuses %j, which no box could meet', (equals) => {
    expect(check([box, dependent('cb', 'a', equals)])).toMatch(/must be "Checked" or "Unchecked"/);
    expect(check([box], [alice, { ...bob, condition: { whenFieldId: 'cb', equals } }])).toMatch(/must be "Checked" or "Unchecked"/);
  });
});
