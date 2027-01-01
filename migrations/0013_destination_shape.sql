-- phase: expand
-- The right version for each place (01-01, the owner): each destination gets its picture as it is, upright 9:16
-- (TikTok, Shorts, Reels) or square, cut from the one feed where the streamer placed the crop (crop_x: 0 the left
-- edge, 100 the right, null the middle). The store checks the values, not a constraint, so a later shape only adds.
-- Rows before this keep 'as_is', and an older worker that does not read the columns sends them as it always did.
-- Numbered 0013: open pull requests hold 0010 to 0012.
ALTER TABLE destinations ADD COLUMN IF NOT EXISTS shape text COLLATE "C" NOT NULL DEFAULT 'as_is';
ALTER TABLE destinations ADD COLUMN IF NOT EXISTS crop_x bigint;

-- A new shape or crop is a new destination configuration, like a new quality (0009).
CREATE OR REPLACE FUNCTION openre_destination_delivery_generation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF ROW(NEW.definition_id, NEW.platform, NEW.channel_ref, NEW.server_url, NEW.stream_key_enc,
           NEW.srt_passphrase_enc, NEW.srt_latency_ms, NEW.enabled, NEW.hold_reason,
           NEW.quality_preset, NEW.custom_video_bitrate, NEW.custom_audio_bitrate, NEW.custom_fps, NEW.custom_encoder_preset,
           NEW.shape, NEW.crop_x)
       IS DISTINCT FROM
       ROW(OLD.definition_id, OLD.platform, OLD.channel_ref, OLD.server_url, OLD.stream_key_enc,
           OLD.srt_passphrase_enc, OLD.srt_latency_ms, OLD.enabled, OLD.hold_reason,
           OLD.quality_preset, OLD.custom_video_bitrate, OLD.custom_audio_bitrate, OLD.custom_fps, OLD.custom_encoder_preset,
           OLD.shape, OLD.crop_x) THEN
        NEW.delivery_generation := OLD.delivery_generation + 1;
    END IF;
    RETURN NEW;
END;
$$;
