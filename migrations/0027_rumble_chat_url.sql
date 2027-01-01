-- phase: expand
-- Rumble as a destination of its own (so far it was saved as custom), and its chat read through Rumble's Live Stream
-- API (server/chat/rumble.js): chat_url_enc is the private address the streamer made on rumble.com/account/livestream-api,
-- sealed like the stream key (it shows the streamer's followers and subs to whoever holds it). Both only add: an older
-- worker reads every row it read before, and sends a rumble row as any server.
ALTER TABLE destinations DROP CONSTRAINT IF EXISTS destinations_platform_check;
ALTER TABLE destinations ADD CONSTRAINT destinations_platform_check
    CHECK (platform IN ('youtube', 'twitch', 'kick', 'custom', 'robotstreamer', 'owncast', 'peertube', 'goodgame', 'rumble'));
ALTER TABLE destinations ADD COLUMN IF NOT EXISTS chat_url_enc text;
