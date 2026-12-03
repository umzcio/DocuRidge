import { describe, expect, it } from 'vitest';
import { FIELD_VISIBILITY_VERSION, legacySignerIds, resolveFieldStates, ruleSourceRecipients, type RuleField } from './visibility';

const me = { id: 'r', name: 'Pat', email: 'pat@example.com', recipientRole: 'SIGNER', signingOrder: 1 };
const f = (id: string, type: string, o: Partial<RuleField> = {}): RuleField => ({ id, type, recipientId: 'r', value: null, ...o });
const when = (whenFieldId: string, equals: string, extra: Record<string, unknown> = {}) => ({ condition: { whenFieldId, equals }, ...extra });
const resolve = (fields: RuleField[], outside?: Parameters<typeof resolveFieldStates>[0]['outside']) =>
  resolveFieldStates({ fields, recipients: [me], routingMode: 'SEQUENTIAL', outside });

describe('resolveFieldStates', () => {
  it('gives the same result for every order of the fields', () => {
    const fields = [
      f('qty', 'NUMBER', { value: '2' }),
      f('total', 'FORMULA', { meta: { formula: '{qty} * 3' } }),
      f('big', 'TEXT', { meta: when('total', '6'), value: 'b' }),
      f('small', 'TEXT', { meta: when('total', '1'), value: 's' }),
      f('chain', 'NUMBER', { meta: when('small', ''), value: '4' }),
      f('sum', 'FORMULA', { meta: { formula: '{chain} + {small}' } }),
      f('loopA', 'TEXT', { meta: when('loopB', ''), value: 'a' }),
      f('loopB', 'TEXT', { meta: when('loopA', ''), value: 'b' }),
    ];
    const expected = Object.fromEntries(fields.map((x) => [x.id, [resolve(fields).isVisible(x.id), resolve(fields).valueOf(x.id)]]));
    expect(expected).toMatchObject({ total: [true, '6'], big: [true, 'b'], small: [false, ''], chain: [true, '4'], sum: [true, ''], loopA: [false, ''] });
    for (let seed = 1; seed < 40; seed++) {
      const shuffled = [...fields].sort((x, y) => ((x.id.charCodeAt(0) * seed) % 7) - ((y.id.charCodeAt(0) * seed) % 7) || (seed % 2 ? 1 : -1));
      const states = resolve(shuffled);
      for (const x of fields) expect([states.isVisible(x.id), states.valueOf(x.id)]).toEqual(expected[x.id]);
    }
  });

  it('works out a chain thousands of fields long without deep recursion', () => {
    const fields = [f('n0', 'NUMBER', { value: '1' })];
    for (let i = 1; i < 5000; i++) fields.push(f(`n${i}`, 'FORMULA', { meta: { formula: `{n${i - 1}} + 1` } }));
    expect(resolve(fields.reverse()).valueOf('n4999')).toBe('5000');
  });

  it("uses the server's answers for fields it does not hold", () => {
    const states = resolve(
      [f('shown', 'TEXT', { meta: when('theirs', 'yes') }), f('total', 'FORMULA', { meta: { formula: '{count} * 2' } }), f('dflt', 'TEXT', { meta: when('gone', '') })],
      { met: { shown: true }, values: { count: '21' } },
    );
    expect(states.isVisible('shown')).toBe(true);
    expect(states.valueOf('total')).toBe('42');
    expect(states.isVisible('dflt')).toBe(true);
  });

  it('never reads a ref spelled like an object property from the server answers', () => {
    expect(resolve([f('t', 'FORMULA', { meta: { formula: '{constructor} + 1' } })], { values: {} }).valueOf('t')).toBe('');
  });
});

describe('legacy signings', () => {
  it('are the signed recipients whose recipient.signed event lacks the field rules marker', () => {
    const recipients = [
      { id: 'old', signingStatus: 'SIGNED' }, { id: 'new', signingStatus: 'SIGNED' },
      { id: 'none', signingStatus: 'SIGNED' }, { id: 'skipped', signingStatus: 'SKIPPED' }, { id: 'cc', signingStatus: 'NOT_SIGNED' },
    ];
    const events = [
      { type: 'recipient.signed', actorRecipientId: 'old', data: { bound: {} } },
      { type: 'recipient.signed', actorRecipientId: 'new', data: { visibility: FIELD_VISIBILITY_VERSION } },
      { type: 'recipient.skipped_by_condition', actorRecipientId: 'skipped', data: { visibility: FIELD_VISIBILITY_VERSION } },
    ];
    expect([...legacySignerIds(recipients, events)].sort()).toEqual(['none', 'old']);
  });

  it('keep the rule their signing page used: their own stored value compared exactly, any other recipient as empty', () => {
    const states = resolveFieldStates({
      fields: [
        f('cb', 'CHECKBOX'),
        f('unticked', 'TEXT', { meta: when('cb', 'false') }),
        f('nameIs', 'TEXT', { meta: when('nm', 'Pat') }),
        f('nm', 'NAME', { value: 'Pat' }),
        { ...f('theirs', 'TEXT', { meta: when('other', 'yes') }) },
        { id: 'other', type: 'TEXT', recipientId: 'earlier', value: 'yes' },
      ],
      recipients: [{ ...me, legacy: true }, { id: 'earlier', recipientRole: 'SIGNER', signingOrder: 0 }],
      routingMode: 'SEQUENTIAL',
    });
    expect(states.isVisible('unticked')).toBe(false);
    expect(states.isVisible('nameIs')).toBe(true);
    expect(states.isVisible('theirs')).toBe(false);
  });

  it('read a source as that page held it: a FORMULA empty, nothing stored as the default, NAME as the recipient\'s name', () => {
    const states = resolveFieldStates({
      fields: [
        f('qty', 'NUMBER', { value: '2' }),
        f('total', 'FORMULA', { meta: { formula: '{qty} * 2' }, value: '4' }),
        f('ifEmpty', 'TEXT', { meta: when('total', '') }),
        f('ifFour', 'TEXT', { meta: when('total', '4') }),
        f('hiddenSrc', 'TEXT', { meta: when('qty', '9'), defaultValue: 'yes' }),
        f('ifYes', 'TEXT', { meta: when('hiddenSrc', 'yes') }),
        f('typed', 'TEXT', { value: 'no', defaultValue: 'yes' }),
        f('ifTypedYes', 'TEXT', { meta: when('typed', 'yes') }),
        f('nm', 'NAME'),
        f('ifPat', 'TEXT', { meta: when('nm', 'Pat') }),
      ],
      recipients: [{ ...me, legacy: true }],
      routingMode: 'SEQUENTIAL',
    });
    expect(states.isVisible('ifEmpty')).toBe(true);
    expect(states.isVisible('ifFour')).toBe(false);
    expect(states.isVisible('hiddenSrc')).toBe(false);
    expect(states.isVisible('ifYes')).toBe(true);
    expect(states.isVisible('ifTypedYes')).toBe(false);
    expect(states.isVisible('ifPat')).toBe(true);
    // What these fields give the current rules is unchanged: the FORMULA is worked out again.
    expect(states.valueOf('total')).toBe('4');
  });
});

describe('ruleSourceRecipients: whose rows decide which fields of these recipients are shown', () => {
  const f = (id: string, recipientId: string, type: string, meta: unknown = null) => ({ id, recipientId, type, meta });
  const when = (whenFieldId: string) => ({ condition: { whenFieldId, equals: 'x' } });

  it('follows conditions and formulas from their fields, through other fields\' rules, to the recipients holding what they read', () => {
    const fields = [
      f('a1', 'alice', 'SIGNATURE', when('c1')),
      f('a2', 'alice', 'FORMULA', { formula: '{b1} + 1' }),
      f('c1', 'copy', 'TEXT', when('d1')),
      f('d1', 'dana', 'NAME'),
      f('b1', 'bob', 'NUMBER'),
      f('e1', 'eve', 'NAME'),
      // A rule of someone else's field that reads Eve: not one of Alice's.
      f('z1', 'zed', 'TEXT', when('e1')),
    ];
    expect(ruleSourceRecipients(fields, new Set(['alice']))).toEqual(new Set(['copy', 'dana', 'bob']));
    expect(ruleSourceRecipients(fields, new Set(['zed']))).toEqual(new Set(['eve']));
    expect(ruleSourceRecipients(fields, new Set(['eve']))).toEqual(new Set());
  });

  it('ends on loops and on references to fields the envelope does not hold, and counts the recipients\' own fields only when reached', () => {
    const fields = [
      f('a1', 'alice', 'TEXT', when('a2')),
      f('a2', 'alice', 'TEXT', when('a1')),
      f('a3', 'alice', 'TEXT', when('gone')),
    ];
    expect(ruleSourceRecipients(fields, new Set(['alice']))).toEqual(new Set(['alice']));
    expect(ruleSourceRecipients([f('a3', 'alice', 'TEXT', when('gone'))], new Set(['alice']))).toEqual(new Set());
  });
});
