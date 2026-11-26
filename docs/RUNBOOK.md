# Relay runbook

What to check and what to do when Relay misbehaves. One entry per symptom: what you see, what to check, what to do. It doubles as the recovery notes for the demo.

**Status: planned.** Nothing here can run yet. The tables, metrics and routes are the planned ones from [SAD.md](architecture/SAD.md) sections 7, 12 and 13, and every command assumes the core compose stack with api and worker added. Check each command against the built system at the `v1.0-graded` gate ([PLAYBOOK.md section 11](PLAYBOOK.md#v10-readiness-checklist)).

## Before you start

| Need | Command |
|---|---|
| A SQL prompt | `docker compose exec postgres psql -U relay relay` |
| Is the api up, and can it reach Postgres? | `curl -s localhost:8080/health` (liveness), `curl -s localhost:8080/ready` (readiness) |
| Worker and api metrics | `curl -s <metrics port>/metrics` on each process; the internal ports aren't assigned yet (SAD section 17) |
| Logs for one run | `docker compose logs api worker \| grep '"trace_id":"<trace_id>"'`. Get the `trace_id` from `SELECT trace_id FROM runs WHERE id = '<run_id>'` |
| A run's trace | `curl -s -H "Authorization: Bearer $RELAY_DEMO_TOKEN" localhost:8080/runs/<run_id>` |
| The mock world ledger | `curl -s localhost:9210/admin/ledger` |
| Who holds what in Postgres | `SELECT application_name, state, xact_start, wait_event_type, left(query, 60) FROM pg_stat_activity WHERE datname = 'relay';` (`relay-api`, `relay-worker:<id>`, SAD 13.1.2) |

Capture before you change anything: the `run_id`s, their logs, `GET /runs/{id}` and the ledger. The incident steps and the postmortem template are in [PLAYBOOK.md section 15](PLAYBOOK.md#15-incidents-and-postmortems).

## Runs stuck in `running`

**You see.** A run shows `running` for minutes, and its trace isn't growing.

**Check.**
1. What its job is doing:
   ```sql
   SELECT j.state, j.run_at, j.lease_owner, j.lease_expires_at, j.lease_version, j.last_error, r.reclaim_count
   FROM jobs j JOIN runs r ON r.id = j.run_id WHERE j.run_id = '<run_id>';
   ```
2. Its open step: `SELECT step_seq, node_id, status, attempt, next_attempt_at, resume_at FROM steps WHERE run_id = '<run_id>' AND status IN ('dispatching', 'retry_wait', 'waiting');`
3. Is any worker running? `docker compose ps worker`.

**Act.**
- If the job is `ready` with `run_at` in the future, then it's a delay or a retry wait, and it's working as designed: it runs at `run_at`.
- If the job is `ready` and due but nothing claims it, then no worker is running or polling. Start one: `docker compose up -d worker`.
- If the job is `leased` and `lease_expires_at` has passed, then the worker died; the next poll of any worker reclaims it. If none does within one poll interval, check the worker is up.
- If `jobs.last_error` is set, then the worker hit a bug on this run (poison-run rule, SAD 9g). Read the error, open a `fix/` task, and leave the run: the reclaim cap ends it `failed` with that error.
- To stop it now: `POST /runs/<run_id>/cancel`. A leased run gets 202 and ends at the next checkpoint.

## Lease churn (reclaim storm)

**You see.** `relay_lease_reclaims_total` climbing (more than 3 in 10 minutes), or worker logs full of `lease lost` warnings.

**Check.**
1. Which runs: `SELECT id, reclaim_count, status FROM runs WHERE reclaim_count > 0 ORDER BY reclaim_count DESC LIMIT 20;`
2. Whether workers are restarting: `docker compose ps worker` and the container's restart count.
3. Heartbeat health: worker logs for heartbeat errors; `pg_stat_activity` for long waits from `relay-worker:*`.
4. Lease numbers: `WORKER_HEARTBEAT_MS` must be under half of `WORKER_LEASE_MS` (config refuses otherwise).

**Act.**
- If one run keeps coming back, then it's probably killing its worker or throwing in it. The reclaim cap ends it after 10. Capture its logs first.
- If every run churns, then the heartbeat isn't landing: the database is slow or the worker is starved (laptop sleep, CPU). Fix that before touching lease numbers.
- If the worker container keeps restarting, then read the first error in `docker compose logs worker`; a config error names the variable.

## Queue backlog

**You see.** `relay_queue_depth{state="ready"}` rising, or `relay_step_schedule_to_start_seconds` p95 over 5 s.

**Check.**
1. Due work: `SELECT count(*) FROM jobs WHERE state = 'ready' AND run_at <= now();`
2. Held work: `SELECT lease_owner, count(*) FROM jobs WHERE state = 'leased' GROUP BY 1;`
3. The pool gauge `relay_db_pool_connections{state="waiting"}`.

**Act.**
- If `waiting` is 0 and every worker is busy, then add workers or raise `WORKER_CONCURRENCY`, and check the connection budget first (SAD 13.1.5).
- If `waiting` is above 0, then the pool or the database is the limit, not the worker count. See "Database connections exhausted".
- If the backlog is a flood of webhook runs from one caller, then that's the open admission-control gap (SAD 13.1.4). Cancel the unwanted runs; the `/hooks` rate limit is a proposal.

## Mock world down

**You see.** Steps failing or in `retry_wait`; `relay_step_attempt_failures_total{class="transient"}` rising; `upstream_network` or `upstream_http` in step errors.

**Check.**
1. `curl -s localhost:9210/health`.
2. Failure injection left on: `curl -s localhost:9210/admin/config`. Look for `mode: down`, a `fail_rate` or `latency_ms`.

**Act.**
- If the config shows injection, then reset it: `curl -X POST localhost:9210/admin/config -H 'Content-Type: application/json' -d '{"mode": "ok", "fail_rate": 0, "latency_ms": 0}'`, the reset values `pack/scripts/mock_world.py` documents.
- If the process is down, then `docker compose up -d mock-world`. Runs in `retry_wait` continue on their own at `next_attempt_at`, with the same keys.
- If runs already ended `failed` because retries ran out, then they stay failed. Trigger new runs; a failed run isn't retried automatically.
- Don't `POST /admin/reset` mid-drill: it clears the key cache, so a re-send after it executes again instead of replaying.

## Postgres down

**You see.** The api returns 503 `database_unavailable`; `/ready` returns 503; the worker logs connection errors and backs off.

**Check.** `docker compose ps postgres` and `docker compose logs postgres`.

**Act.**
- `docker compose up -d postgres`. Nothing in memory is lost: every committed checkpoint is in the volume, and api and worker reconnect.
- If the volume is damaged, then restore from the last dump (SAD section 7, Data governance): `pg_restore --clean` into a fresh volume, then `pnpm verify:smoke`.

## Database connections exhausted

**You see.** Requests slow then 503; `relay_db_pool_connections{state="waiting"}` above 0; Postgres logs `too many connections`.

**Check.**
1. `SELECT application_name, state, count(*) FROM pg_stat_activity WHERE datname = 'relay' GROUP BY 1, 2 ORDER BY 3 DESC;`
2. Long or idle transactions: `SELECT pid, application_name, state, now() - xact_start AS age FROM pg_stat_activity WHERE state LIKE 'idle in transaction%' ORDER BY age DESC;`
3. The budget: api pools plus workers × (`WORKER_CONCURRENCY` + 1) plus `migrate` must stay under `max_connections` minus reserved (SAD 13.1.5).

**Act.**
- If one process holds most connections, then that's its pool size or a leak; restart it and file a `fix/` task with the counts.
- If sessions sit `idle in transaction`, then `idle_in_transaction_session_timeout` should end them (proposal, 15 s). Until it's set, end one by hand with `SELECT pg_terminate_backend(<pid>);`. Its transaction rolls back, and a worker's checkpoint is retried by the next claim.
- If the budget is simply over, then lower `DATABASE_POOL_MAX` or the worker count before raising `max_connections`.

## Approvals piling up

**You see.** The console's approvals page keeps growing; `relay_approvals_pending` rising.

**Check.**
1. `SELECT a.id, a.run_id, a.node_id, a.created_at FROM approvals a WHERE a.status = 'pending' ORDER BY a.created_at;`
2. Whether a run is looping through a gate: `SELECT run_id, count(*) FROM approvals GROUP BY 1 HAVING count(*) > 1 ORDER BY 2 DESC;`

**Act.**
- If they're real decisions, then decide them in the console or with `POST /approvals/<id>/approve` or `/reject`. A double click is safe: the second gets 409.
- If one run loops through its gate, then cancel it with `POST /runs/<run_id>/cancel`. Its pending approval goes `closed`, not `rejected`.
- Never `UPDATE approvals` by hand. Only the decision API sets `approved` or `rejected` (D-006); a hand-edited row is a gate bypass.

## Prism budget exhausted (add-on)

Applies only with `AI_PROVIDER=prism` and `--profile addons`.

**You see.** `ai` steps fail at once with a permanent 4xx from the gateway, the budget-exhausted code in the step error, and no retry (a 4xx is permanent, SAD section 6).

**Check.**
1. The step's `attempts`: the `x-prism-*` headers copied into `meta` show the key, alias and spend.
2. Prism-lite's usage row for the key and month, in its own schema ([addons.md section 3](architecture/addons.md#3-prism-lite-gateway-req-120)).
3. Held reservations that never settled: rows past `expires_at` that the sweeper hasn't released.

**Act.**
- If spend reached the budget, then it's working as designed. Raise the key's monthly budget in Prism-lite's config, or switch back to `AI_PROVIDER=mock` or `direct`. Failed runs stay failed; trigger new ones.
- If spend is low but holds are high, then reservations leaked. Check the sweeper is running; it releases holds past `expires_at`.

## Cancel or reset

- **Cancel one run:** `POST /runs/<run_id>/cancel`. 200 if it wasn't leased, 202 if a worker holds it, 409 if it already ended.
- **Clear the mock world between drills:** `curl -X POST localhost:9210/admin/reset`. Only between runs, never during one.
- **Start the database over (local only):** `docker compose down -v` deletes the `pgdata` volume; then `docker compose up -d` and the planned migrate and seed commands. Run ids are random, so new runs never reuse an old id.
- **Roll back a release:** the steps in [SAD.md 13.1.6](architecture/SAD.md#1316-deployment-and-release).
