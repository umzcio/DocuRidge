import { describe, expect, it } from 'vitest';
import { MAX_RULE_CHAIN_LINKS, fieldRuleProblem, storedFieldRules, type RuleCheckField, type RuleCheckRecipient } from './rules';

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

describe('fieldRuleProblem on long chains of references', () => {
  /** Alice's fields n0 <- n1 <- ... : `links` references from the last to n0, each a condition or a formula in turn. */
  const chainOf = (links: number): RuleCheckField[] =>
    Array.from({ length: links + 1 }, (_, i): RuleCheckField => {
      if (i === 0) return { id: 'n0', type: 'NUMBER', recipientId: 'a' };
      return i % 2
        ? { id: `n${i}`, type: 'FORMULA', recipientId: 'a', formulaRefs: [`n${i - 1}`, 'n0', 'missing'] }
        : { id: `n${i}`, type: 'TEXT', recipientId: 'a', condition: { whenFieldId: `n${i - 1}`, equals: '1' } };
    });

  it(`accepts a chain of ${MAX_RULE_CHAIN_LINKS} references, and refuses one more, in any order`, () => {
    expect(check(chainOf(MAX_RULE_CHAIN_LINKS))).toBeNull();
    expect(check(chainOf(MAX_RULE_CHAIN_LINKS).reverse())).toBeNull();
    expect(check(chainOf(MAX_RULE_CHAIN_LINKS + 1))).toMatch(/chain of more than 100 references/);
    expect(check(chainOf(MAX_RULE_CHAIN_LINKS + 1).reverse())).toMatch(/chain of more than 100 references/);
    // The longest an envelope's field cap allows, as a sender could build it.
    expect(check(chainOf(1999))).toMatch(/chain of more than 100 references/);
  });

  it('counts the longest chain, not the number of references', () => {
    // 1,999 fields all reading one, and a diamond: wide, but two references deep.
    const wide: RuleCheckField[] = [{ id: 'src', type: 'NUMBER', recipientId: 'a' }];
    for (let i = 0; i < 1999; i++) wide.push({ id: `w${i}`, type: 'FORMULA', recipientId: 'a', formulaRefs: ['src'] });
    wide.push({ id: 'total', type: 'FORMULA', recipientId: 'a', formulaRefs: wide.slice(1).map((f) => f.id) });
    expect(check(wide)).toBeNull();
    // A chain across recipients counts every link.
    const across = chainOf(MAX_RULE_CHAIN_LINKS);
    across.push({ id: 'bob', type: 'TEXT', recipientId: 'b', condition: { whenFieldId: `n${MAX_RULE_CHAIN_LINKS}`, equals: '' } });
    expect(check(across)).toMatch(/chain of more than 100 references/);
  });

  it('accepts routing on the last field of the longest chain allowed', () => {
    expect(check(chainOf(MAX_RULE_CHAIN_LINKS), [alice, { ...bob, condition: { whenFieldId: `n${MAX_RULE_CHAIN_LINKS}`, equals: 'yes' } }]))
      .toBeNull();
  });

  it('reads the chain from stored rows, as sendEnvelope checks them', () => {
    const stored = (links: number) => storedFieldRules({
      fields: chainOf(links).map((f) => ({
        id: f.id, type: f.type, recipientId: f.recipientId,
        meta: f.condition ? { condition: f.condition } : f.formulaRefs ? { formula: f.formulaRefs.map((r) => `{${r}}`).join(' + ') } : null,
      })),
      recipients: [{ ...alice, recipientRole: 'SIGNER', signingOrder: 1, name: 'Alice', meta: null }],
      routingMode: 'SEQUENTIAL',
    });
    expect(fieldRuleProblem(stored(MAX_RULE_CHAIN_LINKS))).toBeNull();
    expect(fieldRuleProblem(stored(MAX_RULE_CHAIN_LINKS + 1))).toMatch(/chain of more than 100 references/);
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
