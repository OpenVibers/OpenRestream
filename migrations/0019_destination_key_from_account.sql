-- phase: expand
-- The stream key comes by itself (server/accounts/stream-keys.js, OPENRE_ACCOUNT_KEYS): a Twitch, Kick or YouTube
-- destination with no key typed gets its key from the owner's connected account at go-live, sealed in stream_key_enc
-- like a typed one. key_source 'account' marks such a key (NULL: typed, which always wins); key_session is the go-live
-- it was last fetched for (a new go-live fetches again); key_note says in plain words what the connection did not allow,
-- key_tried_at when. Only columns are added: an older worker reads the key as it always did.
ALTER TABLE destinations ADD COLUMN IF NOT EXISTS key_source text COLLATE "C";
ALTER TABLE destinations ADD COLUMN IF NOT EXISTS key_session text COLLATE "C";
ALTER TABLE destinations ADD COLUMN IF NOT EXISTS key_note text COLLATE "C";
ALTER TABLE destinations ADD COLUMN IF NOT EXISTS key_tried_at bigint;
