-- phase: expand
-- Who came from where over the days (server/audience-days.js, OPENRE_AUDIENCE, off by default): a writer is one person
-- in the 30 days, not one a stream. audience_writers already keeps one row a writer of a stream (the keyed hash of
-- stream + platform + their id there); it now says the place that hash is of ('twitch', 'kick', …: the platform, never a
-- name or an id) and when they last came back (their first line of a session found a line of theirs in the 30 days
-- before), so the days count each writer once per place, and "wrote before" once.
-- Only adds: a row written before has no place (null) and stays so until its writer writes in another session; the
-- days answer then says people null with why for the places that could be theirs, never a guess.
ALTER TABLE audience_writers ADD COLUMN IF NOT EXISTS place text COLLATE "C";
ALTER TABLE audience_writers ADD COLUMN IF NOT EXISTS came_back_at bigint;
