-- phase: expand
-- GoodGame as a destination of its own (so far it was saved as custom): its channel_ref is the channel's key
-- (goodgame.ru/<key>), so its chat can join the one chat (server/chat/goodgame.js). Widening the check only adds: an
-- older worker reads every row it read before, and sends a goodgame row as any server.
ALTER TABLE destinations DROP CONSTRAINT IF EXISTS destinations_platform_check;
ALTER TABLE destinations ADD CONSTRAINT destinations_platform_check
    CHECK (platform IN ('youtube', 'twitch', 'kick', 'custom', 'robotstreamer', 'owncast', 'peertube', 'goodgame'));
