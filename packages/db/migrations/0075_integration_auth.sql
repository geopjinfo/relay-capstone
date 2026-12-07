-- Up Migration
-- REQ-494 part two, D-1512. What the builder needs from an import: each operation's tags and
-- security alternatives, and the version's security schemes mapped to connection types. A version
-- imported before this has no schemes recorded (NULL), so the api reports its auth as unknown
-- rather than as needing none. Schemes are a list of {name, scheme}, because a jsonb object does
-- not keep the spec's key order. Constant defaults make every ADD COLUMN catalog-only; each CHECK
-- scans its table once under the lock, and only admin imports write these tables.
SET lock_timeout = '5s';

ALTER TABLE integration_versions
  ADD COLUMN auth_schemes jsonb
    CONSTRAINT integration_versions_auth_schemes_check
      CHECK (auth_schemes IS NULL OR jsonb_typeof(auth_schemes) = 'array');

ALTER TABLE integration_operations
  ADD COLUMN tags text[] NOT NULL DEFAULT '{}'
    CONSTRAINT integration_operations_tags_check
      CHECK (array_position(tags, NULL) IS NULL AND cardinality(tags) <= 20),
  -- An array of alternatives, or JSON null when the operation needs auth no kept scheme carries.
  ADD COLUMN security jsonb NOT NULL DEFAULT '[]'
    CONSTRAINT integration_operations_security_check
      CHECK (jsonb_typeof(security) IN ('array', 'null'));
