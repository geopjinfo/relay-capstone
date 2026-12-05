-- Up Migration
-- REQ-520. A key is either Relay's or the showcase's. Relay's keys keep the G8 rules (one pass,
-- no semantic cache, no streaming) in the database, so no admin path or seed can loosen them.
-- Every existing key is Relay's: the defaults are the Relay values.
SET lock_timeout = '5s';

ALTER TABLE prism.keys
  ADD COLUMN origin text NOT NULL DEFAULT 'relay' CHECK (origin IN ('relay', 'showcase')),
  ADD COLUMN max_retries smallint NOT NULL DEFAULT 0 CHECK (max_retries BETWEEN 0 AND 5),
  ADD COLUMN semantic_cache boolean NOT NULL DEFAULT false,
  ADD COLUMN stream boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT keys_relay_one_pass CHECK (
    origin <> 'relay' OR (max_retries = 0 AND NOT semantic_cache AND NOT stream)
  );
