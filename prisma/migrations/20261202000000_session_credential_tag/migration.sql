-- A session is tied to the password it was created under: `credentialTag`
-- is the SHA-256 (hex) of the account's `passwordHash` at that moment (of ''
-- for an account with none, such as an SSO account), and a session whose tag
-- no longer matches the account's current password is not accepted
-- (src/lib/auth/session.ts). Additive: a nullable column, no rewrite of the
-- table.
ALTER TABLE "session" ADD COLUMN IF NOT EXISTS "credentialTag" TEXT;

-- Sessions that exist when this runs are tied to their account's password as
-- it is now, so nobody is signed out by the deploy and each of them ends with
-- the account's next password change. Only rows not tagged yet: running it
-- again changes nothing. A session still untagged after this (one an older
-- process created after it ran) is not accepted.
UPDATE "session" AS s
SET "credentialTag" = encode(sha256(convert_to(coalesce(u."passwordHash", ''), 'UTF8')), 'hex')
FROM "user" AS u
WHERE u.id = s."userId"
  AND s."credentialTag" IS NULL;
