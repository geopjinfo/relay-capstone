-- Up Migration
-- REQ-384, D-2901 (#799). An API key's tenant is set when the key is created and never changed:
-- a run the key starts spends that tenant's secrets. relay_api holds UPDATE on api_keys for
-- revoking and last-used writes, so without this a DB-level write could move a key to another
-- tenant. A trigger, not a column grant, so the owner's functions are held to it too.
SET lock_timeout = '5s';

CREATE FUNCTION relay_api_keys_tenant_fixed() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.tenant IS DISTINCT FROM OLD.tenant THEN
    RAISE EXCEPTION 'an API key''s tenant is fixed when it is created' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
-- Only an UPDATE naming tenant fires it, so revokes and last-used writes pay nothing.
CREATE TRIGGER api_keys_tenant_fixed
  BEFORE UPDATE OF tenant ON api_keys
  FOR EACH ROW EXECUTE FUNCTION relay_api_keys_tenant_fixed();
REVOKE ALL ON FUNCTION relay_api_keys_tenant_fixed() FROM PUBLIC;
