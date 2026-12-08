-- Up Migration
-- The api deletes spend rollups only once they leave the kept window (REQ-598, D-1619). The sweep
-- deletes days before the judged day less 35, and the judged day is at most yesterday (UTC), so
-- this never blocks it; a bug or a stray query can't drop the history a flag is judged against.
SET lock_timeout = '5s';

CREATE POLICY ai_spend_daily_api_delete_expired ON ai_spend_daily AS RESTRICTIVE
  FOR DELETE TO relay_api
  USING (day < (now() AT TIME ZONE 'UTC')::date - 35);
