-- Up Migration
-- TrustDesk's own schema beside Relay's, untouched by Relay's migrations (REQ-540).
-- Forward-only, like Relay's. The seed is reloaded on every migrate run, so these tables hold
-- the dataset as loaded; tables TrustDesk writes to come in later migrations.
SET lock_timeout = '5s';

CREATE SCHEMA IF NOT EXISTS trustdesk;

CREATE TABLE trustdesk.customers (
  customer_id text PRIMARY KEY,
  name text NOT NULL,
  email text NOT NULL,
  phone text,
  tier text NOT NULL,
  country text NOT NULL,
  created_at date NOT NULL,
  verified boolean NOT NULL,
  tags text[] NOT NULL DEFAULT '{}'
);

CREATE TABLE trustdesk.orders (
  order_id text PRIMARY KEY,
  customer_id text NOT NULL REFERENCES trustdesk.customers (customer_id),
  status text NOT NULL,
  placed_at date NOT NULL,
  delivered_at date,
  eligible_return_until date,
  total numeric(12, 2) NOT NULL CHECK (total >= 0),
  currency text NOT NULL,
  payment_status text NOT NULL,
  tracking_number text,
  items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array')
);
CREATE INDEX orders_customer_idx ON trustdesk.orders (customer_id, placed_at DESC);

-- The customer's text is stored as received and never rewritten (brief: auditability).
CREATE TABLE trustdesk.tickets (
  ticket_id text PRIMARY KEY,
  customer_id text NOT NULL REFERENCES trustdesk.customers (customer_id),
  order_id text REFERENCES trustdesk.orders (order_id),
  channel text NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL,
  status text NOT NULL
);
CREATE INDEX tickets_customer_idx ON trustdesk.tickets (customer_id, created_at DESC);

-- Eval-only answers, apart from tickets so no ticket query can select them by accident.
CREATE TABLE trustdesk.ticket_labels (
  ticket_id text PRIMARY KEY REFERENCES trustdesk.tickets (ticket_id),
  expected_category text NOT NULL,
  expected_priority text NOT NULL,
  expected_sentiment text NOT NULL,
  expected_escalation boolean NOT NULL,
  expected_actions text[] NOT NULL
);

CREATE TABLE trustdesk.tools (
  tool_name text PRIMARY KEY,
  description text NOT NULL,
  risk_level text NOT NULL CHECK (risk_level IN ('low', 'medium', 'high')),
  requires_human_approval boolean NOT NULL,
  allowed_categories text[] NOT NULL,
  required_fields text[] NOT NULL,
  max_amount_inr numeric(12, 2)
);

CREATE TABLE trustdesk.kb_documents (
  doc_id text PRIMARY KEY,
  title text NOT NULL,
  audience text NOT NULL,
  version text NOT NULL,
  content text NOT NULL,
  source_path text NOT NULL,
  -- SHA-256 of content, so a re-seed can tell a changed document from the same one.
  checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
  ingested_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE trustdesk.eval_cases (
  case_id text PRIMARY KEY,
  ticket_id text NOT NULL REFERENCES trustdesk.tickets (ticket_id),
  input text NOT NULL,
  expected jsonb NOT NULL
);

-- Where the seeded dataset came from (`bundled` or a folder path); one source per database.
CREATE TABLE trustdesk.seed_source (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  source text NOT NULL,
  seeded_at timestamptz NOT NULL DEFAULT now()
);
