-- phase: expand
-- zap.stream as a destination of its own (so far it was saved as custom): its channel_ref is the stream's Nostr naddr,
-- so its chat can join the one chat (server/chat/zapstream.js). 'rumble' is in the list too, so this runs the same after
-- 0027 (Rumble) or without it. Widening the check only adds: an older worker reads every row it read before, and sends
-- a zap-stream row as any server.
ALTER TABLE destinations DROP CONSTRAINT IF EXISTS destinations_platform_check;
ALTER TABLE destinations ADD CONSTRAINT destinations_platform_check
    CHECK (platform IN ('youtube', 'twitch', 'kick', 'custom', 'robotstreamer', 'owncast', 'peertube', 'goodgame', 'rumble', 'zap-stream'));
