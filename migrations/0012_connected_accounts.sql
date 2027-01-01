-- phase: expand
-- A person's Twitch, Kick or YouTube account, connected once with the platform's own sign-in (server/accounts):
-- one a platform. Tokens are sealed as destination keys are (AES-256-GCM, OPENRE_SECRETS_KEY) and never returned;
-- generation goes up on every connect, so a renewal that started before it cannot write the old tokens back.
CREATE TABLE IF NOT EXISTS connected_accounts (
    owner_subject text COLLATE "C" NOT NULL,
    platform text COLLATE "C" NOT NULL CHECK (platform IN ('twitch', 'kick', 'youtube')),
    account_id text COLLATE "C" NOT NULL,
    login text COLLATE "C",
    name text,
    scopes text COLLATE "C" NOT NULL DEFAULT '',
    access_enc text,
    refresh_enc text,
    expires_at bigint,
    state text COLLATE "C" NOT NULL DEFAULT 'connected' CHECK (state IN ('connected', 'connect_again')),
    error text,
    source text COLLATE "C" NOT NULL DEFAULT 'openre' CHECK (source IN ('openre', 'live')),
    generation bigint NOT NULL DEFAULT 1,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    PRIMARY KEY (owner_subject, platform)
);
