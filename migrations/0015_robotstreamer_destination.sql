-- phase: expand
-- RobotStreamer as a destination (01-01, the owner): a robot (channel_ref holds its id, stream_key_enc its
-- RobotStreamer token, sealed as every key) is one more platform. checked_at: when RobotStreamer last accepted
-- this robot id and token (null: never checked, a draft). Nothing else of RobotStreamer is kept: no chat, no
-- names, no viewers. Widening the check only adds: an older worker reads every row it read before.
ALTER TABLE destinations DROP CONSTRAINT IF EXISTS destinations_platform_check;
ALTER TABLE destinations ADD CONSTRAINT destinations_platform_check
    CHECK (platform IN ('youtube', 'twitch', 'kick', 'custom', 'robotstreamer'));
ALTER TABLE destinations ADD COLUMN IF NOT EXISTS checked_at bigint;
