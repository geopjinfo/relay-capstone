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

## E-003 Load scenarios 1 to 4 on core compose
- **Question:** do the SAD section 2 SLOs hold under the four load scenarios: trigger p99 under 150 ms at 20 rps, schedule-to-start p95 under 2 s with an idle worker, completion at `fail_rate: 0.3` of at least 99.7% of sends with 0 duplicates, and trace read p95 under 100 ms for a 50-step run (REQ-087, REQ-088)?
- **Scenario:** 1 to 4 from SAD section 2, as `scripts/load.mjs` runs them.
- **Setup:** the commit that adds `scripts/load.mjs`, on main 1e6e05d. Core `docker compose up` (Postgres 16.16, mock world, mock LLM, migrate, api, worker) with `AI_PROVIDER=mock`, images built locally. Worker defaults: `WORKER_CONCURRENCY=1`, `WORKER_POLL_MS=500`, lease 20 s, `HTTP_MAX_RETRIES=5`, base 2 s, cap 30 s. One worker unless stated. The mock world was reset before each scenario. The database already held the runs of the earlier scenarios (up to 7,700 runs by the last one). The load generator ran on the same 4 vCPU, 15 GB RAM Linux host.
- **Command:** `RELAY_DEMO_TOKEN=... pnpm load -- --scenario N`, defaults `--rps 20 --seconds 120`, and `--count 500` for scenario 2. Schedule-to-start is each run's `started_at - created_at` from `GET /runs/{id}`; the metric `relay_step_schedule_to_start_seconds` wasn't read.
- **Result:**

| Scenario | Requests | Trigger p50 / p95 / p99 ms | Runs | Schedule-to-start p50 / p95 / p99 ms | Drain |
|---|---|---|---|---|---|
| 1, one worker | 2,400, all 202 | 7.8 / 11.1 / 18.7 | 2,400 succeeded | 258 / 482 / 501 | Kept pace: last run done 119.7 s after the first started |
| 1, two workers | 2,400, all 202 | 7.3 / 10.2 / 13.6 | 2,400 succeeded | 241 / 456 / 491 | As above |
| 2, 500 queued, worker stopped, then started | 500, all 202 | n/a | 500 succeeded | n/a (the queue wait is the scenario) | 15.6 s for 500 runs, about 32 runs a second on one worker; first claim 2.0 s after `docker compose start worker` |
| 3, scenario 1 at `fail_rate: 0.3` | 2,400, all 202 | 7.1 / 10.2 / 14.3 | 2,398 succeeded, 2 failed | 251 / 484 / 504 | 163.4 s, retries included |
| 4, trace reads during scenario 1 | 2,147 reads of a finished 50-step run, all 200 | Trace read 5.4 / 8.0 / 11.4 | 2,400 background runs succeeded | n/a | n/a |

  - Scenario 3: the two failed runs each made 6 attempts and ended `upstream_http`, as D-012 allows. `duplication_check.py`: 2,398 executed, 0 duplicates, 0 replays, exit 0.
- **Against target:** all met.
  - Trigger p99 is 18.7 ms against 150 ms.
  - Schedule-to-start p95 is 482 ms against 2 s. It's dominated by the 500 ms poll.
  - Completion at `fail_rate: 0.3` is 99.92% against 99.7%, with 0 duplicates. Two failures is what 0.3^6 predicts (1.75 expected).
  - Trace read p95 is 8.0 ms against 100 ms.
  - Scenario 2's queue drained at about 32 runs a second. SAD section 2 claims no throughput target.
- **Decision:** keep the targets and defaults (D-181). The claim's visit to every due job (E-004 "Watch") didn't show up with 500 queued, because the drain kept pace.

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

## Planned

Not run yet. Each gets a full entry when it is.

| Id | Question | Feeds |
|---|---|---|
| E-005 | Backup and restore drill: time from an empty volume to a green smoke test | v1.0 readiness checklist |
| E-006 | Mutation score of the engine's gate, templates and step cap (one Stryker run, if approved) | Test quality, SAD section 13 |
| E-007 | Eval rerun after any model id, provider or `PROMPT_VERSION` change; a drop of two or more cases is a regression to explain | REQ-078, REQ-101, REQ-116 |
