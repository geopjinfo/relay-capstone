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

## E-002 Retry delays against a `mode: down` outage
- **Question:** do the D-012 retry delays let a run finish after the 20 s `mode: down` outage we demo, and how long does it take?
- **Scenario:** one `wf_expense_approval` run (`amount_usd: 40`, one email send) with the mock world down from before the first attempt until 20 s after it, then `mode: ok`.
- **Setup:** the commit that adds these drills, on main a1c4d64, the product worker with its defaults (`HTTP_MAX_RETRIES=5`, `RETRY_BASE_MS=2000`, `RETRY_CAP_MS=30000`, equal jitter), lease 5 s, `postgres:16-alpine`, the pack's `mock_world.py`, 4 vCPU and 15 GB RAM Linux container.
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
| E-003 | Load scenarios 1 to 4 against the SLOs and budgets | REQ-087, REQ-088 |
| E-004 | Query plans at 10,000 runs: claim, trace read, pending approvals | SAD 13.1.5 indexes |
| E-005 | Backup and restore drill: time from an empty volume to a green smoke test | v1.0 readiness checklist |
| E-006 | Mutation score of the engine's gate, templates and step cap (one Stryker run, if approved) | Test quality, SAD section 13 |
| E-007 | Eval rerun after any model id, provider or `PROMPT_VERSION` change; a drop of two or more cases is a regression to explain | REQ-078, REQ-101, REQ-116 |
