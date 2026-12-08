-- Up Migration
-- REQ-422: a route version may let its answers be kept and served again for an identical call.
-- A constant default on a new column is catalog-only on Postgres 11 and later: no scan, no
-- rewrite. The existing table grants cover the new column.
SET LOCAL lock_timeout = '5s';

ALTER TABLE prism.workspace_routes ADD COLUMN cache boolean NOT NULL DEFAULT false;
