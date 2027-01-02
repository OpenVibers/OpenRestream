-- phase: expand
-- Who came from where (server/audience.js, OPENRE_AUDIENCE, off by default). Counts only: no name, no text.
-- A row a live session, place ('openvibe' or a destination's platform) and minute (ms, its start): the place's viewers
-- (null when the place did not say, with why), the chat lines read there, the people whose first line of the session
-- came in that minute, how many of those wrote in the stream's chat in the 30 days before, and the paid lines.
CREATE TABLE IF NOT EXISTS audience_minutes (
    session_id text COLLATE "C" NOT NULL REFERENCES ingest_sessions(id) ON DELETE CASCADE,
    place text COLLATE "C" NOT NULL,
    minute bigint NOT NULL,
    viewers integer CHECK (viewers >= 0),
    why text COLLATE "C",
    lines integer NOT NULL DEFAULT 0,
    people integer NOT NULL DEFAULT 0,
    came_back integer NOT NULL DEFAULT 0,
    paid integer NOT NULL DEFAULT 0,
    PRIMARY KEY (session_id, place, minute)
);
-- "Wrote before": a keyed hash of the stream, the platform and the writer's id there (the key never stored), with the
-- last session they wrote in and when; deleted 30 days after that.
CREATE TABLE IF NOT EXISTS audience_writers (
    stream_id text COLLATE "C" NOT NULL REFERENCES stream_definitions(id) ON DELETE CASCADE,
    writer_key text COLLATE "C" NOT NULL,
    session_id text COLLATE "C" NOT NULL,
    seen_at bigint NOT NULL,
    PRIMARY KEY (stream_id, writer_key)
);
CREATE INDEX IF NOT EXISTS audience_writers_seen_idx ON audience_writers (seen_at);
