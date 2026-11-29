import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What resolving one recipient's outside sources costs the database. The
 * sender builds the rule chain, so the queries (and the ids any one of them
 * sends) must not grow with its length or with how many ids its formulas
 * name; and the fields loaded must be exactly the ones a query per link
 * loads, so every rule reads as it did.
 */

interface Row {
  id: string; envelopeId: string; type: string; recipientId: string;
  value: string | null; defaultValue: string | null; meta: unknown;
}

const db = vi.hoisted(() => ({
  rows: [] as Row[],
  queries: [] as Array<{ kind: 'byId'; ids: string[] } | { kind: 'rules' }>,
}));

vi.mock('../prisma', () => ({
  prisma: {
    field: {
      findMany: async ({ where }: { where: { envelopeId: string; id: { in: string[] } } }) => {
        db.queries.push({ kind: 'byId', ids: where.id.in });
        const wanted = new Set(where.id.in);
        return db.rows
          .filter((r) => r.envelopeId === where.envelopeId && wanted.has(r.id))
          .map(({ id, type, recipientId, value, defaultValue, meta }) => ({ id, type, recipientId, value, defaultValue, meta }));
      },
    },
    // field-sources.ts's one raw query: every field's id, type, and its meta's
    // condition and (for a FORMULA) formula, as Postgres's `->` gives them.
    $queryRaw: async (_sql: TemplateStringsArray, envelopeId: string) => {
      db.queries.push({ kind: 'rules' });
      const key = (meta: unknown, k: string) =>
        meta && typeof meta === 'object' && !Array.isArray(meta) && k in meta ? (meta as Record<string, unknown>)[k] : null;
      return db.rows
        .filter((r) => r.envelopeId === envelopeId)
        .map((r) => ({ id: r.id, type: r.type, condition: key(r.meta, 'condition'), formula: r.type === 'FORMULA' ? key(r.meta, 'formula') : null }));
    },
    // Alice signed under the current field rules (fields/visibility.ts).
    auditEvent: { findMany: async () => [{ type: 'recipient.signed', actorRecipientId: 'r1', data: { visibility: 1 } }] },
  },
}));

import { DIRECT_READ_MAX_IDS, loadOutsideSources, loadReferencedFields, referencedFieldIds } from './field-sources';
import type { RuleField } from '../fields/visibility';

const row = (id: string, over: Partial<Row> = {}): Row => ({
  id, envelopeId: 'env1', type: 'TEXT', recipientId: 'r1', value: null, defaultValue: null, meta: null, ...over,
});

/** The loader as it was before the bound: one query per link of the chain, each for the fields not read before. */
async function linkByLink(envelopeId: string, ids: readonly string[], exclude: ReadonlySet<string> = new Set()) {
  const loaded = new Map<string, RuleField>();
  const asked = new Set<string>();
  let pending = ids.filter((id) => !exclude.has(id));
  while (pending.length > 0) {
    for (const id of pending) asked.add(id);
    const wanted = new Set(pending);
    const rows = db.rows.filter((r) => r.envelopeId === envelopeId && wanted.has(r.id));
    for (const { id, type, recipientId, value, defaultValue, meta } of rows) loaded.set(id, { id, type, recipientId, value, defaultValue, meta });
    pending = [...referencedFieldIds(rows)].filter((id) => !exclude.has(id) && !asked.has(id));
  }
  return loaded;
}

const recipients = [
  { id: 'r1', name: 'Alice', email: 'alice@example.com', recipientRole: 'SIGNER', signingOrder: 1, signingStatus: 'SIGNED' },
  { id: 'r2', name: 'Bob', email: 'bob@example.com', recipientRole: 'SIGNER', signingOrder: 2, signingStatus: 'NOT_SIGNED' },
];

/** Alice's chain c0 <- c1 <- ... <- c{n-1}: each shown when the next one along is checked; the last is checked. */
function chain(n: number): Row[] {
  const rows: Row[] = [];
  for (let i = 0; i < n; i++) {
    rows.push(row(`c${i}`, {
      type: 'CHECKBOX',
      value: 'true',
      meta: i < n - 1 ? { condition: { whenFieldId: `c${i + 1}`, equals: 'true' } } : null,
    }));
  }
  return rows;
}

beforeEach(() => {
  db.rows = [];
  db.queries = [];
});

describe('loadOutsideSources on a chain the sender built', () => {
  const bobsField = { id: 'b1', type: 'TEXT', recipientId: 'r2', meta: { condition: { whenFieldId: 'c0', equals: 'true' } } };

  it.each([3, 50, 2000])('resolves a chain of %i links in the same few queries, and reads it as a query per link would', async (n) => {
    db.rows = [...chain(n), row('b1', { recipientId: 'r2', meta: bobsField.meta })];
    const sources = await loadOutsideSources({
      envelopeId: 'env1', recipient: recipients[1]!, ownFields: [bobsField], recipients, routingMode: 'SEQUENTIAL',
    });
    // Every link is checked, so Bob's field is shown.
    expect(sources.met).toEqual({ b1: true });
    expect(db.queries.length).toBeLessThanOrEqual(3);
    for (const q of db.queries) if (q.kind === 'byId') expect(q.ids.length).toBeLessThanOrEqual(n + 1);
  });

  it('reads a broken link anywhere along a long chain', async () => {
    const rows = chain(2000);
    rows[1234]!.value = '';
    db.rows = [...rows, row('b1', { recipientId: 'r2', meta: bobsField.meta })];
    const sources = await loadOutsideSources({
      envelopeId: 'env1', recipient: recipients[1]!, ownFields: [bobsField], recipients, routingMode: 'SEQUENTIAL',
    });
    expect(sources.met).toEqual({ b1: false });
    expect(db.queries.length).toBeLessThanOrEqual(3);
  });

  it('sends no more ids than the envelope holds however many unknown ones a formula names', async () => {
    db.rows = [row('a1', { type: 'NUMBER', value: '4' }), row('a2', { type: 'NUMBER', value: '5' })];
    const refs = Array.from({ length: 5000 }, (_, i) => `{missing-${i}}`).join(' + ');
    const formula = { id: 'b-total', type: 'FORMULA', recipientId: 'r2', meta: { formula: `{a1} + {a2} + ${refs}` } };
    const sources = await loadOutsideSources({
      envelopeId: 'env1', recipient: recipients[1]!, ownFields: [formula], recipients, routingMode: 'SEQUENTIAL',
    });
    expect(sources.values?.a1).toBe('4');
    expect(sources.values?.a2).toBe('5');
    expect(sources.values?.['missing-17']).toBe('');
    expect(db.queries.length).toBeLessThanOrEqual(3);
    for (const q of db.queries) if (q.kind === 'byId') expect(q.ids.length).toBeLessThanOrEqual(DIRECT_READ_MAX_IDS);
  });

  it('still reads the fields named in one query when their own rules name nothing further', async () => {
    db.rows = [row('a1', { type: 'NUMBER', value: '4' })];
    await loadOutsideSources({
      envelopeId: 'env1', recipient: recipients[1]!,
      ownFields: [{ id: 'b-total', type: 'FORMULA', recipientId: 'r2', meta: { formula: '{a1} * 2' } }],
      recipients, routingMode: 'SEQUENTIAL',
    });
    expect(db.queries).toEqual([{ kind: 'byId', ids: ['a1'] }]);
  });
});

describe('loadReferencedFields', () => {
  /** A small deterministic PRNG, so a failure can be replayed. */
  function prng(seed: number) {
    let s = seed >>> 0;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
  }

  it('loads exactly the fields a query per link loads, over random envelopes', async () => {
    for (let seed = 1; seed <= 300; seed++) {
      const rand = prng(seed);
      const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
      const n = 1 + Math.floor(rand() * 40);
      const ids = Array.from({ length: n }, (_, i) => `f${i}`);
      // Ids the envelope does not hold, and one of another envelope.
      const named = [...ids, 'ghost-1', 'ghost-2', 'other-env'];
      db.rows = ids.map((id) => {
        const formula = rand() < 0.3;
        const meta: Record<string, unknown> = {};
        if (rand() < 0.5) meta.condition = { whenFieldId: pick(named), equals: 'x' };
        if (formula) meta.formula = Array.from({ length: Math.floor(rand() * 4) }, () => `{ ${pick(named)} }`).join(' + ');
        // Rules spelled in ways that name nothing: a formula on a non-formula, a malformed condition.
        if (rand() < 0.1) meta.formula = `{${pick(named)}}`;
        if (rand() < 0.1) meta.condition = { whenFieldId: 7 };
        return row(id, { type: formula ? 'FORMULA' : 'TEXT', value: id, meta: rand() < 0.1 ? null : meta });
      });
      db.rows.push(row('other-env', { envelopeId: 'env2', meta: { condition: { whenFieldId: 'f0', equals: '' } } }));
      const start = Array.from({ length: 1 + Math.floor(rand() * 3) }, () => pick(named));
      const exclude = new Set(Array.from({ length: Math.floor(rand() * 4) }, () => pick(ids)));

      const expected = await linkByLink('env1', start, exclude);
      db.queries = [];
      const actual = await loadReferencedFields('env1', start, exclude);
      expect([...actual.keys()].sort(), `seed ${seed}`).toEqual([...expected.keys()].sort());
      for (const [id, f] of actual) expect(f, `seed ${seed}`).toEqual(expected.get(id));
      expect(db.queries.length, `seed ${seed}`).toBeLessThanOrEqual(3);
    }
  });

  it('starts from the envelope\'s rules when it is handed more ids than it asks for by name', async () => {
    db.rows = chain(5);
    const many = [...Array.from({ length: DIRECT_READ_MAX_IDS }, (_, i) => `ghost-${i}`), 'c2'];
    const loaded = await loadReferencedFields('env1', many);
    expect([...loaded.keys()].sort()).toEqual(['c2', 'c3', 'c4']);
    expect(db.queries.map((q) => q.kind)).toEqual(['rules', 'byId']);
    expect(db.queries[1]).toMatchObject({ ids: expect.arrayContaining(['c2', 'c3', 'c4']) });
  });

  it('never loads an excluded field, nor follows the chain through one', async () => {
    db.rows = chain(6);
    const loaded = await loadReferencedFields('env1', ['c0'], new Set(['c3']));
    expect([...loaded.keys()].sort()).toEqual(['c0', 'c1', 'c2']);
  });
});
