-- Up Migration
-- Email verification and password reset links (REQ-721, REQ-723, D-2136). Spending a verify or
-- reset link proves the person reads that inbox, so the api marks the address verified; it can
-- set that one column and nothing else on users. A reset sets the password through
-- relay_set_password (0147), as a change does.
SET lock_timeout = '5s';

GRANT UPDATE (email_verified_at) ON users TO relay_api;
