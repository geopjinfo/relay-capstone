-- Up Migration
-- REQ-420: what every connection in a route version must offer (one data region, no retention),
-- as the save checked it. Null for a version saved without requirements and for every retired
-- one. A nullable column with no default or check: catalog-only, no scan, no rewrite; the
-- gateway parses it on every read instead. The existing table grants cover the new column.
SET LOCAL lock_timeout = '5s';

ALTER TABLE prism.workspace_routes ADD COLUMN requires jsonb;
