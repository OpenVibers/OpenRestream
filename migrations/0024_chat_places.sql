-- phase: expand
-- Chat places (server/chat/places.js): a Discord channel or a Telegram group a stream's one chat also writes in, at
-- most 5 a stream. secret_enc is sealed as destination keys are (AES-256-GCM, OPENRE_SECRETS_KEY, the same rotation):
-- Discord's webhook address or the streamer's own Telegram bot token; secret_hint is its last 4 characters at most.
-- room: Telegram's chat id or @name (Discord has none: the webhook is the channel). gone_at: the platform no longer
-- takes the secret, so nothing is written until a new one is pasted. Only adds: an older worker never reads it.
CREATE TABLE IF NOT EXISTS chat_places (
    id            text COLLATE "C" PRIMARY KEY,
    definition_id text COLLATE "C" NOT NULL REFERENCES stream_definitions(id) ON DELETE CASCADE,
    platform      text COLLATE "C" NOT NULL CHECK (platform IN ('discord', 'telegram')),
    name          text NOT NULL,
    enabled       bigint NOT NULL DEFAULT 0,
    room          text COLLATE "C",
    secret_enc    text NOT NULL,
    secret_hint   text COLLATE "C",
    gone_at       bigint,
    created_at    bigint NOT NULL,
    updated_at    bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_places_definition ON chat_places(definition_id);
