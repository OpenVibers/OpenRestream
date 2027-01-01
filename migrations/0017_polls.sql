-- phase: expand
-- Everybody plays (server/polls.js, OPENRE_POLLS, off by default): one question a stream, counted from every chat and
-- from OpenVibe's button. A vote row says who (usr_… when the person is known, else "<platform>:<their id>") only
-- while the poll runs: at its end the counts are kept in result and the votes are deleted.
CREATE TABLE IF NOT EXISTS polls (
    id text COLLATE "C" PRIMARY KEY,
    stream_id text COLLATE "C" NOT NULL REFERENCES stream_definitions(id),
    question text NOT NULL,
    options text NOT NULL,
    state text COLLATE "C" NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'ended')),
    result text,
    created_by text COLLATE "C",
    created_at bigint NOT NULL,
    ends_at bigint NOT NULL,
    ended_at bigint
);
CREATE UNIQUE INDEX IF NOT EXISTS polls_one_open_idx ON polls (stream_id) WHERE state = 'open';
CREATE TABLE IF NOT EXISTS poll_votes (
    poll_id text COLLATE "C" NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
    voter text COLLATE "C" NOT NULL,
    choice integer NOT NULL,
    platform text COLLATE "C" NOT NULL,
    at bigint NOT NULL,
    PRIMARY KEY (poll_id, voter)
);
-- A Twitch or Kick viewer who connected that account to OpenVibe counts as their usr_… (one person, one vote).
CREATE INDEX IF NOT EXISTS connected_accounts_account_idx ON connected_accounts (platform, account_id);
