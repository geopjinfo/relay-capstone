-- Up Migration
-- REQ-493 part three, D-1295. A version imported from a URL records where it came from, without
-- the query or fragment (a signed link's token is never stored); null for a spec sent inline.
-- Adding a nullable column with no default is a catalog-only change, and the CHECK scans the
-- table once under the lock; it holds only admin imports.
SET lock_timeout = '5s';

ALTER TABLE integration_versions
  ADD COLUMN source_url text
    CONSTRAINT integration_versions_source_url_check
      CHECK (source_url IS NULL OR (char_length(source_url) <= 2048 AND source_url LIKE 'https://%'
        AND strpos(source_url, '?') = 0 AND strpos(source_url, '#') = 0));
