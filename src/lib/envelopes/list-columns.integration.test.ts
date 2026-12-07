import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The envelope lists against Postgres, for an organisation whose envelopes
 * carry large `templateSnapshot`s (instances made before the snapshot was
 * bounded): what each list and the pipeline export fetch must not grow with
 * the snapshot. Measured on what Prisma hands back to the app, which is
 * what the process holds.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/envelopes/list-columns.integration.test.ts
 *
 * Use a throwaway database: the run leaves its organisations behind.
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  if (url) process.env.DATABASE_URL = url;
  return url;
});

import { prisma } from '../prisma';
import { ENVELOPE_CARD_SELECT, ENVELOPE_LIST_SELECT } from './list-columns';
import { ENVELOPE_SUMMARY_SELECT } from '../api/serializers';
import { pipelineExportBatches, pipelineQuery } from '../../app/dashboard/pipeline/query';

const run = randomUUID().slice(0, 8);
const ROWS = 12;
/** One MiB of snapshot per envelope: a quarter of what a template at the caps made. */
const BIG = 1024 * 1024;

const orgs = { big: '', small: '' };

async function seed(label: string, snapshotBytes: number): Promise<string> {
  const org = await prisma.organisation.create({ data: { name: `lists ${label} ${run}`, slug: `lists-${label}-${run}` } });
  const user = await prisma.user.create({ data: { email: `lists-${label}-${run}@example.com`, name: 'Lists' } });
  for (let i = 0; i < ROWS; i++) {
    await prisma.envelope.create({
      data: {
        orgId: org.id,
        createdById: user.id,
        type: 'DOCUMENT',
        status: 'SENT',
        title: `Envelope ${String(i).padStart(2, '0')}`,
        sentAt: new Date(Date.UTC(2026, 10, 1 + i)),
        templateSnapshot: { version: 1, fields: [{ defaultValue: 'x'.repeat(snapshotBytes) }] },
        recipients: {
          create: [
            { email: `a-${i}@example.com`, name: 'Ada', signingOrder: 1 },
            { email: `b-${i}@example.com`, name: 'Bea', signingOrder: 2 },
          ],
        },
      },
    });
  }
  return org.id;
}

// Watches every read (it calls through); never restored, as the client's delegate cannot be put back.
const realFindMany = prisma.envelope.findMany.bind(prisma.envelope) as (args: unknown) => Promise<unknown>;
const findMany = vi.spyOn(prisma.envelope, 'findMany').mockImplementation(((args: unknown) => realFindMany(args)) as never);

/** Bytes of every value `findMany` resolved with while `fn` ran. */
async function fetched(fn: () => Promise<unknown>): Promise<number> {
  findMany.mockClear();
  await fn();
  let bytes = 0;
  for (const result of findMany.mock.results) bytes += JSON.stringify(await result.value).length;
  return bytes;
}

const readers: Record<string, (orgId: string) => Promise<unknown>> = {
  'pipeline table': (orgId) => pipelineQuery(orgId, {}),
  'pipeline export': async (orgId) => {
    for await (const _rows of pipelineExportBatches(orgId, {})) { /* drain */ }
  },
  'envelope list': (orgId) => prisma.envelope.findMany({ where: { orgId }, take: 100, select: ENVELOPE_LIST_SELECT }),
  'dashboard cards': (orgId) => prisma.envelope.findMany({ where: { orgId }, take: 6, select: ENVELOPE_CARD_SELECT }),
  'REST API list': (orgId) => prisma.envelope.findMany({ where: { orgId }, take: 201, select: ENVELOPE_SUMMARY_SELECT }),
};

describe.skipIf(!TEST_DATABASE_URL)('envelope lists against envelopes with large template snapshots', () => {
  beforeAll(async () => {
    orgs.big = await seed('big', BIG);
    orgs.small = await seed('small', 1);
  }, 60_000);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('the old whole-row read fetches every snapshot (the cost the lists no longer pay)', async () => {
    const bytes = await fetched(() =>
      prisma.envelope.findMany({ where: { orgId: orgs.big }, take: 100, include: { recipients: true } }),
    );
    expect(bytes).toBeGreaterThan(ROWS * BIG);
  });

  for (const [name, read] of Object.entries(readers)) {
    it(`${name}: fetches the same few kilobytes whatever the snapshots hold`, async () => {
      const big = await fetched(() => read(orgs.big));
      const small = await fetched(() => read(orgs.small));
      expect(big).toBeGreaterThan(0);
      // Ids and timestamps are the same length in both organisations; allow a little for the rest.
      expect(Math.abs(big - small)).toBeLessThan(256);
      expect(big).toBeLessThan(ROWS * 1024);
    });
  }

  it('the export streams every row once, in sentAt order', async () => {
    const titles: string[] = [];
    for await (const rows of pipelineExportBatches(orgs.big, {})) titles.push(...rows.map((r) => r.title));
    expect(titles).toEqual(Array.from({ length: ROWS }, (_, i) => `Envelope ${String(i).padStart(2, '0')}`));
  });
});
