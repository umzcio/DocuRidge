-- The STAMP image bytes each organisation has written (the stored base64 in
-- `field.meta.stampImageBase64`, every copy counted), held to
-- ORG_STAMP_IMAGE_MAX_BYTES by src/lib/envelopes/stamp-budget.ts.
-- Additive: a new table; no existing table is altered.
CREATE TABLE IF NOT EXISTS "org_stamp_usage" (
    "orgId" TEXT NOT NULL,
    "bytes" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "org_stamp_usage_pkey" PRIMARY KEY ("orgId"),
    CONSTRAINT "org_stamp_usage_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- Start each organisation at what it already stores, so the budget counts
-- the stamps written before it. An organisation already listed is left
-- alone: running it again changes nothing.
INSERT INTO "org_stamp_usage" ("orgId", "bytes")
SELECT e."orgId", SUM(octet_length(f.meta ->> 'stampImageBase64'))::BIGINT
FROM "field" AS f
JOIN "envelope" AS e ON e.id = f."envelopeId"
WHERE jsonb_typeof(f.meta) = 'object' AND jsonb_typeof(f.meta -> 'stampImageBase64') = 'string'
GROUP BY e."orgId"
ON CONFLICT ("orgId") DO NOTHING;
