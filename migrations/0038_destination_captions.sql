-- phase: expand
-- Captions on the other platforms, step 3 (docs/captions.md, OPENRE_CAPTIONS, off by default): a switch a place, off for
-- every existing destination, and the language of the lines it gets (a BCP 47 tag; "en" takes "en-US" too). For
-- YouTube's http way, the broadcast's captions ingestion URL, sealed like the stream key (it is the stream's caption
-- key). Not a new delivery configuration: the picture and the address stay the same. Only adds: an older worker never
-- reads the columns and sends the place as it always did.
ALTER TABLE destinations ADD COLUMN IF NOT EXISTS captions bigint NOT NULL DEFAULT 0;
ALTER TABLE destinations ADD COLUMN IF NOT EXISTS captions_lang text COLLATE "C";
ALTER TABLE destinations ADD COLUMN IF NOT EXISTS captions_url_enc text;
