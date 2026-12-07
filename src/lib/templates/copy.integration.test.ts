import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * SECURITY: copies of a template's rows (save as template, template use)
 * against Postgres, with a source at the caps: 2,000 fields over ten pages
 * and stamp images up to the envelope's 32 MiB image budget.
 *
 *  - many concurrent copies by one organisation never hold more than one of
 *    the pool's connections, so another organisation's transaction still
 *    starts at once (the client here has a pool of four connections);
 *  - what repeated copies of one source can store is bounded: the stamp
 *    images by the organisation's budget (ORG_STAMP_IMAGE_MAX_BYTES), the
 *    templates by their number (ORG_MAX_TEMPLATES), each refused with
 *    nothing written;
 *  - the budget's charge is atomic at the edge, and the migration starts an
 *    organisation at what it already stores.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/templates/copy.integration.test.ts
 *
 * Use a throwaway database: the run leaves its organisations, envelopes and
 * user behind.
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  // Before anything imports the Prisma client, which reads DATABASE_URL: a
  // small pool, so that copies holding connections would show.
  if (url) process.env.DATABASE_URL = `${url}${url.includes('?') ? '&' : '?'}connection_limit=4`;
  return url;
});

const env = vi.hoisted(() => ({ ORG_MAX_TEMPLATES: 500, ORG_STAMP_IMAGE_MAX_BYTES: 1024 ** 3 }));
vi.mock('../env', () => ({ getEnv: () => env }));
vi.mock('../logger', () => {
  const quiet = (): Record<string, unknown> => ({ info() {}, warn() {}, error() {}, debug() {}, child: quiet });
  return { childLogger: quiet, getLogger: quiet };
});
// The documents' seal checks and the audit event are not what is measured.
vi.mock('../pdf/envelope-seal-check', () => ({ assertEnvelopeItemsSealable: async () => undefined }));
vi.mock('../audit/envelope', () => ({ recordEnvelopeEvent: async () => undefined }));

import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { instantiateTemplate, saveEnvelopeAsTemplate, TemplateLimitError } from './service';
import { templateCopiesInFlight, TemplateCopyBusyError, TEMPLATE_COPY_MAX_WAITING_PER_ORG } from './copy-gate';
import { chargeOrgStampBytes, StampBudgetError } from '../envelopes/stamp-budget';

const run = randomUUID().slice(0, 8);
const FIELDS = 2_000;
const PAGES = 10;
const RECIPIENTS = 10;
/** About the envelope's 32 MiB image budget: 110 stamps of the builder's largest (300,000 characters). */
const STAMPS = 110;
const STAMP_CHARS = 300_000;
const STAMP_BYTES = STAMPS * STAMP_CHARS;

let userId = '';
const ctxOf = (orgId: string) => ({ userId, orgId, role: 'ADMIN' as const });

async function makeOrg(name: string): Promise<string> {
  const org = await prisma.organisation.create({ data: { name: `${name} ${run}`, slug: `${name}-${run}-${randomUUID().slice(0, 6)}` } });
  await prisma.orgMember.create({ data: { orgId: org.id, userId, role: 'ADMIN' } });
  return org.id;
}

/** A DOCUMENT (or TEMPLATE) envelope at the caps, written directly. */
async function makeEnvelope(orgId: string, opts: { type?: 'DOCUMENT' | 'TEMPLATE'; stamps?: number; fields?: number } = {}) {
  const file = await prisma.documentFile.create({
    data: { orgId, storagePath: `uploads/${randomUUID()}.pdf`, mimeType: 'application/pdf', sizeBytes: 1, sha256: 'a'.repeat(64) },
  });
  const envelope = await prisma.envelope.create({
    data: { orgId, createdById: userId, type: opts.type ?? 'DOCUMENT', title: `copy ${run} template`, meta: { create: {} } },
  });
  const item = await prisma.envelopeItem.create({
    data: { envelopeId: envelope.id, documentFileId: file.id, order: 0, title: 'a.pdf', pageCount: PAGES },
  });
  const recipients: Array<{ id: string }> = [];
  for (let i = 0; i < RECIPIENTS; i++) {
    recipients.push(await prisma.recipient.create({
      data: { envelopeId: envelope.id, email: `r${i}-${run}@example.com`, name: `Role ${i}`, roleLabel: `Role ${i}`, signingOrder: i + 1 },
    }));
  }
  const stamps = opts.stamps ?? 0;
  const count = opts.fields ?? FIELDS;
  await prisma.field.createMany({
    data: Array.from({ length: count }, (_, i) => ({
      envelopeId: envelope.id,
      envelopeItemId: item.id,
      recipientId: recipients[i % RECIPIENTS]!.id,
      type: i < stamps ? 'STAMP' as const : 'TEXT' as const,
      page: 1 + (i % PAGES),
      x: 0.1, y: 0.1, w: 0.1, h: 0.05,
      required: false,
      meta: i < stamps
        ? { stampImageBase64: String.fromCharCode(65 + (i % 26)).repeat(STAMP_CHARS), stampMimeType: 'image/png' }
        : { dataLabel: `field ${i}` },
    })),
  });
  return { envelopeId: envelope.id, recipients };
}

const usage = async (orgId: string): Promise<number> => {
  const rows = await prisma.$queryRaw<Array<{ bytes: bigint }>>`SELECT bytes FROM "org_stamp_usage" WHERE "orgId" = ${orgId}`;
  return rows.length === 0 ? 0 : Number(rows[0]!.bytes);
};
const templates = (orgId: string) => prisma.envelope.count({ where: { orgId, type: 'TEMPLATE' } });

describe.skipIf(!TEST_DATABASE_URL)('template copies against Postgres', () => {
  beforeAll(async () => {
    const user = await prisma.user.create({ data: { email: `copy-${run}@example.com`, name: 'Copy' } });
    userId = user.id;
  });
  beforeEach(() => {
    env.ORG_MAX_TEMPLATES = 500;
    env.ORG_STAMP_IMAGE_MAX_BYTES = 1024 ** 3;
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('many concurrent saves of a maximal envelope by one organisation hold one connection at a time; another organisation\'s transactions still start', async () => {
    const orgA = await makeOrg('copy-a');
    const orgB = await makeOrg('copy-b');
    const { envelopeId } = await makeEnvelope(orgA);
    const CALLS = 16;

    let most = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        most = Math.max(most, templateCopiesInFlight().held);
        await new Promise((r) => setTimeout(r, 2));
      }
    })();

    const started = Date.now();
    const saves = Array.from({ length: CALLS }, (_, i) =>
      saveEnvelopeAsTemplate({ ctx: ctxOf(orgA), sourceEnvelopeId: envelopeId, title: `t${i}` }).then(
        () => 'saved',
        (e: unknown) => e,
      ));
    // Organisation B's work meanwhile: ordinary transactions, each allowed
    // the default 2 s to get a connection.
    const other: Array<number | unknown> = [];
    await new Promise((r) => setTimeout(r, 50));
    for (let i = 0; i < 5; i++) {
      const t0 = Date.now();
      try {
        await prisma.$transaction(async (tx) => tx.organisation.findUnique({ where: { id: orgB } }), { maxWait: 2_000 });
        other.push(Date.now() - t0);
      } catch (err) {
        other.push(err);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    const outcomes = await Promise.all(saves);
    sampling = false;
    await sampler;
    const elapsed = Date.now() - started;

    expect(other.every((o) => typeof o === 'number')).toBe(true);
    expect(most).toBeLessThanOrEqual(1);
    // One ran and the organisation's waiting copies after it, one after
    // another, each a full copy; past its waiting places the rest were
    // refused at once, before reading the source.
    const saved = outcomes.filter((o) => o === 'saved').length;
    expect(saved).toBeGreaterThanOrEqual(1);
    expect(saved).toBeLessThanOrEqual(1 + TEMPLATE_COPY_MAX_WAITING_PER_ORG);
    for (const o of outcomes) if (o !== 'saved') expect(o).toBeInstanceOf(TemplateCopyBusyError);
    expect(await templates(orgA)).toBe(saved);
    const tpl = await prisma.envelope.findFirst({ where: { orgId: orgA, type: 'TEMPLATE' }, select: { id: true } });
    expect(await prisma.field.count({ where: { envelopeId: tpl!.id } })).toBe(FIELDS);
    console.warn(`[copy] ${CALLS} concurrent saves of ${FIELDS} fields (${saved} saved) in ${elapsed} ms; org B's transactions waited ${other.join(', ')} ms`);
  }, 120_000);

  it('repeated saves of a maximal envelope stop at the organisation\'s stamp budget, with nothing written; another organisation is unaffected', async () => {
    const orgA = await makeOrg('stamps-a');
    const orgB = await makeOrg('stamps-b');
    const { envelopeId } = await makeEnvelope(orgA, { stamps: STAMPS });
    env.ORG_STAMP_IMAGE_MAX_BYTES = Math.floor(2.5 * STAMP_BYTES);

    const t0 = Date.now();
    await saveEnvelopeAsTemplate({ ctx: ctxOf(orgA), sourceEnvelopeId: envelopeId, title: 'one' });
    const oneCopyMs = Date.now() - t0;
    await saveEnvelopeAsTemplate({ ctx: ctxOf(orgA), sourceEnvelopeId: envelopeId, title: 'two' });
    expect(await usage(orgA)).toBe(2 * STAMP_BYTES);

    const err = await saveEnvelopeAsTemplate({ ctx: ctxOf(orgA), sourceEnvelopeId: envelopeId, title: 'three' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StampBudgetError);
    expect(await templates(orgA)).toBe(2);
    expect(await usage(orgA)).toBe(2 * STAMP_BYTES);

    // Using a template with stamps is refused the same way, before any envelope exists.
    const tpl = await prisma.envelope.findFirst({ where: { orgId: orgA, type: 'TEMPLATE' }, include: { recipients: true } });
    const roleMappings = Object.fromEntries(tpl!.recipients.map((r, i) => [r.id, { name: `P${i}`, email: `p${i}-${run}@example.com` }]));
    const before = await prisma.envelope.count({ where: { orgId: orgA, type: 'DOCUMENT' } });
    await expect(instantiateTemplate({ ctx: ctxOf(orgA), templateId: tpl!.id, roleMappings })).rejects.toBeInstanceOf(StampBudgetError);
    // A public form's visitor is charged to the template's organisation, and refused the same way.
    await expect(instantiateTemplate({ ctx: ctxOf(orgA), templateId: tpl!.id, roleMappings, anonymous: true })).rejects.toBeInstanceOf(StampBudgetError);
    expect(await prisma.envelope.count({ where: { orgId: orgA, type: 'DOCUMENT' } })).toBe(before);

    // A template without stamps is never refused by the budget.
    const plain = await makeEnvelope(orgA, { type: 'TEMPLATE', fields: 20 });
    const plainMappings = Object.fromEntries(plain.recipients.map((r, i) => [r.id, { name: `P${i}`, email: `p${i}-${run}@example.com` }]));
    await expect(instantiateTemplate({ ctx: ctxOf(orgA), templateId: plain.envelopeId, roleMappings: plainMappings })).resolves.toBeDefined();

    // Another organisation's copies with stamps go on.
    const b = await makeEnvelope(orgB, { stamps: STAMPS });
    await saveEnvelopeAsTemplate({ ctx: ctxOf(orgB), sourceEnvelopeId: b.envelopeId, title: 'b' });
    expect(await usage(orgB)).toBe(STAMP_BYTES);
    console.warn(`[copy] one save of ${FIELDS} fields with ${STAMP_BYTES} stamp bytes took ${oneCopyMs} ms`);
  }, 120_000);

  it('instantiating copies every field as the template stores it, stamps included, and charges them once', async () => {
    const orgA = await makeOrg('inst-a');
    const tpl = await makeEnvelope(orgA, { type: 'TEMPLATE', stamps: 3, fields: 40 });
    // A field stored with no meta, as addField stores one (a JSON null).
    const one = await prisma.field.findFirstOrThrow({ where: { envelopeId: tpl.envelopeId, type: 'TEXT' } });
    await prisma.field.update({ where: { id: one.id }, data: { meta: Prisma.JsonNull } });
    const roleMappings = Object.fromEntries(tpl.recipients.map((r, i) => [r.id, { name: `P${i}`, email: `p${i}-${run}@example.com` }]));
    const { envelopeId } = await instantiateTemplate({ ctx: ctxOf(orgA), templateId: tpl.envelopeId, roleMappings });

    const shape = (rows: Array<{ type: string; page: number; x: unknown; meta: unknown; required: boolean }>) =>
      rows.map((f) => JSON.stringify([f.type, f.page, String(f.x), f.required, f.meta])).sort();
    const source = await prisma.field.findMany({ where: { envelopeId: tpl.envelopeId } });
    const copy = await prisma.field.findMany({ where: { envelopeId } });
    expect(copy).toHaveLength(40);
    expect(shape(copy)).toEqual(shape(source));
    expect(await usage(orgA)).toBe(3 * STAMP_CHARS);
  }, 60_000);

  it('holds an organisation to ORG_MAX_TEMPLATES, deleted templates included', async () => {
    const orgA = await makeOrg('cap-a');
    const { envelopeId } = await makeEnvelope(orgA, { fields: 5 });
    env.ORG_MAX_TEMPLATES = 3;
    const first = await saveEnvelopeAsTemplate({ ctx: ctxOf(orgA), sourceEnvelopeId: envelopeId, title: 'a' });
    await saveEnvelopeAsTemplate({ ctx: ctxOf(orgA), sourceEnvelopeId: envelopeId, title: 'b' });
    await prisma.envelope.update({ where: { id: first.id }, data: { deletedAt: new Date() } });
    await saveEnvelopeAsTemplate({ ctx: ctxOf(orgA), sourceEnvelopeId: envelopeId, title: 'c' });
    await expect(saveEnvelopeAsTemplate({ ctx: ctxOf(orgA), sourceEnvelopeId: envelopeId, title: 'd' }))
      .rejects.toBeInstanceOf(TemplateLimitError);
    expect(await templates(orgA)).toBe(3);
  }, 60_000);

  it('admits concurrent charges only up to the budget', async () => {
    const orgA = await makeOrg('edge-a');
    env.ORG_STAMP_IMAGE_MAX_BYTES = 550;
    const outcomes = await Promise.all(Array.from({ length: 10 }, () =>
      chargeOrgStampBytes(orgA, 100).then(() => 'ok', (e: unknown) => (e instanceof StampBudgetError ? 'refused' : e))));
    expect(outcomes.filter((o) => o === 'ok')).toHaveLength(5);
    expect(outcomes.filter((o) => o === 'refused')).toHaveLength(5);
    expect(await usage(orgA)).toBe(500);
    // A first charge past the budget is refused too.
    const orgB = await makeOrg('edge-b');
    await expect(chargeOrgStampBytes(orgB, 551)).rejects.toBeInstanceOf(StampBudgetError);
    expect(await usage(orgB)).toBe(0);
  });

  it('the migration starts an organisation at the stamp bytes it already stores', async () => {
    const orgA = await makeOrg('backfill-a');
    await makeEnvelope(orgA, { stamps: 4, fields: 10 });
    await makeEnvelope(orgA, { type: 'TEMPLATE', stamps: 2, fields: 10 });
    const sql = readFileSync(join(__dirname, '../../../prisma/migrations/20261206000000_org_stamp_image_bytes/migration.sql'), 'utf8');
    const backfill = sql.slice(sql.indexOf('INSERT INTO'));
    await prisma.$executeRawUnsafe(backfill);
    expect(await usage(orgA)).toBe(6 * STAMP_CHARS);
    // Again: nothing changes for an organisation already listed.
    await chargeOrgStampBytes(orgA, 7);
    await prisma.$executeRawUnsafe(backfill);
    expect(await usage(orgA)).toBe(6 * STAMP_CHARS + 7);
  }, 60_000);
});
