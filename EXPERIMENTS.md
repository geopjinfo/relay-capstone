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

## E-005 Backup and restore drill
- **Question:** does a `pg_dump -Fc` restore into a fresh volume give back a working system, and how long from an empty volume to a green smoke test (v1.0 readiness checklist)?
- **Scenario:** core compose after the demo dry run: 20 runs, 66 steps, 3 approvals.
- **Setup:** main `2df30f0`, core `docker compose up`, Postgres 16.16, 4 vCPU Linux container. The dump went to a directory outside the repo.
- **Command:** the five steps in [RUNBOOK.md, "Backup and restore"](docs/RUNBOOK.md#backup-and-restore): dump, `down -v`, `up -d --wait postgres`, `pg_restore --no-owner`, `up -d --wait`, reset the mock world, `pnpm verify:smoke`.
- **Result:** the dump was 32 KB and took 0.4 s. `pg_restore` exited 0, the counts came back as 20 runs, 66 steps and 3 approvals, `migrate` changed nothing, and the smoke test passed 28 of 28. From `down -v` to the green smoke test: 23.5 s.
- **Against target:** no numeric target; the checklist box needs one drill with its time, which this is.
- **Watch:** the restore has to run before `migrate`, so Postgres starts alone first. A restore over a database that already has tables needs `--clean --if-exists`.
- **Decision:** keep `pg_dump` plus this drill for v1.0; point-in-time recovery stays deferred (SAD section 7).

## Planned

Not run yet. Each gets a full entry when it is.

| Id | Question | Feeds |
|---|---|---|
| E-002 | Do the proposed retry delays let a run finish after a `mode: down` outage of the length we demo? Outage length, completion ratio, total wait | Retry-delay D-entry, SAD section 10 |
| E-003 | Load scenarios 1 to 4 against the SLOs and budgets | REQ-087, REQ-088 |
| E-006 | Mutation score of the engine's gate, templates and step cap (one Stryker run, if approved) | Test quality, SAD section 13 |
| E-007 | Eval rerun after any model id, provider or `PROMPT_VERSION` change; a drop of two or more cases is a regression to explain | REQ-078, REQ-101, REQ-116 |
