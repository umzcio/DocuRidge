/**
 * An organisation's budget on the STAMP image bytes it stores in the
 * database. A stamp is kept inline, as base64 in its field's `meta`, and
 * every copy of a field keeps its own copy of the image: saving an envelope
 * as a template, making an envelope from a template (the dashboard, the API,
 * a public form, each bulk-send row) and cloning an envelope each write
 * every stamp of the source again. The per-envelope cap
 * (SEAL_MAX_IMAGE_BYTES, 32 MiB) bounds one envelope; this bounds what
 * repeating those requests can add up to, per organisation, so one
 * organisation cannot fill the database every organisation writes to.
 *
 * `org_stamp_usage.bytes` counts the stamp bytes the organisation has
 * written (the stored base64, the image as it was checked: a JPEG arrives
 * and a PNG of its pixels is what is stored and counted). Every path that
 * writes stamps adds to it before or as it writes, with one conditional
 * UPDATE that refuses past ORG_STAMP_IMAGE_MAX_BYTES, so concurrent requests
 * cannot both pass at the edge. Nothing is ever given back: the application
 * does not delete envelopes or templates (a deleted one is only marked so),
 * and the few field rows it does delete (a draft's field or recipient
 * removed) still count. A copy without stamps costs nothing and is never
 * refused by this budget.
 *
 * A public form's envelopes are charged to the template's organisation.
 * Signers' own images (signatures, initials, DRAWING values) are not
 * counted here: each recipient submits once, and the envelope's seal budget
 * bounds them.
 */

import type { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { getEnv } from '../env';

export class StampBudgetError extends Error {
  constructor(max: number) {
    super(
      `Your organisation has used its storage for stamp images (${formatBytes(max)}). ` +
        'Use templates and envelopes without stamp images, or ask your administrator to raise the limit.',
    );
    this.name = 'StampBudgetError';
  }
}

function formatBytes(n: number): string {
  if (n >= 1024 ** 3 && n % 1024 ** 3 === 0) return `${n / 1024 ** 3} GiB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MiB`;
  return `${n} bytes`;
}

export function orgStampImageMaxBytes(): number {
  return getEnv().ORG_STAMP_IMAGE_MAX_BYTES;
}

/** The stamp bytes these field rows store (their `meta.stampImageBase64`, as stored). */
export function stampImageBytes(fields: Iterable<{ meta?: unknown }>): number {
  let bytes = 0;
  for (const f of fields) {
    const meta = f.meta;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) continue;
    const b64 = (meta as { stampImageBase64?: unknown }).stampImageBase64;
    // Base64 is ASCII: one byte a character, as Postgres stores it.
    if (typeof b64 === 'string') bytes += b64.length;
  }
  return bytes;
}

type Db = Pick<typeof prisma, '$executeRaw'> | Prisma.TransactionClient;

/**
 * Add `bytes` to `orgId`'s stamp bytes, or throw StampBudgetError, with
 * nothing added, if that would pass the budget. Inside a transaction
 * (`db`), the charge is undone with it if the transaction rolls back.
 */
export async function chargeOrgStampBytes(orgId: string, bytes: number, db: Db = prisma): Promise<void> {
  if (!(bytes > 0)) return;
  const max = orgStampImageMaxBytes();
  // One statement: the first charge makes the row, a later one adds to it,
  // and either only within the budget (the row's lock orders concurrent ones).
  const updated = await db.$executeRaw`
    INSERT INTO "org_stamp_usage" ("orgId", "bytes")
    SELECT ${orgId}, ${bytes}::BIGINT WHERE ${bytes}::BIGINT <= ${max}::BIGINT
    ON CONFLICT ("orgId") DO UPDATE SET "bytes" = "org_stamp_usage"."bytes" + EXCLUDED."bytes"
    WHERE "org_stamp_usage"."bytes" + EXCLUDED."bytes" <= ${max}::BIGINT`;
  if (updated !== 1) throw new StampBudgetError(max);
}
