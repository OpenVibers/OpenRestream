-- phase: expand
-- Per-destination viewer counts (12-16, the owner: viewers by destination): the platform channel a
-- destination feeds (Twitch login, Kick slug, YouTube channel id), so its live viewer count can be asked
-- of the platform. Nullable text, no backfill: destinations created before this have no known channel
-- and answer no count (viewers:null, reason no_channel) rather than a guessed one.
ALTER TABLE destinations ADD COLUMN IF NOT EXISTS channel_ref text COLLATE "C";
