-- Up Migration
-- REQ-419, D-2678. Any change to a workspace's capture row moves its updated_at, whoever writes it
-- and whatever the statement sets: the admin undo matches on that time, so it must never stay put.
-- capture_settings holds a row per workspace that changed capture, so the trigger's lock is brief.
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION prism.touch_capture_settings() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  -- clock_timestamp, as the admin change used, so two changes in one transaction still differ.
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$$;

CREATE TRIGGER capture_settings_updated_at
  BEFORE UPDATE ON prism.capture_settings
  FOR EACH ROW EXECUTE FUNCTION prism.touch_capture_settings();
