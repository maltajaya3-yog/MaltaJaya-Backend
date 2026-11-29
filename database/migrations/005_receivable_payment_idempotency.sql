BEGIN;

ALTER TABLE receivable_entries
    ADD COLUMN IF NOT EXISTS request_fingerprint CHAR(64);

COMMIT;
