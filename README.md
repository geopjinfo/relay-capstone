<!-- doc: vetted 2026-11-27 -->
# Relay

Relay is a durable workflow engine with AI decision nodes. You define a workflow as typed nodes, start it from a webhook or the API, and a worker runs it step by step. Every step is saved, so a killed worker resumes without repeating side effects. AI steps must return schema-valid JSON, and sensitive actions wait for a human approval that the engine enforces.

**Status: designed, not built.** The repo has the design docs, the provided pack, helper scripts and a PR template. `apps/*` and `packages/*` are empty `src` folders, and the dependency list is approved (D-040), so the workspace scaffolding is next. Everything below that describes the running system is the plan, and each command is marked if it doesn't work yet.

## Quick start

Planned. This is the target flow once the scaffolding and compose land: a fresh clone to a green smoke test in under 15 minutes on a laptop with Docker (to be timed at v1.0).

```bash
cp .env.example .env              # leave AI_PROVIDER=mock
pnpm run setup                    # planned: install, compose up, migrate, seed (not `pnpm setup`, a built-in pnpm command)
set -a; . ./.env; set +a          # export RELAY_DEMO_TOKEN for the next command
pnpm verify:smoke                 # the pack's smoke test against the api on 8080
```

`docker compose up -d --build --wait` starts Postgres, the mock world, the mock LLM, a one-shot `migrate` step (migrations and seeds), the api on `127.0.0.1:8080` and the worker, all offline on the mock LLM. The api image runs with `NODE_ENV=production`, which refuses `RELAY_DEMO_TOKEN=change-me`, so set a strong token in `.env` first (`openssl rand -base64 32`); compose reads it from there.

Then open the console at `http://localhost:8080/console/`. The api serves the console build there without auth; every data call it makes still needs the token (REQ-048).

| Task | Command | Works today? |
|---|---|---|
| Setup | `pnpm run setup` | No, planned |
| Test | `pnpm test` | No, planned |
| Lint and typecheck | `pnpm lint && pnpm typecheck` | No, planned |
| Build | `pnpm build` | No, planned |
| Check the pack is intact | `pnpm verify:pack` | Yes |
| Smoke test | `pnpm verify:smoke` | No, until the api and worker run |
| Kill-and-resume drill | Kill the worker during `wf_slow_fulfillment`, restart it, then `pnpm verify:dup` ([procedure](docs/PLAYBOOK.md#kill--9-drill-req-008-req-009-req-026)) | `pnpm verify:dup` yes, once a run exists |
| Mock world and mock LLM without compose | `pnpm mock:world`, `pnpm mock:llm` | Yes |
| REQ coverage, hygiene | `pnpm req:coverage`, `pnpm hygiene` | Yes |

The full command list, ports and stack are in [PROJECT_PROFILE.md](PROJECT_PROFILE.md). The env schema is in [SAD.md section 13](docs/architecture/SAD.md#13-configuration-and-deployment) and will be validated at startup; a bad value stops the process with its name. [.env.example](.env.example) lists every variable for host runs. Compose sets the container URLs itself.

## API

The fixed routes come from the provided contract, [API_CONTRACT.md](pack/docs/API_CONTRACT.md), and sit at the root, unversioned: `GET /workflows`, `POST /workflows`, `POST /workflows/{id}/publish`, `POST /workflows/{id}/trigger`, `POST /hooks/{workflowId}`, `GET /runs/{runId}`, `GET /approvals?status=pending`, `POST /approvals/{id}/approve`. Planned additions (`PUT /workflows/{id}` per D-024, reject, cancel, run history, `/health`, `/ready`, `/metrics`) are in [SAD.md section 5.9](docs/architecture/SAD.md#59-build-and-serve).

- Auth: `Authorization: Bearer <demo-token>` on every route except the webhook. Webhooks use `X-Relay-Secret`.
- Errors: always `{"error": {"message", "code"}}`. The code catalogue is generated from `error-map.ts` into `/docs`, with owners in [SAD.md 13.1.8](docs/architecture/SAD.md#1318-api-conventions-and-compatibility).
- Docs: Swagger UI at [`/docs`](http://localhost:8080/docs) and the OpenAPI JSON at `/docs/json`, generated from the route schemas and served without auth (REQ-047). The committed snapshot is [`apps/api/openapi.json`](apps/api/openapi.json); after a route change, run `pnpm openapi:update` (it needs Docker for the test database, and a POSIX shell) and commit the diff (REQ-085). Every response carries `x-request-id`; send your own to correlate logs (REQ-050).

## Architecture

The full design is [docs/architecture/SAD.md](docs/architecture/SAD.md). This is the short version for a reviewer.

**Context.** Relay sits between the people and callers who start and approve work, and the two outside systems it calls: the mock world (email, chat, orders, shipments) and an AI provider.

```mermaid
flowchart LR
  author[Workflow author] -->|REST + Bearer| relay
  caller[Webhook caller] -->|POST /hooks + X-Relay-Secret| relay
  approver[Approver / operator] -->|browser| relay
  relay[Relay<br/>api, worker, console, Postgres]
  relay -->|Idempotency-Key, timeout| world[Mock world :9210]
  relay -->|chat completions, timeout| ai[AI provider<br/>mock LLM :9001, real model,<br/>or Prism-lite :8090]
```

**Containers.** Two processes and one database. The api never runs a step; the worker never serves the public API.

```mermaid
flowchart TB
  console[apps/console<br/>Vite + React] -->|HTTP JSON + Bearer| api[apps/api<br/>Fastify]
  api --> pg[(Postgres 16<br/>store + queue)]
  worker[apps/worker<br/>claim, lease, run loop] --> pg
  api -.-> engine[[packages/engine]]
  worker --> engine
  worker -->|side effects| world[Mock world]
  worker -->|ai nodes| ai[AI provider]
```

**The five decisions that matter most.**

1. Postgres is the store and the queue (D-002). A step's result and the job's next state commit together.
2. Persist the step and its key `{run_id}:{step_seq}` before the call, and reuse the key on every re-send (D-004).
3. Every write checks the lease's fencing token, `lease_version` (D-003), so a stalled worker can't overwrite progress.
4. The approval gate is a database check, not a prompt (D-006).
5. Every graded behaviour reproduces offline on the pack's mocks and an in-process fake model (D-010).

Where to read more: engine internals in SAD section 6, data model and data governance in section 7, crash windows in sections 9 and 10, security in 11 and 13.1.7, observability in 12, quality targets in 2, risks in 18.

## Deployment view

Local Docker Compose is the target. Ports are published on `127.0.0.1` only (proposal).

| Service | Profile | Port | Role |
|---|---|---|---|
| `postgres` | core | 5432 | Store and queue, volume `pgdata` |
| `mock-world` | core | 9210 | Provided side-effect target with an idempotency ledger |
| `mock-llm` | core | 9001 | Provided OpenAI-compatible mock (answers in prose, never JSON) |
| `migrate` | core | none | One-shot migration before api and worker start (planned) |
| `api` | core | 8080 | REST, webhook, console under `/console/`, `/docs` |
| `worker` | core | internal metrics only | Runs the steps (planned) |
| `jaeger` | addons | 16686, 4318 | Tracing, off by default |
| `prism-lite` | addons | 8090 | Optional AI gateway add-on |

The full diagram, which env each container gets, and the open question about seeds that hard-code `http://localhost:9210` are in [SAD.md section 13](docs/architecture/SAD.md#deployment-view).

## Design decisions

Reasons are in [DECISIONS.md](DECISIONS.md). Decisions still open are listed with their status in [SAD.md section 17](docs/architecture/SAD.md#17-open-decisions-each-needs-a-d-entry).

| | Decision |
|---|---|
| D-001 | Relay is the graded core; add-ons stay outside the engine and are off by default |
| D-002 | Postgres is the store and the queue (`SELECT ... FOR UPDATE SKIP LOCKED`) |
| D-003 | Leases with a fencing token (`lease_version`) |
| D-004 | Idempotency key is `{run_id}:{step_seq}`, persisted before dispatch |
| D-005 | Publish validation is structural; cycles are allowed |
| D-006 | The approval gate is a database check |
| D-007 | AI node: one repair retry with the validation errors, then the step fails |
| D-008 | Templates are path lookups only |
| D-009 | Run statuses are exactly the contract's six |
| D-010 | One `AiProvider` adapter: mock, direct or Prism-lite by config |

## Run state machine

`queued`, `running`, `waiting_approval`, `succeeded`, `failed`, `cancelled`. Planned: this diagram will be generated from the transition table in `packages/engine`.

```mermaid
stateDiagram-v2
  [*] --> queued: trigger (api)
  queued --> running: worker claims
  queued --> cancelled: cancel (api)
  running --> running: step committed
  running --> waiting_approval: approval node
  waiting_approval --> running: approve (api enqueues, worker resumes)
  waiting_approval --> cancelled: reject or cancel (api)
  running --> succeeded: last node done
  running --> failed: step failed, retries out, gate refused, cap hit, reclaim cap, snapshot mismatch
  running --> cancelled: cancel seen between steps (worker)
  running --> cancelled: cancel during a delay or retry wait (api)
  succeeded --> [*]
  failed --> [*]
  cancelled --> [*]
```

A delay or a retry wait keeps the run `running` with no worker holding it. Going over `max_steps` ends `failed` with `max_steps_exceeded`; a rejected approval and a cancel both end `cancelled`. Details: [SAD.md section 8](docs/architecture/SAD.md#8-run-state-machine).

## Exactly-once recovery approach

What Relay does is **effectively-once**: at-least-once dispatch from Relay plus an idempotent receiver. Exactly-once delivery over a network isn't possible; exactly-once effect at the receiver is, and the duplication check proves it.

- **Key scheme.** Every side effect (`notify`, `order_action`, non-GET `http_request`) carries `Idempotency-Key: {run_id}:{step_seq}`. A loop iteration gets a new `step_seq`, so it's a new effect; a retry or a resume of the same step reuses its key. The attempt number is never in the key.
- **Persist before dispatch.** The step row is committed with `status = 'dispatching'` and its key before the call. Then the call runs with no transaction open. Then the result is committed in a second, fenced transaction.
- **The crash window.** If the worker dies after the call landed and before the result was saved, the next worker finds the `dispatching` row and re-sends with the same key. The mock world sees a key it already has and replays the stored response, so the ledger shows one effect and one replay.

```mermaid
sequenceDiagram
  participant W1 as worker 1
  participant DB as Postgres
  participant M as mock world
  participant W2 as worker 2 (or W1 restarted)
  W1->>DB: commit step 3 dispatching, key run_x:3
  W1->>M: POST /shipments, Idempotency-Key: run_x:3
  M-->>M: executes, stores the response
  Note over W1: kill -9 here: effect happened, step not saved
  W2->>DB: claim the expired lease, lease_version + 1
  W2->>M: same key run_x:3
  M-->>W2: stored response, x-mockworld-replayed: true
  W2->>DB: commit step 3 succeeded, replayed = true
```

What the duplication check proves: after a `kill -9` during `wf_slow_fulfillment`, `duplication_check.py` exits 0 when the confirmation email, the shipment and the shipped email each executed exactly once, with replays counted separately. Full design: [SAD.md section 9c](docs/architecture/SAD.md#9c-side-effect-crash-window-reclaim-the-exactly-once-recovery-approach).

## Verification

Smoke test output, the duplication check from a live kill-and-resume, injection testing and the key-scheme answer go in [docs/verification-report.md](docs/verification-report.md). It's a skeleton until the `v1.0-graded` gate. The scripted demo is [docs/DEMO.md](docs/DEMO.md).

## Known limitations

Planned behaviour, written down before it's built so nobody is surprised.

- One api process, and the console polls instead of getting pushed updates.
- After a `kill -9`, a run waits up to one lease TTL (30 s today, 20 s proposed) before another worker picks it up. A graceful stop releases it at once.
- An `ai` step that was in flight during a crash runs again, so its tokens are spent twice.
- The provided mock world keeps its key cache and ledger in memory: a restart mid-drill can repeat a landed effect and voids the duplication result, so drills use `mode: down`, never a restart.
- The provided mock world checks its key cache before executing and stores the response after. Two requests with the same key in flight at once can both execute; backoff and timeouts make that rare, and the duplication check would show it.
- The provided mock LLM answers in prose, so offline the AI happy path is proved only on the in-process fake. The live AI scenes need a real model (`AI_PROVIDER=direct`).
- With `AI_PROVIDER=direct` or `prism`, payload text, which can include customer emails and messages, is sent to the model provider. `mock` keeps everything local.
- Nothing is purged: runs, steps (with the full prompt and model reply of every AI call) and approvals are kept for the life of the database. That suits seeds and synthetic payloads, not real customer data; a purge command is designed but not built (D-123).
- Schedule triggers are accepted at publish but never fire.
- A run that fails after a side effect doesn't undo it: there's no compensation node in the catalog. A sent email stays sent.
- Templated values that land in a URL are percent-encoded (D-059). A templated `order_action.order_id` always is, so `ord_1/../admin` stays one path segment, and a templated value of `.` or `..` fails the step. In an `http_request.url`, a value placed after the host is encoded, while a value that builds the scheme, userinfo, host or port, or that starts right where the host ends, is sent as is: template the whole base URL only from a source you trust. A literal `order_id` in the definition is sent as written.
- `http_request` fails the step on any non-2xx, so a workflow can't branch on the status, and a resolved URL that isn't `http` or `https` fails with `invalid_url`.

## Glossary

| Term | Means |
|---|---|
| Checkpoint | One fenced transaction that moves a run forward: a step row, the run's position and the job's state commit together. A side-effect step has two |
| Effectively-once | At-least-once sending plus a receiver that dedupes on the key, so each effect happens once |
| Fence | The first statement of every checkpoint: `UPDATE jobs ... WHERE lease_version = $n`. Zero rows means the lease is gone |
| Lease | A worker's time-limited claim on a run's job, renewed by a heartbeat |
| `lease_version` | The fencing token. It goes up by one on every claim |
| Reclaim | A claim that takes a job whose lease expired, after a crash or a stall |
| `step_seq` | A step's 1-based position in a run. Loop repeats get new ones; retries don't |
| Open step row | A step in `dispatching`, `retry_wait` or `waiting`. A resume continues it instead of starting a new one |
| Replay | The receiver returning its stored response for a key it has already seen |
| Gate | The check before a `requires_approval` node: the most recent approval this run passed must be `approved` |
| Parked | A job waiting for an approval decision; no worker holds it |
| Due | A job whose `run_at` has passed, so it may be claimed |
| Transient, permanent | Error classes. Transient errors (timeouts, connection errors, 5xx, 408, 429) are retried; everything else fails the step |
| Snapshot | The copy of the definition a run takes at trigger time and executes, whatever happens to the workflow later |

## Docs

| Doc | For |
|---|---|
| [docs/architecture/SAD.md](docs/architecture/SAD.md) | How it's built, with open decisions and risks |
| [docs/architecture/addons.md](docs/architecture/addons.md) | The four add-ons |
| [specs/requirements.md](specs/requirements.md) and [docs/traceability.md](docs/traceability.md) | Requirements and which test proves each |
| [DECISIONS.md](DECISIONS.md) | Why we chose what we chose |
| [docs/CODING_STANDARDS.md](docs/CODING_STANDARDS.md) and [docs/PLAYBOOK.md](docs/PLAYBOOK.md) | How code is written, and how we work |
| [docs/RUNBOOK.md](docs/RUNBOOK.md) | What to do when something goes wrong |
| [EXPERIMENTS.md](EXPERIMENTS.md) and [CHANGELOG.md](CHANGELOG.md) | Measurements, and what changed |
| [pack/](pack/) | The provided contract, data and scripts, never edited |
