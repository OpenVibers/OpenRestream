-- phase: expand
-- Who came from where over the days (server/audience.js, OPENRE_AUDIENCE, off by default).
-- audience_channel: the last title and category a stream's owner sent with one title everywhere (PUT
-- /api/v1/streams/:id/channel-info), kept only while the switch is on; a stream has no other category.
CREATE TABLE IF NOT EXISTS audience_channel (
    stream_id text COLLATE "C" PRIMARY KEY REFERENCES stream_definitions(id) ON DELETE CASCADE,
    title text COLLATE "C",
    category text COLLATE "C",
    at bigint NOT NULL
);
-- audience_sessions: a session that was counted, with the title and category it ended with (the one above, else the
-- stream's own title), and when its totals went out as openre.session.audience (null: not yet).
CREATE TABLE IF NOT EXISTS audience_sessions (
    session_id text COLLATE "C" PRIMARY KEY REFERENCES ingest_sessions(id) ON DELETE CASCADE,
    stream_id text COLLATE "C" NOT NULL REFERENCES stream_definitions(id) ON DELETE CASCADE,
    title text COLLATE "C",
    category text COLLATE "C",
    told_at bigint
);
CREATE INDEX IF NOT EXISTS audience_sessions_stream_idx ON audience_sessions (stream_id);
CREATE INDEX IF NOT EXISTS audience_sessions_untold_idx ON audience_sessions (session_id) WHERE told_at IS NULL;
