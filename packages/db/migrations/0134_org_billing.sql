-- Up Migration
-- Billing state per org (REQ-771 part two, REQ-773, D-2075). Stripe owns the subscription; this
-- keeps what Relay needs from it: the customer, the subscription, its status and since when a
-- payment has been failing. Stripe webhooks reach it only through relay_billing_apply, which
-- records each event id once, ignores an event older than the last one applied (Stripe doesn't
-- promise order), and sets the org's plan in the same transaction. Off unless RELAY_BILLING.
SET lock_timeout = '5s';

CREATE TABLE org_billing (
  org_id                  text PRIMARY KEY REFERENCES organizations (id),
  stripe_customer_id      text UNIQUE CHECK (stripe_customer_id ~ '^cus_[A-Za-z0-9]{1,250}$'),
  stripe_subscription_id  text UNIQUE CHECK (stripe_subscription_id ~ '^sub_[A-Za-z0-9]{1,250}$'),
  status                  text NOT NULL DEFAULT 'none'
                          CHECK (status IN ('none', 'active', 'past_due', 'canceled')),
  -- When payments started failing; the org turns read-only 7 days later (REQ-773).
  past_due_since          timestamptz,
  -- The Stripe `created` time of the newest event applied.
  last_event_at           timestamptz,
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT org_billing_past_due_shape CHECK ((status = 'past_due') = (past_due_since IS NOT NULL))
);

GRANT SELECT ON org_billing TO relay_api;
ALTER TABLE org_billing ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_billing_api ON org_billing FOR SELECT TO relay_api USING (true);
CREATE POLICY org_billing_api_org ON org_billing AS RESTRICTIVE FOR ALL TO relay_api
  USING (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)))
  WITH CHECK (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)));

-- Stripe event ids seen, so a redelivery is answered without applying it twice. No grant.
CREATE TABLE stripe_events (
  event_id     text PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9]{1,250}$'),
  type         text NOT NULL CHECK (char_length(type) BETWEEN 1 AND 100),
  outcome      text NOT NULL CHECK (outcome IN ('applied', 'stale', 'unknown_org')),
  received_at  timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  -- Applies one verified subscription event. Returns 'duplicate' for an event id already seen,
  -- 'unknown_org' when the org named in the subscription's metadata doesn't exist, 'stale' when
  -- a newer event was applied first, and 'applied' otherwise. A plan key with limits replaces the
  -- org's plan; null leaves it.
  EXECUTE format($f$
    CREATE FUNCTION relay_billing_apply(
      p_event_id text, p_type text, p_created timestamptz, p_org_id text, p_customer_id text,
      p_subscription_id text, p_status text, p_plan_key text, p_limits jsonb)
      RETURNS text
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      cur org_billing%%ROWTYPE;
      result text;
    BEGIN
      IF EXISTS (SELECT 1 FROM stripe_events WHERE event_id = p_event_id) THEN
        RETURN 'duplicate';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM organizations WHERE id = p_org_id) THEN
        result := 'unknown_org';
      ELSE
        INSERT INTO org_billing (org_id) VALUES (p_org_id) ON CONFLICT (org_id) DO NOTHING;
        SELECT * INTO cur FROM org_billing WHERE org_id = p_org_id FOR UPDATE;
        IF cur.last_event_at IS NOT NULL AND cur.last_event_at > p_created THEN
          result := 'stale';
        ELSE
          UPDATE org_billing SET
            stripe_customer_id = p_customer_id,
            stripe_subscription_id = p_subscription_id,
            status = p_status,
            -- A failing streak keeps its start, so redeliveries can't push read-only back.
            past_due_since = CASE WHEN p_status <> 'past_due' THEN NULL
                                  ELSE coalesce(cur.past_due_since, now()) END,
            last_event_at = p_created,
            updated_at = now()
           WHERE org_id = p_org_id;
          IF p_plan_key IS NOT NULL THEN
            INSERT INTO org_plans (org_id, plan_key, limits, updated_at)
            VALUES (p_org_id, p_plan_key, p_limits, now())
            ON CONFLICT (org_id) DO UPDATE
              SET plan_key = EXCLUDED.plan_key, limits = EXCLUDED.limits, updated_at = now();
          END IF;
          result := 'applied';
        END IF;
      END IF;
      -- A concurrent delivery of the same event loses here and rolls back whole.
      INSERT INTO stripe_events (event_id, type, outcome) VALUES (p_event_id, p_type, result);
      RETURN result;
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_billing_apply(text, text, timestamptz, text, text, text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_billing_apply(text, text, timestamptz, text, text, text, text, text, jsonb) TO relay_api;
