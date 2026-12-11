-- Up Migration
-- Export my data (REQ-726 part three, D-2407). A signed-in person builds one JSON document of
-- what Relay holds about them, kept for 7 days and downloaded with their own session. The api
-- role holds no grant on the table: the owner's functions below build, list and read only the
-- caller's own exports, since the memberships and decisions they read span workspaces that RLS
-- would hide from the api.
--
-- Lock order: the per-user export advisory lock, before any row lock, then the user row (KEY
-- SHARE, so a deletion in between waits or wins first). Nothing else takes the advisory lock.
SET lock_timeout = '5s';

CREATE TABLE account_exports (
  id          text PRIMARY KEY,
  user_id     text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  document    jsonb NOT NULL,
  bytes       integer NOT NULL CHECK (bytes > 0),
  CHECK (expires_at > created_at)
);
CREATE INDEX account_exports_user_idx ON account_exports (user_id, created_at DESC);
CREATE INDEX account_exports_expires_idx ON account_exports (expires_at);

-- The emailed notice that an export is ready (no token: the link needs the person's session).
-- NOT VALID skips a scan of every settled row under the lock: the new set only adds a value, so
-- every existing row already passes, and new rows are checked as usual.
ALTER TABLE email_outbox DROP CONSTRAINT email_outbox_template_check;
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_template_check
  CHECK (template IN ('verify_email', 'reset_password', 'invite', 'data_export')) NOT VALID;

DO $$
BEGIN
  -- Builds and stores an export for an active user: 'created', 'not_found' for a missing or
  -- disabled user, or 'too_soon' while one was made in the last hour. Up to 100 lapsed exports,
  -- oldest first and anyone's, are deleted on the way; the api's sweep deletes the rest.
  EXECUTE format($f$
    CREATE FUNCTION relay_create_account_export(p_user text, p_id text)
      RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_doc jsonb;
      v_decisions jsonb;
      v_cap constant integer := 5000;
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtextextended('relay.account_export:' || p_user, 0));
      PERFORM 1 FROM users WHERE id = p_user AND disabled_at IS NULL FOR KEY SHARE;
      IF NOT FOUND THEN
        RETURN 'not_found';
      END IF;
      DELETE FROM account_exports WHERE id IN (
        SELECT id FROM account_exports WHERE expires_at <= now()
         ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED);
      PERFORM 1 FROM account_exports
        WHERE user_id = p_user AND created_at > now() - interval '1 hour';
      IF FOUND THEN
        RETURN 'too_soon';
      END IF;

      SELECT coalesce(jsonb_agg(d ORDER BY d.decided_at DESC, d.id), '[]'::jsonb) INTO v_decisions
        FROM (SELECT a.id, a.workspace_id, a.run_id, a.node_id, a.status, a.decided_via,
                     a.decided_role, a.comment, a.decided_at
                FROM approvals a
               WHERE a.decided_by_user_id = p_user
               ORDER BY a.decided_at DESC, a.id
               LIMIT v_cap + 1) d;

      SELECT jsonb_build_object(
        'format', 'relay.account_export',
        'version', 1,
        'generated_at', now(),
        'account', jsonb_build_object(
          'id', u.id, 'email', u.email, 'display_name', u.display_name,
          'email_verified_at', u.email_verified_at, 'created_at', u.created_at,
          'has_password', c.password_hash IS NOT NULL,
          'totp_enabled', coalesce(c.totp_secret IS NOT NULL OR c.totp_sealed IS NOT NULL, false)),
        'identities', (SELECT coalesce(jsonb_agg(jsonb_build_object(
            'issuer', i.issuer, 'email', i.email, 'linked_at', i.created_at)
            ORDER BY i.created_at, i.issuer), '[]'::jsonb)
          FROM user_identities i WHERE i.user_id = p_user),
        'terms_acceptances', (SELECT coalesce(jsonb_agg(jsonb_build_object(
            'terms_version', t.terms_version, 'context', t.context, 'accepted_at', t.accepted_at)
            ORDER BY t.accepted_at), '[]'::jsonb)
          FROM terms_acceptances t WHERE t.user_id = p_user),
        'orgs', (SELECT coalesce(jsonb_agg(jsonb_build_object(
            'org_id', o.id, 'name', o.name, 'slug', o.slug, 'role', m.role,
            'joined_at', m.created_at) ORDER BY m.created_at, o.id), '[]'::jsonb)
          FROM org_memberships m JOIN organizations o ON o.id = m.org_id
          WHERE m.user_id = p_user),
        'workspaces', (SELECT coalesce(jsonb_agg(jsonb_build_object(
            'workspace_id', w.id, 'org_id', w.org_id, 'name', w.name, 'slug', w.slug,
            'role', m.role, 'joined_at', m.created_at) ORDER BY m.created_at, w.id), '[]'::jsonb)
          FROM workspace_memberships m JOIN workspaces w ON w.id = m.workspace_id
          WHERE m.user_id = p_user),
        -- Key metadata only: the secret's hash never leaves the table.
        'api_keys', (SELECT coalesce(jsonb_agg(jsonb_build_object(
            'id', k.id, 'workspace_id', k.workspace_id, 'name', k.name, 'prefix', k.prefix,
            'scopes', to_jsonb(k.scopes), 'created_at', k.created_at,
            'expires_at', k.expires_at, 'revoked_at', k.revoked_at,
            'last_used_at', k.last_used_at) ORDER BY k.created_at, k.id), '[]'::jsonb)
          FROM api_keys k WHERE k.created_by_user_id = p_user),
        'sessions', (SELECT coalesce(jsonb_agg(jsonb_build_object(
            'method', s.method, 'created_at', s.created_at, 'last_seen_at', s.last_seen_at,
            'expires_at', s.expires_at, 'user_agent', s.user_agent)
            ORDER BY s.created_at), '[]'::jsonb)
          FROM sessions s WHERE s.user_id = p_user),
        'approval_decisions', (SELECT coalesce(jsonb_agg(e ORDER BY ord), '[]'::jsonb)
          FROM jsonb_array_elements(v_decisions) WITH ORDINALITY AS x(e, ord)
          WHERE ord <= v_cap),
        'approval_decisions_truncated', jsonb_array_length(v_decisions) > v_cap)
        INTO v_doc
        FROM users u LEFT JOIN user_credentials c ON c.user_id = u.id
       WHERE u.id = p_user;

      INSERT INTO account_exports (id, user_id, expires_at, document, bytes)
      VALUES (p_id, p_user, now() + interval '7 days', v_doc, octet_length(v_doc::text));
      RETURN 'created';
    END
    $body$
  $f$, current_schema());

  -- Lapsed exports, oldest first, up to p_limit; how many went. The api runs it every 10 minutes.
  EXECUTE format($f$
    CREATE FUNCTION relay_purge_account_exports(p_limit integer)
      RETURNS integer
      LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      WITH gone AS (
        DELETE FROM account_exports WHERE id IN (
          SELECT id FROM account_exports WHERE expires_at <= now()
           ORDER BY expires_at LIMIT greatest(p_limit, 0) FOR UPDATE SKIP LOCKED)
        RETURNING 1)
      SELECT count(*)::integer FROM gone
    $body$
  $f$, current_schema());

  -- The caller's exports that have not lapsed, newest first, without the documents. At most 20:
  -- one an hour could leave 168 in a week, and the page shows the latest.
  EXECUTE format($f$
    CREATE FUNCTION relay_account_exports(p_user text)
      RETURNS TABLE (id text, created_at timestamptz, expires_at timestamptz, bytes integer)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT e.id, e.created_at, e.expires_at, e.bytes
        FROM account_exports e
       WHERE e.user_id = p_user AND e.expires_at > now()
       ORDER BY e.created_at DESC, e.id
       LIMIT 20
    $body$
  $f$, current_schema());

  -- One of the caller's own exports that has not lapsed; no row for anyone else's.
  EXECUTE format($f$
    CREATE FUNCTION relay_account_export_document(p_user text, p_id text)
      RETURNS TABLE (document text, created_at timestamptz)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT e.document::text, e.created_at
        FROM account_exports e
       WHERE e.id = p_id AND e.user_id = p_user AND e.expires_at > now()
    $body$
  $f$, current_schema());
END
$$;

REVOKE ALL ON FUNCTION relay_create_account_export(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_purge_account_exports(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_account_exports(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_account_export_document(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_create_account_export(text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_purge_account_exports(integer) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_account_exports(text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_account_export_document(text, text) TO relay_api;
