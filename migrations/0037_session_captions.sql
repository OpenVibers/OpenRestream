-- phase: expand
-- Captions from the session (server/captions/lines.js, docs/captions.md, OPENRE_CAPTIONS, off by default): the lines
-- OpenVibe.Live sends for a live session (PUT /api/v1/sessions/:id/captions), kept one minute for the restream worker
-- to put on the places that take captions, then deleted. id is the order they came in (the worker's cursor); at is
-- when the words were said (ms). One line a session, language and time: the same line sent again is kept once. Only
-- adds: an older worker never reads it.
CREATE TABLE IF NOT EXISTS session_captions (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    session_id text COLLATE "C" NOT NULL REFERENCES ingest_sessions(id) ON DELETE CASCADE,
    lang       text COLLATE "C" NOT NULL,
    at         bigint NOT NULL,
    text       text NOT NULL,
    kept_at    bigint NOT NULL,
    UNIQUE (session_id, lang, at)
);
CREATE INDEX IF NOT EXISTS session_captions_kept_idx ON session_captions (kept_at);
