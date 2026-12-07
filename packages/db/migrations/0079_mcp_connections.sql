-- Up Migration
-- MCP connections (REQ-470 part one, D-1462). The type joins the checks on both connection
-- tables; an mcp connection's url, tool allowlist and read-only list live in its config like any
-- other type's settings, so no new table is needed.
SET lock_timeout = '5s';

ALTER TABLE connections
  DROP CONSTRAINT connections_type_check,
  ADD CONSTRAINT connections_type_check
    CHECK (type IN ('bearer', 'api_key', 'basic', 'hmac', 'oauth2_client_credentials',
                    'oauth2_authorization_code', 'mcp'));
ALTER TABLE connection_versions
  DROP CONSTRAINT connection_versions_type_check,
  ADD CONSTRAINT connection_versions_type_check
    CHECK (type IN ('bearer', 'api_key', 'basic', 'hmac', 'oauth2_client_credentials',
                    'oauth2_authorization_code', 'mcp'));
