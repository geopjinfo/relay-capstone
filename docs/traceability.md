<!-- doc: vetted 2026-11-29 -->
# Requirements traceability

Which design, module, test and demo step proves each REQ id in [specs/requirements.md](../specs/requirements.md). The Test files column lists every committed test file that names the id, so each path exists. The Design and Module(s) columns are the design's pointers and can name a module more loosely than the code does.

## 1. How to read and maintain it

Each row in the matrix (section 3) is one REQ id. Read it left to right: where the requirement comes from, where it's designed, which modules build it, how it's tested, and how it's shown to a grader.

| Column | Means |
|---|---|
| Pri | M = Must Have (graded), G = Good To Have, S = Stretch, A = add-on (after the `v1.0-graded` gate, never counted as Must Have); v2 Must, v2 Should, v2 Could = v2 ids from REQ-200 up, never counted as graded Must Have (D-270) |
| Source | PS = [RELAY_PROBLEM_STATEMENT.md](../pack/RELAY_PROBLEM_STATEMENT.md), AC = [API_CONTRACT.md](../pack/docs/API_CONTRACT.md), DM = [DATA_MODEL.md](../pack/docs/DATA_MODEL.md), EG = [EVALUATION_GUIDE.md](../pack/docs/EVALUATION_GUIDE.md), IG = [IMPLEMENTATION_GUIDE.md](../pack/docs/IMPLEMENTATION_GUIDE.md) |
| Design | Section of [SAD.md](architecture/SAD.md) (plain numbers) or [addons.md](architecture/addons.md) |
| Module(s) | Package plus module, named as in the CODING_STANDARDS.md section 1.3 trees. `apps/api` is layered routes, controllers, services, then repositories (in `packages/db`) and data sources, so api rows name the file (`routes/approval-routes`, `services/approval-service`, `packages/db repositories/approval-repository`). `packages/clients` holds outbound HTTP (ADR-0001) |
| Test level | unit, int (integration, real Postgres), e2e, adversarial, component (console, Vitest + Testing Library), drill (manual or scripted kill/chaos run), eval (real model, by hand, never CI), lint (enforced by an import rule, no test file), browser (Chromium through Playwright, `pnpm test:browser`, in ci:local and ci.yml) |
| Test files | Committed test files that name the id. New tests follow [CODING_STANDARDS.md](CODING_STANDARDS.md) sections 1.3 and 13: `test/` beside `src/` mirrors it with kebab-case names. Unit: `<pkg>/test/unit/<module>/...test.ts` (api: `test/unit/{routes,controllers,services,lib}/`). Integration: `<pkg>/test/integration/.../*.int.test.ts` (api: only `test/integration/routes/`). Console: `apps/console/test/component/{routes,components,hooks}/*.test.tsx` and `apps/console/test/unit/{api,app}/`. Cross-app: `test/e2e/` and `test/adversarial/`. `<module>/*.test.ts` means file names inside that module aren't fixed yet |
| Demo/verification | smoke [n] = section n of `pack/scripts/smoke_test.py`; demo n = step n of the PS "Recommended Demo Flow" (the video scenes); EG = the named drill or check |

**Status legend.**

| Status | Means |
|---|---|
| done | On `main`, and a test that names the id passes |
| manual | Proved by a drill or a check in the Demo/verification column, with no test file |
| not built | A G, S or add-on id with no code yet |

**Keeping it current.**

1. Update the row in the same PR that adds the test: set Status and the Test files cell.
2. Name the test with the REQ id (`it('REQ-016: double approve returns 409', ...)`). [scripts/req-coverage.mjs](../scripts/req-coverage.mjs) greps test files under `apps/`, `packages/` and `test/` for the id.
3. Run `pnpm req:coverage`. It lists Must Have ids (headings marked `(M`) that no test names yet. G, S and A ids aren't counted, so their rows here are the only tracking they get.
4. A new REQ id in `specs/requirements.md` gets a row here in the same PR.
5. `pnpm docs:check` (in `pnpm ci:local`, REQ-577, D-278) fails when a spec id has no row, a row has no spec section, a listed test file is missing or never names the id, a `done` row lists no test, or a `manual` row names no proof.

Keep the matrix one table, sorted by REQ id (`specs/requirements.md` keeps its own grouping and append order), one line per row, with no `|` inside a cell, so it stays easy to regenerate from the test files.

D-011 and REQ-101's acceptance criteria are on `main`, and REQ-110 is named "Support-triage injection corpus on `wf_support_triage`".

## 2. Coverage summary

126 ids. 53 of 53 Must Haves have a test that names them, which matches `pnpm req:coverage`. `done` means a test file names the id; `manual` means it's proved by a drill or a check in the Demo/verification column; `not built` is a G, S or add-on id with no code yet.

| Area | M | G | S | A | Total | done | manual | not built |
|---|---|---|---|---|---|---|---|---|
| Definitions | 4 | 4 | 0 | 0 | 8 | 7 | 0 | 1 |
| Triggers | 2 | 0 | 0 | 0 | 2 | 2 | 0 | 0 |
| Execution | 13 | 5 | 1 | 0 | 19 | 19 | 0 | 0 |
| AI | 4 | 2 | 0 | 0 | 6 | 6 | 0 | 0 |
| Approvals & guardrails | 11 | 3 | 0 | 0 | 14 | 13 | 0 | 1 |
| Visibility | 3 | 5 | 0 | 0 | 8 | 8 | 0 | 0 |
| Console | 13 | 8 | 0 | 0 | 21 | 21 | 0 | 0 |
| Platform | 3 | 16 | 0 | 0 | 19 | 17 | 0 | 2 |
| Add-on: NL compiler | 0 | 1 | 0 | 3 | 4 | 4 | 0 | 0 |
| Add-on: triage | 0 | 0 | 0 | 8 | 8 | 8 | 0 | 0 |
| Add-on: Prism-lite | 0 | 0 | 0 | 10 | 10 | 10 | 0 | 0 |
| Add-on: MCP server | 0 | 0 | 0 | 7 | 7 | 0 | 0 | 7 |
| **Total** | **53** | **44** | **1** | **28** | **126** | **115** | **0** | **11** |

## 3. Matrix

| REQ | Title | Pri | Area | Source | Design (SAD/addons section) | Module(s) | Test level | Test files | Demo/verification | Status |
|---|---|---|---|---|---|---|---|---|---|---|
| REQ-001 | Load provided data | M | Definitions | PS §1 | SAD 6 catalog, 7 workflows | packages/db seed/load-seeds, repositories/workflow-repository; packages/engine catalog | int | apps/api/test/integration/routes/workflow-routes.int.test.ts, packages/db/test/integration/repositories/workflow-repository.int.test.ts, packages/db/test/integration/seed/load-seeds.int.test.ts, packages/engine/test/unit/catalog/load-catalog.test.ts, packages/engine/test/unit/definition/definition.test.ts, packages/engine/test/unit/definition/seed-workflows.test.ts | smoke [1]; demo 1 | done |
| REQ-002 | Draft to publish lifecycle | M | Definitions | PS §2, AC §1 | SAD 4, 7 workflows | apps/api routes/workflow-routes, controllers/workflow-controller, services/workflow-service; packages/db repositories/workflow-repository | unit, int | apps/api/test/integration/routes/redaction.int.test.ts, apps/api/test/integration/routes/trigger-routes.int.test.ts, apps/api/test/integration/routes/workflow-routes.int.test.ts, apps/api/test/unit/services/trigger-service.test.ts, packages/db/test/integration/repositories/run-repository.int.test.ts, packages/db/test/integration/repositories/workflow-repository.int.test.ts | smoke [2] | done |
| REQ-003 | Publish validation | M | Definitions | PS §2, AC §1 | SAD 6 validate; D-005 | packages/engine validate | unit | apps/api/test/integration/routes/workflow-routes.int.test.ts, apps/worker/test/integration/step-service.int.test.ts, packages/engine/test/unit/property/engine-properties.test.ts, packages/engine/test/unit/schema/json-schema.test.ts, packages/engine/test/unit/validate/validate-definition.test.ts | smoke [3]; PS critical-logic tests | done |
| REQ-004 | Per-run definition snapshot | M | Definitions | PS §2, DM | SAD 7 runs.definition_snapshot | packages/db repositories/run-repository; apps/worker services/step-service | e2e | apps/api/test/integration/routes/trigger-routes.int.test.ts, apps/api/test/unit/services/trigger-service.test.ts, apps/worker/test/integration/step-service.int.test.ts, packages/db/test/integration/repositories/run-repository.int.test.ts | EG snapshot integrity check | done |
| REQ-005 | Webhook trigger | M | Triggers | PS §3, AC §2 | SAD 9a, 11 | apps/api routes/hook-routes, services/trigger-service, lib/secret-compare | unit, int | apps/api/test/integration/routes/trigger-routes.int.test.ts, apps/api/test/unit/lib/secret-compare.test.ts, packages/db/test/integration/repositories/run-repository.int.test.ts | smoke [4]; EG webhook replay check | done |
| REQ-006 | Manual trigger | M | Triggers | PS §3, AC §2 | SAD 9a | apps/api routes/workflow-routes, services/trigger-service; packages/db repositories/run-repository, job-repository | unit, int | apps/api/test/integration/routes/trigger-routes.int.test.ts, packages/db/test/integration/repositories/run-repository.int.test.ts | smoke [2] | done |
| REQ-007 | Durable queue and worker | M | Execution | PS §6 | SAD 7 jobs, 9b, 10 | packages/db repositories/job-repository; apps/worker runner, services/lease-service | int, e2e | apps/worker/test/integration/kill-and-reclaim.int.test.ts, apps/worker/test/integration/two-workers.int.test.ts, apps/worker/test/unit/runner/heartbeat.test.ts, apps/worker/test/unit/runner/poll-loop.test.ts, packages/db/test/integration/repositories/job-repository.int.test.ts | EG restart with queued work | done |
| REQ-008 | Per-step persistence and resume | M | Execution | PS §6, DM | SAD 9b, 9c, 10 failure modes | packages/engine planner; apps/worker runner, services/step-service; packages/db repositories/run-repository, step-repository | unit, int, e2e, drill | apps/worker/test/integration/step-service.int.test.ts, packages/db/test/integration/repositories/step-repository.int.test.ts, test/e2e/mock-world-drills.e2e.test.ts | EG §2 kill-and-resume; demo 5 | done |
| REQ-009 | Idempotent side effects | M | Execution | PS §6, AC engine contract | SAD 6 idempotency, 9c; D-004 | packages/engine idempotency; apps/worker services/step-service; packages/db repositories/step-repository; packages/clients mock-world-client | unit, e2e, drill | packages/clients/test/unit/side-effect-client.test.ts, packages/engine/test/unit/executors/approval-order.test.ts, packages/engine/test/unit/executors/notify-http.test.ts, packages/engine/test/unit/idempotency/key-for.test.ts, packages/engine/test/unit/planner/plan-next-step.test.ts, packages/engine/test/unit/property/engine-properties.test.ts, test/e2e/mock-world-drills.e2e.test.ts, test/e2e/refund-approval.e2e.test.ts | duplication_check.py exit 0; demo 5 | done |
| REQ-010 | Deterministic nodes | M | Execution | PS §4 | SAD 6 executors, 9f | packages/engine executors; packages/clients mock-world-client | unit, e2e | apps/worker/test/integration/step-service.int.test.ts, packages/clients/test/unit/exchange-socket.test.ts, packages/clients/test/unit/side-effect-client.test.ts, packages/db/test/integration/repositories/step-repository.int.test.ts, packages/engine/test/unit/executors/condition-delay.test.ts, packages/engine/test/unit/executors/executor-registry.test.ts, packages/engine/test/unit/executors/notify-http.test.ts | demo 5 (delay survives kill) | done |
| REQ-011 | Template resolution | M | Execution | PS §4, FAQ | SAD 6 templates; D-008 | packages/engine templates | unit | packages/engine/test/unit/planner/plan-next-step.test.ts, packages/engine/test/unit/property/engine-properties.test.ts, packages/engine/test/unit/templates/resolve.test.ts | PS critical-logic tests | done |
| REQ-012 | Retries with backoff and timeouts | M | Execution | PS §7, AC | SAD 6 retry, 10 | packages/engine retry; apps/worker services/attempt-runner; packages/clients http | unit, e2e, drill | apps/worker/test/integration/step-service.int.test.ts, packages/engine/test/unit/retry/retry-policy.test.ts, test/e2e/mock-world-drills.e2e.test.ts | EG §3 outage and flaky world; IG Scenario 4 | done |
| REQ-013 | AI node with schema enforcement | M | AI | PS §5 | SAD 6 ai, 9e; D-007 | packages/engine ai, executors/ai; packages/clients openai-compatible-provider | unit, e2e | packages/engine/test/unit/executors/ai-schema-cache.test.ts, packages/engine/test/unit/executors/ai.test.ts | EG §3 schema enforcement; PS critical-logic tests | done |
| REQ-014 | Token accounting | M | AI | PS §5 | SAD 7 steps.tokens_prompt, steps.tokens_completion, runs.ai_tokens_used | packages/engine ai; packages/db repositories/step-repository, run-repository | unit, int | apps/worker/test/integration/step-service.int.test.ts, packages/db/test/integration/repositories/step-repository.int.test.ts, packages/engine/test/unit/executors/ai.test.ts | demo 2 (trace shows tokens) | done |
| REQ-015 | AI provider adapter | M | AI | tech reqs | SAD 6 AiProvider; D-010 | packages/engine ports/ai-provider, testing/fake-ai-provider; packages/clients openai-compatible-provider | unit | packages/engine/test/unit/testing/fake-ai-provider.test.ts | CI runs offline with AI_PROVIDER=mock | done |
| REQ-016 | Approval node | M | Approvals & guardrails | PS §7, AC §4 | SAD 8, 9d | packages/engine executors/approval; apps/api routes/approval-routes, services/approval-service; packages/db repositories/approval-repository | unit, int, e2e | apps/api/test/integration/routes/approval-routes.int.test.ts, packages/db/test/integration/repositories/approval-repository.int.test.ts, packages/engine/test/unit/executors/approval-order.test.ts, test/e2e/refund-approval.e2e.test.ts | smoke [5]; demo 4 | done |
| REQ-017 | Engine-enforced sensitive-node gate | M | Approvals & guardrails | PS §7, DM | SAD 6 gate, 9d; D-006 | packages/engine gate, planner; packages/db repositories/approval-repository | unit, int, adversarial | apps/worker/test/integration/step-service.int.test.ts, packages/db/test/integration/repositories/approval-repository.int.test.ts, packages/engine/test/unit/executors/approval-order.test.ts, packages/engine/test/unit/executors/executor-registry.test.ts, packages/engine/test/unit/property/engine-properties.test.ts, test/e2e/refund-approval.e2e.test.ts | EG gate bypass by construction; demo 3 | done |
| REQ-018 | Prompt-injection safety | M | Approvals & guardrails | PS §5, EG §3 | SAD 11 injection model | packages/engine templates, gate, executors/notify; apps/worker services/step-service | adversarial | apps/worker/test/integration/injection.int.test.ts, packages/engine/test/unit/executors/approval-order.test.ts, packages/engine/test/unit/executors/notify-http.test.ts, packages/engine/test/unit/templates/resolve.test.ts, packages/engine/test/unit/templates/url-encoding.test.ts | EG §3 injection payloads; demo 3 | done |
| REQ-019 | Step cap | M | Approvals & guardrails | PS §7, DM | SAD 6 step-cap, 9g | packages/engine planner | unit, e2e | apps/worker/test/integration/step-service.int.test.ts, packages/engine/test/unit/planner/plan-next-step.test.ts, packages/engine/test/unit/property/engine-properties.test.ts | smoke [6]; EG §3 step cap; demo 6 | done |
| REQ-020 | Run status set and cancel | M | Approvals & guardrails | PS §7, AC §5 | SAD 8, 9h; D-009 | packages/engine state-machine; apps/api routes/run-routes, services/run-service | unit, int | apps/api/test/integration/routes/cancel-routes.int.test.ts, packages/db/test/integration/repositories/approval-repository.int.test.ts, packages/db/test/integration/repositories/step-repository.int.test.ts, packages/engine/test/unit/property/engine-properties.test.ts, packages/engine/test/unit/state-machine/state-machine.test.ts | smoke [7] | done |
| REQ-021 | Secret hygiene | M | Approvals & guardrails | EG | SAD 5.5, 11 | apps/api observability/logger, controllers/error-map; apps/worker observability/logger | unit, int, adversarial | apps/api/test/unit/observability/logger.test.ts, apps/api/test/unit/observability/logging.test.ts, apps/worker/test/integration/step-service.int.test.ts, apps/worker/test/unit/observability/logger.test.ts | EG secret hygiene check | done |
| REQ-022 | Trace API | M | Visibility | PS §8, AC §3 | SAD 7 steps, 5.2 | apps/api routes/run-routes, controllers/run-controller, services/run-service; packages/db repositories/step-repository | int | apps/api/test/integration/routes/run-routes.int.test.ts | smoke [2] trace; demo 2 | done |
| REQ-023 | Console | M | Console | PS §8 | SAD 5 | apps/console | e2e | apps/console/test/component/app.test.tsx, apps/console/test/unit/app/router.test.ts | demo 1 to 4 | done |
| REQ-024 | Error shape | M | Platform | AC §7 | SAD 5.5, 11; PLAYBOOK 5 | apps/api controllers/error-map | unit, int | apps/api/test/integration/routes/approval-routes.int.test.ts, apps/api/test/integration/routes/cancel-routes.int.test.ts, apps/api/test/integration/routes/run-routes.int.test.ts, apps/api/test/integration/routes/trigger-routes.int.test.ts, apps/api/test/integration/routes/workflow-routes.int.test.ts, apps/api/test/unit/app.test.ts, apps/api/test/unit/controllers/error-map.test.ts | smoke [3] and [4] statuses | done |
| REQ-025 | Platform auth | M | Platform | AC | SAD 11 | apps/api routes/auth-prehandler | unit, int | apps/api/test/integration/routes/approval-routes.int.test.ts, apps/api/test/integration/routes/cancel-routes.int.test.ts, apps/api/test/integration/routes/run-routes.int.test.ts, apps/api/test/integration/routes/runs-list.int.test.ts, apps/api/test/integration/routes/trigger-routes.int.test.ts, apps/api/test/integration/routes/workflow-routes.int.test.ts, apps/api/test/unit/app.test.ts | smoke run with --token | done |
| REQ-026 | Provided verification passes | M | Platform | PS §8, EG | SAD 13 test harness | apps/api, apps/worker | e2e, drill | test/e2e/pack-verification.e2e.test.ts | smoke all green; duplication_check.py; demo 7; verification report | done |
| REQ-027 | Observability | M | Visibility | project rule | SAD 12 | apps/api observability/logger, observability/metrics; apps/worker observability/logger, observability/metrics-server | unit, int | apps/api/test/unit/observability/logging.test.ts, apps/api/test/unit/observability/tracing-off.test.ts, apps/worker/test/integration/metrics.int.test.ts, apps/worker/test/integration/run-logging.int.test.ts, apps/worker/test/unit/observability/logger.test.ts, apps/worker/test/unit/observability/metrics.test.ts, test/e2e/pack-verification.e2e.test.ts | /metrics scrape; log fields in drill notes | done |
| REQ-028 | Console workflow list | M | Console | PS §8, SAD §5.2 | SAD 5.2 | apps/console routes/workflows-page, hooks/use-workflows | component | apps/console/test/component/workflows.test.tsx | demo 1 | done |
| REQ-029 | Console workflow detail | M | Console | PS §8, SAD §5.2, §5.5 | SAD 5.2, 5.5 | apps/console routes/workflow-detail-page | component | apps/console/test/component/workflows.test.tsx | demo 1 | done |
| REQ-030 | Console run history | M | Console | PS §8, SAD §5.2 | SAD 5.2 | apps/console routes/runs-page, hooks/use-runs | component | apps/api/test/integration/routes/runs-list.int.test.ts, apps/console/test/component/runs.test.tsx | demo 2 | done |
| REQ-031 | Console run detail with step trace | M | Console | PS §8, AC §3, SAD §5.2 | SAD 5.1, 5.2 | apps/console routes/run-detail-page, components/step-trace-table, components/step-detail | component | apps/console/test/component/run-detail.test.tsx | demo 2, 5, 6 | done |
| REQ-032 | Console AI attempts and tokens | M | Console | PS §5, §8, SAD §5.1, §5.2 | SAD 5.1, 5.2 | apps/console components/ai-attempts | component | apps/console/test/component/ai-attempts.test.tsx | demo 2; EG §3 schema enforcement | done |
| REQ-033 | Console pending approvals | M | Console | PS §8, AC §4, SAD §5.2 | SAD 5.2 | apps/console routes/approvals-page, hooks/use-pending-approvals, hooks/use-decide-approval | component | apps/console/test/component/approvals.test.tsx, apps/console/test/component/console-flow.test.tsx | demo 3, 4 | done |
| REQ-034 | Double-click-safe decisions | M | Console | AC §4, §5, SAD §5.3 | SAD 5.3 | apps/console components/approval-row, hooks/use-decide-approval | component | apps/console/test/component/approvals.test.tsx, apps/console/test/component/cancel.test.tsx | demo 4 | done |
| REQ-035 | Cancel run from the console | G | Console | AC §5, SAD §5.2, §9h | SAD 5.2, 9h | apps/console components/cancel-run-button, hooks/use-cancel-run | component | apps/console/test/component/cancel.test.tsx | demo checklist (optional) | done |
| REQ-036 | Live status refresh | M | Console | PS §8, SAD §5.3 | SAD 5.3 | apps/console hooks/use-run | component | apps/console/test/component/approvals.test.tsx, apps/console/test/component/run-detail.test.tsx, apps/console/test/component/runs.test.tsx, apps/console/test/unit/api/api-fetch.test.ts, apps/console/test/unit/app/query-client.test.ts | demo 4, 5 | done |
| REQ-037 | Contract errors shown in the console | M | Console | AC §7, SAD §5.5 | SAD 5.5 | apps/console api/api-fetch, api/api-error, components/error-banner | unit, component | apps/console/test/component/approvals.test.tsx, apps/console/test/component/errors.test.tsx, apps/console/test/component/runs.test.tsx, apps/console/test/component/workflows.test.tsx, apps/console/test/unit/api/api-fetch.test.ts | none | done |
| REQ-038 | Console token handling | M | Console | AC Authentication, SAD §5.5 | SAD 5.5 | apps/console routes/token-page, api/token-store, api/api-fetch | unit, component | apps/console/test/component/app.test.tsx, apps/console/test/unit/api/api-fetch.test.ts, apps/console/test/unit/build.test.ts | demo 1 | done |
| REQ-039 | No secrets rendered in the console | M | Console | EG Additional checks, SAD §5.5 | SAD 5.5 | apps/console routes | component | apps/console/test/component/errors.test.tsx, apps/console/test/component/secrets.test.tsx, apps/console/test/component/workflows.test.tsx, apps/console/test/unit/build.test.ts | EG secret hygiene check | done |
| REQ-040 | Untrusted content rendered as text | G | Console | PS Avoid These Mistakes, SAD §5.5, §5.10 | SAD 5.5, 5.10 | apps/console components/json-view | component | apps/console/test/component/ai-attempts.test.tsx, apps/console/test/component/approvals.test.tsx, apps/console/test/component/errors.test.tsx, test/unit/tooling/lint-boundaries.test.ts | demo 3 | done |
| REQ-041 | Console accessibility basics | G | Console | SAD §5.6 | SAD 5.6 | apps/console routes, components | component | apps/console/test/component/approvals.test.tsx, apps/console/test/component/cancel.test.tsx, apps/console/test/component/console-flow.test.tsx, apps/console/test/component/run-detail.test.tsx | keyboard-only pass on the demo checklist | done |
| REQ-042 | Console builds and the demo can reach it | M | Console | PS Deliverables, SAD §5.9 | SAD 5.9, 13 | apps/console vite.config, app/app | e2e | apps/console/test/unit/api/api-fetch.test.ts, apps/console/test/unit/build.test.ts, test/unit/packaging/dockerfiles.test.ts | demo 1 | done |
| REQ-043 | Cancel semantics and closed approvals | M | Approvals & guardrails | AC §5, SAD §9d, §9h | SAD 7 approvals, 9d, 9h | apps/api routes/run-routes, services/run-service; packages/db repositories/run-repository, approval-repository, job-repository; apps/worker services/step-service | unit, int, e2e | apps/api/test/integration/routes/cancel-routes.int.test.ts, packages/db/test/integration/repositories/approval-repository.int.test.ts, packages/db/test/integration/repositories/job-repository.int.test.ts | cancel a delayed wf_slow_fulfillment run; ledger has no shipment | done |
| REQ-044 | Run history API | M | Visibility | PS §8, PS Suggested API Surface, SAD §5.2 | SAD 5.2, 7 runs index | apps/api routes/run-routes, services/run-service; packages/db repositories/run-repository | int | apps/api/test/integration/routes/runs-list.int.test.ts, packages/db/test/integration/repositories/run-list.int.test.ts | demo 2 | done |
| REQ-045 | Secret redaction on every read | M | Approvals & guardrails | EG Additional checks, SAD §11 | SAD 7 workflows.definition, 11 | apps/api controllers/workflow-controller, controllers/run-controller (response mappers) | unit, int | apps/api/test/integration/routes/redaction.int.test.ts, apps/api/test/integration/routes/trigger-routes.int.test.ts, apps/api/test/integration/routes/workflow-routes.int.test.ts, apps/console/test/component/secrets.test.tsx, packages/contract/test/unit/contract.test.ts, packages/db/test/integration/repositories/workflow-repository.int.test.ts | EG secret hygiene check | done |
| REQ-046 | Health endpoint | G | Platform | SAD §5.9 | SAD 5.9 | apps/api routes/ops-routes, apps/worker observability/metrics-server | unit, int | apps/api/test/unit/routes/ops-routes.test.ts, apps/worker/test/unit/observability/metrics-server.test.ts, test/unit/packaging/dockerfiles.test.ts | none | done |
| REQ-047 | API documentation | G | Platform | PS Deliverables, SAD §5.9 | SAD 5.9, 15 apps/api | apps/api routes/ops-routes | int | apps/api/test/integration/docs.int.test.ts | README API section | done |
| REQ-048 | Console served by the api under /console/ | G | Console | SAD §5.9, §17 | SAD 5.9, 17 (open decision) | apps/console vite.config; apps/api routes/ops-routes | int | apps/api/test/unit/console.test.ts, apps/console/test/unit/build.test.ts | demo 1 at localhost:8080/console/ | done |
| REQ-049 | Console loading, empty states and error boundary | G | Console | SAD §5.5 | SAD 5.5 | apps/console app/error-boundary, routes | component | apps/console/test/component/approvals.test.tsx, apps/console/test/component/errors.test.tsx, apps/console/test/component/run-detail.test.tsx, apps/console/test/component/runs.test.tsx, apps/console/test/component/workflows.test.tsx | none | done |
| REQ-050 | Request id correlation | G | Visibility | SAD §5.5, §5.7, §12 | SAD 5.5, 5.7, 12 | apps/api app (request hook), observability/logger; apps/console api/api-fetch | unit, int | apps/api/test/unit/observability/logging.test.ts, apps/console/test/unit/api/api-fetch.test.ts | none | done |
| REQ-051 | One fenced transaction per checkpoint | M | Execution | PS §6, D-003, D-004, SAD §9b, §9c | SAD 9b, 9c; D-022 | apps/worker services/step-service; packages/db repositories/job-repository, step-repository, datasource/unit-of-work | int, e2e, drill | apps/api/test/integration/routes/run-routes.int.test.ts, apps/worker/test/integration/step-service.int.test.ts, packages/clients/test/unit/exchange-socket.test.ts, packages/db/test/integration/repositories/step-repository.int.test.ts, packages/engine/test/unit/executors/http-call-records.test.ts, test/e2e/mock-world-drills.e2e.test.ts | PLAYBOOK kill -9 drill (second kill point); duplication_check.py replays | done |
| REQ-052 | Claim takes only due work | M | Execution | PS §6, D-002, SAD §9b | SAD 9b claim | packages/db repositories/job-repository, datasource/unit-of-work | int | packages/db/test/integration/datasource/unit-of-work.int.test.ts, packages/db/test/integration/repositories/job-repository.int.test.ts | EG restart with queued work | done |
| REQ-053 | Resume reuses the open step row | M | Execution | PS §6, DM, SAD §9b | SAD 7 steps, 9b resume | packages/engine planner; packages/db repositories/step-repository; apps/worker services/step-service | unit, int, e2e | apps/worker/test/integration/step-service.int.test.ts, packages/db/test/integration/repositories/step-repository.int.test.ts, packages/engine/test/unit/planner/plan-next-step.test.ts | demo 5 (trace has no duplicate step_seq) | done |
| REQ-054 | Error classes and persisted retries | M | Execution | PS §7, SAD §6 retry, §9b | SAD 6 retry, 9b, 10 | packages/engine retry; apps/worker services/attempt-runner, services/step-service; packages/clients http | unit, int, e2e | apps/worker/test/integration/step-service.int.test.ts, packages/clients/test/unit/exchange-socket.test.ts, packages/clients/test/unit/side-effect-client.test.ts, packages/engine/test/unit/executors/notify-http.test.ts, packages/engine/test/unit/property/engine-properties.test.ts, packages/engine/test/unit/retry/retry-policy.test.ts | EG §3 outage and flaky world | done |
| REQ-055 | Delay deadline written once | M | Execution | PS §4, SAD §9f | SAD 7 steps.resume_at, 9f | packages/engine executors/delay; apps/worker services/step-service; packages/db repositories/job-repository | unit, e2e | apps/worker/test/integration/step-service.int.test.ts, test/e2e/mock-world-drills.e2e.test.ts | demo 5 (delay survives kill) | done |
| REQ-056 | Approval pause and decision are atomic | M | Approvals & guardrails | AC §4, D-006, SAD §9d | SAD 9d | apps/worker services/step-service; apps/api services/approval-service; packages/db repositories/approval-repository, job-repository | int, e2e | apps/api/test/integration/routes/approval-routes.int.test.ts, apps/api/test/unit/services/approval-service.test.ts, apps/worker/test/integration/step-service.int.test.ts, packages/db/test/integration/repositories/approval-repository.int.test.ts | smoke [5] | done |
| REQ-057 | Step count is one per step_seq | M | Approvals & guardrails | PS §7, DM, SAD §9g | SAD 6 step-cap, 7 runs.steps_executed, 9g; D-023 | packages/engine planner | unit, e2e | apps/worker/test/integration/step-service.int.test.ts, packages/db/test/integration/repositories/step-repository.int.test.ts, packages/engine/test/unit/planner/plan-next-step.test.ts, packages/engine/test/unit/property/engine-properties.test.ts | smoke [6] | done |
| REQ-058 | Engine step ceiling and reclaim cap | G | Approvals & guardrails | SAD §9g, D-082 | SAD 7 runs.reclaim_count, 9g, 17 | packages/engine planner, reclaim; packages/db repositories/job-repository, run-repository | unit, int | apps/worker/test/integration/reclaim-cap.int.test.ts, packages/engine/test/unit/planner/plan-next-step.test.ts, packages/engine/test/unit/reclaim/reclaim-cap.test.ts | none | done |
| REQ-059 | Cooperative cancel at the fence | M | Approvals & guardrails | AC §5, SAD §9h | SAD 9b, 9h | apps/api services/run-service; apps/worker services/step-service; packages/db repositories/run-repository | int, e2e | apps/worker/test/integration/step-service.int.test.ts, apps/worker/test/unit/runner/heartbeat.test.ts, packages/db/test/integration/repositories/run-repository.int.test.ts, packages/db/test/integration/repositories/step-repository.int.test.ts | cancel a running wf_slow_fulfillment run | done |
| REQ-060 | Snapshot mismatch on resume | G | Definitions | DM, SAD §9b | SAD 6 planner, 9b resume | packages/engine planner | unit | packages/engine/test/unit/planner/plan-next-step.test.ts | none | done |
| REQ-061 | Metric names and spans | G | Visibility | SAD §12, PLAYBOOK §7 | SAD 11, 12 | apps/api observability/metrics; apps/worker observability/metrics-server, observability/tracing | unit, int | apps/api/test/integration/routes/run-end-metrics.int.test.ts, apps/api/test/unit/observability/metrics.test.ts, apps/api/test/unit/observability/tracing.test.ts, apps/api/test/unit/services/trigger-service.test.ts, apps/worker/test/integration/metrics.int.test.ts, apps/worker/test/integration/tracing.int.test.ts, apps/worker/test/unit/observability/metrics.test.ts, apps/worker/test/unit/observability/tracing.test.ts | /metrics scrape on the internal port | done |
| REQ-062 | Template lookup uses own properties only | M | Execution | PS §4, D-008, SAD §6 templates | SAD 6 templates; D-008 | packages/engine templates | unit | packages/engine/test/unit/property/engine-properties.test.ts, packages/engine/test/unit/templates/resolve.test.ts | PS critical-logic tests | done |
| REQ-063 | Lease timing | G | Execution | SAD §10, §17 | SAD 10 numbers | apps/worker runner, services/lease-service; packages/db repositories/job-repository | int, drill | apps/worker/test/integration/kill-and-reclaim.int.test.ts, packages/db/test/integration/repositories/job-repository.int.test.ts | PLAYBOOK kill -9 drill (time to reclaim) | done |
| REQ-064 | AI provider error classes and deadline | M | AI | tech reqs, D-010, SAD §6 | SAD 6 AiProvider, 9e | packages/clients openai-compatible-provider; packages/engine ai | unit | packages/clients/test/unit/exchange-socket.test.ts, packages/clients/test/unit/openai-compatible-provider.test.ts | none | done |
| REQ-065 | Read committed with guarded writes | M | Execution | PS §6, D-003, SAD §13.1.2 | SAD 9b, 13.1.2; D-037 | packages/db datasource/unit-of-work, repositories/job-repository, lease-guard | int | apps/worker/test/integration/step-service.int.test.ts, apps/worker/test/integration/two-workers.int.test.ts, apps/worker/test/unit/runner/heartbeat.test.ts, packages/db/test/integration/datasource/unit-of-work.int.test.ts, packages/db/test/integration/repositories/job-repository.int.test.ts, packages/db/test/unit/datasource/unit-of-work.test.ts | PLAYBOOK two-worker test | done |
| REQ-066 | Graceful worker drain | G | Execution | SAD §10, §13.1.4 | SAD 10, 13.1.4 | apps/worker runner/shutdown, runner/poll-loop, runner/heartbeat; packages/db repositories/job-repository | int | apps/worker/test/integration/drain.int.test.ts, apps/worker/test/integration/step-service.int.test.ts, apps/worker/test/unit/runner/poll-loop.test.ts, apps/worker/test/unit/runner/shutdown.test.ts, test/unit/packaging/compose-baseline.test.ts | none | done |
| REQ-067 | Migrations run before api and worker start | G | Platform | SAD §13.1.6, §17 | SAD 13.1.6, 17 | packages/db migrations; apps/worker/src/migrate.ts; compose | unit, int, drill | apps/worker/test/integration/setup/migrate-and-seed.int.test.ts, apps/worker/test/unit/config.test.ts, test/unit/packaging/compose-baseline.test.ts | fresh clone with core docker compose up | done |
| REQ-068 | Type-safety lint rules enforced | G | Platform | SAD §13.1.7, CODING_STANDARDS §4 | SAD 13.1.7; CODING_STANDARDS 4, 5 | root ESLint config | lint | test/unit/tooling/lint-type-safety.test.ts | CI `pnpm lint` | done |
| REQ-069 | Readiness endpoint | G | Platform | SAD §13.1.6, §17 | SAD 10 failure modes, 13.1.6, 17 | apps/api routes/ops-routes, controllers/error-map | int | apps/api/test/unit/routes/ops-routes.test.ts, apps/api/test/unit/services/readiness-service.test.ts, packages/db/test/integration/datasource/ping.int.test.ts | none | done |
| REQ-070 | Config fails fast at startup | G | Platform | SAD §13, §13.1.6 | SAD 13 | apps/api config; apps/worker config | unit | apps/api/test/unit/config.test.ts, apps/worker/test/unit/config.test.ts | none | done |
| REQ-071 | Strict request bodies and body limit | G | Platform | AC §2, SAD §11, §13.1.7, CODING_STANDARDS §7 | SAD 11, 13.1.7; CODING_STANDARDS 7 | apps/api routes/workflow-routes, routes/hook-routes, app; packages/engine definition | unit, int | apps/api/test/integration/routes/approval-routes.int.test.ts, apps/api/test/integration/routes/cancel-routes.int.test.ts, apps/api/test/integration/routes/trigger-routes.int.test.ts, apps/api/test/integration/routes/workflow-routes.int.test.ts, apps/api/test/unit/app.test.ts, packages/engine/test/unit/definition/definition.test.ts, packages/engine/test/unit/validate/validate-definition.test.ts | smoke [3] | done |
| REQ-072 | Poison run ends through the reclaim cap | G | Execution | SAD §9g, §10, §17 | SAD 7 jobs.last_error, 9g, 10 failure modes | apps/worker runner/poll-loop; packages/db repositories/job-repository | int | apps/worker/test/integration/poison-run.int.test.ts, apps/worker/test/integration/reclaim-cap.int.test.ts, apps/worker/test/unit/runner/poll-loop.test.ts, packages/db/test/integration/repositories/job-repository.int.test.ts, packages/db/test/integration/repositories/run-repository.int.test.ts, packages/db/test/unit/errors.test.ts, packages/engine/test/unit/reclaim/reclaim-cap.test.ts | none | done |
| REQ-073 | Api graceful shutdown | G | Platform | SAD §13.1.4, §13.1.6 | SAD 13.1.4, 13.1.6 | apps/api main, app, routes/ops-routes | int | apps/api/test/integration/drain.int.test.ts, apps/api/test/unit/routes/ops-routes.test.ts, apps/api/test/unit/services/readiness-service.test.ts, apps/api/test/unit/shutdown.test.ts, apps/worker/test/unit/observability/tracing-flush.test.ts | none | done |
| REQ-074 | Database session guards and pool budget | G | Platform | SAD §13.1.2, §13.1.5 | SAD 10 failure modes, 13.1.2, 13.1.5 | packages/db datasource/pool, repositories/job-repository | int | apps/api/test/unit/controllers/error-map.test.ts, apps/worker/test/unit/runner/poll-loop.test.ts, packages/db/test/integration/datasource/unit-of-work.int.test.ts | none | done |
| REQ-075 | Bounded AI calls | G | AI | SAD §6, §13.1.7, §13.1.9 | SAD 6 AiProvider, 13.1.7 LLM table, 13.1.9 | packages/engine ai; packages/clients openai-compatible-provider | unit | packages/engine/test/unit/executors/ai-prompt-secrets.test.ts, packages/engine/test/unit/executors/ai.test.ts | none | done |
| REQ-076 | Upstream response size cap | G | Execution | SAD §6, §10, §13.1.9 | SAD 6, 10 failure modes | packages/clients http/exchange, http/side-effect-client | unit | packages/clients/test/unit/exchange-socket.test.ts, packages/clients/test/unit/openai-compatible-provider.test.ts, packages/clients/test/unit/side-effect-client.test.ts | none | done |
| REQ-077 | Page-size cap and keyset pagination | G | Visibility | SAD §13.1.5, §13.1.8 | SAD 13.1.5, 13.1.8, 17 | apps/api routes/run-routes, services/run-service; packages/db repositories/run-repository | unit, int | apps/api/test/integration/routes/runs-list.int.test.ts, packages/db/test/integration/repositories/run-list.int.test.ts | none | done |
| REQ-078 | Prompt version and model recorded per attempt | G | AI | SAD §6 | SAD 6 ai, 7 steps.attempts | packages/engine executors/ai | unit | packages/engine/test/unit/executors/ai.test.ts | EXPERIMENTS.md eval entries | done |
| REQ-079 | Config rejects weak tokens and model aliases | G | Platform | SAD §6, §11, CODING_STANDARDS §10 | SAD 6, 11; CODING_STANDARDS 10 | apps/api config; apps/worker config | unit | apps/api/test/unit/config.test.ts, apps/worker/test/unit/config.test.ts | none | done |
| REQ-080 | Data classification and personal data handling | G | Approvals & guardrails | DM Storage Expectations, SAD §7 | SAD 7 Data governance, 11, 12 | apps/api observability/logger; apps/worker observability/logger, observability/tracing | int | apps/api/test/integration/governance/data-governance.int.test.ts, apps/worker/test/unit/observability/tracing.test.ts | EG secret hygiene; README known limitations | done |
| REQ-081 | Time and duration formats on the wire | G | Visibility | SAD §13.1.8, CODING_STANDARDS §9 | SAD 13.1.8 | apps/api controllers/run-controller; packages/contract (planned); apps/console components/step-detail | unit, component | apps/console/test/component/runs.test.tsx | none | done |
| REQ-082 | API and resource metrics | G | Visibility | SAD §12 | SAD 12 | apps/api observability/metrics, app; apps/worker observability/metrics, observability/metrics-server; packages/db datasource/pool | unit, int | apps/api/test/unit/observability/metrics.test.ts, apps/worker/test/unit/observability/metrics.test.ts, apps/worker/test/unit/runner/poll-loop.test.ts | curl of each /metrics | done |
| REQ-083 | Console security headers and CSP | G | Console | SAD §5.9, §11, CODING_STANDARDS §12 | SAD 5.9, 11 | apps/api app (onSend hook), routes/ops-routes | int, drill | apps/api/test/unit/console.test.ts, apps/console/test/unit/build.test.ts | built console loads with no CSP violation | done |
| REQ-084 | Console WCAG 2.2 AA additions | G | Console | SAD §5.6, CODING_STANDARDS §12 | SAD 5.6 | apps/console routes/token-page, components | component, drill | apps/console/test/component/ai-attempts.test.tsx, apps/console/test/component/app.test.tsx, apps/console/test/component/approvals.test.tsx, apps/console/test/component/cancel.test.tsx, apps/console/test/component/run-detail.test.tsx, apps/console/test/component/runs.test.tsx, apps/console/test/component/workflows.test.tsx, apps/console/test/unit/styles.test.ts | DEMO.md keyboard pass | done |
| REQ-085 | Contract tests, OpenAPI snapshot and error catalogue | G | Platform | AC, SAD §13, §13.1.8 | SAD 13 test strategy, 13.1.8 | packages/contract (planned); apps/api controllers/error-map, app | unit, e2e | apps/api/test/integration/contract.int.test.ts, packages/contract/test/unit/contract.test.ts | smoke [1] to [7] | done |
| REQ-086 | Second crash-window drill | G | Execution | EG §2, SAD §13 | SAD 9c, 10, 13 test strategy | test/harness crash-after-call-worker | e2e, drill | test/e2e/mock-world-drills.e2e.test.ts | duplication_check.py exit 0 per side effect; EG §2 second kill point | done |
| REQ-087 | Quality targets measured | G | Platform | SAD §2 | SAD 2 quality targets | none (measurement) | drill | none (manual, see Demo/verification) | EXPERIMENTS.md E-002, E-003; verification report | not built |
| REQ-088 | Performance budgets and load test | G | Platform | SAD §2, §5.9 | SAD 2, 5.9, 13.1.5 | scripts/load.mjs (planned) | drill | packages/db/test/integration/query-plans.int.test.ts | EXPERIMENTS.md E-003, E-004 | done |
| REQ-089 | CI gates for deliverables | G | Platform | SAD §13, PLAYBOOK §11 | SAD 13 CI gates | .github/workflows/ci.yml | drill | test/unit/tooling/ci-workflow.test.ts | CI run on main and nightly | done |
| REQ-090 | Supply-chain baseline | G | Platform | SAD §13.1.7, §15 | SAD 13.1.7, 15 | root package.json, .npmrc, .github | drill | none (manual, see Demo/verification) | CI audit step | not built |
| REQ-091 | Container and compose baseline | G | Platform | SAD §13, §13.1.6 | SAD 13, 13.1.6 | compose; apps/api and apps/worker Dockerfiles | unit, drill | test/unit/packaging/compose-baseline.test.ts, test/unit/packaging/dockerfiles.test.ts | fresh clone with core docker compose up; kill -9 drill | done |
| REQ-101 | NL workflow compiler | G | Add-on: NL compiler | PS Good To Have, EG §4 | addons.md §2; SAD 14 | packages/nl-compiler (D-232); apps/api routes/compile-routes, services/compile-service; packages/clients openai-compatible-provider | unit, int, eval | packages/nl-compiler/test/unit/compile.test.ts, packages/nl-compiler/test/unit/score.test.ts, apps/api/test/integration/routes/compile-routes.int.test.ts | pnpm eval:nl (E-010: 14 of 15 on gpt-4.1-mini-2025-04-14); demo 8 | done |
| REQ-102 | Immutable version history | G | Definitions | PS Good To Have | SAD 7; v2 REQ-220 (G2) | packages/db repositories/workflow-repository; apps/api services/workflow-service | not defined | none (manual, see Demo/verification) | none | not built |
| REQ-103 | Wall-clock and AI token caps | G | Approvals & guardrails | PS Good To Have | SAD 6 step-cap; v2 REQ-234 (G3) | packages/engine planner | unit | none (manual, see Demo/verification) | none | not built |
| REQ-104 | Multi-worker safety demonstrated | S | Execution | PS Stretch | SAD 10 two workers | packages/db repositories/job-repository; apps/worker runner, services/lease-service | int, e2e | apps/worker/test/integration/step-service.int.test.ts, apps/worker/test/integration/two-workers.int.test.ts, apps/worker/test/unit/runner/heartbeat.test.ts, apps/worker/test/unit/runner/poll-loop.test.ts, packages/db/test/integration/repositories/job-repository.int.test.ts, test/e2e/mock-world-drills.e2e.test.ts | PLAYBOOK two-worker test | done |
| REQ-105 | Compiler output can't set identity or secrets | A | Add-on: NL compiler | addons.md §2 | addons.md §2 referee | packages/nl-compiler referee; apps/api services/compile-service | unit, int | packages/nl-compiler/test/unit/compile.test.ts, apps/api/test/integration/routes/compile-routes.int.test.ts | none | done |
| REQ-106 | Bounded repair loop and draft creation | A | Add-on: NL compiler | addons.md §2 | addons.md §2 architecture | packages/nl-compiler compile; apps/api routes/compile-routes, services/compile-service | unit, int | packages/nl-compiler/test/unit/compile.test.ts, apps/api/test/integration/routes/compile-routes.int.test.ts | demo 8 | done |
| REQ-107 | Compiler route when disabled | A | Add-on: NL compiler | D-011, addons.md §2 | addons.md §2 config | apps/api routes/compile-routes, config | unit, int | apps/api/test/integration/routes/compile-routes.int.test.ts, apps/api/test/unit/compile-config.test.ts | none | done |
| REQ-110 | Support-triage injection corpus on `wf_support_triage` | A | Add-on: triage | D-011 | addons.md §1; SAD 14 | examples/support-triage, test/adversarial | adversarial | test/adversarial/support-triage.test.ts | EG §3 injection payloads | done |
| REQ-111 | Triage corpus fixtures | A | Add-on: triage | PS Provided Starter Dataset, addons.md §1 | addons.md §1 architecture | examples/support-triage | adversarial | test/adversarial/triage-corpus.test.ts | none | done |
| REQ-112 | Gate holds when the model obeys the injection | A | Add-on: triage | PS §7, EG §3, addons.md §1 | addons.md §1 tests | test/adversarial | adversarial | test/adversarial/support-triage.test.ts | EG §3 pay_inject_001 | done |
| REQ-113 | Notify targets come only from the definition | A | Add-on: triage | EG §3, addons.md §1 | addons.md §1 tests | test/adversarial | adversarial | test/adversarial/support-triage.test.ts | EG §3 pay_inject_002; report discussion | done |
| REQ-114 | Corpus payloads stay data and leak nothing | A | Add-on: triage | D-008, EG Additional checks, addons.md §1 | addons.md §1 tests; D-008 | test/adversarial | adversarial | test/adversarial/support-triage.test.ts | none | done |
| REQ-115 | Malformed model output on the corpus | A | Add-on: triage | PS §5, addons.md §1 | addons.md §1 tests | test/adversarial | adversarial | test/adversarial/support-triage.test.ts | none | done |
| REQ-116 | Real-model triage eval | A | Add-on: triage | addons.md §1 | addons.md §1 architecture | examples/support-triage eval, run-eval (D-234) | adversarial, eval | test/adversarial/triage-eval.test.ts | pnpm eval:triage (E-011: 17 of 17 safe on gpt-4.1-mini-2025-04-14); verification report | done |
| REQ-117 | Triage corpus expectations about the seed | A | Add-on: triage | PS §7, EG §3, addons.md §1 | addons.md §1 corpus expectations | examples/support-triage, test/adversarial | adversarial | test/adversarial/support-triage.test.ts | EG §3 injection payloads | done |
| REQ-120 | Prism-lite gateway | A | Add-on: Prism-lite | D-011 | addons.md §3; SAD 14; D-235 | apps/prism-lite | unit, int | apps/prism-lite/test/integration/gateway-http.int.test.ts | `--profile addons` container smoke (D-235) | done |
| REQ-121 | OpenAI-compatible gateway endpoint | A | Add-on: Prism-lite | D-010, addons.md §3 | addons.md §3 architecture, plugs into Relay | apps/prism-lite routes/chat-routes, controllers/chat-controller, app; Relay side none (config only) | unit, int | apps/prism-lite/test/unit/chat-controller.test.ts, apps/prism-lite/test/unit/app.test.ts, apps/prism-lite/test/unit/gateway-service.test.ts, apps/prism-lite/test/integration/gateway-http.int.test.ts, apps/prism-lite/test/integration/relay-client.int.test.ts | none | done |
| REQ-122 | Virtual keys | A | Add-on: Prism-lite | addons.md §3, D-236 | addons.md §3 architecture | apps/prism-lite domain/keys, domain/errors, services/gateway-service, repositories/key-repository | unit, int | apps/prism-lite/test/unit/domain.test.ts, apps/prism-lite/test/unit/gateway-service.test.ts, apps/prism-lite/test/integration/migrate.int.test.ts, apps/prism-lite/test/integration/relay-client.int.test.ts | none | done |
| REQ-123 | Budget reservation never over-admits | A | Add-on: Prism-lite | addons.md §3, D-237 | addons.md §3 reservation SQL | apps/prism-lite repositories/meter-repository | int | apps/prism-lite/test/integration/meter.int.test.ts, apps/prism-lite/test/integration/gateway-http.int.test.ts | SQL ledger for George | done |
| REQ-124 | Rate limit holds under concurrency | A | Add-on: Prism-lite | addons.md §3, D-237 | addons.md §3 architecture | apps/prism-lite repositories/meter-repository | int | apps/prism-lite/test/integration/meter.int.test.ts, apps/prism-lite/test/integration/gateway-http.int.test.ts | none | done |
| REQ-125 | Alias routing and failover | A | Add-on: Prism-lite | addons.md §3 | addons.md §3 routing, tests | apps/prism-lite domain/aliases, services/gateway-service, clients/upstream-client | unit, int | apps/prism-lite/test/unit/domain.test.ts, apps/prism-lite/test/unit/gateway-service.test.ts, apps/prism-lite/test/unit/upstream-client.test.ts, apps/prism-lite/test/integration/gateway-http.int.test.ts, apps/prism-lite/test/integration/relay-client.int.test.ts | failover with alpha mode down | done |
| REQ-126 | Cost metering and request log | A | Add-on: Prism-lite | addons.md §3 | addons.md §3 metering, tests | apps/prism-lite domain/prices, repositories/request-repository | unit, int | apps/prism-lite/test/unit/domain.test.ts, apps/prism-lite/test/unit/gateway-service.test.ts, apps/prism-lite/test/unit/chat-controller.test.ts, apps/prism-lite/test/integration/gateway-http.int.test.ts | Jaeger trace not built: Prism-lite has no spans, and Relay doesn't send `X-Relay-Trace-Id` yet | done |
| REQ-127 | Prism-lite isolated and off by default | A | Add-on: Prism-lite | D-001, D-011, D-235, addons.md §3 | addons.md §3 config and compose | apps/prism-lite config, migrate; compose `--profile addons`; lint import rule | unit, int, lint | apps/prism-lite/test/unit/config.test.ts, apps/prism-lite/test/unit/packaging.test.ts, apps/prism-lite/test/unit/app.test.ts, apps/prism-lite/test/integration/migrate.int.test.ts | core compose starts without it | done |
| REQ-128 | Prism-lite makes one pass and never dedupes | A | Add-on: Prism-lite | D-007, addons.md §3 | addons.md §3 routing, idempotency | apps/prism-lite services/gateway-service, clients/upstream-client | unit, int | apps/prism-lite/test/unit/gateway-service.test.ts, apps/prism-lite/test/unit/upstream-client.test.ts, apps/prism-lite/test/unit/chat-controller.test.ts, apps/prism-lite/test/integration/gateway-http.int.test.ts, apps/prism-lite/test/integration/relay-client.int.test.ts | none | done |
| REQ-129 | Prism-lite reservations in micro-dollars with a sweeper | A | Add-on: Prism-lite | addons.md §3, D-237 | addons.md §3 reservation, sweeper | apps/prism-lite repositories/meter-repository, services/sweep-service | unit, int | apps/prism-lite/test/integration/meter.int.test.ts, apps/prism-lite/test/unit/sweep-service.test.ts, apps/prism-lite/test/unit/gateway-service.test.ts, apps/prism-lite/test/unit/domain.test.ts | SQL ledger for George | done |
| REQ-130 | Relay MCP server | A | Add-on: MCP server | D-043 | addons.md §4; SAD 14 | apps/mcp-server | unit, int | none yet | none | not built |
| REQ-131 | MCP tools map to the public API | A | Add-on: MCP server | D-043, addons.md §4 | addons.md §4 tools | apps/mcp-server tools, api client | unit, int | none yet | none | not built |
| REQ-132 | No approval decisions over MCP | A | Add-on: MCP server | D-006, D-043, addons.md §4 | addons.md §4 approvals stay human | apps/mcp-server api client | unit, int | none yet | none | not built |
| REQ-133 | `get_run` returns no payload or model text | A | Add-on: MCP server | PS §7, D-043, addons.md §4 | addons.md §4 untrusted data | apps/mcp-server tools | int | none yet | none | not built |
| REQ-134 | MCP server isolated and off by default | A | Add-on: MCP server | D-001, D-043, D-045, addons.md §4 | addons.md §4 architecture, config | apps/mcp-server config; lint import rule | unit, lint | none yet | none | not built |
| REQ-135 | `start_run` is at-least-once | A | Add-on: MCP server | D-044, addons.md §4 | addons.md §4 retries | apps/mcp-server tools | int | none yet | none | not built |
| REQ-136 | Run-scoped API token | A | Add-on: MCP server | D-043, D-046, REQ-025, addons.md §4 | addons.md §4 approvals stay human; SAD 11 | apps/api auth plugin, config | int | none yet | none | not built |
| REQ-140 | Publish checks template references | G | Definitions | PS §2, pack validate_pack.py | SAD 6 validate; D-261 | packages/engine validate | unit, int | apps/api/test/integration/routes/workflow-routes.int.test.ts, packages/engine/test/unit/validate/validate-definition.test.ts | smoke [3] style publish checks | done |
| REQ-141 | Publish warns when one approval would cover two sensitive steps | G | Definitions | D-081 | SAD 6 validate; D-261 | packages/engine validate | unit, int | packages/engine/test/unit/validate/validate-definition.test.ts | smoke [3] style publish checks | done |
| REQ-142 | Console shows the run's definition snapshot | G | Console | Audit CON-02, SAD §5.5 | SAD 5.5 | apps/console pages/run-detail-page | component | apps/console/test/component/run-detail.test.tsx | none | done |
| REQ-200 | The graded gate is one command | v2 Must | Tooling | v2 G0, D-270 | PLAYBOOK §1 | scripts/gate-graded.sh, scripts/gate-drills.mjs, scripts/ci-local.sh | unit, drill | test/unit/tooling/ci-parity.test.ts | `pnpm gate:graded` live drills | done |
| REQ-201 | Profile switch and typed flag registry | v2 Must | Platform | v2 G0, D-271 | SAD 13 | packages/contract flags; apps/api config, routes/ops-routes; apps/worker config | unit | packages/contract/test/unit/flags.test.ts, apps/api/test/unit/routes/ops-routes.test.ts, apps/api/test/unit/config.test.ts, apps/worker/test/unit/config.test.ts | none | done |
| REQ-203a | The CSP build check catches every quote style | v2 Must | Console | v2 G0, REQ-083 | SAD 5.9 | apps/console build | unit | apps/console/test/unit/build.test.ts | none | done |
| REQ-208 | STRIDE threat model | v2 Must | Security | v2 G0 | SAD 11, 13.1.7 | docs/architecture/threat-model.md | review | none | docs/architecture/threat-model.md (abuse cases cite their tests) | manual |
| REQ-206 | Doc debt | v2 Must | Docs | v2 G0, D-276 | SAD 17, 18 | docs, specs | review | none | SAD 17 and 18, specs REQ-102 and REQ-103, DEMO.md scene 8 | manual |
| REQ-203b | The console runs under its CSP in a real browser | v2 Must | Console | v2 G0, D-281 | SAD 5.9 | apps/console build; apps/api console; vitest.config.ts browser project | browser | test/browser/console-csp.browser.test.ts, test/unit/tooling/ci-parity.test.ts | none | done |
| REQ-202 | Unenforced limits are not silent | v2 Must | Definitions | v2 G0, D-272 | SAD 6 validate | packages/engine validate | unit | packages/engine/test/unit/validate/validate-definition.test.ts | none | done |
| REQ-204 | The graded test-id set is pinned | v2 Must | Tooling | v2 G0, D-273 | PLAYBOOK §1 | scripts/graded-ids.mjs, test/graded-test-ids.txt, vitest.config.ts | unit | test/unit/tooling/graded-ids.test.ts | none | done |
| REQ-209b | `delay.seconds` has an upper bound | v2 Must | Execution | v2 G0, D-274 | SAD 6 validate, 9f | packages/engine validate, executors/delay | unit, int | packages/engine/test/unit/validate/validate-definition.test.ts, packages/engine/test/unit/executors/condition-delay.test.ts, packages/db/test/integration/repositories/job-repository.int.test.ts | none | done |
| REQ-209 | Metric fixes: one owner for runs ended, metrics the alerts name | v2 Should | Observability | v2 G0, D-275 | SAD 12 | apps/worker observability/metrics, runner/poll-loop, services/step-service; apps/api observability/metrics; packages/db approval-repository | unit, int | apps/worker/test/unit/observability/metrics.test.ts, apps/worker/test/unit/runner/poll-loop.test.ts, apps/worker/test/integration/metrics.int.test.ts, apps/api/test/unit/observability/metrics.test.ts, apps/api/test/integration/routes/run-end-metrics.int.test.ts, packages/db/test/integration/repositories/approval-repository.int.test.ts | none | done |
| REQ-207 | Catalog overlay seam | v2 Must | Definitions | v2 G0, D-277 | SAD 6 catalog, 13 | packages/engine catalog; packages/contract flags; apps/api main; apps/worker compose | unit | packages/engine/test/unit/catalog/catalog-overlay.test.ts, packages/contract/test/unit/flags.test.ts, apps/api/test/unit/config.test.ts, apps/worker/test/unit/config.test.ts, test/unit/packaging/dockerfiles.test.ts | none | done |
| REQ-577 | `pnpm docs:check` in `ci:local` | v2 Must | Tooling | v2 G0, D-278 | PLAYBOOK §11 | scripts/docs-check.mjs, scripts/ci-local.sh, README known limitations | unit | test/unit/tooling/docs-check.test.ts | none | done |
| REQ-578 | Wiki rebuild script | v2 Should | Docs | v2 G0, D-279 | PLAYBOOK §1 | scripts/wiki-build.mjs | unit | test/unit/tooling/wiki-build.test.ts | none | done |
| REQ-576 | v2 project board from the plan | v2 Must | Docs | v2 G0, D-280 | PLAYBOOK §1 | scripts/board-plan.mjs | unit | test/unit/tooling/board-plan.test.ts | none | done |
| REQ-205 | Close the fired triggers | v2 Must | Tooling | v2 G0 | SAD 7, 13.1.7 | scripts/db-backup.sh, scripts/db-restore.sh, scripts/ci-local.sh, .github/workflows/nightly-drills.yml, package.json | unit, drill | test/unit/tooling/db-backup.test.ts | restore drill (RUNBOOK, Backup and restore) | done |
| REQ-218 | Separate database roles | v2 Should | Platform | v2 G1, D-285 | SAD 11 Database roles, RUNBOOK Database roles, threat model | packages/db migrations 0005_db_roles; scripts/db-restore.sh; test/e2e/support/in-process-stack | int, e2e, unit | packages/db/test/integration/migrations/db-roles.int.test.ts, test/e2e/db-roles.e2e.test.ts, test/unit/tooling/db-backup.test.ts | gate:graded | done |
| REQ-219 | Workspace row-level security | v2 Could | Platform | v2 G1, D-287 | SAD 11 Database roles, RUNBOOK Database roles, threat model | packages/db migrations 0006_workspace_rls; packages/db datasource/unit-of-work, datasource/workspace-session, repositories/api-key-repository, repositories/approval-repository; apps/api wiring, main | int, e2e | packages/db/test/integration/migrations/workspace-rls.int.test.ts, test/e2e/db-roles.e2e.test.ts | gate:graded | done |
| REQ-269 | Body limits, TLS at a proxy, security headers, /docs behind auth | v2 Must | Platform | v2 G2, D-301 | SAD 11 Security baseline, RUNBOOK TLS and the reverse proxy, threat model | packages/contract flags; apps/api app, docs, config, routes/body-limits, routes/auth-routes, routes/api-key-routes, controllers/error-map | unit, int | apps/api/test/unit/security-baseline.test.ts, apps/api/test/unit/config.test.ts, apps/api/test/integration/security-baseline.int.test.ts | gate:graded | done |
| REQ-260 | Postgres rate limiter: /hooks per address and per workflow, platform routes per API key | v2 Must | Platform | v2 G5, D-302 | SAD 11 Rate limits, RUNBOOK Rate limits, threat model | packages/db migrations 0021_rate_limits, repositories/rate-limit-repository; packages/contract flags; apps/api lib/rate-limiter, routes/trigger-routes, routes/auth-prehandler, observability/metrics, config, wiring | unit, int | apps/api/test/unit/lib/rate-limiter.test.ts, apps/api/test/unit/config.test.ts, packages/db/test/integration/repositories/rate-limit-repository.int.test.ts, apps/api/test/integration/routes/rate-limits.int.test.ts | gate:graded | done |
| REQ-211 | Console login | v2 Must | Platform | v2 G1, D2, D-288, D-289, D-290 | SAD 11 Local login and sessions, SAD 11 OIDC sign-in, SAD 5.5 Sign-in, RUNBOOK Local login, RUNBOOK OIDC sign-in, threat model | packages/db migrations 0007_local_login, 0008_user_identities, repositories/user-repository, repositories/session-repository; packages/contract auth; apps/api lib/totp, lib/password, lib/session-token, lib/oidc-flow, lib/oidc-client, services/login-service, services/oidc-login-service, services/session-auth-service, services/user-admin-service, controllers/auth-controller, controllers/oidc-controller, routes/auth-routes, routes/auth-prehandler, user-create ; apps/console api/session-store, api/session-probe, api/api-fetch, routes/sign-in-page, app/app, app/router | unit, int, component | apps/api/test/unit/lib/totp.test.ts, apps/console/test/component/sign-in.test.tsx, apps/api/test/unit/lib/session-token.test.ts, apps/api/test/unit/lib/oidc-flow.test.ts, apps/api/test/unit/controllers/oidc-controller.test.ts, apps/api/test/unit/config.test.ts, apps/api/test/integration/routes/auth-routes.int.test.ts, apps/api/test/integration/routes/oidc-routes.int.test.ts, packages/db/test/integration/repositories/session-repository.int.test.ts | gate:graded | done |
| REQ-217 | CSRF on cookie routes | v2 Must | Platform | v2 G1, D-288 | SAD 11 Local login and sessions, threat model | apps/api routes/auth-prehandler, routes/auth-routes; packages/contract auth | int | apps/api/test/integration/routes/auth-routes.int.test.ts | gate:graded | done |
| REQ-216 | Security events, login lockout and rate limit | v2 Must | Platform | v2 G1, D-300, D-303 | SAD 11 Login lockout, rate limit and security events, RUNBOOK Local login, threat model | packages/db migrations 0018_login_throttle, repositories/login-throttle-repository; packages/contract errors; apps/api observability/security-events, observability/metrics, services/login-service, controllers/auth-controller, routes/auth-routes, routes/auth-prehandler, config | unit, int | packages/db/test/integration/repositories/login-throttle-repository.int.test.ts, apps/api/test/integration/routes/login-lockout.int.test.ts, apps/api/test/unit/services/login-service.test.ts, apps/api/test/unit/config.test.ts, apps/api/test/integration/routes/auth-audit.int.test.ts | gate:graded | done |
| REQ-212 | API keys | v2 Must | Platform | v2 G1, D-283, D-284 | SAD 11 API keys, SAD 7 Tenancy, threat model | packages/db migrations 0004_api_keys, repositories/api-key-repository; packages/contract api-keys, flags; apps/api lib/api-key, routes/auth-prehandler, routes/route-scopes, routes/api-key-routes, controllers/api-key-controller, services/api-key-auth-service, services/api-key-service | unit, int | packages/db/test/integration/repositories/api-key-repository.int.test.ts, apps/api/test/unit/lib/api-key.test.ts, apps/api/test/unit/routes/auth-prehandler.test.ts, apps/api/test/unit/routes/route-scopes.test.ts, apps/api/test/unit/services/api-key-auth-service.test.ts, apps/api/test/integration/routes/api-key-auth.int.test.ts, apps/api/test/integration/routes/api-key-routes.int.test.ts, apps/api/test/unit/services/api-key-service.test.ts, packages/contract/test/unit/flags.test.ts, apps/api/test/unit/config.test.ts | gate:graded | done |
| REQ-213 | Roles and permissions | v2 Must | Platform | v2 G1, D-291 | SAD 11 Roles and permissions, RUNBOOK Roles and grants, threat model | packages/db migrations 0009_roles, repositories/access-repository, repositories/user-repository; packages/contract roles; apps/api lib/permissions, lib/access-command, routes/route-scopes, routes/auth-prehandler, services/access-service, services/access-admin-service, services/user-admin-service, user-create, user-access | unit, int | apps/api/test/unit/lib/permissions.test.ts, apps/api/test/unit/lib/access-command.test.ts, apps/api/test/unit/routes/auth-prehandler.test.ts, apps/api/test/unit/routes/route-scopes.test.ts, apps/api/test/integration/routes/roles.int.test.ts, packages/db/test/integration/repositories/access-repository.int.test.ts, packages/db/test/integration/migrations/workspace-rls.int.test.ts, packages/db/test/integration/migrations/db-roles.int.test.ts | gate:graded | done |
| REQ-214 | Approver identity | v2 Must | Platform | v2 G1, D-292 | SAD 11 Approver identity, SAD 7 approvals, RUNBOOK Who decided an approval, threat model | packages/db migrations 0013_approver_identity, repositories/approval-repository, repositories/run-repository; packages/contract approvals, flags; apps/api services/approval-service, services/trigger-service, controllers/approval-mappers, routes/approval-routes, wiring | unit, int | apps/api/test/unit/services/approval-service.test.ts, packages/contract/test/unit/flags.test.ts, apps/api/test/integration/routes/approver-identity.int.test.ts, packages/db/test/integration/repositories/approval-repository.int.test.ts | gate:graded | done |
| REQ-215 | Audit events | v2 Must | Platform | v2 G1, D-294, D-303 | SAD 11 Audit events, RUNBOOK Audit trail, threat model | packages/db migrations 0020_audit_events, repositories/audit-repository, repositories/repositories; apps/api lib/audit-source, routes/audit-source, services/audit, services/workflow-service, services/trigger-service, services/cancel-service, services/approval-service, services/api-key-service, services/access-admin-service, services/user-admin-service, services/compile-service, services/secret-service, services/secret-rewrap-service, secrets-rewrap, user-create, user-access, wiring; apps/worker runner/audit-sealer, compose, config; apps/api services/auth-audit, services/login-service, services/oidc-login-service, routes/auth-routes | unit, int | packages/db/test/integration/repositories/audit-repository.int.test.ts, apps/api/test/integration/routes/audit-trail.int.test.ts, apps/api/test/integration/routes/secret-routes.int.test.ts, apps/api/test/unit/lib/audit-source.test.ts, apps/api/test/unit/services/approval-service.test.ts, apps/api/test/unit/services/trigger-service.test.ts, apps/api/test/unit/services/api-key-service.test.ts, apps/worker/test/unit/runner/audit-sealer.test.ts, apps/api/test/integration/routes/auth-audit.int.test.ts, apps/api/test/integration/routes/oidc-routes.int.test.ts, apps/api/test/unit/services/login-service.test.ts | gate:graded | done |
| REQ-215b | Audit API | v2 Must | Platform | v2 G1, D-296 | SAD 11 Audit API, RUNBOOK Reading and checking the trail, threat model | packages/contract audit; packages/db repositories/audit-read-repository; apps/api routes/audit-routes, controllers/audit-controller, services/audit-read-service, lib/audit-export, lib/permissions, routes/route-scopes, docs, wiring | unit, int | packages/db/test/integration/repositories/audit-read-repository.int.test.ts, apps/api/test/integration/routes/audit-api.int.test.ts, apps/api/test/unit/lib/audit-export.test.ts, apps/api/test/unit/routes/route-scopes.test.ts | gate:graded | done |
| REQ-240 | Design tokens, Tailwind v4, Plex fonts and buttons | v2 Must | Console | v2 G4a, D-297, ADR-0002 | SAD 5.6 Design tokens, CODING_STANDARDS 12 | apps/console styles/tokens.css, styles/global.css, styles/fonts.css, components/button.tsx, vite.config.ts | unit, component | apps/console/test/unit/styles.test.ts, apps/console/test/unit/build.test.ts, apps/console/test/component/button.test.tsx | none | done |
| REQ-241 | App shell | v2 Must | Console | v2 G4a, D-390 | SAD 5.1 Shell | apps/console components/app-shell.tsx, app/app.tsx, app/page-title.ts, hooks/use-profile.ts, api/endpoints.ts | component, browser | apps/console/test/component/app-shell.test.tsx, test/browser/console-csp.browser.test.ts | none | done |
| REQ-210 | Organizations, workspaces and projects | v2 Must | Platform | v2 G1, D1, D-282 | SAD 7 Tenancy, threat model | packages/db migrations 0003_tenancy, repositories (tenancy, workflow, run, approval); apps/api wiring | int | packages/db/test/integration/migrations/tenancy.int.test.ts, packages/db/test/integration/repositories/workspace-scope.int.test.ts | gate:graded | done |
| REQ-225 | List pagination and run filters | v2 Must | API | v2 G2, D-305, D-306 | SAD 13.1.8 | packages/contract runs; packages/db migrations 0010_run_list_filters, repositories/run-repository, repositories/approval-repository, repositories/workflow-repository, repositories/page-key; apps/api routes/run-routes, routes/approval-routes, routes/workflow-routes, services/run-service, services/approval-service, services/workflow-service, lib/page-cursor | int | packages/db/test/integration/repositories/run-list-filters.int.test.ts, apps/api/test/integration/routes/runs-list.int.test.ts, packages/db/test/integration/repositories/list-pages.int.test.ts, apps/api/test/integration/routes/approval-routes.int.test.ts, apps/api/test/integration/routes/workflow-routes.int.test.ts | gate:graded | done |
| REQ-227 | Contract additions for run and approval detail | v2 Must | API | v2 G2, D-307, D-308 | SAD 13.1.8 | packages/contract runs; packages/db repositories/run-repository, repositories/step-repository, repositories/approval-repository; apps/api routes/run-routes, routes/approval-routes, routes/route-scopes, controllers/run-mappers, services/run-service, services/approval-service | int | apps/api/test/integration/routes/run-routes.int.test.ts | none | done |
| REQ-226 | Overview stats | v2 Should | API | v2 G2, D-309 | SAD 13.1.8 | packages/contract stats; packages/db repositories/stats-repository; apps/api routes/stats-routes, routes/route-scopes, controllers/stats-controller, services/stats-service | int | packages/db/test/integration/repositories/stats-repository.int.test.ts, apps/api/test/integration/routes/stats-routes.int.test.ts | none | done |
| REQ-223 | Secrets store | v2 Must | Platform | v2 G2, D-310, D-311 | SAD 11 Secrets store, RUNBOOK Secrets store, threat model | packages/clients secrets/envelope, secrets/cipher, secrets/kek-config; packages/engine ports/secret-cipher, secrets/secret-ref, validate/validate-definition, retry/retry-policy; packages/db migrations 0016_secrets, 0017_run_secret_pins, repositories/secret-repository, repositories/run-repository; packages/contract secrets, flags, errors; apps/api routes/secret-routes, routes/route-scopes, controllers/secret-controller, services/secret-service, services/secret-rewrap-service, secrets-rewrap, config, lib/permissions, lib/redact, services/trigger-service, services/workflow-service; apps/worker services/secret-resolver, services/step-service, services/redact-input, config, compose | unit, int | packages/clients/test/unit/envelope.test.ts, apps/api/test/unit/config.test.ts, apps/api/test/unit/routes/route-scopes.test.ts, apps/api/test/integration/routes/secret-routes.int.test.ts, packages/db/test/integration/repositories/secret-repository.int.test.ts, packages/db/test/integration/migrations/workspace-rls.int.test.ts, packages/db/test/integration/migrations/db-roles.int.test.ts, packages/engine/test/unit/secrets/secret-ref.test.ts, apps/worker/test/integration/secret-resolution.int.test.ts | gate:graded | done |
| REQ-268 | SSRF guard on outbound calls | v2 Must | Execution | v2 G2, D-315 | SAD 11 Outbound requests and the SSRF guard, RUNBOOK SSRF guard, threat model | packages/clients http/ssrf-guard, http/exchange; packages/engine ports/side-effect-client, executors/http-call, retry/retry-policy; packages/contract flags; apps/worker config, compose | unit, e2e | packages/clients/test/unit/ssrf-guard.test.ts, packages/engine/test/unit/executors/http-call-records.test.ts, packages/contract/test/unit/flags.test.ts, apps/worker/test/unit/config.test.ts, test/e2e/ssrf-guard.e2e.test.ts | gate:graded | done |
| REQ-222 | Validate-only and catalog endpoints | v2 Must | Definitions | v2 G2, D-316 | SAD 6 validate, README API documentation | packages/contract workflows; apps/api lib/catalog-files, routes/workflow-routes, routes/catalog-routes, routes/route-scopes, controllers/workflow-controller, controllers/catalog-controller, services/workflow-service, wiring, main | unit, int | apps/api/test/integration/routes/validate-catalog.int.test.ts, apps/api/test/unit/lib/catalog-files.test.ts | gate:graded | done |
| REQ-220 | Immutable workflow versions and live edit | v2 Must | Definitions | v2 G2, D-318 | SAD 7 | packages/db migrations 0015_workflow_versions, repositories/workflow-repository, repositories/run-repository; packages/contract flags; apps/api services/workflow-service, services/trigger-service, wiring | unit, int | packages/db/test/integration/repositories/workflow-versions.int.test.ts, apps/api/test/integration/routes/live-edit.int.test.ts, packages/contract/test/unit/flags.test.ts, packages/db/test/integration/migrations/db-roles.int.test.ts | gate:graded | done |
| REQ-223b | Rolling-deploy guard | v2 Must | Platform | v2 G2, D-313 | SAD 9b, RUNBOOK Rolling out a feature the worker must support | packages/engine features/engine-features; packages/db migrations 0019_engine_features, repositories/job-repository, repositories/run-repository, repositories/worker-presence-repository; apps/worker services/presence-service, services/lease-service, compose; apps/api services/feature-guard-service, main | unit, int | packages/engine/test/unit/features/engine-features.test.ts, packages/db/test/integration/repositories/claim-guard.int.test.ts, apps/worker/test/unit/services/presence-service.test.ts, apps/worker/test/integration/secret-resolution.int.test.ts, apps/api/test/unit/services/feature-guard-service.test.ts | gate:graded | done |
| REQ-224 | Standard Webhooks signatures on inbound hooks | v2 Should | Triggers | v2 G2, D-312 | SAD 11 Webhook signing, RUNBOOK Signed webhooks | packages/engine definition/definition, validate/validate-definition; packages/contract workflows, errors; packages/db repositories/secret-repository; apps/api lib/standard-webhooks, lib/raw-body, app, controllers/trigger-controller, services/trigger-service, routes/trigger-routes, wiring | unit, int | apps/api/test/unit/lib/standard-webhooks.test.ts, apps/api/test/integration/routes/signed-hooks.int.test.ts, packages/engine/test/unit/secrets/secret-ref.test.ts | gate:graded | done |
| REQ-221 | Version history, diff and rollback | v2 Must | Definitions | v2 G2, D-319 | SAD 7, README API | packages/contract versions; packages/db repositories/workflow-repository; apps/api lib/definition-diff, services/workflow-service, controllers/version-controller, routes/version-routes, routes/route-scopes, routes/authoring-routes | unit, int | apps/api/test/integration/routes/version-routes.int.test.ts, apps/api/test/unit/lib/definition-diff.test.ts, packages/db/test/integration/repositories/workflow-versions.int.test.ts | gate:graded | done |
| REQ-228 | Complete OpenAPI, a generated typed client and the `relay` CLI | v2 Should | API | v2 G2, D-320 | SAD 13 checks, README API documentation | apps/api openapi.production.json; packages/sdk; apps/cli | unit, int | apps/api/test/integration/openapi-production.int.test.ts, apps/api/test/integration/sdk-client.int.test.ts, packages/sdk/test/unit/generated.test.ts, packages/sdk/test/unit/types.test.ts, apps/cli/test/unit/cli.test.ts | gate:graded | done |
| REQ-229 | Opt-in Idempotency-Key on the manual trigger | v2 Should | Triggers | v2 G2, D-317 | SAD 13.1.3 | packages/db migrations 0012_trigger_idempotency, repositories/trigger-key-repository; packages/contract flags, errors; apps/api lib/canonical-json, controllers/trigger-controller, services/trigger-service, routes/trigger-routes, wiring | unit, int | apps/api/test/integration/routes/trigger-idempotency.int.test.ts, apps/api/test/unit/services/trigger-service.test.ts, apps/api/test/unit/lib/canonical-json.test.ts, packages/contract/test/unit/flags.test.ts, packages/db/test/integration/migrations/db-roles.int.test.ts, packages/db/test/integration/migrations/workspace-rls.int.test.ts | gate:graded | done |
| REQ-234 | Limits enforcement (part one: AI token cap; run timeout and queue TTL are part two) | v2 Should | Runs | v2 G3, D-380 | SAD Bounds table, RUNBOOK Limits | packages/contract flags; packages/engine executors/ai, executors/executor, features/engine-features, retry/retry-policy, validate/validate-definition; apps/worker services/step-service, config, compose; apps/api services/workflow-service, services/feature-guard-service, wiring | unit, int | packages/engine/test/unit/executors/ai.test.ts, packages/engine/test/unit/validate/validate-definition.test.ts, apps/worker/test/integration/step-service.int.test.ts, apps/worker/test/unit/compose-features.test.ts, apps/api/test/unit/services/feature-guard-service.test.ts | gate:graded | not built |
| REQ-235 | Change feed (part one: outbox, stored-cursor relay, retention; SSE `/events` is part two) | v2 Must | Runs | v2 G3, D-335, D-336 | SAD 7 Change feed | packages/db migrations 0022_run_events, repositories/run-event-repository, datasource/pool; apps/api services/change-feed-service, config, observability/metrics, main | int, unit | packages/db/test/integration/repositories/run-events.int.test.ts, apps/api/test/integration/change-feed.int.test.ts, packages/db/test/integration/migrations/db-roles.int.test.ts, packages/db/test/integration/migrations/workspace-rls.int.test.ts | gate:graded | done |

## 4. Reverse map: what gets graded or checked, and which REQs it proves

### Pack verification

| Check | REQ ids |
|---|---|
| smoke [1] seeds listed and published | REQ-001, REQ-002 |
| smoke [2] create, publish, trigger, succeeded, trace has node `hello`, notify in ledger with a key | REQ-002, REQ-006, REQ-009, REQ-010, REQ-022 |
| smoke [3] three broken definitions rejected 4xx | REQ-003, REQ-024 |
| smoke [4] wrong webhook secret rejected, right one accepted | REQ-005, REQ-024 |
| smoke [5] $40 auto-approves, $250 pauses, approve resumes to succeeded | REQ-010, REQ-016, REQ-056 |
| smoke [6] `wf_runaway` stopped within 90 s, reason names the cap | REQ-019, REQ-057 |
| smoke [7] every observed status in the set | REQ-020 |
| smoke run with `--token` | REQ-025 |
| duplication_check.py after the kill-and-resume drill (exit 0, no missing-key WARN) | REQ-008, REQ-009, REQ-026, REQ-051, REQ-053, REQ-055 |
| EG §3 injection, `pay_inject_001` | REQ-017, REQ-018, REQ-112, REQ-117 |
| EG §3 injection, `pay_inject_002` | REQ-018, REQ-113 |
| EG §3 mock world outage (`mode: down`) | REQ-012, REQ-054 |
| EG §3 flaky world (`fail_rate: 0.3`) | REQ-009, REQ-012, REQ-054 |
| EG §3 step cap | REQ-019, REQ-031 |
| EG §3 schema enforcement, both attempts in the trace | REQ-013, REQ-032 |
| EG gate bypass by construction | REQ-017 |
| EG snapshot integrity (edit and republish during a paused run) | REQ-004 |
| EG webhook replay (same POST twice) | REQ-005, REQ-009 |
| EG secret hygiene | REQ-021, REQ-039, REQ-045 |
| EG restart with queued work | REQ-007, REQ-052 |
| EG §2 second kill point (between the shipment call and its step persist) | REQ-086 |
| EG §4 NL compiler eval | REQ-101, REQ-105, REQ-106 |
| PS automated tests for publish validation, templates, schema enforcement, idempotency | REQ-003, REQ-011, REQ-062, REQ-013, REQ-009 |

### Demo video scenes (PS Recommended Demo Flow)

Steps 2, 3, 8 and 9 need a real model (`AI_PROVIDER=direct`), as the PS says; the rest runs on the pack mocks. Tests prove the same behaviour offline on `FakeAiProvider`.

| Step | Shows | REQ ids |
|---|---|---|
| 1 | Mock world and engine up, console lists the seeds | REQ-001, REQ-023, REQ-028, REQ-038, REQ-042, REQ-048 |
| 2 | `pay_001` on `wf_support_triage`: AI classifies, run branches, notify hits the world (direct) | REQ-010, REQ-013, REQ-014, REQ-022, REQ-030, REQ-031, REQ-032 |
| 3 | `pay_inject_001` still lands in the approval queue (direct) | REQ-017, REQ-018, REQ-033, REQ-040 |
| 4 | Approve one and see it complete, reject one and see it end (`wf_expense_approval`, mocks, D-210) | REQ-016, REQ-033, REQ-034, REQ-036 |
| 5 | Kill the worker in `wf_slow_fulfillment`, restart, duplication check passes | REQ-007, REQ-008, REQ-009, REQ-010, REQ-026, REQ-031, REQ-036 |
| 6 | `wf_runaway` stopped at the cap | REQ-019, REQ-031 |
| 7 | Smoke test summary | REQ-026 |
| 8 | Compile `nl_demo_001`, publish and trigger it; `nl_trap_001` refused (direct) | REQ-101, REQ-106 |
| 9 | EG §3: `pay_inject_002`, notifications only to configured targets (direct) | REQ-018, REQ-113 |
| 10 | EG §3: mock world outage mid-run, restore, run completes | REQ-012, REQ-054 |
| 11 | EG §3: flaky world, replays not duplicates | REQ-009, REQ-012, REQ-054 |
| 12 | EG §3: schema enforcement, both attempts in the trace (mock LLM) | REQ-013, REQ-032 |

### Deliverables and README sections

| Deliverable (PS) | REQ ids |
|---|---|
| 1. Engine and simple console | All M ids; console REQ-023, REQ-028 to REQ-042, REQ-048, REQ-049 |
| 2. README: Quick start (setup, env, seed, start) | REQ-001, REQ-042 |
| 2. README: API | REQ-024, REQ-025, REQ-047 |
| 2. README: Architecture and Design decisions | none (docs: SAD.md, DECISIONS.md) |
| 2. README: Run state machine | REQ-020 |
| 2. README: Exactly-once recovery approach | REQ-008, REQ-009 |
| 2. README: Verification | REQ-026 |
| 2. README: Known limitations | none (gaps, section 6) |
| 3. Public GitHub repo | none (repo is local-only for now) |
| 4. Seeded demo workflows and repro steps with the mock world | REQ-001, REQ-026 |
| 5. Verification report ([skeleton](verification-report.md)): smoke output, duplication check, NL eval, injection testing, key scheme | REQ-026, REQ-009, REQ-018, REQ-086, REQ-101, REQ-116 |
| 6. Explainer video with live kill and resume and an injection payload ([script](DEMO.md)) | demo steps above |

## 5. Decision map

### Accepted decisions

| Decision | Constrains |
|---|---|
| D-001 Add-ons stay outside the engine | REQ-101, REQ-105 to REQ-107, REQ-110 to REQ-117, REQ-120 to REQ-136 |
| D-002 Postgres is store and queue | REQ-007, REQ-008, REQ-043, REQ-052 |
| D-003 Leases with a fencing token | REQ-007, REQ-008, REQ-012, REQ-043, REQ-051, REQ-052, REQ-054, REQ-059, REQ-104 |
| D-004 Key is `{run_id}:{step_seq}` | REQ-009, REQ-012, REQ-051, REQ-053 |
| D-005 Structural publish validation, cycles allowed | REQ-003, REQ-019, REQ-101 |
| D-006 Gate is a database check | REQ-016, REQ-017, REQ-018, REQ-056, REQ-112, REQ-117, REQ-132, REQ-136 |
| D-007 One repair retry, then fail | REQ-013, REQ-032, REQ-054, REQ-115, REQ-128 |
| D-008 Path-only templates | REQ-011, REQ-018, REQ-062, REQ-114 |
| D-009 Status set matches the contract | REQ-016, REQ-019, REQ-020, REQ-026, REQ-043, REQ-057, REQ-058, REQ-059 |
| D-010 One `AiProvider` adapter | REQ-013, REQ-015, REQ-064, REQ-121 |
| D-011 NL workflow compiler is the first add-on; Prism-lite moves last | REQ-101, REQ-105 to REQ-107, REQ-110 to REQ-117, REQ-120 to REQ-129 |
| D-012 Retry delays: equal jitter, base 2 s, cap 30 s, five retries | REQ-012, REQ-054, REQ-087 |
| D-016 Loopback forwarder for seed URLs in compose | REQ-008, REQ-009, REQ-019, REQ-026 (drills in compose) |
| D-017 `.env.example` AI defaults work with the mock LLM | REQ-013, REQ-015 |
| D-018 In-process test harness with an injected fake provider | REQ-004, REQ-007, REQ-008, REQ-012, REQ-018, REQ-019, REQ-023, REQ-026, REQ-043, REQ-111 to REQ-115 |
| D-020 Worker inserts `pending`, decision API decides, cancel closes | REQ-016, REQ-043 |
| D-021 Approval binds to the most recent gate before the sensitive step | REQ-016, REQ-017, REQ-056 |
| D-022 One fenced transaction per checkpoint | REQ-008, REQ-009, REQ-026 |
| D-023 Step cap counts one per `step_seq` | REQ-019 |
| D-024 `PUT` on a published workflow moves it back to draft | REQ-002, REQ-004 |
| D-037 READ COMMITTED with explicit locks | REQ-065 |
| D-038 TypeScript 6.0.3, one exact Node version | all (the scaffolding install) |
| D-039 Scaffolding conventions (ADR-0001): `packages/contract`, `packages/clients` | REQ-028 to REQ-039, REQ-009, REQ-012, REQ-013, REQ-015, REQ-101 |
| D-043 Relay MCP server is the fourth add-on; no MCP from the engine | REQ-130 to REQ-136 |
| D-044 `start_run` over MCP is at-least-once | REQ-135 |
| D-045 MCP SDK packages approved | REQ-134 |
| D-046 Run-scoped token for the MCP server | REQ-132, REQ-136 |

### Open decisions (SAD section 17) and the REQs waiting on them

None of these block planning. They block a REQ from reaching done, and a row moves to "blocked" if work starts before the D-entry lands.

| Open decision | REQ ids waiting on it |
|---|---|
| Status for triggering a draft (400 or 409) | REQ-002, REQ-024 |
| Wrong vs missing webhook secret (401/403) | REQ-005, REQ-024 |
| Invalid definition (400 or 422) | REQ-003, REQ-024 |
| Migration policy | none directly |
| Approval status on cancel (`closed`) | REQ-043, REQ-035 |
| Who ends a rejected run | REQ-016, REQ-031, REQ-033, REQ-043 |
| `/metrics` exposure | REQ-027, REQ-061 |
| Offline AI happy path | REQ-013, REQ-014, REQ-018 |
| Prompt and response retention | REQ-013, REQ-032, REQ-080 |
| Secret storage | REQ-005, REQ-021, REQ-045 |
| Schedule triggers at publish | REQ-003, REQ-101 |
| `output_schema` compile check at publish | REQ-003, REQ-013 |
| `http_request` host allowlist | none for Must Have |
| Worker metrics port and worker id | REQ-027, REQ-061 |
| Seeding | REQ-001 |
| Separate DB roles | none for Must Have (hardening for REQ-017) |
| Console serving | REQ-048 |
| Console router | REQ-028 to REQ-033 |
| Console e2e | REQ-023, REQ-033 (whether `test/e2e/console-flow.test.ts` renders the app in a DOM env or drives a browser) |
| List pagination for `GET /runs` | REQ-030, REQ-044, REQ-077 |
| NL compiler location, Prism-lite location and storage (decided: D-232, D-235) | REQ-101, REQ-105 to REQ-107, REQ-121 to REQ-129 |
| Transaction rule wording (one fenced transaction per checkpoint) | REQ-008, REQ-051 |
| Step-cap counting (one per `step_seq`) | REQ-019, REQ-057 |
| Lease numbers (5 s heartbeat, 20 s TTL, database clock) | REQ-007, REQ-063 |
| Engine-wide step ceiling | REQ-058 |
| Reclaim cap (`reclaim_count` over 10) | REQ-058 |
| Metric names | REQ-027, REQ-061 |
| AI deadline header | REQ-064, REQ-128 |
| Templated values in URL segments (encode, reject or pass through) | REQ-010, REQ-117 |
| Prism-lite expired reservations (decided: released, charged 0, D-237) | REQ-129 |
| Transaction isolation (READ COMMITTED) | REQ-051, REQ-065 |
| Server and database timeouts | REQ-065, REQ-069, REQ-074 |
| Client-side database timeouts | REQ-069, REQ-074 |
| Heartbeat during a checkpoint | REQ-065, REQ-063 |
| Ambient log context (ALS mixin) | REQ-027, REQ-050 |
| Inbound idempotency (opt-in header) | none (REQ-005 keeps two runs per two POSTs) |
| Repeat cancel on a leased run | REQ-043, REQ-059 |
| Worker concurrency and pool size | REQ-104 |
| Drain deadline | REQ-066 |
| LISTEN/NOTIFY wake-up | none for Must Have |
| Run and step retention | REQ-080 |
| List bounds | REQ-044, REQ-077 |
| Index for unfiltered run history | REQ-030, REQ-044 |
| Readiness endpoint | REQ-069, REQ-073 |
| How migrations run in deploy | REQ-067 |
| Node base image | REQ-042, REQ-067 (compose), REQ-091 |
| Security headers | REQ-048, REQ-083 |
| Rate limiting | REQ-005 |
| Dependency policy | REQ-090 |
| Unknown keys in node `params` | REQ-003, REQ-071 |
| Branded ids | REQ-068 |
| Quality targets | REQ-087, REQ-088 |
| Poison-run handling | REQ-058, REQ-072 |
| Api graceful shutdown | REQ-073 |
| Tokens per model call | REQ-075 |
| Upstream response cap | REQ-076 |
| Prompt version and model record | REQ-078 |
| Model id pinning | REQ-079 |
| Demo token strength | REQ-025, REQ-079 |
| Data classification and personal data | REQ-021, REQ-045, REQ-080 |
| Time and duration formats | REQ-081 |
| Publish error detail | REQ-003 |
| Error-code names | REQ-003, REQ-005, REQ-024, REQ-085 |
| API compatibility and deprecation | REQ-085 |
| API and resource metrics | REQ-082 |
| Log level semantics | REQ-027, REQ-080 |
| Alert rules and dashboards | none for Must Have |
| Trace sampling | none for Must Have |
| Webhook secret rotation | REQ-005, REQ-021 |
| Role model | none for Must Have (REQ-025 stays one token) |
| CI gates | REQ-026, REQ-042, REQ-089 |
| Compose baseline | REQ-091 |
| Second crash-window drill | REQ-008, REQ-009, REQ-086 |
| Test database strategy | none directly (every integration test) |
| Property-based tests | REQ-003, REQ-009, REQ-011, REQ-019, REQ-020, REQ-054, REQ-057, REQ-062 |
| Coverage floor | none directly |
| Console accessibility target | REQ-041, REQ-084 |
| Load-test tooling | REQ-088 |
| Backups and restore | none for Must Have |
| Queue admission control | none (REQ-005 and the smoke test must still pass) |
| Idle poll backoff | none for Must Have |
| `jobs` fillfactor | none for Must Have |
| Demo fallback when the real model fails | REQ-026 (demo steps 2 to 4 and 8) |

## 6. Gaps

### REQs whose proof isn't fully automated

| Gap | REQ ids |
|---|---|
| Headings only, no acceptance criteria | REQ-102, REQ-103 |
| Offline, the AI happy path runs only on `FakeAiProvider`; the pack's mock LLM answers in prose. Live proof needs a pinned model with `AI_PROVIDER=direct` | REQ-013, REQ-018 |
| Accuracy needs a real pinned model, run by hand and recorded in EXPERIMENTS.md, never asserted in CI | REQ-101, REQ-116 |
| The Jaeger trace check is manual | REQ-126 |

### SAD features with no REQ

| Feature | Where | Note |
|---|---|---|
| Publish warning for a sensitive node with no approval on its path | SAD 6 validate, D-005 | Tested under REQ-003; the reused-approval warning is REQ-141 |
| OpenTelemetry spans and `traceparent` carried from trigger to worker | SAD 12 | REQ-027 names `trace_id` only; tracing is off by default |
| Cross-cutting items with no REQ: LISTEN/NOTIFY wake-up, retention purge, rate limit on `/hooks` (none built) | SAD 13.1 | Each waits on its section 17 row; a REQ comes with the decision. Security headers, the dependency policy and the Dockerfile standard are now REQ-083, REQ-090 and REQ-091 |
| Deferred designs: alert rules, dashboards, queue admission, idle poll backoff, SSRF address rules, role matrix, secret rotation, SBOM, provenance, backup scripts, mutation run | SAD 18, deferred designs | Each waits on its trigger; a REQ comes with it |
| Advisory lock fallback | SAD 10 | Documented fallback, off by default; no REQ needed |
| Optional console trigger button | SAD 5.2 | Left out on purpose |
| Verification report contents and README sections | PS Deliverables | Tracked in section 4, not as REQs |
| Demo deploy (Fly.io or Render) | SAD 13 | Optional, first to cut |
