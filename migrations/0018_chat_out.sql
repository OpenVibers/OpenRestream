-- phase: expand
-- The chat between openre-api and the session coordinator (server/chat/queue.js): the API and the coordinator meet in
-- the database only. chat_out holds what OpenVibe.Chat cleared or deleted (POST /api/v1/chat/lines) and the lines an app
-- writes in a stream's chats (POST /api/v1/streams/:id/chat) until the coordinator, which holds the platform writers,
-- takes them. A cleared line or a deletion is deleted as it is passed on; an app's line keeps its answer for ten
-- minutes at most. taken_at -1: the API stopped waiting before the coordinator took it, so it never goes out.
CREATE TABLE IF NOT EXISTS chat_out (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind       text NOT NULL,
    body       text NOT NULL,
    created_at bigint NOT NULL,
    taken_at   bigint,
    answer     text
);
CREATE INDEX IF NOT EXISTS chat_out_waiting ON chat_out (id) WHERE taken_at IS NULL;
CREATE INDEX IF NOT EXISTS chat_out_created ON chat_out (created_at);
-- What the stream page shows of each destination's chat (connected or not, lines a minute, last error), written by the
-- coordinator on each tick from the relay's own counts. No chat text.
CREATE TABLE IF NOT EXISTS chat_status (
    destination_id text PRIMARY KEY,
    stream_id      text NOT NULL,
    status         text NOT NULL,
    updated_at     bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_status_stream ON chat_status (stream_id);
