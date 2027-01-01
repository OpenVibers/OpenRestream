-- phase: expand
-- Other platforms' chat lines are written into a destination's channel only when its owner says so
-- (server/chat/relay-out.js, one chat everywhere). Off for every existing destination.
ALTER TABLE destinations ADD COLUMN IF NOT EXISTS chat_write bigint NOT NULL DEFAULT 0;
