import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * A document's name against Postgres: the column's CHECK (migration
 * 20261206000000_envelope_item_title_length) holds every writer to
 * MAX_DOCUMENT_TITLE_LENGTH, counted as `documentTitleTooLong` counts, and
 * the migration cuts a name stored before it to that length.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/envelopes/document-title.integration.test.ts
 *
 * Use a throwaway database: the run deletes its envelope but leaves its
 * organisation, user and file row behind, and drops and adds the CHECK.
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  // Before anything imports the Prisma client, which reads DATABASE_URL.
  if (url) process.env.DATABASE_URL = url;
  return url;
});

import { prisma } from '../prisma';
import { MAX_DOCUMENT_TITLE_LENGTH, documentTitleTooLong } from './document-title';

const MIGRATION = 'prisma/migrations/20261206000000_envelope_item_title_length/migration.sql';
const run = randomUUID().slice(0, 8);
let envelopeId = '';
let documentFileId = '';
let order = 0;

const item = (title: string) =>
  prisma.envelopeItem.create({ data: { envelopeId, documentFileId, order: ++order, title, pageCount: 1 } });

async function applyMigration() {
  const sql = readFileSync(join(process.cwd(), MIGRATION), 'utf8');
  for (const statement of sql.replace(/^--.*$/gm, '').split(';').map((x) => x.trim()).filter(Boolean)) {
    await prisma.$executeRawUnsafe(statement);
  }
}

describe.skipIf(!TEST_DATABASE_URL)('document names against Postgres', () => {
  beforeAll(async () => {
    const org = await prisma.organisation.create({ data: { name: `document-title ${run}`, slug: `document-title-${run}` } });
    const user = await prisma.user.create({ data: { email: `document-title-${run}@example.com`, name: 'Document Title' } });
    const file = await prisma.documentFile.create({
      data: { orgId: org.id, storagePath: `uploads/${run}.pdf`, mimeType: 'application/pdf', sizeBytes: 1, sha256: 'a'.repeat(64) },
    });
    documentFileId = file.id;
    const envelope = await prisma.envelope.create({
      data: { orgId: org.id, createdById: user.id, type: 'DOCUMENT', status: 'DRAFT', title: 'Document title' },
    });
    envelopeId = envelope.id;
  });

  afterAll(async () => {
    // Whatever a test did, the CHECK is in place again.
    await applyMigration();
    if (envelopeId) await prisma.envelope.delete({ where: { id: envelopeId } });
    await prisma.$disconnect();
  });

  it('refuses a longer name from any writer, counted as the application counts', async () => {
    for (const title of ['a'.repeat(256), '😀'.repeat(256), 'a'.repeat(5_000_000)]) {
      expect(documentTitleTooLong(title)).toBe(true);
      await expect(item(title)).rejects.toThrow(/envelope_item_title_length/);
    }
    for (const title of ['a'.repeat(255), '😀'.repeat(255), `${'é'.repeat(251)}.pdf`]) {
      expect(documentTitleTooLong(title)).toBe(false);
      await expect(item(title)).resolves.toMatchObject({ title });
    }
  });

  it('cuts a name stored before the migration to its first 255 characters, and leaves the rest as they are', async () => {
    await prisma.$executeRawUnsafe('ALTER TABLE "envelope_item" DROP CONSTRAINT IF EXISTS "envelope_item_title_length"');
    const long = await item(`${'😀'.repeat(200)}${'b'.repeat(1_000_000)}`);
    const short = await item('contract.pdf');
    // Run as deploy runs it, and again: the second run changes nothing.
    await applyMigration();
    await applyMigration();
    const cut = await prisma.envelopeItem.findUniqueOrThrow({ where: { id: long.id } });
    expect(cut.title).toBe(`${'😀'.repeat(200)}${'b'.repeat(MAX_DOCUMENT_TITLE_LENGTH - 200)}`);
    expect(documentTitleTooLong(cut.title)).toBe(false);
    expect((await prisma.envelopeItem.findUniqueOrThrow({ where: { id: short.id } })).title).toBe('contract.pdf');
    await expect(item('c'.repeat(256))).rejects.toThrow(/envelope_item_title_length/);
  });
});
