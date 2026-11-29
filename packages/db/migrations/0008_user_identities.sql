-- Up Migration
-- OpenID Connect sign-in (REQ-211 part two, D-289). A user's link to a provider account is the
-- provider's issuer and its `sub` claim, the only pair OIDC promises is stable and unique. An
-- email can change or be reassigned, so it is used once, to make the first link, and never
-- again. One link per user per issuer, so a second provider account can't attach itself.
SET lock_timeout = '5s';

CREATE TABLE user_identities (
  issuer      text NOT NULL CHECK (char_length(issuer) BETWEEN 1 AND 512),
  subject     text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 255),
  user_id     text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (issuer, subject),
  UNIQUE (user_id, issuer)
);

-- The api reads links and makes the first one at a user's first sign-in; it never changes or
-- removes one. Unlinking is the owner's, like creating users.
GRANT SELECT, INSERT ON user_identities TO relay_api;
