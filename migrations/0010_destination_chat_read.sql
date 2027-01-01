-- phase: expand
-- The chat of a destination's platform channel is read only when its owner says so (server/chat/relay.js).
-- Off for every existing destination: nobody's chat is read because of this deploy.
ALTER TABLE destinations ADD COLUMN IF NOT EXISTS chat_read bigint NOT NULL DEFAULT 0;
