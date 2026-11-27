<!-- doc: vetted 2026-11-26 -->
# Experiments

Record measurements here before a feature is turned on by default. One entry per experiment.

## E-001 template
- **Question:** what are we trying to learn
- **Setup:** commit, env, data, command
- **Result:** numbers, with units
- **Decision:** keep off, turn on, or drop. Link the D-entry if one was made.

## Load-test entry template

For the load-test plan and the quality targets in [SAD.md section 2](docs/architecture/SAD.md#2-context). Copy it, give it the next E-number, and fill every field from a real run.

- **Question:** which target or budget this checks (for example "trigger p99 under 150 ms at 20 rps")
- **Scenario:** 1 to 4 from the SAD plan, or a new one described here
- **Setup:** commit, `docker compose` profile, worker count and `WORKER_CONCURRENCY`, lease and retry settings, `AI_PROVIDER`, mock world config (`fail_rate`, `latency_ms`, `mode`), rows already in the database, machine (CPU, RAM, OS)
- **Command:** the exact command, for example `node scripts/load.mjs --scenario 1 --rps 20 --seconds 120`
- **Result:** request count, error count by status, p50, p95 and p99 latency in ms, schedule-to-start p95 in s, drain time in s, duplicates from `duplication_check.py`
- **Query plans:** `EXPLAIN (ANALYZE, BUFFERS)` output for the claim, the trace read and the pending-approvals list, when the run includes them
- **Against target:** met or missed, by how much
- **Decision:** keep the target, change it with a D-entry, or file a `fix/` task

## E-004 Query plans at 10,000 finished runs (claim, trace read, pending approvals)
- **Question:** with 10,000 finished runs, do the claim, the trace read and the pending-approvals list stay on their indexes, and does the claim run in under 10 ms (REQ-088, SAD section 2 budget)?
- **Scenario:** a fixed table mix, not a load scenario: 10,000 `succeeded` runs with `done` jobs and 5 steps each (50,000 steps), 2,000 decided approvals, 20 `waiting_approval` runs with parked jobs and pending approvals, 50 due `ready` jobs, 5 live leases, and one finished 50-step run as the trace target. `ANALYZE` after seeding.
- **Setup:** the commit that adds `query-plans.int.test.ts`, on main 2df30f0, `postgres:16-alpine` (Testcontainers), default Postgres settings, 4 vCPU and 15 GB RAM Linux container. The SQL is captured from the real repositories (`jobs.claimNext`, `runs.load`, `steps.listForRun`, `approvals.list('pending')`) and captured and explained in rolled-back transactions, so the fixture is the same for every query.
- **Command:** `pnpm vitest run --project db:int packages/db/test/integration/query-plans.int.test.ts`
- **Result:**
  - Claim: Bitmap Heap Scan on `jobs` from a BitmapOr of `jobs_ready_run_at_idx` and `jobs_leased_expiry_idx`, a nested loop into `runs_pkey` for the status filter, a sort on `run_at`, `LockRows`, `Limit 1`, then the update through `jobs_pkey`. Execution 0.370 ms in the test run (a repeat with the same seed outside the test saw up to 0.88 ms), planning about 0.3 ms, about 160 shared buffers hit, no reads. No sequential scan. The 10,000 `done` jobs aren't touched, because both indexes are partial.
  - Trace read: `runs` by `runs_pkey` (about 0.05 ms, 3 buffers), `steps` by `steps_run_seq_key` with no sort step (about 0.05 ms, 5 buffers, 50 rows).
  - Pending-approvals list: Index Scan on `approvals_pending_idx` (20 rows, 2 buffers) among 2,020 approvals, a nested loop into `runs_pkey` for `workflow_id`, then an Incremental Sort on `(created_at, id)` presorted by `created_at`, under `Limit`. Execution 0.100 ms, planning 0.205 ms.
- **Against target:** met. The claim is more than 10 times under the 10 ms budget.
- **Watch:** the claim visits every due job (the 50 seeded, about 0.17 ms in the nested loop) and sorts them before `LIMIT 1`, because the OR across two partial indexes can't return rows in `run_at` order. The cost grows with the number of due jobs, not the size of the history. Load scenario 2 (500 queued runs) measures it; a miss there would be a `fix/` task, splitting the claim into two ordered probes (D-180).
- **Decision:** keep the indexes and the claim as they are. The test asserts no sequential scan, both `jobs_ready_run_at_idx` and `jobs_leased_expiry_idx` on the claim, `runs_pkey` and `steps_run_seq_key` on the trace read, `approvals_pending_idx` on the pending list, and the 10 ms execution budget. Swapping the partial indexes for a plain `jobs (state)` index fails it, so a migration that loses them fails `pnpm test` (D-180).

## E-005 Re-deadlock rate of an immediate versus a jittered deadlock retry
- **Question:** when `uow.transaction` retries a `40P01` right away, how often does the retry deadlock again with the same partner, and does a 10 to 50 ms pause bring that down (D-200, D-202)?
- **Setup:** main 61c9395, `postgres:16-alpine` (Testcontainers), 4 vCPU Linux container with 6 busy-loop processes for CPU load. Each trial runs pairs of transactions through the real unit of work. Each pair locks two `jobs` rows in crossed order, so every pair deadlocks once. One arm retries at once (`deadlockRetryDelayMs: () => 0`), the other with the default 10 to 50 ms. A re-deadlock is a pair where the second `40P01` surfaces or both sides get retried. `deadlock_timeout` set on the test database.
- **Command:** a throwaway vitest file run with `pnpm vitest run --project db:int <file>`. It isn't committed, because a 300-pair arm at the default `deadlock_timeout` takes about 5 minutes.
- **Result:**
  - `deadlock_timeout = 1s`, 300 pairs each: immediate 1 re-deadlock (0.33%), jittered 0.
  - `deadlock_timeout = 200ms`, 1,000 pairs each: immediate 0, jittered 0.
  - `deadlock_timeout = 20ms`, 300 pairs each, with and without load: 0 and 0.
  - Earlier, with the REQ-065 test's own setup (a new pool per run) at 1 s: 5 failures in 300 with the immediate retry (D-200), and 0 in 300 once the retry waited for the survivor.
- **Against target:** the race is real but rare, under 2% under heavy CPU load and not seen without load. The samples are too small to show the drop at statistical significance. Doing that would take thousands of pairs at 1 s each, hours per arm, which doesn't belong in `pnpm test`.
- **Decision:** turn the pause on (D-202). It only runs on the deadlock path, which jobs-first lock order (D-067) should keep empty. It adds at most 50 ms there, and it holds no lock or connection while it waits. The tests check the mechanism instead of the rate: the delay stays within its bounds, the retry waits for it, and a query on a one-connection pool runs during the wait.

## Planned

Not run yet. Each gets a full entry when it is.

| Id | Question | Feeds |
|---|---|---|
| E-002 | Do the proposed retry delays let a run finish after a `mode: down` outage of the length we demo? Outage length, completion ratio, total wait | Retry-delay D-entry, SAD section 10 |
| E-003 | Load scenarios 1 to 4 against the SLOs and budgets | REQ-087, REQ-088 |
| E-005 | Backup and restore drill: time from an empty volume to a green smoke test | v1.0 readiness checklist |
| E-006 | Mutation score of the engine's gate, templates and step cap (one Stryker run, if approved) | Test quality, SAD section 13 |
| E-007 | Eval rerun after any model id, provider or `PROMPT_VERSION` change; a drop of two or more cases is a regression to explain | REQ-078, REQ-101, REQ-116 |
