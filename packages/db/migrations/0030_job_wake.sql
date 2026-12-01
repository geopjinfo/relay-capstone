-- Up Migration
-- Worker wake-up (REQ-236, D-338). A job that becomes claimable now (a trigger, an approval, a
-- drain release) sends one NOTIFY when its transaction commits, so a listening worker claims it
-- at once instead of at its next poll. Postgres folds identical notifications in a transaction
-- into one, so a batch costs one. Jobs due later (retry backoff, delay) don't notify: the poll
-- still finds them, and stays the fallback whenever no listener is connected. "Due now" is the
-- claim's own test (D-404): run_at plus the job's priority credit has passed.
SET lock_timeout = '5s';

CREATE FUNCTION relay_jobs_wake() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  PERFORM pg_notify('relay_job_ready', '');
  RETURN NULL;
END;
$$;

-- Only the trigger calls it.
REVOKE ALL ON FUNCTION relay_jobs_wake() FROM PUBLIC;

CREATE TRIGGER jobs_wake
  AFTER INSERT OR UPDATE OF state, run_at ON jobs
  FOR EACH ROW
  WHEN (NEW.state = 'ready' AND NEW.run_at + NEW.priority_ms * interval '1 millisecond' <= now())
  EXECUTE FUNCTION relay_jobs_wake();

