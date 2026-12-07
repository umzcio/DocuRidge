import { readdir, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { getEnv } from './env';
import { childLogger } from './logger';
import { prisma } from './prisma';
import { isStoredPathPinned } from './storage-pins';
import {
  bytesUnder,
  freeReserveBytes,
  noteRemoved,
  orgQuotaBytes,
  orgStorageDirs,
  pendingSealBytesByOrg,
  volumeFreeBytes,
} from './storage-quota';

/**
 * Giving back the space held by files nothing will use again (DEPLOYMENT.md
 * §12). Deleting a draft or a template marks its row and nothing else, and
 * uploads are content-addressed and shared, so files used to stay for good.
 *
 * A stored document (a DocumentFile row: its upload and its canonical copy)
 * is DEAD when no sealed document is made from it and every envelope that
 * holds it is deleted (a draft or template deleted by its sender), or, under
 * the operator's retention rule (`closedOlderThanDays`), was voided, declined
 * or expired that long ago and so can never complete. A row held by nothing
 * at all is dead once it is a day old (an upload whose save failed). A dead
 * row is marked deleted and its files are removed, except a file some row
 * that is not dead names too (the same bytes uploaded again: the path is
 * content-addressed), or one a request of this process is about to name
 * (storage-pins.ts). Nothing an envelope that was sent and is not closed
 * holds is ever removed, nor any sealed file, nor any audit event.
 *
 *   - Deleting drafts and templates reclaims their documents at once
 *     (`reclaimDeletedEnvelopes`, from the dashboard's delete action).
 *   - The operator's sweep (`sweepStorage`, scripts/storage-admin.ts) does
 *     the same for every organisation, applies the retention rule when it is
 *     given one, and removes files that no row names (a save that failed
 *     after writing, a seal whose row never committed, a staged file left by
 *     a crash), once they are a day old (a staged file: an hour).
 *   - `storageUsage` shows what each organisation holds and has awaiting its
 *     seal; `purgeOrgStorage` removes an organisation's stored files outright
 *     (an abusive one: its envelopes cannot be sealed or read afterwards).
 */

const log = childLogger({ module: 'storage-reclaim' });

/** A row nothing holds is taken for a failed save once it is this old. */
export const UNHELD_ROW_MIN_AGE_MS = 24 * 60 * 60 * 1000;
/** A file no row names is taken for left over once it is this old: longer than any request that writes one and then names it. */
export const UNNAMED_FILE_MIN_AGE_MS = 24 * 60 * 60 * 1000;
/** A staged file (`.partial`) is taken for left by a crash once it is this old. */
export const STAGED_FILE_MIN_AGE_MS = 60 * 60 * 1000;
/** The sweep leaves a dead row's file alone if it was used this recently (an upload of the same bytes may be about to name it). */
export const RECENT_FILE_MS = 60 * 60 * 1000;

const CLOSED = new Set(['VOIDED', 'DECLINED', 'EXPIRED']);

interface HoldingEnvelope {
  deletedAt: Date | null;
  status: string;
  voidedAt: Date | null;
  declinedAt: Date | null;
  expiresAt: Date | null;
  updatedAt: Date;
}

export interface ReclaimOptions {
  /** Remove and mark; without it, only report what would be. */
  apply: boolean;
  /** The retention rule: also reclaim what only envelopes closed (voided, declined, expired) this many days ago hold. */
  closedOlderThanDays?: number;
  now?: Date;
  /** Leave files used this recently (ms). The sweep, in a process of its own, sets it; this process has its pins. */
  recentFileMs?: number;
}

export interface ReclaimReport {
  /** Rows found dead (marked deleted, with `apply`). */
  rows: number;
  /** Files removed (or that would be). */
  files: number;
  bytes: number;
  /** Files of dead rows kept: another row names them, they are pinned, or recently used. */
  kept: number;
}

const emptyReport = (): ReclaimReport => ({ rows: 0, files: 0, bytes: 0, kept: 0 });

/** The time a closed envelope closed, as well as the rows say. */
function closedAt(e: HoldingEnvelope): Date {
  return e.voidedAt ?? e.declinedAt ?? (e.status === 'EXPIRED' ? e.expiresAt : null) ?? e.updatedAt;
}

/** Whether `e` holds what it holds for nothing: deleted, or closed before the retention cut-off. */
function holdsNothing(e: HoldingEnvelope, closedBefore: Date | null): boolean {
  if (e.deletedAt !== null) return true;
  return closedBefore !== null && CLOSED.has(e.status) && closedAt(e) < closedBefore;
}

/** Where a path a row records (`<orgId>/...`) is on disk under `root`, or null when it is outside it. */
function under(root: string, relativePath: string): string | null {
  const base = resolve(root);
  const full = resolve(base, relativePath);
  return full.startsWith(base + '/') ? full : null;
}

/** Remove `full` if it is a file (older than `minAgeMs`, when given); its size, or null when it was left. */
async function removeFile(full: string, opts: { apply: boolean; now: number; minAgeMs?: number }): Promise<number | null> {
  let info;
  try {
    info = await stat(full);
  } catch {
    return null;
  }
  if (!info.isFile()) return null;
  if (opts.minAgeMs !== undefined && opts.now - info.mtimeMs < opts.minAgeMs) return null;
  if (opts.apply) await rm(full, { force: true });
  return info.size;
}

/**
 * Reclaim the rows `candidateIds` of organisation `orgId` that are dead (see
 * the top of this file), and those of their files no other row names.
 */
async function reclaimDocumentFiles(orgId: string, candidateIds: readonly string[], opts: ReclaimOptions): Promise<ReclaimReport> {
  const report = emptyReport();
  if (candidateIds.length === 0) return report;
  const now = opts.now ?? new Date();
  const closedBefore =
    opts.closedOlderThanDays !== undefined ? new Date(now.getTime() - opts.closedOlderThanDays * 24 * 60 * 60 * 1000) : null;
  const rows = await prisma.documentFile.findMany({
    where: { orgId, id: { in: [...candidateIds] }, deletedAt: null },
    select: {
      id: true,
      storagePath: true,
      canonicalStoragePath: true,
      createdAt: true,
      sealedDocuments: { select: { id: true }, take: 1 },
      envelopeItems: {
        select: {
          envelope: { select: { deletedAt: true, status: true, voidedAt: true, declinedAt: true, expiresAt: true, updatedAt: true } },
        },
      },
    },
  });
  const dead = rows.filter((row) => {
    if (row.sealedDocuments.length > 0) return false;
    if (row.envelopeItems.length === 0) return now.getTime() - row.createdAt.getTime() >= UNHELD_ROW_MIN_AGE_MS;
    return row.envelopeItems.every((item) => holdsNothing(item.envelope, closedBefore));
  });
  if (dead.length === 0) return report;
  report.rows = dead.length;
  const deadIds = dead.map((row) => row.id);
  const paths = [...new Set(dead.flatMap((row) => [row.storagePath, row.canonicalStoragePath]).filter((p): p is string => !!p))];
  // A path another row names stays: that row is not dead (the same bytes uploaded again).
  const others = await prisma.documentFile.findMany({
    where: {
      orgId,
      deletedAt: null,
      id: { notIn: deadIds },
      OR: [{ storagePath: { in: paths } }, { canonicalStoragePath: { in: paths } }],
    },
    select: { storagePath: true, canonicalStoragePath: true },
  });
  const named = new Set(others.flatMap((row) => [row.storagePath, row.canonicalStoragePath]));
  // The newest dead row naming each path: only a pin from after it is another request's.
  const newest = new Map<string, number>();
  for (const row of dead) {
    for (const path of [row.storagePath, row.canonicalStoragePath]) {
      if (path) newest.set(path, Math.max(newest.get(path) ?? 0, row.createdAt.getTime()));
    }
  }
  if (opts.apply) {
    await prisma.documentFile.updateMany({ where: { id: { in: deadIds }, deletedAt: null }, data: { deletedAt: now } });
  }
  const root = getEnv().UPLOADS_DIR;
  for (const path of paths) {
    const full = under(root, path);
    if (!full || !path.startsWith(`${orgId}/`) || named.has(path) || isStoredPathPinned(orgId, path, newest.get(path))) {
      report.kept++;
      continue;
    }
    const removed = await removeFile(full, { apply: opts.apply, now: now.getTime(), minAgeMs: opts.recentFileMs });
    if (removed === null) {
      report.kept++;
      continue;
    }
    report.files++;
    report.bytes += removed;
    if (opts.apply) noteRemoved(orgId, removed);
  }
  return report;
}

/**
 * After drafts or templates of `orgId` were deleted: reclaim what only
 * deleted envelopes held. Best effort; the operator's sweep finds whatever
 * this leaves.
 */
export async function reclaimDeletedEnvelopes(orgId: string, envelopeIds: readonly string[]): Promise<ReclaimReport> {
  if (envelopeIds.length === 0) return emptyReport();
  const items = await prisma.envelopeItem.findMany({
    where: { envelopeId: { in: [...envelopeIds] }, envelope: { orgId, deletedAt: { not: null } } },
    select: { documentFileId: true },
  });
  const report = await reclaimDocumentFiles(orgId, [...new Set(items.map((i) => i.documentFileId))], { apply: true });
  if (report.files > 0 || report.rows > 0) log.info({ orgId, ...report }, 'reclaimed the documents of deleted envelopes');
  return report;
}

export interface SweepReport extends ReclaimReport {
  /** Files no row names, removed (or that would be). */
  unnamedFiles: number;
  unnamedBytes: number;
  /** Recipient attachments of envelopes past the retention rule, removed (or that would be). */
  attachmentFiles: number;
  attachmentBytes: number;
}

/** The regular files directly in `dir` and in its subdirectories, as paths relative to `base`. */
async function filesUnder(dir: string, base: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(full, base)));
    else if (entry.isFile()) out.push(full.slice(resolve(base).length + 1));
  }
  return out;
}

/**
 * The operator's sweep of one organisation, or of every one: dead rows and
 * their files (as `reclaimDeletedEnvelopes`, leaving files used in the last
 * hour), the retention rule when given, and files no row names.
 */
export async function sweepStorage(opts: ReclaimOptions & { orgId?: string }): Promise<Map<string, SweepReport>> {
  const now = opts.now ?? new Date();
  const orgs = await prisma.organisation.findMany({
    where: opts.orgId ? { id: opts.orgId } : {},
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  const out = new Map<string, SweepReport>();
  for (const { id: orgId } of orgs) {
    const rows = await prisma.documentFile.findMany({ where: { orgId, deletedAt: null }, select: { id: true } });
    const reclaimed = await reclaimDocumentFiles(
      orgId,
      rows.map((r) => r.id),
      { ...opts, now, recentFileMs: opts.recentFileMs ?? RECENT_FILE_MS },
    );
    const report: SweepReport = { ...reclaimed, unnamedFiles: 0, unnamedBytes: 0, attachmentFiles: 0, attachmentBytes: 0 };
    await sweepUnnamed(orgId, report, { ...opts, now });
    out.set(orgId, report);
  }
  return out;
}

/** Files of `orgId` that no row names (and, under the retention rule, attachments only closed envelopes hold). */
async function sweepUnnamed(orgId: string, report: SweepReport, opts: ReclaimOptions & { now: Date }): Promise<void> {
  const env = getEnv();
  const now = opts.now.getTime();
  const closedBefore =
    opts.closedOlderThanDays !== undefined ? new Date(now - opts.closedOlderThanDays * 24 * 60 * 60 * 1000) : null;
  // Named by a row that is not deleted (dead rows were marked just now, with `apply`).
  const files = await prisma.documentFile.findMany({
    where: { orgId, deletedAt: null },
    select: { storagePath: true, canonicalStoragePath: true, sealedDocuments: { select: { id: true }, take: 1 } },
  });
  const uploads = new Set(files.filter((f) => f.sealedDocuments.length === 0).flatMap((f) => [f.storagePath, f.canonicalStoragePath]));
  const sealed = new Set(files.filter((f) => f.sealedDocuments.length > 0).map((f) => f.storagePath));
  const attachmentRows = await prisma.fieldAttachment.findMany({
    where: { field: { envelope: { orgId } } },
    select: {
      storagePath: true,
      field: { select: { envelope: { select: { deletedAt: true, status: true, voidedAt: true, declinedAt: true, expiresAt: true, updatedAt: true } } } },
    },
  });
  const attachments = new Set(attachmentRows.filter((a) => !holdsNothing(a.field.envelope, closedBefore)).map((a) => a.storagePath));
  const retired = new Set(attachmentRows.filter((a) => holdsNothing(a.field.envelope, closedBefore)).map((a) => a.storagePath));

  const roots: Array<[string | undefined, Set<string | null>]> = [
    [env.UPLOADS_DIR, uploads],
    [env.SEALED_DIR, sealed],
    [env.ATTACHMENTS_DIR, attachments],
  ];
  for (const [root, named] of roots) {
    if (!root) continue;
    for (const path of await filesUnder(join(root, orgId), root)) {
      if (named.has(path)) continue;
      const staged = /\.partial$/.test(path);
      // An attachment only closed envelopes past the rule hold: removed at
      // once (its rows stay, with the audit events that record it).
      const isRetired = root === env.ATTACHMENTS_DIR && retired.has(path);
      const minAgeMs = isRetired ? undefined : staged ? STAGED_FILE_MIN_AGE_MS : UNNAMED_FILE_MIN_AGE_MS;
      // In the uploads root a path a pinned request is about to name is left.
      if (root === env.UPLOADS_DIR && isStoredPathPinned(orgId, path)) continue;
      const removed = await removeFile(join(root, path), { apply: opts.apply, now, minAgeMs });
      if (removed === null) continue;
      if (isRetired) {
        report.attachmentFiles++;
        report.attachmentBytes += removed;
      } else {
        report.unnamedFiles++;
        report.unnamedBytes += removed;
      }
      if (opts.apply) noteRemoved(orgId, removed);
    }
  }
}

export interface OrgStorageUsage {
  orgId: string;
  slug: string;
  name: string;
  createdAt: Date;
  /** On disk under its directories. */
  storedBytes: number;
  /** What its envelopes awaiting their seal will take. */
  pendingSealBytes: number;
  quotaBytes: number;
}

/** What every organisation holds, largest first, and the volume's state. */
export async function storageUsage(): Promise<{
  orgs: OrgStorageUsage[];
  volume: { freeBytes: number | null; reserveBytes: number; pendingSealBytes: number };
}> {
  const orgs = await prisma.organisation.findMany({ select: { id: true, slug: true, name: true, createdAt: true } });
  const pending = await pendingSealBytesByOrg();
  const rows: OrgStorageUsage[] = [];
  for (const org of orgs) {
    let storedBytes = 0;
    for (const dir of orgStorageDirs(org.id)) storedBytes += await bytesUnder(dir);
    rows.push({
      orgId: org.id,
      slug: org.slug,
      name: org.name,
      createdAt: org.createdAt,
      storedBytes,
      pendingSealBytes: pending.get(org.id) ?? 0,
      quotaBytes: await orgQuotaBytes(org.id),
    });
  }
  rows.sort((a, b) => b.storedBytes + b.pendingSealBytes - (a.storedBytes + a.pendingSealBytes));
  let pendingTotal = 0;
  for (const bytes of pending.values()) pendingTotal += bytes;
  return { orgs: rows, volume: { freeBytes: await volumeFreeBytes(), reserveBytes: freeReserveBytes(), pendingSealBytes: pendingTotal } };
}

export interface PurgeReport {
  orgId: string;
  slug: string;
  bytes: number;
  rows: number;
  publicForms: number;
}

/**
 * Remove every stored file of an organisation (by id or slug): its uploads,
 * canonical copies, sealed files and attachments. Its document rows are
 * marked deleted and its public forms switched off, so anonymous visitors
 * cannot start envelopes from it; its rows, audit events and memberships
 * stay. Its envelopes can no longer be signed, sealed or read. For an
 * organisation that abused the service: set its budget to 0 in
 * STORAGE_ORG_QUOTAS as well, or it can store again.
 */
export async function purgeOrgStorage(orgKey: string, opts: { apply: boolean }): Promise<PurgeReport | null> {
  const org = await prisma.organisation.findFirst({
    where: { OR: [{ id: orgKey }, { slug: orgKey }] },
    select: { id: true, slug: true },
  });
  if (!org) return null;
  let bytes = 0;
  const dirs = orgStorageDirs(org.id);
  for (const dir of dirs) bytes += await bytesUnder(dir);
  const rows = await prisma.documentFile.count({ where: { orgId: org.id, deletedAt: null } });
  const publicForms = await prisma.envelope.count({ where: { orgId: org.id, publicFormEnabled: true } });
  if (opts.apply) {
    await prisma.envelope.updateMany({ where: { orgId: org.id, publicFormEnabled: true }, data: { publicFormEnabled: false } });
    await prisma.documentFile.updateMany({ where: { orgId: org.id, deletedAt: null }, data: { deletedAt: new Date() } });
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
    noteRemoved(org.id, bytes);
    log.warn({ orgId: org.id, bytes, rows }, "an organisation's stored files were purged by the operator");
  }
  return { orgId: org.id, slug: org.slug, bytes, rows, publicForms };
}
