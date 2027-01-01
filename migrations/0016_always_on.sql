-- phase: expand
-- Always on (the owner, 2027-01-01: "a channel that plays its best when nobody is live"): a stream's rerun plan, as the
-- JSON server/always-on.js checks (on, the recordings chosen, the hours, the time zone). No row: always on is off.
CREATE TABLE IF NOT EXISTS always_on_plans (
    definition_id text COLLATE "C" PRIMARY KEY REFERENCES stream_definitions(id) ON DELETE CASCADE,
    plan text COLLATE "C" NOT NULL,
    updated_at bigint NOT NULL
);
