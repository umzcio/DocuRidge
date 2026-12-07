-- A document's name (`envelope_item.title`) is held to 255 characters
-- (src/lib/envelopes/document-title.ts): every request for an envelope reads
-- it (its page, its document route, the signing page, the API). The builder
-- and `addEnvelopeFile` refuse a longer one; this CHECK holds every other
-- writer to it as well, the paths that copy a stored name (clone, saving and
-- using a template) included.
--
-- A name stored before is cut to its first 255 characters, so none is read
-- whole again. Only the name shown changes: a sealed document keeps the name
-- its manifest recorded, no audit event or binding holds a document's name,
-- and an envelope in flight is sealed under the shortened one. A file name
-- is at most 255 characters, so only a name the builder never sent is cut.
-- Running it again changes nothing.
UPDATE "envelope_item" SET "title" = left("title", 255) WHERE char_length("title") > 255;

ALTER TABLE "envelope_item" DROP CONSTRAINT IF EXISTS "envelope_item_title_length";
ALTER TABLE "envelope_item" ADD CONSTRAINT "envelope_item_title_length" CHECK (char_length("title") <= 255);
