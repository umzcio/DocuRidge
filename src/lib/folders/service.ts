import type { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { FOLDER_LIST_MAX, FOLDER_SEARCH_MAX_LENGTH, folderMaxPerOrg } from './limits';

/**
 * Advisory-lock class of an org's folders (the two-key form, whose key
 * space is separate from the single-key audit-chain locks and from the
 * webhook subscriptions' class).
 */
const FOLDER_LOCK_CLASS = 0x46_4f_4c_44; // "FOLD"

async function lockOrgFolders(tx: Prisma.TransactionClient, orgId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${FOLDER_LOCK_CLASS}::int4, hashtext(${orgId}))`;
}

export interface NewFolder {
  orgId: string;
  parentId: string | null;
  name: string;
  createdById: string;
}

/**
 * Create a DOCUMENT folder unless the org already holds `FOLDER_MAX_PER_ORG`
 * live folders. The count and the insert run under a per-org lock in one
 * transaction, so requests made at once cannot each see room for one more.
 * Returns null when refused.
 */
export async function createFolderWithinLimit(data: NewFolder): Promise<{ id: string; name: string } | null> {
  const limit = folderMaxPerOrg();
  return prisma.$transaction(async (tx) => {
    await lockOrgFolders(tx, data.orgId);
    const held = await tx.folder.count({ where: { orgId: data.orgId, deletedAt: null } });
    if (held >= limit) return null;
    return tx.folder.create({
      data: { orgId: data.orgId, parentId: data.parentId, name: data.name, type: 'DOCUMENT', createdById: data.createdById },
      select: { id: true, name: true },
    });
  });
}

/** The search text a folder list filters by: trimmed and cut to a folder name's length. */
export function folderSearchText(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().slice(0, FOLDER_SEARCH_MAX_LENGTH) : '';
}

function folderWhere(orgId: string, search: string, topLevelOnly = false): Prisma.FolderWhereInput {
  return {
    orgId,
    deletedAt: null,
    type: 'DOCUMENT',
    ...(topLevelOnly ? { parentId: null } : {}),
    ...(search ? { name: { contains: search, mode: 'insensitive' } } : {}),
  };
}

/**
 * The sidebar's folders: the org's first FOLDER_LIST_MAX top-level ones by
 * name, each with its envelope count, and whether there are more (the
 * sidebar then links to the folders page). Reads one row past the bound to
 * know, never more.
 */
export async function sidebarFolders(orgId: string): Promise<{ folders: Array<{ id: string; name: string; count: number }>; more: boolean }> {
  const rows = await prisma.folder.findMany({
    where: folderWhere(orgId, '', true),
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    take: FOLDER_LIST_MAX + 1,
    select: { id: true, name: true, _count: { select: { envelopes: { where: { deletedAt: null } } } } },
  });
  return {
    folders: rows.slice(0, FOLDER_LIST_MAX).map((f) => ({ id: f.id, name: f.name, count: f._count.envelopes })),
    more: rows.length > FOLDER_LIST_MAX,
  };
}

/**
 * The folder picker's choices: the first FOLDER_LIST_MAX of the org's
 * folders by name that match `search` (all when it is empty), with the
 * envelope's current folder added when it is not among them, so the picker
 * can always name it. `more` says there are folders the list leaves out,
 * which the picker then offers to search for.
 */
export async function pickerFolders(
  orgId: string,
  opts: { search?: string; currentFolderId?: string | null } = {},
): Promise<{ folders: Array<{ id: string; name: string }>; more: boolean }> {
  const search = folderSearchText(opts.search);
  const rows = await prisma.folder.findMany({
    where: folderWhere(orgId, search),
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    take: FOLDER_LIST_MAX + 1,
    select: { id: true, name: true },
  });
  const folders = rows.slice(0, FOLDER_LIST_MAX);
  const current = opts.currentFolderId;
  if (current && !search && !folders.some((f) => f.id === current)) {
    const row = await prisma.folder.findFirst({
      where: { id: current, orgId, deletedAt: null },
      select: { id: true, name: true },
    });
    if (row) folders.push(row);
  }
  return { folders, more: rows.length > FOLDER_LIST_MAX };
}

/**
 * One page of the folders page: FOLDER_LIST_MAX of the org's folders by
 * name that match `search`, with their envelope counts, and the number
 * matching in all for the page links.
 */
export async function folderPage(
  orgId: string,
  opts: { search?: string; page?: number } = {},
): Promise<{ folders: Array<{ id: string; name: string; count: number }>; total: number; page: number; pageCount: number }> {
  const search = folderSearchText(opts.search);
  const where = folderWhere(orgId, search);
  const total = await prisma.folder.count({ where });
  const pageCount = Math.max(1, Math.ceil(total / FOLDER_LIST_MAX));
  const page = Math.min(Math.max(1, Math.floor(opts.page ?? 1) || 1), pageCount);
  const rows = await prisma.folder.findMany({
    where,
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    skip: (page - 1) * FOLDER_LIST_MAX,
    take: FOLDER_LIST_MAX,
    select: { id: true, name: true, _count: { select: { envelopes: { where: { deletedAt: null } } } } },
  });
  return { folders: rows.map((f) => ({ id: f.id, name: f.name, count: f._count.envelopes })), total, page, pageCount };
}
