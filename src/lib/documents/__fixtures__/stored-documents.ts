import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export type Row = Record<string, unknown> & { id: string };
export const ORG = 'orgr';
export const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/**
 * A stateful stand-in for the document_file table, in the shape of
 * canonical-source.test.ts: findUnique returns a copy, updateMany writes only
 * when every `where` column still holds the given value.
 */
export function fakeDocumentFileTable(rows: Map<string, Row>) {
  return {
    findUnique: async ({ where }: { where: { id: string } }) => {
      const row = rows.get(where.id);
      return row ? structuredClone(row) : null;
    },
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const row = rows.get(where.id as string);
      // A Json column is compared as `{ equals: value }`, by value, as jsonb is.
      const holds = (have: unknown, want: unknown) =>
        typeof want === 'object' && want !== null && 'equals' in want ? isDeepStrictEqual(have, (want as { equals: unknown }).equals) : have === want;
      if (!row || !Object.entries(where).every(([k, v]) => holds(row[k], v))) return { count: 0 };
      Object.assign(row, structuredClone(data));
      return { count: 1 };
    },
  };
}

/** Store `original` as an upload under `uploadsDir` and add a legacy row (no canonical copy yet) for it. */
export function seedLegacyDocument(
  rows: Map<string, Row>,
  uploadsDir: string,
  id: string,
  original: Uint8Array,
): Row {
  const hash = sha256(original);
  mkdirSync(join(uploadsDir, ORG), { recursive: true });
  writeFileSync(join(uploadsDir, ORG, `${hash}.pdf`), original);
  const row: Row = {
    id,
    orgId: ORG,
    storagePath: `${ORG}/${hash}.pdf`,
    mimeType: 'application/pdf',
    sizeBytes: original.byteLength,
    sha256: hash,
    canonicalStoragePath: null,
    canonicalSha256: null,
    canonicalVersion: null,
    canonicalPageCount: null,
    canonicalSealCost: null,
    canonicalRefusal: null,
  };
  rows.set(id, row);
  return row;
}

/**
 * Give `row` a version 6 canonical copy, as upload did before copies were
 * flattened: canonicalize `original` (inline, with the version 6
 * canonicalizer), store the copy with `writeCanonicalPdf` under the test's
 * UPLOADS_DIR, and set the row's canonical columns, at COPY_CHECKS_VERSION
 * (6) and the current COPY_CHECKS_REVISION, as the version 6 canonicalizer
 * of these checks records its copies. Such a copy is still held to every
 * draw-alike rule at the seal, which is what most seal tests exercise. Returns the canonical bytes; throws on a
 * refusal. `storeFlattenedCopy` makes a version 7 copy, as upload does now.
 *
 * The modules are imported here, not at the top, so a test's `vi.mock` of
 * the env and the database is in place when they load.
 */
export async function storeCanonicalCopy(row: Row, original: Uint8Array): Promise<Uint8Array> {
  const { canonicalizeUploadedPdf } = await import('../../pdf/canonicalize');
  const { writeCanonicalPdf } = await import('../../storage');
  const { COPY_CHECKS_REVISION, COPY_CHECKS_VERSION } = await import('../../pdf/canonical-result');
  const result = await canonicalizeUploadedPdf(original);
  if (!result.ok) throw new Error(`the fixture was refused: ${result.key}`);
  const written = await writeCanonicalPdf({ orgId: row.orgId as string, bytes: result.bytes });
  Object.assign(row, {
    canonicalStoragePath: written.relativePath,
    canonicalSha256: written.sha256,
    canonicalVersion: COPY_CHECKS_VERSION,
    canonicalPageCount: result.pageCount,
    canonicalSealCost: { ...result.sealCost, checksRevision: COPY_CHECKS_REVISION },
  });
  return result.bytes;
}

/**
 * Give `row` its canonical copy as upload does now: flattened (version 7),
 * by the canonicalize job's own code (called directly, so a test's mock of
 * `runPdfJob` sees no job) and the parent's validation, stored with
 * `writeCanonicalPdf`. Returns the canonical bytes; throws on a refusal.
 */
export async function storeFlattenedCopy(row: Row, original: Uint8Array): Promise<Uint8Array> {
  const { writeCanonicalPdf } = await import('../../storage');
  const { CURRENT_CANONICAL_VERSION, parseCanonicalizeResult } = await import('../../pdf/canonical-result');
  const { canonicalizeByFlattening } = await import('../../flatten/canonicalize-job');
  const result = parseCanonicalizeResult(await canonicalizeByFlattening(original));
  if (!result.ok) throw new Error(`the fixture was refused: ${result.key}`);
  const written = await writeCanonicalPdf({ orgId: row.orgId as string, bytes: result.bytes });
  Object.assign(row, {
    canonicalStoragePath: written.relativePath,
    canonicalSha256: written.sha256,
    canonicalVersion: CURRENT_CANONICAL_VERSION,
    canonicalPageCount: result.pageCount,
    canonicalSealCost: { ...result.sealCost },
  });
  return result.bytes;
}

/** `seedLegacyDocument` plus a flattened copy (`storeFlattenedCopy`): a row as upload leaves it now. */
export async function seedFlattenedDocument(
  rows: Map<string, Row>,
  uploadsDir: string,
  id: string,
  original: Uint8Array,
): Promise<{ row: Row; canonical: Uint8Array }> {
  const row = seedLegacyDocument(rows, uploadsDir, id, original);
  return { row, canonical: await storeFlattenedCopy(row, original) };
}

/** `seedLegacyDocument` plus a version 6 canonical copy (`storeCanonicalCopy`): a row as upload left it before version 7. */
export async function seedCanonicalDocument(
  rows: Map<string, Row>,
  uploadsDir: string,
  id: string,
  original: Uint8Array,
): Promise<{ row: Row; canonical: Uint8Array }> {
  const row = seedLegacyDocument(rows, uploadsDir, id, original);
  return { row, canonical: await storeCanonicalCopy(row, original) };
}
