-- Up Migration
-- REQ-480, D-1265. Each connection version records what its target does with a repeated
-- Idempotency-Key, as an admin declared it: honoured, not_honoured or unknown. Versions are never
-- rewritten, so a change is a new version, like origins. The constant default makes the column a
-- catalog-only change; the CHECK scans the existing rows once, and the table holds a handful.
SET lock_timeout = '5s';

ALTER TABLE connection_versions
  ADD COLUMN idempotency text NOT NULL DEFAULT 'unknown'
    CONSTRAINT connection_versions_idempotency_check
      CHECK (idempotency IN ('honoured', 'not_honoured', 'unknown'));
