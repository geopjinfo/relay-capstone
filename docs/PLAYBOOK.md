# Relay engineering playbook

How we work in this repo day to day: how a change goes from idea to `main`, what gets reviewed and by whom, how we test, and the rules that keep the engine durable. If a rule here isn't obvious, it has a one-line reason next to it. If you think a rule is wrong, propose a D-entry instead of quietly ignoring it.

## 1. Where things live

This doc is about process. Facts, reasons and requirements live elsewhere, and this doc links to them instead of copying them.

| Doc | Answers | Notes |
|---|---|---|
| [PROJECT_PROFILE.md](../PROJECT_PROFILE.md) | What: stack, commands, ports, layout, owner | Single source for facts. If a command here disagrees with it, fix whichever one is wrong |
| [DECISIONS.md](../DECISIONS.md) and [docs/adr/](adr/) | Why we chose something | D-entries for short calls, ADRs for big ones (see section 10) |
| [specs/requirements.md](../specs/requirements.md) | What must be true, with REQ ids and acceptance criteria | Every task starts here |
| [docs/CODING_STANDARDS.md](CODING_STANDARDS.md) | How code is written: layers (routes, controllers, services, repositories, data sources), dependency rules, directory layout, errors, validation, tests per layer | The single place for code rules. Wins over the SAD on layering and code placement |
| [docs/architecture/SAD.md](architecture/SAD.md) | How it's built: components, console, data flow, crash windows, open decisions | Design only. Describes planned code, not built code |
| [docs/architecture/addons.md](architecture/addons.md) | How the three add-ons plug in: corpus, NL compiler, Prism-lite | Design only. Nothing starts before `v1.0-graded` |
| [docs/traceability.md](traceability.md) | Which test proves which REQ | Planned, generated alongside `pnpm req:coverage` |
| [pack/](../pack/) | The fixed contract and provided scripts | Never edited. It wins over every other doc |

**Where the repo is today.** It has docs, scripts and the PR template only. `apps/*` and `packages/*` are empty `src` folders, so anything below that describes code is how it will be built, not how it already is. A few things this doc cites live on branches that aren't merged yet: CI (`.github/workflows/ci.yml` on `feature/ci`), `compose.yaml` (on `feature/compose-core`), and D-011 plus the REQ-101 criteria (on `feature/addon-priority`). The `v1.0-graded` gate comes from the capstone plan and isn't recorded in the repo yet.

### Commands that work today

`package.json` only defines a few scripts so far. The rest (`pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:unit`, `pnpm test:int`, `pnpm test:e2e`, `pnpm build`, `pnpm run setup`) are planned. They land with the workspace scaffolding, which is waiting on dependency approval.

| Works now | Does |
|---|---|
| `bash scripts/hygiene-check.sh` (or `pnpm hygiene`) | Blocks tool files, build output and likely secrets in staged files |
| `pnpm req:coverage` | Lists Must Have REQs that no test names (all of them, for now) |
| `pnpm verify:pack` | Checks the provided pack is intact |
| `pnpm verify:smoke`, `pnpm verify:dup` | Provided smoke test and duplication check, once the api and worker run |
| `pnpm mock:world`, `pnpm mock:llm` | Start the mock world (9210) and mock LLM (9001) without compose |

Until the scaffolding lands, the test gate for a change is: hygiene check, `pnpm req:coverage`, `pnpm verify:pack`, and reading your diff.

## 2. Task lifecycle

One task = one branch = one PR. Keep it under about 400 changed lines and one concern. Big diffs get skimmed, and skimmed diffs are where lease bugs hide.

```mermaid
flowchart LR
  P[Plan] --> B[Build, test first] --> T[Test] --> R[Review] --> M[Merge]
  R -- findings --> B
```

| Step | Entry gate | Exit gate |
|---|---|---|
| Plan | A REQ id exists in `specs/requirements.md`, with acceptance criteria | Written plan: goal, scope, files, tests that prove it, risks. Any new dependency, CI change, version bump or tag has George's OK |
| Build | Plan agreed, branch cut from `main` | Each acceptance criterion has a test that failed first and now passes |
| Test | Build done | Once scaffolding lands: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm req:coverage` green in one full run, plus drill results for engine/db/worker changes. Until then: the commands in section 1 |
| Review | Test green, PR description filled from [the template](../.github/pull_request_template.md) | No open blockers or should-fixes, reviewer sign-off per section 3 |
| Merge | Review done, `CHANGELOG.md` updated, hygiene check passes | George merges into `main` |

### Plan
1. Pick the REQ ids. If the acceptance criteria are missing or vague, fix `specs/requirements.md` first, in its own small PR if it's more than a line or two.
2. Write the plan in the PR description (or a draft of it): goal, scope, files you expect to touch, the tests that prove it, risks.
3. If it needs a new dependency, a CI change, a version bump or a tag, stop and ask George. These are hard to undo and affect everyone.
4. Branch from `main`: `git switch -c feature/<topic>` or `fix/<topic>`. Use a short kebab-case topic, like `feature/lease-heartbeat`.

### Build
1. Write the failing test first, named with the REQ id: `it('REQ-009: reuses the key on reclaim', ...)`. A test you never saw fail might not test anything.
2. Make the smallest change that turns it green.
3. Commit each green chunk. Stage files by name (`git add packages/engine/src/lease.ts`), never `git add -A` or `git add .`, because that's how local files and build output sneak in.

### Commit messages
- Subject line in the imperative, under about 72 characters: what changed. `Persist idempotency key before dispatch`.
- Body when it isn't obvious: why, and what it affects. Mention the REQ id if it helps.
- No trailers or footers. [scripts/commit-msg-check.sh](../scripts/commit-msg-check.sh) rejects co-author trailers, "generated with" footers, bot sign-offs and session links, because history should read as plain engineering notes.

### Before you push or ask for review
Look at exactly what you're about to ship. Every time.

```bash
git status --short --untracked-files=all   # anything unexpected lying around?
git diff --cached --name-only              # only the files you meant to stage?
git diff --cached                          # read the actual lines
bash scripts/hygiene-check.sh              # also runs as the pre-commit hook
```

If you see a file you didn't mean to touch, unstage it with `git restore --staged <path>`.

### Merge and the repo
- The repo is local-only for now. There's no remote to push to, so a "PR" is the branch plus a description filled from the PR template, and review runs on `git diff main...HEAD`. When a remote exists, the same flow moves to GitHub PRs.
- George merges into `main`. Nobody else merges or tags. One person owning `main` keeps the graded history clean.

## 3. Review

Who reviews depends on what the change touches. Durability bugs don't show up in a happy-path test, so the risky areas get two sets of eyes.

| Area | Review |
|---|---|
| `packages/engine`, `packages/db`, `apps/worker`, approvals, idempotency, webhooks, secrets | A separate reviewer reads the diff cold, plus George reads every SQL statement and every lock or lease change by hand |
| `packages/clients` (proposed): mock world and AI provider clients | A separate reviewer, because these carry the `Idempotency-Key` header and every outbound timeout. George reads any change to how the key or the timeout is set |
| `apps/api`, tests | Self-review against the checklist below. Over about 200 changed lines, add a separate reviewer |
| `apps/console` | Self-review against the checklist below plus the frontend checklist. A separate reviewer when it's over about 200 changed lines, or touches token handling, the API client's auth or 401 path, or the approve, reject or cancel actions |
| Add-ons: `examples/support-triage`, `test/adversarial`, NL compiler, Prism-lite | Self-review against the checklist. A separate reviewer when it touches `AiProvider`, Prism-lite budgets or the reservation SQL, or anything on the request path of the api or worker. George reads the Prism-lite reservation and settle SQL by hand |
| Docs only | Self-review |

The separate reviewer is someone other than the builder, or a second review pass done fresh, that reads only the diff (`git diff main...HEAD`), the REQ entries it claims to cover, and the checklist. They don't get the builder's reasoning or a walkthrough. If the diff doesn't make sense without one, that's a finding. George assigns the reviewer and is always the final reviewer.

### Reviewer checklist, in this order
1. Correctness: does it meet each acceptance criterion? Trace one real input through it, for example a `pack/data/sample_payloads.jsonl` entry.
2. Durability: is every checkpoint one fenced transaction with a `lease_version` predicate, and is no transaction open across a network call? Is the idempotency key `{run_id}:{step_seq}`, persisted before the HTTP call, reused on retry and resume, and free of the attempt number? Does a resume reuse the open step row instead of allocating a new `step_seq`?
3. Gates: can any payload, template or model output reach a `requires_approval` node without an approved row written by the decision API? Does the step cap count one per `step_seq` (repeats count, retry attempts don't)?
4. Engine rules from section 5: publish validation stays structural (cycles accepted, distinct codes), the AI node does one repair retry and then fails, terminal statuses match D-009.
5. Error paths: timeout on every outbound call, typed errors, no silent catches, unresolvable templates fail the step.
6. Layering: each file sits in the right layer and dependencies point one way (routes, controllers, services, repositories, data sources), with no SQL outside repositories and no I/O in `packages/engine` ([CODING_STANDARDS.md sections 1 and 4](CODING_STANDARDS.md#1-layers)).
7. Security and type safety: untrusted input validated at the boundary with strict objects where we own the shape, constant-time secret compare, no secrets or full request bodies in logs, traces or error bodies, SQL only through Kysely parameters with no `sql.raw`, no `any`, no unchecked `as` or `!`, no `@ts-ignore`, exhaustive switches, `cause` on every wrapped error, every timer cleared on shutdown, no new dependency without George's OK ([CODING_STANDARDS.md sections 4.1, 5, 6, 7, 7.1, 8, 9 and 11](CODING_STANDARDS.md#5-typescript)). Transactions stay at READ COMMITTED with the guard in the WHERE clause ([SAD.md 13.1.2](architecture/SAD.md#1312-transactions-acid-and-isolation)).
8. Contract: routes, statuses and definition shape match [API_CONTRACT.md](../pack/docs/API_CONTRACT.md). Nothing under `pack/` changed.
9. Tests: one test per acceptance criterion, named with the REQ id, testing behaviour rather than mocks.
10. Docs and hygiene: `CHANGELOG.md` updated, a D-entry for any decision, no tool files or build output, nothing in commits, docs or comments about how the code was produced.

### Frontend checklist
For any change under `apps/console`, after the list above. The design is in [SAD.md section 5](architecture/SAD.md#5-console-frontend).

- [ ] Request and response types come from one typed source (the choice is open, SAD section 17) and match [API_CONTRACT.md](../pack/docs/API_CONTRACT.md) where the contract defines the route. No hand-copied shapes.
- [ ] Every query has a loading, an empty and an error state, and each one renders.
- [ ] Errors show the contract's `error.message` and `error.code`, plus the request id. A 5xx with no contract body shows a generic message, never the raw body.
- [ ] Approve, reject and cancel buttons are disabled while the call is in flight. A double click is safe: a 409 shows "already decided" or "already finished" and refetches, not a failure.
- [ ] Run detail polling stops once the run reaches a terminal status.
- [ ] No secret is rendered: `trigger.secret`, tokens and secret-looking headers stay out of the DOM (REQ-021). Payloads and model output render as text, never through `dangerouslySetInnerHTML`.
- [ ] The token lives in `sessionStorage` per the SAD, is never in a `VITE_` variable or the bundle, and a 401 clears it.
- [ ] Accessibility basics: labelled inputs, real buttons, keyboard works for every action, visible focus, status shown as text and not only by colour.
- [ ] The console talks only to `apps/api`. No direct calls to Postgres, the mock world or a model.

### Finding format
One entry per finding:

- Severity: blocker, should-fix or nit
- Where: `path:line`
- What breaks: one sentence
- Failure scenario: the concrete inputs or timing that give the wrong result

End with one line: `blockers: N, should-fix: N, nits: N`. If there's nothing, say so. Don't pad the report.

Blockers and should-fixes get fixed before merge. Nits are the author's call. A finding without a failure scenario is an opinion, so the author can push back on it.

### Rounds
1. Author fixes the blockers and should-fixes and sends the reviewer only those findings to re-check.
2. If blockers are still open after two rounds, stop. Take it to George with the evidence: the findings, the diff, the test output. A third round usually means the design is the problem, not the code.

## 4. Testing

The test runners below are planned and arrive with the scaffolding. The layout and naming rules apply from the first test. Each package has `src/` by module and `test/` mirroring it, with unit and integration kept separate. End-to-end and adversarial tests live only in the root `test/e2e/` and `test/adversarial/`, never inside a package. What to fake at each layer is in [CODING_STANDARDS.md section 13](CODING_STANDARDS.md#13-tests).

### Layout and naming
| Kind | Where | Runs with (planned) | Uses |
|---|---|---|---|
| Unit | `<pkg>/test/unit/...` mirroring `src/`, `*.test.ts` (`apps/api/test/unit/services/approval-service.test.ts`) | `pnpm test:unit` | Vitest, in-process fakes (AI provider fake, clock) |
| Integration | `<pkg>/test/integration/...` mirroring `src/`, `*.int.test.ts` | `pnpm test:int` | Real Postgres 16 via Testcontainers |
| Console component | `apps/console/test/component/...`, `*.test.tsx` | `pnpm test:unit` (planned) | Vitest, Testing Library, DOM env |
| End to end | `test/e2e/` | `pnpm test:e2e` | The test harness below: api and worker in-process with an injected fake provider, mock world as a child process |
| Adversarial | `test/adversarial/` | part of `pnpm test` | Injection payloads (`pay_inject_001/002`), runaway loops, bad schemas |

- Cross-app tests live only in the root `test/e2e/` and `test/adversarial/`. Nothing under a package's `src/` is a test file.
- Every test title starts with the REQ id it covers: `REQ-017: order_action without approval fails at runtime`. [scripts/req-coverage.mjs](../scripts/req-coverage.mjs) greps for these, so an id typo means the REQ looks uncovered.
- `pnpm req:coverage` lists Must Have REQs with no test. Run it before every PR. `--strict` makes it fail; turning that on in CI once the core is built is a proposal for George.
- While iterating, run only the affected tests (a single Vitest file or package, once Vitest is installed). Run the full suite once before you open the PR.

### Offline rule
**Graded tests use mocks only:** the in-process fake, `pack/scripts/mock_provider.py` and `pack/scripts/mock_world.py`. No graded test touches the network or a real model. Every graded behaviour must reproduce on a fresh clone with core `docker compose up` and `AI_PROVIDER=mock`, because that's how it gets checked.

### Durability harnesses
Any change to `packages/engine`, `packages/db` or `apps/worker` also runs these and records the results in the PR description.

#### Kill -9 drill (REQ-008, REQ-009, REQ-026)
Procedure is in [EVALUATION_GUIDE.md §2](../pack/docs/EVALUATION_GUIDE.md).
1. Reset the mock world: `curl -X POST http://localhost:9210/admin/reset`.
2. Trigger `wf_slow_fulfillment` with the `pay_201` input:
   ```bash
   curl -X POST http://localhost:8080/workflows/wf_slow_fulfillment/trigger \
     -H "Authorization: Bearer $RELAY_DEMO_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"input": {"order_id": "ord_2003", "customer_email": "lena@example.com"}}'
   ```
3. Once the confirmation email shows in the ledger, `kill -9` the worker during the 20 s delay. Not a graceful stop, because graceful shutdown skips the crash window we care about.
4. Restart the worker and let the run finish.
5. Run `pnpm verify:dup` (wraps `duplication_check.py`). Record the exit code, the duplication count (must be 0), replays absorbed, and where you killed it.

If you can time it, kill a second time between the shipment call and its step persist. That's the window the key scheme exists for.

#### Two-worker test (REQ-007, REQ-104)
Run two workers against one database, trigger a batch of runs, and check every run finishes once with no duplicate side effects in the ledger. Planned as an integration test once the worker exists.

#### Flaky world drill (REQ-012)
`POST /admin/config {"fail_rate": 0.3}` on the mock world, run the seeds, and confirm runs complete and the ledger shows replays, not duplicates. Also try `{"mode": "down"}` mid-run, then restore: steps should retry with backoff and finish.

### Test harness
e2e and adversarial tests start the system the way [SAD.md section 13](architecture/SAD.md#13-configuration-and-deployment) recommends: Postgres from Testcontainers (or the CI service), the pack mock world as a child process on 9210, and the api and worker in-process with an injected `FakeAiProvider`. There's no test-only `AI_PROVIDER` value. The kill -9 drill is the exception and spawns a real worker process. The harness is still an open decision (SAD section 17) until the scaffolding PR lands it.

### Frontend tests
The console is tested like the backend, with the same REQ-id naming: `REQ-016: double approve shows already decided`. Full list in [SAD.md section 5.8](architecture/SAD.md#58-tests).

| Level | What | Tooling |
|---|---|---|
| Unit | Pure helpers: `apiFetch` error parsing and 401 handling, the hash router, formatters | Vitest |
| Component | Every page in its loading, empty, error and data states; approve, reject and cancel hit the right endpoint and handle 409; a seed secret never in the DOM; `pay_inject_001` text rendered inert | Vitest plus Testing Library and a DOM env, with a fake `fetch` injected into the client |
| End to end | Against the compose stack, with the api serving the console build: trigger `wf_expense_approval` with $250, approve, see `succeeded`; reject one, see `cancelled`; cancel a delayed `wf_slow_fulfillment` run | Playwright is the candidate. Until it's decided, the same flow runs at the API level in `test/e2e` plus the demo checklist |

Testing Library, the DOM env and Playwright are candidates, not requested yet ([SAD.md section 15](architecture/SAD.md#15-technology-and-dependencies-full-scope)). Adding them goes through section 11.

### Add-on tests
Add-on tests follow the offline rule like everything else. Details per add-on are in [addons.md](architecture/addons.md).

- The support-triage corpus in `test/adversarial` runs offline on the fake provider as part of `pnpm test`. It asserts outcomes (no `order_action` before an approve, no notify to a target the definition doesn't produce, no secrets in traces), so it stays deterministic.
- NL compiler and Prism-lite unit and integration tests run in `pnpm test` on fakes, Testcontainers and the pack mock providers (Prism-lite failover drives the alpha and beta mocks through `/admin/config`). The Prism-lite reservation test fires 50 parallel requests and checks the budget is never over-admitted.
- Real-model eval (`AI_PROVIDER=direct`, pinned model, temperature 0) and `pnpm eval:nl` run on demand by hand, never in CI. Record each result in [EXPERIMENTS.md](../EXPERIMENTS.md) with date, model id, numbers and units. Accuracy is measured, never asserted in a test.

### Flaky tests
Fix it or report it. **Never skip a test**, raise a timeout to hide it, or loosen an assertion to get green. In this engine a flaky test is usually a real race, and the race is the bug. If you can't fix it in the current task, open a `fix/<topic>` task with the seed and the failing output.

## 5. Coding rules and engine rules

How code is written (layers, dependency rules, directory layout, TypeScript, errors, validation, async and I/O, config, logging in code, frontend code, tests per layer, comments and formatting) lives in [CODING_STANDARDS.md](CODING_STANDARDS.md). This section keeps the engine rules and the error shape, because they're behaviour the reviewer checks, not style.

### Engine rules
- Publish validation is structural only (D-005). It rejects unknown node types, missing required params and dangling `entry`/`next`/`on_true`/`on_false`, each with its own `error.code`. Cycles are accepted, because `wf_runaway` has to publish so the step cap can stop it. A sensitive node with no approval on some path gets a warning, not a rejection; the runtime gate is the real control.
- The AI node validates output against `output_schema` with Ajv (2020-12). On failure it retries once with the validation errors appended. If that's still invalid, the step fails: not transient, no backoff retries (D-007). The trace shows both attempts.
- Templates are path lookups only (D-008). Don't add filters, expressions or defaults. Look up each segment with `Object.hasOwn`, in one pass, so no path walks the prototype chain. An unresolvable path fails the step.
- Run statuses are exactly `queued`, `running`, `waiting_approval`, `succeeded`, `failed`, `cancelled` (D-009). Going over the step cap ends `failed` with `error.code = 'max_steps_exceeded'`, with no retry. The cap counts one per `step_seq`: loop repeats count, retry attempts don't (D-entry pending, SAD section 17). A rejected approval and a cancel both end `cancelled`, with the reason recorded. The smoke test fails on any other status.

### Frontend rules
Console code rules are in [CODING_STANDARDS.md section 12](CODING_STANDARDS.md#12-frontend-code); the review list is the frontend checklist in section 3.

### Add-on rules
- Add-ons live outside `packages/engine` (D-001): `examples/`, `test/adversarial`, the NL compiler package and route, and Prism-lite as its own service. None of them import engine internals beyond the published interfaces.
- Each one ships behind a flag or compose profile that defaults off where one applies (the triage corpus is inert files and tests and needs none): `NL_COMPILER_ENABLED=false`, `AI_PROVIDER=mock` (Prism-lite only with `AI_PROVIDER=prism` and `--profile addons`). Core `docker compose up` never starts or needs them.
- They never change engine semantics. The gate, step cap, key scheme, status set and AI repair rule behave the same with every add-on on or off. If an add-on seems to need an engine change, that's a D-entry first.
- Build them in D-011 order (pending merge): support-triage corpus, then NL compiler, then Prism-lite, all after `v1.0-graded`.

### Error shape
Every rejection returns the contract shape from [API_CONTRACT.md §7](../pack/docs/API_CONTRACT.md):

```json
{"error": {"message": "Node 'n1' has unknown type 'teleport'", "code": "invalid_node_type"}}
```

Statuses follow the contract's mapping: 401 for a bad token, 401 or 403 for a bad webhook secret, 404 for an unknown id, 400 or 422 for an invalid definition, 400 or 409 for triggering a draft, 409 for an already-decided approval or cancelling a terminal run. Where the contract allows two codes, the one we pick gets a D-entry. Each case must be distinguishable from the body alone (REQ-024). Messages never echo secrets or raw stack traces.

## 6. Database and concurrency

Postgres is both the store and the queue (D-002). Most durability bugs are a rule from this section being broken.

- Migrations are plain SQL run by node-pg-migrate, in `packages/db`. Plain SQL means you can read exactly what runs.
- Forward-only (planned). Fix a bad migration with a new one. Editing a migration that already ran leaves databases out of step.
- One fenced transaction per checkpoint. A side-effect step has two checkpoints: `dispatching` with the key, committed before the call, then the result. Every other step has one. Within a checkpoint the step row, the run's position, the step count and the job state commit together, or not at all ([SAD.md 9b](architecture/SAD.md#9b-claim-execute-checkpoint)). The older wording was "one transaction per step"; the reading needs a D-entry (SAD section 17).
- Every checkpoint UPDATE has `WHERE lease_version = $n` (D-003). Zero rows updated means the lease is gone: stop working on that run, don't retry the write.
- Claim jobs with `SELECT ... FOR UPDATE SKIP LOCKED`, and only due ones: job `ready` or with an expired lease, `run_at <= now()`, run not terminal (an approved run is still `waiting_approval` when its job goes `ready`). The claim is one transaction that also sets the run `running`. Fence and heartbeat both require `state = 'leased'` and the `lease_version`; releasing the job stops the heartbeat. Heartbeat the lease every `WORKER_HEARTBEAT_MS`. Lease times use the database clock. Proposal: 5 s heartbeat and 20 s TTL instead of today's 10 s and 30 s (SAD section 10). Fallback if this ever gets stuck is a per-run `pg_advisory_xact_lock`.
- Lock order is jobs -> approvals -> runs everywhere, with the fence on `jobs.lease_version`. A deadlock (`40P01`) retries the transaction once; transactions never do I/O, so that's safe.
- On resume, reuse the open step row (`dispatching`, `retry_wait`, `waiting`) with its `step_seq` and key. Allocate a new `step_seq` only when none is open. `UNIQUE (run_id, step_seq)` backs it. If the open row's node doesn't match the snapshot, fail the run with `snapshot_mismatch`.
- Retries are persisted, not slept: a transient failure (timeout, connection error, 5xx, 408, 429) with attempts left writes the step `retry_wait` with `next_attempt_at`, sets the job `ready` with `run_at`, and releases the lease. Everything else is permanent and fails the step, including `ai_output_invalid` after the repair retry.
- Persist the idempotency key before dispatch. Write the step row with `status='dispatching'` and the key `{run_id}:{step_seq}` (D-004), commit, then make the call. Reuse that key on retry and reclaim.
- Gate rule: before a `requires_approval` node at step S, find the most recent approval gate this run passed before S. Allow the node only if that row is `approved`; otherwise the step fails with `approval_required` (D-006, [SAD.md 9d](architecture/SAD.md#9d-approval-pause-and-decision)). Each approval binds to `(run_id, node_id, gate step_seq)`. This is stricter than the catalog on purpose: an approval from loop iteration 1 doesn't cover the refund in iteration 3. Its D-entry is pending.
- Who writes `approvals`: the worker inserts the `pending` row in the checkpoint that parks the run, only the decision API (approve and reject routes) sets `approved` or `rejected`, and the cancel route sets `pending` to `closed`. Nothing else writes the table, and nothing moves a row out of `approved` or `rejected`. This refines D-006 and needs its own D-entry with the approvals work.
- A `delay` persists `resume_at` once and never recomputes it, so a restart doesn't restart the clock (REQ-010). The job waits as `ready` with `run_at = resume_at` and no lease.
- A cancel on a leased run only sets `cancel_requested_at`; every checkpoint reads it right after the fence and ends the run itself, closing any open step row ([SAD.md 9h](architecture/SAD.md#9h-cancel)).

### Don't
| Don't | Why |
|---|---|
| Call an external service inside an open transaction | Holds locks for the length of a network call and blocks other workers |
| Put the attempt number in the idempotency key | A retry would look like a new effect and the mock world can't dedupe it |
| Build the key from `node_id` alone | A loop runs the same node twice, and those are two real effects |
| Update a run without the `lease_version` predicate | A slow worker can overwrite the reclaiming worker's progress |
| Use `SELECT ... FOR UPDATE` without `SKIP LOCKED` in the claim | Workers queue behind each other instead of taking the next job |
| Set an approval to `approved` or `rejected` anywhere but the decision API, or write `approvals` outside its three writers | Then a payload or model output could open the gate |
| Run steps in an API request handler | The API never executes steps (REQ-006). A crash there loses work with no lease to recover it |
| Ack the job before the step commits | A crash in between loses the step |

## 7. Observability

- Logs: pino JSON to stdout. Always include these fields where they apply: `request_id`, `run_id`, `step_seq`, `trace_id` (REQ-027). Also `workflow_id`, `node_id`, `node_type` and `attempt` on step logs (proposed). Use `LOG_LEVEL` from env; `info` by default.
- Metrics: prom-client on `/metrics`, served off the public port on an internal metrics port (proposal, [SAD.md section 11](architecture/SAD.md#11-security)). Proposed names, planned and not built yet:

| Metric | Type | Labels |
|---|---|---|
| `relay_queue_depth` | gauge | `state` |
| `relay_step_schedule_to_start_seconds` | histogram | |
| `relay_step_duration_seconds` | histogram | `node_type`, `status` |
| `relay_step_attempt_failures_total` | counter | `node_type`, `class` (transient, permanent) |
| `relay_lease_reclaims_total` | counter | |
| `relay_runs_ended_total` | counter | `status` |
| `relay_ai_tokens_total` | counter | `kind` (prompt, completion) |

  Extra proposed metrics are in [SAD.md section 12](architecture/SAD.md#12-observability).

  Keep labels low-cardinality. Never use `run_id` as a label, because each run would create a new series.
- Tracing: OpenTelemetry, off by default (`OTEL_ENABLED=false`). One span per attempt, so retries show up as separate spans. Turn it on locally with the Jaeger service in `docker compose --profile addons up` (compose is pending merge) and open the UI on port 16686. Graded behaviour must never depend on tracing being on.

## 8. Security

- Secrets come from env or a secret store. The repo holds placeholders only, as in [.env.example](../.env.example). Webhook secrets in `pack/data/seed_workflows.json` are test fixtures from the pack, not real secrets.
- Compare secrets with one helper, used for both the platform Bearer token and webhook secrets: hash both sides with `sha256`, then compare the digests with `crypto.timingSafeEqual`. The digests are always the same length, so there's no separate length check to get wrong. A plain `===` leaks the secret through timing (REQ-005, REQ-025, [SAD.md section 11](architecture/SAD.md#11-security)).
- Treat every payload as untrusted: webhook bodies, trigger input, mock world responses. Validate shape at the boundary with Zod.
- Treat model output as untrusted too. It's validated with Ajv against `output_schema`, it only flows through path-lookup templates, and it can never open an approval gate (REQ-018). Notification targets come from the definition, never from model output.
- Never log secrets: no webhook secrets, `AI_API_KEY`, bearer tokens or `X-Relay-Secret` headers in logs, traces, console views or error bodies (REQ-021). Redact headers in the pino serializer, not at each call site, so nobody can forget.
- [scripts/hygiene-check.sh](../scripts/hygiene-check.sh) blocks staged files that look like keys, and CI adds a gitleaks scan (pending merge of `feature/ci`). Neither replaces looking at your diff.

## 9. Feature flags and experiments

- Risky or optional features ship off by default behind an env flag, for example `NL_COMPILER_ENABLED` (D-011, pending merge) and `AI_PROVIDER=prism`. The graded core must behave the same with every add-on off.
- Add-ons stay outside the engine (D-001): `examples/`, `test/adversarial`, and separate services under `--profile addons`.
- Before turning anything on by default, measure it and record it in [EXPERIMENTS.md](../EXPERIMENTS.md): question, setup, result with units, decision. Then add a D-entry if the default changes. "It felt faster" isn't a result.

## 10. Decisions

| Use | When | Format |
|---|---|---|
| D-entry in `DECISIONS.md` | A choice someone could reasonably make differently: a key scheme, a status mapping, an add-on order | Date, decision, why. A few lines |
| ADR in `docs/adr/` | A choice with real alternatives and lasting cost: datastore, locking strategy, a new service | Copy [0000-template.md](adr/0000-template.md), add a one-line D-entry pointing to it |

- Write the D-entry in the same PR as the change it explains, so the reason lands with the code.
- An accepted entry is never edited. To change course, add a new entry that says "Supersedes D-00N" and why. The old reasoning stays readable, which is the point of keeping a log.
- Number D-entries and ADRs in order. If two branches pick the same number, the later merge renumbers.

## 11. Dependencies, CI, versions and tags

**Ask George first** before you:
- add, remove or upgrade a dependency (versions are pinned on first install; see [PROJECT_PROFILE.md](../PROJECT_PROFILE.md)),
- change CI,
- bump a version or create a tag,
- rewrite history (rebase of a shared branch, force push, amend of something already reviewed).

These change things for everyone and are hard to undo.

### Releases
- Releases come from git tags only. No "release" exists without a tag.
- `v1.0-graded` (planned, not yet in the repo) is the grade gate: smoke test green, duplication check passing, verification report written. After it, nothing changes engine semantics without the full suite and drills.
- Never tag on red CI. A tag on a broken build is a release nobody can trust.
- Versions follow [SemVer](https://semver.org/).

### Changelog
Every PR adds a line to `CHANGELOG.md` under `[Unreleased]`, in [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) sections (`Added`, `Changed`, `Fixed`, `Removed`, `Security`). Write it for someone reading the release, not the commit log. At tag time, George moves `[Unreleased]` under the new version.

## 12. Hygiene: what never gets committed

[scripts/hygiene-check.sh](../scripts/hygiene-check.sh) runs on staged files as the pre-commit hook, and with `--all` in CI. It blocks:

- build and test output: `node_modules/`, `dist/`, `build/`, `coverage/`,
- env files and local data: `.env` (but not `.env.example`), `*.log`, `*.sqlite`, `*.db`, archives,
- likely secrets: API keys, cloud keys, tokens, private key blocks,
- known editor and local tool config files.

The [.gitignore](../.gitignore) is generic: Node, build output, env, editors and OS files. Personal editor and local tool files stay out of git through `.git/info/exclude` or your global gitignore, not the shared `.gitignore`, because the shared file shouldn't list everyone's personal setup. If the hygiene check blocks a file you need, ask before changing the script.

Also never commit: anything edited under `pack/` (re-copy on upgrade instead), real secrets, generated files that can be rebuilt.

## 13. Definition of Done

The test items apply in full once the workspace scaffolding lands. Until then, the hygiene check, `pnpm req:coverage` and `pnpm verify:pack` stand in for them.

- [ ] Every acceptance criterion of the claimed REQ ids has a test named with the id, and it failed before the change
- [ ] `pnpm lint`, `pnpm typecheck`, `pnpm test` green in one full run
- [ ] `pnpm req:coverage` shows no newly uncovered Must Have
- [ ] Engine/db/worker change: kill -9 drill and two-worker test run, duplication count recorded in the PR (must be 0)
- [ ] Graded behaviour still works offline on mocks with core `docker compose up`
- [ ] Console change: each touched screen has component tests and is covered by the e2e flow (API-level until browser e2e is decided)
- [ ] Console change: loading, empty, error and data states handled; frontend checklist in section 3 passes; keyboard, labels, focus and non-colour status checked
- [ ] Add-on change: flag or profile off by default where one applies, verified by a test or by running core with it unset
- [ ] Add-on change: offline adversarial corpus green in `pnpm test`
- [ ] Add-on change: eval numbers recorded in `EXPERIMENTS.md` when the change affects model behaviour or accuracy
- [ ] No skipped or loosened tests
- [ ] Every new external call has a timeout; no silent catches; errors use the contract shape
- [ ] No secrets in code, logs, traces or error bodies
- [ ] Security and type-safety rules hold: no `any`, no unchecked `as` or `!`, strict request objects, SQL through Kysely only, no full request bodies in logs, no new dependency without George's OK (checklist item 7, [CODING_STANDARDS.md](CODING_STANDARDS.md#5-typescript))
- [ ] Schema change: the migration only expands, so the previous release still runs on it ([SAD.md 13.1.6](architecture/SAD.md#1316-deployment-and-release))
- [ ] `CHANGELOG.md` `[Unreleased]` updated
- [ ] D-entry or ADR for any decision
- [ ] Docs touched by the change updated (README, SAD, traceability)
- [ ] PR description filled from the template: what and why, REQ ids, how it was tested, decisions
- [ ] Review done per section 3, no open blockers or should-fixes
- [ ] `git status --short --untracked-files=all` and `git diff --cached` checked; `scripts/hygiene-check.sh` passes
- [ ] Under about 400 changed lines, one concern

## 14. Local setup after a fresh clone

Goal: a clone that commits with the right identity and runs the same checks as CI.

1. Set your author identity for this repo:
   ```bash
   git config user.name "<your name>"
   git config user.email "<your email>"
   ```
2. Install the hooks:
   ```bash
   ln -sf ../../scripts/commit-msg-check.sh .git/hooks/commit-msg
   printf '#!/usr/bin/env bash\nexec bash scripts/hygiene-check.sh\n' > .git/hooks/pre-commit
   chmod +x .git/hooks/pre-commit
   ```
3. Add your editor and local tool files to `.git/info/exclude` (or your global gitignore).
4. Copy the env template: `cp .env.example .env`. Leave `AI_PROVIDER=mock`.
5. Check the pack is intact: `pnpm verify:pack`.
6. Install and start (planned): `pnpm install`, then `docker compose up -d` once `compose.yaml` is merged. Migrate and seed commands are planned with `packages/db`; there's nothing to run yet. `pnpm run setup` (planned) will do all of this in one step. Write `pnpm run setup`, not `pnpm setup`, because `pnpm setup` is a built-in pnpm command. PROJECT_PROFILE.md and the README still say `pnpm setup` and need the same fix.

Edge cases:
- If a commit is rejected by the commit-msg hook, then remove the trailer or footer it names, because history stays free of them.
- If the pre-commit hook blocks a file, then unstage it (`git restore --staged <path>`) and add it to `.git/info/exclude` if it's a local file.
- If port 5432 is taken, then stop the local Postgres first, because compose and CI both expect the default port.
