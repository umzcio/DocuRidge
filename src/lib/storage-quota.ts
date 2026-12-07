import { lstat, readdir, statfs } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { getEnv } from './env';
import { childLogger } from './logger';
import { prisma } from './prisma';
import { parseOrgQuotas } from './storage-settings';

/**
 * Bounds on what is stored on the data volume (DEPLOYMENT.md §12).
 *
 * Every organisation's uploads, canonical copies, sealed files and recipient
 * attachments share one volume, which by default also holds the database,
 * the signing keys and the generated secrets. Registration is open, and
 * what one request may cause to be stored does not depend on what it sends
 * (a template's canonical copies are up to 128 MiB each however small the
 * upload, and every envelope made from it gets a sealed file of its own on
 * completion), so one organisation, or many made for the purpose, could fill
 * it, and with it every other tenant's uploads, seals and sign-ins. So:
 *
 *   - an organisation's budget (STORAGE_ORG_QUOTA_BYTES, 20 GiB by default;
 *     STORAGE_ORG_QUOTAS sets it apart for named organisations). What it
 *     holds is what is on disk under its directories (uploads, canonical
 *     copies, sealed files, attachments), plus, once an envelope is sent,
 *     what its sealed file will take (`pendingSealBytes`: its documents'
 *     recorded stream bytes and a measured overhead), counted from
 *     the send until the file is written. An upload or an attachment that
 *     would take it past the budget is refused before anything is written,
 *     and so is a send (`admitEnvelopeSend`), from the dashboard, the API,
 *     bulk send or a public form alike. A seal is never refused for the
 *     budget: it was paid for when its envelope was sent;
 *   - a free-space reserve on the volume (STORAGE_FREE_RESERVE_BYTES, 2 GiB
 *     by default). An upload, an attachment or a send must leave the reserve
 *     free plus the room every envelope awaiting its seal will take; a seal
 *     must leave half the reserve, which is the database's. So a sent
 *     envelope can always be sealed, and the database keeps room to work,
 *     however much the others ask for. `/readyz` reports a volume under the
 *     reserve (`storage: 'low'`).
 *
 * What is held is measured by walking the organisation's directories once a
 * minute at most, and in between adjusted by the writes and removals this
 * process makes. A request that is admitted holds its bytes as in flight
 * until it has written them (or failed to), so requests at once cannot each
 * pass the check with the same room.
 *
 * What this does not do: count an organisation's rows in the database (they
 * are bounded per organisation by the caps on envelopes, fields and audit
 * events), or tell many organisations made by one person apart. The
 * reserve is what keeps those from filling the volume, and the operator's
 * tools (scripts/storage-admin.ts) show who holds what and remove it.
 *
 * Settings are read from `process.env` per call, like the PDF worker's;
 * src/lib/env.ts validates them at boot.
 */

const log = childLogger({ module: 'storage-quota' });

/**
 * Default budget of one organisation, in bytes: 20 GiB. Years of an active
 * organisation's envelopes (a few MB each, sealed files kept for good); the
 * volume's reserve, not this, is what keeps the disk from filling.
 */
export const DEFAULT_STORAGE_ORG_QUOTA_BYTES = 20 * 1024 * 1024 * 1024;
/** Default free space kept on the data volume, in bytes: 2 GiB. */
export const DEFAULT_STORAGE_FREE_RESERVE_BYTES = 2 * 1024 * 1024 * 1024;
/**
 * What an envelope's sealed file is counted at beyond its documents' stream
 * bytes: the audit page, the manifest with its chain, fonts and signature
 * images, plus SEALED_PAGE_OVERHEAD_BYTES a page (each page is copied into a
 * Form XObject of its own). Measured on the seal tests' envelopes: 5.4 KiB
 * over for one page, 8.7 KiB for five, 28 KiB for thirty; the figures here
 * leave room for a long chain and a few signatures.
 */
export const SEALED_FILE_OVERHEAD_BYTES = 64 * 1024;
export const SEALED_PAGE_OVERHEAD_BYTES = 2 * 1024;
/** How long a measurement of an organisation's directories is used before they are walked again. */
const USAGE_TTL_MS = 60_000;
/** How long the volume-wide figure for envelopes awaiting their seal is used before it is read again. */
const PENDING_TTL_MS = 30_000;

export type StorageWriteKind = 'upload' | 'attachment' | 'seal';
export type StorageRefusal = 'org_quota' | 'volume_low';

export const ORG_QUOTA_MESSAGE =
  "Your organisation has used its storage allowance. Delete drafts and templates it no longer needs, or ask your DocuRidge administrator for more.";
export const VOLUME_LOW_MESSAGE = 'DocuRidge is short of storage space. Try again later, or tell your DocuRidge administrator.';

/** A write or a send refused before anything was written. The message is safe to show. */
export class StorageFullError extends Error {
  constructor(
    readonly reason: StorageRefusal,
    /** For a bulk send refused whole (`assertBulkSendFits`): what it needs, and what the budget has left. */
    readonly sizes?: { needBytes: number; leftBytes: number },
  ) {
    super(reason === 'org_quota' ? ORG_QUOTA_MESSAGE : VOLUME_LOW_MESSAGE);
    this.name = 'StorageFullError';
  }
}

// ─── Settings ───────────────────────────────────────────────────────────

function wholeBytes(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= min ? parsed : fallback;
}

/** STORAGE_ORG_QUOTA_BYTES: every organisation's budget unless STORAGE_ORG_QUOTAS names it. */
export function defaultOrgQuotaBytes(): number {
  return wholeBytes('STORAGE_ORG_QUOTA_BYTES', DEFAULT_STORAGE_ORG_QUOTA_BYTES, 1);
}

/** STORAGE_FREE_RESERVE_BYTES. */
export function freeReserveBytes(): number {
  return wholeBytes('STORAGE_FREE_RESERVE_BYTES', DEFAULT_STORAGE_FREE_RESERVE_BYTES, 0);
}

const SLUGS = Symbol.for('docuridge.storageQuota.slugs');
const slugs = ((globalThis as Record<symbol, unknown>)[SLUGS] ??= new Map()) as Map<string, string | null>;

/** The budget of organisation `orgId`. Reads its slug only when STORAGE_ORG_QUOTAS names some organisation that way. */
export async function orgQuotaBytes(orgId: string): Promise<number> {
  const overrides = parseOrgQuotas(process.env.STORAGE_ORG_QUOTAS ?? '');
  const byId = overrides.get(orgId);
  if (byId !== undefined) return byId;
  if (overrides.size > 0) {
    if (!slugs.has(orgId)) {
      const org = await prisma.organisation.findUnique({ where: { id: orgId }, select: { slug: true } });
      slugs.set(orgId, org?.slug ?? null);
    }
    const slug = slugs.get(orgId);
    const bySlug = slug ? overrides.get(slug) : undefined;
    if (bySlug !== undefined) return bySlug;
  }
  return defaultOrgQuotaBytes();
}

// ─── What an organisation holds ─────────────────────────────────────────

interface OrgUsage {
  /** Bytes on disk at the last walk, adjusted by this process's writes and removals since. */
  bytes: number;
  at: number;
}

interface QuotaState {
  usage: Map<string, OrgUsage>;
  /** Bytes admitted and not yet written (or given up), by organisation and in all. */
  inFlight: Map<string, number>;
  inFlightTotal: number;
  pending: { byOrg: Map<string, number>; total: number; at: number } | null;
}

const STATE = Symbol.for('docuridge.storageQuota.state');
const state = ((globalThis as Record<symbol, unknown>)[STATE] ??= {
  usage: new Map(),
  inFlight: new Map(),
  inFlightTotal: 0,
  pending: null,
} satisfies QuotaState) as QuotaState;

/** The directories that hold `orgId`'s files: its uploads (and canonical copies), sealed files and attachments. */
export function orgStorageDirs(orgId: string): string[] {
  if (!/^[A-Za-z0-9_-]+$/.test(orgId)) throw new Error('Invalid orgId for storage path');
  const env = getEnv();
  return [env.UPLOADS_DIR, env.SEALED_DIR, env.ATTACHMENTS_DIR]
    .filter((root): root is string => typeof root === 'string' && root !== '')
    .map((root) => join(root, orgId));
}

/** Bytes of the regular files under `dir`, at any depth; a missing directory holds none. Symbolic links are not followed. */
export async function bytesUnder(dir: string): Promise<number> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += await bytesUnder(full);
    else if (entry.isFile()) {
      try {
        total += (await lstat(full)).size;
      } catch {
        // Removed meanwhile.
      }
    }
  }
  return total;
}

/** What `orgId` holds on disk, walked at most once a minute (or now, with `fresh`). */
export async function orgStoredBytes(orgId: string, opts: { fresh?: boolean } = {}): Promise<number> {
  const known = state.usage.get(orgId);
  if (known && !opts.fresh && Date.now() - known.at < USAGE_TTL_MS) return known.bytes;
  let bytes = 0;
  for (const dir of orgStorageDirs(orgId)) bytes += await bytesUnder(dir);
  state.usage.set(orgId, { bytes, at: Date.now() });
  return bytes;
}

/** `bytes` were written for `orgId` (counted until the next walk measures them). */
export function noteStored(orgId: string, bytes: number): void {
  const known = state.usage.get(orgId);
  if (known && bytes > 0) known.bytes += bytes;
}

/** `bytes` of `orgId`'s files were removed. */
export function noteRemoved(orgId: string, bytes: number): void {
  const known = state.usage.get(orgId);
  if (known && bytes > 0) known.bytes = Math.max(0, known.bytes - bytes);
}

// ─── What envelopes awaiting their seal will take ───────────────────────

/**
 * What the sealed files of envelopes that are sent and not yet sealed will
 * take, by organisation: each document's recorded stream bytes (its upload's
 * size where none is recorded), plus SEALED_FILE_OVERHEAD_BYTES an envelope
 * and SEALED_PAGE_OVERHEAD_BYTES a page.
 * Voided, declined, expired and deleted envelopes are never sealed and are
 * not counted.
 */
export async function pendingSealBytesByOrg(orgId?: string): Promise<Map<string, number>> {
  const rows = await prisma.$queryRawUnsafe<Array<{ orgId: string; bytes: bigint | number | string }>>(
    `SELECT e."orgId" AS "orgId",
            (SUM(COALESCE((df."canonicalSealCost"->>'bytes')::bigint, df."sizeBytes"::bigint)
                 + COALESCE(df."canonicalPageCount", i."pageCount", 1)::bigint * $3::bigint)
               + COUNT(DISTINCT e.id) * $1::bigint)::bigint AS bytes
       FROM envelope e
       JOIN envelope_item i ON i."envelopeId" = e.id
       JOIN document_file df ON df.id = i."documentFileId"
      WHERE e.status IN ('SENT', 'IN_PROGRESS', 'COMPLETED')
        AND e."deletedAt" IS NULL
        AND NOT EXISTS (SELECT 1 FROM sealed_document sd WHERE sd."envelopeId" = e.id)
        AND ($2::text IS NULL OR e."orgId" = $2)
      GROUP BY e."orgId"`,
    SEALED_FILE_OVERHEAD_BYTES,
    orgId ?? null,
    SEALED_PAGE_OVERHEAD_BYTES,
  );
  return new Map(rows.map((r) => [r.orgId, Number(r.bytes)]));
}

/** What one envelope's sealed file is counted at (`pendingSealBytesByOrg`'s terms), for its send. */
export async function envelopeSealEstimate(envelopeId: string): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<Array<{ bytes: bigint | number | string | null }>>(
    `SELECT SUM(COALESCE((df."canonicalSealCost"->>'bytes')::bigint, df."sizeBytes"::bigint)
                + COALESCE(df."canonicalPageCount", i."pageCount", 1)::bigint * $2::bigint)::bigint AS bytes
       FROM envelope_item i
       JOIN document_file df ON df.id = i."documentFileId"
      WHERE i."envelopeId" = $1`,
    envelopeId,
    SEALED_PAGE_OVERHEAD_BYTES,
  );
  return Number(rows[0]?.bytes ?? 0) + SEALED_FILE_OVERHEAD_BYTES;
}

/**
 * The volume-wide figure, read at most every PENDING_TTL_MS (or now, with
 * `fresh`). An upload does not wait on the database for it: if it cannot be
 * read, the last figure read is used (none: 0), and the reserve still holds.
 */
async function pendingSealTotal(fresh = false): Promise<number> {
  const known = state.pending;
  if (known && !fresh && Date.now() - known.at < PENDING_TTL_MS) return known.total;
  try {
    const byOrg = await pendingSealBytesByOrg();
    let total = 0;
    for (const bytes of byOrg.values()) total += bytes;
    state.pending = { byOrg, total, at: Date.now() };
    return total;
  } catch (err) {
    if (fresh) throw err;
    log.warn({ err: err instanceof Error ? err.name : 'unknown' }, 'could not read the bytes awaiting seals; using the last figure');
    return known?.total ?? 0;
  }
}

// ─── The volume ─────────────────────────────────────────────────────────

/** Free bytes on the volume that holds UPLOADS_DIR (for an unprivileged writer), or null when it cannot be read. */
export async function volumeFreeBytes(): Promise<number | null> {
  const configured = getEnv().UPLOADS_DIR;
  if (!configured) return null;
  // The directory itself, or (before the first upload makes it) the nearest one above it.
  for (let dir = resolve(configured); ; dir = dirname(dir)) {
    try {
      const fs = await statfs(dir);
      return Number(fs.bavail) * Number(fs.bsize);
    } catch {
      if (dir === dirname(dir)) return null;
    }
  }
}

export interface StorageReadiness {
  status: 'ok' | 'low';
  freeBytes: number | null;
  reserveBytes: number;
  pendingSealBytes: number;
}

/** For `/readyz`: whether the volume has the reserve and room for the seals to come. */
export async function storageReadiness(): Promise<StorageReadiness> {
  const freeBytes = await volumeFreeBytes();
  const reserveBytes = freeReserveBytes();
  const pendingSealBytes = await pendingSealTotal();
  const low = freeBytes !== null && freeBytes < reserveBytes + pendingSealBytes;
  return { status: low ? 'low' : 'ok', freeBytes, reserveBytes, pendingSealBytes };
}

// ─── Admission ──────────────────────────────────────────────────────────

/** Bytes admitted for writing; give them back once written (`written`) or not (`release`). */
export interface StorageAdmission {
  /** The bytes are on disk: counted as held until the next walk measures them. Idempotent. */
  written(bytes?: number): void;
  /** Nothing (more) will be written. Idempotent. */
  release(): void;
}

function holdInFlight(orgId: string, bytes: number): StorageAdmission {
  state.inFlight.set(orgId, (state.inFlight.get(orgId) ?? 0) + bytes);
  state.inFlightTotal += bytes;
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    const left = (state.inFlight.get(orgId) ?? 0) - bytes;
    if (left > 0) state.inFlight.set(orgId, left);
    else state.inFlight.delete(orgId);
    state.inFlightTotal -= bytes;
  };
  return {
    written(actual = bytes) {
      if (!held) return;
      release();
      noteStored(orgId, actual);
    },
    release,
  };
}

const NOTHING: StorageAdmission = { written() {}, release() {} };

async function assertVolumeRoom(bytes: number, kind: StorageWriteKind | 'send', pendingFresh = false): Promise<void> {
  const free = await volumeFreeBytes();
  if (free === null) return;
  const reserve = freeReserveBytes();
  const floor = kind === 'seal' ? Math.floor(reserve / 2) : reserve + (await pendingSealTotal(pendingFresh));
  if (free - state.inFlightTotal - bytes < floor) {
    log.warn({ kind, bytes, free, floor }, 'storage refused: the volume is under its reserve');
    throw new StorageFullError('volume_low');
  }
}

/**
 * Admit `bytes` of `kind` for `orgId` before any of them is written, or
 * throw StorageFullError. Uploads and attachments are held to the
 * organisation's budget and to the reserve plus the seals to come; a seal
 * (a sealed file, or a canonical copy a sent envelope's seal or signing page
 * makes) only to half the reserve.
 */
export async function admitStorageWrite(orgId: string, bytes: number, kind: StorageWriteKind): Promise<StorageAdmission> {
  if (!(bytes > 0)) return NOTHING;
  await assertVolumeRoom(bytes, kind);
  if (kind !== 'seal') {
    const [held, quota] = await Promise.all([orgStoredBytes(orgId), orgQuotaBytes(orgId), pendingSealTotal()]);
    const pending = state.pending?.byOrg.get(orgId) ?? 0;
    if (held + pending + (state.inFlight.get(orgId) ?? 0) + bytes > quota) {
      log.warn({ orgId, kind, bytes, held, pending, quota }, 'storage refused: the organisation is at its budget');
      throw new StorageFullError('org_quota');
    }
  }
  return holdInFlight(orgId, bytes);
}

/**
 * Admit the send of envelope `envelopeId`: its sealed file, counted now
 * (`envelopeSealEstimate`), must fit the organisation's budget beside what
 * it holds and its other envelopes awaiting their seal, and the volume must
 * keep its reserve beside every envelope awaiting a seal. Throws
 * StorageFullError; otherwise returns what to call once the send has
 * committed (or failed): from then on the envelope is counted as awaiting
 * its seal.
 */
export async function admitEnvelopeSend(orgId: string, envelopeId: string): Promise<() => void> {
  const estimate = await envelopeSealEstimate(envelopeId);
  await assertVolumeRoom(estimate, 'send', true);
  const [held, quota, pending] = await Promise.all([
    orgStoredBytes(orgId),
    orgQuotaBytes(orgId),
    pendingSealBytesByOrg(orgId).then((m) => m.get(orgId) ?? 0),
  ]);
  if (held + pending + (state.inFlight.get(orgId) ?? 0) + estimate > quota) {
    log.warn({ orgId, envelopeId, estimate, held, pending, quota }, 'send refused: the organisation is at its storage budget');
    throw new StorageFullError('org_quota');
  }
  const admission = holdInFlight(orgId, estimate);
  return () => {
    admission.release();
    // Sent or not, the next check reads the envelopes awaiting a seal again.
    state.pending = null;
  };
}

/**
 * Whether a bulk send of `rows` envelopes made from `templateEnvelopeId`
 * fits, all of them sent: each is counted at the sealed file its template's
 * documents will make (`envelopeSealEstimate`), beside what the organisation
 * holds and has awaiting seals, and the volume's reserve. Asked when the job
 * is made, so a job that cannot fit is refused before any row is sent,
 * instead of stopping partway at the row that passes the budget. Each row's
 * send is still admitted on its own (`admitEnvelopeSend`). Throws
 * StorageFullError, with how much the job needs and how much is left.
 */
export async function assertBulkSendFits(orgId: string, templateEnvelopeId: string, rows: number): Promise<void> {
  const total = (await envelopeSealEstimate(templateEnvelopeId)) * rows;
  await assertVolumeRoom(total, 'send', true);
  const [held, quota, pending] = await Promise.all([
    orgStoredBytes(orgId),
    orgQuotaBytes(orgId),
    pendingSealBytesByOrg(orgId).then((m) => m.get(orgId) ?? 0),
  ]);
  const left = quota - held - pending - (state.inFlight.get(orgId) ?? 0);
  if (total > left) {
    log.warn({ orgId, templateEnvelopeId, rows, total, left }, 'bulk send refused: it would pass the storage budget');
    throw new StorageFullError('org_quota', { needBytes: total, leftBytes: Math.max(0, left) });
  }
}

/** Forget every measurement and admission (tests). */
export function resetStorageQuotaState(): void {
  state.usage.clear();
  state.inFlight.clear();
  state.inFlightTotal = 0;
  state.pending = null;
  slugs.clear();
}
