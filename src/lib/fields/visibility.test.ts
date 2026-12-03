import { describe, expect, it } from 'vitest';
import {
  FIELD_VISIBILITY_VERSION,
  MAX_ENVELOPE_FORMULA_CHARS,
  envelopeFormulasRead,
  formulaRefs,
  legacySignerIds,
  resolveFieldStates,
  ruleSourceRecipients,
  type RuleField,
} from './visibility';
import { MAX_FORMULA_LENGTH } from '../formula/eval';
import { lengthGrowth } from '../formula/__fixtures__/growth';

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

describe('formulas the evaluator cannot read, stored before they were refused', () => {
  it('name no field, and work out to nothing, on every step alike', () => {
    for (const formula of ['{'.repeat(MAX_FORMULA_LENGTH), '{qty} $ 2', '{qty} * {', '{} + {qty}']) {
      expect(formulaRefs(formula)).toEqual([]);
      const states = resolve([
        f('qty', 'NUMBER', { value: '2' }),
        f('total', 'FORMULA', { meta: { formula } }),
        f('ifBlank', 'TEXT', { meta: when('total', ''), value: 'shown' }),
      ]);
      expect(states.valueOf('total')).toBe('');
      expect(states.isVisible('ifBlank')).toBe(true);
    }
  });

  it('are in no loop: what they once named is not read', () => {
    // The old reading named `dep` here, a loop that hid `dep`.
    const states = resolve([
      f('total', 'FORMULA', { meta: { formula: '{dep} $' } }),
      f('dep', 'TEXT', { meta: when('total', ''), value: 'x' }),
    ]);
    expect(states.isVisible('dep')).toBe(true);
    expect(states.valueOf('dep')).toBe('x');
  });

  it(`a formula longer than ${MAX_FORMULA_LENGTH} characters is not read, nor one nested too deeply worked out`, () => {
    const long = `{qty}${' '.repeat(MAX_FORMULA_LENGTH)}`;
    const deep = '('.repeat(101) + '{qty}' + ')'.repeat(101);
    const states = resolve([
      f('qty', 'NUMBER', { value: '2' }),
      f('long', 'FORMULA', { meta: { formula: long } }),
      f('deep', 'FORMULA', { meta: { formula: deep } }),
      f('fine', 'FORMULA', { meta: { formula: '({qty}) * 2' } }),
    ]);
    expect([states.valueOf('long'), states.valueOf('deep'), states.valueOf('fine')]).toEqual(['', '', '4']);
  });

  it('works out a total over 80 fields as the builder stores it, past the 2,000 characters it was typed in', () => {
    const ids = Array.from({ length: 80 }, (_, i) => `c${String(i).padStart(24, '0')}`);
    const formula = ids.map((id) => `{${id}}`).join('+');
    expect(formula.length).toBeGreaterThan(2000);
    const states = resolve([
      ...ids.map((id) => f(id, 'NUMBER', { value: '1.5' })),
      f('total', 'FORMULA', { meta: { formula } }),
    ]);
    expect(states.valueOf('total')).toBe('120');
  });
});

describe('MAX_ENVELOPE_FORMULA_CHARS', () => {
  const formulaField = (formula: unknown) => ({ type: 'FORMULA', meta: { formula } });

  it('reads an envelope whose formulas hold up to the limit in all, and none of one that holds more', () => {
    const piece = '1+'.repeat(999) + '1'; // 1,999 characters
    const fields = Array.from({ length: Math.floor(MAX_ENVELOPE_FORMULA_CHARS / piece.length) }, () => formulaField(piece));
    const rest = MAX_ENVELOPE_FORMULA_CHARS - fields.length * piece.length;
    fields.push(formulaField('1'.repeat(rest)));
    expect(envelopeFormulasRead(fields)).toBe(true);
    expect(envelopeFormulasRead([...fields, formulaField('1')])).toBe(false);
  });

  it('counts code points, as Postgres does, and only the formulas the rules read', () => {
    const astral = `{${'\u{1F600}'.repeat(MAX_ENVELOPE_FORMULA_CHARS - 2)}}`;
    expect(astral.length).toBeGreaterThan(MAX_ENVELOPE_FORMULA_CHARS);
    expect(envelopeFormulasRead([formulaField(astral)])).toBe(true);
    expect(envelopeFormulasRead([formulaField(astral), formulaField('1')])).toBe(false);
    const big = 'x'.repeat(MAX_ENVELOPE_FORMULA_CHARS + 1);
    expect(envelopeFormulasRead([{ type: 'TEXT', meta: { formula: big } }, formulaField(7), { type: 'FORMULA', meta: [big] }])).toBe(true);
  });

  it('with `formulasUnread`, no formula is read: each works out to nothing and names nothing', () => {
    const fields = [
      f('qty', 'NUMBER', { value: '2' }),
      f('total', 'FORMULA', { meta: { formula: '{qty} * 3' } }),
      f('if6', 'TEXT', { meta: when('total', '6'), value: 'x' }),
      f('loop', 'FORMULA', { meta: { formula: '{loop}' } }),
      f('ifLoopBlank', 'TEXT', { meta: when('loop', ''), value: 'y' }),
    ];
    const read = resolve(fields);
    expect([read.valueOf('total'), read.isVisible('if6'), read.isVisible('ifLoopBlank')]).toEqual(['6', true, true]);
    const unread = resolve(fields, { formulasUnread: true });
    expect([unread.valueOf('total'), unread.isVisible('if6'), unread.isVisible('ifLoopBlank')]).toEqual(['', false, true]);
  });
});

describe('SECURITY: reading the references of the most formula text an envelope may hold is linear and quick', () => {
  it('a run of opening braces: four times the length takes about four times as long, as it did not before', () => {
    // Linear: 4; the backtracking match it replaced: 16.
    const growth = lengthGrowth((n) => '{'.repeat(n), formulaRefs, { short: MAX_FORMULA_LENGTH / 4, long: MAX_FORMULA_LENGTH });
    expect(growth).toBeLessThan(8);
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
