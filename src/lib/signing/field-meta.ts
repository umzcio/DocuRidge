/**
 * A signing recipient's own fields' `meta`, read apart from the stamp images
 * stored in it.
 *
 * A STAMP field keeps its image in `meta.stampImageBase64`: the worker's PNG,
 * up to 2 MiB a field, a copy on every field that shows it, and as many as
 * the envelope's image budget allows (SEAL_MAX_IMAGE_BYTES, 32 MiB). The
 * signing session (lifecycle.ts, `loadSigningEnvelope`) no longer reads
 * `meta` at all, since every request a link makes loads it; what needs a
 * field's meta reads it here, with the image left in the database:
 *
 *   - `loadSigningFieldMeta`: each field's meta without the image, and a
 *     digest of the image (Postgres works it out, so the bytes never reach
 *     this process). The signing page shows a stamp by URL
 *     (`/sign/<token>/stamp`), one per distinct image, so what it sends does
 *     not grow with the image or with the number of fields showing it.
 *   - `readSigningStamp`: one field's image, for that route.
 *
 * Each still has Postgres read the stored meta whole (a jsonb value is read
 * in one piece), so the callers that read a recipient's images do so only
 * after the per-recipient limit is counted, holding a slot of the process's
 * limit on reads in flight, shared out per organisation (documents/read-gate.ts).
 * `withFieldRead` takes it; `loadSigningFieldMetaForPage` takes it only when
 * the stored meta is large (`pg_column_size`, read from the row without
 * reading the value), so an ordinary page load never waits on document reads.
 *
 * Server-only.
 */

import type { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import {
  DocumentReadAbortedError,
  DocumentReadBusyError,
  admitDocumentRead,
  type DocumentReadCaller,
} from '../documents/read-gate';

export interface SigningFieldMeta {
  /** The field's meta without `stampImageBase64`; null when it has none. */
  meta: Prisma.JsonValue | null;
  /** For a STAMP field with an image: the sha256 (hex) of the image as stored. */
  stampDigest: string | null;
}

/**
 * `recipientId`'s own fields on `envelopeId`, by id: their meta without the
 * stamp image, and the image's digest.
 */
export async function loadSigningFieldMeta(
  envelopeId: string,
  recipientId: string,
): Promise<Map<string, SigningFieldMeta>> {
  const rows = await prisma.$queryRaw<Array<{ id: string; meta: Prisma.JsonValue | null; stampDigest: string | null }>>`
    SELECT id,
      CASE WHEN jsonb_typeof(meta) = 'object' THEN meta - 'stampImageBase64' ELSE meta END AS meta,
      CASE WHEN type = 'STAMP' AND jsonb_typeof(meta -> 'stampImageBase64') = 'string'
        THEN encode(sha256(convert_to(meta ->> 'stampImageBase64', 'UTF8')), 'hex') END AS "stampDigest"
    FROM field
    WHERE "envelopeId" = ${envelopeId} AND "recipientId" = ${recipientId}`;
  return new Map(rows.map((r) => [r.id, { meta: r.meta, stampDigest: r.stampDigest }]));
}

/**
 * The fields of `envelopeId` with these ids, whoever they are for: their
 * meta without the stamp image, and the image's digest. For the sender's
 * content placed for other recipients that the signing page shows
 * (others-content.ts).
 */
export async function loadFieldMetaByIds(
  envelopeId: string,
  ids: readonly string[],
): Promise<Map<string, SigningFieldMeta>> {
  if (ids.length === 0) return new Map();
  const rows = await prisma.$queryRaw<Array<{ id: string; meta: Prisma.JsonValue | null; stampDigest: string | null }>>`
    SELECT id,
      CASE WHEN jsonb_typeof(meta) = 'object' THEN meta - 'stampImageBase64' ELSE meta END AS meta,
      CASE WHEN type = 'STAMP' AND jsonb_typeof(meta -> 'stampImageBase64') = 'string'
        THEN encode(sha256(convert_to(meta ->> 'stampImageBase64', 'UTF8')), 'hex') END AS "stampDigest"
    FROM field
    WHERE "envelopeId" = ${envelopeId} AND id = ANY(${[...ids]}::text[])`;
  return new Map(rows.map((r) => [r.id, { meta: r.meta, stampDigest: r.stampDigest }]));
}

/** One of `recipientId`'s own fields' meta, without the stamp image: undefined when there is no such field. */
export async function loadOneSigningFieldMeta(
  envelopeId: string,
  recipientId: string,
  fieldId: string,
): Promise<Prisma.JsonValue | null | undefined> {
  const rows = await prisma.$queryRaw<Array<{ meta: Prisma.JsonValue | null }>>`
    SELECT CASE WHEN jsonb_typeof(meta) = 'object' THEN meta - 'stampImageBase64' ELSE meta END AS meta
    FROM field
    WHERE id = ${fieldId} AND "envelopeId" = ${envelopeId} AND "recipientId" = ${recipientId}`;
  return rows.length === 0 ? undefined : rows[0]!.meta;
}

/**
 * The stamp image of a STAMP field of `envelopeId`, as stored, and its digest
 * (as `loadSigningFieldMeta` gives it); null when it has none. The caller has
 * checked the field is one the signing page shows this recipient: one of
 * their own, or the sender's content placed for another (stamp/route.ts).
 */
export async function readSigningStamp(
  envelopeId: string,
  fieldId: string,
): Promise<{ stamp: string; digest: string } | null> {
  const rows = await prisma.$queryRaw<Array<{ stamp: string; digest: string }>>`
    SELECT meta ->> 'stampImageBase64' AS stamp,
      encode(sha256(convert_to(meta ->> 'stampImageBase64', 'UTF8')), 'hex') AS digest
    FROM field
    WHERE id = ${fieldId} AND "envelopeId" = ${envelopeId}
      AND type = 'STAMP' AND jsonb_typeof(meta -> 'stampImageBase64') = 'string'`;
  return rows[0] ?? null;
}

/**
 * Stored meta, all of one recipient's fields together, up to which the page
 * reads it without a read slot: well above any envelope's rules and options
 * (a formula is stored in at most 18,000 characters), below one stamp at
 * the largest an image may be. Counted as stored, after Postgres's own
 * compression: a stored stamp is the worker's PNG (stamp-images.ts), whose
 * base64 it cannot compress much, so it counts near its full length.
 */
export const FIELD_META_UNGATED_BYTES = 1024 * 1024;

/** How many bytes `recipientId`'s fields' meta take as stored: Postgres reads only each value's header for this. */
export async function storedFieldMetaBytes(envelopeId: string, recipientId: string): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ bytes: bigint | number | null }>>`
    SELECT COALESCE(SUM(pg_column_size(meta)), 0)::bigint AS bytes
    FROM field
    WHERE "envelopeId" = ${envelopeId} AND "recipientId" = ${recipientId}`;
  return Number(rows[0]?.bytes ?? 0);
}

/** The same, for the fields of `envelopeId` with these ids. */
export async function storedFieldMetaBytesByIds(envelopeId: string, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const rows = await prisma.$queryRaw<Array<{ bytes: bigint | number | null }>>`
    SELECT COALESCE(SUM(pg_column_size(meta)), 0)::bigint AS bytes
    FROM field
    WHERE "envelopeId" = ${envelopeId} AND id = ANY(${[...ids]}::text[])`;
  return Number(rows[0]?.bytes ?? 0);
}

/** `loadFieldMetaByIds` for the signing page, gated as `loadSigningFieldMetaForPage` is. */
export async function loadFieldMetaByIdsForPage(
  caller: DocumentReadCaller,
  envelopeId: string,
  ids: readonly string[],
): Promise<Map<string, SigningFieldMeta>> {
  const read = () => loadFieldMetaByIds(envelopeId, ids);
  if ((await storedFieldMetaBytesByIds(envelopeId, ids)) <= FIELD_META_UNGATED_BYTES) return read();
  return withFieldRead(caller, read);
}

/**
 * `loadSigningFieldMeta` for the signing page, for `caller`: holding a read
 * slot (`withFieldRead`) when the recipient's stored meta is over
 * FIELD_META_UNGATED_BYTES, which takes stamp images. Throws
 * FieldReadBusyError when no slot comes free.
 */
export async function loadSigningFieldMetaForPage(
  caller: DocumentReadCaller,
  envelopeId: string,
  recipientId: string,
): Promise<Map<string, SigningFieldMeta>> {
  const read = () => loadSigningFieldMeta(envelopeId, recipientId);
  if ((await storedFieldMetaBytes(envelopeId, recipientId)) <= FIELD_META_UNGATED_BYTES) return read();
  return withFieldRead(caller, read);
}

/** No read slot came free in time (or the request went away first): nothing was read. */
export class FieldReadBusyError extends Error {
  constructor() {
    super('busy');
    this.name = 'FieldReadBusyError';
  }
}

/**
 * Run `read` holding a slot of the stored-document read gate, for `caller`
 * (`sign:<recipient id>`, and the envelope's organisation): the reads in
 * flight that load stamp images are bounded with the document reads, and
 * shared out the same way. Throws FieldReadBusyError when no slot comes free.
 */
export async function withFieldRead<T>(caller: DocumentReadCaller, read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  let slot;
  try {
    slot = await admitDocumentRead(caller.key, caller.org, signal);
  } catch (err) {
    if (err instanceof DocumentReadBusyError || err instanceof DocumentReadAbortedError) throw new FieldReadBusyError();
    throw err;
  }
  try {
    return await read();
  } finally {
    slot.release();
  }
}
