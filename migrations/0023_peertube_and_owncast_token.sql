-- phase: expand
-- PeerTube as a destination of its own (so far it was saved as custom): its channel_ref is the live's public watch
-- address, so its chat (peertube-plugin-livechat) can join the one chat (server/chat/peertube.js). And Owncast answers
-- back: chat_token_enc is the access token the streamer made in Owncast's admin, sealed like the stream key, to write
-- the other chats' lines there (server/chat/writers.js). Both only add: an older worker reads every row it read before,
-- and sends a peertube row as any server.
ALTER TABLE destinations DROP CONSTRAINT IF EXISTS destinations_platform_check;
ALTER TABLE destinations ADD CONSTRAINT destinations_platform_check
    CHECK (platform IN ('youtube', 'twitch', 'kick', 'custom', 'robotstreamer', 'owncast', 'peertube'));
ALTER TABLE destinations ADD COLUMN IF NOT EXISTS chat_token_enc text;
