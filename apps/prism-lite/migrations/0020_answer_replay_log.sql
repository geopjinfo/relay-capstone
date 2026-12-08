-- Up Migration
-- REQ-570 part two: the request log says which calls the replay store answered, and a replay
-- entry keeps the route version that produced it. Both are catalog-only changes: a constant
-- default and a nullable column with no default or check, so neither scans or rewrites its table.
SET LOCAL lock_timeout = '5s';

ALTER TABLE prism.requests ADD COLUMN replayed boolean NOT NULL DEFAULT false;

ALTER TABLE prism.cache ADD COLUMN route_version integer;
