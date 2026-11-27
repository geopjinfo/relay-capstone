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
- **Setup:** the commit that adds `query-plans.int.test.ts`, on main f19af84, `postgres:16-alpine` (Testcontainers), default Postgres settings, 4 vCPU and 15 GB RAM Linux container. The SQL is captured from the real repositories (`jobs.claimNext`, `runs.load`, `steps.listForRun`, `approvals.list('pending')`) and captured and explained in rolled-back transactions, so the fixture is the same for every query.
- **Command:** `pnpm vitest run --project db:int packages/db/test/integration/query-plans.int.test.ts`
- **Result:**
  - Claim: Bitmap Heap Scan on `jobs` from a BitmapOr of `jobs_ready_run_at_idx` and `jobs_leased_expiry_idx`, a nested loop into `runs_pkey` for the status filter, a sort on `run_at`, `LockRows`, `Limit 1`, then the update through `jobs_pkey`. Execution 0.370 ms in the test run (a repeat with the same seed outside the test saw up to 0.88 ms), planning about 0.3 ms, about 160 shared buffers hit, no reads. No sequential scan. The 10,000 `done` jobs aren't touched, because both indexes are partial.
  - Trace read: `runs` by `runs_pkey` (about 0.05 ms, 3 buffers), `steps` by `steps_run_seq_key` with no sort step (about 0.05 ms, 5 buffers, 50 rows).
  - Pending-approvals list: Index Scan on `approvals_pending_idx` (20 rows, 2 buffers) among 2,020 approvals, a nested loop into `runs_pkey` for `workflow_id`, then an Incremental Sort on `(created_at, id)` presorted by `created_at`, under `Limit`. Execution 0.100 ms, planning 0.205 ms.
- **Against target:** met. The claim is more than 10 times under the 10 ms budget.
- **Watch:** the claim visits every due job (the 50 seeded, about 0.17 ms in the nested loop) and sorts them before `LIMIT 1`, because the OR across two partial indexes can't return rows in `run_at` order. The cost grows with the number of due jobs, not the size of the history. Load scenario 2 (500 queued runs) measures it; a miss there would be a `fix/` task, splitting the claim into two ordered probes (D-180).
- **Decision:** keep the indexes and the claim as they are. The test asserts no sequential scan, both `jobs_ready_run_at_idx` and `jobs_leased_expiry_idx` on the claim, `runs_pkey` and `steps_run_seq_key` on the trace read, `approvals_pending_idx` on the pending list, and the 10 ms execution budget. Swapping the partial indexes for a plain `jobs (state)` index fails it, so a migration that loses them fails `pnpm test` (D-180).

## E-002 Retry delays against a `mode: down` outage
- **Question:** do the D-012 retry delays let a run finish after the 20 s `mode: down` outage we demo, and how long does it take?
- **Scenario:** one `wf_expense_approval` run (`amount_usd: 40`, one email send) with the mock world down from before the first attempt until 20 s after it, then `mode: ok`.
- **Setup:** the commit that adds these drills, on main e47ae45, the product worker with its defaults (`HTTP_MAX_RETRIES=5`, `RETRY_BASE_MS=2000`, `RETRY_CAP_MS=30000`, equal jitter), lease 5 s, `postgres:16-alpine`, the pack's `mock_world.py`, 4 vCPU and 15 GB RAM Linux container.
- **Command:** `pnpm vitest run --project root:e2e test/e2e/mock-world-drills.e2e.test.ts -t "mode down outage"`
- **Result:** three runs, every one `succeeded` with one email executed and 0 duplicates. Success came 25.9 s, 23.0 s and 44.0 s after the first try, on attempt 5, 5 and 6 of 6. The earlier attempts each recorded a 503 `upstream_http`.
- **Against target:** met. By D-012's arithmetic the sixth attempt can't start sooner than 30 s after the first (the fixed halves 1 + 2 + 4 + 8 + 15 s), so a 20 s outage always leaves at least one attempt after it. Attempt 4 starts at most 14 s in (2 + 4 + 8 s of base delay), so the run clears on attempt 5 or 6. The worst case for a 20 s outage is about 50 s: attempt 5 just under 20 s, then at most 30 s to attempt 6.
- **Decision:** keep D-012. Two numbers for the demo script: a 20 s outage can take up to about 50 s to clear, and an outage over 30 s may exhaust the budget (D-182).

## E-008 Completion under `fail_rate: 0.3`
- **Question:** does every run complete with no duplicates when 30% of calls fail?
- **Scenario:** 3 `wf_slow_fulfillment` runs (one per seeded order) and 20 `wf_expense_approval` runs with distinct bodies, 29 sends in all, with `fail_rate: 0.3` set after `/admin/reset`.
- **Setup:** as E-002, but with `HTTP_MAX_RETRIES=10`, base 200 ms and cap 2 s for this drill (D-182).
- **Command:** `pnpm vitest run --project root:e2e test/e2e/mock-world-drills.e2e.test.ts -t "fail_rate 0.3"`
- **Result:** all 23 runs `succeeded` in three runs, with 10, 10 and 12 retries. Every send kept its `{run_id}:{step_seq}` key, and its attempt history holds one 500 per retry and a final 2xx. `duplication_check.py`: 29 executed, 0 duplicates, 0 replays (the world answers injected failures before its key cache).
- **Against target:** met for the drill. With the product default of 6 attempts, a single call is exhausted with probability 0.3^6 = 0.073%, so 100% completion at `fail_rate: 0.3` is a probability, not a guarantee, and SAD section 2 now asks for at least 99.7% of sends at volume (D-182). Load scenario 3 (about 2,400 single-send runs) expects about 1.7 failed runs at the defaults. That measurement goes in E-003.
- **Decision:** keep the defaults until load scenario 3 measures it.

## E-005 Backup and restore drill
- **Question:** does a `pg_dump -Fc` restore into a fresh volume give back a working system, and how long from an empty volume to a green smoke test (v1.0 readiness checklist)?
- **Scenario:** core compose after the demo dry run: 20 runs, 66 steps, 3 approvals.
- **Setup:** main `2df30f0`, core `docker compose up`, Postgres 16.16, 4 vCPU Linux container. The dump went to a directory outside the repo.
- **Command:** the five steps in [RUNBOOK.md, "Backup and restore"](docs/RUNBOOK.md#backup-and-restore): dump, `down -v`, `up -d --wait postgres`, `pg_restore --no-owner`, `up -d --wait`, reset the mock world, `pnpm verify:smoke`.
- **Result:** the dump was 32 KB and took 0.4 s. `pg_restore` exited 0, the counts came back as 20 runs, 66 steps and 3 approvals, `migrate` changed nothing, and the smoke test passed 28 of 28. From `down -v` to the green smoke test: 23.5 s.
- **Against target:** no numeric target; the checklist box needs one drill with its time, which this is.
- **Watch:** the restore has to run before `migrate`, so Postgres starts alone first. A restore over a database that already has tables needs `--clean --if-exists`.
- **Decision:** keep `pg_dump` plus this drill for v1.0; point-in-time recovery stays deferred (SAD section 7).

## E-009 Re-deadlock rate of an immediate versus a jittered deadlock retry
- **Question:** when `uow.transaction` retries a `40P01` right away, how often does the retry deadlock again with the same partner, and does a 10 to 50 ms pause bring that down (D-200, D-202)?
- **Setup:** main 61c9395, `postgres:16-alpine` (Testcontainers), 4 vCPU Linux container with 6 busy-loop processes for CPU load. Each arm runs pairs of transactions through the real unit of work, on one pool. Each pair locks two `jobs` rows in crossed order, so every pair deadlocks once. One arm retries at once (`deadlockRetryDelayMs: () => 0`), the other with the default 10 to 50 ms. A re-deadlock is a pair where a second `40P01` surfaces or both sides get retried. `deadlock_timeout` is set on the test database.
- **Command:** an uncommitted vitest file under `packages/db/test/integration/`, run with `DT=1s N=300 pnpm vitest run --project db:int <file>`. It isn't in the suite, since one 300-pair arm at 1 s takes about 5 minutes. To rerun, copy the REQ-065 crossed-lock test into a loop over the two arms and count as above.
- **Result:**
  - `deadlock_timeout = 1s`, 300 pairs per arm: immediate 1 re-deadlock (0.33%), jittered 0.
  - `deadlock_timeout = 200ms`, 1,000 pairs per arm: immediate 0, jittered 0.
  - `deadlock_timeout = 20ms`, 300 pairs per arm, with load and without: 0 and 0 in each.
  - For comparison, not part of the jitter arms: D-200's flaky test, with a new pool per run, failed 5 times in 300 with the immediate retry. That count includes runs where both sides were retried.
- **Against target:** no target was set. The race is real but rare: 1 in 300 at most in the controlled arms, and seen only under heavy CPU load. The samples can't show that the pause lowers the rate. That would take thousands of pairs at 1 s each, hours per arm, which doesn't belong in `pnpm test`. Whether 10 to 50 ms is longer than the survivor's wake-up under heavy load is also unmeasured.
- **Decision:** turn the pause on anyway, as cheap insurance (D-202). It only runs on the deadlock path, which jobs-first lock order (D-067) should keep empty. It adds at most 50 ms there, and it holds no lock or connection while it waits. The tests check how it works, not the rate: the delay stays in bounds, the retry waits for it with and without a pinned delay, and the pool's only connection is back and idle halfway through the pause.

## Planned

Not run yet. Each gets a full entry when it is.

| Id | Question | Feeds |
|---|---|---|
| E-003 | Load scenarios 1 to 4 against the SLOs and budgets | REQ-087, REQ-088 |
| E-006 | Mutation score of the engine's gate, templates and step cap (one Stryker run, if approved) | Test quality, SAD section 13 |
| E-007 | Eval rerun after any model id, provider or `PROMPT_VERSION` change; a drop of two or more cases is a regression to explain | REQ-078, REQ-101, REQ-116 |
