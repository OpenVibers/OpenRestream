-- phase: expand
-- An output may be reused for another worker, another Start, or a new destination configuration.
-- Existing rows have no receipt: nothing is inferred from the legacy state/progress columns.
ALTER TABLE destinations ADD COLUMN delivery_generation bigint NOT NULL DEFAULT 1;
ALTER TABLE outputs ADD COLUMN delivery_epoch bigint NOT NULL DEFAULT 1;

CREATE TABLE output_delivery_receipts (
    output_id text COLLATE "C" PRIMARY KEY REFERENCES outputs(id) ON DELETE CASCADE,
    session_id text COLLATE "C" NOT NULL,
    output_epoch bigint NOT NULL,
    destination_id text COLLATE "C" NOT NULL,
    destination_generation bigint NOT NULL,
    worker_id text COLLATE "C" NOT NULL,
    worker_generation bigint NOT NULL,
    attempt_id text COLLATE "C" NOT NULL,
    platform text COLLATE "C" NOT NULL,
    channel_ref text COLLATE "C",
    acknowledged_at bigint
);

-- Fence writes from both new and old control-plane processes during a rolling deploy.
CREATE FUNCTION openre_destination_delivery_generation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF ROW(NEW.definition_id, NEW.platform, NEW.channel_ref, NEW.server_url, NEW.stream_key_enc,
           NEW.srt_passphrase_enc, NEW.srt_latency_ms, NEW.enabled, NEW.hold_reason,
           NEW.quality_preset, NEW.custom_video_bitrate, NEW.custom_audio_bitrate, NEW.custom_fps, NEW.custom_encoder_preset)
       IS DISTINCT FROM
       ROW(OLD.definition_id, OLD.platform, OLD.channel_ref, OLD.server_url, OLD.stream_key_enc,
           OLD.srt_passphrase_enc, OLD.srt_latency_ms, OLD.enabled, OLD.hold_reason,
           OLD.quality_preset, OLD.custom_video_bitrate, OLD.custom_audio_bitrate, OLD.custom_fps, OLD.custom_encoder_preset) THEN
        NEW.delivery_generation := OLD.delivery_generation + 1;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER openre_destination_delivery_generation BEFORE UPDATE ON destinations
    FOR EACH ROW EXECUTE FUNCTION openre_destination_delivery_generation();

CREATE FUNCTION openre_output_delivery_epoch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF ROW(NEW.session_id, NEW.destination_id, NEW.worker_id, NEW.worker_generation, NEW.desired) IS DISTINCT FROM
       ROW(OLD.session_id, OLD.destination_id, OLD.worker_id, OLD.worker_generation, OLD.desired)
       OR (NEW.state IS DISTINCT FROM OLD.state AND NEW.state IN ('pending', 'failed', 'stopped')) THEN
        NEW.delivery_epoch := OLD.delivery_epoch + 1;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER openre_output_delivery_epoch BEFORE UPDATE ON outputs
    FOR EACH ROW EXECUTE FUNCTION openre_output_delivery_epoch();
