-- phase: expand
-- If a person's machine goes away, OpenVibe's server takes over (the owner's design, 2027-01-01): own_fallback on (the
-- default) lets the coordinator give a where: own stream's waiting places, the first OPENRE_MAX_DESTINATIONS in their
-- order, to our restream workers once none of the owner's machines is ready; off, they wait for the machine as before.
-- taken_at marks an output our server took: it stays there until its session ends, and no machine is given it again.
-- Both only add: an older release reads every row it read before (it never takes over, and never looks at taken_at).
ALTER TABLE stream_definitions ADD COLUMN IF NOT EXISTS own_fallback bigint NOT NULL DEFAULT 1 CHECK (own_fallback IN (0, 1));
ALTER TABLE outputs ADD COLUMN IF NOT EXISTS taken_at bigint;
