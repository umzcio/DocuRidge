import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * `loadReferencedFields` against Postgres: its raw read of the envelope's
 * rules (`meta -> 'condition'`, a FORMULA's `meta -> 'formula'`) must name
 * the same references the stored rows do, whatever shape their meta has.
 * field-sources.test.ts covers the rest with that query re-implemented in
 * memory.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/envelopes/field-sources.integration.test.ts
 *
 * Use a throwaway database: the run deletes its envelope but leaves its
 * organisation and user behind.
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  // Before anything imports the Prisma client, which reads DATABASE_URL.
  if (url) process.env.DATABASE_URL = url;
  return url;
});

import { prisma } from '../prisma';
import { loadReferencedFields, referencedFieldIds } from './field-sources';
import type { RuleField } from '../fields/visibility';

const run = randomUUID().slice(0, 8);
let envelopeId = '';
let otherEnvelopeId = '';
const ids = new Map<string, string>();

/** The loader as it was before the bound: one query per link of the chain. */
async function linkByLink(start: readonly string[], exclude: ReadonlySet<string> = new Set()) {
  const loaded = new Map<string, RuleField>();
  const asked = new Set<string>();
  let pending = start.filter((id) => !exclude.has(id));
  while (pending.length > 0) {
    for (const id of pending) asked.add(id);
    const rows = await prisma.field.findMany({
      where: { envelopeId, id: { in: pending } },
      select: { id: true, type: true, recipientId: true, value: true, defaultValue: true, meta: true },
    });
    for (const row of rows) loaded.set(row.id, row);
    pending = [...referencedFieldIds(rows)].filter((id) => !exclude.has(id) && !asked.has(id));
  }
  return loaded;
}

describe.skipIf(!TEST_DATABASE_URL)('loadReferencedFields against Postgres', () => {
  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `field-sources ${run}`, slug: `field-sources-${run}` } });
    const user = await prisma.user.create({ data: { email: `field-sources-${run}@example.com`, name: 'Field Sources' } });
    const file = await prisma.documentFile.create({
      data: { orgId: org.id, storagePath: `uploads/${run}.pdf`, mimeType: 'application/pdf', sizeBytes: 1, sha256: 'a'.repeat(64) },
    });
    const make = async () => {
      const envelope = await prisma.envelope.create({
        data: { orgId: org.id, createdById: user.id, type: 'DOCUMENT', title: `field-sources ${run}` },
      });
      const item = await prisma.envelopeItem.create({
        data: { envelopeId: envelope.id, documentFileId: file.id, order: 0, title: 'a.pdf', pageCount: 1 },
      });
      const recipient = await prisma.recipient.create({
        data: { envelopeId: envelope.id, email: `alice-${run}@example.com`, name: 'Alice', signingOrder: 1 },
      });
      return { envelopeId: envelope.id, itemId: item.id, recipientId: recipient.id };
    };
    const env = await make();
    const other = await make();
    envelopeId = env.envelopeId;
    otherEnvelopeId = other.envelopeId;

    // Ids are chosen here so rules can name them before the rows exist.
    for (const name of ['head', 'mid', 'tail', 'sum', 'stamp', 'nulls', 'array', 'scalar', 'jsonNull', 'textWithFormula', 'foreign']) {
      ids.set(name, `${name}-${run}`);
    }
    const id = (name: string) => ids.get(name)!;
    const field = (at: typeof env, name: string, type: string, meta: unknown, value: string | null = null) => ({
      id: id(name), envelopeId: at.envelopeId, envelopeItemId: at.itemId, recipientId: at.recipientId,
      type: type as never, page: 1, x: 0.1, y: 0.1, w: 0.1, h: 0.1, value,
      ...(meta === undefined ? {} : { meta: meta as never }),
    });
    await prisma.field.createMany({
      data: [
        field(env, 'head', 'TEXT', { condition: { whenFieldId: id('mid'), equals: 'yes' }, readOnly: false }, 'a'),
        field(env, 'mid', 'FORMULA', { formula: `{ ${id('tail')} } + {${id('sum')}} + {missing}` }),
        field(env, 'tail', 'CHECKBOX', { condition: { whenFieldId: id('stamp'), equals: '' } }, 'true'),
        field(env, 'sum', 'FORMULA', { formula: `{${id('nulls')}} * 2`, condition: { whenFieldId: id('array'), equals: 'x' } }),
        // A stamp's image is not what is read, but its condition is.
        field(env, 'stamp', 'STAMP', { stampImageBase64: 'A'.repeat(10_000), condition: { whenFieldId: id('scalar'), equals: '' } }),
        field(env, 'nulls', 'NUMBER', { condition: null, formula: null }, '3'),
        field(env, 'array', 'TEXT', [{ condition: { whenFieldId: id('head') } }], 'x'),
        field(env, 'scalar', 'TEXT', 'condition', 'y'),
        field(env, 'jsonNull', 'TEXT', undefined, 'z'),
        // Not a formula, so its formula names nothing.
        field(env, 'textWithFormula', 'TEXT', { formula: `{${id('jsonNull')}}`, condition: { whenFieldId: id('foreign'), equals: '' } }),
        // Another envelope's field, named by this one's rules: never read.
        field(other, 'foreign', 'TEXT', { condition: { whenFieldId: id('head'), equals: '' } }, 'secret'),
      ],
    });
  });
  afterAll(async () => {
    if (envelopeId) await prisma.envelope.deleteMany({ where: { id: { in: [envelopeId, otherEnvelopeId] } } });
    await prisma.$disconnect();
  });

  it.each([
    [['head'], []],
    [['head'], ['tail']],
    [['textWithFormula'], []],
    [['sum', 'missing'], []],
    // Past DIRECT_READ_MAX_IDS: the chain is followed from the rules alone.
    [[...Array.from({ length: 150 }, (_, i) => `missing-${i}`), 'head'], []],
  ])('loads what a query per link loads, from %j excluding %j', async (start, exclude) => {
    const startIds = start.map((s) => ids.get(s) ?? s);
    const excludeIds = new Set(exclude.map((s) => ids.get(s)!));
    const expected = await linkByLink(startIds, excludeIds);
    const actual = await loadReferencedFields(envelopeId, startIds, excludeIds);
    expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
    for (const [key, f] of actual) expect(f).toEqual(expected.get(key));
  });

  it('follows conditions, a formula\'s refs and a stamp\'s condition, and nothing malformed or foreign', async () => {
    const loaded = await loadReferencedFields(envelopeId, [...Array.from({ length: 150 }, (_, i) => `missing-${i}`), ids.get('head')!]);
    const names = [...ids.entries()].filter(([, v]) => loaded.has(v)).map(([k]) => k).sort();
    expect(names).toEqual(['array', 'head', 'mid', 'nulls', 'scalar', 'stamp', 'sum', 'tail']);
  });
});
