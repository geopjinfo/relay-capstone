-- Up Migration
-- REQ-422 part three: a route version may let its temperature-0 answers come from the exact-match
-- cache when the caller asks too. A constant default is catalog-only: no scan, no rewrite, and
-- every existing version reads false, as it behaved. The existing table grants cover the column.
SET LOCAL lock_timeout = '5s';

ALTER TABLE prism.workspace_routes ADD COLUMN cache boolean NOT NULL DEFAULT false;
