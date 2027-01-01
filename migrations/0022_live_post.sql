-- phase: expand
-- The live post (server/live-post, OPENRE_LIVE_POST): one post when a stream goes live, on the person's Mastodon,
-- Bluesky or Nostr, edited or taken away at the end.
-- Our app on each Mastodon server, registered the first time somebody of that server connects.
CREATE TABLE IF NOT EXISTS live_post_apps (
    server            text COLLATE "C" PRIMARY KEY,
    client_id         text COLLATE "C" NOT NULL,
    client_secret_enc text NOT NULL,
    scopes            text COLLATE "C" NOT NULL,
    created_at        bigint NOT NULL
);
-- A person's place, one a kind. secret_enc is sealed as destination keys are (AES-256-GCM, OPENRE_SECRETS_KEY): Mastodon's
-- token, Bluesky's DPoP-bound tokens with their key, or our Nostr client key for their remote signer (never their own key).
-- Off until they switch it on (on_at: since when; only streams that go live after it are posted).
CREATE TABLE IF NOT EXISTS live_post_places (
    owner_subject text COLLATE "C" NOT NULL,
    place         text COLLATE "C" NOT NULL CHECK (place IN ('mastodon', 'bluesky', 'nostr')),
    server        text COLLATE "C",
    account_id    text COLLATE "C" NOT NULL,
    handle        text,
    name          text,
    secret_enc    text NOT NULL,
    state         text COLLATE "C" NOT NULL DEFAULT 'connected' CHECK (state IN ('connected', 'connect_again')),
    error         text,
    on_live       bigint NOT NULL DEFAULT 0,
    on_at         bigint,
    words         text,
    end_words     text,
    at_end        text COLLATE "C" NOT NULL DEFAULT 'edit' CHECK (at_end IN ('edit', 'delete', 'keep')),
    generation    bigint NOT NULL DEFAULT 1,
    created_at    bigint NOT NULL,
    updated_at    bigint NOT NULL,
    PRIMARY KEY (owner_subject, place)
);
-- One post a go-live (session) and place, never a second: the row is made before anything is sent.
-- account_id/account_server: the account it was sent as (the end is done as that account only). maybe_up: a send whose
-- answer never came, so the post may be up: it is ended like a post at the end.
CREATE TABLE IF NOT EXISTS live_posts (
    session_id    text COLLATE "C" NOT NULL REFERENCES ingest_sessions(id) ON DELETE CASCADE,
    place         text COLLATE "C" NOT NULL,
    owner_subject text COLLATE "C" NOT NULL,
    state         text COLLATE "C" NOT NULL CHECK (state IN ('waiting', 'posted', 'skipped', 'failed', 'ending', 'ended', 'removed', 'kept', 'end_failed')),
    account_id    text COLLATE "C",
    account_server text COLLATE "C",
    maybe_up      bigint NOT NULL DEFAULT 0,
    remote_id     text,
    remote_url    text,
    remote_media  text,
    error         text,
    tries         bigint NOT NULL DEFAULT 0,
    next_at       bigint NOT NULL,
    created_at    bigint NOT NULL,
    updated_at    bigint NOT NULL,
    PRIMARY KEY (session_id, place)
);
CREATE INDEX IF NOT EXISTS live_posts_due ON live_posts (next_at) WHERE state IN ('waiting', 'ending');
CREATE INDEX IF NOT EXISTS live_posts_owner ON live_posts (owner_subject, created_at);
