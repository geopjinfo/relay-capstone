-- Up Migration
-- REQ-737 part one (D-2216). A SAML assertion is a bearer token until it expires, so each one is
-- remembered by its issuer and ID until then, and a second post of the same Response is refused
-- on every api instance. The api reaches the table only through the owner's function below.
SET lock_timeout = '5s';

CREATE TABLE saml_assertions_seen (
  key        text PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 2048),
  expires_at timestamptz NOT NULL
);
CREATE INDEX saml_assertions_seen_expires ON saml_assertions_seen (expires_at);

DO $$
BEGIN
  -- True the first time a key is seen, false after. Clears up to 100 expired keys on each call,
  -- so the table stays at about the number of assertions still in their window. A key is kept a
  -- day at most: the api accepts an assertion for an hour after the IdP issued it, whatever
  -- NotOnOrAfter it carries, so a key is never cleared while its assertion could still be used.
  EXECUTE format($f$
    CREATE FUNCTION relay_saml_first_use(p_key text, p_expires_at timestamptz) RETURNS boolean
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      DELETE FROM saml_assertions_seen
       WHERE key IN (SELECT s.key FROM saml_assertions_seen s
                      WHERE s.expires_at < now() ORDER BY s.expires_at LIMIT 100
                        FOR UPDATE SKIP LOCKED);
      INSERT INTO saml_assertions_seen (key, expires_at) VALUES (p_key, LEAST(p_expires_at, now() + interval '1 day'))
      ON CONFLICT (key) DO NOTHING;
      RETURN FOUND;
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON TABLE saml_assertions_seen FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_saml_first_use(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_saml_first_use(text, timestamptz) TO relay_api;
