import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Folder limits against Postgres: the per-org cap holds under requests made
 * at once (the count and the insert share a per-org lock), and every list of
 * folders reads a fixed number of rows for an org that holds far more.
 *
 * Skipped unless TEST_DATABASE_URL names a database with the schema applied:
 *
 *   DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... npx vitest run src/lib/folders/service.integration.test.ts
 *
 * Use a throwaway database: the run leaves its organisations behind.
 */
const TEST_DATABASE_URL = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  if (url) process.env.DATABASE_URL = url;
  return url;
});

import { prisma } from '../prisma';
import { FOLDER_LIST_MAX } from './limits';
import { createFolderWithinLimit, folderPage, pickerFolders, sidebarFolders } from './service';

const run = randomUUID().slice(0, 8);
const MANY = 600;

async function org(label: string): Promise<{ orgId: string; userId: string }> {
  const o = await prisma.organisation.create({ data: { name: `folders ${label} ${run}`, slug: `folders-${label}-${run}` } });
  const u = await prisma.user.create({ data: { email: `folders-${label}-${run}@example.com`, name: 'Folders' } });
  return { orgId: o.id, userId: u.id };
}

// Watches the folder reads (it calls through); never restored, as the client's delegate cannot be put back.
const realFindMany = prisma.folder.findMany.bind(prisma.folder) as (args: unknown) => Promise<unknown[]>;
const findMany = vi.spyOn(prisma.folder, 'findMany').mockImplementation(((args: unknown) => realFindMany(args)) as never);

/** Rows every folder `findMany` returned while `fn` ran. */
async function rowsRead(fn: () => Promise<unknown>): Promise<number> {
  findMany.mockClear();
  await fn();
  let rows = 0;
  for (const r of findMany.mock.results) rows += ((await r.value) as unknown[]).length;
  return rows;
}

describe.skipIf(!TEST_DATABASE_URL)('folders against Postgres', () => {
  const big = { orgId: '', userId: '' };

  beforeAll(async () => {
    Object.assign(big, await org('big'));
    // Made directly, as an org over a limit the operator lowered would have them.
    await prisma.folder.createMany({
      data: Array.from({ length: MANY }, (_, i) => ({
        orgId: big.orgId, name: `Folder ${String(i).padStart(4, '0')}`, type: 'DOCUMENT' as const, createdById: big.userId,
      })),
    });
  }, 60_000);

  afterAll(async () => {
    delete process.env.FOLDER_MAX_PER_ORG;
    await prisma.$disconnect();
  });

  it('holds the cap when many creations arrive at once', async () => {
    process.env.FOLDER_MAX_PER_ORG = '5';
    const small = await org('cap');
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => createFolderWithinLimit({ orgId: small.orgId, parentId: null, name: `F${i}`, createdById: small.userId })),
    );
    expect(results.filter((r) => r !== null)).toHaveLength(5);
    expect(await prisma.folder.count({ where: { orgId: small.orgId, deletedAt: null } })).toBe(5);

    // A deleted folder frees its place.
    const one = await prisma.folder.findFirstOrThrow({ where: { orgId: small.orgId } });
    await prisma.folder.update({ where: { id: one.id }, data: { deletedAt: new Date() } });
    expect(await createFolderWithinLimit({ orgId: small.orgId, parentId: null, name: 'again', createdById: small.userId })).not.toBeNull();
    expect(await createFolderWithinLimit({ orgId: small.orgId, parentId: null, name: 'over', createdById: small.userId })).toBeNull();
    delete process.env.FOLDER_MAX_PER_ORG;
  });

  it('the sidebar reads one row past the bound and shows the bound, for an org holding far more', async () => {
    let got: Awaited<ReturnType<typeof sidebarFolders>> | null = null;
    const rows = await rowsRead(async () => { got = await sidebarFolders(big.orgId); });
    expect(rows).toBe(FOLDER_LIST_MAX + 1);
    expect(got!.folders).toHaveLength(FOLDER_LIST_MAX);
    expect(got!.folders[0]!.name).toBe('Folder 0000');
    expect(got!.more).toBe(true);
  });

  it('the picker reads a bound too, names the envelope\'s own folder beyond it, and finds the rest by search', async () => {
    const last = await prisma.folder.findFirstOrThrow({ where: { orgId: big.orgId, name: `Folder 0${MANY - 1}` } });
    let got: Awaited<ReturnType<typeof pickerFolders>> | null = null;
    const rows = await rowsRead(async () => { got = await pickerFolders(big.orgId, { currentFolderId: last.id }); });
    expect(rows).toBeLessThanOrEqual(FOLDER_LIST_MAX + 2);
    expect(got!.folders).toHaveLength(FOLDER_LIST_MAX + 1);
    expect(got!.folders.at(-1)).toEqual({ id: last.id, name: last.name });
    expect(got!.more).toBe(true);

    const found = await pickerFolders(big.orgId, { search: 'folder 0599' });
    expect(found).toEqual({ folders: [{ id: last.id, name: last.name }], more: false });
  });

  it('the folders page shows FOLDER_LIST_MAX a page, every folder reachable', async () => {
    const first = await folderPage(big.orgId, {});
    expect(first).toMatchObject({ total: MANY, page: 1, pageCount: Math.ceil(MANY / FOLDER_LIST_MAX) });
    expect(first.folders).toHaveLength(FOLDER_LIST_MAX);
    const lastPage = await folderPage(big.orgId, { page: 999 });
    expect(lastPage.page).toBe(Math.ceil(MANY / FOLDER_LIST_MAX));
    expect(lastPage.folders.at(-1)!.name).toBe(`Folder 0${MANY - 1}`);
    const searched = await folderPage(big.orgId, { search: 'folder 012' });
    expect(searched.folders.map((f) => f.name)).toEqual(Array.from({ length: 10 }, (_, i) => `Folder 012${i}`));
  });
});
