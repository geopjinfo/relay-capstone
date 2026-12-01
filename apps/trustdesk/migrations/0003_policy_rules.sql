-- Up Migration
-- Policy rules the checks read (REQ-543), each citing the KB document it comes from and quoting
-- the words there that back it, so a test catches the policy text and the rules drifting apart.
-- Written here, not by the seed, because they're TrustDesk's reading of the policy.
SET lock_timeout = '5s';

CREATE TABLE trustdesk.policy_rules (
  rule_id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('return_window', 'final_sale')),
  -- For return_window, null applies to any item category without a rule of its own.
  category text,
  -- Null means the category can't be returned at all.
  window_days integer CHECK (window_days > 0),
  doc_id text NOT NULL CHECK (doc_id ~ '^KB-[A-Z]+-\d{3}$'),
  quote text NOT NULL CHECK (quote <> ''),
  UNIQUE NULLS NOT DISTINCT (kind, category)
);

INSERT INTO trustdesk.policy_rules (rule_id, kind, category, window_days, doc_id, quote) VALUES
  ('return-any', 'return_window', NULL, 30, 'KB-REFUND-001', 'within 30 calendar days of delivery'),
  ('return-software', 'return_window', 'software', NULL, 'KB-REFUND-001', 'Software licences, digital downloads, gift cards and items marked final sale are not refunded'),
  ('return-digital', 'return_window', 'digital', NULL, 'KB-REFUND-001', 'Software licences, digital downloads, gift cards and items marked final sale are not refunded'),
  ('return-gift-card', 'return_window', 'gift_card', NULL, 'KB-REFUND-001', 'Software licences, digital downloads, gift cards and items marked final sale are not refunded'),
  ('return-final-sale', 'final_sale', NULL, NULL, 'KB-REFUND-001', 'Software licences, digital downloads, gift cards and items marked final sale are not refunded');
