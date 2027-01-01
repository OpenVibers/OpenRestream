-- phase: expand
-- Account export and deletion (server/account-data.js, openvibe-sdk/account-data): the ledger of Network's requests, so a
-- redelivered deletion never erases twice and a confirmation that failed is sent again. One row a request: its id, the
-- person, the counts, and when the part or the confirmation went to Network. ACCOUNT_DATA_SCHEMA of openvibe-sdk.
CREATE TABLE IF NOT EXISTS account_data_events (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    subject TEXT NOT NULL,
    outcome JSONB,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    sent_at TIMESTAMPTZ
);
