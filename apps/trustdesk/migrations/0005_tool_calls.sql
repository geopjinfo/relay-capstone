-- Up Migration
-- The ledger of TrustDesk's one tool (REQ-545): each refund review the gated order_action step
-- opened, under the Idempotency-Key Relay sent, so a retried or reclaimed step opens one review.
-- One open review per order. Never touched by the seed.
SET lock_timeout = '5s';

CREATE TABLE trustdesk.tool_calls (
  call_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tool_name text NOT NULL CHECK (tool_name = 'start_refund_review'),
  order_id text NOT NULL REFERENCES trustdesk.orders (order_id),
  amount numeric(12, 2) NOT NULL CHECK (amount >= 0),
  currency text NOT NULL,
  request_key text NOT NULL UNIQUE CHECK (length(request_key) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'open' CHECK (status = 'open'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX tool_calls_one_open_review
  ON trustdesk.tool_calls (order_id) WHERE status = 'open';
