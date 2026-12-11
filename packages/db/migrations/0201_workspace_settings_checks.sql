-- Up Migration
-- Install workspace_settings bounds without scanning existing rows under ACCESS EXCLUSIVE (REQ-430, D-2675).
SET lock_timeout = '5s';

ALTER TABLE workspace_settings
  -- Mirror the public runtime setting keys the API accepts, so direct writes cannot create ghosts.
  ADD CONSTRAINT workspace_settings_key_check CHECK (
    key IN ('hook_ip', 'hook_workflow', 'api_key', 'session_idle_minutes',
            'session_absolute_hours', 'require_totp_for_admins', 'publish_requires_review')
  ) NOT VALID,
  -- The writer id is copied from session user ids or API key ids; audit_events uses the same cap.
  ADD CONSTRAINT workspace_settings_changed_by_check CHECK (char_length(changed_by) BETWEEN 1 AND 128) NOT VALID,
  -- API writes are capped at 1 KiB, so 2 KiB leaves room for JSON text overhead but rejects bulk blobs.
  ADD CONSTRAINT workspace_settings_value_size_check CHECK (octet_length(value::text) <= 2048) NOT VALID;
