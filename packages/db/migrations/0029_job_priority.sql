-- Up Migration
-- Priority as a run_at offset (REQ-265, D-404). A job's priority credit, in milliseconds, moves
-- its run_at that much earlier, so it sorts ahead of older due work in the ready index, while
-- the claim and the admission count still treat it as due only once run_at plus the credit has
-- passed. Every job has 0 unless RELAY_PRIORITY gives its run's workflow `priority: "high"`, and
-- with 0 every expression that reads it reduces to v1's. A constant default makes this
-- ADD COLUMN a catalog change, with no table rewrite; the CHECK still scans `jobs` once under the
-- exclusive lock, as 0017's did; on a large jobs table, apply it in a quiet window.
SET lock_timeout = '5s';

ALTER TABLE jobs
  ADD COLUMN priority_ms integer NOT NULL DEFAULT 0
    CONSTRAINT jobs_priority_ms_check CHECK (priority_ms BETWEEN 0 AND 86400000);
