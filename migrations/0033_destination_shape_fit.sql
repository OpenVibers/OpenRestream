-- phase: expand
-- Each place's picture in its own shape (the one system, idea 6): besides where the crop sits across (crop_x), where it
-- sits from the top (crop_y, 0 to 100, null the middle) for a source taller than the shape, and how the picture fills
-- it: 'crop' (cut, as before) or 'blurred_sides' (the whole picture over its own blurred copy). Only adds: every row
-- keeps 'crop' and the middle, and an older worker that does not read the columns cuts as it always did.
ALTER TABLE destinations ADD COLUMN IF NOT EXISTS shape_fit text COLLATE "C" NOT NULL DEFAULT 'crop';
ALTER TABLE destinations ADD COLUMN IF NOT EXISTS crop_y bigint;

-- Another fit or height is a new destination configuration, like a new shape (0014).
CREATE OR REPLACE FUNCTION openre_destination_delivery_generation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF ROW(NEW.definition_id, NEW.platform, NEW.channel_ref, NEW.server_url, NEW.stream_key_enc,
           NEW.srt_passphrase_enc, NEW.srt_latency_ms, NEW.enabled, NEW.hold_reason,
           NEW.quality_preset, NEW.custom_video_bitrate, NEW.custom_audio_bitrate, NEW.custom_fps, NEW.custom_encoder_preset,
           NEW.shape, NEW.crop_x, NEW.shape_fit, NEW.crop_y)
       IS DISTINCT FROM
       ROW(OLD.definition_id, OLD.platform, OLD.channel_ref, OLD.server_url, OLD.stream_key_enc,
           OLD.srt_passphrase_enc, OLD.srt_latency_ms, OLD.enabled, OLD.hold_reason,
           OLD.quality_preset, OLD.custom_video_bitrate, OLD.custom_audio_bitrate, OLD.custom_fps, OLD.custom_encoder_preset,
           OLD.shape, OLD.crop_x, OLD.shape_fit, OLD.crop_y) THEN
        NEW.delivery_generation := OLD.delivery_generation + 1;
    END IF;
    RETURN NEW;
END;
$$;
