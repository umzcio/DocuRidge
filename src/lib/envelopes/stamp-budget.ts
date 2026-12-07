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
 * writes stamps adds to it with one conditional statement that refuses past
 * ORG_STAMP_IMAGE_MAX_BYTES, so concurrent requests cannot both pass at the
 * edge, in the transaction that writes the rows holding the stamps (template
 * copies; addField for the builder and clones): a request that fails before
 * or while writing them is charged only for what it stored. The builder and
 * clones ask `assertOrgStampRoom` first, which charges nothing, so a request
 * over the budget is refused before its draft exists. Nothing stored is
 * given back when rows go (a draft's field or recipient removed); the
 * operator's `storage-admin.cjs stamp-usage --apply` sets the record to
 * what the rows hold. A copy without stamps costs nothing and is never
 * refused by this budget.
 *
 * A public form's envelopes are charged to the template's organisation.
 * Signers' own images (signatures, initials, DRAWING values) are not
 * counted here: each recipient submits once, and the envelope's seal budget
 * bounds them.
 */

import { Prisma } from '@prisma/client';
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
 * Refuse, before anything is written, a request whose stamps would take
 * `orgId` past its budget as it stands. Charges nothing: the charge that
 * counts is made with the rows (`chargeOrgStampBytes`).
 */
export async function assertOrgStampRoom(orgId: string, bytes: number): Promise<void> {
  if (!(bytes > 0)) return;
  const max = orgStampImageMaxBytes();
  const rows = await prisma.$queryRaw<Array<{ bytes: bigint }>>`
    SELECT "bytes" FROM "org_stamp_usage" WHERE "orgId" = ${orgId}`;
  const used = rows.length === 0 ? 0 : Number(rows[0]!.bytes);
  if (used + bytes > max) throw new StampBudgetError(max);
}

export interface StampUsageCount {
  orgId: string;
  slug: string;
  /** What `org_stamp_usage` records. */
  recorded: number;
  /** What the organisation's field rows hold now. */
  stored: number;
}

/**
 * Each organisation's recorded stamp bytes beside what its field rows hold
 * (every envelope and template, deleted ones included, since their rows are
 * kept), for the operator's `storage-admin.cjs stamp-usage`. With `apply`,
 * the record is set to what is stored: the way back from a count that
 * drifted (rows removed by hand or by a reclaim, a charge from before
 * charges were made with the rows). The rows are locked first, so a charge
 * in flight finishes before the count and one that starts after waits.
 */
export async function recountOrgStampUsage(args: { orgId?: string; apply: boolean }): Promise<StampUsageCount[]> {
  const orgFilter = args.orgId === undefined ? Prisma.sql`TRUE` : Prisma.sql`o.id = ${args.orgId}`;
  return prisma.$transaction(async (tx) => {
    if (args.apply) {
      await tx.$queryRaw`SELECT 1 FROM "org_stamp_usage" AS u JOIN "organisation" AS o ON o.id = u."orgId" WHERE ${orgFilter} FOR UPDATE OF u`;
    }
    const rows = await tx.$queryRaw<Array<{ orgId: string; slug: string; recorded: bigint; stored: bigint }>>`
      SELECT o.id AS "orgId", o.slug, COALESCE(u.bytes, 0)::BIGINT AS recorded, COALESCE(s.total, 0)::BIGINT AS stored
      FROM "organisation" AS o
      LEFT JOIN "org_stamp_usage" AS u ON u."orgId" = o.id
      LEFT JOIN (
        SELECT e."orgId", SUM(octet_length(f.meta ->> 'stampImageBase64'))::BIGINT AS total
        FROM "field" AS f
        JOIN "envelope" AS e ON e.id = f."envelopeId"
        WHERE jsonb_typeof(f.meta) = 'object' AND jsonb_typeof(f.meta -> 'stampImageBase64') = 'string'
        GROUP BY e."orgId"
      ) AS s ON s."orgId" = o.id
      WHERE ${orgFilter} AND (u."orgId" IS NOT NULL OR s.total IS NOT NULL)
      ORDER BY o.slug`;
    const counts = rows.map((r) => ({ orgId: r.orgId, slug: r.slug, recorded: Number(r.recorded), stored: Number(r.stored) }));
    if (args.apply) {
      for (const c of counts) {
        if (c.recorded === c.stored) continue;
        await tx.$executeRaw`
          INSERT INTO "org_stamp_usage" ("orgId", "bytes") VALUES (${c.orgId}, ${c.stored}::BIGINT)
          ON CONFLICT ("orgId") DO UPDATE SET "bytes" = EXCLUDED."bytes"`;
      }
    }
    return counts;
  }, { timeout: 120_000 });
}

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
