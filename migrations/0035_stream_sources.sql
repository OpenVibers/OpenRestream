-- phase: expand
-- Anything in (server/sources.js, docs/anything-in.md): an address OpenRestream pulls a stream's picture from itself.
-- url_enc is the whole address sealed as destination keys are (AES-256-GCM, OPENRE_SECRETS_KEY): a login in it
-- (user:pass@) or a token in its query is never in a column, an answer or a log; url_shown is the address without
-- them. wanted: started by hand until it is stopped. session_id: the session it last ran as. kind has no CHECK, so a
-- later kind needs no migration. Only adds: an older worker never reads it.
CREATE TABLE IF NOT EXISTS stream_sources (
    id            text COLLATE "C" PRIMARY KEY,
    definition_id text COLLATE "C" NOT NULL REFERENCES stream_definitions(id) ON DELETE CASCADE,
    kind          text COLLATE "C" NOT NULL,
    name          text NOT NULL,
    url_enc       text NOT NULL,
    url_shown     text NOT NULL,
    has_login     bigint NOT NULL DEFAULT 0,
    auto          text COLLATE "C" NOT NULL DEFAULT 'manual' CHECK (auto IN ('manual', 'when_nobody_is_live')),
    wanted        bigint NOT NULL DEFAULT 0,
    session_id    text COLLATE "C",
    last_error    text,
    created_at    bigint NOT NULL,
    updated_at    bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stream_sources_definition ON stream_sources(definition_id);
