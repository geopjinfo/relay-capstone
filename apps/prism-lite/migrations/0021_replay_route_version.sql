-- Up Migration
-- REQ-570 part two: a replay entry keeps the route version that produced it. Its own migration,
-- so the lock on prism.requests in 0020 is never held while this one waits on prism.cache. A
-- nullable column with no default or check: catalog-only, no scan, no rewrite.
SET LOCAL lock_timeout = '5s';

ALTER TABLE prism.cache ADD COLUMN route_version integer;
