-- Up Migration
-- REQ-570 part two: the request log says which calls the replay store answered. A constant
-- default, so this is a catalog-only change that neither scans nor rewrites the table.
SET LOCAL lock_timeout = '5s';

ALTER TABLE prism.requests ADD COLUMN replayed boolean NOT NULL DEFAULT false;
