-- Up Migration
-- Sealed TOTP secrets (REQ-276, D-409). With a secrets KEK configured, a local user's TOTP
-- secret is stored sealed under it (AES-256-GCM, bound to the user id) with the KEK's id, and
-- the raw column stays NULL; without one it stays raw, as before. Exactly one form is present.
-- `secrets-rewrap`, run as the owner, seals raw secrets and moves sealed ones to the current
-- KEK. Adding nullable columns and dropping NOT NULL are catalog changes; the CHECKs scan
-- user_credentials once, which holds one row per local user.
SET lock_timeout = '5s';

ALTER TABLE user_credentials
  ALTER COLUMN totp_secret DROP NOT NULL,
  -- Format byte, nonce, tag and the 20-byte secret.
  ADD COLUMN totp_sealed bytea CHECK (octet_length(totp_sealed) = 49),
  ADD COLUMN totp_kek_id text CHECK (totp_kek_id ~ '^[0-9a-f]{16}$'),
  ADD CONSTRAINT user_credentials_totp_one_form
    CHECK ((totp_secret IS NULL) <> (totp_sealed IS NULL)),
  ADD CONSTRAINT user_credentials_totp_kek
    CHECK ((totp_sealed IS NULL) = (totp_kek_id IS NULL));
