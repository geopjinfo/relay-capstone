-- Up Migration
-- Metered usage to Stripe (REQ-772, D-2078). Each closed daily counter (REQ-751) of an org that
-- is a Stripe customer is sent once as a meter event, and recorded here once Stripe took it. The
-- event's identifier is the (org, day, meter), so a send repeated after a crash or by a second
-- replica is dropped by Stripe; this table keeps a day from being sent again after Stripe's own
-- dedupe window ends. The api's report job reaches it only through the two owner functions.
SET lock_timeout = '5s';

CREATE TABLE stripe_meter_reports (
  org_id       text NOT NULL REFERENCES organizations (id),
  day          date NOT NULL,
  meter        text NOT NULL CHECK (meter IN ('runs', 'steps', 'ai_spend_micros')),
  value        bigint NOT NULL CHECK (value >= 0),
  customer_id  text NOT NULL CHECK (customer_id ~ '^cus_[A-Za-z0-9]{1,250}$'),
  reported_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, day, meter)
);

-- No grant: only the functions below touch it. The policy holds any later grant to the org.
ALTER TABLE stripe_meter_reports ENABLE ROW LEVEL SECURITY;
CREATE POLICY stripe_meter_reports_api_org ON stripe_meter_reports AS RESTRICTIVE FOR ALL TO relay_api
  USING (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)))
  WITH CHECK (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)));

DO $$
BEGIN
  -- Closed counters of the given meters not yet reported, oldest day first, for orgs with a
  -- Stripe customer, after the (day, org, meter) key a caller has already seen, so a counter
  -- Stripe keeps refusing can't hold back the rest. A zero counter has nothing to bill. Reads
  -- every org, so it runs as owner.
  EXECUTE format($f$
    CREATE FUNCTION relay_meter_pending(p_since date, p_meters text[], p_limit integer,
                                        p_after_day date, p_after_org text, p_after_meter text)
      RETURNS TABLE (org_id text, day date, meter text, value bigint, customer_id text)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT u.org_id, u.day, u.meter, u.value, b.stripe_customer_id
        FROM org_usage_daily u
        JOIN org_billing b ON b.org_id = u.org_id
       WHERE u.closed
         AND u.day >= p_since
         AND u.meter = ANY (p_meters)
         AND (p_after_day IS NULL
              OR (u.day, u.org_id, u.meter) > (p_after_day, p_after_org, p_after_meter))
         AND u.value > 0
         AND b.stripe_customer_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM stripe_meter_reports r
                          WHERE r.org_id = u.org_id AND r.day = u.day AND r.meter = u.meter)
       ORDER BY u.day, u.org_id, u.meter
       LIMIT least(greatest(p_limit, 0), 1000)
    $body$
  $f$, current_schema());

  -- Records one counter as taken by Stripe. A second record of the same counter (two replicas)
  -- keeps the first. Returns whether this call recorded it.
  EXECUTE format($f$
    CREATE FUNCTION relay_meter_reported(p_org_id text, p_day date, p_meter text, p_value bigint,
                                         p_customer_id text)
      RETURNS boolean
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      INSERT INTO stripe_meter_reports (org_id, day, meter, value, customer_id)
      VALUES (p_org_id, p_day, p_meter, p_value, p_customer_id)
      ON CONFLICT (org_id, day, meter) DO NOTHING;
      RETURN FOUND;
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_meter_pending(date, text[], integer, date, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_meter_pending(date, text[], integer, date, text, text) TO relay_api;
REVOKE ALL ON FUNCTION relay_meter_reported(text, date, text, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_meter_reported(text, date, text, bigint, text) TO relay_api;
