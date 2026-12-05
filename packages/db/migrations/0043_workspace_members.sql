-- Up Migration
SET lock_timeout = '5s';

CREATE TABLE workspace_invites (
  workspace_id text NOT NULL REFERENCES workspaces (id),
  id           text NOT NULL,
  email        text NOT NULL CHECK (email = lower(email)),
  role         text NOT NULL CHECK (role IN ('owner', 'admin', 'editor', 'approver', 'viewer')),
  token_sha256 bytea NOT NULL CHECK (octet_length(token_sha256) = 32),
  expires_at   timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, email),
  UNIQUE (workspace_id, token_sha256)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON workspace_invites TO relay_api;
GRANT INSERT, DELETE ON workspace_memberships TO relay_api;
GRANT UPDATE (role, updated_at) ON workspace_memberships TO relay_api;

ALTER TABLE workspace_invites ENABLE ROW LEVEL SECURITY;
CREATE POLICY workspace_invites_api ON workspace_invites FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY workspace_invites_api_workspace ON workspace_invites AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

-- The API and operator tools take this workspace lock before writing. Direct SQL and
-- cascades also pass through this trigger, which must never wait for the advisory lock
-- while holding a row lock. An unlocked writer can retry its transaction on contention.
CREATE FUNCTION relay_keep_workspace_owner() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    IF NOT pg_try_advisory_xact_lock(hashtextextended('relay.members:' || OLD.workspace_id, 0)) THEN
      RAISE EXCEPTION 'Concurrent workspace membership change; retry the transaction' USING ERRCODE = '40001';
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    IF TG_OP = 'INSERT' OR NEW.workspace_id <> OLD.workspace_id THEN
      IF NOT pg_try_advisory_xact_lock(hashtextextended('relay.members:' || NEW.workspace_id, 0)) THEN
        RAISE EXCEPTION 'Concurrent workspace membership change; retry the transaction' USING ERRCODE = '40001';
      END IF;
    END IF;
  END IF;
  IF TG_OP = 'INSERT' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.role = 'owner' AND NEW.workspace_id = OLD.workspace_id THEN RETURN NEW; END IF;
  END IF;
  IF OLD.role = 'owner' AND NOT EXISTS (
    SELECT 1 FROM public.workspace_memberships
    WHERE workspace_id = OLD.workspace_id AND role = 'owner' AND user_id <> OLD.user_id
    FOR SHARE
  ) THEN
    RAISE EXCEPTION 'The last workspace owner cannot be removed or demoted' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER workspace_keep_owner
BEFORE INSERT OR UPDATE OR DELETE ON workspace_memberships
FOR EACH ROW EXECUTE FUNCTION relay_keep_workspace_owner();

-- Last, so the exclusive lock on the live sessions table is held for the shortest time.
-- Existing sessions have no verified-email evidence.
ALTER TABLE sessions ADD COLUMN verified_email text;
