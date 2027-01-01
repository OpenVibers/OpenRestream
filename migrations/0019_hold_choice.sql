-- phase: expand
-- The stream that never drops, as the streamer chooses it (01-01): how long a stream whose source is lost stays on the
-- "Back in a moment" card (0: not at all, the stream ends; 2, 5, 15 or 60 minutes; 5 to begin with) and the card's two
-- colours (#rrggbb; NULL: OpenRestream's own calm ones). The RTMP worker reads them each time a source connects.
ALTER TABLE stream_definitions ADD COLUMN IF NOT EXISTS hold_minutes integer NOT NULL DEFAULT 5 CHECK (hold_minutes IN (0, 2, 5, 15, 60));
ALTER TABLE stream_definitions ADD COLUMN IF NOT EXISTS hold_background text CHECK (hold_background ~ '^#[0-9a-f]{6}$');
ALTER TABLE stream_definitions ADD COLUMN IF NOT EXISTS hold_text text CHECK (hold_text ~ '^#[0-9a-f]{6}$');
