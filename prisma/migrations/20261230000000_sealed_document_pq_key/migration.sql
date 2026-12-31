-- The ML-DSA-65 key that signed a sealed manifest beside the Ed25519 one
-- (manifest version 4). Empty for a document sealed before that. The signature
-- itself is in "manifestJson".
ALTER TABLE "sealed_document" ADD COLUMN "signedByPqKeyId" TEXT NOT NULL DEFAULT '';
