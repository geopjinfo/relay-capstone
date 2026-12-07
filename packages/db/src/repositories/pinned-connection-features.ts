import { sql, type RawBuilder } from 'kysely';

/**
 * A run's required features plus what its pinned OAuth2 connection versions need (REQ-466):
 * `oauth2_connections` for client credentials, `oauth2_consent` for an authorization-code grant.
 * Distinct and sorted by code point as the engine sorts them, so equal needs compare equal. The
 * pin map holds only versions, so the types are read here, in the insert itself, from the very
 * versions it pins: versions never change, so nothing can race.
 */
export function withPinnedConnectionFeatures(
  features: readonly string[],
  pins: RawBuilder<unknown>,
  workspaceId: RawBuilder<unknown>,
): RawBuilder<string[]> {
  return sql<string[]>`ARRAY(
    SELECT f FROM (SELECT DISTINCT unnest(${[...features]}::text[] || ARRAY(
      SELECT CASE cv.type WHEN 'oauth2_client_credentials' THEN 'oauth2_connections'
                          ELSE 'oauth2_consent' END
      FROM jsonb_each_text(${pins}) p
      JOIN connection_versions cv
        ON cv.workspace_id = ${workspaceId} AND cv.name = p.key AND cv.version = p.value::integer
      WHERE cv.type IN ('oauth2_client_credentials', 'oauth2_authorization_code')
    )) AS f) d ORDER BY f COLLATE "C"
  )`;
}
