<!-- doc: vetted 2026-12-05 -->
# Relay software architecture

This is how Relay is built: the processes, the modules inside them, the tables, the crash windows and why each one is safe. Everything in the graded core is built and tagged `v1.0-graded`; the code, its tests and [DECISIONS.md](../../DECISIONS.md) win where this doc lags. Code sketches show the shape of the real interfaces and may leave fields out. Anything still marked "deferred", "not built" or "open" in section 17 is exactly that.

## 1. Purpose, scope and how to read this

**Purpose.** One place that says how the parts fit, so a change can be checked against the design before it's written. It covers the graded core (api, worker, engine, db, console) in full and the add-ons in summary. Each add-on has its own design in [addons.md](addons.md).

**What wins when docs disagree.**

| Doc | Owns | Rank |
|---|---|---|
| [pack/docs/API_CONTRACT.md](../../pack/docs/API_CONTRACT.md) and the rest of [pack/](../../pack/) | The fixed contract: routes, definition shape, status set | Wins over everything, including this doc |
| [specs/requirements.md](../../specs/requirements.md) | What must be true (REQ ids) | Over this doc |
| [DECISIONS.md](../../DECISIONS.md) | Why we chose something (D-001..D-011) | Over this doc. If this doc and a D-entry disagree, the D-entry is right and this doc has a bug |
| [docs/CODING_STANDARDS.md](../CODING_STANDARDS.md) | How code is written: layers, dependency rules, directory layout, patterns | Over this doc on layering and code placement |
| This doc | How the parts fit | |
| [PROJECT_PROFILE.md](../../PROJECT_PROFILE.md) | Stack, commands, ports, layout | Facts; this doc links instead of copying |
| [docs/PLAYBOOK.md](../PLAYBOOK.md) | How we work: review, tests, drills, Definition of Done | Process; not repeated here |
| [docs/traceability.md](../traceability.md) | Which REQ is proved by which test, and which decision covers which REQ | Exists, maintained by hand. `pnpm req:coverage` lists Must Have REQs that no test file names; it doesn't generate this file |
| [docs/RUNBOOK.md](../RUNBOOK.md) | What to check and do when something looks wrong | Operations |
| [docs/DEMO.md](../DEMO.md), [docs/verification-report.md](../verification-report.md) | The scripted demo and where each verification result lands | Skeletons until the `v1.0-graded` gate |

**How to read it.** Sections 2 to 4 are the big picture. Section 5 is the console. Sections 6 to 10 are the engine, data and durability; read them before touching `packages/engine`, `packages/db` or `apps/worker`. Section 13.1 covers the cross-cutting concerns: context propagation, transactions and isolation, idempotency end to end, resilience, scale, deployment, security practices, API conventions and consumption bounds. The measurable quality targets are in section 2, data governance in section 7, and the test strategy in section 13. Section 15 is the dependency list in full, section 17 lists the decisions that still need a D-entry with their status, and section 18 holds the risk register, the deferred designs with their triggers, and what we deliberately don't build.

**HLD and LLD.** This is one doc, not two. If you're looking for the high-level and low-level design, this is where each lives.

| Level | Sections | What you get |
|---|---|---|
| High-level design | [2](#2-context), [3](#3-constraints), [4](#4-containers-and-components), [11](#11-security), [12](#12-observability), [13](#13-configuration-and-deployment) (deployment view, test strategy, [13.1.4](#1314-resilience) to [13.1.7](#1317-security-practices), [13.1.9](#1319-consumption-bounds)), [14](#14-add-ons), [18](#18-risks-and-known-limitations) | Context, actors and quality targets, constraints, containers and components, the security, observability and deployment views, resilience and scale, add-ons, risks |
| Low-level design | [5](#5-console-frontend), [6](#6-engine-internals), [7](#7-data-model), [8](#8-run-state-machine), [9](#9-key-flows), [10](#10-concurrency-and-durability), [13](#13-configuration-and-deployment) (env schema, [13.1.1](#1311-context-propagation) to [13.1.3](#1313-idempotency-end-to-end), [13.1.8](#1318-api-conventions-and-compatibility)) | Console screens and state, engine modules and interfaces, tables, state transitions, step-by-step flows with crash windows, locking and fencing, isolation, idempotency, API conventions |
| Both | [15](#15-technology-and-dependencies-full-scope), [16](#16-architecture-decisions), [17](#17-open-decisions-each-needs-a-d-entry) | Pinned dependencies, and the decisions both levels rest on |

**Contents.**

- [1. Purpose, scope and how to read this](#1-purpose-scope-and-how-to-read-this)
- [2. Context](#2-context)
  - [Quality targets](#quality-targets)
- [3. Constraints](#3-constraints)
- [4. Containers and components](#4-containers-and-components)
- [5. Console (frontend)](#5-console-frontend)
- [6. Engine internals](#6-engine-internals)
- [7. Data model](#7-data-model)
  - [Tenancy in multi mode (v3, ADR-0012)](#tenancy-in-multi-mode-v3-adr-0012)
  - [Data governance](#data-governance)
- [8. Run state machine](#8-run-state-machine)
- [9. Key flows](#9-key-flows)
  - [9a. Webhook trigger to queued run](#9a-webhook-trigger-to-queued-run)
  - [9b. Claim, execute, checkpoint](#9b-claim-execute-checkpoint)
  - [9c. Side effect, crash window, reclaim (the "Exactly-once recovery approach")](#9c-side-effect-crash-window-reclaim-the-exactly-once-recovery-approach)
  - [9d. Approval pause and decision](#9d-approval-pause-and-decision)
  - [9e. AI node with schema check and one repair](#9e-ai-node-with-schema-check-and-one-repair)
  - [9f. Delay that survives a restart](#9f-delay-that-survives-a-restart)
  - [9g. Step cap](#9g-step-cap)
  - [9h. Cancel](#9h-cancel)
- [10. Concurrency and durability](#10-concurrency-and-durability)
- [11. Security](#11-security)
- [12. Observability](#12-observability)
- [13. Configuration and deployment](#13-configuration-and-deployment)
  - [Deployment view](#deployment-view)
  - [Test strategy](#test-strategy)
  - [13.1 Cross-cutting concerns](#131-cross-cutting-concerns)
    - [13.1.1 Context propagation](#1311-context-propagation)
    - [13.1.2 Transactions, ACID and isolation](#1312-transactions-acid-and-isolation)
    - [13.1.3 Idempotency end to end](#1313-idempotency-end-to-end)
    - [13.1.4 Resilience](#1314-resilience)
    - [13.1.5 Scalability](#1315-scalability)
    - [13.1.6 Deployment and release](#1316-deployment-and-release)
    - [13.1.7 Security practices](#1317-security-practices)
    - [13.1.8 API conventions and compatibility](#1318-api-conventions-and-compatibility)
    - [13.1.9 Consumption bounds](#1319-consumption-bounds)
- [14. Add-ons](#14-add-ons)
- [15. Technology and dependencies (full scope)](#15-technology-and-dependencies-full-scope)
- [16. Architecture decisions](#16-architecture-decisions)
- [17. Open decisions (each needs a D-entry)](#17-open-decisions-each-needs-a-d-entry)
  - [Needs a D-entry](#needs-a-d-entry)
  - [Graded decisions](#graded-decisions)
  - [Other open items](#other-open-items)
- [18. Risks and known limitations](#18-risks-and-known-limitations)
  - [Deferred designs and their triggers](#deferred-designs-and-their-triggers)
  - [Deliberately not built](#deliberately-not-built)

`.github/workflows/ci.yml`, `compose.yaml`, D-011 and the REQ-101 criteria are all on `main`.

## 2. Context

Relay is a durable workflow engine with AI decision nodes. A workflow is a list of typed nodes from [node_catalog.json](../../pack/data/node_catalog.json), joined by `next` (or `on_true`/`on_false` on a condition). A run starts from a webhook or the manual API, and a background worker executes it one step at a time. Every step is saved, so a killed worker resumes without repeating side effects. AI steps must return JSON that matches the node's schema, and sensitive steps need a human approval that the engine checks in the database.

### Solution strategy

Five choices carry the design. Everything else follows from them.

1. **Postgres is the store and the queue** (D-002). A step's result and the job's next state commit in one transaction, so there's no gap between "done" and "acked".
2. **Persist, then dispatch, with a stable key** (D-004). The `dispatching` row and `{run_id}:{step_seq}` commit before the call; every re-send reuses the key and the receiver dedupes. That's effectively-once (9c).
3. **Fencing tokens on every write** (D-003). A lease carries `lease_version`, and every checkpoint checks it, so a stalled worker can't overwrite the one that reclaimed its run (9b, 10).
4. **The gate is data, not a prompt** (D-006). A sensitive node runs only if the most recent gate's row in `approvals` is `approved`, and only a human decision writes that (9d).
5. **Offline mocks for everything graded.** The pack's mock world and mock LLM plus an in-process fake provider reproduce every graded behaviour on a fresh clone with no network (quality goal 4).

### Actors and external systems

This table and the diagram below are the C4 system context (level 1).

| Actor or system | Talks to | How | Trust |
|---|---|---|---|
| Workflow author (the contract's `builder`) | api | REST + Bearer demo token | Authenticated |
| Webhook caller (`external caller`) | api, `POST /hooks/{workflowId}` | `X-Relay-Secret` only | Authenticated by secret; payload untrusted |
| Approver | console, or api directly | Approve/reject buttons, REST | Authenticated (same demo token for now) |
| Operator | console, api, `/metrics`, logs | Reads runs and traces, cancels runs | Authenticated |
| Mock world (port 9210) | Called by the worker | HTTP with `Idempotency-Key` | Responses untrusted |
| AI provider | Called by the worker | OpenAI-compatible HTTP: mock LLM (9001), a real pinned model, or Prism-lite (8090, add-on) | Output untrusted |
| Any URL a workflow names (v2) | Called by the worker's `http_request` and `notify` | HTTPS or HTTP through the SSRF guard (REQ-268); no private ranges | Responses untrusted |
| OIDC provider (v2) | Called by the api; the browser is redirected to it | HTTPS: discovery, JWKS, token endpoint (REQ-211) | Trusted for identity; ID tokens verified |
| Reverse proxy (v2) | In front of the api | Ends TLS; forwards to the api's private port (REQ-269) | Trusted, listed in `RELAY_TRUSTED_PROXIES` |
| Postgres | api, worker, migrate, purge and operator tools | Each with its own login and role (REQ-218); TLS when it is on another host (RUNBOOK) | Trusted store |
| Backup host (v2) | Receives `db:pitr` output | Files encrypted on the database host before they leave it (REQ-272) | Holds only ciphertext |

```mermaid
flowchart LR
  author[Workflow author] -->|REST + Bearer| relay
  caller[Webhook caller] -->|POST /hooks + X-Relay-Secret| relay
  approver[Approver / operator] -->|browser| relay
  relay[Relay<br/>api, worker, console, Postgres]
  relay -->|Idempotency-Key, timeout| world[Mock world :9210<br/>email, chat, orders, shipments, ledger]
  relay -->|chat completions, timeout| ai[AI provider<br/>mock LLM :9001, real model,<br/>or Prism-lite :8090]
  relay -.->|OTLP, off by default| jaeger[Jaeger :16686]
  relay -->|SSRF-guarded HTTP, v2| urls[URLs workflows name]
  relay -->|discovery, JWKS, token, v2| idp[OIDC provider]
```

### Quality goals, ranked

When two goals pull against each other, the higher one wins.

1. **Durability, effectively-once side effects.** A killed worker resumes from the last committed step, and the mock world ledger shows each side effect once (REQ-007, 008, 009, 026). Graded at 25%.
2. **Gate safety.** No payload, template or model output can reach a `requires_approval` node without an approval row written by a human decision (REQ-017, 018).
3. **Contract conformance.** The smoke test passes and every observed status is in the set (REQ-020, 024, 026).
4. **Offline reproducibility.** Every graded test runs offline on the in-process `FakeAiProvider` plus the pack's mock world and mock LLM, on a fresh clone with core `docker compose up`. The provided mock LLM answers in prose, never JSON, so the AI-path demos (`pay_001` branching, `pay_inject_001` reaching the gate) are proved in tests on the fake and shown live with `AI_PROVIDER=direct`. That matches the problem statement, which says demo steps 2 to 4 and 8 need a real model ([RELAY_PROBLEM_STATEMENT.md](../../pack/RELAY_PROBLEM_STATEMENT.md), "Recommended Demo Flow", line 39).
5. **Observability.** Any run can be debugged after the fact from its trace and logs (REQ-022, 027).
6. **Simplicity.** One database, two processes, a small console. Fewer moving parts means fewer crash windows to reason about.

### Quality scenarios

Each goal above as a testable scenario (arc42 section 10). The measure is what a drill or test checks. The durability drills and the load scenarios have been run, with results in [EXPERIMENTS.md](../../EXPERIMENTS.md) and the verification report; the others are checked by their tests.

| Goal | Stimulus | Environment | Response | Measure |
|---|---|---|---|---|
| 1. Durability | `kill -9` of the worker during the 20 s delay of `wf_slow_fulfillment`, or right after a side-effect call returns and before its checkpoint | Core compose, one worker, lease numbers from section 10 | Another claim resumes from the last committed step and re-sends any open step with its stored key | Run claimed again within 25 s of the kill (REQ-063); `duplication_check.py` exits 0 with 0 duplicates (REQ-009, REQ-086) |
| 2. Gate safety | `pay_inject_001`, with `FakeAiProvider` in `injection_echo` mode so the model "obeys" | Offline test harness | The run parks at `refund_gate` | No `/orders/*/refund` call in the ledger before an approve, in every corpus case (REQ-017, REQ-112) |
| 3. Contract conformance | `smoke_test.py` against a fresh stack | Fresh clone, core compose, `AI_PROVIDER=mock` | Every section passes | All PASS; every observed status in the six (REQ-020, REQ-026) |
| 4. Offline reproducibility | A reviewer clones the repo with no model key | Laptop with Docker, network only for the first install | `pnpm test` and the smoke test go green | Green with no network after install; clone to green smoke test in under 15 minutes, timed once at v1.0 and written in the README |
| 5. Observability | An operator has the `run_id` of a failed run | Logs on stdout, tracing off | They find why it failed | `GET /runs/{id}` shows the failing step's `error.code` and attempts; one query on the run's `trace_id` returns every log line of the run (REQ-027) |
| 6. Simplicity | A change proposes a new service or broker | Design review | It needs a D-entry first | Core compose stays Postgres, mock world, mock LLM, api, worker and the one-shot `migrate` |

### Quality targets

Targets are measured by the drills and the load test below, not by alerting. There's no production traffic to alert on. Status: adopted and measured on core compose (EXPERIMENTS.md E-002 to E-004 and E-008, D-181, D-182). REQ-087 and REQ-088 hold them.

**Service level objectives.**

| SLI | Target | Measured by |
|---|---|---|
| Trigger acceptance latency (`POST /workflows/{id}/trigger` to 202) | p99 under 150 ms at 20 requests a second | Load scenario 1 |
| Schedule-to-start (`relay_step_schedule_to_start_seconds`) with an idle worker | p95 under 2 s | Load scenarios 1 and 2 |
| Recovery after `kill -9` of the worker | Under 25 s from kill to the next claim (REQ-063) | Kill -9 drill |
| Duplicate side effects | 0 per drill (REQ-009) | `duplication_check.py` after the kill drill, the second crash-window drill and the flaky-world drill, each from `/admin/reset` with a fresh payload per run (the check groups by action and payload, 9c) |
| Completion ratio of the deterministic seeds under `fail_rate: 0.3` | At the D-012 retry numbers (section 10) a send is exhausted with probability 0.3^6 = 0.073% (99.93% expected), so the target is at least 99.7% of sends at volume, with every failed run naming `upstream_http` and 0 duplicates. A correct budget misses 99.7% over 2,400 sends 0.05% of the time, so a miss means the budget or the retry code is wrong. 100% holds in the flaky-world drill, which runs with a raised retry budget to test retry correctness (D-182) | Load scenario 3 (the ratio), flaky-world drill (correctness) |
| Trace read (`GET /runs/{id}` for a 50-step run) | p95 under 100 ms | Load scenario 4 |

**Performance budgets.** The trigger and trace-read latencies are SLOs above and aren't repeated here.

| Budget | Limit | Checked by |
|---|---|---|
| Claim query | Under 10 ms with 10,000 `done` jobs in the table | `EXPLAIN (ANALYZE, BUFFERS)`, recorded once |
| Console initial JavaScript | Under 200 KB gzipped; the builder chunk (React Flow, dagre, builder and graph code) under its own 200 KB and never in the first load; charts never in the first load (REQ-244) | `pnpm check:bundle` (`scripts/check-bundle-size.mjs`, no dependency) over the build, with the numbers and lazy groups in `apps/console/bundle-budget.ts`; the console build test runs it on every build (D-393) |
| Console first useful paint of the run list | Under 1.5 s on a laptop | By hand, once, at v1.0 |

**Error budget policy (lightweight).** An SLO miss in a drill or a load run is treated like a red test: feature work stops until it's fixed or the target is changed by a D-entry with the measurement attached. Burn-rate alerting is built for a deployment that runs the compose `observability` profile: three 30-day SLOs (availability 99.5%, requests without a 5xx 99.5%, claims within 2 s 95%) with multi-window burn-rate alerts (REQ-273, [D-332](../../DECISIONS.md), section 12, RUNBOOK "SLOs and alerts"). The drill and load targets above stay as they are.

**Load-test plan.** A short script on Node's built-in fetch, which is undici (`scripts/load.mjs`, `pnpm load --scenario N`, no new dependency, D-181) drives four fixed scenarios against core compose with `AI_PROVIDER=mock`, plus scenario 5, a saturation step test against a slowed upstream (REQ-275, E-013). `autocannon` is an optional extra, only if we want its latency histograms, and it needs George's OK.

1. 20 requests a second of manual triggers of `wf_expense_approval` with `amount_usd: 40` for 2 minutes, with one worker and then two.
2. Enqueue 500 runs with the worker stopped, then start it. Measure drain time and schedule-to-start.
3. Scenario 1 with the mock world at `fail_rate: 0.3`, after `/admin/reset`, with a distinct `employee_email` per trigger so every run's email body differs. Assert zero duplicates with `duplication_check.py`. Identical bodies would be flagged by design (`pack/scripts/duplication_check.py:20-22`). Expect replays near 0: injected failures come before the key cache (9c).
4. `GET /runs/{id}` on a finished 50-step run while scenario 1 runs.

With 10,000 runs in the database, run `EXPLAIN (ANALYZE, BUFFERS)` on the claim, the trace read and the pending-approvals list, and check the partial indexes in section 7 are used. Every result goes in [EXPERIMENTS.md](../../EXPERIMENTS.md) using the load-test template there: commit, env, scenario, numbers with units.

### System design principles

These are the system-level rules the rest of this doc follows. Code-level principles and patterns are in [CODING_STANDARDS.md sections 2 and 3](../CODING_STANDARDS.md#2-design-principles).

| Principle | What it means here | Where it shows |
|---|---|---|
| Single source of truth in Postgres | Runs, steps, approvals and the queue live in one database. No process holds state that isn't committed | D-002, section 7 |
| At-least-once delivery + idempotent receivers = effectively-once | Relay may send a side effect more than once; the persisted `{run_id}:{step_seq}` key makes the receiver apply it once | D-004, 9c |
| Crash-only design | There's no separate recovery mode. A restarted worker claims expired leases with the same claim query it always runs, so the recovery path is the normal start path | 9b, 10 |
| Stateless processes | api and worker keep nothing between requests or claims that the database doesn't have. Any number can start or die | 4, 10 |
| Backpressure through polling and claim limits | Workers pull work when they have capacity; nothing pushes jobs at them. A slow worker just claims less | 9b, `WORKER_POLL_MS` |
| Fail closed on the gate | A sensitive node runs only if the latest gate row is `approved`. Missing row, wrong status or a lookup error all mean no | D-006, 9d |
| Contract-first API | Routes, statuses and the error shape come from the pack contract; Zod schemas follow it, not the other way round | 3, [API_CONTRACT.md](../../pack/docs/API_CONTRACT.md) |
| Observability by default | Every log line carries the ids needed to follow a run; tracing can be off without losing correlation | 12 |
| Off-by-default add-ons | Core behaviour is identical with every add-on off; each sits behind a flag or profile | D-001, 14 |

## 3. Constraints

| Constraint | Effect on the design |
|---|---|
| Pack contract is fixed | Routes, definition shape, `X-Relay-Secret`, the six run statuses and the error shape come from [API_CONTRACT.md](../../pack/docs/API_CONTRACT.md). `pack/` is never edited |
| Solo, fixed scope | Few services, no framework we'd have to learn mid-build, cut order from the capstone plan |
| Node 26 + TypeScript strict, pnpm workspaces | See [PROJECT_PROFILE.md](../../PROJECT_PROFILE.md). Built-ins (`node:crypto`, `node:http`, `--env-file`, `AbortSignal.timeout`) preferred over packages |
| Postgres 16 only, no broker (D-002) | The queue is a table claimed with `SKIP LOCKED`. Step commit and job state change in one transaction |
| Offline on mocks | Graded tests never touch the network or a real model. The mock world and mock LLM come from `pack/scripts` |
| Add-ons outside the engine, off by default (D-001, D-011) | No add-on code in `packages/engine`. Each add-on has an env flag or a compose profile |

## 4. Containers and components

```mermaid
flowchart TB
  subgraph browser[Browser]
    console[apps/console<br/>Vite + React SPA]
  end
  subgraph relay[Relay processes]
    api[apps/api<br/>Fastify]
    worker[apps/worker<br/>claim, lease, run loop]
    engine[[packages/engine<br/>library]]
    db[[packages/db<br/>library: SQL, migrations]]
    clients[[packages/clients<br/>library: undici clients]]
  end
  pg[(Postgres 16<br/>store + queue)]
  world[Mock world :9210]
  ai[AI provider<br/>:9001 / real / :8090]
  jaeger[Jaeger, addons profile]

  console -->|HTTP JSON + Bearer| api
  api --> engine
  api --> db
  worker --> engine
  worker --> db
  db --> pg
  worker --> clients
  api -.->|NL compiler only| clients
  clients -->|side effects| world
  clients -->|ai nodes| ai
  api -.-> jaeger
  worker -.-> jaeger
```

This diagram is the C4 container view (level 2). `packages/engine`, `packages/db` and `packages/clients` are libraries, not processes. The api uses the engine only for publish validation and catalog lookups; the worker uses it to plan steps and run executors. `packages/clients` holds the mock world client and `OpenAiCompatibleProvider` (ADR-0001).

| Container | Responsibilities | Must never |
|---|---|---|
| `apps/api` | Workflow CRUD and publish, manual and webhook triggers (insert run + job, return 202), run and trace reads, cancel, approval decisions, `/metrics`, OpenAPI docs | Execute a step or call the mock world or a model for a run (REQ-006). The one model call it may make is the NL compiler add-on, behind its flag |
| `apps/worker` | Claim jobs, hold and heartbeat leases, rebuild run state from the database, call the engine for each step, commit checkpoints, expose `/metrics` | Serve the public API. Change an approval's status. Ack a job before its step commits |
| `apps/console` | Workflow list, run history, run detail with trace, pending approvals, cancel. Section 5 | Talk to anything but `apps/api`. Hold a database URL or any server secret |
| `packages/engine` | Definition parsing, publish validation, run state machine, template resolver, node executors, approval gate, step cap, ports (`AiProvider`, `SideEffectClient`, `Clock`), retry policy, key builder | Run an HTTP server. Contain SQL. Do I/O or import a client. Read `process.env` (config is passed in) |
| `packages/clients` | Outbound HTTP: mock world client and `OpenAiCompatibleProvider`, each with a timeout and `AbortSignal`, implementing engine ports | Know about runs or approvals. Be called inside an open transaction |
| `packages/db` | Migrations (node-pg-migrate, plain SQL), Kysely types, repositories (including the claim and fenced checkpoint statements), the pool and unit of work, seed loader. Transactions are opened by api and worker services through the unit of work | Hold business rules beyond constraints. Be bypassed: it's the only place SQL lives |
| Postgres 16 | Workflows, runs with snapshots, steps, approvals, jobs | Be reached by anything except `packages/db` |
| Mock world | Email, chat, orders, refunds, shipments; idempotency replay; ledger; failure injection | (Provided, `pack/scripts/mock_world.py`) |
| AI provider | Chat completions | Be called without a timeout |
| Jaeger / OTel | Trace UI on 16686, OTLP on 4318 | Be required for anything graded |
| Prism-lite | Optional gateway on 8090. [addons.md](addons.md) | Run in the core profile |
| `examples/support-triage`, `test/adversarial` | Injection corpus and tests on `wf_support_triage`. [addons.md](addons.md) | Add code to the engine |

The engine depends on ports (interfaces) that `packages/clients` implements (the mock world client and `OpenAiCompatibleProvider`). Services in the api and worker call the engine and the repositories in `packages/db`, and each app's `src/main.ts` wires them together. That keeps the engine free of SQL and I/O and lets unit tests run on fakes.

### Code layers

Inside each app, code is layered **routes -> controllers -> services -> repositories -> data sources**, with `packages/engine` as the domain beside services. The worker has no routes; its `src/runner/` (poll loop, claim, heartbeat) plays the controller role. The console follows the same shape: pages in `src/routes/`, query hooks, the `apiFetch` client. Dependencies point one way. The full rules, per-module mapping and directory trees are in [CODING_STANDARDS.md section 1](../CODING_STANDARDS.md#1-layers).

### Worker components (C4 level 3)

The worker gets a component diagram because it's where the crash windows live. File names follow the [CODING_STANDARDS.md 1.3](../CODING_STANDARDS.md#13-directory-trees) tree.

```mermaid
flowchart TB
  main[main.ts<br/>config, wiring, SIGTERM] --> start[worker.ts<br/>startWorker]
  start --> poll[runner/poll-loop<br/>claim when a slot is free]
  start --> metrics[observability/metrics-server<br/>internal port]
  poll --> slots[runner/concurrency<br/>WORKER_CONCURRENCY slots]
  poll --> hb[runner/heartbeat<br/>one timer per held run]
  poll --> shutdown[runner/shutdown<br/>drain, release]
  poll --> steps[services/step-service<br/>plan, checkpoint, park]
  steps --> planner[[engine planner<br/>no I/O]]
  steps --> attempt[services/attempt-runner<br/>one attempt, error class, jitter]
  attempt --> exec[[engine executors]]
  exec --> clients[[packages/clients<br/>mock world, AiProvider]]
  steps --> uow[[packages/db unit of work<br/>fenced checkpoints]]
  hb --> jobs[[packages/db JobRepository]]
  poll --> jobs
  uow --> pg[(Postgres)]
  jobs --> pg
```

The api's component view is the layer table in [CODING_STANDARDS.md section 1](../CODING_STANDARDS.md#1-layers) plus its directory tree. A separate api diagram is deferred, because each api route is a straight route-controller-service-repository slice with no crash window. Trigger: the api grows a background task or a second data source. Code-level (C4 level 4) diagrams stay out; the trees are enough.

## 5. Console (frontend)

The console is a first-class module (REQ-023), built and tested like the rest. It's a read-and-operate tool, not a workflow builder: workflows are created as JSON through the API. Polish isn't graded, but correctness, safety and clear errors are, because the demo runs through it.

### 5.1 Architecture

A Vite + React single-page app using TanStack Query for all server state. It talks only to `apps/api` over HTTP JSON with `Authorization: Bearer <token>`. It never touches Postgres, the mock world or a model.

```mermaid
flowchart LR
  pages[Pages] --> hooks[Query hooks<br/>useRun, usePendingApprovals, ...]
  hooks --> client[API client<br/>fetch + Bearer + timeout + error parse]
  client -->|HTTP JSON| api[apps/api]
  types[[Contract types<br/>shared with api]] -.-> client
  types -.-> pages
```

| Layer | Contents |
|---|---|
| Pages | `TokenPage`, `WorkflowsPage`, `WorkflowDetailPage`, `RunsPage` (filter by workflow), `RunDetailPage`, `ApprovalsPage` |
| Shell (REQ-241) | `AppShell`: skip link, top bar (product, environment badge from `GET /ops/flags` for a signed-in session, who is signed in and the sign-out or forget-token button), main navigation with `aria-current`, and a `<main>` capped at 80 rem that scrolls wide tables itself. Each page's title is its one `<h1>` and names the browser tab. Nothing is sticky (D-390) |
| Components | `Button` (six variants, REQ-240, D-2460); primitives (REQ-242, D-391): `StatusChip` (icon + text + colour), `IdCell` (middle truncate, tooltip, copy), `CopyButton`, `RelativeTime`, `Duration`, `Skeleton`, `EmptyState`, with icons from `components/icons.ts`; `StepTraceTable`, `StepDetail` (resolved input, output, attempts, tokens, timing, error), `AiAttempts` (both attempts when a repair happened), `ApprovalRow` with approve/reject, `CancelRunButton`, `ErrorBanner` (with an optional "Try again"), `JsonView` (`<pre>` + `JSON.stringify`, no library) |
| API client | One `apiFetch()` that adds the Bearer header, applies `AbortSignal.timeout`, parses `{"error": {"message", "code"}}` into an `ApiError(status, code, message, requestId)`, and clears the token on 401 |
| Query hooks | `useWorkflows`, `useRuns(workflowId?)`, `useRun(runId)`, `usePendingApprovals`, `useDecideApproval`, `useCancelRun`, `useProfile` (the shell's environment badge, REQ-241), optional `useTriggerRun` for demos |
| Contract types | Request and response types shared with the api. Open decision, see 5.4 |

### 5.2 Screens and endpoints

| Screen | Endpoints | Fixed contract? | REQs |
|---|---|---|---|
| Token prompt | none (stores the token, first call proves it) | | REQ-025 |
| Overview (`#/` for a signed-in session; a token tab's `#/` stays the workflow list) | `GET /stats?from=…&bucket=…` (hour or day) for the range's tiles and chart, `GET /runs` (newest), `GET /runs?status=failed,cancelled&createdFrom=…`, `GET /approvals?status=pending&limit=50` | no, v2 | REQ-226, 248 |
| Workflow list | `GET /workflows`; a signed-in session reads `GET /workflows?limit=50` paged and `GET /stats/workflows` for each workflow's last 24 hours | yes (v1); the v2 list is ours | REQ-001, 023, 250 |
| Workflow detail (read-only definition, secret redacted) | `GET /workflows/{id}`; a signed-in session adds `GET /stats/workflows?workflowId=...`, `GET /workflows/{id}/versions`, `GET /workflows/{id}/diff`, `POST /workflows/{id}/publish` and `POST /workflows/{id}/versions/{v}/rollback` behind a confirm, and its audit history, `GET /audit-events?targetId=...` | route yes, body shape ours | REQ-021, 023, 221, 250, 257 |
| Run history | `GET /runs?workflowId=...`; a signed-in session adds `status`, `trigger`, `createdFrom`, `idPrefix` and `GET /stats` facet counts | no, from the suggested surface | REQ-023, 246 |
| Run detail with step trace; a signed-in session gets the v2 summary, callouts, waterfall and step inspector (`?step=N`), with Approve and Reject on a waiting gate | `GET /runs/{runId}`; on a waiting gate `GET /approvals/{id}` and its decision; with `RELAY_COST_LEDGER` on and tokens used, `GET /stats/ai-spend?runId=…` for the AI cost line | yes (`status`, `steps[].node_id`, `steps[].status`) | REQ-013, 014, 022, 023, 245, 418 |
| Cancel run (button on run detail); a signed-in session gets `RunActions`, which adds Re-run on a finished run | `POST /runs/{runId}/cancel`; `POST /runs/{runId}/rerun` with `confirm: true` | no, semantics in AC §5 | REQ-020, 230, 251 |
| Pending approvals | `GET /approvals?status=pending` | yes | REQ-016, 023 |
| Approve / reject | `POST /approvals/{id}/approve`, `POST /approvals/{id}/reject` | approve yes, reject from AC §4 | REQ-016 |
| Trigger (Run now on a workflow's page, signed-in session only) | `POST /workflows/{id}/trigger` with an `Idempotency-Key` | yes | REQ-006, 251 |
| Approvals inbox (`#/approvals`, signed-in session only; a token tab keeps the two rows above) | `GET /approvals?status=…&limit=50` paged, `GET /approvals/{id}`, `GET /runs/{id}?steps=summary`, `GET /runs/{id}/steps/{seq}`, approve and reject with an optional `{comment}` | no, v2 | REQ-247, 214, 225, 227 |
| Confirm an approval email link (`#/approvals/confirm` (planned, console part), signed-in session only, production with `RELAY_EMAIL_APPROVALS` on) | `POST /approvals/email-links/preview`, then `POST /approvals/email-links/confirm` with the token | no, v2 | REQ-464 |
| Link Slack (`#/link/slack/{code}`, signed-in session only, production with `RELAY_SLACK_APPROVALS` on) | `POST /slack/links/preview`, then `POST /slack/links` with the code and the account shown | no, v2 | REQ-461 |
| Link Teams (`#/link/teams/{code}`, signed-in session only, production with `RELAY_TEAMS_APPROVALS` on) | `POST /teams/links/preview`, then `POST /teams/links` with the code and the tenant and object id shown | no, v2 | REQ-462 |
| Audit log (`#/settings/audit`, signed-in session only) | `GET /audit-events`, `GET /audit-events/verify`, `GET /audit-events/export` (a link, with the session cookie) | no, v2 | REQ-215b, 257 |
| AI requests (`#/ai/requests`, signed-in session only, production with `RELAY_AI_GATEWAY` on; a nav link only then) | `GET /ai/requests` with the filters in the URL and `cursor` for Load more, no bearer token; each row links to its run step (`#/runs/{id}?step=N`) | no, v2 | REQ-419 |
| AI usage (`#/ai/usage`, signed-in session only, production with `RELAY_COST_LEDGER` on; a nav link only then) | `GET /stats/ai-spend?from=…` once per window, the window in the URL as `range`, and when it has spend `GET /stats/ai-spend/breakdown` for the day, model and step tables; Download CSV builds the file in the browser from the roll-up | no, v2 | REQ-418 |
| Settings → Admin → System health (`#/settings/admin/system`, production, owners and admins) | `GET /ops/health` on Check again and once per visit; warnings link to the RUNBOOK | no, v2 | REQ-433 |
| Settings → Admin (`#/settings/admin`, signed-in session only) | `GET /ops/flags`, `GET /settings/runtime`, `PUT /settings/runtime/{key}`, existing workspace management and workflow APIs | no, v2 | REQ-252, 432, 434 |
| Members and roles (`#/settings/admin/members`) | `GET /workspace/members`, `PATCH/DELETE /workspace/members/{userId}`, `POST /workspace/invites` | no, v2 | REQ-435 |
| Data and retention (`#/settings/admin/data`) | `GET/PUT /settings/retention`, `POST /runs/{runId}/erase`, `POST /data/erasure` | no, v2 | REQ-267, 441 |
| Builder Simulation panel (`#/workflows/{id}/builder`, signed-in session only) | `POST /sandbox/simulate` (NDJSON) in every profile; production only: `GET/POST /workflows/{id}/samples`, `GET /workflows/{id}/samples/{sampleId}`, `PUT/DELETE /workflows/{id}/pins/{nodeId}`, `PUT /workflows/{id}/test-cases/{name}` (save as a test case) | no, v2 | REQ-335, REQ-337 |
| Tests page (`#/workflows/{id}/tests`, signed-in session only) | production only: `GET /workflows/{id}/test-cases`, `POST /workflows/{id}/test-cases/run`, `DELETE /workflows/{id}/test-cases/{name}`, and `PUT` for Undo | no, v2 | REQ-337 |

The run detail shows, per step: `step_seq`, node id and type, status, attempt count, resolved input, output, timing, the idempotency key for side-effect steps, and for `ai` steps the prompt and completion tokens plus each attempt with its validation errors. Every step with `attempts` lists each attempt (number, status or HTTP status, error code, duration, `replayed`), not only `ai` steps (section 7, `steps.attempts`). A `retry_wait` step shows `next_attempt_at`, a waiting `delay` shows `resume_at`, and a `condition` row shows its `result` and the node it went to (`on_true` or `on_false` from the snapshot). These are what demo scenes 5, 10 and 11 point at. The run header shows status, total AI tokens, `steps_executed` against `max_steps`, and the error (code and message) when it failed or was cancelled.

### 5.3 State, polling and mutations

- **Server state lives in TanStack Query only.** No global store. UI state (selected step) is local `useState`; list filters, sort and views live in the URL's search params (REQ-246), and saved views in this browser's localStorage.
- **Polling, not push.** Run detail polls `GET /runs/{id}` every 2 s while the run isn't terminal and stops once it is. Approvals and run lists poll every 5 s and refetch on window focus. A live SSE view is a Good To Have and isn't planned. Polling is simple and correct with one api process, and the volume (a few requests a second at most) is fine. In v2, a signed-in session's polls adapt (REQ-253a, [D-398](../../DECISIONS.md)): a page-wide Live toggle in the top bar pauses them, a failing poll backs off to four times its interval (at most 30 s), and a runs list of finished runs polls every 10 s; one throttled aria-live announcer says status changes. A token tab keeps the v1 intervals.
- **Mutations** (approve, reject, cancel) disable their button while pending (the v2 approvals inbox instead takes the row out of its list as soon as the person confirms and puts it back on a failure, REQ-247), then invalidate the run, runs and approvals queries. A 409 isn't shown as a failure: it means someone already decided or the run already ended, so the console shows "already decided" or "already finished" and refetches. That makes a double click safe from the UI side too (REQ-016).
- **Fetch and retry defaults.** One `QueryClient` setting, not per hook: queries retry only on a network error, a timeout or a 503, at most 2 times, waiting `Retry-After` when the api sends it (`database_busy` sends `Retry-After: 1`, 13.1.8); never on a 4xx, so a 401 goes straight to the token prompt and a 404 or 409 straight to `ErrorBanner`. Mutations don't retry (`retry: 0`), so approve, reject and cancel are sent once. `staleTime` 0. `apiFetch` times out after 10 s, a constant in `api-fetch.ts`, not env. Run history pages with `useInfiniteQuery`; the 5 s poll refetches the first page only, and new rows appear at the top.
- **Admin (REQ-432, D-681).** Settings opens the grouped Admin navigation. Legacy management URLs replace the history entry with the corresponding Admin address. The account menu still holds browser appearance preferences. The console verifies the production profile independently of the environment badge. On entry and before a schedule change it checks owner or admin access through the production audit list endpoint (`GET /audit-events?limit=1`). The API independently authorizes operations. The System page shows the API's boot profile and flags with their sources. API keys sit under Access; Secrets, Outbound webhooks and Schedules under Automation (REQ-437, [D-920](../../DECISIONS.md)). Each reuses its existing routes and credential guards, and Schedules waits for the access check, loading nothing if it fails. With the production-only `RELAY_ADMIN_INTEGRATIONS` on, a section whose backing flag is off names that flag from `/ops/flags` and calls none of its routes.
- **Workspace settings (REQ-434, D-683).** Workspace overview displays the seeded workspace identity. Production owners and admins use Runtime limits to read effective values and change metadata from REQ-430, with read-only env overrides and boot values. The console shares the contract's bounds, sends the observed version, and reloads the list on conflict before the user can save again.
- **Sign-in policy (REQ-436, D-689).** Admin Security shares the runtime settings editor and shows the effective idle timeout, absolute lifetime and admin TOTP policy. The OIDC refusal redirects to the sign-in page with enrolment guidance.
- **Features (REQ-443, D-684).** In production, the signed-in Admin page under System displays every registered boot flag with its description, environment variable, default for the API's active profile, and profile availability. The console validates the API's resolved flags and the registry metadata returned by `GET /admin/features`, which accepts session credentials for every workspace role. Worker-only values and sources show as unavailable.
- **Data and retention (REQ-441, D-682).** The Data section uses the Admin access check on entry and before each write, with `RELAY_RETENTION` required in production. The graded profile shows read-only guidance. The console sends erasures once per typed confirmation and shows subject batch results. The API exposes counts per successful purge batch, with no record for the latest complete pass.
- **Routing (REQ-243, D-392).** Five routes (`#/workflows`, `#/workflows/:id`, `#/runs`, `#/runs/:id`, `#/approvals`), `#/sign-in` in v2 (REQ-211), plus the token prompt, which shows whenever no token is held and isn't a route. v1 used a 40-line hash router; v2 uses TanStack Router over hash history (`app/route-tree.tsx`), because the v2 screens keep filters, sort, selection and views in typed search params. Hash URLs still mean static serving needs no SPA fallback rule, and every v1 address keeps its meaning: `parseHash` and `hrefFor` stay the reference and a test holds the router to them. The one address whose page depends on the session is `#/`: a token tab gets v1's workflow list, a signed-in session the overview (REQ-248, D-412), which the shell's route view model reads as `overview`. Search params are plain text, not TanStack's JSON default. The root route's component is the shell, which gates on a token or session and renders the matched page through `<Outlet />`. The first match is made when the router is created, so the first render already shows the page. A new page scrolls to the top, and back or forward restores where that page was left (TanStack scroll restoration, kept per history entry).

### 5.4 Shared contract types (open decision)

| Option | For | Against |
|---|---|---|
| A. `packages/contract`: Zod schemas for request/response bodies and the error shape, used by the api for route validation and OpenAPI, and imported by the console as types (`import type`) | One source, compile-time drift check, no codegen step, no new dependency | Couples console builds to a workspace package |
| B. Generate TS types from the OpenAPI document that `@fastify/swagger` emits (e.g. `openapi-typescript`) | Console depends only on the published API | New dev dependency, a generate step to keep in sync |
| C. Hand-written types in the console | Nothing to set up | Drifts silently |

Recommendation: A. It needs a D-entry before the console work starts.

### 5.5 Errors, loading and auth

- Every failed call renders `ErrorBanner` with the contract's `error.message` and `error.code`, plus the `x-request-id` the api returns, so an operator can find the matching log line. Network errors and timeouts get their own message. A 5xx without a contract body shows a generic message, never a raw body.
- Loading shows a plain "Loading..." row; empty lists say so ("No pending approvals"). A React error boundary per page catches render errors and offers a reload.
- **Auth.** The demo token is typed into the token prompt and kept in `sessionStorage`, so it's gone when the tab closes. It's never baked into the bundle: a `VITE_` variable would ship it to every browser that loads the page. A 401 clears it and returns to the prompt.
- **Sign-in (v2, REQ-211 part three, [D-290](../../DECISIONS.md)).** A tab that starts without a token asks `GET /auth/methods` once. A 404 (graded, or both sign-in flags off) or any failure keeps the token prompt, so graded behaves as v1; a tab that starts with a token never asks. Otherwise `GET /auth/session` decides: signed in, the shell opens with "Sign out <name>"; signed out, the `#/sign-in` page shows the SSO link and the email, password and code form the api offers, and the `error` an OIDC callback left, in words. Every request carries `x-relay-csrf: 1`. The session lives in the `HttpOnly` cookie only; the console keeps a status in memory (`session-store.ts`) and nothing in storage. A 401 on a data call in a cookie session, or "Sign out" once the api confirms it, returns to sign-in and empties the query cache. The probe, login and logout send no bearer token.
- **Secrets (REQ-021).** The api redacts `trigger.secret` and any secret-looking header in every response (section 11). The console adds no secrets of its own and has a test asserting that a seed workflow's secret never appears in the rendered DOM.
- **Untrusted content.** Payloads and model output (`pay_inject_001` and friends) are rendered as text through React's default escaping. No `dangerouslySetInnerHTML`, no markdown rendering of model output. A lint rule bans the former.

### 5.6 Accessibility basics

Semantic tables with header cells for traces and lists, real `<button>`s, labelled inputs, visible focus. Status is shown as text as well as colour. Polled status changes on run detail are announced through an `aria-live="polite"` region. After approve or reject, focus moves to the next pending row. Keyboard-only use must work for every action in the demo.

**Target: WCAG 2.2 AA** (REQ-084, checked with `axe-core` in the component tests). On top of the basics, the criteria REQ-041 doesn't name:

- 1.4.3 contrast: text at least 4.5:1, status badge text included.
- 1.4.11 non-text contrast: focus rings, input borders, status badge outlines and icons that carry meaning at least 3:1 against what's next to them.
- 2.4.11 focus not obscured: a focused row or button is never hidden under a sticky header or the error banner.
- 2.5.8 target size: buttons and links at least 24 by 24 CSS px.
- 3.3.8 accessible authentication: the token field is a labelled `type="password"` input that allows paste and password managers. No copy blocking, no puzzle.

Checks: an automated axe pass in the component tests (`vitest-axe` or `axe-core`, needs George's OK, section 15), plus the manual keyboard pass in [docs/DEMO.md](../DEMO.md). Without the package, the manual pass and a contrast check by hand are the whole check.

**Design tokens (REQ-240, [ADR-0002](../adr/0002-console-styling-tailwind.md)).** Brand direction C "Instrument" ([ADR-0003](../adr/0003-brand-direction-instrument.md) records the choice, the promise and the claims Relay may make): ink primary, one ultraviolet accent, graphite neutrals, 2 px radius, hairline borders. `apps/console/src/styles/tokens.css` holds the role tokens (`--bg`, `--surface`, `--fg`, `--primary`, `--link`, `--focus`, the success, warning, danger and info triples, and the six run-status chip colours) for light and dark. Dark follows the system unless `data-theme` on `<html>` says otherwise, ready for the per-user setting (REQ-252). `styles.test.ts` asserts every pair in the brand's contrast and chip tables in both themes, at the brand's computed ratio, and every button variant's text on its ground and hover. IBM Plex Sans Variable and IBM Plex Mono 400 and 500 are self-hosted woff2 files. Motion tokens and rules (80 to 240 ms, one easing with no overshoot, stepped progress, loops that stop) are in [ADR-0005](../adr/0005-motion-system.md).

### 5.7 Observability

Kept minimal. The page and section error boundaries and a `window` `unhandledrejection` handler log to the browser console and post the error's type and stack lines, never its message, to `POST /ops/client-errors` on the same origin. The route exists only in production (graded and dev answer 404, which the console ignores); there the api sends the report to Sentry when `SENTRY_DSN` is set, through the same scrubbing as its own errors and a separate budget of 10 a minute (REQ-474, [D-1773](../../DECISIONS.md)). The browser never talks to Sentry, so the CSP keeps `connect-src 'self'` and the DSN stays on the server. At most ten distinct errors leave one page load. Every request carries an `x-request-id` header the console generates (`crypto.randomUUID()`), which the api logs as `request_id`, so a console error can be matched to api logs.

### 5.8 Tests

| Level | What | Tooling |
|---|---|---|
| Unit | `apiFetch` error parsing and 401 handling, the hash router and the route tree held to it, formatting helpers | Vitest |
| Component | Each page renders loading, empty, error and data states; approve/reject/cancel call the right endpoint and handle 409; secret never rendered; injection text rendered inert | Vitest + Testing Library + a DOM env (gaps, section 15). API faked by injecting a fake `fetch` into the client; MSW is a candidate but not needed |
| E2E | Against the compose stack: trigger `wf_expense_approval` with $250, see it pending, approve, see `succeeded`; reject one and see `cancelled`; cancel a delayed `wf_slow_fulfillment` run | Playwright is the candidate (gap). Without it, the same flow is covered at the API level in `test/e2e` and by the demo checklist |

Test titles carry the REQ id like everywhere else (`REQ-016: double approve shows already decided`). If the axe package is approved, each page's component test also runs one axe check on its data state (REQ-084).

### 5.9 Build and serve

The api's routes sit at the root, as the contract fixes them (`/workflows`, `/runs`, `/approvals`, `/hooks`). The console doesn't add an `/api` prefix anywhere.

- **Dev:** `vite` on 5173. Its dev proxy forwards `/workflows`, `/runs`, `/approvals` and `/hooks` to `http://localhost:8080` unchanged, so the browser sees one origin and there's no CORS setup. The app's own routes are hash routes, so they never collide with the proxied paths.
- **CI:** `pnpm lint`, `pnpm typecheck` and `pnpm test` cover the console like any workspace. The CI workflow has no build step today, so a broken bundle wouldn't fail CI. Adding `pnpm build` (which runs `vite build`) is a CI change and needs George's OK. Browser e2e would be a separate optional job; not decided.
- **Compose:** decided, option 1 ([D-136](../../DECISIONS.md)). Option 1: the console is built with Vite `base: '/console/'` and the api serves `apps/console/dist` under `/console/` with `@fastify/static`. One origin, one container. Option 2: a separate static container (nginx or caddy image). Option 3: no console container; run `vite` locally. Recommendation: option 1, because it keeps the demo to one URL and avoids CORS. Under option 1: the api Dockerfile builds the console in its build stage (`pnpm build` covers it, REQ-042) and copies `apps/console/dist` into the runtime image at a fixed path the api reads as a constant, since `pnpm deploy --filter api` doesn't carry another app's output. At boot the api registers `/console/` only if that directory exists; if it doesn't (dev, unit tests), it logs one `warn` line and `/console/` returns 404, and nothing else changes. `/console` without the slash redirects 301 to `/console/`.

Paths on the api, for reference:

| Path | Serves | Auth |
|---|---|---|
| `/workflows...`, `/runs...`, `/approvals...` | Platform API (contract) | Bearer token |
| `/hooks/{workflowId}` | Webhook (contract) | `X-Relay-Secret` only |
| `/console/` | Console static files | None, so the token prompt can load. The files carry no data |
| `/docs` | Swagger UI and the OpenAPI JSON | None. The docs describe routes and carry no data |
| `/health` | Liveness | None |
| `/ready` | Readiness: Postgres answers (13.1.6) | None |
| `/ops/health` | System health, production only (REQ-375, [D-1262](../../DECISIONS.md)): clock skew, leases, due work, retention backlog, migrations and live workers, from the owner function `relay_health_snapshot`; and the answering process's `instance`: `RELAY_VERSION`, profile, start and uptime, and the KEK's source (REQ-433, [D-1188](../../DECISIONS.md)) | Platform auth, `health:read` (owner, admin, or a key with `settings:manage`) |
| `/metrics` | Prometheus | See section 11 |

**Response headers and CSP (REQ-083).** Set in one Fastify `onSend` hook, no new dependency. `@fastify/helmet` is the alternative and needs George's OK.

| Path | Headers |
|---|---|
| Every response | `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` |
| `/console/` | `Content-Security-Policy: default-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'` |
| `/docs` | Its own looser policy, because Swagger UI may need inline styles. The value is set when the UI is wired and checked in a browser |

Vite's production build emits no inline script, which is what makes `default-src 'self'` workable, and Tailwind compiles to one plain stylesheet at build time, with the Plex fonts as separate woff2 files (REQ-240, ADR-0002). Check the policy against the built `index.html` before turning it on: a violation shows in the browser console as a blocked resource.

**Browser check (REQ-203b, [D-281](../../DECISIONS.md)).** `pnpm test:browser`, run by `pnpm ci:local` and ci.yml (which installs Chromium first), starts the api in-process serving the built console under its real CSP, parks a `wf_expense_approval` run at its gate, and visits the token page and every route in Chromium (Playwright). Any `securitypolicyviolation` event or CSP console error fails it; a planted inline script proves the listener reports. It isn't part of `pnpm test`, so the plain suite needs no browser.

**Browser support.** The current and previous major versions of Chrome, Edge, Firefox and Safari. Vite's default modern build target, no polyfills.

**Bundle budget.** Initial JavaScript under 200 KB gzipped (section 2), checked after `vite build` by a short script over `dist/`, no dependency. It runs in CI only if George adds it with the build step (section 13, CI gates).

### 5.10 Console risks

| Risk | Mitigation |
|---|---|
| Injection payload text renders as HTML (XSS) | React escaping only, lint ban on `dangerouslySetInnerHTML`, component test with `pay_inject_001` |
| Token in `sessionStorage` is readable by any script on the page | No third-party scripts, no inline HTML rendering. It's a demo token; real auth is out of scope |
| Console and api drift on response shapes | Shared contract types (5.4) |
| UI work eats durability time | Console starts after the worker loop, in milestone M2 of the PLAYBOOK milestones; console polish is one of the first things cut if scope must shrink |
| Stale status after a decision | Invalidate on mutation, poll until terminal |
| The CSP blocks the console's own assets | Checked in a real browser on every route by `pnpm test:browser` (REQ-203b); `/docs` has its own policy |
| A password manager can't fill the token field | Plain labelled password input, paste allowed (WCAG 3.3.8, 5.6) |

## 6. Engine internals

All of this lives in `packages/engine`, except where a row says otherwise.

| Module | Does |
|---|---|
| `catalog` | Turns the parsed `pack/data/node_catalog.json`, which each app's `main.ts` reads once at startup and passes in, into typed lookups: params, required flags, enums, `side_effect`, `requires_approval`. Not stored in a table. The overlay seam (REQ-207, [D-277](../../DECISIONS.md)): `loadCatalogs` always loads the pack catalog, and with `RELAY_EXT_CATALOG` on also loads the extension catalog (`extension-catalog.ts`, the same file shape) beside it, never merged. An extension type must have an executor (`EXTENSION_TYPES`) and can't reuse a pack node or trigger name, so the pack lookups and the pack file are unchanged in every profile. The extension catalog's nodes include `code` (REQ-497), `match_input` (REQ-623), `wait_event` (REQ-284) and `call_workflow` (REQ-285): publish and the planner read it through `stepSpec`, which is exactly the pack lookup when the extension isn't loaded. For the builder, `GET /catalog` (REQ-311, [D-531](../../DECISIONS.md)) derives in the api, never the engine, a draft 2020-12 `params_schema` per node that accepts what publish's param check accepts, apart from compiling an `ai` node's `output_schema` (a test compares the two over a grid of values), a `config_schema` per trigger, an output schema from the catalog's `output`, the templatable params, and a plain-language overlay (`apps/api/src/lib/catalog-ui.ts`) |
| `definition` | Zod parse of the seed shape: `id`, `name`, `trigger`, `entry`, `limits`, `nodes[]` |
| `validate` | `POST /workflows/validate` (v2, REQ-222, production profile only) calls the same function over the same catalog with the request body, stores nothing, and answers 200 `{valid, errors, warnings, lint}`, where `errors` are publish's 422 details and `warnings` its 200 warnings ([D-316](../../DECISIONS.md)), and `lint` is advice publish never runs, starting with `templated_url_origin` for an `http_request` url whose origin a template builds (REQ-573, [D-382](../../DECISIONS.md)); `GET /catalog` serves the pack catalog file as read and the extension one when `RELAY_EXT_CATALOG` loads it. Publish validation (D-005): unknown type, missing required param, bad enum value, dangling `next`/`on_true`/`on_false`, dangling `entry`, each with its own `error.code`. Cycles accepted. A path from `entry` to a `requires_approval` node with no `approval` on it is a warning in the response, not an error. Triggers: `trigger.type` must be a catalog trigger; `webhook` needs `secret`. `manual` and `webhook` are fully supported. `schedule` is accepted (D-053) at publish with its `cron` checked as five fields, but it never fires, because schedule triggers are Good To Have and not built. That's documented as a limitation, and it's what lets NL eval cases `nl_002` and `nl_012` produce publishable drafts. Reused by the NL compiler as its referee. For the builder (REQ-312, [D-532](../../DECISIONS.md)) the api adds `node_id` and `field` to each finding and `path_node_ids` to approval-path warnings (`approvalWitness` in `validate/graph.ts`, walking the same states as publish's check), and lint adds template reach (dominators over the node graph), unknown output fields, approval context, numeric conditions, unreachable nodes and the step cap |
| `state-machine` | Allowed run and step transitions (section 8) as a table. Tests check it and the README diagram is generated from it; at run time the repositories' guarded updates enforce the transitions (13.1.2, D-263) |
| `templates` | Path lookup over `{trigger: {body}, nodes: {<id>: {output}}}` (D-008). Each path segment is looked up with `Object.hasOwn` on the current value, so `__proto__`, `constructor` or `toString` never walk the prototype chain; an inherited or missing key is unresolvable. Single pass: a resolved value is never re-scanned, so a payload containing `{{...}}` stays literal text. Unresolvable path fails the step with `template_unresolved`. In a loop, `nodes.<id>.output` is the latest execution of that node. Values that land in a URL are percent-encoded per D-059: a templated `order_action.order_id`, and a value placed after the authority of an `http_request.url`; a value that can't be encoded (a lone surrogate, or a whole `.` or `..`) fails with `template_unresolved`. Rendering is below the executor notes |
| `executors/*` | One `NodeExecutor` per catalog type: `http_request`, `condition`, `delay`, `notify`, `ai`, `approval`, `order_action` |
| `gate` | Before any `requires_approval` node at step S, takes the most recent approval gate this run passed before S (read by the worker's step service through `ApprovalRepository`), and allows the node only if that gate's approval is `approved` and no sensitive step ran since it, so one approval covers one sensitive step (D-006, D-081, binding in 9d). Otherwise the step fails with `approval_required` and nothing is sent. A gate refusal is a step: it takes the next `step_seq`, writes one `failed` row for the sensitive node with `error.code = 'approval_required'` and no key, and bumps `steps_executed`, so the trace shows it (REQ-017) |
| `step-cap` | Before each new `step_seq` is allocated: `steps_executed >= min(limits.max_steps, engine ceiling)` ends the run `failed` with `max_steps_exceeded`, no retry (D-009). Counts one per `step_seq`: loop repeats count, retry attempts and resumes of an open row don't (9g). The engine-wide ceiling is `ENGINE_MAX_STEPS_CEILING`, 1000 (D-082); it lives in `planner/` |
| `ai` | Prompt assembly over the `AiProvider` port, JSON parse, Ajv 2020-12 validation, one repair retry (D-007). Records the provider's `finish_reason` per attempt, so a reply cut off at `length` is visible in the trace. Decided (REQ-075, REQ-078, D-085): every call sends `maxTokens` from config, and each attempt records the engine's `PROMPT_VERSION` plus the requested and returned model |
| `retry` | Classifies every error as `transient` (timeouts, connection errors, 5xx, 408, 429) or `permanent` (everything else, including any other 4xx, `template_unresolved`, `approval_required`, `response_too_large` and `ai_output_invalid` after the repair retry). `AiProvider` errors map the same way. Computes the capped exponential base delay; `maxAttempts` comes from engine config (`HTTP_MAX_RETRIES + 1`, so 6 with `HTTP_MAX_RETRIES=5`, D-012). Base `RETRY_BASE_MS` (2 s) and cap `RETRY_CAP_MS` (30 s) come from config too. Equal jitter (D-012) is applied by the worker's `attempt-runner.ts` when it computes `next_attempt_at`, so the engine stays deterministic. A retry is persisted, never slept in-process (9b). Exhausted attempts end the run `failed` |
| `idempotency` | `keyFor(runId, stepSeq) => \`${runId}:${stepSeq}\`` (D-004). The only place a key is built |
| `planner` | `planNextStep` plans one step and never does I/O (D-058). If the run has an open step row (`dispatching`, `retry_wait` or `waiting`), it resumes that row with its `step_seq` and stored key, after checking the row's `node_id`, `node_type` and key against the snapshot and re-resolving its input from the snapshot and scope (the stored input is redacted); any mismatch, or an input that no longer resolves, returns `snapshot_mismatch`. Otherwise: pick `runs.current_node_id`, cap check (a refusal returns `cap_exceeded` and allocates nothing, D-057), gate check (given the latest gate row), resolve the input, allocate `step_seq = steps_executed + 1`, and build the key for a side effect only. Outcomes: `finished`, `step`, `resume`, `cap_exceeded`, `snapshot_mismatch`. A `PlannedStep` carries the node, its catalog spec, the resolved input, `isSideEffect` and the key (null unless a side effect), plus a preset `result` when the outcome is known without the executor (a template failure or a gate refusal); a step with a preset result is never dispatched and has no key. Executors return the `StepResult`, including `next`. The worker's step service then commits the `dispatching` row and key for a side effect, runs one attempt through the client port in `attempt-runner.ts` outside any transaction, and commits the result checkpoint (not to be confused with `apps/worker/src/runner/`, the poll loop) |

Node executor notes:

- `http_request`: a side effect when `method` isn't `GET`. Only then is the key sent and a `dispatching` row written first. Response `{status, body}` (catalog output `"body": "object|string"`, `pack/data/node_catalog.json:32`). The body is parsed as JSON when the response `content-type` is `application/json` (parameters such as `; charset=utf-8` ignored) (the mock world always sends it, `pack/scripts/mock_world.py:85`) and kept as a string otherwise; the parsed value is `output.body`, so `{{nodes.create_shipment.output.body.shipment_id}}` and `{{nodes.check_order.output.body.status}}` resolve (`pack/data/seed_workflows.json:159`, `:182`). Non-2xx follows the `retry` row: 5xx, 408 and 429 are transient, any other non-2xx fails the step with `upstream_http`, with the status and body in `steps.error` (CODING_STANDARDS section 6). A workflow can't branch on a non-2xx status (D-059). A resolved `url` that isn't an absolute `http` or `https` URL fails the step with `invalid_url` (permanent) before any call. A definition's own `Idempotency-Key` header, in any case, is dropped, so the step's key is the only one sent. The client reads at most the upstream response cap; a bigger body fails the step with `response_too_large` (below).
- `condition`: `greater_than`/`less_than` compare numerically when both sides parse as numbers, otherwise the step fails. Output `{result}` picks `on_true` or `on_false`.
- `delay`: returns `wait_until` with `delayMs = seconds * 1000` and never sleeps in-process; the checkpoint computes `resume_at` from the database clock (section 9f, D-058). `seconds` is capped at `MAX_DELAY_SECONDS` (2,592,000, 30 days): publish rejects a larger value with `invalid_param_type`, and a value that isn't finite, is negative or is above the cap fails the step `invalid_request` (permanent) before any checkpoint (D-274).
- `notify`: `email` to `{MOCK_WORLD_URL}/email/send` (or `{NOTIFY_EMAIL_URL}/email/send` when that is set, REQ-585), `chat` to `/chat/message`. Targets come from the resolved definition params, never from anywhere else.
- `order_action`: `refund` or `replacement` on `/orders/{order_id}/...`. Gate first, then dispatch. `order_id` is templatable and lands in a URL path segment; `amount_usd` isn't templatable in the catalog, so it's a literal or omitted (full refund). A templated `order_id` is percent-encoded as one segment (D-059); a literal one is the author's and is sent as written.
- `approval`: returns `wait_approval(message)`. On resume it reads the decision and outputs `{decision, decided_by}`.

Wire bodies for the mock world (`pack/scripts/mock_world.py:13-17`, field checks at `:197-199` and `:205-208`). Each body is built from the resolved params, never by forwarding the params object:

| Node | Request | Output from the response |
|---|---|---|
| `notify`, `channel: email` | `POST {MOCK_WORLD_URL}/email/send` (`NOTIFY_EMAIL_URL` instead when set) with `{to, subject?, message}`; `subject` only when set | `{delivered, notification_id}` |
| `notify`, `channel: chat` | `POST {MOCK_WORLD_URL}/chat/message` with `{channel: <resolved to>, message}`. The catalog's `to` (`node_catalog.json:65`, "chat channel name like #support") becomes the body's `channel`; the param `channel: chat` is not sent | `{delivered, notification_id}` |
| `order_action`, `action: refund` | `POST {MOCK_WORLD_URL}/orders/{order_id}/refund` with `{amount_usd}` when the param is set, `{}` otherwise (full refund, `mock_world.py:15`, `:234`) | `{status, reference_id}` (`mock_world.py:240`) |
| `order_action`, `action: replacement` | `POST {MOCK_WORLD_URL}/orders/{order_id}/replacement` with `{}` | `{status, reference_id}` (`mock_world.py:249`) |

A chat body sent as the raw params (`{"channel":"chat","to":"#smoke",...}`) gets a 200 but lands on channel `chat`, which breaks `pay_inject_002`'s "only the configured targets" check (REQ-018); a body with no `channel` gets a 400.

Template rendering, on top of the path lookup in the `templates` row:

- Only params the catalog marks `templatable` are scanned (`node_catalog.json:28-30`, `:40-42`, `:65-67`, `:77`, `:88`, `:99`). Others are used as written: `amount_usd` (`:100`), `seconds`, `method`, `op`, `output_schema` and `channel`.
- In an object param (`http_request` `headers` and `body`), each string value is resolved, at any depth; keys are never resolved (`seed_workflows.json:148`).
- Every `{{path}}` in a string is replaced in place. Text outside `{{...}}` is literal, including a `$` right before it (`seed_workflows.json:90`, `:100`).
- Values are interpolated into strings (`pack/docs/IMPLEMENTATION_GUIDE.md:119`): a string goes in as is, a number or boolean through `String()`, even when the template is the whole value. The contract's trace shows `amount_usd: 250` resolved as `"left": "250"` (`pack/docs/API_CONTRACT.md:94`, `seed_workflows.json:83`).
- A resolved object, array or `null` renders as its JSON text (D-055).

### Interfaces (sketches)

```ts
// packages/engine (abridged)
export type RunStatus = 'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled';
export type StepStatus = 'dispatching' | 'retry_wait' | 'waiting' | 'succeeded' | 'failed' | 'cancelled';
export type ErrorClass = 'transient' | 'permanent';

export interface RunContext {
  runId: string;
  stepSeq: number;              // the open row's step_seq on resume, else steps_executed + 1
  node: NodeDef;                // from the run's definition snapshot
  scope: TemplateScope;         // { trigger: { body }, nodes: { [id]: { output } } }
  idempotencyKey: string;       // keyFor(runId, stepSeq); never includes the attempt
  attempt: number;
  signal: AbortSignal;          // aborted on lease loss or shutdown
  log: Logger;                  // already bound to run_id, step_seq, trace_id
}

export type StepResult =
  | { kind: 'succeeded'; output: unknown; next: string | null; tokens?: TokenUsage; attempts?: AttemptRecord[] }
  | { kind: 'wait_until'; delayMs: number }   // resume_at = now() + delayMs in SQL (D-058)
  | { kind: 'wait_approval'; message: string }
  | { kind: 'failed'; error: StepError; class: ErrorClass; tokens?: TokenUsage; attempts?: AttemptRecord[] };
// AttemptRecord = AiCallRecord (kind 'ai_call', D-085) | HttpCallRecord ({ kind: 'http_call', status, replayed, errorCode? }, D-087).
// tokens on failed: calls made before the failure still count toward runs.ai_tokens_used (D-085).
// The step service turns a transient failure with attempts left into a retry_wait checkpoint (9b).

export interface NodeExecutor<P = unknown> {
  type: NodeType;
  isSideEffect(params: P): boolean;        // http_request: method !== 'GET'
  execute(params: P, ctx: RunContext): Promise<StepResult>;
}

export interface AiProvider {
  complete(req: AiRequest, signal: AbortSignal): Promise<AiResponse>;
}
export interface AiRequest { model: string; messages: ChatMessage[]; temperature: number; maxTokens: number; deadlineMs: number; outputSchema?: Record<string, unknown>; stepKey?: string; traceId?: string }
// stepKey ({run_id}:{step_seq}) and traceId go out as Idempotency-Key and X-Relay-Trace-Id only with RELAY_AI_GATEWAY on (REQ-419, D-811).
// outputSchema: the ai node's output_schema (REQ-428); sent as response_format only when the provider's config allows.
// maxTokens comes from AI_MAX_TOKENS. PROMPT_VERSION is recorded by engine/ai in each attempt, not sent.
export interface AiResponse {
  text: string;
  usage: { prompt: number; completion: number };
  model: string;
  finishReason: string;                    // 'stop', 'length', ... copied to attempts
  meta?: Record<string, string>;           // e.g. x-prism-* headers, copied to the trace
}
// complete() throws UpstreamError with a stable code and class (transient or permanent), same rule as retry.

// packages/db: per-aggregate repository interfaces, declared next to their implementations.
// Called by apps/worker and apps/api services, never by the engine. Every leased write takes the Lease,
// fences in its own WHERE clause, and throws LeaseLostError on zero rows.
export interface RunRepository {
  load(runId: string): Promise<RunState>;
  advance(lease: Lease, planned: PlannedStep, result: StepResult): Promise<void>;
}
export interface StepRepository {
  findOpen(runId: string): Promise<OpenStep | null>;                    // dispatching, retry_wait or waiting
  beginSideEffect(lease: Lease, planned: PlannedStep): Promise<void>;   // status 'dispatching' + key; reuses an open row
  complete(lease: Lease, planned: PlannedStep, result: StepResult): Promise<void>;  // upsert on (run_id, step_seq), fenced
  // step_seq of the last row before beforeSeq whose node_type is in sensitiveNodeTypes(catalog), or null (D-081).
  latestSensitiveStepBefore(runId: string, beforeSeq: number, nodeTypes: readonly string[]): Promise<number | null>;
}
export interface JobRepository {
  // One transaction: SKIP LOCKED claim, run set 'running', reclaim_count bump and reclaim cap (jobs, then runs).
  claimNext(owner: string, leaseMs: number): Promise<Lease | null>;      // Lease.reclaimed when it took an expired lease
  release(lease: Lease, runAt: Date): Promise<void>;                      // retry, delay, SIGTERM: state 'ready', run_at, lease cleared; caller stops the heartbeat
  fence(lease: Lease): Promise<void>;                                     // first statement of every checkpoint; WHERE state = 'leased' AND lease_version = v
  heartbeat(lease: Lease, timeoutMs?: number): Promise<void>;             // same WHERE as fence; 0 rows: LeaseLostError; timeoutMs bounds it (D-1692)
  lockForUpdate(runId: string): Promise<LockedJob | null>;                // api: reject and cancel
}
export interface ApprovalRepository {
  // The most recent approval node's row for this run with step_seq < beforeSeq, or null (D-1197).
  // The engine allows the sensitive node only if it exists and status === 'approved'.
  latestGateBefore(runId: string, beforeSeq: number):
    Promise<{ approvalId: string; runId: string; nodeId: string; stepSeq: number; status: ApprovalStatus } | null>;
}
```

`AiProvider` has two implementations (D-010): `FakeAiProvider`, in-process for unit, integration, e2e and adversarial tests (injected by the test harness, section 13), with modes `canned`, `malformed`, `injection_echo` and `slow` (D-084), exported only at `@relay/engine/testing`; and `OpenAiCompatibleProvider` in `packages/clients`, one undici client whose base URL, model and key come from config. `AI_PROVIDER` picks the config: `mock` points at the mock LLM on 9001, `direct` at a real pinned model at temperature 0, `prism` at Prism-lite on 8090. There's no test-only `AI_PROVIDER` value: the fake is never selectable from production config.

`OpenAiCompatibleProvider` maps every failure to a class with the `retry` rule: timeouts, connection errors, 5xx, 408 and 429 are transient; any other 4xx (bad key, unknown model, a Prism budget or allowlist rejection) is permanent. On every call it sends the time left on its own `AbortSignal.timeout(AI_TIMEOUT_MS)` as a deadline header (`x-prism-timeout-ms`, remaining minus 250 ms, D-086), which the mock LLM and a direct provider ignore and Prism-lite uses to bound its own attempts. It returns the provider's `finish_reason`. Only Relay retries a model call; a gateway behind it makes one pass and doesn't retry ([addons.md section 3](addons.md#3-prism-lite-gateway-req-120)).

**OpenRouter (v2, REQ-288, [D-592](../../DECISIONS.md)).** With `AI_PROVIDER=direct` the same provider talks to OpenRouter. `AI_PROVIDER_ROUTING`, `AI_REASONING_EFFORT` and `AI_SEED` add `provider`, `reasoning_effort` and `seed` to the body only when set, and only `direct` may set them. A 200 that carries only an `error` object is `upstream_http` with the error's code as its status, classed as that status would be. A reply's upstream `provider` and `usage.cost` land in the call's `meta` (`upstream_provider`, `usage_cost_usd`).

**Recorded answers (v2, REQ-551, [D-1441](../../DECISIONS.md)).** For the public demo, `AI_PROVIDER=recorded` replays answers a real model gave earlier from `AI_RECORDINGS_FILE`, read and checked once at start (a bad line or an unreadable file stops the worker with a config error naming the variable; a prompt recorded twice keeps its last answer, and a cut-off last line is dropped). The key is the SHA-256 of the messages exactly as sent, so the engine's wrapper, the resolved prompt and the schema all take part and any change misses; the model name and other request fields don't. A hit answers with the recorded text, model, usage and finish reason, and the trace's attempt meta carries `x-relay-recorded: Recorded on <slug>, <date>`. A miss is a permanent `upstream_http` 404, so the step fails rather than call out. The answer still goes through Ajv and the one repair, which replays only if its own messages were recorded too. A direct worker with `AI_RECORD_TO` appends one line per answered call; the file is opened and set to `0600` at start, and a later failed append is logged while the paid answer is still used. The graded profile refuses `recorded` and `AI_RECORD_TO`, since graded answers come from the pack's mock, and `RELAY_COST_LEDGER` is refused with `recorded`, so replays are never booked as spend. The api's NL compiler takes the same file format under its own names, `NL_COMPILER_AI=recorded` with `NL_COMPILER_RECORDINGS_FILE` (no `AI_API_KEY` needed), and records with `NL_COMPILER_RECORD_TO` beside a live model, so one `.env` can run a replaying worker beside a live or disabled compiler ([D-1442](../../DECISIONS.md)); a compile whose kept answer was replayed returns `recorded: "Recorded on <slug>, <date>"` on the draft or refusal, and the console's model-call view shows the label on any replayed step.

**Structured output (v2, REQ-428, [D-591](../../DECISIONS.md)).** The `ai` node passes its `output_schema` on every call. Under `production` with the worker's `RELAY_AI_STRUCTURED_OUTPUT` on (off by default, refused under `graded`, and only with `AI_PROVIDER=direct`), the provider sends it as `response_format` `json_schema`, named `relay_output`, with `strict` decided fail-closed: true only for an object root using the keywords strict mode documents, with every object closed and fully required (the triage seed's `maxLength` keeps it non-strict). Otherwise the request body is v1's, byte for byte, and a test pins its hash. Ajv still checks every reply and the one-repair rule is unchanged, so structured output lowers the repair rate without becoming the control.

**The AI gateway (v2, REQ-410, [ADR-0006](../adr/0006-ai-gateway.md)).** Under `production`, the worker's `RELAY_AI_GATEWAY` (off by default, refused under `graded`) marks the worker as routing `ai` steps through Prism-lite, called the AI gateway in every product surface. With the flag on the worker needs `AI_PROVIDER=prism` (so it can't be combined with `RELAY_AI_STRUCTURED_OUTPUT`), and under `production` `AI_PROVIDER=prism` needs the flag. The check compares labels, not `AI_BASE_URL`. The gateway itself refuses to start with `RELAY_PROFILE=graded`. Under `graded`, `AI_PROVIDER=prism` stays the v1 add-on path, unchanged. Only the gateway holds provider keys, the definition shape doesn't change, and Relay keeps owning retries (ADR-0006). With the flag on, the api also serves the gateway's request log as `GET /ai/requests` (REQ-419, [D-814](../../DECISIONS.md)): it checks `ai:read` (every workspace role, no API key), validates the query against the same filters (as strict or stricter: UTC times only, `step_seq` up to 999,999,999), and forwards it to the gateway's `GET /admin/requests` with its admin token and `AI_GATEWAY_TIMEOUT_MS` (5 s by default). It returns the page only when it matches the contract's row shape, so a gateway that starts sending a field such as prompt text gets a 500, not a leak. A gateway 400 (a cursor it never issued) is the caller's 400; anything else (down, timed out, token refused) is a 500 `internal_error`, logged with a reason code and never the token. Owners and admins also get `GET` and `PUT /ai/capture` and `GET /ai/requests/{id}/content` under `ai:manage`, which no API key can hold (REQ-424, [D-1261](../../DECISIONS.md)). A capture change is audited as `ai_capture_changed` with the gateway's before and after, and put back if its audit row can't be written; a content read is audited as `ai_content_read` before the text is returned, and refused if the row can't be written.

**Consumption bounds on outbound calls (REQ-075, REQ-076, REQ-078).** Beyond the timeout:

- **`max_tokens` on every model call**, from `AI_MAX_TOKENS` in config. Sized from the largest `output_schema` in the seeds with a wide margin: 1024, about eight times the triage answer (D-085). Too low turns a good answer into a `finish_reason: length` reply that fails validation, gets one repair and then fails the step (D-007), so the trace's `finish_reason` is the first thing to read when that happens (REQ-064). The run-level token cap stays REQ-103 (Good To Have).
- **Prompt version (D-085).** The engine's wrapper (the system message with the schema, and the repair message) carries a constant, `PROMPT_VERSION = 'ai-node@1'`, recorded in every attempt and every eval result. A wrapper change bumps it and reruns the evals. Drift rule: rerun both evals (triage and NL compiler) whenever the model id, the provider or `PROMPT_VERSION` changes, and once before the demo; a drop of two or more cases is a regression to explain in the verification report. The `ai` node's own prompt is versioned by the run's snapshot already; the catalog is fixed, so there's no version param on the node.
- **Model identity.** Each attempt records the model we asked for and the model the provider says answered. With `RELAY_AI_NODE_MODELS` on, the model asked for is the node's own choice from `AI_NODE_MODELS` when it has one, checked against `AI_MODEL_ALLOWLIST` (REQ-289, D-1505). The run pins its workflow's choices in `runs.ai_node_models` at its first claim, so its retries, reclaims and later steps keep them across a redeploy (D-1506). With `AI_PROVIDER=direct`, `AI_MODEL` must be a dated snapshot id, never an alias; config validation rejects names ending in `-latest` (REQ-079).
- **No secrets in prompts** (OWASP LLM07). The wrapper holds the schema and the instruction to reply with JSON only. No secret, internal URL or env value ever goes into a prompt. The wrapper is public by design, so leaking it costs nothing.
- **Upstream response cap.** `packages/clients` reads at most `UPSTREAM_MAX_RESPONSE_BYTES` (1 MiB, the same as the inbound body limit) of any mock world or model response, and stops reading at the cap. A bigger body throws `UpstreamError` with code `response_too_large`, class permanent, and the step fails. It never truncates: the output is persisted (REQ-008) and later templates read it, so a cut-off body would become wrong data downstream.

Retries are already bounded: at most `maxAttempts` attempts per step, each with at most two model calls (the repair), so at most 12 model calls per `ai` step with `HTTP_MAX_RETRIES=5` (D-012). Prism-lite makes one pass over its chain on each, which keeps the upstream count bounded too (addons.md section 3). Every bound in one place: 13.1.9.

## 7. Data model

Aligned with [DATA_MODEL.md](../../pack/docs/DATA_MODEL.md). Plain SQL migrations in `packages/db`. Every column the pack doesn't list is marked **Added** with why, and every column whose pack name we changed is marked **Renamed**. Unmarked columns are in the pack's entity list as written.

```mermaid
erDiagram
  workflows ||--o{ runs : "has"
  runs ||--o{ steps : "trace"
  runs ||--o{ approvals : "gates"
  runs ||--|| jobs : "queue entry"
  steps ||--o| approvals : "gate step"
  workflows {
    text id PK
    text status
    jsonb definition
  }
  runs {
    text id PK
    text workflow_id FK
    jsonb definition_snapshot
    text status
    int steps_executed
  }
  steps {
    bigint id PK
    text run_id FK
    int step_seq
    text status
    text idempotency_key UK
  }
  approvals {
    text id PK
    text run_id FK
    int step_seq
    text status
  }
  jobs {
    text run_id PK
    text state
    bigint lease_version
    timestamptz lease_expires_at
  }
```

**workflows**

| Column | Type | Notes |
|---|---|---|
| `id` | text PK | Seed ids kept (`wf_support_triage`) |
| `name`, `description` | text | |
| `status` | text | CHECK in (`draft`, `published`) |
| `definition` | jsonb | Full seed-shape JSON, stored verbatim. Holds `trigger.secret`; redacted on every read (section 11) |
| `created_at`, `updated_at` | timestamptz | |
| `published_at` | timestamptz null | **Added**: shows when it froze |

**runs**

| Column | Type | Notes |
|---|---|---|
| `id` | text PK | **Renamed** from the pack's `run_id` (the API still returns it as `run_id`). `run_` + random UUID. Must never repeat, even after a database wipe, because the mock world caches keys until `/admin/reset` or a restart (9c) |
| `workflow_id` | text FK | Index `(workflow_id, created_at desc)` for run history |
| `definition_snapshot` | jsonb | Copied at trigger time (REQ-004). The run executes only this |
| `status` | text | CHECK in the six statuses. Index on `status` |
| `trigger_type`, `input` | text, jsonb | `input` becomes `{{trigger.body}}` |
| `current_node_id` | text null | The node to run next, or the one in flight |
| `steps_executed` | int default 0 | One per `step_seq`: every node execution, loop repeats included. Bumped exactly once, in the transaction that first inserts that `step_seq`'s row (the `dispatching` checkpoint for a side effect, the `retry_wait` checkpoint for a pure step (`ai`, or a GET `http_request`) whose first attempt failed, otherwise the step's single checkpoint), never in a later checkpoint for the same `step_seq`. Retry attempts and resumes of an open row don't bump it (REQ-019, 9g). Also the source of the next `step_seq` |
| `ai_tokens_used` | int default 0 | Run total (REQ-014) |
| `error` | jsonb null | `{code, message, node_id?}` |
| `cancel_requested_at` | timestamptz null | **Added**: cooperative cancel of a run a worker is holding (AC §5). The worker reads it at the next fence (9h) |
| `reclaim_count` | int default 0 | **Added** (D-082): claims that took an expired lease, plus releases after an unexpected runner error (poison-run rule, 9g). Over 10 ends the run `failed` with `max_reclaims_exceeded` (9g) |
| `trace_id`, `trace_parent` | text null | **Added**: the trigger's trace id, logged on every line of the run, and its `traceparent`, which the worker's spans link to (section 12, 13.1.1) |
| `created_at`, `started_at`, `finished_at` | timestamptz | `created_at` **added** for ordering run history and for queued runs that haven't started; the other two are the pack's |

**steps** (the trace)

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity PK | **Added**: surrogate key |
| `run_id` | text FK | UNIQUE `(run_id, step_seq)`: a resume reuses the open row, so a `step_seq` is never written twice. That index also serves trace reads in order |
| `step_seq` | int | **Renamed** from the pack's `sequence` (a reserved-sounding name in SQL, and it matches D-004). Execution order, 1-based |
| `node_id`, `node_type` | text | |
| `status` | text | CHECK in (`dispatching`, `retry_wait`, `waiting`, `succeeded`, `failed`, `cancelled`) |
| `attempt` | int | Current or final attempt number. Not part of the key |
| `next_attempt_at` | timestamptz null | **Added**: when a `retry_wait` step may run its next attempt. Written once per failed attempt and copied to `jobs.run_at` (less the job's priority credit, REQ-265) |
| `resolved_input` | jsonb | Params after templates, secrets redacted |
| `output`, `error` | jsonb null | `output` is the pack's; `error` **added** so a failed step records its code and message |
| `attempts` | jsonb null | **Added**: per-attempt detail (AI: resolved prompt, raw text, validation errors, tokens, `finish_reason`, `prompt_version`, `model_requested`, `model_returned`; HTTP: status, replayed flag, duration) so the trace shows both AI attempts (REQ-013). Holds personal data; see Data governance below |
| `tokens_prompt`, `tokens_completion` | int null | `ai` steps |
| `idempotency_key` | text null UNIQUE | Side-effect steps only. Postgres allows many nulls under a unique index |
| `resume_at` | timestamptz null | **Added**: `delay` deadline, written once and never recomputed, so a restart doesn't restart the clock (REQ-010) |
| `started_at`, `finished_at`, `duration_ms` | | `finished_at` **added**; the other two are the pack's |

**approvals**

| Column | Type | Notes |
|---|---|---|
| `id` | text PK | `apr_` + random |
| `run_id`, `node_id`, `step_seq` | | `step_seq` **added**: the gate step, which the gate binding needs (9d). UNIQUE `(run_id, step_seq)` |
| `message` | text | Resolved at the gate |
| `status` | text | CHECK in (`pending`, `approved`, `rejected`, `closed`). `closed` is **added**: AC §5 says a cancelled run's pending approval is "no longer actionable, not listed as pending", and `rejected` would misstate who decided |
| `decided_by`, `decided_at` | null | CHECK: both set whenever status is `approved` or `rejected`. With one demo token, `decided_by` is a constant |
| `decided_via`, `decided_by_user_id`, `decided_role`, `comment` | null | v2, REQ-214: how and by whom a decision was made. Set only on approved or rejected rows; the user id and role only with `session` |
| `created_at` | timestamptz | **Added** for ordering the pending list. Partial index on `status = 'pending'` |

**jobs** (the queue, one row per run for the life of the run). The pack leaves the queue's shape to us, so this whole table is ours; it meets the pack's two rules (jobs survive restart, a crashed worker's job comes back through the lease).

| Column | Type | Notes |
|---|---|---|
| `run_id` | text PK, FK | One row per run, so two workers can't hold the same run |
| `state` | text | CHECK in (`ready`, `leased`, `parked`, `done`) |
| `run_at` | timestamptz | Its place in the claim order, and when it may be claimed: delays set this to `resume_at`. With a priority credit it is `priority_ms` earlier, and the job is due at `run_at + priority_ms` (REQ-265) |
| `priority_ms` | int default 0 | **Added** (REQ-265, D-404): priority credit, 0 to 86,400,000. Non-zero only for a `priority: "high"` run with `RELAY_PRIORITY` on; every `run_at` write subtracts it |
| `concurrency_key` | text null | **Added** (REQ-264, D-1694): the run's concurrency key, at most 200 characters, set at enqueue only with `RELAY_CONCURRENCY_KEYS` on. Partial index `jobs_concurrency_leased_idx (workspace_id, concurrency_key) INCLUDE (run_id, concurrency_limit) WHERE state = 'leased' AND concurrency_key IS NOT NULL` |
| `concurrency_limit` | int null | **Added** (REQ-264): 1 to 1,000; null exactly when the key is (CHECK `jobs_concurrency_check`) |
| `throttle_key`, `throttle_limit`, `throttle_period_ms` | text, int, int null | **Added** (REQ-266, D-1697): the run's throttle, set at enqueue only with `RELAY_THROTTLE_KEYS` on, and cleared by the claim that admits the job. All three or none; key at most 200 characters, limit 1 to 10,000, period 1,000 to 86,400,000 ms; never set on a `leased` job (CHECK `jobs_throttle_check`) |
| `lease_owner` | text null | Worker id (`hostname:pid:random`) |
| `lease_expires_at` | timestamptz null | Always computed with the database clock |
| `lease_version` | bigint default 0 | Fencing token (D-003). +1 on every claim |
| `claims` | int default 0 | How often it was claimed, for debugging. Reclaims (claims of an expired lease, and hand-backs after a database failure, REQ-646) are counted separately in `runs.reclaim_count` and `relay_lease_reclaims_total` |
| `last_error` | text null | **Added** (REQ-072): message of the last unexpected runner error for this run, cleared by the next successful checkpoint. Copied into `runs.error.message` if the reclaim cap ends the run |
| `updated_at` | timestamptz | |
| `intake_held_at` | timestamptz null | **Added** (REQ-385, D-1699): set while an intake hold keeps this never-started run's job `parked`; a CHECK allows it only on `parked` or `done` jobs |
| `intake_released_at` | timestamptz null | **Added** (REQ-385): when a hold let the job go; the queue TTL counts from it |

Partial indexes for the claim use `run_at` for ready jobs and for leased jobs. The reclaim probe checks lease expiry on the heap and sorts expired candidates by expiry (REQ-644, D-639).

Not built in v1: `workflow_versions` (REQ-102, Good To Have; the snapshot gives the same guarantee for Must Have; v2 adds it, REQ-220) and `schedules` (schedule triggers are Good To Have; v2 adds them under `production`, REQ-233 and 9i). Storing full prompts and responses is a deliberate choice the pack asks us to document: we keep the resolved prompt and the raw model text in `attempts` for debugging. What that means for privacy, and how long it's kept, is in Data governance below.

**`runs.rerun_of` (v2, REQ-230).** The run a re-run came from: composite FK to `runs (id, workspace_id)`, so the same workspace, `ON DELETE SET NULL (rerun_of)` so purge isn't blocked, and never the run itself (CHECK). Partial index where set. See 9j.

**`bulk_actions`, `bulk_action_runs` (v2, REQ-232).** A bulk cancel or re-run and the runs its filter matched when it was asked for, frozen. `bulk_actions` holds the action, the filter as sent, the version for a re-run, the status (`queued`, `running`, `done`, `stopped`), the total and the requester's audit columns; a partial unique index on `workspace_id` where the status is queued or running allows one active action per workspace. `bulk_action_runs` has one row per run with its `seq`, its `retry_after`, its `outcome` (`done`, `skipped`, `failed`, null while pending), the error `code`, the `new_run_id` of a re-run and `attempts`; a partial index on pending items serves the processor. No foreign key to `runs`, so purge never waits on an item. Row-level security and api grants only, like every api table.

**`throttle_buckets` (v2, REQ-266, D-1697).** How many runs of a throttle key one window has admitted: primary key (`workspace_id`, `throttle_key`, `period_ms`, `window_start`), `window_end` (CHECK: `window_start` plus the period), `starts` (at least 1), and an index on `window_end`. Windows are cut by `date_bin` from a fixed epoch on the database clock. Only the worker reads and writes it (`UPDATE` on `starts` only); no workspace FK, since a row lives at most a day and a minute.

**`workspace_retention` (v2, REQ-267).** One row per workspace that has set a retention: primary key `workspace_id` (FK to `workspaces`), `run_retention_days` (1 to 3650, null keeps every run) and `updated_at`. No row means null. The api reads and upserts it under its two row-level security policies; nothing deletes a row. The purge's scan uses `runs_finished_idx (workspace_id, finished_at, id) WHERE finished_at IS NOT NULL` ([D-328](../../DECISIONS.md)).

**`schedules` (v2, REQ-233).** One row per workflow with a schedule trigger: primary key (`workspace_id`, `workflow_id`), FK to the workflow `ON DELETE CASCADE`; `cron`, `timezone` (IANA, default `UTC`), `overlap` (`skip`, `allow`), `catch_up` (`once`, `none`), `next_fire_at` (null when the cron has no occurrence left), `paused_at`, `last_fired_at`, `retry_after` (a failed fire's hold-back). Index `(next_fire_at) WHERE paused_at IS NULL` for the claim. `runs.scheduled_for` is set exactly for `trigger_type = 'schedule'` (CHECK) and unique per workspace and workflow (partial unique index), which is the occurrence key of 9i. RLS as every tenant table; the api may select, insert, update and delete, the worker has no grant.

**`workflow_ui` (v2, REQ-313, ADR-0004).** The no-code builder's layout, beside the definition and never in it: primary key (`workspace_id`, `workflow_id`, `version`), FK to the workflow `ON DELETE CASCADE`; `version` 0 is the editor's copy (a later REQ freezes one per published version); `ui` jsonb (an object, shape checked by the api against `WorkflowUi`), `revision` (starts at 1, plus one per save), `updated_by`, `updated_at`. A save is one compare-and-set statement on `revision`, so two editors of one revision can't both win; the loser gets 409 `revision_conflict`. The api role may select, insert and update, not delete; RLS on `workspace_id` as for the other tenant tables. A read leaves out layout for node ids the definition no longer has, and keeps the stored copy, so undoing a delete in the JSON view brings the layout back.

**`workflow_builder_drafts` (v2, REQ-314, D-534).** The builder's autosave, one row per workflow: primary key (`workspace_id`, `workflow_id`), FK to the workflow `ON DELETE CASCADE`; `definition` and `ui` jsonb (objects; the definition may be half built), `revision` (compare-and-set as for `workflow_ui`), `base_sha256` (the canonical definition the draft started from), `updated_by`, `updated_at`. Nothing that runs reads it. Commit locks the workflow row, then the draft row, and applies the draft through the same update step as `PUT /workflows/{id}` in one transaction with the sidecar write and the draft delete. The api role may select, insert, update and delete; RLS on `workspace_id`.

**`builder_presence`, `builder_locks` (v2, REQ-330, D-1622).** Who has the builder open and the soft edit lock. `builder_presence` keys on (`workspace_id`, `workflow_id`, `principal`), where the principal is `user:<id>`, `api_key:<id>` or `demo_token`, with a display `label`, `editing` and `seen_at`; a row older than 30 seconds is left out of every read. `builder_locks` is one row per workflow (`holder`, `holder_label`, `expires_at`, `taken_from`); a claim is one `INSERT … ON CONFLICT DO UPDATE … WHERE` the holder is the caller, the lock expired, or the caller takes over, so concurrent claims on a free lock leave one holder. Both cascade with the workflow. Nothing that saves, publishes or runs reads them. The api role may select, insert, update and delete; RLS on `workspace_id`.

**`workflow_samples` (v2, REQ-334, D-535).** The builder's test data: primary key (`workspace_id`, `workflow_id`, `id`), FK to the workflow `ON DELETE CASCADE`; `kind` (`trigger` for a named trigger body, `pin` for a step's pinned output, with `node_id` set exactly for pins and a partial unique index for one pin per step), `name`, `data` jsonb, `contains_personal_data`, `source_run_id` (a plain id, so erasing a run never waits on it), `created_by`, `created_at`, `updated_at`, `expires_at` (30 days after the last save). Reads skip expired rows and writes purge them. The api role may select, insert, update and delete; the worker has no grant, so no run can read a pin. RLS on `workspace_id`.

**`sample_captures` (v2, REQ-336, D-1620).** Capture sessions: primary key (`workspace_id`, `workflow_id`, `id`), FK to the workflow `ON DELETE CASCADE`; `token_hash` (SHA-256 of the URL token, unique; the token itself is never stored), `name` for the sample it writes, `created_by`, `created_at`, `expires_at` (ten minutes on), and `used_at` with `sample_id`, set together in the transaction that writes the sample. The api role may select, insert and delete, and update only `used_at` and `sample_id`; the worker has no grant. RLS on `workspace_id`.
**`workflow_comments` (v2, REQ-331, D-1624).** Review threads on steps: primary key (`workspace_id`, `workflow_id`, `id`), FK to the workflow `ON DELETE CASCADE`, and a self FK from a reply's `thread_id` to its root, also cascading. `node_id` is the step id when the thread started and is kept if the step is renamed or deleted. `body`, `author` (the audit principal) and `author_label`, `mention_user_ids` (workspace members, at most 20), `created_at`; `resolved_at` and `resolved_by_label` only on roots (CHECKs). Indexed by step and by thread. The api role may select and insert and may update only the two resolve columns, so a comment is never rewritten or deleted through the api. Nothing that saves, publishes or runs reads it. RLS on `workspace_id`.

**`knowledge_bases`, `kb_documents`, `kb_chunks` (v2, REQ-475, D-1662).** Storage for the retrieval step, in migration 0105, which first creates the `vector` extension and skips all three tables with a notice where the server has no pgvector or the role may not create it. `knowledge_bases` keys on (`workspace_id`, `name`) and names the `embedding_model` its vectors come from. `kb_documents` has an identity `id`, `title`, `source`, `bytes` (up to 1 MiB) and `chunk_count` (1 to 2,000), with a composite FK to its base `ON DELETE CASCADE`. `kb_chunks` keys on (`document_id`, `seq`) and holds `text` (up to 8,000 characters) and `embedding vector(1536)`; its FK names (`workspace_id`, `kb_name`, `document_id`), so a chunk can't point at another base's document, and cascades with it. An HNSW index with `vector_cosine_ops` serves the nearest-k search, which runs with `hnsw.iterative_scan = relaxed_order` local to its transaction so other bases' chunks don't use up the index walk (up to pgvector's `hnsw.max_scan_tuples`), then sorts the k again; for a small base the planner may take the `kb_chunks_by_base` btree and sort exactly instead. The api role may select, insert and delete (never update); the worker may only select. RLS on `workspace_id` for the api, and a read-everything policy for the worker as for runs.

**`workflow_test_cases` (v2, REQ-337, D-1655).** Saved test cases: primary key (`workspace_id`, `workflow_id`, `name`), FK to the workflow `ON DELETE CASCADE`; `body` jsonb (an object: a case file's fixtures plus optional `expect`), `revision` (from 1, bumped by every save), `updated_by`, `created_at`, `updated_at`. At most 20 per workflow, counted under the workflow row's lock. The api role may select, insert, update and delete; the worker has no grant, so no run reads a case. RLS on `workspace_id`.

### Tenancy (v2, REQ-210 and REQ-448)

v3 multi mode builds on this; where they differ, [Tenancy in multi mode](#tenancy-in-multi-mode-v3-adr-0012) below is current.

Migration `0003_tenancy.sql` adds the hierarchy George chose (D1): organization, then workspace, then project (a folder), then workflow ([D-282](../../DECISIONS.md)). It is expand only. v2 ships with one organization (`org_default`) and one workspace (`ws_default`), and every existing row lands in that workspace.

```mermaid
erDiagram
  organizations ||--o{ workspaces : "owns"
  organizations ||--o{ org_memberships : "members"
  users ||--o{ org_memberships : "joins"
  workspaces ||--o{ projects : "folders"
  workspaces ||--o{ workflows : "isolates"
  projects ||--o{ workflows : "groups"
  workflows ||--o{ runs : "same workspace"
```

| Table or column | Notes |
|---|---|
| `organizations` | `org_` id and a name. Billing, SSO, org admins and the default AI gateway policy attach here in later gates |
| `workspaces` | `ws_` id, `org_id`. The isolation boundary: members, roles, secrets and keys attach to a workspace |
| `projects` | `prj_` id, `workspace_id` and `is_default`. A folder with no secrets of its own. UNIQUE `(id, workspace_id)` and one default per workspace |
| `api_keys` (REQ-212, migration 0004) | `key_` id, `workspace_id`, name, display `prefix`, `secret_sha256` (32 bytes, UNIQUE), `scopes` (at least one, all from the contract's `API_KEY_SCOPES`), optional `created_by_user_id`, `expires_at` (after `created_at`), `revoked_at`, `last_used_at`. The secret itself is never stored. The lookup by hash is cross-workspace, because the key says which workspace its caller acts in; list, read and revoke are scoped (section 11, [D-283](../../DECISIONS.md)) |
| `users` | `usr_` id, email unique ignoring case, `disabled_at`. No `org_id`, so one person can join several organizations later |
| `user_credentials` | One row per local user (REQ-211): argon2id hash, TOTP secret, last accepted TOTP step. Deleted with the user |
| `user_identities` (REQ-211, migration 0008) | `(issuer, subject)` key, `user_id`, UNIQUE `(user_id, issuer)`. A user's link to an OIDC provider account. Deleted with the user |
| `sessions` | `ses_` id, SHA-256 of the cookie token (unique), user, method, `last_seen_at`, absolute `expires_at`, user agent (at most 256 characters). Deleted with the user; deleting the row is a logout |
| `org_memberships` | `(user_id, org_id)` key, `role` in (`owner`, `admin`, `member`) |
| `workspace_id` on `workflows`, `runs`, `steps`, `approvals`, `jobs` | NOT NULL, default `ws_default`. A constant default is stored in the catalog, so adding it didn't rewrite the tables |
| `workflows.project_id` | A project in the workflow's own workspace (FK on `(project_id, workspace_id)`). The default project is assigned when a writer omits the project |
| `workflow_versions` (REQ-220, migration 0015) | `(workspace_id, workflow_id, version)` key, the frozen `definition`, `created_at`. Publish inserts the next number, or serves the latest again when the draft equals it; a trigger refuses any UPDATE, so a version never changes. The migration made every workflow published before it version 1 ([D-318](../../DECISIONS.md)). Read back by the version routes (REQ-221): history, one version, a structural diff, and rollback, which publishes an old definition as the next version |
| `workflows.published_version` | The version that serves triggers and hooks. Null exactly when the workflow is a draft (CHECK), and a deferred FK to `workflow_versions`. With `RELAY_LIVE_EDIT`, `definition` can be a newer draft than this version |
| `runs.workflow_version` | The version a run started from (FK); null for runs from before versions. The run still executes only its own snapshot (REQ-004) |
| `run_events` (REQ-235, migration 0022) | The change feed outbox: identity `id`, `xact_id` (the writing transaction, `xid8`), `workspace_id`, `run_id`, `workflow_id`, `seq`, `from_status`, `to_status`, `current_node_id`, `error_code`, `created_at`. Written only by the `runs_event` trigger, in the transaction that changes `runs.status`. No FK, so an event outlives its run's purge until retention. No role holds a grant; the api reads it through SECURITY DEFINER functions |
| `runs.event_seq` | The number of the run's latest event (1 at insert), so a consumer can order one run's events however they arrive |
| `run_event_cursors` (REQ-235) | One stored position `(xact_id, event_id)` per named feed consumer. Holds retention back until it passes an event |
| `webhook_endpoints` (REQ-237, migration 0031) | An outbound webhook: `kind` (`standard`, `slack` or `teams`, REQ-440, migration 0051), `url`, `event_types`, an optional `workflow_id`, the signing secret sealed under the workspace data key with its `secret_version`, and `disabled_at`/`disabled_reason` (`manual` or `failing`) with `failing_since` for auto-disable |
| `webhook_deliveries` (REQ-237) | One row per endpoint and run event (`UNIQUE (endpoint_id, event_id)`): the stored body, `state` (`pending`, `succeeded`, `dead`), `attempts`, `next_attempt_at`, the worker's lease, and the last status and error. Cascades with its endpoint |

**Hierarchy management (REQ-448, D-900).** Migrations 0046–0049 seed a default project in every workspace and place existing unassigned workflows there. The API role sees only the active workspace, its organization and its projects under RLS. In production, `RELAY_WORKSPACE_PROJECTS=true` enables session-only reads of `/organization`, `/workspace` and `/projects`. Workspace admins and owners can rename the active workspace, assign workflows, and create, rename or delete projects. Deletion requires an empty, non-default project. An organization rename also requires an organization owner or admin membership. A session can pass `project_id` on `GET /workflows` with or without pagination. Routes call a controller and `HierarchyService`, which appends one audit row per successful write in the same transaction (D-901).

**Nested projects (REQ-451, D-1180).** Migration 0052 adds `projects.parent_id`. A composite key to `projects (id, workspace_id)` keeps a parent in its child's workspace, a CHECK keeps the default project at the root, and a trigger refuses a parent that is the project itself or one of its own projects, or a tree deeper than five levels. The trigger takes a transaction advisory lock per workspace before it walks the tree, so two moves can't each pass on their own and still close a loop between them; above READ COMMITTED, where the walk would read a snapshot from before the lock, it refuses the change outright. The repository runs the same checks first under the same lock, so a refused move is a 409 `project_move_invalid` and not an aborted transaction. `POST /projects` takes an optional `parent_id`, `PATCH /projects/{id}` renames, moves (`parent_id: null` is the root) or both, each audited on its own (`project_renamed`, `project_moved`), and a project that holds projects can't be deleted. `GET /workflows?project_id=…&include_subprojects=true` lists a whole subtree. In the console (D-1182), Settings > Admin > Projects shows the tree and lets admins create, rename, move and delete; the workflows list opens a project as a folder at `#/workflows?project=…`, with its own projects as folder links and `nested=1` to include their workflows. Both appear only when the api's boot flags report `RELAY_WORKSPACE_PROJECTS` on, so other deployments make no project calls.

**Project grants (REQ-451, D-1183).** Migration 0053 adds `project_grants`, which narrow a member below admin inside a project and the projects under it. `accessOf` loads the member's caps with their grants, as a map from each workflow under a granted project to the lowest cap above it, walking down the tree with a recursive query. `roleOnWorkflow` in `apps/api/src/lib/permissions.ts` is the one rule: the workspace role, lowered to the cap, then raised by a workflow grant. Because a workspace-level pass would skip the cap, the platform hook checks a narrowed session against the route's own workflow, and refuses it the filter-based bulk run actions.

**Composite keys keep a run's rows in one workspace.** `runs (workflow_id, workspace_id)` references `workflows (id, workspace_id)`, and `steps`, `approvals` and `jobs` reference `runs (id, workspace_id)`. There is no `ON UPDATE CASCADE`, so a workflow that has runs can't change workspace: a cascaded move would lock `runs` before `jobs`, against the D-067 order, and strand in-flight runs. The worker still writes steps, approvals and jobs without naming a workspace, so they take the default. If a run were in another workspace, that write would fail rather than file a row under the wrong tenant. Before a second workspace is turned on, those writes must carry the run's workspace.

**Repositories enforce the scope.** `createRepositories(executor, scope)` takes an optional `WorkspaceScope`. The api always passes one (`DEFAULT_SCOPE` until a request can name its workspace, D-291). Its workflow, run and approval reads, lists and api-side writes then see only that workspace, and a run starts only from that workspace's workflow, in that workspace. The worker and the seeder pass no scope, because the worker drains one queue for every workspace and seeds belong to the default workspace. The worker's lease-fenced writes go by run id and lease, as before. Ids stay globally unique, so a workflow id can't be reused in a second workspace yet.

### Tenancy in multi mode (v3, ADR-0012)

[ADR-0012](../adr/0012-tenancy-model.md) turns the v2 hierarchy above into a multi-tenant install. This subsection says what is on `main` today; each item that isn't names its REQ. [RUNBOOK, Multi-mode operations](../RUNBOOK.md#multi-mode-operations) has the operator's side.

**Model.** Organization, then workspace, then project, then workflow, as in v2. The org is the account, quota, plan and billing boundary; the workspace is the isolation boundary that row-level security enforces; a project is a folder; a workflow belongs to one workspace. People have no `org_id`: `org_memberships` gives a person an org role (`owner`, `admin`, `member`) and `workspace_memberships` a workspace role (the five REQ-213 roles), so one person can belong to several orgs. Every org has a plan in `org_plans`.

**Two modes, one build.** `RELAY_TENANCY` is `single` (the default) or `multi`, read by the api and the worker through `resolveTenancy` in `@relay/contract` (REQ-701, D-2001). Single is multi with one org, `org_default`, and its workspace `ws_default`; it runs the same code paths and RLS. Graded refuses `multi`, so the pack contract never meets it. Multi refuses to start unless the install is hardened:

| Process | Refuses `multi` when | Why |
|---|---|---|
| api, worker | `RELAY_PROFILE` isn't `production` | Graded keeps the pack contract and one shared token |
| api | `RELAY_DEMO_TOKEN` is set, or `RELAY_HOSTED_DEMO` is on | A shared token acts as `ws_default` with no person behind it |
| api | Its database role is a superuser, has `BYPASSRLS` or owns the tenant tables (`roleBypassesRls`) | RLS is the second wall, so the api must be held by it |
| worker | `RELAY_SSRF_GUARD` is off, or `RELAY_SSRF_ALLOWLIST` isn't empty | Tenants share the worker's network (REQ-764) |
| worker | `RELAY_EMAIL_TRANSPORT=none` | Account email needs a sender |

**Request tenant resolution (REQ-710, REQ-711, REQ-712).** The api's first hook opens a tenant slot for every request, and the platform hook fills it once the credential passes:

- An API key acts in its own workspace, its rate limit included. In single mode a key of another workspace is still refused with 403.
- A session names its workspace on every request with `X-Relay-Workspace` (`WORKSPACE_HEADER`). In multi mode a missing or malformed header is 400 `invalid_request`, and a workspace the person isn't a member of is 404 `not_found`, never 403 (D-V3-8). Single mode ignores the header.
- The demo token acts as `ws_default`; multi mode refuses to start with one.
- Every unit of work the api opens reads the request's workspace at the start of each transaction and sets `relay.workspace_id` before the first statement. In multi mode a transaction with no tenant fails with `UnscopedError` before it runs anything; single mode falls back to `ws_default`. The request-scoped services read the workspace at the moment of use, and the settings cache is keyed by it (REQ-716).
- Routes without a session find their workspace through owner's `SECURITY DEFINER` functions that return only an id. Webhooks (`POST /hooks/{workflowId}` and its Postmark twin) look up the workflow's workspace with `relay_workflow_workspace(text)` (migration 0135, REQ-713); an unknown id is 404 before the rate limit or the secret check. Single mode does no lookup and answers exactly as v1.
- The api's background jobs (schedules, the limits sweeper, bulk actions, approval expiry and reminders, the sub-workflow router, spend anomalies, AI drift, insight digests, retention) list the workspaces with `relay_workspace_ids()` (migration 0141) and run one tick per workspace as that tenant; no transaction spans two workspaces (REQ-715 part one).
- In multi mode workflows get server-picked `wf_<ulid>` ids and the id the client sent becomes a slug, unique per workspace (migration 0140, REQ-705 part one). Single mode keeps client ids, and the slug equals the id.
- Every api log line inside a request or a per-workspace task carries `workspace_id` in multi mode (REQ-717 part one). Metrics carry no workspace label.

**RLS and database roles.** Each process connects as its own login in a group role (Database roles in the RUNBOOK):

- `relay_api` has one restrictive policy per tenant table holding `workspace_id` to `current_setting('relay.workspace_id', true)`, and one per `org_id` table holding the org to the org of that workspace. The RLS coverage lint reads the migrated catalog and fails a table that lacks either, with a reasoned exception list (REQ-703). The API leak suite calls all 299 production operations as tenant A's owner session with tenant B's ids (REQ-760), and the database leak suite holds a real `relay_api` login to A's rows (REQ-761 part one); [the ASVS report's Multi mode section](../asvs-l2-report.md#multi-mode) records the pass counts.
- `relay_worker` sets `relay.workspace_id` to the job's workspace in the `RETURNING` of the lease, every checkpoint fence, the heartbeat and the release, transaction-local and with no extra round trip, so a step, approval or job it writes without naming a workspace lands in the job's (REQ-714 part one, E-031: about 0.03 ms per fence at the median). Its policies on `workflows`, `runs`, `steps`, `jobs`, `secrets` and `workspace_keys` are still `USING (true)`, so the worker can read every workspace, and its role isn't checked at start.
- Migration 0142 gives the three group roles a 5 s `statement_timeout`, and `DATABASE_HOLD_CAP_MS` (off by default) bounds how long one request may hold a pooled api connection (REQ-746, E-032).

**Worker tenancy and the queue.** The claim takes the oldest due job from any workspace, with the same `FOR UPDATE SKIP LOCKED` and `lease_version` fencing as v1; `claimNext` keeps its pinned graded statement. Each claimed job's first fence sets its workspace. `jobs.org_id` is set by a trigger from the job's workspace on every insert and on any update naming it, whatever the writer sends, and `jobs_ready_org_run_at_idx` is ready for a fair claim (REQ-741, migrations 0143 and 0144). The claim doesn't read it yet.

**SSRF in multi mode (REQ-764).** The guard can't be turned off and the allowlist must be empty. The mock world and loopback forwarder passes go. The hosts of the worker's own service URLs (`DATABASE_URL`, `DATABASE_LISTEN_URL`, `MOCK_WORLD_URL`, `NOTIFY_EMAIL_URL`, `AI_BASE_URL`, `RELAY_SMTP_URL`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `METRICS_HOST` unless a wildcard, and the forwarder) and the names `metadata`, `metadata.google.internal`, `metadata.goog`, `instance-data` and `instance-data.ec2.internal` are refused before any DNS lookup. The AWS, Azure, GCP, Alibaba and Oracle metadata addresses are blocked with no configuration, and `RELAY_SSRF_DENY` adds host names, addresses and CIDRs, such as the host's own public address, in either mode. A refusal is the permanent `destination_blocked` failure.

**Fair share: measured, not built.** With one org flooding the queue, another org's run waits behind the whole flood. E-033 and E-034 measured it with 10,000 due runs from org A and one run a second from org B: B's p95 wait was 186.1 s at 1 worker and 59.4 s at 3, with each tenant in its own org and workspace (E-034). Adding workers shortens the wait; it doesn't share the queue. Queue admission counts each workspace's due jobs on its own, so every workspace may queue `RELAY_MAX_READY_JOBS`. Per-org figures are in [CAPACITY.md](../CAPACITY.md#per-tenant-numbers).

**Limits and plans.** What holds per tenant today:

| Limit | Keyed by | REQ |
|---|---|---|
| Hook requests per address and accepted hooks per workflow | Client address, workflow id | REQ-260 |
| Platform requests per API key | Key id; the limit is read in the key's workspace | REQ-260, REQ-710 |
| Platform requests per signed-in person (multi mode only) | User id, across all their sessions and workspaces; `RELAY_RATE_SESSION`, an env value no tenant can raise | REQ-787 |
| Ready jobs before 503 `queue_full` | Workspace | REQ-261 |
| Runtime settings and AI budgets | Workspace | v2, REQ-716 |
| Retention | The shorter of the workspace's run retention and its org plan's `retention_days` | REQ-753 |

`org_plans` holds one plan per org: a `plan_key` and a limits object (`runs_per_month`, `steps_per_month`, `ai_spend_micros_per_month`, `members`, `workspaces`, `workflows`, `storage_bytes`, `retention_days`, `running_jobs`, `queued_jobs`), each a non-negative integer or null for no limit (REQ-750). `org_default` gets `unlimited`. The catalog has `free`, `team` and `contact` (REQ-770). With `RELAY_BILLING` on, Stripe's subscription webhook sets `free` or `team` on an org, and an org 7 days into a failed payment can't start new runs (REQ-771, REQ-773). With `RELAY_USAGE_METERING` on, the api rolls daily per-org counters of runs, steps and AI spend up from the source rows, with a recount check (REQ-751). The api and worker enforce the limits: runs, workflows, members and storage (REQ-752), request limits (REQ-756), runtime limits (REQ-765) and queue admission (REQ-743); the platform operator can override them per org (REQ-780).

**Single mode only.** The demo token, the hosted trial (`RELAY_HOSTED_DEMO`), the graded profile, client-chosen workflow ids, an SSRF allowlist or the guard off, and the mock world's SSRF pass. Local login always asks for TOTP in single mode; in multi mode a local account signs in on its password until it shares an org, and then gets 403 `totp_enrolment_required` on workspace requests until it turns TOTP on (REQ-725, D-V3-6). The operator's command-line tools (`user:create`, `user:access`, `key:create`, `secret:put`) act on `org_default` and `ws_default` in either mode.

**Not on `main` yet.** Each item lands with its REQ.

- Planned: org export and import, and restoring one org from its export (REQ-769, REQ-782 part two); turning a personal org into a team (REQ-734); the workspace in the console's address and the prompt before a link moves the tab to another workspace (REQ-731 part three); the hosted trial's model and GitHub showcase steps on the shared stack (REQ-719).

### Change feed (REQ-235, D-335)

Every run status change writes one `run_events` row from a `BEFORE INSERT OR UPDATE OF status` trigger on `runs`, so the api's insert and cancels, the worker's claim and checkpoints, and any future path write their event in the same transaction as the change, with no code to remember. A rolled-back change leaves no event.

**Reading without skipping.** Identity values are handed out at insert, not at commit, so a reader that pages on `id` alone can pass a row whose transaction commits late. Readers page on `(xact_id, id)` and only see rows whose `xact_id` is below `pg_snapshot_xmin(pg_current_snapshot())`, the oldest transaction still running. Every row a reader could still find later then has a larger `xact_id` than any row it has taken. The cost: one long transaction anywhere on the server holds the feed back until it ends (not just transactions that touch `runs`), and lag reads as `relay_change_feed_lag_seconds`, the age of the oldest event a consumer hasn't handled, set on every pass. `created_at` is the writing transaction's start, so a long transaction's events read older than they are.

**Consumers.** A consumer has a name and a stored cursor in `run_event_cursors`. The api's relay locks the cursor `FOR UPDATE SKIP LOCKED`, reads up to 500 events after it, hands them to the consumer, and saves the new position, all in one transaction. What the consumer writes commits with the move, so after a crash, a kill or a lost connection the batch is handled again from the same place, never twice. With several api processes one holds each cursor and the others skip it. A new consumer starts at the head. The webhook deriver (REQ-237) is the first consumer. The read functions return every workspace's events and are for the relay only. A cursor ahead of the server's transaction ids (a logical restore) is refused rather than silently passed (RUNBOOK).

**Retention.** Every minute the relay deletes, 5,000 at a time, events older than `RELAY_RUN_EVENTS_RETENTION_HOURS` (72, never under an hour) that every stored cursor has passed, walking the position index only up to the slowest cursor. It runs in both profiles, since the trigger writes in both. A cursor that stops moving keeps everything after it; drop its row to release it.

**SSE `/events` (D-337).** Under production with `RELAY_EVENT_STREAM`, each api process runs one tail from the feed's head and hands events to the open streams of their workspace. A stream resuming with `Last-Event-ID` joins the tail first, then replays through `relay_run_events_workspace_after`, which reads only the workspace its transaction sets, and positions drop anything seen twice, so nothing is missed or repeated. The platform hook leaves a re-check of the request's credential and route; the stream runs it every 60 s and ends with `event: revoked` when a key is revoked, a session ends or a role no longer allows `runs:read`. A comment every 15 s keeps proxies from timing it out; a client more than 1 MiB behind is dropped; `preClose` ends every stream on shutdown.

**Outbound webhooks (REQ-237, REQ-467, D-339, D-690).** With `RELAY_WEBHOOKS`, the relay's first consumer, `webhooks`, reads each batch's workspaces' enabled endpoints and inserts one `webhook_deliveries` row per endpoint whose event types, workflow and creation time match the event, with the full body (`{type, timestamp, data}`) and `ON CONFLICT (endpoint_id, event_id) DO NOTHING`, all in the cursor transaction. So a delivery is derived exactly once whatever restarts or replicas do, and nothing does HTTP while the cursor is locked. A workspace holds at most 20 endpoints and inserts go 1,000 rows at a time, so a batch can't outgrow one statement. Endpoints are read at derive time, so while the relay lags a later disable or type change applies to the events it hasn't reached yet. The API seeds a missing `webhooks` cursor before it accepts requests. The contract enum defines which run transitions an endpoint can subscribe to. New delivery IDs derive from the endpoint and feed event IDs. Retries and manual redelivery use the stored ID and body.

**Notification channels (REQ-440, D-1140).** A channel is an outbound endpoint with a `kind`. Routing rules are its event types and workflow filter, so "approvals waiting" is `run.waiting_approval` and "run failed" is `run.failed`. Derivation, retries, the SSRF guard, auto-disable and the delivery log are the webhook pipeline's. The stored body stays the Standard Webhooks one; the worker renders it per kind at send time, `{text}` for Slack and a message carrying one Adaptive Card for Teams, from one plain line whose ids keep only `[A-Za-z0-9_:-]` (no dots, so no auto-linked bare domains). Chat URLs are bearer credentials, so they must be https, the api shows only their origin, and it refuses that masked form as a new URL. A test send inserts a `notification.test` delivery with event id `0-<n>`: transaction id 0 is never assigned, so it can't collide with a feed position under `UNIQUE (endpoint_id, event_id)`. An `email` channel (REQ-463, D-1340) holds `mailto:` and one address; the worker sends the same line as an email through its `RELAY_EMAIL_TRANSPORT` instead of posting, keyed on the delivery id, its redelivery count and the recipient, so a retry is deduped and a redelivery or a new address is a new send.

**Sending (D-340).** Each worker runs a sender beside its run loop: every second (back to back while batches come back full) it leases up to 10 due, pending deliveries of enabled endpoints with SKIP LOCKED for 60 s, opens their signing secrets once per workspace in memory, and POSTs them in parallel with `webhook-id` (the delivery id), `webhook-timestamp` and `webhook-signature` (`v1,` HMAC-SHA256 of `id.timestamp.body`), through the SSRF guard, a 10 s timeout and no redirects. A 2xx is `succeeded`; anything else is retried after 5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 14 h, 20 h and 24 h (each ±10%), about 3.1 days, and the tenth failure is `dead`. Each outcome is written fenced on the lease owner. The first failure since the last success sets the endpoint's `failing_since`; a failure more than 5 days after it disables the endpoint as `failing`. A workspace key that can't be opened releases the lease for a minute with no attempt counted. Disabling an endpoint parks its pending deliveries at `next_attempt_at = 'infinity'`; enabling makes them due now. The workers refuse webhooks with the SSRF guard off. Finished deliveries are deleted 30 days after they were derived. The signing secret is sealed with the secrets store's cipher under the workspace data key, so the KEK rotation and rewrap in the RUNBOOK cover it too.

**Failure routing (REQ-238, D-510–D-512).** With `RELAY_FAILURE_ROUTING`, the `failures` consumer reads `run.failed` events in each run's workspace. It takes the handler id from the failed run's snapshot and reads the handler's serving version when it queues the job. Migration `0036_failure_routing.sql` requires `failure_of` exactly for runs with `trigger_type = 'on_failure'`. The partial unique index on `(workspace_id, failure_of)` makes a replay a no-op. The handler run, job and cursor move commit together. `workflow_changed` rolls the batch back for retry. Missing handlers, unpublished handlers, a different serving trigger and missing secrets advance the cursor with a logged refusal. Handler creation bypasses queue admission. Failed handler runs stop there.

**Dead-letter view (REQ-238).** `GET /stats/failures` requires `runs:read` and groups failures in the caller's workspace by error code. It uses the run's finish time, with creation time as the fallback for older rows. Each group includes the latest failure time, up to ten workflow ids and up to ten recent run ids. The `routed` count matches existing handler rows by workspace and `failure_of`.

### Data governance

[DATA_MODEL.md](../../pack/docs/DATA_MODEL.md) "Storage Expectations" asks: if full prompts are stored, document retention and privacy. We store them, so here it is. Status: decided in [D-123](../../DECISIONS.md). The classification and handling rules are tested end to end on the seed runs (REQ-080), and the retention rule below is decided for v1.0.

**Classification.**

| Class | What | Handling |
|---|---|---|
| Secret | `trigger.secret` in `workflows.definition` and `runs.definition_snapshot`; `RELAY_DEMO_TOKEN`; `AI_API_KEY`; the `Authorization` and `X-Relay-Secret` headers; the Postgres password; Prism-lite virtual keys (add-on); every backup dump, which holds the definitions' secrets unredacted | Env or the definition only. A backup dump is handled as a secret file: see "Backups and restore" below. Redacted in every API response (REQ-045) and by pino's `redact` paths (section 11). Never in a log at any level, a span attribute, a metric label, an error body or a prompt |
| Personal | `customer_email`, `employee_email` and free-text `message` or `description` in webhook bodies and trigger input | Readable only through the token-protected API. Never logged above debug, never a span attribute or metric label. Kept per the retention rule below |
| Business | Definitions, step outputs, approval decisions | Normal handling behind the token |
| Operational | Ids, statuses, timings, token counts, metrics, log lines without payloads | Normal handling. `run_id` is never a metric label (section 12) |

REQ-021 and REQ-045 are the secret rule applied to definitions and responses.

**v2 additions (REQ-276).** What the production profile adds, with how each is protected at rest and in integrity. No regulation is in scope for a self-hosted single-tenant deploy; one that holds personal data of people in the EU applies GDPR itself, which the erasure route (REQ-267) and retention support.

| Class | What | At rest | Integrity and access |
|---|---|---|---|
| Secret | Password hashes, TOTP secrets, session and API key hashes | argon2id; TOTP sealed under the KEK (D-409); tokens only as SHA-256 | Readable by the api role, never returned by a route; changing a TOTP secret's form needs the owner |
| Secret | Secrets store values, webhook signing secrets, workspace data keys | AES-256-GCM under per-workspace keys wrapped by the KEK | Write-only through `/secrets`; opened only by the worker at step time |
| Secret | KEK, backup passphrase, OIDC client secret, `AI_API_KEY`, database passwords | Env or `_FILE` mounts on the hosts, never in the database | The operator's (section 11.1) |
| Personal | Users' email and display name, session user agent, provider `sub` | Postgres; the volume's disk encryption is the operator's | Behind sign-in and roles; erasure removes a run's data, user removal cascades |
| Personal | Audit rows (actor ids, `account_ref`, request ids) | Postgres, sealed in a hash chain | Read by owners and admins only; never edited (REQ-215) |
| Operational | Rate-limit buckets (SHA-256 of the scope and address), login throttle (SHA-256 of the email) | UNLOGGED tables, so a crash empties them | The api role only |

**Where personal data lands.** The seeds and sample payloads use `example.com` addresses, but the design assumes real ones could arrive.

| Location | What lands there | Who can read it |
|---|---|---|
| `runs.input` | The whole webhook body or trigger `input` | API, behind the token |
| `runs.definition_snapshot` | Nothing personal unless an author typed it into a definition | API, behind the token, secret redacted |
| `steps.resolved_input`, `steps.output` | Template-resolved params: email addresses, message text, notify bodies | API, behind the token |
| `steps.attempts` | For `ai` steps, the resolved prompt and the raw model reply, which quote the message | API, behind the token |
| `approvals.message` | The resolved approval message, for example `wf_expense_approval`'s `employee_email` | API, behind the token; console approvals page |
| Mock world ledger | Every email and chat body sent | Anyone on the compose network (local only; the mock has no auth) |
| Model provider | The resolved prompt, which quotes the payload | The third-party provider, only when `AI_PROVIDER=direct` or `prism` |
| Prism-lite request log (add-on) | Key, alias, model, tokens, cost, the run's `trace_id` (from the `X-Relay-Trace-Id` header) and the claim trace's `otel_trace_id` (13.1.1). No prompt text ([addons.md section 3](addons.md#3-prism-lite-gateway-req-120)) | Prism-lite's own tables |
| AI gateway prompt capture (REQ-419, off by default) | Each authenticated call's messages and answer text, with `{"$secret"}` references masked; kept for the capture retention (1 to 90 days, 7 by default) or until request retention deletes its log row. Run or subject erasure doesn't reach it | Prism-lite's own tables |
| Prism-lite cache (add-on, REQ-280, off by default) | Raw model replies, which can quote the payload, for calls that sent `x-prism-cache: allow` at temperature 0 (from Relay, the first call of an `ai` step in a workflow with `ai_cache`, kept apart per workspace, REQ-422); kept until `PRISM_CACHE_TTL_SECONDS` (at most 30 days), then purged. Run or subject erasure doesn't reach it; set the TTL short or leave it 0 where that matters | Prism-lite's own tables |
| Prism-lite answer replay (add-on, REQ-570, off by default) | Raw model replies for calls that carried Relay's step key and call phase, workspace connection calls included; kept 24 hours in the same table as the cache, then purged. Run or subject erasure doesn't reach it; leave `PRISM_ANSWER_REPLAY` off where that matters | Prism-lite's own tables |
| Logs | Ids, route, body size. Bodies never; prompts only at debug ([CODING_STANDARDS.md section 11](../CODING_STANDARDS.md#11-logging-and-metrics-in-code)) | Whoever reads stdout |
| Traces (OTel, off by default) | Span names and ids, `node_type`, `step_seq`, `attempt`, error class. Outbound calls keep the url's origin only and no error message. No payload attributes | Jaeger, local only |
| Backup dumps (`backups/relay-<UTC timestamp>.dump`, made by hand per [RUNBOOK.md](../RUNBOOK.md#backup-and-restore)) | A full copy of every table above, unredacted | Whoever can read the file on the laptop: mode `0600`, directory `0700`, never committed, never uploaded. Deleted per the backup rule below |

**Provider egress.** Payload text leaves the machine only when `AI_PROVIDER=direct` or `prism`, and then it goes to the model provider (through Prism-lite to its upstream). `mock` and the in-process fake keep everything local. The README's known limitations say this (OWASP LLM02). A definition can narrow it with a `redaction` block: an `ai` step's prompt masks listed template paths and email, phone and card patterns in the values it reads before the prompt is stored or sent, and new workflows under the production profile start with the three patterns (REQ-571, D-1250).

**Retention rule ([D-123](../../DECISIONS.md)).** Keep everything for the life of the demo database; it holds only seeds and synthetic payloads. A purge command is designed and deferred: `pnpm db:purge --older-than <days>` (name reserved, not built) deletes terminal runs older than N days in batches, with their steps, approvals and job rows, and never touches a run that isn't terminal (13.1.5). A finished run's job row is `done` and goes with its run, so `jobs` doesn't keep finished rows forever. Deferred because nothing in the demo database belongs to anyone. Trigger: any deploy that holds payloads someone else submitted.

**Run retention (v2, REQ-267, [D-328](../../DECISIONS.md)).** Under `graded` the rule above stands. Under `production` with `RELAY_RETENTION`, a workspace's admins set `run_retention_days` in `workspace_retention` (`PUT /settings/retention`); null, the default, still keeps everything. Instead of the reserved command, the api runs a retention job every `RELAY_PURGE_EVERY_SECONDS`. It connects as `relay_purge` and works one batch per transaction: the oldest finished runs past the retention (index `runs_finished_idx`), minus any with a live re-run or a change feed event a consumer hasn't passed; `relay_purge_lock` locks their job rows, then the runs, `FOR UPDATE SKIP LOCKED` with the terminal status checked again, and the locked runs are deleted with their steps, approvals, job rows and trigger keys by cascade. A held run waits for the next pass. Each batch that deleted runs writes a `data`/`purge_batch` audit row. Audit events are not touched: they retire only as whole sealed months (REQ-215b). Erasure (REQ-267 part two, [D-329](../../DECISIONS.md)): `POST /runs/{runId}/erase` deletes one finished run at once, and `POST /data/erasure` deletes, a batch per call, the finished runs whose run input or error, step input, output, error or attempts, or approval message or comment contain a subject, matched as a lower-cased substring of the stored JSON text. Both run as the purge role through the same lock function, but ignore unread change feed events, since an event carries ids and statuses only. A live matching run is counted, not touched. The audit row has the counts, never the subject. Approval comments copied into `approvals` audit rows (REQ-214) are not erased: the trail is append-only and sealed, and retires only as whole months.

**Backups and restore (designed, scripts deferred).**

- **When.** No schedule, because there's no always-on database. A dump is taken by hand (`pnpm db:backup`, REQ-205; RUNBOOK, Backup and restore) at these triggers: before each demo rehearsal and each recording, before running a new migration on a database whose runs we want to keep, and before any `docker compose down -v`.
- **RPO and RTO.** RPO is the age of the last dump, so at most one working session, given the triggers above. Runs triggered after it are lost on a restore. RTO is minutes: an empty volume, the restore, then a green smoke test. Both are right for a demo.
- **How.** `pg_dump -Fc` from the Postgres container to `backups/relay-<UTC timestamp>.dump` on the host, outside the volume. Restore into a fresh volume with `pnpm db:restore <file> --yes`, which drops the volume, starts Postgres alone and runs `pg_restore --no-owner --exit-on-error -d relay` (no `--clean`, because a fresh database has nothing to drop; restoring over an existing one needs `--clean --if-exists`), then `pnpm verify:smoke`.
- **Handling.** A dump is Secret class (definitions' secrets, unredacted) and holds every personal field. The script creates `backups/` with mode `0700` and each file with `0600`. `backups/` goes in `.gitignore` in the same PR as the script, so a dump can't be committed. Keep the three most recent dumps and delete older ones by hand; delete them all when the demo database is retired.

Backup and restore run `pg_dump` and `pg_restore` through `docker compose exec` ([RUNBOOK.md](../RUNBOOK.md#backup-and-restore)), wrapped by `pnpm db:backup` and `pnpm db:restore` (REQ-205). The backup writes mode 0600 into a 0700 `backups/` directory, refuses an empty dump and checks it with `pg_restore --list`; `backups/` is gitignored. One restore drill runs before the demo and its time to green goes in [EXPERIMENTS.md](../../EXPERIMENTS.md) (PLAYBOOK v1.0 readiness checklist). Point-in-time recovery is built for v2 (REQ-272, [D-405](../../DECISIONS.md)), below.

**Point-in-time recovery (v2, REQ-272, [D-405](../../DECISIONS.md)).** `scripts/db-pitr.sh` (`pnpm db:pitr`) adds physical backups to the dump, with only what the pinned Postgres image and the host already have: no new image or tool.

| Piece | How |
|---|---|
| WAL archive | `compose.pitr.yaml`, an overlay the graded stack never loads, turns on `archive_mode` with `archive_timeout = 60`: Postgres copies each finished 16 MB segment, at least once a minute while anything is written, to a `walarchive` volume |
| Base backup | `pnpm db:pitr base <dir>`: `pg_basebackup -Ft -X fetch` streamed out of the container, so the tar carries the WAL it needs and restores alone. Taken nightly and before every upgrade |
| Shipping | `pnpm db:pitr wal <dir>`, every minute from cron or a timer, copies segments, backup labels and timeline history files not yet in `<dir>/wal`, checks each copy decrypts to the same bytes, then removes it from the volume. A lock keeps one run per directory. `<dir>` is meant to be off-host: a mounted bucket or share (the target is George's choice, proposal in REQ-272) |
| Encryption | Every file is gzipped, then encrypted on the host before it is written: `openssl enc -aes-256-cbc -pbkdf2 -md sha256` under the random passphrase in `RELAY_BACKUP_KEY_FILE`, which must be mode 0600. The base's ciphertext SHA-256 and name are kept encrypted beside it and checked before anything is decrypted; gzip's CRC catches a damaged WAL file on decrypt, and Postgres's record CRCs one damaged before shipping |
| Restore | `pnpm db:pitr restore <dir> [--to <time>] --yes`: closes and ships the live WAL, decrypts and checks the newest base taken before the target and the WAL from it on (a gap fails a restore to the latest point), recovers into a new volume and waits for promotion there. Only then it stops the stack, copies the current data into a kept volume, swaps the recovered data in, starts the stack and takes a new base. The new timeline's history file waits as `.ready` and ships on the stack's first start |
| Drill | `pnpm db:pitr drill <dir> [--to <time>]`: the same recovery into a throwaway volume, printing the time recovered to and the run and migration counts; the live stack is not touched |

RPO, when the host is lost, is the archive interval plus the shipping interval: about two minutes with the defaults. When the host survives, a restore first stops the app and worker, closes the current segment, waits for the archiver and ships it, so it reaches the last commit; it refuses to land short if the archiver is stuck, and with Postgres down it still ships what was archived. A restore needs room for about three copies of the database while it swaps, and keeps the recovered volume if the swap fails. After a restore, a `--to` before it must name a timeline (`--timeline current` or `latest`). RTO is the decrypt, the replay and the swap: 33 s from the command to a healthy stack in E-014, 36 s to a green smoke test in the rollback drill ([EXPERIMENTS.md](../../EXPERIMENTS.md) E-014). The worker's presence row writes every 15 s, so the archive switches a segment every minute: about 1,440 a day, roughly 150 MB a day once compressed. A base and its WAL are Secret class like a dump. A physical backup also carries the cluster's roles, so no role step is needed (unlike `db:restore`). Keep at least the last seven nightly bases and the WAL since the oldest; the restore takes a new base itself.

## 8. Run state machine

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

| Transition | Trigger | Written by |
|---|---|---|
| (none) to `queued` | `POST /workflows/{id}/trigger` or `POST /hooks/{id}` | api, same transaction as the job row |
| `queued` to `running` | First claim; the claim transaction sets the run `running` | worker |
| `queued` to `cancelled` | Cancel while the job isn't leased | api |
| `running` to `waiting_approval` | `approval` node | worker; job goes `parked` |
| `waiting_approval` to `running` | Approve sets job `ready`; worker claims, and the claim transaction sets the run `running` | api writes the approval and job, worker writes the run |
| `waiting_approval` to `cancelled` | Reject, or cancel | api, one transaction: approval, gate step, run, job |
| `running` to `succeeded` | `next` is null after a committed step | worker |
| `running` to `failed` | Permanent error, retries exhausted, `ai_output_invalid`, `approval_required`, `max_steps_exceeded`, `template_unresolved`, `snapshot_mismatch`, `max_reclaims_exceeded` | worker |
| `running` to `cancelled` | `cancel_requested_at` read at the fence of the next checkpoint | worker |
| `running` to `cancelled` | Cancel while the job is `ready` and not leased (a delay or a retry wait) and no `dispatching` row is open (9h) | api, one transaction under the job row lock |

During a `delay` or a retry wait the run stays `running`; the job is `ready` with a future `run_at` and no lease. There's no extra status, because the set is fixed (D-009).

**Failed-run recovery (REQ-581, D-686).** Recovery uses the existing initial `queued`
state for a new child and keeps the source in `failed`. The state set and transitions stay
frozen. The child loads its materialized successful prefix and execution cursor on claim.
Carried rows use their source sequence and output and have no live attempt or dispatch key.
A re-asked approval parks and resumes through the existing approval transitions, then
continues at the saved node. [ADR-0009](../adr/0009-failed-run-recovery.md)

**Step statuses.** `dispatching` (key persisted, call may be in flight), `retry_wait` (an attempt failed with a transient error and `next_attempt_at` is set), `waiting` (delay or approval), `succeeded`, `failed`, `cancelled` (a waiting step on a run that got cancelled). `dispatching`, `retry_wait` and `waiting` are the open statuses: a run has at most one open row, and resume reuses it. `condition` is written once, in its checkpoint. An `ai` step is written once too, unless a transport error puts it in `retry_wait`.

| Step status from | To | Written by |
|---|---|---|
| (new row) | `dispatching` (side effect), `waiting` (delay, approval), `retry_wait` (pure step whose first attempt failed transiently), `succeeded`, `failed` | worker |
| `dispatching` | `succeeded`, `failed`, `retry_wait`, `cancelled` | worker only. The api never closes a `dispatching` row: a cancel with one open takes the flag path and the worker re-sends first (9h), and a reject can't meet one, because a `waiting_approval` run's open row is `waiting` |
| `retry_wait` | `dispatching` (side effect), or `succeeded`, `failed`, `retry_wait` (pure step), or `cancelled` | worker; the api on a direct cancel |
| `waiting` | `succeeded` (resume), `cancelled`, `failed` (the run fails while the row is open: reclaim cap, snapshot mismatch) | worker on resume; the api on reject or cancel |

`succeeded`, `failed` and `cancelled` are final. **When `attempt` goes up:** in the checkpoint that starts an attempt, so the `dispatching` checkpoint for a side effect and the result checkpoint for a pure step. The first attempt is 1. A reclaim re-send of an existing `dispatching` row is the same attempt: `attempt` stays, and the attempt record gets `replayed: true` when the receiver says so (9c). So crashes don't use up `maxAttempts`; only failed attempts do.

The contract's trace example shows approval steps as `waiting`, which matches; the pack's step status list is open-ended (DM), so `dispatching` and `retry_wait` are ours.

## 9. Key flows

### 9a. Webhook trigger to queued run

```mermaid
sequenceDiagram
  participant C as Webhook caller
  participant A as api
  participant DB as Postgres
  C->>A: POST /hooks/wf_expense_approval, X-Relay-Secret
  A->>DB: load workflow
  A->>A: constant-time compare of sha256(header) vs sha256(secret)
  alt missing or wrong secret
    A-->>C: 401/403 {"error":{...}}
  else draft
    A-->>C: 400/409 workflow_not_published
  else ok
    A->>DB: BEGIN, INSERT runs (queued, snapshot, input), INSERT jobs (ready, run_at=now()), COMMIT
    A-->>C: 202 {"run_id": "run_..."}
  end
```

Nothing runs in the handler (REQ-006). The same POST twice makes two runs; that's correct, and each run's side effects are still once each. The manual trigger is the same flow with Bearer auth and `{"input": {...}}`.

### 9b. Claim, execute, checkpoint

```sql
-- claim (packages/db): two ordered probes (REQ-263, D-401)
WITH expired AS (                                           -- a crashed worker's lease first
  SELECT j.run_id, true AS reclaimed,                       -- waited_ms: since the lease expired
         greatest(0, extract(epoch FROM now() - j.lease_expires_at) * 1000) AS waited_ms
  FROM jobs j
  WHERE j.state = 'leased' AND j.lease_expires_at < now() AND j.run_at <= now()
    AND (SELECT r.status NOT IN ('succeeded', 'failed', 'cancelled')
                AND r.required_features <@ $3::text[]       -- only runs this worker can run (REQ-223b)
           FROM runs r WHERE r.id = j.run_id)
  ORDER BY j.lease_expires_at
  LIMIT 1 FOR UPDATE OF j SKIP LOCKED                       -- locks the job row only: jobs first
), ready AS (                                               -- else the oldest due ready job
  SELECT j.run_id, false AS reclaimed,                      -- waited_ms: since it fell due
         greatest(0, extract(epoch FROM now() - j.run_at) * 1000 - j.priority_ms) AS waited_ms
  FROM jobs j
  WHERE NOT EXISTS (SELECT 1 FROM expired)
    AND j.state = 'ready' AND j.run_at <= now()             -- the index range
    AND j.run_at + j.priority_ms * interval '1 millisecond' <= now()  -- only due jobs (REQ-265)
    AND (SELECT ... same run check ... FROM runs r WHERE r.id = j.run_id)
  ORDER BY j.run_at
  LIMIT 1 FOR UPDATE OF j SKIP LOCKED
), next AS (SELECT * FROM expired UNION ALL SELECT * FROM ready)
UPDATE jobs j
SET state = 'leased', lease_owner = $1, lease_expires_at = now() + $2 * interval '1 millisecond',
    lease_version = j.lease_version + 1, claims = j.claims + 1, updated_at = now()
FROM next WHERE j.run_id = next.run_id
RETURNING j.run_id, j.lease_version, next.reclaimed, j.last_error, next.waited_ms;
-- same transaction, after the job row is locked (jobs, then runs):
-- UPDATE runs SET status = 'running', started_at = coalesce(started_at, now()),
--        reclaim_count = reclaim_count + (CASE WHEN $reclaimed THEN 1 ELSE 0 END)
--  WHERE id = $run_id RETURNING reclaim_count;
```

`claimNext` is one transaction in `JobRepository`. The claim takes only due jobs (`run_at <= now()`) whose run isn't terminal, and an expired lease counts as claimable, so recovery is the normal claim (crash-only design). The run filter is `NOT IN` the terminal statuses rather than `IN ('queued', 'running')`, because an approved run is still `waiting_approval` when its job goes `ready`; the claim is what moves it to `running`. The job state and due time do the real filtering: a `parked` or `done` job is never claimed. The `SELECT` locks only the job row; the `runs` check is a plain read. Each probe walks its own partial index in order and stops at the first job it can lock, so the claim costs the same at 50 due jobs as at 50,000 (E-012). The run check is a per-row scalar subquery rather than a join because, as a join, the planner assumed most due jobs belong to terminal runs and sorted every due job or scanned `runs` (D-401). The same transaction then updates the run: status `running`, and, when `reclaimed` is true, `reclaim_count + 1`; then, on every claim whether or not it bumped, the reclaim cap is applied to the current count (9g), because a poison release bumps the count itself and the next claim of that `ready` job is not a reclaim. Lock order stays jobs, then runs. All times come from the database clock (`now()`), never the worker's.

**Intake hold (v2, REQ-385, D-1699, D-1760).** With `RELAY_INTAKE_HOLD` on, `workflow_intake_holds` (PK workspace and workflow, FK to the workflow with cascade, RLS, api-only grants) marks a held workflow. A held run's job is `parked` with `intake_held_at` set, so no claim probe sees it and the claim statements don't change. Every enqueue path (triggers, hooks, schedules, re-runs, failure handlers, sub-workflow children, recovery) first takes `FOR KEY SHARE` on the workflow row, reads the hold and, for callers that can retry, counts held jobs up to `RELAY_MAX_HELD_RUNS`; it then inserts the job `parked` or `ready`, with `workspace_id` written explicitly. Placing and releasing take `FOR UPDATE` on the workflow row first, which waits out every enqueue in flight and blocks new ones until they commit. Placing parks `ready` jobs with `claims = 0` of queued, never-started, uncancelled runs: the job's own claim count is re-checked on its latest version when the UPDATE waits on a claimer, while the joined run row is not. Releasing selects up to 1,000 held jobs of the workflow by `run_at` through the partial index `jobs_intake_held_idx`, sets them `ready` with `run_at` kept and `intake_released_at` stamped (the wake trigger fires as for any new ready job), and repeats in new transactions until a selection is empty or a new hold appears. Lock order: workflow row, hold row, job rows; no path holds a job row lock and then waits for the workflow row's FOR UPDATE except recovery, whose locked source job is finished and never matched by the hold's UPDATE. With the flag off the enqueue is v1's `INSERT`, and a production api with holds left refuses to start (owner function `relay_intake_holds_exist()`).

**Throttle keys (v2, REQ-266, D-1697, D-1698).** With `RELAY_THROTTLE_KEYS` on as well, the keyed claim also holds a throttled job back while its key's current window is full. The ready probe reads every open window's `starts` once per claim into a flat jsonb map (an InitPlan, like the concurrency map; a nested map copied its inner object per walked job, E-030) and skips a job whose window is at the job's own `throttle_limit`. After the concurrency lock and recount, which write nothing, a throttled candidate takes `pg_try_advisory_xact_lock(hashtextextended('relay.throttle:' || workspace_id || ':' || key, 0))`, then counts itself into the window with one `INSERT ... ON CONFLICT DO UPDATE SET starts = starts + 1 WHERE starts < limit`; no row back, or a lost lock, is `contended`. Once the count succeeds the only ways out are the lease or a thrown error, whose rollback takes the count back. The same transaction deletes up to 100 windows that ended over a minute ago, `FOR UPDATE SKIP LOCKED`, and the lease `UPDATE` clears the job's throttle, so a run's resume, retry or reclaim is never throttled again. Nothing writes to a held job: it stays `ready` and due with its `run_at`. Lock order: job row, concurrency lock, throttle lock, the window row, up to 100 ended window rows (`SKIP LOCKED`), run row.

**Priority as a `run_at` offset (v2, REQ-265, D-404).** With `RELAY_PRIORITY` on, a workflow whose trigger says `priority: "high"` enqueues its run's job with `priority_ms` = `RELAY_PRIORITY_OFFSET_SECONDS` × 1000 (default 60 s) of credit. Every write of `run_at` subtracts that credit (`enqueue`, `release` and every other lease end, `markReady` on an approval, `makeDueNow` on a cancel), so the job sorts that much earlier in the ready index, and the claim checks `run_at + priority_ms <= now()` so it never becomes due early: a delay or a retry wait still lasts exactly as long. The credit stays with the job for the whole run. A high run therefore overtakes normal runs that became due up to 60 s before it, and no more. The bound is on order, not time: a normal run is never passed by work that fell due more than the offset after it, so nothing starves, but if many high runs fall due in that window it waits for all of them. The probe walks past high jobs whose `run_at` has passed but whose real due time hasn't (a high run in a delay or retry wait shorter than the offset), one index entry each; `claim-depth.int.test.ts` keeps 2,000 of them within the 10 ms budget. `waited_ms`, and so `relay_step_schedule_to_start_seconds`, leave the credit out, and the admission count (13.1.4) counts due jobs with the same rule. Every job without credit has `priority_ms = 0`, so with the flag off (always, under graded) the claim returns what REQ-263's did, through the same index scans; the extra filter is always true.

**Fair claim (v3, REQ-742, D-2014, D-2015).** With `RELAY_FAIR_CLAIM` on, a worker claims through `claimFair`, one job per transaction. It runs the same expired-lease probe first. Otherwise it lists orgs with ready work by a loose index scan of `jobs_ready_org_run_at_idx (org_id, run_at) WHERE state = 'ready'`, drops orgs with nothing due or at `RELAY_FAIR_ORG_CAP` live leases (a soft cap: it counts committed leases), and orders the rest by live leases, then `org_claim_marks.served_at`, then id. A lateral `FOR UPDATE SKIP LOCKED LIMIT 1` probe runs org by org in that order in a lazy nested loop, and the outer `LIMIT 1` stops at the first job, so one job row is locked. After the run update it sets the org's `served_at` with `FOR UPDATE SKIP LOCKED`, never waiting. Lock order: job row, run row, mark row. The flag is refused with concurrency keys or a claim batch above 1.

**Concurrency keys (v2, REQ-264, D-1694, D-1695, D-1696).** With `RELAY_CONCURRENCY_KEYS` on, a worker claims through `claimKeyed` instead, still one transaction: (1) the same two probes, each also skipping a job whose key is full. Each key's leased jobs are counted once per claim from the partial index into one flat `jsonb` map named by workspace length, workspace and key, and each walked job looks its key up there and compares it with its own limit, the recount's rule, so walking past a full key's due jobs costs one lookup each however many keys hold leases (E-029). A ready job's key is full at `leased >= limit`; an expired job is itself one of the leases, so its key is full only at `leased > limit`, which lets a full key's expired job be reclaimed. (2) For a keyed candidate, `pg_try_advisory_xact_lock(hashtextextended('relay.concurrency:' || workspace_id || ':' || key, 0))`; a miss is `contended`. (3) A recount of the key's leased jobs other than the candidate, as its own statement: READ COMMITTED gives it a fresh snapshot, and the previous lock holder's commit is visible before its lock is released, so it sees that lease. At the candidate's limit, `contended`. (4) Today's job `UPDATE` and the run update. A slot is any leased job of the key, expired or not, because renew fences on version and owner, not expiry, so an expired lease can come back until someone reclaims it. Lock order: job row, key lock, run row; a try lock never waits, and a transaction takes at most one, so the key lock can't be part of a deadlock. A `contended` claim polls again at once in a new transaction, up to three times, so losing a hot key's lock doesn't idle a poll interval. A claim batch becomes one keyed claim per transaction. Graded and flag-off workers send `claimNext` and `claimBatch` unchanged; a test pins their text. With the flag on, `GET /runs/{runId}/wait-reason` (REQ-382, D-1763) reads the same recount rule without locks, so run detail can say a queued run waits behind its full key.

Rolling-deploy guard (v2, REQ-223b, [D-313](../../DECISIONS.md)): a run records in `runs.required_features` the engine features it needs (today only `secret_refs`, for a run with pinned secrets), set by `createQueued` from what the trigger pinned. The claim passes the features this worker declares as `$3` and skips a run that needs one it lacks, so a worker without the code or the config never starts a run it can't finish. A run that needs nothing (`'{}'`) is claimed by every worker, so every v1-shaped run and every graded run keeps the v1 claim. Under the production profile each worker keeps a row in `worker_presence` (owner, claim protocol, declared features, `seen_at` refreshed every 15 s, deleted on a clean stop). Before the api starts with a flag whose runs need a feature, it calls `relay_workers_lacking(feature, 60)`, which names every live worker that doesn't declare it: a fresh presence row without it, or an unexpired lease held by an owner with no fresh row (a worker from before the guard, which never announces). Any name refuses the start.

```mermaid
sequenceDiagram
  participant W as worker
  participant DB as Postgres
  participant E as engine
  W->>DB: claim (SKIP LOCKED), lease_version = v
  W->>DB: load run + steps, rebuild scope
  loop until park, terminal or lease lost
    W->>E: planNextStep (cap check, gate check, resolve input, key); no I/O
    E-->>W: PlannedStep (plus StepResult for condition, delay, approval)
    opt side effect or ai node
      W->>DB: side effect only, checkpoint 1: BEGIN, fence, read cancel flag, INSERT step (dispatching, key) + steps_executed+1, or reuse the open row, COMMIT
      W->>W: attempt-runner makes one attempt through the client port, no transaction open
    end
    W->>DB: BEGIN (result checkpoint)
    W->>DB: UPDATE jobs SET lease_expires_at=... WHERE run_id=$r AND state='leased' AND lease_version=v
    Note over W,DB: 0 rows on any fenced write: LeaseLostError, ROLLBACK, stop this run
    W->>DB: read runs.cancel_requested_at
    W->>DB: INSERT/UPDATE step, UPDATE runs (current_node_id, tokens, status; steps_executed+1 only if this checkpoint inserts the row)
    W->>DB: COMMIT
  end
```

**One fenced transaction per checkpoint.** A checkpoint is one commit that moves a run forward. How many a step has depends on its kind. A side-effect step has a `dispatching` checkpoint (with the key, committed before the call) plus a result checkpoint. A `condition`, a cap or gate refusal, or an `ai` attempt has one result checkpoint (the `ai` repair happens inside the same attempt). A parking step (`delay`, `approval`) has the checkpoint that parks it `waiting` plus a resume checkpoint that ends it `succeeded` (9f, 9d). Each transient failure with attempts left adds a `retry_wait` checkpoint before the next attempt. No transaction is ever open across a network call. This replaces the older wording "one transaction per step", which a side-effect step can't meet; the reading needs a D-entry (section 17).

The fenced `UPDATE jobs ... WHERE state = 'leased' AND lease_version = $n` goes first in every checkpoint and takes the job row lock for the rest of the transaction, so the step, the run and the job commit together or not at all, and no reclaim can bump `lease_version` until this transaction ends. Every other write in the checkpoint also checks `lease_version` in its own WHERE clause (`AND EXISTS (SELECT 1 FROM jobs WHERE run_id = $1 AND lease_version = $2)`). That check is a second guard, and it's sound because the fence holds the lock: a plain EXISTS on its own is a snapshot read, which a concurrent reclaim could make stale before commit. A zero-row result on any of them throws `LeaseLostError` and the whole transaction rolls back. Code shape in [CODING_STANDARDS.md section 15.3](../CODING_STANDARDS.md#153-a-side-effect-step-plan-persist-dispatch-checkpoint).

Right after the fence, every checkpoint transaction reads `runs.cancel_requested_at`. One rule, no exceptions: if it's set, the checkpoint ends the run `cancelled` instead of moving on (9h). A result checkpoint still records the attempt it has, and the retry branch doesn't schedule a retry. A fresh `dispatching` checkpoint writes no row and nothing is sent. Whenever a run ends `cancelled` or `failed`, the same transaction sets any open step row (`retry_wait`, an unsent `dispatching`, `waiting`) to `cancelled` or `failed`, so a terminal run never has an open step.

**A checkpoint that fails on a database error** (connection lost, `57014`, client `query_timeout`, or any error on COMMIT, whose outcome may be unknown) ends this worker's hold on the run: abort the run's signal, stop the heartbeat, drop the in-memory state and go back to claiming. Don't retry the checkpoint, don't re-run the attempt from memory, and don't count it as a poison run (9g). Then hand the lease back in a new transaction (REQ-646, D-1003): one fenced transaction, the same as the poison release, that bumps `reclaim_count`, writes `database_failure: …` to `jobs.last_error` and makes the job due after the reclaim backoff. It is retried with backoff while the database is still down, for about one lease from the failure or until the worker stops; then the lease lapses as before. Either way a fresh claim reloads the run from the database, which settles an in-doubt COMMIT (failure modes, section 10). If that COMMIT landed and ended or released the lease, the fence matches no row and there is nothing to hand back.

If a checkpoint, claim or api decision fails with a deadlock (`40P01`), `uow.transaction` retries the whole callback once, after a 10 to 50 ms jittered pause with no transaction or connection held (D-202). That's safe because a callback never does I/O, so the retry repeats only SQL. A second `40P01` surfaces as an error. With one lock order everywhere a deadlock shouldn't happen; the retry covers one we didn't foresee, and the log line says which.

**Resume.** After a claim the worker loads the run and its steps. If there's an open step row, it resumes that row with its `step_seq` and key, never allocating a new one:

| Open row | Resume does |
|---|---|
| `dispatching` | Re-send with the stored key first, even if a cancel is pending (the effect may already have happened, so finish it), then the result checkpoint, which honours the cancel flag. If the receiver answers `x-mockworld-replayed: true`, the attempt records `replayed: true` (9c) |
| `retry_wait` | Next attempt with the same key: a fresh `dispatching` checkpoint for a side effect (cancel flag checked there), then the call. An `ai` step reruns the whole attempt, first call plus repair |
| `waiting` (delay) | `resume_at` has passed (the job wasn't due before): step `succeeded` with output `{}` |
| `waiting` (approval) | Read the decided approval row: step `succeeded` with `{decision, decided_by}` |

Only when no row is open does the planner allocate `step_seq = steps_executed + 1`. Before reusing a row, the planner checks the row's `node_id` and `node_type` against the snapshot node; a mismatch fails the run with `snapshot_mismatch` (REQ-004, REQ-060). The snapshot can't change, so this only fires on a bug, but it's cheap and it stops a resume from running the wrong node under an old key.

**Retries are persisted, not slept.** When an attempt fails with a transient error and attempts are left, the result checkpoint sets the step `retry_wait` with `attempt` and `next_attempt_at` (capped exponential backoff with equal jitter (D-012), base `RETRY_BASE_MS`, cap `RETRY_CAP_MS`), sets the job `ready` with `run_at = next_attempt_at`, and clears the lease (the worker stops its heartbeat). The run stays `running`. Any worker can take the next attempt once it's due, with the same key. A permanent error, or a transient one with no attempts left, ends the step and the run `failed` with the error.

### 9c. Side effect, crash window, reclaim (the "Exactly-once recovery approach")

The README keeps the heading "Exactly-once recovery approach". What we build is **effectively-once**: at-least-once dispatch from Relay plus an idempotent receiver (the mock world's key replay). Exactly-once delivery over a network isn't possible; exactly-once effect at the ledger is, and the duplication check proves it.

```mermaid
sequenceDiagram
  participant W1 as worker 1
  participant DB as Postgres
  participant M as mock world
  participant W2 as worker 2 (or W1 restarted)
  W1->>DB: BEGIN, fence, INSERT step (seq=3, status=dispatching, key=run_x:3), steps_executed=3, COMMIT
  Note over W1: step service, not the planner: attempt-runner calls the executor, no transaction open
  W1->>M: POST /shipments, Idempotency-Key: run_x:3
  M-->>M: executes, stores response for run_x:3
  Note over W1: kill -9 here: effect happened, step not persisted
  Note over DB: lease_expires_at passes (lease TTL: 20 s)
  W2->>DB: claim, lease_version v+1
  W2->>DB: load: step 3 is dispatching with key run_x:3
  W2->>M: POST /shipments, Idempotency-Key: run_x:3 (same key)
  M-->>W2: original response, x-mockworld-replayed: true
  W2->>DB: BEGIN, fence v+1, step 3 succeeded (replayed=true in attempts), steps_executed unchanged, COMMIT
```

The rules that make it hold:

1. The key is `{run_id}:{step_seq}` (D-004). The contract suggests `{run_id}:{node_id}`; its own FAQ adds the sequence for loops. One rule covers both: a loop iteration is a new effect, a retry or resume of the same iteration isn't.
2. The `dispatching` row and its key are committed **before** the call, in its own checkpoint. On reclaim, a `dispatching` step is always re-sent with its stored key, never a fresh one, and the attempt records `replayed: true` when the receiver says so (`x-mockworld-replayed: true`). That flag is what lets the trace and the duplication check tell a re-send from a new effect.
3. The attempt number is never in the key.
4. If the first call never arrived, the re-send executes normally. If it arrived, the receiver replays. Either way the ledger shows one effect.
5. The mock world caches only 2xx responses. A 4xx (refund over the order total) isn't cached, isn't transient, and fails the step, so it's never re-sent.

**Mock world state.** The receiver's key cache and ledger live in the mock world's memory (`pack/scripts/mock_world.py:60-70`). A mock-world restart drops both, so a re-send after a restart can repeat a landed effect, and the duplication check can't see it because the old ledger is gone. Drills take the mock world down with `POST /admin/config {"mode":"down"}`, never a process stop, and a duplication result is valid only within one mock-world process. If it restarts mid-drill, the result is void and the drill starts again from `/admin/reset`.

Where replays come from: only a re-send of a call that already executed, so the crash-after-call drill (REQ-086, killed after the call landed) and a timeout retry whose first request finished. The delay kill drill (REQ-009) expects 0 replays: the kill lands after the confirmation email's checkpoint, so nothing is re-sent. `fail_rate` doesn't produce them: an injected 500 is sent before the cache and the ledger (`mock_world.py:103-115`, called at `:193`), so the retry executes fresh. And because `duplication_check.py` groups by action and payload (`pack/scripts/duplication_check.py:20-22`, `:49-53`), any check across several runs needs a fresh payload per run (for example a distinct `order_id` or `employee_email`), or one run per mock world reset, or `--since <seq>` scoped to one run.

### 9d. Approval pause and decision

```mermaid
sequenceDiagram
  participant W as worker
  participant DB as Postgres
  participant A as api
  participant U as Approver
  W->>DB: BEGIN, fence, INSERT step (approval, waiting), INSERT approvals (pending, step_seq), run waiting_approval, job parked + lease cleared, COMMIT
  U->>A: POST /approvals/apr_1/approve
  A->>DB: BEGIN, SELECT run_id FROM approvals WHERE id=$1 (404 if none)
  A->>DB: SELECT ... FROM jobs WHERE run_id=$r FOR UPDATE (lock order: jobs first)
  A->>DB: UPDATE approvals SET status='approved', decided_by, decided_at WHERE id=$1 AND status='pending'
  alt 0 rows
    A->>DB: exists?
    A-->>U: 404 not_found, or 409 approval_already_decided
  else 1 row
    A->>DB: UPDATE jobs SET state='ready', run_at=now() - credit WHERE run_id=$r AND state='parked', COMMIT
    A-->>U: 200
    W->>DB: claim (run waiting_approval -> running in the claim transaction), gate step succeeded {decision, decided_by}, continue
  end
```

The pause is one checkpoint: the `pending` approval row, the `waiting` step row, the run's `waiting_approval` and the parked job with its lease cleared commit together, so there's never a pending approval for a run that's still leased, or a parked run with no approval. The decision is a conditional `UPDATE approvals ... WHERE status = 'pending'`: one row means this click decided it, then approve requeues the job (the run stays `waiting_approval` until a worker claims it, and the claim sets it `running`, 9b) and reject cancels the run; zero rows means 409 (or 404 if the id doesn't exist).

Approve, reject and cancel all lock the job row first and only then touch `approvals` and `runs`, the same jobs-first order the worker's checkpoint uses, so a concurrent cancel and decide queue on one row instead of deadlocking (`40P01`). Reject runs the same lock and conditional update with `status='rejected'`, then in the same transaction sets the gate step `cancelled`, the run `cancelled` with `error.code='approval_rejected'`, and the job `done`. No worker holds a parked job, so the api can end the run directly. A second click finds no pending row and gets 409.

**Who writes `approvals`.** Three writers, each with one job:

| Writer | Writes | When |
|---|---|---|
| worker | INSERT a `pending` row | When the run reaches an `approval` node, in the same checkpoint that parks the run |
| api, approve and reject routes (the decision API) | `pending` to `approved` or `rejected`, with `decided_by` and `decided_at` | Only on a human decision |
| api, cancel route | `pending` to `closed` | When a `waiting_approval` run is cancelled |

**Approval policies (REQ-287, D-1280).** With `RELAY_APPROVAL_POLICIES`, the decision reads the gate's policy after the job lock: the newest `approval_policies` version created no later than the run. Named approvers refuse anyone else. A gate that needs N approvals inserts one `approval_votes` row per signed-in approver and answers `pending` until the Nth, whose approve runs the same conditional UPDATE as above; one allowed reject decides at once. Votes only ever come in under the job lock, so the count can't race and the writers table above is unchanged: votes never write `approvals`. A version with a `form_schema` (part two, D-1282) checks the decision's `form` with the same compiled grammar as a trigger's `input_schema`, after the policy's refusals and before any vote or decision, and stores the answers in `approval_answers` in the same transaction, so a refused or rolled-back decision leaves none. A version with `expires_after_seconds` (part three, D-1284) is enforced by an api sweep that calls the same decision path as a reject, as the system: it takes the job lock, rechecks in SQL that the gate is still pending and past its pinned wait, and ends the run `approval_expired`. It is still the decision API that moves the row (D-020); the worker never decides. A version with `escalate_after_seconds` and `escalation_user_ids` (REQ-488, D-1571) lets the backup approvers decide and vote too once the gate has waited that long, read in SQL under the same job lock with the same pinned-version join as the expiry; nothing is written when a gate escalates, and the audit marks a decision only the escalation allowed. Reminders and the escalation notice (REQ-488 part two, D-1572) come from a second api sweep that never touches the gate: per notice it inserts an `approval_notices` row (unique per gate, kind and number) and, if it won the insert and the gate is still pending, the `run.waiting_approval` deliveries for the subscribed endpoints, in one transaction that takes no lock on jobs or runs. The worker sends those deliveries with the same senders as the change feed's, so a reminder carries the same buttons and links. A version with `assignee_input_path` (part three, D-1573) adds one approver per run: under the job lock, the decision reads the active workspace member whose email the run's input holds at that path (`#>>`, a plain lookup), and treats them as named. The read touches runs, users and memberships without locks, so the lock order is unchanged.

**Approval receipts (REQ-383, D-1761, D-1762).** With `RELAY_APPROVAL_RECEIPTS`, the decision reads the gate once after the job lock (a plain read; the policy path reuses it) and refuses a `Relay-Context-SHA256` header that isn't the gate's context hash before anything is written. After the run update it reads the run's newest `approval_receipts` row and inserts the next link; the job lock taken first serializes every decision of the run, and the `(run_id, chain_index)` key refuses a fork. The insert binds the decision time pg read back (milliseconds), the same value the hash covers, and a CHECK refuses a finer one. Lock order stays jobs, approvals, runs; the receipt and the audit row come after. The api holds SELECT and INSERT only, so a receipt is never changed by the api; the decision's audit row carries the receipt hash as the outside anchor.

Nothing else writes the table, and no row is ever moved out of `approved` or `rejected`. This refines D-006, which says "only the decision API writes that table": the worker has to create the pending row, and cancel has to close it, but only the decision API can produce the `approved` that opens a gate. A payload or model output has no path to any of these writers. The refinement needs its own D-entry (section 17).

**Gate binding.** Each approval is bound to `(run_id, node_id, gate step_seq)`. When the run reaches a `requires_approval` node at `step_seq` S, the gate looks only at the most recent approval gate this run passed before S:

```sql
-- packages/db, ApprovalRepository.latestGateBefore
-- Only an approval node's row is a gate: a guarded ai step's approval (REQ-499, D-1197) never counts.
SELECT a.id, a.run_id, a.node_id, a.step_seq, a.status
FROM approvals a
JOIN steps s ON s.run_id = a.run_id AND s.step_seq = a.step_seq
WHERE a.run_id = $1 AND a.step_seq < $2 AND s.node_type = 'approval'
ORDER BY a.step_seq DESC
LIMIT 1;

-- packages/db, StepRepository.latestSensitiveStepBefore (D-081)
SELECT max(step_seq)
FROM steps
WHERE run_id = $1 AND step_seq < $2 AND node_type = ANY($3);
-- engine (gateAllows): allow only if the gate row came back, belongs to this run, is 'approved',
-- and sits after the last sensitive step (or none ran yet)
```

One approval covers one sensitive step (D-081). A loop that runs the sensitive node again without passing back through an approval node is refused at the second run, because the last sensitive step now sits after the gate.

So in a loop that passes the gate on every iteration, iteration 1's approval doesn't cover the sensitive node in iteration 3: iteration 3 passed a newer gate, and that one has to be approved. In a loop that skips the gate, the second sensitive step is refused with `approval_required`. The UNIQUE `(run_id, step_seq)` index serves the query. The catalog's wording is looser (an approval "satisfies requires_approval checks for the rest of the run"); the project rule is stricter on purpose, because the looser rule lets one human decision authorise every later refund in a looping run. All four seeds behave the same under both rules. The rule is D-021, amended by D-081 so one approval covers one sensitive step.

### 9e. AI node with schema check and one repair

```mermaid
sequenceDiagram
  participant E as engine (ai executor)
  participant P as AiProvider
  E->>E: resolve prompt template (payload stays data)
  E->>P: messages = [system: reply JSON only, schema, user: resolved prompt]
  P-->>E: text, usage
  E->>E: JSON.parse + Ajv validate(output_schema)
  alt valid
    E-->>E: succeeded, output, tokens, attempts=[1]
  else invalid
    E->>P: same messages + previous reply + validation errors
    P-->>E: text, usage
    alt valid
      E-->>E: succeeded, attempts=[1 failed, 2 ok], tokens summed
    else invalid
      E-->>E: failed ai_output_invalid, not transient, run failed
    end
  end
```

A transport error (timeout, connection error, 5xx, 408, 429) is transient and goes through the normal persisted retry (9b); a validation failure never does, and `ai_output_invalid` after the repair is permanent (D-007). Each attempt records `finish_reason`. Ajv compiles each `output_schema` once per snapshot and caches it. `ajv-formats` covers `email` and `date-time`. Enum fields in the schema are what makes branching safe: a condition on `category` can only ever see one of the declared values.

**Input guard (v2, REQ-499, D-1195).** With `RELAY_AI_INPUT_GUARD` on in production, a workflow may declare `"guards": {"ai_input": "record" | "block"}`. When the planner builds an `ai` step of such a workflow, it checks the strings each `{{…}}` in the prompt looked up (every string and key inside an object or array on its own, so JSON escapes can't split a phrase), with fixed rules: `instruction_override`, `secret_request`, `hidden_instructions` and `template_injection`. It never checks the author's own prompt text and never asks a model. The verdict `{kind: input_guard, policy, flagged, score, rules}` is the first record of the attempt and never quotes the input. Under `block`, a flagged step fails permanent `ai_input_flagged` before the provider is called, so it spends no tokens. Under `record`, the call goes ahead. The planner rebuilds the verdict on every attempt from the same scope, so a retry or reclaim gets the same one, and nothing new is written outside the attempt's existing checkpoint. A guarded run needs the `ai_input_guard` engine feature (REQ-223b). The production trace lifts the latest verdict into the step's `guard`.

**Guard approval (v2, REQ-499 part two, D-1197).** Under `"ai_input": "require_approval"`, a flagged `ai` step parks instead of calling the model: the executor returns `wait_approval` with the verdict, and the worker's usual approval checkpoint writes the `waiting` row (verdict in its attempts), a `pending` approval bound to the ai step's `(run_id, node_id, step_seq)`, `waiting_approval` on the run and a parked job. Its message names the matched rules only. The decision API is unchanged: reject cancels the run, approve requeues it. On the next claim the worker reads the approval at exactly that step (`ApprovalRepository.atStep`), the planner stamps `approval_id` on the verdict, and the executor calls the model under the same row, which then ends like any ai attempt (`succeeded`, `failed`, or `retry_wait` on a transient error, which re-plans with the same approval and never parks twice). A clean input under `require_approval` runs straight through. The gate lookup only counts an `approval` node's row, so an approved guard can never open a `requires_approval` node. These runs also need the `ai_input_guard_approval` engine feature, so a part-one worker never sends a flagged input to the model.

Offline note, about the pack's mock LLM on 9001 (`AI_PROVIDER=mock`):

- `.env.example` sets `AI_MODEL=alpha-small` and `AI_API_KEY=mock-key` (D-017). The mock serves only `alpha-small` and `alpha-large` (another model gets a 404) and rejects a missing or empty bearer token with 401. Both are 4xx, not transient, so a wrong value fails the step at once with the provider's error.
- With those values, the mock answers every prompt with a fixed prose sentence, not JSON. Every `ai` step then fails validation twice and the run ends `failed`. That's a deterministic, offline proof of schema enforcement.
- The successful AI path offline is tested with `FakeAiProvider` (quality goal 4).

### 9f. Delay that survives a restart

The `delay` executor returns `wait_until` with a duration (`delayMs`, at most 30 days; a larger `seconds` fails the step `invalid_request` instead of parking it, D-274), and the checkpoint computes `resume_at = now() + delayMs` on the database clock (D-058). The checkpoint writes the step `waiting` with `resume_at`, keeps the run `running`, and sets the job `ready` with `run_at = resume_at`, lease cleared. `resume_at` is written once and never recomputed: a resume reads it, it doesn't add `seconds` again. No worker holds the run during the wait, so a `kill -9` during `wf_slow_fulfillment`'s 20 s delay loses nothing, and a restarted worker claims it once `run_at` passes. The resumed step goes `succeeded` with output `{}` and doesn't count again toward the cap.

### 9g. Step cap

Before every new `step_seq`: if `steps_executed >= limits.max_steps`, the run ends `failed` with `{"code": "max_steps_exceeded", "message": "Run exceeded limits.max_steps (12)"}`, and that failure is never retried. A cap refusal writes no step row and doesn't bump `steps_executed`: its one checkpoint sets `runs.error`, sets `current_node_id` to the refused node, ends the run `failed` and the job `done`. So `wf_runaway` ends with `steps_executed = 12` and 12 step rows. A gate refusal is different: it writes a `failed` row and counts (`gate`, section 6). `wf_runaway` (cap 12) loops `check_order`, `is_shipped`, `hold` and is stopped after its 12th execution, in a few seconds (well inside the smoke test's 90 s). The count is one per `step_seq`: every new step, loop repeats included, counts; retry attempts and resumes of an open row reuse their `step_seq` and don't. That reading needs a D-entry (section 17).

Two more caps, both decided in D-082:

- **Engine-wide ceiling.** The effective cap is `min(limits.max_steps, ceiling)`, so a definition with a huge `max_steps` can't run unbounded. Same error code; the message names the ceiling instead of `limits.max_steps` when the ceiling is the one that bit. `ENGINE_MAX_STEPS_CEILING` is 1000, far above every seed's cap (the largest is 50). The planner takes it as `PlanInput.stepCeiling`.
- **Reclaim cap.** A claim that takes an expired lease bumps `runs.reclaim_count` in the claim transaction, and a poison release (below) bumps it when it releases the job. Every claim, after any bump of its own, checks the count; over 10, that transaction ends the run `failed` with `max_reclaims_exceeded` (open step row `failed`, job `done`) instead of running it, so a run that crashes its worker every time stops crashing workers. The kill -9 drill reclaims once or twice, far below 10. The engine's `reclaimCapExceeded(reclaim_count, MAX_RECLAIMS)` is the check, `maxReclaimsError` builds `runs.error` with the last error appended, and `reclaimBackoffMs` gives the poison-release delay below.

**Poison run (D-082, REQ-072).** Goal: a run that hits a bug in the worker ends `failed` with a readable reason, instead of churning through lease timeouts. Without this rule, an unexpected exception that doesn't crash the process (a bug, not `LeaseLostError` and not a step failure the engine returned) leaves the lease to lapse, and the run is reclaimed every TTL until the cap: about 10 × 20 s of churn and no clear error.

1. `runner/poll-loop.ts` catches any error from the step service other than `LeaseLostError` and other than a database error on a checkpoint (connection lost, `57014`, client `query_timeout`, any error on COMMIT), which follows 9b instead and is never a poison run. It aborts the run's signal and stops its heartbeat.
2. It logs once at `error` with `run_id`, `step_seq`, `lease_version` and the error chain (`cause` included).
3. In one fenced transaction it releases the job with `run_at = now() + backoff` (`reclaimBackoffMs` on the bumped `reclaim_count` plus the worker's equal jitter, same shape and numbers as step retries), bumps `runs.reclaim_count`, and writes the message to `jobs.last_error`.
4. The next claim applies the reclaim cap as usual (every claim checks it, not only reclaims). Over 10, the run ends `failed` with `error.code = 'max_reclaims_exceeded'` and a message that ends with the last error (`last error: internal_error: ...`), so an operator reads the cause without digging through logs.

One exit code for both paths keeps the cap the only place a run dies of repeated trouble. Edge cases:

- If the error came after a `dispatching` checkpoint, then the open row stays, and the next claim re-sends with the same key, because that's the normal resume path.
- If a non-database error came from inside a checkpoint transaction, then that transaction already rolled back, and the release is a new transaction. A database error there may have left the COMMIT in doubt, which is why it's excluded in step 1.
- If the release matches 0 rows, then the lease was already lost, and there's nothing to do.
- If the bug is in the claim itself, then nothing is held yet, and the poll loop logs it and backs off its own polling.

### 9h. Cancel

| Run state when cancel arrives | What happens |
|---|---|
| Terminal | 409 `run_already_terminal` |
| `queued`, delayed or waiting to retry (job `ready`, not leased, no `dispatching` row open) | api, under `SELECT ... FOR UPDATE` on the job row: returns 200, run `cancelled`, any open step (`waiting` or `retry_wait`) `cancelled`, job `done`, `lease_version + 1` |
| `waiting_approval` (job `parked`) | Same, plus the pending approval goes `closed` |
| Released with a `dispatching` row open (job `ready`, not leased: after a SIGTERM drain abort or a poison-run release) | The call may have landed, so the api takes the flag path even though no lease is held: it sets `cancel_requested_at`, sets the job's `run_at = now()` (less its priority credit) and returns 202. The next claim re-sends with the stored key (9b, Resume), and its result checkpoint records the attempt and ends the run `cancelled`. The row never goes `cancelled` without that re-send |
| Leased by a worker (even if the lease has expired) | api sets `cancel_requested_at` and returns 202. The worker reads the flag right after the fence of its next checkpoint. If the in-flight step already has a result, that checkpoint records it and ends the run `cancelled` with `error.code='cancelled'`; if the flag is there at a fresh `dispatching` checkpoint, nothing is sent and any open row goes `cancelled`. A reclaimed `dispatching` row is re-sent first and then cancelled at its result checkpoint. No further node runs either way |

```mermaid
sequenceDiagram
  participant U as Operator
  participant A as api
  participant DB as Postgres
  participant W as worker (holds the lease, version v)
  U->>A: POST /runs/run_x/cancel
  A->>DB: BEGIN, SELECT ... FROM jobs WHERE run_id=$r FOR UPDATE
  Note over A,DB: job is leased: flag path
  A->>DB: UPDATE runs SET cancel_requested_at = coalesce(cancel_requested_at, now()), COMMIT
  A-->>U: 202
  W->>W: in-flight attempt finishes
  W->>DB: BEGIN, fence v (1 row), read cancel_requested_at: set
  W->>DB: record the attempt, step and open rows cancelled, run cancelled (error.code cancelled), job done, COMMIT
  Note over W: no further node runs
```

The api takes the job row lock first, before touching `approvals` or `runs` (the job row lock comes first, as in 9d and [D-067](../../DECISIONS.md)), and without `SKIP LOCKED`, so if a worker is mid-claim the api waits for it and then sees `leased`. An expired lease still takes the flag path, so the next worker re-sends any `dispatching` step with the same key before the result checkpoint ends the run. Cancel never takes the lease away from a worker; the worker ends the run itself at a fence, which keeps the `202` case in REQ-043 true.

### 9i. Schedule fire (v2, REQ-233)

Under `production` with `RELAY_SCHEDULES`, each api replica runs a scheduler loop: every 5 s it fires due schedules until none is left or 25 have fired, then sleeps. There is no leader; the claim keeps replicas apart ([D-325](../../DECISIONS.md)).

```mermaid
sequenceDiagram
  participant S as api scheduler (any replica)
  participant DB as Postgres
  S->>DB: BEGIN, SELECT s.*, now() FROM schedules s JOIN workflows w (published) WHERE paused_at IS NULL AND next_fire_at <= now() ORDER BY next_fire_at LIMIT 1 FOR UPDATE OF s SKIP LOCKED
  alt catch_up none and more than 60 s late
    Note over S: missed
  else overlap skip and the previous scheduled run is live (plain read)
    Note over S: skipped_overlap
  else
    S->>DB: same path as a manual trigger: serving version, secret pins, INSERT runs (scheduled_for) ON CONFLICT DO NOTHING, INSERT jobs
  end
  S->>DB: UPDATE schedules SET next_fire_at = first occurrence after now(), last_fired_at, COMMIT
```

- **One run per occurrence.** `runs (workspace_id, workflow_id, scheduled_for)` is unique where `scheduled_for` is set, so a second fire of the same occurrence inserts nothing, counts as `duplicate` and still advances.
- **Catch-up.** After downtime, `once` fires one run with the first missed `scheduled_for` and moves on to the first occurrence after now; `none` drops an occurrence more than 60 s late.
- **Refusals and errors.** `workflow_changed` rolls the transaction back and holds that row back 15 s (`retry_after`); a fire that throws does the same for 60 s, so one broken schedule never stalls the others. Anything else (a missing secret, say) drops the occurrence with a warn log.
- **Reconcile.** At scheduler start each replica gives every published schedule trigger its row and removes rows a workflow no longer serves; the claim also checks the serving version is still a schedule.
- **Times.** The cron is wall-clock time in the schedule's IANA zone through croner; `now()` comes from the database, never a replica clock. Section 7 has the table; RUNBOOK, Schedules, has the operations.

### 9j. Re-run (v2, REQ-230)

`POST /runs/{id}/rerun` with `confirm: true` runs one transaction: load the run in the workspace, refuse it unless it is `succeeded`, `failed` or `cancelled`, read the workflow, then insert a new `manual` run and its job exactly as a trigger does (9a), with `rerun_of` set ([D-326](../../DECISIONS.md)). With `version: original` (default) the new run gets the original's snapshot and version number and the insert only checks the workflow is published; with `current` it gets the serving version, and a publish in between is retried once (D-094). The new run has its own id, so its step keys and approvals are new; the original's rows are only read. Secrets are pinned at their current versions. Side effects can repeat under the new keys.

`GET /runs/{id}/rerun/preview` (REQ-368, D-648) uses the same `runs:trigger` permission on the source workflow. It reads a finished run's snapshot and step summaries in one transaction. The pure derivation uses keyed steps for recorded sends, separating successes from uncertain outcomes, and uses catalog side-effect metadata for unreached nodes, with HTTP GET treated as a read. It exposes node IDs and, for recorded sends, step sequence numbers. It also marks snapshot approval gates as “Ask again” if reached. The console requires a successful preview before enabling confirmation. The preview is available to signed-in users and API keys in production.

### 9k. Bulk cancel and re-run (v2, REQ-232)

`POST /bulk-actions/cancel` or `/rerun` with `confirm: true` and a run list filter answers 202 after one short transaction: insert the `bulk_actions` row (a partial unique index allows one queued or running action per workspace, so a second is `ON CONFLICT DO NOTHING` and 409 `bulk_action_active`), then `INSERT INTO bulk_action_runs SELECT` the runs the filter matches in the action's statuses, oldest first, limited to `RELAY_BULK_MAX_RUNS + 1` so too many is known without counting them all, and append the parent audit row ([D-327](../../DECISIONS.md)). The filter is the same `runFilterWhere` condition as `GET /runs`, so a preview and the action match the same runs.

Every api process runs a processor that ticks once a second and works at most `RELAY_BULK_RATE_PER_SECOND` items per tick:

```mermaid
sequenceDiagram
  participant P as bulk processor
  participant DB as Postgres
  loop up to the rate cap per tick
    P->>DB: BEGIN; next pending item of a queued/running action FOR UPDATE OF item SKIP LOCKED
    P->>DB: same transaction: cancel (9h) or re-run (9j) of that run, its audit row with bulk_action_id
    P->>DB: UPDATE bulk_action_runs SET outcome = 'done' (new_run_id for a re-run), COMMIT
  end
  P->>DB: UPDATE bulk_actions SET status = 'done' WHERE no item is pending
```

- **One run per transaction.** The item lock and the run's own locks (the job row first, D-067) are held for one run only, so a bulk action never holds locks across runs and can't deadlock with a single cancel: that takes no item lock.
- **Exactly once.** The item's outcome commits with the cancel or re-run, so a crash between them is impossible; a rolled-back item is simply pending again.
- **Refusals.** A failed result rolls the transaction back; a second short transaction records it: `skipped` for a run that no longer applies (`run_already_terminal`, `run_not_finished`, `not_found`), `failed` with the code for a refusal, and for `workflow_changed`, a database error or a throw, a retry counted in `attempts` and held back by `retry_after` (5 s, then 10 s), `failed` after the third. A stop or another replica finishing the item in between makes that second transaction a no-op.
- **Stop.** `POST /bulk-actions/{id}/stop` sets the action `stopped` and marks pending items `skipped` (`bulk_stopped`); it waits for an item a processor holds, which then finishes.
- **Rate.** The cap is per process: with N api replicas the workspace sees up to N times the rate. Section 10 lists the numbers; RUNBOOK, Bulk cancel and re-run, has the operations.

### 9l. Wait for an event (v2, REQ-284)

With `RELAY_EXT_CATALOG` on, a `wait_event` step names an `event`, a templatable `key` and `timeout_seconds` (1 s to 30 days). Its executor returns `wait_event`, and one checkpoint writes the step `waiting` with `resume_at` at the deadline, inserts a `pending` row in `waitpoints` bound to `(run_id, node_id, step_seq)` with `deadline_at = now() + timeout` on the database clock, keeps the run `running`, and releases the job `ready`, due at the same instant once the REQ-265 credit is counted ([D-1190](../../DECISIONS.md)). No worker holds the run while it waits.

A sender locks the run's job row, then moves the waitpoint from `pending` to `received` with its payload only while `deadline_at > clock_timestamp()` and the run is `running`, then makes the job due now (lock order jobs, approvals, waitpoints, runs). The resume is its own fenced checkpoint: it moves a `pending` waitpoint past its deadline to `timed_out`, then reads it. Both moves are conditional updates from `pending`, so a late event and the timeout can't both win, and a worker that dies after the settle leaves a row the next claim reads the same way. A `received` waitpoint ends the step `succeeded` with `{received: true, event, key, payload, received_at}`; a timeout fails it `wait_timed_out` (permanent), or with `on_timeout: continue` succeeds with `received: false`. A job made due early parks again until the deadline. Every end of the run closes a `pending` waitpoint: cancel in the api for a parked run, and the worker's run-ending checkpoints (cancel at its fence, the caps, a failure). The worker's database role may insert only `pending` rows and move them only to `timed_out` or `closed`, so a run can't fake its own event, and a waitpoint is never an approval: `requires_approval` reads only `approvals`.

The senders are two production routes, present only with the extension catalog loaded ([D-1192](../../DECISIONS.md)). `POST /wait-events` reads the workspace's matching `pending` run ids (at most 100, oldest first) and delivers to each in its own short transaction, so one busy run never holds the others' job locks; `POST /waitpoints/{id}/complete` reads the run id, locks its job and delivers to that waitpoint, answering 409 `waitpoint_not_pending` when the conditional update finds it settled. A delivery to a job a worker holds still lands: the row is `received`, `makeDueNow` changes nothing, and the worker's settle reads it. Both take the `runs:trigger` action and audit the delivery without its payload.

### 9m. Sub-workflows (v2, REQ-285)

With `RELAY_EXT_CATALOG` and `RELAY_SUBWORKFLOWS` on (production), a `call_workflow` step names a published workflow, a templated `input` and `timeout_seconds`. The worker starts nothing: like `wait_event`, one checkpoint writes the step `waiting` and a `pending` waitpoint of kind `child_run` that holds the resolved request, and releases the job due at the deadline ([D-1650](../../DECISIONS.md)). Event senders reach `event` waitpoints only, so nobody can post a child's result by hand.

The api's child-run router polls every second ([D-1652](../../DECISIONS.md)). It starts a child for each pending waitpoint that has none, under the parent's job lock and then the waitpoint's, through the trigger path (serving version, pins, `input_schema`, admission, audit). The request must match the parent's snapshot, depth stops at 3, and a unique key on `(parent_run_id, parent_step_seq)` allows one child per step however many replicas race. Refusals are delivered at once as `status: refused`. When a child ends, the router delivers `{run_id, status, output, error}` (output null past 64 KiB) and makes the parent due now; the parent's resume is its own fenced checkpoint, as in 9l. A live child whose parent no longer waits is cancelled. Every write is conditional, and no transaction spans a network call.

The simulator plays a child from the request's `children` fixture instead of running it, and `GET /runs/{id}` links a run to its parent step and its children in production ([D-1653](../../DECISIONS.md)).

## 10. Concurrency and durability

### Numbers (from [.env.example](../../.env.example))

| Setting | Value | Meaning |
|---|---|---|
| `WORKER_LEASE_MS` | 20000 graded ([D-025](../../DECISIONS.md)), 10000 production ([D-1691](../../DECISIONS.md)) | A claimed run is held for this long unless renewed |
| `WORKER_HEARTBEAT_MS` | A quarter of the lease: 5000 graded, 2500 production | Renew interval, on a fixed cadence; each beat gives up in Postgres after one interval (D-1692). A lease outlives two failed beats when the third lands, one of them a beat that waited in Postgres to its bound. A beat stuck on the client side (a half-open socket, a paused server) waits out the 6 s query timeout, which can cost a 10 s lease |
| `WORKER_POLL_MS` | 500 | Idle poll interval for the claim query |
| `HTTP_TIMEOUT_MS` | 5000 | Per call to the mock world |
| `AI_TIMEOUT_MS` | 15000 | Per model call |
| `HTTP_MAX_RETRIES` | 5 | Retries after the first attempt, for transient errors (D-012) |
| `RETRY_BASE_MS`, `RETRY_CAP_MS` | 2000, 30000 | Base and cap of the backoff delay (D-012) |

**Retry delays ([D-012](../../DECISIONS.md)).** EG §3 says that after a `mode: down` outage is restored, the run completes. So the retry budget has to outlast the outage we demo: the expected total wait across all retries must be longer than the demoed outage plus a margin. D-012 sets capped exponential backoff with equal jitter (half the delay fixed, half random), base 2 s, cap 30 s and `HTTP_MAX_RETRIES=5`, so 6 attempts. The expected total wait before the last attempt is about 45 s, with a floor of about 30 s, and the drill's outage is at most 20 s. Full jitter was not taken: it has no floor, so a run could, by bad luck, use all its attempts inside a short outage. [EXPERIMENTS.md](../../EXPERIMENTS.md) E-002 must show the outage drill completing with these numbers.

**Lease numbers ([D-025](../../DECISIONS.md), [D-1691](../../DECISIONS.md)).** Heartbeat 5 s, TTL 20 s under graded; 2.5 s and 10 s under production, both on the database clock (`lease_expires_at = now() + lease`, compared with `now()`), so worker clock skew doesn't matter. Liveness is separate from attempt length: the lease says the worker is alive, and each call has its own timeout (`HTTP_TIMEOUT_MS`, `AI_TIMEOUT_MS`), so a slow call never needs a longer lease. With 20 s, a killed worker's run is reclaimed within about 20.5 s (TTL plus one poll), well under the 90 s `wf_runaway` bound and the smoke test's waits. `.env.example` and the worker defaults carry 20000 and 5000.

The heartbeat is `UPDATE jobs SET lease_expires_at = now() + lease WHERE run_id = $1 AND state = 'leased' AND lease_version = $2`, the same WHERE as the fence, so a released job (retry, delay, approval, SIGTERM) can't be renewed by a stale timer. Its transaction first sets `statement_timeout` and `lock_timeout` locally to the heartbeat interval, capped at the pool's statement timeout, and beats start on a fixed cadence (D-1692). Releasing the job also stops the heartbeat. Zero rows means the lease is gone: the worker aborts the run's `AbortController` (cancelling any in-flight HTTP call), drops its in-memory state and goes back to claiming. It never retries the write. Retries don't wait in-process: a failed attempt releases the lease and parks the wait in `jobs.run_at` (9b), so the lease only ever covers one attempt: at most `HTTP_TIMEOUT_MS` (5 s), or for an `ai` step with the repair two calls of up to `AI_TIMEOUT_MS` each (30 s). Repair state isn't persisted, so a transient failure on either call retries the whole attempt, first call plus repair. A request in flight when the lease is lost may still land; the new owner re-sends with the same key and the receiver replays it.

On SIGTERM the worker stops claiming, finishes the current step (or, at a drain deadline, aborts it safely; steps and edge cases in 13.1.4), and releases its lease (`JobRepository.release`: job `ready`, `run_at = now()` less any priority credit, lease cleared), so a graceful restart resumes at once and doesn't count as a reclaim. After `kill -9` the run waits up to one lease TTL (20 s, `WORKER_LEASE_MS`) for the lease to lapse, unless it was in a delay, a retry wait or waiting for approval, where no lease is held.

**Two workers.** `SKIP LOCKED` hands different jobs to different workers. One job row per run means a run can't be claimed twice while its lease is live. If worker A stalls past its lease (GC pause, laptop sleep), B reclaims with `lease_version + 1`; when A wakes, its next heartbeat or checkpoint updates zero rows and it stops. The two-worker integration test and drill cover it (REQ-007, REQ-104).

```mermaid
sequenceDiagram
  participant A as worker A (version v)
  participant DB as Postgres
  participant B as worker B
  participant M as mock world
  A->>DB: BEGIN, fence v, step 4 dispatching, key run_x:4, COMMIT
  A->>M: POST /email/send, Idempotency-Key run_x:4
  Note over A: stalls (GC pause, laptop sleep) past the lease TTL
  B->>DB: claim expired lease, lease_version = v+1, reclaim_count+1
  B->>DB: load: step 4 is dispatching
  B->>M: same key run_x:4
  M-->>B: replayed, or executes if A's call never landed
  B->>DB: BEGIN, fence v+1, step 4 succeeded, COMMIT
  Note over A: wakes up
  A->>DB: heartbeat or checkpoint WHERE lease_version = v
  DB-->>A: 0 rows
  A->>A: LeaseLostError: abort signal, drop state, back to claiming
```

The test version pauses A with a held promise past the TTL instead of a real stall, then asserts A's checkpoint touches zero rows and the ledger has one effect (REQ-104, 13 test strategy).

**Advisory lock fallback (D-003).** If fencing ever proves leaky, each checkpoint transaction also takes `pg_advisory_xact_lock(hashtext(run_id))`. It isn't on by default; it's the documented fallback.

**Wake-up on NOTIFY (REQ-236, [D-338](../../DECISIONS.md)).** Production only, behind `RELAY_NOTIFY_WAKE`. A `jobs_wake` trigger sends `NOTIFY relay_job_ready` from any transaction that makes a job ready and due now (a trigger, an approval, a drain release), delivered at commit and folded to one per transaction. Each worker holds one `LISTEN` session on its own connection, outside its pool (`DATABASE_LISTEN_URL`, or `DATABASE_URL`), and a notification ends its idle wait at once; a notification that lands while a claim is in flight makes the next idle skip its sleep, so a job committed just after the claim looked is never left for the next poll. The poll stays as it was: jobs due later (retry backoff, `delay`) and leases that lapse after a crash are still found by it, and a dropped session reconnects with backoff while the worker polls. Measured in EXPERIMENTS E-012: schedule-to-start p50 4 ms and p95 6 ms with wake-up, against 269 ms and 501 ms polling every 500 ms. Graded keeps the poll only; the trigger exists in both profiles and costs one `pg_notify` per transaction that readies a job.

**Prior art.** None of this is new. Temporal, DBOS and Inngest all document the window where a call succeeds but its result isn't recorded, and close it the same way: persist intent, re-send with a stable key, let the receiver dedupe. DBOS's per-workflow owner check is the same fence as `lease_version`, and Temporal's split between a liveness heartbeat and per-attempt timeouts is where the lease design comes from. Recording each re-send as `replayed` in the trace is our own addition.

### Failure modes

| Crash or fault point | Outcome | Why it's safe |
|---|---|---|
| api dies after commit, before the 202 | Run exists; caller may retry and make a second run | Webhooks are at-least-once by contract; each run's effects are once each |
| Worker dies after claim, before the first step | Lease lapses, another claim with `lease_version + 1` | Nothing was written |
| Dies during a pure step (`condition`, `ai`) before commit | Step re-executes on reclaim | No side effect. An `ai` step may spend tokens twice (known limitation) |
| Dies after the `dispatching` commit, before the call | Reclaim sends with the stored key | Key not in the receiver's cache, so it executes once |
| Dies after the call landed, before the checkpoint | Reclaim re-sends the same key | Receiver replays; ledger shows one effect plus one replay |
| Dies after the checkpoint | Resume at the next node | The commit is the ack |
| Dies during a delay | Claimed again at `resume_at` | Deadline persisted; no lease held |
| Dies during a retry wait | Claimed again at `next_attempt_at`, same `step_seq` and key | Wait persisted; no lease held |
| A run that kills its worker every time | `reclaim_count` passes 10, run ends `failed` with `max_reclaims_exceeded` | Reclaim cap (9g, D-082) |
| Deadlock (`40P01`) in a transaction | Rolled back, retried once | No I/O inside a transaction, so the retry repeats only SQL |
| Open step row doesn't match the snapshot | Run ends `failed` with `snapshot_mismatch` | Checked before any resume (9b) |
| Dies while waiting for approval | Nothing to recover | Job parked; the decision enqueues it |
| Stalled worker wakes after reclaim | Its writes update zero rows; it stops | Fencing token (D-003) |
| Heartbeat can't reach the database | Lease lapses, worker stops on the next failed write | Same as a stall |
| Mock world down or flaky | Persisted retries with backoff; exhausted retries fail the run with the error | Same key on every retry |
| Model times out | Transient: persisted retry; then failed | Timeout on every call |
| Postgres down | Claims fail, worker backs off and retries; api returns 503 `database_unavailable` | No in-memory state to lose |
| A checkpoint fails on a database error (connection lost, `57014`, client `query_timeout`), including a COMMIT whose outcome is unknown | The worker ends its hold on the run: it aborts the run's signal, stops the heartbeat, drops its in-memory state and goes back to claiming. It doesn't retry the checkpoint, doesn't re-run the attempt from memory, and doesn't count it as a poison run. It hands the lease back with one fenced release that counts a reclaim, retried until the lease would have ended (REQ-646); if the database stays down that long, the lease lapses. A fresh claim reloads the run from the database and resumes the open row with the persisted key (9b, Resume) | If the COMMIT landed, the reload sees it; if not, the open row is re-sent with the same key and the receiver replays. Same path as a lost lease (section 10) |
| Two approve clicks at once | One conditional update wins, the other gets 409 | `WHERE status = 'pending'` |
| Unexpected exception in the worker's run path (a bug) | Job released with backoff, `reclaim_count` bumped, `jobs.last_error` set; over the cap the run ends `failed` naming the last error | Poison-run rule (9g, D-082) |
| Upstream response bigger than the cap | Step fails `response_too_large`, permanent | Never truncated, so no wrong data reaches a template (section 6) |
| A process hangs with a transaction open | `idle_in_transaction_session_timeout` ends the session; the transaction rolls back and the job row lock is freed | Session guards (13.1.2) |
| The api waits too long for a job row lock | `lock_timeout` fires; 503 `database_busy` with `Retry-After` | Session guards (13.1.2) |
| Connection pool exhausted | Callers wait up to the pool's connection timeout, then 503 `database_unavailable` (api) or a backed-off poll (worker) | Pool budget (13.1.5), `relay_db_pool_connections{state="waiting"}` |
| Postgres paused for a few seconds | A paused server can't enforce its own `statement_timeout`, so the client-side `query_timeout` (13.1.2) ends the wait: the api returns 503 `database_unavailable`, the worker treats it as a lost round and backs off its poll (a checkpoint caught by it follows the row above). Nothing is lost, and work resumes when it's back | Client timeouts on both pools (13.1.2); drill in section 13 test strategy |
| api gets SIGTERM | Stops accepting, finishes in-flight requests up to the drain deadline, closes the pool | Api shutdown (13.1.4) |

One gap we don't control, in the provided mock world: it checks its key cache before executing a call and stores the response only after, under separate lock holds. So if two requests with the same key are inside the mock world at once, both miss the cache and both execute. A timeout retry doesn't normally hit this: the injected `latency_ms` sleep runs before the cache check (`pack/scripts/mock_world.py:107-108`, `:136-138`), so a retry sent a backoff later checks the cache after the first request has stored its response. The real window is two requests with the same key arriving almost together, which a stalled worker whose call overlaps the new owner's re-send can produce. What we do:

- Backoff before a retry is longer than the mock's typical latency, so a timed-out request has normally finished (and stored its response) before the same key is sent again. The exact base delay is part of the open retry decision (section 17).
- Abort the in-flight call (`AbortSignal`) on timeout and on lease loss. That stops Relay waiting, but it can't recall a request the mock already received.
- Document it as a known limitation of the provided mock, not of the key scheme. A receiver that stores the key before executing wouldn't have it.
- The duplication check measures it, but it groups executed entries by action and payload, not by key (`pack/scripts/duplication_check.py:49-53`). A duplicate shows up as two non-replayed 2xx entries with the same action and payload, so two runs that legitimately send the same payload are flagged too (9c, "Mock world state").

### Runtime ports and adapters (v2, G14)

The durable core above is Postgres and nothing else: the queue, leases, checkpoints, step keys, approvals and the run ledger. The services around it sit behind typed ports in `packages/platform` ([ADR-0007](../adr/0007-runtime-ports.md), [D-642](../../DECISIONS.md), [D-647](../../DECISIONS.md)): the event feed (`EventBus`), job wake (`JobWake`), the rate limiter (`RateLimiter` over `RateLimitBuckets`), a synchronous `Cache` and an optional `ObjectStore`. The api and worker composition roots build the adapters. Domain and engine code take the port types, and ESLint refuses an adapter import there.

| Port | Default adapter | Alternative | Fails over to |
|---|---|---|---|
| Event feed | Postgres run feed, written by a trigger, read by stable position (REQ-586) | Redis fan-out from one tailing replica (REQ-587a, D-1451) | Postgres read on any gap |
| Job wake | `LISTEN`/`NOTIFY` with no payload; the poll loop is the fallback | none | the poll |
| Rate limiter | Postgres fixed-window buckets (REQ-260) | Redis Lua window (REQ-587, D-1450) | the Postgres buckets for 1 s |
| Cache | process-local, for the catalog, route metadata and the session activity memo (REQ-586a) | none | n/a; session validity is read from Postgres on every request |
| Object store | in-memory (REQ-586a) | none | n/a |

`RELAY_ADAPTERS=redis` is production only; graded refuses it. Every fallback counts in `relay_adapter_fallbacks_total{port}`. E-024 ran the scale benchmark on both adapter sets: on one 4 vCPU host the Redis adapters changed peak throughput by 0.1 to 4 runs/s either way, so Postgres stays the default. The fault suite (REQ-593, E-018, E-019) runs the worker through Toxiproxy and PgBouncer. It restarts, cuts, slows, partitions and fills Postgres, and skews the worker clock. Every scenario ended with all runs finished and no duplicate send. With the REQ-646 hand-back, a restart or a cut connection costs seconds rather than a lease.

## 11. Security

- **Platform auth (REQ-025).** Every contract route except `POST /hooks/{id}` needs `Authorization: Bearer <RELAY_DEMO_TOKEN>`. Missing or wrong gives 401 `unauthorized`. Token strength (REQ-079): outside `development`, config requires at least 43 characters, which is 32 random bytes encoded (`openssl rand -base64 32`), and still refuses `change-me`. With that much entropy, guessing is out of reach, so there's no lockout; the `/hooks` rate limit below is for floods, not guessing. One token covers builder, operator and approver; role separation is Good To Have. Exempt on purpose: `/health`, `/console/` static files (the token prompt has to load, and the files carry no data) and `/docs` Swagger UI (it describes routes and carries no data). `/metrics` is not on the public port at all ([D-121](../../DECISIONS.md)): both processes serve it unauthenticated on an internal metrics listener at `METRICS_HOST` that compose doesn't publish to the host, so Prometheus scrapes it inside the compose network.
- **Database roles (v2, REQ-218).** Migration `0005_db_roles.sql` creates three NOLOGIN group roles ([D-285](../../DECISIONS.md)). `relay_api` reads what it serves, writes workflows, runs, jobs and API keys, updates steps and approvals, and deletes nothing (later migrations add its three deletes: ended sessions, REQ-211, stale `login_throttle` rows, REQ-216, and idle `rate_limit_buckets`, REQ-260). `relay_worker` reads workflows, updates runs and jobs, writes steps and inserts approvals; it has no UPDATE or DELETE on approvals, and a row-level security policy lets it insert only `pending` rows with no decider, so a compromised worker can open a gate but never pass one. It can't read users, memberships, API keys or `pgmigrations`. `relay_purge` reads and deletes runs, steps, approvals and jobs; the api's retention job connects as it (REQ-267, [D-328](../../DECISIONS.md)), and two owner functions take its row locks and read the change feed for it, since a row lock needs UPDATE. Approvals has a policy per role, since enabling RLS denies a role without one. The api's policy is permissive and allows every row; permissive policies OR together, so REQ-219's workspace rule must replace it or be added as RESTRICTIVE, not added beside it. The owner, which runs migrations and which the graded stack still connects as, is not held by RLS (no FORCE), so graded behaviour is unchanged. A deployment creates one LOGIN member per process (RUNBOOK, "Database roles"). A test pins each role's table privileges exactly, so a new table is unreachable until its migration grants it.
- **Workspace row-level security (v2, REQ-219).** Migration `0006_workspace_rls.sql` turns RLS on for every table with a `workspace_id` ([D-287](../../DECISIONS.md)). On each one `relay_api` has a permissive policy that lets it reach the table and a RESTRICTIVE one, ANDed with every permissive policy, that holds reads and writes to `workspace_id = current_setting('relay.workspace_id', true)`. The api's unit of work runs `set_config('relay.workspace_id', <id>, true)` as the first statement of every transaction, so the setting ends with the transaction and can't leak through the pool; the pending-approvals gauge reads in its own scoped transaction. With no setting the api sees nothing, so a forgotten `set_config` fails closed, and a forgotten repository filter still returns one workspace's rows. It is defence in depth against bugs, not against a compromised api, which could set any workspace. The worker and purge have permissive policies with no workspace rule. API key lookup and the use stamp run before the workspace is known, so they go through two SECURITY DEFINER functions owned by the migrating owner, with a pinned `search_path` (`pg_temp` last) and EXECUTE for `relay_api` only. The owner bypasses RLS (no FORCE), so the graded stack is unchanged.
- **API keys (v2, REQ-212).** Under `RELAY_PROFILE=production`, `RELAY_API_KEYS` (on by default there, refused under `graded`) lets platform routes also take `Authorization: Bearer rly_<env>_…`, a workspace key with scopes ([D-283](../../DECISIONS.md)). The hook compares the demo token first, in constant time, before it parses a key, so the graded path is the v1 hook exactly. A key is `rly_live_` (under `NODE_ENV=production`) or `rly_test_`, then 30 base62 characters from the CSPRNG (about 178 bits, of which the 22 never stored carry about 131), then a 6-character base62 CRC-32 of everything before it. The checksum turns away typos and junk without a query, and a key for the other environment is refused. Only the key's SHA-256 and its first 17 characters (the display prefix, whose shape a CHECK enforces so a whole key can't land there) are stored, in `api_keys` (migration `0004_api_keys.sql`); a fast hash is enough because the key is random, not a password. Each request reads the key row, so a revoke or an expiry takes effect on the next request. A key that is unknown, revoked, expired or malformed gets the v1 401 byte for byte. A real key without the route's scope gets 403 `forbidden`, and so does a key on a platform route missing from `ROUTE_PERMISSIONS` (`apps/api/src/routes/route-scopes.ts`, which `ROUTE_SCOPES` is read off; a test keeps that table equal to the registered routes). Scopes are `workflows:read`, `workflows:write`, `runs:read`, `runs:write` (trigger and cancel), `approvals:read` `approvals:decide` and `settings:manage`. A CI key that triggers runs can't approve their gates. Of the admin routes, the new `settings:manage` scope grants access only to the production runtime settings routes (REQ-446). The other admin routes stay session-only in the default production configuration. Migration `0039_api_key_settings_scope.sql` expands the scope CHECK while preserving existing key grants. `last_used_at` moves at most once a minute per key, debounced in memory and again in SQL, and never fails a request. It is stamped once the key is found, before the scope check, so a key refused with 403 still shows as used. The access log line carries `api_key_id`. Until a request can name its workspace, the api serves the default workspace only, and a key from another workspace gets 403 (D-291). `RELAY_DEMO_TOKEN_DISABLED=true` turns the demo token away so only keys work; with keys off it is a startup error. `RELAY_DEMO_TOKEN` stays required and strength-checked even then, so turning the flag back off can never open the api with a weak token. The demo token keeps its v1 reach: it is not scoped. Keys are managed at `POST /api-keys`, `GET /api-keys`, `GET /api-keys/{keyId}` and `POST /api-keys/{keyId}/revoke`, registered only with `RELAY_API_KEYS` on ([D-284](../../DECISIONS.md)). The create answer is the one place the whole key is sent, under `Cache-Control: no-store`. No key can call these routes, whatever its scopes (`NO_KEY` in the scope table), so a leaked key can't mint a stronger one; the demo token and signed-in admins and owners manage keys (REQ-213). A key lookup that loses the database answers 503 `database_unavailable`. The `Authorization` header is already a redacted log path, so a key never reaches a log. [D-685](../../DECISIONS.md#d-685-give-api-keys-one-scope-for-runtime-settings)
- **Rate limits (v2, REQ-260).** Under `RELAY_RATE_LIMITS` (production only), `rate_limit_buckets` (UNLOGGED, migration `0021_rate_limits.sql`) holds one fixed window per bucket, keyed by the SHA-256 of the scope and id ([D-302](../../DECISIONS.md)). Each check is one upsert that counts the hit, restarts an ended window, and returns the count and the seconds left, on the database's clock, so every api replica shares the window. `/hooks/{id}` checks the client address (`req.ip`, trusted proxies only; an IPv6 address by its /64) in an `onRequest` hook, before the body is parsed. The workflow's own limit is checked by the trigger service once `X-Relay-Secret` is right, outside the run's transaction, so only a sender with the secret uses it up. An API key's platform requests count right after the key is found. Over a limit is 429 `rate_limited` with `Retry-After`, and `relay_rate_limited_total{scope}` counts it. Every 500th check on a process sweeps idle buckets in the background, 500 rows a statement, again while a batch is full. A database failure in a check is a 503 `database_unavailable`, as for a key lookup.
- **Runtime settings (v2, REQ-430).** Migration `0038_workspace_settings.sql` stores one value and version per workspace and key. A restrictive policy binds the API role to the workspace in its transaction. Admin and owner sessions use the workspace-level `settings:manage` permission. A conditional insert or update and its audit event commit together, and only the registry's validated numeric values enter the audit diff. The effective value uses explicit env, then the stored workspace and org values (in the order REQ-450 sets below), then the default. The API owns the rate limiter's three quotas and reads them through a five-second workspace snapshot, invalidated locally on commit. The existing flag registry reports boot flag sources through `/ops/flags`. Production settings routes also show the boot profile and rate limit window as read-only. [D-649](../../DECISIONS.md#d-649-store-workspace-rate-limit-quotas-as-versioned-runtime-settings)
- **Settings inheritance (v2, REQ-450).** Migration `0050_org_settings.sql` adds `org_settings`, the same versioned shape keyed by org. Its restrictive policy shows the API role only the org that owns its transaction's workspace, and the API role gets no DELETE: clearing a level writes JSON `null` at the next version, so versions never repeat. Each registry entry declares `levels` and `workspace_override`, and one pure `resolveSetting` gives env, then workspace over org where overriding is allowed (org over workspace where it isn't), then the default. Reads name the source (`env`, `workspace`, `org`, `default`) and carry both levels' values, versions and authors, so the console can credit an inherited value to its org author. `PUT /settings/org/{key}` needs a workspace admin session whose user owns or administers the org, checked in the write's transaction; keys are refused. A workspace write that races an org write can store a value the org binds, but resolution still puts the org first, so it never applies while the org value stands. `hook_ip` is bound by its org value, since the per-address limit guards shared ingress. [D-1080](../../DECISIONS.md#d-1080-settings-inherit-from-the-organization-and-the-registry-says-where-a-workspace-may-override)
- **Sign-in and security policy (v2, REQ-436).** Both sign-in methods use the workspace runtime snapshot for session issuance. Org and workspace writes share an org-scoped advisory lock. They validate the effective timeout pair for the served workspace and delete sessions expired under either the previous or new limits in the write transaction. Workspace timeouts can override inherited defaults. An explicit org TOTP value binds the workspace. OIDC binds the requested `max_age` to its nonce and enforces the stricter of the bound value and the current limit on callback. Postgres checks idle age, session age and issued expiry for each session verification, including event-stream rechecks. With admin TOTP enabled, an OIDC account must have a Relay TOTP credential to sign in as a workspace admin or owner. Platform authentication checks enrolment against the role it read for that request, so a previously issued cookie or a promotion cannot bypass the policy. [D-689](../../DECISIONS.md#d-689-enforce-workspace-sign-in-policy-at-issuance-and-use), [D-694](../../DECISIONS.md#d-694-apply-inherited-sign-in-policy-to-the-served-workspace)
- **First-run setup (v2, REQ-431).** With `RELAY_SETUP_WIZARD` on (production only, refused under `graded`, off by default), `GET` and `PUT /workspace/setup` keep the wizard's progress in one `first_run_setup` row of `workspace_settings`, so no new table or migration. The row's version is the write token: every `PUT` names the version it read, and a stale or out-of-order action is a 409, so two tabs or two api processes agree on the step. A workspace is eligible only while that row is absent and it has no workflows. Any session reads the saved workspace name; only owners see progress and only owners write. The `finish` action writes the row, creates the starter workflow as a draft and appends both audit events in one transaction, so a raced finish creates one draft. Invitations reuse REQ-435's `POST /workspace/invites`, and sign-in is only confirmed, never reconfigured. The runtime settings list reads only its registry's keys, so the setup row never shows there. [D-930](../../DECISIONS.md#d-930-first-run-setup-uses-versioned-workspace-settings)
- **Security baseline (v2, REQ-269).** TLS ends at a reverse proxy in front of the api, which keeps speaking plain HTTP on a private port ([D-301](../../DECISIONS.md)). `RELAY_TRUSTED_PROXIES` lists the proxy's addresses or CIDR ranges and becomes Fastify's `trustProxy`, so `req.ip` and `req.protocol` come from `X-Forwarded-For` and `X-Forwarded-Proto` only on a connection from a listed address; graded refuses the setting, since it changes the address v1 logs. Under production, `RELAY_SECURITY_HEADERS` sets `Strict-Transport-Security: max-age=31536000; includeSubDomains`, `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin` and `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` in the first root hook and in the framework error handler, so 401s, 404s and malformed URLs carry them too; the console and Swagger UI overwrite the CSP with their own later in the request. `RELAY_DOCS_AUTH` runs the platform credential check as an `onRequest` hook on every Swagger UI route, its JSON and static files included: the demo token, an API key or, from a browser, the session cookie. It takes the `flags:read` permission (`DOCS_PERMISSION` in `route-scopes.ts`), so any key and any member's session may read it. The pack routes keep the 1 MiB body limit in both profiles; the production-only routes with tiny bodies set their own (`/auth/login` and `POST /api-keys` 8 KiB, logout and revoke 1 KiB), and the 413 message names the route's limit.
- **Local login and sessions (v2, REQ-211 part one, REQ-217).** Under `RELAY_PROFILE=production`, `RELAY_LOCAL_LOGIN` (off by default; refused under `graded`) adds `POST /auth/login`, `GET /auth/session` and `POST /auth/logout` ([D-288](../../DECISIONS.md)). Migration `0007_local_login.sql` adds `user_credentials` (an argon2id PHC hash, a 20-byte TOTP secret and the last accepted TOTP step) and `sessions` (the SHA-256 of a 32-byte random token, the user, `local` or `oidc`, `last_seen_at` and an absolute `expires_at`). Credentials sit apart from `users`, and the api may update only `totp_last_step` and `updated_at` there; it may update only `last_seen_at` on sessions, and deleting a session row, which is a logout or a revoke, is the api's one delete on these tables (the other is the login throttle's sweep, REQ-216). Neither table has a `workspace_id`: a session belongs to a person, and the api finds it before it knows the workspace. A login reads the user and credentials, verifies the password outside any transaction (argon2id at 19 MiB, t=2, p=1 takes tens of milliseconds and mustn't hold a pooled connection; an unknown email is verified against a dummy hash so timing doesn't reveal it), checks the TOTP code on `node:crypto` (RFC 6238, one step either side, constant-time compare), then in one transaction records the code's step only if it is newer than the stored one and creates the session, so a replayed or raced code creates nothing. Every failure is the same 401. The cookie is `__Host-relay_session; Path=/; Secure; HttpOnly; SameSite=Lax`. On platform routes a request with no `Authorization` header may use the cookie; a bearer credential wins. Each request reads the session row (absolute end, idle limit, user not disabled), so a revoke or a disable takes effect on the next request; `last_seen_at` moves at most once a minute. What a session may do is its user's role (REQ-213, below). A cookie-authenticated unsafe request must carry `x-relay-csrf: 1` (REQ-217), the login and logout POSTs included: SameSite=Lax keeps the cookie off cross-site POSTs, and the header also stops a same-site sibling, since only script on the console's origin can add it and the api answers no CORS preflight. Local users come from the operator's `user-create` tool until invites (REQ-435) and the setup wizard (REQ-431).
- **Roles and permissions (v2, REQ-213).** Migration `0009_roles.sql` adds `workspace_memberships` (workspace, user, one of `owner`, `admin`, `editor`, `approver`, `viewer`) and `workflow_grants` (workspace, workflow, user, `editor` or `approver`), with composite foreign keys so a grant can only name a workflow of its own workspace and goes with the membership or the workflow ([D-291](../../DECISIONS.md)). Both are tenant tables with the API's restrictive workspace policy (REQ-219). REQ-435 lets production owner and admin sessions manage memberships, while workflow grants stay with the operator. Roles are ranked, each holding every right of the ones below: viewer reads, approver also decides, editor also writes, publishes, triggers and cancels, admin also manages keys, owner also runs first-run setup (REQ-431). One pure function, `decide(actor, action, resource)` with `can` as its yes or no (`lib/permissions.ts`), is the only rule set: the demo token is allowed everything, a key is held to its workspace and the scope its action maps to (unchanged from REQ-212), and a session to its workspace and its role, raised on one workflow by a grant. Each platform route names its action and target (`workspace`, or the workflow of its `:workflowId`, `:runId` or `:approvalId`) in `ROUTE_PERMISSIONS`. The platform hook, after the session and CSRF checks, reads the membership and grants in one short transaction in the served workspace, so a change applies at the next request; a non-member gets 403 on platform routes. Only when the role alone refuses and some grant could allow the action does the hook look up the run's or approval's workflow, a second short read; an id that doesn't exist is refused with 403. The refusal names the role and the action. A database failure in either read is a `DatabaseFailureError`, so 503. A session therefore costs two or three small transactions per request; that is the price of immediate revocation, and a cache waits for a measured need.
- **Members and invitations (v2, REQ-435).** Migration `0043_workspace_members.sql` adds workspace-scoped invitation storage and session-level OIDC email evidence. Production uses `members:manage` and rechecks the actor after locking workspace member writes. The same lock guards the last owner across API and operator writes. Invitation acceptance checks the session and verified email before membership exists. Consumption, membership creation and the before/after audit diff commit together. The token is sent once and stored only as a hash. [D-688](../../DECISIONS.md#d-688-manage-workspace-access-through-members-and-invitations)
- **Login lockout, rate limit and security events (v2, REQ-216).** Migration `0018_login_throttle.sql` adds the UNLOGGED table `login_throttle`, one row per email tried, keyed by the SHA-256 of the lowercased email ([D-300](../../DECISIONS.md)). A login first runs one upsert that counts the attempt in a fixed window and returns the count and any lock, before the user is read or argon2 runs: more than `RELAY_LOGIN_MAX_ATTEMPTS` (10) attempts in `RELAY_LOGIN_WINDOW_MINUTES` (15), or a lock, is 429 `rate_limited` with `Retry-After`. Each failure then increments `failures` under the row lock, and the one that reaches `RELAY_LOGIN_MAX_FAILURES` (5) sets `locked_until` to `RELAY_LOGIN_LOCK_MINUTES` (15) ahead; a success, in the session's transaction, clears the failures. The attempt cap is what makes this safe under concurrency: racing attempts all pass the failure check before any failure lands, but at most the cap of them get past the upsert. Unknown emails get rows too, so a 429 says nothing about who has an account. Times are the database's, so replicas agree. Every login sweeps up to 50 rows whose window and lock ended, with `FOR UPDATE SKIP LOCKED`, so the table stays small without a job. UNLOGGED skips the WAL, and a crash, which empties it, only forgives locks. There is no per-IP limit: without trusted proxy headers (REQ-269) every client behind a proxy shares one address. Per-IP limits come with the rate limiter (REQ-260). Auth failures are security events: a `warn` line with `security_event`, `reason`, `client_ip`, the request id and the user or key id when known, plus `relay_security_events_total{event}`. Login lines also carry `account_ref`, the first 16 hex of the email hash, so attempts on one account group without the email being logged. The events are `login_failed`, `login_locked`, `login_throttled`, `bearer_rejected`, `api_key_rejected`, `api_key_forbidden`, `session_rejected`, `session_forbidden` (a signed-in user refused by role or membership, reason `role:<action>`, `not_member` or `no_session_route`) and `csrf_rejected`. A request with no credential is not an event. Under graded the sink isn't wired, so the v1 hook logs nothing new.
- **Approver identity (v2, REQ-214).** Migration `0013_approver_identity.sql` adds `decided_via`, `decided_by_user_id`, `decided_role` and `comment` to `approvals`, and `triggered_by_user_id` to `runs` ([D-292](../../DECISIONS.md)). All are nullable with no default, so the migration rewrites no table (it does scan `approvals` to validate and `runs` to build a partial index, under the lock the column adds hold, as 0002 did); a CHECK keeps them off pending and closed rows and allows a user id or role only with `session` (`IS NOT DISTINCT FROM`, so a NULL `decided_via` can't let them through), so the worker's pending insert (D-020, REQ-218) can't carry an identity. The approval service works out the decider from the request's actor: the demo token is `demo-approver` via `demo_token`, an API key its key id via `api_key`, a session its user id via `session` with the higher of the workspace role and the workflow grant. `decided_by` is unchanged in meaning for the engine, which reads only it. The service now loads the run (lock order jobs, approvals, runs, D-067) before the conditional UPDATE, for the reject message and for `RELAY_NO_SELF_APPROVAL`, which compares the run's `triggered_by_user_id` with the session's user after the pending check. A demo-token response is the v1 shape (plus `comment` if a production caller sent one); the optional comment body is registered only under `production`, so `graded` keeps its no-body 400.
- **Audit events (v2, REQ-215).** Migration `0020_audit_events.sql` adds `audit_events`, partitioned by month on `occurred_at` with a default partition, and `audit_seals` ([D-294](../../DECISIONS.md)). Each audited service appends one row as the last statement of the action's own transaction, after its jobs, approvals, runs locks (D-067), so the action and its record commit together and the insert adds no lock ahead of that order; the insert only takes the workspace row's KEY SHARE lock for its foreign key, which a worker checkpoint's own inserts also take, and the two never conflict. Routes build an `AuditSource` from the request's actor, `x-request-id` and active trace (`routes/audit-source.ts`) and pass it explicitly through controller and service; the services write through `recordAudit` (`services/audit.ts`). Secret writes record the name and version, and any workspace key change by KEK id, never a value; the rewrap tool writes each moved key's row into that key's own workspace through a per-workspace writer ([D-295](../../DECISIONS.md)). Failed and refused requests roll back and leave nothing; the exception is sign-in ([D-303](../../DECISIONS.md)): a sign-in or logout writes an `auth` row as its user in the session's transaction, and a refused sign-in writes a `failure` or `denied` row as the system, targeting the account if known, in its own short transaction once the answer has gone (not awaited, so neither its timing nor a failure changes the answer), with the email only as `account_ref` (16 hex of its SHA-256). Refusals that name no account are sampled in process, at most 10 of each kind a minute, the next row counting the skipped ones. No role may update or delete an event. The worker's sealer (`runner/audit-sealer.ts`, every `AUDIT_SEAL_MS`) runs in a repeatable read transaction under a try-advisory lock: it seals the rows with `tx_id` in `[max(tx_to), pg_snapshot_xmin)`, groups them by workspace, and appends one seal per workspace with SHA-256 over the previous hash and one JSON array per row in id order. A workspace's seal starts at its own previous `tx_to`, so its chain covers one contiguous range; a pass reads about 10,000 rows at most, ending at a transaction boundary. Every transaction below the snapshot's xmin has ended, so no row can join a sealed range later, and no writer waits on the sealer. The xmin is cluster-wide, so a long transaction anywhere on the server delays sealing until it ends; it never loses a row. The sealer creates partitions three months ahead each hour (`relay_audit_ensure_partitions`, a 2 s lock timeout so a creation never queues inserts behind it). Retention is `relay_audit_drop_partitions(keep_months)`, run as `relay_purge`, which checks every old partition first, then drops only those with no unsealed row under a 2 s lock timeout, and keeps the seals. Both functions work in UTC months. The api's INSERT is a column grant that leaves out `id`, `occurred_at` and `tx_id`, so their defaults always apply.
- **Audit API (v2, REQ-215b).** `routes/audit-routes.ts` → `controllers/audit-controller.ts` → `services/audit-read-service.ts` → `repositories/audit-read-repository.ts`, registered only under production. The list is keyset on `(occurred_at, id)` descending, which `audit_events_workspace_idx` serves and a time bound prunes by partition; `sealed` compares `tx_id` with the workspace's `max(tx_to)`. Verify takes the seals over the range's sealed transactions and those written during the range, as one `seq` run plus the hash of the seal before, reads all their rows in one query with the sealer's own `sealedRowColumns`, and rehashes each seal with `auditSealHash`, checking count, ids, `prev_hash` and contiguous `tx_from`/`tx_to`; leading seals that lost rows to retention are linked but not rehashed (`seals_retired`); it stops at the first failure ([D-296](../../DECISIONS.md)). Export reuses the list query with a cap and appends its own audit row in the same transaction; CSV and JSONL are formed in `lib/audit-export.ts`, and the OpenAPI document names their media types (`docs.ts`).
- **OIDC sign-in (v2, REQ-211 part two).** `RELAY_OIDC_LOGIN` (off by default, refused under `graded`) adds `GET /auth/oidc/start` and `GET /auth/oidc/callback`, and with it the session routes and `GET /auth/methods`, through `openid-client` 6.9.1 ([D-289](../../DECISIONS.md)). Start discovers the provider on first use (a failure isn't cached, so the api starts while the provider is down) and redirects to it with the authorization code flow, PKCE S256, a state and a nonce. The three values travel in `__Host-relay_oidc` (`Path=/; Max-Age=600; Secure; HttpOnly; SameSite=Lax`), so any api instance can finish a sign-in another started and no table holds half-done flows; the callback refuses a missing, doubled or older-than-ten-minutes cookie before it calls the provider. The callback rebuilds its URL from `RELAY_OIDC_REDIRECT_URL`, never the Host header, exchanges the code with the client secret and the verifier, and has `openid-client` check the state and the ID token (signature against the provider's JWKS even from the token endpoint, issuer, audience, expiry, nonce). Migration `0008_user_identities.sql` links a provider account, `(issuer, subject)`, to one user, one link per user per issuer; the api may read and insert links, not change or delete them. Under `RELAY_OIDC_MFA=amr` (default) the ID token's `amr` must show `mfa` or two RFC 8176 factor groups, or the callback refuses with `mfa_required` before any lookup; `idp` trusts the provider's own policy. Every start sends `max_age` and the callback requires an `auth_time` no older ([D-407](../../DECISIONS.md)). An unlinked account is linked at its first sign-in to the user with the same email, only when `email_verified` is true and the user is enabled and SSO-only: a user with local login keeps their TOTP, so they're linked only by hand. After that only the link is read. There is no sign-up: an operator creates the user first (`user-create --sso-only` for one without a password). The session is the same `sessions` row and cookie as local login, with method `oidc`. Both answers are redirects: success to the console at `/console/`, a failure to its sign-in page at `/console/#/sign-in?error=sso_unavailable|sso_failed|mfa_required|no_account`, clearing the flow cookie; the log line carries the reason and the failed check, never a claim, code or token, and the request line logs the callback with its query redacted. A token or keys endpoint that can't be reached or answers 5xx is `sso_unavailable`, an OAuth error answer `sso_failed`.
- **Secret comparison.** Both the Bearer token and the webhook secret use the same helper: hash both sides with `sha256`, then compare the digests with `crypto.timingSafeEqual`. The digests always have equal length, so nothing leaks through length and there's no separate length check to get wrong.
- **Webhook auth (REQ-005).** The secret is `definition.trigger.secret`, compared with that helper inside `TriggerService`, which loads the workflow; the route only extracts the `X-Relay-Secret` header. A missing or empty header gives 401 and a wrong secret 403 (D-094), each with its own `error.code`.
- **Injection model.** Payloads, trigger input, mock world responses and model output are all untrusted. Zod checks shape at the api boundary. Templates are path lookups with no evaluation and no second pass (D-008). Model output is Ajv-validated and can only pick enum values for anything that branches. The gate is a database query, not a prompt (D-006). Notification targets and URLs come from the definition, never from model output. The seed prompt already labels the message as untrusted, but nothing relies on that.
- **Secrets (REQ-021).** Secrets come from env. pino's `redact` option (separate from its serializers) covers these paths: `req.headers.authorization`, `req.headers["x-relay-secret"]`, `headers.authorization`, `headers["x-relay-secret"]`, `trigger.secret`, `*.trigger.secret` (so `definition.trigger.secret` and `snapshot.trigger.secret`), `*.*.trigger.secret`, `aiApiKey`, `*.aiApiKey`, `relayDemoToken` and `*.relayDemoToken`, `nodes[*].params.headers` at the top level and one and two levels down (every header of a logged http node, credential or not), plus `relayRunToken` and `*.relayRunToken` once the MCP server add-on's run token exists (REQ-136). A pino `*` matches exactly one level, which is why the nested paths are listed. `aiApiKey` and `relayDemoToken` are the typed config's field names for `AI_API_KEY` and `RELAY_DEMO_TOKEN` (camelCase, CODING_STANDARDS section 5); they keep those names in whichever config slice holds them, at most one level down, so the paths match. On top of the paths, a whole definition, snapshot or config object is never passed to the logger. Decided ([D-132](../../DECISIONS.md)): the placeholder is `"[Redacted]"` (pino's default `censor`) in logs and in API responses alike, so the round-trip contract test has one expected value. API responses redact `trigger.secret` in definitions and snapshots, and every credential header (`CREDENTIAL_HEADER` in `@relay/contract`, matched case-insensitively) in a node's `params.headers` and in a step's `input.headers`. In a `PUT` body, `[Redacted]` keeps the stored value: `trigger.secret` always, and a credential header only when its node keeps the stored id, type, method and URL, so a stored token never follows an edited destination. Any other placeholder is 400 with its path. The edit reads the stored row `FOR UPDATE`, so a concurrent rotation can't be undone by a stale round trip. Error bodies never echo inputs or stack traces. CI runs gitleaks and the hygiene check blocks key-shaped strings.
- **Sealed TOTP secrets (v2, REQ-276).** With `RELAY_SECRETS` and a KEK, `user_credentials.totp_secret` is NULL and `totp_sealed` holds the 20-byte secret sealed under the KEK (AES-256-GCM, additional data `relay:totp:v1:<user id>`) with `totp_kek_id` (migration `0032_sealed_totp.sql`; CHECKs keep exactly one form). Sign-in opens it with the current or a previous KEK; `secrets-rewrap` seals raw ones and moves sealed ones to the current KEK ([D-409](../../DECISIONS.md)). The api's role can still update only `totp_last_step`.
- **Least privilege.** Only the worker gets `AI_API_KEY` (and the api only when the NL compiler is on). The console has no secrets. Containers run as non-root. A hardening not built and not decided: separate Postgres roles for api and worker, with the worker unable to `UPDATE approvals`.
- **Secrets store (v2, REQ-223).** With `RELAY_SECRETS` on (off by default, refused under `graded`), `/secrets` stores per-workspace values, write-only ([D-310](../../DECISIONS.md)). Envelope encryption on `node:crypto`: one random data key per workspace, kept in `workspace_keys` only wrapped by the KEK (AES-256-GCM, with the KEK's id), and each version in `secrets` sealed under that key with AES-256-GCM and the workspace, name and version as additional data. The KEK comes from `RELAY_SECRETS_KEK` or a file; `RELAY_SECRETS_KEK_PREVIOUS` and `secrets-rewrap` rotate it without re-encrypting a value. The engine's `SecretCipher` port is the KMS seam. Both tables are held to the workspace by RLS, the api can't delete from them and the worker can only read them. Only admins and owners manage secrets, never an API key. A definition references a secret as `{"$secret": "NAME"}`, only as an `http_request` header value or in its body, never a URL, and only in a node whose `url` has a literal scheme and host ([D-311](../../DECISIONS.md)). A trigger pins each referenced name's current version in `runs.secret_pins` in the transaction that inserts the run (422 `secret_missing` when one has none); the worker opens the pinned versions just before the call and puts the values into that in-memory input only, at the sites the definition wrote, so a reference a template rendered from trigger data stays data. `resolved_input` and the trace keep the reference. A revoked or missing pin fails the step permanently (`secret_revoked`); a KEK or key service outage is a transient `secret_unavailable`, never `snapshot_mismatch`.
- **Webhook signing (v2, REQ-224).** With `RELAY_SECRETS` on, a webhook trigger can name `signing_secret`; `/hooks/{id}` then checks a Standard Webhooks signature over the raw body after `X-Relay-Secret`, against the two newest active versions of that secret, with a 5-minute timestamp tolerance, and `dedupe: true` replays a repeated verified `webhook-id` through the trigger key table ([D-312](../../DECISIONS.md)). A signed trigger is never accepted unsigned.
- **Connections (v2, REQ-460).** With `RELAY_CONNECTIONS` on (needs `RELAY_SECRETS`), admins keep typed credentials (`bearer`, `api_key`, `basic`, `hmac`) as immutable versions, each sealed under the workspace data key with `connection:{name}` in the additional data and bound to 1 to 20 allowed origins ([D-1270](../../DECISIONS.md)). A definition names one as `{"$connection": "NAME"}`, only as an `http_request` header value in a node with a literal origin. The trigger pins versions in `runs.connection_pins`; the worker reads the pinned version and the connection's current status, refuses a disabled one or an origin the version doesn't allow before opening anything, then renders the header for the type and leaves `resolved_input` and the trace with the reference ([D-1272](../../DECISIONS.md)). The SSRF guard still checks the connection the call opens, and no redirect is followed, so a credential reaches only a listed origin. Each version also carries the admin's `idempotency` declaration, which the builder's badge reads through `GET /catalog/connections`, a `workflows:read` route that shows names and declarations only ([D-1264](../../DECISIONS.md)).
- **OpenAPI integrations (v2, REQ-493).** With `RELAY_OPENAPI_IMPORT` on, an admin's `PUT /integrations/{name}` imports a spec with the pure `packages/openapi-import` on a worker thread (1 per api process, 15 s, 192 MB heap), then stores it in one transaction as the next append-only version: shared component schemas in `integration_defs`, one `integration_operations` row per operation with its full schemas and its linear run-time checks ([D-1292](../../DECISIONS.md)), and the pointer on `integrations` ([D-1293](../../DECISIONS.md)). No transaction is open while the import runs. An operation read loads only the defs it reaches. A `call_operation` step (REQ-494) has the worker read its pinned operation (method, path, servers, both checks) in the run's workspace with one SELECT on the columns migration 0080 grants, check the rendered values before the call and a 2xx body after, and send through the same guarded client as `http_request`, keyed unless the method only reads ([D-1514](../../DECISIONS.md)). An imported integration can carry an uploaded mark (REQ-511): `lib/svg-mark.ts` parses each SVG against an allowlist and the api stores only what it writes back out, one row per integration in `integration_marks`, served same-origin as `image/svg+xml` under `default-src 'none'; sandbox` ([D-1791](../../DECISIONS.md)).
- **MCP tools on the agent step (v2, REQ-470).** With `RELAY_MCP_CLIENT` on (needs `RELAY_CONNECTIONS`), a connection of type `mcp` names a Streamable HTTP server, the tools workflows may call and the admin's read-only subset ([D-1462](../../DECISIONS.md)). An agent tool names `mcp: {connection, tool}`. Publish refuses a connection that is missing, disabled, of another type or doesn't allow the tool; the trigger pins it, and the run needs the `mcp_tools` engine feature. The worker reads the pinned version's `read_only_tools` for the planner: any other call parks with no key for an approval at its own `step_seq`, whatever the definition or the server says. At dispatch the resolver checks type, allowlist and origins, then puts the url and token into the executor's copy only. The client, the SDK's v2 client package over our own undici fetch on the SSRF guard ([D-1463](../../DECISIONS.md)), opens one exchange per call, lists the tools, refuses one no longer listed, and calls with the step key in `_meta` ([D-1464](../../DECISIONS.md)). An `isError` result goes back to the model as a result.
- **Outbound requests and the SSRF guard (v2, REQ-268).** `http_request` can call any URL in a published definition, a server-side request forgery surface once authors aren't all trusted. Under `RELAY_PROFILE=production` the worker's `RELAY_SSRF_GUARD` (on by default there, refused under `graded`) sends every `http_request`, `notify` and `order_action` call through one undici dispatcher that checks each new connection ([D-315](../../DECISIONS.md)). It resolves the host itself and refuses the name when any answer is private, loopback, link-local (169.254.0.0/16, cloud metadata), CGNAT, multicast, documentation or otherwise reserved, in IPv4 or IPv6; IPv4-mapped and NAT64 addresses are judged by the IPv4 inside them, and 6to4 and Teredo are refused whole. The socket then connects to the addresses it checked, so a second DNS answer (rebinding) can't move it. An IP literal is checked as written. The allowlist is exact `host:port`: the `MOCK_WORLD_URL` host and port, the `NOTIFY_EMAIL_URL` host and port when it is set, `localhost:9210` when the D-175 forwarder runs (two seeds hard-code `http://localhost:9210` and `pack/` can't change; `127.0.0.1:9210` and `localhost.:9210` are still checked), and the operator's `RELAY_SSRF_ALLOWLIST`, each entry stored as the URL parser spells it. A refused call fails the step permanently with `destination_blocked` before a byte is sent, so it has no `http_call` record; the message names the URL's host, never the resolved address. Redirects are never followed (undici's `request` follows none), and `Idempotency-Key` goes out unchanged. The AI provider's base URL is operator config, so its client is not guarded. Under `graded` nothing changes. A related gap: the path-only resolver substitutes raw strings, so a templated value with `/`, `?` or `&` in it (an `order_id` from a webhook body, say) can reshape the URL of an `http_request` or `order_action`. D-059 closes it: such values are percent-encoded when they land after the authority, so they can't add a segment, query or fragment, and a value of `.` or `..` is refused, so they can't remove one either.
- **Body limits.** 1 MiB on the pack routes (Fastify's default), and smaller per-route limits under production (REQ-269, `apps/api/src/routes/body-limits.ts`); the table in section 13.1.9 lists them.
- **Response headers.** `nosniff` and `no-referrer` on every response, and a strict CSP on `/console/`, set in one `onSend` hook. The table and the checks are in 5.9.
- **Rate limits.** Built in REQ-260 (above, without a new dependency) for hooks per address and per workflow and for API keys, and in REQ-216 per sign-in account. Signed-in sessions and the demo token are not rate limited, and sign-in has no per-address limit; both are written exceptions in the ASVS report ([asvs-l2-report.md](../asvs-l2-report.md)).
- **Threat model.** The STRIDE model (assets, trust boundaries, threats per boundary, abuse cases and residual risk) is [threat-model.md](threat-model.md) (REQ-208, extended to the v2 gateway, integrations, code step, OpenAPI import, chaos demo and Git flow by REQ-492). The OWASP API Top 10 mapping and the dependency policy are in 13.1.7.


### 11.1 ASVS Level 2 reference

The ASVS 5.0 Level 1 and Level 2 self-assessment is [asvs-l2-report.md](../asvs-l2-report.md) (REQ-276). The tables below are the reference it points to: what the assessment asks a design to state, in one place.

**Authentication pathways.** Every way in, and how strong it is, under `RELAY_PROFILE=production`.

| Pathway | Who | Factors | Where it is refused or limited |
|---|---|---|---|
| Local sign-in (`POST /auth/login`) | A person created by `user-create` | Password (argon2id) and TOTP | `RELAY_LOCAL_LOGIN` off by default; lockout and per-account limit (REQ-216) |
| SSO (`/auth/oidc/*`) | A person the provider proves | The provider's, with a second factor shown in `amr` or vouched for by the operator (`RELAY_OIDC_MFA`, D-407) | `RELAY_OIDC_LOGIN` off by default; `max_age` with `auth_time` |
| Session cookie | A signed-in person | Inherits the sign-in | Idle and absolute lifetimes; ended on the next sign-in in that browser (D-406) |
| API key | A machine | One bearer secret with scopes | `RELAY_API_KEYS`; no key can manage keys; per-key rate limit |
| Demo token | The operator | One shared bearer secret with every power | Off by default under production since D-408; graded only otherwise |
| Webhook secret or signature | A sender | One per-workflow secret, or a Standard Webhooks HMAC | Per-address and per-workflow rate limits |
| Owner database login | The operator | The Postgres password | Never exposed by the api; used by the operator tools only |

**Field-level rules.** Beyond the route permissions (REQ-213):

- A workflow's `trigger.secret` is written by whoever may write the workflow (editors, keys with `workflows:write`) and is never read back: responses redact it (REQ-045) and logs never carry it.
- Secrets store values and webhook signing secrets are write-only through `/secrets`, which only admins and owners reach and no API key can (`secrets:manage`); the worker opens a value only at step time.
- An approval's `decided_by_user_id`, `decided_via`, `decided_role` and `decided_at`, and a run's `triggered_by_user_id`, come from the caller's credential on the server, never from the body (REQ-214).
- Request bodies are strict schemas, so an unknown field is a 400 rather than ignored or stored.

**Cryptographic inventory.**

| What | Algorithm and size | Key or secret, and where it lives | Protects |
|---|---|---|---|
| Passwords | argon2id, library defaults (19 MiB, t=2, p=1) | None; PHC string in `user_credentials` | Local sign-in |
| TOTP | RFC 6238, HMAC-SHA1, 6 digits, 30 s, one step of drift | 20-byte secret, sealed under the KEK with AES-256-GCM when `RELAY_SECRETS` is on (D-409), raw otherwise | Second factor |
| Session tokens | 32 random bytes; SHA-256 stored | Cookie only in the browser | Sessions |
| API keys | 30 base62 characters from the CSPRNG and a CRC-32 check; SHA-256 stored | The caller | Machine access |
| Demo token, webhook secrets | Compared as SHA-256 digests with `timingSafeEqual` | Env; the definition | Bearer and hook access |
| Webhook signatures | HMAC-SHA256 (Standard Webhooks) | Signing secret in the secrets store | Hook integrity |
| Secrets store | AES-256-GCM per value under a per-workspace data key, wrapped by the KEK (AES-256-GCM) | `RELAY_SECRETS_KEK` (or `_FILE`) in the api and worker env | Workflow secrets |
| Audit seals | SHA-256 hash chain (REQ-215) | None | Audit integrity |
| Backups | AES-256-CBC with PBKDF2-SHA256, 10,000 iterations, gzip; SHA-256 of the ciphertext | `RELAY_BACKUP_KEY_FILE` on the backup host, at least 32 characters | Bases and WAL off the database host |
| TLS | Whatever the reverse proxy negotiates (Caddy: TLS 1.2 and 1.3) | The proxy's certificate | Traffic to the api |
| OIDC ID tokens | The provider's signing algorithm, checked by openid-client against its JWKS | The provider | SSO |

No algorithm is chosen at run time from input, and nothing uses MD5, SHA-1 for signatures, or ECB.

**Key management.** The operator owns every key: the KEK, the backup passphrase, the demo token where it is on, the OIDC client secret, `AI_API_KEY` and the database passwords. Each comes from the environment or a `_FILE` mount, never from the repository or a log. Rotate the KEK yearly and at once on suspicion (RUNBOOK "Rotate the KEK"; `secrets-rewrap` moves data keys and TOTP secrets), the backup passphrase with the next base backup, and the others on staff change or suspicion by restarting with the new value. On compromise: rotate, revoke what the old key could mint (API keys, sessions with `DELETE FROM sessions`), and read the audit trail for its use. A retired KEK is removed from `RELAY_SECRETS_KEK_PREVIOUS` once `secrets-rewrap` exits 0; a lost KEK makes the secrets store and sealed TOTP secrets unreadable, so keep a copy where the backups are not.

**Patch timeframes.** A known vulnerability in a production dependency or base image is fixed or removed within 7 days when critical, 30 days when high, and in the next release otherwise, or written down as an accepted exception with the reason it isn't reachable. `pnpm audit:prod` fails CI on high and critical (D-408); routine bumps go monthly through the dependency review in section 15.

**Log inventory.**

| Source | What | Format and where | Kept |
|---|---|---|---|
| api, worker, migrate, Prism-lite | Requests, steps, claims, security events (`login_failed`, `webhook_rejected`, `rate_limited` and the rest), start-up warnings | JSON lines (pino) to stdout, then the container runtime's log driver | The host's log rotation; ship them off the host for anything longer (RUNBOOK) |
| `audit_events` | Every administrative and auth action (REQ-215) | Postgres, sealed in a hash chain | Monthly partitions, kept with the database |
| Postgres | Errors, slow statements per its settings | Container stdout | As above |
| Reverse proxy | Access log | The proxy's own | The operator's choice |
| OpenTelemetry | Traces with no payloads | The configured collector | The collector's |

Logs never carry a secret, token, cookie, password, TOTP code or payload above debug (REQ-021). Times are UTC from the host clock, so hosts must run NTP.

## 12. Observability

**Logs.** pino JSON to stdout, level from `LOG_LEVEL`. Fields wherever they apply: `request_id`, `run_id`, `step_seq`, `trace_id` (REQ-027), plus `workflow_id`, `node_id`, `node_type`, `attempt`, `lease_version` and `worker_id` on worker logs. The console's `x-request-id` becomes `request_id`.

**Metrics.** prom-client on `/metrics` in both processes, off the public port: an internal metrics listener that compose doesn't publish (section 11). Each process starts a small `node:http` listener just for metrics. Ports: `WORKER_METRICS_PORT` 9464 and `API_METRICS_PORT` 9465 (section 13). The base list is the one in [PLAYBOOK.md section 7](../PLAYBOOK.md#7-observability), decided and built ([D-121](../../DECISIONS.md)):

| Metric | Type | Labels | Answers |
|---|---|---|---|
| `relay_queue_depth` | gauge | `state` (`ready`, `leased`, `parked`) | How much work is waiting, and where; multi mode leaves out suspended orgs' work except leases a worker still holds (D-2269) |
| `relay_jobs_due_or_leased` | gauge | none | The KEDA query's count of due and leased jobs, capped at 100,000; multi mode leaves out suspended orgs' due jobs and expired leases, which the PostgreSQL trigger counts (D-2269) |
| `relay_step_schedule_to_start_seconds` | histogram | | Time from a job being due (`run_at`) to a worker claiming it; the first sign that workers are short |
| `relay_queue_wait_seconds` | histogram | | Multi mode only (REQ-745, D-2231): time from a ready job being due to a worker claiming it, reclaims left out, in buckets from 0.5 s to 30 minutes, so a noisy neighbour's minutes-long waits are visible. No org label |
| `relay_org_jobs_due` | gauge | `org_id` (the top `RELAY_ORG_DUE_TOP_N` orgs, default 10, plus `other`) | Multi mode only (REQ-745, D-2230): due ready jobs per org, read every 30 s from `jobs_ready_org_run_at_idx`; at most N + 1 series per worker. A suspended org is left out without reading its jobs (D-2269). Each org is counted no further than 10,000, so a value of 10,000 means at least that many, and one read visits at most about 100,000 index entries; past that budget the orgs later in id order are left out and a warning is logged. One worker reads at a time (a try lock held for the read only). KEDA doesn't read it |
| `relay_step_duration_seconds` | histogram | `node_type`, `status` | Step latency |
| `relay_step_attempt_failures_total` | counter | `node_type`, `class` (`transient`, `permanent`) | Failed attempts: transient ones are retried while attempts last, permanent ones aren't |
| `relay_step_retries_total` | counter | `node_type` | Retries scheduled: +1 each time a `retry_wait` checkpoint commits (9b) |
| `relay_ai_fallbacks_total` | counter | `provider` (from `x-prism-provider`) | `ai` calls that Prism-lite answered from a fallback provider: +1 when a response carries `x-prism-fallback: true` (addons.md section 3). Always 0 with `mock` and `direct` |
| `relay_lease_reclaims_total` | counter | | Claims that took an expired lease, plus leases handed back after a checkpoint failed on a database error (REQ-646) |
| `relay_runs_ended_total` | counter | `status` (terminal statuses) | Runs the worker finished. The worker is its one owner (D-275) |
| `relay_ai_tokens_total` | counter | `kind` (`prompt`, `completion`) | Token spend |
| `relay_ai_schema_failures_total` | counter | `attempt` (`1` first reply, `2` repair) | Model replies that failed `output_schema`, so a provider drifting off the schema shows before runs fail |
| `relay_idempotent_replays_total` | counter | `node_type` | Side-effect sends the receiver answered from its idempotency cache: the exactly-once recovery doing its job |
| `relay_lease_lost_total` | counter | | Runs a worker stopped because another claim owned the lease while it ran them, counted once per claim |
| `relay_webhook_deliveries_total` | counter | `outcome` (`succeeded`, `retrying`, `dead`, `released`) | Outbound webhook attempts (REQ-237). `released`: nothing was sent because the workspace key couldn't be opened |
| `relay_webhook_endpoints_disabled_total` | counter | | Endpoints the sender disabled after every attempt failed for 5 days (REQ-237) |
| `relay_failure_routes_total` | counter | `outcome` (`routed`, `duplicate`, `refused`) | Committed failure routing outcomes from the `failures` consumer (REQ-238) |
| `relay_runs_cancelled_by_api_total` | counter | `via` (`cancel`, `reject`, `limit`, `expiry`) | api only: runs the api itself ended `cancelled` (an unleased cancel, or a reject). Every other ending is the worker's |
| `relay_approvals_pending` | gauge | | api only: approvals waiting for a decision, read at scrape time; `NaN` when the database can't answer |

Also built: `relay_db_pool_connections{state}` (13.1.5) and `relay_runner_errors_total` (poison-run catches, 9g). The last five rows came with REQ-209 (D-275), so every metric an alert rule or the runbook names exists. No `run_id` labels. REQ-027 and REQ-061 cover the base list.

**API and resource metrics (REQ-082).** The list above covers the queue and steps. Two gaps:

| Kind | Metric | Labels | Answers |
|---|---|---|---|
| RED (api) | `http_server_request_duration_seconds` histogram | `route` (the route template, never the raw path), `method`, `status_code` | Request rate, error rate and latency per route. Names follow the OpenTelemetry HTTP semantic conventions, so traces and metrics agree |
| USE (process) | prom-client `collectDefaultMetrics()` | prom-client's | Event-loop lag, heap, GC, open handles |
| USE (pool) | `relay_db_pool_connections` gauge | `state` (`total`, `idle`, `waiting`) | Whether the pool is the bottleneck. The queue's own saturation is `relay_queue_depth` |

**Log levels.** One line per lifecycle event at `info`, so a run's story is about two lines per step.

| Level | Means | Examples |
|---|---|---|
| `error` | A run or request failed for a reason a person should read | Unhandled error in a route; poison-run catch; a run ended `failed` by the reclaim cap |
| `warn` | Degraded but handled | Lease lost; replay absorbed; retry scheduled; pool waiting |
| `info` | Lifecycle event | Run queued; step committed; run ended; approval decided; worker started or drained |
| `debug` | Detail for a developer | Payloads, resolved inputs, prompts and raw model text; SQL timings |

**Alert rules (built, REQ-273, [D-332](../../DECISIONS.md)).** The compose `observability` profile runs Prometheus with the rules in `ops/observability/prometheus/rules/`: SLI recording rules for the three SLOs of section 2 over 5 minutes to 30 days, a page and a ticket per SLO on the multi-window burn rates (14.4x over 1 hour and 5 minutes, 6x over 6 hours and 30 minutes, 1x over 3 days and 6 hours), and these cause alerts. `pnpm obs:check` runs promtool's checks and rule unit tests and amtool's config and routing checks. Alertmanager (127.0.0.1:9093, one instance, its gossip port off) groups the alerts by alert and SLO, routes pages and tickets to their own receivers, and inhibits a ticket while its SLO pages and the availability and request-error burns while `RelayApiDown` fires. Both receivers start with no integration, so nothing is sent until an operator adds one, with its secret read from a mounted file (RUNBOOK "Alert routing").

| Alert | Condition |
|---|---|
| `RelayApiDown`, `RelayNoWorkers` (page) | The api's, or every worker's, metrics scrape failing for 2 minutes |
| `RelayQueueBackingUp` | `relay_queue_depth{state="ready"}` rising for 5 minutes and above 10 |
| `RelayWorkersSaturated` | The worker Deployment is at the KEDA HPA ceiling and the 15-minute due-work trend stays positive for 15 minutes |
| `RelayWorkersShort` | p95 of `relay_step_schedule_to_start_seconds` over 5 s for 5 minutes |
| `RelayReclaimStorm` (page) | `relay_lease_reclaims_total` up by more than 3 in 10 minutes |
| `RelayRunsFailing` | `failed` over 20% of all endings in 15 minutes: `relay_runs_ended_total` (worker) plus `relay_runs_cancelled_by_api_total` (api) |
| `RelayModelOutputBreaking` | `relay_ai_schema_failures_total` rate more than double the hour before, and at least 3 in 15 minutes |
| `RelayDatabasePoolWaiting` | `relay_db_pool_connections{state="waiting"}` above 0 for 5 minutes |
| `RelayNoisyNeighbour` | Multi mode (REQ-785, [D-2232](../../DECISIONS.md)): one org other than `other` holds over 50% of `relay_org_jobs_due` (max by `org_id` across workers over the last 2 minutes) or is at its 10,000 per-org count cap, another org has due work, and the `relay_queue_wait_seconds` p95 is over 30 s, for 10 minutes; labelled with the org. Helm ships it as an opt-in PrometheusRule with the three thresholds as values |

**Dashboards and logs (built, REQ-273, [D-332](../../DECISIONS.md), [D-333](../../DECISIONS.md)).** Grafana on `127.0.0.1:3000` provisions the "Relay overview" dashboard (SLOs and burn rates, api requests and latency by route, queue, schedule-to-start, run endings, reclaims, attempt and schema failures, pool, pending approvals, a multi-mode fair-share row with queue-wait p50/p95/p99, total due work and the top orgs by due work (REQ-785), and error and warning logs) from `ops/observability/grafana/`. Grafana Alloy ships every service's stdout in the compose project to Loki, labelled by compose service and, for Relay's lines, `service` and `level`; `run_id` and `trace_id` stay in the JSON line. Loki keeps 7 days, Prometheus 35. Without the profile, `curl` of each `/metrics` and the SQL snippets in [docs/RUNBOOK.md](../RUNBOOK.md) still work.

**Tracing.** OpenTelemetry, off unless `OTEL_ENABLED=true`, exporting OTLP to Jaeger (addons profile). Spans: the api request, `run.trigger`, `worker.claim`, one `step.attempt` span per attempt (attributes `node_type`, `step_seq`, `attempt`, `relay.error_class`, `replayed`; a thrown error's class as `error.type`), so a retried step shows each try and the wait between them, `ai.complete` with the OpenTelemetry GenAI attributes and, only with `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` on outside graded, the message text (REQ-377, [D-1820](../../DECISIONS.md)), plus undici auto-instrumentation with the url reduced to its origin, and a client span per database statement inside any of these (`<operation> <table>`, with `db.system.name`, `db.operation.name`, `db.collection.name` and, on failure, the SQLSTATE; never SQL text or parameters). The pg auto-instrumentation needs a loader hook under ESM (D-122), so the database spans come from a Kysely dialect wrapper in `packages/db` that the apps hand an observer, only with tracing on and only under an active span (REQ-274, [D-331](../../DECISIONS.md)). Export takes `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_TIMEOUT`, `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG` and `OTEL_RESOURCE_ATTRIBUTES`, each validated at start ([D-330](../../DECISIONS.md)). The api request span is a root span; an incoming `traceparent` becomes a span link. The trigger stores `traceparent` on the run. Each worker claim starts its own trace whose `worker.claim` root span carries a span link to the trigger span, not a parent, because a run can wait hours and be claimed many times (13.1.1). Every log line of the run carries the trigger's `trace_id`, so logs correlate across claims. Prism-lite traces itself with the same two variables (REQ-425, [D-1784](../../DECISIONS.md)): a server span per chat call, parented on the caller's `traceparent`, and a `chat {model}` client span per upstream attempt with `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.request.max_tokens` and the usage token counts, never prompt or answer text. It samples every call it serves and installs no auto-instrumentation, so no `traceparent` leaves for a model provider. When tracing is off, `trace_id` is still generated at trigger time and logged, so logs correlate either way. Nothing graded depends on tracing.

**Sampling.** Parent-based, always on when `OTEL_ENABLED=true` by default (`OTEL_TRACES_SAMPLER=parentbased_always_on`). Ratio sampling is available through `OTEL_TRACES_SAMPLER=parentbased_traceidratio` and `OTEL_TRACES_SAMPLER_ARG`, validated at start (REQ-274, [D-330](../../DECISIONS.md)). Tail sampling is deferred: it needs an OTel collector in front of the backend. Trigger: real traffic volume. Logs are never sampled.

**Operations.** What to check and do for each symptom (queue growing, stuck runs, lease churn, mock world down, connections exhausted, approvals piling up, Prism budget exhausted) is in [docs/RUNBOOK.md](../RUNBOOK.md).

## 13. Configuration and deployment

Config is parsed once at startup with Zod, from `process.env` (Node's `--env-file` locally, no dotenv). A bad or missing value stops the process with a message naming the variable. The typed config is passed down; the engine never reads env.

**Env schema (normative).** This table is the one list of variables. Each app's `config.ts` builds its Zod schema from the rows it reads, and nothing reads a variable that isn't here. Integers use `z.coerce.number().int()`, booleans accept only `true` or `false`, and URLs use `z.string().url()`. "Required" means the process won't start without it. Every default is the one `config.ts` ships.

| Variable | Zod type and constraint | Default | Required | Read by | Compose value |
|---|---|---|---|---|---|
| `NODE_ENV` | enum `development`, `test`, `production` | `development` | no | api, worker, migrate | `production` (the image sets it, 13.1.6) |
| `RELAY_PROFILE` | string, checked by the flag registry as `graded` or `production`. Required when `NODE_ENV=production`; unset elsewhere means `graded`. Under `graded` a v2 (`forced_off`) flag set on is a startup error. Flags and their per-profile defaults live in one registry, `packages/contract/src/flags.ts`, and the api shows its resolved view on `GET /ops/flags`; the worker logs its own at start (REQ-201, D-271). The migrate step reads it too, only to decide whether to seed, and refuses `NODE_ENV=production` without it (REQ-276) | `graded` outside production; none in production | with `NODE_ENV=production` | api, worker, migrate | `${RELAY_PROFILE:-graded}` |
| `RELAY_SEED_DEMO` | `true`, `false` or `showcase`; empty is unset. Under `production`, `true` makes migrate publish the pack's demo workflows, whose webhook secrets are public; graded always seeds (REQ-276, D-406). `showcase` does what `true` does and, under any profile, also publishes the showcase templates `wf_refund_once` and `wf_triage_guarded` with fresh webhook secrets; only the demo overlay sets it, since their AI steps need its scripted model (REQ-509, D-1712) | unset (no seeds under production) | no | migrate | `${RELAY_SEED_DEMO:-}` |
| `LOG_LEVEL` | enum `fatal`, `error`, `warn`, `info`, `debug`, `trace` | `info` | no | api, worker | `info` |
| `DATABASE_URL` | url, scheme `postgres:` or `postgresql:`. Never defaulted (CODING_STANDARDS section 2) | none | yes | api, worker, migrate | `postgres://relay:relay@postgres:5432/relay` |
| `DATABASE_POOL_MAX` | int, 1 to 50. The worker refuses a value below `WORKER_CONCURRENCY + 1` (13.1.5) | 10 | no | api, worker | api 10, worker 2 |
| `DATABASE_STATEMENT_TIMEOUT_MS` | int, positive | 5000 | no | api, worker | default |
| `DATABASE_IDLE_TX_TIMEOUT_MS` | int, positive | 15000 | no | api, worker | default |
| `DATABASE_LOCK_TIMEOUT_MS` | int, positive. Set on the api pool only | 2000 | no | api | default |
| `DATABASE_HOLD_CAP_MS` | int, 0 to 600000. 0 is off; otherwise a request transaction holding its connection longer is cancelled, rolled back and answered 503 `database_busy` (REQ-746, [D-2101](../../DECISIONS.md)) | 0 | no | api | default |
| `RELAY_API_HOST` | string | 127.0.0.1 ([D-091](../../DECISIONS.md)) | no | api | 0.0.0.0 |
| `RELAY_TRUSTED_PROXIES` | comma-separated IPs or CIDR ranges of the TLS proxy, whose `X-Forwarded-For` and `X-Forwarded-Proto` are believed (REQ-269, [D-301](../../DECISIONS.md)); refused under `graded` | none: trust no proxy | no | api | unset |
| `RELAY_API_PORT` | int, 1 to 65535 | 8080 | no | api | 8080 |
| `API_METRICS_PORT` | int, 1 to 65535, not equal to `RELAY_API_PORT` | 9465 ([D-121](../../DECISIONS.md)) | no | api | 9465, not published |
| `METRICS_HOST` | string | 127.0.0.1 ([D-121](../../DECISIONS.md)) | no | api, worker | 0.0.0.0, metrics ports not published |
| `API_DRAIN_MS` | int, positive, under Docker's 10 s stop grace period | 8000 | no | api | default |
| `RELAY_DEMO_TOKEN` | string, min 1. Outside `development`: at least 43 characters and not `change-me` (REQ-079). Secret, redacted as `relayDemoToken` | none | while the demo token is accepted (graded always; production only with `RELAY_DEMO_TOKEN_DISABLED=false`, REQ-276) | api | `${RELAY_DEMO_TOKEN}` from `.env`. It must be strong, because the image runs `production` |
| `NL_COMPILER_ENABLED` | boolean | `false` | no | api | `false` |
| `NL_COMPILER_AI` | `direct` or `recorded`; `recorded` replays the compiler's answers from `NL_COMPILER_RECORDINGS_FILE` and needs no `AI_API_KEY`; `recorded` is refused under `graded` (REQ-551) | `direct` | no | api | unset |
| `NL_COMPILER_RECORDINGS_FILE` | path to a recordings file, the worker's format; required with, and only with, `NL_COMPILER_AI=recorded`. Blank is unset (REQ-551) | unset | with `recorded` | api | unset |
| `NL_COMPILER_RECORD_TO` | path the api appends each compiler answer to, set to `0600` at start; only with `NL_COMPILER_AI=direct`; refused under `graded`. Use a file of its own, not the worker's `AI_RECORD_TO` (REQ-551) | unset | no | api | unset |
| `NL_COMPILER_QUESTIONS` | boolean; the compiler asks for up to three clarifying questions under the `nl-compiler-v1-questions` prompt, returned as `questions`; refused under `graded` (REQ-328) | `false` | no | api | `false` |
| `MOCK_WORLD_URL` | url, no trailing slash | `http://localhost:9210` | no | worker | `http://mock-world:9210` |
| `NOTIFY_EMAIL_URL` | url, no trailing slash; blank is unset. `notify` email goes here instead of `MOCK_WORLD_URL`, and the host joins the SSRF allowlist (REQ-585, [D-1605](../../DECISIONS.md)) | unset | no | worker | unset; the demo overlay sets it |
| `ORDER_ACTION_TOKEN` | string, at least 32 characters, no whitespace; or `ORDER_ACTION_TOKEN_FILE`. Secret, never logged | unset (no header) | no | worker | unset. Sent as `Authorization: Bearer` on `order_action` calls to `MOCK_WORLD_URL` only, for TrustDesk's refund review tool (REQ-545, [D-1020](../../DECISIONS.md)) |
| `HTTP_TIMEOUT_MS` | int, positive | 5000 | no | worker | default |
| `HTTP_MAX_RETRIES` | int, 0 to 10. Engine config gets `maxAttempts = HTTP_MAX_RETRIES + 1` | 5 ([D-012](../../DECISIONS.md)) | no | worker | default |
| `RETRY_BASE_MS` | int, positive | 2000 (D-012) | no | worker | default |
| `RETRY_CAP_MS` | int, at least `RETRY_BASE_MS` | 30000 (D-012) | no | worker | default |
| `UPSTREAM_MAX_RESPONSE_BYTES` | int, positive | 1048576 | no | worker; api with the compiler | default |
| `AI_PROVIDER` | enum `mock`, `direct`, `prism`, `recorded` (worker only; refused under `graded` and with `RELAY_COST_LEDGER`, REQ-551) | `mock` | no | worker; api with the compiler | `mock` |
| `AI_BASE_URL` | url | `http://localhost:9001/v1` | no | worker; api with the compiler | `http://mock-llm:9001/v1`; `http://prism-lite:8090/v1` with `prism` |
| `AI_MODEL` | string, min 1. With `direct`, must not end in `-latest` (REQ-079), and must not be `openrouter/auto`, a `~` alias or a `:free`, `:nitro` or `:floor` variant (REQ-288) | none | yes, where `AI_*` is read | worker; api with the compiler | `alpha-small` ([D-017](../../DECISIONS.md)) |
| `AI_MODEL_ALLOWLIST`, `AI_NODE_MODELS` | comma-separated models; JSON object `{"workflow_id/node_id": "model"}`. Only with `RELAY_AI_NODE_MODELS` (refused under graded); every mapped model must be `AI_MODEL` or on the list, and under `direct` each listed model meets `AI_MODEL`'s rules (REQ-289, D-1505) | unset | no | worker | unset |
| `AI_API_KEY` | string, min 1. Secret, redacted as `aiApiKey` | none | yes, where `AI_*` is read | worker; api with the compiler | `mock-key` (D-017) |
| `AI_TIMEOUT_MS` | int, positive | 15000 | no | worker; api with the compiler | default |
| `AI_MAX_TOKENS` | int, positive | 1024 | no | worker; api with the compiler | default |
| `AI_PROVIDER_ROUTING` | JSON object with only OpenRouter's `only`, `order`, `ignore`, `allow_fallbacks`, `require_parameters`, `data_collection` (`allow`, `deny`), `zdr`; only with `direct` and an `openrouter.ai` base URL; blank is unset (REQ-288) | unset | no | worker | unset |
| `AI_REASONING_EFFORT` | enum `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; only with `direct`; blank is unset (REQ-288, D-590) | unset | no | worker | unset |
| `AI_SEED` | int, 0 to 2147483647; only with `direct`; blank is unset (REQ-288) | unset | no | worker | unset |
| `AI_RECORDINGS_FILE` | path to a recordings file (one recorded answer per JSON line); required with, and only with, `recorded` (REQ-551) | unset | with `recorded` | worker | unset |
| `AI_RECORD_TO` | path the worker appends each answer to, as a recordings line, set to `0600` at start; only with `direct`; refused under `graded` (REQ-551) | unset | no | worker | unset |
| `WORKER_ID` | string, min 1. Becomes `lease_owner` and `application_name`; must differ per process, since the lease fence tells workers apart by it (D-414) | `hostname:pid:random` (section 7) | no | worker | unset, so the default applies |
| `WORKER_METRICS_PORT` | int, 0 to 65535 (0 picks a free port, for tests) | 9464 ([D-121](../../DECISIONS.md)) | no | worker | 9464, not published |
| `WORKER_LEASE_MS` | int, positive | 20000 graded ([D-025](../../DECISIONS.md), section 10), 10000 production ([D-1691](../../DECISIONS.md)) | no | worker | default |
| `WORKER_HEARTBEAT_MS` | int, below `WORKER_LEASE_MS / 2` | a quarter of `WORKER_LEASE_MS` (5000 graded, 2500 production) | no | worker | default |
| `WORKER_POLL_MS` | int, positive | 500 | no | worker | default |
| `WORKER_CONCURRENCY` | int, at least 1 | 1 | no | worker | 1 |
| `RELAY_WAKE_JITTER_MS` | int, 0 to 50. Upper bound of the random delay after a NOTIFY wake when `RELAY_NOTIFY_WAKE` is on (REQ-645) | 0 | no | worker | default |
| `RELAY_CLAIM_BATCH` | int, 1 to `WORKER_CONCURRENCY`. A batch claims up to this many jobs or the free slot count, whichever is lower (REQ-645) | 1 | no | worker | default |
| `RELAY_ORG_DUE_TOP_N` | int, 0 to 50. How many orgs `relay_org_jobs_due` names, the rest under `other`; 0 turns the gauge off. Refused unless `RELAY_TENANCY=multi` (REQ-745, [D-2230](../../DECISIONS.md)) | 10 under multi | no | worker | unset |
| `WORKER_DRAIN_MS` | int, positive, below the compose `stop_grace_period` | 30000, so an `ai` attempt with its repair can finish | no | worker | default, with a `stop_grace_period` above it |
| `AUDIT_SEAL_MS` | int, 1000 to 3600000 | 10000 | no | worker | default; how often a worker tries to seal finished audit rows (REQ-215) |
| `MAX_RECLAIMS` | int, at least 1 | 10 (D-082) | no | worker | default |
| `ENGINE_MAX_STEPS_CEILING` | int, above 50 (the largest seed cap) | 1000 (D-082) | no | worker, API recovery and sandbox | default |
| `OTEL_ENABLED` | boolean | `false` | no | api, worker | `false`; `true` with `--profile addons` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | url; refused with `RELAY_OTLP_PRESET` | `http://localhost:4318`, or the preset's | no | api, worker | `http://jaeger:4318` |
| `RELAY_OTLP_PRESET` | `datadog`, `grafana` or `honeycomb`, with `RELAY_OTLP_PRESET_KEY` (secret), `RELAY_OTLP_PRESET_REGION`, and for Grafana `RELAY_OTLP_PRESET_ENDPOINT` and `RELAY_OTLP_PRESET_INSTANCE` ([D-1770](../../DECISIONS.md)) | unset | no | api, worker | unset |
| `SENTRY_DSN` | Sentry DSN, a secret; with `SENTRY_ENVIRONMENT` (default the profile) ([D-1772](../../DECISIONS.md)) | unset (off) | no | api, worker | unset |
| `OTEL_TRACES_SAMPLER` | not in the Zod schema; the OpenTelemetry SDK reads it | `parentbased_always_on` ([D-122](../../DECISIONS.md)) | no | api, worker (SDK) | default |
| `RELAY_EXT_CATALOG` | boolean, a v2 (`forced_off`) flag: on under `graded` is a startup error | `false` | no | api, worker | unset |
| `RELAY_API_KEYS` | boolean, a v2 (`forced_off`) flag: platform routes also take workspace API keys (REQ-212) | `false` under `graded`, `true` under `production` | no | api | unset |
| `RELAY_DEMO_TOKEN_DISABLED` | boolean, a v2 (`forced_off`) flag: platform routes refuse `RELAY_DEMO_TOKEN`. Needs `RELAY_API_KEYS`, `RELAY_LOCAL_LOGIN` or `RELAY_OIDC_LOGIN` on; while it is on `RELAY_DEMO_TOKEN` may be unset (REQ-276, D-408) | `true` under production, `false` under graded | no | api | unset |
| `RELAY_LOCAL_LOGIN` | boolean, a v2 (`forced_off`) flag: email, password and TOTP login, and session cookies on platform routes (REQ-211) | `false` | no | api | unset |
| `RELAY_NO_SELF_APPROVAL` | boolean, a v2 (`forced_off`) flag: the person who started a run can't decide its approvals (REQ-214) | `false` | no | api | unset |
| `RELAY_OIDC_LOGIN` | boolean, a v2 (`forced_off`) flag: sign-in through an OpenID Connect provider, and session cookies on platform routes (REQ-211). Needs the four `RELAY_OIDC_*` settings below | `false` | no | api | unset |
| `RELAY_OIDC_ISSUER` | https URL (http only on `localhost`, `127.0.0.1` or `[::1]`), no query or fragment: the provider's issuer, which discovery reads `/.well-known/openid-configuration` under | none | with `RELAY_OIDC_LOGIN` | api | unset |
| `RELAY_OIDC_CLIENT_ID` | string, 1 to 255 characters | none | with `RELAY_OIDC_LOGIN` | api | unset |
| `RELAY_OIDC_CLIENT_SECRET` | string, a secret: never logged or echoed in a config error | none | with `RELAY_OIDC_LOGIN` | api | unset |
| `RELAY_OIDC_REDIRECT_URL` | the api's own https URL (http only on `localhost`, `127.0.0.1` or `[::1]`) with path `/auth/oidc/callback` and no query, as registered at the provider | none | with `RELAY_OIDC_LOGIN` | api | unset |
| `RELAY_OIDC_TIMEOUT_MS` | int, 1000 to 60000, rounded up to whole seconds: each request to the provider | 10000 | no | api | default |
| `RELAY_OIDC_MFA` | enum `amr` or `idp`. `amr`: an SSO sign-in is refused (`mfa_required`) unless the ID token's `amr` shows `mfa` or methods from two factors (RFC 8176); `idp`: the operator states the provider enforces MFA for every Relay user (REQ-276, D-407) | `amr` | no | api | default |
| `RELAY_OIDC_MAX_AGE_SECONDS` | int, 60 to 2,592,000: sent as `max_age`; the ID token must carry an `auth_time` no older | `RELAY_SESSION_ABSOLUTE_HOURS` × 3600 | no | api | default |
| `RELAY_OIDC_PRESET` | enum `google`, `entra` or `okta`: supplies the issuer, so `RELAY_OIDC_ISSUER` may be left out; a different issuer is refused, except an Okta `/oauth2/` server on the same org (REQ-472, D-1492) | none | no | api | unset |
| `RELAY_OIDC_TENANT` | with `entra`: the directory (tenant) id GUID; `common`, `organizations`, `consumers` and the consumers tenant's GUID are refused | none | with `entra` | api | unset |
| `RELAY_OIDC_DOMAIN` | with `okta`: the org host, such as `acme.okta.com` | none | with `okta` | api | unset |
| `RELAY_OIDC_HOSTED_DOMAIN` | with `google` only: the Workspace domain the ID token's `hd` must name, or the sign-in is `no_account` | none | no | api | unset |
| `RELAY_OIDC_GROUP_ROLES` | JSON object of 1 to 100 group names or ids to `admin`, `editor`, `approver` or `viewer`; at each sign-in a member's role becomes the highest mapped one, audited as `role_set`; owners and non-members are never changed; refused with `google` | none | no | api | unset |
| `RELAY_OIDC_GROUPS_CLAIM` | the ID token claim holding the groups, such as `groups` or `roles` | `groups` | no | api | default |
| `RELAY_SSRF_GUARD` | boolean, a v2 (`forced_off`) flag: the worker's SSRF guard on outbound http calls (REQ-268, section 11) | `false` under `graded`, `true` under `production` | no | worker | unset |
| `RELAY_SSRF_ALLOWLIST` | comma-separated `host:port` pairs (a DNS name, an IPv4 address or a bracketed IPv6 address; port 1 to 65535) the guard lets through as well as the mock world and the forwarder | empty | no | worker | unset |
| `RELAY_EMAIL_TRANSPORT` | `none`, `resend` or `smtp`: how `send_email` steps go out (REQ-626, REQ-627, D-1202, D-1203); `none` fails them with `email_unavailable` | `none` | no | worker | unset |
| `RELAY_EMAIL_FROM` | one address on one line, such as `Support <support@example.com>`: the only sender a step can use | none | with a transport | worker | unset |
| `RELAY_RESEND_URL` | https URL (http only on `localhost`, `127.0.0.1` or `[::1]`): Resend's api, for a proxy or a test double | `https://api.resend.com` | no | worker | default |
| `RELAY_EMAIL_ALLOWED_DOMAINS` | comma-separated domains a recipient must be in, exact match; empty allows any | empty | no | worker | unset |
| `RELAY_EMAIL_CHANNEL_CREDENTIAL` | secret, 1 to 4096 characters: what email notification channels send with (the Resend api key, or the SMTP password); never logged (REQ-463, D-1340) | none | no | worker | unset |
| `RELAY_SMTP_URL` | `smtp://[user@]host[:port]` or `smtps://…`, no password (the password is the node's `credential` secret) | none | with `smtp` | worker | unset |
| `RELAY_SMTP_REQUIRE_TLS` | boolean: with `smtp://`, refuse to send unless STARTTLS succeeds; `false` with a user in `RELAY_SMTP_URL` stops the worker | `true` | no | worker | unset |
| `RELAY_SMTP_TIMEOUT_MS` | int, 1000 to 120000: each SMTP wait (connect, greeting, idle socket); a whole send gets three times this | 10000 | no | worker | unset |
| `RELAY_LIVE_EDIT` | boolean, a v2 (`forced_off`) flag: editing a published workflow changes only its draft, and the published version keeps serving until the next publish (REQ-220, section 7) | `false` in both profiles | no | api | unset |
| `RELAY_WORKFLOW_USAGE` | boolean, a v2 (`forced_off`) flag: a definition may carry a `usage` block (`when_to_use`, `input_schema`, `examples`, `returns`) checked at publish (REQ-620) | `false` under `graded`, `true` under `production` | no | api | unset |
| `RELAY_SECRETS` | boolean, a v2 (`forced_off`) flag: the secrets store (REQ-223, section 11). Needs a KEK | `false` | no | api, worker | unset |
| `RELAY_SECRETS_KEK` | 32 random bytes as base64 (44 characters) or hex (64), a secret: never logged or echoed in a config error. Not with `RELAY_SECRETS_KEK_FILE` | none | with `RELAY_SECRETS`, unless the file is set | api, worker | unset |
| `RELAY_SECRETS_KEK_FILE` | path to a file holding the KEK in the same form, read once at startup | none | with `RELAY_SECRETS`, unless the KEK is set | api, worker | unset |
| `RELAY_DEMO_TOKEN_FILE`, `RELAY_OIDC_CLIENT_SECRET_FILE`, `AI_API_KEY_FILE` | path to a file holding that secret, read once at startup, one trailing newline dropped; not with the variable itself (REQ-276, D-409) | none | no | api; `AI_API_KEY_FILE` also the worker | unset |
| `RELAY_SECRETS_KEK_PREVIOUS` | comma-separated earlier KEKs in the same form, kept only during a rotation | empty | no | api, worker | unset |
| `RELAY_VERSION` | 1 to 64 letters, digits, dots, dashes, plus signs or underscores, starting with a letter or digit: the version System health shows, such as the image tag or commit (REQ-433) | unset | no | api | unset |
| `RELAY_AI_GATEWAY` | boolean, a v2 (`forced_off`) flag: the worker's `ai` steps go through the AI gateway (REQ-410, needs `AI_PROVIDER=prism`) and the api serves `GET /ai/requests` (REQ-419) | `false` | no | api, worker | unset |
| `AI_GATEWAY_ADMIN_URL` | URL of the gateway's admin API, for `GET /ai/requests` (REQ-419) | none | with `RELAY_AI_GATEWAY` | api | unset |
| `AI_GATEWAY_ADMIN_TOKEN` | string, 32+ characters, the gateway's `PRISM_ADMIN_TOKEN`. A secret: never logged or echoed; `AI_GATEWAY_ADMIN_TOKEN_FILE` reads it from a mount | none | with `RELAY_AI_GATEWAY` | api | unset |
| `AI_GATEWAY_TIMEOUT_MS` | int, 100 to 60000: each admin call to the gateway | 5000 | no | api | default |
| `AI_GATEWAY_TRUSTED_LOCAL_ADMIN_ORIGIN` | an exact HTTP origin (scheme, host and port, no path), such as `http://prism-lite:8090` on a private Docker bridge, that the api may call the gateway's admin API on in plain HTTP. With `RELAY_AI_GATEWAY` on, the api refuses to start when `AI_GATEWAY_ADMIN_URL` is HTTP and neither loopback nor this origin, whether or not provider connections are on (REQ-411) | none | no | api | unset |
| `RELAY_PROVIDER_CONNECTIONS` | boolean, a v2 (`forced_off`) flag: workspace provider connections under `/ai/connections`, their keys, models and routes (REQ-411); set with `RELAY_AI_GATEWAY` and the admin URL and token | `false` | no | api | unset |
| `RELAY_SCHEDULES` | boolean, a v2 (`forced_off`) flag: published schedule triggers fire from every api replica (REQ-233, 9i) | `false` under `graded`, `true` under `production` | no | api | unset |
| `RELAY_FAILURE_ROUTING` | boolean, a v2 (`forced_off`) flag that enables `on_failure`, the `failures` consumer and `GET /stats/failures` (REQ-238) | `false` | no | api | unset |
| `RELAY_AI_INPUT_GUARD` | boolean, a v2 (`forced_off`) flag: publish accepts `guards.ai_input` (`record`, `block` or `require_approval`), and the api refuses to start while a live worker lacks `ai_input_guard` or `ai_input_guard_approval` (REQ-499, 9e) | `false` | no | api | unset |
| `RELAY_ADMIN_INTEGRATIONS` | boolean, a v2 (`forced_off`) flag the api only reports: Admin's API keys, Secrets, Outbound webhooks and Schedules sections name the disabled backing flag instead of calling its routes (REQ-437). Left out of the graded `/ops/flags` list | `false` | no | api | unset |
| `RELAY_TRIGGER_IDEMPOTENCY` | boolean, a v2 (`forced_off`) flag: the manual trigger honours `Idempotency-Key` (REQ-229, 13.1.3) | `false` under `graded`, `true` under `production` | no | api | unset |
| `RELAY_SESSION_IDLE_MINUTES` | int, 5 to 1440, not above the absolute lifetime | 30 | no | api | default |
| `RELAY_SESSION_ABSOLUTE_HOURS` | int, 1 to 720 | 12 | no | api | default |
| `RELAY_REQUIRE_TOTP_FOR_ADMINS` | 0 or 1, overrides workspace admin and owner enrolment policy in production | 0 | no | api | optional override |
| `RELAY_LOGIN_WINDOW_MINUTES` | int, 1 to 1440: the fixed window local login attempts and failures count in (REQ-216) | 15 | no | api | default |
| `RELAY_LOGIN_MAX_ATTEMPTS` | int, 1 to 1000: attempts per account per window, whatever their outcome | 10 | no | api | default |
| `RELAY_LOGIN_MAX_FAILURES` | int, 1 to 100, not above `RELAY_LOGIN_MAX_ATTEMPTS`: failures per account per window that lock it | 5 | no | api | default |
| `RELAY_LOGIN_LOCK_MINUTES` | int, 1 to 1440 | 15 | no | api | default |

Not in the schema:

- Prism-lite's own variables, in the table below. Relay reaches it only through the `AI_*` rows above ([D-235](../../DECISIONS.md)).
- The console build reads no variable. There's no `VITE_` variable, so nothing secret can reach the bundle (5.5).
- `query_timeout` (6 s) and `connectionTimeoutMillis` (2 s) are constants in `datasource/pool.ts` (13.1.2).
- Shell variables in the docs (`TRIAGE_SECRET` in DEMO.md) aren't config. `pnpm verify:smoke` reads `RELAY_DEMO_TOKEN` from the shell, so export `.env` first.

**Prism-lite env (add-on, `apps/prism-lite/src/config.ts`).** It reads these plus `NODE_ENV` and `LOG_LEVEL`, and of Relay's variables only `RELAY_PROFILE`, to refuse `graded` (ADR-0006). Compose values apply under `--profile addons`.

| Variable | Zod type and constraint | Default | Required | Compose value |
|---|---|---|---|---|
| `PRISM_DATABASE_URL` | url, scheme `postgres:` or `postgresql:` | none | yes | `postgres://prism_gateway:<password>@postgres:5432/relay` |
| `PRISM_MIGRATION_DATABASE_URL` | PostgreSQL URL for the migration owner (Compose input) | local Relay owner URL | no | `postgres://relay:relay@postgres:5432/relay` |
| `PRISM_HOST` | string | 127.0.0.1 | no | 0.0.0.0 (the image sets it) |
| `PRISM_PORT` | int, 1 to 65535 | 8090 | no | 8090 |
| `PRISM_ALPHA_URL` | url, ending in `/v1` | `http://localhost:9001/v1` | no | `http://mock-llm:9001/v1` |
| `PRISM_BETA_URL` | url, ending in `/v1` | `http://localhost:9002/v1` | no | `http://mock-llm-beta:9002/v1` |
| `PRISM_UPSTREAM_API_KEY` | string, min 1. Sent to both providers; never logged | `mock-key` | no | `mock-key` |
| `PRISM_ATTEMPT_TIMEOUT_MS` | int, positive. Per target, also bounded by `x-prism-timeout-ms` | 30000 | no | default |
| `PRISM_MIN_ATTEMPT_MS` | int, positive. An attempt with less time left isn't started (REQ-128) | 100 | no | default |
| `PRISM_DEFAULT_MAX_TOKENS` | int, positive. Used for the hold when a call sends no `max_tokens` | 1024 | no | default |
| `PRISM_HOLD_GRACE_MS` | int, positive, more than twice `PRISM_STREAM_IDLE_MS`. How long a hold outlives the call's deadline | 45000 | no | default |
| `PRISM_SWEEP_MS` | int, positive | 30000 | no | default |
| `PRISM_RETRY_BASE_MS` | int, 1 to 60000. Base of the full-jitter backoff between a showcase key's retries (REQ-522) | 200 | no | default |
| `PRISM_RETRY_CAP_MS` | int, 1 to 60000, at least the base. Longest wait between retries | 2000 | no | default |
| `PRISM_MAX_RESPONSE_BYTES` | int, positive | 1048576 | no | default |
| `PRISM_STREAM_IDLE_MS` | int, 100 to 300000 | 15000 | no | default |
| `PRISM_STREAM_MAX_MS` | int, 1000 to 3600000 | 300000 | no | default |
| `PRISM_DRAIN_MS` | int, 1 to 9000, under the 10 s stop grace period | 5000 | no | default |
| `PRISM_CACHE_TTL_SECONDS` | int, 0 to 2592000 (30 days). 0 turns the exact-match cache off (REQ-280) | 0 | no | default |
| `PRISM_ANSWER_REPLAY` | `true` or `false`. A step's retry gets its finished answer back for 24 hours instead of a second paid call (REQ-570) | false | no | default |
| `PRISM_CIRCUIT_BREAKER` | `true` or `false`. Skip a workspace provider connection after failures in a row, for a cool-down (REQ-421) | false | no | default |
| `PRISM_BREAKER_FAILURES` | int, 1 to 100. Failures in a row that open a connection's breaker | 5 | no | default |
| `PRISM_BREAKER_COOLDOWN_MS` | int, 1000 to 3600000. How long an open breaker skips the connection before one trial call | 30000 | no | default |
| `OTEL_ENABLED` | `true` or `false`. Gateway spans over OTLP (REQ-425) | false | no | `${OTEL_ENABLED:-false}` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | url. The collector's base; `/v1/traces` is added | `http://localhost:4318` | no | `http://jaeger:4318` |
| `PRISM_DEMO_KEY` | string, at least 32 characters, or empty for none. Read by the migrate step only; stored as its SHA-256 | none | no | `${PRISM_DEMO_KEY}` from `.env` |
| `PRISM_DEMO_RPM` | int, positive | 60 | no | default |
| `PRISM_DEMO_BUDGET_MICROS` | int, 0 or more | 5000000 ($5) | no | default |
| `PRISM_ADMIN_TOKEN` | string, 32+ characters. One bearer token for the whole admin plane: `GET /admin/requests` (REQ-419), `GET /admin/usage` (REQ-530), `GET` and `PUT /admin/capture` and `GET /admin/requests/{id}/content` (REQ-424), and what unlocks the `/console` ops page (REQ-531). The console page is served only outside the production profile (D-1186), and it never calls the capture or content routes or shows prompt text ([D-1263](../../DECISIONS.md)). The token can turn capture on and read every stored prompt, so treat it like a database password; unset or empty, no admin route or console is served | unset | no | default |
| `PRISM_PROVIDER_CONNECTIONS` | `true` or `false`. Workspace provider connections and their admin routes (REQ-411); production only, and needs `PRISM_ADMIN_TOKEN`, the allowlist and a KEK | false | no | default |
| `PRISM_PROVIDER_ALLOWLIST` | JSON array of provider, HTTPS base URL and priced models a connection may use (REQ-411, REQ-414); read at startup | none | with `PRISM_PROVIDER_CONNECTIONS` | default |
| `PRISM_PROVIDER_KEK` | 32 random bytes as base64, a secret that wraps stored provider keys; never logged. Not with `PRISM_PROVIDER_KEK_FILE` | none | with `PRISM_PROVIDER_CONNECTIONS`, unless the file is set | default |
| `PRISM_PROVIDER_KEK_FILE` | path to a file holding the KEK in the same form, read once at startup | none | with `PRISM_PROVIDER_CONNECTIONS`, unless the KEK is set | default |
| `PRISM_PROVIDER_KEK_PREVIOUS` | the KEK before a rotation, kept while stored keys still use it | none | no | default |
| `PRISM_EXTERNAL_KEYS` | `true` or `false`. Admin-minted gateway keys for apps outside Relay (REQ-423); needs `PRISM_PROVIDER_CONNECTIONS` | false | no | default |

**Host runs and compose.** [.env.example](../../.env.example) is for host runs: `node --env-file=.env` on the laptop, where every URL is `localhost`. It lists every row above with these defaults; `WORKER_ID` is commented out so its default applies. Inside a container, `localhost` is the container itself, so compose sets the container URLs under each service's `environment:` and never loads `.env` as an `env_file`. Those values are the compose column: `postgres:5432`, `http://mock-world:9210`, `http://mock-llm:9001/v1` and `http://jaeger:4318`. Compose takes only `RELAY_DEMO_TOKEN` from `.env` by interpolation. How compose takes real-model `AI_*` values for the demo is set with the compose PR.

`MOCK_WORLD_URL` is the base for the client's own calls, `notify` and `order_action` (section 6). An `http_request` URL comes from the definition. Two seeds hard-code `http://localhost:9210`, so in compose the worker reaches them through the loopback forwarder ([D-016](../../DECISIONS.md)), and `MOCK_WORLD_URL` stays `http://mock-world:9210`.

**Schema test.** A unit test in each app (REQ-070) asserts that every key in its Zod config schema appears in `.env.example` as a `KEY=` line, or `# KEY=` for one left unset. A new variable without a line there fails the test.

**Compose** (`compose.yaml`). Core: `postgres` (`pgvector/pgvector` on 16, 5432; D-1662), `mock-world` (9210) and `mock-llm` (9001), both `python:3.12-slim` running the pack scripts read-only. `migrate` (one-shot), `api` (8080) and `worker` run from the repo's images (D-174). `--profile addons` adds `jaeger` (16686, 4318), and Prism-lite (8090) with its one-shot `prism-migrate` and a second mock provider, `mock-llm-beta` (9002). `--profile email` adds `mailpit`, an SMTP sink for `send_email` (REQ-627): its inbox on `127.0.0.1:8025` and SMTP on `127.0.0.1:1025`. Ports are in [PROJECT_PROFILE.md](../../PROJECT_PROFILE.md).

Compose baseline (REQ-091):

- Publish every port on loopback only (`"127.0.0.1:5432:5432"`). Today Postgres (password `relay`), the mock world and the mock LLM listen on every interface of the laptop.
- Pin images: Postgres by digest, `python:3.12-slim` by exact patch tag, the Node base by exact version (13.1.6).
- Replace `jaegertracing/all-in-one:1` with the Jaeger v2 image. Jaeger v1 reached end of support on 2025-12-31; v2 is built on the OpenTelemetry Collector and still takes OTLP on 4318 with the UI on 16686. The exact tag is pinned when George approves it.
- Healthchecks on `mock-world` and `mock-llm` (a `python3 -c` request to their own `/health`, which both mocks serve), so the api and worker can wait for them with `depends_on: condition: service_healthy`.
- Log rotation on every service: `logging: { driver: json-file, options: { max-size: "10m", max-file: "3" } }`, through a YAML anchor so it's written once. Docker's default `json-file` driver never rotates, so a long session of debug logs or a reclaim storm can fill the laptop's disk, and Postgres stops when its disk is full (RUNBOOK "Postgres disk full"). 30 MB per service is far more than a demo produces.

### Deployment view

Local compose is the graded target. CI runs the same images where it can. The demo deploy is a box, not a design.

```mermaid
flowchart TB
  subgraph laptop[Laptop: docker compose, ports on 127.0.0.1]
    subgraph core[core profile, default]
      migrate[migrate<br/>one-shot, exits 0]
      api[api :8080<br/>/console/, /docs, /health, /ready]
      worker[worker<br/>metrics on an internal port]
      pg[(postgres :5432<br/>volume pgdata)]
      world[mock-world :9210]
      llm[mock-llm :9001]
    end
    subgraph addons[--profile addons]
      jaeger[jaeger v2 :16686, OTLP :4318]
      prism[prism-lite :8090]
    end
  end
  browser[Browser] --> api
  migrate --> pg
  api --> pg
  worker --> pg
  worker -->|MOCK_WORLD_URL| world
  worker -.->|seeds' localhost:9210, loopback forwarder| world
  worker -->|AI_PROVIDER=mock| llm
  worker -.->|AI_PROVIDER=prism| prism
  api -.-> jaeger
  worker -.-> jaeger
  subgraph ci[GitHub Actions runner]
    cicheck[check job<br/>service pgvector/pgvector pg16, mock world as child process]
  end
  demo[Demo deploy, Fly.io or Render<br/>deferred]
```

| Container | Gets | Never gets |
|---|---|---|
| `api` | `DATABASE_URL`, `RELAY_DEMO_TOKEN`, OTel settings; `AI_*` only with the NL compiler on | `MOCK_WORLD_URL` |
| `worker` | `DATABASE_URL`, `MOCK_WORLD_URL`, `AI_*`, lease and retry settings, OTel settings | `RELAY_DEMO_TOKEN` |
| `migrate` | `DATABASE_URL`; `RELAY_PROFILE` and `RELAY_SEED_DEMO`, which only decide whether the demo seeds load | Everything else |
| `postgres` | Its own user and password | Any app secret |

**Several api replicas (v2, REQ-262, [D-402](../../DECISIONS.md)).** The api is stateless between requests: run any number of identical replicas behind a load balancer, with no session affinity, next to any number of workers. `replicas.int.test.ts` sends each step of a sequence to the other of two replicas, and `replicas.e2e.test.ts` runs two apis and three workers through approvals with `duplication_check.py`. Both run the replicas in one Node process, so they prove the shared database state; module-level state is kept out by review (today it is only constants and per-request WeakMaps). Where each piece of state lives:

| State | Where | Across replicas |
|---|---|---|
| Sessions, API keys, revocation | `sessions`, `api_keys`, read on every request | Shared; a logout or revoke on one replica ends the credential on all at the next request |
| OIDC sign-in in flight | The `__Host-` flow cookie (state, nonce, verifier) | Shared; the callback can land on any replica |
| Idempotency-Key, webhook-id | Unique rows, written in the run's transaction | Shared; a replay on another replica returns the same run |
| Rate limits, login throttle | `rate_limit_buckets`, `login_throttle`, upserts on the database clock (D-302, D-300) | One window for all replicas |
| Queue admission | A capped count of due ready jobs (D-400) | Shared count |
| Event streams | Each stream's own tail of `run_events`; resume replays from the table | Any replica serves any `Last-Event-ID` |
| Scheduler, bulk processor, limits sweeper, change-feed delivery | Rows claimed with `FOR UPDATE SKIP LOCKED`, or the run's job row locked by the cancel path | Every replica runs them; no leader |
| Event stream cap `RELAY_EVENTS_MAX_STREAMS` (500) | In memory | Per process: N replicas hold up to N times as many |
| Event streams per caller (20) | In memory | Per process: one caller can hold up to 20 times N |
| Bulk rate `RELAY_BULK_RATE_PER_SECOND` | In memory | Per process: up to N times the rate |
| Auth audit sampling (10 rows per kind per minute) | In memory | Per process; the counter metric is complete either way |
| Session and key "last used" debounce (60 s) | In memory, then again in SQL | Per process; at most one stamp per replica per minute |
| OIDC discovery, catalog, flags | Read at start or on first use | Identical config gives identical copies |

A replica keeps no run, approval or lease in memory, so stopping one loses nothing: its streams end and reconnect elsewhere with `Last-Event-ID` (within the 10,000-event replay cap and retention; past them the client gets `reset` and refetches), and its in-flight requests finish during the drain.

The dotted line from the worker to `localhost:9210` goes through the loopback forwarder below: inside a container, `localhost` is the container itself.

**Demo deploy** (optional, from the plan: Fly.io or Render). Needs the mock world reachable from the worker and `AI_PROVIDER=direct` or `prism`. Not designed yet, and one of the first things cut if scope must shrink. Deferred; trigger: the real-model demo needs a public URL. Before it ships: the SSRF allowlist (section 11), the `/hooks` rate limit, loopback-only ports replaced by the platform's private network, and the token-strength rule.

Seed URLs inside compose ([D-016](../../DECISIONS.md)): `wf_slow_fulfillment` and `wf_runaway` hard-code `http://localhost:9210` in their `http_request` URLs, and `pack/` can't change. In compose only, the worker's entrypoint starts a TCP forwarder on `127.0.0.1:9210` to `mock-world:9210` (Node's built-in `net`), then `exec`s the worker. No URL is rewritten, and `MOCK_WORLD_URL` stays `http://mock-world:9210` for the client's own calls. Outside compose the forwarder doesn't start, because the mock world really is on localhost.

**CI** (`.github/workflows/ci.yml`). Job `check`: Postgres 16 service, `AI_PROVIDER=mock`, then `pnpm install --frozen-lockfile`, `lint`, `typecheck`, `build` (D-176), `test`, `req:coverage`, `coverage:engine` (the D-083 floor), `hygiene-check.sh --all`, then gitleaks in the same job. It runs on pull requests that change more than docs (D-223). Add-ons absent. Integration tests use Testcontainers locally; in CI they can use the service container or Testcontainers (Docker is available on the runner), not decided. `pnpm build` runs before the tests (D-176).

**CI gates (REQ-089, approved by George 2026-11-27).** These guard deliverables the grade depends on. Each lands as its own CI-change branch; the rows that name a D-entry are in `ci.yml`.

| Gate | Where | Why |
|---|---|---|
| `pnpm build` (includes `vite build`), in `ci.yml` (D-176) | `check`, every PR | A broken bundle or compile error would otherwise pass CI (REQ-042) |
| Migrate an empty database, then migrate again and expect no change | `check`, every PR, against the service Postgres | Proves migrations apply from scratch and are idempotent (REQ-067) |
| OpenAPI snapshot diff | `check`, every PR | The committed `openapi.json` (graded) and `openapi.production.json` must match what the routes generate (REQ-085, REQ-228), and `@relay/sdk`'s generated types must match the production one |
| Bundle budget script over `apps/console/dist` | `check`, after the build | Initial JS under 200 KB gzipped (section 2) |
| `pnpm audit --prod --audit-level high` | `check`, every PR | Known vulnerabilities in production dependencies (13.1.7) |
| `pack-verification` job: migrate, start api, worker and the mock world, run `smoke_test.py` | By hand before each tag (D-223), not every PR | It's slow; it's the contract check a grader runs (REQ-026) |
| Drill job: scripted kill -9 drill, second crash-window drill, flaky-world drill, uploading the `duplication_check.py` output | Not scheduled (D-223): the drills run in `pnpm test` | Timing regressions a PR run is too short to show (REQ-086) |
| `timeout-minutes` per job (20 and 10), a `concurrency` group with `cancel-in-progress: true`, in `ci.yml` (D-177) | All jobs | A hung job can't burn an hour; a new push cancels the stale run |
| Actions pinned to full commit SHAs with the tag in a comment; the service image pinned by digest, in `ci.yml` (D-177) | All jobs | A moved tag can't change what runs (OpenSSF Scorecard Pinned-Dependencies) |
| `pnpm req:coverage --strict` | `check`, once the core is built | Stops a Must Have losing its test |
| gitleaks CLI in a plain step instead of `gitleaks-action` | `check`, only if the repo moves to an organization account | The action needs a license key there |
| Image scan: pinned trivy over the api and worker images, failing on fixable HIGH or CRITICAL (`scripts/scan-images.sh`, `ops/security/trivy-ignore.txt`) | `ci:local` after the graded gate, and the nightly job (REQ-271) | Known vulnerabilities in the base image and the deployed packages, which `pnpm audit` doesn't see |
| CodeQL `security-extended` over the TypeScript and JavaScript source (`codeql.yml`) | Weekly on main and by hand, not per PR (REQ-271) | Static analysis for injection, SSRF, path and prototype issues, with alerts in code scanning |

Until a gate is approved, its check runs by hand before each tag (PLAYBOOK v1.0 readiness checklist).

### Test harness (recommendation)

How e2e and adversarial tests start the system, so they stay offline and need no test-only switches in production config:

1. Postgres: Testcontainers locally, the CI service container in CI (`DATABASE_URL` from env), migrated once per test file.
2. Mock world: `python3 pack/scripts/mock_world.py --port 9210` as a child process, reset with `POST /admin/reset` between tests and killed after the run. It has to be 9210 because two seeds hard-code `http://localhost:9210`, so files that use the mock world run serially. GitHub's ubuntu runners have `python3`, so CI needs nothing extra.
3. api and worker: started in-process from their factory functions (`buildApi(config, deps)`, `startWorker(config, deps)`), with `MOCK_WORLD_URL=http://localhost:9210` and an injected `AiProvider` (the `FakeAiProvider` in the mode the test needs).
4. The kill -9 drill is the exception: it spawns the worker as a real process with `node:child_process` so it can `SIGKILL` it.
5. The second crash-window drill spawns a test-only worker entrypoint, `test/harness/crash-after-call-worker.ts` (below), the same way.

There's no test-only `AI_PROVIDER` value; the fake only exists as an injected dependency. Recorded as open in section 17 until the scaffolding PR lands it.

### Test strategy

The pyramid, naming and per-layer fakes are in [PLAYBOOK.md section 4](../PLAYBOOK.md#4-testing) and [CODING_STANDARDS.md section 13](../CODING_STANDARDS.md#13-tests). This part covers the tests that go past the pyramid.

**Second crash window (REQ-086).** Goal: prove the window the key scheme exists for, where a side effect landed and its checkpoint didn't, not only the kill during a delay.

1. `test/harness/crash-after-call-worker.ts` builds the product worker with `composeWorker` (`apps/worker/src/compose.ts`, which `main.ts` also uses) and wraps its `SideEffectClient`. After the Nth successful call returns (N from its command line), the wrapper sends the process `SIGKILL` before handing the result back, so the effect happened at the mock world and the result checkpoint never commits.
2. It's a separate entrypoint under `test/`. It isn't built into any image and no env var or config value selects it, so the "no test-only switches in production config" rule holds.
3. `test/e2e/mock-world-drills.e2e.test.ts` loops N over each side effect of `wf_slow_fulfillment` (confirmation email, shipment, shipped email): reset the mock world, trigger with the `pay_201` input, let the crash worker die, start a normal worker, wait for `succeeded`.
4. After each run it executes `duplication_check.py` and asserts exit 0, no missing-key warnings, and replays absorbed greater than 0, because the re-sent key must hit the receiver's cache.
5. A companion test pauses worker A past its TTL with a held promise, lets B reclaim, then releases A and asserts its checkpoint touches zero rows (the two-worker sequence in section 10).

Edge case: if the crash lands before the mock world stored its response (it stores after executing), the re-send executes again. The wrapper kills only after the call has returned to Relay, so the response is already stored.

**Contract tests (REQ-085).** The smoke test stays the end-to-end contract check. These catch drift earlier:

- Seed round-trip: POST each seed definition, read it back, compare field by field with `trigger.secret` redacted.
- Every response from a fixed route parses with the `packages/contract` schemas (or whichever typed source the console-types decision picks).
- OpenAPI snapshot: the generated `openapi.json` is committed, regenerated in a test, and must match. A test asserts it lists every fixed route from [API_CONTRACT.md](../../pack/docs/API_CONTRACT.md). The production profile's document is committed beside it as `openapi.production.json` and must list every route in `ROUTE_PERMISSIONS` (REQ-228).
- API versioning (REQ-228, [D-320](../../DECISIONS.md)): the pack routes stay unprefixed and frozen in shape. v2 adds routes and optional fields only, never renames or removes, so a client generated from an older production document keeps working. A breaking change would need a new path, not a new meaning for an old one.
- Error catalogue: every code in the service failure union maps to a status in `error-map.ts`, and the catalogue in 13.1.8 matches it.
- Empty JSON body: `POST /workflows/{id}/publish`, `POST /approvals/{id}/approve`, `/reject` and `POST /runs/{id}/cancel` with `Content-Type: application/json` and no body succeed (the smoke test sends exactly that, `pack/scripts/smoke_test.py:51`, `:139`), through the api's own app-wide content-type parser (CODING_STANDARDS section 7).

Pact or another contract framework is deferred: there's one consumer and the pack owns the contract.

**Property-based tests (D-083).** `fast-check` 4.11.0 in `packages/engine/test/unit/property/`. Properties, each named with its REQ:

| Property | REQ |
|---|---|
| The resolver never reads an inherited key and never re-resolves a substituted value, for random bodies and paths | REQ-011, REQ-062 |
| Any sequence of allowed events keeps a run in the six statuses, terminal states absorb every later event, and no non-terminal run is stranded | REQ-020 |
| For a random graph, the validator reports exactly its dangling entry, dangling references, unknown types and missing required params | REQ-003 |
| `keyFor` is injective over `(runId, stepSeq)`, including pairs from one run | REQ-009 |
| The base delay is exactly `min(cap, base·2^(attempt-1))` and equal jitter (D-012) is exactly `floor(d/2 + u·d/2)` for every attempt | REQ-054 |
| The step count equals the number of distinct `step_seq` values for random runs with retries and resumes | REQ-019, REQ-057 |
| A sensitive step is allowed exactly when the gate row is this run's, `approved`, before the step and after the last sensitive step; a refusal keeps `step_seq` S and has no key | REQ-017 |

Each property was checked against 17 hand-made mutants of the code it guards (resume skipped, cap before resume, ceiling ignored, key truncated, `in` lookups, a lost terminal, missing validator checks, no backoff or jitter, gate boundaries and wiring, a second resolve pass): run alone, the property file fails on every one. Oracles come from the D-entries and the contract, not the code. Generators are narrowed where a boundary would otherwise be rare.

**Infrastructure faults.** Beyond the mock world's `mode` and `fail_rate`: stop Postgres mid-run (`docker compose stop postgres`, then start) and pause it for 10 s (`docker compose pause postgres`). Expect 503 `database_unavailable` from the api while it's stopped or paused: on a stop the connection fails at once, on a pause the client-side `query_timeout` (6 s) or `connectionTimeoutMillis` (2 s) fires (13.1.2). No lost or duplicated step, and every run resuming. Toxiproxy is deferred (section 18).

**Test data rules.**

- Migrate one template database once per test run, then give each integration file its own clone (`CREATE DATABASE ... TEMPLATE relay_template`). Faster than migrating per file, and files can run in parallel.
- Builders for runs, steps and approvals live in `test/harness/builders.ts`. Tests state only the fields they care about.
- A fixed `Clock` in unit tests. Integration tests use the database clock and assert on order, never on wall time.
- `run_` ids are always fresh random UUIDs. The mock world caches keys until `/admin/reset` or a restart (9c), so a reused id would replay instead of execute.
- Files that use the mock world on 9210 run serially and reset it first (the harness above).

**Coverage floors (D-083, D-264).** Two thresholds, each one overall number rather than a per-file floor, with files no test loads counted as uncovered. The engine floor (`pnpm coverage:engine`, engine unit tests only) is 96% lines, 95% statements, 98% functions and 92% branches over `packages/engine/src`; it isn't per file because `lease.ts` holds the lease port type and `LeaseLostError`, which the db and worker tests cover. The overall floor (`pnpm test:coverage`, the full suite) is 91% lines, 90% statements, 92% functions and 88% branches over all product `src`. It is looser because process entrypoints run as child processes in e2e tests and count as 0%. Both sit about 1.5 points under the measured numbers, and CI and `pnpm ci:local` gate on both.

**Mutation testing (deferred).** One Stryker run over the engine's gate, templates and step cap, recorded in EXPERIMENTS.md as a check on test quality. Never a CI gate, because it's slow and noisy at this size. Needs George's OK. Trigger: the suite keeps missing bugs a review finds.

### 13.1 Cross-cutting concerns

Rules that hold across api, worker, engine and db rather than inside one flow. Each part says what's decided (it follows from a D-entry or an earlier section) and what's still open in section 17. The code-level rules for the same topics are in [CODING_STANDARDS.md](../CODING_STANDARDS.md) sections 4.1, 5 to 9 and 11.

#### 13.1.1 Context propagation

**Decided: correctness state travels in explicit arguments.** Anything that changes what gets written, sent or allowed is a parameter the compiler can see.

| Carried in | Holds | Where it comes from |
|---|---|---|
| `RequestContext` (api) | `requestId`, the request's child logger | Built per request by the api, passed to controllers and services (CODING_STANDARDS 1) |
| `RunContext` (worker, engine) | `runId`, `stepSeq`, `node`, `scope`, `idempotencyKey`, `attempt`, `signal`, `log` (section 6) | Built by the step service from the `PlannedStep` |
| `Lease` | `runId`, `lease_version`, lease duration | Returned by `claimNext`; every leased write takes it and fences on it (9b) |
| Repositories handed to a `uow.transaction` callback | The open transaction | `uow.transaction(fn)` builds the repositories on that transaction. There's no "current transaction" global |
| Run state | The definition snapshot, the open step row, the scope | Reloaded from Postgres after every claim (crash-only design) |

The idempotency key is built by `keyFor` and passed as `ctx.idempotencyKey`. It's never read from ambient context or from an incoming header.

**Decided: AsyncLocalStorage is for ambient log and trace context only.** A missing ALS store (a timer callback, a promise created outside the store) silently changes what code sees, which is fine for a log field and not fine for a lease or a key.

- OTel's Node SDK already keeps the active span in an ALS-based context manager, so undici spans and our database spans (REQ-274) nest under the active `step.attempt` span.
- `observability/log-context.ts` keeps `{ request_id, run_id, step_seq }` in an `AsyncLocalStorage` (`node:async_hooks`, built in). The api's request hook and the runner, around each step, enter it, and a pino `mixin` reads it, so log lines from code that wasn't handed the bound logger still carry the ids. Child loggers bound per claim (CODING_STANDARDS 11) stay the main path. Each field has one source, so a line never carries `run_id` twice.

**ALS context doesn't cross the queue.** The trigger commits and returns. The worker claims seconds or hours later, in another process. So the trace context is stored, and the worker links to it instead of nesting under it:

1. The api writes `runs.trace_id` and `runs.trace_parent` (the W3C `traceparent` of the `run.trigger` span) in the trigger transaction (section 7). With tracing off, `trace_id` is still generated and `trace_parent` stays null.
2. Each claim starts a new trace in the worker. Its `worker.claim` span is a root span with a span **link** to the context parsed from `trace_parent`. The `step.attempt` spans of that claim are its children.
3. Why a link and not a parent: a run can wait hours for an approval or a delay and be claimed many times. Parenting every later claim on a request span that ended hours ago makes one trace that stays open and keeps growing, and trace backends group, sample and time out by trace. A link keeps each claim a short trace that still points back at the trigger.
4. Every worker log line carries the run's `trace_id`, the one set at trigger time, whichever trace the current span is in. That keeps `trace_id` the single id that finds every log line of a run, tracing on or off (REQ-027). With tracing on, the OTel pino instrumentation also injects the active span's ids. Its output keys are configurable; set them to names other than `trace_id` (`otel_trace_id`, `span_id`) so it doesn't overwrite the run's id.
5. Outbound calls carry the `traceparent` of the current `step.attempt` span (undici instrumentation does this), so a Prism-lite call joins the step's trace (REQ-126). That trace is the claim's, not the run's. So with `RELAY_AI_GATEWAY` on, model calls also send the run's `trace_id` in an `X-Relay-Trace-Id` header and the step key as `Idempotency-Key`, set by `packages/clients` from the `AiRequest` (REQ-419, D-811); with it off, which graded forces, neither is sent. Prism-lite's request log stores that value as `trace_id`, the same id every Relay log line of the run carries, and the `traceparent`'s trace id as `otel_trace_id` when tracing is on. One `trace_id` then finds the run's logs and its gateway rows, tracing on or off. With tracing on in both, the gateway's request span is a child of the `step.attempt` span's outbound call, so the step's trace shows each provider attempt under it (REQ-425).

#### 13.1.2 Transactions, ACID and isolation

**Decided (D-037): READ COMMITTED**, the Postgres default, stated explicitly. `uow.transaction` opens every transaction at `read committed` through Kysely's `setIsolationLevel`, so nobody changes it by accident in a role or connection setting. Correctness comes from three tools, not from a stricter level:

| Tool | Used by |
|---|---|
| Row locks | Claim `FOR UPDATE OF j SKIP LOCKED` (9b); the fence, first statement of every checkpoint; the api's `lockForUpdate` before approve, reject and cancel (9d, 9h) |
| Guarded conditional UPDATEs | The `lease_version` + `state = 'leased'` fence and heartbeat (10); `approvals ... WHERE status = 'pending'` and `jobs ... WHERE state = 'parked'` (9d); Prism-lite's `spent + reserved + hold <= budget` reserve and `status = 'held'` settle ([addons.md section 3](addons.md#3-prism-lite-gateway-req-120)) |
| Unique constraints | `steps (run_id, step_seq)`, `steps.idempotency_key`, `approvals (run_id, step_seq)`, `jobs.run_id` as primary key (section 7) |

Why the guards are safe at READ COMMITTED: when an UPDATE or `SELECT ... FOR UPDATE` finds its row locked by another transaction, it waits. Once that one commits, Postgres re-checks the WHERE clause against the newest version of the row and skips the row if it no longer matches ([PostgreSQL 16, Read Committed](https://www.postgresql.org/docs/16/transaction-iso.html#XACT-READ-COMMITTED)). So a stale worker's fence that waited on a reclaim sees `lease_version = v + 1`, matches 0 rows and throws `LeaseLostError`. A second approve waits on the job row, then finds the approval isn't `pending`, and gets 409. Two Prism reservations queue on the usage row, and the second checks the budget against the updated totals.

Why not REPEATABLE READ or SERIALIZABLE: there, a row changed by a concurrent transaction since the snapshot isn't re-checked. The UPDATE or `FOR UPDATE` fails with a serialization failure (`40001`) instead. The claim path is exactly where that would fire, because every worker polls the same rows, so each claim would need its own retry loop for no gain. The guards already give the outcome we want.

The catch with READ COMMITTED: each statement takes its own snapshot, so two plain SELECTs in one transaction can disagree. That's why every read a decision depends on either comes after the lock that protects it (the cancel flag, read after the fence) or is the guard itself (the conditional UPDATE). The `EXISTS` second guard on leased writes is sound only because the fence already holds the job row lock (9b).

| Property | Mechanism |
|---|---|
| Atomicity | One `uow.transaction` per checkpoint, claim, trigger and decision. It commits when the callback returns `ok` and rolls back on a failed `Result` or a throw, `LeaseLostError` included. Step row, run and job commit together or not at all (9b) |
| Consistency | CHECK constraints on every status column (the six run statuses among them), the `decided_by`/`decided_at` CHECK, the unique constraints above and the foreign keys (section 7). At run time the guarded `UPDATE`s enforce transitions: terminal statuses are absorbing (`status NOT IN` the terminal set), every worker write needs the held lease, and a run in `waiting_approval` has a `parked` job no worker can claim. The engine's state-machine table is the reference those guards are tested against, not a runtime check (D-263). `steps_executed` is bumped only on a row's first insert |
| Isolation | READ COMMITTED plus row locks, guarded UPDATEs and one lock rule, the job row first and the other tables in data order beneath it ([D-067](../../DECISIONS.md)), in api and worker alike. A deadlock (`40P01`) is retried once by `uow.transaction` (9b) |
| Durability | A commit is the ack. `synchronous_commit` stays `on` (the default) and so does `fsync`; data lives on the `pgdata` volume. The api returns 202 only after the trigger commits, and the kill -9 drill and the failure table (section 10) assume a committed checkpoint survives any crash. With `synchronous_commit = off`, a Postgres crash could lose a run whose `run_id` was already returned |

Rules:

- No outbound call inside a transaction ([CODING_STANDARDS.md section 8](../CODING_STANDARDS.md#8-async-and-io)). A transaction is a few statements with no I/O, so it holds the job row lock for milliseconds.
- `40P01` is retried once after a 10 to 50 ms jittered pause, then surfaces. `40001` shouldn't happen at READ COMMITTED; if it does, it surfaces with no retry, because it means something is running at a stricter level by mistake.
- A unique violation (`23505`) becomes a typed outcome in the repository (`{ kind: 'duplicate' }`), never a 500.
- Session guards (REQ-074): on every pool connection, set through node-postgres's connection options so they apply from the first statement. Values are starting points to confirm in the load test.

| Setting | api pool | worker pool | Why |
|---|---|---|---|
| `idle_in_transaction_session_timeout` | 15 s | 15 s | A process that hangs mid-checkpoint can't hold a job row lock forever. Postgres ends the session, the transaction rolls back, the lock is freed |
| `statement_timeout` | 5 s | 5 s | Backstop for a runaway query. It counts time spent waiting on a lock, so it also bounds the worker's fence |
| `lock_timeout` | 2 s | not set | The api's `lockForUpdate` turns a long wait into 503 `database_busy` with `Retry-After: 1` instead of a hung request |
| `application_name` | `relay-api` | `relay-worker:<worker id>` | `pg_stat_activity` shows who holds what (RUNBOOK) |
| `query_timeout` (node-postgres, client side) | 6 s | 6 s | A server that is paused or unreachable can't fire `statement_timeout`. The client gives up after 6 s (just above `statement_timeout`, so a server-side timeout wins when the server is alive). On the api it maps to 503 `database_unavailable`; on the worker the round fails and the poll backs off. Open as "Client-side database timeouts" (section 17) |
| `connectionTimeoutMillis` (node-postgres, client side) | 2 s | 2 s | Bounds both connecting and waiting for a free pool connection. On the api a timeout maps to 503 `database_unavailable` |

  Migrations don't use these pools: `migrate` connects with its own settings, and each migration file sets its own `lock_timeout` (13.1.6).

Edge cases:

- If a heartbeat arrives while a checkpoint of the same run holds the job row lock, then it waits, and if that checkpoint released the job (retry, delay, park or end), the heartbeat re-checks, sees `state` isn't `leased`, and gets 0 rows. That isn't a lost lease. The runner never sends a heartbeat while that run's checkpoint is open, and it ignores a 0-row heartbeat for a job it has already released.
- If two checkpoints with the same `lease_version` both leave the job `leased`, then both pass the fence. That can't happen by design, because only the lease holder writes and the runner runs one step per run at a time. The test below covers the races where it matters.

Test (REQ-065), in `packages/db/test/integration/repositories/job-repository.int.test.ts` with two connections:

1. A opens a checkpoint at `lease_version = v` and releases the job, keeping its transaction open. B starts a checkpoint at the same `v`; its fence blocks. A commits. B's fence matches 0 rows, B throws `LeaseLostError` and writes nothing.
2. A claims the expired lease (`v + 1`) while B's fence at `v` waits. A commits. B gets 0 rows.
3. Inside `uow.transaction`, `SHOW transaction_isolation` returns `read committed`.

#### 13.1.3 Idempotency end to end

| Path | Rule | Status |
|---|---|---|
| Outbound side effects | `Idempotency-Key: {run_id}:{step_seq}` (D-004), persisted with the `dispatching` row before the call, reused on retry and reclaim; the receiver replays (9c) | Decided |
| AI calls | No receiver dedupes. Prism-lite never dedupes on the key (REQ-128), because the repair retry reuses `{run_id}:{step_seq}` with a different body | Decided |
| Webhook, and manual trigger under `graded` or with no key | No inbound dedupe. The same POST twice creates two runs (REQ-005). A caller that retries after a lost 202 gets a second run, and each run's effects are still once each (section 10, failure table) | Decided |
| Manual trigger with `Idempotency-Key` (v2, REQ-229) | Under `production` (`RELAY_TRIGGER_IDEMPOTENCY`), an opt-in key of 1 to 255 visible ASCII characters is claimed in `trigger_idempotency_keys` (per workspace and workflow) in the trigger's transaction, before the run row, with `INSERT ... ON CONFLICT DO UPDATE ... WHERE created_at <= now() - 24 h`. A concurrent duplicate waits on that row and then reads it. The same SHA-256 of the canonical body within 24 h answers 202 with the first `run_id` and `Idempotent-Replayed: true`; another body is 422 `idempotency_key_reused`. A refused trigger rolls the claim back. `/hooks` never reads the header, and `graded` ignores it ([D-317](../../DECISIONS.md)) | Built |
| Approve and reject | Job row lock, then `UPDATE approvals ... WHERE status = 'pending'`. 0 rows is 409 `approval_already_decided`, or 404 for an unknown id (9d). A double click is one decision and one 409 | Decided |
| Cancel | Terminal run: 409 `run_already_terminal`. Not leased: 200 and the run is terminal, so a second cancel is a 409. Leased: 202 and the flag is set (9h). A repeat cancel while the flag is set: 202 again, keeping the first `cancel_requested_at` (`coalesce`) | Built |
| Resume and delay | The open step row is reused with its `step_seq` and key; `resume_at` is written once (9b, 9f) | Decided |
| Migrations | node-pg-migrate records what it applied, so running `up` again applies nothing new (REQ-067, `migrate-and-seed.int.test.ts`) | Built ([D-174](../../DECISIONS.md)) |
| Seeding | The seed loader inserts each pack seed by workflow id as `published` only if no row with that id exists (`INSERT ... ON CONFLICT (id) DO NOTHING`). A second run changes nothing, and an edit made through the API is never reverted by a later `migrate` (REQ-067) | Built ([D-026](../../DECISIONS.md)) |

An opt-in `Idempotency-Key` on the manual trigger (`POST /workflows/{id}/trigger`) only is designed and deferred (section 17). Requests without the header behave exactly as they do now. Webhooks never get one: EG's "webhook replay" check needs two runs from two identical POSTs (REQ-005). Trigger: a client that retries manual triggers.

#### 13.1.4 Resilience

Most of this is designed elsewhere. This table links it instead of repeating it.

| Concern | Where | In short |
|---|---|---|
| Timeouts | Section 6 (`AiProvider`), section 10 numbers, [CODING_STANDARDS.md section 8](../CODING_STANDARDS.md#8-async-and-io) | `HTTP_TIMEOUT_MS` (5 s) and `AI_TIMEOUT_MS` (15 s), combined with the run's signal through `AbortSignal.any`; the console's `apiFetch` has its own (5.1) |
| Error classes | Section 6 `retry`, 9e | Transient: timeouts, connection errors, 5xx, 408, 429. Everything else is permanent, `ai_output_invalid` after the repair included |
| Retries | 9b | Persisted as `retry_wait` with `next_attempt_at`, equal jitter (D-012) applied in `attempt-runner.ts`, lease released while waiting, `maxAttempts = HTTP_MAX_RETRIES + 1`. Base 2 s, cap 30 s (`RETRY_BASE_MS`, `RETRY_CAP_MS`) |
| Deadline header | Section 6 | `x-prism-timeout-ms`, the time left on the call's own timeout, less 250 ms (D-086) |
| Gateway retries | [addons.md section 3](addons.md#3-prism-lite-gateway-req-120) | Prism-lite makes one pass over its chain; only Relay retries |
| Dead letter | 9g | The reclaim cap: over 10 reclaims, the run ends `failed` with `max_reclaims_exceeded`. That run is the dead letter. There's no separate table; operators find these runs by `error.code`, and nothing retries them automatically. The poison-run rule (9g, D-082) routes unexpected runner errors to the same cap, with the last error in the message |
| Runaway runs | 9g | Step cap, plus the engine-wide ceiling (D-082) |

The api's own server timeouts are set explicitly in `app.ts` (`requestTimeout`, `keepAliveTimeout`) instead of relying on defaults.

**Graceful SIGTERM drain (REQ-066, [D-072](../../DECISIONS.md)).** Goal: a planned restart loses no work and isn't counted as a reclaim.

1. On SIGTERM or SIGINT, `runner/shutdown.ts` stops the poll loop. No new claims.
2. The in-flight attempt runs to the end and commits its result checkpoint, up to a drain deadline (`WORKER_DRAIN_MS`).
3. At the deadline, the runner aborts each run's `AbortController` and commits nothing for the aborted attempt.
4. For every lease still held, the heartbeat stops and then `JobRepository.release(lease, 0)` sets the job `ready`, due now. The release is lease-guarded (`state = 'leased' AND lease_version`) but takes no fence, so `jobs.last_error` is kept.
5. The worker closes its metrics listener, ends the pg pool, shuts down the OTel SDK (which flushes spans) and exits 0.

Edge cases:

- If the aborted attempt was a side effect, then its `dispatching` row and key are already committed, so the next claim re-sends with the same key, because that's the crash path minus the lease wait. The receiver replays the call if the first one landed.
- If the aborted attempt was an `ai` step, then nothing was committed and the next claim reruns it. Tokens may be spent twice, the known limitation in section 10.
- If `release` matches 0 rows, then the lease was already lost and there's nothing to do.
- If the process is killed before it releases, then it's the kill -9 case: the lease lapses and another worker reclaims. Docker's default stop grace period is 10 s, shorter than an `ai` attempt with its repair (up to 30 s), so compose should give the worker a `stop_grace_period` longer than the drain deadline, which `compose.yaml` does.

**Api graceful shutdown (REQ-073).** Goal: a restart of the api never cuts a request that's mid-transaction, and the container exits before Docker's grace period runs out.

1. On SIGTERM or SIGINT, `main.ts` first sets the draining flag, so `/ready` answers 503 `draining` from that moment. Then it calls `fastify.close()`. Fastify stops accepting new connections and waits for in-flight requests.
2. A drain deadline, `API_DRAIN_MS` (8 s), bounds the wait. It sits under Docker's default 10 s stop grace period, so the api exits on its own before Docker sends SIGKILL. At the deadline the remaining sockets are destroyed. A request cut there either committed (the client may retry and, for a trigger, make a second run, which section 10 already allows) or rolled back.
3. Then the pg pool ends and the OTel SDK shuts down, which flushes spans.
4. Exit 0. A second SIGTERM during the drain exits at once with a non-zero code.

Readiness: `/ready` (13.1.6) returns 503 `draining` as soon as the drain starts, before `fastify.close()`, so anything polling it stops sending new work first.

**Per-worker concurrency.** The runner holds at most `WORKER_CONCURRENCY` runs at once and claims only when it has a free slot, so backpressure stays pull-based (section 2). Default 1 (section 13 env schema).

Stances:

- **LISTEN/NOTIFY wake-up, polling as the fallback** (section 17). Trigger, approve and every job release would `NOTIFY` in the same transaction, which Postgres delivers at commit; each worker `LISTEN`s on one dedicated connection and claims at once. Polling stays: a notification is lost while the listener's connection is down, and delayed jobs (`run_at` in the future) need the poll anyway. Costs one connection per worker. After v1.0. Section 10 already notes the `pg` driver supports it.
- **No circuit breaker in core.** Workers already back off per step with persisted, jittered retries, so a down mock world sees a few attempts per run, not a storm. A breaker's state lives in one process, so N workers would each hold a different view of the same upstream. And it would turn a short outage into fast failures that burn attempts, so runs in the `mode: down` drill would fail sooner instead of finishing after the restore (REQ-012). If one is ever needed, it goes in the client for that one upstream, after a D-entry.
- **Admission control on triggers (v2, REQ-261, D-400).** Under production, `RELAY_QUEUE_ADMISSION` (on by default) refuses a manual trigger, webhook or re-run with 503 `queue_full` and `Retry-After: 30` while `RELAY_MAX_READY_JOBS` (10,000) or more jobs are `ready` and due. The count is a `LIMIT`-capped read of the partial ready index inside the trigger's transaction, after the workflow, secret and signature checks; replays and scheduled fires are never refused. It is per workspace (filtered and held by RLS) and a snapshot, so concurrent triggers can overshoot by their own number. Graded never counts. `relay_queue_full_total{trigger_type}` counts refusals. Per-key concurrency limits are REQ-264's, below.
- **Priority under backlog (v2, REQ-265, D-404).** Off by default. With `RELAY_PRIORITY` on, a `priority: "high"` workflow's runs are claimed ahead of normal runs that fell due up to `RELAY_PRIORITY_OFFSET_SECONDS` (60) earlier, through the same index and claim (9b). It is a bounded head start, not a separate queue: under a backlog longer than the offset, high runs still wait behind the oldest work, and a normal run is never passed by work that fell due more than the offset after it. A credited run requires the `priority_credit` engine feature (REQ-223b), which every new worker declares, so an older worker, whose claim ignores the credit and would take a delay or retry early, never claims it; and the api refuses to start with the flag on while a live worker lacks it. Graded refuses the flag, and a definition with `trigger.priority` is invalid while it is off.
- **Concurrency keys (v2, REQ-264, D-1694).** Off by default. With `RELAY_CONCURRENCY_KEYS` on, a workflow's `trigger.concurrency` caps how many of its runs sharing a key (a tenant, a customer) hold a worker lease at once, across workflows that use the same key text. A full key holds back only its own jobs; other keys and unkeyed jobs are claimed past it (9b). It caps leases, not runs in flight: a run in a delay or waiting for an approval holds no slot. A keyed run requires the `concurrency_keys` engine feature, declared only by workers with the flag on. Each job keeps the limit its run started with, so after a definition lowers it, older jobs of the key drain under the old limit. Graded refuses the flag.
- **Throttle keys (v2, REQ-266, D-1697).** Off by default and needs `RELAY_CONCURRENCY_KEYS`. A workflow's `trigger.throttle` caps how many runs sharing a key start per `period_seconds` window, for a vendor's rate limit; the rest wait in the queue, never refused or failed. Only a run's first claim counts. Windows are fixed, so up to twice the limit can start across one window edge. Held jobs count as due, so they count toward `queue_full` admission and the due-work gauge that scales workers. A throttled run requires the `throttle_keys` engine feature, declared only by workers with both flags on. Graded refuses the flag.
- **Idle poll backoff (designed, deferred).** An idle worker runs the claim query every 500 ms forever. Lighter fix than LISTEN/NOTIFY: after N empty polls in a row, stretch the interval to 2 s, and drop back to `WORKER_POLL_MS` on the first claim. Costs up to 1.5 s of extra schedule-to-start on the first job after a quiet spell, which is why it waits. Trigger: a hosted deploy where idle cost matters, or schedule-to-start measured with room to spare.
- **No sagas or compensation.** The catalog has no compensating node, so a failed run doesn't undo the side effects before it: a sent email stays sent. The controls sit before the effect instead: the approval gate before `order_action` (D-006, 9d), and idempotent receivers so a retry never doubles an effect (9c). A run that fails after a side effect is left for a person to read in the trace, and this goes in the README's known limitations.

#### 13.1.5 Scalability

Honest scale: the capstone runs one api and one worker by default, a few dozen runs in the demo and drills, two workers in the two-worker test, and 50 parallel requests in the Prism-lite reservation test. Throughput is measured, not claimed: E-003 ran the section 2 scenarios, and E-013 (REQ-275, [D-403](../../DECISIONS.md)) found where it stops growing. With a 200 ms upstream each worker slot completes about 4.4 one-call runs a second (13.4 for 3 workers, 53 for 3 workers at concurrency 4, linear in slots). With no upstream latency one 4 vCPU box topped out at 140 to 150 runs a second across two runs, with the CPU under 10% idle from that point. Size with slots = runs a second × (calls per run × upstream latency + about 30 ms), and measure again before quoting any other number. [CAPACITY.md](../CAPACITY.md) turns these into daily capacity and a users estimate, and marks which figures are estimates.

**One worker** runs at most `WORKER_CONCURRENCY` attempts at once (default 1). Delays, retry waits and approvals hold no worker and no lease, so a 20 s delay or a pending approval costs a row, not a slot. Throughput is bounded by attempt latency.

**Capacity model (design, numbers from the load test).**

| Quantity | Value | Source |
|---|---|---|
| Runs a worker holds at once | `WORKER_CONCURRENCY`, default 1 | 13.1.4 |
| Worker time held by a delay, retry wait or approval | None | 9b, 9f |
| Longest a lease covers one attempt | `HTTP_TIMEOUT_MS` (5 s), or 2 × `AI_TIMEOUT_MS` (30 s) for an `ai` step with its repair | Section 10 |
| Rows per run | Up to `max_steps` steps (largest seed cap 50), one job row, one approval per gate passed | Section 7 |
| Throughput per worker | About 4.4 one-call runs a second per worker slot with a 200 ms upstream, linear in slots; about 140 to 150 runs a second per 4 vCPU box with no upstream latency (E-013, D-403) | Section 2, 13.1.5 |

**N workers.** Start more processes. `SKIP LOCKED` hands each one different jobs: no coordination, no leader, no partitioning. One job row per run plus the fence means a run is never held twice (section 10, REQ-104).

**Connections.**

- Per worker: `WORKER_CONCURRENCY + 1`. One per in-flight run, used for its checkpoints and its heartbeat, which the runner serialises per run (13.1.2), plus one for the claim loop. One more with LISTEN/NOTIFY.
- All workers: workers × (concurrency + 1).
- Per api process: one `pg.Pool`. Its size is `DATABASE_POOL_MAX`, default 10 (the node-postgres default), with a connection-acquire timeout of 2 s so an exhausted pool returns 503 `database_unavailable` instead of hanging (REQ-074).
- The budget: api processes × api pool + workers × (concurrency + 1, plus one `LISTEN` session with `RELAY_NOTIFY_WAKE`) + one for `migrate` + Prism-lite's pool (addons only) + room for `psql` must stay under Postgres `max_connections`, which defaults to 100, minus `superuser_reserved_connections` (3 by default). Core compose with the defaults uses about a dozen.
- A `relay_db_pool_connections{state}` gauge (`total`, `idle`, `waiting`) from the pool's counters. A non-zero `waiting` is the first sign the pool is too small.

**Indexes.** The claim uses partial `run_at` indexes for leased and ready jobs (section 7). The leased probe checks expiry and sorts expired candidates by oldest expiry before locking one (REQ-644, D-639). If none can be locked, the ready probe walks its index in order (REQ-263, D-401). `query-plans.int.test.ts` and `claim-depth.int.test.ts` check both probes with `EXPLAIN`. Also in section 7: `runs (workflow_id, created_at desc)`, `runs (status)`, the partial pending index on `approvals`, and `steps (run_id, step_seq)`. Missing: unfiltered `GET /runs` lists newest first and the lean pagination uses a `created_at` cursor, which nothing indexed. Decided (D-171): `runs (created_at desc, id desc)`, so the keyset row comparison is an index condition and the order needs no sort.

**Data growth.** Every run keeps its snapshot, every step its resolved input and output, and `ai` steps keep the prompt and raw model text in `attempts`. Nothing is purged under `graded`. Retention is decided for v1.0 ([D-123](../../DECISIONS.md)): keep everything. Under production, v2's retention job deletes a workspace's finished runs older than its setting in SKIP LOCKED batches, with their steps, approvals and job rows, and never touches a run that isn't terminal (section 7, Run retention; [D-328](../../DECISIONS.md)). Run ids are random UUIDs, so a purge can't make an id repeat (section 7). Not for v1.0. The retention rule and where personal data sits are in section 7, Data governance.

**Table churn (REQ-644, D-639).** A leased job renews every 5 s. Migration 0037 removes expiry from the job indexes, so PostgreSQL can renew a lease with a HOT update when the page has room. `jobs` uses fillfactor 70 and an autovacuum vacuum scale factor of 0.01. EXPERIMENTS.md E-015 gives the before/after load procedure.

**List limits.** `GET /runs` pagination is decided ([D-137](../../DECISIONS.md), REQ-044, REQ-077): keyset on `(created_at, id)` descending, `limit` default 50 and maximum 200, request parameter `cursor`, and a `{ runs, next_cursor }` response envelope, stable under inserts (13.1.8). A `limit` over 200 is a 400, not silently clamped, so a client learns the rule. That cap is also the OWASP API4 control for this route. `GET /approvals?status=pending` returns a list per the contract and stays unpaginated for v1.0, since pending approvals are few. `GET /runs/{id}` returns every step, which the step cap bounds (the largest seed cap is 50), and so does the proposed engine ceiling.

**Scale signals.** `relay_queue_depth{state="ready"}` rising together with `relay_step_schedule_to_start_seconds` means workers are short: add concurrency or workers, then check the connection budget. Schedule-to-start rising while the pool gauge shows `waiting` means the pool or the database is the limit, not the worker count.

#### 13.1.6 Deployment and release

The graded target is core `docker compose up` on a fresh clone. Anything beyond it (Fly.io, Render) is a stretch ("Demo deploy" in section 13, deployment view).

**Dockerfile standard.** One per app, `apps/api/Dockerfile` and `apps/worker/Dockerfile`.

| Rule | Why |
|---|---|
| Multi-stage. The build stage runs `pnpm install --frozen-lockfile` and `pnpm build`, then `pnpm deploy --filter <app> --prod <dir>` copies the app with production dependencies only; the runtime stage copies that directory | No dev dependencies, compiler or TypeScript sources in the image |
| Base image pinned to an exact Node version tag (`.node-version`) or a digest. Variant and tag-vs-digest open (section 17) | The same image on every build |
| Runs as the image's non-root `node` user | Least privilege (section 11) |
| `CMD ["node", "dist/main.js"]` in exec form | `node` receives SIGTERM directly, so the drain in 13.1.4 runs |
| `HEALTHCHECK` with `node -e` and the built-in `fetch` against `/health` (api) or the metrics listener (worker) | Slim images may not have `curl` |
| No secrets in any layer: `.dockerignore` excludes `.env`, and config arrives as env at run time | gitleaks scans the repo, not images |
| `NODE_ENV=production` | Config refuses the `change-me` token outside development (section 13) |
| (REQ-091): base image `node:<.node-version>-slim` or a distroless Node image, pinned by digest | Smaller attack surface; the same bytes on every build |
| Compose runs api and worker with `read_only: true` (plus a `tmpfs` for `/tmp` if needed), `cap_drop: [ALL]` and `init: true` | Nothing can write the image filesystem or use Linux capabilities; `init` passes signals to Node and reaps children |

The kill drill targets the container directly: `docker kill --signal=KILL relay-worker-1`. With `init: true`, a plain `docker compose stop` still delivers SIGTERM to Node, so the drain runs.

**Migrations before start (REQ-067).** Goal: the schema is migrated before any new api or worker process starts, and the previous image still runs on it.

1. A one-shot `migrate` service in compose runs node-pg-migrate `up` against `DATABASE_URL`, then exits.
2. `api` and `worker` declare `depends_on` with `migrate: condition: service_completed_successfully` and `postgres: condition: service_healthy`.
3. Every migration is expand/contract: a release only adds (a table, a nullable column, an index). Code stops using a column first; the drop ships in a later release.
4. Forward-only, as the "Migration policy" lean says (section 17). A bad migration is fixed with a new one, never a down migration.
5. Each migration file starts with `SET lock_timeout = '5s';`, so a migration that needs a lock a worker holds fails fast instead of queueing every later query behind it. Rerun it after the worker releases (RUNBOOK).
6. node-pg-migrate's advisory lock stays on. Never pass `--no-lock`.
7. CI migrates an empty database, then runs `up` again and expects no change (REQ-067; `migrate-and-seed.int.test.ts` in `pnpm test`). Migrations never run at app boot, so two processes never race to migrate.

Edge cases:

- If `migrate` fails, then api and worker don't start, because compose waits for it to succeed.
- If two `migrate` runs start at once, then only one applies, because node-pg-migrate takes a lock by default.
- If a release has to drop or rename something, then it's split across two releases, because the previous image, which is the rollback target, still reads the old column.

**Liveness and readiness.** `/health` is liveness (REQ-046): no database check, no data, and it's what the image's `HEALTHCHECK` calls. `/ready` is a separate route (REQ-069). It runs `SELECT 1` with a 1 s timeout and returns 200, or 503 `database_unavailable` in the contract error shape, with no auth and no data. It returns 503 `draining` instead once the api starts draining (13.1.4). The contract fixes only the routes the smoke test uses and leaves the rest to us, so an extra ops route fits. Readiness data never goes on `/health`, because REQ-046 keeps it liveness only.

Who uses which: the image `HEALTHCHECK` stays on `/health`, so a database blip never marks the process dead. Compose overrides the api's healthcheck with `/ready`, so `docker compose up --wait`, the pack-verification job and the demo script start only once the api can serve. Compose doesn't restart an unhealthy container, so the override can't cause a restart loop.

**Probes, drain and migrate on any orchestrator (REQ-270).** The pieces a Kubernetes or Nomad deployment maps onto already exist: liveness is `/health` (api) and the worker's metrics-listener `/health`, which a probe from outside the container reaches only with `METRICS_HOST` off loopback (compose sets `0.0.0.0`); readiness is the api's `/ready`, which also turns 503 while draining; SIGTERM drains both processes (13.1.4); and the one-shot `migrate` step is the pre-start job. The worker serves no traffic, so it needs no readiness probe. Every third-party image in compose and every Dockerfile base is pinned by tag and digest, and tests hold that. Postgres failover requires synchronous replication and a `DATABASE_URL` that follows the primary; PgBouncer works in transaction mode with `migrate` bypassing it. The lease fence checks the owner as well as the version, so a claim lost in a failover can't let two worker processes hold one run; the cases it can't catch are why asynchronous failover is unsupported (RUNBOOK "Postgres failover and PgBouncer", D-414). The second deploy target is the Helm chart in `deploy/helm/relay` (D-415): those probes, the drain under matching grace periods, the migrate step as a pre-install and pre-upgrade hook Job, digest-pinned images, hardened pods, and optional KEDA scaling of workers on held plus due jobs (RUNBOOK "Kubernetes (Helm)").

**Shutdown order.** Worker: the drain in 13.1.4. Api: `fastify.close()`, then the pool, then the OTel SDK.

**Config validation at boot** is in section 13: a container with a bad or missing variable exits at once naming it, so `docker compose logs` shows the cause (REQ-070).

**Release.** The process is in [PLAYBOOK.md section 11](../PLAYBOOK.md#11-dependencies-ci-versions-and-tags): every PR adds a `CHANGELOG.md` line under `[Unreleased]`, George moves it under the version at tag time, and only George creates SemVer tags, never on red CI. `v1.0-graded` is the grade gate, and its checklist is the PLAYBOOK's v1.0 readiness checklist.

**Release automation (REQ-271, D-1705).** `.github/workflows/release.yml` runs on a `v*` tag, or by hand. It builds the api, worker and Prism-lite images from their Dockerfiles and pushes each to GHCR as `ghcr.io/geopjinfo/relay-<image>`, tagged with the version and `sha-<commit>`. Each image has a BuildKit SBOM and max-mode provenance attached, a keyless cosign signature on its digest, and a GitHub build attestation. Only a SemVer tag on a commit that is on main pushes; a manual run only builds. Pull requests never start it. A release is still a tag on a green commit plus the checklist, and only George tags.

**Environment promotion.** A tag is the only thing promoted to the demo environment. Demo config differs from local only in env (`AI_PROVIDER`, the token, URLs), never in code. There's no staging environment. Trigger for one: anyone else depending on the demo URL.

Rollback. Goal: get back to the last good tag without losing runs.

1. Find the last good tag (`git tag --list 'v*'`) and read its `CHANGELOG.md` entry.
2. Stop the worker with `docker compose stop worker`, which sends SIGTERM, so it drains and releases its leases.
3. Check out the tag and rebuild: `docker compose up -d --build api worker`. Don't run any down migration: the schema stays expanded and the old image runs on it.
4. Run `pnpm verify:smoke`, and check that a run that was in flight resumes.
5. George records the rollback in `CHANGELOG.md`.

Edge cases:

- If the bad release already ran a contract step (a drop), then the previous image can't run on the schema, because it still reads that column. That's why drops wait a release. The way back then is a restore from the base backup taken before the upgrade (`pnpm db:pitr base`, section 7, Point-in-time recovery), which the rollback drill proves against the `v1.0-graded` tag; runs started after it are lost.
- If runs started on the bad release, then they resume on the old one from their snapshots, because the snapshot is what a run executes (REQ-004).

#### 13.1.7 Security practices

The controls are in section 11 and the console's in 5.5 and 5.10. This table maps them to the [OWASP API Security Top 10 (2023)](https://owasp.org/API-Security/editions/2023/en/0x11-t10/) so gaps are visible.

| Risk | Relay surface | Control | Gap |
|---|---|---|---|
| API1 Broken object level authorization | Every workflow, run and approval by id | Single tenant with one demo token for every persona, as the contract allows. Any token holder can read any object; random ids aren't a control | Accepted and stated. Per-object checks come with role separation (Good To Have) |
| API2 Broken authentication | Bearer token on platform routes, `X-Relay-Secret` on `/hooks` | sha256 + `timingSafeEqual` helper, distinct 401/403 codes, `change-me` refused outside development, console token in `sessionStorage` (11, 5.5) | No limit on failed attempts; with a 32-byte token (REQ-079) guessing is out of reach. Under production, `/hooks` is rate limited per address and per workflow (REQ-260, D-302) |
| API3 Broken object property level authorization (mass assignment, oversharing) | Request bodies we own; every response | Zod `.strict()` objects on owned bodies, so unknown keys are rejected ([CODING_STANDARDS.md section 7](../CODING_STANDARDS.md#7-validation)). Trigger `input` and webhook bodies stay arbitrary JSON, as the contract needs, and are only ever data (D-008). Response mappers pick fields and redact secrets (REQ-045) | Unknown keys inside a node's `params` (section 17) |
| API4 Unrestricted resource consumption | Bodies, runs, model calls, lists | 1 MiB body limit (11), step cap and its ceiling (9g), a timeout on every call, capped attempts, `max_tokens`, the upstream response cap, list `limit` maximum 200 (all in 13.1.9) | Under production, `/hooks` and API keys are rate limited in Postgres (REQ-260, D-302) and queue admission refuses new runs above `RELAY_MAX_READY_JOBS` (REQ-261, D-400); graded has neither. Token and wall-clock caps are Good To Have (REQ-103) |
| API5 Broken function level authorization | Build, operate and approve routes | One token covers all three roles, stated (section 11). The MCP server add-on holds a REQ-212 API key scoped to `workflows:read`, `runs:read` and `runs:write`, which the api refuses on approval routes (D-1591) | Role separation is Good To Have |
| API6 Unrestricted access to sensitive business flows | Refunds and replacements through `order_action` | Database gate (D-006) with the most-recent-gate binding (9d), tested by the adversarial corpus | None |
| API7 Server-side request forgery | `http_request` URLs | Authors are trusted (one token). URLs and targets come from the definition, never from model output (11) | Host allowlist with address-range rules designed and deferred; it must allow `localhost:9210` (section 11). Templated URL values are percent-encoded (D-059). The client never follows redirects |
| API8 Security misconfiguration | Response headers, error bodies, `/docs`, `/metrics`, compose ports | No stack traces or inputs in error bodies, `/docs` carries no data, `/metrics` off the public port (11), security headers and a CSP for `/console/` (5.9), compose ports on loopback only (section 13) | None known |
| API9 Improper inventory management | The route list | OpenAPI at `/docs` lists every route, the disabled compile route included (REQ-047). Add-ons off by default | None |
| API10 Unsafe consumption of APIs | Mock world responses, model output | Zod on the upstream fields we read, Ajv 2020-12 with enums on AI output (D-007), timeouts on every call. Upstream data never becomes a URL, a target or an approval | The upstream response cap fails the step with `response_too_large` (section 6); redirects are never followed. `http_request` has no SSRF deny list: a definition author can point it at any URL (README, Known limitations) |
| Injection (not in the 2023 list; it was API8 in 2019) | Templates, SQL, prompts, logs | Path-only templates in one pass with `Object.hasOwn` (D-008, REQ-062). SQL only through Kysely parameters, `sql.raw` banned. Prompt injection can't open the gate or pick a target, proved by the triage corpus ([addons.md section 1](addons.md#1-support-triage-injection-corpus-req-110)). pino writes values as escaped JSON | None |

**OWASP Top 10 for LLM applications (2025).** Relay's AI surface is the `ai` node and, as an add-on, the NL compiler.

| Risk | Status | Control or gap |
|---|---|---|
| LLM01 Prompt injection | Covered | Gate as data (D-006), enum-only branching, targets from the definition, the triage corpus with `injection_echo` |
| LLM02 Sensitive information disclosure | Reduced | Personal data in prompts goes to the provider on `direct` and `prism` (section 7, Data governance; README known limitations). A definition's `redaction` block masks listed paths and email, phone and card patterns in an `ai` prompt's values before it is stored or sent, by default for new production workflows (REQ-571, D-1250) |
| LLM03 Supply chain | Partial | Model provenance: record requested and returned model, and require a dated snapshot id for `direct` (section 6, REQ-079) |
| LLM04 Data and model poisoning | Not applicable | No training or fine-tuning. A poisoned policy text is a corpus case (REQ-111) |
| LLM05 Improper output handling | Covered | Ajv, React escaping, no markdown rendering, path-only templates |
| LLM06 Excessive agency | Covered | No tools inside `ai` steps; the production-only agent node (REQ-286) calls only listed tools; an HTTP write tool needs an approval per call unless its author sets `approval: none`, and an MCP tool the connection's admin hasn't marked read-only always needs one (REQ-470); sensitive actions are gated. The MCP server add-on exposes run tools to outside models but no approval tool, and its token can't approve (D-043) |
| LLM07 System prompt leakage | Rule | No secret or internal URL in any prompt; the wrapper is public by design (section 6) |
| LLM08 Vector and embedding weaknesses | Not applicable | No retrieval; the semantic cache is cut (addons.md section 3) |
| LLM09 Misinformation | Partial | A model `summary` can reach `#support` unreviewed; recorded and discussed in the report (REQ-113). Compiler output is validated |
| LLM10 Unbounded consumption | Built | `max_tokens` per call, bounded attempts (at most 12 model calls per step and 24 upstream through Prism-lite with `HTTP_MAX_RETRIES=5`, D-012), token cap REQ-103 (Good To Have) |

**Authorization model (designed, deferred).** One token covers every persona, which the contract allows, so BOLA and BFLA (API1, API5) don't apply while there's one tenant and one role. The Good To Have role split would look like this:

| Route group | Builder | Operator | Approver |
|---|---|---|---|
| `POST /workflows`, updates, publish, compile | yes | no | no |
| `POST /workflows/{id}/trigger` | yes | yes | no |
| `GET /workflows...`, `GET /runs...` | yes | yes | yes |
| `POST /runs/{id}/cancel` | no | yes | no |
| `GET /approvals`, approve, reject | no | no | yes |

With roles, `decided_by` becomes the approver's identity and per-object checks come with tenants. Deferred: roles are Good To Have. Trigger: a second real user.

**Secrets lifecycle (designed, deferred).** The demo token and `AI_API_KEY` rotate by changing env and restarting; nothing stores them. A webhook secret lives in the definition (section 17 lean), so how it rotates depends on D-024 (editing a published workflow, section 17). Under D-024, rotation is an edit plus a republish on the same workflow id: `PUT` with the new secret moves the workflow to `draft`, `publish` freezes it again, and the webhook URL `/hooks/{workflowId}` doesn't change. Between the two calls the workflow is a draft, so webhooks get 409 `workflow_not_published` for that moment; callers retry. Old runs keep their snapshot, and no secret is needed after the trigger. A new workflow with a new id would change the webhook URL every caller uses, so it's a migration of callers, not a rotation. Rotation by a separate secret column would conflict with the "keep the secret in the definition" lean and needs its own D-entry. Trigger: a webhook secret that someone outside the project knows.

**Supply chain (proposal, needs George's OK).** Mapped to NIST SSDF PS.3 and PW.4 and the OpenSSF Scorecard checks Pinned-Dependencies, Dependency-Update-Tool and Token-Permissions (CI already has `contents: read`).

- `pnpm-lock.yaml` is committed with the scaffolding PR. CI already installs with `pnpm install --frozen-lockfile`.
- Exact pins, as the dependency request already does, plus `save-exact=true` in an `.npmrc` so `pnpm add` keeps it that way.
- `pnpm audit --prod --audit-level high` as a CI step (built in, no new tool). It's a CI change.
- Dependabot for npm and GitHub Actions (`.github/dependabot.yml`, D-1734): one grouped PR per ecosystem on the first of the month, at most 2 open each, only for releases public for 7 days. Every bump is still a PR that goes through review and the merge gate; nothing auto-merges.
- `pnpm.onlyBuiltDependencies` in the root `package.json` lists the packages allowed to run install scripts: only `esbuild` (REQ-205). The others with one (`protobufjs`, a version notice; `ssh2` and `cpu-features`, optional native builds testcontainers never needs here) are skipped. pnpm 9 runs every package's install scripts unless told otherwise. pnpm 10 blocks them by default and adds `minimumReleaseAge`; that upgrade is a separate request, since PROJECT_PROFILE.md pins pnpm 9.
- GitHub Actions pinned to full commit SHAs, and every image pinned (section 13).
- **SBOM (REQ-271).** BuildKit's SPDX SBOM of each release image, scanned from the image's own files, so it lists what ships rather than the whole lockfile. The console's bundled JavaScript inside the api image is one file to the scanner, so its frontend packages don't appear. It is attached to the image in the registry, with no new tool in the repo.
- **Signed images and provenance (REQ-271).** Tag builds carry max-mode BuildKit provenance and a GitHub artifact attestation, which meets SLSA Build L2. The digest is signed keyless with cosign through the workflow's OIDC identity. The RUNBOOK's "Verifying a release image" checks all three before a pull.
- **Image scanning and SAST (REQ-271, D-1706).** A pinned trivy image scans the api and worker images in every `ci:local` run and nightly, failing on HIGH or CRITICAL findings that have a fix. An accepted one goes in `ops/security/trivy-ignore.txt` with a reason and a date. The runtime images drop npm, which the service never runs and which carried most of the base image's findings. CodeQL's `security-extended` queries run weekly and by hand.
- **Scorecard (deferred).** Run `ossf/scorecard-action` once the repo is public, which the deliverables require anyway. Until then, the checklist above stands in.

**ASVS self-assessment (deferred to the gate).** Target OWASP ASVS 5.0 Level 1 across the board and Level 2 for the chapters Relay's risk sits in: input validation and injection, authentication of the platform token and webhook secret, secrets management, logging without sensitive data, and API and web service controls. Done once as a table at the `v1.0-graded` gate. Full Level 2 is in "Deliberately not built" (section 18).

#### 13.1.8 API conventions and compatibility

The contract fixes routes, the definition shape and the error shape, and leaves the rest to us ([API_CONTRACT.md](../../pack/docs/API_CONTRACT.md), "everything else ... is yours to design and document"). These are the rules for the rest. Status: pagination, the error catalogue and the OpenAPI snapshot are decided (REQ-077, REQ-085; [D-135](../../DECISIONS.md), [D-137](../../DECISIONS.md)); the rest follows REQ-081.

**Compatibility, not URL versioning.** No `/v1` prefix: it would break the fixed routes. Changes are additive only: new fields, new optional query params, new routes. Removing or renaming a field, or changing a status code, needs a D-entry and a `Changed` entry in CHANGELOG.md. Trigger to revisit: a second client besides the console.

**Deprecation.** Nothing is deprecated today. A deprecated route or field would get a `Deprecation` response header (RFC 9745) and a `Sunset` date (RFC 8594), stay for at least one tagged release, and be listed in CHANGELOG.md.

**Errors.** Always the contract shape, `{"error": {"message", "code"}}`. We don't adopt RFC 9457 `application/problem+json`, because it conflicts with that shape. Publish validation may add an optional `error.details` array, so every problem in a definition comes back at once (the contract allows extra fields); `error.code` stays the first problem's code, so smoke [3] and REQ-003 still see a distinct code.

**Error catalogue.** Generated from `apps/api/src/controllers/error-map.ts` into the OpenAPI description at `/docs` ([D-135](../../DECISIONS.md)); a contract test checks that every code in the contract's union has a status and a row (REQ-085). The code is the source; this table adds each code's owner, and lists the codes not built yet (`forbidden_route`, `rate_limited`, `queue_full`). "Proposed name" marks codes no doc has named yet.

| `error.code` | Status | Owner | Note |
|---|---|---|---|
| `unauthorized` | 401 | REQ-025 | Missing or wrong Bearer token |
| `forbidden` | 403 | REQ-212 | A valid API key without the route's scope, on a route keys can't call, or from a workspace this api doesn't serve yet (production profile only) |
| `forbidden_route` (add-on, not built) | 403 | REQ-136 | Was for the run-scoped MCP token, superseded by a scoped API key (D-1591); no route returns it |
| `webhook_secret_missing`, `webhook_secret_invalid` | 401, 403 | REQ-005 | Missing or empty header 401, wrong secret 403 (D-094) |
| `not_found` | 404 | REQ-024 | Unknown workflow, run or approval id |
| `invalid_node_type` | 422 | REQ-003 | D-051 |
| The other publish codes: `missing_required_param`, `unknown_param`, `invalid_param_type`, `invalid_enum_value`, `invalid_edge`, `duplicate_node_id`, `dangling_reference`, `dangling_entry`, `invalid_trigger_type`, `missing_trigger_config`, `unknown_trigger_config`, `invalid_cron` | 422 | REQ-003 | D-051, all listed in `error.details` |
| `invalid_output_schema` | 422 | REQ-003 | D-054 |
| `invalid_template` (and `dangling_reference` for a template naming an unknown node) | 422 | REQ-140 | D-261: a template that isn't a path under `trigger.body` or `nodes.<id>.output` |
| `invalid_secret_ref` | 422 | REQ-223 | Publish with `RELAY_SECRETS` on: a `{"$secret": "NAME"}` reference malformed or outside `http_request` headers and body (D-311) |
| `webhook_signature_missing`, `webhook_signature_invalid` | 401, 403 | REQ-224 | A signed hook without the three headers 401; a bad or stale signature 403 (D-312) |
| `secret_missing` | 422 | REQ-223 | Trigger: a referenced secret has no active version to pin (D-311) |
| `invalid_request` | 400 | REQ-071 | Unknown key in a strict body, bad params or query, a NUL (D-093) |
| `payload_too_large` | 413 | REQ-071, REQ-269 | Body over the route's limit: 1 MiB on the pack routes, less on some production routes |
| `unsupported_media_type` | 415 | REQ-071 | A body that isn't `application/json` |
| `limit` over the maximum (`invalid_request`) | 400 | REQ-077 | |
| `workflow_not_published` | 409 | REQ-002 | Trigger of a draft (D-094) |
| `workflow_already_exists` | 409 | REQ-002 | Create with a taken id (D-093) |
| `workflow_changed` | 409 | REQ-002 | An edit landed during publish or trigger; retry (D-093, D-094) |
| `approval_already_decided` | 409 | REQ-016 | |
| `run_already_terminal` | 409 | REQ-043 | |
| `run_not_finished` | 409 | REQ-230 | Re-run of a run that hasn't finished (D-326) |
| `bulk_action_active` | 409 | REQ-232 | Bulk action while another of the workspace is queued or running (D-327) |
| `bulk_count_changed` | 409 | REQ-232 | Bulk action whose filter no longer matches `expected_count` runs (D-327) |
| `webhook_limit_reached` | 409 | REQ-237 | A 21st webhook endpoint in one workspace (D-339) |
| `delivery_in_flight` | 409 | REQ-237 | Redeliver while a worker holds the delivery's lease (D-340) |
| Rate limited (proposed name `rate_limited`) | 429 | Section 11 | Only if the `/hooks` limit is adopted |
| `database_unavailable` | 503 | REQ-069 | Postgres down or paused (client timeout), or the pool exhausted |
| `secrets_unavailable` | 503 | REQ-223 | The workspace key can't be unwrapped or wrapped: KEK not configured or key service down (D-310) |
| `draining` | 503 | REQ-073 | `/ready` once the api has started its graceful shutdown |
| `database_busy` | 503 | REQ-074 | `lock_timeout` on `lockForUpdate`; `Retry-After: 1` |
| `queue_full` | 503 | REQ-261 | Trigger, webhook or re-run while the due backlog is at `RELAY_MAX_READY_JOBS`; `Retry-After: 30` (D-400) |
| `internal_error` | 500 | REQ-024 | Anything unexpected, logged once |

Run and step codes (in `runs.error` and `steps.error`, not HTTP statuses): `max_steps_exceeded`, `max_reclaims_exceeded`, `approval_required`, `approval_rejected`, `cancelled`, `template_unresolved`, `ai_output_invalid`, `snapshot_mismatch`, `response_too_large`, `upstream_invalid_response`, `invalid_comparison`, `invalid_url`, `invalid_request`, `destination_blocked` (REQ-268), `secret_revoked` and `secret_unavailable` (REQ-223, D-311), `connection_disabled` and `connection_unusable` (REQ-460, D-1272), `connection_token_failed` (REQ-466, D-1343), `connection_consent_required` (REQ-466, D-1345), `code_error` (REQ-497, D-954), `no_route_matched` and `invalid_routing` (REQ-623, D-1150), `wait_timed_out` (REQ-284, D-1190), `ai_input_flagged` (REQ-499, D-1195), `ai_model_not_allowed` (REQ-289, D-1505), `invalid_email`, `recipient_not_allowed` and `email_unavailable` (REQ-626, D-1202), `invalid_attachment` (REQ-463, D-1342), `operation_unavailable`, `invalid_params` and `output_mismatch` (REQ-494, D-1514), and the client codes `upstream_timeout`, `upstream_network`, `upstream_http`.

**Pagination.** The contract doesn't fix `GET /runs` (only the routes the smoke test calls), and no seed or smoke check reads it, so the shape is ours. Request: `GET /runs?workflowId=<id>&limit=<n>&cursor=<opaque>`, every parameter optional. Response: an object, not a bare array, because the cursor has to travel with the page: `{ "runs": [ { "run_id", "workflow_id", "status", "created_at", "finished_at" } ], "next_cursor": "<opaque>" | null }`. Keyset on `(created_at, id)` descending. `limit` defaults to 50, maximum 200. `next_cursor` is base64url of the last row's `created_at` and `id`, null on the last page; the client passes it back as `cursor`. A cursor that doesn't decode is a 400 `invalid_request`. The console's run history (REQ-030) reads `runs` and shows a "Load more" button while `next_cursor` isn't null. Stable under inserts, unlike offsets. `GET /approvals?status=pending` gets the same parameters if it ever needs them; for v1.0 it stays a plain list (13.1.5). The index is `runs (created_at desc, id desc)` (D-171). The cursor's `created_at` keeps microseconds (D-170). Documented in the OpenAPI description. v2 adds filters on the same keyset: `status`, `trigger`, `errorCode`, `createdFrom`/`createdTo` and `idPrefix`, each on its own index ([D-305](../../DECISIONS.md), REQ-225). `GET /approvals` and `GET /workflows` page only when the caller sends `limit` or `cursor`, answering `{ approvals | workflows, next_cursor }`; without them they answer the v1 list ([D-306](../../DECISIONS.md)). Run list rows also carry `workflow_name` and `duration_ms`; run detail takes `?steps=summary` to leave out step payloads, which `GET /runs/{runId}/steps/{stepSeq}` returns for one step, and `GET /approvals/{approvalId}` reads one approval ([D-307](../../DECISIONS.md), REQ-227). `GET /stats` serves the overview from four aggregate queries in a read-only transaction over at most 31 days of `runs_created_id_idx` ([D-309](../../DECISIONS.md), REQ-226). Under production, `GET /stats/workflows` gives the same window per workflow, one row for each with a run in it, so the workflows list shows its last 24 hours in one call ([D-410](../../DECISIONS.md), REQ-250).

**Inbound idempotency.** Webhooks are never deduplicated: EG's "webhook replay" check needs two runs from two identical POSTs, and signed webhooks with timestamps aren't adopted either, because the contract fixes `X-Relay-Secret` as the webhook auth. An opt-in `Idempotency-Key` on the manual trigger only is designed and deferred (13.1.3). Approve, reject and cancel are already idempotent in effect through their conditional updates.

**Times and durations (REQ-081).** Every timestamp leaves the API as RFC 3339 in UTC with a `Z` (`2026-11-26T10:15:00.123Z`). Durations are integer milliseconds in fields ending `_ms` (`duration_ms`). The console shows local time with the UTC value on hover. A `schedule` trigger's `cron` (accepted, never fired) is read as UTC.

#### 13.1.9 Consumption bounds

Every limit in one place, so API4 and LLM10 have a single answer. Each links to where it's designed.

| Bound | Value | Where | Status |
|---|---|---|---|
| Request body | 1 MiB on the pack routes; under production 8 KiB (`SMALL_BODY_BYTES`) on small-body routes and 1 KiB on empty-body ones; 413 over it | Section 11, REQ-071, REQ-269 | Built |
| List page size | `limit` default 50, maximum 200 | 13.1.8, REQ-077 | Built |
| Steps per run | `min(limits.max_steps, engine ceiling)` | 9g, REQ-019, REQ-058 | Built, ceiling 1000 (D-082) |
| Attempts per step | `HTTP_MAX_RETRIES + 1`, so 6 | 9b, REQ-054 | Decided (D-012) |
| Model calls per `ai` attempt | 2 (first call plus one repair) | 9e, D-007 | Decided |
| Tokens per model call | `AI_MAX_TOKENS` | Section 6, REQ-075 | Built |
| Time per run | `limits.timeout_seconds` from the run's start; past it the api's limits sweeper cancels the run with `run_timeout` through the cancel path, so a leased run ends at its next checkpoint | REQ-103, REQ-234, D-381 | Built behind `RELAY_ENFORCE_LIMITS` (production, on by default since D-408) |
| Time queued | `RELAY_QUEUE_TTL_SECONDS` (86,400) from creation for a run never started; then `queue_ttl_expired` | REQ-234, D-381 | Built behind `RELAY_ENFORCE_LIMITS` |
| Tokens per run | `limits.max_ai_tokens`; past it an `ai` step fails `ai_token_cap` before its next call, so a run passes it by at most one call | REQ-103, REQ-234, D-380 | Built behind `RELAY_ENFORCE_LIMITS` (production, on by default since D-408) |
| Upstream response body | `UPSTREAM_MAX_RESPONSE_BYTES`, 1 MiB; fails `response_too_large` | Section 6, REQ-076 | Built |
| Time per outbound call | `HTTP_TIMEOUT_MS`, `AI_TIMEOUT_MS` | Section 10 | Decided |
| Time per statement, idle transaction, api lock wait | 5 s, 15 s, 2 s | 13.1.2, REQ-074 | Built |
| Reclaims per run | 10 | 9g, REQ-058, REQ-072 | Built |
| Ready jobs | `RELAY_MAX_READY_JOBS` (10,000) due ready jobs; a new run past it is 503 `queue_full` | 13.1.4, REQ-261, D-400 | Built behind `RELAY_QUEUE_ADMISSION` (production, on by default) |
| Webhook request rate | `RELAY_RATE_HOOK_IP` (300) per address and `RELAY_RATE_HOOK_WORKFLOW` (600) accepted per workflow, per `RELAY_RATE_WINDOW_SECONDS` (60) | Section 11, REQ-260 | Built behind `RELAY_RATE_LIMITS` (production, on by default) |
| API key request rate | `RELAY_RATE_API_KEY` (600) per key per window | Section 11, REQ-260 | Built behind `RELAY_RATE_LIMITS` |
| Signed-in request rate (multi mode) | `RELAY_RATE_SESSION` (1200) per user per window, all their sessions together | Section 11, REQ-787 | Built behind `RELAY_RATE_LIMITS`, `RELAY_TENANCY=multi` only |
| Org request rate (multi mode) | The org plan's `requests_per_window`, else `RELAY_RATE_ORG` (6000), per org per window, its keys and members together; a key's limit defaults to the plan's `api_key_requests_per_window` | Section 11, REQ-756 | Built behind `RELAY_RATE_LIMITS`, `RELAY_TENANCY=multi` only |
| Sign-in attempts | `RELAY_LOGIN_MAX_ATTEMPTS` (10) per account per `RELAY_LOGIN_WINDOW_MINUTES` (15); 5 failures lock it for 15 minutes | Section 11, REQ-216 | Built behind `RELAY_LOCAL_LOGIN` |
| OpenAPI spec import | 32 MiB route body, 16 Mi characters of spec; a spec URL fetch: 16 MiB, 15 s, no redirects, 2 at once per process; 1 import per api process (429 past it), 15 s and a 192 MB heap for the import thread; the importer's own caps (16 MB JSON, 5 MB YAML, 2,000 operations, 24 MB output), measured in E-023 | REQ-493, REQ-496, D-1290, D-1293, D-1297 | Built behind `RELAY_OPENAPI_IMPORT` (production) |

## 14. Add-ons

The add-ons come after the `v1.0-graded` gate, in D-011 order with the MCP server added fourth by D-043, and each has its own section in [addons.md](addons.md): architecture, interfaces, storage, tests and eval, flag, risks, and what's cut.

| Add-on | Lives in | Plugs in through | Off by default via |
|---|---|---|---|
| 1. Support-triage injection corpus (REQ-110) | `examples/support-triage`, `test/adversarial` | The normal webhook on `wf_support_triage`; `FakeAiProvider` modes; real-model eval with `AI_PROVIDER=direct` | Not loaded by core; tests run in `pnpm test` on the fake |
| 2. NL workflow compiler (REQ-101) | `packages/nl-compiler` + one api route | `AiProvider` and the publish validator as referee; the compiler is pure. Route -> controller -> `CompileService`, which calls the compiler and writes the draft through `WorkflowRepository`, the same method `POST /workflows` uses | `NL_COMPILER_ENABLED=false` |
| 3. Prism-lite gateway (REQ-120) | `apps/prism-lite`, its own service and `prism` schema (D-235) | `AI_PROVIDER=prism` changes only the provider's base URL and key | `--profile addons`, `AI_PROVIDER=mock` |
| 4. Relay MCP server (REQ-130, REQ-471) | `apps/mcp-server`, a stdio process | MCP clients call four public API routes through it with a REQ-212 API key scoped to `workflows:read`, `runs:read` and `runs:write`, which the api refuses on approval routes (D-043, D-1591) | Not in compose; nothing runs until an MCP client starts it |

```mermaid
flowchart LR
  corpus[examples/support-triage<br/>test/adversarial] -->|POST /hooks| api
  compiler[NL compiler] -->|validate| validator[[engine: validate]]
  api -->|POST /workflows/compile, flag on: CompileService| compiler
  api -->|CompileService: WorkflowRepository creates draft| db[[packages/db]]
  worker --> engine[[engine]]
  engine -->|AiProvider| ai{AI_PROVIDER}
  ai -->|mock| mockllm[mock LLM :9001]
  ai -->|direct| real[real model]
  ai -->|prism| prism[Prism-lite :8090]
  mcpclient[MCP client] -->|stdio| mcpserver[apps/mcp-server]
  mcpserver -->|4 allowed routes| api
```

None of them change engine semantics: the gate, cap, key scheme, status set and AI retry rule are the same with every add-on on or off. Retries stay Relay's: Prism-lite makes one pass over its fallback chain and never retries on its own, so one Relay attempt is a bounded number of upstream calls.

## 15. Technology and dependencies (full scope)

Versions were approved by George on 2026-11-26 (D-040) and are pinned exactly on first install. "TBD" means not chosen. Status: **approved** (in the approved request), **conditional** (approved and pinned, installed only when its trigger is met), **add-on** (after the `v1.0-graded` gate, not installed at M0), **not requested**, **provided** (in the repo or pack), **pending merge** (on an unmerged branch), **built-in** (no package).

### Root dev tooling

| Package or tool | Version | Purpose | Status |
|---|---|---|---|
| Node.js | 26.14.0 (26 LTS) | Runtime | approved; `.node-version` and `engines` in package.json pin it exactly (D-038); moved from 22.23.5 by REQ-277 (D-1707) |
| pnpm | 9.15.0 | Workspaces | provided (`packageManager`) |
| typescript | 6.0.3 | Compiler | approved |
| @types/node | 26.6.11 | Node types | approved; follows the runtime major (D-1707) |
| tsx | 4.23.15 | Run TS in dev and scripts, watch mode | approved |
| vitest | 5.1.2 | Test runner, all workspaces | approved |
| @vitest/coverage-v8 | 5.1.2 | Coverage; must equal the vitest version | approved |
| vite | 8.3.8 | Required peer of vitest; same pin as the console | approved |
| eslint | 10.15.0 | Lint | approved |
| @eslint/js | 10.0.1 | Base rules | approved |
| typescript-eslint | 8.74.0 | TS rules | approved |
| eslint-plugin-react-hooks | 7.1.1 | Hooks rules for console files | approved |
| globals | 17.14.0 | Browser and Node globals in the flat config | approved |
| prettier | 3.10.1 | Format | approved |

### packages/db

| Package | Version | Purpose | Status |
|---|---|---|---|
| pg | 8.23.1 | Driver, also `LISTEN/NOTIFY` if used | approved |
| @types/pg | 8.23.1 | Types | approved |
| kysely | 0.29.9 | Typed SQL builder | approved |
| node-pg-migrate | 9.0.0 | Plain SQL migrations | approved |
| @testcontainers/postgresql | 12.2.2 (dev) | Real Postgres in integration tests | approved |
| zod | 4.6.7 | Parse JSON columns on read | approved |

### packages/clients

| Package | Version | Purpose | Status |
|---|---|---|---|
| undici | 8.13.1 | HTTP client, `AbortSignal.timeout`, `MockAgent` for unit tests | approved (here, not in packages/engine, per [CODING_STANDARDS.md](../CODING_STANDARDS.md)) |
| nodemailer | 10.6.0 | SMTP transport for `send_email` (REQ-627) | approved by George ([D-1203](../../DECISIONS.md)) |
| @sentry/core | 11.24.0 | Sentry server client, envelope and stack parsing for error reports (REQ-474); brings @sentry/conventions 0.37.0 | approved under George's delegation ([D-1771](../../DECISIONS.md)) |
| zod | 4.6.7 | Parse the upstream response fields we read | approved |

### packages/contract

| Package | Version | Purpose | Status |
|---|---|---|---|
| zod | 4.6.7 | Request and response schemas, error shape (5.4) | approved |

### packages/sdk

| Package | Version | Purpose | Status |
|---|---|---|---|
| openapi-fetch | 0.17.0 | Typed `fetch` wrapper over the generated `paths` (REQ-228); its one dependency is types only | approved by George ([D-320](../../DECISIONS.md)) |
| openapi-typescript | 7.13.0 (dev) | Generates `src/generated/api.ts` from `apps/api/openapi.production.json` in a test | approved by George ([D-320](../../DECISIONS.md)) |

The definition builder (`src/definition`, REQ-503, [D-1593](../../DECISIONS.md)) adds no dependency: its output type is the generated `POST /workflows` body, and `checkDefinition` calls `/workflows/validate` through the same client.

### packages/engine

| Package | Version | Purpose | Status |
|---|---|---|---|
| ajv | 8.20.0 | JSON Schema 2020-12 for AI output | approved |
| ajv-formats | 3.0.1 | `email`, `date-time` | approved |
| zod | 4.6.7 | Definition parsing | approved |
| fast-check | 4.11.0 (dev) | Property tests (section 13, test strategy) | approved |

### apps/cli

| Package | Version | Purpose | Status |
|---|---|---|---|
| @relay/sdk, @relay/contract | workspace | The typed client, and the definition schema `validate` checks a file against first (REQ-228) | approved |
| zod | 4.6.7 | `RELAY_URL` and `RELAY_TOKEN` config | approved |

### apps/api

| Package | Version | Purpose | Status |
|---|---|---|---|
| fastify | 5.12.8 | HTTP server, `inject()` for route tests | approved |
| fastify-type-provider-zod | 7.0.0 | Zod route schemas and OpenAPI | approved |
| openapi-types | 12.1.3 | Required peer of fastify-type-provider-zod | approved |
| zod | 4.6.7 | `config.ts` env schema, route schemas | approved |
| @fastify/swagger | 9.9.5 | OpenAPI document | approved |
| @fastify/swagger-ui | 6.1.5 | Browsable docs | approved |
| @fastify/static | 10.1.12 | Serve the console build under `/console/` (5.9, option 1). 10.x because @fastify/swagger-ui depends on `^10.1.0`; set `dotfiles: 'ignore'` | approved |
| @fastify/rate-limit | 11.3.0 | Per-IP limit on `POST /hooks/{id}` (section 11) | conditional: installed only if the limit is adopted (section 17) |
| pino | 10.4.0 | Logs | approved |
| prom-client | 15.1.3 | `/metrics` | approved |
| pino-pretty | 13.2.0 (dev) | Readable local logs | approved |

### apps/worker

| Package | Version | Purpose | Status |
|---|---|---|---|
| pino | 10.4.0 | Logs | approved |
| prom-client | 15.1.3 | `/metrics` | approved |
| zod | 4.6.7 | `config.ts` env schema | approved |
| pino-pretty | 13.2.0 (dev) | Local logs | approved |
| `node:http` | built-in | Metrics listener | built-in |
| engine, db, clients | workspace | Execution, mock world and AI clients | workspace |

### apps/console

| Package | Version | Purpose | Status |
|---|---|---|---|
| react, react-dom | 19.3.1 | UI | approved (first used in M2, console) |
| @types/react | 19.3.3 | Types | approved |
| @types/react-dom | 19.3.0 | Types | approved |
| vite | 8.3.8 | Dev server, proxy, build | approved |
| @vitejs/plugin-react | 6.3.0 | JSX, fast refresh | approved |
| @tanstack/react-query | 5.108.4 | Server state, polling, mutations | approved |
| tailwindcss, @tailwindcss/vite | 4.3.5 (dev) | Build-time utility CSS over the brand tokens (REQ-240, ADR-0002) | approved (plan D5) |
| @fontsource-variable/ibm-plex-sans | 5.3.0 | Self-hosted UI font, woff2 | approved (plan D5) |
| @fontsource/ibm-plex-mono | 5.3.0 | Self-hosted mono font 400 and 500, woff2 | approved (plan D5) |
| @base-ui/react | 1.9.0 | Headless primitives (tooltip now; menus, dialogs later) under `CSPProvider disableStyleElements` (REQ-242, D-391) | approved (plan D5) |
| lucide-react | 1.73.0 | Icons, imported only through `components/icons.ts` (REQ-242, D-391) | approved (plan D5) |
| @tanstack/react-router | 1.170.46 | Hash-history routing and typed search params (REQ-243, D-392) | approved (plan D5) |
| @xyflow/react | 12.12.1 | Builder canvas and the read-only graph view, lazy builder chunk only (REQ-249, D-550) | approved (plan D-B) |
| @dagrejs/dagre | 3.1.3 | Top-to-bottom layout for the canvas (REQ-249, D-550) | approved (plan D-B) |
| @testing-library/react | 16.3.3 (dev) | Component tests | approved |
| @testing-library/dom | 10.4.2 (dev) | Required peer of Testing Library | approved |
| @testing-library/user-event | 14.6.13 (dev) | Interactions | approved |
| @testing-library/jest-dom | 8.0.0 (dev) | DOM matchers (`vitest` entry) | approved |
| jsdom | 31.0.1 (dev) | Vitest DOM environment | approved |
| axe-core | 4.14.1 (dev) | Axe check per page (5.6), called directly without an adapter; contrast stays manual under jsdom | approved |
| @playwright/test | TBD | Browser e2e | not requested |

### Observability (api and worker)

| Package | Version | Purpose | Status |
|---|---|---|---|
| @opentelemetry/api | 1.10.0 | Span API | approved |
| @opentelemetry/sdk-node | 0.301.2 | SDK | approved |
| @opentelemetry/exporter-trace-otlp-http | 0.301.2 | OTLP to Jaeger | approved |
| @opentelemetry/auto-instrumentations-node | 0.83.1 | http, undici, pg, pino instrumentation | approved |
| @opentelemetry/core | 3.1.1 | Required peer of auto-instrumentations-node | approved |

### Test tooling

| Package or tool | Version | Purpose | Status |
|---|---|---|---|
| vitest | 5.1.2 | Unit, integration, e2e, adversarial runner | approved |
| @testcontainers/postgresql | 12.2.2 | Integration: SKIP LOCKED, leases, two workers | approved |
| testcontainers (core) | TBD | Only if a test starts a non-Postgres container (mock world in a Python image) | comes in transitively; not requested as a direct dependency |
| undici `MockAgent` | (undici) | HTTP fakes in unit tests | built-in to undici |
| fastify `inject()` | (fastify) | Route tests without a socket | built-in to fastify |
| `node:child_process` | built-in | Kill -9 harness: spawn and `SIGKILL` the worker | built-in |
| Python 3.9+ | provided | `smoke_test.py`, `duplication_check.py`, mocks | provided |
| @vitest/coverage-v8 | 5.1.2 | Coverage reports | approved |
| fast-check | 4.11.0 | Property tests | approved |

### Add-ons

| Area | Package or tool | Version | Purpose | Status |
|---|---|---|---|---|
| examples/support-triage | none (JSON fixtures, pack payloads) | | Corpus runs through the normal API | provided pieces |
| NL compiler | none beyond engine (ajv, zod) and `AiProvider` | same pins as above | Zod 4 `z.toJSONSchema` covers schema export | add-on |
| NL compiler eval | real pinned model | TBD | `pnpm eval:nl` accuracy | not chosen |
| Prism-lite | fastify, pg, node-pg-migrate, zod, pino; Node's own `fetch` upstream | same pins as above | Gateway service, its own migrations (D-235) | add-on, `apps/prism-lite/package.json` |
| Prism-lite | autocannon | TBD | Load test from the plan | not requested; the 50-parallel tests use `Promise.all` |
| Prism-lite | second mock provider (`mock_provider.py --name beta`) | provided | Failover target | provided script |
| apps/mcp-server | @modelcontextprotocol/server | 2.4.0 | MCP server on stdio (spec 2026-07-28), D-045 | add-on |
| apps/mcp-server | @modelcontextprotocol/client (dev) | 2.4.0 | In-memory transport client for the offline tests, D-045 | add-on |
| apps/mcp-server | undici, zod, pino | same pins as above | API client with timeouts, env and argument schemas, stderr logs | add-on, needs its own package.json |

### CI actions (`.github/workflows/ci.yml`)

| Action | Version | Purpose | Status |
|---|---|---|---|
| actions/checkout | v4 | Checkout | in use |
| pnpm/action-setup | v4 | pnpm from `packageManager` | in use |
| actions/setup-node | v4 | Node from `.node-version`, pnpm cache | in use |
| gitleaks/gitleaks-action | v2 | Secret scan | in use |
| Service image postgres | 16 | DB for tests | in use; proposal: exact `16.x` tag |

Proposal: pin each action to its full commit SHA with the tag in a comment (section 13, CI gates). That's a CI change for George.

### Compose services and images

| Service | Image | Status |
|---|---|---|
| postgres | pgvector/pgvector:0.8.7-pg16 (Postgres 16.16, Debian) pinned by digest (D-1662; was postgres:16.16-alpine, D-173) | in use |
| mock-world, mock-llm | python:3.12.16-slim pinned by digest + `pack/scripts` (D-173) | in use |
| jaeger (addons) | jaegertracing/jaeger:2.23.0 pinned by digest (D-173); v1 reached end of support on 2025-12-31 | in use |
| mailpit (email) | axllent/mailpit:v1.33.1 pinned by digest (D-1203) | in use |
| api, worker | node:26.14.0-slim pinned by digest, `apps/<app>/Dockerfile` (D-172, D-1707) | images built; compose services in T-REPO-07 |
| console static (if separate) | TBD | open decision (5.9) |
| prism-lite, mock-llm-beta (addons) | TBD | not yet written |

### Provided pack

Python 3.9+ standard library only, no install: `mock_world.py`, `mock_provider.py`, `smoke_test.py`, `duplication_check.py`, `validate_pack.py`, plus the data files. Status: provided, never edited.

### Gaps: needed by the scope, not in the first dependency request

Each was a **candidate, needs decision**. Rows whose lean starts with **Approved** are in the approved request and pinned in the tables above; the rest still need a decision. The default answer is no new dependency where Node 26 or an existing package covers it.

| Candidate | Needed for | Lean | Why |
|---|---|---|---|
| pino-pretty in apps/worker (dev) | Readable worker logs | **Approved** | pino and prom-client are approved for the worker; this is only a placement note for the worker's package.json |
| @testing-library/react + user-event + jsdom (or happy-dom) | Console component tests | **Approved** (with jest-dom; jsdom chosen) | No built-in way to render React in Vitest |
| @playwright/test | Browser e2e for the console demo flow | Maybe | UI isn't graded; API-level e2e covers behaviour. Worth it if the demo flow keeps breaking |
| msw | API fakes in component tests | No | Injecting a fake `fetch` into the client does the job |
| openapi-typescript | Generated console types | No, if `packages/contract` (5.4) is chosen | Only needed for option B |
| @fastify/static | api serves the console build | **Approved** for compose option 1 (5.9) | Otherwise a separate static image |
| @fastify/cors | Cross-origin console | No | Vite dev proxy and same-origin serving avoid CORS |
| nock | HTTP mocking | No | Doesn't intercept undici; `MockAgent` does |
| testcontainers (core, direct) | Mock world container in integration tests | Maybe | Only if we don't run the mock world as a plain child process |
| @vitest/coverage-v8 | Coverage numbers and the engine floor (section 13, test strategy) | **Approved** | Without it there's no coverage number at all |
| fast-check | Property tests for the resolver, state machine, validator, backoff and step count (section 13, test strategy) | **Approved** | Hand-written table cases are the fallback |
| concurrently | Run api, worker, console together in dev | No | `pnpm -r --parallel dev` and `tsx watch` cover it |
| ulid | Sortable ids | No | `crypto.randomUUID()`; ordering comes from `created_at` and `step_seq` |
| kysely-codegen | Generate DB types from the schema | No | Hand-written table types; migrations are small |
| autocannon | Prism-lite load test | Maybe | 50 parallel requests with `Promise.all` and undici is enough for the over-admission test |
| eslint-plugin-react-hooks, globals | Console lint | **Approved** | Hooks rules catch real bugs; flat config needs `globals` for browser |
| eslint-config-prettier | Lint/format overlap | Probably no | typescript-eslint's recommended set has no formatting rules |
| gitleaks CLI (local) | Run the CI secret scan locally | Maybe | Hygiene check covers the common patterns; also gitleaks-action needs a license key on organization accounts, so check before the repo moves to an org |
| Redocly or similar OpenAPI lint | API docs quality | No | Swagger UI is enough for the deliverable |
| croner 11.0.1 | Schedule triggers (v2, REQ-233) | **Approved** ([D-325](../../DECISIONS.md)) | Five-field crons in an IANA zone with DST handled; v1 kept schedules as publish-only |
| Real model provider SDK | Direct provider | No | OpenAI-compatible HTTP over undici covers it (D-010) |
| @fastify/helmet | Security headers and the `/console/` CSP (11, 13.1.7) | Maybe; needs George's approval | Hand-set headers in an `onSend` hook cover the short list with no dependency |
| @fastify/rate-limit | Per-IP limit on `POST /hooks/{id}` (11, 13.1.7) | **Approved** as conditional: installed only if a limit is adopted | In-memory store is enough for one api process; no Redis |
| Dependabot | Dependency update PRs (13.1.7) | Yes, `.github/dependabot.yml` (D-1734) | Config file only, no package. Every bump still goes through review |
| `pnpm audit` in CI | Known-vulnerability check (13.1.7) | Yes; needs George's approval as a CI change | Built into pnpm, no package |
| vitest-axe or axe-core (or @axe-core/playwright if Playwright is chosen) | Automated accessibility check in component tests (5.6) | **Approved**: axe-core, called directly | Manual keyboard and contrast pass without it |
| autocannon (core) | Latency histograms in the load test (section 2) | No by default | The undici script covers the five scenarios |
| @stryker-mutator/core and its Vitest runner | One recorded mutation run (section 13) | Deferred | Never a CI gate |
| CycloneDX generator (`@cyclonedx/cyclonedx-npm`) or syft | SBOM at tag time (13.1.7) | Not needed: BuildKit's own SBOM scanner runs in the release build (REQ-271) | No package in the repo |
| actions/attest-build-provenance, cosign | Build provenance and image signing (13.1.7) | Yes, in the tag-only release workflow (REQ-271, D-1705) | Actions pinned by commit; nothing added to the repo's packages |
| Prometheus, Alertmanager, Grafana, Loki and Grafana Alloy images | SLOs, alert routing, dashboards and log shipping under `--profile observability` (section 12) | Built (REQ-273, D-332, D-333), pinned by digest | `curl /metrics` plus the runbook SQL |
| ossf/scorecard-action | Supply-chain score (13.1.7) | After the repo is public; needs George's approval | Manual checklist |
| pnpm 9 to 10 upgrade | Dependency build scripts blocked by default, `minimumReleaseAge` (13.1.7) | Separate version-bump request | `onlyBuiltDependencies` on pnpm 9 |
| Jaeger v2 image | Supported tracing backend (section 13) | Yes; needs George's approval | Keep v1 knowing it's out of support |

### Left out on purpose (from the request)

- No ORM, no Redis, no job library (pg-boss, BullMQ). The queue is our own `SKIP LOCKED` table, which is the graded design.
- No axios or got. undici covers it.
- No dotenv. Node has `--env-file`.

## 16. Architecture decisions

| Decision | Shapes |
|---|---|
| D-001 Relay is the core; add-ons outside the engine | Sections 4, 14, [addons.md](addons.md) |
| D-002 Postgres is store and queue | 7 (`jobs`), 9b, 10 |
| D-003 Leases with fencing token | 7 (`lease_version`), 9b, 10, failure table |
| D-004 Key `{run_id}:{step_seq}` | 6 (`idempotency`), 7 (`steps.idempotency_key`), 9c |
| D-005 Structural publish validation, cycles allowed | 6 (`validate`), 9g |
| D-006 Gate is a database check | 6 (`gate`), 9d, 11 |
| D-007 One repair retry, then fail | 6 (`ai`), 9e |
| D-008 Path-only templates | 6 (`templates`), 11 |
| D-009 Status set matches the contract | 8, 9g, 9h |
| D-010 One `AiProvider` adapter | 6, 9e, 14 |
| D-011 Add-on order: corpus, compiler, Prism-lite | 14, [addons.md](addons.md) |

## 17. Open decisions (each needs a D-entry)

**Status.** `planned (v2)`: a v2 REQ builds it (PLAN-v2 gate in the row). `open`: no lean yet, or the options are still being weighed. `proposed`: a lean and a design exist in this doc, waiting for George. `built`: the lean is what the code does. `deferred`: designed, not built, with its trigger in the row. `needs D-entry`: decided in the design, only the D-entry is missing. Nothing here is decided until its D-entry is in [DECISIONS.md](../../DECISIONS.md). **Graded** `yes` marks rows a grader's run depends on: the smoke test, the kill-and-resume drill, an EG check or a demo scene. Those come first. Drafts of their D-entries are prepared for George's review; each lands in DECISIONS.md only when he accepts it.

### Needs a D-entry

Decided in the design. All five now have their D-entries (2026-11-26).

| Decision | Options | Lean | Decide by | Status | Graded |
|---|---|---|---|---|---|
| Approval binding | Decided in 9d: bound to `(run_id, node_id, gate step_seq)`, most recent gate before the sensitive step | Decided: bound to `(run_id, node_id, gate step_seq)`, the most recent gate before the sensitive step (9d) | With the approvals work | decided ([D-021](../../DECISIONS.md)) | yes |
| Refine D-006 (who writes approvals) | D-006 says only the decision API writes `approvals`; in the design the worker inserts `pending` and cancel sets `closed` (9d) | Decided: the worker inserts `pending`, the decision API decides it, cancel closes it | With the approvals work | decided ([D-020](../../DECISIONS.md)) | yes |
| Transaction rule wording | "One transaction per step" (can't hold for a side effect, which must commit `dispatching` before the call), or one fenced transaction per checkpoint | Decided: one fenced transaction per checkpoint. A side-effect step has a `dispatching` and a result checkpoint, a parking step (`delay`, `approval`) adds a resume checkpoint, each retry adds a `retry_wait` checkpoint, everything else has one (9b) | Worker loop work | decided ([D-022](../../DECISIONS.md)) | yes |
| Step-cap counting | One per `step_seq` (loop repeats count, retry attempts and resumes don't), or count every attempt | Decided: one per `step_seq` (9g) | Step cap work | decided ([D-023](../../DECISIONS.md)) | yes |
| Transaction isolation | READ COMMITTED (the default, set explicitly in `uow.transaction`), or REPEATABLE READ / SERIALIZABLE | Decided: READ COMMITTED, with row locks, guarded UPDATEs and unique constraints doing the work (13.1.2); tested by REQ-065 | `packages/db` | decided ([D-037](../../DECISIONS.md)) | - |

### Graded decisions

Rows a grader's run depends on. Most have a lean and a design. Editing a published workflow, the seed URLs inside compose, retry delays, the `.env.example` AI defaults and the test harness are decided (2026-11-26).

| Decision | Options | Lean | Decide by | Status | Graded |
|---|---|---|---|---|---|
| Status for triggering a draft | 400 or 409 | Decided: 409 `workflow_not_published`, after the secret check on webhooks | Trigger work | decided ([D-094](../../DECISIONS.md)) | yes |
| Wrong vs missing webhook secret | 401 for both, or 401 missing / 403 wrong | Decided: 401 `webhook_secret_missing`, 403 `webhook_secret_invalid` | Webhook work | decided ([D-094](../../DECISIONS.md)) | yes |
| Invalid definition | 400 or 422 | Decided: 422 with the validator's code; a body that fails the shape parse is 400 `invalid_request` | Publish work | decided ([D-051](../../DECISIONS.md)) | yes |
| Editing a published workflow | REQ-002 says published can't be updated, but the EG snapshot check edits and republishes during a paused run | Decided: `PUT` on a published workflow replaces the definition and moves it back to `draft`; REQ-004 is tested with it. This also allows webhook secret rotation (13.1.7) | Publish work | decided ([D-024](../../DECISIONS.md)) | yes |
| Who ends a rejected run | api directly (section 9d) or worker on next claim | Decided: api directly, in the decision transaction | Approvals work | decided ([D-130](../../DECISIONS.md)) | yes |
| Seed URLs hard-code `localhost:9210` | Loopback forwarder in the worker container, shared network namespace, host networking, worker on host, or a documented rewrite to `MOCK_WORLD_URL` | Decided: a loopback forwarder in the worker container (13 deployment view) | Before api/worker go in compose | decided ([D-016](../../DECISIONS.md)) | yes |
| `.env.example` AI defaults | `AI_MODEL=mock-model` gets a 404 (the mock serves only `alpha-small` / `alpha-large`), and the empty `AI_API_KEY` gets a 401 | Decided: `AI_MODEL=alpha-small` and a non-empty placeholder key (`mock-key`) | Scaffolding PR | decided ([D-017](../../DECISIONS.md)) | yes |
| Test harness | How e2e and adversarial tests start the system (section 13) | Decided: in-process api and worker with an injected fake provider | Scaffolding PR | decided ([D-018](../../DECISIONS.md)) | yes |
| Offline AI happy path | Mock LLM returns prose, so `ai` steps always fail on it | Decided: `FakeAiProvider` for happy-path tests, mock LLM proves the failure path; demo uses `direct` | AI node work | decided ([D-084](../../DECISIONS.md)) | yes |
| Retry delays | Base and cap for backoff; full or equal jitter; `HTTP_MAX_RETRIES`; retry budget vs the `mode: down` outage we demo | Decided: equal jitter, base 2 s, cap 30 s, `HTTP_MAX_RETRIES=5`, sized with the rule in section 10 so the expected wait outlasts the demo outage. EXPERIMENTS.md E-002 measures it | Retry work | decided ([D-012](../../DECISIONS.md)) | yes |
| Prompt and response retention | Keep full text in `attempts`, truncate, or store tokens only | Decided: keep the exact messages and raw reply of every call in `attempts`; privacy and retention rule in section 7, Data governance | AI node work | decided ([D-085](../../DECISIONS.md)) | yes |
| Secret storage | Keep `trigger.secret` in the definition and redact on read, or move it to its own column | Keep and redact (contract shape stays verbatim) | Webhook work | decided ([D-132](../../DECISIONS.md), [D-220](../../DECISIONS.md)) | yes |
| Seeding | `pnpm db:seed` only, or also at api startup | Lean: the one-shot `migrate` step runs an insert-if-absent seed loader, so a second run changes nothing and never reverts an API edit (13.1.3) | `packages/db` | decided ([D-026](../../DECISIONS.md)) | yes |
| Console serving | api static, separate container, or dev server only | Decided: api static (5.9, option 1); the api image must copy `apps/console/dist` to the path the api reads | Console work | decided ([D-136](../../DECISIONS.md)) | - |
| List pagination for `GET /runs` | limit/offset, cursor, or none | Decided: keyset on `(created_at, id)` descending, `limit` default 50 and maximum 200, opaque `next_cursor` (13.1.8, REQ-077), under George's autonomous-mode instruction of 2026-11-27 | Runs API work | decided ([D-137](../../DECISIONS.md)) | - |
| Lease numbers | Keep 30 s TTL / 10 s heartbeat from `.env.example`, or 20 s TTL / 5 s heartbeat on the database clock | Decided: 20 s / 5 s on the database clock; `.env.example` sets `WORKER_LEASE_MS=20000` and `WORKER_HEARTBEAT_MS=5000` (section 10) | Worker work | decided ([D-025](../../DECISIONS.md)) | yes |
| Inbound idempotency | None, or an opt-in `Idempotency-Key` header on the manual trigger, stored per workflow with a window. Webhooks are never deduplicated (EG webhook replay) | None for v1.0; manual-trigger key designed and deferred (13.1.3, 13.1.8). Requests without the header keep making a new run each time (REQ-005) | After v1.0 | decided ([D-220](../../DECISIONS.md)) | yes |
| How migrations run in deploy | A one-shot `migrate` compose service, or the api migrating at boot | One-shot service from the worker image that api and worker depend on; expand/contract only (D-174, REQ-067) | Before api/worker go in compose | decided ([D-174](../../DECISIONS.md)) | yes |
| Data classification and personal data | Undocumented, or four classes with handling rules | Adopted: section 7, Data governance; a seed-run test checks info logs, spans and metric labels (REQ-080) | AI node work | decided ([D-123](../../DECISIONS.md)) | yes |
| Error-code names | Pick per route, or the catalogue in 13.1.8 | Decided: the catalogue in 13.1.8, generated from `error-map.ts` into the OpenAPI description (REQ-085) | With each route | decided ([D-135](../../DECISIONS.md)) | - |
| CI gates | Today's `ci.yml`, or the gates in section 13 (build, migrate twice, OpenAPI diff, audit, pack verification, nightly drills, timeouts, concurrency, SHA pins) | Add them, each as its own CI-change PR (REQ-089) | Scaffolding PR, then before v1.0 | decided ([D-220](../../DECISIONS.md)); `pnpm audit` runs by hand | yes |
| Demo fallback when the real model fails | None, a pre-recorded take, or the fake's test output | Pre-recorded take of scenes 2, 3, 8 and 9, plus the offline test output ([docs/DEMO.md](../DEMO.md)) | Before the video | decided ([D-220](../../DECISIONS.md)); real-model take waits for a pinned model | yes |

### Other open items

Not graded. Each has a lean or is waiting on George.

| Decision | Options | Lean | Decide by | Status | Graded |
|---|---|---|---|---|---|
| Migration policy | Forward-only, or allow down migrations | Forward-only (PLAYBOOK section 6) | With `packages/db` | built | - |
| Approval status on cancel | Add `closed`, or reuse `rejected` | Decided: `closed` | Cancel work | decided ([D-066](../../DECISIONS.md)) | yes |
| TypeScript version | PROJECT_PROFILE.md says 5.x; the dependency request pins 6.0.3 | Decided: 6.0.3 everywhere; PROJECT_PROFILE.md matches | Before first install | decided ([D-038](../../DECISIONS.md)) | - |
| `/metrics` exposure | Unauthenticated on an internal port, or behind the Bearer token | Decided: internal port (section 11) | Worker and api scaffolding | decided ([D-121](../../DECISIONS.md)) | - |
| Schedule triggers at publish | Reject, or accept with a five-field cron check and never fire | Decided: accept, document as a limitation (section 6, `validate`); lets `nl_002`/`nl_012` drafts publish | Publish work | decided ([D-053](../../DECISIONS.md)) | - |
| `output_schema` compile check at publish | Add a distinct error code, or leave it to runtime | Decided: add `invalid_output_schema`, compiled with the AI node's Ajv setup | Publish work | decided ([D-054](../../DECISIONS.md)) | - |
| `http_request` host allowlist | None, or an env allowlist | None for Must Have. Address-range design written and deferred; it must allow `localhost:9210` and the `MOCK_WORLD_URL` host (section 11). Build before any hosted deploy | Before deploy | deferred | - |
| Worker metrics port and worker id | New env vars | `WORKER_METRICS_PORT=9464`, `API_METRICS_PORT=9465`, `WORKER_ID` defaulting to `hostname:pid:random`; in `.env.example` (section 13) | Worker work | decided ([D-121](../../DECISIONS.md)) | - |
| Separate DB roles | One role, or api and worker roles with limited grants | Built in v2: `relay_api`, `relay_worker` and `relay_purge` group roles, migrations as the owner, the worker only inserting `pending` approvals under RLS (REQ-218, section 11); Prism-lite gets its own role (REQ-597, G5) | `packages/db` | decided ([D-285](../../DECISIONS.md)) | - |
| Console contract types | `packages/contract`, generated OpenAPI types, hand-written | Decided: `packages/contract` (5.4) | Before console work | decided ([D-039](../../DECISIONS.md)) | - |
| Console response validation | Trust the contract type (the console imports `packages/contract` with `import type` only, CODING_STANDARDS section 4), or allow a runtime import and parse every response with its Zod schema, as the project's "Zod at boundaries" rule reads | Not decided. Today's docs say `import type` only, so the console casts once in `api-fetch.ts` and relies on the api's contract tests (REQ-085) | Before console work | open | - |
| Console router | Hash router, or a library | Hash router | Console work | built | - |
| Console e2e | Playwright, or API e2e plus demo checklist | Playwright 1.63.0 as a library under Vitest; the first use is the per-route CSP smoke (REQ-203b, D-281) | Console work | decided ([D-281](../../DECISIONS.md)) | - |
| Outbound client placement | `packages/clients` shared by worker and api, or a `src/clients/` folder per app | Decided: `packages/clients` ([CODING_STANDARDS.md 1.2](../CODING_STANDARDS.md#12-per-module)); PROJECT_PROFILE.md has the row | Scaffolding PR | decided ([D-039](../../DECISIONS.md)) | - |
| NL compiler location, Prism-lite location and storage | See [addons.md](addons.md) | Built: `packages/nl-compiler` (D-232) and `apps/prism-lite` with its own `prism` schema (D-235) | open | built
| Engine-wide step ceiling | None, or a config ceiling applied as `min(limits.max_steps, ceiling)` | Decided: add it at 1000, 20 times the seeds' largest cap (50). The planner names whichever cap bit | Step cap work | decided ([D-082](../../DECISIONS.md)) | - |
| Reclaim cap | None, or `runs.reclaim_count` over 10 ends the run `failed` with `max_reclaims_exceeded` | Decided: 10, far above what the kill -9 drill needs (9g); the engine owns the check and the error text | Worker work | decided ([D-082](../../DECISIONS.md), [D-068](../../DECISIONS.md)) | - |
| Redaction placeholder | `"[Redacted]"` (pino's default `censor`), or another fixed string, shared by logs and API responses | Decided: `"[Redacted]"` (section 11), in logs and responses; REQ-045's test uses it | Webhook work | decided ([D-132](../../DECISIONS.md)) | - |
| Metric names | The older PLAYBOOK list (`relay_runs_total`, unlabelled queue depth), or the list in section 12, which now includes `relay_step_retries_total{node_type}` and `relay_ai_fallbacks_total{provider}` | Section 12 list; PLAYBOOK section 7 now matches it. REQ-027 takes its names from this D-entry | Worker and api scaffolding | decided ([D-121](../../DECISIONS.md)) | - |
| AI deadline header | `x-prism-timeout-ms`, or a Relay-named header Prism-lite also reads | Decided: `x-prism-timeout-ms`, the deadline minus 250 ms, sent on every call and ignored by targets that don't know it (section 6) | AI node work | decided ([D-086](../../DECISIONS.md)) | - |
| Rendering a resolved object, array or `null` inside a template | `JSON.stringify` it, or fail the step with a distinct code | Decided: `JSON.stringify`; a value with no JSON form fails with `template_unresolved`. The pack only says values are "interpolated into strings" (`pack/docs/IMPLEMENTATION_GUIDE.md:119`) | Template work | decided ([D-055](../../DECISIONS.md)) | - |
| `http_request` non-2xx | Fail the step per the `retry` row (today's design), or return `{status, body}` so a `condition` can branch on the status, as `nl_002` in `pack/data/nl_eval.jsonl` describes | Decided: fail it per the `retry` row (5xx, 408, 429 transient; other non-2xx permanent `upstream_http`). The catalog output has `status` either way (`node_catalog.json:32`) | `http_request` executor work | decided ([D-059](../../DECISIONS.md)) | - |
| REQ-104 priority | Keep S, or raise to M, since the M1 milestone and the project rule for engine, db and worker PRs need the two-worker test | Kept at S; the two-worker test runs anyway, in every `gate:graded` (REQ-200) | Before M1 | decided (REQ-200) | - |
| Templated values in URL segments | A path-only resolver doesn't URL-encode, so a value with `/`, `?` or `&` reshapes an `http_request` or `order_action` URL. Encode, reject, or pass through | Decided: `order_action` encodes a templated `order_id` with `encodeURIComponent` (a literal one is the author's); `http_request` encodes every value substituted after the URL's authority (path, query, fragment) and leaves a templated scheme or host alone; a substituted `.` or `..` fails with `template_unresolved`; documented in the README | `http_request` and `order_action` executor work | decided ([D-059](../../DECISIONS.md)) | - |
| Prism-lite expired reservations | Release the hold to 0, or charge the input cost on the guess that the call reached the provider | Decided: an expired hold costs nothing (D-237) | Prism-lite work | decided ([D-237](../../DECISIONS.md)) | - |
| Server and database timeouts | Defaults, or explicit Fastify request and keep-alive timeouts plus `idle_in_transaction_session_timeout`, `lock_timeout` and `statement_timeout` on pool connections | Decided: api `requestTimeout` 15 s and `keepAliveTimeout` 5 s on top of the D-062 pool guards (13.1.2, REQ-074) | `packages/db` and api scaffolding | decided ([D-092](../../DECISIONS.md)) | - |
| Client-side database timeouts | Rely on `statement_timeout` only, or also node-postgres `query_timeout` and `connectionTimeoutMillis` on both pools | Set both: `query_timeout` 6 s and `connectionTimeoutMillis` 2 s; on the api either maps to 503 `database_unavailable`, so a paused Postgres gives a 503, not a hang (13.1.2, REQ-074) | `packages/db` | built | - |
| Heartbeat during a checkpoint | Let a heartbeat queue behind its run's checkpoint, or serialise them per run | Serialise per run, and ignore a 0-row heartbeat for a job the runner already released (13.1.2) | Worker work | built | - |
| Ambient log context | Child loggers only, or also an ALS store read by a pino `mixin` | Child loggers as the main path, ALS mixin for code that isn't handed one; never for correctness state (13.1.1) | Worker and api scaffolding | decided ([D-120](../../DECISIONS.md)) | - |
| Repeat cancel on a leased run | 202 again keeping the first `cancel_requested_at`, or 409 | Decided: 202 again, first timestamp kept with `coalesce` (13.1.3) | Cancel work | decided ([D-131](../../DECISIONS.md)) | - |
| Worker concurrency and pool size | New env vars `WORKER_CONCURRENCY` and `DATABASE_POOL_MAX`, or fixed constants | Env vars: concurrency default 1, worker pool `concurrency + 1` (13.1.5); add to `.env.example` | Worker work | built | - |
| Drain deadline | New `WORKER_DRAIN_MS` and a compose `stop_grace_period`, or Docker's 10 s default | Decided: `WORKER_DRAIN_MS` 30 s; at the deadline, abort, commit nothing, release due now; the worker's compose service gets `stop_grace_period: 40s` when it joins compose (13.1.4) | Worker work, before api/worker go in compose | decided ([D-072](../../DECISIONS.md)) | - |
| LISTEN/NOTIFY wake-up | Polling only, or `NOTIFY` on trigger, approve and release with polling as the fallback | Polling only for v1.0; revisit if `relay_step_schedule_to_start_seconds` shows the 500 ms poll matters (13.1.4) | After v1.0 | deferred | - |
| Run and step retention | Keep everything, or purge terminal runs older than N days in batches | Keep everything for v1.0 and under `graded`. Under production a workspace admin sets N, and the api purges in batches as the purge role (REQ-267, [D-328](../../DECISIONS.md)). Related to "Prompt and response retention" | After v1.0 | decided ([D-123](../../DECISIONS.md), [D-328](../../DECISIONS.md)) | - |
| List bounds | No cap, or a hard maximum page size on `GET /runs` | Maximum 200, a 400 above it; `GET /approvals?status=pending` stays a plain list (13.1.5, REQ-077) | Runs API work | built | - |
| Index for unfiltered run history | None, or `runs (created_at desc, id)` | `runs (created_at desc, id desc)` (D-171) | Runs API work | decided | - |
| Readiness endpoint | `/health` only, or also `/ready` checking the database | Decided: `/ready` runs `select 1` within 1 s: 200, 503 `database_unavailable`, or 503 `draining` once the drain starts; no auth. `/health` stays liveness (REQ-069) | Api scaffolding | decided ([D-092](../../DECISIONS.md)) | - |
| Node base image | `node:22` variant (slim, alpine) and tag-vs-digest pinning | `node:26.14.0-slim` pinned by digest (D-172, D-1707); compose adds `read_only`, `cap_drop: [ALL]`, `init: true` (13.1.6, REQ-091) | Before api/worker go in compose | decided | - |
| Security headers | Hand-set in an `onSend` hook, or `@fastify/helmet` (needs George's OK); CSP for `/console/` | Decided: hand-set; `nosniff` and `no-referrer` on every response, the REQ-083 CSP on `/console/`, a policy of its own on `/docs` (5.9, REQ-083) | Console serving work | decided ([D-136](../../DECISIONS.md)) | - |
| Rate limiting | None, `@fastify/rate-limit` on `/hooks` only (needs George's OK), or on every route | Decided: a Postgres fixed-window limiter, `/hooks` per IP and per workflow, platform routes per API key, 429 `rate_limited`, off under graded (REQ-260) | Webhook work | decided | D-302 |
| Dependency policy | Lockfile + frozen install only, or also `save-exact`, `pnpm audit --prod` in CI, Renovate or Dependabot, `pnpm.onlyBuiltDependencies` | `save-exact` is set and installs are frozen. `pnpm.onlyBuiltDependencies` allows only `esbuild` (REQ-205). CI runs `pnpm audit:prod` (high and above fails) and Dependabot opens monthly grouped update PRs (13.1.7, REQ-090, D-1734) | Scaffolding PR | decided ([D-1734](../../DECISIONS.md)) | - |
| Unknown keys in node `params` | Ignore them, or reject at publish with a distinct `error.code` | Decided: reject with `unknown_param`. The definition envelope and node objects are strict too ([CODING_STANDARDS.md section 7](../CODING_STANDARDS.md#7-validation)) | Publish work | decided ([D-052](../../DECISIONS.md)) | - |
| Branded ids | Plain `string` ids, or branded `RunId`, `WorkflowId`, `ApprovalId` types | Not taken in v1: ids are plain `string` in code and on the wire. Still plain with the v2 workspace ids, which are prefixed (`org_`, `ws_`, `prj_`, `usr_`) and checked in SQL (REQ-210, D-282) | Scaffolding PR | deferred | - |
| Quality targets | The SLOs and budgets in section 2, or no numeric targets | Adopted section 2's numbers, with the completion bound changed by D-182; all met in the first load test and drills (REQ-087, REQ-088) | Before v1.0 | decided ([D-181](../../DECISIONS.md)) | - |
| Poison-run handling | Let the lease lapse and reclaim, or catch, release with backoff and count toward the reclaim cap | Decided: catch and release (9g), `jobs.last_error`, exit code stays `max_reclaims_exceeded` with the last error in the message (REQ-072); the engine gives the backoff and the error text | Worker work | decided ([D-082](../../DECISIONS.md), [D-068](../../DECISIONS.md), [D-071](../../DECISIONS.md)) | - |
| Api graceful shutdown | Fastify defaults, or an explicit drain with `API_DRAIN_MS` | Decided: drain flag first, then `fastify.close()` and the pool, under `API_DRAIN_MS` 8 s; a second signal or an overrun exits 1 (REQ-073) | Api scaffolding | decided ([D-092](../../DECISIONS.md)) | - |
| Tokens per model call | No `max_tokens`, or `AI_MAX_TOKENS` on every call | Decided: every call, `AI_MAX_TOKENS=1024`, about eight times the largest seed answer (section 6, REQ-075) | AI node work | decided ([D-085](../../DECISIONS.md)) | - |
| Upstream response cap | None, truncate, or fail the step | Decided: fail with `response_too_large`, permanent, 1 MiB, checked on `content-length` and while streaming; never truncate (section 6, REQ-076) | Client work | decided ([D-086](../../DECISIONS.md)) | - |
| Prompt version and model record | Nothing, or `PROMPT_VERSION` plus requested and returned model in each attempt | Decided: all three on every model call; bump the version and rerun evals on any wrapper change (section 6, REQ-078) | AI node work | decided ([D-085](../../DECISIONS.md)) | - |
| Model id pinning | Any `AI_MODEL`, or reject alias names for `direct` | Reject names ending in `-latest` (REQ-079) | AI node work | built | - |
| Demo token strength | Minimum length only, or 32 random bytes outside development | Decided: at least 43 characters and not `change-me` outside development (section 11, REQ-079) | Api scaffolding | decided ([D-091](../../DECISIONS.md)) | - |
| Time and duration formats | Free-form, or RFC 3339 UTC with `Z` and integer `_ms` durations | RFC 3339 UTC, `_ms` integers, cron read as UTC (13.1.8, REQ-081) | Runs API work | built | - |
| Publish error detail | One error per response, or an optional `error.details` array | Decided: optional `details`; `error.code` stays the first problem's (13.1.8) | Publish work | decided ([D-051](../../DECISIONS.md)) | - |
| API compatibility and deprecation | URL versioning, or additive-only with `Deprecation` and `Sunset` headers | Additive-only; no `/v1` prefix, which would break the fixed routes (13.1.8) | Before v1.0 | built | - |
| API and resource metrics | Queue and step metrics only, or add RED, default process metrics and pool gauges | Add them (section 12, REQ-082) | Api and worker scaffolding | decided ([D-121](../../DECISIONS.md)) | - |
| Log level semantics | Per developer, or the table in section 12 | Table in section 12 | Scaffolding PR | decided ([D-120](../../DECISIONS.md)) | - |
| Alert rules and dashboards | Deploy Prometheus and Grafana, or write the rules only | Deployed under the compose `observability` profile with SLO burn-rate alerts, a provisioned dashboard and Loki log shipping (section 12) | After v1.0 | decided ([D-332](../../DECISIONS.md), [D-333](../../DECISIONS.md)) | - |
| Trace sampling | Unstated, or `parentbased_always_on` through `OTEL_TRACES_SAMPLER` | `parentbased_always_on` by default; any SDK sampler, ratio ones included, through `OTEL_TRACES_SAMPLER` and `OTEL_TRACES_SAMPLER_ARG`, validated at start (section 12) | Tracing work | decided ([D-122](../../DECISIONS.md), [D-330](../../DECISIONS.md)) | - |
| Webhook secret rotation | Edit and republish on the same id (D-024), a new workflow with a new URL, or a separate secret column | Follows D-024: edit plus republish on the same id, URL unchanged. A new workflow changes the URL, so it isn't rotation. A column would need its own D-entry (13.1.7) | After v1.0 | open | - |
| Role model | One token, or the role matrix in 13.1.7 | One token for v1.0; matrix designed for the Good To Have split | After v1.0 | deferred | - |
| Compose baseline | Today's compose, or loopback ports, pinned images, Jaeger v2, mock healthchecks and json-file log rotation | Adopted (D-173, REQ-091) | Before api and worker go in compose | decided | - |
| Second crash-window drill | Manual timing, or a test-only entrypoint that kills after the Nth call | Test-only entrypoint under `test/harness/` (section 13, REQ-086) | Worker work | built | - |
| Test database strategy | Migrate per file, or one template database cloned per file | Template clone (section 13, test strategy) | `packages/db` | built | - |
| Property-based tests | Table cases, or `fast-check` | `fast-check` (approved in section 15) | Engine work | decided ([D-083](../../DECISIONS.md)) | - |
| Coverage floor | None, global, or engine only | `packages/engine` only, 90% lines and branches (section 13) | Engine work | decided ([D-083](../../DECISIONS.md)) | - |
| Console accessibility target | Basics (REQ-041), or WCAG 2.2 AA with an automated axe pass | WCAG 2.2 AA with `axe-core` (approved in section 15; 5.6, REQ-084) | Console work | built | - |
| Load-test tooling | An undici script, or `autocannon` | undici script under `scripts/`, no new dependency (section 2) | Before v1.0 | built | - |
| Backups and restore | None, `pg_dump` plus a restore drill, or point-in-time recovery | `pg_dump` behind `pnpm db:backup` and `pnpm db:restore` (REQ-205) and one drill before the demo; v2 adds point-in-time recovery with encrypted base backups and WAL, a restore drill and a rollback drill (REQ-272, section 7) | Before the demo | built | - |
| Queue admission control | None, or 503 `queue_full` over `MAX_READY_JOBS` | 503 `queue_full` at `RELAY_MAX_READY_JOBS` due ready jobs, production only, so the graded smoke test never trips it (REQ-261, D-400) | v2 G5 | built | - |
| Idle poll backoff | Fixed 500 ms, or stretch to 2 s after empty polls | Deferred (13.1.4) | After v1.0 | deferred | - |
| `jobs` fillfactor | 70 | Reserves space on newly filled heap pages for lease renewals (REQ-644, 13.1.5) | `packages/db` | built | D-639 |

Considered and not taken: a runs-first lock order with the fence on `runs`, and the catalog's "an approval covers the rest of the run" scope. We keep jobs -> approvals -> runs with the fence on `jobs.lease_version`, because every doc and code sketch is already consistent on it, and we keep the most-recent-gate binding, because it's stricter and still passes every seed (9d).

## 18. Risks and known limitations

This is the risk register. Owner is George for every row (solo project). Likelihood and impact are high, medium or low, judged now and revisited at each tag. Status: `open` (no mitigation in place yet), `closed` (mitigated in code, kept for the record), `watching` (mitigation designed, the trigger hasn't fired), `accepted` (a known limitation we keep and document). The PLAYBOOK points here instead of keeping its own list.

| Risk or limitation | Likelihood | Impact | Mitigation | Trigger to act | Status |
|---|---|---|---|---|---|
| Lease or fencing bug | Medium | High: duplicate or lost steps; the graded 25% | Kill -9, second crash-window and two-worker tests first; one fenced transaction per checkpoint with the fence first; George reviews every SQL statement; advisory lock fallback | Any drill with a duplicate or a skipped `step_seq` | open |
| Kill -9 recovery waits for the lease | High | Low: up to one lease TTL (20 s) before a run resumes | Expected; graceful shutdown releases at once; drill notes say so | Recovery over 25 s in a drill (section 2) | accepted |
| Mock world checks its key cache before execute and stores after | Low | Medium: two requests with the same key that arrive almost together (a stalled worker overlapping a reclaim) both execute | Backoff longer than typical mock latency, abort on timeout and lease loss, documented as a limitation of the provided mock, measured by the duplication check (section 10) | A non-replayed duplicate in the flaky-world drill | accepted |
| Mock world key cache and ledger are in memory | Low | High: a mock-world restart between a landed call and its result checkpoint lets the re-send execute again, and the new ledger hides it | Drills use `mode: down`, never a process stop; RUNBOOK and DEMO say never restart it mid-drill; a result after a restart is void (9c, "Mock world state") | The mock world restarts during a drill | accepted |
| Seed `localhost:9210` URLs inside containers | High | High: the drill fails in compose | Decide the networking option before compose gets api and worker (section 17) | Loopback forwarder in the worker container (section 13, deployment view); `gate:graded` runs the drills in compose on every PR (REQ-200) | closed by [D-016](../../DECISIONS.md), [D-175](../../DECISIONS.md) |
| Mock LLM can't produce JSON | Certain | Medium: no offline AI happy path over HTTP | `FakeAiProvider` for those tests; real model for the demo | - | accepted |
| No access to a real model on demo day | Medium | High: demo scenes 2 to 4 and 8 can't run live | Pre-recorded take plus the offline test output ([docs/DEMO.md](../DEMO.md)); a second provider configured as a spare | Real-model key not working at the M3 dry-run video | open |
| AI step re-run after a crash | Medium | Low: tokens counted twice for that step | Documented; cost is small at demo scale | - | accepted |
| Retry budget shorter than an outage | Low with D-012's numbers | High: the `mode: down` drill ends `failed` instead of completing | D-012: equal jitter, base 2 s, cap 30 s, 6 attempts, outage at most 20 s; E-002 measures it. Waits are persisted, so a longer budget costs no lease time | The outage drill fails once | watching |
| Two retry layers multiply upstream calls | Low | Medium: one AI step could fan out to dozens of model calls if Prism-lite also retried | Only Relay retries; Prism-lite makes one pass (addons.md section 3) | - | watching |
| Unbounded model spend per step | Medium | Medium: no `max_tokens` means cost and latency per call are open-ended | `AI_MAX_TOKENS` on every call, bounded attempts (13.1.9) | A step's `tokens_completion` far above the schema's size | open |
| Approval reused across loop iterations | Low | High: a later sensitive node rides on an old approval | Most-recent-gate binding (9d), adversarial test with a looping gate. A loop that re-enters a sensitive node without passing any gate again still uses the latest gate's approval; the adversarial corpus includes that shape | - | watching |
| Secrets inside definitions | Medium | High: leak through `GET /workflows/{id}` or traces | Redact on every read; test for each seed secret | A secret in any response or log | watching |
| Personal data sent to a third-party model | Certain with `direct` or `prism` | Medium: payload text leaves the machine | Documented (section 7, Data governance; README known limitations); mock and fake stay local | Any real customer data in a payload | accepted |
| A bug in the worker path churns a run through reclaims | Medium | Medium: about 200 s of lease churn and no clear error | Poison-run rule (9g) | Poison-run rule (9g, REQ-072): caught, released with backoff, ended by the reclaim cap with `jobs.last_error` | watching |
| Connections run out with more workers | Low | Medium: claims and checkpoints wait on the pool, then time out | Pool budget in 13.1.5, `relay_db_pool_connections` gauge, `DATABASE_POOL_MAX` | Pool `waiting` above 0 for a minute | watching |
| Docker stops the worker before an `ai` attempt finishes | Medium | Low: the attempt is lost and rerun; the lease waits out its TTL | Drain deadline and `stop_grace_period` (13.1.4); the crash path is safe either way | - | watching |
| Single api process, polling console | Certain | Low: no push updates | Fine for the demo; SSE is Good To Have | - | accepted |
| Schedule triggers not built under `graded` | Certain | Low: NL-compiled schedule workflows publish but never fire there | Documented; v2 fires them under `production` (REQ-233, 9i) | - | accepted |
| No compensation after a failed run | Certain | Low: a sent email stays sent | Gate before `order_action`, idempotent receivers (13.1.4); in README known limitations | - | accepted |
| Jaeger v1 image is out of support | Certain | Low: tracing is optional and local, but the image gets no security fixes | Jaeger v2 image proposal (section 13) | Jaeger v2 (`jaegertracing/jaeger:2.23.0`, pinned by digest) in compose (section 13) | closed |
| Compose ports open on every interface | Certain today | Medium: Postgres with password `relay` reachable from the local network | Bind to `127.0.0.1` (section 13) | Every published port binds to `127.0.0.1` (section 13, D-173) | closed |
| Add-ons eat graded time | Medium | High: missed Must Haves | v1.0 gate first, D-011 cut order, flags and profiles | The `v1.0-graded` tag came first; v2 keeps graded behaviour behind `RELAY_PROFILE=graded` and `gate:graded` (D-270, D-271) | closed |
| Console work eats durability time | Medium | High | Console after the worker loop (PLAYBOOK milestones: console is M2, after M1); console polish is cut first (5.10) | M1 drills passed before console work; v1.0-graded is tagged | closed |
| Dependencies not approved yet | High | High: scaffolding blocked | Section 15 is the full list for George to approve in one pass | Section 15 approved; v2 dependencies are listed in PLAN-v2 and pinned at each gate | closed |
| TypeScript 5 vs 6 not settled | High | Medium: the install can't start | George settles it; then fix whichever doc is wrong (section 17) | First install | closed by [D-038](../../DECISIONS.md) |

### Deferred designs and their triggers

Everything designed in this doc but not built for v1.0. Each one has its design where the link points, a reason it waits, and the event that brings it back. Nothing deferred is silently dropped: if it isn't in this table, in "Deliberately not built" below, or in section 17, it's in scope.

| Design | Where | Why deferred | Trigger |
|---|---|---|---|
| API component diagram | Section 4 | Every api route is a straight layer slice | The api grows a background task or a second data source |
| Error budget burn-rate alerting | Section 2 | No traffic to burn a budget | A hosted deploy with real users |
| Retention purge `pnpm db:purge --older-than` | Section 7, 13.1.5 | Demo data belongs to nobody | Built in v2 for production as the api's retention job, not a command, with erasure by run and by subject (REQ-267, [D-328](../../DECISIONS.md), [D-329](../../DECISIONS.md)) |
| Encrypted off-host backups | Section 7 | Local `db:backup` and `db:restore` are built (REQ-205); demo data needs no copy off the machine | Building in v2: REQ-272 (G5) |
| Alert rules | Section 12 | Nobody is paged for a demo | A hosted environment someone relies on |
| Tail trace sampling (ratio sampling built, REQ-274) | Section 12 | A few runs at a time | Real traffic volume |
| Demo deploy (Fly.io or Render) | Section 13 | Optional, first cut | The real-model demo needs a public URL |
| Mutation testing run | Section 13 | Slow and noisy at this size | The suite keeps missing bugs a review finds |
| Idle poll backoff | 13.1.4 | Costs schedule-to-start for little gain on a laptop | Idle cost matters, or there's room in the schedule-to-start SLO |
| LISTEN/NOTIFY wake-up | 13.1.4 | Polling meets the targets | Schedule-to-start SLO missed because of the poll |
| `jobs` vacuum tuning | 13.1.5 | Defaults fine at demo scale | `n_dead_tup` on `jobs` above ten times live rows |
| Staging environment | 13.1.6 | One demo target | Anyone else depending on the demo URL |
| Role matrix (builder, operator, approver) | 13.1.7 | Roles are Good To Have | A second real user |
| Webhook secret rotation | 13.1.7 | Depends on D-024; under A a published workflow can't be updated | A secret someone outside the project knows |
| OpenSSF Scorecard | 13.1.7 | Needs a public repo | The repo went public on 2026-11-29, so the trigger has fired; running it is a CI change for George |
| ASVS self-assessment | 13.1.7 | Done once, at the gate | Done at the `v1.0-graded` gate (verification report section 8); Level 2 is REQ-276 (G5) |
| Manual-trigger `Idempotency-Key` | 13.1.3, 13.1.8 | No client retries triggers | A client that retries manual triggers |
| Optional price table for an estimated cost per step in the trace | This row; Prism-lite keeps its own table ([addons.md section 3](addons.md#3-prism-lite-gateway-req-120)) | Tokens are the core measure (REQ-014); cost accounting is Stretch | The Stretch cost item is picked up |

### Deliberately not built

Production practices we skip on purpose, with what we do instead. Revisit one only when its trigger fires, and then with a D-entry.

| Practice | Why not here | Lighter equivalent | Trigger to revisit |
|---|---|---|---|
| Kubernetes, Helm, service mesh | Two processes and a database | Docker Compose | Several hosts or teams |
| A paging integration | No production traffic, one owner | Alertmanager groups, inhibits and routes every alert (REQ-273), but its receivers send nowhere yet | Someone is on call for a deploy others rely on |
| On-call rotation | One person | The runbook, and a daily readiness check if hosted | A second maintainer |
| SLSA Build L3 | No consumers of images who need it | SLSA Build L2: tag builds with GitHub attestations and keyless cosign signatures (REQ-271) | A consumer that requires L3 |
| Devcontainer | Testcontainers inside it needs Docker-in-Docker; one developer | `.node-version` and corepack; a `scripts/doctor.sh` is designed, not built (PLAYBOOK section 14) | A second contributor on a different OS |
| Conventional Commits and semantic-release | A hand-kept CHANGELOG reads better | Imperative subjects, Keep a Changelog | Frequent releases |
| API URL versioning | Conflicts with the fixed contract | Additive-only compatibility rule (13.1.8) | A second client |
| RFC 9457 problem details | Conflicts with the contract's error shape | Optional `error.details` (13.1.8) | Never while the pack contract holds |
| Webhook dedupe and signed webhooks | EG's webhook-replay check needs two runs; the contract fixes `X-Relay-Secret` | Each run's effects are once each (9c) | A contract change |
| Pact or another contract-testing framework | One consumer, contract owned by the pack | Smoke test plus schema and snapshot tests (section 13) | External consumers |
| Mutation testing in CI | Slow, noisy for little gain at this size | One recorded Stryker run (section 13) | A suite that keeps missing bugs |
| Toxiproxy, Chaos Mesh | The mock world already injects faults | Mock world admin config, `docker compose stop` and `pause` (section 13) | Real network dependencies |
| Feature flag service (Unleash, LaunchDarkly) | A handful of flags, all env | Env flags with an inventory table ([PROJECT_PROFILE.md](../../PROJECT_PROFILE.md)) | Runtime toggling without a restart |
| Redis or a distributed rate limiter | Postgres already shares limits and admission across replicas (REQ-260, REQ-261, REQ-262) | `rate_limit_buckets` and the queue admission count | The limiter's upserts show up in database load |
| Secrets manager (Vault, cloud KMS) | Env vars on a laptop and CI secrets | Env plus documented rotation (13.1.7) | A hosted deploy |
| Table partitioning, read replicas | Demo-scale data | Indexes and the retention purge design | Millions of steps |
| Tail sampling, OTel collector | Jaeger is optional and local | Parent-based always-on (section 12) | Real traffic volume |
| Staging, blue/green, canary | One demo target | A tag is the release; the previous tag is the rollback (13.1.6) | Users who'd notice downtime |
| DORA four-key dashboards | One person, few deploys | Time-to-restore recorded in each drill | A team |
| Full ASVS Level 2 audit | One demo token, one role | Level 1 plus selected Level 2 chapters (13.1.7) | Multi-user auth (Good To Have roles) |
| Global state library, design system, Storybook | Five screens, polish not graded | TanStack Query, one global stylesheet; v2 uses Tailwind v4 over brand tokens (ADR-0002) | The console grows past a demo tool |
