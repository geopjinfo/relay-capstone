<!-- doc: vetted 2026-12-12 -->
# Relay runbook

What to check and what to do when Relay misbehaves. One entry per symptom: what you see, what to check, what to do. It doubles as the recovery notes for the demo.

**Status: checked against the built system.** On 2026-11-27 every command and query here was run once against core `docker compose up` at commit `2df30f0`, except the ones marked otherwise: the Prism entry (checked separately, see there), `pg_terminate_backend` and the disk-full and restart actions, which need the failure first. The backup and restore drill below was run end to end. Every command assumes the core compose stack.

## Before you start

| Need | Command |
|---|---|
| `RELAY_DEMO_TOKEN` and the rest of `.env` in this shell | `set -a; . ./.env; set +a` (as in the README quick start). The token commands below need it. Under `RELAY_PROFILE=production` the demo token is off by default (REQ-276): use an API key from `key-create` in its place, or set `RELAY_DEMO_TOKEN_DISABLED=false` |
| A SQL prompt | `docker compose exec postgres psql -U relay relay` |
| Is the api up, and can it reach Postgres? | `curl -s localhost:8080/health` (liveness), `curl -s localhost:8080/ready` (readiness) |
| Is the worker alive? | `docker compose ps worker` shows `healthy` once its image `HEALTHCHECK` passes; by hand, `docker compose exec worker node -e "fetch('http://127.0.0.1:9464/health').then(r => console.log(r.status))"`. It checks the event loop only, not Postgres: a worker that can't reach the database logs claim errors and stays healthy |
| Worker and api metrics | `docker compose exec worker node -e "fetch('http://127.0.0.1:9464/metrics').then(r => r.text()).then(console.log)"`, and the same with `api` and port 9465. The metrics port isn't published to the host and the slim images have no `curl` (SAD section 11 and 13.1.6), so this runs Node's own `fetch` inside the container. Compose doesn't set `WORKER_METRICS_PORT` or `API_METRICS_PORT`, so the processes use the defaults 9464 and 9465 (SAD section 13). With two workers, add `--index 2` for the second |
| Logs for one run | `docker compose logs api worker \| grep '"trace_id":"<trace_id>"'`. Get the `trace_id` from `SELECT trace_id FROM runs WHERE id = '<run_id>'` |
| A run's trace | `curl -s -H "Authorization: Bearer $RELAY_DEMO_TOKEN" localhost:8080/runs/<run_id>` |
| The mock world ledger | `curl -s localhost:9210/admin/ledger` |
| Who holds what in Postgres | `SELECT application_name, state, xact_start, wait_event_type, left(query, 60) FROM pg_stat_activity WHERE datname = 'relay';` (`relay-api`, `relay-worker:<host>:<pid>:<random>`, SAD 13.1.2) |

Capture before you change anything: the `run_id`s, their logs, `GET /runs/{id}` and the ledger. The incident steps and the postmortem template are in [PLAYBOOK.md section 15](PLAYBOOK.md#15-incidents-and-postmortems).

## System health (production)
`relay doctor` (or `GET /ops/health` with an owner or admin session, or a key with `settings:manage`) answers the first questions in one call. Production profile only; graded has no route (REQ-375, D-1262). Owners and admins see the same checks in the console under Settings > Admin > System, with a link from each warning or failure to the section that fixes it, the live workers, and the instance: set `RELAY_VERSION` on the api (the image tag or commit) so it shows what is deployed, and check there that the KEK source is the one you meant during a rotation (REQ-433). The panel doesn't know when the last backup ran; see Backup and restore.

| Check | `warn` or `fail` means | Do |
|---|---|---|
| `clock` | Database and api clocks differ by more than 1 s (`warn`) or 5 s (`fail`). Leases use the database clock, logs the host's | Fix NTP on whichever host is off |
| `leases` | A lease expired more than 60 s ago and nothing reclaimed it. A suspended org's expired leases, which multi-mode claims leave on purpose until the suspension is lifted, are not counted (D-2269) | See Lease churn and Workers saturated below; check `docker compose ps worker` |
| `queue` | Work is due and no worker is live (`fail`) | Start a worker; see Queue backlog |
| `retention` | More than ten purge batches behind, or no purge login | See Run retention; set `DATABASE_PURGE_URL` |
| `migrations` | A bundled migration isn't applied (`fail`), or the database has one this api doesn't know (`warn`, an older api on a newer schema) | `pnpm db:migrate`, or finish the rollout of the newer api |
| `workers` | No live worker, mixed versions or feature sets, or a lease holder that never announced itself | Expected mid-rollout; otherwise see Rolling out a feature the worker must support |
| `backup` | The newest recorded backup is over 26 hours old on the database clock (`warn`). `off` means none is recorded: only `pnpm db:backup` and `pnpm db:pitr base` record one | Take one now and check the schedule; see Backup and restore |

`relay doctor --strict` exits 1 on any warning, for the last step of a deploy. Before a tag, save the gate's output (`pnpm gate:graded 2>&1 | tee gate.log`) and run `node scripts/release-notes.mjs --gate-log gate.log` (PLAYBOOK, Releases).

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
- If the job is `ready` with `run_at + priority_ms` in the future, then it's a delay or a retry wait, and it's working as designed: it runs then. `run_at` alone is the due time only when `priority_ms` is 0; a high-priority run's `run_at` is its credit earlier (REQ-265).
- If the job is `ready` and due but nothing claims it, then no worker is running or polling. Start one: `docker compose up -d worker`.
- If the job is `leased` and `lease_expires_at` has passed, then the worker died; the next poll of any worker reclaims it. If none does within one poll interval, check the worker is up.
- If `jobs.last_error` starts with `internal_error:`, then the worker hit a bug on this run (poison-run rule, SAD 9g). Read the error, open a `fix/` task, and leave the run: the reclaim cap ends it `failed` with that error.
- If `jobs.last_error` starts with `database_failure:`, then a checkpoint failed on a database error and the worker handed the run back (REQ-646). Check the database first ("Postgres down"). The run resumes on its own; if the same error keeps coming back on every claim, for example a statement timeout, the reclaim cap ends it `failed` with that error.
- To stop it now: `POST /runs/<run_id>/cancel`. A leased run gets 202 and ends at the next checkpoint.

## Lease churn (reclaim storm)

**You see.** `relay_lease_reclaims_total` climbing (more than 3 in 10 minutes), `relay_lease_lost_total` rising on the worker that lost the runs, or worker logs full of `lease lost` or `run released after a database failure` warnings.

**Check.**
1. Which runs: `SELECT id, reclaim_count, status FROM runs WHERE reclaim_count > 0 ORDER BY reclaim_count DESC LIMIT 20;`
2. Whether workers are restarting: `docker compose ps worker` and the container's restart count.
3. Heartbeat health: worker logs for heartbeat errors; `pg_stat_activity` for long waits from `relay-worker:*`.
4. Lease numbers: `WORKER_HEARTBEAT_MS` must be under half of `WORKER_LEASE_MS` (config refuses otherwise). Production defaults to a 10 s lease and 2.5 s heartbeat (D-1691); if leases lapse under live workers on slow hardware, set `WORKER_LEASE_MS=20000` and measure with `pnpm drill:takeover` (E-026) before going lower again. A worker that stalls inside a transaction, rather than dying, keeps its job row locked until `DATABASE_IDLE_TX_TIMEOUT_MS` (15 s) ends the session, so its runs move after that, not after the lease.

**Act.**
- If the logs show `run released after a database failure`, then the database dropped connections or failed checkpoints and the worker handed those runs back (REQ-646). Go to "Postgres down" and the database's own logs; the runs resume without help.
- If one run keeps coming back, then it's probably killing its worker or throwing in it. The reclaim cap ends it after 10. Capture its logs first.
- If every run churns, then the heartbeat isn't landing: the database is slow or the worker is starved (laptop sleep, CPU). Fix that before touching lease numbers.
- If the worker container keeps restarting, then read the first error in `docker compose logs worker`; a config error names the variable.

## Queue backlog

**You see.** `relay_queue_depth{state="ready"}` rising, or `relay_step_schedule_to_start_seconds` p95 over 5 s.

**Check.**
1. Due work: `SELECT count(*) FROM jobs WHERE state = 'ready' AND run_at + priority_ms * interval '1 millisecond' <= now();`
2. Held work: `SELECT lease_owner, count(*) FROM jobs WHERE state = 'leased' GROUP BY 1;`
3. The pool gauge `relay_db_pool_connections{state="waiting"}`.

**Act.**
- If `waiting` is 0 and every worker is busy, then add workers or raise `WORKER_CONCURRENCY`, and check the connection budget first (SAD 13.1.5).
- If `waiting` is above 0, then the pool or the database is the limit, not the worker count. See "Database connections exhausted".
- If the backlog is a flood of webhook runs from one caller, then under production the `/hooks` rate limits ("Rate limits") and queue admission ("Queue admission") bound it; cancel the unwanted runs. Under graded neither is on.
- To size workers for a target rate: slots (workers × `WORKER_CONCURRENCY`) = runs a second × (upstream calls per run × upstream latency + about 30 ms) (E-013, measured at one call per run). Above that rate the backlog grows without end. The rule holds up to the box's own ceiling, about 140 to 150 runs a second on 4 vCPU in E-013; past that, add hosts, not slots. Worked numbers and estimates: [CAPACITY.md](CAPACITY.md).
- In multi mode, to see whose backlog it is: `max by (org_id) (relay_org_jobs_due)` names the `RELAY_ORG_DUE_TOP_N` orgs (default 10) with the most due ready jobs, the rest under `org_id="other"`, refreshed every 30 s (REQ-745). Each org is counted to 10,000, so 10,000 means at least that many; a "read hit its budget" warning in the worker log means more orgs were flooded than one read covers, and the counts are lower bounds. One org far above the others is a noisy neighbour: without fair claiming, the other orgs wait behind its whole backlog, and adding workers only shortens that wait as fast as the backlog drains (E-034). `histogram_quantile(0.95, sum by (le) (rate(relay_queue_wait_seconds_bucket[5m])))` is the due-to-claim wait across every org, with buckets up to 30 minutes; it has no org label, so for one org's wait read its runs in the database. KEDA still scales on total due work, not on either of these.

## Workers saturated

`RelayWorkersSaturated` means the worker Deployment has been at the KEDA HPA ceiling for 15 minutes while the 15-minute trend in due and leased jobs has stayed positive.

First raise `keda.maxReplicas` within the REQ-642 Postgres connection budget. If the budget prevents adding replicas or due work still grows at the new ceiling, follow the scale ladder. [Kubernetes (Helm)](#kubernetes-helm), [ADR-0008](adr/0008-queue-and-scaling.md).

## Noisy neighbour

Multi mode only (REQ-785, D-2232). Not yet run against a live multi-mode stack: the alert is checked by promtool's rule tests, the query below by reading the schema.

**You see.** `RelayNoisyNeighbour` (ticket), labelled with the `org_id` it names: for 10 minutes that org has held over 50% of all due ready jobs (`max by (org_id) (relay_org_jobs_due)`, summed over the top N and `other`) or has been at the 10,000 count cap, at least one other org has had due work too, and the due-to-claim p95 across every org (`relay_queue_wait_seconds`) has been over 30 s. On Grafana's Relay overview, the "Fair share (multi mode)" row shows the same three things: queue wait p50/p95/p99, total due work, and the top orgs by due work. Without fair claiming, the other orgs wait behind that org's whole backlog: in the REQ-740 drill (E-033, E-034) a one-run-a-second org waited 59 to 186 s at p95 behind a 10,000-run flood, and adding workers shortened that only as fast as the flood drained.

**Check.**
- Is it still one org? The "Top orgs by due work" panel, or `sort_desc(max by (org_id) (max_over_time(relay_org_jobs_due[2m])))` in Prometheus. The gauge is up to 30 s stale and names only the `RELAY_ORG_DUE_TOP_N` largest orgs (default 10); `other` is everyone else and never fires the alert. The alert and the panels take each org's highest read in the last 2 minutes, because a failed read clears the gauge and would otherwise restart the 10 minutes.
- Counts at the cap are lower bounds. Each org is counted to 10,000 (`ORG_DUE_CAP`, REQ-745), so an org showing 10,000 has at least that many, and with two or more orgs there the share can't be told from the gauge. The alert then fires for every org at the cap that has another org's due work beside it, without the share test; several tickets at once mean several floods, or one org at the cap beside others that are large too. Read the true counts with the query below.
- Are other orgs actually waiting? The histogram has no org label, so its p95 includes the big org's own claims, which wait behind its own backlog even with a fair claim. Read each org's oldest due job as the database owner (row-level security hides other orgs from the api role). During a flood an unbounded count over `jobs` reads every ready row, so this one takes the oldest 100,000 due jobs off the ready index and counts within them: `SELECT org_id, count(*) AS due, now() - min(run_at) AS oldest FROM (SELECT org_id, run_at FROM jobs WHERE state = 'ready' AND run_at <= now() ORDER BY run_at LIMIT 100000) j GROUP BY org_id ORDER BY due DESC LIMIT 20;` (priority credit left out; an org missing from it has nothing among the oldest 100,000, and `due` is a count within those only). Run it once, not on a loop. If only the named org has old jobs, its neighbours are being served and the ticket can wait.
- Is it a flood or the workers? If every org's oldest job is old and the backlog isn't one org's, see Queue backlog and Workers saturated instead.

**Do.**
- Short burst that is draining: wait. A 10,000-run flood drained in 1 to 3.5 minutes in E-034; the 10-minute `for` keeps those from ticketing.
- Find out why the org is flooding (a webhook loop, a schedule set too tight, a bulk re-run) and ask its owner to stop it; cancel unwanted runs ([Bulk cancel and re-run](#bulk-cancel-and-re-run)).
- Platform operator (REQ-780, `RELAY_OPERATOR_USER_IDS`): `PUT /operator/orgs/{orgId}/limits` lowers the org's limits, and `POST /operator/orgs/{orgId}/suspend` with a reason refuses its new triggers, webhooks and scheduled fires. In multi mode no worker claim takes a suspended org's jobs, expired leases included (REQ-780 part two), so its backlog waits while everyone else runs.
- Fair claim (REQ-742, `RELAY_FAIR_CLAIM=true` on every worker, with `RELAY_FAIR_ORG_CAP` for a per-org running cap): round robin across orgs with due work, so a neighbour waits about one claim cycle instead of the whole backlog. It is off by default; E-037 has its drill numbers. With it on, expect the alert to keep firing while the big org's own jobs wait; use the Check query to confirm the others are served.
- Adding workers (Workers saturated) shortens everyone's wait only as fast as the flood drains; it doesn't make the claim fair.

**Tuning.** Compose: the thresholds sit in `ops/observability/prometheus/rules/relay-alerts.rules.yml`; change them there and in the matching `tests/relay-rules.test.yml` case, then `pnpm obs:check`. Helm: `noisyNeighbourRule.enabled=true` renders an opt-in PrometheusRule (Prometheus Operator) for the release's workers, with `dueShare` (0.5), `queueWaitP95Seconds` (30) and `for` (10m, a Prometheus duration; anything else refuses to render); it refuses to render unless `worker.env.RELAY_TENANCY` is `multi` (it checks `worker.env` only, not the worker Secret). A `dueShare` under 0.5 can fire for several orgs at once. The 10,000 cap branch is fixed, not a value, because it mirrors the worker's count. The rule selects `namespace` and `deployment` labels, so the worker scrape must carry them, matching the worker Deployment, such as `default` and `relay-worker`, as for KEDA's Prometheus trigger ([Kubernetes (Helm)](#kubernetes-helm)); without them the rule reads nothing and never fires.

## Mock world down

**You see.** Steps failing or in `retry_wait`; `relay_step_attempt_failures_total{class="transient"}` rising; `upstream_network` or `upstream_http` in step errors.

**Check.**
1. `curl -s localhost:9210/health`.
2. Failure injection left on: `curl -s localhost:9210/admin/config`. Look for `mode: down`, a `fail_rate` or `latency_ms`.

**Act.**
- If the config shows injection, then reset it: `curl -X POST localhost:9210/admin/config -H 'Content-Type: application/json' -d '{"mode": "ok", "fail_rate": 0, "latency_ms": 0}'`, the reset values `pack/scripts/mock_world.py` documents.
- If the process is down, then `docker compose up -d mock-world`. Runs in `retry_wait` continue on their own at `next_attempt_at`, with the same keys. The new process starts with an empty key cache and ledger (SAD 9c, "Mock world state"), so a call that landed before the stop executes again on its re-send, and the duplication check can't see the first one. Any drill or verification result from before the restart is void: note it, `POST /admin/reset`, and run the drill again. To simulate an outage, use `mode: down`; never stop the process mid-drill. With the loopback forwarder in the worker (D-016, SAD section 13, deployment view), the worker needs no restart: the forwarder reconnects on the next call.
- If runs already ended `failed` because retries ran out, then they stay failed. Trigger new runs; a failed run isn't retried automatically.
- Don't `POST /admin/reset` mid-drill: it clears the key cache, so a re-send after it executes again instead of replaying.

## Postgres down

**You see.** The api returns 503 `database_unavailable`; `/ready` returns 503; the worker logs connection errors and backs off.

**Check.** `docker compose ps postgres` and `docker compose logs postgres`.

**Act.**
- `docker compose up -d postgres`. Nothing in memory is lost: every committed checkpoint is in the volume, and api and worker reconnect.
- If the volume is damaged, then restore from the last dump. See "Backup and restore" below.

## Database connections exhausted

**You see.** Requests slow then 503; `relay_db_pool_connections{state="waiting"}` above 0; Postgres logs `too many connections`.

**Check.**
1. `SELECT application_name, state, count(*) FROM pg_stat_activity WHERE datname = 'relay' GROUP BY 1, 2 ORDER BY 3 DESC;`
2. Long or idle transactions: `SELECT pid, application_name, state, now() - xact_start AS age FROM pg_stat_activity WHERE state LIKE 'idle in transaction%' ORDER BY age DESC;`
3. The budget: api pools plus workers × (`WORKER_CONCURRENCY` + 1) plus `migrate` must stay under `max_connections` minus reserved (SAD 13.1.5).

**Act.**
- If one process holds most connections, then that's its pool size or a leak; restart it and file a `fix/` task with the counts.
- If sessions sit `idle in transaction`, then `idle_in_transaction_session_timeout` ends them after `DATABASE_IDLE_TX_TIMEOUT_MS` (15 s by default; both pools set it). To end one sooner, use `SELECT pg_terminate_backend(<pid>);`. Its transaction rolls back, and a worker's checkpoint is retried by the next claim.
- If the budget is simply over, then lower `DATABASE_POOL_MAX` or the worker count before raising `max_connections`.

## Approvals piling up

**You see.** The console's approvals page keeps growing (`relay_approvals_pending` on the api's metrics port shows the count, SAD section 12).

**Check.**
1. `SELECT a.id, a.run_id, a.node_id, a.created_at FROM approvals a WHERE a.status = 'pending' ORDER BY a.created_at;`
2. Whether a run is looping through a gate: `SELECT run_id, count(*) FROM approvals GROUP BY 1 HAVING count(*) > 1 ORDER BY 2 DESC;`

**Act.**
- If they're real decisions, then decide them in the console or with `POST /approvals/<id>/approve` or `/reject`. A double click is safe: the second gets 409.
- If one run loops through its gate, then cancel it with `POST /runs/<run_id>/cancel`. Its pending approval goes `closed`, not `rejected`.
- If the named approvers are away, then give the gate backup approvers: `PUT /workflows/<id>/approval-policies/<node>` with `escalate_after_seconds` and `escalation_user_ids` (REQ-488). Only runs started after that version follow it; a backup approver who tries early gets 403 "until it escalates", and their decisions are audited with `escalated: true`.
- To see which gates are late, `GET /approvals/sla` lists pending gates oldest first with `waiting_seconds`, `due_at` and `overdue`; `GET /approvals/stats?days=7` shows which workflows' gates take longest to decide (REQ-489).
- If each run needs a different approver (an employee's manager, say), then set `assignee_input_path` to where the run's input holds that person's email, such as `manager.email` (REQ-488 part three). Keep `approver_user_ids` or `escalation_user_ids` as the fallback, since an input naming nobody in the workspace leaves only them. The input comes from whoever triggers the run, so they can name any member as an extra approver: for gates where only specific people may decide, use `approver_user_ids` alone and no path. A `required_approvals` that needs the assignee's vote also needs backup approvers or an expiry. `GET /approvals/<id>/votes` shows who `assignee_user_id` resolved to. If it is null, check that the email is a member's and that the account is not disabled.
- If approvers miss the first message, then set `remind_every_seconds` (300 or more) on the policy (REQ-488 part two). With `RELAY_WEBHOOKS` on, the api repeats the gate's `run.waiting_approval` notice to the subscribed channels every interval, at most 20 times, prefixed "Reminder N:", and sends one "Escalated:" notice when the gate escalates. Nothing arrives: check that an endpoint is enabled and subscribed to `run.waiting_approval`, then look for `approval notice failed` in the api logs. `SELECT kind, number, sent_at FROM approval_notices WHERE approval_id = '<apr_…>'` shows what went out; a row with no delivery means no endpoint was subscribed at the time.
- Never `UPDATE approvals` by hand. Only the decision API sets `approved` or `rejected` (D-006); a hand-edited row is a gate bypass.

## Prism budget exhausted (add-on)

Applies only with `AI_PROVIDER=prism` and `--profile addons`. Checked against the add-on's tests and a container smoke run on 2026-11-28, not a full compose stack.

**You see.** `ai` steps fail at once with `model provider answered 402: monthly budget exhausted` in the step error, and no retry: a 402 is permanent (SAD section 6, [D-236](../DECISIONS.md)). A 429 `requests per minute exceeded` is the rate limit instead, and Relay retries it with backoff.

**Check.**
1. The step's `attempts`: the last successful call's `x-prism-*` headers in `meta` show the provider and cost.
2. The key's usage this month, in micro-dollars:
   ```sh
   docker compose exec postgres psql -U relay -c "SELECT k.id, k.monthly_budget_micros, u.month, u.spent_micros, u.reserved_micros FROM prism.keys k JOIN prism.usage u ON u.key_id = k.id ORDER BY u.month DESC"
   ```
3. Holds the sweeper should have released (overdue and still `held`):
   ```sh
   docker compose exec postgres psql -U relay -c "SELECT key_id, count(*), sum(hold_micros) FROM prism.reservations WHERE status = 'held' AND expires_at < now() GROUP BY key_id"
   ```

**Act.**
- If `spent_micros` reached the budget, then it's working as designed. Raise it with `UPDATE prism.keys SET monthly_budget_micros = <micros> WHERE id = '<key>'`, or for the demo key set `PRISM_DEMO_BUDGET_MICROS` and rerun `docker compose --profile addons run --rm prism-migrate`. Or switch back to `AI_PROVIDER=mock` or `direct`. Failed runs stay failed; trigger new ones.
- If spend is low but `reserved_micros` is high and step 3 shows rows, then holds leaked and the sweeper isn't running. Check `docker compose logs prism-lite` for `sweep failed`, and restart it; the next sweep releases them. Never edit `prism.usage` by hand: the totals must match the reservation rows.

## Runs failing

Alert "Runs failing" (SAD section 12): `failed` over 20% of all endings in 15 minutes. The worker's `relay_runs_ended_total` counts its endings; the api's `relay_runs_cancelled_by_api_total` counts the cancels and rejects it ends itself.

**You see.** Many runs ending `failed`; the console's run list mostly red.

**Check.**
1. Which codes: `SELECT error->>'code' AS code, count(*) FROM runs WHERE status = 'failed' AND finished_at > now() - interval '15 minutes' GROUP BY 1 ORDER BY 2 DESC;`
2. Which workflows: the same query grouped by `workflow_id`.
3. One example trace: `GET /runs/<run_id>` and the failing step's `error` and `attempts`.

**Act.**
- If the code is `upstream_timeout`, `upstream_network` or `upstream_http`, then an upstream is down or injected. See "Mock world down", or "AI steps failing" for `ai` steps.
- If it's `ai_output_invalid`, then see "AI steps failing".
- If it's `max_steps_exceeded`, then a definition loops. Expected for `wf_runaway`; for any other workflow, read its definition and fix the loop.
- If it's `max_reclaims_exceeded`, then it's a poison run (SAD 9g). See "Runs stuck in `running`" and file a `fix/` task with `jobs.last_error`.
- If it's `template_unresolved` or `response_too_large`, then a definition and its upstream disagree. These are permanent; fix the definition, then trigger new runs.
- Failed runs stay failed. Trigger new ones after the cause is fixed.

## AI steps failing

Covers the alert "Model output breaking" (SAD section 12). That alert reads the worker's `relay_ai_schema_failures_total{attempt}`: a rise in `attempt="1"` alone means the repair is saving the runs, a rise in `attempt="2"` means steps are failing `ai_output_invalid`.

**You see.** `ai` steps ending `failed` with `ai_output_invalid` (schema failures), or with `upstream_*` codes (provider down, refusing or rate limiting).

**Check.**
1. The step's `attempts` in `GET /runs/<run_id>`: the raw model reply, `finish_reason`, `model_returned` and the Ajv errors for each call.
2. Which provider is configured: `AI_PROVIDER`, `AI_BASE_URL` and `AI_MODEL` in the worker's env (`docker compose exec worker env | grep -E '^AI_(PROVIDER|BASE_URL|MODEL)='`, which leaves `AI_API_KEY` out on purpose).
3. With `AI_PROVIDER=mock`: `curl -s localhost:9001/health` and `curl -s localhost:9001/admin/config` for `mode`, `fail_rate` or `latency_ms`.
4. Failed `ai` attempts: `relay_step_attempt_failures_total{node_type="ai"}` on the worker's metrics port. Which call of an attempt failed validation is in the step's `attempts` (check 1).

**Act.**
- If every attempt is `ai_output_invalid` with prose replies, then the model isn't following the schema. With the mock LLM that is expected (it answers in prose, SAD 9e). With a real model, check `finish_reason`: `length` means `AI_MAX_TOKENS` is too low; otherwise a model or `PROMPT_VERSION` change caused it, so rerun the eval (EXPERIMENTS.md E-007) before changing anything.
- If the step error is a 401 or 404 from the provider, then the key or model id is wrong (`.env.example` defaults, SAD 9e). Fix the env and restart the worker. These are permanent, so the failed runs stay failed.
- If the step error is `upstream_http` with a message saying the provider answered 200 with an error, then OpenRouter passed on an error from the upstream it routed to. Its code decides the class, as for an HTTP status: 5xx, 408 and 429 retry on their own, other 4xx fail, and a code that isn't a number (`server_error`, say) retries. With `allow_fallbacks: false` in `AI_PROVIDER_ROUTING` it won't move to another host, which is the point of the pin (D-590).
- If the errors are 5xx, 429 or timeouts, then the provider is down or rate limiting. Steps retry with backoff on their own. For the mock: reset it with `curl -X POST localhost:9001/admin/config -H 'Content-Type: application/json' -d '{"mode": "ok", "fail_rate": 0, "latency_ms": 0}'`. For a real provider on demo day, switch to the fallback in [DEMO.md](DEMO.md#fallback-when-the-real-model-fails).
- If a real model keeps failing the schema, turn on structured output in the worker (`RELAY_AI_STRUCTURED_OUTPUT=true`, production with `AI_PROVIDER=direct` only, REQ-428) and restart it. The provider then sends the schema as `response_format`. A 400 that names `response_format` or the schema means the model or provider doesn't take it: turn the flag off again.
- Never loosen an `output_schema` to make a failure go away; the schema is the control (D-007).

## Postgres disk full

**You see.** Postgres logs `No space left on device` or `could not extend file`; writes fail, so the api returns 500 or 503 and checkpoints fail; Postgres may stop.

**Check.**
1. `docker system df` and `df -h` on the host (Docker Desktop: the VM disk size in its settings).
2. Inside the container: `docker compose exec postgres df -h /var/lib/postgresql/data`.
3. What grew: `SELECT relname, pg_size_pretty(pg_total_relation_size(relid)) FROM pg_statio_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 10;`, and the container logs under Docker's data directory if log rotation isn't set (SAD section 13, compose baseline).

**Act.**
- Free space outside Postgres first: `docker image prune`, `docker builder prune`, and old dumps in `backups/` beyond the three kept (SAD section 7).
- Never delete files inside the `pgdata` volume by hand, including `pg_wal`. That corrupts the database.
- Then `docker compose restart postgres` if it stopped. Committed checkpoints are safe; runs resume.
- If the data itself is the problem, then the deferred purge is the long-term fix (SAD 13.1.5). For the demo database, `docker compose down -v` after a dump is acceptable.

## `jobs` table bloat

**You see.** The claim query slowing down over a long session; `jobs` much larger on disk than its row count suggests.

**Check.**
```sql
SELECT relname, n_live_tup, n_dead_tup, last_autovacuum, autovacuum_count
FROM pg_stat_user_tables WHERE relname IN ('jobs', 'steps', 'runs');
```

**Act.**
- Migration 0037 lets heartbeats use HOT updates when the heap page has room. If `n_dead_tup` stays above ten times `n_live_tup` on `jobs` after autovacuum has run, record those counts and the HOT update ratio from EXPERIMENTS.md E-015 in a `fix/` task.
- Right now, `VACUUM (VERBOSE) jobs;` is safe while the system runs. Don't run `VACUUM FULL` on a live stack: it locks the table and blocks every claim and heartbeat.

## Backfills on a large table

**You see.** A deploy about to run a migration that fills a column on every row of `jobs`, such as 0144 (REQ-741, `org_id`). The `UPDATE` holds each row's lock until the migration commits: claims skip ready jobs it has touched and a heartbeat on a leased one waits. A lease whose heartbeat waits longer than `WORKER_LEASE_MS` (10 s by default, 20 s under graded) expires, and its worker's next checkpoint fails the fence, so the job runs again from its last checkpoint.

**Act.**
- Prebuild the migration's index whenever the queue is live (Indexes on a large table). Otherwise its `CREATE INDEX` holds a `SHARE` lock on `jobs` until commit and every claim, heartbeat and enqueue waits.
- Count the rows: `SELECT count(*) FROM jobs WHERE org_id IS NULL;`. 0144 took 2.1 s for 100,000 rows and 10.2 s for 500,000, index included (D-2013).
- If that estimate is well under `WORKER_LEASE_MS`, deploy as usual. Otherwise scale the worker to zero, run the migration, then scale it back. Runs wait in the queue and nothing is lost.
- Migration 0149 (REQ-767) fills `org_id` on `audit_events`. Writers only insert, so its row locks hold up no request; only a retention purge waits for it. On a large trail, deploy 0148 first, then fill one monthly partition per transaction, oldest first, so 0149 finds nothing to do. The api's reads see every row throughout, since its org policy only arrives with 0149:
  ```sql
  -- For each partition listed by: SELECT inhrelid::regclass FROM pg_inherits WHERE inhparent = 'audit_events'::regclass;
  UPDATE <partition> e SET org_id = w.org_id FROM workspaces w
   WHERE w.id = e.workspace_id AND e.org_id IS NULL;
  ```

## Indexes on a large table

**You see.** A deploy about to run a migration that adds an index to a large table. A plain `CREATE INDEX` blocks inserts and updates on the table until the build finishes.

**Act.** Before the deploy, build each index from the migration file by hand with `CONCURRENTLY`, one at a time, outside a transaction. For example, use the second statement for migration 0037.
```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS runs_status_created_id_idx ON runs (status, created_at DESC, id DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS jobs_leased_run_at_idx ON jobs (run_at) WHERE state = 'leased';
```
- Migration 0074 (REQ-371) adds `CREATE INDEX CONCURRENTLY IF NOT EXISTS approvals_decided_idx ON approvals (workspace_id, decided_at, id) WHERE status IN ('approved', 'rejected');`. Without the prebuild, new gates and decisions wait for the build.
- Migration 0110 (REQ-385) adds `CREATE INDEX CONCURRENTLY IF NOT EXISTS jobs_intake_held_idx ON jobs (workspace_id, run_id) WHERE intake_held_at IS NOT NULL AND state = 'parked';`. It is empty until a hold is placed, but the build still scans `jobs`, and without the prebuild claims and checkpoints wait for it. The migration refuses to finish if the index exists but is invalid or a different shape.
- Migration 0208 (REQ-287, D-2686) adds `CREATE INDEX CONCURRENTLY IF NOT EXISTS approval_votes_workspace_id_idx ON approval_votes (workspace_id);`. Without the prebuild, votes on N-of-M gates wait for the build. Like 0110, it refuses to finish if the index exists but is invalid or a different shape.
- Migration 0212 (REQ-376, D-2911) adds `CREATE INDEX CONCURRENTLY IF NOT EXISTS runs_workflow_created_id_idx ON runs (workflow_id, created_at DESC, id DESC);`. Without the prebuild, every new run and status change waits for the build. Like 0110, it refuses to finish if the index exists but is invalid or a different shape.
- Migration 0104 (REQ-591) indexes the partitioned `audit_events`, where `CONCURRENTLY` only works per partition. Create the parent index empty, build each partition's index concurrently, then attach each one:
  ```sql
  CREATE INDEX IF NOT EXISTS audit_events_workflow_edits ON ONLY audit_events (workspace_id, target_id, id)
    WHERE target_type = 'workflow' AND action IN ('created', 'updated', 'published', 'rolled_back');
  -- For each partition listed by: SELECT inhrelid::regclass FROM pg_inherits WHERE inhparent = 'audit_events'::regclass;
  CREATE INDEX CONCURRENTLY IF NOT EXISTS <partition>_workflow_edits ON <partition> (workspace_id, target_id, id)
    WHERE target_type = 'workflow' AND action IN ('created', 'updated', 'published', 'rolled_back');
  ALTER INDEX audit_events_workflow_edits ATTACH PARTITION <partition>_workflow_edits;
  ```
  Skip a partition that already has the index, which happens when the sealer creates a partition after the parent index exists. The parent index turns valid once every partition's index is attached. Check `SELECT indisvalid FROM pg_index WHERE indexrelid = 'audit_events_workflow_edits'::regclass;` before the deploy: the migration skips an existing parent index even when it is still invalid.
- Migration 0106 (REQ-372) indexes the partitioned `audit_events`, where `CONCURRENTLY` only works per partition. Create the parent index empty, build each partition's index concurrently, then attach each one:
  ```sql
  CREATE INDEX IF NOT EXISTS audit_events_run_acknowledged ON ONLY audit_events (workspace_id, target_id, occurred_at)
    WHERE area = 'runs' AND action = 'acknowledged' AND target_type = 'run' AND outcome = 'success';
  -- For each partition listed by: SELECT inhrelid::regclass FROM pg_inherits WHERE inhparent = 'audit_events'::regclass;
  CREATE INDEX CONCURRENTLY IF NOT EXISTS <partition>_run_acknowledged ON <partition> (workspace_id, target_id, occurred_at)
    WHERE area = 'runs' AND action = 'acknowledged' AND target_type = 'run' AND outcome = 'success';
  ALTER INDEX audit_events_run_acknowledged ATTACH PARTITION <partition>_run_acknowledged;
  ```
  Skip a partition that already has the index, which happens when the sealer creates a partition after the parent index exists; the sealer's copy gets an automatic name, so look it up rather than by name: `SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = 'audit_events_run_acknowledged'::regclass;` lists the partitions' indexes already attached. The parent index turns valid once every partition's index is attached. Check `SELECT indisvalid FROM pg_index WHERE indexrelid = 'audit_events_run_acknowledged'::regclass;` before the deploy: the migration skips an existing parent index even when it is still invalid.
- Migration 0144 (REQ-741) adds `CREATE INDEX CONCURRENTLY IF NOT EXISTS jobs_ready_org_run_at_idx ON jobs (org_id, run_at) WHERE state = 'ready';`. Prebuild it after 0143, which adds the column. The migration refuses to finish if the index exists but is invalid or a different shape.
- Migration 0149 (REQ-767) indexes the partitioned `audit_events` by org. Prebuild it after 0148, which adds the column, the same way as 0106:
  ```sql
  CREATE INDEX IF NOT EXISTS audit_events_org_idx ON ONLY audit_events (org_id, occurred_at DESC, id DESC);
  -- For each partition without it:
  CREATE INDEX CONCURRENTLY IF NOT EXISTS <partition>_org_idx ON <partition> (org_id, occurred_at DESC, id DESC);
  ALTER INDEX audit_events_org_idx ATTACH PARTITION <partition>_org_idx;
  ```
  The migration refuses to finish while the parent index is invalid or a different shape.
- Migration 0120 (REQ-264) builds `jobs_concurrency_leased_idx`; prebuild it after 0119, which adds its columns (see Concurrency keys).
- The migration uses `CREATE INDEX IF NOT EXISTS`, so it then finds them and finishes at once.
- A failed concurrent build leaves an `INVALID` index under the same name, which the migration would skip. Check `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;`, drop any it lists and build them again.
- Apply 0037 in a quiet window even after the prebuild. It takes an exclusive lock on `jobs` for the whole migration, so claims and heartbeats wait until it commits (seconds after a prebuild, the full build time without one).
- 0036 can't be prebuilt: it adds `runs.failure_of` and indexes it in one migration, and it validates two `runs` checks while holding the `ADD COLUMN` lock. On a large `runs` table every read and write of `runs` waits for those scans, so stop the workers and apis for the upgrade window, or measure the scan time on a restored copy first.

### Undoing 0036, 0037 or 0142

Migrations are forward-only, and the previous release runs on both new schemas, so rolling back the app doesn't need either undone. If one must go, do it as the schema owner with the workers stopped, then the migration's row leaves `pgmigrations` in the same transaction.

0036: set `RELAY_FAILURE_ROUTING=false` on every api first, or the router can start a handler run mid-undo. Handler runs are relabelled `manual` so their history stays; delete them instead only if losing it is intended, since that cascades to their steps, approvals and jobs and can't be undone. The relabel locks `runs` without touching `jobs`, so with the workers stopped it can't cross a claim's lock order.
```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
UPDATE runs SET trigger_type = 'manual', failure_of = NULL WHERE trigger_type = 'on_failure';
DROP INDEX runs_failure_of_key;
ALTER TABLE runs DROP CONSTRAINT runs_failure_of_check;
ALTER TABLE runs DROP CONSTRAINT runs_trigger_type_check;
ALTER TABLE runs ADD CONSTRAINT runs_trigger_type_check CHECK (trigger_type IN ('manual', 'webhook', 'schedule'));
ALTER TABLE runs DROP COLUMN failure_of;
DELETE FROM pgmigrations WHERE name = '0036_failure_routing';
COMMIT;
```

0037: build the old index on its own first, outside a transaction, and check it is valid (`SELECT indisvalid FROM pg_index WHERE indexrelid = 'jobs_leased_expiry_idx'::regclass;`). The rest is one short transaction. The role resets are cluster-wide: every database sharing these roles loses the default, including a value an operator set on purpose.
```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS jobs_leased_expiry_idx ON jobs (lease_expires_at) WHERE state = 'leased';
```
```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE jobs IN ACCESS EXCLUSIVE MODE;
DROP INDEX jobs_leased_run_at_idx;
ALTER TABLE jobs RESET (fillfactor, autovacuum_vacuum_scale_factor);
ALTER ROLE relay_api RESET idle_in_transaction_session_timeout;
ALTER ROLE relay_worker RESET idle_in_transaction_session_timeout;
ALTER ROLE relay_purge RESET idle_in_transaction_session_timeout;
DELETE FROM pgmigrations WHERE name = '0037_jobs_hygiene';
COMMIT;
```

0142: one short transaction as the schema owner. Like 0037's, the resets are cluster-wide and also clear a value an operator set on purpose; login roles keep their own setting.
```sql
BEGIN;
ALTER ROLE relay_api RESET statement_timeout;
ALTER ROLE relay_worker RESET statement_timeout;
ALTER ROLE relay_purge RESET statement_timeout;
DELETE FROM pgmigrations WHERE name = '0142_role_statement_timeouts';
COMMIT;
```

For a live Prism-lite upgrade with large retention tables, run these statements as the Prism migration owner before running `prism-migrate`. Run each statement outside a transaction.

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS reservations_retention ON prism.reservations ((coalesce(settled_at, created_at)), id)
  WHERE status IN ('settled', 'released', 'expired');
CREATE INDEX CONCURRENTLY IF NOT EXISTS requests_retention ON prism.requests (created_at, id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS rate_retention ON prism.rate (minute, key_id);
```

Migration 0003 replaces the reservation status constraint under a brief exclusive lock. Migration 0007 validates it while allowing writes and checks that all three indexes are valid and match these definitions. Drop and rebuild a failed or mismatched prebuild before retrying the migration.

## Change feed falling behind

**Symptom.** `relay_change_feed_lag_seconds{consumer}` (the age of the oldest event the consumer hasn't handled) keeps growing, or `run_events` keeps growing past `RELAY_RUN_EVENTS_RETENTION_HOURS` (72).

**Why.** Readers only see events from transactions older than the oldest one still running on the server (REQ-235, D-335), so a long transaction anywhere on the Postgres server, in any database, holds every consumer back until it ends. A consumer whose batch keeps failing (`change feed batch failed` in the api log) doesn't move its cursor, and retention keeps every event after the slowest cursor.

**Fix.**
1. Find the oldest transaction: `SELECT pid, datname, application_name, xact_start, state FROM pg_stat_activity WHERE backend_xid IS NOT NULL ORDER BY xact_start LIMIT 5;` End it if it isn't yours to wait for (`SELECT pg_terminate_backend(<pid>)`). A forgotten prepared transaction holds the feed too: `SELECT gid, prepared, database FROM pg_prepared_xacts;`, then `ROLLBACK PREPARED '<gid>'`.
2. Read the cursors: `SELECT name, xact_id, event_id, updated_at FROM run_event_cursors;` A cursor whose consumer is gone for good (its feature turned off) holds retention: delete its row as the owner. It starts again at the head if the consumer comes back.
3. A failing batch is retried every pass with backoff up to 30 s; fix what the log names. The batch is handled once it succeeds, never twice.
4. `run event cursor … is ahead of this server's transaction ids` after a `pg_dump` restore or a move to a new cluster: transaction ids restarted lower, so every new event would sort behind the stored position. Set the cursor to the head as the owner, `UPDATE run_event_cursors SET (xact_id, event_id) = (SELECT xact_id, event_id FROM relay_run_events_head()) WHERE name = '<name>';`, accepting that events written before the restore and not yet handled are skipped.

### Permanently disable failure routing

1. Set `RELAY_FAILURE_ROUTING=false` on every API replica and roll out the change. Wait for every failure router running with the old setting to stop, including any batch in flight.
2. As the database owner, retire the cursor with `DELETE FROM run_event_cursors WHERE name = 'failures';` This discards the failure routing backlog and lets event and finished-run retention proceed past that cursor. If failure routing is enabled again, its cursor starts at the head.

## Event streams (SSE)

`GET /events` (production, `RELAY_EVENT_STREAM`) holds a connection open per console tab or client. Behind a reverse proxy, turn off response buffering for it and raise the read timeout above 15 s (the heartbeat): with Caddy nothing is needed; with nginx the api already sends `X-Accel-Buffering: no`. Each api process holds at most `RELAY_EVENTS_MAX_STREAMS` (500); past it a new stream gets 429 with `Retry-After: 5`, and EventSource retries after 3 s. Streams end on shutdown and clients reconnect with `Last-Event-ID`, so a deploy loses nothing. A stream whose credential is revoked ends within 60 s with `event: revoked`.

## Job wake-up

**You see.** With `RELAY_NOTIFY_WAKE` on: `relay_worker_wake_listening` at 0 on a worker, `job wake-up session lost; polling until it is back` in its log, or schedule-to-start p95 back near `WORKER_POLL_MS`. The gauge also reads 0 when the flag is off, so check the `worker profile and flags` line first.

**Why.** Each worker keeps one LISTEN session for `relay_job_ready` (REQ-236, D-338). While it is down the worker still claims on its poll, so runs are only slower to start, never lost. It reconnects with backoff up to 30 s.

**Check.**
1. Sessions: `SELECT application_name, state, backend_start FROM pg_stat_activity WHERE application_name LIKE 'relay-worker-listen:%';` One row per worker.
2. Behind PgBouncer or another transaction-mode pooler, LISTEN can't hold its session: set `DATABASE_LISTEN_URL` to a direct Postgres URL for the workers.
3. Connections: the session counts against `max_connections`, one per worker (SAD 13.1.5).

**Act.**
- If the sessions are missing and Postgres is up, then check the worker log for the connect error (auth, network, `too many connections`).
- To fall back to polling only, set `RELAY_NOTIFY_WAKE=false` and restart the workers; nothing else changes.
- With wake-up working, `WORKER_POLL_MS` can be raised (for example to 2000) to cut idle claim queries; jobs due later (retry backoff, `delay`) and expired leases are then picked up up to that much later.

## Outbound webhooks

`/webhooks` (production, `RELAY_WEBHOOKS` on the api and the workers, which needs `RELAY_SECRETS`) sends run status changes to receivers' URLs (REQ-237, REQ-467, D-339, D-340, D-690). Workers send them through the SSRF guard, and refuse to start with `RELAY_SSRF_GUARD=false` and webhooks on, so a receiver on a private address needs its `host:port` in `RELAY_SSRF_ALLOWLIST`. A receiver verifies `webhook-signature` with any Standard Webhooks library and dedupes on `webhook-id`, which stays the same across retries and manual redelivery. A point-in-time restore can hand a later event the feed position (`data.event_id`) of one a receiver already had; the `webhook-id` still differs, because each event records its WAL timeline and IDs after the first timeline include it (D-1934). A receiver should dedupe on `webhook-id`, never on `data.event_id`.

- **Add an endpoint:** As an owner or admin, use Settings → Admin → Outbound webhooks or `POST /webhooks` with `url`, `event_types` and an optional `workflow_id`. Choose from `run.queued`, `run.running`, `run.waiting_approval`, `run.succeeded`, `run.failed` and `run.cancelled`. Copy `secret` from the answer into the receiver: it is never shown again. Lost it: `POST /webhooks/<id>/rotate-secret`, which also stops the old one at once, so update the receiver straight after.
- **Notify a chat channel (REQ-440):** in the console, Settings → Outbound webhooks, choose "Send as" Slack message or Teams message and use Send test on the new row. Over the api, create the endpoint with `"kind": "slack"` and a Slack incoming webhook URL, or `"kind": "teams"` and the URL of a Teams workflow that posts webhook requests to a channel. Pick `run.failed` for failures and `run.waiting_approval` for approvals waiting, and add `workflow_id` to route one workflow's events to its own channel. The URL must be https and is the channel's credential, so reads show only its origin. `POST /webhooks/<id>/test` queues a `notification.test` delivery (a standard endpoint gets `{"type": "notification.test", "timestamp": ..., "data": {"workspace_id": ..., "webhook_id": ...}}`, signed like any delivery; the contract's `OutboundWebhookBody` covers it and run events); check it under deliveries a few seconds later. A disabled endpoint refuses the test. The worker renders one plain line per event; ids are reduced to letters, digits and `_:-`, so nothing from a definition can mention a channel, add a link or form a bare domain. Edit a channel without retyping its URL: the masked `origin/…` form is refused if sent back.
- **A receiver got nothing:** `GET /webhooks/<id>` shows `enabled`, and `GET /webhooks/<id>/deliveries?state=dead` what gave up, with `last_status` and `last_error` (`destination_blocked:` is the SSRF guard; allowlist the receiver if it is meant to be internal). `relay_webhook_deliveries_total{outcome="released"}` rising means the workers can't open the workspace key: see Secrets store. Nothing listed at all: check `relay_change_feed_lag_seconds{consumer="webhooks"}` and the section above, since deliveries wait for the feed. An endpoint gets nothing from before it was created.
- **Send one again:** `POST /webhooks/<id>/deliveries/<delivery_id>/redeliver` puts it back to `pending`, due now, with the same `webhook-id`, so a receiver that already handled it can tell. A 409 `delivery_in_flight` means a worker is sending it right now; try again in a minute.
- **Auto-disabled:** an endpoint whose every attempt failed for 5 days shows `disabled_reason: "failing"` and counts in `relay_webhook_endpoints_disabled_total`. Fix the receiver, then `PATCH` `{"enabled": true}`; deliveries derived before the disable go out again from where they stopped.
- **Pause an endpoint:** `PATCH /webhooks/<id>` with `{"enabled": false}`; events while it is off are not queued for it. `{"enabled": true}` also clears an auto-disable.
- **Turning the flag off:** the `webhooks` cursor then holds change feed retention. Delete its row as the owner (`DELETE FROM run_event_cursors WHERE name = 'webhooks'`) if it stays off.

## Failure routing

Enable `RELAY_FAILURE_ROUTING=true` on the production api after applying migration `0036_failure_routing.sql`. Publish a handler with `"trigger": {"type": "on_failure"}` and add `"on_failure": {"workflow_id": "wf_handler"}` to the source workflow before publishing it. Handler templates can read `{{trigger.body.failed_run.id}}`, `workflow_id`, `error_code`, `node_id` and `failed_at` under `trigger.body.failed_run`. Run detail shows `failure_of` on the handler run.

- **Undo handlers (REQ-583):** `failed_run` also carries `input`, `succeeded_nodes` and `steps.<node>.output`, which compiled undo handlers read. A failed undo shows in the dead-letter view. Recover it from the failed step (`POST /runs/{runId}/recover`), not with a re-run: a re-run gets new step keys, so an undo that already landed, such as a refund, would be sent again. Rejecting an undo's approval cancels the handler, so the older undos don't run and the run isn't in the dead-letter view: look for cancelled `on_failure` runs.

- Use `GET /stats/failures` with `runs:read` to see failure groups in your workspace. The default window is 24 hours, up to 31 days with `from` and `to`. Use `workflowId` to narrow the view. `routed` counts failures with a handler run, including handlers that later failed.
- Check `relay_change_feed_lag_seconds{consumer="failures"}` when routing is delayed. The `failures` cursor starts at the current feed head when first created.
- Watch `relay_failure_routes_total{outcome="refused"}` and look for `failure handler refused` in the api log. Use `run_id`, `handler_id` and the logged reason to check the handler's serving version and its active secrets. The cursor passes these misses. Trigger a fresh source run or re-run a finished run after fixing the workflow.
- A failed handler appears in the same view. Use `POST /runs/{runId}/rerun` to run it again, with `{"confirm": true}`.

## Cancel or reset

- **Cancel one run:** `POST /runs/<run_id>/cancel`. 200 if it wasn't leased, 202 if a worker holds it, 409 if it already ended.
- **Clear the mock world between drills:** `curl -X POST localhost:9210/admin/reset`. Only between runs, never during one.
- **Start the database over (local only):** `docker compose down -v` deletes the `pgdata` volume; then `docker compose up -d --wait`, whose one-shot `migrate` service applies the migrations and inserts the seeds. Under `RELAY_PROFILE=production` it inserts the pack's demo workflows only with `RELAY_SEED_DEMO=true`: their webhook secrets are public in `pack/data/seed_workflows.json`, so on a real deploy they would be hooks anyone can call (REQ-276). Set it for a local production-profile demo, never on a deploy others can reach. The images set `NODE_ENV=production`, so `migrate` refuses to start without `RELAY_PROFILE`, as the api and worker do; compose passes it. A production database migrated before this change still holds `wf_support_triage` and `wf_expense_approval` (and the other pack workflows) with their public secrets: give each webhook trigger a new random `secret` with `PUT /workflows/{id}` and publish it, or leave it in draft. Production also warns at start (`DATABASE_URL uses a default or weak login`) when a service connects with the compose file's `relay:relay` or another default login. Run ids are random, so new runs never reuse an old id.
- **Roll back a release:** the steps in [SAD.md 13.1.6](architecture/SAD.md#1316-deployment-and-release).

## Database roles

Production runs each process as its own database login (REQ-218, D-285). Migration `0005_db_roles.sql` creates the NOLOGIN group roles `relay_api`, `relay_worker` and `relay_purge` with their grants; it needs a migrate login that can create roles (the compose `relay` user can). Create one LOGIN member per process, with a password from the secret store, and point each process at its own:

```sql
CREATE ROLE relay_api_login LOGIN PASSWORD '<from the secret store>' IN ROLE relay_api;
CREATE ROLE relay_worker_login LOGIN PASSWORD '<from the secret store>' IN ROLE relay_worker;
```

Migration 0037 sets a 30-second idle transaction default on the group roles. PostgreSQL applies role defaults at login. For each deployment login, including the purge login, run `ALTER ROLE relay_api_login SET idle_in_transaction_session_timeout = '30s';` with its actual role name and reconnect. Relay pools set their own `DATABASE_IDLE_TX_TIMEOUT_MS` at connection startup, with a default of 15000. Set that variable to 30000 for a pool that should use 30 seconds. Behind PgBouncer the login setting wins, because PgBouncer drops the startup parameter: set each login to its pool's `DATABASE_IDLE_TX_TIMEOUT_MS` rather than 30 seconds, as the PgBouncer procedure below says. Where the group roles were precreated for a schema owner without `CREATEROLE` (D-285), the migration can't alter them: it logs `could not set idle_in_transaction_session_timeout on role …` and carries on. Run the same `ALTER ROLE` on each group role as its owner. `db:restore` and `db:pitr restore` reapply the group role defaults after restore; that `ALTER ROLE` overwrites an operator-set value on those group roles, so reapply any local override before reconnecting logins.

Migration 0142 sets a 5-second `statement_timeout` default on the same group roles (REQ-746, D-2101), matching every pool's `DATABASE_STATEMENT_TIMEOUT_MS` default. As with 0037 it reaches a login only when set on the login itself: run `ALTER ROLE relay_api_login SET statement_timeout = '5s';` for each login, using its pool's `DATABASE_STATEMENT_TIMEOUT_MS` if that isn't 5000, and reconnect. A pool's startup value still wins where it gets through; behind PgBouncer the login setting is what holds. A failed alter logs `could not set statement_timeout on role …`; run it as the role's owner.

**Hold cap.** `DATABASE_HOLD_CAP_MS` on the api (0, off, by default) bounds how long one request's transaction may keep a pooled connection. Past it the api cancels the running statement from a one-connection pool of its own (`relay-api-hold-cap` in `pg_stat_activity`), rolls back and answers 503 `database_busy` with `Retry-After: 1`, logging `request transaction passed the hold cap`. Before turning it on, read the slowest legitimate request transaction from the "p95 latency by route" panel and set the cap well above it (a few seconds), never below `DATABASE_LOCK_TIMEOUT_MS`, or lock waits that would have answered on their own become cap failures. A burst of those log lines with steady traffic means one tenant's requests are slow in the database: find them with `SELECT pid, now() - xact_start, query FROM pg_stat_activity WHERE application_name = 'relay-api' ORDER BY 2 DESC;`. The worker, the purge jobs and the api's own background jobs (the bulk processor, the scheduler, the child-run and failure routers, the approval and AI sweepers) never use the cap. E-032 has the drill's numbers.

Behind PgBouncer in transaction mode the cap's one-connection pool still needs a server connection from PgBouncer for each cancel. When `default_pool_size` is full of the very transactions the cap is cutting, the cancel queues there too, so a capped request can take up to about the cap plus the query timeout (6 s) plus the connect timeout (2 s) to answer, not the cap alone. Give the api's PgBouncer database a `reserve_pool_size` (with a short `reserve_pool_timeout`, such as 1 s) so the cancel gets a spare server connection, or point the api at Postgres directly for that pool's DSN. A `hold cap cancel failed` warning in the log means a cancel didn't get through; the transaction is still rolled back once its statement ends.

Keep `DATABASE_URL` for the migrate step on the owner. Roles belong to the cluster, not the database, and every role can connect to every database by default: give each environment its own cluster, or run `REVOKE CONNECT ON DATABASE <db> FROM PUBLIC` and grant `CONNECT` to that environment's logins only, so a staging login can't reach production's tables. A `permission denied for table …` (SQLSTATE 42501) in a process's log means a migration added a table without granting it: add the grant in a new migration and the row in `db-roles.int.test.ts`. `new row violates row-level security policy for table "approvals"` from the worker means it tried to write a decided approval, which it must never do: treat it as a bug and keep the run's gate as it is. The api's role also sees only the workspace its transaction names (REQ-219): an api query that returns nothing it should, or fails with `new row violates row-level security policy "<table>_api_workspace" for table "<table>"`, ran without `set_config('relay.workspace_id', …)` or wrote another workspace's row. Treat it as a bug in that code path, not a grant to add. The worker's role is held the same way (REQ-714, D-2019): every worker transaction sets the leased run's workspace, or `*` for claims, queue gauges and outbound webhooks. A worker log line naming `UnscopedWorkerError`, a run whose steps find no secret, connection or workflow they should, or `new row violates row-level security policy "<table>_worker_workspace"` means a worker code path ran outside its lease's scope or wrote another workspace's row: a bug, never a policy to loosen. The graded compose stack connects every process as the owner, so none of this applies there.

### Demo mock GitHub ledger login

The chaos controller's mock GitHub keeps its ledger in `demo_mock.github_calls` (REQ-574). Migration `0209_demo_mock_ledger_role.sql` creates that schema and table and the NOLOGIN group role `relay_demo_mock` (REQ-719, D-2744, #1274), with `USAGE` on `demo_mock` and `SELECT`, `INSERT` and `DELETE` on the table: record, replay and the hourly prune. Every install gets the schema, the empty table and the role, demo or not; nothing else reads them (D-2746). Migration 0211 (D-2746, #1292) turns on row-level security for that role: it can delete only rows older than 24 hours and insert only rows stamped with the current time, so it can't drop a live answer and record another for the same key. 0211 stops with `relay_demo_mock must be NOLOGIN, NOSUPERUSER, …` if a role of that name was made by hand with more than that; `ALTER ROLE relay_demo_mock NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`, revoke its memberships, and migrate again. It has no `UPDATE` or `TRUNCATE` on the ledger and nothing on Relay's tables. The controller no longer creates the schema: started before the migration it stops with `demo_mock.github_calls is missing: apply migration 0209 before starting the controller`; on a login without the role with `the ledger login can't use schema demo_mock (permission denied for schema demo_mock): make it a member of relay_demo_mock` or `the ledger login lacks SELECT, INSERT or DELETE on demo_mock.github_calls`.

On the demo org's stack (`compose.trial-org.yaml`) the login must exist before `trial-chaos` starts, and the shared worker waits for `trial-chaos` to be healthy, so on the first `up` with an image from #1274 on, do it in this order: put `RELAY_DEMO_LEDGER_DB_PASSWORD` in the env file (32 or more hex characters, `openssl rand -hex 16`; compose puts it into a URL as is, and the controller refuses anything but hex), run migrate alone (`docker compose <the stack's files> --env-file <env file> run --rm migrate`), create the login as the owner (`docker compose <the stack's files> exec postgres psql -U relay relay`), then run the stack's `up`. In psql, so the password never appears in a statement the server can log or in the history file:

```sql
CREATE ROLE relay_demo_mock_login LOGIN CONNECTION LIMIT 4 IN ROLE relay_demo_mock;
-- Only where CONNECT was revoked from PUBLIC (above):
GRANT CONNECT ON DATABASE relay TO relay_demo_mock_login;
\password relay_demo_mock_login
```

and paste `RELAY_DEMO_LEDGER_DB_PASSWORD` at the prompt. Compose builds `RELAY_DEMO_LEDGER_DATABASE_URL` for `trial-chaos` from that password and refuses to start without it. The controller's other pool (lease reads) stays on `DATABASE_URL`. Other stacks that set no `RELAY_DEMO_LEDGER_DATABASE_URL` keep the ledger on `DATABASE_URL` as before, which works because the owner owns the table and is not held to its row-level security. To rotate the password, run `\password relay_demo_mock_login` again, change the env file and restart `trial-chaos`.

### Prism-lite database login

Run `prism-migrate` after Relay's migrations with the Prism migration owner's URL. For Compose, set `PRISM_MIGRATION_DATABASE_URL` to override the local owner URL. When running the migration directly, pass the owner URL as `PRISM_DATABASE_URL`. Migration `0004_database_role` creates `prism_gateway` as `NOLOGIN` and grants access to the Prism tables it uses. Migration `0005_retention_owner` keeps the schema, purge function and its tables under the migration owner because Relay's purge login calls that function. Apply it with the same owner used to create the Prism tables. On an upgrade from a schema owned by `prism_gateway`, that owner also needs authority to reclaim the schema and replace the routine. As the role administrator, enable the gateway login and set a password through your secret provisioning process (for example, `\password prism_gateway` in psql).

If migration 0005 rejects a `TRIGGER` privilege, revoke it on `prism.reservations`, `prism.requests` or `prism.rate` from the role that receives it, including `PUBLIC` if applicable. Correct the default table ACL if it supplied the grant, then rerun the migration.

```sql
ALTER ROLE prism_gateway LOGIN CONNECTION LIMIT 10;
```

Set the gateway's `PRISM_DATABASE_URL` to the `prism_gateway` login on the same database. For the add-on Compose profile, set this variable in `.env` or the environment and use `postgres` as the hostname for the bundled database. Apply Prism migrations through `0021_replay_route_version` before starting the gateway, with provider connections on or off. The gateway checks for the workspace columns from migrations 0013 and 0014 and the replay columns from 0020 and 0021 along with its identity, grants and connection limit before serving. It uses a 2-second connection deadline and a 6-second query deadline. Keep the gateway role out of other roles, and keep its credentials separate from migration and Relay credentials. Restore operators should precreate `prism_gateway` before restoring a database dump containing the Prism schema.

On managed PostgreSQL, an operator can precreate `prism_gateway NOLOGIN CONNECTION LIMIT 10`. If the migration warns about missing authority, complete provisioning and reapply the grants in `0004_database_role.sql`, `0009_prompt_capture.sql`, `0011_pack_data.sql` and `0026_capture_per_workspace.sql` in one transaction before starting the gateway. Keep `CONNECT` available to `prism_gateway` on the Prism database when it has been revoked from `PUBLIC`.

The 10-connection limit is shared across the cluster by all processes using this login. Include those 10 connections alongside api, worker, purge, and administrative connections in the database connection budget. With a pooler, preserve database authentication as `prism_gateway`.

### Prism showcase stack

The showcase runs the gateway on its own, with no Relay service (REQ-520, D-1011). It is its own Compose project, `relay-prism`, so it can run beside the graded stack.

1. Set `PRISM_GATEWAY_PASSWORD` (16 or more letters and digits, for example `openssl rand -hex 16`) and `PRISM_DEMO_KEY` (32+ characters) in `.env` or the environment.
2. Start it: `docker compose -f compose.prism.yaml up -d --wait`. Postgres creates the `prism_gateway` login on its first start, `prism-migrate` applies Prism's migrations as the owner and seeds the `demo` key, then the gateway starts.
3. Call it on `http://127.0.0.1:8091/v1/chat/completions` with `Authorization: Bearer $PRISM_DEMO_KEY`. The mocks are on 9101 (alpha) and 9102 (beta); `curl -X POST 127.0.0.1:9101/admin/config -d '{"mode":"down"}'` makes the next call fail over to beta.
4. Stop it with `docker compose -f compose.prism.yaml down`, adding `-v` to drop its database.

If Postgres exits on its first start with `PRISM_GATEWAY_PASSWORD must be 16+ letters and digits`, set the variable, then run `docker compose -f compose.prism.yaml down -v` before starting again: the database directory already exists, so Postgres won't rerun its init script. The login is created only with a new volume, so the same applies after changing the password. If the gateway exits naming `prism_gateway`, its password doesn't match the one the volume was created with, or the variable is unset.

`prism-migrate` also loads the pack in `apps/prism-lite/data` (REQ-521): four `showcase` keys, the price table and the `fast` and `smart` chains. The keys are `prism-team-alpha` (both aliases), `prism-team-beta` (`fast` only, so `smart` is 403 `model_not_allowed`), `prism-team-throttled` (2 requests a minute, so the third is 429) and `prism-team-broke` (no budget, so every call is 402). The `demo` key stays a `relay` key, held by the database to one pass with no semantic cache and no streaming. The gateway reads the chains and prices when it starts. After editing a pack file, run `docker compose -f compose.prism.yaml up -d --force-recreate prism-migrate prism-lite`: a changed chain becomes a new version of its alias, and identical files change nothing. A file that fails its checks stops `prism-migrate` with every problem listed by file and path, and the database is left as it was.

The pack's `showcase` keys have `stream` on, so they can send `stream: true` (REQ-523): `curl -N` shows the events as they arrive. A stream's `x-prism-cost-usd` header is the hold, and the charge is the `prism.usage` event at the end. A stream that ends early is logged with `error_code` `client_closed` or the upstream code, and it is still charged for what streamed. A gateway stopped mid-stream leaves that hold to the sweeper.

### Prism verification

`pnpm prism:verify` checks the showcase stack end to end and rewrites `docs/showcases/prism-verification.md` (REQ-532).

1. Start the stack as above with two more variables: `PRISM_ADMIN_TOKEN` (32+ characters), and `PRISM_DEMO_RPM=1000` so the demo key can take the load. On a volume made before, run `docker compose -f compose.prism.yaml up -d --force-recreate prism-migrate prism-lite` so the demo key picks up the new limit.
2. From the repo root, with the same `PRISM_DEMO_KEY` and `PRISM_ADMIN_TOKEN` exported, run `pnpm prism:verify`. If your shell has an HTTP proxy set, add `NO_PROXY=127.0.0.1`. Add the cache eval's model flags (`--vocab-sha256 <hex>`, and `--model`/`--vocab` for local files) once the MiniLM model is present.
3. Read the printed checks. Commit the page if the verdict is `passed` (or `incomplete` only because of the cache eval).

The rate-limit check counts calls admitted past the limit, so a second run within a minute still passes with none admitted. The accounting window is the run's span plus 30 seconds each side, for clock skew between your machine and the database: another caller using the demo key or a pack key in that window makes the totals disagree, so run it on a quiet stack. A mismatch that persists on a quiet stack is a real accounting bug: compare `GET /admin/requests` for the run's window with the printed charges.

### Prism embedding model

The semantic cache (REQ-524) compares prompts by vectors from a local model (REQ-525). It is off unless `PRISM_EMBEDDER=onnx`.

1. Build the gateway image with the model: `docker build -f apps/prism-lite/Dockerfile --build-arg PRISM_MODEL=minilm-1 .`. The build fetches `model.onnx` and `vocab.txt` from the `models-minilm-1` release and fails on `digest mismatch` if either file isn't the pinned one. Without `PRISM_MODEL` the image carries no model.
2. Start the gateway with `PRISM_EMBEDDER=onnx` and `PRISM_EMBED_VOCAB_SHA256=07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3` (the pinned `vocab.txt`). It logs `embedder ready` with the model and its width (384 for MiniLM).
3. To run it from a checkout, point `PRISM_EMBED_MODEL_PATH` and `PRISM_EMBED_VOCAB_PATH` at the two files.

If the gateway exits with `embedding model refused`, the message names the file, its sha256 and the one expected: the file is missing, changed or a different model. Don't change the expected hash to match a new file. A new model is a new release tag and a new D-entry, because the cache threshold was picked on the old one (REQ-526).

To turn on the semantic cache (REQ-524), also set `PRISM_CACHE_TTL_SECONDS` and `PRISM_SEMANTIC_CACHE_THRESHOLD`, taking the threshold from the paraphrase eval's chosen point (REQ-526), never by hand. Run it from the repo root with the same files the gateway loads: `pnpm prism:eval:cache --model <model.onnx> --vocab <vocab.txt> --vocab-sha256 <hex>`. It prints the threshold picked on calibration and the held-out hits and false hits at it; if it says no threshold avoids a false hit, leave the cache off. Only showcase keys with `semantic_cache` on take part. Each lookup logs `semantic cache hit` or `semantic cache miss` with `similarity` and `lookup_ms`; a `lookup_ms` above a few milliseconds means the embedding is slowing the gateway, so raise it with the owners before widening use. To empty the cache, `DELETE FROM prism.semantic_cache` as the owner; entries also expire with the TTL.

## Local login

Production can sign people in to the console with email, password and a TOTP code (REQ-211); in multi mode the code is needed only once the account has TOTP on (REQ-725). Set `RELAY_LOCAL_LOGIN=true` on the api under `RELAY_PROFILE=production`. Sessions default to a 12-hour lifetime and a 30-minute idle timeout. Configure the policy under **Settings → Admin → Security**. The cookie is `__Host-` and `Secure`, so the console must be served over HTTPS, or from `http://localhost`, which browsers treat as secure.

**Passwords.** `user-create` takes 12 to 256 characters and refuses one that contains `relay`, `workflow`, or the person's email name or domain (REQ-276). It doesn't check common or breached-password lists; that stays an accepted exception (REQ-276).

**Accounts and sessions (REQ-276).** Run these as the owner (`docker compose exec postgres psql -U relay relay`):

- **Proofing.** Create a person only once you know who they are through a channel you already trust, such as your company directory or in person. Hand over the enrolment link the same way, never by email to the address being created.
- **Forgotten password or lost authenticator.** There is no self-service reset yet (planned with REQ-435). Prove who the person is as at creation, disable the old account (`UPDATE users SET disabled_at = now() WHERE id = '<usr_…>'`), and create a new one with a new password and TOTP enrolment. Emails are unique, disabled accounts included, so use another address, such as a plus address. Don't delete the old account: its approvals and triggered runs would lose who did them, and the delete fails if it created an API key.
- **Several sessions.** A person may hold any number of sessions, one per browser; signing in again in the same browser ends that browser's previous one. To end them all, run `DELETE FROM sessions WHERE user_id = '<usr_…>'`. Listing and ending their own sessions in the console is planned (REQ-436).
- **Leaving.** Disabling someone at the OIDC provider stops new sign-ins, not the sessions they already hold, which last up to the effective absolute lifetime. Also run `UPDATE users SET disabled_at = now() WHERE id = '<usr_…>'`, which ends every session at its next request, or delete their sessions as above.
- **Lockout as an attack.** Anyone who knows an email can keep that account locked by failing 5 times every 15 minutes. That denies sign-in, never grants it. While it lasts, raise `RELAY_LOGIN_MAX_FAILURES`, lift the lock (below), and find the source in the `login_failed` log lines by `account_ref`; a per-address limit at the reverse proxy stops one source.

**Sealed TOTP secrets (REQ-276).** With `RELAY_SECRETS=true` and a KEK, a new local user's TOTP secret is stored sealed under the KEK and bound to the user, so a database read or backup alone can't mint codes. Run `user-create` with the same `RELAY_SECRETS=true` and `RELAY_SECRETS_KEK` (or `_FILE`) as the api, as `docker compose exec api` does, or it stores the secret raw. Without a KEK the api warns at start (`local login stores TOTP secrets unsealed`). To seal secrets made earlier, run `secrets-rewrap` once (below); it seals every raw one. If the api can't open a sealed secret, because the KEK is missing or wrong, sign-in answers 503 `secrets_unavailable` and logs `local sign-in could not open the TOTP secret`, and the attempt doesn't count toward the person's lockout. Check `SELECT totp_kek_id IS NOT NULL AS sealed, totp_secret IS NULL AND totp_sealed IS NULL AS off, count(*) FROM user_credentials GROUP BY 1, 2` (TOTP can be off only in multi mode).

**TOTP from the account page (REQ-725).** People set TOTP up themselves at `#/account`: `POST /account/totp` (needs the current password) shows a new secret, which waits in `totp_enrolments` for 10 minutes until a code from the app confirms it. Rotating the KEK invalidates set-ups still waiting; the person starts again. Unconfirmed set-ups are deleted when next read, and the api sweeps any that lapsed over an hour ago every 10 minutes. In multi mode TOTP is optional until one of the person's orgs has someone else in it (D-V3-6): until then they sign in on a password alone, and once the org is shared they can still sign in but every workspace request (and Slack or Teams approval) answers 403 until TOTP is on. Single mode never turns TOTP off. A wrong code counts toward a throttle of its own, not the sign-in lockout; lift it like a sign-in lock, with the key `sha256(convert_to(E'totp_setup\n' || '<usr_…>', 'UTF8'))`.

**Lockout and rate limit (REQ-216).** Each email gets `RELAY_LOGIN_MAX_ATTEMPTS` (10) tries per `RELAY_LOGIN_WINDOW_MINUTES` (15), and `RELAY_LOGIN_MAX_FAILURES` (5) failures in a window lock it for `RELAY_LOGIN_LOCK_MINUTES` (15). A refused try gets 429 `rate_limited` with `Retry-After`. Emails nobody owns are throttled the same way. To lift a lock early, delete the account's row as the owner: `DELETE FROM login_throttle WHERE account_sha256 = sha256(convert_to(lower('person@example.com'), 'UTF8'));`. The table is UNLOGGED, so a Postgres crash forgives every lock.

**Security events.** Every auth failure logs a `warn` line with `security_event` and `reason`, and counts `relay_security_events_total{event}`. Filter the logs with `jq 'select(.security_event)'`. A line names the user or key id and `account_ref`, the first 16 hex of the email's SHA-256 (`printf %s Person@Example.com | tr A-Z a-z | sha256sum | cut -c1-16`), never the email itself. A sustained rise in `login_failed` or `login_throttled` across many `account_ref` values is password spraying; one `account_ref` is someone guessing, or locking out, one person. Since REQ-276 two more events count: `webhook_rejected` (a wrong `X-Relay-Secret` or webhook signature; `reason` is the error code) and `rate_limited` (`reason` `hook_ip`, `hook_workflow` or `api_key`). A run of `webhook_rejected` with one `workflow_id` is someone guessing that workflow's secret. Both events count every time on the metric, but log at most 10 lines per event, reason and workflow per minute per replica, so a flood can't bury the log; the next minute's first line carries `suppressed`, the number left out. Every log line of a request made with the demo token carries `auth: "demo_token"`, as a key's lines carry `api_key_id`.

**Signing in again.** A sign-in, local or SSO, ends the session the browser already held, so a session cookie planted in or left behind in a shared browser stops working when someone signs in there (REQ-276). The log line is `previous session ended on sign-in`.

Add a user with the owner's database URL (the api's role can't create users), passing the password on stdin so it stays out of argv and shell history:

```sh
printf '%s\n' "$PASSWORD" | DATABASE_URL="$OWNER_DATABASE_URL" docker compose exec -T -e DATABASE_URL api \
  node dist/user-create.js --email ops@example.com --name Ops --org-role owner --role owner
```

`-e DATABASE_URL` with no value passes the variable from the environment, so the owner's credentials stay out of the process list. From a checkout, `pnpm --filter @relay/api user:create` takes the same flags. The password needs 12 to 256 characters. The tool prints an `otpauth://` link and the base32 secret once: add it to an authenticator app straight away, since it is not shown again. To end every session of a person, run `UPDATE users SET disabled_at = now() WHERE lower(email) = lower('<email>')`, which also stops new logins, or `DELETE FROM sessions WHERE user_id = '<usr_…>'` to sign them out only. To reset a lost TOTP device, delete the user and create them again (a reset command comes with the members screen, REQ-435).

## SSRF guard

Under `RELAY_PROFILE=production` the worker refuses `http_request` calls (and `notify` and `order_action`, which share the client) to private, loopback, link-local and reserved addresses (REQ-268). The step fails with `destination_blocked` and no attempt is recorded, since nothing was sent; the run ends `failed`. Find them with `SELECT run_id, node_id, error->>'message' FROM steps WHERE error->>'code' = 'destination_blocked' ORDER BY started_at DESC LIMIT 20`. The message names the host from the URL, never the address it resolved to.

- If the destination is an internal service a workflow is meant to call, add its exact `host:port` to `RELAY_SSRF_ALLOWLIST` on the worker (comma-separated; `[fd00::5]:443` for IPv6) and restart it. The entry matches the URL as written: `billing.internal:8443` doesn't let `10.0.0.5:8443` through.
- If the destination was the mock world, check that the workflow uses the same host and port as `MOCK_WORLD_URL` (or `localhost:9210` with the compose forwarder); the same server by another name, `127.0.0.1:9210` included, is checked like any other host.
- If the destination is public and still refused, the name has at least one private or reserved answer in DNS; the guard refuses the name whole. Fix the record rather than allowlisting it.
- `RELAY_SSRF_GUARD=false` turns the guard off. Only do that on a worker whose network can't reach anything you'd mind a workflow author reaching.
- `RELAY_SSRF_DENY` (REQ-764) lists host names, addresses and CIDRs the worker never calls, allowlisted or not; put the host's own public address there. The worker logs the list at start as `ssrf_deny` on the `outbound http` line.
- With `RELAY_TENANCY=multi` the guard can't be turned off and `RELAY_SSRF_ALLOWLIST` must be empty, or the worker won't start. The mock world and forwarder passes go too, and the hosts of the worker's own service URLs (database, mock world, notify email, model base URL, SMTP, OTLP endpoint, metrics bind) plus the cloud metadata names are denied. A tenant's step to any of them fails `destination_blocked`; that is the guard working, not something to allowlist.
- `RELAY_ORG_EGRESS_ALLOW` (REQ-719, multi mode only) is the one exception: `org_<id>=host:port,host:port` lets that org's runs, and no other org's, reach those exact pairs, private or on the deny list, such as the trial's demo org reaching the stack's mock world. The port must match; no wildcards or ranges. The worker still resolves the name itself and refuses a metadata or link-local answer, a `RELAY_SSRF_DENY` network, or any address and port a protected service (database, model, mail, traces, metrics, forwarder) resolves to, so a container address or alias for one is refused too. It refuses to start in single mode, under graded, or when a listed host is a database, model, mail, trace, metrics or forwarder host, a metadata name or address, or a `RELAY_SSRF_DENY` entry; the mock world and the email relay may be listed. It logs the exception as `ssrf_org_egress` on the `outbound http` line.
- `RELAY_ORG_AI_BASE_URL` (REQ-719 part three, multi mode only) sends a listed org's model steps to its own endpoint. The guard doesn't check model calls, which are operator config, but each route's host joins the deny list like `AI_BASE_URL`, so no tenant's http step reaches it and `RELAY_ORG_EGRESS_ALLOW` can't list it. The worker logs the routes at start as `ai_org_routes` on the `per-org model routing` line.

## AI gateway (production)

The AI gateway is Prism-lite run as a product service under `RELAY_PROFILE=production` ([ADR-0006](adr/0006-ai-gateway.md), REQ-410). It is off by default. Graded can't turn it on as a product feature: the worker refuses `RELAY_AI_GATEWAY` under graded, the gateway refuses to start when given `RELAY_PROFILE=graded`, and core compose never starts it. The v1 add-on run (`--profile addons` plus a worker override with `AI_PROVIDER=prism`) still works under graded.

1. **Provision the database login.** Run `prism-migrate` (the gateway image, `node dist/migrate-main.js`) after Relay's migrations, as the Prism migration owner, then enable the `prism_gateway` login as in [Prism-lite database login](#prism-lite-database-login).
2. **Start the gateway** from the `relay-prism-lite` image with `RELAY_PROFILE=production`, `PRISM_DATABASE_URL` as `prism_gateway`, `PRISM_HOST=0.0.0.0` and its upstream settings (SAD section 13, Prism-lite env). Keep port 8090 on the private network; only the workers call it.
On Kubernetes, the chart runs steps 1 and 2 with `gateway.enabled=true` (see Kubernetes (Helm)).

3. **Point the workers at it.** Set `RELAY_AI_GATEWAY=true`, `AI_PROVIDER=prism`, `AI_BASE_URL=http://<gateway>:8090/v1`, `AI_MODEL` to an alias (`fast` or `smart`) and `AI_API_KEY` to a virtual key, then restart them.

- **Search its request log.** Set `PRISM_ADMIN_TOKEN` (32+ random characters, `openssl rand -hex 32`) on the gateway and restart it; unset, it serves no admin route. `GET /admin/requests` with `Authorization: Bearer <token>` lists calls newest first and takes `from`, `to`, `route`, `connection`, `model`, `status`, `fallback`, `trace_id`, `run_id` and `step_seq` (REQ-419). Since REQ-530 each row also shows `cache`, `route_reason`, `attempts`, `charged_micros` and `charge_status` (null on rows logged before migration 0012). Since REQ-570 part two, `replayed` is true on a call the replay store answered (false on rows logged before migration 0020). Upgrade the Relay api before a gateway that has the column: an older api refuses rows with a field it doesn't know, so its `GET /ai/requests` answers 500 until it is upgraded. `GET /admin/usage?from=…&to=…&group_by=key|model|provider`, on the same token, sums a window of up to 92 days per key, model or provider (calls, errors, fallbacks, cache hits and hit rate, tokens, `cost_micros`, settled `charged_micros`) with totals. A step's calls are found by `run_id` and `step_seq`, a run's log lines by the row's `trace_id`. On a large `prism.requests`, prebuild migration 0008's two indexes first, exactly as written (0008 refuses any other definition): `CREATE INDEX CONCURRENTLY requests_step_key ON prism.requests (idempotency_key text_pattern_ops);` and `CREATE INDEX CONCURRENTLY requests_trace ON prism.requests (trace_id);`. Under `RELAY_PROFILE=production`, `prism-migrate` refuses to start 0008 on an existing request log while either is missing, naming them, and applies nothing (D-2678). Elsewhere 0008 still builds a missing one in its transaction and blocks gateway writes until it finishes. Migration 0027 swaps both for partial indexes that skip rows without a step key or trace id. On a large `prism.requests`, run these one at a time before it, outside a transaction: `CREATE INDEX CONCURRENTLY IF NOT EXISTS requests_step_key_partial ON prism.requests (idempotency_key text_pattern_ops) WHERE idempotency_key IS NOT NULL;`, `CREATE INDEX CONCURRENTLY IF NOT EXISTS requests_trace_partial ON prism.requests (trace_id) WHERE trace_id IS NOT NULL;`, then `DROP INDEX CONCURRENTLY IF EXISTS prism.requests_step_key;` and `DROP INDEX CONCURRENTLY IF EXISTS prism.requests_trace;`. Under production, `prism-migrate` refuses to start 0027 unless both partial indexes are present, valid and exactly as written; after those prebuilds and concurrent drops, 0027 only checks them and takes no lock on the log. If 0027 refuses an invalid partial index, `DROP INDEX CONCURRENTLY` that partial index and run its `CREATE INDEX CONCURRENTLY` again. Without the prebuild outside production, 0027 builds them under a Share lock, then drops the old two under a brief exclusive lock.
- **Watch it from a browser (showcase and local runs).** With the same token set and `RELAY_PROFILE` not `production`, the gateway serves an ops console at `/console` (REQ-531); under production use Relay's request log instead, since the browser never calls the gateway there (ADR-0006): paste the token, pick a window, and it shows the totals, usage by key and the latest 50 requests. The token stays in the page's memory, so a reload asks again. A 401 on the page means the token differs from `PRISM_ADMIN_TOKEN`. The page's CSP allows only its own script and calls back to the gateway; a reverse proxy in front must not add inline scripts or rewrite the CSP header.
- **Show the request log in Relay.** Give the api the same token as `AI_GATEWAY_ADMIN_TOKEN` (or `AI_GATEWAY_ADMIN_TOKEN_FILE`) and the gateway's base URL as `AI_GATEWAY_ADMIN_URL`, with `RELAY_AI_GATEWAY=true`, and restart it. `GET /ai/requests` then takes the same filters for any signed-in member, and the console shows them as AI requests (`#/ai/requests`) in the nav. It searches only the member's workspace. Legacy requests without a workspace appear in `ws_default`, which is also the scope of the demo token. Direct Prism admin searches can still read all rows when they omit `workspace_id`. Use HTTPS for the admin URL across hosts. HTTP works on loopback or on an explicitly trusted same-host origin set in `AI_GATEWAY_TRUSTED_LOCAL_ADMIN_ORIGIN`, for example `http://prism-lite:8090` on a private Docker bridge. A 500 `internal_error` (message `Internal error`) there with `ai gateway request log unavailable` in the api log means the gateway didn't answer: the log line's `reason` is `upstream_network` or `upstream_timeout` when it is down or slow, `status_401` when the two tokens differ, and `unexpected_shape` or `unparsed_json` when the gateway and api versions disagree.
- **Turn prompt capture on or read a call's text.** As an owner or admin, use the Prompt capture panel and Show prompt on `#/ai/requests`, or `PUT /ai/capture` with `{"enabled": true}` (and `retention_days`, 1 to 30, if 7 is wrong; emails, phone numbers and card numbers are masked before text is stored); `GET /ai/requests/{id}/content` returns one call's stored text. Both need `ai:manage`, which API keys never hold. Capture is per workspace (D-2473): the setting, a change and a content read all act on the session's own workspace, and a call is captured only under the switch of the workspace it is logged under (unscoped keys belong to the default workspace). Another workspace's stored text reads as 404. To upgrade to gateway migration 0026, stop every gateway instance, run the migration, start the new gateway, and only then upgrade the api: an older gateway ignores `workspace_id` and would act on the default workspace's switch, and once a second workspace has a row it would change every workspace's switch at once. 0026 locks both capture tables while it checks and indexes the stored bodies, which is quick while capture has been off. Each change or read is an audit event (`ai_capture_changed` with the workspace id as target, `ai_content_read`, area `platform`). The admin token reaches the same routes on the gateway directly, unaudited, so keep it as close as a database password. `ai capture change unaudited` in the api log means a change is live without its row (the audit write failed and putting the old value back, or removing a workspace's first row with `DELETE /admin/capture`, failed too): read `GET /ai/capture`, set it back by hand if nobody meant it, and look at why the audit insert failed. `ai capture change outcome unknown` means the gateway didn't answer the change or the read-back; check `GET /ai/capture` before retrying.
- **The worker exits with `AI_PROVIDER: prism needs RELAY_AI_GATEWAY=true under production`.** Production uses the gateway only as a deliberate switch. Set the flag, or move the worker to `direct` or `mock`.
- **The worker exits with `RELAY_AI_GATEWAY: needs AI_PROVIDER=prism`.** With the flag on, every `ai` step must go through the gateway. Set `AI_PROVIDER=prism` and the gateway's URL.
- **The gateway exits with `invalid prism-lite config: RELAY_PROFILE (the AI gateway never runs under graded)`.** It was given the graded profile. Set `RELAY_PROFILE=production`, or leave it unset for the local add-on run (`--profile addons`).
- **The worker exits naming both `RELAY_AI_STRUCTURED_OUTPUT` and `RELAY_AI_GATEWAY`.** Structured output needs `AI_PROVIDER=direct` and the gateway needs `prism`, so the two can't be on together. Turn structured output off on a gateway worker.
- **A host run of the gateway exits naming `RELAY_PROFILE`.** `.env.example` sets `RELAY_PROFILE=graded`. Start the local add-on with `RELAY_PROFILE= node --env-file=.env dist/main.js` (the same for `migrate-main.js`); an empty value counts as unset.
- **Let a workflow reuse cached answers.** Set `PRISM_CACHE_TTL_SECONDS` on the gateway (0 keeps the cache off), then `RELAY_AI_CACHE=true` on the api, which also needs the api's own `RELAY_AI_GATEWAY=true` with `AI_GATEWAY_ADMIN_URL` and its token (the request log settings above), and the workers already on `RELAY_AI_GATEWAY` (the api checks they declare `ai_cache` before it starts). A workflow opts in with `"ai_cache": true` in its definition. Its `ai` steps' first calls then send `x-prism-cache: allow`; the same prompt, schema and alias answers from the cache at no cost until the TTL ends. Repair calls and `agent` steps never use it. The step's trace shows `x-prism-cache: hit` or `miss`. Entries are kept per workspace (Relay sends the workspace as `x-prism-cache-scope`), so one workspace never gets, or can probe for, another's answers. The scope doesn't separate deployments: give each deployment's workers (dev, staging, production) their own gateway key, or they share entries. To stop all cache reads at once, set `PRISM_CACHE_TTL_SECONDS=0` on the gateway: turning `RELAY_AI_CACHE` off doesn't change published versions, which keep asking. To retire it for a workflow, remove the field and publish again; runs already started keep their snapshot's setting. A workflow whose `ai` steps call a workspace route gets cached answers only from route versions saved with "Answer repeat calls from the cache" on (`cache: true`, REQ-422 part three, needs Prism migration `0025_route_cache`); each version keeps its own entries, so editing a route's steps starts with an empty cache. Roll out every gateway instance before saving a route with the cache on: an older instance refuses the field.
- **What a route keeps, and what a hit books.** Every cached call, a built-in alias with `x-prism-cache: allow` as well as a route version saved with the cache, keeps an answer only when the provider finished it with `finish_reason: "stop"` and its content parses as a JSON object or array (every run key call, and any call that sends a `response_format`); a cut-off, filtered or non-JSON answer goes back to the caller but is never kept (D-1892, D-2961). An answer that parses but fails the step's schema is still kept, and the worker's repair, which never reads or writes the cache, fixes each run that gets it until the entry goes. A route that sets `requires.zeroRetention` can't have the cache: the save answers 400 `route_cache_zero_retention`, from the api, the console's route editor (on the cache box) and the gateway's admin route API alike, and stores no version (D-1893). A hit answers `x-prism-cost-usd: 0.000000`, takes no hold or rate slot and calls no provider, but the stored body still carries the original call's `usage`: the gateway's request log row (`cache` = `hit`) and the worker's `ai_cost_ledger` row (`cache_hit` true) record those prompt and completion tokens at cost 0, since the ledger takes the gateway's cost header over the price table. Token totals on the usage pages therefore include tokens no provider was paid for; spend does not.
- **Purging a route's cached answers.** Save a new version of the route (with or without the cache): the version is part of every entry's key, so the old version's entries are never read again by a run that doesn't pin it, and they expire with the TTL. To stop every read at once, set `PRISM_CACHE_TTL_SECONDS=0` on the gateway and restart it. **Never run `DELETE FROM prism.cache`**: the same table holds REQ-570's answer-replay rows, and deleting them makes every retried step pay for its call again, and can hand a retried step a different answer than its first attempt logged. An answer kept while a prompt or a provider was wrong is served until a new version or the TTL, so save a new version after fixing either.
- **Turning it off.** First republish every workflow that sets `ai_cache` without it, then wait until no unfinished run needs the feature (`SELECT count(*) FROM runs WHERE 'ai_cache' = ANY(required_features) AND status IN ('queued', 'running', 'waiting_approval')` is 0), or keep one gateway worker running until it is: only gateway workers can claim such a run, including one parked at an approval or waiting to retry, and a recovered run inherits the need. Then on every worker set `RELAY_AI_GATEWAY=false`, `AI_PROVIDER=direct` (or `mock`), and move `AI_BASE_URL`, `AI_MODEL` (a dated model id under `direct`) and `AI_API_KEY` off the gateway, then restart them and stop the gateway. `AI_PROVIDER` alone changes no URL. Steps waiting in `retry_wait` retry with the new settings and the same step key.

### Provider connections

1. Apply Prism migrations `0013_provider_connections` through `0021_replay_route_version`, `0024_route_requirements` (REQ-420) and `0025_route_cache` (REQ-422), before deploying the gateway. If upgrading a gateway that already used provider connections, stop instances of the old version before applying 0014 so every later request records its workspace. With provider connections enabled, startup also checks the provider table grants. If migration 0013 warned that `prism_gateway` was absent, provision that role and run `GRANT SELECT, INSERT ON prism.provider_credentials TO prism_gateway` and `GRANT SELECT, INSERT, UPDATE (enabled) ON prism.provider_connections TO prism_gateway` as the migration owner.
2. On the production gateway, set `PRISM_PROVIDER_CONNECTIONS=true`, `PRISM_ADMIN_TOKEN`, and a separate 32-byte base64 `PRISM_PROVIDER_KEK` or `PRISM_PROVIDER_KEK_FILE`. Keep a copy of this wrapping key outside database backups. If you change it, retain the preceding key in `PRISM_PROVIDER_KEK_PREVIOUS` while credentials still use it.
3. Set `PRISM_PROVIDER_ALLOWLIST` to a JSON array of exact provider and HTTPS base URL pairs. Each entry includes the supported model IDs and prices in micro-dollars per million tokens. For example, `[{"provider":"example","baseUrl":"https://models.example.com/v1","prices":{"chat":{"inputPerMillion":1000000,"outputPerMillion":2000000}}}]`. The gateway uses `/chat/completions` relative to the base URL for both calls and the credential probe. For a provider that speaks the Messages API, add `"api":"anthropic"` to its entry (for example `{"provider":"anthropic","baseUrl":"https://api.anthropic.com/v1","api":"anthropic","prices":{…}}`): calls and the probe then go to `/messages` with the key in `x-api-key` (REQ-413). Such a connection refuses streams and empty turns with a 400, and ignores `temperature`, `top_p`, `presence_penalty`, `frequency_penalty`, `seed` and `user`. Any model's price entry can also say `"structuredOutput":true` and `"contextTokens":200000`; admins see both under `GET /ai/connections/{connectionId}/models` (REQ-414). The gateway takes a `json_schema` `response_format` only for a model marked `structuredOutput`, and answers 400 for any other; routes (REQ-415) will also refuse unmarked models. An `openrouter.ai` entry must add `"routing":{"only":["<upstream provider>"],"allow_fallbacks":false,"data_collection":"deny"}`, which every call carries as `provider`; without it, or with either flag loosened, the gateway refuses to start. Data controls (REQ-420): add `"dataControls":{"region":"eu","zeroRetention":true}` to an entry only when the provider's contract says so (region `eu`, `us` or `global`); admins see it on each connection, and a route saved with `"requires":{"region":"eu"}` or `{"zeroRetention":true}` refuses connections without it. For OpenRouter, add `"zdr":true` to `routing` instead (OpenRouter then only routes to zero-retention endpoints); its connections always show data collection denied. The allowlist loads at startup, so a change applies after a restart. Removing an entry's controls makes the restarted gateway skip those connections on routes that require them (logged as `route step skipped`, `reason: data_controls`), so edit those routes first. Deploy order for REQ-420: the api first (an older api's strict parse rejects the new `dataControls` and `requires` fields), then every gateway instance, and only then save a route with `requires`: an older gateway, during a rolling deploy or after a rollback, ignores the requirement and calls any connection. Runs pinned to a route version keep that version's rule. A call that names a connection directly rather than a route has no route requirement to check. The probe sends a fixed prompt to the first registered model, requests one output token, and times out after at most three seconds. The provider may bill the probe. The gateway blocks private and reserved destinations and refuses redirects.
4. On the Relay API, configure local sign-in (`RELAY_LOCAL_LOGIN=true`) or OIDC sign-in (`RELAY_OIDC_LOGIN=true`). Set `RELAY_PROVIDER_CONNECTIONS=true` with `RELAY_AI_GATEWAY=true`, `AI_GATEWAY_ADMIN_URL` and the matching `AI_GATEWAY_ADMIN_TOKEN` or `AI_GATEWAY_ADMIN_TOKEN_FILE`. The API checks the admin transport at startup. Use HTTPS, loopback HTTP or the exact trusted same-host origin described above. A workspace admin session can `POST /ai/connections` with `provider`, `baseUrl`, `models` and `apiKey`, then `POST /ai/connections/{connectionId}/test` to check the stored credential. New connections start disabled. Each workspace can register up to 100 connections, including disabled connections. Send `{"enabled":true}` or `{"enabled":false}` to `PUT /ai/connections/{connectionId}/enabled`. `GET /ai/connections` lists the workspace's connections and credential fingerprints and suffixes. Registering a connection writes an `ai_connection_added` audit row and each toggle an `ai_connection_enabled_changed` row (REQ-424). A 500 that logs `ai connection change unaudited` means the change stands without its row; one that logs `ai connection change outcome unknown` means the gateway's answer was lost, so check `GET /ai/connections` before retrying. A lost answer to a test logs `ai connection test outcome unknown` instead: a test changes nothing, so it needs no reconciliation; run it again.
5. Provision the workspace's virtual key in `prism.keys` as the migration owner. Set `workspace_id` to Relay's workspace ID, `key_hash` to the hex SHA-256 of a newly generated virtual key, and `allowed_models` to the permitted `connectionId/model` values. Keep the virtual key in the caller's secret store and send it as the bearer token. Send the same `connectionId/model` value in the completion's `model` field. Disable the connection to prevent new calls from selecting it.
6. Rotate a connection's key without a gap (REQ-412). From a workspace admin session, `POST /ai/connections/{connectionId}/keys` (or, as the gateway's admin token, `POST /admin/workspaces/{workspaceId}/connections/{connectionId}/keys`) with `{"apiKey": "…"}`: the new key serves the next call, and the old one stays active as the previous key, used once per call only when the provider refuses the new one with 401 or 403. Run `POST …/test`, which probes the current key, and once it answers `{"ok":true}` and `GET …/keys` shows no `probe_failed` on the new key, `POST …/keys/{keyId}/revoke` the previous one. A 409 `key_rotation_in_progress` from the api (`rotation_in_progress` from the gateway) means two keys are already active; revoke one first, and `key_limit_reached` means the connection has 50 keys and needs a new connection. Each api rotation or revocation writes an `ai_connection_key_rotated` or `ai_connection_key_revoked` audit row with the key id and last four characters. If the api answers 500 after the gateway made the change, it logs `ai connection key change unaudited` with the connection and key id: the change stands, so check `GET …/keys` before retrying. A 500 with `ai connection key change outcome unknown` means the gateway's answer to a rotation or revocation was lost (a timeout or a bad reply), so the change may have landed without an audit row: compare `GET …/keys` with the audit log and retry only if it didn't. Revoking a key that is already revoked answers 200 and writes another revocation row. Revoking the only active key stops the connection's calls until a new key is added. A key with `lastError: auth_failed` was refused by the provider at `lastErrorAt`. Stop instances of the old gateway version before applying 0017: its new columns are required, and an old instance can't fill them on registration. Migration 0017 adds the key columns, dates existing keys from when it ran, and grants `prism_gateway` `UPDATE (secret_ref, key_last_four, key_fingerprint)` on connections and `UPDATE (revoked_at, last_error, last_error_at)` on credentials; if it warned that the role was absent, run those grants as the migration owner.
7. Name routes over a workspace's connections (REQ-415). As the gateway's admin token, `POST /admin/workspaces/{workspaceId}/routes/{alias}` with `{"steps":[{"connectionId":"…","model":"…","timeoutMs":20000,"fallback":true}],"expectedVersion":0}` creates version 1; send the version you edited as `expectedVersion` on later saves, and a 409 `route_version_conflict` names the newer one to reload. Each step's model must be in the connection's catalog with `structuredOutput` (REQ-414); a 400 `invalid_route_step` names the step and why. `GET …/routes/{alias}` lists every version, and `POST …/routes/{alias}/retire` adds an empty retired version. Migration 0018 adds the table and grants `prism_gateway` only `SELECT` and `INSERT` on it, since versions are never changed; if it warned that the role was absent, run that grant as the migration owner. A gateway with connections on refuses to start without 0018 and both grants; with connections off it doesn't need 0018. A workspace holds at most 100 route names, and retired names still count, so reuse a retired name before asking for room. A route keeps at most 1000 versions; past that, save the chain under a new name. Connection ids in steps are lowercase. To serve a route, add its name to the workspace key's allowed models and call it as `model`; send `x-prism-route-version: N` to pin a version. Answers carry `x-prism-route-version`. A step on a disabled connection or an unpriced model is skipped and logged as `route step skipped` with the route, version and step; when every step is skipped the call is a 502 `upstream_unavailable`, so check the connections behind the route. From a workspace admin session, use the api's `GET`/`POST /ai/routes/{alias}` and `POST /ai/routes/{alias}/retire` instead of the gateway token: they check the same rules and write an `ai_route_changed` audit row. A 500 with `ai route change unaudited` in the api log means the version was stored without its row, and `ai route change outcome unknown` means the gateway's answer was lost; compare `GET /ai/routes/{alias}` with the audit log before retrying.
8. Mint a workspace's run key (REQ-416), the one gateway key Relay's worker uses for that workspace's routes. As the gateway's admin token, `POST /admin/workspaces/{workspaceId}/run-key` answers `{"keyId":"run:<workspaceId>","key":"prk_…"}` once; the gateway keeps only its hash. The key may call any route of its workspace by name and nothing else, makes one pass, can't stream, and gets `PRISM_RUN_KEY_RPM` and `PRISM_RUN_KEY_BUDGET_MICROS`. Minting again replaces it at once, so the old key stops on its next call, and the month's spend carries over because the key id stays the same. The gateway login can't write `prism.keys`; migration 0019 adds `prism.set_run_key`, a definer function that can only add such a key, and grants `prism_gateway` EXECUTE on it. If 0019 warned that the role was absent, run that grant as the migration owner. A gateway with connections on refuses to start without it. From a workspace admin session, mint with the api's `POST /ai/run-key` instead (it needs `RELAY_SECRETS` on): it stores the key sealed under the workspace key, answers only the key id and generation, and writes an `ai_run_key_minted` audit row; `GET /ai/run-key` shows which generation is stored. A 409 `run_key_mint_in_progress` means another mint holds the lease (at most 90 seconds). A 500 with `ai run key mint outcome unknown` or `ai run key minted unstored` in the api log means the gateway may hold a key the store doesn't, so runs on routes fail until you mint again. Minting also re-enables a run key that was disabled, so disable the workspace's routes or connections instead to stop its calls. If another key already uses the id `run:<workspaceId>` (an operator key, or a run key bound to a different workspace), minting answers 409 `run_key_taken` and leaves that key alone; rename it. Migration 0019 and startup both refuse a gateway login with any direct write grant on `prism.keys`, column grants included, and 0019 refuses a user trigger on it.
9. Send a workflow's AI step to a route (REQ-416). Run workers with `AI_PROVIDER=prism` and `RELAY_SECRETS` on, so they declare the `ai_routes` feature, and mint the workspace's run key first (step 8). Add `"ai_routes": {"<ai node id>": "<route alias>"}` to the workflow and publish; publish answers 422 `invalid_ai_routes` without `RELAY_PROVIDER_CONNECTIONS`, for a node that isn't an `ai` step, or for a name that isn't a valid alias. Each run pins the route version its first call gets back (`runs.route_pins`), so editing a route changes only runs that haven't called it yet. A step that fails `ai_run_key_missing` means the workspace has no run key, or one that no longer opens: mint again, then re-run. `secret_unavailable` on a routed step means the worker couldn't reach the key service; it retries on its own. Roll out in order: every worker on the new image with `AI_PROVIDER=prism` and `RELAY_SECRETS` on (they declare `ai_routes`), then the api pods. With `RELAY_PROVIDER_CONNECTIONS` on, the api won't start while a live worker lacks the feature, so a deployment that already runs provider connections with `AI_PROVIDER=direct` or secrets-off workers must move those workers first. `relay doctor` shows the workers' feature sets. Budget holds (REQ-417) on a routed step are priced at `AI_MODEL`, not the route's models, so set a workspace budget with headroom for the most expensive model a route can fall back to.
10. Test a route (REQ-426). In the console, Admin > AI > Set up AI sends the test through the default route. From a workspace admin session, `POST /ai/routes/{alias}/test` (or, as the gateway's admin token, `POST /admin/workspaces/{workspaceId}/routes/{alias}/test`) sends one short fixed prompt through the route as the workspace's run key and answers what came back: `ok`, the status, the time, the connection and model that answered and the first 200 characters, or the gateway's error code. A failing route is still a 200 with `ok: false`; a 409 `run_key_missing` means mint the run key first (step 8), and a 404 means the route is missing or retired. The test is a real call: it is billed to the run key, counts against its rate limit, shows in the request log under `run:<workspaceId>` and leaves an `ai_route_tested` audit row.
11. Set the workspace default route (REQ-416 part four). From a workspace admin session, `PUT /ai/default-route` with `{"route":"<alias>","version":<the version GET answered>}`, or `"route":null` to clear it. The route must be live at the gateway, or the answer is 400 on `body.route`; a 409 `revision_conflict` means someone changed it since you read it. The builder starts new AI steps on this route; it never moves existing steps or runs.
12. External gateway keys (REQ-423) let an app outside Relay call the gateway on a workspace's connections. Apply Prism migration `0022_external_keys` (if it warned that `prism_gateway` was absent, run `GRANT EXECUTE ON FUNCTION prism.mint_external_key(text, text, text, text, text[], integer, bigint), prism.revoke_external_key(text, text) TO prism_gateway` as the migration owner). Before turning the flag on, stop every gateway instance started before 0022: an older instance refuses the `external` origin when it reads such a key and answers that key's calls with 500 instead of serving them. Then set `PRISM_EXTERNAL_KEYS=true` beside provider connections; startup refuses the flag without them and checks the function grants. As the admin token, `POST /admin/workspaces/{workspaceId}/gateway-keys` with `{"label": "…", "routes": ["connectionId/model"], "rpm_limit": 60, "monthly_budget_micros": "5000000"}`. Every route must be one the workspace's enabled connections serve (`unknown_route` otherwise). The 201 answer holds the `prism_…` key once: hand it to the app's secret store, because the gateway keeps only its hash. `GET …/gateway-keys` lists up to 100 keys, active first, with this month's spend; `POST …/gateway-keys/{keyId}/revoke` stops a key on its next call. A workspace has at most 20 active keys (`key_limit_reached`); revoke one to mint another. To change a key's routes or limits, mint a new one and revoke the old. Setting `PRISM_EXTERNAL_KEYS=false` stops every external key at once (they read as unknown keys) without deleting them. From a workspace admin session, set `RELAY_GATEWAY_KEYS=true` on the api (beside `RELAY_PROVIDER_CONNECTIONS`) and use `GET`/`POST /ai/gateway-keys` and `POST /ai/gateway-keys/{keyId}/revoke` instead of the admin token: they need `ai:manage`, refuse API keys, check the input before calling the gateway, and write an `ai_gateway_key_minted` or `ai_gateway_key_revoked` audit row without the key. A 500 with `gateway key change unaudited` in the api log names the key id: the change stands without its row, so after a mint revoke that key and mint again. A 500 with `gateway key change outcome unknown` means the gateway's answer was lost; compare `GET /ai/gateway-keys` with the audit log before retrying. In the console, Admin > AI providers and budgets > Gateway keys does the same: it shows a minted key once, so copy it before pressing Done. If a revoke answered 500 "unaudited" or "outcome unknown", retry it: when the key is already revoked and no `ai_gateway_key_revoked` row names it, the retry writes that row (summary `recorded_on_retry: true` with the gateway's first `revoked_at`, actor the one retrying) and logs `gateway key revoke recorded on retry`; when a row already names it, the retry adds none and logs `gateway key already revoked and audited, no new audit row`. A retry that answers 500 `gateway key change unaudited` still has no row, so retry it again.
13. Watch a failing provider (REQ-421). `GET /ai/connections/health` (admin session) or the gateway's `GET /admin/workspaces/{workspaceId}/connections/health` gives each called connection's breaker state and its last 5 minutes (calls, failures, error rate, p50/p95 latency); Admin > AI shows each connection card's line from the same read: the breaker state while it is open or trying a call, otherwise the last 5 minutes' calls, failures and p95. To skip a connection that keeps failing instead of waiting out its timeout on every call, set `PRISM_CIRCUIT_BREAKER=true` on the gateway: after `PRISM_BREAKER_FAILURES` failures in a row (5) its route steps are skipped for `PRISM_BREAKER_COOLDOWN_MS` (30 s), logged as `route step skipped` with `reason: circuit_open`, then one trial call decides. The state is per gateway process, so after a restart, or on another replica, the count starts again.

**On a large request log.** Apply pending Prism migrations through 0015 first. From a database at 0013, run the following as the Prism migration owner with `DATABASE_URL` pointing to the Prism database. Adjust the count if you are starting from another migration.

```sh
pnpm --filter @relay/prism-lite exec node-pg-migrate up 2 --schema prism --no-single-transaction
```

Then prebuild the index outside a transaction, following [Indexes on a large table](#indexes-on-a-large-table).

```sql
SET lock_timeout = '5s';
CREATE INDEX CONCURRENTLY IF NOT EXISTS requests_workspace_created ON prism.requests
  ((coalesce(workspace_id, 'ws_default')), created_at DESC, id DESC);
RESET lock_timeout;
```

Resume the normal Prism migration command. Migration 0016 verifies that the index is valid and matches the expected definition.

### Live simulations

Turn on `RELAY_SANDBOX_LIVE_AI` (production only, with `RELAY_AI_GATEWAY` and `RELAY_PROVIDER_CONNECTIONS`) to let editors try a workflow's AI steps on the real model (REQ-338, D-1821). `POST /sandbox/simulate/live` takes the simulate body; each `ai` step calls its `ai_routes` entry, else the workspace default route, as the workspace's run key. Everything else stays simulated.

- **Cost.** Each call is billed to the run key and shows in the gateway's request log like a run's call. A simulation makes at most 10. With `RELAY_COST_LEDGER` on, each answered call is also booked in Relay's cost ledger as a `simulation` row under the simulation's own `run_sim_…` id, priced from `ai_prices` by the model that answered, so it counts in AI usage, forecasts and budgets. The usage page lists it as "Simulation" with no run link (REQ-338 part two, D-1937).
- **Budgets.** With `RELAY_AI_BUDGETS` on, each call is checked before it is sent: a full workspace or workflow monthly budget, counting steps' live holds, or a full run cap (the simulation counts as one run) refuses it with `ai_budget_exceeded`, naming the budget, and nothing is sent. It's a check, not a hold, so a simulation can pass a budget by its last call at most. A budget read that fails sends nothing and retries within the 10 calls.
- **Who.** Editors, admins and owners in the console. API keys and the demo token get 403. In the builder's Simulation panel they turn on "Use the real model for AI steps" per page load (REQ-338 part three, D-1938); viewers, approvers and token tabs never see the checkbox, and a live result can't be saved as a test case.
- **`invalid_request` on an ai step.** The step has no route and the workspace has no default route. Set one (`PUT /ai/default-route`) or give the step a route.
- **`ai_run_key_missing`.** Mint the run key (`POST /ai/run-key`).
- **`ai_budget_exceeded`.** The simulation used its 10 calls, or the next step's call and repair wouldn't fit. Pin earlier AI steps' outputs to spend calls only where needed. If the message names a budget, that budget is full: raise it in Settings > AI budgets or wait for the month to turn.
- **`upstream_http` / `upstream_network`.** The route answered an error, or the gateway was out of reach; 429 and 5xx retry within the 10 calls.
- **Audit.** Each simulation that called the model writes one `sandbox_live_ai` row (calls, failed calls, calls still in flight when it stopped, routes, end status, its `simulation_id`, and with the ledger on `booked_calls`). `live simulation call unbooked` in the api log means a billed call missed the ledger; `booked_calls` below the answered calls shows it on the row. An in-flight call was sent and may still be billed. `live simulation unaudited` in the api log means the row was lost after the calls were billed.
- A live simulation stops at 120 s. At most 2 run at once per api process; the rest get 429. A gateway call already sent when one stops still finishes (up to 35 s) and is billed.
- **`invalid_request` with "over the live model's limits".** The rendered prompt is over 65,536 characters; nothing was sent.

## AI cost ledger

With `RELAY_COST_LEDGER=true` on the workers (production profile only), every model call an `ai` step makes is booked in `ai_cost_ledger` with its tokens and its cost in micro-dollars (REQ-281, D-1349). Mixed fleets book only the calls the flagged workers ran, so turn it on for every worker at once.

- **Where a cost comes from.** `cost_source` says: `provider` (the gateway's `x-prism-cost-usd`, zero on a cache hit, else OpenRouter's `usage.cost`), `price_table` (`price_id` names the `ai_prices` row) or `unpriced` (no price for that model, so no cost). Many `unpriced` rows mean the model has no price yet: add one.
- **Add or change a price.** Prices are versioned: never update or delete a row (a booked call points at it, and a missing one fails the step's checkpoint), insert a new one, as the database owner, with the date it starts: `INSERT INTO ai_prices (model, effective_from, input_per_million_micros, output_per_million_micros, source) VALUES ('gpt-6-luna', '2027-02-01T00:00:00Z', 100000, 500000, 'model page, checked 2027-01-20');`. Prices are micro-dollars per million tokens ($0.10 is 100000). Calls from that time on use it; earlier rows keep the price they were booked at. Use the model id the provider answers with; a call whose answering model has no price falls back to the model asked for.
- **Spend for a run, a workflow or a workspace.** With the flag also on the api, `GET /stats/ai-spend?from=…&to=…` (up to 31 days; `workflowId` or `runId` to narrow) answers the total, per workflow and per run, and `GET /stats/ai-spend/breakdown` with the same query answers it by answering model, by step and by UTC day. `GET /stats/ai-spend/forecast` projects this month to its end and dates each monthly budget (D-1500); `history_days` under 7 means no projection yet. A `cost_micros` that looks low beside `unpriced_calls` means calls with no price. In SQL: `SELECT sum(cost_micros), count(*) FILTER (WHERE cost_source = 'unpriced') FROM ai_cost_ledger WHERE workspace_id = $1 AND created_at >= date_trunc('month', now());` and narrow by `workflow_id` or `run_id`. Rows stay after retention deletes their run. A recovered run's `ai_tokens_used` carries its source run's tokens, so to compare a run with its rows, sum the ledger over its `recovery_of` chain.
- **A step can't commit and the worker log names `ai_cost_ledger`.** The insert fails with the checkpoint, so the step retries from its last commit. Check that migration 0068 ran and that `relay_worker` holds INSERT on the table (`\dp ai_cost_ledger`). To stop booking while you fix it, set `RELAY_COST_LEDGER=false` and restart the workers.

## AI budgets

With `RELAY_AI_BUDGETS=true` on the api (production profile only, and only with `RELAY_COST_LEDGER=true`), owners and admins set AI budgets in micro-dollars at `/ai/budgets` (REQ-417, D-1352): a monthly budget for the workspace and for each workflow, and a cap per run. Months start at midnight UTC on the first. With the flag also on the workers (D-1353), each `ai` step holds the most it can cost before calling the model, and fails `ai_budget_exceeded` when that doesn't fit. Turn it on for every worker at once: a worker without it neither holds nor checks.

- **Set or change one.** Signed in as an owner or admin: `PUT /ai/budgets` with `{"scope":"workspace","limit_micros":"50000000"}` ($50), `{"scope":"workflow","workflow_id":"wf_x","limit_micros":"…"}`, or `{"scope":"run","limit_micros":"…"}` (add `workflow_id` for one workflow's runs). API keys can't change budgets. Every change is an `ai_budget_changed` audit event with the limit before and after.
- **422 `budget_not_nested`.** A budget would be larger than one it spends inside, or lowering one would leave a budget inside it larger. The error's details name each pair. Change them in order: raise the outer one first, or lower the inner one first.
- **Spend reads zero.** Spend comes from `ai_cost_ledger`, so check `RELAY_COST_LEDGER=true` on the workers, and that the calls were booked this month (`SELECT sum(cost_micros) FROM ai_cost_ledger WHERE workspace_id = $1 AND created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`). `unpriced` calls add nothing; give their model a price.
- **Runs fail `ai_budget_exceeded`.** The run's error names the budget, its limit, what is spent, what other running steps hold and what this step could cost. A step holds both its calls at full length (prompt plus `AI_MAX_TOKENS`, twice), so a budget with less room than that refuses even if the real call would be cheaper; lower `AI_MAX_TOKENS` or raise the budget. Re-run the run once there is room. To see what is held now: `SELECT workflow_id, run_id, hold_micros, expires_at FROM ai_budget_holds WHERE workspace_id = $1 AND expires_at > now();`. A hold left by a crashed worker stops counting after twice `AI_TIMEOUT_MS` plus `WORKER_LEASE_MS`.
- **A model with no price.** It holds nothing, so only a budget already spent stops it. Give `AI_MODEL` a price in `ai_prices` (above) so holds mean something.
- **Turning it off.** Set `RELAY_AI_BUDGETS=false` on the workers to stop holding, and on the api to hide the routes; restart them; the rows stay in `ai_budgets` and come back when it's on again.

## Eval suites

With `RELAY_EVAL_SUITES=true` on the api and the workers (production profile only), a workspace keeps eval suites at `/ai/eval-suites` (REQ-283, D-1671), and the workers run them (D-1673). A suite has a prompt, an `output_schema`, a model and up to 200 labelled cases. The prompt reads a case's input as the trigger body, `{{trigger.body.field}}`, as an `ai` step's would. Each save is a new version, and versions are never changed or deleted.

- **Save one.** As an editor, or with a key that has `workflows:write`: `POST /ai/eval-suites/triage` with `{"expectedVersion":0,"prompt":"Classify: {{trigger.body.subject}}","output_schema":{…},"model":null,"cases":[{"id":"refund","input":{"subject":"Refund please"},"expected":{"category":"billing"}}]}`. Send the version you read as `expectedVersion`. A save equal to the newest version answers it with 200.
- **Use a registry prompt.** With `RELAY_PROMPT_REGISTRY=true` too, save with `"prompt":{"$prompt":"<sha256>"}` (the `hash` from `GET /ai/prompts/{name}`). The save copies that version's text into the suite, so a newer prompt version changes nothing until you save the suite again with its hash. `prompt_sha256` on a suite read says which version it runs. A 422 `invalid_prompt_ref` means no prompt in the workspace has that hash, or the registry is off.
- **409 `eval_suite_version_conflict`.** Someone saved first. Read `GET /ai/eval-suites/{name}` again, and the error's details name the latest version.
- **422 `invalid_eval_case`.** A case expects a field the schema doesn't declare, or a value outside that field's `enum`. The details name each `cases.N.expected.field`.
- **409 `eval_suite_limit_reached` or `eval_suite_version_limit_reached`.** A workspace keeps 100 suites and a suite keeps 1000 versions. Save under a new name; old suites stay readable.
- **Run one.** `POST /ai/eval-suites/{name}/runs` (body `{}` for the newest version, or `{"version": n}`) answers 202 with a queued run. Read it at `GET /ai/eval-runs/{id}`: the summary has the pass rate, a confusion matrix per enum field, tokens, cost and p50/p95 latency, and each case's result. `POST /ai/eval-runs/{id}/cancel` stops it and keeps the results so far. A workspace has at most 3 runs queued or running (409 `eval_run_limit_reached`).
- **In the console.** `#/ai/evals` ("AI evals" in the nav, once the flag is on) lists the suites, runs the newest version of one, and shows each run's scores and cases as they come in.
- **Load the examples.** `RELAY_API_KEY=<key with workflows:read and workflows:write> pnpm eval:suites -- --api https://relay.example.com` saves the `support-triage` example suite (REQ-500) into the key's workspace, or leaves it as is when nothing changed. It prints each case it left out and why. `--print` shows the suites without calling the api. Exit 1 means the api refused a suite (a 404 usually means `RELAY_EVAL_SUITES` is off there), 3 that it couldn't be reached.
- **Schedule one.** `PUT /ai/eval-suites/{name}/schedule` with `{"cron":"30 6 * * 1","timezone":"Asia/Dubai"}` runs the suite's newest version every Monday at 06:30 Dubai time (REQ-500). The answer's `next_fire_at` is the next run. Saving it with `"paused":true` next to its `cron` (for example `{"cron":"30 6 * * 1","timezone":"Asia/Dubai","paused":true}`) keeps it but stops it firing; saving it again without `paused` resumes it from now. Workers look for due schedules every 5 s on a loop of their own, so a long eval run in flight doesn't delay an occurrence. `DELETE` removes it. The workers fire it: with no worker on the flag, nothing fires.
- **A scheduled occurrence didn't run.** Look for `eval schedule occurrence skipped` in the worker log: `overlap` means the previous run of the suite was still going, `limit` that the workspace already had 3 runs queued or running, `no_suite` that the suite is gone. Each skipped occurrence is gone for good and leaves `last_fired_at` and `last_run_id` as they were; the next one fires as usual. `eval schedule stopped: bad cron` means the stored cron no longer parses (the log's `err` says why), so `next_fire_at` is null: save it again. Due rows: `SELECT workspace_id, suite_name, next_fire_at, last_fired_at, last_run_id FROM eval_schedules WHERE paused_at IS NULL ORDER BY next_fire_at LIMIT 20;`.
- **Workers were down for a while.** Each schedule fires once for the whole missed stretch, then moves on to the next occurrence after now.
- **Run one on a route.** With the gateway and provider connections on, `POST /ai/eval-suites/{name}/runs` with `{"route":"triage"}` calls that route instead of the suite's model, and pins the first version the gateway answers from (the run's `route_version`). `{"route":"triage","route_version":3}` calls version 3. A route that isn't live, or a version it doesn't have, is 400 and queues nothing. Only workers with `AI_PROVIDER=prism` and the secrets store take routed runs; a run that stays `queued` with a route means none is up. `ai_run_key_missing` on the run means the workspace has no run key: an admin mints one at `POST /ai/run-key` (REQ-500).
- **Compare two runs.** `GET /ai/eval-runs/{new}/compare?against={old}` (or "Compare with an earlier run" on a run in `#/ai/evals`) lists each case that was fixed, broke or answered differently, and the pass-rate change over the cases both scored (REQ-501). Run the same suite on the old and new model, then compare before switching. 422 `eval_runs_not_comparable` means the runs are of different suites.
- **Gate a route on an eval suite.** `PUT /ai/route-gates` with `{"gates":{"triage":{"suite":"support-triage","max_drop_points":5}},"version":0}` (an admin's session) holds every later change of `triage` to its eval results (REQ-501). To change it: save the new steps under a candidate route (say `triage-next`), run the suite on `triage` and on `triage-next` with `{"route":...}`, then save `triage` with the new steps, `expectedVersion` and `"evidence":{"base_run":"evr_…","head_run":"evr_…"}`. 409 `route_eval_below_threshold` gives the drop; 422 `invalid_route_evidence` names the run that doesn't fit (unfinished, another suite, or not on the right version or steps). In a hurry, `"override":{"reason":"…"}` saves it anyway; find overrides with `SELECT occurred_at, summary FROM audit_events WHERE action = 'ai_route_gate_overridden' ORDER BY occurred_at DESC;`.
- **A run stays `queued`.** No worker has the flag. Set `RELAY_EVAL_SUITES=true` on at least one worker and restart it. Each worker works one eval run at a time, so more queued runs wait their turn.
- **A run is `failed` with `eval_model_not_allowed`.** The suite names a model the workers aren't set up for. Use `AI_MODEL`, or put the model on `AI_MODEL_ALLOWLIST` with `RELAY_AI_NODE_MODELS=true`, and start a new run.
- **A worker died mid-run.** Nothing to do: after the 60 s lease lapses another worker resumes at the first case without a result. A worker that is stopped normally hands the run back at once.
- **Every case is `error` with `template_unresolved`.** The prompt reads a field the cases' inputs don't have, often `{{input.x}}` where `{{trigger.body.x}}` is meant. Save a fixed version and run it.
- **Turning it off.** Set `RELAY_EVAL_SUITES=false` on the api and the workers and restart them. A run in flight stops where it is and stays `running` until the flag is back. The rows stay in `eval_suites`, `eval_runs` and `eval_results`, and come back when it's on again.

## AI spend anomalies

With `RELAY_SPEND_ANOMALIES=true` on the api (production profile only, and only with `RELAY_COST_LEDGER=true`), each api sweeps hourly, starting a minute after boot, and flags a workflow or model whose last whole UTC day of spend, or cost per run, sits far above its own 28-day median (REQ-598, D-1611). Flags live in `ai_spend_anomalies`. Each day is rolled up once into `ai_spend_daily` (kept 35 days) and marked in `ai_spend_anomaly_days`; once a day's row has `judged_at` set, later passes skip it.

- **See them.** `GET /ai/spend-anomalies` lists open flags first, each with its subject, day, metric, value, median, score and driver. The api logs `spend anomaly flagged` with the id, subject, day and metric of each new one.
- **Acknowledge one.** Signed in as an owner or admin: `POST /ai/spend-anomalies/{id}/acknowledge`. It writes an `ai_spend_anomaly_acknowledged` audit row once; a repeat answers `already: true`.
- **Nothing flags.** A subject needs 7 days of ledger history in the 28 before the judged day (4 active days for one that runs on some days only), at least $1 spent on it, and a rise of at least a quarter and $1 over its median; yesterday's spike shows up after midnight UTC. Ledger rows booked after their day was rolled up aren't counted.
- **Judge a day again.** `DELETE FROM ai_spend_anomaly_days WHERE workspace_id = $1 AND day = $2; DELETE FROM ai_spend_daily WHERE workspace_id = $1 AND day = $2;` as the owner role; the next pass rolls it up and judges it again. A flag already recorded isn't sent twice. Check `RELAY_COST_LEDGER=true` on the workers and that `ai_prices` prices the model.
- **Flags aren't sent.** Delivery needs `RELAY_WEBHOOKS=true` and an active endpoint subscribed to `ai.spend_anomaly`; one scoped to a workflow gets only that workflow's flags. A flag recorded while webhooks were off is not sent later.
- **Turning it off.** Set `RELAY_SPEND_ANOMALIES=false` on the api and restart it; the sweep stops, the routes go 404, and the rows stay.

## AI spend insights

With `RELAY_AI_INSIGHTS=true` on the api (production profile only, and only with `RELAY_COST_LEDGER=true`), `GET /ai/insights` answers last week's AI spend (the 7 whole UTC days before today, or before `?as_of=YYYY-MM-DD`) against the week before, the dearest workflows, up to five suggestions and a plain summary (REQ-599, D-1741). It reads only: nothing is changed, and each suggestion links to the page whose setting it names.

- **No open-flags suggestion.** `open_anomalies` is null unless `RELAY_SPEND_ANOMALIES=true` is on too.
- **No cheaper-model suggestion.** It needs another model the workspace ran that week with an `ai_prices` row that isn't free, and a saving of at least $1: what the workflow's top-model calls were paid minus their tokens at that price. Unpriced calls were paid nothing, so they save nothing.
- **No budget suggestion.** Budgets come from the spend forecast, which needs 7 days of ledger history before it says a budget will be reached.
- **Weekly digest.** The api checks every hour, from a minute after Monday 00:00 UTC, whether last week (Monday to Sunday) has a digest, and stores one if not (REQ-599 part two, D-1742). `GET /ai/insights/digests` lists the newest 12. Only the last week is made: a week the api was down for all of the following week gets none. To see what is stored: `SELECT week_from, created_at FROM ai_insight_digests WHERE workspace_id = $1 ORDER BY week_from DESC;`. The log line `ai insight digest stored` names each new one; `ai insight digest check failed` means the check will try again in an hour.
- **No digest in Slack, Teams or email.** The digest goes out only with `RELAY_WEBHOOKS=true`, to enabled endpoints subscribed to `ai.spend_digest` that are not for one workflow. A digest is sent once, when it is stored: subscribing later doesn't send past weeks.
- **Digest list answers 500.** A stored digest no longer fits the insights shape (a contract change without a data change). The api logs the digest id; fix the row or the shape before reading the list again.
- **Worded digest summary.** With `RELAY_AI_INSIGHTS_WORDING=true` as well (needs `RELAY_AI_GATEWAY`, `RELAY_PROVIDER_CONNECTIONS` and `RELAY_SECRETS`), the api asks the workspace's default route, as the workspace's run key, to word each new digest's summary (REQ-599 part three, D-1744). The answer is kept only if it names the week's spend and every other figure in it is one of the computed facts; the digest then shows `summary.source = model` and the route. `GET /ai/insights` always keeps the template.
- **Digest still says `template` with wording on.** The log line `ai insight digest kept its template summary` gives the reason: `no_default_route` (set one in Settings > AI providers), `no_run_key` (mint the run key there), `secrets_unavailable` or `run_key_unreadable` (the secrets store, see the run key section), `call_failed:<code>` (the gateway or provider, see its request log), `refused:cut_off` (the answer hit the 400-token cap), `refused:<reason>` (the answer had an unknown figure, a number written as a word, markup, no spend, or was too long), or `error:<name>` (anything unforeseen, such as a database error). The digest is stored either way and is not worded again later.
- **Wording cost.** The call goes out on the workspace's provider keys as its run key, so it shows in the gateway's request log and counts against the run key's gateway budget, but not in Relay's cost ledger or budgets. Every api replica that finds the week missing makes its own call; only one digest is kept.
- **Turning it off.** Set `RELAY_AI_INSIGHTS=false` on the api and restart it; the routes go 404 and no digest is made. Stored digests stay.

## AI step drift

With `RELAY_AI_DRIFT=true` on the api (production profile only), each api sweeps hourly, starting a minute after boot, and flags an `ai` step whose share of repaired and schema-failed steps on the last whole UTC day rose well above its 7 days before (REQ-376, D-1812). Flags live in `ai_health_drifts`; each judged day is marked in `ai_health_drift_days`, and later passes skip it. The mark's `flags` is how many nodes the rule flagged that day, whether recorded by that pass or already recorded by an earlier one (a day judged again after its mark was deleted counts its flags again), so count `ai_health_drifts` rows for what was recorded.

- **See them.** The workflow page's AI step health panel marks a drifting step with the day and both rates, and `GET /workflows/{id}/ai-health` carries it as `drift`. The api logs `ai step drift flagged` with the workflow, node and day of each new one.
- **Nothing flags.** The day needs at least 20 ended steps of the node and the 7 days before at least 50, and the day's rate must be at least 0.10 above the week's and twice it. Timeouts and provider errors don't count as drift.
- **Judge yesterday again.** The sweep only ever judges the last whole UTC day. Before midnight UTC, `DELETE FROM ai_health_drift_days WHERE workspace_id = $1 AND day = $2;` as the owner role and the next pass judges it again; a flag already recorded isn't recorded or sent twice. An older day can't be judged again. A rolled-up day's counts are final (all its runs had finished), so there is nothing to recount.
- **Sweep fails.** It logs `ai drift sweep failed` and tries again next hour. Each pass first rolls up every closed day of the 8 it reads (ended a minute ago and every run created on it finished) into `ai_health_daily`, one day per transaction, then reads the rollups plus the steps of any day still open, under the api's usual query timeouts (`DATABASE_STATEMENT_TIMEOUT_MS`, and about 6 s on the client) (D-1886). A day whose run never finishes (an approval nobody decides) stays open and is read from its steps until it leaves the window; `SELECT day FROM ai_health_daily_days WHERE workspace_id = $1 ORDER BY day DESC` shows which days are rolled. Rollups older than 14 days are deleted; the api role can't delete a newer one.
- **Flags aren't sent.** Delivery needs `RELAY_WEBHOOKS=true` and an active endpoint subscribed to `ai.health_drift`; one scoped to a workflow gets only that workflow's flags. A Slack, Teams or email channel gets one line with the step, workflow, day and both rates; a standard endpoint gets the JSON body.
- **Enum spread flags.** The same pass flags a declared enum value whose share of a step's answers jumped (D-1930). Flags are in `ai_enum_drifts`, logged as `ai enum drift flagged`, and sent to endpoints subscribed to `ai.enum_drift`. Only fields the run's own definition declares an `enum` for count, so after a version adds a value, its first busy day can flag it once. `SELECT field, value, count, total, baseline_count, baseline_total FROM ai_enum_drifts WHERE workspace_id = $1 AND workflow_id = $2 ORDER BY day DESC` lists a workflow's flags. Enum answers are rolled up apart from the step counts, under their own mark (`ai_enum_daily_days`). A day whose enum rollup fails logs `ai enum rollup failed` and is read live instead; if the read fails, the pass logs `ai enum drift read failed`, judges the rate rule alone, and that day has no enum flags.
- **Turning it off.** Set `RELAY_AI_DRIFT=false` on the api and restart it; the sweep stops, `drift` reads null, and the rows stay.
## Per-node models

With `RELAY_AI_NODE_MODELS=true` on the workers (production profile only), `AI_NODE_MODELS` maps `workflow_id/node_id` to a model on `AI_MODEL_ALLOWLIST` (`AI_MODEL` is always allowed) (REQ-289, D-1505). Each run pins its workflow's choices in `runs.ai_node_models` at its first claim and keeps them (D-1506).

- **Change the map.** Edit `AI_NODE_MODELS` and roll the workers; no drain is needed. Runs already pinned keep their models to the end, and only runs claimed for the first time after the deploy use the new map. To see what a run uses: `SELECT id, ai_node_models FROM runs WHERE id = $1;` (null: not pinned, because the flag was off at its claims or it has no `ai` or `agent` node).
- **The worker won't start.** The log names the variable: a malformed map, a key that isn't `workflow_id/node_id`, a node mapped to a model off the allowlist, a `-latest` or floating OpenRouter model on the list under `AI_PROVIDER=direct`, or either setting without the flag.
- **Steps fail `ai_model_not_allowed`.** The run pinned a model that a later deploy took off `AI_MODEL_ALLOWLIST`, so the step fails before any hold or call, and it is permanent. Put the model back on the list and re-run, or re-run as is: a new run pins the current map. Find them with `SELECT run_id, node_id, error->>'message' FROM steps WHERE error->>'code' = 'ai_model_not_allowed' ORDER BY started_at DESC LIMIT 20`.
- **Turning it off.** Set `RELAY_AI_NODE_MODELS=false` and remove both settings, then restart the workers. Every call asks for `AI_MODEL` again, pinned runs included; the pins stay on the runs and are ignored.

## Secrets store

With `RELAY_SECRETS=true` (production profile only, on the api and the worker) the api keeps per-workspace secrets, sealed under a data key that the KEK wraps (REQ-223, D-310). The KEK is the one thing that must never be lost.

- **Set up.** Make a KEK with `openssl rand -base64 32` and give it to the api as `RELAY_SECRETS_KEK`, or put it in a file (a Docker or Kubernetes secret) and set `RELAY_SECRETS_KEK_FILE`. A missing or malformed KEK stops the api at startup, naming the variable.
- **Escrow.** Keep a copy of the KEK somewhere a database backup isn't: a password manager entry or a sealed envelope owned by someone other than the database operator. A database dump holds only wrapped keys and sealed values, so a dump without the KEK opens nothing, and a KEK lost from every copy loses every secret. Restore a dump with the KEK that was current when it was taken (or that KEK in `RELAY_SECRETS_KEK_PREVIOUS`).
- **Rotate the KEK.** 1. Make a new one. 2. Restart the api with the new key in `RELAY_SECRETS_KEK` and the old one in `RELAY_SECRETS_KEK_PREVIOUS`; every secret still opens. 3. Run `pnpm --filter api secrets:rewrap` (or `node dist/secrets-rewrap.js` in the api image) with the same two variables and the owner's `DATABASE_URL`. It refuses to start (exit 2) under a role that row-level security limits, such as the api's, which would otherwise find nothing and report success. It prints how many workspace keys it rewrapped and how many TOTP secrets it sealed or moved to the new KEK, then exits 1 if any key or TOTP secret didn't open (listing the workspaces or users), if any key is still under an old KEK because another rewrap held it, or if a TOTP secret changed during the run; run it again until it exits 0. 4. Check nothing is left under the old KEK: `SELECT kek_id, count(*) FROM workspace_keys GROUP BY 1` and `SELECT totp_kek_id, count(*) FROM user_credentials GROUP BY 1`. 5. Remove `RELAY_SECRETS_KEK_PREVIOUS` and restart. Workflow secret values aren't re-encrypted, only each workspace key and each 20-byte TOTP secret, so the rewrap takes milliseconds per workspace and user. Without `RELAY_SECRETS=true` in its env it leaves TOTP secrets as they are, as the api couldn't open them.
- **503 `secrets_unavailable` on `PUT /secrets/...`.** The api logs `workspace key can't be unwrapped or wrapped` with the secret's name. Either the key service is down (a KMS wrapper) or the workspace key is wrapped under a KEK this api doesn't have. Compare `SELECT kek_id FROM workspace_keys` with the ids of the configured KEKs (the first 16 hex digits of `sha256('relay-kek-id:v1:' + key)`); put the missing one back in `RELAY_SECRETS_KEK_PREVIOUS`. A 500 with `SecretIntegrityError` in the log is different: the KEK matched but the stored bytes don't authenticate, so a row was changed or copied between workspaces. Restore it from a backup; retrying won't help.
- **Steps failing `secret_revoked`.** The run's pinned version was revoked (or the run was triggered before the store was on, so nothing is pinned). It is permanent: put a new value if needed, then re-run, which pins the current version. Find them with `SELECT run_id, node_id, error->>'message' FROM steps WHERE error->>'code' = 'secret_revoked' ORDER BY started_at DESC LIMIT 20`.
- **Steps in `retry_wait` with `secret_unavailable`.** The worker can't unwrap the workspace key: it lacks the KEK (the worker needs the same `RELAY_SECRETS_KEK` and `RELAY_SECRETS_KEK_PREVIOUS` as the api) or the key service is down. Fix the config and restart the worker; the steps retry with backoff and nothing was sent. A run that ended `failed` with `secret_unavailable` and the message "does not authenticate" has a changed or copied row: restore it from a backup.
- **A header secret.** A reference replaces the whole header value, so store `Bearer sk_...` when the header needs the prefix.
- **Trigger 422 `secret_missing`.** The workflow references a name with no active version. `PUT /secrets/{name}` it, then trigger again.
- **A leaked value.** `PUT` a new value, then revoke the old version with `POST /secrets/{name}/versions/{n}/revoke`. Versions are kept, so the leaked one stays listed as `revoked`.
- **Without a signed-in admin.** `RELAY_SECRET_VALUE=... node dist/secret-put.js --name NAME [--if-absent]` in the api image (or `pnpm --filter api secret:put`), with the api's `DATABASE_URL` and KEK (REQ-509). The value comes from `RELAY_SECRET_VALUE` or the file `RELAY_SECRET_VALUE_FILE` names, never an argument. `--if-absent` leaves a secret that has an active version alone, so a deploy can run it on every start. It prints the name and version only, and the audit row names the system on the cli channel.

### Crypto-shred an org

**You see.** An org is being deleted for good and its secrets must become unreadable everywhere, backups included (REQ-763).

**Act.** Run `pnpm --filter api secrets:shred --org <org id> --confirm <org id>` (or `node dist/secrets-shred.js …` in the api image) with the owner's `DATABASE_URL`. It destroys the data key of every workspace in that org in one transaction and writes one `key_shredded` audit row per workspace, then prints how many it shredded; a second run shreds nothing. A workspace that never stored a secret gets a shredded key row too, so it can't start sealing later. It refuses the install's own org and a role that row-level security limits (exit 2), and fails on an org id that doesn't exist (exit 1).

- It can't be undone. Every secret, connection credential, AI run key and webhook signing secret of those workspaces is sealed under the destroyed key, so restoring a backup taken before the shred brings the rows back but never the values, once the backups that still hold the old key have aged out.
- After the shred, any secret write or read in those workspaces answers 503 `secrets_unavailable`, a step that needs a secret fails as a missing key does, and pending webhook deliveries fail with `the workspace key was shredded` without holding up other orgs' deliveries. Purge the org's rows afterwards as part of its deletion.
- Check: `SELECT workspace_id, shredded_at FROM workspace_keys WHERE shredded_at IS NOT NULL;`. The api's role can't shred: it may only update a key's wrap, and a shredded row refuses a new wrap.

### Per-org KEKs and one org's rotation

**You see.** An org wants its own key-encryption key, its KEK needs rotating on its own schedule, or it is being deleted and its backups must stop opening too (REQ-763).

**Act.** Put the org in the JSON file `RELAY_SECRETS_ORG_KEKS_FILE` names, on the api and every worker: `{"org_x": {"current": "<32 bytes base64>", "previous": []}}` (`openssl rand -base64 32`). Restart them, then run `pnpm --filter api secrets:rewrap --org org_x` with the owner's `DATABASE_URL` to move that org's existing keys under its KEK. A write moves a key on its own too.

- **Rotate one org.** Move its current KEK into its `previous` list, set a new `current`, restart, run `secrets:rewrap --org org_x`, and drop the old KEK from `previous` once the tool reports none left. Other orgs aren't touched.
- **Shred an org's backups.** After `secrets:shred`, delete the org's entry from the file and destroy its KEK: every copy of its data keys, backups included, was wrapped under it. Without the entry, anything left of that org answers 503 `secrets_unavailable` and the rest of the install carries on.
- The api and the worker refuse to start on a bad entry, or on a KEK that another org or the install also uses. The errors name the org, never the key.
- Check: `SELECT k.kek_id, w.org_id, count(*) FROM workspace_keys k JOIN workspaces w ON w.id = k.workspace_id GROUP BY 1, 2;`.

## Per-tenant secret bindings

With `RELAY_SECRET_BINDINGS=true` (production profile only, needs `RELAY_SECRETS`) one workflow serves several tenants, and each tenant's runs send that tenant's own credential (REQ-384, D-1689). The tenant comes from the API key that started the run, never from the request body.

- **Give a tenant a key.** `POST /api-keys` with `"tenant": "acme"` (lower case letters, digits, `_` and `-`). The tenant is fixed for the key's life; make a new key to move a caller to another tenant.
- **Store the tenant's secret.** `PUT /secrets/STRIPE_KEY_ACME` as for any secret.
- **Bind it.** `PUT /workflows/{id}/secret-bindings/acme` with `{"bindings": {"STRIPE_KEY": "STRIPE_KEY_ACME"}}`: the whole map for that tenant. The definition keeps `{"$secret": "STRIPE_KEY"}`; a run that acme's key starts sends `STRIPE_KEY_ACME` at the version the trigger pinned. `{"bindings": {}}` removes the tenant's bindings. Admins only (`secrets:manage`); no API key can change bindings.
- **Read them.** `GET /workflows/{id}/secret-bindings` lists each tenant's map, names only.
- **Trigger 422 `secret_missing` naming a tenant.** Some tenant binds that name on this workflow and the calling key's tenant doesn't. Bind it for this tenant too. A tenant never falls back to the shared secret once anyone binds the name.
- **Who sends the shared secret.** Untenanted keys, signed-in people, webhooks and schedules: none of them has a tenant, so they pin the definition's own secret as before. A failure handler and a sub-workflow child keep the tenant of the run that started them.
- **Re-runs and recovery.** A re-run keeps the original run's tenant and pins today's version of its bound secret; a key for another tenant gets 403. A recovered run copies the binding with the pins; a key for another tenant gets 404.
- **422 `idempotency_key_reused` from a tenant key.** Another tenant already used that Idempotency-Key on this workflow. Keys are per workflow, not per tenant, so prefix them with the tenant.
- **Rolling out.** Every worker with `RELAY_SECRETS` declares `secret_bindings` from this release on, and the api refuses to start with the flag on while a live worker lacks it. A run that bound a secret is never claimed by an older worker. Finish rolling out the api before giving keys a tenant: an older api replica ignores the tenant and pins the shared secret.

In the console, open the workflow and use its Tenant secrets section: type the tenant, pick the secret each referenced name sends, and save. Edit a tenant to change its map; set every name back to the workspace secret to remove it. API keys take their tenant on the API keys page when they are created.

## Connections

With `RELAY_CONNECTIONS=true` (production profile only, needs `RELAY_SECRETS`) admins keep typed credentials at `/connections` (REQ-460, D-1270). They are sealed under the same workspace key as secrets, so the KEK escrow and rotation steps above cover them too: a rewrap moves the workspace key and every connection version still opens.

- **Add one.** `PUT /connections/{name}` with `type`, `config`, `secrets` and `allowed_origins`, for example `{"type":"bearer","config":{},"secrets":{"token":"..."},"allowed_origins":["https://api.vendor.com"]}`. Origins are stored as `scheme://host:port`; list each host the credential may reach, no paths.
- **Narrow or widen origins.** `PUT` again without `secrets`: the new version keeps the credentials of the current one (`secrets_from_version` shows which). Changing the type needs new `secrets` (422 `connection_secrets_required` otherwise).
- **A leaked credential.** `PUT` a new version with new `secrets`, then check `GET /connections/{name}` shows the new version's `secrets_from_version` equal to its own number. Older versions stay stored, because a run may have pinned them.
- **Stop all use at once.** `POST /connections/{name}/disable`. Enable sets the status back to `unchecked`.
- **Check one.** `POST /connections/{name}/check` with `{"url": "https://api.vendor.com/v1/me"}`, a read-only endpoint on one of its origins. The answer and `GET /connections/{name}` show `ok`, or `failing` with `last_error`: `HTTP 401` usually means a revoked or wrong credential, `destination_blocked` a host that resolves to a private address (checks reach only public hosts; an internal vendor is checked by its first run), `credentials_unreadable` stored bytes that don't open (put new secrets).
- **Before disabling or rotating.** `GET /connections/{name}/usage` lists the published workflows that send it.
- **503 `secrets_unavailable`.** As for secrets: the workspace key can't be unwrapped. See the secrets store section.
- **Use one in a workflow.** Set an `http_request` header to `{"$connection": "NAME"}`: `Authorization` for `bearer` and `basic`, the connection's own header for `api_key` and `hmac`. An `hmac` connection signs the JSON body sent (the bare digest, in its encoding; a GET signs the empty string), so the receiver verifies over the raw bytes it got. Don't add a second spelling of that header: publish refuses it (REQ-465). The same step can set `query` (names to values or templates, appended encoded), `response` (field names to JSON Pointers such as `/data/id`, read back as `{{nodes.<id>.output.fields.<name>}}`, null when absent), and `timeout_ms` and `max_response_bytes`, which only tighten `HTTP_TIMEOUT_MS` and `UPSTREAM_MAX_RESPONSE_BYTES`. Upgrade every worker before the api: with `RELAY_CONNECTIONS` on, the api refuses to start while a live worker lacks the feature `http_request_params`, and names it. The root pointer `""` copies the whole body into `fields`, so the step's output holds it twice. The node's `url` needs a literal scheme and host. Turn connections on for every worker before the api (see the next section; the feature is `connection_refs`).
- **Branch on a status (REQ-572, D-1490).** Set `"success_statuses": "2xx,404"` on the `http_request` step, then a condition on `nodes.<id>.output.status`. The list replaces 2xx: a listed status answers the step, anything else still fails it (a 2xx too, if the list leaves 2xx out). A step still failing `upstream_http` on a status you expected means the list doesn't name it.
- **422 `connection_missing` on a trigger.** The workflow names a connection that doesn't exist or is disabled. Add or enable it, then trigger again.
- **Say whether a target dedupes (REQ-480, D-1264).** `PUT /connections/{name}` with `"idempotency": "honoured"` only after the vendor's docs say it acts once per `Idempotency-Key`; `not_honoured` when they say it doesn't; leave it out to keep what the current version says (a new connection starts `unknown`). The builder's step cards, step inspector and publish dialog read it from `GET /catalog/connections`, which any member who can read workflows may call and which shows names and declarations only. Only `honoured` shows "Sent once". A literal `https://api.stripe.com`, `api.resend.com`, `slack.com` or `hooks.slack.com` URL uses Relay's own preset instead.
- **Steps failing `connection_disabled`, `destination_blocked` or `connection_unusable`.** Disabled after the trigger; the request's host isn't in the pinned version's origins; or the header doesn't suit the type (or the run has no pin, or names two `hmac` connections). All are permanent: fix the connection or the definition, then re-run, which pins the current version. Find them with `SELECT run_id, node_id, error->>'message' FROM steps WHERE error->>'code' IN ('connection_disabled', 'destination_blocked', 'connection_unusable') ORDER BY started_at DESC LIMIT 20`.
- **OAuth2 client credentials (REQ-466, D-1343).** `PUT /connections/{name}` with `{"type":"oauth2_client_credentials","config":{"token_url":"https://auth.vendor.com/oauth/token","client_id":"...","scope":"orders.read"},"secrets":{"client_secret":"..."},"allowed_origins":["https://api.vendor.com"]}`. Add `"client_auth":"body"` for a provider that wants the id and secret in the form rather than a Basic header, and `audience` where it asks for one. Name it in an `Authorization` header like a bearer connection. Roll out in order: migration, every worker, then the api pods, then the first oauth2 connection. A run that pins one needs the engine feature `oauth2_connections`, so an older worker never claims it, and with `RELAY_CONNECTIONS` on the api won't start while one is live; an older api pod doesn't know the type. A `token_url` on `http://localhost` or another private address is refused by the worker's SSRF guard unless its `host:port` is in `RELAY_SSRF_ALLOWLIST`, and the api's check always refuses one. The secret goes only to `token_url`, the token only to the allowed origins. Workers share one cached token per version in `connection_tokens`, refreshed by one worker at a time under a 30-second lease. Rotating the secret is a new version, which gets its own token.
- **OAuth2 consent (REQ-466 part two, D-1345).** For a provider where a person signs in, `PUT /connections/{name}` with type `oauth2_authorization_code` and part one's config plus `authorize_url`. Register `{RELAY_PUBLIC_URL}/connections/oauth/callback` as the redirect URI at the provider; without `RELAY_PUBLIC_URL` consent answers 503 `consent_unavailable`. A signed-in admin presses Connect under Sign-in connections on `#/integrations` (or calls `POST /connections/{name}/consent` and opens the `authorize_url` it answers in the same browser); the callback lands back there and the page says how it went. Ask for the provider's offline or refresh scope (`offline_access` and the like), or the grant ends when its first access token does (`expired`). A new version with the same `client_id` and `token_url` keeps the consent; changing either needs a new one. `connection_consent_required` on a step means the grant is missing or revoked (`GET /connections/{name}` says why): consent again. `POST /connections/{name}/disconnect` forgets the tokens here only; revoke the app at the provider too if it should go there. Changing the connection's type drops its tokens the same way. A bad `RELAY_PUBLIC_URL` (not https, or with a query) stops the api at start while `RELAY_CONNECTIONS` is on. Roll out in order: migration 0067, every worker (they declare `oauth2_consent`), then the api pods, then the first consent connection; with `RELAY_CONNECTIONS` on the api won't start while a live worker lacks the feature. A refresh in flight: `SELECT name, lease_owner, lease_expires_at, refresh_at, expires_at FROM connection_grants WHERE lease_owner IS NOT NULL;`; a stuck lease clears itself after 30 seconds.
- **A step target answering 401 to an OAuth2 token (REQ-466 part three).** The worker makes that token due, gets a new one and sends once more, logging `step target refused its OAuth2 token; refreshing it and sending once more`. A step still failing `upstream_http` with status 401 after that means the new token is refused too: check the connection's scope and the app's permissions at the provider, not Relay's cache.
- **Steps failing `connection_token_failed`.** The token endpoint refused (`token endpoint answered 401 (invalid_client)`: check the client id and secret, then `PUT` a new version) or answered without a usable bearer token; those are permanent. A 5xx, 429, timeout or a worker still waiting on another's refresh retries on its own. A check shows the same as `last_error` `token: HTTP <status>`. To see who holds a refresh now: `SELECT name, version, lease_owner, lease_expires_at, expires_at FROM connection_tokens WHERE lease_owner IS NOT NULL;`. A stuck lease clears itself after 30 seconds.
- **MCP servers (REQ-470, D-1462).** With `RELAY_MCP_CLIENT=true` on the api (production only, needs `RELAY_CONNECTIONS`), `PUT /connections/{name}` with `{"type":"mcp","config":{"url":"https://mcp.vendor.com/mcp","tools":"search_issues,create_issue","read_only_tools":"search_issues"},"secrets":{"token":"Bearer ..."},"allowed_origins":["https://mcp.vendor.com"]}`. The url is the server's Streamable HTTP endpoint; stdio servers aren't supported. `tools` is the allowlist workflows may call; list a tool in `read_only_tools` only after reading what it does, because every other tool will need an approval for each call and the server's own read-only hint is ignored. `token` is the full `Authorization` value; for a server that takes none, send `"secrets": {}` on the first put. The url takes no query string: put a key in `token`, never in the url. The allowed origins must include the url's own origin (400 otherwise). Check one with `POST /connections/{name}/check` and `{"url": "<its url>"}`: it lists the server's tools with the token and fails with `tools not listed: ...` when an allowlisted tool is gone (renamed or removed on the server: update `tools`), or `HTTP 401` for a bad token. An HTTP step can't send its token. Roll out in order: migration 0079, then every api pod, then the first mcp connection; an older api pod doesn't know the type.
- **MCP tools in agents (REQ-470 part two, D-1464).** Turn `RELAY_MCP_CLIENT=true` on every worker before the api (workers declare `mcp_tools`, and the api refuses to start while a live worker lacks it). An agent tool `{"mcp": {"connection": "tracker", "tool": "search_issues"}}` calls through the pinned version. A run parked in `waiting_approval` on an agent tool is a call to a tool not in that version's `read_only_tools`: approve or reject it, or add the tool to `read_only_tools` in a new version for runs triggered later (a run keeps its pin). Steps failing `connection_unusable` name the cause: the tool is off the pinned allowlist, or the connection is another type. `destination_blocked` means the version's allowed origins don't hold its url. `upstream_invalid_response` with `no longer lists the tool` means the server dropped or renamed it: run `POST /connections/{name}/check` and update `tools`.

## Slack approvals

With `RELAY_SLACK_APPROVALS=true` (production profile only) people link their Slack account so that their Approve and Reject presses in Slack decide as them (REQ-461, D-1330, D-1332). It needs a way to sign in (`RELAY_LOCAL_LOGIN` or `RELAY_OIDC_LOGIN`), `RELAY_WEBHOOKS`, the Slack app's signing secret in `RELAY_SLACK_SIGNING_SECRET` (or `RELAY_SLACK_SIGNING_SECRET_FILE`) and the public origin in `RELAY_PUBLIC_URL` (the api and, under `/console/`, the console); the api refuses to start without them.

- **Link a Slack account.** Each person links once, by spending a one-time code while signed in: `POST /slack/links/preview` shows whose Slack account the code is for without using it, and `POST /slack/links` links it. Only link a code that names your own Slack account; a link someone else sent you would let their Slack account approve as you. A code works once and for 10 minutes, and a new one replaces the unspent one. `GET /slack/links` lists your links and `DELETE /slack/links/{teamId}/{slackUserId}` removes one. Link changes are in the audit trail under `auth` (`slack_linked`, `slack_unlinked`, including a link that moved to someone else).
- **Who decided.** A Slack decision is recorded as the linked person, with their role on the workflow and `decided_via: slack`. Deleting a user deletes their links; removing a membership leaves the link but not the right to decide.
- **Slack app setup.** In the Slack app, turn on Interactivity and set the Request URL to `https://<api host>/integrations/slack/interactions`; copy the app's Signing Secret into `RELAY_SLACK_SIGNING_SECRET`. The api must reach `https://hooks.slack.com` to answer presses.
- **A press.** An unlinked person gets a private note with a link code (`<RELAY_PUBLIC_URL>/console/#/link/slack/<code>`). A linked approver's press decides and replaces the message with who decided; Reject needs a reason typed in the box. A viewer, an ex-member or someone who still has to enrol TOTP gets a private refusal.
- **Presses do nothing.** A 401 or 403 in the api log for `/integrations/slack/interactions` means the signing secret is wrong or the api's clock is more than 5 minutes off. `slack press with an unusable payload` means the button wasn't Relay's or `response_url` wasn't on `hooks.slack.com`. `slack reply failed` means the decision was made but the reply didn't reach Slack; the next press shows the final state.
- **The approval message (D-1354).** Add a Slack notification channel (REQ-440, `kind: slack`) with an incoming webhook URL from the same Slack app whose signing secret Relay holds, subscribed to `run.waiting_approval`. With the flag on, workers post each pending approval there with a reason box and Approve and Reject buttons; the flag is read by workers too, so set it on both. A webhook from another Slack app shows the buttons, but its presses are refused as unsigned.
- **The link page.** The private note's link opens `#/link/slack/<code>` in the console. The person signs in if they aren't, checks the Slack user and workspace it shows, and confirms; the console sends that account with the code, so a code for any other account is refused and stays unspent.

## Email approval links

`RELAY_EMAIL_APPROVALS=true` (production, off by default) turns on `POST /approvals/email-links/preview` and `/confirm`. With the flag on, workers add the links to an email channel's pending-approval message; they also need an https `RELAY_PUBLIC_URL` with no query or fragment so the links point at the console. Set `RELAY_APPROVAL_LINK_SECRET` to 32 or more random characters (`openssl rand -base64 48`, or `RELAY_APPROVAL_LINK_SECRET_FILE`) and give every api and worker the same one. Links are valid for 72 hours from when the gate opened; a first send for an older gate carries none (a retry keeps the links it first sent), and a failed gate read retries the delivery on its usual backoff. A link decides nothing until the signed-in person it was emailed to confirms it, and only if they may decide that workflow's approvals; a forwarded email is refused. Rotating the secret voids every link already sent: people then decide in the console. To find decisions made from a link:

```sh
docker compose exec -T postgres psql -U relay -c \
  "SELECT target_id, actor_id, occurred_at FROM audit_events WHERE summary->>'link' = 'email' ORDER BY id DESC LIMIT 20"
```

## Teams approvals

With `RELAY_TEAMS_APPROVALS=true` (production profile only) a Teams bot will post pending approvals and take Approve and Reject from linked people (REQ-462, D-1355). Part one records where the bot is installed, part two posts the cards, and part three links Teams users (D-1357) and takes their presses (D-1358).

- **Register the bot.** In Azure, create an Azure Bot (single tenant) and note its Microsoft App ID and a client secret; set `RELAY_TEAMS_APP_ID`, `RELAY_TEAMS_APP_PASSWORD` (or `RELAY_TEAMS_APP_PASSWORD_FILE`) and your Entra tenant in `RELAY_TEAMS_TENANT_ID`. Turn on the Microsoft Teams channel and set the messaging endpoint to `https://<api host>/integrations/teams/messages`. It also needs a way to sign in, `RELAY_WEBHOOKS` and `RELAY_PUBLIC_URL`; the api refuses to start without them.
- **Install it.** Add the bot's Teams app to a team, a group chat or a personal chat. Each install is an audit row (`teams_bot_installed`) and a row in `teams_conversations`: `SELECT conversation_type, name, removed_at FROM teams_conversations;`. Removing the bot marks the row removed. When Teams reports a live install at another service URL, the row takes the new one and the change is an audit row (`teams_bot_service_url_changed`, with the URL before and after); `teams_bot` endpoints made earlier keep the URL they were made with.
- **Send it cards (part two).** Set the same flag and the same three `RELAY_TEAMS_*` settings on every worker before the api (a worker without them fails a `teams_bot` delivery as `teams_unavailable`), and have every api instance on this build before anyone creates or edits a `teams_bot` endpoint (an older api doesn't check the install). In the console, add an outbound webhook with "Send as: Teams (Relay bot)" and pick the conversation (or create one over the api with `kind: teams_bot` and the `bot_url` from `GET /teams/conversations`); the api refuses one for a conversation the bot isn't installed in. A pending approval arrives as a card with a reason box and Approve and Reject; every other event is a one-line card. Workers must reach `https://login.microsoftonline.com` for the bot's token and Microsoft's Bot Connector hosts. A delivery failing `teams_token:` means the token request was refused (check the app id, secret and tenant); 401 or 403 from the Connector means the bot isn't allowed in that conversation any more, and after 5 days of failures the endpoint is disabled as failing.
- **Linked accounts.** A person links their Teams account once per workspace from the link Teams sends them: `SELECT user_id, tenant_id, aad_object_id, linked_at FROM teams_user_links;`. A link that should go: `DELETE /teams/links/{tenantId}/{aadObjectId}` as that person, or delete the row. 422 `teams_link_invalid` means the code was unknown, used, more than 10 minutes old, or for another Teams account than the one confirmed; a press in Teams gives a fresh one.
- **A press.** An unlinked person's card comes back with a "Link your account" button to `<RELAY_PUBLIC_URL>/console/#/link/teams/<code>`. The page shows the Teams name, object id and tenant the code is for; the person signs in if they aren't, checks it is their account, and confirms. A linked approver's press decides and their card shows who decided; Reject needs a reason in the box. A viewer, an ex-member or someone who still has to enrol TOTP gets a note on their card instead. Everyone else's card catches up when they view it (or choose "Refresh card" in conversations of more than 60 people). A press that shows "Something went wrong" in Teams with `teams activity refused` in the api log was missing the person's Entra object id or carried another card's data. The settings still go on the workers first, but roll this build's code out to every api instance before the workers: a new worker's card sends presses an older api ignores, and Teams shows "Something went wrong" until the api is updated. Cards posted before this build still have `Action.Submit` buttons, which do nothing now: redeliver the delivery or decide in the console.
- **The api must reach** `https://login.botframework.com` for Microsoft's signing keys. While it can't (and has none cached) every activity gets 503 `teams_unavailable` and the log says `bot framework keys reload failed`; the Bot Connector retries. A key set already loaded keeps working through an outage for up to 3 days from its load, retried every 5 minutes; after that it is 503 too.
- **Activities refused.** 403 `webhook_signature_invalid` means the token isn't for this bot (wrong app id), expired, unsigned by an msteams key, or its `serviceUrl` differs from the activity's. 403 `forbidden` with `teams activity refused` in the log means another tenant, a channel other than Teams, or a service host outside Microsoft's Bot Connector hosts.

## OpenAPI integrations

With `RELAY_OPENAPI_IMPORT=true` (production profile only) admins import a vendor's OpenAPI 3.0 or 3.1 spec as an integration (REQ-493, D-1293).

- **Import one.** `PUT /integrations/{name}` with `{"spec": "<the JSON or YAML text>"}`, for example `jq -Rs '{spec: .}' openapi.yaml | curl -X PUT -H 'content-type: application/json' --data-binary @- .../integrations/Vendor`. 201 stores a new version; 200 means the text matched the current version and nothing changed.
- **422 `spec_refused`.** The detail's code says why: `too_large` (JSON over 16 MB, YAML over 5 MB, or YAML that expands past 16 MB; convert a large YAML spec to JSON), `remote_ref` (a `$ref` to another file or URL; bundle the spec first, for example with `redocly bundle`), `unsupported_version` (Swagger 2.0; convert it to 3.x), `too_many_operations` (over 2,000), `import_timeout` (over 15 s) or `import_crashed` (the import thread ran out of memory; check the api log for `openapi import worker failed` if it wasn't memory).
- **Import from a URL.** `PUT /integrations/{name}` with `{"url": "https://vendor.example.com/openapi.yaml"}`. The api fetches it once through the SSRF guard: public https addresses only, no redirects (a `fetch_redirected` refusal means use the final URL), 16 MB, 15 s. The version shows `source_url` without the query, so a signed link's token isn't kept; send the same URL again to refresh, and nothing is stored if the text hasn't changed. `destination_blocked` means the host resolves to a private or loopback address: download the spec and send it inline instead.
- **Give an integration its mark (REQ-511, D-1791).** Integrations > Imported APIs > Change mark, or `jq -n --rawfile l logo.svg --rawfile d logo-dark.svg '{light: $l, dark: $d}' | curl -X PUT -H 'content-type: application/json' --data @- .../integrations/{name}/mark` with a settings:manage key. A 422 `invalid_mark` names the field and the first thing refused: outline any `<text>`, inline `<use>` copies, drop embedded images and `<style>` sheets, then upload again. If a mark uploads but shows black, it was coloured by CSS classes, which are dropped: export with presentation attributes (`fill`/`stroke`) instead. Each file is at most 32 KiB. `DELETE /integrations/{name}/mark` puts the monogram back.
- **429 `rate_limited`.** An import (one at a time, D-1297) or two spec fetches are already running on that api process. Retry after the `Retry-After` seconds.
- **What imported.** `GET /integrations/{name}` lists the operations, the operations it skipped with a reason, and warnings for spec rules it dropped (regex patterns and the like never run). Steps check values with the linear subset in each operation's `params_check` and `output_check` (D-1292).
- **Running operations (REQ-494, D-1514).** A `call_operation` step runs on workers with `RELAY_EXT_CATALOG=true` and `RELAY_OPENAPI_IMPORT=true`; a worker without the second never claims one. Roll out in this order: run migration 0080 (the worker's read grant), set both flags on every worker, then start the api with `RELAY_OPENAPI_IMPORT=true`, which refuses to start while a live worker lacks `call_operation_step`. Step failures: `operation_unavailable` (the pinned version or operation isn't in the workspace, or the step's `method` isn't the operation's: re-pick it in the builder), `invalid_params` (the values fail the operation's check; nothing was sent), `output_mismatch` (the vendor answered 2xx with a body the spec doesn't describe; the call happened, so check the vendor side before re-running) and `invalid_url` (the spec lists no absolute server). Credentials go in the step's `auth` as connection references (D-1516, needs `RELAY_CONNECTIONS` on the api and workers): a connection must list the operation server's origin in its allowed origins, or the step fails `destination_blocked` before anything opens. Publish answers `invalid_operation` when a pinned operation isn't imported in the workspace, its method differs, or literal values fail its params check (D-1517): re-pick the operation in the builder or fix the values.

## Workflows kept in Git

With `RELAY_GIT_WORKFLOWS=true` (production profile only) a workflow can be linked to the file that defines it in a Git repository (REQ-504, D-1499).

- **Set it up.** Commit `relay/relay.config.json` at the repository root, for example `{"repository": "https://github.com/acme/flows"}` (add `"workflows": "<folder>"` if the files don't live in `relay/workflows`). `relay pull --all` writes every workflow there to start from. Then `relay deploy relay/workflows/<id>.json` from a checkout: the file must be committed as it is, the deploy sends its commit, and it ends with `linked <id> to <path> at <commit> on <branch>`. In CI, where the checkout is detached, pass `--ref main`.
- **`not linked: ... doesn't keep Git links`.** The deploy worked, but the api runs without `RELAY_GIT_WORKFLOWS`. Turn it on and deploy again (an unchanged file only moves the link).
- **Deploy refused before it starts.** "has changes Git hasn't committed", "isn't tracked by Git" or "is a symlink": commit the file itself, or deploy with `--no-git`, which sends no commit, so a linked workflow then answers 409.
- **See the link.** `GET /workflows/{id}/git-source` answers `{"git": null}` or the repository, path, branch, commit and a `file_url` for GitHub and GitLab.
- **409 `workflow_managed_in_git`.** Someone edited, published, rolled back or committed a builder draft of a linked workflow without `Relay-Git-Commit`. Change the file in the repository and deploy it from a checkout of that commit. To edit it in the console after all, detach it first.
- **Detach.** `DELETE /workflows/{id}/git-source` (needs `workflows:publish`). The next deploy that sets the link again takes it back; the console's edits in between are overwritten by that deploy.
- **Who changed what.** The `updated`, `published` and `rolled_back` audit rows of a Git deploy carry `git_commit`, and `git_pull_request` when the deploy named one (`relay deploy --pull-request <url>`, REQ-506); `git_linked` and `git_unlinked` rows show when the link moved. `GET /workflows/{id}/versions` shows each version's `git` block: the commit and pull request that published it, or null.
- The header is a drift guard, not a secret: any caller with `workflows:publish` can send it. Use scoped keys (REQ-446) to keep the console's users from publishing if that matters.

### Pull request previews

The `relay-preview` Action (REQ-505, D-1597) comments on each pull request that changes `relay/`: what each changed workflow does now, in words and as a diff, whether publish would accept it, and the simulated path of each test case in `relay/tests/<workflowId>/` (a `relay test --fixtures` file). It needs no Relay server and no secret.

- **Set it up.** Copy [examples/github-actions/relay-preview.yml](../examples/github-actions/relay-preview.yml) and [relay-preview-comment.yml](../examples/github-actions/relay-preview-comment.yml) into `.github/workflows/`, and replace `<sha>` with the full commit of the Relay release you use. Never point `uses:` at a tag or a branch: a moved tag would run someone else's code with your token.
- **Why two workflows.** The preview runs on `pull_request`, forks included, with a read-only token, and keeps its result as an artifact. The comment workflow runs on `workflow_run` in your repository with `pull-requests: write`, never checks out the pull request, reads the artifact as data, refuses anything that isn't a preview report, and renders the comment from the pinned Action's own code. Don't merge them into one `pull_request_target` job that checks out the fork: that runs the fork's code with a write token.
- **Forks.** A fork's preview runs the fork's own copy of the preview workflow, so a fork can make its verdict say anything. Trust it as you would the fork's own CI: read the diff, and don't make the preview a required check that lets a fork through on its own say-so. The comment itself is always a rendered preview report, never the fork's Markdown.
- **The preview check fails.** A definition is invalid or a test case didn't end `succeeded` (or `stopped` where it asked to). The job summary shows the same preview as the comment.
- **No comment.** The comment job says why: `has moved past` (a newer push replaced it; that push's run comments instead), `no single open pull request` (the pull request closed, or two share a head), or `GitHub answered 403` (the comment workflow lacks `pull-requests: write`).
- **One comment per pull request.** Each run edits the comment it posted before, found by its `<!-- relay-preview -->` marker and its author (`github-actions[bot]`, or `--author` for another token); a comment by anyone else with the marker is left alone. It looks through the first 30 pages (3,000 comments); past that it posts a new comment.
- **Fork deleted.** When the fork that opened the pull request is gone, the comment job skips with a notice.

### Deploy on merge

The same Action in `mode: deploy` (REQ-506, D-1598, D-1599) deploys the workflows a merge changed. Each new version records the merge commit and the pull request that merged it.

- **Set it up.** Copy [examples/github-actions/relay-deploy.yml](../examples/github-actions/relay-deploy.yml) into `.github/workflows/` and pin `<sha>` as above. Add a repository variable `RELAY_API_URL` (the api's https address, with `RELAY_GIT_WORKFLOWS` on) and a secret `RELAY_API_KEY`: a key with only `workflows:read`, `workflows:write` and `workflows:publish`, nothing else. The repository needs `relay/relay.config.json`.
- **What runs.** `relay deploy-changed --ref <branch> --find-pull-request`. Each top-level file in the workflows folder is compared with the commit Relay last deployed it from (its Git link), and deployed only if it changed since then. So a run the concurrency group replaced loses nothing, and re-running an older push skips with "Relay already has it". It needs full history (`fetch-depth: 0`, as the example sets) and refuses a shallow clone. Pass `base: ${{ github.event.before }}` to deploy only the push's diff instead.
- **Rollbacks.** A rollback in the console or api stays in place until someone changes that file, and then the file wins. To keep a rollback, revert the file in Git too.
- **Paths.** The example triggers on `relay/**`. If `relay/relay.config.json` puts the workflows folder elsewhere, add that folder to `paths`.
- **The pull request link.** The job asks GitHub which merged pull request has the pushed commit as its merge commit (`pull-requests: read`). A direct push, a failed lookup or a link that isn't a plain https URL deploys without it and says so in the log.
- **A deleted file.** It is listed, never archived. Archive the workflow by hand once nothing depends on it.
- **A failed deploy.** Every file is still tried; the job fails at the end and names each file that failed.
- **See it.** `GET /workflows/{id}/versions` shows `git: {commit, pull_request}` on each version a deploy published, and the `published` audit row carries both.

### Demo run history

A fresh demo database shows a day of runs at most, so the overview, runs list and charts look empty. `pnpm demo:history` (REQ-652) gives it a month:

1. Start the stack and run each workflow a few times so that some runs succeed and some fail.
2. Run `DATABASE_URL=<owner url> pnpm demo:history` (defaults: `--count 500 --days 30 --seed 2026`).
3. The script copies the finished top-level runs and their steps back in time, with new ids and shifted clocks, so every copy opens to a real trace. Weekdays and office hours carry most of them; about 92% succeed, 5% fail and 3% are cancelled, limited to the statuses it found.

It refuses a database that already has runs older than two days, so it never touches graded data or runs twice. Copies carry no trace ids, run events or approvals.

### Demo repository

`scripts/demo-repo.mjs` builds a small repository that shows both halves above on one real pull request (G12, D-1844). Its contents are in [examples/demo-repo](../examples/demo-repo): one workflow, `wf_demo_expense` (manual trigger, finance approval above $100), with two test cases.

1. **Build it.** `node scripts/demo-repo.mjs init --out ../relay-demo-flows --sha <full commit on main> --repository https://github.com/<owner>/<name>` writes `relay/`, the README and the three example workflows with `<sha>` pinned, as one commit on `main`. Git commits as the configured user. The commit must be on `origin/main` (the script checks): the demo repository's jobs fetch the Action from github.com, which has only pushed commits, and only while this repository stays public.
2. **Point it at Relay.** Create the GitHub repository, set `RELAY_API_URL` and `RELAY_API_KEY` as in Deploy on merge, and push `main`. The deploy job creates `wf_demo_expense` on that Relay and links it to the file.
3. **The pull request.** `node scripts/demo-repo.mjs change --dir ../relay-demo-flows` adds branch `raise-expense-limit`: the limit moves to $250 and a $200 test case is added. Push it and open a pull request. The preview comment should show `"100" -> "250"`, the narration diff, and `large`, `medium` and `small` passing.
4. **Merge it.** The deploy job publishes a new version; `GET /workflows/wf_demo_expense/versions` shows its `git` block with the merge commit and the pull request.

The preview half needs no Relay at all, so steps 1 and 3 can run before any instance is reachable; the deploy job then fails on the missing variable until step 2 is done. Use a key from a workspace kept for the demo, not a real one.

## Draft review before publish

With `RELAY_DRAFT_REVIEW=true` (production profile only) members can ask for a review of a workflow's stored draft (REQ-591, D-1703). Run migration 0099 first.

- **Ask and decide.** `POST /workflows/{id}/reviews` (needs `workflows:write`) reviews the draft as stored now. Another signed-in member with `workflows:publish` answers with `POST /workflows/{id}/reviews/{reviewId}/approve` or `/request-changes` (an optional `{"note": "..."}`). The requester can `/withdraw`. Keys and the demo token can neither ask nor decide: a key's id isn't its owner's, so it could approve its owner's own draft.
- **Require it.** Set `publish_requires_review` to 1 under **Settings → Admin → Security** (or `RELAY_PUBLISH_REQUIRES_REVIEW=1`). Publish then answers 409 `review_required` unless an approved review covers the exact draft being published. Git deploys are held too, because `Relay-Git-Commit` isn't verified. Rollback is not held, so an incident fix never waits on a reviewer. The setting can't be turned on while `RELAY_DRAFT_REVIEW` is off (400), since nobody could ask for a review.
- **409 `review_required` after an approval.** The draft changed after it was approved; `GET /workflows/{id}/reviews` shows the approval with `current: false`. Ask again.
- **409 `review_stale` on approve.** The draft changed after the request, so the reviewer would approve something they never saw. The author asks again; that withdraws the old request.
- **403 "you edited this draft" on approve.** The member created or edited the draft since it was last published or rolled back, signed in, through a key they created, or as the last writer of a builder draft that a commit brought in (D-1704). Someone who didn't touch it approves. Edits made with the demo token have no person behind them and don't count.
- **Comments.** `POST /workflows/{id}/reviews/{reviewId}/comments` with `{"body": "...", "node_id": "..."}` (node optional, needs `workflows:write` and a signed-in member) and `GET` the same path. A review holds 500 comments. Run migration 0092 first.
- **Migration 0104 on a large audit trail.** It indexes workflow edits in `audit_events`, which is partitioned, so `CONCURRENTLY` can't build it on the parent. Prebuild it as in [Indexes on a large table](#indexes-on-a-large-table), one partition at a time; until the parent index exists, approves read the audit trail without it.
- **Who did what.** `review_requested`, `review_approved`, `review_changes_requested`, `review_withdrawn` and `review_commented` audit rows sit on the workflow. Comment text stays in the comment row, not the audit trail.

## Promoting between environments

Each deployment serves one workspace, so dev, staging and prod are separate deployments (REQ-590, D-1700). Set `RELAY_ENVIRONMENT` to `dev`, `staging` or `prod` on each api and turn on `RELAY_PROMOTIONS` (production profile only).

- **Export.** `POST /workflows/{id}/versions/{version}/export` on the source deployment answers a `relay.promotion/1` bundle. Keep it as a file. It holds no webhook secret and no credential headers or url credentials, only the secret and connection names the target needs under `needs`. Other literals in the definition, such as a password in a request body, travel as the version history shows them, so keep those in secrets too.
- **422 `promotion_refused`.** A credential header such as `Authorization` (an agent tool's too) holds a value, a url carries a key such as `api_key=` or a password, or a `query` map does. `details` names each place. Store it as a secret, reference it as `{"$secret": "NAME"}` in a header, publish, and export the new version.
- **409 `environment_not_set`.** The api has no `RELAY_ENVIRONMENT`.
- **Preview on the target.** `POST /workflows/{id}/promotions/preview` with `{"bundle": <file>}` on the target deployment shows the diff from what serves there, each secret and connection name with `present`, and `ready`. It writes nothing. Add every missing name (`PUT /secrets/{name}`, or the connection) before publishing.
- **Publish on the target.** `POST /workflows/{id}/promotions/publish` with `{"bundle": <file>, "expected_version": <serving_version from the preview>}`. A new webhook workflow also needs `"webhook_secret"`; an update keeps the target's own secret. The caller must be able to decide approvals on the workflow, or it's 403.
- **409 `workflow_changed`.** Something was published here after the preview. Preview again and send the new `serving_version`.
- **422 `promotion_refused` on the target.** The definition doesn't match its hash (the file was edited), the bundle comes from the same or a later environment (promote dev to staging to prod), or a name is missing here. `details` says which.
- **Rolling back a promotion.** It is an ordinary version: `POST /workflows/{id}/versions/{previous}/rollback`.
- **Who exported or published what.** A `promotion_exported` row on the source and a `promotion_published` row on the target name the versions, environments and hash.
- Workflows kept in Git promote through their branch instead: deploy the same file to each environment.

## Verifying a release image

A `v*` tag runs `.github/workflows/release.yml` (REQ-271, D-1705). It pushes `ghcr.io/geopjinfo/relay-api`, `relay-worker` and `relay-prism-lite`, tagged with the version and `sha-<commit>`. Deploy by digest, and check the digest before you do:

- **Digest.** `docker buildx imagetools inspect ghcr.io/geopjinfo/relay-api:v2.0.0` prints it. Pin `image@sha256:...` in compose or Helm, never the tag alone.
- **First release.** GHCR creates each package private. After the first tag, set `relay-api`, `relay-worker` and `relay-prism-lite` to public under the package settings, or `docker login ghcr.io` with a token that can read packages before pulling or verifying.
- **Signature.** With cosign 3 or later (older clients don't read the bundle format the workflow signs with): `cosign verify ghcr.io/geopjinfo/relay-api@sha256:<digest> --certificate-identity-regexp '^https://github\.com/geopjinfo/relay-capstone/\.github/workflows/release\.yml@refs/tags/v' --certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-github-workflow-trigger push`. Anything other than a verified signature from that workflow on a tag means the image didn't come from a release. Don't deploy it.
- **Commit on main.** The verified certificate names the commit it was built from (`githubWorkflowSha` in `cosign verify --output json`). `git merge-base --is-ancestor <sha> origin/main` must succeed. The workflow refuses a tag off main before pushing, but anyone who can push a tag could also change the workflow on that commit, so check it here too.
- **Attestation.** `gh attestation verify oci://ghcr.io/geopjinfo/relay-api@sha256:<digest> --repo geopjinfo/relay-capstone` shows the commit and workflow run that built it.
- **SBOM.** `docker buildx imagetools inspect ghcr.io/geopjinfo/relay-api@sha256:<digest> --format '{{ json .SBOM }}'` prints the SPDX document of what is in the image.
- **Before tagging.** Run the workflow by hand (Actions, release, Run workflow). A manual run builds all three images and pushes nothing. Tags are George's call (PLAYBOOK section 11). The tag must look like `v2.1.0` or `v2.1.0-rc.1` and point at a commit on main, or the job stops before pushing.
- **A failed push or signature.** The version tag is pushed before signing, so a job that failed at signing or attesting leaves an image under that tag that is unsigned or unattested, and one of the three images can fail while the others ship. Verification before deploying is the gate, never the tag. Re-run the failed job: the build isn't reproducible, so it pushes a new digest, moves the tags to it and signs that one; the earlier digest stays in the registry, unsigned or orphaned.

## Image scan findings

`ci:local` and the nightly job run `bash scripts/scan-images.sh` after the graded gate builds the images (REQ-271, D-1706). It fails on a HIGH or CRITICAL vulnerability that has a fixed version.

- **A Relay dependency** (a path under `relay/apps/...`). Bump it in a PR like any dependency, then rebuild and scan again.
- **A Debian package** (no path, `deb13u...` in the fixed version). Check whether a newer base digest has the fix: `docker pull node:<.node-version>-slim` and scan it with `bash scripts/scan-images.sh node:<.node-version>-slim`. That scan always fails on the npm the base image still carries, so read only its `(debian ...)` table. If it does, move `NODE_IMAGE` in every app Dockerfile to that digest (D-172, D-1707). If not, add the CVE to `ops/security/trivy-ignore.txt` under a comment with the reason it doesn't reach Relay and a date to look again.
- **Something under `usr/local/lib/node_modules`** other than corepack. The runtime images delete npm, so a finding there means a Dockerfile lost that line.
- **`isn't built` (exit 2).** Build first: `docker compose build api worker`, or run it after `pnpm gate:graded`.
- **`trivy failed ... the scan didn't complete`.** Not a finding: trivy itself stopped. The usual cause is the database download below.
- **Database download fails.** The scan pulls `mirror.gcr.io/aquasec/trivy-db`. Behind a proxy, set `RELAY_BUILD_CA_FILE` as for the image builds; the script passes the proxy variables and uses the host network.
- **CodeQL alerts.** `.github/workflows/codeql.yml` runs weekly. Triage alerts under Security, Code scanning: fix it in a PR, or dismiss it with a reason. Keep CodeQL's "default setup" off in the repository settings, or GitHub rejects this workflow's uploads.

## Rolling out a feature the worker must support

Some v2 features change what a run needs from the worker that runs it: secret references (`secret_refs`, turned on by `RELAY_SECRETS`), connection references (`connection_refs`, turned on by `RELAY_CONNECTIONS`), extension steps (`code_step`, `match_input_step`, `wait_event_step`, `send_email_step` and `call_workflow_step`, turned on by `RELAY_EXT_CATALOG`: a worker declares each one its extension catalog lists, and a run whose definition holds that node needs it; a worker that lists `send_email` also declares `send_email_rich`, which a run needs when a `send_email` has `html` or `attachments`), and the input guard (`ai_input_guard`, turned on by `RELAY_AI_INPUT_GUARD`: every worker of this version declares it, and a run whose definition has `guards.ai_input` needs it; `require_approval` also needs `ai_input_guard_approval`), and routed AI steps (`ai_routes`, turned on by `RELAY_PROVIDER_CONNECTIONS`: declared only by workers with `AI_PROVIDER=prism` and secrets on, and needed by a run whose definition has `ai_routes`), and the AI cache opt-in (`ai_cache`, turned on by `RELAY_AI_CACHE`: declared only by workers with `RELAY_AI_GATEWAY` on, and needed by a run whose definition sets `ai_cache`). Runs record what they need, and a worker only claims runs it can run (REQ-223b, D-313). Workers from before this guard claim anything, so a feature turns on in two steps.

1. **Ship the claim everywhere, feature off.** Deploy the new worker image to every worker with the feature's flag still off on the api. Drain the old workers (`SIGTERM`, then wait for their leases to end). Nothing needs the feature yet, so the new claim changes nothing.
2. **Turn the feature on for the workers, then the api.** Give every worker the feature's settings (for `secret_refs`: `RELAY_SECRETS=true` and the same KEK as the api; for `connection_refs`: `RELAY_CONNECTIONS=true` as well; for the extension step features: `RELAY_EXT_CATALOG=true` on an upgraded worker image, which lists all three node types) and restart them; each announces the features it declares in `worker_presence`. Then start the api with the flag on. The api checks first and refuses to start, exit 1, while any live worker lacks the feature. The log line names the flag and each worker that lacks it, with `no feature-aware claim` for an old worker still holding a lease.

- **Who is live.** `SELECT owner, worker_version, features, seen_at FROM worker_presence ORDER BY seen_at DESC;` A row older than 60 s no longer counts. A worker that was killed keeps its row until then, so wait a minute after a forced stop.
- **A run stuck in `queued` with `required_features`.** No live worker declares what it needs (`SELECT required_features FROM runs WHERE id = '<run>'`). Turn the feature on for at least one worker; the run is claimed on its next poll.
- **Every api start checks, not only the first.** A worker started later without the feature never claims those runs, so they wait; but the next api restart or scale-out refuses until that worker has the feature or is stopped. Keep canaries and one-off workers on the same feature settings.
- **The api exits with `feature check needs migration 0019_engine_features`.** Migrations haven't run on this database yet: run them (the worker's migrate step), then start the api.
- **Extension runs queued before their step feature existed.** They carry no need, so any worker can claim them. Let them finish, or keep every worker on `RELAY_EXT_CATALOG=true`, before starting a worker without it.
- **Rolling back.** Turn the api flag off first, then the workers. Runs already queued with the feature still need a worker that declares it, so keep one until they finish.

## Sub-workflows

With `RELAY_EXT_CATALOG` and `RELAY_SUBWORKFLOWS` on (production), a `call_workflow` step starts another published workflow as a child run and waits for it (REQ-285, D-1650, D-1652). The api's child-run router polls once a second: it starts children, delivers their ends and cancels children nobody waits for. Every api replica runs it; all its writes are conditional, so replicas don't double up.

- **Turning it on.** Roll out `call_workflow_step` as above: workers first with `RELAY_EXT_CATALOG=true`, then `RELAY_SUBWORKFLOWS=true` on the api. With the flag off, publish, `GET /catalog` and the simulator refuse the node, and no router runs.
- **Find a run's children, or its parent.** `GET /runs/<id>` lists `child_runs` and `parent_run`; the console run page links both. In SQL: `SELECT id, workflow_id, status, parent_step_seq FROM runs WHERE parent_run_id = '<run>' ORDER BY parent_step_seq;`.
- **A parent waits but no child started.** `SELECT status, deadline_at, request FROM waitpoints WHERE run_id = '<run>' AND kind = 'child_run';` A pending row with no child means the router hasn't passed yet, the queue was full (`queue_full` is retried each pass) or the api has the flag off. Refusals (missing or unpublished target, refused input, depth past 3) never wait: the step fails `child_run_refused`, or continues with `status: refused`.
- **A child outlives its parent.** The next pass cancels it, with the audit source naming the child-run router. Check that an api with the flag on is running.
- **Draining.** Stopping the api stops its router after the current pass; a restart picks up where the rows left off. Nothing is held in memory.

## Re-running a run

`POST /runs/{id}/rerun` with `{"confirm": true}` (production profile) starts a finished run again as a new run (REQ-230, D-326).

- **Which version.** By default the version the original ran (`workflow_version` in the answer). Send `"version": "current"` to run what serves now, for example after a fix was published.
- **Changed input.** Send `"input": {...}` to replace it; otherwise the original input is reused.
- **409 `run_not_finished`.** The run is still queued, running or waiting on an approval. Cancel it first, or wait.
- **409 `workflow_not_published`.** The workflow is a draft now. Publish it, then re-run.
- **400 naming `"version": "current"`.** The run is from before workflow versions (REQ-220), so only the current version can run; send `"version": "current"`.
- **422 `secret_missing`.** A secret the workflow references has no active version now; secrets are pinned at their current versions, as for a trigger. `PUT` it, then re-run.
- **Preview side effects before confirming.** In the signed-in console, open Re-run or call `GET /runs/{id}/rerun/preview` with an API key that can trigger the run’s workflow. The read-only preview shows which sends already happened, may have happened, or could happen if reached. Gates ask again if reached. The possible repeat count covers recorded sends from the source run. Edited input and a different workflow version can change the execution path. Idempotency keys use `{run_id}:{step_seq}`, so re-run sends are not deduplicated against the original. To check a drill that re-runs on purpose, run `python3 pack/scripts/duplication_check.py --since <seq>` with the ledger sequence from before the re-run.
- **Find re-runs of a run.** `SELECT id, status, created_at FROM runs WHERE rerun_of = '<run>' ORDER BY created_at;`

## Bulk cancel and re-run

`POST /bulk-actions/cancel` or `/rerun` with `{"confirm": true, "filter": {...}}` (production profile) acts on every run the filter matches, in the background (REQ-232, D-327). The filter takes the `GET /runs` names; `status` is an array.

- **Preview first.** List with the same filter and only the statuses the action takes (cancel: `queued,running,waiting_approval`; re-run: `succeeded,failed,cancelled`), following `next_cursor` to the end, since `GET /runs` pages at 200 and gives no total. Send the count as `"expected_count"`. 409 `bulk_count_changed` means the matching set moved since; list again. A script that doesn't preview can leave `expected_count` out.
- **Watch it.** `GET /bulk-actions/{id}` shows `status` and `counts` (`pending`, `done`, `skipped`, `failed`). `relay_bulk_items_total{action,outcome}` counts runs worked; `outcome="retry"` is a publish or database blip being tried again.
- **Stop it.** `POST /bulk-actions/{id}/stop` skips every run not yet worked (`code = 'bulk_stopped'`). The run being worked at that moment finishes.
- **Shutdown.** An api stopping finishes the run it is on and leaves the rest pending for the next tick of any replica.
- **409 `bulk_action_active`.** One bulk action per workspace at a time. Wait for it, or stop it. A stuck one: `SELECT id, action, status, created_at FROM bulk_actions WHERE status IN ('queued', 'running');` then stop it through the api.
- **422 `range_too_large`.** More than `RELAY_BULK_MAX_RUNS` runs match. Narrow the filter (a `createdFrom`/`createdTo` window, an `errorCode`), or run several in turn.
- **Speed.** Each api process works `RELAY_BULK_RATE_PER_SECOND` runs a second; with N replicas, up to N times that. Lower it if a bulk re-run would flood the workers or a downstream; the cap applies on restart.
- **Why a run was skipped or failed.** `SELECT run_id, outcome, code, attempts FROM bulk_action_runs WHERE bulk_action_id = '<id>' AND outcome <> 'done';` `skipped` means the run no longer applied (`run_already_terminal`, `run_not_finished`, `not_found`); `failed` carries the refusal (`workflow_not_published`, `secret_missing`, `invalid_request` for a pre-versions run with `"version": "original"`), or `workflow_changed`, `database_unavailable` or `internal_error` after 3 tries (5 s, then 10 s apart; `retry_after` shows when the next one may go).
- **Side effects.** A bulk re-run repeats each run's side effects under new keys, as a single re-run does (see Re-running a run). The new runs: `SELECT run_id, new_run_id FROM bulk_action_runs WHERE bulk_action_id = '<id>' AND outcome = 'done';`
- **After a crash.** Nothing to do: an item and its run's change commit together, so a restarted api carries on where the last commit left off and never acts on a run twice.

## Recovering a failed run

Recovery is available in production after migrations 0044 and 0045. Deploy the feature-aware
claim protocol, drain workers that predate it, and deploy production workers that announce
`failed_run_recovery`. Set the same `ENGINE_MAX_STEPS_CEILING` on every API and worker
(default 1000), then set `RELAY_RECOVERY=true` on the API. The startup presence check requires
the recovery feature on every live worker. Preview and confirmation reject new recovery with
`worker_step_ceiling_unverified` when no fresh worker announces all features the child needs
or a live worker has a different or unknown ceiling. Each child records the admitted ceiling in
its claim requirements. Before changing the ceiling or rolling back admission, turn off
`RELAY_RECOVERY` and keep workers with the original ceiling until their recovery jobs finish.

1. With `runs:trigger` on the source workflow, call `GET /runs/{id}/recover`, or press
   **Recover** on the failed run in a signed-in console. Review the failed occurrence, carried
   steps, skipped sensitive effects, any gate to ask again and the remaining step budget. The
   `impact` lists (REQ-582) name each carried send, the step that runs again, the gates asked
   again and any blocked send, each with its idempotency badge.
2. Send `POST /runs/{id}/recover` with `{"confirm":true}`. A new child returns 202. Retrying
   after a timeout returns 200 with the same child and its current status. A 503 `queue_full`
   includes `Retry-After: 30`.
3. Open the child trace. The original run stays failed and links to the child. The child uses
   the original input, version and secret pins. A fresh approval belongs to the child, so the
   configured self-approval policy applies to the operator who recovered it.

A send that never connected (the port refused it, or the name didn't resolve) counts as proof
that nothing landed, so a run that failed only on a provider outage can be recovered (D-1604).
A 409 with `unknown_dispatch_outcome` means the recorded dispatch cannot prove that no
upstream effect landed. The preview lists that step under `blocked`, and the console keeps
Recover disabled: the child's keys are new, so even a target that dedupes would act again
(D-1267). Check the target for the send. If it landed, finish the remaining work by hand; if
not, start a deliberate re-run. A missing boundary, exhausted step budget, missing pin, draft
workflow or purged recovery child also blocks admission. [ADR-0009](adr/0009-failed-run-recovery.md)

The exception is a send checked first (REQ-481): a GET lookup and a condition that reads it sit
in front of the send, and the run reached the send straight through them. Then recovery restarts
at the lookup instead of refusing. The preview lists the lookup, the check and the send under
`runs_again` and marks the send `checked_first`, so the new run sends only if the lookup says the
first send didn't land. If the target is slow to show a send it received, the lookup can miss it,
so check the target first when its state lags. A checked-first restart needs room under the cap
for the lookup and the check (`step_cap`), and a sensitive send still needs a gate to re-ask
(`fresh_approval_required`). [ADR-0011](adr/0011-check-first-recovery.md)

## Stripe billing

With `RELAY_BILLING` on (off by default, refused under graded) Stripe keeps each org's subscription and Relay follows it (REQ-771, D-2075).

- **Set it up.** In the Stripe dashboard add a webhook endpoint at `<public api URL>/billing/stripe/webhook` for `customer.subscription.created`, `customer.subscription.updated` and `customer.subscription.deleted`. Put its signing secret in `STRIPE_WEBHOOK_SECRET` (or `STRIPE_WEBHOOK_SECRET_FILE`). While rotating, set both secrets comma-separated, then drop the old one.
- **What it changes.** An active subscription sets the plan named in its `plan_key` metadata; a deleted one drops the org to `free`; `past_due` starts the 7-day grace (REQ-773). Each event id is applied once and an older event never undoes a newer one.
- **Check it.** `SELECT event_id, type, outcome, received_at FROM stripe_events ORDER BY received_at DESC LIMIT 20;` as the owner. `unknown_org` means a subscription names an org this install doesn't have. `mismatch` means the event names a customer or subscription another org already holds, and `superseded` an old subscription while the org has a newer live one; neither changes anything, so look at the subscription's metadata in Stripe. 403s in the api log mean a wrong secret or a clock more than 5 minutes off.
- **Overdue orgs.** Seven days after an org's first `past_due` event its new runs get 403 until a paid event arrives (REQ-773). Find them with `SELECT org_id, past_due_since FROM org_billing WHERE status = 'past_due' ORDER BY past_due_since;`. Runs already going finish; schedules skip their occurrences meanwhile.
- **Checkout and Portal.** Set `STRIPE_SECRET_KEY` (a restricted key that can write customers, Checkout sessions and Portal sessions; or `STRIPE_SECRET_KEY_FILE`), `STRIPE_TEAM_PRICE_ID` (the team plan's recurring price) and `RELAY_PUBLIC_URL`. Org owners then get `POST /billing/checkout` and `POST /billing/portal` (REQ-771 part three). A `stripe customer failed`, `stripe checkout failed` or `stripe portal session failed` error log carries Stripe's status and code. Only a signed-in owner may call them; the demo token and API keys get 403.
- **Monthly or yearly.** Set `STRIPE_TEAM_YEARLY_PRICE_ID` to the team plan's yearly recurring price (same product, a different price) to offer yearly billing; the key must also read prices and subscriptions, preview invoices and update subscriptions. `GET /billing/prices`, `POST /billing/preview` and `POST /billing/change` (REQ-771 part four) let an owner switch: the preview quotes Stripe's proration and the change invoices the difference at once. A `stripe price change failed` error log carries Stripe's status and code. The change asks Stripe to apply it only once its invoice is paid (`payment_behavior=pending_if_incomplete`), so a declined card leaves the old interval in place and the owner gets 400; Stripe drops the pending switch after about a day if the invoice stays unpaid. A configured price whose interval in Stripe doesn't match its variable fails the billing routes with 500 and a `billing price interval mismatch` error log.
- **Metered usage.** With `RELAY_USAGE_METERING` on, set `STRIPE_METER_EVENTS` (for example `runs=relay_runs,ai_spend_micros=relay_ai_spend`) to the event names of meters created in Stripe; each closed day goes out about an hour after it ends (REQ-772). `stripe meter event failed` at error level names the org, day and meter, and it retries every rollup pass. `SELECT * FROM relay_meter_pending(current_date - 35, '{runs,steps,ai_spend_micros}', 100, null, null, null);` as the owner lists what is waiting; anything older than 30 days is no longer sent.
- **Portal settings.** In the Customer Portal settings turn off subscription updates (plan switching). A Portal switch keeps the old `plan_key` metadata, so Relay wouldn't follow it, and a monthly or yearly switch there skips Relay's preview.

## Usage metering

With `RELAY_USAGE_METERING` on (off by default, refused under graded) the api keeps daily counters per org in `org_usage_daily`: runs, steps and AI spend in micro-dollars (REQ-751, D-2072).

- **How it counts.** Every `RELAY_USAGE_ROLLUP_EVERY_SECONDS` (900) each replica rolls up today and the 7 days before it (UTC), so an api down for up to a week catches up. A day closes an hour after it ends and then never changes. A day older than that which was never counted stays uncounted; run `SELECT relay_usage_rollup('<day>');` for it by hand. A count never goes down, so retention purging runs doesn't lower usage.
- **Check it.** `SELECT * FROM relay_usage_recount('2026-12-09');` lists each org and meter whose counter differs from its source rows. `recounted` above `stored` is usage the rollup missed, and the api logs `usage counters below their source rows` at error level when it sees one for the latest closed day. `usage rollup failed` at error level means no day is closing. `stored` above `recounted` is expected after a purge.
- **On a large table.** Migration 0133 builds `steps_started_idx` and `ai_cost_ledger_created_idx` in its transaction. On big tables, build them first with `CREATE INDEX CONCURRENTLY steps_started_idx ON steps (started_at);` and `CREATE INDEX CONCURRENTLY ai_cost_ledger_created_idx ON ai_cost_ledger (created_at);`; the migration then skips them.

## AI keys in multi mode

With `RELAY_TENANCY=multi`, a tenant's model calls spend the operator's keys only when its org plan sets `"operator_ai_key": true` (REQ-754, D-2186, D-2235). Grant it as the database owner: `UPDATE org_plans SET limits = limits || '{"operator_ai_key": true}' WHERE org_id = '<org>';`. Only a JSON `true` grants the key. Any other value, a missing key or a missing plan refuses it.

- **Run steps and eval runs.** On a worker with `AI_PROVIDER` direct or prism, an unrouted `ai` or `agent` step, or an unrouted eval run (`RELAY_EVAL_SUITES`), uses the operator's key on a granted plan. Without the grant it uses `AI_TENANT_MOCK_URL` when that is set, else it fails with `ai_key_required`. Routed steps and runs use the workspace's own run key and never check the grant.
- **Knowledge bases.** With `EMBEDDINGS_PROVIDER=openai`, an upload from an org without the grant returns 403 `ai_key_required`. Nothing is embedded or stored. A `retrieve` step on such a worker fails with `ai_key_required` before it embeds its query. `EMBEDDINGS_PROVIDER=mock` spends nothing, so it is never gated.
- **The NL compiler.** A compiler on a live model (`NL_COMPILER_AI` not `recorded`) returns 403 `ai_key_required` to an org without the grant. That covers `POST /workflows/compile` and the builder's describe-a-draft. Recorded answers are never gated.
- **What it costs.** Run steps on the operator's key are booked in `ai_cost_ledger` with `operator_key` set. Eval cases, embeddings and compiles are booked in `ai_operator_usage` (migration 0181), with `origin` naming which. Both count toward the org's `ai_spend_micros` and `ai_operator_spend_micros` (Usage metering). An embeddings provider that reports no token count is booked at 4 characters a token. A row with a null `cost_micros` has no price: add one to `ai_prices` for its `model`. `SELECT origin, sum(cost_micros), sum(prompt_tokens) FROM ai_operator_usage WHERE workspace_id = $1 AND created_at >= date_trunc('month', now()) GROUP BY origin;` shows what a workspace spent this month.
- **Turning eval suites and knowledge bases on.** Both are safe to turn on in multi mode with real keys: tenants without the grant are refused, not billed to you.

## Run retention

With `RELAY_RETENTION` on (production profile, on by default) a workspace keeps finished runs for the days its admins set, and every api replica purges older ones (REQ-267, D-328). Nothing is deleted until someone sets a retention.

- **Set it from the console.** As a production owner or admin, open **Settings → Admin → Data and retention**. Save 1–3650 retention days or select **Keep finished runs indefinitely**. To erase by run ID or subject, enter the target and type `ERASE`. Confirm each subject batch separately. When runs are held or live, wait until they can be erased before trying again.
- **Set it through the API.** Use the owner or admin session example in [Admin API](#admin-api). Set `run_retention_days` to `null` to turn retention off. Each change is an audit row: `SELECT occurred_at, actor_id, summary FROM audit_events WHERE area = 'data' AND action = 'retention_changed' ORDER BY occurred_at DESC;`
- **It can't be undone.** A purged run, its steps (prompts and model replies included) and its approvals are gone; only a backup brings them back (Backup and restore). Shorten a retention in steps, and take a backup first.
- **The org plan caps it.** When the org's plan sets `retention_days` (REQ-753, D-2071), the job purges at the shorter of that and the workspace's own setting, even when the workspace keeps everything. Single mode's `unlimited` plan sets none. The `purge_batch` audit row shows `older_than_days` with `workspace_days` and `plan_days`. If the plan can't be read (a malformed `limits` object), the api logs `org plan unreadable; retention uses the workspace setting only` at error level and purges at the workspace's own setting until the row is fixed.
- **The purge login.** The job deletes as `relay_purge`. Create a login for it as for the api (Database roles), `CREATE ROLE relay_purge_login LOGIN PASSWORD '<from the secret store>' IN ROLE relay_purge;`, and set `DATABASE_PURGE_URL` on the api. Never make the api's own login a member of `relay_purge`: every api session could then delete runs. On the compose stack, where everything connects as the owner, `postgres://relay:relay@postgres:5432/relay?options=-c%20role%3Drelay_purge` works. Without it the api logs `run retention is on but DATABASE_PURGE_URL is not set` at start, runs no purge, and answers `PUT` with a number 409 `retention_unavailable`.
- **The gateway's request log.** With the AI gateway on, each workspace's pass also purges its own Prism request log through `prism.purge_retention_batch(text, integer, integer)` (Prism migration 0029, REQ-596). The migration grants `EXECUTE` on it to `relay_purge` only when that role already exists; if Prism migrated first, grant it as the Prism migration owner: `GRANT EXECUTE ON FUNCTION prism.purge_retention_batch(text, integer, integer) TO relay_purge;`. Until then the purge treats the routine as not installed: it keeps purging the default workspace through the older two-argument routine and skips the others.
- **Watch it.** `relay_runs_purged_total` counts deleted runs. Each batch that deletes runs writes a `purge_batch` audit row with the counts deleted and held. The API has no timestamp or total for the latest complete pass, so the Data page omits that summary. To inspect individual batches: `SELECT occurred_at, summary FROM audit_events WHERE area = 'data' AND action = 'purge_batch' ORDER BY occurred_at DESC LIMIT 20;`
- **Old runs that stay.** A run is held, not deleted, while a worker, a cancel or a bulk action holds its job or run row, while a re-run of it is still live, and while a change feed consumer hasn't read past its events. A run held pass after pass usually means a stalled consumer: check `relay_change_feed_lag_seconds` and the cursors (Change feed falling behind). Runs not yet finished are never purged, however old.
- **Load.** A pass runs up to 20 batches of `RELAY_PURGE_BATCH` (500) runs, every `RELAY_PURGE_EVERY_SECONDS` (3600). The first pass after setting a short retention on a big workspace takes several passes to catch up; that is intended. Lower the batch if `pg_stat_activity` shows the delete holding locks or replication falls behind.
- **On a large table.** Migration 0028 builds `runs_finished_idx` in the migration's transaction. On a big `runs` table, build it first with `CREATE INDEX CONCURRENTLY runs_finished_idx ON runs (workspace_id, finished_at, id) WHERE finished_at IS NOT NULL;` (Indexes on a large table); the migration then skips it.
- **Audit events stay.** Run retention never deletes audit rows. Retire them as whole sealed months (Roles and grants, the audit trail paragraphs).
- **Acknowledgements live in the audit trail.** A run acknowledged on the Overview (REQ-372) is marked only by its `acknowledged` audit row, which sits in the month it was made, not the run's. Keep audit retention at least as long as run retention, or a kept failed run whose acknowledgement month was retired comes back on the attention list.
- **Migration 0106 on a large audit trail.** It indexes run acknowledgements in `audit_events`, which is partitioned, so `CONCURRENTLY` can't build it on the parent. Prebuild it as in [Indexes on a large table](#indexes-on-a-large-table), one partition at a time.
- **Erase on request.** For one run: `POST /runs/{runId}/erase` with `{"confirm": true}`. For a person: `POST /data/erasure` with `{"subject": "<email or customer id>", "confirm": true}`, repeated until it answers `more: false`, `held: 0` and `live: 0`. A `live` run is still going: cancel it (`POST /runs/{id}/cancel`) or wait, then call again. Use the most specific subject you have; a short one such as a first name matches every run that mentions it. A call scans the workspace's runs, steps and approvals, so on a large workspace it can hit the statement timeout (503 `database_unavailable`); lower `RELAY_PURGE_BATCH` does not help there, so run it in a quiet period. Record the request: the audit row has the counts and who asked, never the subject. The subject is a bound query parameter, so a Postgres server with `log_min_duration_statement` or `log_statement = 'all'` can still write it to the server log: turn those off, or treat that log as personal data. Not erased: approval comments copied into `approvals` audit rows, which retire with their month (Roles and grants, the audit trail paragraphs), and anything already sent out (emails, webhooks, logs shipped elsewhere).

## Console administration (REQ-432, REQ-434, REQ-435, REQ-436, REQ-437, REQ-438, REQ-443, REQ-449)

Open **Settings → Admin** in a signed-in console. Production owners and admins can manage API keys, secrets, outbound webhooks and schedule pause or resume. **Data and retention** manages finished-run retention and erasure when the feature is enabled (REQ-441). Under graded it shows read-only guidance. Inbound URLs come from published workflows. Use **Members and roles** to manage the roster and issue invitations in production.

API keys sit under **Access**. Secrets, Outbound webhooks and Schedules sit under **Automation**, and the old `#/settings/<section>` links redirect there. Other members can read schedules but get no pause or resume controls. Leaving a section while a new API key or signing secret is being issued asks first, and a one-time value that arrives after you leave is discarded. With `RELAY_ADMIN_INTEGRATIONS=true` in production, a section whose backing flag (`RELAY_API_KEYS`, `RELAY_SECRETS`, `RELAY_WEBHOOKS` or `RELAY_SCHEDULES`) is off names that flag and makes no calls to its routes. Set the named flag and its prerequisites, then restart: `RELAY_SECRETS` needs `RELAY_SECRETS_KEK`, and `RELAY_WEBHOOKS` needs `RELAY_SECRETS`. The api and the worker both read `RELAY_SECRETS` and `RELAY_WEBHOOKS`, so set them and `RELAY_SECRETS_KEK` on both. The worker also needs `RELAY_SSRF_GUARD` for webhooks. With the flag off, a disabled section shows the API's unavailable message as before.

**Workspace overview** shows the name and ID of the workspace this deployment serves. In production, owners and admins can open **Runtime limits** to see the effective quotas, their sources, and the last database editor and timestamp. Save a database-backed quota or create an override for a default within the displayed range. If another administrator saved first, the console reloads the current settings. Review the new value before saving again.

**Security** uses the same versioned editor for session idle timeout (5 to 1,440 minutes), maximum lifetime (1 to 720 hours), and Relay TOTP enrolment for admins and owners. Explicit `RELAY_SESSION_IDLE_MINUTES`, `RELAY_SESSION_ABSOLUTE_HOURS` and `RELAY_REQUIRE_TOTP_FOR_ADMINS` (0 or 1) in the API environment override saved values. Unset the variables and restart the API to manage those values from the console. Organization owners and admins can set inherited values through `PUT /settings/org/{key}`. Workspaces can override the two timeouts, while an explicit organization TOTP value binds the workspace. Either timeout write, including a clear, must leave the effective idle timeout at or below the effective absolute lifetime. A shorter absolute lifetime applies to existing sessions on their next authenticated request once the setting reaches that replica. A longer lifetime still respects the expiry issued with the session. Idle and absolute expiry are both checked.

Before enabling admin TOTP, provision an owner with `user-create` and verify that they can sign in. An OIDC-only admin or owner will be asked to contact the operator for Relay TOTP enrolment, even if the provider already enforces MFA. The operator can provision an enrolled local account and transfer the role, or manually link its provider identity using the procedure below. An operator can recover settings access by setting `RELAY_REQUIRE_TOTP_FOR_ADMINS=0` and restarting the API.

For an environment override, change the variable shown in **Runtime limits** and restart the API. The rate limit window and profile are read-only boot settings. Use **System** to see the API's boot profile and which feature flag values come from environment variables or profile defaults. To change boot configuration, update the deployment and restart the affected processes.

In production, open **Features** under **System** for every registered flag, including its default for the active profile and which profiles allow it. Each flag's heading names the environment variable to change. The page shows the API's current values and sources. For a worker-only flag, check the worker's environment and startup log.

**Organization** (REQ-449) sits in the **Workspace** group in production with `RELAY_WORKSPACE_PROJECTS` on. It shows the organization's name and id. Workspace owners and admins can rename it and set the runtime defaults every workspace inherits, including the admin TOTP policy, with **Save for the organization** or **Clear**; the api accepts either only from an organization owner or admin and shows its refusal otherwise. Each default says whether workspaces can override it and which value is in effect here. An environment variable still wins over both levels.

**AI providers and budgets** (REQ-438) shows under an **AI** group only in production with `RELAY_AI_GATEWAY` on. With `RELAY_PROVIDER_CONNECTIONS` on, owners and admins add a provider connection (provider, https base URL, one model per line, API key), test it, and turn it on: a new one starts off, and the key is never shown again beyond its last four characters. With `RELAY_AI_BUDGETS` on, anyone who reads runs sees the workspace budget, workflow budgets and run caps with this month's spend; owners and admins set one in dollars (up to six decimal places) and remove one after a confirm. A budget that would break the nesting comes back with the api's `budget_not_nested` message in the form. A half whose flag is off names that flag and makes no calls.

### First-run setup (REQ-431)

Set `RELAY_SETUP_WIZARD=true` in the production API's environment and restart it. Provision the first workspace owner and configure local or OIDC sign-in before opening the console. A workspace with no workflows opens setup for its owner on sign-in. The wizard saves the workspace name, confirms the current sign-in method, offers teammate invitations when OIDC is configured, and creates a showcase or blank workflow draft. The owner can skip and use **Settings → Admin → Workspace overview → Resume setup** later.

## Admin API

In production, runtime settings accept an owner or admin session. A bearer key with `settings:manage` can also read runtime settings and edit workspace quotas (REQ-446). Security policy writes require a session. Apply migration 0039 before issuing a key with that scope. Key management, secrets, outbound webhooks, audit, retention and erasure remain session-only in the default production configuration. Routes controlled by feature flags require their flags to be enabled.

Set `API_URL` to the API's HTTPS base URL, `SETTINGS_API_KEY` to the issued key and `COOKIE_JAR` to a curl cookie jar containing an active owner or admin session. Set the resource IDs used below from the corresponding list responses. Cookie-authenticated writes require `x-relay-csrf: 1`.

### Runtime settings

```sh
curl --fail-with-body -H "Authorization: Bearer $SETTINGS_API_KEY" "$API_URL/settings/runtime"
curl --fail-with-body -H "Authorization: Bearer $SETTINGS_API_KEY" "$API_URL/settings/runtime/hook_ip"
curl --fail-with-body -H "Authorization: Bearer $SETTINGS_API_KEY" -X PUT \
  --json '{"version":0,"value":700}' "$API_URL/settings/runtime/hook_ip"
```

Use the current version from the read response. Version 0 creates the first stored value.

Each setting resolves env first, then the workspace and organization values, then the default, and the response names the `source` (`env`, `workspace`, `org` or `default`). `levels` and `workspace_override` say where it can be set: a workspace value beats the organization's only where `workspace_override` is true. Otherwise an organization value binds the workspace, which gets 403 and `readonly: true`, and a workspace value only fills in while the organization has none. Today `hook_ip` is bound that way, because the per-address limit protects ingress every workspace shares. In multi mode `/hooks/{workflowId}` and `/capture/{token}` check `hook_ip` before any tenant is known, so they use the install's value (env, else the default workspace's organization) and a tenant's own `hook_ip` value has no effect on them, even though its settings read shows it (D-2176). Send `"value": null` at the current version to clear a value so the next level applies.

An organization owner or admin sets the value every workspace inherits with a workspace admin session; API keys are refused. Use `org_version` from the read response:

```sh
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' -X PUT \
  --json '{"version":0,"value":250}' "$API_URL/settings/org/hook_ip"
```

To see who changed a workspace value and undo it, read its history, then roll back to a version it lists. `version` is the current one, as for a write:

```sh
curl --fail-with-body -H "Authorization: Bearer $SETTINGS_API_KEY" "$API_URL/settings/runtime/hook_ip/history"
curl --fail-with-body -H "Authorization: Bearer $SETTINGS_API_KEY" \
  --json '{"to_version":2,"version":4}' "$API_URL/settings/runtime/hook_ip/rollback"
```

To put a whole section (`limits` or `security`) back to how it was before a bad change, send that change's `at` as `before`, with the current version of each key in the section. All its keys change in one transaction or none do. Session settings need a signed-in owner or admin, not a key:

```sh
curl --fail-with-body -H "Authorization: Bearer $SETTINGS_API_KEY" \
  --json '{"section":"limits","before":"2026-12-05T10:00:00.000000Z","versions":{"hook_ip":4,"hook_workflow":1,"api_key":0}}' \
  "$API_URL/settings/runtime/rollback"
```

In the console, open Settings → Admin → Limits or Security and press Show history on a setting: each version has the same rollback and section restore.

History comes from the audit trail, so it reaches back as far as audit retention keeps rows, at most 100 versions per key. Organization values have no rollback yet; set the old value again at `/settings/org/{key}`.

### API keys

```sh
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' \
  --json '{"name":"quota automation","scopes":["settings:manage"]}' "$API_URL/api-keys"
curl --fail-with-body -b "$COOKIE_JAR" "$API_URL/api-keys"
curl --fail-with-body -b "$COOKIE_JAR" "$API_URL/api-keys/$KEY_ID"
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' -X POST \
  "$API_URL/api-keys/$KEY_ID/revoke"
```

### Secrets

```sh
curl --fail-with-body -b "$COOKIE_JAR" "$API_URL/secrets"
curl --fail-with-body -b "$COOKIE_JAR" "$API_URL/secrets/$SECRET_NAME"
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' -X PUT \
  --json @secret.json "$API_URL/secrets/$SECRET_NAME"
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' -X POST \
  "$API_URL/secrets/$SECRET_NAME/versions/$SECRET_VERSION/revoke"
```

Provide the new secret in `secret.json` as a JSON object with a `value` string.

### Outbound webhooks

```sh
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' \
  --json '{"url":"https://receiver.example.com/relay","event_types":["run.succeeded"]}' "$API_URL/webhooks"
curl --fail-with-body -b "$COOKIE_JAR" "$API_URL/webhooks"
curl --fail-with-body -b "$COOKIE_JAR" "$API_URL/webhooks/$WEBHOOK_ID"
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' -X PATCH \
  --json '{"description":"Run notifications"}' "$API_URL/webhooks/$WEBHOOK_ID"
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' -X POST \
  "$API_URL/webhooks/$WEBHOOK_ID/rotate-secret"
curl --fail-with-body -b "$COOKIE_JAR" "$API_URL/webhooks/$WEBHOOK_ID/deliveries"
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' -X POST \
  "$API_URL/webhooks/$WEBHOOK_ID/deliveries/$DELIVERY_ID/redeliver"
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' -X DELETE "$API_URL/webhooks/$WEBHOOK_ID"
```

### Audit

```sh
curl --fail-with-body -b "$COOKIE_JAR" "$API_URL/audit-events"
curl --fail-with-body -b "$COOKIE_JAR" "$API_URL/audit-events/verify"
curl --fail-with-body -b "$COOKIE_JAR" "$API_URL/audit-events/export?format=jsonl"
```

### Security posture

`GET /security/posture` (production, owners and admins with a session) lists what to fix first. Each warning's `fix` is the console page that clears it. Thresholds are fixed (D-1575): keys unused for 90 days or over a year old with no expiry, secrets with one version over 180 days old. Clear `demo_token_accepted` by setting `RELAY_DEMO_TOKEN_DISABLED=true`; clear `admin_without_mfa` (raised only with SSO and `RELAY_OIDC_MFA=idp`) by turning on `require_totp_for_admins`, or by switching to `RELAY_OIDC_MFA=amr` once the identity provider reports the factor.

```sh
curl --fail-with-body -b "$COOKIE_JAR" "$API_URL/security/posture" | jq '.warnings[] | [.severity, .code, .target_id] | @tsv'
```

A workflow's risk, and why: `GET /workflows/{id}/risk` (any version with `?version=`). The rubric is fixed (D-1576); lower a score by putting an approval on every path to a money, write or message step, using a connection that declares idempotency, setting `guards.ai_input`, or setting an AI budget.

```sh
curl --fail-with-body -b "$COOKIE_JAR" "$API_URL/workflows/wf_support_triage/risk" | jq '.level, .reasons'
```

To accept a warning you've decided to live with (D-1577), post its identity from the posture read with a reason. Add `review_at` to have it raised again later; a new version, key or admin is a new warning. Revoke an acceptance to raise the warning now.

```sh
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' --json \
  '{"code":"demo_token_accepted","target_type":"platform","target_id":null,"version":null,"path":null,"reason":"Demo box, token rotates daily","review_at":"2027-01-31T00:00:00Z"}' \
  "$API_URL/security/acceptances"
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' -X POST "$API_URL/security/acceptances/$ACCEPTANCE_ID/revoke"
```

### Projects

Apply migrations 0046 to 0049 first, then set `RELAY_WORKSPACE_PROJECTS=true` on the production api. 0046 gives every workspace a default project and 0047 moves unassigned workflows into it. 0048 adds the required-project check as `NOT VALID` and 0049 validates it, so the scan that checks existing rows doesn't block writes. Keys and the demo token get 403 on these routes; use a session.

```sh
curl --fail-with-body -b "$COOKIE_JAR" "$API_URL/projects"
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' --json '{"name":"Ops"}' "$API_URL/projects"
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' -X PUT \
  --json "{\"project_id\":\"$PROJECT_ID\"}" "$API_URL/workflows/$WORKFLOW_ID/project"
curl --fail-with-body -b "$COOKIE_JAR" "$API_URL/workflows?project_id=$PROJECT_ID"
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' -X PATCH \
  --json "{\"parent_id\":\"$PARENT_ID\"}" "$API_URL/projects/$PROJECT_ID"
curl --fail-with-body -b "$COOKIE_JAR" "$API_URL/workflows?project_id=$PROJECT_ID&include_subprojects=true"
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' -X PUT \
  --json '{"role":"viewer"}' "$API_URL/projects/$PROJECT_ID/grants/$USER_ID"
curl --fail-with-body -b "$COOKIE_JAR" "$API_URL/projects/$PROJECT_ID/grants"
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' -X DELETE "$API_URL/projects/$PROJECT_ID"
```

Deleting returns 409 `project_not_deletable` while the project holds workflows or projects, or is the workspace default. Move them out first. Nesting needs migration 0052. A move that would make a loop, a tree deeper than five levels, or move the default project returns 409 `project_move_invalid`; `parent_id: null` moves a project to the top level. Parent changes are refused above READ COMMITTED, so run manual SQL moves at the default isolation level. A project grant (migration 0053) caps a member below admin inside the project and the projects under it; admins and owners can't get one (409 `project_grant_invalid`). A capped member who reports a 403 on a workflow they could use before is usually under a grant: list the project's grants, and delete the grant to lift it. Capped members also can't run bulk cancel or rerun. In the console, admins use **Settings → Admin → Projects**, where each project's **Access** section lists, sets and removes its caps, and `#/workflows?project=$PROJECT_ID&nested=1` opens a project as a folder with its nested projects' workflows. Turning the flag off hides the routes and the filter; assignments stay.

### Retention and erasure

```sh
curl --fail-with-body -b "$COOKIE_JAR" "$API_URL/settings/retention"
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' -X PUT \
  --json '{"run_retention_days":90}' "$API_URL/settings/retention"
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' \
  --json '{"confirm":true}' "$API_URL/runs/$RUN_ID/erase"
curl --fail-with-body -b "$COOKIE_JAR" -H 'x-relay-csrf: 1' \
  --json '{"subject":"person@example.com","confirm":true}' "$API_URL/data/erasure"
```

## Schedules

With `RELAY_SCHEDULES` on (production profile, on by default) every api replica fires published schedule triggers (REQ-233, D-325). Scaling the api scales the scheduler; nothing else to run.

- **Is it firing?** `GET /workflows/{id}/schedule` shows `next_fire_at`, `last_fired_at` and `paused`. `relay_schedule_fires_total{outcome}` counts `fired`, `duplicate`, `skipped_overlap`, `missed`, `failed` and `retry`. Overdue rows: `SELECT workflow_id, next_fire_at FROM schedules WHERE paused_at IS NULL AND next_fire_at < now() - interval '1 minute';` should be empty.
- **`outcome="failed"` rising.** The trigger refused for good and the occurrence was dropped. The api logs `schedule fire refused` with the workflow and the code (often `secret_missing`). Fix the cause; the next occurrence fires normally. Alert on any `failed`.
- **`outcome="retry"`.** A publish raced the fire (`workflow_changed`); that schedule waits 15 s and fires late, once. It clears by itself.
- **`outcome="error"`.** The fire threw (the api logs `schedule fire failed` with the workflow and the error). That schedule is held back 60 s and tried again; the others keep firing. A definition that can't be read or a cron the library now refuses keeps erroring: republish or pause that workflow.
- **After an upgrade, or turning `RELAY_SCHEDULES` on.** On start each api logs `schedules reconciled` with how many rows it added (published schedule workflows that had none) and removed (workflows that no longer serve a schedule). Nothing to do by hand.
- **`skipped_overlap` every time.** The previous scheduled run is still live, often parked on an approval. Decide or cancel it, or publish with `"overlap": "allow"`.
- **Pause for maintenance.** `POST /workflows/{id}/schedule/pause`; `.../resume` starts again from now, without catching up what was missed while paused. To stop all: set `RELAY_SCHEDULES=false` and restart the api; on restart with it on, each schedule fires one catch-up run (unless `catch_up: none`).
- **After an outage.** Expect one run per schedule for its first missed occurrence, then the normal cadence. A run never repeats an occurrence: `SELECT workflow_id, scheduled_for, count(*) FROM runs WHERE scheduled_for IS NOT NULL GROUP BY 1, 2 HAVING count(*) > 1;` is empty by a unique index.
- **DST.** A daily time in the skipped hour fires at the first instant after it; one in the repeated hour fires once. Step crons (`*/30`) follow real time through both.

## Email

`send_email` steps (REQ-626, D-1202) go out through the worker's transport. They need `RELAY_EXT_CATALOG` on the api and the workers.

- **Set up Resend.** Verify the sender's domain in Resend. Store the api key with `PUT /secrets/{name}` (needs `RELAY_SECRETS`), and give each `send_email` node `"credential": {"$secret": "{name}"}`. On the workers set `RELAY_EMAIL_TRANSPORT=resend` and `RELAY_EMAIL_FROM=Support <support@your-domain>`, then restart them. With the SSRF guard on, `api.resend.com` is public and passes.
- **Rotate the key.** `PUT` the new key as the next version. Runs pin the version current at their trigger, so revoke the old one only after those runs end.
- **`email_unavailable`.** That worker has `RELAY_EMAIL_TRANSPORT=none`. Set it on every worker that has the extension catalog; the step won't retry, so re-run the run.
- **`invalid_request` "Resend needs an api key".** The `send_email` node has no `credential`. Give it `"credential": {"$secret": "NAME"}`, publish, then re-run. (An SMTP server that takes no login needs none.)
- **`invalid_email` or `recipient_not_allowed`.** The rendered `to` or `reply_to` isn't one plain address, or its domain isn't in `RELAY_EMAIL_ALLOWED_DOMAINS`. Fix the input or the list and re-run.
- **`upstream_http` 401, 403 or 422.** Resend refused the key or the sender (an unverified domain is a 403). Permanent: fix the key or the domain, then re-run. A 429, a 5xx or a 409 `concurrent_idempotent_requests` retries with the same `Idempotency-Key`, so Resend sends it once.
- **Set up SMTP.** On the workers set `RELAY_EMAIL_TRANSPORT=smtp`, `RELAY_SMTP_URL=smtp://user@smtp.example.com:587` (no password) and `RELAY_EMAIL_FROM`. Store the password as a secret and give each node `"credential": {"$secret": "{name}"}`. Keep `RELAY_SMTP_REQUIRE_TLS=true` anywhere real.
- **Try it locally with Mailpit.** `compose.yaml`'s api and worker stay pinned to the graded release and don't pass the extension or email settings (D-1201), so run those two from source against the compose stack. Start the sink with `docker compose --profile email up -d mailpit`, stop the compose api and worker, load `.env`, then start the worker and, once it is up, the api, both with `RELAY_PROFILE=production RELAY_EXT_CATALOG=true`. The worker also needs `RELAY_EMAIL_TRANSPORT=smtp`, `RELAY_SMTP_URL=smtp://localhost:1025` (no user, so no secret is needed), `RELAY_SMTP_REQUIRE_TLS=false` and `RELAY_EMAIL_FROM`. Messages show at http://localhost:8025.
- **Duplicate email over SMTP.** SMTP has no idempotency key, so a worker killed, or a timeout or dropped connection after DATA, can leave a message the server accepted but the step never recorded; the next attempt sends it again. Both copies carry Message-ID `<{run_id}.{step_seq}@…>`; count copies by Message-ID when checking a drill. Resend doesn't have this gap.
- **SMTP `upstream_http` 5xx, `upstream_network` or `upstream_timeout`.** A 5yz reply other than 503 is permanent, and the step's message carries the server's own reply. A 535 at AUTH: check the user and the password version. A 550 or 554 at RCPT TO: the recipient or relay permission. A 502 at STARTTLS: the server offers no TLS, so use `smtps://` or a server that does. A certificate the worker can't verify is permanent too. A 4yz reply, a dropped connection or a timeout (the whole-send deadline of three `RELAY_SMTP_TIMEOUT_MS` included) retries with backoff. A drain or a lost lease records nothing; the run is picked up again as it was.
- **HTML and attachments (REQ-463, D-1342).** `html` goes beside `text`, with every templated value escaped; put templates only in element text or a quoted attribute, never an unquoted attribute or a `<style>` block. `attachments` maps file names to http or https URLs the worker fetches through its outbound client (SSRF guard, `HTTP_TIMEOUT_MS`, no redirects), at most 10 files and 10 MiB in all. A run that uses either needs every worker on this version (`send_email_rich`), so upgrade the workers before publishing such a workflow. `invalid_attachment` is a bad name or URL, or files over the budget: fix the workflow or send smaller files, then re-run. A fetch's own `upstream_*` error names the file; a timeout or a 5xx retries with the same key. A signed URL ends up in the step's stored input, so keep it short-lived, and a URL behind a redirect needs its final address.
- **Limit who a workflow can mail.** Set `RELAY_EMAIL_ALLOWED_DOMAINS` on the workers when every recipient should be in known domains. A workflow that emails an address from a public form needs rate limits and a bot check in front of it.
- **Email notification channels.** In **Settings → Outbound webhooks**, choose **Send as: Email** and enter one address (REQ-463, D-1340). Failed runs and approvals waiting then arrive as a one-line email from `RELAY_EMAIL_FROM`, through the workers' `RELAY_EMAIL_TRANSPORT`, sent with `RELAY_EMAIL_CHANNEL_CREDENTIAL` (the Resend api key, or the SMTP password). `RELAY_EMAIL_ALLOWED_DOMAINS` applies too. Delivery uses the webhook queue: a refusal shows on the delivery as `email_unavailable`, `recipient_not_allowed` or the transport's error, retries on the webhook schedule, and an endpoint failing for five days is disabled. Resend dedupes a retry on the delivery's key; a redelivery or a changed address gets a new key and sends again. Over SMTP a lost answer can send the email twice. Roll out in this order: run migration 0065, upgrade the workers, then the api and console. A worker from before it reads an email channel as a signed webhook, can't post to a `mailto:` URL, and fails the attempt with `invalid_request`; an api from before it lists the channel as a signed webhook.

## Account email

Sign-up verification, password reset and invitations (REQ-728, D-2052) go through the same worker transport as `send_email`, from `RELAY_EMAIL_FROM`, with `RELAY_EMAIL_CHANNEL_CREDENTIAL`. Links point at `RELAY_PUBLIC_URL`, which must be https.

- **Authenticate the sending domain before turning sign-up on.** Mail that fails these checks lands in spam or is dropped, and a verify email that never arrives is a sign-up that never finishes.
  - **SPF:** publish the SPF TXT record your provider gives you for the sending domain (Resend lists it under Domains, often on a `send.` subdomain it uses as the return path; an SMTP relay documents its own `include:`). A name has one SPF record, so add the include to an existing record rather than adding a second.
  - **DKIM:** add the CNAME or TXT records the provider gives you (Resend shows them under Domains) and wait until it reports the domain verified.
  - **DMARC:** publish `_dmarc.{domain}` TXT `v=DMARC1; p=none; rua=mailto:dmarc@{domain}` first, read the reports for a week, then move to `p=quarantine` or `p=reject`.
  - **Check:** send yourself a reset email and read the received headers: `spf=pass`, `dkim=pass` and `dmarc=pass` should all show.
- **Emails aren't arriving.** Query `SELECT status, attempts, last_error, created_at FROM email_outbox ORDER BY created_at DESC LIMIT 20`. `pending` with attempts 0 means no worker has a transport and a sender (`RELAY_EMAIL_TRANSPORT`, `RELAY_EMAIL_FROM`); emails wait rather than fail and go out once one does. `pending` with a `last_error` is retrying (10 s up to 90 min apart, 7 attempts). `failed` names only the error code and class; the worker's `account-email` log line for that `email_id` says when.
- **Sent but not in the inbox.** `sent` with a `provider_message_id` means the provider took it: look the id up in the provider's logs, then check spam and the domain checks above.
- **Bodies aren't kept.** A sent or failed row has no subject or body, because the body carried a live link. Settled rows are deleted after 7 days.
- **Duplicate over SMTP.** A worker killed between the server accepting the email and the row settling sends it again on the retry. Both carry the outbox id in the Message-ID. A duplicate link is harmless: only the newest verify or reset link for a person works.

## Data exports

A signed-in person can export their data from the account page (REQ-726, D-2407). The api builds the JSON file in the request, keeps it 7 days in `account_exports`, and in multi mode emails a `data_export` notice through the outbox above.

- **Someone asks how big exports get.** `SELECT count(*), sum(bytes) FROM account_exports`. The approval decisions are capped at 5,000 per file, so a file stays in the low megabytes.
- **Lapsed files.** The api's account sweep deletes them every 10 minutes (with the TOTP set-up sweep), and each new export deletes up to 100. A sweep failure logs `could not sweep lapsed TOTP set-ups or data exports`; lapsed files are already hidden from the list and download.
- **429 on export.** One per person per hour, by design; the answer's `Retry-After` says when.

### Undoing 0200

Forward-only like the others, and the previous release ignores the table. If it must go, stop the apis first (a running one would still serve the routes), then run this as the schema owner. Queued `data_export` emails are dropped, since the older check can't hold them.
```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
DROP FUNCTION relay_create_account_export(text, text);
DROP FUNCTION relay_purge_account_exports(integer);
DROP FUNCTION relay_account_exports(text);
DROP FUNCTION relay_account_export_document(text, text);
DROP TABLE account_exports;
DELETE FROM email_outbox WHERE template = 'data_export';
ALTER TABLE email_outbox DROP CONSTRAINT email_outbox_template_check;
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_template_check CHECK (template IN ('verify_email', 'reset_password', 'invite'));
DELETE FROM pgmigrations WHERE name = '0200_account_exports';
COMMIT;
```

## Inbound email

With `RELAY_INBOUND_EMAIL=true` on the api (production only), a workflow with a webhook trigger can be started by email through Postmark (REQ-468, D-1498).

- **Set up.** In Postmark, open the inbound server's settings and set its webhook URL to `https://relay:<trigger secret>@<api host>/hooks/<workflow id>/email/postmark`. Postmark sends the user and password as Basic auth; the password must be the trigger's `secret`, so use a secret of letters and digits only (no `@`, `:`, `/` or `%`). Send a test email to the server's inbound address and check the run's input.
- **The run's input.** `trigger.body` holds `from`, `to`, `cc`, `subject`, `text`, `html`, `stripped_reply`, `message_id` and the attachments by name, type and size. Attachment files are not stored. Use `{{trigger.body.subject}}` and the like in steps.
- **Treat `from` as untrusted.** Anyone can write any `From`. A workflow that acts on who sent the email has to check that some other way, for example with an approval.
- **Retries.** Postmark retries anything but a 200 for about 10 hours. A retried message with the same `MessageID` replays the first run, so it starts one run. Only a 403 stops Postmark's retries: a 401, 404, 413, 422, 429 or 503 is retried until Postmark gives up, so fix the setup and the next retry goes through.
- **Long emails.** The body parts keep 64 Ki characters each and other fields 1 Ki; `truncated: true` on the run's input says something was cut.
- **413.** The message with its attachments is over 10 MiB. Postmark shows it as an inbound error; there is no way to take it.
- **A trigger with `signing_secret`** refuses inbound posts (401 `webhook_signature_missing`): Postmark can't sign them. Use a workflow without it.

## Signed webhooks

A webhook trigger with `signing_secret` needs a Standard Webhooks signature as well as `X-Relay-Secret` (REQ-224, D-312).

- **Set up.** Make a key with `echo "whsec_$(openssl rand -base64 32)"`, store it with `PUT /secrets/{name}`, give the same value to the sender, and set `"signing_secret": "{name}"` on the trigger. Add `"dedupe": true` if the sender retries with the same `webhook-id`.
- **Rotate.** `PUT` the new key as the next version; the old and new both verify. Move the sender to the new key, then revoke the old version. A third put retires the oldest key at once.
- **401 `webhook_signature_missing` / 403 `webhook_signature_invalid`.** The sender isn't signing, is using a key that isn't one of the two newest active versions, or its clock is more than 5 minutes off. The api logs `webhook signing secret has no active version` or `is not a whsec_ key` when the stored secret itself is wrong.

## Vendor-signed webhooks

GitHub, Stripe, Zendesk and Intercom sign their webhooks their own way and can't send `X-Relay-Secret`. Set `"signature_scheme"` beside `"signing_secret"` on the trigger and Relay checks that vendor's signature instead (REQ-469, D-1540).

- **Set up.** Copy the webhook secret the vendor shows (GitHub: the secret you typed; Stripe: the endpoint's `whsec_…` signing secret; Zendesk: the webhook's signing secret; Intercom: the app's client secret) and store it as is with `PUT /secrets/{name}`. Point the vendor at `https://<api host>/hooks/{workflowId}` and set `"signing_secret": "{name}", "signature_scheme": "github"` (or `stripe`, `zendesk`, `intercom`). `trigger.secret` is still required but the vendor never sends it. In GitHub's webhook settings pick content type `application/json`; Relay refuses form-encoded bodies with 415.
- **Retries.** Add `"dedupe": true` (needs `RELAY_TRIGGER_IDEMPOTENCY`). Stripe and Intercom retries replay by event id, even if the vendor changed an attempt count in the body. GitHub redeliveries replay when the bytes match. A Zendesk retry that carries a new signed timestamp has different signed bytes, so it starts a new run.
- **Replay.** GitHub and Intercom sign the body but no time, so anyone holding a copy of a delivery (a proxy log, a request bin) can post it again and the signature still passes. Keep `"dedupe": true` on those triggers: a repeat within 24 hours then replays the first run. Lint flags `webhook_replayable` when it's missing (D-1960). After 24 hours a copy starts a new run, so keep delivery logs private. Stripe and Zendesk refuse a timestamp more than 5 minutes off.
- **401 `webhook_signature_missing`** names the header the scheme needs; the vendor isn't signing or a proxy strips it. **403 `webhook_signature_invalid`** means the stored secret isn't the vendor's, a proxy changed the body, or (Stripe, Zendesk) the timestamp is more than 5 minutes off.
- **Rotate** as for Standard Webhooks: put the new secret as the next version, move the vendor, then revoke the old version.
- **400 on a manual trigger's `Idempotency-Key`.** Keys starting `github:`, `stripe:`, `zendesk:`, `intercom:`, `webhook-id:` or `email:` are Relay's own keys for verified deliveries and are refused (D-1794). A client sending such keys should pick another prefix; `Stripe:` or `my-stripe-` are fine.
- **Templates.** `templates/github_issue_triage`, `stripe_dispute_review` and `zendesk_ticket_triage` are ready-made workflows for these schemes (REQ-469 part two). For GitHub, subscribe the webhook to Issues events only. For Stripe, send `charge.dispute.created`. For Zendesk, make a ticket trigger with the condition "Ticket is Created" that notifies the webhook with the JSON body `{"ticket": {"id": "{{ticket.id}}", "subject": "{{ticket.title}}", "description": "{{ticket.description}}"}}`; without the condition every ticket update is triaged again.

## Sample capture

A builder user can catch one real request as a trigger sample without starting a run (REQ-336, D-1620). Turn on `RELAY_SAMPLE_CAPTURE=true` on the api (production only), after migration 0098.

- **Use.** `POST /workflows/{id}/sample-captures` with `{"name": "From Shopify"}` answers `path`, `/capture/<token>`, once. Point the sender at `https://<api host><path>` within ten minutes; its first JSON request is kept as the sample, and `GET /workflows/{id}/sample-captures/{captureId}` turns `captured`. Then point the sender back at `/hooks/{id}`.
- **404 at the capture address.** The ten minutes passed, the address was already used, or it was copied wrong; Relay can't tell you which, by design. Open a new session.
- **409 `sample_limit_reached`.** The workflow has 50 samples and pins; delete one and resend to the same address (it wasn't used).
- **429.** Capture addresses count against the same per-address limit as `/hooks` (`hook_ip`); a sender behind a proxy needs `RELAY_TRUSTED_PROXIES` set, or every sender shares one address.
- **Logs.** The request line shows `/capture/[Redacted]`; the token is in no log, trace or table. A token found elsewhere (a chat paste) is spent by sending it any JSON object.

## Google and GitHub sign-in

Multi-mode installs (REQ-722). These are people's own Google and GitHub accounts, apart from the install-wide OIDC sign-in below.

1. Google: in Google Cloud console, APIs & Services > Credentials, create an OAuth client ID of type Web application, with the authorised redirect URI `<RELAY_PUBLIC_URL>/auth/google/callback`. The consent screen needs only the `openid`, `email` and `profile` scopes.
2. GitHub: in GitHub, Settings > Developer settings > OAuth Apps, register an app with the homepage `<RELAY_PUBLIC_URL>` and the callback URL `<RELAY_PUBLIC_URL>/auth/github/callback`, then generate a client secret.
3. Set `RELAY_GOOGLE_CLIENT_ID` and `RELAY_GOOGLE_CLIENT_SECRET`, or `RELAY_GITHUB_CLIENT_ID` and `RELAY_GITHUB_CLIENT_SECRET` (each secret may come from `<NAME>_FILE`), with `RELAY_PUBLIC_URL` on https, and restart the api.

If a callback lands on `#/sign-in?error=sso_failed`, the flow cookie was missing or older than 10 minutes, or the redirect URI registered with the provider differs from the one above by even a trailing slash. `link_required` means the email can't be trusted to link on its own (TOTP is on, Relay never verified the account's email, or Google doesn't vouch for a non-Gmail, non-Workspace address): the person signs in as before and links from the account page, within 10 minutes of signing in (`reauth_required` otherwise). Provider Google sign-in can't run alongside `RELAY_OIDC_LOGIN` through Google; the api refuses to start. Rotate a client secret by setting the new one and restarting; flows in progress fail once and start again.

## OIDC sign-in

People sign in at the console, `https://<api host>/console/`. With either sign-in flag on, a tab that holds no token shows the sign-in page: "Sign in with SSO" when OIDC is on, the email, password and code form when local login is on, and "Use an API token instead" for the demo token or an API key. With both flags off, and always under graded, the console shows the token prompt, as v1 did.

Production can also sign people in through an OpenID Connect provider (REQ-211). Register Relay at the provider as a confidential web client with the authorization code flow, the redirect URI `https://<api host>/auth/oidc/callback` and the scopes `openid email profile`, then set on the api, under `RELAY_PROFILE=production`:

```sh
RELAY_OIDC_LOGIN=true
RELAY_OIDC_ISSUER=https://idp.example.com          # the issuer, exactly as its discovery document says
RELAY_OIDC_CLIENT_ID=relay
RELAY_OIDC_CLIENT_SECRET=<from the provider>
RELAY_OIDC_REDIRECT_URL=https://relay.example.com/auth/oidc/callback
```

The api refuses to start if one is missing, if the issuer or callback isn't https (plain http is allowed only for `localhost`, `127.0.0.1` or `[::1]`, for a provider on the same machine), even under `NODE_ENV=production`, so don't point a public api at a loopback issuer, or if the callback path is not `/auth/oidc/callback`. Local login can stay off; the two flags are independent and share the session settings above.

Relay requires a second factor at the provider (REQ-276). With `RELAY_OIDC_MFA=amr`, the default, the ID token must carry an `amr` claim that lists `mfa`, or methods from two factor groups (for example `pwd` and `otp`, or `hwk` and `pin`); a provider that sends no `amr` gets every sign-in refused as `mfa_required`. Most providers send it once MFA is on (Entra ID, Okta, Keycloak with a second-factor flow, Auth0 with MFA). If yours enforces MFA for every Relay user through its own policy but doesn't send `amr`, set `RELAY_OIDC_MFA=idp`: you then vouch for the second factor, so check the provider's policy covers the Relay client. Relay also sends `max_age` (`RELAY_OIDC_MAX_AGE_SECONDS`, by default `RELAY_SESSION_ABSOLUTE_HOURS` × 3600), so the provider asks again when its own sign-in is older, and refuses a token with no `auth_time` or an older one as `sso_failed`.

There is no sign-up. Create each person first, by email, as an SSO-only user (no password, no TOTP) or as a local user:

```sh
DATABASE_URL="$OWNER_DATABASE_URL" docker compose exec -T -e DATABASE_URL api \
  node dist/user-create.js --sso-only --email ops@example.com --name Ops --org-role owner --role owner
```

At their first sign-in the provider account is linked to that SSO-only user, only if the provider says the email is verified; from then on the link (the provider's issuer and `sub`) finds them and the email is not read again. Use a provider whose `email_verified` you trust, with a single-tenant issuer: one that marks addresses verified without checking them, or a multi-tenant issuer such as Entra ID's `/common` or `/organizations`, could link the wrong account at first sign-in. A local user (password and TOTP) is never linked by email, so the provider can't replace their second factor; to let one sign in through the provider too, link them by hand as the owner once you know their provider `sub`: `INSERT INTO user_identities (issuer, subject, user_id) VALUES ('<issuer>', '<sub>', '<usr_…>')`. To unlink, run `DELETE FROM user_identities WHERE user_id = '<usr_…>'` as the owner; an SSO-only user's next sign-in links again by email.

The browser lands on the console (`/console/`) signed in, or on its sign-in page (`/console/#/sign-in?error=…`), which says in words what went wrong. The request line logs the callback as `/auth/oidc/callback?[Redacted]`, since its query is the one-time code. The api logs each refusal as `oidc sign-in refused` with a `reason` and a `detail`:

| `error` | `reason` | What it means |
|---|---|---|
| `sso_unavailable` | `unavailable` | Discovery, the token endpoint or the provider's keys didn't answer within `RELAY_OIDC_TIMEOUT_MS`, or answered 5xx; `detail` names the cause. Check the issuer URL and egress to it; the next sign-in retries. Also any failure inside Relay mid-callback, such as a lost database, logged as `oidc sign-in failed` |
| `sso_failed` | `failed` | No or a stale flow cookie (more than ten minutes at the provider, or cookies blocked), a state, nonce or signature check failed, the code was used twice, the ID token has no `auth_time` or one older than `RELAY_OIDC_MAX_AGE_SECONDS`, the person cancelled at the provider, or they started a second sign-in in another tab, which replaces the first tab's flow. `detail` names the check |
| `mfa_required` | `mfa_required` | The ID token's `amr` shows one factor or none. Turn on MFA at the provider for that person, or, if the provider enforces it without sending `amr`, set `RELAY_OIDC_MFA=idp` |
| `no_account` | `no_account` | The account proved itself but no enabled user matches: no user with that email, the email isn't verified, the user is disabled, the user has local login (link by hand, above), or the user is already linked to another account at this provider |

### OIDC provider presets and group roles

`RELAY_OIDC_PRESET` fills in the issuer for the three providers most teams use (REQ-472, D-1492). Register Relay as a web app with the redirect URI above, then:

| Provider | Set | Notes |
|---|---|---|
| Google Workspace | `RELAY_OIDC_PRESET=google`, `RELAY_OIDC_HOSTED_DOMAIN=acme.example` | Google signs in any Google account, so set the Workspace domain: an account whose `hd` isn't it is `no_account`. Google ID tokens carry no groups and usually no `amr`, so enforce 2-Step Verification for the Workspace and set `RELAY_OIDC_MFA=idp` |
| Microsoft Entra ID | `RELAY_OIDC_PRESET=entra`, `RELAY_OIDC_TENANT=<directory (tenant) id>` | The issuer is `https://login.microsoftonline.com/<tenant id>/v2.0`; a domain name, multi-tenant issuers and the consumers tenant are refused. Add the `email` optional claim. For group roles, add the groups claim under Token configuration (it carries group object ids) or use app roles with `RELAY_OIDC_GROUPS_CLAIM=roles`. A person in more than 200 groups gets no `groups` claim from Entra (group overage), so their role stays as it is: use app roles or the groups-assigned-to-the-app option |
| Okta | `RELAY_OIDC_PRESET=okta`, `RELAY_OIDC_DOMAIN=acme.okta.com` | The org authorization server by default; set `RELAY_OIDC_ISSUER=https://acme.okta.com/oauth2/<id>` for a custom one. With group roles Relay asks for the `groups` scope; add a groups claim filter to the app |

**Group roles.** `RELAY_OIDC_GROUP_ROLES='{"relay-admins":"admin","relay-approvers":"approver"}'` makes the provider the source of each member's workspace role: at every sign-in it becomes the highest role their groups map to, and the change is an `members` audit row `role_set` with `via: oidc_groups`. No mapped group leaves the role as it is, so remove someone in Relay (or disable them) to take access away. Owners are never changed and groups never add a member: people are still created first, as above. A role changed in Settings lasts only until that person's next sign-in. A sign-in that is refused (for example `totp_enrolment_required` when the groups would make someone an admin who has no Relay TOTP) changes no role.

### Workspace invitations

In production, open **Settings → Admin → Access → Members and roles** as an owner or admin. Enter the invitee's email and role, then copy the one-time token from the result and send it privately. Relay does not send email. Reissuing an invitation invalidates the previous token for that address. The token expires 24 hours after issuance.

Invitations need `RELAY_OIDC_LOGIN` or `RELAY_SAML_LOGIN` (multi mode's org SSO and provider sign-in count too). With only local sign-in no one could accept, so creating one answers 409 `verified_sign_in_not_configured`, and the roster, role changes and removal still work. Add people with `user-access` instead.

The recipient needs a provisioned Relay account and an OIDC session whose provider asserted the matching verified email during sign-in. For a new invitee, create an SSO account with no workspace membership:

```sh
DATABASE_URL="$OWNER_DATABASE_URL" docker compose exec -T -e DATABASE_URL api \
  node dist/user-create.js --sso-only --no-workspace --email dev@example.com
```

The invitee gains workspace access when they redeem the invitation. Local sessions and OIDC sessions without the matching verified claim cannot redeem invites.

From a client using the invitee's session cookie, send `POST /workspace/invites/accept` with `Content-Type: application/json`, `x-relay-csrf: 1` and the body `{"token":"<invitation token>"}`. A successful response returns the new membership. An invalid, expired or already redeemed token returns 404. A session without the matching verified email returns 403. Reload the console after acceptance to use the new access.

For automation using an authorized owner or admin session, use `GET /workspace/members`, `PATCH /workspace/members/{userId}` with `{"role":"editor"}`, `DELETE /workspace/members/{userId}`, or `POST /workspace/invites` with `{"email":"dev@example.com","role":"editor"}`. Include `x-relay-csrf: 1` for writes. Removing a member invalidates any invitation for their email. Only an owner can grant ownership, change an owner's role, remove an owner, or replace or invalidate an active owner invitation. The last owner cannot be demoted or removed, and neither can the last enabled owner: an owner whose account is disabled doesn't count, so enable or promote someone first. `user-access` refuses the same changes. **Member audit log** shows the changes.

## SAML sign-in

With `RELAY_SAML_LOGIN=true` (production profile) people sign in through a SAML 2.0 IdP, install-wide (REQ-737, D-2218). Set `RELAY_SAML_ENTRY_POINT` (the IdP's SSO URL for the HTTP-Redirect binding), `RELAY_SAML_IDP_ISSUER` (its entity id) and `RELAY_SAML_IDP_CERT` (its signing certificate in PEM; put the old and the new one in during a rollover), plus `RELAY_PUBLIC_URL`. At the IdP, register Relay with the metadata at `<RELAY_PUBLIC_URL>/auth/saml/metadata`: entity id `<RELAY_PUBLIC_URL>/auth/saml/metadata` (or `RELAY_SAML_SP_ENTITY_ID`), ACS `<RELAY_PUBLIC_URL>/auth/saml/acs` (HTTP-POST), signed assertions, and an `email` attribute (or name it in `RELAY_SAML_EMAIL_ATTRIBUTE`). Only SP-initiated sign-in works: start from the console's Sign in with SAML, not the IdP's app tile. Send a persistent (or otherwise stable) NameID: a transient one is refused, since the account it links would change at every sign-in. The email attribute links accounts on first sign-in, so it must be one people can't edit at the IdP; when `RELAY_SAML_EMAIL_ATTRIBUTE` is set, only that attribute is read.

The rules for who gets in are OIDC's (above): a user is linked by email on first sign-in, never created, never linked when they have a local password. MFA comes from the AuthnContextClassRef, or Entra ID's `authnmethodsreferences` attribute (add the claim in the enterprise app's attributes): if the IdP sends a value that isn't in the built-in list (REFEDS MFA, Entra `multipleauthn`, the SAML two-factor classes), list yours in `RELAY_SAML_MFA_CONTEXTS`, or set `RELAY_SAML_MFA=idp` when the IdP enforces MFA for every Relay user. Refusals land on the sign-in page with the same `error` values as OIDC; the api logs `oidc sign-in refused` with the check in `detail` (for example `SAML response refused: ...` for a signature, audience, issuer, time or InResponseTo failure, or a replayed response).

**An org's own SAML IdP (REQ-737 part two, D-2219).** In multi mode with `RELAY_ORG_SSO` on and `RELAY_PUBLIC_URL` set, an org owner can set a SAML IdP instead of an OIDC provider: `PUT /orgs/<slug>/sso` with `{"protocol": "saml", "entry_point": "<IdP SSO URL>", "idp_issuer": "<IdP entity ID>", "idp_certs": "<PEM>", "join_role": "viewer"}`. `RELAY_SAML_LOGIN` isn't needed: that one is the install's own IdP. `GET /orgs/<slug>/sso` shows `saml_sp`, the entity ID (`<RELAY_PUBLIC_URL>/auth/sso/saml/<org id>`) and ACS URL (`<RELAY_PUBLIC_URL>/auth/sso/saml/acs`, HTTP-POST) to give the IdP; each org has its own entity ID, so an assertion made for another org (or for the install) fails the audience check. Accounts are linked under `org-saml:<org id>:<hash of the entity ID>`, never the bare entity ID (which the owner types and nothing proves), so changing `idp_issuer` makes people's next sign-in match by email again. People start at the console's Sign in with SSO with their work email, as with OIDC, and the same rules apply: the email must be in a domain the org verified, an unknown email is created, a password user is linked only under enforcement. `mfa: "amr"` (default) wants the authentication context to show MFA, as `RELAY_SAML_MFA=context` with the built-in list; `"idp"` trusts the IdP. Moving back to OIDC needs the client secret again. `idp_certs` that don't parse answer 400; a refused sign-in logs `org sso sign-in refused` with the reason.

## Roles and grants

Every signed-in person acts in the workspace through one role (REQ-213): `viewer` reads, `approver` also approves and rejects, `editor` also creates, edits, publishes, triggers and cancels, `admin` also manages API keys, and `owner` holds what `admin` does. `user-create --role <role>` sets it when the person is created and defaults to `viewer`. Give the first person `--role owner`. Use the owner's database URL for operator role changes and per-workflow grants, one change per run:

```sh
DATABASE_URL="$OWNER_DATABASE_URL" docker compose exec -T -e DATABASE_URL api \
  node dist/user-access.js --email dev@example.com --role editor                      # set the workspace role
node dist/user-access.js --email dev@example.com --workflow wf_refunds --grant approver  # raise on one workflow
node dist/user-access.js --email dev@example.com --workflow wf_refunds --revoke          # take the grant back
node dist/user-access.js --email dev@example.com --remove                                # remove from the workspace
```

From a checkout, `pnpm --filter @relay/api user:access` takes the same flags. `--remove` also revokes any pending invitation for the person's email, as removal in the api does. A grant raises a member to `editor` or `approver` on that one workflow, its runs and its approvals; it never lowers their role and gives nothing workspace-wide. Each change applies at the person's next request, and they stay signed in. A person with no role gets 403 "You are not a member of this workspace" on platform routes. A verified invitee can still call the invitation acceptance endpoint. A 403 such as "The viewer role does not allow runs:trigger" means the role or a grant is missing, not a bug. The demo token and API keys are not affected by roles.

**Upgrading to migration 0009.** People created before it have no role, so after the migration each of them gets 403 on every route until given one. Give each existing person a role with `user-access --role` straight after migrating; the migration deliberately assigns none, since a default could hand out more than intended. Establish an `owner` when preparing a workspace. Once it has an owner, migration 0043 prevents demoting or removing its last owner.

**Who decided an approval (REQ-214).** Each decision records how it was made in `decided_via`: `demo_token`, `api_key` (with the key id in `decided_by`) or `session` (with the user id in `decided_by` and `decided_by_user_id`, and the role they held on that workflow in `decided_role`). Approve and reject accept an optional `{"comment": "…"}` of up to 1000 characters under production. To find what someone decided:

```sh
docker compose exec -T postgres psql -U relay -c \
  "SELECT id, status, decided_via, decided_by, decided_role, decided_at, comment FROM approvals WHERE decided_by_user_id = 'usr_…' ORDER BY decided_at DESC"
```

Set `RELAY_NO_SELF_APPROVAL=true` on the api to stop the person who started a run from deciding its approvals; they get 403 and someone else must decide. Only runs started from a signed-in session record a starter, so a run started with a key, the demo token or a webhook can be decided by anyone allowed. Rows decided before migration 0013 have no `decided_via`.

**Approval receipts (REQ-383).** With `RELAY_APPROVAL_RECEIPTS=true` on the api (production only), every approval shows `context_sha256`. A client that wants to decide only what it showed sends that value back as `Relay-Context-SHA256` on approve or reject; a 409 `approval_context_mismatch` means it holds the hash of another gate (a stale tab, a wrong id), so reload the approval and decide again. Slack, Teams and email decisions don't send it and are receipted with `context_verified: false`. To check a run's decisions, `GET /runs/<id>/approval-receipts`: `chain_consistent: false` with `broken_at: N` means link N was changed or removed after it was written, which the api can't do, so someone changed the table directly. A consistent chain can still be a whole rewritten tail; compare each `receipt_sha256` with the decision's audit row (`area = 'approvals'`, `summary->>'receipt_sha256'`). Turning the flag off stops new receipts and keeps the old ones; decisions made while it was off have no link, and the next one after it comes back links to the last receipt the run has.

**Require several approvers (REQ-287).** With `RELAY_APPROVAL_POLICIES=true` on the api (production only), set a gate's policy with `PUT /workflows/<id>/approval-policies/<node_id>` and `{"version": <current or 0>, "required_approvals": 2, "approver_user_ids": ["usr_…", "usr_…"]}`. Runs already started keep the version they started with. Until enough people approve, each approve answers with the approval still `pending`; `GET /approvals/<id>/votes` lists who has voted. A 409 on the policy write means someone else changed it: read `GET /workflows/<id>/approval-policies` and retry. Approvers must sign in: a key or the demo token can't vote. To ask each decider for answers, add `"form_schema"` to the policy (same grammar as `usage.input_schema`, root `{"type": "object"}`); approve and reject then need `{"form": {…}}`, a 422 names the field that fails, and the votes listing shows each decider's answers. Send `"form_schema": null` in a new version to drop the form. To stop gates waiting for good, set `"expires_after_seconds"` (60 to 2,592,000): within about 15 s of the wait running out the api rejects the gate as `approval-expiry` and the run ends `cancelled` with `approval_expired`. Runs already started keep the version they started with, so a new wait reaches new runs only.

**Check who a gate would ask (REQ-439).** Before a run waits on a new policy, ask `POST /workflows/<id>/approval-policies/<node_id>/preview` with `{}` (add `"input": {…}` to resolve an assignee path, and `"started_by_user_id"` to see the no-self-approval effect). `enough: false` means the gate can never pass as set: look at each person's `excluded` (`role` needs an approver role or a workflow grant, `disabled` needs the account back or another approver, `not_member` is a stale id) and fix the policy or the access first.

**Keep prompts in the registry (REQ-282).** With `RELAY_PROMPT_REGISTRY=true` on the api (production only), save a prompt with `POST /ai/prompts/<name>` and `{"body": "<text>"}`; the answer's `hash` is what an AI step names as `"prompt": {"$prompt": "<hash>"}`. Publishing copies that text into the workflow's new version, so saving a newer prompt version changes nothing that runs until the workflow is published again: point the step at the new hash and publish. Versions can't be edited or deleted. A publish refused with `invalid_prompt_ref` names the step whose hash this workspace doesn't have; list the versions with `GET /ai/prompts/<name>` and copy the hash again. Turning the flag off leaves published versions running with the text they froze, but a draft that still holds a reference can't be published until its prompt is written out in full. `invalid_prompt_ref` at `nodes` means the definition is over 1 MiB with its prompts frozen in: fewer steps should share one long prompt, or the prompt should be shorter. A reference whose stored text no longer hashes to it (a row changed outside the api, for example by a restore script) is refused like an unknown hash; save the text again and point the step at the new hash. A rollback copies the chosen version into the draft, so afterwards the draft holds that version's frozen text in place of its references; put the references back before the next publish if the step should follow the registry.

**Tune retries per step (REQ-584).** With `RELAY_RETRY_POLICIES=true` on the api and every worker (production only), set a step's policy with `PUT /workflows/<id>/retry-policies/<node_id>` and `{"version": <current or 0>, "max_attempts": 3, "base_ms": 1000, "cap_ms": 10000, "retry_on": ["upstream_timeout", "upstream_network"]}`. Turn the flag on for the workers first: the api won't start with it while a live worker lacks it, naming the workers. Runs already started keep the version they started with. A code left out of `retry_on` ends the run on its first failure, and `"retry_on": []` or `"max_attempts": 1` stops retries for that step; a 4xx or any other permanent failure is never retried, whatever the policy lists. A 409 means someone else changed the policy: read `GET /workflows/<id>/retry-policies` and retry. There is no delete. To go back to the worker-wide rule, turn the flag off on the api first, then on every worker, so the api's start guard never sees a worker without it (every step then retries by `HTTP_MAX_RETRIES`, `RETRY_BASE_MS` and `RETRY_CAP_MS` again at its next failure). A version copying those env values freezes them, so a later env change won't reach that step, and it only fits when they sit inside the policy bounds (at most 10 attempts, a base up to 60,000 ms, a cap up to 900,000 ms).

**Audit trail (REQ-215).** Every workflow create, edit and publish, manual trigger, cancel, approval decision, API key create and revoke, secret version add and revoke, each workspace key `secrets-rewrap` moves, and every `user-create` and `user-access` change writes one row to `audit_events` in the same transaction as the action. Under `production`, sign-ins and logouts write `area = 'auth'` rows too, and so do refused sign-ins, as the system with the account's user id as target when known and `account_ref` (the same 16-hex ref the `login_failed` log line has) in the summary. Refusals that name no account are sampled at 10 a minute per kind and api process; a row's `unsampled_before` counts the ones skipped before it, so `SELECT occurred_at, outcome, summary FROM audit_events WHERE area = 'auth' AND outcome <> 'success' ORDER BY occurred_at DESC` shows an attack's start and size, and the logs show every attempt. Refusal rows are written just after their answer, so two close attempts' rows can land in either order. A request's row carries its `x-request-id` and, with tracing on, its trace id, so a row leads to the log lines and the trace. To read the latest:

```sh
docker compose exec -T postgres psql -U relay -c \
  "SELECT occurred_at, actor_type, actor_id, channel, area, action, target_id, summary FROM audit_events ORDER BY occurred_at DESC LIMIT 50"
```

The worker seals finished rows into `audit_seals` every `AUDIT_SEAL_MS` (10 s). If unsealed rows grow old (`SELECT min(occurred_at) FROM audit_events WHERE tx_id >= (SELECT coalesce(max(tx_to), '0') FROM audit_seals)` more than a minute or two ago), look for `audit seal pass failed` in the worker log, or a transaction left open for a long time (`SELECT pid, xact_start, state FROM pg_stat_activity ORDER BY xact_start`): sealing waits for the oldest open transaction on the server and catches up once it ends. The worker also creates monthly partitions three months ahead; a row that lands in `audit_events_default` means that has failed for a month, and that month is then skipped (the row is safe, but retention can't drop it).

Retention drops whole months whose rows are all sealed. Run it as the purge role, keeping, for example, 13 months:

```sh
docker compose exec -T postgres psql -U relay -c "SET ROLE relay_purge; SELECT relay_audit_drop_partitions(13)"
```

It prints each partition it dropped. The seals stay, so the retired range is still on record. Nobody can edit or delete a single row through the api, worker or purge roles; the owner still can, and a sealed row changed by hand breaks its workspace's chain.

**Who decided what (REQ-371).** `GET /approvals/decisions?decider=...&outcome=rejected&from=...` lists decided approvals newest first; `GET /approvals/decisions/export` with the same filters downloads them as CSV. Over 10,000 matching rows is 422 `range_too_large`: narrow `from` and `to`. Each export leaves a `decisions_exported` audit row.

**Reading and checking the trail (REQ-215b).** Owners and admins can page it with `GET /audit-events` (filters: `from`, `to`, `actorType`, `actorId`, `area`, `action`, `targetType`, `targetId`, `channel`, `outcome`), export it with `GET /audit-events/export?format=csv` or `jsonl`, and check it with `GET /audit-events/verify?from=...&to=...`. If verify says `broken`, its `broken.seq` names the first seal whose rows no longer hash to it:
- `hash_mismatch` or `count_mismatch` means a row was changed or added after sealing, which only the owner role can do. Treat it as an incident and compare with a backup.
- `rows_missing` means rows were deleted after sealing. Seals at the start of the kept range that lost their oldest rows to retention are not an error: verify links them, skips rehashing them and counts them in `seals_retired`. That needs a seal written before the oldest kept month, so a fresh install never retires one.
- `pending` means the sealer hasn't reached those events yet. Check the worker is up and `AUDIT_SEAL_MS`.

A range of more than 100,000 events, or an export of more than 50,000, is refused with `range_too_large`: split it by `from` and `to`.

## Secrets from files

The demo token, `RELAY_OIDC_CLIENT_SECRET` and `AI_API_KEY` (api and worker) can each come from a file instead of the environment, as `RELAY_SECRETS_KEK_FILE` already does (REQ-276): set `RELAY_DEMO_TOKEN_FILE`, `RELAY_OIDC_CLIENT_SECRET_FILE` or `AI_API_KEY_FILE` to the path of a Docker or Kubernetes secret mount. One trailing newline is dropped. Setting a variable and its `_FILE` together, an unreadable file or an empty one stops the process at start with the variable named, never the value. The file is read once, at start, so a rotation still needs a restart.

## API keys without the demo token

Under `RELAY_PROFILE=production` the demo token is off by default (REQ-276, D-408): it is one shared secret with every power, including key, secret and audit management, so it would let a caller past MFA. `RELAY_DEMO_TOKEN` may then be left unset, and platform routes take API keys and signed-in sessions only. The api refuses to start if neither keys nor a sign-in is on.

With a sign-in on, an owner or admin creates keys in the console. With none, or for the first key, use the operator tool with the owner's database URL. It prints the key once and records the creation as the system on the `cli` channel:

```sh
DATABASE_URL="$OWNER_DATABASE_URL" docker compose exec -T -e DATABASE_URL api \
  node dist/key-create.js --name deploy --scope workflows:read,workflows:write,runs:read,runs:write --expires-in-days 90
```

Scopes are `workflows:read`, `workflows:write`, `runs:read`, `runs:write`, `approvals:read`, `approvals:decide` and `settings:manage`. No key can manage keys. From a checkout, `NODE_ENV=production pnpm --filter @relay/api key:create` takes the same flags; without `NODE_ENV=production` it makes an `rly_test_` key, which a production api refuses. The tool says on stderr which kind it made. To keep the demo token on for a trusted lab setup, set `RELAY_DEMO_TOKEN_DISABLED=false` and a `RELAY_DEMO_TOKEN` of at least 43 characters; graded always uses it.

## Hosted trial

The public demo (REQ-486, D-1454) is its own deployment: production profile, Mock AI, the seeded workflows, no provider keys and no real connections. Never turn it on in a deployment that holds real data: every visitor shares the default workspace, and only the `/demo` routes keep them to their own runs.

1. Know that webhooks are off. The pack's seeds publish their webhook secrets (`whsec_expense_774` and `whsec_triage_501` in `pack/data/seed_workflows.json`), so with the trial on the api answers every `POST /hooks/{id}` 404 before looking anything up (D-1457); a trial deployment can't take webhooks. Blocking `/hooks/` at a proxy too does no harm.
2. Set `RELAY_HOSTED_DEMO=true` on the api, with `RELAY_DEMO_TOKEN_DISABLED=true` and no API keys handed out, so the platform answers no one but the operator. Set `DATABASE_PURGE_URL` to a `relay_purge` login (see "Run retention"): the sweep erases through it, and without it the api logs `the hosted trial is on but DATABASE_PURGE_URL is not set` and keeps everything. Behind a proxy, set `RELAY_TRUSTED_PROXIES`, or every visitor counts against the proxy's address.
3. List what visitors may start in `RELAY_DEMO_WORKFLOWS` (default `wf_support_triage,wf_expense_approval,wf_slow_fulfillment`). An id that isn't published is left out of `GET /demo/workflows`.
4. Size the limits: `RELAY_DEMO_STARTS_PER_HOUR` (20 per visitor), `RELAY_DEMO_ACTIVE_RUNS` (50 queued or running demo runs in all; a run parked on an approval doesn't count), `RELAY_DEMO_VISITORS_PER_HOUR` (10 new visitors per address) and `RELAY_DEMO_VISITOR_HOURS` (24). The pool cap is the one that protects the workers; keep it under what they finish in a minute or two.
5. Check it: `curl -s -X POST https://demo.example.com/demo/visitors` answers a token; `curl -s -H "Authorization: Bearer <token>" https://demo.example.com/demo/workflows` lists the workflows; the same token on `/runs` is a 401.
6. Point people at `https://demo.example.com/console/#/try`, which needs no sign-in. To show "Try it" on the landing page, build the site image with `--build-arg RELAY_SITE_TRY_URL=https://demo.example.com/console/#/try`; without it the hero has no trial link.

A visitor's starts and decisions are audited as the system with the request id, and each run is linked to its visitor in `demo_runs`. To see who is using it:

```sh
docker compose exec -T postgres psql -U relay -c \
  "SELECT v.id, v.created_at, count(d.run_id) AS runs FROM demo_visitors v LEFT JOIN demo_runs d ON d.visitor_id = v.id GROUP BY v.id ORDER BY v.created_at DESC LIMIT 20"
```

The trial resets per visitor rather than at a fixed hour. Every `RELAY_DEMO_SWEEP_SECONDS` (300) each api takes up to 100 runs of visitors whose token has expired: it cancels the live ones (a run a worker holds ends at its next checkpoint), erases the finished ones through the purge login, and deletes a visitor once none of its runs are left. Each pass that did something leaves a `demo_sweep` audit row with the counts. To wipe everything at once instead, expire every visitor and let the next passes clear them:

```sh
docker compose exec -T postgres psql -U relay -c "UPDATE demo_visitors SET expires_at = now()"
```

The seeded workflows aren't reset: visitors can't change them.

With `RELAY_RECOVERY` on as well, a visitor can recover their own failed runs through `GET` and `POST /demo/runs/{runId}/recover` (REQ-585). The rules are the platform's (see "Recovering a failed run"). The child is linked to the visitor and counts against `RELAY_DEMO_ACTIVE_RUNS`. Leave `RELAY_RECOVERY` off to keep the trial without it.

### Deploy a trial on Render or Railway

`deploy/hosted-trial/` holds a Render Blueprint and Railway service configs for the layout above (D-1459): the api (with the console), one worker that migrates and seeds before it starts, a private service running the pack's mock world and mock model (`deploy/hosted-trial/mocks.Dockerfile`), and Postgres 16. Everything runs as the database's own login, so the api, the worker and the sweep share one connection string; give the trial its own database and nothing else.

Support triage is left out of `RELAY_DEMO_WORKFLOWS`: the mock model answers in prose, so its `classify` step fails `ai_output_invalid`. Expense approval and slow fulfillment run end to end. Add `wf_support_triage` back once the worker replays recorded answers (`AI_PROVIDER=recorded`, REQ-551).

**Render.**
1. New > Blueprint, pick the repository, and set the Blueprint path to `deploy/hosted-trial/render.yaml`. The worker's pre-deploy migration needs a paid instance type, as does the private service.
2. Render asks for `RELAY_TRUSTED_PROXIES`: the address range its proxy reaches the api from. Without the right range every visitor counts against one address and the trial closes after ten visitors an hour. Deploy once, start the trial from two networks, and read the `req.remoteAddress` of `POST /demo/visitors` in the api log: if both show the same private address, set that range (for example `10.0.0.0/8`) and redeploy.
3. Read the generated `RELAY_DEMO_TOKEN` in the api's environment: it is the operator's credential for the platform routes. Visitors never need it.
4. Check it as in step 5 above, against the api's `onrender.com` address, and open `/console/#/try`.

**Railway.**
1. Create a project with a Postgres database and three services from this repository, named `api`, `worker` and `mocks`. In each service's settings set the config file to `/deploy/hosted-trial/railway/<name>.json`.
2. Set the variables, using Railway's references for the addresses:

| Service | Variables |
|---|---|
| api | `RELAY_PROFILE=production`, `RELAY_HOSTED_DEMO=true`, `RELAY_DEMO_WORKFLOWS=wf_expense_approval,wf_slow_fulfillment`, `RELAY_API_PORT=8080`, `PORT=8080`, `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `DATABASE_PURGE_URL=${{Postgres.DATABASE_URL}}`, `RELAY_DEMO_TOKEN` (32 random bytes, base64), `RELAY_TRUSTED_PROXIES` (as on Render, step 2) |
| worker | `RELAY_PROFILE=production`, `RELAY_SEED_DEMO=true`, `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `AI_PROVIDER=mock`, `AI_MODEL=alpha-small`, `AI_API_KEY=mock-key`, `AI_BASE_URL=http://${{mocks.RAILWAY_PRIVATE_DOMAIN}}:9001/v1`, `MOCK_WORLD_URL=http://${{mocks.RAILWAY_PRIVATE_DOMAIN}}:9210`, `WORKER_LOOPBACK_TARGET=${{mocks.RAILWAY_PRIVATE_DOMAIN}}:9210` |
| mocks | none |

3. Generate a public domain for `api` only. If the worker logs connection errors to `mocks`, the project's private network is IPv6-only and the pack's servers listen on IPv4: use an environment with IPv4 private networking.

### Hosted showcase trial on Render

`deploy/hosted-trial/render-showcase.yaml` (D-1716) is the trial with the showcases: refund, triage and incident on the scripted demo model, the incident's pull request on the mock GitHub, Email outage and Recover on the Try page, plus the landing site. Render has no Docker socket, so the controller runs without a gate and the Try page has no Kill worker (D-1714); the local demo overlay keeps it.

| Service | Kind | Role |
|---|---|---|
| `relay-trial-edge` | web, public | Caddy: `/chaos/demo/*` to the controller's visitor routes, other `/chaos` paths 404, the rest to the api |
| `relay-trial-api` | private | the api and console; stores `GITHUB_TOKEN` before each deploy |
| `relay-trial-worker` | worker | migrates and seeds showcases before each deploy, then runs steps |
| `relay-trial-chaos` | private | visitor routes (8096), email relay (9211), scripted model (9212), mock GitHub (9213), order reset |
| `relay-trial-mocks` | private | the pack's mock world and mock model |
| `relay-trial-site` | web, public | the landing page |
| `relay-trial-db` | Postgres 16 | private network only |

1. New > Blueprint, pick the repository, set the Blueprint path to `deploy/hosted-trial/render-showcase.yaml`. Pick paid instance types: pre-deploy commands and private services need them. Leave `RELAY_SITE_URL` and `RELAY_SITE_TRY_URL` empty on the first deploy.
2. Wait for every service to go live. The api's pre-deploy step retries for up to five minutes while the worker's migration makes the tables; its log ends with `Stored GITHUB_TOKEN version 1.`, or `Kept GITHUB_TOKEN: …` on later deploys.
3. Open `https://<edge>.onrender.com/ready` (200), then `/console/#/try`: start the trial, run each showcase's sample, and on the refund showcase take email down and Recover the failed run.
4. Set the site's `RELAY_SITE_URL` to the site's own `https://<site>.onrender.com` and `RELAY_SITE_TRY_URL` to `https://<edge>.onrender.com/console/#/try`, then deploy the site again (both are build arguments). The hero now shows "Try it".
5. Check visitors are counted apart: start the trial from two networks and read the `req.remoteAddress` of `POST /demo/visitors` in the api log. The edge sends the api and the controller only the visitor's address, read right to left past Render's proxy. If both show the same address, Render's proxy isn't in the edge's trusted ranges (private ranges by default): set `RELAY_EDGE_TRUSTED_PROXIES` on the edge to its ranges, separated by spaces, and redeploy the edge.
6. `RELAY_DEMO_TOKEN` in the api's environment is the operator's credential for the platform routes. The controller's operator routes aren't reachable from outside.

To move the mock GitHub or change the token after the first deploy, start from a fresh database: the seeds and the stored token are insert-if-absent (D-1715).

### Hosted trial on a shared VPS

`deploy/hosted-trial/vps/` runs the same showcase trial on a VPS that already serves other things (D-1718). The trial is a guest there: project `relay-trial`, its own network, volume and Postgres, no published port except the edge on `127.0.0.1:18088`, a CPU and memory cap on every service (2.7 GB at the caps while running, 3.5 GB during the start-up migration, so give it about 4 GB free; `deploy.sh up` pulls images built on GitHub, so the host never builds unless asked to), and no Docker socket, so the Try page has no Kill worker. The host's reverse proxy keeps 80 and 443 and forwards the trial's domain to the edge.

1. Install Docker Engine with the Compose plugin, 2.24 or later (`docker compose version`). Point the trial's domain (for example `trial.example.com`) at the VPS with an A record. Make sure the images exist (see Hosted trial images below): the `trial-images` workflow has run on main, and its packages are public.
2. Clone the repository on the VPS and, from its root, run `bash deploy/hosted-trial/vps/deploy.sh up`. The first run writes the secrets to `~/.config/relay-trial/env` (mode 600; `RELAY_VPS_ENV` moves it), pulls the images, starts the stack and ends with `Trial is up`. Keep that file: the KEK in it unseals the stored token, and it holds the trial's own Postgres password (`RELAY_VPS_POSTGRES_PASSWORD`), which every `up` sets on the database. An env file from before that password gets one on the next run, and that `up` moves the existing volume to it (D-1964).
3. Add the domain to the host's proxy:
   - nginx: `deploy/hosted-trial/vps/proxy/nginx.conf`, then `certbot --nginx -d trial.example.com`.
   - Caddy: the site block in `proxy/Caddyfile`, then `caddy reload`.
   - Traefik on the host: `proxy/traefik.yml` in its file provider's directory.
   - A proxy that runs in a container (Traefik, Caddy, nginx proxy manager): it can't reach the host's loopback. Set `RELAY_VPS_PROXY_NETWORK` to its Docker network and `RELAY_VPS_DOMAIN` to the domain in the env file, and run `deploy.sh up` again. The edge joins that network as `relay-trial-edge:8088`, with Traefik labels for the domain.
4. Open `https://trial.example.com/console/#/try`, start the trial and run the showcases. Then check that visitors are counted apart, as for Render: from two networks, the api log's `req.remoteAddress` for `POST /demo/visitors` must differ (`deploy.sh logs | grep demo/visitors`). The same address twice means the edge stopped at a hop it doesn't trust: the proxy isn't passing the visitor in `X-Forwarded-For`, or a CDN sits in front of it (add the CDN's ranges to `RELAY_EDGE_TRUSTED_PROXIES` in the env file, quoted, separated by spaces, and run `deploy.sh up`; a host Caddy or Traefik must trust those ranges too, with Caddy's global `servers { trusted_proxies static ... }` or Traefik's `entryPoints.<name>.forwardedHeaders.trustedIPs`, or it replaces the header with the CDN's address).
5. Optional landing page: set `RELAY_VPS_SITE_URL` (the site's own https origin) and `RELAY_VPS_TRY_URL` (`https://trial.example.com/console/#/try`) in the env file, set the same two values as the repository variables `RELAY_TRIAL_SITE_URL` and `RELAY_TRIAL_TRY_URL` and run `trial-images` by hand from main (the page bakes them in at build time, and nothing checks that the two pairs agree), then run `deploy.sh up`, and point the site's domain at `127.0.0.1:18085` the same way.

`deploy.sh status` shows the services and the edge's `/ready`; `deploy.sh down` stops the trial and keeps the database. To update, `git pull` and `deploy.sh up`; each update leaves the old images dangling, and `docker image prune` frees them, along with any other stack's dangling images on the host; images pulled with `--tag` keep their tag, so remove those with `docker rmi`. Only the edge opts in to a Traefik that reads Docker labels. To start over, `deploy.sh down` and `docker volume rm relay-trial_pgdata`.

#### Demo account and add-ons on the VPS

**Deprecated (REQ-719, D-2196).** The separate account stack below keeps working until you cut over to the demo org on the shared multi-mode stack (next section); deleting it is a later change.

With `RELAY_VPS_ACCOUNT=true` in the env file (REQ-652, REQ-653, D-1974), `deploy.sh` also loads `compose.vps-account.yaml`:

- **The demo account.** A small Relay of its own in the same project: database `relay_account` on the trial's Postgres, `account-api`, one `account-worker`, `account-mock-world` and `account-chaos` (email relay, scripted model, mock GitHub), on the internal network `relay-trial_account`, which has no route out. Anyone with the shared login can build a workflow, so its worker can't reach the internet. The edge switches to `vps/edge-account.Caddyfile`: `/demo/*` and `/chaos/*` go to the trial as before, every other path to `account-api`, so the domain's `/console/` opens the sign-in page and `#/try` still works. About 1.5 GB more at the caps.
- **The add-ons.** Prism-lite runs with only its byok key and `PRISM_BYOK_ALLOWLIST`, on both networks; it is the one service that calls the internet, and only the allowlisted provider URLs. Both apis get `RELAY_BYOK` with the models in `RELAY_BYOK_MODELS`, so the Try page and the account's AI add-ons page offer the compiler and a gateway chat on the visitor's own key.

1. Add `RELAY_VPS_ACCOUNT=true` to the env file (a file from before it has no such line) and run `deploy.sh up`. The first run with it appends the account's settings: `RELAY_DEMO_ACCOUNT_EMAIL` (`demo@trial.example`; change it before the next `up` if you like), a 20-character `RELAY_DEMO_ACCOUNT_PASSWORD`, `PRISM_BYOK_KEY`, the models and the allowlist with its prices, and `PRISM_GATEWAY_PASSWORD` for Prism-lite's own `prism_gateway` database login (REQ-597), which every `up` sets. `up` makes the database, starts everything, and makes the account (editor, org member) when it doesn't exist, with the password on stdin. The password is only in the env file.
2. Give graders the email and the password. The account signs in without a code while it stays an editor (REQ-652); raising its role turns that off.
3. Run `deploy.sh install-reset` once. It adds a cron line (03:17 host time, logged to `reset.log` beside the env file) that runs `deploy.sh reset-account`: stop the account's services, drop and remake `relay_account`, migrate and seed it, start them with the images the last `up` pulled, and make the account again. Sessions end, so a grader signed in at that minute signs in again. Run it by hand to clean up at any time; the trial isn't touched.
4. Check the add-ons: on `#/try`, the add-ons panel lists the models; a call with a real key answers with the provider and cost. A model the allowlist doesn't price is refused by the gateway (403), so keep `RELAY_BYOK_MODELS` and `PRISM_BYOK_ALLOWLIST` in step and run `deploy.sh up` after changing either. Lower `RELAY_BYOK_CALLS_PER_HOUR` (20 per visitor and per address) if the host gets busy.

To turn it off, empty `RELAY_VPS_ACCOUNT` and run `deploy.sh up`; `--remove-orphans` stops the account's services and Prism-lite, and `relay_account` stays until you drop it.

#### Demo account as an org

REQ-719 (D-2195, D-2196) moves the demo account off its own stack and into an ordinary org, `org_trial` with workspace `ws_trial`, on the shared multi-mode stack (Multi mode, below). The anonymous Try page stays on the trial stack, since `RELAY_HOSTED_DEMO` is single mode only. The org runs on the free plan with the trial override (D-2195 lists each old limit and where it went); the operator console (REQ-780) shows it and can change it.

The shared stack's SSRF guard denies the stack's own mock world to every tenant (REQ-764). `compose.trial-org.yaml` sets the worker's `RELAY_ORG_EGRESS_ALLOW=org_trial=mock-world:9210,mock-github:9213` (REQ-719 part two, D-2324; the mock GitHub pair since part three), so the demo org's runs, and only those, reach it: the showcases' email (`notify`) and refund (`order_action`) steps work there, and the same step in any other org still fails `destination_blocked`. The value is an org id, `=`, then exact `host:port` pairs; set it in the env file only if `trial-org` runs with `--org`. The worker logs it at start as `ssrf_org_egress` on the `outbound http` line, and refuses to start if it names a database, model, mail, trace or metrics host, a metadata name or address, or a `RELAY_SSRF_DENY` entry. The exception covers the whole `host:port`, so the demo login can also reach the mock world's `/admin` routes (reset, failure injection), as on the account stack: if a visitor breaks the showcases that way, `POST /admin/reset` on the mock world puts them back.

The demo org's model and GitHub steps (REQ-719 part three, D-2710, D-2711): `compose.trial-org.yaml` runs `trial-chaos`, the chaos controller with its scripted model (port 9212) and mock GitHub (9213, network alias `mock-github`) turned on and no gate, email relay or order reset, as `account-chaos` is for the account stack; its own port (8096) still serves behind `RELAY_CHAOS_TOKEN`, with no published port. The worker's `RELAY_ORG_AI_BASE_URL=org_trial=http://trial-chaos:9212/v1` sends the demo org's model steps there and every other org's to the stack's own model; `RELAY_ORG_EGRESS_ALLOW` adds `mock-github:9213`; and `trial-secrets` stores `GITHUB_TOKEN` in `ws_trial` (`secret-put --workspace ws_trial --if-absent`) as `Bearer` plus `RELAY_DEMO_GITHUB_TOKEN`, the token the mock GitHub answers. The worker logs `per-org model routing` with `ai_org_routes` at start. The mock GitHub's ledger connects as `relay_demo_mock_login`, which the operator creates once (Database roles, "Demo mock GitHub ledger login"); an env file from before #1274 must add `RELAY_DEMO_LEDGER_DB_PASSWORD`. An env file from before this change that sets `RELAY_ORG_EGRESS_ALLOW` must add `mock-github:9213` to it. To rotate `RELAY_DEMO_GITHUB_TOKEN`, change it in the env file and run `... run --rm trial-secrets node dist/secret-put.js --name GITHUB_TOKEN --workspace ws_trial` once (no `--if-absent`), then restart `trial-chaos`. If a showcase's AI step fails `422` with "the scripted demo model only answers the showcase samples", the step's prompt has drifted from its template's samples, as on the account stack. Before cutting over, check the gaps that remain: the console needs the org switcher's `/me/orgs` (REQ-731) to pick `ws_trial` by itself, and the limits are recorded but only enforced once REQ-752 lands.

1. Copy `deploy/hosted-trial/trial-org.env.example` outside the checkout (mode 600) and fill it: the multi-mode values, then `RELAY_DEMO_ACCOUNT_EMAIL` and `RELAY_DEMO_ACCOUNT_PASSWORD` (reuse the old env file's pair so graders keep their login), `RELAY_CHAOS_TOKEN` and `RELAY_DEMO_GITHUB_TOKEN` (fresh random values; `openssl rand -hex 24` each), and `RELAY_DEMO_LEDGER_DB_PASSWORD` (`openssl rand -hex 16`). On a database with no `relay_demo_mock_login` yet, run migrate alone and create that login before step 2 (Database roles, "Demo mock GitHub ledger login"), or `trial-chaos` and the worker that waits on it don't come up.
2. Start the stack with `vps/compose.vps-org-stack.yaml` over it, which, as `compose.vps.yaml` does for the trial, publishes no host port and runs the GHCR images the trial runs instead of building on the VPS (D-1845). Take the image names and tag from the file the last pulling `deploy.sh up` wrote, so both stacks run one commit; compose refuses to start without them:
   ```sh
   set -a; . ~/.config/relay-trial/deployed-images; set +a
   docker compose -p relay-multi -f compose.yaml -f compose.multi.yaml \
     -f deploy/hosted-trial/compose.trial-org.yaml -f deploy/hosted-trial/vps/compose.vps-org-stack.yaml \
     --env-file <env file> up -d --wait --no-build
   ```
   The stack makes the network the trial edge reaches its api on, `relay-trial-org`, with the fixed subnet `172.31.219.0/24` (`RELAY_TRIAL_ORG_SUBNET` in the env file changes it, if that range is taken on the host), and the api trusts `X-Forwarded-For` from that subnet only. The trial's edge overwrites the header with the visitor's address (`header_up X-Forwarded-For {client_ip}` in `edge-account.Caddyfile`). Anything else you attach to `relay-trial-org`, or any other proxy you put in front of this api, must overwrite `X-Forwarded-For` the same way, never append to it, or a visitor can pick the address the sign-in lockout and rate limits count.
   `trial-org` runs after `migrate` on every start and logs `trial org ready` with what it made (`created` or `existing`, and the seeds inserted). Run it again at any time with `... run --rm trial-org` (the same files and env); it adds only what is missing. After each trial `deploy.sh up`, run step 2 again to move this stack to the same images.
3. Make the shared login once, an editor and org member, with the password on stdin and the owner's login (the api's own role can't make users):
   ```sh
   printf '%s\n' "$RELAY_DEMO_ACCOUNT_PASSWORD" | docker compose -p relay-multi -f compose.yaml \
     -f compose.multi.yaml -f deploy/hosted-trial/compose.trial-org.yaml \
     -f deploy/hosted-trial/vps/compose.vps-org-stack.yaml --env-file <env file> \
     run --rm -T --no-deps -e DATABASE_URL=postgres://relay:relay@postgres:5432/relay api \
     node dist/user-create.js --org org_trial --workspace ws_trial --email "$RELAY_DEMO_ACCOUNT_EMAIL" \
     --name "Demo account" --org-role member --role editor
   ```
   It refuses a workspace that doesn't exist or belongs to another org. Ignore the TOTP lines it prints: the shared login signs in on its password alone while it is admin or owner nowhere and is not a platform operator (D-2196).
4. Cut over: in the trial's env file, empty `RELAY_VPS_ACCOUNT` and set `RELAY_VPS_ORG_NETWORK=relay-trial-org`, then `deploy.sh up`. The edge now sends every path but `/demo/*` and `/chaos/*` to the multi api, and `--remove-orphans` stops the account's services; `relay_account` stays. `deploy.sh status` should show the edge's `/ready` answering. Removing the `relay-trial-reset` line (`crontab -e`) that `deploy.sh install-reset` added is optional: with the account off, `reset-account` exits at once with a message and changes nothing.
5. Check: sign in at `https://trial.example.com/console/` with the shared login, pick the demo workspace, and see the seven workflows; `#/try` still runs the showcases on the trial stack.

**Roll back:** empty `RELAY_VPS_ORG_NETWORK`, set `RELAY_VPS_ACCOUNT=true` again, and run `deploy.sh up` (and `install-reset`). The account stack comes back on its kept database; the demo org stays on the multi stack untouched.

**Later:** once the cut-over has run for a while, delete the account stack (`compose.vps-account.yaml`, its reset cron and `RELAY_VPS_ACCOUNT`). That is a separate change, not part of this one; until then the rollback above works.

#### Hosted trial images

The VPS has one CPU, so it pulls the trial's images instead of building them (D-1845). `.github/workflows/trial-images.yml` builds `ghcr.io/geopjinfo/relay-trial-api`, `-worker`, `-chaos`, `-prism-lite` and, when the `RELAY_TRIAL_SITE_URL` and `RELAY_TRIAL_TRY_URL` repository variables are set, `-site`, for amd64. It runs on each push to main that changes what the images or the trial's compose files hold, and by hand (Actions, trial-images, Run workflow). Each image is tagged `sha-<commit>`; for main, `trial` moves to that commit only after all of them are pushed. A run started by hand from another branch pushes its `sha-` tags only. `deploy.sh up` reads the commit from `relay-trial-api:trial` and pulls every image as `sha-<that commit>`, so the services always run one commit's images.

- **First run.** GHCR creates each package private. After the first run, open each `relay-trial-*` package under the account's Packages, Package settings, and set it to public; the images hold no secrets (every secret is in the VPS's env file). Until then `deploy.sh up` stops at `couldn't pull`. To keep them private instead, `docker login ghcr.io` on the VPS with a token that has only `read:packages`.
- **`this checkout changed the images since <commit>`.** The checkout is newer than the last `trial` build: the run for that push is still going, failed, or was cancelled by a newer push. Wait for it (Actions, trial-images), pass `--tag sha-<commit>` to run a build you choose, or `deploy.sh up --build` to build on the VPS, one image at a time, which takes a few GB more while it runs and slows the host's other services.
- **`the images are from <commit>, which this checkout doesn't have`.** `git pull`, then `deploy.sh up`.
- **Roll back.** `deploy.sh up --tag sha-<older commit>` from a checkout of that commit. A tag named this way isn't checked against the checkout. Don't re-run an old trial-images run on GitHub to roll back: its tagging job would move `trial` back for every later deploy.
- **Other registry.** `RELAY_VPS_IMAGES` in the env file replaces `ghcr.io/geopjinfo/relay-trial` (the image names add `-api`, `-worker`, `-chaos`, `-site`).


## Limits

`RELAY_ENFORCE_LIMITS` (production only, on by default since REQ-276, REQ-234) enforces a workflow's `limits.max_ai_tokens`: once a run's AI tokens reach it, its next `ai` step fails `ai_token_cap` before calling the model, and the run ends `failed`. A run can pass the cap by at most one model call. The cap counts tokens of committed steps; a call cut off by a crash or a lost lease was still paid for at the provider. **Upgrading a production deploy from before REQ-276**, where the flag was off: the new default turns it on in both, so stop every worker, wait until `SELECT count(*) FROM worker_presence WHERE seen_at > now() - interval '60 seconds'` is 0 and no lease is held, start the new workers, then the new api; or set `RELAY_ENFORCE_LIMITS=false` on both for the rollout and turn it on later. Turn it on in the worker first and restart every worker, then the api (publish's warnings follow the api's setting): the api refuses to start with the flag on while a live worker doesn't enforce it, and names the workers. To see runs it stopped:

```sh
docker compose exec -T postgres psql -U relay -c \
  "SELECT id, workflow_id, ai_tokens_used, definition_snapshot->'limits'->'max_ai_tokens' AS cap FROM runs WHERE error->>'code' = 'ai_token_cap' ORDER BY finished_at DESC LIMIT 20"
```

With the flag on, the api also checks every `RELAY_LIMITS_SWEEP_SECONDS` (15) for runs past `limits.timeout_seconds` since they started, and runs still queued, never started, `RELAY_QUEUE_TTL_SECONDS` (86,400; 0 turns it off) after they were created. It cancels each through the normal cancel path with reason `run_timeout` or `queue_ttl_expired`: a run no worker holds ends at once and its pending approval closes; a running one ends at its worker's next checkpoint, so it can overrun by one call plus a sweep interval. Each one leaves an audit row with actor `system` and the reason in its summary, and runs the api ended count in `relay_runs_cancelled_by_api_total{via="limit"}`. A queue TTL firing on many runs at once means the workers are down or far behind: check `relay_queue_depth` and the workers before raising the TTL. To see them:

```sh
docker compose exec -T postgres psql -U relay -c \
  "SELECT id, workflow_id, cancel_reason, created_at, started_at, finished_at FROM runs WHERE cancel_reason IS NOT NULL ORDER BY cancel_requested_at DESC LIMIT 20"
```

## Rate limits

To copy settings between workspaces or keep them in review, export them with `GET /settings/export` (the workspace's own values; null means it inherits) and send the document back to `POST /settings/import` with `apply: false` to see what would change. Then send it again with `apply: true` and the `versions` the dry run answered: every change lands in one transaction or none does, each audited as `setting_changed` with `imported: true`. A 409 means someone changed a key since the dry run: diff again. An API key can import the limits only; a document that changes a session setting needs an admin session. Leave a key out of the document to leave it alone. From a shell, `relay settings export --out settings.yaml` and `relay settings import settings.yaml` (add `--apply` to write) do the same in YAML.

To see every limit in one place, `GET /settings/limits` (admin session or a `settings:manage` key) lists `hook_ip`, `hook_workflow`, `api_key`, `rate_window_seconds`, `max_ready_jobs` and `max_body_bytes` with the effective value, its source, the env variable that sets it, the flag that turns it on and `enforced`. A limit whose flag is off still shows the value it would use. `editable: false` on a rate limit means a write would change nothing: env sets it, the organization binds it, or the profile is graded.

Under `RELAY_PROFILE=production`, `RELAY_RATE_LIMITS` is on by default (REQ-260). Each fixed window of `RELAY_RATE_WINDOW_SECONDS` (60) allows `RELAY_RATE_HOOK_IP` (300) hooks per client address (an IPv6 address counts as its /64), `RELAY_RATE_HOOK_WORKFLOW` (600) accepted hooks per workflow (only requests with the right secret count), and `RELAY_RATE_API_KEY` (600) platform requests per API key. Over a limit is 429 `rate_limited` with `Retry-After`. With `RELAY_TENANCY=multi`, each signed-in user also gets `RELAY_RATE_SESSION` (1200) platform requests per window across all their sessions (REQ-787); a console that hits it waits out `Retry-After` and retries. It is an environment value only, so no workspace admin can raise it. The demo token, and console sessions in single mode, aren't limited. Also in multi mode, each org's keys and signed-in members share one bucket of its plan's `requests_per_window` (free 1,200, team 6,000), or `RELAY_RATE_ORG` (6000) when the plan sets none (REQ-756); a refusal logs `rate_limited` with reason `org`. A key's limit defaults to the plan's `api_key_requests_per_window`, but `RELAY_RATE_API_KEY` pins every key on the install when set, plans included, so leave it unset in multi mode to let plans decide. The platform operator can set either value for one org over its plan with `PUT /operator/orgs/{orgId}/limits` (REQ-780); null there sends the org back to the install's default. A plan change or an override reaches each api process within 5 seconds.

For a running production API, use an owner or admin session or a key with `settings:manage` to read and write runtime limits (see [Admin API](#admin-api)). The quota keys are `hook_ip`, `hook_workflow`, and `api_key`. If you get 409, read the current version before retrying. Each successful write records the editor, timestamp, and stored before/after values. Quota changes apply on the writing replica immediately and on other replicas within five seconds while rate limiting is enabled.

Check `source` in the response. An explicit quota env variable wins even after a database write. To use the stored value, remove the env override and restart the API. The rate window and profile may only be set at startup.

Behind a proxy, set `RELAY_TRUSTED_PROXIES` (see below) first: without it every hook seems to come from the proxy, and they all share one address's limit.

Watch `relay_rate_limited_total{scope}`. A steady `hook_workflow` count means a sender with the secret is sending more than the workflow's limit: raise it if the traffic is real, or rotate the secret if it leaked. A high `hook_ip` count is one client, or one IPv6 /64, flooding: block it at the proxy. To see the hottest buckets now:

```sh
docker compose exec -T postgres psql -U relay -c \
  "SELECT scope, hits, window_started_at FROM rate_limit_buckets ORDER BY hits DESC LIMIT 20"
```

The ids are hashed, so a row doesn't name the address, workflow or key. To check one, hash `scope:id` the way the api does: `printf '%s' 'api_key:key_abc123' | sha256sum` (an IPv6 client's id is its /64, such as `hook_ip:2001:db8:1:2::/64`), then match `encode(bucket_sha256, 'hex')`. To lift a limit early, delete that row; truncating the table forgives everyone. The table is UNLOGGED, so a Postgres crash empties it.

### Rate limits on Redis

With `RELAY_ADAPTERS=redis` and `RELAY_REDIS_URL` (REQ-587), the buckets live on a Redis-compatible server instead of `rate_limit_buckets`. Locally, `RELAY_PROFILE=production RELAY_ADAPTERS=redis docker compose --profile scale up -d` starts Valkey beside the api. A bucket's key is `relay:rl:` plus the same SHA-256 of `scope:id`, in hex, so `docker compose exec valkey valkey-cli --scan --pattern 'relay:rl:*'` lists them, `TTL` shows the window left, and `DEL` lifts one limit early.

When Redis is down or slow, each check counts in Postgres instead, so limits stay on. Watch `relay_adapter_fallbacks_total{port="rate_limit"}` and the warning `rate limit check fell back to Postgres`. A steady count means the api can't reach Redis: check the URL, the password and the network. Nothing needs doing when Redis comes back, because the api retries it every second. Valkey keeps nothing on disk, so a restart forgives everyone.

With `RELAY_EVENT_STREAM` on too (REQ-587a), one api replica holds `relay:events:leader` and publishes the run feed on `relay:events:feed`; `GET relay:events:leader` names it. The others answer `GET /events` from what they heard. A rising `relay_adapter_fallbacks_total{port="event_bus"}` means replicas read Postgres instead: expected for a moment after a restart or a lease handover, worth checking if it climbs steadily, since then no replica is publishing (look for `event feed tail failed` warnings) or messages are being lost. Give Redis a password or ACL user and keep it on a private network: whoever can publish on `relay:events:feed` can show streams a fake run event, or stall them until they reconnect.

### Scale benchmark

`pnpm bench:scale` (REQ-588) measures a whole stack per arm: it brings up the `relay-bench` project on the core ports (5432, 8080, 8081, 9210), so stop the dev stack first, and it takes 25 to 40 minutes for the default 1, 3 and 10 workers on both adapter sets. Build the images first (`docker compose build`). `--streams 0` measures throughput alone; the default also holds 5,000 event streams. Add `--out file.json` and record the run in EXPERIMENTS.md next to E-024. Every arm, including one that fails, removes its stack unless `--keep` is given, and a failed arm is listed with its reason.

### Retention benchmark

`pnpm bench:retention` (REQ-589) starts its own Postgres container on a free local port, so it needs Docker but no stack. Per size it seeds, purges and removes the container, also on an error or Ctrl-C. The default 1M and 5M steps take about 15 minutes; `--steps 20000` is a quick check. Run nothing else meanwhile, since CPU skews the latency numbers. Add `--out file.json` (written after each size) and record the run next to E-028. If a busy workspace's purge falls behind, raise `RELAY_PURGE_BATCH` or lower `RELAY_PURGE_EVERY_SECONDS` first. Old finished runs piling up is the sign: one pass deletes at most 20 batches.

## Adapters (Postgres or Redis)

The event feed, job wake, rate limiter, cache and object store sit behind ports ([ADR-0007](adr/0007-runtime-ports.md)). Postgres serves all of them by default, and under the graded profile it is the only choice. With `RELAY_PROFILE=production`, `RELAY_ADAPTERS=redis` and `RELAY_REDIS_URL` (or `RELAY_REDIS_URL_FILE`) move two of them to a Redis-compatible server:

| Port | On Redis | Falls back to Postgres when |
|---|---|---|
| Rate limiter (REQ-587) | one Lua fixed window per check, keyed by a SHA-256 of `scope:id` | a check fails or takes over 250 ms; Redis is then skipped for 1 s |
| Event feed fan-out (REQ-587a, needs `RELAY_EVENT_STREAM`) | one replica holds `relay:events:leader`, tails the Postgres feed and publishes on `relay:events:feed` | a replica sees a gap, a quiet channel, a lost subscription or a message that isn't an exact run event |

Job wake, the cache and the object store stay on their Postgres or in-process adapters. The queue, leases, checkpoints and every durable write stay in Postgres whatever the setting.

1. Start a server reachable only on the private network, with a password or ACL. Locally, `docker compose --profile scale up -d valkey` runs Valkey unpublished with no persistence.
2. Set `RELAY_ADAPTERS=redis` and the URL on every api replica, then restart them one at a time. The api starts even while Redis is down and uses it once it answers.
3. Watch `relay_adapter_fallbacks_total{port="rate_limit"}` and `{port="event_bus"}`. A few during a deploy or a saturated moment are expected (E-024 saw 44 to 51 in arms with a saturated host). A steady climb means the replicas can't reach Redis: check the URL and the password, and that the server answers (`docker compose exec valkey valkey-cli ping` locally). The api logs `rate limit check fell back to Postgres` with the cause.
4. To go back, set `RELAY_ADAPTERS=postgres` and restart the replicas. Counts restart from the Postgres buckets, so a client can get one extra window during the switch.

On one 4 vCPU host Redis bought no throughput (E-024). Keep Postgres unless a multi-host deployment measures a gain.

## Queue admission

Under `RELAY_PROFILE=production`, `RELAY_QUEUE_ADMISSION` is on by default (REQ-261, D-400). While `RELAY_MAX_READY_JOBS` (10,000) or more jobs are `ready` and due, a manual trigger, webhook or re-run gets 503 `queue_full` with `Retry-After: 30` and starts nothing. Idempotency-Key and webhook-id replays still answer, and schedules still fire.

Watch `relay_queue_full_total{trigger_type}`. Any count means workers are behind: check the worker count and the worker's `relay_queue_depth{state="ready"}` (or the query below), then add workers or find what slows them, such as a slow upstream. Lower the cap if schedule-to-start latency at that depth is already too high for you; raise it only if workers drain bursts quickly. The cap bounds the wait: a run admitted at the cap waits about `RELAY_MAX_READY_JOBS` ÷ the rate workers complete runs, so pick the cap as the longest wait you accept times that rate. In E-013, a cap of 300 against 13.4 runs a second held schedule-to-start p95 at 22.7 s with triggers at twice the sustained rate (24 against 12 runs a second), where without a cap it kept growing.

```sh
docker compose exec -T postgres psql -U relay -c \
  "SELECT count(*) FROM jobs WHERE state = 'ready'
     AND run_at + priority_ms * interval '1 millisecond' <= now()"
```

This counts every workspace; admission counts the caller's own workspace (one today).

## Intake hold

Off by default (REQ-385, D-1699). Use it when a workflow's downstream is broken (a vendor outage, a bad deploy) and dropping or failing its new work is worse than letting it wait. Set `RELAY_INTAKE_HOLD=true` on every api replica first: a replica without it still inserts runs as ready, so a hold placed while one runs leaks runs past it. Workers need nothing.

**Hold.** `PUT /workflows/{id}/intake-hold` with `{"reason": "vendor outage"}` (scope workflows:write). Triggers keep answering 202; every run that never started, and every run triggered from now on, waits with its job `parked` and unclaimed. Runs already started go on. `GET /workflows/{id}/intake-hold` shows the hold and how many runs wait. Held jobs show as `parked` in `relay_queue_depth`, beside approval pauses. Past `RELAY_MAX_HELD_RUNS` (10,000) waiting runs, manual triggers, hooks, re-runs and recoveries get 503 `queue_full` with `Retry-After: 300`; schedules, failure handlers and sub-workflow children keep queueing held. A sub-workflow child held here keeps its parent waiting until the parent's timeout cancels it.

**Release.** `DELETE /workflows/{id}/intake-hold`. Held runs go back to the queue oldest first, ahead of newer work, in transactions of 1,000, and each gets a full queue TTL from the release. A big release fills the workspace's ready queue, so queue admission may refuse other workflows' triggers while it drains: release when the downstream is healthy, and add workers first if the backlog is large. If a release fails part way, call DELETE again; it releases what is left even though the hold row is gone.

Placing or releasing briefly blocks that workflow's triggers and publishes (the workflow row is locked while the held jobs are updated). To see what waits across workflows:
```sql
SELECT r.workflow_id, count(*) FROM jobs j JOIN runs r ON r.id = j.run_id
 WHERE j.intake_held_at IS NOT NULL AND j.state = 'parked' GROUP BY 1;
```

To check a build before relying on it, run `pnpm drill:intake-hold` with `RELAY_DEMO_TOKEN` set and the local images built: it starts its own compose project, kills a worker while a held backlog waits, holds and releases 20 runs over two workers, and checks that no held run was claimed and nothing was sent twice.

**Turning it off.** Release every hold first, then wait until the released runs have started. With the flag off, a production api refuses to start while any hold, held run, or released run not yet started exists: nothing could release held runs, and the flag-off queue TTL counts from a run's creation, so it would cancel a released backlog at once.

## SLOs and alerts

Relay has three 30-day SLOs (REQ-273, D-332), recorded and alerted in Prometheus under the compose `observability` profile:

| SLO | SLI | Target | Error budget |
|---|---|---|---|
| Availability | Share of 15 s scrapes the api's metrics endpoint answers (`up{job="relay-api"}`) | 99.5% | about 3.6 hours a month |
| Request errors | Share of api requests answered without a 5xx | 99.5% | 0.5% of requests |
| Schedule-to-start | Share of claims within 2 s of the job being due | 95% | 5% of claims |

Start it beside the core stack (set `GRAFANA_ADMIN_PASSWORD` in `.env` first, or Grafana won't start; its user is `admin`). Alloy reads the Docker socket, which gives it control of the host's Docker, so run the profile only on a host where that's acceptable:

```sh
docker compose --profile observability up -d
open http://localhost:3000/d/relay-overview   # Grafana: SLOs, burn rates, api, queue, logs
open http://localhost:9090/alerts             # Prometheus: every rule and its state
open http://localhost:9093                    # Alertmanager: what fires, grouped, and what's inhibited
```

Each SLO has three burn-rate alerts (`Relay<Slo>BudgetBurn`, label `window`): a page when the last hour burns the budget 14.4 times too fast (and the last 5 minutes still do), a page at 6 times over 6 hours (and 30 minutes), and a ticket at the budget's own pace over 3 days (and 6 hours). At 14.4x the month's budget goes in about two days, at 6x in five; a ticket means it runs out before the month ends. The availability alerts wait until most of their long window has been scraped (30 minutes for the 1 h page, 3 hours for the 6 h page, a day for the ticket), so a freshly started Prometheus or a booting api doesn't page; Prometheus also starts scraping only once the api is healthy. What to do:

- **Availability.** The api process is down or its metrics port isn't answering. `RelayApiDown` usually fires first. Check `docker compose ps api` and the api's last log lines (`{service="relay-api", level=~"error|fatal"}` in Grafana's Explore, or `docker compose logs api`).
- **Request errors.** The health and readiness probes aren't counted, so the compose healthcheck can't dilute an outage. Group the 5xx by route on the dashboard's "Requests by status" and "p95 latency by route". 503 `database_busy` or `database_unavailable` points at Postgres (see Postgres down, Database connections exhausted); 503 `queue_full` at Queue admission; a 500 has an `error` log line with the request id.
- **Schedule-to-start.** Workers are short or slow: see Queue backlog. `RelayWorkersShort` (p95 over 5 s) and `RelayQueueBackingUp` usually fire beside it.

The cause alerts each name their own section: `RelayNoWorkers` and `RelayApiDown` (page), `RelayReclaimStorm` (page, Lease churn), `RelayQueueBackingUp` and `RelayWorkersShort` (Queue backlog), `RelayRunsFailing` (Runs failing), `RelayModelOutputBreaking` (AI steps failing), `RelayDatabasePoolWaiting` (Database connections exhausted), and in multi mode `RelayNoisyNeighbour` (Noisy neighbour). Alerts show in Prometheus and Grafana; nothing routes them to a pager yet (no Alertmanager, D-332). The rules live in `ops/observability/prometheus/rules/`; after changing them run `pnpm obs:check` (promtool's config check and rule unit tests, Loki's and Alloy's validators), then `docker compose kill -s HUP prometheus` to reload.

### Alert routing

Prometheus sends every firing alert to Alertmanager (REQ-273, D-332), which groups them by alert and SLO and routes `severity: page` to the `page` receiver and everything else to `ticket`. A page on an SLO inhibits that SLO's ticket, and `RelayApiDown` inhibits the availability and request-error burns, so one outage is one notification. Both receivers start with no integration: nothing is sent anywhere until you add one.

To page someone, add an integration to the `page` receiver in `ops/observability/alertmanager/alertmanager.yml`, keeping its secret in a file, and mount that file read-only:

```yaml
receivers:
  - name: page
    webhook_configs:
      - url_file: /etc/alertmanager/secrets/page-webhook-url
        send_resolved: true
```

```yaml
# compose.yaml, under alertmanager.volumes
- ./secrets/page-webhook-url:/etc/alertmanager/secrets/page-webhook-url:ro
```

Then run `pnpm obs:check` (amtool checks the config and the routes) and `docker compose --profile observability up -d alertmanager`. To silence an alert during planned work, use the Silences page at 127.0.0.1:9093 with an end time; a silence outlives a restart because it's kept in the `alertmanager-data` volume.

**Logs.** Alloy ships every service's stdout in this compose project to Loki, labelled `compose_service` for every container and, for Relay's own lines, `service` and `level` (Loki adds its own `service_name`); ids stay in the line. Find a run's lines with `{service=~"relay-.*"} | json | run_id="run_..."`, or every line of a trace with `| json | trace_id="..."`. Loki deletes lines older than 7 days (`retention_period` in `ops/observability/loki/loki.yml`). Without the profile, Docker's own json-file logs stay capped at 30 MB a service (3 files of 10 MB). Prometheus keeps 35 days of metrics, enough for the 30-day SLO windows.

## Run priority

Off by default (REQ-265, D-404). Upgrade every worker before turning it on: the api refuses to start with `RELAY_PRIORITY=true` while a live worker lacks the `priority_credit` feature. A high run requires that feature, so an older worker (whose claim ignores the credit) never takes one; if you roll workers back while high runs are queued, those runs wait until an upgraded worker is back. To let some workflows jump a backlog, set `RELAY_PRIORITY=true` (refused under `graded`) and, if you want a head start other than 60 s, `RELAY_PRIORITY_OFFSET_SECONDS` (1 to 86,400). Then add `"priority": "high"` to those workflows' `trigger` and publish them; only runs started after that get the credit. A high run is claimed before normal runs that fell due up to the offset earlier, never before its own delay or retry wait ends.

Priority is a head start, not more capacity. If high runs still wait, the backlog is longer than the offset: add workers (see Queue backlog sizing) rather than raising the offset, because a larger offset lets more high work pass each normal run. To turn it off, unset the flag. Published versions that say `priority` keep running, without credit, but saving or publishing a definition that still has it fails validation until you remove the field. Jobs already queued keep their credit until their run ends.

## Concurrency keys

Off by default (REQ-264, D-1694). Turn it on for the workers first: set `RELAY_CONCURRENCY_KEYS=true` (refused under `graded`) on every worker and restart them, then on the api. The api refuses to start with the flag while a live worker lacks the `concurrency_keys` feature, and a keyed run requires that feature, so a worker without the keyed claim never takes one. Then add `"concurrency": {"key": "{{trigger.body.tenant_id}}", "limit": 3}` to a workflow's `trigger` and publish it; runs started after that carry the key. The key is any text plus `{{trigger.body...}}` paths; runs whose input lacks the path share the empty key.

A limit caps leases, not runs: a run in a delay or waiting for an approval holds no slot. To see a key's load: `SELECT concurrency_key, count(*) FILTER (WHERE state = 'leased') AS leased, count(*) FILTER (WHERE state = 'ready' AND run_at <= now()) AS waiting FROM jobs WHERE concurrency_key IS NOT NULL GROUP BY 1 ORDER BY 3 DESC;`. A key whose runs wait while workers idle is at its limit; raise the limit in the definition (new runs only) rather than adding workers. To check the limits held after an incident, run `pnpm drill:keys` against a scratch stack built from the release.

To turn it off, unset the flag on the api first, so new runs carry no key, and wait until that query returns no `ready` or `leased` rows; then unset it on the workers. A worker without the flag can't take a keyed run, so turning the workers off first leaves keyed runs waiting. Published versions that set `concurrency` keep running, unkeyed, but saving or publishing a definition that still has it fails validation until you remove the field.

Migration 0119 only adds two nullable columns and a `NOT VALID` check. On a large `jobs` table, apply it, then prebuild the index before 0120, as in Indexes on a large table: `CREATE INDEX CONCURRENTLY IF NOT EXISTS jobs_concurrency_leased_idx ON jobs (workspace_id, concurrency_key) INCLUDE (run_id, concurrency_limit) WHERE state = 'leased' AND concurrency_key IS NOT NULL;`. Without the prebuild, 0120's build blocks claims until it finishes.

With `RELAY_INTAKE_HOLD` on as well, a held run's job is parked with its key and limit, and a release hands it back as an ordinary keyed job (D-1764). A released job of a full key stays `ready` with `intake_released_at` set until its key has room, so `relay_intake_holds_exist()` keeps refusing an api start with the hold flag off until those jobs run, and their queue TTL counts from the release. Drain the key, or wait, before turning the hold flag off.

To see why one queued run isn't starting, read `GET /runs/{runId}/wait-reason` (scope `runs:read`, REQ-382). `waiting` names the key, its limit and how many of its runs hold a lease; null means the key has room, the run isn't due yet, it isn't keyed, it already holds a lease, or it is parked (an intake hold included), so look at worker capacity or the hold instead. Run detail shows the same as a chip beside the status.

## Fair claim

Off by default (REQ-742, D-2014, D-2015), for multi-tenant installs where one org's backlog must not hold up the others. Set `RELAY_FAIR_CLAIM=true` (refused under `graded`) on every worker and restart them; the api needs nothing. Optionally set `RELAY_FAIR_ORG_CAP` to the most live leases one org may hold; the cap is soft, so racing claims can pass it by a few. In multi mode each org is also held to its plan's `running_jobs` (REQ-744), with an operator override counting over the plan; the lower cap wins, and 0 stops the org's new claims. So does a `running_jobs` value the plan schema refuses (a string, a negative, a fraction, an object), which only a direct database edit can store: that org's runs wait with no error. To list every org held by an invalid cap: `SELECT org_id, v FROM (SELECT org_id, (limits || coalesce(limits_override, '{}')) -> 'running_jobs' AS v FROM org_plans) p WHERE CASE jsonb_typeof(v) WHEN 'number' THEN (v #>> '{}')::numeric < 0 OR (v #>> '{}')::numeric <> trunc((v #>> '{}')::numeric) WHEN 'null' THEN false ELSE v IS NOT NULL END;` Fix each through the operator limits override. Without the flag that plan limit is not enforced. A worker refuses to start with the flag and `RELAY_CONCURRENCY_KEYS`, or with `RELAY_CLAIM_BATCH` above 1. Until every worker has the flag, the ones without it still take the oldest job first. To turn it off, unset the flag and restart the workers.

What to expect (E-037, D-2022): under a 10,000-run flood from one org, another org's runs wait about 20 ms at p95 instead of the flood's whole drain time, and the flooding org's throughput drops by roughly 7% at 1 worker and 13% at 3. Check it on your own hardware with `pnpm drill:noisy-neighbour --profile production --claim fair --kill` against a scratch database: it prints both orgs' numbers and fails on any duplicated side effect after its kill -9.

## Throttle keys

Off by default (REQ-266, D-1697), and it needs concurrency keys on. Turn it on for the workers first: set `RELAY_THROTTLE_KEYS=true` next to `RELAY_CONCURRENCY_KEYS=true` (both refused under `graded`) on every worker and restart them, then on the api. Either process refuses to start with the throttle flag alone. A throttled run requires the `throttle_keys` feature, so a worker without both flags never takes one. Then add `"throttle": {"key": "{{trigger.body.customer_id}}", "limit": 10, "period_seconds": 60}` to a workflow's `trigger` and publish it; runs started after that carry it.

A throttle counts starts, not runs in flight: a run that started keeps going through delays, approvals and retries without being counted again. Runs over the limit stay queued and due until a window has room. To see a key's backlog and its current window: `SELECT throttle_key, count(*) AS waiting FROM jobs WHERE throttle_key IS NOT NULL AND state = 'ready' AND run_at <= now() GROUP BY 1 ORDER BY 2 DESC;` and `SELECT throttle_key, period_ms, window_start, starts FROM throttle_buckets WHERE window_end > now() ORDER BY starts DESC LIMIT 20;`.

Held jobs count as due work: they can trip `queue_full` admission (REQ-261) for the workspace and make the due-work gauge ask for workers that can't help. If a backlog sits behind a throttle, raise the limit or period in the definition (new runs only), not the worker count. Windows are fixed, so a key can start up to twice its limit across one window edge; pick a limit below the vendor's with that in mind.

To turn it off, unset the flag on the api first, so new runs carry no throttle, and wait until the first query returns nothing; then unset it on the workers. Only a throttled admission sweeps ended windows, so after turning it off the last windows stay in `throttle_buckets`; they are a few small rows and can be deleted by hand (`DELETE FROM throttle_buckets WHERE window_end < now();`). Migration 0121 adds three nullable columns, a `NOT VALID` check and the small `throttle_buckets` table, and 0122 validates the check without blocking claims; no prebuild is needed.

With `RELAY_INTAKE_HOLD` on as well, a held run's job is parked with its throttle and is admitted through its window once released (D-1766). A held run cancelled before release ends with its throttle columns still set and counts no start; nothing needs cleaning up.

## Tracing

Tracing is off by default and nothing graded needs it. `OTEL_ENABLED=true` on the api and every worker sends spans over OTLP/HTTP to `${OTEL_EXPORTER_OTLP_ENDPOINT}/v1/traces` (Jaeger under the compose `addons` profile). To send them to a hosted backend instead (REQ-274, D-330):

```sh
OTEL_ENABLED=true
OTEL_EXPORTER_OTLP_ENDPOINT=https://api.honeycomb.io
OTEL_EXPORTER_OTLP_HEADERS=x-honeycomb-team=<key>   # name=value pairs, comma separated, values percent-encoded
OTEL_TRACES_SAMPLER=parentbased_traceidratio
OTEL_TRACES_SAMPLER_ARG=0.1                          # keep one trace in ten
OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=prod
```

**Follow a run into the gateway (REQ-425).** Set `OTEL_ENABLED=true` on Prism-lite too (compose passes it through and points it at the same Jaeger). In Jaeger, open the worker's trace for the step: under `step.attempt` and its outbound call sits the gateway's `POST /v1/chat/completions`, with one `chat {model}` span per provider attempt (status, `prism.outcome`, token counts) and a `route step skipped` event for each step it passed over, an open breaker included. To go the other way, search Jaeger by the `relay.trace_id` tag, which is the run's `trace_id` from the logs; it is there only when the worker runs with `RELAY_AI_GATEWAY` on, which sends `X-Relay-Trace-Id`. The gateway samples every call whatever `OTEL_TRACES_SAMPLER` says, so sample at the worker or the backend, not by flag. A call refused as malformed or for its key (400 or 401) leaves no span; the request log still has a 401's row. The gateway validates only `OTEL_ENABLED` and `OTEL_EXPORTER_OTLP_ENDPOINT`; the exporter itself still reads `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_TIMEOUT` and `OTEL_BSP_*` as given, and `OTEL_PROPAGATORS` must stay unset (or include `tracecontext`) or spans stop joining the worker's trace. Set `OTEL_LOG_LEVEL=warn` to see export failures.

For Datadog, Grafana Cloud or Honeycomb, a preset builds the endpoint and auth header from one key instead (REQ-474, D-1770). Leave `OTEL_EXPORTER_OTLP_ENDPOINT` unset with a preset:

```sh
OTEL_ENABLED=true
RELAY_OTLP_PRESET=honeycomb            # or datadog, grafana
RELAY_OTLP_PRESET_KEY=<ingest key>     # Datadog API key, Honeycomb ingest key, Grafana access policy token
RELAY_OTLP_PRESET_REGION=eu            # Datadog: its site (datadoghq.eu, us3.datadoghq.com, ...); Honeycomb: us or eu
# Grafana Cloud only, from the stack's OpenTelemetry tile:
# RELAY_OTLP_PRESET_ENDPOINT=https://otlp-gateway-prod-eu-west-2.grafana.net/otlp
# RELAY_OTLP_PRESET_INSTANCE=123456
```

| Preset | Endpoint | Header |
|---|---|---|
| `datadog` | `https://otlp.<site>` (agentless intake) | `dd-api-key` |
| `honeycomb` | `https://api.honeycomb.io` or `https://api.eu1.honeycomb.io` | `x-honeycomb-team` |
| `grafana` | `RELAY_OTLP_PRESET_ENDPOINT` | `Authorization: Basic base64(instance:token)` |

Extra `OTEL_EXPORTER_OTLP_HEADERS` still go out (a Honeycomb Classic `x-honeycomb-dataset`), but one that repeats the preset's own header is refused, as is a preset variable it doesn't read. The SDK still adds `OTEL_EXPORTER_OTLP_TRACES_HEADERS` from the environment on its own, so remove any left over from an internal collector before pointing a preset at a vendor. Keep `RELAY_OTLP_PRESET_KEY` in the secret store too.

Treat `OTEL_EXPORTER_OTLP_HEADERS` as a secret: put it in the secret store the deployment uses, not in compose files. It is never logged, and a malformed value stops the process at start naming the variable without quoting it. A sampler arg with a sampler that isn't a ratio one is refused too, and these checks run even with tracing off, so remove stray `OTEL_*` lines rather than leaving them half set.

What a trace holds: the api request span, `run.trigger`, each claim's `worker.claim` (linked to the trigger, not parented), one `step.attempt` per attempt, `ai.complete`, outbound HTTP calls (origin only; each sends its `traceparent`) and, since REQ-274, one client span per database statement inside any of those, named like `SELECT runs` or `COMMIT`. No span holds SQL text, a parameter, a payload or an error message; a failed statement shows its SQLSTATE (for example `40001` or `55P03`). The worker's idle polls make no spans.

Each `ai.complete` span carries the OpenTelemetry GenAI attributes: `gen_ai.provider.name`, the requested and answering model, temperature, max tokens, finish reasons and token counts (REQ-377). To see what the model was sent and said, set `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true` on the worker; it needs `OTEL_ENABLED=true` and the production profile. The prompts then live in the tracing backend under its retention and access rules, not Relay's, so turn it on for a debugging window rather than leaving it on. Eval cases and an agent step's tool results are captured as sent, and a workflow's redaction rules (REQ-571) cover only what its `ai` steps render. Each message is cut to 8,192 code points.

If spans stop arriving, look for `trace flush incomplete` at shutdown and for 401 or 403 answers at the collector (a wrong header). An export that fails never fails a request or a step.

## Error reporting

Off by default (REQ-474, D-1772). Set `SENTRY_DSN` on the api and every worker to send errors to a Sentry project; `SENTRY_ENVIRONMENT` names the environment and defaults to the profile:

```sh
SENTRY_DSN=https://<key>@o0.ingest.sentry.io/<project id>   # a secret: keep it in the secret store
SENTRY_ENVIRONMENT=prod
```

What gets sent: every error or fatal log line that has an error object (`unhandled error`, `claim failed`, `checkpoint failed on a database error`, and so on), as one event named by the log message. An event carries the error's type and stack, the service, and the line's `run_id`, `step_seq`, `trace_id`, `request_id`, `worker_id`, `component` and `error_code` as tags, so you can jump from an event to the run and its logs. The error's own message shows as `[Redacted]`, because it can quote a payload value; read it in the logs by `request_id` or `run_id`. Nothing else leaves: no request, header, cookie, user, breadcrumb or local variable.

Console errors come the same way: the console posts a render error's or an unhandled rejection's type and stack lines (never its message) to the api, which sends them as service `relay-console`, so turning on `SENTRY_DSN` on the api covers the console too. Console reports get their own 10 a minute per api process, so a page stuck in an error loop can't use up the api's 30. Their `request_id` tag is the report's own request, not the call that failed; for an api error, the console's error banner shows that call's request id. Its bundles are minified and no source maps are uploaded, so console frames point into the built files. Admin > System shows whether traces and error reports are on for the api that answered.

Each process sends at most 30 events a minute and drops the rest, so a database outage doesn't use up the project's quota; the logs keep every line. A send that fails or times out (5 s) never fails a request or a step. At shutdown, and before exiting on a failed start, the api and worker wait up to 2 s for queued events, alongside the trace flush, and log `error report flush incomplete` if the wait ran out. A send that Sentry refused isn't retried or reported; check the project's stats if events seem missing.

## TLS and the reverse proxy

The api speaks plain HTTP. In production, put a reverse proxy in front of it to end TLS, and keep the api's port off the public network (REQ-269). Under `RELAY_PROFILE=production` the api sends `Strict-Transport-Security`, so once a browser has seen the site over HTTPS it refuses plain HTTP for a year. Only turn the profile on behind a working certificate.

A minimal Caddyfile, which gets and renews the certificate itself:

```
relay.example.com {
  reverse_proxy 127.0.0.1:8080
}
```

Then tell the api which address the proxy connects from, so it believes the proxy's `X-Forwarded-For` and `X-Forwarded-Proto` and nobody else's. Which address that is depends on where the api runs:

- The api runs on the host as a plain process (`node` on its built `main.js`): the proxy connects from `127.0.0.1`, so `RELAY_TRUSTED_PROXIES=127.0.0.1`.
- The api runs in a container and Caddy on the host reaches its published port: the connection arrives from the Docker bridge gateway, not from `127.0.0.1`. Find it with `docker network inspect <network> -f '{{range .IPAM.Config}}{{.Gateway}}{{end}}'` and list that address.
- Caddy runs as a container on the api's network: list that network's subnet (`{{.Subnet}}` in the same command), for example `RELAY_TRUSTED_PROXIES=172.18.0.0/16`.

Set it, with `RELAY_PROFILE=production`, in the api's own environment. The repo's compose file passes `RELAY_PROFILE` through from `.env` (default `graded`) but not `RELAY_TRUSTED_PROXIES`, and graded refuses `RELAY_TRUSTED_PROXIES`, so a production deploy sets both for the api service in its own compose override or env file. Without the list, every log line and security event shows the proxy's address as the client. Never list a range that untrusted clients can connect from, or they can forge their address; a `/0` range is refused at start.

Check it: `curl -sI https://relay.example.com/health` shows `strict-transport-security`, `x-frame-options: DENY` and `content-security-policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'` and `cache-control: no-store`. `/docs` answers 401 without a credential. Open it signed in to the console in the same browser, or fetch `/docs/json` with the demo token. Set `RELAY_DOCS_AUTH=false` to make it public again.

**Plain HTTP.** Caddy redirects `http://` to `https://` for every path by default. A browser only ever opens the console, so redirect that and refuse the rest, which keeps a client that sent a token over plain HTTP from being redirected with it silently:

```
{
  auto_https disable_redirects
}
relay.example.com {
  reverse_proxy 127.0.0.1:8080
}
http://relay.example.com {
  redir /console* https://relay.example.com{uri} 308
  respond 400
}
```

**Postgres on another host.** Everything above is one host, where the api, worker and Postgres talk over loopback or a Docker bridge. When Postgres runs elsewhere, turn TLS on there and add `?sslmode=verify-full&sslrootcert=/run/secrets/pg-ca.crt` to every `DATABASE_URL`, `DATABASE_PURGE_URL` and the owner's URL; node-postgres reads both parameters, so no code changes. Do the same for any other hop that leaves the host: the collector (`OTEL_EXPORTER_OTLP_ENDPOINT` over https) and Prism-lite.

**Outbound traffic.** The SSRF guard refuses private and reserved addresses, but any public host stays reachable from a workflow. To limit that to the services your workflows call, put the worker behind an egress firewall or forward proxy with an allowlist; Relay has no allowlist of its own (an accepted exception, REQ-276).

**Clocks and logs.** Log and audit times come from the host clock, so run NTP (chrony or systemd-timesyncd) on every host. Logs go to the container runtime's driver and stay on the host. To keep them where a host compromise can't edit them, set Docker's `journald` or `syslog` driver and forward to another host, or run a shipper such as Vector or Fluent Bit; that is the operator's service, not Relay's.

## Several api replicas

The api keeps nothing between requests that another replica needs (REQ-262, D-402), so run as many as you like behind one proxy, with no sticky sessions, next to any number of workers. Each replica needs the same environment (database, profile, flags, secrets KEK, OIDC settings) and its own `RELAY_API_PORT` and `API_METRICS_PORT` if they share a host. Migrations run once, from the migrate step, never from a replica.

With the Caddy from the previous section, list every replica and let Caddy skip one that isn't ready:

```
relay.example.com {
  reverse_proxy 127.0.0.1:8080 127.0.0.1:8081 {
    lb_policy round_robin
    health_uri /ready
  }
}
```

What changes with N replicas:

- **Event streams.** `RELAY_EVENTS_MAX_STREAMS` (500) and the 20 streams per caller are per process, so the deployment holds up to N times each. A client whose replica stops reconnects to another with `Last-Event-ID` and misses nothing within the 10,000-event replay cap; past it the client gets `reset` and refetches.
- **Bulk actions.** `RELAY_BULK_RATE_PER_SECOND` is per process: divide the rate you want by N.
- **Scheduler, bulk processor, limits sweeper.** Every replica runs them; claims keep them apart. Nothing to elect or pin.
- **Rate limits, login lockout, queue admission.** Counts are shared in Postgres. Rate limit quotas can be stored per workspace, with deployment-wide env overrides.
- **Auth audit sampling.** Up to 10 rows per kind per minute per replica. `relay_security_events_total` still counts every event.
- **Database connections and load.** Each replica opens up to `DATABASE_POOL_MAX`; keep N times that plus the workers' pools under Postgres's `max_connections` (see "Database connections exhausted"). Each replica also polls `run_events` while it has streams open, and runs the scheduler, bulk and change-feed polls, so idle database load grows with N.
- **Metrics.** Scrape every replica's `API_METRICS_PORT`. Sum counters such as `relay_security_events_total` across replicas, but take `max()` of gauges that count the whole database, such as `relay_approvals_pending`, which every replica reports.

To check a new replica: `curl -s http://127.0.0.1:8081/ready` answers 200, and a run triggered through one replica reads back through the other.

## Scale-determinism drill

Run REQ-641 from the repository root against an idle, disposable core Compose stack with the graded profile and the pack workflows published. Export the stack's `RELAY_DEMO_TOKEN` in the shell. The drill resets the mock world's ledger, idempotency cache and orders before each pass, and it writes runs to the stack's database. It needs Docker Compose and Python 3 on the host.

```sh
docker compose up -d --build --wait
pnpm drill:scale --seed 641 --runs 32 --timeout-ms 420000
```

Those flags show the defaults. `--runs` accepts 24–100 runs per pass. `--timeout-ms` sets the timeout for each wait for runs to succeed. The workload uses the pack's small auto-approved expense sample (`pay_102`) with distinct descriptions for each input. A 3 s mock latency keeps calls in flight for the seeded SIGKILL at three workers and for the SIGTERM drains at ten. A temporary Compose override sets the worker drain deadline to 500 ms so the drill exercises lease handback.

A passing line shows the common SHA-256 ledger hash, zero duplicates, one reclaim for each lease the killed worker held (a kill that finds no lease fails as a "missed injection", not as a reclaim regression), zero reclaims in the drain wave and how many observed leases returned to the ready queue. The drill checks the stopped workers' exit codes and reads `jobs` before restarting any worker. It reads the drain wave's `runs.reclaim_count` after completion. It restores one worker with the original Compose configuration and restores the mock world's fault settings on exit, including when interrupted by Ctrl-C or SIGTERM. A signal also kills the HTTP, docker, psql or Python call in flight, so the drill goes straight to that cleanup and exits non-zero with `cancelled by SIGINT` or `cancelled by SIGTERM`; a cleanup failure then reads `cleanup after SIGTERM: ...`. The cleanup calls are not cancelled, so a second Ctrl-C does not cut the restore short; each is bounded by the 180 s Docker timeout. The temporary override is added to the active Compose files (`COMPOSE_FILE`, or `compose.yaml` plus `compose.override.yaml` if present). The scaled-pass ledger remains available for inspection.

## Postgres failover and PgBouncer

Relay keeps all of its state in one Postgres primary. A high-availability setup (Patroni, a managed service's failover, a promoted streaming replica) works if three things hold (REQ-270, D-414).

**1. Replicate synchronously.** Set `synchronous_commit = on` with a `synchronous_standby_names` that names the standby you promote. Relay's guarantees assume a committed checkpoint is never forgotten, and asynchronous replication breaks that: a failover loses the commits that hadn't reached the standby, and Relay can't detect every case. Asynchronous failover is unsupported. What a lost commit does:

| Lost commit | What happens after the switch |
|---|---|
| A step's checkpoint, and the worker's lease lapses | The next claim runs the step again with the same idempotency key. A target that honours the key sends nothing twice; one that doesn't can repeat the call |
| A step's checkpoint, and the same worker keeps its lease (a switch shorter than `WORKER_LEASE_MS`) | Not detected. The worker carries on from memory past the lost row, so the run's trace can miss that step or keep it `dispatching`, and its step counts are wrong. Only synchronous replication prevents this |
| An approval decision | The approval is pending again and someone must decide it again, though an approve may already have let the run go on. A later reject then sits beside steps that already ran |
| A trigger | The caller got 201 but the run doesn't exist; a retry with the same `Idempotency-Key` starts it |
| A claim | Another worker process can claim the run at the lease version the old holder still has. The fence also checks the lease owner, so the old holder's next leased write fails with a lost lease instead of racing the new one. This needs `WORKER_ID` unset, or unique per process. It doesn't cover the same process claiming the same run again at the same version |

**2. Point every process at the new primary, and fence the old one.** api, worker and the migrate steps reconnect through `DATABASE_URL`, so it must name something that follows the primary (a virtual IP, the managed endpoint, HAProxy over Patroni's REST check), never a fixed host. Stop the old primary before the new one takes writes; two primaries is split brain, which no lease can survive.

**3. Expect a pause, not lost runs.** During the switch every connection drops:

- The api answers 503 `database_unavailable` and `/ready` turns 503, so a proxy using `health_uri /ready` holds traffic until the new primary answers.
- A run whose worker was between checkpoints only sees its heartbeats fail (`heartbeat failed` in the log). If the switch takes less than `WORKER_LEASE_MS` (20 s under graded, 10 s under production) the next beat renews the lease and the run carries on; if it takes longer, the lease lapses on the database clock and the next claim resumes the run from its last committed step, exactly as after a worker crash.
- A run whose checkpoint was in flight fails that checkpoint with a database error. Its commit may or may not have landed, so the worker never repeats it. It hands the lease back instead, with a fenced release that counts a reclaim (`run released after a database failure` in the log), as soon as the database answers again, and the next claim resumes the run from whatever committed. If the database stays down for longer than `WORKER_LEASE_MS`, the worker gives up (`release after a database failure gave up; the lease will lapse`) and the run waits out its lease as before (REQ-646).
- Nothing needs restarting. Check: `SELECT count(*) FROM jobs WHERE state = 'leased' AND lease_expires_at < now();` falls to 0 within a lease period, and `relay_lease_reclaims_total` rises by at most the number of runs that were in flight.

**PgBouncer.** Relay works through PgBouncer in **transaction** pooling mode, with these settings:

- Run every migrate step (`migrate`, and `trustdesk-migrate` and `prism-migrate` with the add-ons) against Postgres directly, on a second URL that bypasses the pooler. node-pg-migrate takes a session-level advisory lock that transaction pooling can't hold.
- Each pool sets `statement_timeout`, `idle_in_transaction_session_timeout` and, on the api's and the purge job's pools, `lock_timeout` as startup parameters, which PgBouncer refuses unless told to ignore them. Add them to `ignore_startup_parameters`, then set the same values on each login role so they still apply, for example `ALTER ROLE relay_api_login SET statement_timeout = '5s';` (the values are the `DATABASE_STATEMENT_TIMEOUT_MS`, `DATABASE_IDLE_TX_TIMEOUT_MS` and `DATABASE_LOCK_TIMEOUT_MS` variables; see "Database roles"). Do it for `relay_api_login`, `relay_worker_login` and `relay_purge_login`, and keep those logins separate, since `lock_timeout` is the api's and purge's setting, not the worker's. Set them on the login role, not the group role: a role's settings don't pass to its members. The client-side query timeout stays in force either way.
- Through PgBouncer the purge job needs its real `relay_purge_login`. The compose stack's `options=-c role=relay_purge` URL is a startup parameter too, and ignoring it would silently drop the role switch.
- Keep the defaults otherwise. Apart from the workers' wake-up `LISTEN` on `DATABASE_LISTEN_URL`, which goes straight to Postgres, Relay uses no `LISTEN`/`NOTIFY`, no session advisory locks outside the migrate steps, no named prepared statements and no session `SET` (only `SET LOCAL` inside a transaction), so nothing it relies on spans transactions.
- Size `default_pool_size` for the sum of the pools behind it (see "Database connections exhausted"); the pooler doesn't lower how many statements run at once, only how many server connections they use.

PgBouncer isn't part of the core compose stack. The fault drills below run the worker through PgBouncer 1.24 in transaction mode with the startup parameters above ignored. They connect as the `relay` superuser, so they don't check the per-login timeouts. Their restart and connection-cut scenarios check the behaviour described above: a run whose checkpoint loses its connection waits out its lease, then resumes from its last committed step (about 19 s in E-018, within bounds of 30 and 60 s).

## Fault drills

Run REQ-593 from the repository root with Docker, Docker Compose and Python 3 on the host and the images built (`docker compose build`). Export a `RELAY_DEMO_TOKEN` for the drill's own api. The drill starts its own Compose project, `relay-faults`, from `compose.yaml` and `compose.faults.yaml` on ports 25432, 28080, 28474 and 29210, so the dev stack can keep running, and removes it with its volumes at the end.

```sh
docker compose build
pnpm chaos:faults --out faults.json
```

`--only postgres-restart,disk-full` picks scenarios, `--runs` sets the wave size (8 by default, 2 to 40) and `--keep` leaves the stack up for a look at the logs (`docker compose -p relay-faults logs worker`). Take it down afterwards with `docker compose -p relay-faults -f compose.yaml -f compose.faults.yaml down -v`.

In the drill stack two workers reach Postgres through Toxiproxy, then PgBouncer, then Toxiproxy again, and open their `LISTEN` session through a proxy of its own; they reach the mock world through Toxiproxy. Postgres keeps its data on a 192 MB tmpfs and runs under a restart loop, so a restart or a full disk keeps the container and its data. PgBouncer retries a failed server login after 1 s (D-1004), not its 15 s default. Each scenario sends a wave of auto-approved expenses with a 1.5 s mock latency and lands the fault while sends are in flight:

| Scenario | Fault | Bound from the heal |
|---|---|---|
| `postgres-restart` | `pg_ctl stop -m fast`; the loop starts Postgres 2 s later | 60 s |
| `pgbouncer-drop` | every connection on both PgBouncer legs and the `LISTEN` session cut for 3 s | 30 s |
| `latency` | 150 ms each way to Postgres, 700 ms each way to the mock world, for the whole wave | 60 s from the first submit |
| `postgres-partition` | worker traffic to Postgres blackholed for 30 s, longer than the 20 s lease | 60 s |
| `upstream-partition` | mock world responses blackholed for 12 s, so sends land but go unanswered | 60 s |
| `clock-skew-ahead`, `clock-skew-behind` | worker wall clock 5 min ahead or behind (`RELAY_FAULT_CLOCK_SKEW_MS`, timers unchanged) | 60 s from the first submit |
| `disk-full` | Postgres data disk filled to the last byte for 20 s | 90 s |

A scenario passes when every run is terminal within the bound, a failed run has an error code, every succeeded run sent its email exactly once, the pack's `duplication_check.py` exits 0, no worker exited, and the fault left evidence (a new postmaster start time, a `DatabaseFailureError` from the worker's pool, the added latency in step durations, a reclaim after the partition, a replayed send, the skewed log clock, or `No space left on device` in the Postgres log). Latency, clock skew and the response-path partition must cause no reclaim. Record each release's lines in EXPERIMENTS.md, as E-018 does. Between scenarios the drill cancels any run the last one left open. If a scenario can't put the stack back afterwards, for example Postgres doesn't come back, the rest are reported `not run` with the reason.

If a scenario fails, keep the stack with `--keep` and read the worker and Postgres logs from the injection time. A run left `running` past the bound usually holds an expired lease nobody claimed: check `SELECT run_id, lease_owner, lease_expires_at FROM jobs WHERE state = 'leased';` in the drill database.
- Keep the defaults otherwise. Relay uses no `LISTEN`/`NOTIFY`, no session advisory locks outside the migrate steps, no named prepared statements and no session `SET` (only `SET LOCAL` inside a transaction), so nothing it relies on spans transactions.
- Set `server_login_retry` to 1 s. Its 15 s default keeps answering every new client with the last login error for 15 s after Postgres comes back, so a restart that took 2 s holds the worker's lease hand-back (REQ-646) and every new query for 15 s. In the REQ-593 drill, restart recovery fell from 18.4 s to 6.2 s with 1 s (EXPERIMENTS E-019).
- Size `default_pool_size` for the sum of the pools behind it (see "Database connections exhausted"); the pooler doesn't lower how many statements run at once, only how many server connections they use.

PgBouncer isn't part of the core compose stack. The settings above come from its documentation; the REQ-593 fault drills run the worker through it (E-019).

## Real-API duplicate drill

Run REQ-483 by hand before a release, never in CI. It needs Docker for the test Postgres and a Stripe sandbox's test-mode secret key; use a sandbox nothing else writes to, because the drill counts every customer created during a round.

```sh
export STRIPE_TEST_SECRET_KEY=sk_test_...
RELAY_DRILL_ROUNDS=10 RELAY_DRILL_OUT=/tmp/drill.json pnpm drill:real-api
```

Each round starts a run, kills the worker with SIGKILL right after its call landed, and lets another worker finish the run with the same step key. Stripe must make one customer per round, and the run must record that customer; a local receiver that ignores the key must act exactly twice per round. The drill deletes the customers it made, also when a round fails, with a last sweep after the workers stop. Write the report outside the repository, so it doesn't mark the next run dirty. It holds the date, commit, `dirty` and `complete` flags and both duplicate counts; copy them into EXPERIMENTS.md (E-025) only when `complete` is true and `dirty` is false.

The worker calls Stripe directly, so run it on a machine with direct HTTPS access; Node's fetch doesn't use `HTTPS_PROXY`. A key that isn't `sk_test_` or `rk_test_` is refused before anything starts. To check the drill itself without a sandbox, set `STRIPE_DRILL_TARGET=stand-in` and any `sk_test_` key: the drill then starts a loopback stand-in that keeps answers per key as Stripe documents. That proves the drill, not Stripe, and the report says `stripe_target: stand-in`.

Run it on Linux or macOS, or in a Linux container, not on native Windows. There `process.kill(pid, 'SIGKILL')` ends the worker with exit code 1 and signal `null`, so the crash check fails and the round is void. On a Windows laptop, run the drill in a `node:26.14.0` container with Docker reachable for the test Postgres.

## Vendor duplicate drills

Run REQ-592 by hand before a release, never in CI. It needs Docker for the test Postgres and a sandbox account per vendor. Use accounts nothing else writes to; the drill counts only sends carrying its own random tag, but a busy channel or repository makes the counts slow to read.

```sh
export RESEND_TEST_KEY=re_...                 # Resend full-access key (listing emails needs it); sends to delivered@resend.dev unless RESEND_DRILL_TO is set
export SLACK_TEST_BOT_TOKEN=xoxb-...          # bot with chat:write and channels:history (groups:history for a private channel)
export SLACK_TEST_CHANNEL=C0123456789         # a channel the bot is in
export GITHUB_DRILL_TOKEN=github_pat_...      # fine-grained token, Issues read and write on one repository
export GITHUB_DRILL_REPO=owner/relay-drill    # a throwaway repository
RELAY_DRILL_ROUNDS=3 RELAY_DRILL_OUT=/tmp/vendors.json pnpm drill:vendors
```

Each round starts a one-step run that sends to one vendor, kills the worker with SIGKILL right after the send returned, and lets another worker finish the run with the same step key. The drill then reads the vendor's own list twice, 3 s apart, and keeps the larger count. Expect Resend to show one email per round and Slack and GitHub two effects per round: they ignore `Idempotency-Key`, and a step resumed in `dispatching` sends again (D-1542).

- **A missing key** skips that vendor with a line naming the variable; the others still run. A key of the wrong shape (not `re_`, not `xoxb-`) is refused before anything starts.
- **Clean-up:** the drill deletes the Slack messages and closes the GitHub issues it made, also when a round fails. A delete or close that the vendor refuses fails the round and names the ids left behind. Sent email can't be unsent, which is why the default recipient is Resend's test address.
- **Recording:** write the report outside the repository. Copy its counts into EXPERIMENTS.md (E-027) only when `complete` is true and `dirty` is false. `complete` covers the vendors that ran; a vendor that failed carries its error and doesn't stop the others.
- **Without accounts:** `RELAY_DRILL_TARGET=stand-in` (or `RESEND_DRILL_TARGET`, `SLACK_DRILL_TARGET`, `GITHUB_DRILL_TARGET` for one vendor) runs against loopback stand-ins that answer like each vendor's documented API. That proves the drill, not the vendors.

The worker calls the vendors directly, so run it on a machine with direct HTTPS access; Node's fetch doesn't use `HTTPS_PROXY`.

The same command then runs the lost-answer half (D-1731). A loopback relay sits in front of each vendor and lets one send land before dropping its answer. Two modes run:

- **`retried`:** the plain send with the default retry. Expect Resend 1 effect per round, and Slack and GitHub 2.
- **`checked_first`:** Slack and GitHub only. The send sits behind a lookup with one attempt. The failed run is recovered, and the child finds the send and skips it. Expect 1 effect per round.

The lookups read everything since 5 s before the round began, so the drill's channel and repository must hold nothing else, and the machine's clock must be synced (NTP) to within those 5 s. Clean-up runs after a vendor's last round. With a live key, the token crosses loopback HTTP to the relay, so run the drill on a machine nobody else uses. Read the `lost_answer` lines of the report the same way as the vendor lines.

## MCP server

`apps/mcp-server` (REQ-471) lets an MCP client, such as a desktop chat app or an IDE, list published workflows and start, read and cancel runs. It runs on stdio, started by the client, and is never in compose. It can't approve or reject: a run that reaches a gate waits for a person in the console.

1. **Mint a key** with only the scopes it needs, as an admin or with the demo token. Keys need `RELAY_API_KEYS`, on by default under `production` and refused under `graded` (see [API keys without the demo token](#api-keys-without-the-demo-token)). Send `POST /api-keys` with `{"name":"mcp server","scopes":["workflows:read","runs:read","runs:write"]}`. Never give it `approvals:decide`; the server can't see a key's scopes, so this is the step that keeps approvals human.
2. **Build** once: `pnpm build`.
3. **Point the client at it.** Most clients take a command and an env block:

```json
{
  "command": "node",
  "args": ["/path/to/relay-capstone/apps/mcp-server/dist/main.js"],
  "env": {
    "RELAY_API_URL": "https://relay.example.com",
    "RELAY_API_KEY": "rly_live_...",
    "RELAY_CONSOLE_URL": "https://relay.example.com/console/",
    "MCP_WORKFLOW_ALLOWLIST": "wf_refund_approval"
  }
}
```

`RELAY_API_URL` must be an origin with no path, and `https:` unless it is loopback. `MCP_WORKFLOW_ALLOWLIST` narrows every tool to those workflows; empty means every published one. `MCP_HTTP_TIMEOUT_MS` (100 to 60000, 5000 by default) caps each api call. A bad value stops the server with the variable's name on stderr; logs never go to stdout, which carries the protocol.

`start_run` is not idempotent: a client that re-sends it after a lost answer starts a second run (REQ-135). To cut access, revoke the key with `POST /api-keys/{keyId}/revoke`; the server's next call gets 401.

## Kubernetes (Helm)

`deploy/helm/relay` deploys the api and workers to Kubernetes 1.30 or later (REQ-270, D-415). Postgres isn't in the chart: bring a primary that fails over synchronously ("Postgres failover and PgBouncer").

1. **Images.** Build and push the api and worker images, and set `image.api` and `image.worker` with each `digest` (`sha256:…`). A digest wins over the tag; a malformed one stops the render.
2. **Secrets.** The chart never creates one. Make three from your secret store, each with at least `DATABASE_URL`:
   - `secrets.migrate`: the schema owner, straight to Postgres, never through PgBouncer.
   - `secrets.api`: `relay_api_login`, `RELAY_DEMO_TOKEN` (always required, 43 characters or more), and the OIDC, KEK and purge settings your flags need. The chart mounts no files, so the KEK goes in `RELAY_SECRETS_KEK`, not `RELAY_SECRETS_KEK_FILE`.
   - `secrets.worker`: `relay_worker_login`, and `AI_PROVIDER`, `AI_MODEL` and `AI_API_KEY` (required even for the mock provider). If `DATABASE_URL` goes through PgBouncer, add `DATABASE_LISTEN_URL` straight to Postgres, since the production profile's wake-up `LISTEN` needs a session.
   - Behind an ingress controller, set `RELAY_TRUSTED_PROXIES` on the api to the controller's pod range ("TLS and the reverse proxy"). Otherwise every webhook caller shares the controller's address and one rate-limit bucket.
   Any other variable from SAD section 13 goes in the same Secret or under `api.env`, `worker.env` or `migrate.env`. A variable the chart sets itself (the profile, ports, `METRICS_HOST`, `WORKER_CONCURRENCY`, `DATABASE_POOL_MAX`, `WORKER_ID`) refuses to render there: use the chart's value.
3. **Install.** `helm upgrade --install relay deploy/helm/relay -f my-values.yaml --timeout 11m`. The longer timeout outlasts the migrate Job's 10-minute deadline: at helm's default 5 minutes it would give up, and the next attempt would delete a Job that may still be migrating. The migrate Job runs first, on install and on every upgrade, and the api and workers roll only after it exits 0. If it fails, `kubectl logs job/relay-migrate` shows why and nothing else changed (with release name `relay`; names are `<release>-relay-…` for any release name not containing `relay`).
4. **Check.** `kubectl rollout status deploy/relay-api` and `deploy/relay-worker`, then `pnpm verify:smoke` against the Service (`kubectl port-forward svc/relay-api 8080:80`).

What the chart does for you:

- **Probes.** The api: liveness `/health`, readiness `/ready` (503 while draining), a startup probe. The worker: liveness `/health` on its metrics port and no readiness, since it serves no traffic. Neither probe touches the database, so an outage restarts nothing.
- **Stopping.** The api keeps serving for `api.preStopSeconds` (5) while endpoints drop it, then drains; workers get 40 s against their 30 s drain. A rollout surges one pod at a time and never goes below the replica count, and PodDisruptionBudgets keep one api up (only with two or more, so a single api never blocks a node drain) and take one worker at a time.
- **Scaling guards.** Helm refuses to render if the worker pools and LISTEN connections plus the api's main pools exceed `postgres.maxConnections`, or if `worker.terminationGracePeriodSeconds` is at or below the worker drain interval plus 5 s (REQ-642). Set `postgres.maxConnections` (default 100) to the server's `max_connections` minus `superuser_reserved_connections`. The worker count comes from `keda.maxReplicas` with KEDA enabled and `worker.replicas` otherwise. Configure the api pool (10 by default) in `api.env.DATABASE_POOL_MAX` and the drain interval (30000 ms by default) in `worker.env.WORKER_DRAIN_MS`. These chart values take precedence over matching keys in Secrets. Allow room for the purge pool and other clients when sizing the deployment ("Database connections exhausted").
- **Hardening.** Non-root, read-only root filesystem with an in-memory `/tmp`, no capabilities, no privilege escalation, RuntimeDefault seccomp, no service-account token.
- **Metrics.** Pods carry `prometheus.io/scrape` and `prometheus.io/port` (9465 api, 9464 worker); the Service exposes only the api's HTTP port.
- **`WORKER_ID`** stays unset, so each pod gets its own (D-414).
- **NetworkPolicy (opt-in).** `networkPolicy.enabled=true` limits who reaches the pods, on a CNI that enforces policies: the api's port from `networkPolicy.apiFrom` (empty is anyone, so name your ingress controller), the metrics ports from `networkPolicy.metricsFrom` (pods labelled `app.kubernetes.io/name: prometheus` by default; match your Prometheus), and nothing else into workers. Set `networkPolicy.postgres.podSelector` to your Postgres pods' labels (or PgBouncer's) and only the api, worker and migrate pods reach it; add KEDA's operator (with the PostgreSQL trigger), PgBouncer and backup jobs to `networkPolicy.postgres.extraFrom`, or they lose access. Egress stays open (D-1963).

**AI gateway (opt-in).** `gateway.enabled=true` (REQ-410, D-2720) adds the gateway Deployment and the ClusterIP Service `relay-gateway` on port 8090 (`gateway.port`), from `image.gateway` pinned by digest like the others, with `RELAY_PROFILE` from `profile`: under `graded` it exits naming that variable. A second migrate hook runs `node dist/migrate-main.js` after Relay's on every install and upgrade. Make two more Secrets, which the chart never creates:
   - `secrets.gatewayMigrate`: `PRISM_DATABASE_URL` as the Prism migration owner, straight to Postgres.
   - `secrets.gateway`: `PRISM_DATABASE_URL` as `prism_gateway` (enable the login first: "Prism-lite database login") and `PRISM_UPSTREAM_API_KEY`, plus any other `PRISM_*` setting; plain ones can go in `gateway.env`.
   Then point the workers at it in `secrets.worker` (step 3 of "AI gateway (production)", with `AI_BASE_URL=http://relay-gateway:8090/v1`). The connection guard counts the login's 10 connections once, whatever `gateway.replicas` is, since the limit is on the login; keep one replica unless you've measured the split. Only the workers should reach port 8090: with `networkPolicy.enabled` a policy admits the release's workers alone, plus `networkPolicy.gatewayFrom` (add the api's pods there if it reads the request log through `AI_GATEWAY_ADMIN_URL`), and the Postgres policy admits the gateway's pods. Without NetworkPolicies, keep the Service unexposed.

**KEDA.** With KEDA 2.x installed, set `keda.enabled=true` and `keda.secret` to a Secret whose `connection` key is a `postgres://` URL for a login that can read `jobs` (`relay_worker_login` will do). KEDA then polls every `keda.pollingInterval` seconds and counts the runs workers hold plus the jobs due to be claimed (priority credit included; runs waiting on a delay or an approval don't count), and keeps one worker per `keda.jobsPerReplica` (default `worker.concurrency`), between `keda.minReplicas` and `keda.maxReplicas`. The floor is 1, never 0: a worker also seals the audit log. Scaling in waits until the load has stayed low for `keda.scaleDownStabilizationSeconds` (300), and a removed worker drains like any other. Turning KEDA on for a release that ran without it drops the Deployment's replica count from the manifest, so it can dip to one worker until the autoscaler's first poll: do it when the queue is quiet. KEDA's driver uses prepared statements, so give `keda.secret` a direct Postgres URL, or PgBouncer 1.21+ with `max_prepared_statements` set. If workers don't scale, `kubectl describe scaledobject relay-worker` shows the last query error; check the login and its network path to Postgres.

To scale through Prometheus, set `keda.trigger=prometheus` and `keda.prometheus.serverAddress` to the Prometheus base URL KEDA can reach. In multi mode the gauge leaves out a suspended org's due jobs and expired leases, which the PostgreSQL trigger still counts (REQ-780, D-2269). This mode uses the maximum `relay_jobs_due_or_leased` across the release's workers, since each reports the same Postgres count, and needs no KEDA database Secret. Configure the worker scrape with `namespace` and `deployment` labels matching the worker Deployment, such as `default` and `relay-worker`. Check those labels and that the gauge has samples if the ScaledObject reports a query error.

To install the saturation alert through Prometheus Operator, set `keda.prometheusRule.enabled=true` and configure the operator's Prometheus rule selectors to include it. Both copies of the alert require the same worker scrape labels and kube-state-metrics with the Kubernetes `namespace` preserved on `kube_deployment_spec_replicas` and `kube_horizontalpodautoscaler_spec_max_replicas`. Use one copy of the rule per release.

**Checking the chart.** `pnpm helm:check` (Docker, python3 with PyYAML and jsonschema, network for the schemas) lints it with Helm, renders it with and without KEDA and digests, validates every object against the Kubernetes 1.30 and 1.35 schemas and KEDA's, checks the rules above, and checks that a missing secret, a bad digest, a port clash, a chart-owned variable in `env`, or a KEDA floor of 0 or ceiling below the floor refuses to render. It also checks that the migrate hook never names a ServiceAccount the release hasn't created yet (it runs on the namespace's default one, with no token). It isn't part of CI.

## Multi mode

`RELAY_TENANCY=multi` (REQ-701) serves many orgs from one install and refuses to start without the production profile, a database role that row-level security holds, the SSRF guard and an email sender, or with a demo or run token set (REQ-782, D-2105). On compose, set `RELAY_SECRETS_KEK`, `RELAY_SMTP_URL` (no password in it), `RELAY_EMAIL_CHANNEL_CREDENTIAL` (the SMTP password), `RELAY_EMAIL_FROM` and `RELAY_SSRF_DENY` (this host's public address) in `.env`, then `docker compose -f compose.yaml -f compose.multi.yaml up -d --wait`; compose names any that are missing and starts nothing. The override connects the api and worker as `relay_api` and `relay_worker` through a startup parameter, which PgBouncer drops, so a pooled deploy needs the logins from Database roles. On Kubernetes, add `-f deploy/helm/relay/values-multi.yaml` before your own values, set `worker.env.RELAY_SSRF_DENY` to your ingress and node addresses, and give the api Secret no `RELAY_DEMO_TOKEN`; the file's header lists what each Secret holds. Backups need nothing new: `pnpm db:backup` dumps every org and `pnpm db:restore` brings every org back together (`pnpm drill:two-org-restore` checks it). Restoring one org alone uses its export and `org-import --replace` (Import or restore an org).

### Switch a single install to multi mode

A single install's data is already tenant one: `org_default` and its workspace `ws_default` become the first org of the multi install, and nothing is copied or moved (REQ-783, D-2191). `pnpm drill:single-to-multi` runs steps 3 and 4 with the real api and worker on a fresh test database; it doesn't take a backup or run a release's migrate step.

1. Take a backup: `pnpm db:backup`.
2. Stop the api and the workers; leave Postgres up. Run the migrate step of the release you are moving to, so `relay_org_count()` exists.
3. Start the api and the workers with `RELAY_TENANCY=multi` and everything Multi mode above needs: on compose, add `-f compose.multi.yaml`. Unset `RELAY_DEMO_TOKEN` (remove it from `.env` or the api Secret), since multi mode refuses to start with it set. Anyone who used the demo token moves to an API key (see API keys without the demo token) or a sign-in, since multi mode has no shared token.
4. Check: existing API keys keep working and see the same workflows; runs waiting on an approval can be approved and finish; schedules keep firing; new runs go through. A signed-in session now names its workspace with `X-Relay-Workspace: ws_default` on every request (the console's switcher sends it); without it the api answers 400. New workflows get server-picked `wf_…` ids, and the id a client sends is kept as the slug (REQ-705); existing workflows keep theirs.

To go back, start the api and workers without `RELAY_TENANCY` (and without the override). That works while `org_default` is the only org. Once a second org exists, a single-mode api refuses to start with `RELAY_TENANCY is single but the database holds N orgs` and exits 1, because single mode serves `org_default` alone and the other orgs' people, keys and runs would be stranded: keep the install in multi mode. Workflows created while in multi mode keep their server-picked `wf_…` ids after the flip back, with the client's id only as the slug, so a single-mode client can't GET them by the id it sent. Drills that seed their own orgs, such as `pnpm drill:noisy-neighbour`, leave those orgs behind, so don't point them at a single-mode database you want to keep starting.

Drill on 2026-12-10 (REQ-783, `pnpm drill:single-to-multi`, 24 s): a production single install with two published workflows (one scheduled), a run waiting on approval, an API key and a session came up in multi mode on `relay_api` and `relay_worker` logins; the waiting run and a new one were approved and succeeded, the schedule fired, the session got 400 without the header and 200 with `ws_default`, and every run stayed in `ws_default` under `org_default`. Back in single mode it started and served the same key and session; with a second org added it exited 1 with the refusal, and multi mode still started.

## Backup and restore

The dump is the only backup (SAD section 7, Data governance). `pnpm db:backup [dir]` and `pnpm db:restore <file> --yes` run the steps below (REQ-205). The backup goes to `backups/` by default, which is gitignored, with the directory at mode 0700 and each dump at 0600; the script checks the dump with `pg_restore --list` before it keeps it. The restore refuses to run without `--yes`, because step 2 drops the current database. Keep copies outside the repo checkout and outside the volume.

1. Dump: `pnpm db:backup`, or by hand `docker compose exec -T postgres pg_dump -U relay -Fc relay > <backup dir>/relay-$(date -u +%Y%m%dT%H%M%SZ).dump`.
2. Start Postgres alone on a fresh volume: `docker compose down -v`, then `docker compose up -d --wait postgres`. Only Postgres, because the `migrate` service would create the tables first and the restore would then conflict.
3. Use the SQL in `scripts/db-restore.sh` to create the three Relay group roles and `prism_gateway NOLOGIN CONNECTION LIMIT 10`. Grants and policies in the dump name these cluster roles. Then restore with no `--clean`, since a fresh database has nothing to drop: `docker compose exec -T postgres pg_restore -U relay --no-owner -d relay < <backup dir>/relay-<timestamp>.dump`. After the restore, run the script's role-default SQL too: logical dumps do not carry `pg_db_role_setting`, so it reapplies migration 0037's 30-second idle transaction default on `relay_api`, `relay_worker` and `relay_purge`. Restoring over a database that still has tables needs `--clean --if-exists`. To start the Prism add-on on the restored cluster, provision its login and credentials as described under [Prism-lite database login](#prism-lite-database-login).
4. Start the rest: `docker compose up -d --wait`. `migrate` finds the migrations applied and the seeds present, and changes nothing.
5. `curl -X POST localhost:9210/admin/reset`, then `pnpm verify:smoke`.

Restore as the owner login (`-U relay`, as the script does): with `--no-owner` the restoring login owns everything, including the two API key functions (REQ-219), and a login that can't read `api_keys` would make every key lookup find nothing.

Each successful `pnpm db:backup` and `pnpm db:pitr base` adds a row to `backup_records` with its kind and size (REQ-433, D-1633), and System health's `backup` check and the Admin > System panel show the newest. A backup taken any other way, such as a managed database's snapshots, isn't seen, so the check reads `off`. If the row can't be written (a database before migration 0095, or Postgres gone mid-run), the script warns and keeps the backup. A dump is recorded after it is written, so it never holds its own row: after `db:restore`, System health shows the backup before the one restored (or `off`), until the next `db:backup`.

`pnpm db:restore <file> --yes` runs steps 2 to 4 (with `--exit-on-error`, so a bad dump stops it) and prints step 5.

Drill on 2026-11-29 (REQ-218): a dump of a database at migration 0005 restored into a fresh cluster fails on `role "relay_api" does not exist` without the role step, and with it restores the 4 policies and 39 grants of the source exactly; running the role step twice is harmless.

Drill with the scripts on 2026-11-29: a 21 KB dump of 3 runs and 12 steps took 1.3 s; `db:restore` refused without `--yes`, and with it the same counts came back and the smoke test passed (28 passed) 39.7 s after the restore started.

Two-org drill on 2026-12-09 (REQ-782, `pnpm drill:two-org-restore`): two orgs with 1 and 2 runs waiting on approval, their steps, approvals, workspace keys and secrets came back from a 538 KB dump with every per-org count and row hash unchanged; `db:restore` took 5.2 s, a row written after the dump was gone, and `relay_api` saw only the named workspace (1 org, 1 workflow, 1 or 2 runs and approvals, 1 secret) and nothing with none named.

Drill on 2026-11-27: a 32 KB dump of 20 runs, 66 steps and 3 approvals took 0.4 s. The same counts came back after the restore, and from `down -v` to a green smoke test (28 passed) took 23.5 s.

## Knowledge bases

Relay's Postgres image is `pgvector/pgvector` on Postgres 16 (REQ-475, D-1662). Migration 0105 creates the `vector` extension and the knowledge base tables.

- **Turning bases on.** Set `RELAY_KNOWLEDGE_BASE=true` on the api (production profile only). `EMBEDDINGS_PROVIDER=mock` needs nothing and works offline, but matches words, not meaning. For real retrieval set `EMBEDDINGS_PROVIDER=openai`, `EMBEDDINGS_BASE_URL`, `EMBEDDINGS_MODEL` (for example `text-embedding-3-small`) (https only, since the key travels in a header) and `EMBEDDINGS_API_KEY` or `EMBEDDINGS_API_KEY_FILE`; a model already 1,536 long that refuses `dimensions` also needs `EMBEDDINGS_SEND_DIMENSIONS=false`. The api refuses to start with the flag on when the tables are missing. With the flag off, the `EMBEDDINGS_*` variables are not read at all.
- **Changing the model.** A base keeps the model it was made with; uploads to it under another model are 409 `embedding_model_mismatch`. Make a new base and upload the documents again.
- **Uploads failing with 502.** `embedding_upstream_failed` means the provider failed or the 120 s budget ran out; nothing was stored, so retry the same upload. The response names only the error code and HTTP status; the provider's own message is in the api log (`knowledge base embedding failed`, with `knowledge_base`). The same 502 covers a provider that answered with vectors Relay can't store (wrong length, non-finite or all zeros).
- **The Prism showcase stack** (`compose.prism.yaml`) runs no Relay and keeps its Alpine image.

- **An existing compose volume.** The old image was Alpine (musl), the new one is Debian (glibc), and the two sort text differently, so a text index built under the old image can miss rows. `migrate` notices a database made under a libc that reported no collation version, rebuilds its indexes once (`REINDEX DATABASE`; the system catalogs, which sort in C, are skipped), prints `rebuilding indexes of relay`, and records the version so it doesn't run again. In compose nothing is needed by hand: pull, then `docker compose up -d --wait`, since `api` and `worker` wait for `migrate`. Anywhere else, stop the api and worker before the first `migrate` on the new image: the rebuild blocks writes table by table, and gives up after waiting 30 s for a lock. Drill on 2026-12-08: a volume migrated under the old image with 14 workflows; under the new image before `migrate`, `amcheck` failed on `workflows_pkey` and a lookup by id found nothing; after `migrate`, 182 btree indexes checked clean and the lookup found its row.
- **The rebuild is refused: not a superuser.** Only a superuser may record the version, so `migrate` stops before rebuilding anything and prints the commands. Run them as a superuser: `REINDEX DATABASE relay;` then `UPDATE pg_database SET datcollversion = pg_database_collation_actual_version(oid) WHERE datname = current_database();`, then migrate again.
- **The rebuild fails on a unique index.** Rows written through an out-of-order index before the rebuild can hold duplicates the index never saw. Find them with the failing index's columns (`SELECT <cols>, count(*) FROM <table> GROUP BY 1 HAVING count(*) > 1`), keep the right row, and migrate again.
- **Postgres without pgvector** (the graded profile on another image, or a managed database without the extension), or pgvector older than 0.8. Migration 0105 prints `pgvector is not installed on this server` (or `older than 0.8`) and skips the tables; every later migration still applies.
- **A role that may not create extensions** (a managed database). pgvector isn't a trusted extension, so 0105 prints `this role may not create the vector extension` and skips the tables. Have an administrator run `CREATE EXTENSION vector;` in the Relay database, then, as the same login that runs `migrate` (so it owns the tables, as it owns the rest), run `psql -v ON_ERROR_STOP=1 -d relay -f packages/db/migrations/0105_knowledge_bases.sql`. `migrate` won't rerun 0105 on its own because it is recorded as applied.
- **Managing bases in the console.** Integrations lists the bases once `RELAY_KNOWLEDGE_BASE` is on; editors, admins and owners make one there and open its page (`#/knowledge/{name}`) to add or remove documents or remove the base. The console waits up to 135 s for an upload. A slower provider shows a timeout even though the upload may still land, so check the document list before adding it again.
- **The retrieve step.** It needs `RELAY_EXT_CATALOG` as well. Turn `RELAY_KNOWLEDGE_BASE` on for the workers as well as the api, with the same `EMBEDDINGS_*` settings: a worker embeds each query with its own settings, and a base filled under another model fails the step with `knowledge_base_unavailable` (the message names both models). A worker with the flag on refuses to start without the tables (or when it can't check them; the line says which), and with both flags on the api refuses to start while a live worker lacks `retrieve_step`, so roll the workers first. A step that keeps failing with `upstream_*` is the embeddings provider; the run retries it as any read.
- **Search quality.** The HNSW index uses pgvector's defaults (`m` 16, `ef_construction` 64) and `ef_search` 40; the search walks on past other bases' chunks up to `hnsw.max_scan_tuples` (20,000). Raise either only after measuring recall.

## Point-in-time recovery

A dump restores to the moment it was taken. With WAL archiving you can restore to any second since the oldest base backup you keep (REQ-272, D-405, SAD 7). Everything runs on the pinned Postgres image and the host's `openssl` and `gzip`.

**Set up once.**

1. Make a passphrase file and keep a copy somewhere other than the backups (a password manager): `(umask 077; openssl rand -base64 32 > ~/.relay-backup-key)`. Losing it loses every backup; anyone who has it can read them all. The script refuses a file that group or others can read, and `base` and `wal` refuse a passphrase under 32 characters (`restore` and `drill` only warn, so an older set still reads). Use a random passphrase like this one, not a memorable phrase: the key derivation is tuned for random input. The script needs Linux (GNU `date`).
2. Turn on archiving: add `COMPOSE_FILE=compose.yaml:compose.pitr.yaml` to `.env` (every `docker compose` command then loads the overlay), then `docker compose up -d`. Check: `docker compose exec postgres ls /wal` lists segments within a minute of activity.
3. Pick the backup directory. Put it off the host: a mounted bucket or network share. A directory on the same disk as the volume protects against mistakes, not against losing the disk. Ship one stack to one directory: each `wal` run removes what it shipped from the stack's archive, so a second directory fed from the same stack gets only part of the WAL. Runs lock the directory with `flock`; on a mount where `flock` doesn't work, keep the cron entries from overlapping yourself.
4. Schedule, with `RELAY_BACKUP_KEY_FILE` set: `pnpm db:pitr base <dir>` nightly, and `pnpm db:pitr wal <dir>` every minute. For example in crontab: `* * * * * cd /srv/relay && RELAY_BACKUP_KEY_FILE=$HOME/.relay-backup-key pnpm -s db:pitr wal /mnt/backups/relay`.
5. Run `pnpm db:pitr drill <dir>` weekly at least, and after any change to Postgres or the scripts. It restores into a throwaway container and prints how far it got and how many runs it found.

**Restore.**

- To the latest point: `pnpm db:pitr restore <dir> --yes`. If the live database answers, the restore stops every other service (nothing commits after this point), closes the current WAL segment, waits for the archiver to copy it and ships the archive, so this is the last commit. If the archiver hasn't copied it within 60 s (`RELAY_PITR_ARCHIVE_WAIT`), the restore stops and starts the services again rather than land short; fix the archiver (`SELECT * FROM pg_stat_archiver`) or pass `--to`. If Postgres is down but the host is up, it ships what the archiver had already copied, through a one-off container on the same volumes. If the host is gone, it is the last segment shipped.
- To just before a mistake (a bad bulk action, a wrong migration): `pnpm db:pitr restore <dir> --to '2026-12-01 09:29:00+00' --yes`. Rehearse first with `pnpm db:pitr drill <dir> --to '<same time>'` and check the counts.
- The restore recovers into a new volume first. A wrong key, a damaged base, a gap in the WAL or a target it can't reach stops it with nothing live changed. Only after Postgres has promoted there does it stop the stack, copy the current data into a volume it names (`relay-pitr-old-<time>`), swap the recovered data in and start the stack. Delete the kept volume once you're sure: `docker volume rm relay-pitr-old-<time>`.
- It then takes a new base itself, because the restored database is on a new timeline and later restores need a base on it. Run `pnpm verify:smoke`. If the stack doesn't come up healthy, or that base fails, the message says the restore itself succeeded: fix what it names and run `base` or `wal`, not `restore` again.
- **Space.** A restore needs free room for about three copies of the database at once: the recovered volume, the copy of the live data, and the live data. The decrypted base and WAL go in `$TMPDIR` (default `/tmp`, often memory-backed): point `TMPDIR` at a disk with room for the base and its WAL uncompressed.
- **Restoring again after a restore.** A restore starts a new timeline. A later `--to` that falls before that restore is ambiguous: following the latest timeline lands on the branch point, while the earlier line holds what happened after it. The script refuses such a restore until you pass `--timeline current` (the line as it was before the restore) or `--timeline latest` (through the restore); `drill` warns and follows latest.

**If a restore fails during the swap.** The message says which step failed and names both volumes. If copying the live data aside failed (usually disk space), nothing live changed and the stack was started again; free space, remove the partial `relay-pitr-old-<time>` volume and run the restore again. If putting the recovered data in place failed, the live volume is incomplete and the stack is stopped: the previous data is whole in `relay-pitr-old-<time>` and the recovered data in `relay-pitr-new-<time>-<pid>`. Copy the one you want back with the stack stopped: `docker compose run --rm --no-deps -T -v <volume>:/src --entrypoint sh postgres -c 'find /var/lib/postgresql/data -mindepth 1 -delete && cp -a /src/. /var/lib/postgresql/data/'`, then `docker compose up -d --wait`, and only then remove the other volume.

**Retention.** Keep the last seven nightly bases and every WAL file newer than the oldest of them; expect about 150 MB of WAL a day, since the worker writes every 15 s and the archive switches a segment a minute. Delete older ones by hand, oldest first: `base-*.tar.enc` with its `.sha256.enc`, and WAL segments (`wal/` files of 24 hex digits) whose position, the last 16 digits, is below the oldest kept base's first segment, on every timeline (the first 8 digits); names don't sort by position across timelines. Keep every `*.history.enc` file: they are tiny, and recovery needs them to follow a restored timeline.

**Rolling back a release.** Take a base right before upgrading (`pnpm db:pitr base <dir>`; it works with or without the overlay). If the new release must go and its migrations can't be undone, restore with the previous release's images, using the current script (older tags, `v1.0-graded` among them, have no `db-pitr.sh` or overlay):

1. `git worktree add ../relay-prev <previous tag>`, then copy into it the current `scripts/db-pitr.sh`, `compose.pitr.yaml` and `.env`. Both compose files name the project `relay`, so the worktree drives the same volumes.
2. `cd ../relay-prev && docker compose build` for the previous images.
3. There, with the overlay: `RELAY_BACKUP_KEY_FILE=... bash scripts/db-pitr.sh restore <dir> --to '<time just before the upgrade>' --yes`. Without it there is no WAL to replay, so set `COMPOSE_FILE=compose.yaml`, use a directory holding only that base plus the backup directory's `wal/*.history.enc` files (so the restore picks a timeline no earlier restore used, which keeps webhook IDs unique, D-1934), leave out `--to` and add `--timeline current`: it restores to the base's own end on the base's own line, and the history files only keep the new timeline's number unused. The restore starts the stack on the previous images.

Runs started on the new release are lost.

Drill on 2026-12-01 (E-014): a 5 MB base (51 MB before compression) restored to a chosen second with exactly the 10 runs that existed then (15 at the end), 33 s from the command to a healthy stack, the replaced data kept with its 15 runs, and the smoke test passed. A later drill followed the restored timeline to the live 14 runs. Rollback: a base taken on `v1.0-graded` (9 runs, 2 migrations), an upgrade to main (28 migrations, 3 more runs), then a restore on the v1 images gave back 9 runs and 2 migrations and a green smoke test 36 s after the restore started.

## Multi-mode operations

Running an install with `RELAY_TENANCY=multi` (REQ-701). "Multi mode" above starts one with the compose override or the Helm values; this section covers what to set, who can do what, backups, limits, what to do when something looks wrong, and upgrading. How it is built (org > workspace > project > workflow, tenant resolution, RLS, the worker) is in [SAD, Tenancy in multi mode](architecture/SAD.md#tenancy-in-multi-mode-v3-adr-0012).

**What multi mode does on `main` today.** It serves every org and workspace in the database: an API key acts in its own workspace, a signed-in person names one per request, webhooks find their workflow's workspace, the api's background jobs and the worker act per workspace, and RLS holds both. People sign up into a personal org or join from an invite; org owners and admins add workspaces, invite and manage members, and can bring their own SSO; plan limits apply per org; a platform operator listed in `RELAY_OPERATOR_USER_IDS` can override an org's limits, suspend it, and read it under a support grant. Don't create orgs in SQL on a live install: an org needs memberships, a default project and workspace keys that the routes create together.

**In progress.** Each item lands with its REQ; until then it isn't on `main`, whatever the console or the plan describes.

| Item | REQ | State |
|---|---|---|
| Org export and import | REQ-769 | Planned |
| Restore one org from its export into a running install | REQ-782 part two | Planned |
| Turn a personal org into a team | REQ-734 | Planned |
| The workspace in the console's address, and a prompt before a link switches workspace | REQ-731 part three | Planned |

### Settings and startup checks

Set these on top of the production settings you already run. The compose override and the Helm values set the ones marked so; the rest are yours.

| Variable | Process | Value in multi mode |
|---|---|---|
| `RELAY_PROFILE` | api, worker | `production` (override sets it) |
| `RELAY_TENANCY` | api, worker | `multi` on both (override sets it) |
| `DATABASE_URL` | api, worker | A login in `relay_api` for the api and in `relay_worker` for the worker, never the owner (override sets a role through a startup parameter; see Roles and logins below) |
| `RELAY_DEMO_TOKEN` | api | Unset or empty |
| `RELAY_DEMO_TOKEN_DISABLED` | api | `true`, or the api asks for a demo token (override sets it). It also needs `RELAY_API_KEYS` (on by default), `RELAY_LOCAL_LOGIN` or `RELAY_OIDC_LOGIN` on |
| `RELAY_HOSTED_DEMO` | api | Off |
| `RELAY_SECRETS`, `RELAY_SECRETS_KEK` | api, worker | On, with the same KEK on both (override sets the flag; the KEK is yours) |
| `RELAY_SSRF_GUARD`, `RELAY_SSRF_ALLOWLIST` | worker | On, and empty (override sets both) |
| `RELAY_SSRF_DENY` | worker | This host's public address; on Kubernetes the ingress and node addresses |
| `RELAY_ORG_EGRESS_ALLOW` | worker | Unset, unless one org you run must reach this stack's mocks: `org_<id>=host:port,...` (see SSRF guard; the trial's demo org sets it in `compose.trial-org.yaml`) |
| `RELAY_ORG_AI_BASE_URL` | worker | Unset, unless one org you run must use its own model endpoint: `org_<id>=http://host:port/v1,...`. Its steps never get your `AI_API_KEY`; see SSRF guard for the deny list it joins |
| `RELAY_EMAIL_TRANSPORT` and its settings | worker | `smtp` or `resend`, not `none`. The override uses `smtp` with `RELAY_SMTP_URL` (no password in it), `RELAY_EMAIL_CHANNEL_CREDENTIAL` (the password) and `RELAY_EMAIL_FROM`; see Email and Account email |
| `RELAY_RATE_LIMITS`, `RELAY_RATE_SESSION` | api | On (the production default), and the per-person request limit, 1200 a window by default (see Rate limits) |

A process that refuses to start logs which variable and why, and exits 1:

| Process | Log line | Fix |
|---|---|---|
| api, worker | `RELAY_TENANCY: must be single or multi` | A typo in the value |
| api, worker | `RELAY_TENANCY: multi needs RELAY_PROFILE=production` | Set the production profile; graded never runs multi |
| api | `RELAY_DEMO_TOKEN: must be unset with RELAY_TENANCY=multi` | Remove the token from `.env` or the api Secret |
| api | `RELAY_DEMO_TOKEN: is required unless RELAY_DEMO_TOKEN_DISABLED=true` | Set `RELAY_DEMO_TOKEN_DISABLED=true` |
| api | `RELAY_HOSTED_DEMO: must be off with RELAY_TENANCY=multi` | Turn the hosted trial off |
| api | `RELAY_TENANCY=multi needs a database role held by row-level security: …` | `DATABASE_URL` is the owner, a superuser or a `BYPASSRLS` role; use the api login |
| worker | `RELAY_SSRF_GUARD: must be on with RELAY_TENANCY=multi` | Turn the guard on |
| worker | `RELAY_SSRF_ALLOWLIST: must be empty with RELAY_TENANCY=multi` | Empty it. There is no per-tenant allowlist: a team that must reach a private service runs its own single-mode install. Only an org the operator runs, such as the trial's demo org, gets `RELAY_ORG_EGRESS_ALLOW` |
| worker | `RELAY_ORG_EGRESS_ALLOW: needs RELAY_TENANCY=multi` or `is refused under the graded profile` | Unset it; single mode uses `RELAY_SSRF_ALLOWLIST` |
| worker | `RELAY_ORG_EGRESS_ALLOW: must be an org id, =, then comma-separated host:port pairs, …` | Fix the value: `org_trial=mock-world:9210`, a port on every pair, no `*` or CIDR |
| worker | `RELAY_ORG_EGRESS_ALLOW: must not name a host the SSRF guard protects (REQ-764)` | Drop the database, model, mail, trace, metrics or metadata host, or the `RELAY_SSRF_DENY` entry, from the list |
| worker | `RELAY_ORG_AI_BASE_URL: needs RELAY_TENANCY=multi`, `is refused under the graded profile` or `makes live calls, which AI_PROVIDER=recorded never does` | Unset it; a single install points `AI_BASE_URL` at the model instead |
| worker | `RELAY_ORG_AI_BASE_URL: must be comma-separated org_<id>=<http(s) base URL> pairs, …` | Fix the value: `org_trial=http://trial-model:9212/v1`, each org once, no user, password, query or fragment |
| worker | `RELAY_EMAIL_TRANSPORT: must name a sender with RELAY_TENANCY=multi` | Set a transport as in the table above |

**Check.**

1. The api's mode: `GET /ops/flags`, with an API key that has `flags:read`, lists `RELAY_TENANCY` with `value: true` in multi mode. Graded's list has no such row.
2. Each login is held by RLS. As the api's login, and as the worker's, run the api's own startup query; it must return `false`:
   ```sql
   SELECT r.rolsuper OR r.rolbypassrls OR pg_has_role(current_user, c.relowner, 'USAGE') AS bypass
     FROM pg_roles r, pg_class c
    WHERE r.rolname = current_user AND c.oid = 'workflows'::regclass;
   ```
   The worker doesn't run this check itself, so an owner login there starts without a word.
3. The deny list the worker loaded: `docker compose logs worker | grep ssrf_deny | tail -1` shows the `outbound http` line with `ssrf_deny`.

### Roles and logins

- **Database.** The api and the worker each connect as a LOGIN member of their group role, from Database roles above. The compose override reaches the group roles with `options=-c role=…` on the owner's URL; PgBouncer drops startup parameters, so behind it only a real login works. Keep the owner login for migrate, backups and the command-line tools. The api login sees only the workspace its transaction names. The worker login sets the job's workspace on every lease and checkpoint, so what it writes lands in the job's workspace, but its policies still let it read every workspace until REQ-714 part two.
- **People.** An org role (`owner`, `admin`, `member`) and a workspace role (`viewer`, `approver`, `editor`, `admin`, `owner`, as in Roles and grants) per workspace. `user:create` and `user:access` act on `org_default` and `ws_default` only. Workspace owners and admins manage their own workspace's members through the members routes, as in single mode.
- **Signed-in requests.** Every request with a session cookie names its workspace in `X-Relay-Workspace`; without it the api answers 400 `invalid_request`, and for a workspace the person isn't a member of, 404. The console sends the header only once its org switcher has a pick, and the switcher needs `GET /me/orgs` (REQ-731's api part, planned), so on `main` a signed-in console gets 400 on workspace pages in multi mode. Use API keys, or a client that sends the header, until then.
- **TOTP.** A local account signs in on its password alone until it shares an org with someone; then every workspace request is 403 `totp_enrolment_required` until the person turns TOTP on from the account page (`POST /account/totp`, REQ-725). In single mode local login always asks for TOTP.
- **API keys** act in the workspace they were made in, and their rate limit is read there.

### The operator

There is no platform operator role on `main`: listing orgs, overriding limits, suspending an org and support access come with REQ-780 and REQ-781, both in review. Until then the operator is whoever holds the owner login and the command-line tools, which can read every tenant's rows. Keep that login for migrations, backups and the tools, and record any read of a tenant's data made with it, with the reason.

To cut one person off at once, do what Local login says for leaving: `UPDATE users SET disabled_at = now() WHERE id = '<usr_…>'` as the owner ends every session at its next request, and revoke their API keys.

### Backups and restore with many orgs

Nothing changes in what to run: `pnpm db:backup` dumps the whole database, every org included, and `pnpm db:restore` brings every org back together (Backup and restore, Point-in-time recovery). `pnpm drill:two-org-restore` checks both with two orgs and that `relay_api` still sees only the workspace it names after the restore; run it after any change to the backup scripts, the roles or the policies. `pnpm drill:one-org-restore` checks the one-org path: export, damage, `org:import --replace`, and the other org untouched; run it after any migration that adds a tenant table or changes `ORG_EXPORT_INCLUDED`.

One-org drill on 2026-12-11 (REQ-782 part two, `pnpm drill:one-org-restore`): org A's 2 runs, steps and approvals came back from a 9 KB bundle with every count and row hash equal to the export, a workflow added after the export was gone, org B kept its 3 runs including one written after A's export, A stayed suspended with an `org_imported` row, and `relay_api` saw one workspace at a time. Export took 3.6 s and import 2.1 s, both including a cold tool start.

- A restore rolls **every** org back to the same moment. Tell every tenant, not only the one that asked.
- One org can be restored alone from its export with `org-import --replace` (Import or restore an org); the whole-database restore still rolls every org back together.
- Each workspace's secrets are sealed under its own data key, wrapped by the KEK. A dump without the KEK opens no tenant's secrets, and a lost KEK loses all of them: keep the KEK backed up apart from the dumps.

### Export an org

Use this when a tenant moves installs, or to keep a copy of one org. The tool reads with the owner's database login (the one you use for migrations and backups), since it must see every workspace in the org.

```sh
DATABASE_URL="$OWNER_DATABASE_URL" pnpm --filter @relay/api org:export -- --org org_... --out /secure/path/org_....jsonl
```

- The output path must not exist. The tool writes `<out>.partial` with mode 0600 and puts it in place only after the last line. If a run fails it removes its own partial; a partial left by a crash must be removed by hand before the next run.
- Exit 1 with `no org <id>` means the id is wrong; no file is written. Exit 2 means the login is held by RLS (api or worker login) or the output exists.
- The file holds the org's workflows, runs, steps, approvals, settings, secrets as sealed, wrapped workspace keys as stored, API keys as their SHA-256 and audit events, plus the ids, emails and names of its members and of anyone its runs or approvals still name. It holds no passwords, TOTP secrets or sessions, and it can't open a secret without this install's KEK. Store it like a database dump.
- The export reads one snapshot, so a big org's run holds back vacuum until it finishes; run it off-peak.
- `decide whether these tables travel` means a migration added a tenant table nobody has classified yet. Add it to `ORG_EXPORT_INCLUDED` or `ORG_EXPORT_EXCLUDED` (with a reason) in `packages/db` before exporting.
- Live state that belongs to this install stays out: invites, link codes, rate counters, Stripe billing, suspensions, the fair-claim marks and audit seals. The header keeps each workspace's last seal hash. `ORG_EXPORT_EXCLUDED` in `packages/db` lists every such table with its reason.

### Import or restore an org

Use this to bring an org's bundle into another install (a move) or back over itself (a one-org restore). It runs on the owner's database login, the same one as the export, and that login must be allowed to turn triggers off for its session (a superuser, or `GRANT SET ON PARAMETER session_replication_role TO <owner>` on Postgres 15 or later).

```sh
# Move: the org must not exist here.
DATABASE_URL="$OWNER_DATABASE_URL" pnpm --filter @relay/api org:import -- --in /secure/path/org_....jsonl

# Restore one org over itself: suspend it first (operator console, or
# POST /operator/orgs/org_.../suspend with a reason), and wait until none of its jobs is leased.
DATABASE_URL="$OWNER_DATABASE_URL" pnpm --filter @relay/api org:import -- --in /secure/path/org_....jsonl --replace
```

- Both install and bundle must be on the same migration. Export again after upgrading the source, or upgrade the target first.
- Everything happens in one transaction. Exit 2 with `org-import: <reason>` means nothing changed: a cut or edited bundle, another migration, the org already here (use `--replace`) or not here, not suspended, a leased job, an address another org holds, or a row pointing at something the bundle lacks.
- The org always lands suspended. Check it (members, workflows, last runs), then lift the suspension from the operator console or `POST /operator/orgs/{orgId}/unsuspend`. Jobs leased on the source come back ready.
- A replace keeps this install's audit trail for the org and adds one `org_imported` row per workspace with the bundle's SHA-256 and the source's last seal. Everything else of the org is what the bundle holds: rows made after the export are gone, so tell the tenant.
- A bundle older than a workspace created since can't replace the org; the tool names the audit rows it would orphan. Use the whole-database restore for that.
- Accounts already on the install keep their password and settings; people new to this install sign in through a password reset or SSO.

### Limits per tenant

| Limit | Applies per | Where it's set |
|---|---|---|
| Accepted hooks, hooks per address | Workflow, client address | Rate limits |
| Platform requests | API key | Rate limits; a workspace admin can change it for their workspace |
| Platform requests, signed in | Person, across their sessions and workspaces | `RELAY_RATE_SESSION` on the api only (REQ-787) |
| Ready jobs before 503 `queue_full` | Workspace | Queue admission |
| Time one request may hold a database connection | Request | `DATABASE_HOLD_CAP_MS`, off by default (Database roles, Hold cap) |
| Run retention | Workspace, capped by the org plan's `retention_days` | Run retention (REQ-753) |
| AI budgets, runtime settings | Workspace | AI budgets, Admin API |

Every org has a plan in `org_plans` (REQ-750): `org_default` gets `unlimited`, Stripe billing sets `free` or `team` (Stripe billing), and daily usage per org is counted with `RELAY_USAGE_METERING` on (Usage metering). Only retention reads a plan's limits on `main`; enforcing the rest is REQ-752, in review. To see an org's plan, as the owner: `SELECT plan_key, limits FROM org_plans WHERE org_id = '<org_…>';`.

### Troubleshooting

**One org's backlog is delaying the others.** Today's claim takes the oldest due job from any org, so a flood from one org delays every other org by its drain time (E-034, [CAPACITY.md](CAPACITY.md#per-tenant-numbers)).

- Check who holds the due work:
  ```sql
  SELECT org_id, count(*) AS due FROM jobs
   WHERE state = 'ready' AND run_at + priority_ms * interval '1 millisecond' <= now()
   GROUP BY 1 ORDER BY 2 DESC LIMIT 10;
  ```
- If the runs are unwanted, cancel them (Bulk cancel and re-run) or revoke the keys sending them. If they are real, add workers to drain faster, and lower `RELAY_MAX_READY_JOBS` if a smaller per-workspace queue suits every tenant. In multi mode the operator can suspend the org (REQ-780): new runs are refused, its queued jobs, eval runs and expired leases stay as they are, unclaimed, and runs already holding a lease finish. Lifting the suspension resumes them on the next poll. While suspended, its work is left out of `relay_queue_depth`, `relay_jobs_due_or_leased` and `relay_org_jobs_due` (only a lease a worker still holds counts), so the noisy-neighbour alert clears and the Prometheus KEDA trigger stops scaling for it (D-2269). The PostgreSQL KEDA trigger (`keda.trigger=postgresql`, the default) still counts its due work, so workers may not scale down: use `keda.trigger=prometheus` on a multi install that suspends orgs. The plain claims walk past its backlog on every poll: with a deep backlog run the fair claim (`RELAY_FAIR_CLAIM=on`, REQ-742), which drops the org before reading its jobs. Apply migrations before rolling out workers: a multi worker fails every claim until the suspension function (D-2266) exists, and its eval claim until `relay_suspended_workspace_ids` (D-2268) does.

**A signed-in call gets 400 `A signed-in request needs the X-Relay-Workspace header naming a workspace`.** The client sent no workspace, or a malformed one (`ws_` and up to 64 letters, digits, `_` or `-`). See Roles and logins for the console.

**A signed-in call gets 404 on every route.** The person isn't a member of the workspace the header names; the security log records `session_forbidden` with reason `not_member`. Add them to that workspace, or send the right id.

**A signed-in call gets 403 `totp_enrolment_required`.** The account shares an org and has no TOTP. The person turns it on from the account page; the account routes stay open so they can.

**A signed-in call gets 429 `rate_limited`.** The person passed `RELAY_RATE_SESSION` in the window, across all their sessions. Watch `relay_rate_limited_total{scope="session"}`; raise the value on the api only if the traffic is real.

**An api log line says `no tenant context: this call ran outside a request or a per-workspace task`.** In multi mode, code asked for the workspace outside a request or a per-workspace task and was refused (`UnscopedError`); a transaction refused this way rolls back before its first statement. Treat it as a bug in that code path and note the route or job on the line.

**A tenant's steps fail `destination_blocked`.** The SSRF guard refused the host. A step aimed at one of the platform's own services or a metadata address is the guard working: tell the tenant, don't allowlist. See SSRF guard.

**Requests get 503 `database_busy`.** The hold cap cut a request transaction that held its connection too long, usually one tenant's slow requests. Find them as Database roles, Hold cap says.

**A tenant reports seeing another tenant's data.** Treat it as a security incident ([PLAYBOOK section 15](PLAYBOOK.md#15-incidents-and-postmortems)). Keep the reporter's request ids, times and what they saw, then check the reported id's workspace as the owner (`SELECT id, workspace_id FROM runs WHERE id = '<run_…>'`, and the same for the table the id belongs to), that the api login is still held by RLS (the query under Settings and startup checks), and that no `relay_api` policy was loosened (`SELECT tablename, policyname, qual FROM pg_policies WHERE 'relay_api' = ANY (roles) ORDER BY 1;`). The worker's `USING (true)` policies are expected until REQ-714 part two. If you can't name the path, stop the api until you can. Add the route to the leak matrix (`apps/api/test/leak/leak-matrix.ts`) before the fix merges, and record the incident in DECISIONS.md.

### Upgrading to the v3 schema

These notes apply to every install, single or multi, taking a release with the v3 migrations (0131 on).

1. **Single mode is unchanged.** `RELAY_TENANCY` defaults to `single`, graded refuses `multi`, and a single install keeps client workflow ids, the demo token and its one org. Nothing needs setting.
2. **Read three migrations before deploying on a large database.** 0140 adds `workflows.slug` and fills it from the id in one statement; workflows are few, so it is quick. 0142 sets a 5 s `statement_timeout` on the group roles, which a login only gets when it is set on the login itself (Database roles; undoing it is under Undoing 0036, 0037 or 0142). 0143 and 0144 add and fill `jobs.org_id`: prebuild 0144's index (Indexes on a large table) and plan the fill (Backfills on a large table).
3. **New settings, all off or unchanged by default.** `RELAY_SSRF_DENY` works in both modes: put the host's public address in it. `DATABASE_HOLD_CAP_MS` (0, off), `RELAY_USAGE_METERING` and `RELAY_BILLING` are off. `RELAY_RATE_SESSION` only applies in multi mode.
4. **Moving a single install with data to multi mode** follows "Switch a single install to multi mode" under Multi mode, which comes with the upgrade drill (REQ-783, in review). Until that section is on `main`, take a backup before any switch and keep the install to its one org, so it can still go back to single.

## Chaos controls (demo deployment only)

The demo's Kill worker button (REQ-490, REQ-491) runs from `compose.demo.yaml` only. Never load that file on a production or graded host.

1. Set `RELAY_CHAOS_TOKEN` and `CHAOS_GATE_TOKEN` to two different random values of 32 characters or more (`openssl rand -base64 32`), `RELAY_DEMO_SECRETS_KEK` to `openssl rand -base64 32`, and `RELAY_DEMO_GITHUB_TOKEN` to another value of 32 characters or more, then `docker compose -f compose.yaml -f compose.demo.yaml --profile demo up -d`. Compose refuses to start the demo without each one.
2. Check what the gate may kill: `docker compose -f compose.yaml -f compose.demo.yaml exec chaos node -e "fetch('http://chaos-gate:8097/targets',{headers:{authorization:'Bearer '+process.env.CHAOS_GATE_TOKEN}}).then(r=>r.text()).then(console.log)"`. Only this stack's `worker` containers should be listed: the gate takes the compose project name as `CHAOS_GATE_PROJECT` and ignores labelled containers of any other project on the same daemon.
3. Kill the worker holding a run: `POST http://chaos:8096/runs/{runId}/kill-worker` with `Authorization: Bearer $RELAY_CHAOS_TOKEN`, from a container on the compose network. 202 means the gate sent SIGKILL; 409 means the run holds no lease or its worker isn't a labelled container of this compose project; 429 means another kill happened in the last 30 s.

If the controller answers 502 `gate_failed`, read `docker compose logs chaos chaos-gate`: a gate status of 404 `not_found` means `CHAOS_GATE_URL` points at the wrong path or host, a 503 `gate_state_unavailable` means the gate can't write its `chaos-gate-state` volume, and anything else means Docker refused or timed out. The last kill's time lives on that volume, so a restarted gate still waits out the 30 s; `docker compose down -v` clears it. If it can't open the socket, the host's socket isn't at `/var/run/docker.sock`; change the mount in the overlay, not `DOCKER_SOCKET` alone.

### The demo as a hosted trial (REQ-490)

The overlay also runs the stack as a hosted trial (REQ-486): production profile, seeded workflows, two workers on a 10 s lease, and a Caddy edge on `RELAY_DEMO_EDGE_PORT` (8088) as the only port published beyond loopback. The edge sends `/chaos/demo/*` to the controller, answers 404 for any other `/chaos/` path, and sends the rest to the api. Put TLS in front of the edge on a public host, and list that proxy in the edge's `trusted_proxies` (see the comment in `apps/chaos/edge.Caddyfile`), or every visitor shares one per-address limit; set `RELAY_DEMO_TOKEN` as for any production api.

- A visitor gets a token from `POST /demo/visitors`, starts a run with `POST /demo/runs`, then calls `POST /chaos/demo/runs/{runId}/kill-worker` with that token. 404 means the run isn't theirs, 409 `not_leased` means no step is running right now (a run inside a `delay` holds no lease), 429 `too_soon` means someone killed a worker in the last 30 s, and 429 `rate_limited` means that address made more than 60 visitor calls this minute.
- The gate starts the killed worker again after `CHAOS_RESTART_AFTER_MS` (10 s). The controller sets the mock world to 3 s a call (`RELAY_DEMO_MOCK_LATENCY_MS`) and sets it again every minute, so a restarted mock world gets it back.
- The console's `#/try` page shows a Kill worker button and these counters whenever `/chaos/demo/stats` answers, and leaves them out where it answers 404.
- `GET /chaos/demo/stats` gives kills since the controller started, current worker lease holders while the kill gate is on, the caller's own last successful kill and takeover, and the side effects the mock world executed, replayed and carried out twice. `duplicates` above 0 is a bug: stop the demo and keep the ledger (`GET /admin/ledger` on the mock world).
- Email in the demo goes through the controller's relay on port 9211 (`RELAY_DEMO_EMAIL_PORT`, the workers' `NOTIFY_EMAIL_URL`). `POST /chaos/demo/email-outage` with a visitor token closes that port for 45 s (`RELAY_DEMO_EMAIL_OUTAGE_MS`): an email step's connection is refused, so it fails after its two retries with proof that nothing was sent, and the run can be recovered once email is back. 202 gives `email_down_until`; 429 `too_soon` means an outage started less than a minute ago. `/chaos/demo/stats` shows `email_down_until` too. A send already in flight finishes; one caught connecting at the instant the port closes is reset, ends unknown and blocks recovery for that run. If the relay can't take its port back, it logs `email relay could not listen again` each second and stats keep showing email down.
- Demo workers call the scripted demo model on the chaos controller (`AI_BASE_URL=http://chaos:9212/v1`, model `relay-demo-scripted`). It answers only the showcase templates' sample inputs, from their samples; any other input fails the AI step with `upstream_http` 422 and the message "the scripted demo model only answers the showcase samples". That's expected, not an outage. Production redaction masks emails and phone numbers in prompts, so a sample input that carried one could never match; keep showcase sample texts free of them. Its log lines `scripted model answered` and `scripted model refused a prompt` name the step and sample.
- The showcases are the templates themselves: with `RELAY_SEED_DEMO=showcase` (only the demo overlay sets it), `migrate` publishes `wf_refund_once` and `wf_triage_guarded` from `templates/`, each webhook trigger with a fresh random secret (the trial answers `/hooks` with 404 anyway). Their AI steps run on the scripted model above. To show recovery: start "Refund with no double charge" with the "Refund approved" sample (`ord_2001`), press Email outage, approve, and Recover the run once email is back; the counters show the refund carried out once. A database seeded before this still holds the retired `wf_refund_once_demo`; it is no longer listed, and can be left or deleted.
- The incident showcase (`wf_incident_rollback`, REQ-509 part three) is seeded the same way, with its GitHub URL moved to `http://mock-github:9213`, the mock GitHub on the chaos controller. The one-shot `demo-secrets` service stores `GITHUB_TOKEN` as `Bearer $RELAY_DEMO_GITHUB_TOKEN` before the api starts, and keeps it on later starts (`Kept GITHUB_TOKEN: version 1 is active.`). The mock answers only that token (401 `Bad credentials` otherwise) and only the template's sample requests: "Rollback approved" opens pull request #813, "GitHub refuses the revert" (`last_pr` 790) gets 422 `Reference does not exist`, and anything else gets a 422 that fails `open_revert`. Its log lines are `mock GitHub answered` and `mock GitHub refused a request`. The workers' SSRF guard lets `mock-github:9213` through and nothing more. After changing `RELAY_DEMO_GITHUB_TOKEN`, put the new value with `secret-put` (below, without `--if-absent`), or the mock answers 401.
- The mock GitHub keeps what it answered in `demo_mock.github_calls` in the demo database (REQ-574, D-1717), which migration 0209 creates; the controller stops at start if it is missing (Database roles, "Demo mock GitHub ledger login"). A request with the step's `Idempotency-Key` is answered once: a repeat gets the stored answer with `Idempotent-Replayed: true` (log line `mock GitHub replayed a stored answer`), even after `docker compose restart chaos`, and a key reused with another request gets 422 `idempotency_key_reused`. If the database is down the mock answers 503 `ledger_unavailable` and the step retries. Rows older than 24 hours are pruned. To see the ledger: `docker compose exec -T postgres psql -U relay -c "SELECT idempotency_key, status, sample, created_at FROM demo_mock.github_calls ORDER BY id DESC LIMIT 20"`.
- The mock world refunds each seeded order once. With `RELAY_DEMO_ORDER_RESET=true` the controller resets the mock world (`POST /admin/reset`) once the mock-world ledger shows a carried-out refund of any of `ord_2001` to `ord_2003` (checked every 3 s; after the mock world restarts or is reset by hand it can take about a minute to notice a refund) and no run is queued or running, holding a share lock on `runs` for the check and the reset. A run waiting for an approval doesn't hold it (D-1932). `orders_resetting: true` in `/chaos/demo/stats` means it is waiting for a quiet moment; the log line `mock world reset` marks each reset.
- The `#/try` page shows these to visitors: Recover on a failed run (the same plan as the console's Recover dialog), an Email outage panel when the switch is on, and a notice that holds the Start buttons while `orders_resetting` is true.

Repeat the visitor's kill-and-resume end to end with `pnpm drill:demo-kill` (REQ-490, D-1843). Build the images first (`docker compose -f compose.yaml -f compose.demo.yaml --profile demo build`), then run `pnpm drill:demo-kill --up --down`: it starts the overlay as compose project `relay-demo-drill` with fresh tokens, gets a visitor token, waits out an order reset, starts `wf_slow_fulfillment` on `ord_2002`, presses Kill worker twice (`--kills N`, 1 to 5) while a step holds the lease, and waits for the run to end. It prints the run, the kills and the stats before and after as JSON, and exits 1 unless the run succeeded, every kill landed and `duplicates` did not rise. Run on 2026-12-08: two kills landed, the run succeeded, the counters went from 0 to 2 kills with 3 executed, 2 replayed and 0 duplicates. Against a running trial, leave out `--up --down` and point `--edge` (or `RELAY_DEMO_EDGE_URL`) at its edge; `kill_available: false` there (no gate) stops the drill with a message, as the hosted VPS has no kill switch.

Drill on 2026-12-08: a `wf_slow_fulfillment` run on `ord_2003`, the worker killed 1 s in (during the confirmation email) and again during `create_shipment`. Each time the other worker took over within 10 s and resent with the same key; the killed one came back 10 s later. The run succeeded in 50 s with 3 executed, 2 replayed and 0 duplicates. Another visitor's token got 404, no token 401, and `/chaos/runs/...` and `/chaos/targets` through the edge 404.
