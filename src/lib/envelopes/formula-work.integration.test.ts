import { randomUUID } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * SECURITY: what a sender stores in formulas cannot make one signing page
 * load, or one refused submission, hold the event loop for more than a
 * small fixed time. Two envelopes at the field cap, against Postgres:
 *
 *  - one sent before formulas were checked when saved, its recipient's
 *    fields all FORMULAs of the longest a formula may be, in the shapes that
 *    cost a reader most (a run of unclosed braces, which the old reference
 *    reader took quadratic time over; a reference or a number per two
 *    characters; nesting to the length of the formula). Far over
 *    MAX_ENVELOPE_FORMULA_CHARS, so none of its formulas is read;
 *  - one at that limit, every formula read, the rest of the cap fields
 *    whose conditions read those formulas.
 *
 * What is measured is the longest the event loop is held at any one time
 * (`monitorEventLoopDelay`), over everything the server does for the page's
 * rules (reading the recipient's fields as the page does, `loadOutsideSources`,
 * the rules worked out over them) and over a whole submission refused for a
 * required field left empty (`completeRecipientSigning`).
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/envelopes/formula-work.integration.test.ts
 *
 * Use a throwaway database: the run deletes its envelopes but leaves its
 * organisation and user behind.
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  // Before anything imports the Prisma client, which reads DATABASE_URL.
  if (url) process.env.DATABASE_URL = url;
  return url;
});

vi.mock('../env', () => ({ getEnv: () => ({ PUBLIC_URL: 'https://docs.example.edu' }) }));
vi.mock('../logger', () => {
  const quiet = (): Record<string, unknown> => ({ info() {}, warn() {}, error() {}, debug() {}, child: quiet });
  return { childLogger: quiet, getLogger: quiet };
});

import { prisma } from '../prisma';
import { loadOutsideSources, storedFormulasRead } from './field-sources';
import { completeRecipientSigning } from './lifecycle';
import { DEFAULT_ENVELOPE_MAX_FIELDS } from './field-caps';
import { MAX_ENVELOPE_FORMULA_CHARS, resolveFieldStates } from '../fields/visibility';
import { MAX_FORMULA_LENGTH, MAX_FORMULA_NESTING } from '../formula/eval';

/**
 * The longest the event loop may be held by one load or submission here.
 * Before formulas were bounded, the unread envelope's page load alone held
 * it for many seconds (the reference reader took about 2 ms over each of
 * its 2,000-character runs of braces, read several times per request).
 */
const MAX_STALL_MS = 100;

const run = randomUUID().slice(0, 8);
const L = MAX_FORMULA_LENGTH;

/** Formulas of the longest length, each costly to read in its own way. */
const shapes = (ref: string): string[] => [
  '{'.repeat(L),
  `{${ref}}+`.repeat(Math.floor(L / (ref.length + 3))).slice(0, -1).padEnd(L),
  '1+'.repeat(L / 2 - 1) + '1 ',
  '('.repeat(L - 1) + '1',
  '-'.repeat(L - 1) + '1',
  '('.repeat(MAX_FORMULA_NESTING) + `{${ref}}` + ')'.repeat(MAX_FORMULA_NESTING),
];

interface Made { envelopeId: string; aliceId: string; bobId: string; required: string }
const made: Made[] = [];

async function makeEnvelope(org: { id: string }, user: { id: string }, file: { id: string }, bobsFields: (ids: { aNum: string; aTotal: string }) => Array<{ type: string; meta?: unknown; required?: boolean }>): Promise<Made> {
  const envelope = await prisma.envelope.create({
    data: { orgId: org.id, createdById: user.id, type: 'DOCUMENT', status: 'SENT', title: `formula-work ${run}`, routingMode: 'SEQUENTIAL' },
  });
  const item = await prisma.envelopeItem.create({
    data: { envelopeId: envelope.id, documentFileId: file.id, order: 0, title: 'a.pdf', pageCount: 20 },
  });
  const alice = await prisma.recipient.create({
    data: { envelopeId: envelope.id, email: `alice-${run}@example.com`, name: 'Alice', signingOrder: 1, signingStatus: 'SIGNED' },
  });
  const bob = await prisma.recipient.create({
    data: { envelopeId: envelope.id, email: `bob-${run}@example.com`, name: 'Bob', signingOrder: 2 },
  });
  const aNum = `anum-${envelope.id}`;
  const aTotal = `atotal-${envelope.id}`;
  const at = (i: number) => ({ page: 1 + Math.floor(i / 150), x: 0.1, y: 0.0005 * (i % 150), w: 0.1, h: 0.0005 });
  await prisma.field.createMany({
    data: [
      { id: aNum, envelopeId: envelope.id, envelopeItemId: item.id, recipientId: alice.id, type: 'NUMBER', value: '4', ...at(0) },
      { id: aTotal, envelopeId: envelope.id, envelopeItemId: item.id, recipientId: alice.id, type: 'FORMULA', value: '8', meta: { formula: `{${aNum}} * 2` }, ...at(1) },
      ...bobsFields({ aNum, aTotal }).map((f, i) => ({
        envelopeId: envelope.id, envelopeItemId: item.id, recipientId: bob.id, type: f.type as never, required: f.required ?? false,
        ...(f.meta === undefined ? {} : { meta: f.meta as never }), ...at(i + 2),
      })),
    ],
  });
  const required = await prisma.field.findFirstOrThrow({ where: { envelopeId: envelope.id, recipientId: bob.id, required: true }, select: { id: true } });
  const result = { envelopeId: envelope.id, aliceId: alice.id, bobId: bob.id, required: required.id };
  made.push(result);
  return result;
}

/** Runs `fn`, and gives the longest the event loop was held while it ran, in ms. */
async function longestStall<T>(fn: () => Promise<T>): Promise<{ ms: number; result: PromiseSettledResult<T> }> {
  const h = monitorEventLoopDelay({ resolution: 1 });
  h.enable();
  const [result] = await Promise.allSettled([fn()]);
  // One more turn, so a stall at the very end is sampled.
  await new Promise((r) => setTimeout(r, 5));
  h.disable();
  return { ms: h.max / 1e6, result: result! };
}

/** What the signing page's server does for its rules: the recipient's fields as it reads them, then `loadOutsideSources`. */
async function pageRules(m: Made) {
  const fields = await prisma.field.findMany({ where: { envelopeId: m.envelopeId, recipientId: m.bobId }, include: { attachment: true } });
  const recipients = await prisma.recipient.findMany({ where: { envelopeId: m.envelopeId }, orderBy: { signingOrder: 'asc' } });
  const bob = recipients.find((r) => r.id === m.bobId)!;
  const outside = await loadOutsideSources({ envelopeId: m.envelopeId, recipient: bob, ownFields: fields, recipients, routingMode: 'SEQUENTIAL' });
  // And what the page then works out from them (in the signer's browser; on the server, at submission).
  const states = resolveFieldStates({ fields, recipients: [bob], routingMode: 'SEQUENTIAL', outside });
  return { outside, states };
}

const submit = (m: Made) => completeRecipientSigning({
  envelopeId: m.envelopeId, recipientId: m.bobId, jti: 'no-such-token', ipAddress: '203.0.113.9', userAgent: 'vitest',
  typedSignature: 'Bob', fieldValues: {},
});

describe.skipIf(!TEST_DATABASE_URL)('SECURITY: stored formulas cannot hold the event loop on a signing page load or submission', () => {
  let unread: Made;
  let atLimit: Made;

  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `formula-work ${run}`, slug: `formula-work-${run}` } });
    const user = await prisma.user.create({ data: { email: `formula-work-${run}@example.com`, name: 'Formula Work' } });
    const file = await prisma.documentFile.create({
      data: { orgId: org.id, storagePath: `uploads/${run}.pdf`, mimeType: 'application/pdf', sizeBytes: 1, sha256: 'b'.repeat(64) },
    });
    // The field cap, all but Alice's two fields Bob's: one required text field, the rest formulas.
    unread = await makeEnvelope(org, user, file, ({ aNum }) => [
      { type: 'TEXT', required: true },
      ...Array.from({ length: DEFAULT_ENVELOPE_MAX_FIELDS - 3 }, (_, i) => {
        const all = shapes(aNum);
        return { type: 'FORMULA', meta: { formula: all[i % all.length] } };
      }),
    ]);
    // At the limit: as many of the longest formulas as it allows, and the rest of the cap conditions reading them.
    const formulas = Math.floor(MAX_ENVELOPE_FORMULA_CHARS / L) - 1;
    atLimit = await makeEnvelope(org, user, file, ({ aNum, aTotal }) => {
      const all = shapes(aNum);
      const bobs: Array<{ type: string; meta?: unknown; required?: boolean }> = [{ type: 'TEXT', required: true }];
      for (let i = 0; i < formulas; i++) bobs.push({ type: 'FORMULA', meta: { formula: all[i % all.length] } });
      // A chain through Alice's formula too.
      bobs.push({ type: 'FORMULA', meta: { formula: `{${aTotal}} + {${aNum}}` } });
      while (bobs.length < DEFAULT_ENVELOPE_MAX_FIELDS - 2) bobs.push({ type: 'TEXT', meta: { condition: { whenFieldId: aTotal, equals: '8' } } });
      return bobs;
    });
  }, 120_000);

  afterAll(async () => {
    if (made.length > 0) await prisma.envelope.deleteMany({ where: { id: { in: made.map((m) => m.envelopeId) } } });
    await prisma.$disconnect();
  });

  it('builds the envelopes it means to', async () => {
    for (const m of [unread, atLimit]) {
      expect(await prisma.field.count({ where: { envelopeId: m.envelopeId } })).toBe(DEFAULT_ENVELOPE_MAX_FIELDS);
    }
    expect(await storedFormulasRead(unread.envelopeId)).toBe(false);
    expect(await storedFormulasRead(atLimit.envelopeId)).toBe(true);
  });

  it('a page load of the envelope whose formulas are not read: none read, and no long stall', async () => {
    await pageRules(unread); // warm up: the first query of a run pays for connecting
    const { ms, result } = await longestStall(() => pageRules(unread));
    expect(result.status).toBe('fulfilled');
    const { outside, states } = (result as PromiseFulfilledResult<Awaited<ReturnType<typeof pageRules>>>).value;
    expect(outside).toEqual({ formulasUnread: true });
    expect(states.valueOf(unread.required)).toBe('');
    expect(ms).toBeLessThan(MAX_STALL_MS);
  }, 60_000);

  it('a refused submission on it: refused for the field left empty, and no long stall', async () => {
    const { ms, result } = await longestStall(() => submit(unread));
    expect(result.status).toBe('rejected');
    expect(String((result as PromiseRejectedResult).reason)).toMatch(/Required field TEXT not filled/);
    expect(ms).toBeLessThan(MAX_STALL_MS);
  }, 60_000);

  it('a page load of the envelope at the limit: every formula read, and no long stall', async () => {
    await pageRules(atLimit);
    const { ms, result } = await longestStall(() => pageRules(atLimit));
    expect(result.status).toBe('fulfilled');
    const { outside, states } = (result as PromiseFulfilledResult<Awaited<ReturnType<typeof pageRules>>>).value;
    expect(outside.formulasUnread).toBeUndefined();
    // Alice's total was read through the chain, and its conditions met.
    expect(Object.values(outside.met ?? {}).every(Boolean)).toBe(true);
    expect(Object.values(outside.values ?? {})).toContain('8');
    const nested = await prisma.field.findFirstOrThrow({
      where: { envelopeId: atLimit.envelopeId, recipientId: atLimit.bobId, type: 'FORMULA', meta: { path: ['formula'], string_starts_with: '('.repeat(MAX_FORMULA_NESTING) + '{' } },
      select: { id: true },
    });
    expect(states.valueOf(nested.id)).toBe('4');
    expect(ms).toBeLessThan(MAX_STALL_MS);
  }, 60_000);

  it('a refused submission on it: refused for the field left empty, and no long stall', async () => {
    const { ms, result } = await longestStall(() => submit(atLimit));
    expect(result.status).toBe('rejected');
    expect(String((result as PromiseRejectedResult).reason)).toMatch(/Required field TEXT not filled/);
    expect(ms).toBeLessThan(MAX_STALL_MS);
  }, 60_000);
});
