-- phase: expand
-- TwitCasting as a destination of its own (so far it was saved as custom): its channel_ref is the streamer's user id
-- (twitcasting.tv/<id>), so its chat can join the one chat (server/chat/twitcasting.js). The list is 0029's (Rumble,
-- zap.stream) and twitcasting: each migration writes the whole check again, so it names every platform allowed before
-- it (test/platform-check.test.js). Widening the check only adds: an older worker reads every row it read before, and
-- sends a twitcasting row as any server.
ALTER TABLE destinations DROP CONSTRAINT IF EXISTS destinations_platform_check;
ALTER TABLE destinations ADD CONSTRAINT destinations_platform_check
    CHECK (platform IN ('youtube', 'twitch', 'kick', 'custom', 'robotstreamer', 'owncast', 'peertube', 'goodgame', 'rumble', 'zap-stream', 'twitcasting'));
