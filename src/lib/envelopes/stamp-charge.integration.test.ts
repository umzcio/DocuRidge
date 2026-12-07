import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * SECURITY: a stamp is charged to its organisation's budget only with the
 * row that stores it (stamp-budget.ts), against Postgres:
 *
 *  - addField charges a stamp in the transaction that writes the field, and
 *    a field refused for the budget leaves neither row nor charge;
 *  - a clone refused after its draft exists (its document refused) leaves
 *    `org_stamp_usage` as it was, however often it is retried; a clone that
 *    goes through charges the source's stamps once;
 *  - the operator's recount (`storage-admin.cjs stamp-usage`) reports a
 *    record that drifted and, with --apply, sets it to what the rows hold.
 *
 * The builder's Save writes its stamps through the same addField; its
 * refusals before addField are covered in new/actions.test.ts.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/envelopes/stamp-charge.integration.test.ts
 *
 * Use a throwaway database: the run leaves its organisations, envelopes and
 * user behind.
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  // Before anything imports the Prisma client, which reads DATABASE_URL.
  if (url) process.env.DATABASE_URL = url;
  return url;
});

const state = vi.hoisted(() => ({
  env: { ORG_STAMP_IMAGE_MAX_BYTES: 1024 ** 3, PUBLIC_URL: 'https://docs.example.edu' } as Record<string, unknown>,
  session: null as null | { user: { id: string }; orgId: string; role: 'ADMIN' },
  upload: 'ok' as 'ok' | 'refused',
}));
vi.mock('@/lib/env', () => ({ getEnv: () => state.env }));
vi.mock('@/lib/logger', () => {
  const quiet = (): Record<string, unknown> => ({ info() {}, warn() {}, error() {}, debug() {}, child: quiet });
  return { childLogger: quiet, getLogger: quiet };
});
vi.mock('next/navigation', () => ({ redirect: (url: string) => { throw new Error(`REDIRECT:${url}`); } }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('@/lib/auth/session', () => ({ getSession: async () => state.session }));
// Audit events are not what is measured.
vi.mock('@/lib/audit/envelope', () => ({ recordEnvelopeEvent: async () => undefined, commitWithEnvelopeEvents: async () => undefined }));
// The stored original and its upload pipeline: a document row written
// directly, or refused as an upload is when a quota or check refuses it.
vi.mock('@/lib/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/storage')>()),
  readPdfFromStorage: async () => Buffer.from('%PDF-1.7'),
}));
vi.mock('@/lib/envelopes/service', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/envelopes/service')>();
  const { prisma } = await import('@/lib/prisma');
  const { UploadValidationError } = await import('@/lib/storage');
  return {
    ...real,
    addEnvelopeFile: async (args: { ctx: { orgId: string }; envelopeId: string; filename: string }) => {
      if (state.upload === 'refused') throw new UploadValidationError('storage_full', 'Your organisation has used its storage.');
      const file = await prisma.documentFile.create({
        data: { orgId: args.ctx.orgId, storagePath: `uploads/${randomUUID()}.pdf`, mimeType: 'application/pdf', sizeBytes: 1, sha256: 'b'.repeat(64) },
      });
      const item = await prisma.envelopeItem.create({
        data: { envelopeId: args.envelopeId, documentFileId: file.id, order: 0, title: args.filename, pageCount: 1 },
      });
      return { item };
    },
  };
});

import { prisma } from '@/lib/prisma';
import { addField } from '@/lib/envelopes/service';
import { cloneEnvelopeAction } from '@/app/dashboard/envelopes/[id]/actions';
import { StampBudgetError, recountOrgStampUsage } from './stamp-budget';
import { main as storageAdmin } from '@/lib/ops/storage-admin';

const run = randomUUID().slice(0, 8);
const STAMP = 'QUJD'.repeat(2_500); // 10,000 characters
let userId = '';

const usage = async (orgId: string): Promise<number> => {
  const rows = await prisma.$queryRaw<Array<{ bytes: bigint }>>`SELECT bytes FROM "org_stamp_usage" WHERE "orgId" = ${orgId}`;
  return rows.length === 0 ? 0 : Number(rows[0]!.bytes);
};

async function makeOrg(name: string) {
  const org = await prisma.organisation.create({ data: { name: `${name} ${run}`, slug: `${name}-${run}-${randomUUID().slice(0, 6)}` } });
  await prisma.orgMember.create({ data: { orgId: org.id, userId, role: 'ADMIN' } });
  return org;
}

/** A DRAFT envelope with one document, one recipient and `stamps` STAMP fields, written directly. */
async function makeDraft(orgId: string, stamps: number) {
  const file = await prisma.documentFile.create({
    data: { orgId, storagePath: `uploads/${randomUUID()}.pdf`, mimeType: 'application/pdf', sizeBytes: 1, sha256: 'a'.repeat(64) },
  });
  const envelope = await prisma.envelope.create({
    data: { orgId, createdById: userId, type: 'DOCUMENT', title: `stamps ${run}`, meta: { create: {} } },
  });
  const item = await prisma.envelopeItem.create({
    data: { envelopeId: envelope.id, documentFileId: file.id, order: 0, title: 'a.pdf', pageCount: 1 },
  });
  const recipient = await prisma.recipient.create({
    data: { envelopeId: envelope.id, email: `r-${run}@example.com`, name: 'Ada', signingOrder: 1 },
  });
  for (let i = 0; i < stamps; i++) {
    await prisma.field.create({
      data: {
        envelopeId: envelope.id, envelopeItemId: item.id, recipientId: recipient.id, type: 'STAMP', page: 1,
        x: 0.1, y: 0.05 * i, w: 0.1, h: 0.04, required: false,
        meta: { stampImageBase64: STAMP, stampMimeType: 'image/png' },
      },
    });
  }
  return { envelopeId: envelope.id, itemId: item.id, recipientId: recipient.id };
}

const clone = (envelopeId: string) => {
  const data = new FormData();
  data.set('envelopeId', envelopeId);
  return cloneEnvelopeAction({}, data).catch((e: unknown) => e);
};

describe.skipIf(!TEST_DATABASE_URL)('stamp charges against Postgres', () => {
  beforeAll(async () => {
    userId = (await prisma.user.create({ data: { email: `stamps-${run}@example.com`, name: 'Stamps' } })).id;
  });
  beforeEach(() => {
    state.env.ORG_STAMP_IMAGE_MAX_BYTES = 1024 ** 3;
    state.upload = 'ok';
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('addField charges a stamp with its row, and a field refused for the budget leaves neither', async () => {
    const org = await makeOrg('addfield');
    const { envelopeId, itemId, recipientId } = await makeDraft(org.id, 0);
    const ctx = { userId, orgId: org.id, role: 'ADMIN' as const };
    const stampField = (y: number) => ({
      ctx, envelopeItemId: itemId, recipientId, type: 'STAMP' as const, page: 1, x: 0.1, y, w: 0.1, h: 0.04,
      meta: { stampImageBase64: STAMP, stampMimeType: 'image/png' },
    });
    await addField(stampField(0.1));
    expect(await usage(org.id)).toBe(STAMP.length);
    // A field without a stamp is not charged.
    await addField({ ...stampField(0.2), type: 'TEXT', meta: { dataLabel: 'x' } });
    expect(await usage(org.id)).toBe(STAMP.length);

    state.env.ORG_STAMP_IMAGE_MAX_BYTES = STAMP.length + 1;
    await expect(addField(stampField(0.3))).rejects.toBeInstanceOf(StampBudgetError);
    expect(await usage(org.id)).toBe(STAMP.length);
    expect(await prisma.field.count({ where: { envelopeId, type: 'STAMP' } })).toBe(1);
  });

  it('a clone refused after its draft exists charges nothing, however often retried; one that goes through charges once', async () => {
    const org = await makeOrg('clone');
    const { envelopeId } = await makeDraft(org.id, 3);
    state.session = { user: { id: userId }, orgId: org.id, role: 'ADMIN' };

    state.upload = 'refused';
    for (let i = 0; i < 3; i++) {
      const refused = await clone(envelopeId);
      expect(refused).toEqual({ error: expect.stringMatching(/could not be copied: Your organisation has used its storage/) });
    }
    expect(await usage(org.id)).toBe(0);

    state.upload = 'ok';
    const done = await clone(envelopeId);
    expect(String((done as Error).message)).toMatch(/^REDIRECT:\/dashboard\/envelopes\//);
    expect(await usage(org.id)).toBe(3 * STAMP.length);

    // Over the budget: refused before a draft exists, nothing charged.
    state.env.ORG_STAMP_IMAGE_MAX_BYTES = 4 * STAMP.length;
    const drafts = await prisma.envelope.count({ where: { orgId: org.id } });
    expect(await clone(envelopeId)).toEqual({ error: expect.stringMatching(/^This envelope cannot be copied\. Your organisation has used its storage for stamp images/) });
    expect(await prisma.envelope.count({ where: { orgId: org.id } })).toBe(drafts);
    expect(await usage(org.id)).toBe(3 * STAMP.length);
  });

  it('the recount reports a record that drifted, and with --apply sets it to what the rows hold', async () => {
    const org = await makeOrg('recount');
    await makeDraft(org.id, 2);
    await prisma.$executeRaw`INSERT INTO "org_stamp_usage" ("orgId", "bytes") VALUES (${org.id}, 999) ON CONFLICT ("orgId") DO UPDATE SET "bytes" = 999`;

    const lines: string[] = [];
    expect(await storageAdmin(['stamp-usage', '--org', org.slug], { out: (l) => lines.push(l), err: (l) => lines.push(l) })).toBe(0);
    expect(lines.join('\n')).toMatch(/differs/);
    expect(await usage(org.id)).toBe(999);

    expect(await storageAdmin(['stamp-usage', '--org', org.slug, '--apply'], { out: () => undefined })).toBe(0);
    expect(await usage(org.id)).toBe(2 * STAMP.length);
    const [count] = await recountOrgStampUsage({ orgId: org.id, apply: false });
    expect(count).toMatchObject({ orgId: org.id, recorded: 2 * STAMP.length, stored: 2 * STAMP.length });

    // An organisation that stores stamps and has no record yet is listed and set.
    const fresh = await makeOrg('recount-fresh');
    await makeDraft(fresh.id, 1);
    await recountOrgStampUsage({ orgId: fresh.id, apply: true });
    expect(await usage(fresh.id)).toBe(STAMP.length);
    expect(await storageAdmin(['stamp-usage', '--org', 'no-such-org'], { out: () => undefined, err: () => undefined })).toBe(2);
  });
});
