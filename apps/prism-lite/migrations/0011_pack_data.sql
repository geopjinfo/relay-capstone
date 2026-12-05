-- Up Migration
-- REQ-521, D-1092: the price table and alias chains the pack loads. A chain change adds a
-- version rather than overwriting, so the chain an alias used to have stays on record.
SET lock_timeout = '5s';

CREATE TABLE prism.model_prices (
  model text PRIMARY KEY,
  provider text NOT NULL,
  input_per_million bigint NOT NULL CHECK (input_per_million >= 0),
  output_per_million bigint NOT NULL CHECK (output_per_million >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE prism.routes (
  alias text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  -- Ordered [{"provider": ..., "model": ...}], primary first.
  chain jsonb NOT NULL CHECK (jsonb_typeof(chain) = 'array' AND jsonb_array_length(chain) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (alias, version)
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_gateway') THEN
    GRANT SELECT ON prism.model_prices, prism.routes TO prism_gateway;
  ELSE
    RAISE WARNING 'prism_gateway role is absent; grant it SELECT on prism.model_prices and prism.routes after it is provisioned';
  END IF;
END
$$;
