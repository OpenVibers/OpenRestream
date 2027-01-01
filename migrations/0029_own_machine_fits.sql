-- phase: expand
-- How many places a person's own machine carries by its own upload test (OpenVibe.Link's restream.Fits), as its last
-- heartbeat said; null until a heartbeat names it. Only adds: an older release reads every row it read before.
ALTER TABLE workers ADD COLUMN IF NOT EXISTS fits bigint CHECK (fits BETWEEN 0 AND 1000);
