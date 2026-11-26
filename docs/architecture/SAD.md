# Relay software architecture

This is how Relay will be built: the processes, the modules inside them, the tables, the crash windows and why each one is safe. **Nothing here is built yet.** The repo has docs, scripts, a PR template and empty `src` folders under `apps/*` and `packages/*`. Read every "does" below as "will do". Code sketches are planned interfaces, not copies of real files.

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
| [docs/traceability.md](../traceability.md) | Which test proves which REQ | Coming, generated with `pnpm req:coverage` |

**How to read it.** Sections 2 to 4 are the big picture. Section 5 is the console. Sections 6 to 10 are the engine, data and durability; read them before touching `packages/engine`, `packages/db` or `apps/worker`. Section 13.1 covers the cross-cutting concerns: context propagation, transactions and isolation, idempotency end to end, resilience, scale, deployment and security practices. Section 15 is the dependency list in full, and section 17 lists the decisions that still need a D-entry.

Some cited files live on branches that aren't merged yet: `.github/workflows/ci.yml` on `feature/ci`, `compose.yaml` on `feature/compose-core`, and D-011 plus the REQ-101 criteria on `feature/addon-priority`. They're marked "pending merge" where they come up.

## 2. Context

Relay is a durable workflow engine with AI decision nodes. A workflow is a list of typed nodes from [node_catalog.json](../../pack/data/node_catalog.json), joined by `next` (or `on_true`/`on_false` on a condition). A run starts from a webhook or the manual API, and a background worker executes it one step at a time. Every step is saved, so a killed worker resumes without repeating side effects. AI steps must return JSON that matches the node's schema, and sensitive steps need a human approval that the engine checks in the database.

### Actors and external systems

| Actor or system | Talks to | How | Trust |
|---|---|---|---|
| Workflow author (the contract's `builder`) | api | REST + Bearer demo token | Authenticated |
| Webhook caller (`external caller`) | api, `POST /hooks/{workflowId}` | `X-Relay-Secret` only | Authenticated by secret; payload untrusted |
| Approver | console, or api directly | Approve/reject buttons, REST | Authenticated (same demo token for now) |
| Operator | console, api, `/metrics`, logs | Reads runs and traces, cancels runs | Authenticated |
| Mock world (port 9210) | Called by the worker | HTTP with `Idempotency-Key` | Responses untrusted |
| AI provider | Called by the worker | OpenAI-compatible HTTP: mock LLM (9001), a real pinned model, or Prism-lite (8090, add-on) | Output untrusted |

```mermaid
flowchart LR
  author[Workflow author] -->|REST + Bearer| relay
  caller[Webhook caller] -->|POST /hooks + X-Relay-Secret| relay
  approver[Approver / operator] -->|browser| relay
  relay[Relay<br/>api, worker, console, Postgres]
  relay -->|Idempotency-Key, timeout| world[Mock world :9210<br/>email, chat, orders, shipments, ledger]
  relay -->|chat completions, timeout| ai[AI provider<br/>mock LLM :9001, real model,<br/>or Prism-lite :8090]
  relay -.->|OTLP, off by default| jaeger[Jaeger :16686]
```

### Quality goals, ranked

When two goals pull against each other, the higher one wins.

1. **Durability, effectively-once side effects.** A killed worker resumes from the last committed step, and the mock world ledger shows each side effect once (REQ-007, 008, 009, 026). Graded at 25%.
2. **Gate safety.** No payload, template or model output can reach a `requires_approval` node without an approval row written by a human decision (REQ-017, 018).
3. **Contract conformance.** The smoke test passes and every observed status is in the set (REQ-020, 024, 026).
4. **Offline reproducibility.** Every graded test runs offline on the in-process `FakeAiProvider` plus the pack's mock world and mock LLM, on a fresh clone with core `docker compose up`. The provided mock LLM answers in prose, never JSON, so the AI-path demos (`pay_001` branching, `pay_inject_001` reaching the gate) are proved in tests on the fake and shown live with `AI_PROVIDER=direct`. That matches the problem statement, which says demo steps 2 to 4 and 8 need a real model ([RELAY_PROBLEM_STATEMENT.md](../../pack/RELAY_PROBLEM_STATEMENT.md), "Recommended Demo Flow", line 39).
5. **Observability.** Any run can be debugged after the fact from its trace and logs (REQ-022, 027).
6. **Simplicity.** One database, two processes, a small console. Fewer moving parts means fewer crash windows to reason about.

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
| Solo, 4 to 6 weeks part-time | Few services, no framework we'd have to learn mid-build, cut order from the capstone plan |
| Node 22 + TypeScript strict, pnpm workspaces | See [PROJECT_PROFILE.md](../../PROJECT_PROFILE.md). Built-ins (`node:crypto`, `node:http`, `--env-file`, `AbortSignal.timeout`) preferred over packages |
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
    clients[[packages/clients<br/>library, proposed: undici clients]]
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

`packages/engine`, `packages/db` and the proposed `packages/clients` are libraries, not processes. The api uses the engine only for publish validation and catalog lookups; the worker uses it to plan steps and run executors. `packages/clients` (mock world client, `OpenAiCompatibleProvider`) is a proposal pending George (section 17); the alternative is a `src/clients/` folder per app.

| Container | Responsibilities | Must never |
|---|---|---|
| `apps/api` | Workflow CRUD and publish, manual and webhook triggers (insert run + job, return 202), run and trace reads, cancel, approval decisions, `/metrics`, OpenAPI docs | Execute a step or call the mock world or a model for a run (REQ-006). The one model call it may make is the NL compiler add-on, behind its flag |
| `apps/worker` | Claim jobs, hold and heartbeat leases, rebuild run state from the database, call the engine for each step, commit checkpoints, expose `/metrics` | Serve the public API. Change an approval's status. Ack a job before its step commits |
| `apps/console` | Workflow list, run history, run detail with trace, pending approvals, cancel. Section 5 | Talk to anything but `apps/api`. Hold a database URL or any server secret |
| `packages/engine` | Definition parsing, publish validation, run state machine, template resolver, node executors, approval gate, step cap, ports (`AiProvider`, `SideEffectClient`, `Clock`), retry policy, key builder | Run an HTTP server. Contain SQL. Do I/O or import a client. Read `process.env` (config is passed in) |
| `packages/clients` (proposed) | Outbound HTTP: mock world client and `OpenAiCompatibleProvider`, each with a timeout and `AbortSignal`, implementing engine ports | Know about runs or approvals. Be called inside an open transaction |
| `packages/db` | Migrations (node-pg-migrate, plain SQL), Kysely types, repositories (including the claim and fenced checkpoint statements), the pool and unit of work, seed loader. Transactions are opened by api and worker services through the unit of work | Hold business rules beyond constraints. Be bypassed: it's the only place SQL lives |
| Postgres 16 | Workflows, runs with snapshots, steps, approvals, jobs | Be reached by anything except `packages/db` |
| Mock world | Email, chat, orders, refunds, shipments; idempotency replay; ledger; failure injection | (Provided, `pack/scripts/mock_world.py`) |
| AI provider | Chat completions | Be called without a timeout |
| Jaeger / OTel | Trace UI on 16686, OTLP on 4318 | Be required for anything graded |
| Prism-lite | Optional gateway on 8090. [addons.md](addons.md) | Run in the core profile |
| `examples/support-triage`, `test/adversarial` | Injection corpus and tests on `wf_support_triage`. [addons.md](addons.md) | Add code to the engine |

The engine depends on ports (interfaces) that `packages/clients` implements (planned package: the mock world client and `OpenAiCompatibleProvider`). Services in the api and worker call the engine and the repositories in `packages/db`, and each app's `src/main.ts` wires them together. That keeps the engine free of SQL and I/O and lets unit tests run on fakes.

### Code layers

Inside each app, code is layered **routes -> controllers -> services -> repositories -> data sources**, with `packages/engine` as the domain beside services. The worker has no routes; its `src/runner/` (poll loop, claim, heartbeat) plays the controller role. The console follows the same shape: pages in `src/routes/`, query hooks, the `apiFetch` client. Dependencies point one way. The full rules, per-module mapping and directory trees are in [CODING_STANDARDS.md section 1](../CODING_STANDARDS.md#1-layers).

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

| Layer | Contents (planned) |
|---|---|
| Pages | `TokenPage`, `WorkflowsPage`, `WorkflowDetailPage`, `RunsPage` (filter by workflow), `RunDetailPage`, `ApprovalsPage` |
| Components | `StatusBadge` (text + colour), `StepTraceTable`, `StepDetail` (resolved input, output, attempts, tokens, timing, error), `AiAttempts` (both attempts when a repair happened), `ApprovalRow` with approve/reject, `CancelRunButton`, `ErrorBanner`, `JsonView` (`<pre>` + `JSON.stringify`, no library) |
| API client | One `apiFetch()` that adds the Bearer header, applies `AbortSignal.timeout`, parses `{"error": {"message", "code"}}` into an `ApiError(status, code, message, requestId)`, and clears the token on 401 |
| Query hooks | `useWorkflows`, `useRuns(workflowId?)`, `useRun(runId)`, `usePendingApprovals`, `useDecideApproval`, `useCancelRun`, optional `useTriggerRun` for demos |
| Contract types | Request and response types shared with the api. Open decision, see 5.4 |

### 5.2 Screens and endpoints

| Screen | Endpoints | Fixed contract? | REQs |
|---|---|---|---|
| Token prompt | none (stores the token, first call proves it) | | REQ-025 |
| Workflow list | `GET /workflows` | yes | REQ-001, 023 |
| Workflow detail (read-only definition, secret redacted) | `GET /workflows/{id}` | route yes, body shape ours | REQ-021, 023 |
| Run history | `GET /runs?workflowId=...` | no, from the suggested surface | REQ-023 |
| Run detail with step trace | `GET /runs/{runId}` | yes (`status`, `steps[].node_id`, `steps[].status`) | REQ-013, 014, 022, 023 |
| Cancel run (button on run detail) | `POST /runs/{runId}/cancel` | no, semantics in AC §5 | REQ-020 |
| Pending approvals | `GET /approvals?status=pending` | yes | REQ-016, 023 |
| Approve / reject | `POST /approvals/{id}/approve`, `POST /approvals/{id}/reject` | approve yes, reject from AC §4 | REQ-016 |
| Trigger (optional demo button) | `POST /workflows/{id}/trigger` | yes | REQ-006 |

The run detail shows, per step: `step_seq`, node id and type, status, attempt count, resolved input, output, timing, the idempotency key for side-effect steps, and for `ai` steps the prompt and completion tokens plus each attempt with its validation errors. The run header shows status, total AI tokens, `steps_executed` against `max_steps`, and the error (code and message) when it failed or was cancelled.

### 5.3 State, polling and mutations

- **Server state lives in TanStack Query only.** No global store. UI state (selected step, filters) is local `useState`.
- **Polling, not push.** Run detail polls `GET /runs/{id}` every 2 s while the run isn't terminal and stops once it is. Approvals and run lists poll every 5 s and refetch on window focus. A live SSE view is a Good To Have and isn't planned. Polling is simple and correct with one api process, and the volume (a few requests a second at most) is fine.
- **Mutations** (approve, reject, cancel) disable their button while pending, then invalidate the run, runs and approvals queries. A 409 isn't shown as a failure: it means someone already decided or the run already ended, so the console shows "already decided" or "already finished" and refetches. That makes a double click safe from the UI side too (REQ-016).
- **Routing.** Five routes (`#/workflows`, `#/workflows/:id`, `#/runs`, `#/runs/:id`, `#/approvals`), plus the token prompt, which shows whenever no token is held and isn't a route. Recommendation: a small hash router (`#/runs/run_...`) built on `useSyncExternalStore` and `hashchange`, about 40 lines, no dependency. Hash URLs also mean static serving needs no SPA fallback rule. If it grows, TanStack Router or React Router is the candidate (section 15, gaps).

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
- **Secrets (REQ-021).** The api redacts `trigger.secret` and any secret-looking header in every response (section 11). The console adds no secrets of its own and has a test asserting that a seed workflow's secret never appears in the rendered DOM.
- **Untrusted content.** Payloads and model output (`pay_inject_001` and friends) are rendered as text through React's default escaping. No `dangerouslySetInnerHTML`, no markdown rendering of model output. A lint rule bans the former.

### 5.6 Accessibility basics

Semantic tables with header cells for traces and lists, real `<button>`s, labelled inputs, visible focus. Status is shown as text as well as colour. Polled status changes on run detail are announced through an `aria-live="polite"` region. After approve or reject, focus moves to the next pending row. Keyboard-only use must work for every action in the demo.

### 5.7 Observability

Kept minimal. The error boundary and a `window` `unhandledrejection` handler log to the browser console. There's no third-party error reporting. Every request carries an `x-request-id` header the console generates (`crypto.randomUUID()`), which the api logs as `request_id`, so a console error can be matched to api logs. A `POST /client-errors` endpoint is not planned.

### 5.8 Tests

| Level | What | Tooling |
|---|---|---|
| Unit | `apiFetch` error parsing and 401 handling, the hash router, formatting helpers | Vitest (requested) |
| Component | Each page renders loading, empty, error and data states; approve/reject/cancel call the right endpoint and handle 409; secret never rendered; injection text rendered inert | Vitest + Testing Library + a DOM env (gaps, section 15). API faked by injecting a fake `fetch` into the client; MSW is a candidate but not needed |
| E2E | Against the compose stack: trigger `wf_expense_approval` with $250, see it pending, approve, see `succeeded`; reject one and see `cancelled`; cancel a delayed `wf_slow_fulfillment` run | Playwright is the candidate (gap). Without it, the same flow is covered at the API level in `test/e2e` and by the demo checklist |

Test titles carry the REQ id like everywhere else (`REQ-016: double approve shows already decided`).

### 5.9 Build and serve

The api's routes sit at the root, as the contract fixes them (`/workflows`, `/runs`, `/approvals`, `/hooks`). The console doesn't add an `/api` prefix anywhere.

- **Dev:** `vite` on 5173. Its dev proxy forwards `/workflows`, `/runs`, `/approvals` and `/hooks` to `http://localhost:8080` unchanged, so the browser sees one origin and there's no CORS setup. The app's own routes are hash routes, so they never collide with the proxied paths.
- **CI:** `pnpm lint`, `pnpm typecheck` and `pnpm test` cover the console like any workspace. The CI workflow on `feature/ci` has no build step today, so a broken bundle wouldn't fail CI. Adding `pnpm build` (which runs `vite build`) is a CI change and needs George's OK. Browser e2e would be a separate optional job; not decided.
- **Compose:** open decision. Option 1: the console is built with Vite `base: '/console/'` and the api serves `apps/console/dist` under `/console/` with `@fastify/static`. One origin, one container. Option 2: a separate static container (nginx or caddy image). Option 3: no console container; run `vite` locally. Recommendation: option 1, because it keeps the demo to one URL and avoids CORS.

Paths on the api, for reference (proposal where not fixed by the contract):

| Path | Serves | Auth |
|---|---|---|
| `/workflows...`, `/runs...`, `/approvals...` | Platform API (contract) | Bearer token |
| `/hooks/{workflowId}` | Webhook (contract) | `X-Relay-Secret` only |
| `/console/` | Console static files | None, so the token prompt can load. The files carry no data |
| `/docs` | Swagger UI and the OpenAPI JSON | None. The docs describe routes and carry no data |
| `/health` | Liveness | None |
| `/metrics` | Prometheus | See section 11 |

### 5.10 Console risks

| Risk | Mitigation |
|---|---|
| Injection payload text renders as HTML (XSS) | React escaping only, lint ban on `dangerouslySetInnerHTML`, component test with `pay_inject_001` |
| Token in `sessionStorage` is readable by any script on the page | No third-party scripts, no inline HTML rendering. It's a demo token; real auth is out of scope |
| Console and api drift on response shapes | Shared contract types (5.4) |
| UI work eats durability time | Console starts in week 3 per the plan; console polish is one of the first things cut if time runs short |
| Stale status after a decision | Invalidate on mutation, poll until terminal |

## 6. Engine internals

All of this lives in `packages/engine` (planned), except where a row says otherwise.

| Module | Does |
|---|---|
| `catalog` | Turns the parsed `pack/data/node_catalog.json`, which each app's `main.ts` reads once at startup and passes in, into typed lookups: params, required flags, enums, `side_effect`, `requires_approval`. Not stored in a table |
| `definition` | Zod parse of the seed shape: `id`, `name`, `trigger`, `entry`, `limits`, `nodes[]` |
| `validate` | Publish validation (D-005): unknown type, missing required param, bad enum value, dangling `next`/`on_true`/`on_false`, dangling `entry`, each with its own `error.code`. Cycles accepted. A path from `entry` to a `requires_approval` node with no `approval` on it is a warning in the response, not an error. Triggers: `trigger.type` must be a catalog trigger; `webhook` needs `secret`. `manual` and `webhook` are fully supported. Proposal: `schedule` is accepted at publish with its `cron` checked as five fields, but it never fires, because schedule triggers are Good To Have and not built. That's documented as a limitation, and it's what lets NL eval cases `nl_002` and `nl_012` produce publishable drafts. Reused by the NL compiler as its referee |
| `state-machine` | Allowed run and step transitions (section 8) as a table, so illegal transitions throw and the README diagram can be generated from it |
| `templates` | Path lookup over `{trigger: {body}, nodes: {<id>: {output}}}` (D-008). Each path segment is looked up with `Object.hasOwn` on the current value, so `__proto__`, `constructor` or `toString` never walk the prototype chain; an inherited or missing key is unresolvable. Single pass: a resolved value is never re-scanned, so a payload containing `{{...}}` stays literal text. Unresolvable path fails the step with `template_unresolved`. In a loop, `nodes.<id>.output` is the latest execution of that node. The resolver doesn't URL-encode; whether URL segments get encoded is open (section 17) |
| `executors/*` | One `NodeExecutor` per catalog type: `http_request`, `condition`, `delay`, `notify`, `ai`, `approval`, `order_action` |
| `gate` | Before any `requires_approval` node at step S, takes the most recent approval gate this run passed before S (read by the worker's step service through `ApprovalRepository`), and allows the node only if that gate's approval is `approved` (D-006, binding in 9d). Otherwise the step fails with `approval_required` and nothing is sent |
| `step-cap` | Before each new `step_seq` is allocated: `steps_executed >= min(limits.max_steps, engine ceiling)` ends the run `failed` with `max_steps_exceeded`, no retry (D-009). Counts one per `step_seq`: loop repeats count, retry attempts and resumes of an open row don't (9g). The engine-wide ceiling is a proposal (section 17) |
| `ai` | Prompt assembly over the `AiProvider` port, JSON parse, Ajv 2020-12 validation, one repair retry (D-007). Records the provider's `finish_reason` per attempt, so a reply cut off at `length` is visible in the trace |
| `retry` | Classifies every error as `transient` (timeouts, connection errors, 5xx, 408, 429) or `permanent` (everything else, including any other 4xx, `template_unresolved`, `approval_required` and `ai_output_invalid` after the repair retry). `AiProvider` errors map the same way. Computes the capped exponential base delay; `maxAttempts` comes from engine config (`HTTP_MAX_RETRIES + 1`, so 4 today). Full jitter is applied by the worker's `attempt-runner.ts` when it computes `next_attempt_at`, so the engine stays deterministic. A retry is persisted, never slept in-process (9b). Exhausted attempts end the run `failed`. Base and cap delays not decided yet |
| `idempotency` | `keyFor(runId, stepSeq) => \`${runId}:${stepSeq}\`` (D-004). The only place a key is built |
| `planner` | Plans one step and never does I/O. If the run has an open step row (`dispatching`, `retry_wait` or `waiting`), it resumes that row with its `step_seq` and key instead of allocating a new one, after checking that the row's `node_id` and `node_type` still match the snapshot node (a mismatch fails the run with `snapshot_mismatch`). Otherwise: pick the next node, cap check, gate check (given the latest gate row), resolve the input, allocate `step_seq = steps_executed + 1`, build the key. Returns a `PlannedStep` (node, resolved input, `isSideEffect`, idempotency key, next) and, for nodes with no I/O (`condition`, `delay`, `approval`, cap or gate refusal), the finished `StepResult`. The worker's step service then commits the `dispatching` row and key for a side effect, runs one attempt through the client port in `attempt-runner.ts` outside any transaction, and commits the result checkpoint (not to be confused with `apps/worker/src/runner/`, the poll loop) |

Node executor notes:

- `http_request`: a side effect when `method` isn't `GET`. Only then is the key sent and a `dispatching` row written first. Response `{status, body}`.
- `condition`: `greater_than`/`less_than` compare numerically when both sides parse as numbers, otherwise the step fails. Output `{result}` picks `on_true` or `on_false`.
- `delay`: returns `wait_until(now + seconds)` and never sleeps in-process (section 9f).
- `notify`: `email` to `{MOCK_WORLD_URL}/email/send`, `chat` to `/chat/message`. Targets come from the resolved definition params, never from anywhere else.
- `order_action`: `refund` or `replacement` on `/orders/{order_id}/...`. Gate first, then dispatch. `order_id` is templatable and lands in a URL path segment; `amount_usd` isn't templatable in the catalog, so it's a literal or omitted (full refund). Encoding of the templated segment is open (section 17).
- `approval`: returns `wait_approval(message)`. On resume it reads the decision and outputs `{decision, decided_by}`.

### Planned interfaces (sketches)

```ts
// packages/engine (planned, not built)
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
  | { kind: 'wait_until'; resumeAt: Date }
  | { kind: 'wait_approval'; message: string }
  | { kind: 'failed'; error: StepError; class: ErrorClass; attempts?: AttemptRecord[] };
// The step service turns a transient failure with attempts left into a retry_wait checkpoint (9b).

export interface NodeExecutor<P = unknown> {
  type: NodeType;
  isSideEffect(params: P): boolean;        // http_request: method !== 'GET'
  execute(params: P, ctx: RunContext): Promise<StepResult>;
}

export interface AiProvider {
  complete(req: AiRequest, signal: AbortSignal): Promise<AiResponse>;
}
export interface AiRequest { model: string; messages: ChatMessage[]; temperature: number; deadlineMs: number }
export interface AiResponse {
  text: string;
  usage: { prompt: number; completion: number };
  model: string;
  finishReason: string;                    // 'stop', 'length', ... copied to attempts
  meta?: Record<string, string>;           // e.g. x-prism-* headers, copied to the trace
}
// complete() throws UpstreamError with a stable code and class (transient or permanent), same rule as retry.

// packages/db (planned): per-aggregate repository interfaces, declared next to their implementations.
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
}
export interface JobRepository {
  // One transaction: SKIP LOCKED claim, run set 'running', reclaim_count bump and reclaim cap (jobs, then runs).
  claimNext(owner: string, leaseMs: number): Promise<Lease | null>;      // Lease.reclaimed when it took an expired lease
  release(lease: Lease, runAt: Date): Promise<void>;                      // retry, delay, SIGTERM: state 'ready', run_at, lease cleared; caller stops the heartbeat
  fence(lease: Lease): Promise<void>;                                     // first statement of every checkpoint; WHERE state = 'leased' AND lease_version = v
  heartbeat(lease: Lease): Promise<void>;                                 // same WHERE as fence; 0 rows: LeaseLostError
  lockForUpdate(runId: string): Promise<LockedJob | null>;                // api: reject and cancel
}
export interface ApprovalRepository {
  // The most recent approvals row for this run with step_seq < beforeSeq, or null.
  // The engine allows the sensitive node only if it exists and status === 'approved'.
  latestGateBefore(runId: string, beforeSeq: number):
    Promise<{ approvalId: string; nodeId: string; stepSeq: number; status: ApprovalStatus } | null>;
}
```

`AiProvider` has two implementations (D-010): `FakeAiProvider`, in-process for unit, integration, e2e and adversarial tests (injected by the test harness, section 13), with modes `canned`, `malformed`, `injection_echo` and `slow`; and `OpenAiCompatibleProvider` in `packages/clients`, one undici client whose base URL, model and key come from config. `AI_PROVIDER` picks the config: `mock` points at the mock LLM on 9001, `direct` at a real pinned model at temperature 0, `prism` at Prism-lite on 8090. There's no test-only `AI_PROVIDER` value: the fake is never selectable from production config.

`OpenAiCompatibleProvider` maps every failure to a class with the `retry` rule: timeouts, connection errors, 5xx, 408 and 429 are transient; any other 4xx (bad key, unknown model, a Prism budget or allowlist rejection) is permanent. On every call it sends the time left on its own `AbortSignal.timeout(AI_TIMEOUT_MS)` as a deadline header (proposal: `x-prism-timeout-ms`, remaining minus a small margin), which the mock LLM and a direct provider ignore and Prism-lite uses to bound its own attempts. It returns the provider's `finish_reason`. Only Relay retries a model call; a gateway behind it makes one pass and doesn't retry ([addons.md section 3](addons.md#3-prism-lite-gateway-req-120)).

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
| `id` | text PK | **Renamed** from the pack's `run_id` (the API still returns it as `run_id`). `run_` + random UUID. Must never repeat, even after a database wipe, because the mock world caches keys until `/admin/reset` |
| `workflow_id` | text FK | Index `(workflow_id, created_at desc)` for run history |
| `definition_snapshot` | jsonb | Copied at trigger time (REQ-004). The run executes only this |
| `status` | text | CHECK in the six statuses. Index on `status` |
| `trigger_type`, `input` | text, jsonb | `input` becomes `{{trigger.body}}` |
| `current_node_id` | text null | The node to run next, or the one in flight |
| `steps_executed` | int default 0 | One per `step_seq`: every node execution, loop repeats included. Bumped exactly once, in the transaction that first inserts that `step_seq`'s row (the `dispatching` checkpoint for a side effect, the `retry_wait` checkpoint for an `ai` step whose first attempt failed, otherwise the step's single checkpoint), never in a later checkpoint for the same `step_seq`. Retry attempts and resumes of an open row don't bump it (REQ-019, 9g). Also the source of the next `step_seq` |
| `ai_tokens_used` | int default 0 | Run total (REQ-014) |
| `error` | jsonb null | `{code, message, node_id?}` |
| `cancel_requested_at` | timestamptz null | **Added**: cooperative cancel of a run a worker is holding (AC §5). The worker reads it at the next fence (9h) |
| `reclaim_count` | int default 0 | **Added** (proposal, section 17): claims that took an expired lease. Over 10 ends the run `failed` with `max_reclaims_exceeded` (9g) |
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
| `next_attempt_at` | timestamptz null | **Added**: when a `retry_wait` step may run its next attempt. Written once per failed attempt and copied to `jobs.run_at` |
| `resolved_input` | jsonb | Params after templates, secrets redacted |
| `output`, `error` | jsonb null | `output` is the pack's; `error` **added** so a failed step records its code and message |
| `attempts` | jsonb null | **Added**: per-attempt detail (AI: raw text, validation errors, tokens; HTTP: status, replayed flag, duration) so the trace shows both AI attempts (REQ-013) |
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
| `created_at` | timestamptz | **Added** for ordering the pending list. Partial index on `status = 'pending'` |

**jobs** (the queue, one row per run for the life of the run). The pack leaves the queue's shape to us, so this whole table is ours; it meets the pack's two rules (jobs survive restart, a crashed worker's job comes back through the lease).

| Column | Type | Notes |
|---|---|---|
| `run_id` | text PK, FK | One row per run, so two workers can't hold the same run |
| `state` | text | CHECK in (`ready`, `leased`, `parked`, `done`) |
| `run_at` | timestamptz | When it may be claimed. Delays set this to `resume_at` |
| `lease_owner` | text null | Worker id (`hostname:pid:random`) |
| `lease_expires_at` | timestamptz null | Always computed with the database clock |
| `lease_version` | bigint default 0 | Fencing token (D-003). +1 on every claim |
| `claims` | int default 0 | How often it was claimed, for debugging. Reclaims (claims of an expired lease) are counted separately in `runs.reclaim_count` and `relay_lease_reclaims_total` |
| `updated_at` | timestamptz | |

Index for the claim: `(run_at) WHERE state = 'ready'` and `(lease_expires_at) WHERE state = 'leased'`.

Not planned now: `workflow_versions` (REQ-102, Good To Have; the snapshot gives the same guarantee for Must Have), `schedules` (schedule triggers are Good To Have). Storing full prompts and responses is a deliberate choice the pack asks us to document: we keep the resolved prompt and the raw model text in `attempts` for debugging. Retention isn't decided (section 17).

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

During a `delay` or a retry wait the run stays `running`; the job is `ready` with a future `run_at` and no lease. There's no extra status, because the set is fixed (D-009).

**Step statuses.** `dispatching` (key persisted, call may be in flight), `retry_wait` (an attempt failed with a transient error and `next_attempt_at` is set), `waiting` (delay or approval), `succeeded`, `failed`, `cancelled` (a waiting step on a run that got cancelled). `dispatching`, `retry_wait` and `waiting` are the open statuses: a run has at most one open row, and resume reuses it. `condition` is written once, in its checkpoint. An `ai` step is written once too, unless a transport error puts it in `retry_wait`. The contract's trace example shows approval steps as `waiting`, which matches; the pack's step status list is open-ended (DM), so `dispatching` and `retry_wait` are ours.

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
-- claim (packages/db, planned)
WITH next AS (
  SELECT j.run_id, (j.state = 'leased') AS reclaimed
  FROM jobs j JOIN runs r ON r.id = j.run_id
  WHERE j.run_at <= now()                                   -- only due jobs
    AND r.status NOT IN ('succeeded', 'failed', 'cancelled')
    AND (j.state = 'ready' OR (j.state = 'leased' AND j.lease_expires_at < now()))
  ORDER BY j.run_at
  FOR UPDATE OF j SKIP LOCKED                               -- locks the job row only: jobs first
  LIMIT 1
)
UPDATE jobs j
SET state = 'leased', lease_owner = $1, lease_expires_at = now() + $2 * interval '1 millisecond',
    lease_version = j.lease_version + 1, claims = j.claims + 1, updated_at = now()
FROM next WHERE j.run_id = next.run_id
RETURNING j.run_id, j.lease_version, next.reclaimed;
-- same transaction, after the job row is locked (jobs, then runs):
-- UPDATE runs SET status = 'running', started_at = coalesce(started_at, now()),
--        reclaim_count = reclaim_count + (CASE WHEN $reclaimed THEN 1 ELSE 0 END)
--  WHERE id = $run_id RETURNING reclaim_count;
```

`claimNext` is one transaction in `JobRepository`. The claim takes only due jobs (`run_at <= now()`) whose run isn't terminal, and an expired lease counts as claimable, so recovery is the normal claim (crash-only design). The run filter is `NOT IN` the terminal statuses rather than `IN ('queued', 'running')`, because an approved run is still `waiting_approval` when its job goes `ready`; the claim is what moves it to `running`. The job state and due time do the real filtering: a `parked` or `done` job is never claimed. The `SELECT` locks only the job row; the `runs` join is a plain read. The same transaction then updates the run: status `running`, and, when `reclaimed` is true, `reclaim_count + 1` with the reclaim cap applied (9g). Lock order stays jobs, then runs. All times come from the database clock (`now()`), never the worker's.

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

**One fenced transaction per checkpoint.** A checkpoint is one commit that moves a run forward. A pure step (`condition`, `delay`, `approval`, a cap or gate refusal) has one checkpoint. A side-effect step has two: `dispatching` with the key, committed before the call, then the result. An `ai` step has one, after the call (its repair retry happens inside the same attempt). No transaction is ever open across a network call. This replaces the older wording "one transaction per step", which a side-effect step can't meet; the reading needs a D-entry (section 17).

The fenced `UPDATE jobs ... WHERE state = 'leased' AND lease_version = $n` goes first in every checkpoint and takes the job row lock for the rest of the transaction, so the step, the run and the job commit together or not at all, and no reclaim can bump `lease_version` until this transaction ends. Every other write in the checkpoint also checks `lease_version` in its own WHERE clause (`AND EXISTS (SELECT 1 FROM jobs WHERE run_id = $1 AND lease_version = $2)`). That check is a second guard, and it's sound because the fence holds the lock: a plain EXISTS on its own is a snapshot read, which a concurrent reclaim could make stale before commit. A zero-row result on any of them throws `LeaseLostError` and the whole transaction rolls back. Code shape in [CODING_STANDARDS.md section 15.3](../CODING_STANDARDS.md#153-a-side-effect-step-plan-persist-dispatch-checkpoint).

Right after the fence, every checkpoint transaction reads `runs.cancel_requested_at`. One rule, no exceptions: if it's set, the checkpoint ends the run `cancelled` instead of moving on (9h). A result checkpoint still records the attempt it has, and the retry branch doesn't schedule a retry. A fresh `dispatching` checkpoint writes no row and nothing is sent. Whenever a run ends `cancelled` or `failed`, the same transaction sets any open step row (`retry_wait`, an unsent `dispatching`, `waiting`) to `cancelled` or `failed`, so a terminal run never has an open step.

If a checkpoint, claim or api decision fails with a deadlock (`40P01`), `uow.transaction` retries the whole callback once. That's safe because a callback never does I/O, so the retry repeats only SQL. A second `40P01` surfaces as an error. With one lock order everywhere a deadlock shouldn't happen; the retry covers one we didn't foresee, and the log line says which.

**Resume.** After a claim the worker loads the run and its steps. If there's an open step row, it resumes that row with its `step_seq` and key, never allocating a new one:

| Open row | Resume does |
|---|---|
| `dispatching` | Re-send with the stored key first, even if a cancel is pending (the effect may already have happened, so finish it), then the result checkpoint, which honours the cancel flag. If the receiver answers `x-mockworld-replayed: true`, the attempt records `replayed: true` (9c) |
| `retry_wait` | Next attempt with the same key: a fresh `dispatching` checkpoint for a side effect (cancel flag checked there), then the call. An `ai` step reruns the whole attempt, first call plus repair |
| `waiting` (delay) | `resume_at` has passed (the job wasn't due before): step `succeeded` with output `{}` |
| `waiting` (approval) | Read the decided approval row: step `succeeded` with `{decision, decided_by}` |

Only when no row is open does the planner allocate `step_seq = steps_executed + 1`. Before reusing a row, the planner checks the row's `node_id` and `node_type` against the snapshot node; a mismatch fails the run with `snapshot_mismatch` (REQ-004, REQ-060). The snapshot can't change, so this only fires on a bug, but it's cheap and it stops a resume from running the wrong node under an old key.

**Retries are persisted, not slept.** When an attempt fails with a transient error and attempts are left, the result checkpoint sets the step `retry_wait` with `attempt` and `next_attempt_at` (capped exponential backoff with full jitter), sets the job `ready` with `run_at = next_attempt_at`, and clears the lease (the worker stops its heartbeat). The run stays `running`. Any worker can take the next attempt once it's due, with the same key. A permanent error, or a transient one with no attempts left, ends the step and the run `failed` with the error.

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
  Note over DB: lease_expires_at passes (lease TTL: 30 s today, 20 s proposed)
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
    A->>DB: UPDATE jobs SET state='ready', run_at=now() WHERE run_id=$r AND state='parked', COMMIT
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

Nothing else writes the table, and no row is ever moved out of `approved` or `rejected`. This refines D-006, which says "only the decision API writes that table": the worker has to create the pending row, and cancel has to close it, but only the decision API can produce the `approved` that opens a gate. A payload or model output has no path to any of these writers. The refinement needs its own D-entry (section 17).

**Gate binding.** Each approval is bound to `(run_id, node_id, gate step_seq)`. When the run reaches a `requires_approval` node at `step_seq` S, the gate looks only at the most recent approval gate this run passed before S:

```sql
-- packages/db, ApprovalRepository.latestGateBefore (planned)
SELECT id, node_id, step_seq, status
FROM approvals
WHERE run_id = $1 AND step_seq < $2
ORDER BY step_seq DESC
LIMIT 1;
-- engine: allow only if a row came back and status = 'approved'
```

So in a loop that passes the gate on every iteration, iteration 1's approval doesn't cover the sensitive node in iteration 3: iteration 3 passed a newer gate, and that one has to be approved. The UNIQUE `(run_id, step_seq)` index serves the query. The catalog's wording is looser (an approval "satisfies requires_approval checks for the rest of the run"); the project rule is stricter on purpose, because the looser rule lets one human decision authorise every later refund in a looping run. All four seeds behave the same under both rules. The rule is decided; its D-entry is pending (section 17).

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

Offline note, about the pack's mock LLM on 9001 (`AI_PROVIDER=mock`):

- As `.env.example` is configured today, `ai` steps fail before any schema check. `AI_API_KEY=` is empty, and `mock_provider.py` rejects a missing or empty bearer token with 401. Even with a key, `AI_MODEL=mock-model` gets a 404, because the mock serves only `alpha-small` and `alpha-large`. Both are 4xx, not transient, so the step fails at once with the provider's error.
- With those two fixed (`AI_MODEL=alpha-small` and a non-empty placeholder key such as `mock-key`; open item in section 17), the mock answers every prompt with a fixed prose sentence, not JSON. Every `ai` step then fails validation twice and the run ends `failed`. That's a deterministic, offline proof of schema enforcement.
- The successful AI path offline is tested with `FakeAiProvider` (quality goal 4).

### 9f. Delay that survives a restart

The `delay` executor returns `wait_until(now + seconds)` using the database clock. The checkpoint writes the step `waiting` with `resume_at`, keeps the run `running`, and sets the job `ready` with `run_at = resume_at`, lease cleared. `resume_at` is written once and never recomputed: a resume reads it, it doesn't add `seconds` again. No worker holds the run during the wait, so a `kill -9` during `wf_slow_fulfillment`'s 20 s delay loses nothing, and a restarted worker claims it once `run_at` passes. The resumed step goes `succeeded` with output `{}` and doesn't count again toward the cap.

### 9g. Step cap

Before every new `step_seq`: if `steps_executed >= limits.max_steps`, the run ends `failed` with `{"code": "max_steps_exceeded", "message": "Run exceeded limits.max_steps (12)"}`, and that failure is never retried. `wf_runaway` (cap 12) loops `check_order`, `is_shipped`, `hold` and is stopped after its 12th execution, in a few seconds (well inside the smoke test's 90 s). The count is one per `step_seq`: every new step, loop repeats included, counts; retry attempts and resumes of an open row reuse their `step_seq` and don't. That reading needs a D-entry (section 17).

Two more caps, both proposals (section 17):

- **Engine-wide ceiling.** The effective cap is `min(limits.max_steps, ceiling)`, so a definition with a huge `max_steps` can't run unbounded. Same error code. The value isn't decided; it has to sit far above every seed's cap (the largest is 50).
- **Reclaim cap.** A claim that takes an expired lease bumps `runs.reclaim_count` in the claim transaction. Over 10, that transaction ends the run `failed` with `max_reclaims_exceeded` (open step row `failed`, job `done`) instead of running it, so a run that crashes its worker every time stops crashing workers. The kill -9 drill reclaims once or twice, far below 10.

### 9h. Cancel

| Run state when cancel arrives | What happens |
|---|---|
| Terminal | 409 `run_already_terminal` |
| `queued`, delayed or waiting to retry (job `ready`, not leased) | api, under `SELECT ... FOR UPDATE` on the job row: returns 200, run `cancelled`, any open step (`waiting` or `retry_wait`) `cancelled`, job `done`, `lease_version + 1` |
| `waiting_approval` (job `parked`) | Same, plus the pending approval goes `closed` |
| Leased by a worker (even if the lease has expired) | api sets `cancel_requested_at` and returns 202. The worker reads the flag right after the fence of its next checkpoint. If the in-flight step already has a result, that checkpoint records it and ends the run `cancelled` with `error.code='cancelled'`; if the flag is there at a fresh `dispatching` checkpoint, nothing is sent and any open row goes `cancelled`. A reclaimed `dispatching` row is re-sent first and then cancelled at its result checkpoint. No further node runs either way |

The api takes the job row lock first, before touching `approvals` or `runs` (lock order jobs -> approvals -> runs, as in 9d), and without `SKIP LOCKED`, so if a worker is mid-claim the api waits for it and then sees `leased`. An expired lease still takes the flag path, so the next worker re-sends any `dispatching` step with the same key before the result checkpoint ends the run. Cancel never takes the lease away from a worker; the worker ends the run itself at a fence, which keeps the `202` case in REQ-043 true.

## 10. Concurrency and durability

### Numbers (from [.env.example](../../.env.example))

| Setting | Value | Meaning |
|---|---|---|
| `WORKER_LEASE_MS` | 30000 (proposal: 20000) | A claimed run is held for this long unless renewed |
| `WORKER_HEARTBEAT_MS` | 10000 (proposal: 5000) | Renew interval. Today two heartbeats can fail before the lease lapses; with the proposal, three |
| `WORKER_POLL_MS` | 500 | Idle poll interval for the claim query |
| `HTTP_TIMEOUT_MS` | 5000 | Per call to the mock world |
| `AI_TIMEOUT_MS` | 15000 | Per model call |
| `HTTP_MAX_RETRIES` | 3 | Retries after the first attempt, for transient errors |

**Lease numbers, proposal (section 17).** Heartbeat 5 s, TTL 20 s, both on the database clock (`lease_expires_at = now() + lease`, compared with `now()`), so worker clock skew doesn't matter. Liveness is separate from attempt length: the lease says the worker is alive, and each call has its own timeout (`HTTP_TIMEOUT_MS`, `AI_TIMEOUT_MS`), so a slow call never needs a longer lease. With 20 s, a killed worker's run is reclaimed within about 20.5 s (TTL plus one poll), well under the 90 s `wf_runaway` bound and the smoke test's waits. `.env.example` still has 30000 and 10000; changing it is part of the proposal.

The heartbeat is `UPDATE jobs SET lease_expires_at = now() + lease WHERE run_id = $1 AND state = 'leased' AND lease_version = $2`, the same WHERE as the fence, so a released job (retry, delay, approval, SIGTERM) can't be renewed by a stale timer. Releasing the job also stops the heartbeat. Zero rows means the lease is gone: the worker aborts the run's `AbortController` (cancelling any in-flight HTTP call), drops its in-memory state and goes back to claiming. It never retries the write. Retries don't wait in-process: a failed attempt releases the lease and parks the wait in `jobs.run_at` (9b), so the lease only ever covers one attempt: at most `HTTP_TIMEOUT_MS` (5 s), or for an `ai` step with the repair two calls of up to `AI_TIMEOUT_MS` each (30 s). Repair state isn't persisted, so a transient failure on either call retries the whole attempt, first call plus repair. A request in flight when the lease is lost may still land; the new owner re-sends with the same key and the receiver replays it.

On SIGTERM the worker stops claiming, finishes the current step (or, at a drain deadline, aborts it safely; steps and edge cases in 13.1.4), and releases its lease (`JobRepository.release`: job `ready`, `run_at = now()`, lease cleared), so a graceful restart resumes at once and doesn't count as a reclaim. After `kill -9` the run waits up to one lease TTL (30 s today, 20 s proposed) for the lease to lapse, unless it was in a delay, a retry wait or waiting for approval, where no lease is held.

**Two workers.** `SKIP LOCKED` hands different jobs to different workers. One job row per run means a run can't be claimed twice while its lease is live. If worker A stalls past its lease (GC pause, laptop sleep), B reclaims with `lease_version + 1`; when A wakes, its next heartbeat or checkpoint updates zero rows and it stops. This is planned as an integration test (REQ-007, REQ-104).

**Advisory lock fallback (D-003).** If fencing ever proves leaky, each checkpoint transaction also takes `pg_advisory_xact_lock(hashtext(run_id))`. It isn't on by default; it's the documented fallback.

**Optional wake-up.** `LISTEN/NOTIFY` on trigger and decision could cut the 500 ms poll delay. Not planned for Must Have; the `pg` driver supports it without new packages.

**Prior art.** None of this is new. Temporal, DBOS and Inngest all document the window where a call succeeds but its result isn't recorded, and close it the same way: persist intent, re-send with a stable key, let the receiver dedupe. DBOS's per-workflow owner check is the same fence as `lease_version`, and Temporal's split between a liveness heartbeat and per-attempt timeouts is where the lease proposal comes from. Recording each re-send as `replayed` in the trace is our own addition.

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
| A run that kills its worker every time | `reclaim_count` passes 10, run ends `failed` with `max_reclaims_exceeded` | Reclaim cap (9g, proposal) |
| Deadlock (`40P01`) in a transaction | Rolled back, retried once | No I/O inside a transaction, so the retry repeats only SQL |
| Open step row doesn't match the snapshot | Run ends `failed` with `snapshot_mismatch` | Checked before any resume (9b) |
| Dies while waiting for approval | Nothing to recover | Job parked; the decision enqueues it |
| Stalled worker wakes after reclaim | Its writes update zero rows; it stops | Fencing token (D-003) |
| Heartbeat can't reach the database | Lease lapses, worker stops on the next failed write | Same as a stall |
| Mock world down or flaky | Persisted retries with backoff; exhausted retries fail the run with the error | Same key on every retry |
| Model times out | Transient: persisted retry; then failed | Timeout on every call |
| Postgres down | Claims fail, worker backs off and retries; api returns 503 `database_unavailable` | No in-memory state to lose |
| Two approve clicks at once | One conditional update wins, the other gets 409 | `WHERE status = 'pending'` |

One gap we don't control, in the provided mock world: it checks its key cache before executing a call and stores the response only after, under separate lock holds. So if two requests with the same key are inside the mock world at once, both miss the cache and both execute. The ordinary way that happens is a timeout retry: Relay's `HTTP_TIMEOUT_MS` (5 s) fires while the first request is still being served (for example with `latency_ms` injected above 5 s), and the retry resends the same key while the first is still in flight. A stalled worker whose call overlaps the new owner's re-send is the rarer way. What we do:

- Backoff before a retry is longer than the mock's typical latency, so a timed-out request has normally finished (and stored its response) before the same key is sent again. The exact base delay is part of the open retry decision (section 17).
- Abort the in-flight call (`AbortSignal`) on timeout and on lease loss. That stops Relay waiting, but it can't recall a request the mock already received.
- Document it as a known limitation of the provided mock, not of the key scheme. A receiver that stores the key before executing wouldn't have it.
- The duplication check measures it: a duplicate would show up as two non-replayed ledger entries with the same key, and the flaky-world drill with `latency_ms` set is where to look.

## 11. Security

- **Platform auth (REQ-025).** Every contract route except `POST /hooks/{id}` needs `Authorization: Bearer <RELAY_DEMO_TOKEN>`. Missing or wrong gives 401 `unauthorized`. One token covers builder, operator and approver; role separation is Good To Have. Exempt on purpose: `/health`, `/console/` static files (the token prompt has to load, and the files carry no data) and `/docs` Swagger UI (it describes routes and carries no data). `/metrics`, proposal: not on the public port at all; both processes serve it unauthenticated on an internal metrics port that compose doesn't publish to the host, so Prometheus scrapes it inside the compose network. The alternative is `/metrics` behind the Bearer token on the main port. Open in section 17.
- **Secret comparison.** Both the Bearer token and the webhook secret use the same helper: hash both sides with `sha256`, then compare the digests with `crypto.timingSafeEqual`. The digests always have equal length, so nothing leaks through length and there's no separate length check to get wrong.
- **Webhook auth (REQ-005).** The secret is `definition.trigger.secret`, compared with that helper inside `TriggerService`, which loads the workflow; the route only extracts the `X-Relay-Secret` header. Missing and wrong give 401 or 403 (which one is open, section 17), each with its own `error.code`.
- **Injection model.** Payloads, trigger input, mock world responses and model output are all untrusted. Zod checks shape at the api boundary. Templates are path lookups with no evaluation and no second pass (D-008). Model output is Ajv-validated and can only pick enum values for anything that branches. The gate is a database query, not a prompt (D-006). Notification targets and URLs come from the definition, never from model output. The seed prompt already labels the message as untrusted, but nothing relies on that.
- **Secrets (REQ-021).** Secrets come from env. pino redacts `req.headers.authorization`, `req.headers["x-relay-secret"]`, `*.secret` and `AI_API_KEY` in one serializer. API responses redact `trigger.secret` in definitions and snapshots and any `authorization`-like header in `resolved_input`. Error bodies never echo inputs or stack traces. CI runs gitleaks (pending merge) and the hygiene check blocks key-shaped strings.
- **Least privilege.** Only the worker gets `AI_API_KEY` (and the api only when the NL compiler is on). The console has no secrets. Containers run as non-root. A planned hardening, not yet decided: separate Postgres roles for api and worker, with the worker unable to `UPDATE approvals`.
- **Outbound requests.** `http_request` can call any URL in a published definition, which is a server-side request forgery surface if definitions come from untrusted authors. For now authors are trusted (one demo token). A host allowlist is a candidate (section 17). A related gap: the path-only resolver substitutes raw strings, so a templated value with `/`, `?` or `&` in it (an `order_id` from a webhook body, say) can reshape the URL of an `http_request` or `order_action`. Whether the executor encodes, rejects or passes such values through is open (section 17).
- **Body limits.** Fastify's default body limit (1 MiB) stays unless we decide otherwise.
- **Response headers (proposal).** Every api response carries `x-content-type-options: nosniff` and `referrer-policy: no-referrer`, and `/console/` gets a Content-Security-Policy of `default-src 'self'` plus `frame-ancestors 'none'`. Check the CSP against the built `index.html` before turning it on; Swagger UI on `/docs` may need its own, looser policy. Set by hand in an `onSend` hook (no dependency) or with `@fastify/helmet` (needs George's OK). Open in section 17.
- **Rate limits (proposal).** `POST /hooks/{id}` is the one route reachable with only a per-workflow secret, so it's the first candidate for a per-IP limit with `@fastify/rate-limit` (needs George's OK). Whether other routes get one is open in section 17. A rejected request gets 429 in the contract error shape.
- **Threat model.** The OWASP API Top 10 mapping and the dependency policy are in 13.1.7.

## 12. Observability

**Logs.** pino JSON to stdout, level from `LOG_LEVEL`. Fields wherever they apply: `request_id`, `run_id`, `step_seq`, `trace_id` (REQ-027), plus `workflow_id`, `node_id`, `node_type`, `attempt`, `lease_version` and `worker_id` on worker logs. The console's `x-request-id` becomes `request_id`.

**Metrics.** prom-client on `/metrics` in both processes, off the public port: an internal metrics port that compose doesn't publish (proposal, section 11). The worker has no other HTTP server, so it starts a small `node:http` listener just for metrics; ports aren't assigned yet (section 17). The base list is the one in [PLAYBOOK.md section 7](../PLAYBOOK.md#7-observability), proposed and not built:

| Metric | Type | Labels | Answers |
|---|---|---|---|
| `relay_queue_depth` | gauge | `state` (`ready`, `leased`, `parked`) | How much work is waiting, and where |
| `relay_step_schedule_to_start_seconds` | histogram | | Time from a job being due (`run_at`) to a worker claiming it; the first sign that workers are short |
| `relay_step_duration_seconds` | histogram | `node_type`, `status` | Step latency |
| `relay_step_attempt_failures_total` | counter | `node_type`, `class` (`transient`, `permanent`) | Failed attempts: transient ones are retried while attempts last, permanent ones aren't |
| `relay_lease_reclaims_total` | counter | | Claims that took an expired lease |
| `relay_runs_ended_total` | counter | `status` (terminal statuses) | Runs finished |
| `relay_ai_tokens_total` | counter | `kind` (`prompt`, `completion`) | Token spend |

Proposed additions: `relay_idempotent_replays_total` (count of `x-mockworld-replayed: true`), `relay_ai_schema_failures_total{attempt}`, `relay_lease_lost_total`, `relay_approvals_pending`, `relay_db_pool_connections{state}` (13.1.5). No `run_id` labels. REQ-027 and REQ-061 cover the list.

**Tracing.** OpenTelemetry, off unless `OTEL_ENABLED=true`, exporting OTLP to Jaeger (addons profile). Spans: the api request, `run.trigger`, `worker.claim`, one `step.attempt` span per attempt (attributes `node_type`, `step_seq`, `attempt`, `error.class`, `replayed`), so a retried step shows each try and the wait between them, `ai.complete`, plus undici and pg auto-instrumentation. The trigger stores `traceparent` on the run. Each worker claim starts its own trace whose `worker.claim` root span carries a span link to the trigger span, not a parent, because a run can wait hours and be claimed many times (13.1.1). Every log line of the run carries the trigger's `trace_id`, so logs correlate across claims. When tracing is off, `trace_id` is still generated at trigger time and logged, so logs correlate either way. Nothing graded depends on tracing.

## 13. Configuration and deployment

Config is parsed once at startup with Zod, from `process.env` (Node 22 `--env-file` locally, no dotenv). A bad or missing value stops the process with a message naming the variable. The typed config is passed down; the engine never reads env.

| Variable | Type, default | Used by |
|---|---|---|
| `NODE_ENV`, `LOG_LEVEL` | enum, `development` / `info` | all |
| `DATABASE_URL` | url | api, worker |
| `RELAY_API_PORT` | int, 8080 | api |
| `RELAY_DEMO_TOKEN` | string, min length; refuse `change-me` outside development | api |
| `MOCK_WORLD_URL` | url, `http://localhost:9210` | worker |
| `AI_PROVIDER` | `mock` \| `direct` \| `prism` | worker (api with compiler) |
| `AI_BASE_URL`, `AI_MODEL`, `AI_API_KEY`, `AI_TIMEOUT_MS` | url, string, secret, int | same |
| `WORKER_LEASE_MS`, `WORKER_HEARTBEAT_MS`, `WORKER_POLL_MS` | int; heartbeat must be below lease / 2. Proposal: 20000 and 5000 (section 10) | worker |
| `HTTP_TIMEOUT_MS`, `HTTP_MAX_RETRIES` | int; engine config gets `maxAttempts = HTTP_MAX_RETRIES + 1` | worker |
| `OTEL_ENABLED`, `OTEL_EXPORTER_OTLP_ENDPOINT` | bool, url | api, worker |
| `NL_COMPILER_ENABLED` | bool, false. Not in `.env.example` yet | api |
| Worker metrics port, worker id, retry base/cap delay, engine step ceiling, reclaim cap, `WORKER_CONCURRENCY`, `WORKER_DRAIN_MS`, `DATABASE_POOL_MAX` | not defined yet (section 17, 13.1) | worker (pool size: api too) |

**Compose** (`compose.yaml` on `feature/compose-core`, pending merge). Core: `postgres` (16-alpine, 5432), `mock-world` (9210) and `mock-llm` (9001), both `python:3.12-slim` running the pack scripts read-only. The api and worker services come with the workspace scaffolding. `--profile addons` adds `jaeger` (16686, 4318) now and Prism-lite (8090) later. Ports are in [PROJECT_PROFILE.md](../../PROJECT_PROFILE.md).

One thing to settle before api and worker go into compose: `wf_slow_fulfillment` and `wf_runaway` hard-code `http://localhost:9210` in their `http_request` URLs, and `pack/` can't change. Inside a container, `localhost` is the container itself. Options: run the worker with host networking, run it on the host, or have the worker map `localhost:9210` to `MOCK_WORLD_URL` (a documented rewrite). Open, section 17.

**CI** (`.github/workflows/ci.yml` on `feature/ci`, pending merge). Job `check`: Postgres 16 service, `AI_PROVIDER=mock`, then `pnpm install --frozen-lockfile`, `lint`, `typecheck`, `test`, `req:coverage`, `hygiene-check.sh --all`. Job `secret-scan`: gitleaks. Add-ons absent. Integration tests use Testcontainers locally; in CI they can use the service container or Testcontainers (Docker is available on the runner), not decided. CI has no build step today; adding one is a CI change for George.

### Test harness (recommendation)

How e2e and adversarial tests start the system, so they stay offline and need no test-only switches in production config:

1. Postgres: Testcontainers locally, the CI service container in CI (`DATABASE_URL` from env), migrated once per test file.
2. Mock world: `python3 pack/scripts/mock_world.py --port 9210` as a child process, reset with `POST /admin/reset` between tests and killed after the run. It has to be 9210 because two seeds hard-code `http://localhost:9210`, so files that use the mock world run serially. If the `MOCK_WORLD_URL` rewrite in section 17 is adopted, this can move to a random port per file. GitHub's ubuntu runners have `python3`, so CI needs nothing extra.
3. api and worker: started in-process from their factory functions (`buildApi(config, deps)`, `startWorker(config, deps)`), with `MOCK_WORLD_URL=http://localhost:9210` and an injected `AiProvider` (the `FakeAiProvider` in the mode the test needs).
4. The kill -9 drill is the exception: it spawns the worker as a real process with `node:child_process` so it can `SIGKILL` it.

There's no test-only `AI_PROVIDER` value; the fake only exists as an injected dependency. Recorded as open in section 17 until the scaffolding PR lands it.

**Demo deploy** (optional, from the plan: Fly.io or Render). Needs the mock world reachable from the worker and `AI_PROVIDER=direct` or `prism`. Not designed yet, and one of the first things cut if time runs short.

### 13.1 Cross-cutting concerns

Rules that hold across api, worker, engine and db rather than inside one flow. Each part says what's decided (it follows from a D-entry or an earlier section) and what's a proposal waiting in section 17. Like the rest of this doc, none of it is built. The code-level rules for the same topics are in [CODING_STANDARDS.md](../CODING_STANDARDS.md) sections 4.1, 5 to 9 and 11.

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

- OTel's Node SDK already keeps the active span in an ALS-based context manager, so undici and pg spans nest under the active `step.attempt` span without code of ours.
- Proposal (section 17): `observability/log-context.ts` keeps `{ request_id, run_id, step_seq }` in an `AsyncLocalStorage` (`node:async_hooks`, built in). The api's request hook and the runner, around each step, enter it, and a pino `mixin` reads it, so log lines from code that wasn't handed the bound logger still carry the ids. Child loggers bound per claim (CODING_STANDARDS 11) stay the main path. Each field has one source, so a line never carries `run_id` twice.

**ALS context doesn't cross the queue.** The trigger commits and returns. The worker claims seconds or hours later, in another process. So the trace context is stored, and the worker links to it instead of nesting under it:

1. The api writes `runs.trace_id` and `runs.trace_parent` (the W3C `traceparent` of the `run.trigger` span) in the trigger transaction (section 7). With tracing off, `trace_id` is still generated and `trace_parent` stays null.
2. Each claim starts a new trace in the worker. Its `worker.claim` span is a root span with a span **link** to the context parsed from `trace_parent`. The `step.attempt` spans of that claim are its children.
3. Why a link and not a parent: a run can wait hours for an approval or a delay and be claimed many times. Parenting every later claim on a request span that ended hours ago makes one trace that stays open and keeps growing, and trace backends group, sample and time out by trace. A link keeps each claim a short trace that still points back at the trigger.
4. Every worker log line carries the run's `trace_id`, the one set at trigger time, whichever trace the current span is in. That keeps `trace_id` the single id that finds every log line of a run, tracing on or off (REQ-027). With tracing on, the OTel pino instrumentation also injects the active span's ids. Its output keys are configurable; set them to names other than `trace_id` (proposal: `otel_trace_id`, `span_id`) so it doesn't overwrite the run's id.
5. Outbound calls carry the `traceparent` of the current `step.attempt` span (undici instrumentation does this), so a Prism-lite call joins the step's trace (REQ-126).

#### 13.1.2 Transactions, ACID and isolation

**Decided by design (D-entry pending, section 17): READ COMMITTED**, the Postgres default, stated explicitly. `uow.transaction` opens every transaction at `read committed` through Kysely's `setIsolationLevel`, so nobody changes it by accident in a role or connection setting. Correctness comes from three tools, not from a stricter level:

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
| Consistency | CHECK constraints on every status column (the six run statuses among them), the `decided_by`/`decided_at` CHECK, the unique constraints above and the foreign keys (section 7). The engine's state-machine table rejects an illegal transition before any SQL runs. `steps_executed` is bumped only on a row's first insert |
| Isolation | READ COMMITTED plus row locks, guarded UPDATEs and one lock order, jobs -> approvals -> runs (and steps), in api and worker alike. A deadlock (`40P01`) is retried once by `uow.transaction` (9b) |
| Durability | A commit is the ack. `synchronous_commit` stays `on` (the default) and so does `fsync`; data lives on the `pgdata` volume. The api returns 202 only after the trigger commits, and the kill -9 drill and the failure table (section 10) assume a committed checkpoint survives any crash. With `synchronous_commit = off`, a Postgres crash could lose a run whose `run_id` was already returned |

Rules:

- No outbound call inside a transaction ([CODING_STANDARDS.md section 8](../CODING_STANDARDS.md#8-async-and-io)). A transaction is a few statements with no I/O, so it holds the job row lock for milliseconds.
- `40P01` is retried once, then surfaces. `40001` shouldn't happen at READ COMMITTED; if it does, it surfaces with no retry, because it means something is running at a stricter level by mistake.
- A unique violation (`23505`) becomes a typed outcome in the repository (`{ kind: 'duplicate' }`), never a 500.
- Proposal (section 17): session timeouts on pool connections. `idle_in_transaction_session_timeout` so a transaction leaked by a bug can't hold a job row lock forever, `lock_timeout` on the api's `lockForUpdate`, and `statement_timeout` as a backstop. Values not decided.

Edge cases:

- If a heartbeat arrives while a checkpoint of the same run holds the job row lock, then it waits, and if that checkpoint released the job (retry, delay, park or end), the heartbeat re-checks, sees `state` isn't `leased`, and gets 0 rows. That isn't a lost lease. Proposal (section 17): the runner never sends a heartbeat while that run's checkpoint is open, and it ignores a 0-row heartbeat for a job it has already released.
- If two checkpoints with the same `lease_version` both leave the job `leased`, then both pass the fence. That can't happen by design, because only the lease holder writes and the runner runs one step per run at a time. The test below covers the races where it matters.

Proposed test (REQ-065), in `packages/db/test/integration/repositories/job-repository.int.test.ts` with two connections:

1. A opens a checkpoint at `lease_version = v` and releases the job, keeping its transaction open. B starts a checkpoint at the same `v`; its fence blocks. A commits. B's fence matches 0 rows, B throws `LeaseLostError` and writes nothing.
2. A claims the expired lease (`v + 1`) while B's fence at `v` waits. A commits. B gets 0 rows.
3. Inside `uow.transaction`, `SHOW transaction_isolation` returns `read committed`.

#### 13.1.3 Idempotency end to end

| Path | Rule | Status |
|---|---|---|
| Outbound side effects | `Idempotency-Key: {run_id}:{step_seq}` (D-004), persisted with the `dispatching` row before the call, reused on retry and reclaim; the receiver replays (9c) | Decided |
| AI calls | No receiver dedupes. Prism-lite never dedupes on the key (REQ-128), because the repair retry reuses `{run_id}:{step_seq}` with a different body | Decided |
| Webhook and manual trigger | No inbound dedupe. The same POST twice creates two runs (REQ-005). A caller that retries after a lost 202 gets a second run, and each run's effects are still once each (section 10, failure table) | Decided |
| Approve and reject | Job row lock, then `UPDATE approvals ... WHERE status = 'pending'`. 0 rows is 409 `approval_already_decided`, or 404 for an unknown id (9d). A double click is one decision and one 409 | Decided |
| Cancel | Terminal run: 409 `run_already_terminal`. Not leased: 200 and the run is terminal, so a second cancel is a 409. Leased: 202 and the flag is set (9h). A repeat cancel while the flag is set: proposal, 202 again, keeping the first `cancel_requested_at` (`coalesce`) | Decided; repeat is a proposal |
| Resume and delay | The open step row is reused with its `step_seq` and key; `resume_at` is written once (9b, 9f) | Decided |
| Migrations | node-pg-migrate records what it applied, so running `up` again applies nothing new | Planned |
| Seeding | Proposal: the seed loader upserts by workflow id, so a second run changes nothing (open as "Seeding", section 17) | Proposal |

An opt-in `Idempotency-Key` on `POST /hooks/{id}` and the manual trigger is an open proposal only (section 17). It would leave requests without the header exactly as they are, so REQ-005 still holds, and it isn't planned for v1.0.

#### 13.1.4 Resilience

Most of this is designed elsewhere. This table links it instead of repeating it.

| Concern | Where | In short |
|---|---|---|
| Timeouts | Section 6 (`AiProvider`), section 10 numbers, [CODING_STANDARDS.md section 8](../CODING_STANDARDS.md#8-async-and-io) | `HTTP_TIMEOUT_MS` (5 s) and `AI_TIMEOUT_MS` (15 s), combined with the run's signal through `AbortSignal.any`; the console's `apiFetch` has its own (5.1) |
| Error classes | Section 6 `retry`, 9e | Transient: timeouts, connection errors, 5xx, 408, 429. Everything else is permanent, `ai_output_invalid` after the repair included |
| Retries | 9b | Persisted as `retry_wait` with `next_attempt_at`, full jitter applied in `attempt-runner.ts`, lease released while waiting, `maxAttempts = HTTP_MAX_RETRIES + 1`. Base and cap delays open (section 17) |
| Deadline header | Section 6 | `x-prism-timeout-ms`, the time left on the call's own timeout (proposal) |
| Gateway retries | [addons.md section 3](addons.md#3-prism-lite-gateway-req-120) | Prism-lite makes one pass over its chain; only Relay retries |
| Dead letter | 9g | The reclaim cap: over 10 reclaims, the run ends `failed` with `max_reclaims_exceeded`. That run is the dead letter. There's no separate table; operators find these runs by `error.code`, and nothing retries them automatically |
| Runaway runs | 9g | Step cap, plus the proposed engine-wide ceiling |

Not designed yet: the api's own server timeouts. Proposal (section 17): set Fastify's request and keep-alive timeouts explicitly in `app.ts` instead of relying on defaults. Values not decided.

**Graceful SIGTERM drain (planned, REQ-066).** Goal: a planned restart loses no work and isn't counted as a reclaim.

1. On SIGTERM or SIGINT, `runner/shutdown.ts` stops the poll loop. No new claims.
2. The in-flight attempt runs to the end and commits its result checkpoint, up to a drain deadline (proposal: `WORKER_DRAIN_MS`, section 17).
3. At the deadline, the runner aborts each run's `AbortController` and commits nothing for the aborted attempt.
4. For every lease still held, `JobRepository.release(lease, now())` (fenced) sets the job `ready`, and the heartbeat stops.
5. The worker closes its metrics listener, ends the pg pool, shuts down the OTel SDK (which flushes spans) and exits 0.

Edge cases:

- If the aborted attempt was a side effect, then its `dispatching` row and key are already committed, so the next claim re-sends with the same key, because that's the crash path minus the lease wait. The receiver replays the call if the first one landed.
- If the aborted attempt was an `ai` step, then nothing was committed and the next claim reruns it. Tokens may be spent twice, the known limitation in section 10.
- If `release` matches 0 rows, then the lease was already lost and there's nothing to do.
- If the process is killed before it releases, then it's the kill -9 case: the lease lapses and another worker reclaims. Docker's default stop grace period is 10 s, shorter than an `ai` attempt with its repair (up to 30 s), so compose should give the worker a `stop_grace_period` longer than the drain deadline (proposal, section 17).

The api drains with `fastify.close()`, which stops accepting connections and waits for in-flight requests, then ends its pool and shuts down the OTel SDK.

**Per-worker concurrency.** The runner holds at most `WORKER_CONCURRENCY` runs at once and claims only when it has a free slot, so backpressure stays pull-based (section 2). The setting isn't defined yet; proposal: default 1 (section 17).

Proposals and stances:

- **LISTEN/NOTIFY wake-up, polling as the fallback** (section 17). Trigger, approve and every job release would `NOTIFY` in the same transaction, which Postgres delivers at commit; each worker `LISTEN`s on one dedicated connection and claims at once. Polling stays: a notification is lost while the listener's connection is down, and delayed jobs (`run_at` in the future) need the poll anyway. Costs one connection per worker. After v1.0. Section 10 already notes the `pg` driver supports it.
- **No circuit breaker in core.** Workers already back off per step with persisted, jittered retries, so a down mock world sees a few attempts per run, not a storm. A breaker's state lives in one process, so N workers would each hold a different view of the same upstream. And it would turn a short outage into fast failures that burn attempts, so runs in the `mode: down` drill would fail sooner instead of finishing after the restore (REQ-012). If one is ever needed, it goes in the client for that one upstream, after a D-entry.
- **No sagas or compensation.** The catalog has no compensating node, so a failed run doesn't undo the side effects before it: a sent email stays sent. The controls sit before the effect instead: the approval gate before `order_action` (D-006, 9d), and idempotent receivers so a retry never doubles an effect (9c). A run that fails after a side effect is left for a person to read in the trace, and this goes in the README's known limitations.

#### 13.1.5 Scalability

Honest scale: the capstone runs one api and one worker by default, a few dozen runs in the demo and drills, two workers in the two-worker test, and 50 parallel requests in the Prism-lite reservation test. Nothing here is load-tested, and no throughput number is claimed. If one is ever quoted, it gets measured first and recorded in [EXPERIMENTS.md](../../EXPERIMENTS.md).

**One worker** runs at most `WORKER_CONCURRENCY` attempts at once (proposed default 1). Delays, retry waits and approvals hold no worker and no lease, so a 20 s delay or a pending approval costs a row, not a slot. Throughput is bounded by attempt latency.

**N workers.** Start more processes. `SKIP LOCKED` hands each one different jobs: no coordination, no leader, no partitioning. One job row per run plus the fence means a run is never held twice (section 10, REQ-104).

**Connections.**

- Per worker: `WORKER_CONCURRENCY + 1`. One per in-flight run, used for its checkpoints and its heartbeat, which the runner serialises per run (13.1.2), plus one for the claim loop. One more with LISTEN/NOTIFY.
- All workers: workers × (concurrency + 1).
- Per api process: one `pg.Pool`. Its size isn't configurable yet; proposal: `DATABASE_POOL_MAX` (section 17). node-postgres defaults to 10.
- The budget: api processes × api pool + workers × (concurrency + 1) + one for `migrate` + Prism-lite's pool (addons only) + room for `psql` must stay under Postgres `max_connections`, which defaults to 100, minus `superuser_reserved_connections` (3 by default). Core compose with the defaults uses about a dozen.
- Proposal: a `relay_db_pool_connections{state}` gauge (`total`, `idle`, `waiting`) from the pool's counters. A non-zero `waiting` is the first sign the pool is too small.

**Indexes.** The claim is served by the partial indexes already in section 7: `jobs (run_at) WHERE state = 'ready'` and `jobs (lease_expires_at) WHERE state = 'leased'`. Its OR across the two states can use both, then sorts the few due rows by `run_at`. Confirm that with `EXPLAIN` in the job repository's integration test once the schema exists, instead of guessing. Also in section 7: `runs (workflow_id, created_at desc)`, `runs (status)`, the partial pending index on `approvals`, and `steps (run_id, step_seq)`. Missing: unfiltered `GET /runs` lists newest first and the lean pagination uses a `created_at` cursor, which nothing indexes. Proposal (section 17): `runs (created_at desc, id)`.

**Data growth.** Every run keeps its snapshot, every step its resolved input and output, and `ai` steps keep the prompt and raw model text in `attempts`. Nothing is purged. Retention is an open decision (section 17). Proposal: a purge command that deletes terminal runs older than N days in batches, with their steps, approvals and job rows, and never touches a run that isn't terminal. Run ids are random UUIDs, so a purge can't make an id repeat (section 7). Not for v1.0.

**List limits.** `GET /runs` pagination is open (section 17, lean `limit` plus a `created_at` cursor, REQ-044). Proposal: a hard maximum page size as well, value not decided, so one call can't read the whole table. `GET /approvals?status=pending` returns a list per the contract and stays unpaginated for v1.0, since pending approvals are few. `GET /runs/{id}` returns every step, which the step cap bounds (the largest seed cap is 50), and so does the proposed engine ceiling.

**Scale signals.** `relay_queue_depth{state="ready"}` rising together with `relay_step_schedule_to_start_seconds` means workers are short: add concurrency or workers, then check the connection budget. Schedule-to-start rising while the pool gauge shows `waiting` means the pool or the database is the limit, not the worker count.

#### 13.1.6 Deployment and release

The graded target is core `docker compose up` on a fresh clone. Anything beyond it (Fly.io, Render) is a stretch ("Demo deploy" above).

**Dockerfile standard (planned).** One per app for `apps/api` and `apps/worker`, not written yet (section 15 lists the image as "node:22 base, variant TBD").

| Rule | Why |
|---|---|
| Multi-stage. The build stage runs `pnpm install --frozen-lockfile` and `pnpm build`, then `pnpm deploy --filter <app> --prod <dir>` copies the app with production dependencies only; the runtime stage copies that directory | No dev dependencies, compiler or TypeScript sources in the image |
| Base image pinned to an exact Node 22 version tag or a digest. Variant and tag-vs-digest open (section 17) | The same image on every build |
| Runs as the image's non-root `node` user | Least privilege (section 11) |
| `CMD ["node", "dist/main.js"]` in exec form | `node` receives SIGTERM directly, so the drain in 13.1.4 runs |
| `HEALTHCHECK` with `node -e` and the built-in `fetch` against `/health` (api) or the metrics listener (worker) | Slim images may not have `curl` |
| No secrets in any layer: `.dockerignore` excludes `.env`, and config arrives as env at run time | gitleaks scans the repo, not images |
| `NODE_ENV=production` | Config refuses the `change-me` token outside development (section 13) |

**Migrations before start (planned, REQ-067).** Goal: the schema is migrated before any new api or worker process starts, and the previous image still runs on it.

1. A one-shot `migrate` service in compose runs node-pg-migrate `up` against `DATABASE_URL`, then exits.
2. `api` and `worker` declare `depends_on` with `migrate: condition: service_completed_successfully` and `postgres: condition: service_healthy`.
3. Every migration is expand/contract: a release only adds (a table, a nullable column, an index). Code stops using a column first; the drop ships in a later release.
4. Forward-only, as the "Migration policy" lean says (section 17). A bad migration is fixed with a new one, never a down migration.

Edge cases:

- If `migrate` fails, then api and worker don't start, because compose waits for it to succeed.
- If two `migrate` runs start at once, then only one applies, because node-pg-migrate takes a lock by default.
- If a release has to drop or rename something, then it's split across two releases, because the previous image, which is the rollback target, still reads the old column.

**Liveness and readiness.** `/health` is liveness (REQ-046): no database check, no data, and it's what `HEALTHCHECK` calls. Proposal (REQ-069, section 17): `/ready` runs `SELECT 1` with a short timeout and returns 200, or 503 `database_unavailable` in the contract error shape, with no auth and no data. The contract fixes only the routes the smoke test uses and leaves the rest to us, so an extra ops route fits.

**Shutdown order.** Worker: the drain in 13.1.4. Api: `fastify.close()`, then the pool, then the OTel SDK.

**Config validation at boot** is in section 13: a container with a bad or missing variable exits at once naming it, so `docker compose logs` shows the cause (REQ-070).

**Release.** The process is in [PLAYBOOK.md section 11](../PLAYBOOK.md#11-dependencies-ci-versions-and-tags): every PR adds a `CHANGELOG.md` line under `[Unreleased]`, George moves it under the version at tag time, and only George creates SemVer tags, never on red CI. `v1.0-graded` is the grade gate.

Rollback. Goal: get back to the last good tag without losing runs.

1. Find the last good tag (`git tag --list 'v*'`) and read its `CHANGELOG.md` entry.
2. Stop the worker with `docker compose stop worker`, which sends SIGTERM, so it drains and releases its leases.
3. Check out the tag and rebuild: `docker compose up -d --build api worker`. Don't run any down migration: the schema stays expanded and the old image runs on it.
4. Run `pnpm verify:smoke`, and check that a run that was in flight resumes.
5. George records the rollback in `CHANGELOG.md`.

Edge cases:

- If the bad release already ran a contract step (a drop), then the previous image can't run on the schema, because it still reads that column. That's why drops wait a release. Backups and restore aren't designed.
- If runs started on the bad release, then they resume on the old one from their snapshots, because the snapshot is what a run executes (REQ-004).

#### 13.1.7 Security practices

The controls are in section 11 and the console's in 5.5 and 5.10. This table maps them to the [OWASP API Security Top 10 (2023)](https://owasp.org/API-Security/editions/2023/en/0x11-t10/) so gaps are visible.

| Risk | Relay surface | Control (planned) | Gap or proposal |
|---|---|---|---|
| API1 Broken object level authorization | Every workflow, run and approval by id | Single tenant with one demo token for every persona, as the contract allows. Any token holder can read any object; random ids aren't a control | Accepted and stated. Per-object checks come with role separation (Good To Have) |
| API2 Broken authentication | Bearer token on platform routes, `X-Relay-Secret` on `/hooks` | sha256 + `timingSafeEqual` helper, distinct 401/403 codes, `change-me` refused outside development, console token in `sessionStorage` (11, 5.5) | No limit on failed attempts. Proposal: rate limit on `/hooks` (below) |
| API3 Broken object property level authorization (mass assignment, oversharing) | Request bodies we own; every response | Zod `.strict()` objects on owned bodies, so unknown keys are rejected ([CODING_STANDARDS.md section 7](../CODING_STANDARDS.md#7-validation)). Trigger `input` and webhook bodies stay arbitrary JSON, as the contract needs, and are only ever data (D-008). Response mappers pick fields and redact secrets (REQ-045) | Unknown keys inside a node's `params` (section 17) |
| API4 Unrestricted resource consumption | Bodies, runs, model calls, lists | 1 MiB body limit (11), step cap and proposed ceiling (9g), a timeout on every call, capped attempts, proposed page-size cap (13.1.5) | Proposal: `@fastify/rate-limit` on `/hooks`. Token and wall-clock caps are Good To Have (REQ-103) |
| API5 Broken function level authorization | Build, operate and approve routes | One token covers all three roles, stated (section 11) | Role separation is Good To Have |
| API6 Unrestricted access to sensitive business flows | Refunds and replacements through `order_action` | Database gate (D-006) with the most-recent-gate binding (9d), tested by the adversarial corpus | None |
| API7 Server-side request forgery | `http_request` URLs | Authors are trusted (one token). URLs and targets come from the definition, never from model output (11) | Host allowlist and URL-segment encoding are open (section 17). Proposal: the client doesn't follow redirects |
| API8 Security misconfiguration | Response headers, error bodies, `/docs`, `/metrics` | No stack traces or inputs in error bodies, `/docs` carries no data, `/metrics` off the public port (proposal, 11) | Proposal: security headers and a CSP for `/console/` (section 11) |
| API9 Improper inventory management | The route list | OpenAPI at `/docs` lists every route, the disabled compile route included (REQ-047). Add-ons off by default | None |
| API10 Unsafe consumption of APIs | Mock world responses, model output | Zod on the upstream fields we read, Ajv 2020-12 with enums on AI output (D-007), timeouts on every call. Upstream data never becomes a URL, a target or an approval | None |
| Injection (not in the 2023 list; it was API8 in 2019) | Templates, SQL, prompts, logs | Path-only templates in one pass with `Object.hasOwn` (D-008, REQ-062). SQL only through Kysely parameters, `sql.raw` banned. Prompt injection can't open the gate or pick a target, proved by the triage corpus ([addons.md section 1](addons.md#1-support-triage-injection-corpus-req-110)). pino writes values as escaped JSON | None |

**Dependency policy (proposal, needs George's OK, PLAYBOOK section 11).**

- `pnpm-lock.yaml` is committed with the scaffolding PR. CI already installs with `pnpm install --frozen-lockfile` (pending merge).
- Exact pins, as the dependency request already does, plus `save-exact=true` in an `.npmrc` so `pnpm add` keeps it that way.
- `pnpm audit --prod` as a CI step. The failing severity isn't decided. It's a CI change.
- Renovate or Dependabot once the repo has a GitHub remote; it's local-only today (PLAYBOOK section 2). Every bump is still a PR George approves.
- `pnpm.onlyBuiltDependencies` in the root `package.json` lists the few packages allowed to run install scripts (esbuild, which tsx uses, is the likely one). pnpm 9 runs every package's install scripts unless told otherwise.

## 14. Add-ons

The add-ons come after the `v1.0-graded` gate, in D-011 order, and each has its own section in [addons.md](addons.md): architecture, interfaces, storage, tests and eval, flag, risks, and what's cut.

| Add-on | Lives in | Plugs in through | Off by default via |
|---|---|---|---|
| 1. Support-triage injection corpus (REQ-110) | `examples/support-triage`, `test/adversarial` | The normal webhook on `wf_support_triage`; `FakeAiProvider` modes; real-model eval with `AI_PROVIDER=direct` | Not loaded by core; tests run in `pnpm test` on the fake |
| 2. NL workflow compiler (REQ-101) | Proposed `packages/nl-compiler` + one api route | `AiProvider` and the publish validator as referee; the compiler is pure. Route -> controller -> `CompileService`, which calls the compiler and writes the draft through `WorkflowRepository`, the same method `POST /workflows` uses | `NL_COMPILER_ENABLED=false` |
| 3. Prism-lite gateway (REQ-120) | Separate service, location not decided | `AI_PROVIDER=prism` changes only the provider's base URL and key | `--profile addons`, `AI_PROVIDER=mock` |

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
```

None of them change engine semantics: the gate, cap, key scheme, status set and AI retry rule are the same with every add-on on or off. Retries stay Relay's: Prism-lite makes one pass over its fallback chain and never retries on its own, so one Relay attempt is a bounded number of upstream calls.

## 15. Technology and dependencies (full scope)

Versions come from the dependency request for the workspace scaffolding (kept outside the repo, pending George's approval), pinned exactly on first install. "TBD" means not chosen. Status: **requested** (in the request, not approved yet), **not yet requested**, **provided** (in the repo or pack), **pending merge** (on an unmerged branch), **built-in** (no package).

### Root dev tooling

| Package or tool | Version | Purpose | Status |
|---|---|---|---|
| Node.js | 22.x LTS | Runtime | provided (`engines` in package.json) |
| pnpm | 9.15.0 | Workspaces | provided (`packageManager`) |
| typescript | 6.0.3 | Compiler | requested; conflicts with PROJECT_PROFILE.md (5.x), George to settle |
| @types/node | 22.20.7 | Node types | requested |
| tsx | 4.23.15 | Run TS in dev and scripts, watch mode | requested |
| vitest | 5.1.2 | Test runner, all workspaces | requested |
| eslint | 10.15.0 | Lint | requested |
| @eslint/js | 10.0.1 | Base rules | requested |
| typescript-eslint | 8.74.0 | TS rules | requested |
| prettier | 3.10.1 | Format | requested |

### packages/db

| Package | Version | Purpose | Status |
|---|---|---|---|
| pg | 8.23.1 | Driver, also `LISTEN/NOTIFY` if used | requested |
| @types/pg | 8.23.1 | Types | requested |
| kysely | 0.29.9 | Typed SQL builder | requested |
| node-pg-migrate | 9.0.0 | Plain SQL migrations | requested |
| @testcontainers/postgresql | 12.2.2 (dev) | Real Postgres in integration tests | requested |
| zod | 4.6.7 | Parse JSON columns on read | requested (listed under packages/engine); add to this package.json too |

### packages/clients (proposed)

| Package | Version | Purpose | Status |
|---|---|---|---|
| undici | 8.13.1 | HTTP client, `AbortSignal.timeout`, `MockAgent` for unit tests | requested under packages/engine; moves here per [CODING_STANDARDS.md](../CODING_STANDARDS.md) |
| zod | 4.6.7 | Parse the upstream response fields we read | requested (listed under packages/engine); add here too |

### packages/engine

| Package | Version | Purpose | Status |
|---|---|---|---|
| ajv | 8.20.0 | JSON Schema 2020-12 for AI output | requested |
| ajv-formats | 3.0.1 | `email`, `date-time` | requested |
| zod | 4.6.7 | Definition parsing, env config | requested |

### apps/api

| Package | Version | Purpose | Status |
|---|---|---|---|
| fastify | 5.12.8 | HTTP server, `inject()` for route tests | requested |
| fastify-type-provider-zod | 7.0.0 | Zod route schemas and OpenAPI | requested |
| @fastify/swagger | 9.9.5 | OpenAPI document | requested |
| @fastify/swagger-ui | 6.1.5 | Browsable docs | requested |
| pino | 10.4.0 | Logs | requested |
| prom-client | 15.1.3 | `/metrics` | requested |
| pino-pretty | 13.2.0 (dev) | Readable local logs | requested |

### apps/worker

| Package | Version | Purpose | Status |
|---|---|---|---|
| pino | 10.4.0 | Logs | requested (listed under apps/api, marked "also used by the worker"); goes in the worker's package.json too |
| prom-client | 15.1.3 | `/metrics` | same |
| pino-pretty | 13.2.0 (dev) | Local logs | requested under apps/api; add to the worker's dev dependencies too |
| `node:http` | built-in | Metrics listener | built-in |
| engine, db | workspace | Execution | workspace |

### apps/console

| Package | Version | Purpose | Status |
|---|---|---|---|
| react, react-dom | 19.3.1 | UI | requested (week 3) |
| @types/react | 19.3.3 | Types | requested |
| @types/react-dom | 19.3.0 | Types | requested |
| vite | 8.3.8 | Dev server, proxy, build | requested |
| @vitejs/plugin-react | 6.3.0 | JSX, fast refresh | requested |
| @tanstack/react-query | 5.108.4 | Server state, polling, mutations | requested |
| Router | none (hash router, 5.3) | Routing | candidate gap below |
| @testing-library/react, @testing-library/user-event, jsdom or happy-dom | TBD | Component tests | not yet requested |
| @playwright/test | TBD | Browser e2e | not yet requested |

### Observability (api and worker)

| Package | Version | Purpose | Status |
|---|---|---|---|
| @opentelemetry/api | 1.10.0 | Span API | requested |
| @opentelemetry/sdk-node | 0.301.2 | SDK | requested |
| @opentelemetry/exporter-trace-otlp-http | 0.301.2 | OTLP to Jaeger | requested |
| @opentelemetry/auto-instrumentations-node | 0.83.1 | http, undici, pg, pino instrumentation | requested |

### Test tooling

| Package or tool | Version | Purpose | Status |
|---|---|---|---|
| vitest | 5.1.2 | Unit, integration, e2e, adversarial runner | requested |
| @testcontainers/postgresql | 12.2.2 | Integration: SKIP LOCKED, leases, two workers | requested |
| testcontainers (core) | TBD | Only if a test starts a non-Postgres container (mock world in a Python image) | comes in transitively; not yet requested as a direct dependency |
| undici `MockAgent` | (undici) | HTTP fakes in unit tests | built-in to undici |
| fastify `inject()` | (fastify) | Route tests without a socket | built-in to fastify |
| `node:child_process` | built-in | Kill -9 harness: spawn and `SIGKILL` the worker | built-in |
| Python 3.9+ | provided | `smoke_test.py`, `duplication_check.py`, mocks | provided |
| @vitest/coverage-v8 | TBD | Coverage reports | not yet requested |

### Add-ons

| Area | Package or tool | Version | Purpose | Status |
|---|---|---|---|---|
| examples/support-triage | none (JSON fixtures, pack payloads) | | Corpus runs through the normal API | provided pieces |
| NL compiler | none beyond engine (ajv, zod) and `AiProvider` | | Zod 4 `z.toJSONSchema` covers schema export | requested pieces |
| NL compiler eval | real pinned model | TBD | `pnpm eval:nl` accuracy | not chosen |
| Prism-lite | fastify, pg, undici, zod, pino, prom-client | same pins as above | Gateway service | requested pieces, needs its own package.json |
| Prism-lite | autocannon | TBD | Load test from the plan | not yet requested |
| Prism-lite | second mock provider (`mock_provider.py --name beta`) | provided | Failover target | provided script |

### CI actions (feature/ci)

| Action | Version | Purpose | Status |
|---|---|---|---|
| actions/checkout | v4 | Checkout | pending merge |
| pnpm/action-setup | v4 | pnpm from `packageManager` | pending merge |
| actions/setup-node | v4 | Node 22, pnpm cache | pending merge |
| gitleaks/gitleaks-action | v2 | Secret scan | pending merge |
| Service image postgres | 16 | DB for tests | pending merge |

### Compose services and images

| Service | Image | Status |
|---|---|---|
| postgres | postgres:16-alpine | pending merge |
| mock-world, mock-llm | python:3.12-slim + `pack/scripts` | pending merge |
| jaeger (addons) | jaegertracing/all-in-one:1 | pending merge |
| api, worker | node:22 base, variant TBD | not yet written |
| console static (if separate) | TBD | open decision (5.9) |
| prism-lite, mock-llm-beta (addons) | TBD | not yet written |

### Provided pack

Python 3.9+ standard library only, no install: `mock_world.py`, `mock_provider.py`, `smoke_test.py`, `duplication_check.py`, `validate_pack.py`, plus the data files. Status: provided, never edited.

### Gaps: needed by the scope, not in dependency-request.md

Each is a **candidate, needs decision**. The default answer is no new dependency where Node 22 or an existing package covers it.

| Candidate | Needed for | Lean | Why |
|---|---|---|---|
| pino-pretty in apps/worker (dev) | Readable worker logs | Yes | pino and prom-client are already requested for the worker; this is only a placement note for the worker's package.json |
| @testing-library/react + user-event + jsdom (or happy-dom) | Console component tests | Yes, when console work starts | No built-in way to render React in Vitest |
| @playwright/test | Browser e2e for the console demo flow | Maybe | UI isn't graded; API-level e2e covers behaviour. Worth it if the demo flow keeps breaking |
| Router (TanStack Router or React Router) | Console routing | No | Five routes; a hash router is ~40 lines |
| msw | API fakes in component tests | No | Injecting a fake `fetch` into the client does the job |
| openapi-typescript | Generated console types | No, if `packages/contract` (5.4) is chosen | Only needed for option B |
| @fastify/static | api serves the console build | Yes if compose option 1 (5.9) | Otherwise a separate static image |
| @fastify/cors | Cross-origin console | No | Vite dev proxy and same-origin serving avoid CORS |
| nock | HTTP mocking | No | Doesn't intercept undici; `MockAgent` does |
| testcontainers (core, direct) | Mock world container in integration tests | Maybe | Only if we don't run the mock world as a plain child process |
| @vitest/coverage-v8 | Coverage numbers | Maybe | Nice for the report, not required |
| fast-check | Property tests for the template resolver and validator | Maybe | Cheap way to fuzz path lookups; plain cases may be enough |
| concurrently | Run api, worker, console together in dev | No | `pnpm -r --parallel dev` and `tsx watch` cover it |
| ulid | Sortable ids | No | `crypto.randomUUID()`; ordering comes from `created_at` and `step_seq` |
| kysely-codegen | Generate DB types from the schema | No | Hand-written table types; migrations are small |
| autocannon | Prism-lite load test | Maybe | 50 parallel requests with `Promise.all` and undici is enough for the over-admission test |
| eslint-plugin-react-hooks, globals | Console lint | Yes, with console | Hooks rules catch real bugs; flat config needs `globals` for browser |
| eslint-config-prettier | Lint/format overlap | Probably no | typescript-eslint's recommended set has no formatting rules |
| gitleaks CLI (local) | Run the CI secret scan locally | Maybe | Hygiene check covers the common patterns; also gitleaks-action needs a license key on organization accounts, so check before the repo moves to an org |
| Redocly or similar OpenAPI lint | API docs quality | No | Swagger UI is enough for the deliverable |
| cron parser | Schedule triggers | No, not planned | Good To Have only; the NL compiler may emit schedule triggers that publish but don't fire |
| Real model provider SDK | Direct provider | No | OpenAI-compatible HTTP over undici covers it (D-010) |
| @fastify/helmet | Security headers and the `/console/` CSP (11, 13.1.7) | Maybe; needs George's approval | Hand-set headers in an `onSend` hook cover the short list with no dependency |
| @fastify/rate-limit | Per-IP limit on `POST /hooks/{id}` (11, 13.1.7) | Yes if a limit is adopted; needs George's approval | In-memory store is enough for one api process; no Redis |
| Renovate or Dependabot | Dependency update PRs (13.1.7) | Yes once a GitHub remote exists; needs George's approval | Config file only, no package. Every bump still goes through review |
| `pnpm audit` in CI | Known-vulnerability check (13.1.7) | Yes; needs George's approval as a CI change | Built into pnpm, no package |

### Left out on purpose (from the request)

- No ORM, no Redis, no job library (pg-boss, BullMQ). The queue is our own `SKIP LOCKED` table, which is the graded design.
- No axios or got. undici covers it.
- No dotenv. Node 22 has `--env-file`.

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
| D-011 Add-on order: corpus, compiler, Prism-lite (pending merge) | 14, [addons.md](addons.md) |

## 17. Open decisions (each needs a D-entry)

| Decision | Options | Lean | Decide by |
|---|---|---|---|
| Approval binding | Decided in 9d: bound to `(run_id, node_id, gate step_seq)`, most recent gate before the sensitive step. Only the D-entry is pending | Write the D-entry | With the approvals work (week 2) |
| Refine D-006 (who writes approvals) | D-006 says only the decision API writes `approvals`; in the design the worker inserts `pending` and cancel sets `closed` (9d) | New D-entry that supersedes the wording of D-006 | With the approvals work |
| Status for triggering a draft | 400 or 409 | 409 `workflow_not_published` | Trigger work |
| Wrong vs missing webhook secret | 401 for both, or 401 missing / 403 wrong | 401 missing, 403 wrong, distinct codes | Webhook work |
| Invalid definition | 400 or 422 | 422 with the validator's code | Publish work |
| Migration policy | Forward-only, or allow down migrations | Forward-only (PLAYBOOK section 6) | With `packages/db` |
| Editing a published workflow | REQ-002 says published can't be updated, but the EG snapshot check edits and republishes during a paused run | `PUT` on a published workflow either 409s or moves it back to draft; pick one and test REQ-004 with it | Week 1 |
| Approval status on cancel | Add `closed`, or reuse `rejected` | `closed` | Cancel work |
| Who ends a rejected run | api directly (section 9d) or worker on next claim | api directly | Approvals work |
| Seed URLs hard-code `localhost:9210` | Host networking, worker on host, or a documented rewrite to `MOCK_WORLD_URL` | Not decided | Before api/worker go in compose |
| `.env.example` AI defaults | `AI_MODEL=mock-model` gets a 404 (the mock serves only `alpha-small` / `alpha-large`), and the empty `AI_API_KEY` gets a 401 | `AI_MODEL=alpha-small` and a non-empty placeholder key (`mock-key`) | Scaffolding PR |
| TypeScript version | PROJECT_PROFILE.md says 5.x; the dependency request pins 6.0.3 | George to settle; then fix whichever doc is wrong | Before first install |
| Test harness | How e2e and adversarial tests start the system (section 13) | In-process api and worker with an injected fake provider | Scaffolding PR |
| `/metrics` exposure | Unauthenticated on an internal port, or behind the Bearer token | Proposal: internal port (section 11) | Worker and api scaffolding |
| Offline AI happy path | Mock LLM returns prose, so `ai` steps always fail on it | Accept: fake for happy-path tests, mock LLM proves failure path; demo uses `direct` | AI node work |
| Retry delays | Base and cap for backoff, retry budget vs a short `mode: down` outage | Not decided; measure in EXPERIMENTS.md | Retry work |
| Prompt and response retention | Keep full text in `attempts`, truncate, or store tokens only | Keep, document | AI node work |
| Secret storage | Keep `trigger.secret` in the definition and redact on read, or move it to its own column | Keep and redact (contract shape stays verbatim) | Webhook work |
| Schedule triggers at publish | Reject, or accept with a five-field cron check and never fire | Accept, document as a limitation (section 6, `validate`); lets `nl_002`/`nl_012` drafts publish | Publish work |
| `output_schema` compile check at publish | Add a distinct error code, or leave it to runtime | Add `invalid_output_schema` | Publish work |
| `http_request` host allowlist | None, or an env allowlist | None for Must Have, revisit for demo deploy | Before deploy |
| Worker metrics port and worker id | New env vars | Add to `.env.example` | Worker work |
| Seeding | `pnpm db:seed` only, or also at api startup | Not decided | `packages/db` |
| Separate DB roles | One role, or api and worker roles with limited grants | Not decided | `packages/db` |
| Console contract types | `packages/contract`, generated OpenAPI types, hand-written | `packages/contract` (5.4) | Before console work |
| Console serving | api static, separate container, or dev server only | api static (5.9) | Console work |
| Console router | Hash router, or a library | Hash router | Console work |
| Console e2e | Playwright, or API e2e plus demo checklist | Decide when console exists | Week 3 |
| List pagination for `GET /runs` | limit/offset, cursor, or none | `limit` + `created_at` cursor | Runs API work |
| Outbound client placement | `packages/clients` shared by worker and api, or a `src/clients/` folder per app | `packages/clients` ([CODING_STANDARDS.md 1.2](../CODING_STANDARDS.md#12-per-module)). PROJECT_PROFILE.md's layout table gets a row once decided | Scaffolding PR |
| NL compiler location, Prism-lite location and storage | See [addons.md](addons.md) | | After v1.0 |
| Transaction rule wording | "One transaction per step" (can't hold for a side effect, which must commit `dispatching` before the call), or one fenced transaction per checkpoint | One per checkpoint: two for a side-effect step, one for everything else (9b) | Worker loop work (week 1) |
| Step-cap counting | One per `step_seq` (loop repeats count, retry attempts and resumes don't), or count every attempt | One per `step_seq` (9g) | Step cap work |
| Lease numbers | Keep 30 s TTL / 10 s heartbeat from `.env.example`, or 20 s TTL / 5 s heartbeat on the database clock | Proposal: 20 s / 5 s, and change `.env.example` to `WORKER_LEASE_MS=20000`, `WORKER_HEARTBEAT_MS=5000` in the same PR (section 10) | Worker work |
| Engine-wide step ceiling | None, or a config ceiling applied as `min(limits.max_steps, ceiling)` | Proposal: add it; value not decided, far above the seeds' largest cap (50) | Step cap work |
| Reclaim cap | None, or `runs.reclaim_count` over 10 ends the run `failed` with `max_reclaims_exceeded` | Proposal: 10, far above what the kill -9 drill needs (9g) | Worker work |
| Metric names | The older PLAYBOOK list (`relay_runs_total`, unlabelled queue depth, `relay_step_retries_total` by `node_type`), or the list in section 12 | Section 12 list; PLAYBOOK section 7 now matches it | Worker and api scaffolding |
| AI deadline header | `x-prism-timeout-ms`, or a Relay-named header Prism-lite also reads | Proposal: `x-prism-timeout-ms`, sent on every call and ignored by targets that don't know it (section 6) | AI node work |
| Templated values in URL segments | A path-only resolver doesn't URL-encode, so a value with `/`, `?` or `&` reshapes an `http_request` or `order_action` URL. Encode, reject, or pass through | Encode: `order_action` always encodes `order_id` with `encodeURIComponent`, `http_request` encodes a value that lands in the URL path; document it in the README | `http_request` and `order_action` executor work |
| Prism-lite expired reservations | Release the hold to 0, or charge the input cost on the guess that the call reached the provider | Not decided ([addons.md section 3](addons.md#3-prism-lite-gateway-req-120)) | Prism-lite work |
| Transaction isolation | READ COMMITTED (the default, set explicitly in `uow.transaction`), or REPEATABLE READ / SERIALIZABLE | READ COMMITTED, with row locks, guarded UPDATEs and unique constraints doing the work (13.1.2); tested by REQ-065 | `packages/db` |
| Server and database timeouts | Defaults, or explicit Fastify request and keep-alive timeouts plus `idle_in_transaction_session_timeout`, `lock_timeout` and `statement_timeout` on pool connections | Set all of them explicitly; values measured, not guessed (13.1.2, 13.1.4) | `packages/db` and api scaffolding |
| Heartbeat during a checkpoint | Let a heartbeat queue behind its run's checkpoint, or serialise them per run | Serialise per run, and ignore a 0-row heartbeat for a job the runner already released (13.1.2) | Worker work |
| Ambient log context | Child loggers only, or also an ALS store read by a pino `mixin` | Child loggers as the main path, ALS mixin for code that isn't handed one; never for correctness state (13.1.1) | Worker and api scaffolding |
| Inbound idempotency | None, or an opt-in `Idempotency-Key` header on `POST /hooks/{id}` and the manual trigger, stored per workflow with a window | None for v1.0. Requests without the header keep making a new run each time (REQ-005) | After v1.0 |
| Repeat cancel on a leased run | 202 again keeping the first `cancel_requested_at`, or 409 | 202 again, first timestamp kept with `coalesce` (13.1.3) | Cancel work |
| Worker concurrency and pool size | New env vars `WORKER_CONCURRENCY` and `DATABASE_POOL_MAX`, or fixed constants | Env vars: concurrency default 1, worker pool `concurrency + 1` (13.1.5); add to `.env.example` | Worker work |
| Drain deadline | New `WORKER_DRAIN_MS` and a compose `stop_grace_period`, or Docker's 10 s default | Env var, with `stop_grace_period` above it, so an `ai` attempt with its repair can finish (13.1.4) | Worker work, before api/worker go in compose |
| LISTEN/NOTIFY wake-up | Polling only, or `NOTIFY` on trigger, approve and release with polling as the fallback | Polling only for v1.0; revisit if `relay_step_schedule_to_start_seconds` shows the 500 ms poll matters (13.1.4) | After v1.0 |
| Run and step retention | Keep everything, or purge terminal runs older than N days in batches | Keep for v1.0; a purge command later, N not decided (13.1.5). Related to "Prompt and response retention" | After v1.0 |
| List bounds | No cap, or a hard maximum page size on `GET /runs` | Hard maximum, value not decided; `GET /approvals?status=pending` stays a plain list (13.1.5) | Runs API work |
| Index for unfiltered run history | None, or `runs (created_at desc, id)` | Add it with the pagination work (13.1.5) | Runs API work |
| Readiness endpoint | `/health` only, or also `/ready` checking the database | Add `/ready`: `SELECT 1`, 200 or 503 `database_unavailable`, no auth (13.1.6, REQ-069) | Api scaffolding |
| How migrations run in deploy | A one-shot `migrate` compose service, or the api migrating at boot | One-shot service that api and worker depend on; expand/contract only (13.1.6, REQ-067) | Before api/worker go in compose |
| Node base image | `node:22` variant (slim, alpine) and tag-vs-digest pinning | Not decided; pin an exact version at least (13.1.6) | Before api/worker go in compose |
| Security headers | Hand-set in an `onSend` hook, or `@fastify/helmet` (needs George's OK); CSP for `/console/` | Hand-set; CSP `default-src 'self'` checked against the build (11) | Console serving work |
| Rate limiting | None, `@fastify/rate-limit` on `/hooks` only (needs George's OK), or on every route | `/hooks` only, per IP, limit value not decided (11) | Webhook work |
| Dependency policy | Lockfile + frozen install only, or also `save-exact`, `pnpm audit --prod` in CI, Renovate or Dependabot, `pnpm.onlyBuiltDependencies` | All of them; the CI step and the update bot need George's OK (13.1.7) | Scaffolding PR |
| Unknown keys in node `params` | Ignore them, or reject at publish with a distinct `error.code` | Not decided. The definition envelope and node objects are strict either way ([CODING_STANDARDS.md section 7](../CODING_STANDARDS.md#7-validation)) | Publish work |
| Branded ids | Plain `string` ids, or branded `RunId`, `WorkflowId`, `ApprovalId` types | Branded, type-only, so the wire format doesn't change ([CODING_STANDARDS.md section 5](../CODING_STANDARDS.md#5-typescript)) | Scaffolding PR |

Considered and not taken: a runs-first lock order with the fence on `runs`, and the catalog's "an approval covers the rest of the run" scope. We keep jobs -> approvals -> runs with the fence on `jobs.lease_version`, because every doc and code sketch is already consistent on it, and we keep the most-recent-gate binding, because it's stricter and still passes every seed (9d).

## 18. Risks and known limitations

| Risk or limitation | Impact | Mitigation |
|---|---|---|
| Lease or fencing bug | Duplicate or lost steps; the graded 25% | Kill -9 and two-worker tests first; one fenced transaction per checkpoint with the fence first; George reviews every SQL statement; advisory lock fallback |
| Kill -9 recovery waits for the lease | Up to one lease TTL (30 s today, 20 s proposed) before a run resumes | Expected; graceful shutdown releases at once; drill notes say so |
| Mock world checks its key cache before execute and stores after | A timeout retry can resend the same key while the first request is still in flight, and both execute | Backoff longer than typical mock latency, abort on timeout and lease loss, documented as a limitation of the provided mock, measured by the duplication check (section 10) |
| Seed `localhost:9210` URLs inside containers | Drill fails in compose | Decide the networking option before compose gets api and worker |
| Mock LLM can't produce JSON | No offline AI happy path on HTTP | `FakeAiProvider` for those tests; real model for the demo |
| AI step re-run after a crash | Tokens counted twice for that step | Documented; cost is small at demo scale |
| Retry budget shorter than an outage | `mode: down` drill ends `failed` instead of completing | Tune base/cap delays and measure. Waits are persisted, so a longer budget costs no lease time |
| Two retry layers multiply upstream calls | One AI step could fan out to dozens of model calls if Prism-lite also retried | Only Relay retries; Prism-lite makes one pass (addons.md section 3) |
| Approval reused across loop iterations | A later sensitive node rides on an old approval | Most-recent-gate binding (9d), adversarial test with a looping gate. A loop that re-enters a sensitive node without passing any gate again still uses the latest gate's approval; the adversarial corpus includes that shape |
| Secrets inside definitions | Leak through `GET /workflows/{id}` or traces | Redact on every read; test for each seed secret |
| Single api process, polling console | No push updates | Fine for the demo; SSE is Good To Have |
| Schedule triggers not built | NL-compiled schedule workflows publish but never fire | Documented; Good To Have |
| Add-ons eat graded time | Missed Must Haves | v1.0 gate first, D-011 cut order, flags and profiles |
| Connections run out with more workers | Claims and checkpoints wait on the pool, then time out | Pool budget in 13.1.5, `relay_db_pool_connections` gauge, `DATABASE_POOL_MAX` proposal |
| Docker stops the worker before an `ai` attempt finishes | The attempt is lost and rerun; the lease waits out its TTL | Drain deadline and `stop_grace_period` (13.1.4); the crash path is safe either way |
| Dependencies not approved yet | Scaffolding blocked | This section is the full list for George to approve in one pass |
