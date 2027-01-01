-- phase: expand
-- A person's own machine (OpenVibe.Link) carries their restreams (the owner, 2027-01-01). A stream says where its
-- outputs run: 'server' (OpenRestream's restream workers, at most OPENRE_MAX_DESTINATIONS places, as before) or 'own'
-- (the owner's machines, kind 'restream-own'). A machine worker names its person (owner_subject, from the Link's
-- Network node token), the Link it is (link_id) and the X25519 key its stream keys are sealed to for this run.
ALTER TABLE stream_definitions ADD COLUMN IF NOT EXISTS run_where text NOT NULL DEFAULT 'server' CHECK (run_where IN ('server', 'own'));
ALTER TABLE workers ADD COLUMN IF NOT EXISTS owner_subject text COLLATE "C";
ALTER TABLE workers ADD COLUMN IF NOT EXISTS link_id text COLLATE "C";
ALTER TABLE workers ADD COLUMN IF NOT EXISTS seal_key text;
CREATE INDEX IF NOT EXISTS workers_owner_idx ON workers (owner_subject, state) WHERE owner_subject IS NOT NULL;
