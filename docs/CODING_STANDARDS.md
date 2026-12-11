<!-- doc: vetted 2026-12-11 -->
# Relay coding standards

This is the one place for how code is written in Relay: which layer a file belongs to, what it may import, how errors, validation, I/O, config, logging and tests look in code. Process (review, drills, Definition of Done) is in [PLAYBOOK.md](PLAYBOOK.md). How the parts fit is in [SAD.md](architecture/SAD.md). Stack and commands are in [PROJECT_PROFILE.md](../PROJECT_PROFILE.md).

The trees, file names and rules below match the code on `main`. Code samples are abridged to show the rule, so read the real file before copying one. Where SAD.md and this doc disagree on layering or code placement, this doc wins and SAD.md has a bug. The pack contract ([API_CONTRACT.md](../pack/docs/API_CONTRACT.md)) and the D-entries in [DECISIONS.md](../DECISIONS.md) still win over both.

If a rule here is wrong, propose the change in a PR that edits this file. Don't work around it quietly.

## 1. Layers

Every app that serves requests or runs jobs is built in five layers, and dependencies point one way only:

**Routes -> Controllers -> Services -> Repositories -> Data sources.**

A layer may import the layer directly below it and the domain (`packages/engine`, plus `packages/nl-compiler` for the compiler and `packages/sandbox` for the simulator). It never imports a layer above it, and it never skips a layer, with one named exception: services call outbound clients (a data source) directly, without a repository in between, but only through engine ports, because an HTTP call has no aggregate to own it. The domain sits beside services: services call it, and it imports none of the five layers.

```mermaid
flowchart TB
  routes[Routes<br/>Fastify registration, Zod schemas, auth preHandlers]
  controllers[Controllers<br/>HTTP in, service call, status + error shape out]
  services[Services<br/>use cases, open transactions, call the domain]
  repos[Repositories<br/>SQL via Kysely, rows to domain types<br/>interfaces declared in packages/db]
  ds[Data sources<br/>pg Pool + Kysely, undici clients]
  engine[[Domain: packages/engine<br/>pure functions + ports]]
  routes --> controllers --> services --> repos --> ds
  services --> engine
  services -->|through ports| clients[clients: mock world, AiProvider<br/>packages/clients]
  clients --> ds
  clients -.->|implement engine ports| engine
```

| Layer | Job | Must never | Takes in | Hands back |
|---|---|---|---|---|
| Routes | Register the path, attach the Zod request and response schemas, attach auth preHandlers, call one controller method | Hold logic, branch on business state, touch a service or repository | Raw HTTP, parsed by Fastify + Zod | Whatever the controller returns, sent as-is |
| Controllers | Turn a parsed request into a service command, and the service result or typed failure into a status and contract body | Contain SQL, business rules, transactions, or outbound calls | Contract input types + `RequestContext` (`requestId`, logger) | `HttpResult<T>`: `{ status, body }` |
| Services | One use case each: publish, trigger, decide approval, cancel, execute a step. Open the transaction through the unit of work. Call domain functions. Update metrics | Build SQL, import Fastify or pg, read `process.env`, make an outbound call inside an open transaction | Commands in domain terms (`{ approvalId, decision, decidedBy }`) | `Result<DomainValue, ServiceFailure>` |
| Repositories | One per aggregate. The only place SQL lives. Map rows to domain types. Put the `lease_version` fence in the WHERE clause of every leased write | Hold business rules, open their own transaction, call clients, log above debug, touch metrics | Domain ids and values, a `Lease` for fenced writes | Domain types or typed outcomes (`{ kind: 'not_pending' }`), never rows. A zero-row leased write throws `LeaseLostError` |
| Data sources | Connections and transports: the pg `Pool`, the Kysely instance, the unit of work, undici clients with timeouts | Know about runs, approvals or workflows (clients know their upstream's API, not our rules) | Config | Kysely executors, typed upstream responses, `UpstreamError` |

Outbound HTTP clients (mock world, AI providers) are data sources. Services reach them only through ports: interfaces declared in `packages/engine/src/ports/` and implemented in `packages/clients` (ADR-0001). That's what lets a service test swap in `FakeAiProvider` without touching a module mock. Repository interfaces are declared by `packages/db` next to their implementations; services depend on them as types (`import type`) and get the concrete ones from `main.ts`.

### 1.1 Where the domain sits

`packages/engine` is the domain: catalog, definition parsing, publish validation, the run and step state machine, templates, the gate check, the step cap, the idempotency key, retry classification, AI output validation, and the node executors. Rules:

- Pure where it can be. Functions take values and return values or a `StepResult`. The gate check takes the latest gate row as an argument; it doesn't read it.
- The catalog is data passed in. `main.ts` reads `pack/data/node_catalog.json` and hands the parsed JSON to `loadCatalog(json)`; the engine never opens a file.
- The planner never does I/O. `planNextStep(input)` returns a `PlanOutcome` (D-058): `finished`, `step` or `resume` with a `PlannedStep` (the node, its resolved input, `isSideEffect`, the idempotency key for side effects only, and a preset `result` for a template failure or a gate refusal), `cap_exceeded`, which never goes through `commit` (SAD 9g), or `snapshot_mismatch`. Every other step gets its `StepResult` from its executor, including the pure ones (`condition`, `delay`, `approval`).
- Executors that do I/O (`http_request`, `notify`, `order_action`, `ai`) call ports (`SideEffectClient`, `AiProvider`, `Clock`), which the service injects. Only the worker's step service invokes them, through `attempt-runner.ts` and outside any transaction. They never import `packages/clients`, `packages/db`, undici, pg or Fastify.
- No SQL, no `process.env`, no logger construction. A logger arrives already bound, through `RunContext`.
- Repositories and clients import engine types (`Run`, `Step`, `AiProvider`). The engine imports neither. That's dependency inversion, and it's checked by lint (section 4).

### 1.2 Per module

**apps/api.** `src/routes/` registers paths with Zod schemas and the Bearer preHandler. `src/controllers/` maps to services and maps failures to the contract error shape. `src/services/` holds the use cases (workflows, triggers, runs, approvals, cancel, compile). Repositories come from `packages/db/src/repositories/`. Data sources are `packages/db/src/datasource/` and, for the NL compiler only, the `AiProvider` client from `packages/clients`. The api never executes a step (REQ-006), so its services never call an executor that dispatches. The Bearer check is a route preHandler. The webhook secret check lives in `TriggerService`, because it needs the stored workflow: `hook-routes.ts` only extracts the `X-Relay-Secret` header into the command, and the service compares it with the constant-time helper from [SAD.md section 11](architecture/SAD.md#11-security) (`src/lib/secret-compare.ts`).

**apps/worker.** No routes. `src/runner/` is the entry and plays the controller role: the poll loop, claim, heartbeat timer, concurrency limit, shutdown. It calls `LeaseService` and `StepService` in `src/services/`, which wire engine + repositories + clients for one step, always in this order: load state and plan (`planNextStep`); for a side effect, commit the `dispatching` row with its key (`steps.beginSideEffect`); run one attempt through the client port in `attempt-runner.ts`, with no transaction open; commit the result checkpoint in one transaction (a finished step, or `retry_wait` with `next_attempt_at` and the lease released). One fenced transaction per checkpoint. Same repositories, same data sources. The `lease_version` fence lives in the repositories (jobs, runs, steps, approvals) as part of each leased write; services pass a `Lease` and never build SQL.

**packages/engine.** The domain layer above. Depended on by services in api and worker, and by `packages/nl-compiler`.

**packages/db.** Repositories (workflows, runs, steps, approvals, jobs), the data source (pool, Kysely, unit of work), table types, migrations, the seed loader.

**packages/clients.** Workspace package for outbound HTTP, decided in [ADR-0001](adr/0001-scaffolding-conventions.md) ([SAD.md section 17](architecture/SAD.md#17-open-decisions-each-needs-a-d-entry)). No new external dependency; it uses undici and zod. Holds the mock world client and `OpenAiCompatibleProvider`, shared because the worker and the NL compiler service both need the AI client. The alternative is a `src/clients/` folder in each app.

**apps/console.** Same idea, shifted for a browser: `src/routes/` (one page per hash route) -> `src/hooks/` (TanStack Query hooks, the controller role) -> `src/api/` (typed `apiFetch` and endpoint functions, the service and data source role) -> HTTP to `apps/api`. `src/components/` gets data through props or a hook, never from `src/api/` directly. A connected part (a rerun button, a version picker) may call a hook so its page doesn't have to thread the data through. Lint holds this (D-1315): outside `src/api/`, `src/hooks/`, `use-*.ts` files, the app shell and `main.tsx`, `src/api/` gives only `ApiError` and types.

**Add-ons.** NL compiler: `compile-routes.ts` -> `compile-controller.ts` -> `CompileService` -> `packages/nl-compiler` (domain, pure over the `AiProvider` port and the engine validator) with the `AiProvider` client injected; `CompileService` then writes the draft through `WorkflowService.create`, the method `POST /workflows` uses (D-233). Prism-lite: the same five layers inside `apps/prism-lite`, with its own repositories and clients and no imports from `packages/engine` or `packages/db`. Triage corpus: data in `examples/support-triage/` and tests in `test/adversarial/`, no layers because there's no production code.

### 1.3 Directory trees

Tests live in `test/` beside `src/`. Unit tests mirror `src/`; integration and component tests are named by the feature they drive. Unit, integration and component tests stay in separate folders so `pnpm test:unit` and `pnpm test:int` can select them by path.

The trees show the layout and the first files of each folder, not every file. Folders added since v1 are listed with one line each.

```text
apps/api/
  src/
    main.ts                      composition root: config, read catalog JSON -> data sources -> UoW with repo factory -> services -> controllers -> buildApi -> listen
    app.ts                       buildApi(config, deps): Fastify instance, plugins, error handler, route registration
    wiring.ts                    wireApi(config, deps): builds every service and controller main.ts hands to buildApi
    config.ts                    Zod env schema -> ApiConfig (only file that reads process.env)
    <name>-create.ts, secret-*.ts  operator CLI entry points (user-create, key-create, secret-put, secrets-rewrap); each is its own composition root
    *-worker-entry.ts            worker-thread entry points (sandbox, OpenAPI import); a composition root for that thread
    adapters/                    concrete in-process or HTTP adapters the services reach through an interface (gateway clients, memory cache, rate-limit buckets)
    tenancy/                     request tenant resolution and per-workspace loops for multi mode
    routes/                      workflow-routes.ts, hook-routes.ts, run-routes.ts, approval-routes.ts,
                                 compile-routes.ts (add-on), ops-routes.ts (/health, /docs), auth-prehandler.ts
    controllers/                 workflow-, trigger-, run-, approval-, compile-controller.ts, error-map.ts, http-result.ts
    services/                    workflow-, trigger-, run-, approval-, compile-service.ts, result.ts
    observability/               logger.ts, metrics.ts, tracing.ts
    lib/                         secret-compare.ts, ids.ts (pure helpers, import no layer)
  test/
    unit/{routes,controllers,services,lib,...}/   *.test.ts mirroring src (routes: inject() with faked services)
    integration/                                 *.int.test.ts by feature, optionally one folder per area (tenancy/)

apps/worker/
  src/
    main.ts                      composition root, SIGTERM handling
    worker.ts                    startWorker(config, deps): runner + metrics listener, returns { stop }
    config.ts
    runner/                      poll-loop.ts, heartbeat.ts, concurrency.ts, shutdown.ts
    services/                    lease-service.ts, step-service.ts, attempt-runner.ts (one attempt per claim, classifies the error, computes next_attempt_at with equal jitter, D-012)
    observability/               logger.ts, metrics.ts, metrics-server.ts, tracing.ts
    setup/                       one-shot startup jobs: migrate-and-seed, trial org, demo showcase
    tenancy/                     worker-scope.ts (which orgs this worker serves in multi mode)
  test/
    unit/{runner,services}/...
    integration/                 by feature: two-workers.int.test.ts, lease-loss.int.test.ts, agent-step.int.test.ts

packages/engine/
  src/
    index.ts                     the package's public API
    types.ts, errors.ts          domain types, DomainError and its codes
    catalog/                     load-catalog.ts (parsed JSON in from main.ts, typed lookups out)
    definition/  validate/  state-machine/  templates/
    gate/  reclaim/  idempotency/  retry/  ai/     (the step cap and ceiling live in planner/)
    queue/  schedule/  secrets/  retrieval/  plans/  features/  guard/  schema/   (v2 and v3 domain modules, same rules)
    executors/                   http-request.ts, condition.ts, delay.ts, notify.ts, ai.ts, approval.ts,
                                 order-action.ts, registry.ts
    planner/                     plan-next-step.ts (pick node, cap, gate, resolve input and key; returns a PlannedStep, no I/O)
    ports/                       ai-provider.ts, side-effect-client.ts, clock.ts
    testing/                     fake-ai-provider.ts, fake-clock.ts (exported only at the ./testing subpath)
  test/unit/...                  mirrors src

packages/db/
  src/
    index.ts
    datasource/                  pool.ts, kysely.ts, unit-of-work.ts (takes a (executor) => Repositories factory)
    schema/                      tables.ts (hand-written Kysely table types)
    repositories/                workflow-, run-, step-, approval-, job-repository.ts (interface + implementation each),
                                 lease-guard.ts (leaseHeld, requireRow), repositories.ts (createRepositories(executor))
    seed/                        load-seeds.ts
  migrations/                    0001_init.sql, ...
  test/integration/repositories/... *.int.test.ts (Testcontainers)

packages/clients/                decided (D-039), built in D-086
  src/                           index.ts, http/exchange.ts (undici + timeout + cap + error mapping),
                                 http/side-effect-client.ts, ai/openai-compatible-provider.ts
  test/unit/...                  undici MockAgent

packages/contract/               ADR-0001 (SAD 5.4 option A): Zod request/response schemas + error shape
  src/                           workflows.ts, runs.ts, approvals.ts, errors.ts, index.ts

packages/nl-compiler/            add-on (D-232)
  src/                           compile.ts, prompt.ts, referee.ts, index.ts
  test/unit/...

apps/console/
  index.html, vite.config.ts
  src/
    main.tsx                     composition root: QueryClient, api client, token store, render <App>
    app/                         app.tsx, shell.tsx, route-tree.tsx, current-route.ts, router.ts,
                                 page-title.ts, query-client.ts, global-errors.ts
    routes/                      token-page.tsx, workflows-page.tsx, workflow-detail-page.tsx,
                                 runs-page.tsx, run-detail-page.tsx, approvals-page.tsx
    hooks/                       use-workflows.ts, use-runs.ts, use-run.ts, use-pending-approvals.ts,
                                 use-decide-approval.ts, use-cancel-run.ts, use-profile.ts
    api/                         api-fetch.ts, api-error.ts, token-store.ts, endpoints.ts
    builder/  simulator/  graph/  charts/  narrator/   feature areas: each holds its own components and pure helpers, data still comes through hooks/
    motion/  brand/  copy/  illustrations/  help/  getting-started/   shared motion, brand marks, UI text, illustrations, help content
    components/                  app-shell.tsx, button.tsx, error-boundary.tsx, status-chip.tsx, id-cell.tsx, copy-button.tsx,
                                 relative-time.tsx, duration.tsx, skeleton.tsx, empty-state.tsx, icons.ts,
                                 step-trace-table.tsx, step-detail.tsx, ai-attempts.tsx, approval-row.tsx,
                                 cancel-run-button.tsx, error-banner.tsx, json-view.tsx
    styles/                      tokens.css (brand C role tokens, light and dark), global.css (Tailwind
                                 entry, @theme, base element styles), fonts.css (Plex Mono faces)
  test/
    unit/{api,app,...}/...       mirrors src
    component/                   one *.test.tsx per page or feature (hooks via renderHook with a fake fetch)

apps/prism-lite/                 add-on, location pending (addons.md)
  src/                           main.ts, app.ts, config.ts, routes/, controllers/, services/, domain/ (cost, aliases),
                                 repositories/, datasource/, clients/ (upstream-provider-client.ts)
  migrations/  test/{unit,integration}/

examples/support-triage/         payloads.jsonl, expected.json, eval script (name TBD)
test/                            harness/ (start-system.ts, crash-after-call-worker.ts, builders.ts, test-db.ts), e2e/, adversarial/
```

### 1.4 Where a new file goes

| If it... | It goes in |
|---|---|
| Declares an HTTP path, its Zod schema or its auth | `apps/<app>/src/routes/` |
| Turns a request into a service call or a failure into a status | `apps/<app>/src/controllers/` |
| Does one thing a user or the worker asks for, across several repositories or a client | `apps/<app>/src/services/` |
| Decides a workflow rule with no I/O (gate, cap, template, transition, validation, planning) | `packages/engine/src/<module>/` |
| Is an interface the engine needs implemented from outside | `packages/engine/src/ports/` |
| Contains SQL | `packages/db/src/repositories/` (Prism-lite: its own `src/repositories/`) |
| Changes the schema | `packages/db/migrations/` as a new numbered `.sql` file |
| Opens connections or wraps a transport | `packages/db/src/datasource/` or `packages/clients/src/` |
| Reads env | `apps/<app>/src/config.ts`, nowhere else |
| Wires concrete classes together | `apps/<app>/src/main.ts` (the api splits this into `main.ts` and `wiring.ts`) |
| Is an operator command or a worker-thread entry | `apps/<app>/src/<name>.ts` at the `src/` root; it is its own composition root and may import any layer |
| Implements a service-side interface in process or over HTTP, without being a shared client | `apps/<app>/src/adapters/` (D-1720) |
| Fetches data for a console page | `apps/console/src/hooks/` over `src/api/` |
| Renders UI from props | `apps/console/src/components/` |
| Is a test double for a port | `packages/engine/src/testing/`, or the test's own folder if only one test uses it |
| Is a pure helper used inside one app | `apps/<app>/src/lib/`. If two apps need it, it's probably domain; ask before adding a package |

## 2. Design principles

Applied to Relay. Each has one example and one don't.

| Principle | Relay example | Don't |
|---|---|---|
| Single responsibility per layer | `ApprovalService.decide` owns the approve use case; `ApprovalRepository.decidePending` owns the conditional UPDATE | Put the "is it still pending" check in the controller and the UPDATE in the service |
| Dependency inversion | `ai` executor depends on the `AiProvider` port; `OpenAiCompatibleProvider` and `FakeAiProvider` implement it | Import undici in `packages/engine` |
| Open/closed | A new node type is a new file in `executors/` plus one line in `registry.ts` | Add a `case 'new_type'` to a switch in the planner |
| Clean architecture | `packages/engine` imports no framework and does no I/O; it can run in a unit test with no Docker | Let the engine catch a pg error |
| Explicit over clever | Write `keyFor(runId, stepSeq)` at the call site | Build keys in a decorator or a proxy that intercepts calls |
| Composition over inheritance | A service is a factory taking its dependencies as an object | `class StepService extends BaseService` |
| Fail fast at boundaries | Config fails startup naming the bad variable; a bad body is a 400 before the controller runs | Default a missing `DATABASE_URL` to localhost |
| Idempotency by design | Every side-effect dispatch carries the persisted `{run_id}:{step_seq}` key (D-004), so re-running any step is safe | Generate a fresh key per attempt |
| Determinism | Executors take time from the `Clock` port and the database clock; templates are path lookups (D-008); retry jitter is applied in the worker, not the engine | Call `Date.now()` or `Math.random()` inside the engine |
| Least privilege | The console holds no secret; only the worker (and the api when the compiler is on) gets `AI_API_KEY` | Pass the whole config object to a client that needs two fields |
| YAGNI | One worker loop, one AI client, hand-written Kysely table types, no plugin system for executors beyond the registry | Generic base repository, a DI container, an internal event bus, a repository per table "for symmetry" |

What we deliberately won't abstract in a solo build with a fixed scope: database engines (Postgres only, D-002), queue backends, HTTP frameworks, auth providers, multi-tenancy, and more than one AI wire format. If one of these becomes real, it's a D-entry first.

## 3. Design patterns

| Pattern | Where in Relay | Why | Anti-pattern to avoid |
|---|---|---|---|
| Repository | `packages/db/src/repositories/`, one per aggregate | SQL in one place, rows never leave it | Kysely calls in services |
| Unit of Work | `unit-of-work.ts`, built in `main.ts` with a `(executor) => Repositories` factory so the data source never imports repositories; services call `uow.transaction(fn)`, one per checkpoint or request | Step output, run position and job state commit together | A repository that opens its own transaction |
| Ports and adapters | Engine ports `AiProvider`, `SideEffectClient`, `Clock`, implemented by clients; per-aggregate repository interfaces declared in `packages/db` (the SAD's repository sketch) | Domain and services testable on fakes | Engine importing db or clients |
| Strategy + registry | `executors/registry.ts` maps catalog type to `NodeExecutor` | New node type without touching the planner | if-chains on `node.type` |
| State machine as a table | `state-machine/run-transitions.ts`, `step-transitions.ts` | One reference table; README diagram generated from it; repositories' guarded updates enforce it at run time (D-263) | Status checks scattered across services |
| Factory + composition root | `buildApi(config, deps)`, `startWorker(config, deps)`, `src/main.ts` | Tests build the same app with fakes | Modules that create their own pool on import |
| Adapter | `OpenAiCompatibleProvider` for `mock`, `direct`, `prism`, differing only in config (D-010) | One client, three targets | A class per provider with copied code |
| Persist-then-dispatch with an idempotency key | The step service commits the step row with `status='dispatching'` and the key, then calls the executor outside the transaction, re-sending with the same key on reclaim | Effectively-once with an idempotent receiver | Calling a "transactional outbox": a true outbox writes a message row and a separate relay publishes it later. We call inline after commit and rely on the mock world's key replay to absorb re-sends |
| Lease with fencing token | `jobs.lease_version`, checked in the WHERE clause of every leased write (D-003) | A stalled worker can't overwrite a reclaimer | A lease checked once at claim and trusted after |
| Competing consumers | Claim with `FOR UPDATE SKIP LOCKED` | Workers take different jobs without queueing | `FOR UPDATE` without `SKIP LOCKED` |
| Retry with backoff and jitter, persisted | `engine/retry` classifies errors as transient or permanent and computes the capped exponential base delay; `worker/services/attempt-runner.ts` applies jitter to get `next_attempt_at` (equal jitter, `base / 2 + Math.random() * base / 2`, with base 2 s and cap 30 s from `RETRY_BASE_MS` and `RETRY_CAP_MS`, D-012), and the checkpoint writes it to the step and to `jobs.run_at` and releases the lease. Jitter stays out of the engine so it stays deterministic, which is simpler than a `Random` port | Flaky world drill passes without a thundering herd, and a wait survives a crash | Retrying permanent errors (other 4xx, `ai_output_invalid` after the repair, D-007); sleeping between attempts while holding the lease |
| Timeout | `packages/clients/src/http/exchange.ts`, every call | A hung dependency fails the step, never the worker | A client method without a signal |
| Result union | `Result<T, ServiceFailure>`, `StepResult`, `{ kind: 'not_pending' }` | Expected outcomes are types the compiler checks | Throwing for "already decided". Lease loss is the one exception: `LeaseLostError` is thrown so it aborts the transaction from any depth, and the step service turns it into an outcome |
| DTO + mapper | Contract types at routes/controllers; `toApproval(row)` in repositories; `toApprovalResponse` in controllers | Each layer owns its shape; secrets are redacted in one mapper | Returning Kysely rows from a controller |
| Query hooks | `apps/console/src/hooks/` | Caching, polling, invalidation in one place | `fetch` in a component |

Patterns we avoid: active record (rows with `.save()`), service locator (fetching dependencies from a global registry), global singletons beyond the composition root (a module-level pool or logger that tests can't replace), an in-process event bus (hides the order of writes we reason about in crash windows), and a generic base repository (`Repository<T>` with `findAll`; our queries are specific and the fenced ones are the point).

## 4. Dependency rules and enforcement

| From | May import | Never |
|---|---|---|
| `routes/` | `controllers/`, `packages/contract`, fastify | services, repositories, `packages/db`, `packages/clients`; `adapters/` by value (D-1720) |
| `controllers/` | `services/` (interfaces), contract types, `packages/engine` types | fastify runtime beyond types, `packages/db`, `packages/clients`; `adapters/` by value (D-1720) |
| `services/` | repository interfaces from `packages/db` (`import type`), `adapters/` interfaces (`import type`, D-1720), `packages/engine`, engine ports, `lib/`, `packages/contract` (types, and shared constants such as `CREDENTIAL_HEADER`, D-201) | fastify, pg, kysely, undici, `packages/clients` concrete classes |
| `runner/` (the worker's controller role; any app's `runner/`) | `services/` interfaces (`import type`), `packages/engine`, `observability/` | `packages/db` (values and types), `packages/clients`, pg, kysely, undici, fastify; services by value; the composition root (`compose.ts`, `worker.ts`, `main.ts`) (D-191) |
| `lib/` (any layered app) | `packages/contract`, `packages/engine`, other `lib/` files, `observability/`, types from `packages/db` and fastify | any layer folder (routes, controllers, runner, services, repositories, clients, data), `packages/db`, fastify, pg, kysely, undici by value, and `packages/clients` except its pure crypto exports (`sign`, `signingKey`, `totpAad`, `KeyUnavailableError`, `newToken`, `newWebhookSecret`, `pkceChallenge`) and the AI gateway's zod wire schemas (D-1720) (REQ-650, D-1314) |
| Any layer of a layered app | layers below it and the domain | a layer above it, types included; a port lives in the domain (`ports/`) with the layer that owns it (REQ-650) |
| `packages/db` repositories | kysely, zod (JSON column parsing), `packages/engine` types | services, clients, fastify |
| `packages/clients` | undici, zod (upstream responses), `packages/engine` ports and types | `packages/db`, services |
| `packages/engine` | ajv, ajv-formats, zod, node built-ins without I/O | `packages/db`, `packages/clients`, `packages/nl-compiler`, `apps/*`, `examples/**`, `test/**`, fastify, pg, kysely, undici, `node:fs`, `process.env` |
| `apps/worker` (any layer) | as the rows above | `packages/nl-compiler` (the compiler is an api route only) |
| `packages/sandbox` (REQ-333, D-743) | `packages/engine` through its `index.ts`, `packages/contract` types | `packages/db`, `packages/clients`, undici, pg, any network, file or process module, any `apps/*` |
| Who imports `packages/sandbox` | `apps/api` (config, the simulation worker thread and the sandbox service), and `apps/cli` once `relay test` (REQ-502) lands | other apps, by convention (no lint row yet) |
| `packages/nl-compiler` (add-on, D-232) | `packages/engine` through its `index.ts` (validator, catalog, `AiProvider` port), zod | `packages/db`, `packages/clients`, fastify, any `apps/*` |
| Who imports `packages/nl-compiler` | only `apps/api` `compile-*` files and `main.ts`, plus the eval runner in `examples/nl-eval/` | every other file |
| `apps/prism-lite` (add-on, location open) | its own layers, as above | `packages/engine`, `packages/db`, `packages/clients` (addons.md section 3) |
| `apps/mcp-server` (add-on) | its own `controllers/` (the MCP tools), `services/` and `clients/` (outbound HTTP with timeouts), checked by the same layer rows as the api (D-1736); `packages/contract` schemas, undici, zod, pino, `@modelcontextprotocol/server` | `packages/engine`, `packages/db`, `packages/clients`, fastify (addons.md section 4) |
| `examples/`, `test/adversarial` (not workspaces) | test files may read their fixtures | no `src/**` file in any workspace imports from them |
| `main.ts` | everything in its app | (it's the only file allowed to see concrete classes from every layer) |
| `apps/console` | `packages/contract` with `import type`, and by value only its browser entry points (`@relay/contract/<entry>`, Zod Mini or plain TypeScript, listed in `CONTRACT_BROWSER_ENTRIES`, D-1316) | `packages/engine`, `packages/db`, `packages/clients`, any Node module |
| Any package | another package's `index.ts` (or a declared subpath like `./testing` from tests) | deep imports into another package's `src/` |

Enforcement, in `eslint.config.js` (items 1 to 4 are live; `test/unit/tooling/lint-boundaries.test.ts` checks a row of the table per case):

1. ESLint flat config with `@typescript-eslint/no-restricted-imports` (from typescript-eslint, already requested), one `files` block per folder (`apps/*/src/routes/**`, `apps/*/src/services/**`, `packages/engine/src/**`, ...), each listing the forbidden paths and packages from the table. Use `allowTypeImports: true` where the table allows types only (services on `packages/db`, controllers on engine types, the console on `packages/contract`). No new dependency.
   Files that broke a row when it was added sit in `LAYER_BASELINE` in the same file, with their audit finding; `test/unit/tooling/lint-layers.test.ts` fails when an entry is no longer needed and caps the list, so it only shrinks (D-1310).
2. Core `no-restricted-syntax` bans `process.env` outside `config.ts` and `dangerouslySetInnerHTML` in the console.
3. `typescript-eslint` (requested) gives `no-explicit-any`, `no-floating-promises`, `consistent-type-imports` and `switch-exhaustiveness-check`; the type-aware ones need `parserOptions.projectService`.
4. Type-safety rules, in the same lint config, from typescript-eslint, so no new dependency. Start from the `strict-type-checked` config, which turns on most of these, and make sure each one is on as an error:
   - `no-explicit-any` and the `no-unsafe-*` family (`no-unsafe-assignment`, `no-unsafe-member-access`, `no-unsafe-call`, `no-unsafe-return`, `no-unsafe-argument`), so an `any` from a library can't spread.
   - `no-non-null-assertion` (no `!`).
   - `consistent-type-assertions` with `assertionStyle: 'never'`, which still allows `as const`; the one narrowing helper per need disables it on its line with a reason (section 5).
   - `ban-ts-comment`: `@ts-ignore` and `@ts-nocheck` banned, `@ts-expect-error` allowed only with a description.
   - `no-floating-promises`, `no-misused-promises` (no async callback where a sync one is expected, like an `EventEmitter` listener or `setInterval`), `only-throw-error`.
   - `switch-exhaustiveness-check`.
   - `explicit-module-boundary-types` on each package's public API (the files its `src/index.ts` exports from), so a public export's types never come from inference.
   - `prefer-readonly` (optional; turn it on if it stays quiet).
   - Core `no-restricted-syntax` also bans `sql.raw(...)` everywhere under `src/` (section 9) and `eval` / `new Function`.
5. Candidates only, each needs George's OK: `eslint-plugin-boundaries` or `eslint-plugin-import-x` (`no-restricted-paths`, `no-cycle`) if the core rule gets unwieldy, and `dependency-cruiser` for a graph check in CI. `eslint-plugin-react-hooks` is approved (SAD §15) and on for console files.

CI already runs `pnpm lint`, so once the config lands these rules fail the build with no CI change (REQ-068).

### 4.1 Package dependencies

Rules for third-party packages, as opposed to imports between our own layers. The process (ask George first) is in [PLAYBOOK.md section 11](PLAYBOOK.md#11-dependencies-ci-versions-and-tags); the policy is in [SAD.md 13.1.7](architecture/SAD.md#1317-security-practices).

- Exact versions only, no `^` or `~`, in the package.json of the workspace that uses the package. The root `.npmrc` sets `save-exact=true`, so `pnpm add` does this by default.
- A new dependency needs George's OK before it's installed, because every package is code that runs with the api's or the worker's access to the database and secrets, and it's hard to take out once code depends on it. Ask with: what it's for, why Node 26 or an existing package doesn't cover it, its size and maintenance, and whether it runs an install script.
- `pnpm-lock.yaml` is committed and installs use `--frozen-lockfile` in CI. A PR that changes the lockfile without a package.json change is a finding.
- Dev-only tools go in `devDependencies`, so `pnpm deploy --prod` leaves them out of images.
- Reach for a built-in first: `node:crypto`, `AbortSignal.timeout`, `node:async_hooks`, `--env-file`. The SAD's "Left out on purpose" list in section 15 shows the packages we already said no to.

## 5. TypeScript

- Strict, from [tsconfig.base.json](../tsconfig.base.json): `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `verbatimModuleSyntax`, `isolatedModules`, target ES2023, `NodeNext` modules. Packages extend it and don't loosen any strict flag. The console's tsconfig may override only what a browser bundle needs: `jsx: "react-jsx"`, `lib` with `DOM` and `DOM.Iterable`, `module: "ESNext"` with `moduleResolution: "Bundler"`, and `noEmit` (Vite builds it). Relative `.js` extensions don't apply there.
- No `any`, explicit or implicit. `strict` already turns on `noImplicitAny`; lint catches the explicit kind and the `any` that leaks out of a library (section 4). Every boundary takes `unknown`: a request body, a JSON column, an upstream response, a model reply, `JSON.parse` output. It stays `unknown` until a Zod schema (or Ajv, for AI output) parses it. If a library type forces `any`, wrap it in one function that returns `unknown` or a parsed type, with a comment saying why.
- No `as` casts, except `as const` and a narrowing helper that's documented where it's defined. A cast is a claim the compiler can't check; parse or narrow instead. The helpers are few and named: the branded-id constructors below, and the `apiFetch` response typing in the console. The console imports `packages/contract` with `import type` only (section 4), so it can't run the Zod schemas: the body is cast once, in `api-fetch.ts`, to the contract type, and the api's contract tests (REQ-085) keep that true. Whether the console should parse at runtime instead is open (SAD section 17). Each one has a one-line comment on why the cast is sound.
- No non-null assertion (`!`). Handle the `undefined` that `noUncheckedIndexedAccess` gives you: check it, or throw a `DomainError` with a code if it's a broken invariant.
- `@ts-expect-error` only with a reason on the same line (`// @ts-expect-error: kysely 0.29 types miss ...`), so it fails once the cause is fixed. Never `@ts-ignore` or `@ts-nocheck`.
- `satisfies` for config and lookup objects, so the literal keeps its narrow type and still gets checked: `export const SUCCESS_STATUS = { decideApproval: 200, cancelAccepted: 202 } as const satisfies Record<string, 200 | 201 | 202>;`. Same for the executor registry, the error map and the metric definitions.
- Discriminated unions for results and outcomes (`kind` or `ok` as the tag). Every `switch` on a tag is exhaustive and ends in a `never` check, so adding a variant is a compile error until each switch handles it:

  ```ts
  export function assertNever(x: never): never {
    throw new DomainError('unreachable', `unhandled variant: ${JSON.stringify(x)}`);
  }
  switch (result.kind) {
    case 'succeeded': return toSucceeded(result);
    case 'wait_until': return toWaiting(result);
    case 'wait_approval': return toParked(result);
    case 'failed': return toFailed(result);
    default: return assertNever(result);
  }
  ```

- Branded ids, proposal (SAD section 17): `RunId`, `WorkflowId`, `ApprovalId` as `string & { readonly __brand: 'RunId' }`, made only by one constructor per id (`toRunId`), which is a documented narrowing helper. Brands are type-only, so the JSON on the wire is the same string and the contract shape doesn't change; with `packages/contract`, Zod's `.brand<'RunId'>()` gives the same type at the api boundary. They stop a `workflowId` going where a `runId` belongs, which plain strings can't.
- `readonly` on domain types and arrays that cross a layer (`readonly Step[]`), so a service can't mutate what a repository returned.
- ESM only. With `verbatimModuleSyntax`, type-only imports use `import type`. Relative imports carry the `.js` extension, as `NodeNext` requires.
- Named exports only. No default exports, including React components, so renames are greppable.
- Naming: files and folders kebab-case (`step-service.ts`, `use-run.ts`); types, interfaces and components PascalCase (`StepResult`, `StatusChip`); functions and variables camelCase; constants that are true constants UPPER_SNAKE (`MAX_REPAIRS`). Interfaces have no `I` prefix. Layer suffixes in file names: `-routes`, `-controller`, `-service`, `-repository`, `-client`.
- One module, one concern. If a file needs a section comment to be navigable, split it. In the console a source file stays under 700 lines; the few already past it are named debt in `apps/console/test/unit/shared-parts.test.ts` (REQ-795).
- A backend source file (api, worker, engine, db, contract, clients) stays at or under 800 lines. Files that were over it when the cap landed are listed with a ceiling in `test/unit/tooling/file-size.test.ts`; a ceiling only goes down, and an entry goes once its file is under the cap (D-2623). Split by concern, not by line count: a composition root splits by feature area.
- Barrel files: one `src/index.ts` per package, which is its public API. No `index.ts` inside folders; import the file directly. Barrels inside a package hide cycles and slow tests.
- Workspace package names: `@relay/<dir>` (`@relay/engine`), per [ADR-0001](adr/0001-scaffolding-conventions.md).

## 6. Errors

| Layer | Throws or returns | Example |
|---|---|---|
| Engine | Returns `StepResult` with `kind: 'failed'` for step outcomes. Throws `DomainError` (with a `code` from a closed union) only for broken invariants | `{ kind: 'failed', error: { code: 'template_unresolved' }, class: 'permanent' }`; `new DomainError('illegal_transition', ...)` |
| Clients | Throw `UpstreamError` with a stable `code` (`upstream_timeout`, `upstream_network`, `upstream_http`, and `response_too_large`, always permanent), `class: 'transient' | 'permanent'` (transient for timeouts, connection errors, 5xx, 408, 429), `status`, and `cause`. `OpenAiCompatibleProvider` uses the same classes | 503 from the mock world: `code: 'upstream_http', class: 'transient'`; 404 unknown model: `class: 'permanent'` |
| Repositories | Return typed outcomes for expected cases (`{ kind: 'not_pending' }`). Throw `LeaseLostError` when any leased write matches zero rows. Wrap unexpected pg errors in `RepositoryError` with `cause` | unique violation on `idempotency_key` -> `{ kind: 'duplicate' }` |
| Services | Return `Result<T, ServiceFailure>`; failure `code` is a domain code (`not_found`, `approval_already_decided`, `run_already_terminal`). Let unexpected errors throw | |
| Controllers | Map failure codes to status and the contract body in `error-map.ts`, and successes to status through `SUCCESS_STATUS` in `http-result.ts`. Those two files are the only places that know HTTP statuses | `approval_already_decided` -> 409; `decideApproval` -> 200 |
| Routes / app | Fastify error handler turns anything thrown into a 500 with `internal_error`, logged once | |

Rules:

- Throw `Error` subclasses only, never strings or plain objects (`only-throw-error`). Set `name` and a stable `code`.
- Every wrap carries the original as `cause`: `new RepositoryError('insert_failed', msg, { cause: err })`. Never copy `err.message` into a new error and drop the original; the stack and the pg error code live on the cause, and the error handler logs the chain once.
- No silent catch. A `catch` handles a specific case, rethrows with `cause`, or records the failure on the step. `catch {}` is a lint error.
- Log once, at the boundary that decides what happens next: the api's error handler, the worker's runner. Lower layers attach context to the error instead of logging it, so one failure isn't five log lines.
- Error bodies never carry stack traces, inputs or secrets. Contract body and status mapping: [PLAYBOOK.md section 5, error shape](PLAYBOOK.md#error-shape).
- `error-map.ts` is the one source of the error catalogue ([SAD.md 13.1.8](architecture/SAD.md#1318-api-conventions-and-compatibility)). A unit test checks that every code in the service failure union has a status there, and the OpenAPI description is generated from it. New code, new row, same PR.
- Publish validation may return every problem in an optional `error.details` array; `error.code` is always the first problem's code, so a client that reads only `code` still sees a distinct one (REQ-003).
- The worker's runner is the boundary for unexpected errors. `runner/poll-loop.ts` catches anything that isn't `LeaseLostError`, logs it once at `error`, and hands the run to the poison-run path: release with backoff, bump `reclaim_count`, write `jobs.last_error` ([SAD.md 9g](architecture/SAD.md#9g-step-cap)). It never swallows the error and never retries the step in-process.

## 7. Validation

Zod at every boundary, and nowhere inside:

| Boundary | Where | With |
|---|---|---|
| HTTP request and response | `routes/` schemas (from `packages/contract` once decided). Request objects we own are `.strict()` (below) | fastify-type-provider-zod |
| Env | `config.ts` | Zod, at startup |
| Webhook payloads | `hook-routes.ts` body schema: any JSON object; the definition decides what it reads. Not strict, by contract | Zod |
| Workflow definitions | `engine/definition` | Zod, then structural validation (D-005) |
| JSON columns read back (`definition_snapshot`, `input`, `output`, `attempts`, `error`) | Repository mappers | Zod parse in `toRun`, `toStep` |
| Upstream responses | `packages/clients` | Zod on the fields we read |
| AI output | `engine/ai` | Ajv 2020-12 against `output_schema`, one repair (D-007) |

Inside the domain, trust the types. Don't re-validate a value a lower layer already parsed.

**Strict objects at the api boundary.** Every request object whose shape we own is a `.strict()` Zod object (Zod 4 also has `z.strictObject`), so an unknown key is a 400 instead of being dropped or, worse, written. That's the mass-assignment control ([SAD.md 13.1.7](architecture/SAD.md#1317-security-practices)). Where the contract needs arbitrary JSON, the schema says so on purpose and the value is only ever data (D-008):

| Body | Strict? |
|---|---|
| `POST /workflows/{id}/trigger` | The envelope is strict: `{ input }` only. `input` is any JSON object, as the contract's `{"input": {...}}` allows |
| `POST /hooks/{workflowId}` | Not strict: the whole body is the payload (`{{trigger.body}}`), any JSON object |
| `POST /workflows` and updates | The definition's top level (`id`, `name`, `description`, `trigger`, `entry`, `limits`, `nodes`), `trigger`, `limits` and each node (`id`, `type`, `params`, `next`, `on_true`, `on_false`) are strict, matching the seed shape. `params` is checked against the catalog by `engine/validate`; an unknown param key is rejected with `unknown_param` (D-052) |
| Publish, approve, reject, cancel | No body expected. Must accept `Content-Type: application/json` with an empty body, which is what the smoke test sends (`pack/scripts/smoke_test.py` sets that header on every request, body or not). Fastify's default JSON parser rejects an empty JSON body with 400 `FST_ERR_CTP_EMPTY_JSON_BODY`, so the api registers its own `application/json` content-type parser, once for the whole app (not per route), that treats an empty body as `undefined` and parses anything else as usual. A non-empty body on these routes is ignored if it is `{}` and a 400 `invalid_request` (proposed name, SAD 13.1.8) otherwise |
| `POST /workflows/compile` (add-on) | Strict: `{ description }` |

Strict parsing must not swallow the distinct publish codes REQ-003 needs. The Zod schema checks shape (types, required keys, unknown keys); `validate` produces `invalid_node_type`, the missing-param code and the dangling-reference codes. A node with `"type": "teleport"` passes Zod (it's a string) and fails in `validate` with its own code.

Ajv for AI output follows the definition's `output_schema` as written; we never turn on `removeAdditional` or type coercion, because that would change the model's output before the trace records it.

### 7.1 Security in code

Design and threat model: [SAD.md section 11](architecture/SAD.md#11-security), [13.1.7](architecture/SAD.md#1317-security-practices) and the STRIDE model in [threat-model.md](architecture/threat-model.md). In code:

- Compare secrets only with the shared helper (`src/lib/secret-compare.ts`: sha256 both sides, `crypto.timingSafeEqual`). No `===` on a token or a webhook secret anywhere.
- Ids and secrets come from `node:crypto` (`randomUUID`, `randomBytes`), never `Math.random`.
- No `eval`, `new Function`, `vm` or dynamic `import()` of a computed path. Templates are path lookups (D-008).
- Outbound URLs and notify targets come from the resolved definition only, never from model output or an upstream response. A value from a template that lands in a URL is percent-encoded by the resolver's URL encoders (D-059), not concatenated ad hoc.
- Secrets never go into an error message, a span attribute or a metric label. Redaction is in the logger and the response mappers, not at call sites (section 11).
- The console never renders untrusted text as HTML (section 12).

## 8. Async and I/O

- Every outbound call takes an `AbortSignal`, combined from the per-call timeout (`AbortSignal.timeout(HTTP_TIMEOUT_MS)` or `AI_TIMEOUT_MS`) and the run's signal with `AbortSignal.any`. A client method with no signal parameter doesn't pass review.
- The run's `AbortController` is aborted on lease loss, cancel and shutdown. Executors pass `ctx.signal` down, so a lost lease stops the in-flight call.
- No floating promises (`no-floating-promises`, `no-misused-promises`). Fire-and-forget is allowed only for the heartbeat timer and the poll loop, each with a `.catch` that logs and stops the run.
- Every timer and interval is owned by something that clears it on shutdown: the runner keeps the poll timer and each run's heartbeat handle, and `stop()` clears them all before the pool ends ([SAD.md 13.1.4](architecture/SAD.md#1314-resilience)). A test that starts a worker calls `stop()` and fails if the process has open handles. No `setInterval` without a stored handle.
- No outbound call inside `uow.transaction`. For a step that does I/O: commit the `dispatching` row and key (side effects only), run one attempt through `attempt-runner.ts` with no transaction open, then commit the result checkpoint in a new transaction. Never wait for a retry in-process; the wait goes in `jobs.run_at`. The planner and the transaction callbacks never call an executor.
- Concurrency is explicit: the runner owns how many runs a worker holds at once (`WORKER_CONCURRENCY`, default 1, SAD section 13). No unbounded `Promise.all` over user-sized lists.
- Sleep with the `Clock` port or `timers/promises` `setTimeout` with a signal, never a busy loop.
- Read upstream bodies through the client's capped reader, which stops at `UPSTREAM_MAX_RESPONSE_BYTES` and throws `UpstreamError('response_too_large', 'permanent', ...)`. Never `await body.json()` or `body.text()` on an upstream response directly, and never truncate to fit ([SAD.md section 6](architecture/SAD.md#6-engine-internals)).
- Every model call sets `max_tokens` from config. `AiRequest.maxTokens` is required, so a call without it doesn't compile.
- The api's `main.ts` owns shutdown the way the worker's does: SIGTERM calls `fastify.close()` under `API_DRAIN_MS`, then ends the pool and the OTel SDK ([SAD.md 13.1.4](architecture/SAD.md#1314-resilience)). Nothing opens a listener, pool or timer without a close path.

## 9. Database code

- SQL lives in repositories only, through Kysely. The one exception is the readiness ping, `datasource/ping.ts` (`select 1`, D-092), which reads no table. Raw `sql` template tags are fine there and are still parameterized: every `${value}` becomes a bind parameter. Never build SQL by string concatenation or template-literal interpolation outside the `sql` tag.
- `sql.raw(...)` is banned by lint (section 4) everywhere under `src/`, because it splices a string into the statement unescaped. Migrations are plain `.sql` files run by node-pg-migrate, so they don't need it either. An identifier that really must be dynamic uses `sql.ref` or `sql.table` from a fixed allowlist.
- Transactions run at READ COMMITTED, set explicitly by `uow.transaction`. Correctness comes from row locks, guarded UPDATEs and unique constraints, never from a stricter level. Why, and what that means for reads inside a transaction: [SAD.md 13.1.2](architecture/SAD.md#1312-transactions-acid-and-isolation).
- Transactions are opened by services through the unit of work. `createUnitOfWork(db, createRepositories)` is called in `main.ts`; `uow.transaction(fn)` opens a Kysely transaction, builds the repositories on it with the injected factory, and commits when `fn` returns `ok`, rolling back when it returns a failed `Result` or throws. `datasource/` never imports `repositories/`.
- One fenced transaction per checkpoint (a side-effect step has two: `dispatching`, then the result). Every checkpoint UPDATE checks `lease_version` in its own WHERE clause. The shape: the fenced `UPDATE jobs ... WHERE run_id = $1 AND state = 'leased' AND lease_version = $2` goes first and takes the job row lock for the rest of the transaction. Every other leased write then carries `AND EXISTS (SELECT 1 FROM jobs WHERE run_id = $1 AND lease_version = $2)`; inserts use `INSERT ... SELECT ... WHERE EXISTS (...)`. That EXISTS is a second guard, and it's only sound because the fence already holds the lock: on its own it's a snapshot read that a concurrent reclaim could change before commit. Both, not one instead of the other. Methods that write leased state require a `Lease` argument and use the shared `leaseHeld(lease)` helper.
- The heartbeat uses the same WHERE as the fence (`state = 'leased'` and `lease_version`). `JobRepository.release` (retry, delay, SIGTERM) sets the job `ready` and clears the lease, and the caller stops the heartbeat timer at the same time.
- Right after the fence, every checkpoint reads `runs.cancel_requested_at` and, if set, ends the run `cancelled` instead of moving on or scheduling a retry. A run that ends `cancelled` or `failed` closes its open step row in the same transaction.
- `runs.steps_executed` goes up exactly once per `step_seq`, in the transaction that first inserts that step's row, never in a later checkpoint for the same `step_seq`.
- A zero-row result on any leased write throws `LeaseLostError`, which rolls the whole transaction back. The step service catches it outside the transaction, aborts the run's signal, drops its state and goes back to claiming. It never retries the write. Rules and reasons: [PLAYBOOK.md section 6](PLAYBOOK.md#6-database-and-concurrency), flow in [SAD.md 9b](architecture/SAD.md#9b-claim-execute-checkpoint).
- The api never holds a lease, so its writes to a run (approve, reject, cancel) fence differently: `JobRepository.lockForUpdate(runId): Promise<LockedJob | null>` runs `SELECT ... FROM jobs WHERE run_id = $1 FOR UPDATE` (no `SKIP LOCKED`, so it waits out a claim in progress) and the service proceeds only if `state` is `ready` or `parked`.
- Lock order is always jobs first, in the api and the worker alike; under the job row lock the other tables follow their data dependencies ([D-067](../DECISIONS.md)): approve, reject and cancel call `jobs.lockForUpdate(runId)` before they touch `approvals` or `runs`, and the worker's checkpoint starts with the fence. One order means a concurrent cancel and decide queue on the job row instead of deadlocking (Postgres `40P01`). If a `40P01` still happens, `uow.transaction` retries the callback once, after a 10 to 50 ms jittered pause (D-202), and then throws; callbacks never do I/O, so the retry is safe. The final job write bumps `lease_version + 1`, so a worker holding an older claim updates zero rows. A `leased` job takes the `cancel_requested_at` path instead, as in [SAD.md 9h](architecture/SAD.md#9h-cancel).
- The claim is one transaction in `JobRepository.claimNext`: the `SKIP LOCKED` claim on `jobs`, then on `runs` the status set to `running`, the `reclaim_count` bump and the reclaim cap, in that order (jobs, then runs). The idempotency key comes from `engine/idempotency`; repositories store it, never build it.
- Migrations are plain SQL in `packages/db/migrations/`, run by node-pg-migrate, forward-only. Each one is expand/contract safe: it only adds, so the previous release still runs on the new schema; a drop or rename ships one release after the code stops using the old shape ([SAD.md 13.1.6](architecture/SAD.md#1316-deployment-and-release)).
- Times are `timestamptz`, stored and compared in UTC. Anything lease- or schedule-related (`lease_expires_at`, `run_at`, `resume_at`, `next_attempt_at`, `decided_at`) is computed in SQL from the database clock, `now()`, never from `Date.now()` on a worker, so worker clock skew doesn't matter. The worker computes only a delay in milliseconds (the jitter) and the SQL adds it to `now()`. Times leave the API as ISO 8601 strings with a `Z`.
- Money is integer micro-dollars in `bigint` columns and `bigint` in TypeScript (Prism-lite budgets, holds, spend and costs). Never a float, never `numeric` read into a JS `number`. USD strings are formatted only at the edge, for headers ([addons.md section 3](architecture/addons.md#3-prism-lite-gateway-req-120)).
- The pool is built in `datasource/pool.ts` from config, never with driver defaults: `max` from `DATABASE_POOL_MAX`, a connection-acquire timeout (`connectionTimeoutMillis`), the client-side `query_timeout` that maps to 503 `database_unavailable` on the api, and the session guards `statement_timeout`, `idle_in_transaction_session_timeout` and `application_name` on every connection, plus `lock_timeout` on the api's pool ([SAD.md 13.1.2](architecture/SAD.md#1312-transactions-acid-and-isolation)). A `lock_timeout` error (`55P03`) from `lockForUpdate` becomes the typed outcome `{ kind: 'busy' }`, which the api maps to 503 `database_busy`.
- New migration files start with `SET LOCAL lock_timeout = '5s';`. node-pg-migrate runs with its advisory lock on; never pass `--no-lock`. Migrations never run at app boot.
- Naming: tables plural snake_case (`runs`, `approvals`), columns snake_case, `id` primary keys by default (a natural or composite key is fine where it is the identity, like `jobs.run_id` or Prism-lite's `(key_id, month)`), foreign keys `<entity>_id`, timestamps `timestamptz` ending `_at`. TypeScript side is camelCase; the mapper converts.
- Each repository file has its own `toX(row)` mappers. Rows (`Selectable<RunsTable>`) never leave the file.

## 10. Config and composition

- One `config.ts` per app parses `process.env` with Zod into a frozen, typed config. Startup fails with the variable's name on any bad value. The variables, types, defaults and compose values are the env schema in [SAD.md section 13](architecture/SAD.md#13-configuration-and-deployment); a schema change edits that table first.
- [.env.example](../.env.example) is for host runs and lists every key of each app's Zod schema. A unit test in each app (REQ-070) asserts that every schema key appears there as a `KEY=` line (or `# KEY=` when left unset), so a new variable without one fails CI. Compose sets container URLs under each service's `environment:`, not from `.env`.
- Each component gets only the slice it needs (`config.worker.leaseMs`), not the whole object.
- File reads at startup happen in `main.ts` too: it reads `pack/data/node_catalog.json`, parses it, and passes it to `loadCatalog`. The engine and services never touch the file system.
- `src/main.ts` is the composition root: config -> data sources (pool, Kysely, clients) -> unit of work with the repository factory -> services -> controllers -> routes. Nothing else calls `new` on a concrete dependency or creates a connection.
- Config checks values, not only types. Outside `development`, `RELAY_DEMO_TOKEN` must be at least 43 characters (32 random bytes encoded) and not `change-me`. With `AI_PROVIDER=direct`, `AI_MODEL` must not end in `-latest`, so the model is a dated snapshot (REQ-079).
- Factories make apps testable: `buildApi(config, deps)` returns a Fastify instance without listening; `startWorker(config, deps)` returns `{ stop }`. The test harness ([SAD.md section 13](architecture/SAD.md#test-harness-recommendation)) calls them with `FakeAiProvider` in `deps`. There's no test-only config value.

## 11. Logging and metrics in code

- One root pino logger per process, built in `observability/logger.ts` with the redaction paths from [SAD.md section 11](architecture/SAD.md#11-security). Everything else gets a child.
- The api binds `request_id` per request. The runner binds `run_id`, `workflow_id`, `trace_id`, `lease_version` and `worker_id` per claim, and the step service adds `step_seq`, `node_id`, `node_type`, `attempt`. Field list: [PLAYBOOK.md section 7](PLAYBOOK.md#7-observability).
- Repositories and clients log at debug at most. Services log business events at info (`run cancelled`, `lease lost`). Errors are logged once at the boundary (section 6).
- Never log a secret, a token, a full request header set, or a raw model prompt above debug.
- Level semantics (`error`, `warn`, `info`, `debug`) are the table in [SAD.md section 12](architecture/SAD.md#12-observability): one `info` line per lifecycle event, payloads only at `debug`.
- Personal data (emails, message text) is handled like a body: never above `debug`, never in a span attribute, metric label or error message ([SAD.md section 7, Data governance](architecture/SAD.md#data-governance)).
- Never log a full request body, at any level. Webhook bodies and trigger input are untrusted and can carry personal data; log the route, `request_id`, `run_id` and the body size. The body is already stored on the run, behind the token. Fastify's request logging stays at its default, which doesn't include bodies.
- Metrics are updated in services and the runner, never in repositories or the engine. Metric objects are created in `observability/metrics.ts` and injected.

## 12. Frontend code

Design in [SAD.md section 5](architecture/SAD.md#5-console-frontend); review checklist in [PLAYBOOK.md section 3](PLAYBOOK.md#frontend-checklist).

- React function components and named exports. Hooks only at the top level of components and custom hooks; custom hooks start with `use`.
- All server data goes through the query hooks in `src/hooks/`. Components never call `fetch` or `apiFetch`. Hooks never render.
- One API client, `apiFetch` in `src/api/`: Bearer header, `x-request-id`, timeout, contract error parsing into `ApiError`, 401 clears the token. Request and response types come from the shared contract types (SAD 5.4).
- State: server state in TanStack Query only. UI state in local `useState`. No global store unless a D-entry says so. No business rules copied from the engine; the server decides status, gates and caps.
- Components in `src/components/` are presentational: props in, JSX out, one job each. Pages in `src/routes/` compose hooks and components.
- Accessibility: semantic tables, real `<button>`s, labelled inputs, visible focus, status as text and colour, `aria-live="polite"` for polled status.
- Untrusted text renders through React escaping only. `dangerouslySetInnerHTML` is banned by lint.
- CSP-safe by construction, so `/console/` can run under `default-src 'self'` ([SAD.md 5.9](architecture/SAD.md#59-build-and-serve)): no inline `<script>`, no injected `<style>` tags, no `eval`-style code, no third-party scripts or fonts from other origins. Styles come from one stylesheet that Tailwind compiles at build time ([ADR-0002](adr/0002-console-styling-tailwind.md)).
- Accessibility target is WCAG 2.2 AA ([SAD.md 5.6](architecture/SAD.md#56-accessibility-basics)): text contrast at least 4.5:1, buttons and links at least 24 by 24 CSS px, focus never hidden under a sticky header or banner. The token field is a labelled `<input type="password" autoComplete="current-password">` with no `onPaste` handler that blocks paste, so password managers work.
- Bundle budget (REQ-244, D-393): initial JavaScript under 200 KB gzipped, held by `pnpm check:bundle` with the numbers in `apps/console/bundle-budget.ts`. Anything big that only some routes need goes in a lazy group there (builder, charts) and its route loads it with `lazyRouteComponent`, showing `Skeleton` while it loads. A new heavy package gets a group entry in the same PR. The v1 pages stay eager: they must render on the first paint. Raising a budget needs a D-entry with measurements. Browser targets are Vite's defaults (current and previous majors of Chrome, Edge, Firefox, Safari), with no polyfills.
- Styling ([ADR-0002](adr/0002-console-styling-tailwind.md), D-297): Tailwind v4 utility classes in JSX, compiled by `@tailwindcss/vite` into one static stylesheet. Colours come only from the role tokens in `src/styles/tokens.css` (brand direction C), exposed as utilities (`bg-surface`, `text-fg-muted`, `border-border-strong`, and the run-status chip, dot and chart colours such as `bg-status-failed-bg`) by `@theme inline`; the stock palette is switched off, so a raw colour class doesn't exist. Never write a hex value in a component. A new token or a new colour pair gets a row in `test/unit/styles.test.ts`. Element defaults live in `global.css`'s `@layer base`, so a utility always overrides them. Buttons are `<Button variant>` or `buttonClass(variant)` on a link. Shared parts have one home each (REQ-795): a titled block is `Panel`, an untitled box `CARD` (menus `MENU_POPUP`, popovers `POPOVER`), a dialog `dialogPopup()` with `DIALOG_BACKDROP`, a field `FIELD_INPUT`, `FIELD_CODE` or `FIELD_TEXTAREA`, a filter caption `FILTER_LABEL`, a tone label `Badge`, a quota or time-left bar `Meter`, an in-panel nothing-yet line `EmptyState compact`, and `plural` comes from `app/format.ts`; `test/unit/shared-parts.test.ts` fails on a new local copy. Section and field labels are `label-caps` (UPPERCASE mono in the Developer view, sentence-case sans in the Simple view), never a hand-written `font-mono uppercase` class list. No CSS Modules, no CSS-in-JS, no `style` prop, except numeric geometry in `src/builder/` ([ADR-0004](adr/0004-no-code-builder.md)): React Flow writes positions through CSSOM, which the CSP allows, while `style=""` markup, `setAttribute('style')`, `cssText` and created `<style>` elements stay banned there too.
- Routing (REQ-243, D-392): a page is a route in `app/route-tree.tsx`. Read params and search through the route (`route.useParams()`, `route.useSearch()`), give every search param a `validateSearch` that returns each key (undefined when missing), and keep URL state there rather than in `useState` when a reload or a shared link should keep it. Navigate with the router (`router.navigate`, `<Link>`), never by assigning `window.location.hash`. A change to URL state on the same page (a facet, sort or selection) passes `resetScroll: false`, or the page jumps to the top. A new address needs a row in `test/unit/app/route-tree.test.ts`.
- Primitives (REQ-242, D-391): show a status with `StatusChip`, an id with `IdCell`, a timestamp with `RelativeTime`, a duration with `Duration`, loading with `Skeleton`, nothing-yet with `EmptyState` and a failure with `ErrorBanner`. Headless behaviour (tooltips, menus, dialogs) comes from Base UI, which runs under `CSPProvider disableStyleElements` in `App`. Icons are imported only from `components/icons.ts`, never from `lucide-react` directly, and are always `aria-hidden` next to visible text.
- Test ids: query by role and label first (Testing Library's order). `data-testid` only where no accessible query exists, named kebab-case after the component (`step-trace-row`), and never used for styling.
- Build: Vite `base: '/console/'` is the recommendation, pending the console-serving decision (SAD 5.9). Either way, no `/api` prefix on calls, because the contract fixes routes at the root.

## 13. Tests

Kinds, commands and the offline rule are in [PLAYBOOK.md section 4](PLAYBOOK.md#4-testing). In code:

- Unit test placement mirrors `src`: `apps/api/src/services/approval-service.ts` is tested by `apps/api/test/unit/services/approval-service.test.ts`. Older files that dropped a folder level stay where they are; new ones mirror. Integration tests end `.int.test.ts` under `test/integration/` and console component tests sit in `test/component/`, both named by the feature they drive. Cross-app tests live in the root `test/e2e` and `test/adversarial`; a standalone service that starts its own process keeps its e2e in `apps/<app>/test/e2e/`.
- Titles start with the REQ id: `it('REQ-016: second approve returns 409', ...)`, or the D-id for a test that proves a decision. Inside a `describe` titled with the REQ id the `it` may drop it. [scripts/req-coverage.mjs](../scripts/req-coverage.mjs) greps for them.

| Layer under test | Real | Faked |
|---|---|---|
| Routes (unit, `test/unit/routes/`) | Fastify via `inject()`, Zod schemas, auth preHandler, controllers, error map | Services (objects implementing the service interface) |
| Controllers (unit) | The controller, error map | Services |
| Routes (integration, `test/integration/`) | `buildApi` via `inject()`, services, repositories, Postgres via Testcontainers | `AiProvider` only |
| Services | Engine, the service itself | Repositories (in-memory implementations of the repository interfaces), unit of work, clients via ports, clock |
| Engine | Everything | Ports only: `FakeAiProvider`, fake `SideEffectClient`, fake clock |
| Repositories | Postgres 16 via Testcontainers, real migrations | Nothing |
| Clients | undici | Upstream via undici `MockAgent` |
| Console hooks and pages (`test/component/`) | React, TanStack Query, `apiFetch` | `fetch`, injected into the client |
| e2e, adversarial | api, worker, Postgres, mock world | `AiProvider` via `deps` |

Don't mock what you own beyond ports. No `vi.mock` of our own modules; if a test needs one, the code under test is missing an injected dependency.

Beyond the table (design in [SAD.md section 13, test strategy](architecture/SAD.md#test-strategy)):

- **Test data.** Integration files get their own clone of a migrated template database from `test/harness/test-db.ts`. Build rows with `test/harness/builders.ts` and state only the fields the test cares about. Every `run_` id is a fresh UUID. Unit tests use the fake `Clock`; integration tests assert order, never wall time.
- **Crash harness.** `test/harness/crash-after-call-worker.ts` is the only code that kills a worker mid-step. It lives under `test/`, isn't built into any image, and nothing in config selects it.
- **Contract tests.** Responses of the fixed routes parse with the contract schemas; the committed `openapi.json` must match the generated one.
- **Coverage** (D-083, D-264). `pnpm coverage:engine` holds `packages/engine/src` at 96% lines and 92% branches, and `pnpm test:coverage` holds all product `src` at 91% lines and 88% branches. CI and `pnpm ci:local` run both. Raise a floor when coverage goes up; never lower one to get a PR green.
- **Property tests** (D-083). Engine invariants get a `fast-check` property in `test/unit/property/`: one `fc.assert` per property, titled with its REQ id, generator next to the test, and a failing seed recorded as a fixed case when one is found. Take the oracle from the spec (a D-entry, the contract), not from the code under test. Before trusting a new property, break the code it guards and see the property itself fail, not only the example tests.
- **Accessibility.** Each page's component test runs one axe check on its data state, and the browser suite runs axe on every route of the built console.

## 14. Comments, formatting, lint

- Comments say why, in one line. `// lease_version guards against a reclaimed run being overwritten` helps; `// update the row` doesn't.
- TODOs carry a reason and a REQ or D id: `// TODO(REQ-103): enforce wall-clock cap once limits land`.
- No banners, ASCII art or divider comments. No commented-out code.
- TSDoc only on a package's public exports, one or two lines.
- Formatting: Prettier (requested) over [.editorconfig](../.editorconfig): UTF-8, LF, 2-space indent, final newline. `.prettierrc.json` sets `singleQuote: true` (double quotes kept in YAML) and `printWidth: 100`, matching the samples here. No formatting rules in ESLint.
- `pnpm lint` and `pnpm typecheck` must pass with zero warnings. Don't disable a rule inline without a comment saying why.

## 15. Examples (illustrative, not real files)

### 15.1 One slice: `POST /approvals/{id}/approve`

```ts
// apps/api/src/routes/approval-routes.ts
export function registerApprovalRoutes(app: RelayFastify, deps: { controller: ApprovalController }): void {
  app.post('/approvals/:approvalId/approve', {
    preHandler: app.requireToken,
    schema: { params: ApprovalParams, response: { 200: ApprovalResponse, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const res = await deps.controller.approve(req.params.approvalId, { requestId: req.id, log: req.log });
    return reply.code(res.status).send(res.body);
  });
}

// apps/api/src/controllers/approval-controller.ts
export function createApprovalController(service: ApprovalService): ApprovalController {
  return {
    async approve(approvalId: string, ctx: RequestContext): Promise<HttpResult<ApprovalResponse>> {
      const result = await service.decide({ approvalId, decision: 'approved', decidedBy: DEMO_DECIDER }, ctx);
      return result.ok
        ? { status: SUCCESS_STATUS.decideApproval, body: toApprovalResponse(result.value) } // 200, from http-result.ts
        : toErrorResult(result.error);                                                    // status from error-map.ts
    },
  };
}

// apps/api/src/services/approval-service.ts
export function createApprovalService(deps: { uow: UnitOfWork }): ApprovalService {
  return {
    decide: (cmd: DecideCommand, ctx: RequestContext) => deps.uow.transaction(async (repos) => {
      const runId = await repos.approvals.findRunId(cmd.approvalId);           // plain read, no lock
      if (runId === null) return fail('not_found');
      const job = await repos.jobs.lockForUpdate(runId);                        // lock order: jobs first
      if (job === null || job.state !== 'parked') return fail('approval_already_decided');
      const decided = await repos.approvals.decidePending(cmd.approvalId, cmd.decision, cmd.decidedBy);
      if (decided.kind === 'not_pending') return fail(decided.exists ? 'approval_already_decided' : 'not_found');
      await repos.jobs.markReady(decided.approval.runId);
      ctx.log.info({ approval_id: cmd.approvalId, run_id: decided.approval.runId }, 'approval decided');
      return ok(decided.approval);
    }),
  };
}

// packages/db/src/repositories/approval-repository.ts
export function createApprovalRepository(db: Executor): ApprovalRepository {
  return {
    async decidePending(id, decision, decidedBy) {
      const row = await db.updateTable('approvals')
        .set({ status: decision, decided_by: decidedBy, decided_at: sql`now()` })
        .where('id', '=', id).where('status', '=', 'pending')
        .returningAll().executeTakeFirst();
      if (row) return { kind: 'decided', approval: toApproval(row) };
      const found = await db.selectFrom('approvals').select('id').where('id', '=', id).executeTakeFirst();
      return { kind: 'not_pending', exists: found !== undefined };
    },
    // findRunId is a one-column SELECT; repos.jobs.lockForUpdate and markReady are in job-repository.ts, not shown
  };
}
```

Bad, all in the handler:

```ts
app.post('/approvals/:id/approve', async (req, reply) => {
  const { rows } = await pool.query(`SELECT * FROM approvals WHERE id = '${req.params.id}'`); // injection, SQL in a route
  if (rows[0].status !== 'pending') return reply.code(409).send('already decided');         // race, not the contract shape
  await pool.query(`UPDATE approvals SET status = 'approved' WHERE id = $1`, [req.params.id]); // no status predicate
  return rows[0];                                                                               // leaks a row
});
```

### 15.2 Errors

```ts
// Good: typed, coded, cause kept
export type UpstreamErrorCode = 'upstream_timeout' | 'upstream_network' | 'upstream_http' | 'response_too_large';
export type ErrorClass = 'transient' | 'permanent';                 // the engine's type, same values everywhere

export class UpstreamError extends Error {
  override readonly name = 'UpstreamError';
  readonly class: ErrorClass;                     // a property may be named class; a parameter may not
  constructor(readonly code: UpstreamErrorCode, errorClass: ErrorClass,
              message: string, readonly status?: number, options?: ErrorOptions) {
    super(message, options);
    this.class = errorClass;
  }
}
try {
  return await request(url, { signal });
} catch (err) {
  if (isAbortTimeout(err)) {
    throw new UpstreamError('upstream_timeout', 'transient', `POST ${path} timed out`, undefined, { cause: err });
  }
  throw err;
}

// Bad
try { await send(); } catch (e) { console.log(e); }   // swallowed, logged in the wrong place
throw 'refund failed';                                // a string has no code, no stack, no cause
```

### 15.3 A side-effect step: plan, persist, dispatch, checkpoint

```ts
// packages/db/src/repositories/lease-guard.ts
export const leaseHeld = (lease: Lease) =>
  sql<boolean>`exists (select 1 from jobs where run_id = ${lease.runId} and lease_version = ${lease.version})`;

export function requireRow(updated: bigint, lease: Lease, what: string): void {
  if (updated === 0n) throw new LeaseLostError(lease, `${what}: lease_version ${lease.version} no longer held`);
}

// packages/db/src/repositories/job-repository.ts
async fence(lease: Lease): Promise<void> {
  const res = await db.updateTable('jobs')
    .set({ lease_expires_at: sql`now() + ${lease.durationMs} * interval '1 millisecond'`, updated_at: sql`now()` })
    .where('run_id', '=', lease.runId)
    .where('state', '=', 'leased')                 // a released job can't be fenced or heartbeated
    .where('lease_version', '=', lease.version)
    .executeTakeFirst();
  requireRow(res.numUpdatedRows, lease, 'jobs.fence');
}
// heartbeat(lease) runs the same UPDATE with the same WHERE.

// packages/db/src/repositories/step-repository.ts
// Upsert: side effects already have a 'dispatching' row; pure steps are written here for the first time.
async complete(lease: Lease, planned: PlannedStep, result: StepResult): Promise<void> {
  const r = toStepRow(lease.runId, planned, result);
  const res = await sql`
    insert into steps (run_id, step_seq, node_id, node_type, status, resolved_input, output, error, attempts, finished_at)
    select ${r.runId}, ${r.stepSeq}, ${r.nodeId}, ${r.nodeType}, ${r.status},
           ${r.resolvedInput}, ${r.output}, ${r.error}, ${r.attempts}, now()
    where ${leaseHeld(lease)}                   -- the fence travels with every leased write
    on conflict (run_id, step_seq) do update
      set status = excluded.status, output = excluded.output, error = excluded.error,
          attempts = excluded.attempts, finished_at = excluded.finished_at
  `.execute(db);
  requireRow(res.numAffectedRows ?? 0n, lease, 'steps.complete'); // fence false: no insert, no conflict, 0 rows
}

// apps/worker/src/services/step-service.ts
type StepOutcome = Result<RunProgress, StepFailure>;   // StepFailure: 'lease_lost' | 'cancel_requested' | ...

async function runOneStep(lease: Lease, state: RunState, ctx: RunContext): Promise<StepOutcome> {
  try {
    const outcome = planNextStep(toPlanInput(state, await gateReads(lease.runId, state.nextSeq)));   // latestGateBefore + latestSensitiveStepBefore (D-081)
    if (outcome.kind === 'finished') return await succeedRun(lease);
    if (outcome.kind === 'cap_exceeded') return await failRun(lease, outcome.error);    // cap refusal: no step row, no bump (SAD 9g)
    if (outcome.kind === 'snapshot_mismatch') return await failRun(lease, outcome.error);
    const planned = outcome.planned;
    if (planned.result) return await commit(lease, planned, planned.result);   // template failure or gate refusal (one failed row, no key)

    // A reclaimed 'dispatching' row skips this: it's re-sent first, and the result checkpoint honours a cancel.
    if (planned.isSideEffect && !(outcome.kind === 'resume' && outcome.open.status === 'dispatching')) {
      const persisted: Result<void, StepFailure> = await deps.uow.transaction(async (repos) => {
        await repos.jobs.fence(lease);                                         // 1. persist the key first
        if (await repos.runs.cancelRequested(lease)) {                         // flag read right after every fence
          await repos.runs.endCancelled(lease);                                // closes any open row; nothing is sent
          return fail('cancel_requested');
        }
        await repos.steps.beginSideEffect(lease, planned);                     // 'dispatching', key run_x:3; new row also bumps steps_executed
        return ok(undefined);
      });
      if (!persisted.ok) return persisted;                                     // never dispatch without the row
    }
    const result = await runAttempt(() => executors.execute(planned, ctx), ctx); // 2. one attempt, no transaction open
    const afterDispatch = planned.isSideEffect ? { ...planned, rowExists: true } : planned; // the 'dispatching' checkpoint already inserted and counted the row
    const committed = await commit(lease, afterDispatch, result);                // 3. result checkpoint: done, or retry_wait
    if (!committed.ok) return committed;
    ctx.log.info({ status: result.kind }, 'step committed');
    return committed;
  } catch (err) {
    if (err instanceof LeaseLostError) return stopRun(lease, err);             // rolled back; abort ctx.signal, returns fail('lease_lost')
    throw err;
  }
}

function commit(lease: Lease, planned: PlannedStep, result: StepResult): Promise<StepOutcome> {
  return deps.uow.transaction(async (repos): Promise<StepOutcome> => {
    await repos.jobs.fence(lease);                       // first: checks state, lease_version and locks the job row
    const cancel = await repos.runs.cancelRequested(lease);              // read right after the fence, every time
    const retryAt = cancel ? null : nextAttemptAt(result, planned.attempt, deps.config.maxAttempts); // null unless transient with attempts left
    if (!planned.rowExists) await repos.runs.countStep(lease);           // steps_executed + 1, only where the row is first inserted
    if (retryAt) {
      await repos.steps.scheduleRetry(lease, planned, result, retryAt);  // status 'retry_wait', same step_seq and key
      await repos.jobs.release(lease, retryAt);                          // state 'ready', run_at = retryAt, lease cleared
      return ok({ kind: 'released' });                                   // caller stops the heartbeat
    }
    await repos.steps.complete(lease, planned, result);  // records the attempt; upsert, EXISTS check again, sound under that lock
    if (cancel) { await repos.runs.endCancelled(lease); return fail('cancel_requested'); }
    await repos.runs.advance(lease, planned, result);    // on 'failed' also closes the open row
    return ok(toRunProgress(result));
  });
}
```

Bad: the planner or an executor called inside `uow.transaction`; a mock world call before the `dispatching` row commits; a `sleep` between attempts while the lease is held; a resume that allocates a new `step_seq` while a row is open; bumping `steps_executed` in a second checkpoint of the same `step_seq`; `UPDATE runs SET current_node_id = $2 WHERE id = $1` with no fence; a leased write that ignores a zero-row result; relying on the jobs fence alone.
