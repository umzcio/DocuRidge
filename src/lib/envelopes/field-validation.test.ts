import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findRecipient: vi.fn(),
  transaction: vi.fn(),
  // When set, answers in place of the real pattern worker.
  evaluatePatterns: null as null | ((jobs: unknown, opts: unknown) => Promise<unknown>),
}));

vi.mock('../prisma', () => ({
  prisma: {
    recipient: { findUnique: mocks.findRecipient },
    fieldAttachment: { findMany: async () => [] },
    $transaction: mocks.transaction,
  },
}));
vi.mock('../audit/envelope', () => ({
  recordEnvelopeEvent: vi.fn(),
  commitWithEnvelopeEvents: async (_envelopeId: string, fn: (tx: unknown, record: unknown) => unknown) =>
    mocks.transaction(fn),
}));
vi.mock('../mail', () => ({ sendMail: vi.fn() }));
vi.mock('../fields/pattern-server', async (importOriginal) => {
  const real = await importOriginal<typeof import('../fields/pattern-server')>();
  return {
    ...real,
    evaluateFieldPatterns: (jobs: never, opts: never) =>
      mocks.evaluatePatterns ? mocks.evaluatePatterns(jobs, opts) : real.evaluateFieldPatterns(jobs, opts),
  };
});
vi.mock('../env', () => ({ getEnv: () => ({ PUBLIC_URL: 'https://docs.example.edu' }) }));
vi.mock('../pdf/seal', () => ({ buildSealedEnvelope: vi.fn(), persistSealedEnvelope: vi.fn() }));

import { completeRecipientSigning } from './lifecycle';
import { MAX_FIELD_VALUE_LENGTH, MAX_PATTERNED_VALUE_LENGTH } from '../fields/pattern';
import { FIELD_PATTERN_BUDGET_MS, FIELD_PATTERN_WALL_MS, _resetFieldPatternLimits } from '../fields/pattern-server';

// Built to get past the timing of patterns (its repeats share only `q`,
// which no value it is timed on holds): on a run of `q` it does not finish.
const UNTIMED_SLOW_PATTERN = '^[a-cq~]+[n-sq}]+[a-cq~]+[n-sq}]+[a-cq~]+[n-sq}]+[a-cq~]+[n-sq}]+x$';
const UNTIMED_SLOW_VALUE = 'q'.repeat(80);

function textField(meta: Record<string, unknown>) {
  return {
    id: 'f1', recipientId: 'r1', type: 'TEXT', page: 1, required: false, value: null,
    defaultValue: null, meta,
  };
}

function withFields(fields: unknown[]) {
  mocks.findRecipient.mockResolvedValue({
    id: 'r1', envelopeId: 'env1', email: 'signer@example.com', name: 'Signer',
    recipientRole: 'SIGNER',
    envelope: { recipients: [], fields, items: [] },
  });
}

const base = { envelopeId: 'env1', recipientId: 'r1', jti: 'jti1', ipAddress: '203.0.113.9', userAgent: 'vitest' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.transaction.mockRejectedValue(new Error('reached persistence'));
  // Every case here signs as the same recipient of the same sender.
  _resetFieldPatternLimits();
  mocks.evaluatePatterns = null;
});

describe('completeRecipientSigning field validation', () => {
  // Stored patterns that are catastrophic on some value and answer the
  // values people type in microseconds: those values get their real answer.
  it.each([
    ['^(\\d+\\s*)+$', '12 34 56', '12 34 5x'],
    ['^(\\w+\\s?)*$', 'John Smith', 'John Smith!'],
    ['^([A-Za-z]+ ?)+$', 'Mary Ann Smith', 'Mary Ann Sm1th'],
    ['^(\\d+,?)+$', '1,2,3', '1,2,x'],
    ['^(https?:\\/\\/)?([\\da-z.-]+)\\.([a-z.]{2,6})([\\/\\w .-]*)*\\/?$', 'https://example.com/a/b', 'https://example'],
  ])('accepts a real value for a field whose stored pattern %s can be slow, and refuses a wrong one', async (pattern, good, bad) => {
    withFields([textField({ pattern, patternMessage: 'Wrong format.' })]);
    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: good } })).rejects.toThrow('reached persistence');
    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: bad } })).rejects.toThrow('Wrong format.');
  });

  it('fails a value a stored slow pattern takes too long on, without accepting it, and says what can be done', async () => {
    withFields([{ ...textField({ pattern: '^(a+)+$' }), page: 4 }]);
    const started = Date.now();
    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: `${'a'.repeat(40)}!` } }))
      .rejects.toThrow('Field "TEXT" on page 4 could not be checked against its required format: the sender\'s format rule takes too long on this value. Try a different value. If no value is accepted, ask the sender to void this document and send it again with the rule corrected.');
    expect(Date.now() - started).toBeLessThan(3000);
    expect(mocks.transaction).not.toHaveBeenCalled();
    // The value was the signer's choice: they wait before the next is checked.
    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: 'aaa' } })).rejects.toThrow(/^A recent submission could not be checked/);
    // After that, a value the pattern answers quickly is accepted.
    _resetFieldPatternLimits();
    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: 'aaa' } })).rejects.toThrow('reached persistence');
  });

  it('fails fast on a pattern the timing missed instead of hanging', async () => {
    withFields([textField({ pattern: UNTIMED_SLOW_PATTERN })]);
    const started = Date.now();
    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: UNTIMED_SLOW_VALUE } }))
      .rejects.toThrow(/could not be checked/i);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('still enforces an ordinary pattern', async () => {
    withFields([textField({ pattern: '^\\d{5}$', patternMessage: 'Enter a ZIP code.' })]);
    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: 'abc' } }))
      .rejects.toThrow('Enter a ZIP code.');
  });

  it('caps every text value even when the sender set no charLimit', async () => {
    withFields([textField({})]);
    await expect(completeRecipientSigning({
      ...base,
      fieldValues: { f1: 'a'.repeat(MAX_FIELD_VALUE_LENGTH + 1) },
    })).rejects.toThrow(/too long/i);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('refuses values posted for fields the recipient does not own', async () => {
    withFields([textField({})]);
    await expect(completeRecipientSigning({ ...base, fieldValues: { other: 'x' } }))
      .rejects.toThrow(/not yours to fill/i);
    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: 'x', other: 'x' } }))
      .rejects.toThrow(/not yours to fill/i);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('refuses a huge set of foreign keys without doing work per key', async () => {
    withFields(Array.from({ length: 2000 }, (_, i) => ({ ...textField({}), id: `f${i}` })));
    const fieldValues = Object.fromEntries(Array.from({ length: 200_000 }, (_, i) => [`k${i}`, 'x']));
    const started = performance.now();
    await expect(completeRecipientSigning({ ...base, fieldValues })).rejects.toThrow(/not yours to fill/i);
    // 200,000 keys against 2,000 fields was 400 million comparisons, twice.
    expect(performance.now() - started).toBeLessThan(200);
  });

  // Passes the save-time screen; against this value it backtracks for
  // milliseconds, well inside the per-pattern limit, and matches.
  const slowPattern = '^\\d*\\d*\\d*y|x$';
  const slowValue = `${'1'.repeat(250)}x`;

  it('bounds a submission against the most patterned fields an envelope can hold, each slow, and keeps serving', async () => {
    const fields = Array.from({ length: 2000 }, (_, i) => ({ ...textField({ pattern: slowPattern }), id: `f${i}` }));
    withFields(fields);
    const fieldValues = Object.fromEntries(fields.map((f) => [f.id, slowValue]));
    // Measured so that a busy host does not decide the result: the CPU this
    // thread spends (where Node reports it) and the share of 10 ms timer
    // ticks that fire while the submission is checked.
    const threadCpu = (process as { threadCpuUsage?: () => { user: number; system: number } }).threadCpuUsage;
    const cpuMs = () => {
      if (typeof threadCpu !== 'function') return null;
      const used = threadCpu.call(process);
      return (used.user + used.system) / 1000;
    };
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 10);
    const cpuBefore = cpuMs();
    const started = performance.now();
    await expect(completeRecipientSigning({ ...base, fieldValues }))
      // Out of its CPU budget; or, on a host too busy to give the worker
      // that much CPU inside the wall-clock limit, refused as busy.
      .rejects.toThrow(/^(Your entries could not be checked against the sender's format rules in the time allowed|The server is busy checking other submissions)/);
    const elapsed = performance.now() - started;
    const cpuAfter = cpuMs();
    clearInterval(timer);
    // The hard bound, with room for a loaded host to end the worker late.
    expect(elapsed).toBeLessThan(FIELD_PATTERN_WALL_MS + 1500);
    // Other requests kept being served: this thread ran none of the
    // patterns (their budget alone is 500 ms of CPU; all of them, seconds).
    if (cpuBefore !== null && cpuAfter !== null) expect(cpuAfter - cpuBefore).toBeLessThan(FIELD_PATTERN_BUDGET_MS / 2);
    expect(ticks / (elapsed / 10)).toBeGreaterThan(0.25);
    expect(mocks.transaction).not.toHaveBeenCalled();
  }, 300_000);

  it('fails a value longer than is matched against a pattern, without matching it', async () => {
    // A three-word-name rule: 20 s on a 10,000-character value, if it were run.
    withFields([{ ...textField({ pattern: '^[A-Za-z ]+ [A-Za-z ]+ [A-Za-z ]+$' }), page: 2 }]);
    const started = performance.now();
    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: `${'a '.repeat(4999)}1` } }))
      .rejects.toThrow(`Field "TEXT" on page 2 must be ${MAX_PATTERNED_VALUE_LENGTH} characters or fewer to be checked against its required format.`);
    expect(performance.now() - started).toBeLessThan(1000);
    // It is the signer's value that failed: nobody waits for it afterwards.
    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: 'Ann Marie Lee' } })).rejects.toThrow('reached persistence');
    // The longest value that is matched is matched.
    const atCap = `${'a '.repeat(MAX_PATTERNED_VALUE_LENGTH).slice(0, MAX_PATTERNED_VALUE_LENGTH - 4)} b c`;
    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: atCap } })).rejects.toThrow('reached persistence');
    // A field with no pattern keeps the general limit.
    withFields([textField({})]);
    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: 'a'.repeat(MAX_FIELD_VALUE_LENGTH) } }))
      .rejects.toThrow('reached persistence');
  });

  it('counts the check against the sender, the recipient and the client address', async () => {
    mocks.evaluatePatterns = vi.fn(async () => ({ status: 'ok', spentMs: 0 }));
    mocks.findRecipient.mockResolvedValue({
      id: 'r1', envelopeId: 'env1', email: 'signer@example.com', name: 'Signer', recipientRole: 'SIGNER',
      envelope: { orgId: 'org9', recipients: [], fields: [textField({ pattern: '^\\d{5}$' })], items: [] },
    });
    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: '59812' } })).rejects.toThrow('reached persistence');
    expect(mocks.evaluatePatterns).toHaveBeenCalledWith(
      [{ pattern: '^\\d{5}$', value: '59812' }],
      { sender: 'org9', recipient: 'r1', client: '203.0.113.9', envelope: 'env1' },
    );
  });

  it.each([
    ['starved', /^The server is busy checking other submissions\. Nothing was recorded\. Try again shortly\.$/],
    ['busy', /^The server is busy checking other submissions\. Nothing was recorded\. Try again shortly\.$/],
    ['unavailable', /Try again shortly\.$/],
    ['something-new', /Try again shortly\.$/],
  ])('refuses a submission whose patterns were not checked (%s) as the server\'s condition, never the sender\'s', async (status, message) => {
    mocks.evaluatePatterns = async () => ({ status });
    withFields([textField({ pattern: '^\\d{5}$' })]);
    const err = await completeRecipientSigning({ ...base, fieldValues: { f1: '59812' } }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(message);
    expect((err as Error).message).not.toMatch(/sender to|simplify/);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('makes a recipient whose submission ran out of time wait before the next is checked', async () => {
    withFields([textField({ pattern: UNTIMED_SLOW_PATTERN })]);
    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: UNTIMED_SLOW_VALUE } }))
      .rejects.toThrow(/could not be checked against its required format/);
    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: 'aaa' } }))
      .rejects.toThrow(/^A recent submission could not be checked .* Wait a little before trying again\.$/);
    expect(mocks.transaction).not.toHaveBeenCalled();
    // A submission that names no patterned field is not held up by it.
    withFields([textField({})]);
    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: 'aaa' } })).rejects.toThrow('reached persistence');
  });

  it('tells the signer which field one slow pattern is on, and that the rule is the sender\'s', async () => {
    withFields([
      { ...textField({ pattern: '^a+$' }), id: 'f0' },
      { ...textField({ pattern: UNTIMED_SLOW_PATTERN }), id: 'f1', page: 3 },
    ]);
    await expect(completeRecipientSigning({ ...base, fieldValues: { f0: 'aaa', f1: UNTIMED_SLOW_VALUE } }))
      .rejects.toThrow(/^Field "TEXT" on page 3 could not be checked against its required format: the sender's format rule/);
  });

  it('accepts 2,000 fields with ordinary patterns', async () => {
    const fields = Array.from({ length: 2000 }, (_, i) => ({ ...textField({ pattern: '^\\d{5}(-\\d{4})?$' }), id: `f${i}` }));
    withFields(fields);
    await expect(completeRecipientSigning({ ...base, fieldValues: Object.fromEntries(fields.map((f) => [f.id, '59812-0001'])) }))
      .rejects.toThrow('reached persistence');
  });

  it('still reports the first failing field in field order, pattern or not', async () => {
    const zip = { ...textField({ pattern: '^\\d{5}$', patternMessage: 'Enter a ZIP code.' }), id: 'f0' };
    const short = { ...textField({ charLimit: 3 }), id: 'f1' };
    withFields([zip, short]);
    await expect(completeRecipientSigning({ ...base, fieldValues: { f0: 'abc', f1: 'toolong' } }))
      .rejects.toThrow('Enter a ZIP code.');
    withFields([{ ...short, id: 'f0' }, { ...zip, id: 'f1' }]);
    await expect(completeRecipientSigning({ ...base, fieldValues: { f0: 'toolong', f1: 'abc' } }))
      .rejects.toThrow(/exceeds character limit/);
  });

  it('accepts a pattern that does not compile rather than blocking the recipient', async () => {
    withFields([textField({ pattern: '^(a' })]);
    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: 'anything' } }))
      .rejects.toThrow('reached persistence');
  });

  it('lets a valid value through to persistence', async () => {
    withFields([textField({ pattern: '^\\d{5}$' })]);
    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: '59812' } }))
      .rejects.toThrow('reached persistence');
  });
});

describe('completeRecipientSigning control characters (the seal cannot draw them)', () => {
  const ofType = (type: string, extra: Record<string, unknown> = {}) => ({ ...textField({}), type, ...extra });

  it.each([['DEL', '\u007f'], ['U+0085', '\u0085'], ['U+0090', '\u0090'], ['a line break', '\n'], ['U+2028', '\u2028'], ['NUL', '\u0000']])(
    'refuses a TEXT value holding %s before anything is stored',
    async (_name, ch) => {
      withFields([ofType('TEXT')]);
      await expect(completeRecipientSigning({ ...base, fieldValues: { f1: `a${ch}b` } }))
        .rejects.toThrow('Text contains unsupported characters.');
      expect(mocks.transaction).not.toHaveBeenCalled();
    },
  );

  it('stores a pasted tab as a space', async () => {
    withFields([ofType('TEXT')]);
    const fieldValues = { f1: 'a\tb' };
    await expect(completeRecipientSigning({ ...base, fieldValues })).rejects.toThrow('reached persistence');
    expect(fieldValues.f1).toBe('a b');
  });

  it('keeps an ADDRESS on its lines (CRLF and CR as LF) and refuses its other controls', async () => {
    withFields([ofType('ADDRESS')]);
    const fieldValues = { f1: '1 Main St\r\nSuite 2\rTown\tMT' };
    await expect(completeRecipientSigning({ ...base, fieldValues })).rejects.toThrow('reached persistence');
    expect(fieldValues.f1).toBe('1 Main St\nSuite 2\nTown MT');

    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: '1 Main St\u0085Town' } }))
      .rejects.toThrow('Text contains unsupported characters.');
  });

  it.each([
    ['typedSignature', '\t'], ['typedSignature', '\u0090'], ['typedInitials', '\u0085'], ['typedInitials', '\u007f'],
  ] as const)('refuses a %s holding a control character', async (key, ch) => {
    withFields([ofType('TEXT')]);
    await expect(completeRecipientSigning({ ...base, fieldValues: {}, [key]: `A${ch}B` }))
      .rejects.toThrow('Text contains unsupported characters.');
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('still matches a read-only default or an option that holds a tab', async () => {
    withFields([
      ofType('TEXT', { defaultValue: 'x\ty', meta: { readOnly: true } }),
      ofType('DROPDOWN', { id: 'f2', meta: { options: ['p\tq'] } }),
    ]);
    await expect(completeRecipientSigning({ ...base, fieldValues: { f1: 'x\ty', f2: 'p\tq' } }))
      .rejects.toThrow('reached persistence');
  });
});

// These run the persistence step against a stand-in transaction, so a test
// can read what would be written to Field.value.
function persistInto(stored: Record<string, string>, onSignedAt?: (at: Date) => void) {
  mocks.transaction.mockImplementation(async (fn: (tx: unknown, record: unknown) => unknown) => {
    const tx = {
      field: {
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: { value: string } }) => {
          stored[where.id] = data.value;
        }),
        findMany: async () => [],
      },
      signature: { create: vi.fn(), findMany: async () => [] },
      recipient: {
        updateMany: vi.fn(async ({ data }: { data: { signedAt: Date } }) => {
          onSignedAt?.(data.signedAt);
          return { count: 1 };
        }),
        findUnique: async () => ({ name: 'Signer', email: 'signer@example.com', signingStatus: 'SIGNED', signedAt: new Date() }),
      },
      envelope: { updateMany: vi.fn(async () => ({ count: 1 })) },
      user: { findUnique: vi.fn(async () => null), update: vi.fn() },
      fieldAttachment: { findMany: async () => [] },
    };
    await fn(tx, vi.fn());
    throw new Error('reached persistence');
  });
}

const field = (o: Record<string, unknown>) => ({
  recipientId: 'r1', required: false, value: null, defaultValue: null, meta: null, ...o,
});

describe("completeRecipientSigning read-only fields keep the sender's text", () => {
  const locked = (o: Record<string, unknown> = {}) =>
    field({ id: 'ro', type: 'TEXT', defaultValue: 'Salary $90,000', meta: { readOnly: true }, ...o });

  it.each([
    ['the key is left out', {}],
    ['the value is empty', { ro: '' }],
    ['the default is posted', { ro: 'Salary $90,000' }],
  ])('stores the default when %s', async (_case, fieldValues: Record<string, string>) => {
    withFields([locked()]);
    const stored: Record<string, string> = {};
    persistInto(stored);
    await expect(completeRecipientSigning({ ...base, fieldValues })).rejects.toThrow('reached persistence');
    expect(stored).toEqual({ ro: 'Salary $90,000' });
  });

  it('refuses a changed value before anything is stored', async () => {
    withFields([locked()]);
    await expect(completeRecipientSigning({ ...base, fieldValues: { ro: 'Salary $1' } }))
      .rejects.toThrow('Field "TEXT" is read-only and cannot be modified');
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('stores the default normalised as a submitted value is (line breaks as LF, a tab as a space)', async () => {
    withFields([locked({ type: 'ADDRESS', defaultValue: '1 Main St\r\nTown\tMT' })]);
    const stored: Record<string, string> = {};
    persistInto(stored);
    await expect(completeRecipientSigning({ ...base, fieldValues: {} })).rejects.toThrow('reached persistence');
    expect(stored).toEqual({ ro: '1 Main St\nTown MT' });
  });

  it('refuses any value for a read-only field with no default, and stores nothing for it', async () => {
    withFields([locked({ defaultValue: null })]);
    await expect(completeRecipientSigning({ ...base, fieldValues: { ro: 'anything' } }))
      .rejects.toThrow('Field "TEXT" is read-only and cannot be modified');
    const stored: Record<string, string> = {};
    persistInto(stored);
    await expect(completeRecipientSigning({ ...base, fieldValues: {} })).rejects.toThrow('reached persistence');
    expect(stored).toEqual({});
  });

  it('lets the default decide a condition, and drops a hidden read-only field', async () => {
    withFields([
      locked({ id: 'gate', defaultValue: 'yes' }),
      field({ id: 'dep', type: 'TEXT', required: true, meta: { condition: { whenFieldId: 'gate', equals: 'yes' } } }),
      locked({ id: 'hidden', meta: { readOnly: true, condition: { whenFieldId: 'gate', equals: 'no' } } }),
    ]);
    // The default shows `dep`, so leaving `gate` out cannot hide it.
    await expect(completeRecipientSigning({ ...base, fieldValues: {} })).rejects.toThrow('Required field TEXT not filled');
    const stored: Record<string, string> = {};
    persistInto(stored);
    await expect(completeRecipientSigning({ ...base, fieldValues: { dep: 'ok' } })).rejects.toThrow('reached persistence');
    expect(stored).toEqual({ gate: 'yes', dep: 'ok' });
  });
});

describe('completeRecipientSigning CHECKBOX values', () => {
  const box = (o: Record<string, unknown> = {}) => field({ id: 'cb', type: 'CHECKBOX', ...o });

  it.each(['false', 'x', 'TRUE', 'true ', 'no'])('refuses %j before anything is stored', async (v) => {
    withFields([box()]);
    await expect(completeRecipientSigning({ ...base, fieldValues: { cb: v } }))
      .rejects.toThrow('Field "CHECKBOX" must be checked or left unchecked');
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each([['left out', {}], ['empty', { cb: '' }]])(
    'refuses a required checkbox that is %s',
    async (_case, fieldValues: Record<string, string>) => {
      withFields([box({ required: true })]);
      await expect(completeRecipientSigning({ ...base, fieldValues })).rejects.toThrow('Required field CHECKBOX not checked');
      expect(mocks.transaction).not.toHaveBeenCalled();
    },
  );

  it('stores "true" for a required checkbox', async () => {
    withFields([box({ required: true })]);
    const stored: Record<string, string> = {};
    persistInto(stored);
    await expect(completeRecipientSigning({ ...base, fieldValues: { cb: 'true' } })).rejects.toThrow('reached persistence');
    expect(stored).toEqual({ cb: 'true' });
  });

  it('stores nothing for an optional checkbox left unchecked', async () => {
    withFields([box()]);
    const stored: Record<string, string> = {};
    persistInto(stored);
    await expect(completeRecipientSigning({ ...base, fieldValues: { cb: '' } })).rejects.toThrow('reached persistence');
    expect(stored).toEqual({});
  });

  it('cannot hide a field shown by a checked box by posting another value', async () => {
    withFields([
      box({ required: true }),
      field({ id: 'dep', type: 'TEXT', required: true, meta: { condition: { whenFieldId: 'cb', equals: 'true' } } }),
    ]);
    await expect(completeRecipientSigning({ ...base, fieldValues: { cb: 'yes' } }))
      .rejects.toThrow('Field "CHECKBOX" must be checked or left unchecked');
    await expect(completeRecipientSigning({ ...base, fieldValues: { cb: 'true' } }))
      .rejects.toThrow('Required field TEXT not filled');
  });
});

describe("completeRecipientSigning DATE fields carry the server's date", () => {
  const date = (o: Record<string, unknown> = {}) => field({ id: 'd', type: 'DATE', ...o });
  const run = async (fieldValues: Record<string, string>, timeZone?: string) => {
    const stored: Record<string, string> = {};
    persistInto(stored);
    await expect(completeRecipientSigning({ ...base, fieldValues, timeZone })).rejects.toThrow('reached persistence');
    return stored;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // 01:30 UTC on 7 November 2026: still the 6th in Denver, already the 7th in Tokyo.
    vi.setSystemTime(new Date('2026-11-07T01:30:00Z'));
  });
  afterEach(() => { vi.useRealTimers(); });

  it.each([true, false])('replaces a posted date with today (required=%s)', async (required) => {
    withFields([date({ required })]);
    expect(await run({ d: '2020-01-01' })).toEqual({ d: '2026-11-07' });
  });

  it('replaces free text posted for a date', async () => {
    withFields([date({ required: true })]);
    expect(await run({ d: 'Jan 1, 1999 (signed earlier)' })).toEqual({ d: '2026-11-07' });
  });

  it.each([
    ['America/Denver', '2026-11-06'],
    ['Asia/Tokyo', '2026-11-07'],
    ['UTC', '2026-11-07'],
    ['Not/AZone', '2026-11-07'],
    ['', '2026-11-07'],
    [undefined, '2026-11-07'],
  ])("takes the calendar day in the signer's time zone %j", async (timeZone, expected) => {
    withFields([date({ required: true })]);
    expect(await run({ d: '2020-01-01' }, timeZone)).toEqual({ d: expected });
  });

  it.each(['+23:59', '-23:59', '-02:00', '+05:30', ' +01:00', '\u2212' + '05:00'])(
    'SECURITY: takes the UTC day for a UTC offset %j, which would let the signer pick the day',
    async (timeZone) => {
      // Node's Intl accepts any offset up to ±23:59, which at 01:30 UTC would
      // date the field the 6th, 7th or 8th at the signer's choice.
      withFields([date({ required: true })]);
      expect(await run({ d: '2020-01-01' }, timeZone)).toEqual({ d: '2026-11-07' });
    },
  );

  it.each([['empty', { d: '' }], ['left out', {}]])(
    'dates a required DATE that was posted %s',
    async (_case, fieldValues: Record<string, string>) => {
      withFields([date({ required: true })]);
      expect(await run(fieldValues, 'America/Denver')).toEqual({ d: '2026-11-06' });
    },
  );

  it('leaves an optional DATE the signer did not fill empty, as the signing page does', async () => {
    withFields([date()]);
    expect(await run({ d: '' })).toEqual({});
    expect(await run({})).toEqual({});
  });

  it('leaves a hidden DATE empty', async () => {
    withFields([
      field({ id: 'cb', type: 'CHECKBOX' }),
      date({ required: true, meta: { condition: { whenFieldId: 'cb', equals: 'true' } } }),
    ]);
    expect(await run({ cb: '', d: '2026-11-07' })).toEqual({});
  });

  it('dates the field with the instant recorded as signedAt', async () => {
    withFields([date({ required: true })]);
    let signedAt: Date | undefined;
    const stored: Record<string, string> = {};
    persistInto(stored, (at) => { signedAt = at; });
    // The clock moves on before the transaction runs; signedAt keeps the instant the date was taken at.
    const persist = mocks.transaction.getMockImplementation()!;
    mocks.transaction.mockImplementation(async (fn: unknown) => {
      vi.setSystemTime(new Date('2026-11-07T09:00:00Z'));
      return persist(fn);
    });
    const pending = completeRecipientSigning({ ...base, fieldValues: {}, timeZone: 'America/Denver' });
    await expect(pending).rejects.toThrow('reached persistence');
    expect(stored).toEqual({ d: '2026-11-06' });
    expect(signedAt?.toISOString()).toBe('2026-11-07T01:30:00.000Z');
  });
});
