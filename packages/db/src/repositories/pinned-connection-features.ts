import { sql, type RawBuilder } from 'kysely';

/**
 * A run's required features plus `oauth2_connections` when one of its pinned connection versions
 * is an oauth2 type (REQ-466), distinct and sorted by code point as the engine sorts them, so
 * equal needs compare equal. The pin map holds only versions, so the types are read here, in the
 * insert itself, from the very versions it pins: versions never change, so nothing can race.
 */
export function withPinnedConnectionFeatures(
  features: readonly string[],
  pins: RawBuilder<unknown>,
  workspaceId: RawBuilder<unknown>,
): RawBuilder<string[]> {
  return sql<string[]>`ARRAY(
    SELECT f FROM (SELECT DISTINCT unnest(${[...features]}::text[] || CASE WHEN EXISTS (
      SELECT 1 FROM jsonb_each_text(${pins}) p
      JOIN connection_versions cv
        ON cv.workspace_id = ${workspaceId} AND cv.name = p.key AND cv.version = p.value::integer
      WHERE cv.type = 'oauth2_client_credentials'
    ) THEN ARRAY['oauth2_connections'] ELSE ARRAY[]::text[] END) AS f) d ORDER BY f COLLATE "C"
  )`;
}
