-- phase: expand
-- Owncast as a destination of its own (the owner, 2027-01-01, "the open web too"): so far it was saved as custom. Its
-- channel_ref is the Owncast server's web address (https://…), so its chat can join the one chat (server/chat/owncast.js).
-- Widening the check only adds: an older worker reads every row it read before, and sends an owncast row as any server.
ALTER TABLE destinations DROP CONSTRAINT IF EXISTS destinations_platform_check;
ALTER TABLE destinations ADD CONSTRAINT destinations_platform_check
    CHECK (platform IN ('youtube', 'twitch', 'kick', 'custom', 'robotstreamer', 'owncast'));
