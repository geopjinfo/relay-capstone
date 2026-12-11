<!-- doc: vetted 2026-12-11 -->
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
| [docs/architecture/SAD.md](architecture/SAD.md) | How it's built: components, console, data flow, crash windows, open decisions | Matches the built code; the code and DECISIONS.md win where it lags |
| [docs/architecture/addons.md](architecture/addons.md) | How the four add-ons plug in: corpus, NL compiler, Prism-lite, MCP server | Built after `v1.0-graded`, each behind a flag or profile that defaults off (D-011) |
| [docs/traceability.md](traceability.md) | Which test proves which REQ | Regenerated from the test files that name each REQ id |
| [docs/RUNBOOK.md](RUNBOOK.md) | What to check and do when something looks wrong | Symptoms, checks, actions |
| [docs/DEMO.md](DEMO.md) and [docs/verification-report.md](verification-report.md) | The scripted demo, and where each verification result lands | Filled at the `v1.0-graded` gate; the demo is re-recorded once on the final console |
| [SAD.md section 18](architecture/SAD.md#18-risks-and-known-limitations) | The risk register: likelihood, impact, mitigation, trigger, status. Also what's deferred and what we deliberately don't build | This doc doesn't keep its own risk list. Add a risk there in the PR that finds it |
| [pack/](../pack/) | The fixed contract and provided scripts | Never edited. It wins over every other doc |

**Where the repo is today.** The graded core is built and tagged `v1.0-graded`; add-ons land behind their flags after it (D-011). The `v1.0-graded` gate comes from the capstone plan; its checklist is in section 11 and the milestones are below.

### Milestones and cut order

The plan is a sequence of milestones, carried over from the capstone plan and brought in line with D-007, D-011 and the SAD. Each milestone is a gate defined by scope, not by a date: it closes when its "Done when" holds, and the next one builds on it. Nothing is bound to a calendar. Sizes are relative effort (S smaller than M smaller than L), not time.

| Milestone | Work | Size | Done when |
|---|---|---|---|
| M0 Foundations | Dependency list approved, the D-entries that gate scaffolding written, workspace scaffolding, CI, core compose | M | The workspace is scaffolded on approved, pinned dependencies and CI runs on it |
| M1 Durable core (riskiest) | `packages/db`, `packages/engine` and the worker loop: definitions, structural validation, per-run snapshots, template resolver, `SKIP LOCKED` claim, leases and fencing, checkpoints, `http_request`/`condition`/`delay`/`notify`, persisted retries, idempotency by `step_seq`, approval and gate, step cap, cooperative cancel, `ai` node with Ajv and one repair (D-007), fake provider modes, token accounting, injection tests, kill -9 harness and two-worker test | L | `wf_runaway` stops at its cap; kill-and-resume shows 0 duplicates |
| M2 API and console | Contract routes, auth, draft to publish, webhook and manual triggers, approval decisions and edge cases, cancel, run history, api and worker in compose, console, logs, metrics, tracing | L | Every graded behaviour can be demoed |
| M3 **Gate: tag `v1.0-graded`** | The section 11 readiness checklist: every Must Have has a test, smoke run, kill -9 and second crash-window drills, verification report with a live duplication check, README, DEMO.md, dry-run video. George creates the tag | M | Nothing changes engine semantics after this without the full suite and drills |
| M4 Add-ons in D-011 order | Support-triage corpus, then the NL compiler with its eval, then Prism-lite, then the MCP server (D-043) | L | Each add-on's own Done when in [addons.md](architecture/addons.md) |
| M5 Graded deliverables | Graded deliverables only: video in the brief's order ([docs/DEMO.md](DEMO.md)), final verification report and README | M | Fresh-clone setup works in under 15 minutes |

Order is by dependency. M1 needs M0's scaffolding; M2's routes and console sit on M1's repositories and engine; M3 grades what M1 and M2 built. M4 and M5 both start from the M3 tag. M5 doesn't wait on M4, because add-ons can be cut; record the final video once M4 has landed or been cut.

Cut order if scope must shrink, first cut first: the MCP server (D-043), then Prism-lite, then the NL compiler (D-011), then console polish ([SAD.md 5.10](architecture/SAD.md#510-console-risks)), then the demo deploy. Durability work and the graded deliverables are never cut. If scope must shrink further, M4 keeps only the triage corpus on the mock.

### Commands that work today

`pnpm run setup` and `pnpm dev` aren't built: `docker compose up -d --build --wait` is the setup, and `pnpm install --frozen-lockfile` covers host runs.

| Works now | Does |
|---|---|
| `pnpm lint` | ESLint with the type-safety rules (REQ-068), then a Prettier check |
| `pnpm format` | Prettier, writing changes |
| `pnpm typecheck` | `tsc -b` over the root solution `tsconfig.json` |
| `pnpm build` | `tsc -b`, then `vite build` for the console |
| `pnpm --filter @relay/console dev` | Console dev server at http://localhost:5173/console/, proxying the contract routes to the api on 8080 |
| `pnpm test`, `pnpm test:unit`, `pnpm test:int`, `pnpm test:e2e` | Vitest: every level, or one level across all workspaces (projects are named `<workspace>:<level>`) |
| `pnpm test:graded` | Every test except the add-on ones; the exclude list is `ADDON_TESTS` in `vitest.config.ts` |
| `bash scripts/hygiene-check.sh` (or `pnpm hygiene`) | Blocks tool files, build output and likely secrets in staged files |
| `pnpm req:coverage` | Lists Must Have REQs that no test names. `pnpm ci:local` runs it with `--strict` |
| `pnpm test:coverage` | The full suite with v8 coverage over all product `src`; fails under 91% lines, 90% statements, 92% functions or 88% branches (D-264). CI and `pnpm ci:local` run it in place of `pnpm test` |
| `pnpm coverage:engine` | Engine unit tests with v8 coverage; fails under 96% lines, 95% statements, 98% functions or 92% branches on `packages/engine/src` (D-083, D-264). `pnpm ci:local` runs it |
| `node scripts/graded-ids.mjs --write` | Adds the graded tests `vitest list --mode graded` collects to `test/graded-test-ids.txt` (REQ-204, D-273). Run it when a v2 test joins the graded suite; it never removes a line, and a unit test fails if a pinned id disappears |
| `pnpm gate:graded` | The graded gate (REQ-200, D-270): `pnpm test:graded`, image build, core compose on a fresh volume with the smoke test and duplication check, then a live kill -9 during `pack_delay` and two workers over 20 runs, each with its duplication count. `pnpm ci:local` runs it with `--skip-suite`. Set `RELAY_BUILD_CA_FILE` behind a TLS proxy and `RELAY_NODE_IMAGE` to pull the pinned node base from a mirror |
| `pnpm wiki:build --out <dir> [--diff <wiki-clone>]` | Builds the GitHub wiki pages from README, RUNBOOK, DEMO, the verification report and a SAD section map, and with `--diff` lists the pages that changed. Run at each gate exit; read the diff, then post the changed pages (REQ-578, D-279) |
| `pnpm board:plan <PLAN-v2.md> [--gate <id>]` | Prints the GitHub board's issues as JSON: one parent per v2 gate with its REQ checklist (ticked from traceability), and with `--gate` one issue per REQ of that gate, labelled by gate and priority. Run when a gate starts and after merges (REQ-576, D-280) |
| `pnpm test:browser` | Needs `pnpm build` first. Serves the built console from the api in-process under its CSP and visits every route in Chromium, failing on any CSP violation (REQ-203b, D-281). `pnpm ci:local` and ci.yml run it |
| `pnpm verify:pack` | Checks the provided pack is intact |
| `pnpm verify:smoke`, `pnpm verify:dup` | Provided smoke test and duplication check. No, until the api and worker run |
| `pnpm mock:world`, `pnpm mock:llm` | Start the mock world (9210) and mock LLM (9001) without compose |

The test gate for a change is `pnpm ci:local`, which ends with `pnpm gate:graded`, plus reading your diff.

## 2. Task lifecycle

One task = one branch = one PR. Keep it under about 400 changed lines and one concern. Big diffs get skimmed, and skimmed diffs are where lease bugs hide.

```mermaid
flowchart LR
  P[Plan] --> B[Build, test first] --> T[Test] --> R[Review] --> M[Merge]
  R -- findings --> B
```

| Step | Entry gate | Exit gate |
|---|---|---|
| Plan | Definition of Ready (below) | Written plan: goal, scope, files, tests that prove it, risks. A new dependency, CI change or version bump has its D-entry; a tag or history rewrite has George's OK |
| Build | Plan agreed, branch cut from `main` | Each acceptance criterion has a test that failed first and now passes |
| Test | Build done | Once scaffolding lands: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm req:coverage` green in one full run, plus drill results for engine/db/worker changes. Until then: the commands in section 1 |
| Review | Test green, PR description filled from [the template](../.github/pull_request_template.md) | No open blockers or should-fixes, reviewer sign-off per section 3 |
| Merge | Review done, `CHANGELOG.md` updated, hygiene check passes | A merge gate lands it in a batch (below) |

### Definition of Ready
A task can start when every box is ticked. If one can't be, the first task is to make it true.

- [ ] It has REQ ids in `specs/requirements.md` with acceptance criteria a test can check.
- [ ] Every dependency, CI change or version bump it needs is approved.
- [ ] The open decisions it touches ([SAD.md section 17](architecture/SAD.md#17-open-decisions-each-needs-a-d-entry)) are decided, or the plan says which option it builds and that the D-entry lands in the same PR.
- [ ] The test approach is named: which levels, which harness, which drill.
- [ ] It fits in one PR under about 400 changed lines, or it's split.

### Plan
1. Pick the REQ ids. If the acceptance criteria are missing or vague, fix `specs/requirements.md` first, in its own small PR if it's more than a line or two.
2. Write the plan in the PR description (or a draft of it): goal, scope, files you expect to touch, the tests that prove it, risks.
3. If it needs a new dependency, a CI change or a version bump, decide it and log the D-entry in the same PR (George delegated these on 2026-12-07). A tag or a history rewrite still goes to George first. These are hard to undo and affect everyone.
4. Branch from `main`: `git switch -c feature/<topic>`, `fix/<topic>`, or `docs/<topic>` for a docs-only change. Use a short kebab-case topic, like `feature/lease-heartbeat`. No tool or assistant names in branch names.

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
- The repo is on GitHub. Every change is a pull request from its branch, opened as a draft, filled from the PR template.
- Two merge gates land PRs in batches, with a merge commit `Merge branch '<branch>'` per PR. The **main gate** takes anything touching the api, worker, engine, db, migrations, approvals, idempotency, webhooks, secrets or the graded OpenAPI document, and runs `pnpm ci:local` on the batch, with the live drills when the batch touches engine, db, worker or a migration. The **fast-path gate** takes console, site, docs, tests, examples and CLI-only PRs and runs the checks those touch. A gate merges once the batch is green and the PR's review has no open blockers (George delegated merges on 2026-11-29 and 2026-12-05). Should-fixes and nits found later become follow-up issues instead of more rounds.
- A PR handed to a gate is frozen: the gate resolves conflicts and picks the head. Push nothing more to it unless the gate sends it back.
- Nobody force-pushes `main` or rewrites its history. Tags and history rewrites need George.

## 3. Review

Who reviews depends on what the change touches. Durability bugs don't show up in a happy-path test, so the risky areas get two sets of eyes.

| Area | Review |
|---|---|
| `packages/engine`, `packages/db`, `apps/worker`, approvals, idempotency, webhooks, secrets | A separate reviewer reads the diff cold. Every SQL statement and every lock or lease change gets a line-by-line read by a reviewer who didn't build it, who signs it off on George's behalf in a D-entry (delegated 2026-12-03, as D-641 did) |
| `packages/clients`: mock world and AI provider clients | A separate reviewer, because these carry the `Idempotency-Key` header and every outbound timeout. The cold reviewer checks any change to how the key or the timeout is set line by line |
| `apps/api`, tests | Self-review against the checklist below. Over about 200 changed lines, add a separate reviewer |
| `apps/console` | Self-review against the checklist below plus the frontend checklist. A separate reviewer when it's over about 200 changed lines, or touches token handling, the API client's auth or 401 path, or the approve, reject or cancel actions |
| Add-ons: `examples/support-triage`, `test/adversarial`, NL compiler, Prism-lite | Self-review against the checklist. A separate reviewer when it touches `AiProvider`, Prism-lite budgets or the reservation SQL, or anything on the request path of the api or worker. The Prism-lite reservation and settle SQL gets the same signed-off read as engine SQL |
| Docs only | Self-review |

The separate reviewer is someone other than the builder, or a second review pass done fresh, that reads only the diff (`git diff main...HEAD`), the REQ entries it claims to cover, and the checklist. "Fresh" means a separate pass started after the build is finished, from the diff alone, without the branch's notes or the plan open. They don't get the builder's reasoning or a walkthrough. If the diff doesn't make sense without one, that's a finding. Hot-path diffs get two independent cold reviews. The PR body's Review section names who reviewed and the blocker count, so the gate can see it without opening another file.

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
10. Standards the linters can't judge, cited by section in each finding: §1.4 the file is in the folder its job says (a pure helper in `lib/`, a client or file reader in its own layer, a port in the domain); §2 and §3 one use case per service, no logic in routes; §6 every `catch` handles a named case, rethrows with `cause` or records the failure, and logs once at the boundary; §7 Zod at the boundary the PR adds; §11 logs carry `run_id`, `step_seq` and `trace_id` and no secrets; §13 tests assert behaviour and name the REQ id; §14 comments say why, one line, with no restating of the code. Layer imports, `any`, casts and ts-comments are lint's job (REQ-650), and banners, "This function..." openers and TODOs without a REQ or D id are `scripts/comment-check.mjs`'s (REQ-651), so a review only flags a disable comment that has no reason.
11. Docs and hygiene: `CHANGELOG.md` updated, a D-entry for any decision, no tool files or build output, nothing in commits, docs or comments about how the code was produced.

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

The layout and naming rules apply from the first test. Each package has `src/` by module and `test/` mirroring it, with unit and integration kept separate. End-to-end and adversarial tests live only in the root `test/e2e/` and `test/adversarial/`, never inside a package. What to fake at each layer is in [CODING_STANDARDS.md section 13](CODING_STANDARDS.md#13-tests).

### Layout and naming
| Kind | Where | Runs with | Uses |
|---|---|---|---|
| Unit | `<pkg>/test/unit/...` mirroring `src/`, `*.test.ts` (`apps/api/test/unit/services/approval-service.test.ts`) | `pnpm test:unit` | Vitest, in-process fakes (AI provider fake, clock) |
| Integration | `<pkg>/test/integration/`, named by the feature or route it drives (`tenancy/org-invites.int.test.ts`), `*.int.test.ts` | `pnpm test:int` | Real Postgres 16 via Testcontainers |
| Console component | `apps/console/test/component/`, one `*.test.tsx` per page or feature | `pnpm test:unit` | Vitest, Testing Library, jsdom, axe-core |
| Browser | `test/browser/`, `*.browser.test.ts` | `pnpm test:browser` (after `pnpm build`) | Vitest browser mode on Playwright's Chromium, against the built console |
| End to end | `test/e2e/` | `pnpm test:e2e` | The test harness below: api and worker in-process with an injected fake provider, mock world as a child process |
| Adversarial | `test/adversarial/` | part of `pnpm test` (project `root:adversarial`) | Injection payloads (`pay_inject_001/002`), runaway loops, bad schemas |

- Resources (D-298): one Postgres container serves the whole run, every project included, with one migrated template that each test file clones. Vitest uses half the cores (`RELAY_TEST_MAX_WORKERS` overrides it, as a count or a percentage). `pnpm ci:local` prunes stopped containers, dangling images, unused volumes, day-old build cache, build cache beyond 10 GB (`RELAY_CI_BUILD_CACHE_MAX`, D-293) and the pnpm store when it ends; `RELAY_CI_PRUNE=0` keeps them. Run one `ci:local` at a time per checkout, never beside the same checkout's e2e (port 9210), and check `df -h /` first: under 4 GB free, run `docker builder prune -af` and remove merged worktrees. Avoid `docker system prune -a`: it also drops the pinned base images, and pulling them again from Docker Hub can hit its rate limit (429). If they are gone, pull each pinned `image@sha256:…` from `mirror.gcr.io/library/…` and tag it with its plain name; the digest then resolves locally.
- Cross-app tests live only in the root `test/e2e/` and `test/adversarial/`. One exception: a standalone service that starts its own process (Prism-lite, the MCP server) keeps its own e2e in `apps/<app>/test/e2e/`. Nothing under a package's `src/` is a test file.
- Unit tests mirror `src/` (`src/services/approval-service.ts` -> `test/unit/services/approval-service.test.ts`). Integration and component tests drive a feature across files, so they're named by feature instead.
- Every test title starts with the REQ id it covers: `REQ-017: order_action without approval fails at runtime`. A test that proves a decision rather than a requirement starts with its D-id, and tests inside a `describe` titled with the REQ id may drop it. [scripts/req-coverage.mjs](../scripts/req-coverage.mjs) greps for these, so an id typo means the REQ looks uncovered.
- `pnpm req:coverage` lists Must Have REQs with no test. Run it before every PR. `pnpm ci:local` runs it with `--strict`, which fails on any.
- While iterating, run only the affected tests (a single Vitest file or package, with `pnpm vitest run <file>` or `--project <workspace>:<level>`). Run the full suite once before you open the PR.

### Offline rule
**Graded tests use mocks only:** the in-process fake, `pack/scripts/mock_provider.py` and `pack/scripts/mock_world.py`. No graded test touches the network or a real model. Every graded behaviour must reproduce on a fresh clone with core `docker compose up` and `AI_PROVIDER=mock`, because that's how it gets checked.

### Durability harnesses
The main gate runs these on every batch that touches `packages/engine`, `packages/db`, `apps/worker` or a migration (`pnpm gate:graded`), and the nightly drill job runs them on `main`. A PR that changes lease, claim, fence or checkpoint code also runs them itself and records the results in its description.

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

#### Second crash-window drill (REQ-086)
The window the key scheme exists for: the call landed, its checkpoint didn't. Timing it by hand is luck, so a harness does it. Design in [SAD.md section 13, test strategy](architecture/SAD.md#test-strategy).
1. Reset the mock world.
2. Start the test-only worker `test/harness/crash-after-call-worker.ts` with N = 1, 2 or 3 (confirmation email, shipment, shipped email). It kills itself with `SIGKILL` right after the Nth side-effect call returns, before the checkpoint.
3. Trigger `wf_slow_fulfillment` with the `pay_201` input, as above.
4. Start a normal worker and let the run finish.
5. Run `pnpm verify:dup`. Expect exit 0, no missing-key warnings, and replays absorbed greater than 0. Record N, the exit code and the counts.

`test/e2e/mock-world-drills.e2e.test.ts` runs all three N in a loop, with the delay kill and the two-worker test, in one file because `wf_slow_fulfillment` pins the mock world to port 9210 (D-190).

#### Two-worker test (REQ-007, REQ-104)
Run two workers against one database, trigger a batch of runs, and check every run finishes once with no duplicate side effects in the ledger. `test/e2e/mock-world-drills.e2e.test.ts` does this with two product workers and the 20 runs REQ-104 names, then runs `duplication_check.py`; the stalled-worker fence case is in `apps/worker/test/integration/two-workers.int.test.ts`.

#### Flaky world drill (REQ-012)
`POST /admin/reset`, then `POST /admin/config {"fail_rate": 0.3}` on the mock world, run each seed once (or with a fresh payload per run), and confirm runs complete and `duplication_check.py` finds no duplicates. Replays may be 0: injected failures happen before the mock's key cache (`pack/scripts/mock_world.py:103-115`), so replays come from the crash-after-call drill (REQ-086) and from timeout retries, not from `fail_rate` or the delay kill ([SAD.md 9c](architecture/SAD.md#9c-side-effect-crash-window-reclaim-the-exactly-once-recovery-approach), "Mock world state"). Also try `{"mode": "down"}` mid-run, then restore: steps should retry with backoff and finish. Record how long the outage lasted; whether the run finishes depends on the retry delays ([SAD.md section 10](architecture/SAD.md#10-concurrency-and-durability)).

#### Postgres outage drill (by hand)
Mid-run, `docker compose stop postgres`, wait 10 s, `docker compose start postgres`. Then the same with `docker compose pause postgres` and `unpause`. Expect 503 `database_unavailable` from the api while it's stopped or paused (on a pause it comes from the client-side `query_timeout` or `connectionTimeoutMillis`, so allow up to 6 s per request, [SAD.md 13.1.2](architecture/SAD.md#1312-transactions-acid-and-isolation)), no lost or duplicated step, and every run resuming. Record time to recover.

Record time-to-restore for every drill. It's the one delivery metric worth keeping on a solo project.

### Test harness
e2e and adversarial tests start the system the way [SAD.md section 13](architecture/SAD.md#13-configuration-and-deployment) recommends: Postgres from Testcontainers (or the CI service), the pack mock world as a child process on 9210, and the api and worker in-process with an injected `FakeAiProvider`. There's no test-only `AI_PROVIDER` value. The kill -9 drill is the exception and spawns a real worker process. The harness is still an open decision (SAD section 17) until the scaffolding PR lands it.

### Contract tests
REQ-085, in `apps/api/test/integration/contract.int.test.ts`. Seed definitions round-trip field for field (secret redacted). Every fixed-route response parses with the contract schemas. The committed `openapi.json` matches the generated one and lists every fixed route. The error catalogue matches `error-map.ts`. A contract change shows up as a snapshot diff in the PR, which is where the reviewer looks for it.

### Property-based tests
In `packages/engine/test/unit/property/`, with `fast-check` (D-083). The properties and their REQs are listed in [SAD.md section 13, test strategy](architecture/SAD.md#test-strategy): the template resolver, the run state machine, publish validation over random graphs, `keyFor`, backoff bounds and step counting. A failing seed found by a property test gets pasted into the test as a fixed case, so it's checked forever. Before trusting a new property, break the code it guards once and see it fail.

### Test data rules
- One migrated template database per test run; each integration file works on its own clone of it.
- Build rows with the builders in `test/harness/builders.ts`. Don't hand-write SQL inserts in tests.
- Every `run_` id is fresh. The mock world caches keys until `/admin/reset`, so reusing an id replays instead of executing.
- Reset the mock world before each test file that uses it; those files run serially on 9210.
- Unit tests use the fake `Clock`. Integration tests assert order, never wall-clock time.
- Seeds and sample payloads come from `pack/`, never copied and edited. Extra payloads live in `examples/` or the test file, with `example.com` addresses only.

### Frontend tests
The console is tested like the backend, with the same REQ-id naming: `REQ-016: double approve shows already decided`. Full list in [SAD.md section 5.8](architecture/SAD.md#58-tests).

| Level | What | Tooling |
|---|---|---|
| Unit | Pure helpers: `apiFetch` error parsing and 401 handling, the hash router, formatters | Vitest |
| Component | Every page in its loading, empty, error and data states; approve, reject and cancel hit the right endpoint and handle 409; a seed secret never in the DOM; `pay_inject_001` text rendered inert | Vitest plus Testing Library and a DOM env, with a fake `fetch` injected into the client |
| End to end | Every route of the built console in Chromium under its CSP with axe, plus the builder, settings and live-update flows. The trigger, approve, reject and cancel flow runs at API level in `test/e2e` | `pnpm test:browser` and `pnpm test:e2e`, in CI and `pnpm ci:local` |

Testing Library, jsdom and axe-core are approved ([SAD.md section 15](architecture/SAD.md#15-technology-and-dependencies-full-scope), D-040), and so is Playwright's Chromium for the browser suite (REQ-203b, D-281).

### Add-on tests
Add-on tests follow the offline rule like everything else. Details per add-on are in [addons.md](architecture/addons.md).

- The support-triage corpus in `test/adversarial` runs offline on the fake provider as part of `pnpm test`. It asserts outcomes (no `order_action` before an approve, no notify to a target the definition doesn't produce, no secrets in traces), so it stays deterministic.
- NL compiler and Prism-lite unit and integration tests run in `pnpm test` on fakes, Testcontainers and the pack mock providers (Prism-lite failover drives the alpha and beta mocks through `/admin/config`). The Prism-lite reservation test fires 50 parallel requests and checks the budget is never over-admitted.
- Real-model eval (`AI_PROVIDER=direct`, pinned model, temperature 0) and `pnpm eval:nl` run on demand by hand, never in CI. Record each result in [EXPERIMENTS.md](../EXPERIMENTS.md) with date, model id, numbers and units. Accuracy is measured, never asserted in a test.
- **"CI with add-ons absent"** means no add-on service is started (no `--profile addons`) and `NL_COMPILER_ENABLED` and `AI_PROVIDER` keep their defaults. Add-on tests on fakes still run in `pnpm test`; they need no add-on service.
- **The graded suite** is every test except the add-on ones: the tests that carry an add-on REQ: REQ-101 (the NL compiler), REQ-105 to REQ-107, REQ-110 to REQ-117, REQ-120 to REQ-129 and REQ-130 to REQ-136 (priority A). In [traceability.md](traceability.md) those are the files under `packages/nl-compiler/`, `apps/prism-lite/`, `apps/mcp-server/` and `examples/`, the api's `run-token` test, `test/adversarial/support-triage.test.ts`, `test/adversarial/triage-corpus.test.ts`, and the api's `compile-*` tests. REQ-102, REQ-103 and REQ-104 aren't add-ons: their tests (step cap, two workers, lease loss) stay in the graded suite. The exclude list lives in one place, `ADDON_TESTS` in the root Vitest config, and `pnpm test:graded` runs the suite without them. The graded gate and injection tests (`gate-bypass.test.ts`, `injection.test.ts`) stay in it. REQ-127's "same results with it on or off" is checked by running `pnpm test:graded` once with `NL_COMPILER_ENABLED=true` and `--profile addons` up; that check is manual until George approves it as a CI job.

### Flaky tests
Fix it or report it. **Never skip a test**, raise a timeout to hide it, or loosen an assertion to get green. In this engine a flaky test is usually a real race, and the race is the bug. If you can't fix it in the current task, open a `fix/<topic>` task with the seed and the failing output.

- Before merging any change to the lease, claim, fence or checkpoint code, run its integration tests 20 times in a row (Vitest's `--repeat 20` on that file). One failure in 20 is a race.
- There's no quarantine list. A known-flaky test stays in the suite and red until its `fix/` task lands.
- A test that depends on time waits on a condition (a row, a status) with a deadline, never on a fixed sleep.

## 5. Coding rules and engine rules

How code is written (layers, dependency rules, directory layout, TypeScript, errors, validation, async and I/O, config, logging in code, frontend code, tests per layer, comments and formatting) lives in [CODING_STANDARDS.md](CODING_STANDARDS.md). This section keeps the engine rules and the error shape, because they're behaviour the reviewer checks, not style.

### Engine rules
- Publish validation is structural only (D-005). It rejects unknown node types, missing required params and dangling `entry`/`next`/`on_true`/`on_false`, each with its own `error.code`. Cycles are accepted, because `wf_runaway` has to publish so the step cap can stop it. A sensitive node with no approval on some path gets a warning, not a rejection; the runtime gate is the real control.
- The AI node validates output against `output_schema` with Ajv (2020-12). On failure it retries once with the validation errors appended. If that's still invalid, the step fails: not transient, no backoff retries (D-007). The trace shows both attempts.
- Templates are path lookups only (D-008). Don't add filters, expressions or defaults. Look up each segment with `Object.hasOwn`, in one pass, so no path walks the prototype chain. An unresolvable path fails the step.
- Run statuses are exactly `queued`, `running`, `waiting_approval`, `succeeded`, `failed`, `cancelled` (D-009). Going over the step cap ends `failed` with `error.code = 'max_steps_exceeded'`, with no retry. The cap counts one per `step_seq`: loop repeats count, retry attempts don't (D-023). A rejected approval and a cancel both end `cancelled`, with the reason recorded. The smoke test fails on any other status.

### Frontend rules
Console code rules are in [CODING_STANDARDS.md section 12](CODING_STANDARDS.md#12-frontend-code); the review list is the frontend checklist in section 3.

### Add-on rules
- Add-ons live outside `packages/engine` (D-001): `examples/`, `test/adversarial`, the NL compiler package and route, and Prism-lite as its own service. None of them import engine internals beyond the published interfaces.
- Each one ships behind a flag or compose profile that defaults off where one applies (the triage corpus is inert files and tests and needs none): `NL_COMPILER_ENABLED=false`, `AI_PROVIDER=mock` (Prism-lite only with `AI_PROVIDER=prism` and `--profile addons`). Core `docker compose up` never starts or needs them.
- They never change engine semantics. The gate, step cap, key scheme, status set and AI repair rule behave the same with every add-on on or off. If an add-on seems to need an engine change, that's a D-entry first.
- Build them in D-011 order: support-triage corpus, then NL compiler, then Prism-lite, all after `v1.0-graded`.

### Error shape
Every rejection returns the contract shape from [API_CONTRACT.md §7](../pack/docs/API_CONTRACT.md):

```json
{"error": {"message": "Node 'n1' has unknown type 'teleport'", "code": "invalid_node_type"}}
```

Statuses follow the contract's mapping: 401 for a bad token, 401 or 403 for a bad webhook secret, 404 for an unknown id, 400 or 422 for an invalid definition, 400 or 409 for triggering a draft, 409 for an already-decided approval or cancelling a terminal run. Where the contract allows two codes, the one we pick gets a D-entry. Each case must be distinguishable from the body alone (REQ-024). Messages never echo secrets or raw stack traces.

## 6. Database and concurrency

Postgres is both the store and the queue (D-002). Most durability bugs are a rule from this section being broken.

- Migrations are plain SQL run by node-pg-migrate, in `packages/db`. Plain SQL means you can read exactly what runs.
- Forward-only. Fix a bad migration with a new one. Editing a migration that already ran leaves databases out of step.
- One fenced transaction per checkpoint. A side-effect step has a `dispatching` checkpoint (with the key, committed before the call) plus a result checkpoint. A parking step (`delay`, `approval`) adds a resume checkpoint after the one that parks it. Each retry adds a `retry_wait` checkpoint. `condition`, `ai` attempts and refusals have one. Within a checkpoint the step row, the run's position, the step count and the job state commit together, or not at all ([SAD.md 9b](architecture/SAD.md#9b-claim-execute-checkpoint)). The older wording was "one transaction per step"; the reading needs a D-entry (SAD section 17).
- Every checkpoint UPDATE has `WHERE lease_version = $n` (D-003). Zero rows updated means the lease is gone: stop working on that run, don't retry the write.
- Claim jobs with `SELECT ... FOR UPDATE SKIP LOCKED`, and only due ones: job `ready` or with an expired lease, `run_at <= now()`, run not terminal (an approved run is still `waiting_approval` when its job goes `ready`). The claim is one transaction that also sets the run `running`. Fence and heartbeat both require `state = 'leased'` and the `lease_version`; releasing the job stops the heartbeat. Heartbeat the lease every `WORKER_HEARTBEAT_MS`. Lease times use the database clock. Proposal: 5 s heartbeat and 20 s TTL instead of today's 10 s and 30 s (SAD section 10). Fallback if this ever gets stuck is a per-run `pg_advisory_xact_lock`.
- Lock order is jobs -> approvals -> runs everywhere, with the fence on `jobs.lease_version`. A deadlock (`40P01`) retries the transaction once; transactions never do I/O, so that's safe.
- On resume, reuse the open step row (`dispatching`, `retry_wait`, `waiting`) with its `step_seq` and key. Allocate a new `step_seq` only when none is open. `UNIQUE (run_id, step_seq)` backs it. If the open row's node doesn't match the snapshot, fail the run with `snapshot_mismatch`.
- Retries are persisted, not slept: a transient failure (timeout, connection error, 5xx, 408, 429) with attempts left writes the step `retry_wait` with `next_attempt_at`, sets the job `ready` with `run_at`, and releases the lease. Everything else is permanent and fails the step, including `ai_output_invalid` after the repair retry.
- Persist the idempotency key before dispatch. Write the step row with `status='dispatching'` and the key `{run_id}:{step_seq}` (D-004), commit, then make the call. Reuse that key on retry and reclaim.
- Gate rule: before a `requires_approval` node at step S, find the most recent approval gate this run passed before S. Allow the node only if that row is `approved`; otherwise the step fails with `approval_required` (D-006, [SAD.md 9d](architecture/SAD.md#9d-approval-pause-and-decision)). Each approval binds to `(run_id, node_id, gate step_seq)`. This is stricter than the catalog on purpose: an approval from loop iteration 1 doesn't cover the refund in iteration 3 (D-021).
- Who writes `approvals`: the worker inserts the `pending` row in the checkpoint that parks the run, only the decision API (approve and reject routes) sets `approved` or `rejected`, and the cancel route sets `pending` to `closed`. Nothing else writes the table, and nothing moves a row out of `approved` or `rejected` (D-020).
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

- Logs: pino JSON to stdout. Always include these fields where they apply: `request_id`, `run_id`, `step_seq`, `trace_id` (REQ-027). Also `workflow_id`, `node_id`, `node_type` and `attempt` on step logs. Use `LOG_LEVEL` from env; `info` by default.
- Metrics: prom-client on `/metrics`, served off the public port on an internal metrics port ([SAD.md section 11](architecture/SAD.md#11-security), D-121). The worker exports:

| Metric | Type | Labels |
|---|---|---|
| `relay_queue_depth` | gauge | `state` |
| `relay_step_schedule_to_start_seconds` | histogram | |
| `relay_queue_wait_seconds` (multi only) | histogram | |
| `relay_org_jobs_due` (multi only) | gauge | `org_id` (top N plus `other`) |
| `relay_step_duration_seconds` | histogram | `node_type`, `status` |
| `relay_step_attempt_failures_total` | counter | `node_type`, `class` (transient, permanent) |
| `relay_step_retries_total` | counter | `node_type` |
| `relay_ai_fallbacks_total` | counter | `provider` |
| `relay_lease_reclaims_total` | counter | |
| `relay_runs_ended_total` | counter | `status` |
| `relay_ai_tokens_total` | counter | `kind` (prompt, completion) |
| `relay_ai_schema_failures_total` | counter | `attempt` (1, 2) |
| `relay_idempotent_replays_total` | counter | `node_type` |
| `relay_lease_lost_total` | counter | |
| `relay_runs_cancelled_by_api_total` (api) | counter | `via` (cancel, reject, limit, expiry) |
| `relay_approvals_pending` (api) | gauge | |

  The pool gauge, runner errors, the api and resource metrics, and the log level table are in [SAD.md section 12](architecture/SAD.md#12-observability). What to check when a metric looks wrong is in [docs/RUNBOOK.md](RUNBOOK.md).

  Keep labels low-cardinality. Never use `run_id` as a label, because each run would create a new series.
- Tracing: OpenTelemetry, off by default (`OTEL_ENABLED=false`). One span per attempt, so retries show up as separate spans. Turn it on locally with the Jaeger service in `docker compose --profile addons up` and open the UI on port 16686. Graded behaviour must never depend on tracing being on.

## 8. Security

- Secrets come from env or a secret store. The repo holds placeholders only, as in [.env.example](../.env.example). Webhook secrets in `pack/data/seed_workflows.json` are test fixtures from the pack, not real secrets.
- Compare secrets with one helper, used for both the platform Bearer token and webhook secrets: hash both sides with `sha256`, then compare the digests with `crypto.timingSafeEqual`. The digests are always the same length, so there's no separate length check to get wrong. A plain `===` leaks the secret through timing (REQ-005, REQ-025, [SAD.md section 11](architecture/SAD.md#11-security)).
- Treat every payload as untrusted: webhook bodies, trigger input, mock world responses. Validate shape at the boundary with Zod.
- Treat model output as untrusted too. It's validated with Ajv against `output_schema`, it only flows through path-lookup templates, and it can never open an approval gate (REQ-018). Notification targets come from the definition, never from model output.
- Never log secrets: no webhook secrets, `AI_API_KEY`, bearer tokens or `X-Relay-Secret` headers in logs, traces, console views or error bodies (REQ-021). Redact headers in the pino serializer, not at each call site, so nobody can forget.
- [scripts/hygiene-check.sh](../scripts/hygiene-check.sh) blocks staged files that look like keys, and CI adds a gitleaks scan. Neither replaces looking at your diff.

## 9. Feature flags and experiments

- Risky or optional features ship off by default behind an env flag, for example `NL_COMPILER_ENABLED` (D-011) and `AI_PROVIDER=prism`. The graded core must behave the same with every add-on off.
- Add-ons stay outside the engine (D-001): `examples/`, `test/adversarial`, and separate services under `--profile addons`.
- Before a feature that changes behaviour or load goes on by default in any profile, measure it and record it in [EXPERIMENTS.md](../EXPERIMENTS.md): question, setup, result with units, decision. Then add a D-entry for the default. "It felt faster" isn't a result.
- A security control (SSRF guard, security headers, rate limits, docs auth) may default on in the `production` profile on a D-entry alone, because leaving it off is the risk. Under `graded` every v2 flag stays off.
- Every flag lives in one registry, `packages/contract/src/flags.ts`, with its default per profile.

## 10. Decisions

| Use | When | Format |
|---|---|---|
| D-entry in `DECISIONS.md` | A choice someone could reasonably make differently: a key scheme, a status mapping, an add-on order | Date, decision, why. A few lines |
| ADR in `docs/adr/` | A choice with real alternatives and lasting cost: datastore, locking strategy, a new service | Copy [0000-template.md](adr/0000-template.md), add a one-line D-entry pointing to it |

- Write the D-entry in the same PR as the change it explains, so the reason lands with the code.
- An accepted entry is never edited. To change course, add a new entry that says "Supersedes D-00N" and why. The old reasoning stays readable, which is the point of keeping a log.
- Number D-entries and ADRs in order. If two branches pick the same number, the later merge renumbers.

## 11. Dependencies, CI, versions and tags

**Decide and log a D-entry** (George delegated these on 2026-12-07) before you:
- add, remove or upgrade a dependency (versions are pinned on first install; see [PROJECT_PROFILE.md](../PROJECT_PROFILE.md)),
- change CI,
- bump a version.

**Ask George first** before you create a tag or rewrite history (rebase of a shared branch, force push, amend of something already reviewed).

These change things for everyone and are hard to undo.

### CI gates
Built ([SAD.md section 13, CI gates](architecture/SAD.md#13-configuration-and-deployment), D-220, D-223): build, migrate twice (in `pnpm test`), the OpenAPI snapshot, the bundle budget, job timeouts and concurrency, SHA-pinned actions, gitleaks, the pack-verification job by hand before a tag, `req:coverage --strict` in `pnpm ci:local`, the nightly drill job `.github/workflows/nightly-drills.yml`, which runs `pnpm gate:graded` with its live drills (both REQ-205), and `pnpm audit:prod`. `ci.yml` runs on pull requests only; `main` is checked by the merge gate's `pnpm ci:local` run and the nightly drills.

### Releases
- Releases come from git tags only. No "release" exists without a tag.
- `v1.0-graded` (tagged 2026-11-28) is the grade gate: the readiness checklist below. After it, nothing changes engine semantics without the full suite and drills.
- Never tag on red CI. A tag on a broken build is a release nobody can trust.
- Versions follow [SemVer](https://semver.org/).

Release checklist, for every tag:
- [ ] CI green on the exact commit being tagged.
- [ ] The drills the change touches were run and recorded (section 4).
- [ ] `pnpm gate:graded 2>&1 | tee gate.log` passed on that commit, and `node scripts/release-notes.mjs --gate-log gate.log` wrote the notes (it refuses a failed gate or any duplicate above 0, REQ-375).
- [ ] `CHANGELOG.md` `[Unreleased]` moved under the new version.
- [ ] Annotated tag (`git tag -a`), created by George.
- [ ] The previous tag is the rollback target, and its steps still work ([SAD.md 13.1.6](architecture/SAD.md#1316-deployment-and-release)).

### v1.0 readiness checklist
The `v1.0-graded` gate, adapted from a production readiness review. Every box needs evidence: a link, a file or a recorded number. If one can't be ticked, the gate waits, or George records the exception in the verification report.

- [ ] Architecture reviewed: SAD sections 2 to 13 match what was built; every graded row in SAD section 17 has its D-entry.
- [ ] Smoke test: all PASS on a fresh clone with core `docker compose up` and `AI_PROVIDER=mock`; output pasted into [docs/verification-report.md](verification-report.md).
- [ ] Kill -9 drill and second crash-window drill: `duplication_check.py` exit 0, kill points and counts recorded.
- [ ] Flaky-world and outage drills run and recorded, including the outage length.
- [ ] Injection payloads run and their traces described in the report.
- [ ] Quality targets in [SAD.md section 2](architecture/SAD.md#2-context) measured and recorded in [EXPERIMENTS.md](../EXPERIMENTS.md); any miss explained or the target changed by a D-entry.
- [ ] [docs/RUNBOOK.md](RUNBOOK.md) checked against the built system: every command in it runs.
- [ ] Secrets checked: gitleaks and the hygiene check clean; no seed secret in any response, log or console view (REQ-021).
- [ ] One backup and restore drill done, time to green recorded.
- [ ] README complete: quick start timed under 15 minutes, known limitations written.
- [ ] [docs/DEMO.md](DEMO.md) rehearsed end to end, fallback take recorded.
- [ ] Rollback tested: the previous tag runs on the current schema.
- [ ] ASVS Level 1 self-assessment table done ([SAD.md 13.1.7](architecture/SAD.md#1317-security-practices)).

### Changelog
Every PR that changes `src/` adds a line to `CHANGELOG.md` under `[Unreleased]` (`pnpm docs:check` fails otherwise, REQ-577), and so does any other user-visible change, in [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) sections (`Added`, `Changed`, `Fixed`, `Removed`, `Security`). Write it for someone reading the release, not the commit log. At tag time, George moves `[Unreleased]` under the new version.

## 12. Hygiene: what never gets committed

[scripts/hygiene-check.sh](../scripts/hygiene-check.sh) runs on staged files as the pre-commit hook, and with `--all` in CI. It blocks:

- build and test output: `node_modules/`, `dist/`, `build/`, `coverage/`,
- env files and local data: `.env` (but not `.env.example`), `*.log`, `*.sqlite`, `*.db`, archives,
- likely secrets: API keys, cloud keys, tokens, private key blocks,
- local editor and tool config: any dot name that isn't a known project dotfile, and all-caps or `*instructions*` Markdown files in code folders.

Rules that name a specific tool live in an untracked `.git/info/hygiene-local` file, so the scripts stay generic (D-260). Without it the check runs the generic rules only.

The [.gitignore](../.gitignore) is generic: Node, build output, env, editors and OS files. Personal editor and local tool files stay out of git through `.git/info/exclude` or your global gitignore, not the shared `.gitignore`, because the shared file shouldn't list everyone's personal setup. If the hygiene check blocks a file you need, ask before changing the script.

Also never commit: anything edited under `pack/` (re-copy on upgrade instead), real secrets, generated files that can be rebuilt.

### Docs: draft to repo

Only product files and reviewed docs go in the repo. A doc takes four stages:

| Stage | Where it lives | What must be true to move on |
|---|---|---|
| 1. Draft | The project's shared folder (drafts or research), never the repo | It has a goal and sources |
| 2. Review copy | The project's shared folder, as a review copy | Process notes stripped: nothing on how it was written, no shared-folder paths |
| 3. Review | Same copy; the review notes stay in the shared folder | Per the section 3 table: self-review against the reviewer checklist, with item 10 (docs and hygiene) as the core. A separate cold reviewer when the doc changes engine, db, worker, approval, idempotency, webhook or secrets behaviour, or the change is over about 200 lines. No open blockers |
| 4. Promote | A `docs/<topic>` PR adds it at its path with a CHANGELOG line | Path on the allowlist, vetted header with the review date, hygiene check passes; the fast-path gate merges it |

Review notes never move into the repo. Only the doc's decisions and their reasons do.

Never commit, whatever the path: research and case studies, drafts, plan pages, review notes, scratch files, logs, run output, local databases, bundles, coverage and build output.

Enforcement (D-042): `scripts/hygiene-check.sh` runs as the pre-commit hook and, with `--all`, in CI and `pnpm ci:local`. It checks four things:

- **Path allowlist.** Every committed path must match a line in `scripts/commit-allowlist.txt`. Code and config match by glob. Docs are listed one by one, so a new doc means an allowlist edit in the same PR.
- **Vetted header.** Every committed Markdown file outside `pack/` and `.github/` starts with `<!-- doc: vetted YYYY-MM-DD -->` in its first five lines. The date is the day its review passed. Update the date when a reviewed change lands.
- **Content scan.** Staged content is read from the index, not the working copy, and checked for secrets, co-author trailers, "generated with" footers, session links and shared-folder paths.
- **Read-only pack.** Any edit, delete or rename under `pack/` is rejected.

`scripts/commit-msg-check.sh` (the commit-msg hook) rejects co-author and assisted-by trailers, generated footers and session links. The scan matches patterns, so the review is still what catches process notes written in prose.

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
- [ ] `.gitignore` still generic: no personal or local tool entries (section 12)
- [ ] Every secret in the diff is a placeholder (`change-me` or an empty value, as in `.env.example`) or a fixed fixture value from `pack/` (the seed webhook secrets), never a real one
- [ ] No user file, tracked or untracked, deleted or moved to make a check pass
- [ ] Under about 400 changed lines, one concern. Count hand-written lines only: leave out generated files (`apps/api/openapi*.json`, `packages/sdk/src/generated/`, screenshots, `docs/proof.md` and its data), and count a stacked PR against the PR it sits on, not `main`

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
6. Install and start: `pnpm install --frozen-lockfile`, then `docker compose up -d --build --wait` (the one-shot `migrate` service applies migrations and seeds, D-214). For a host database, `pnpm db:migrate` and `pnpm db:seed`. A one-step `pnpm run setup` isn't built. Write `pnpm run setup`, not `pnpm setup`, because `pnpm setup` is a built-in pnpm command.

`.node-version` pins Node 26.14.0 (D-038, D-1707). Node 26 ships without Corepack, so run `npm install --global --ignore-scripts corepack@0.37.0 && corepack enable` once; pnpm then comes from `packageManager`.

`pnpm relay doctor` checks a running deployment's health (REQ-375). Not built: a toolchain and port check for a fresh clone, and a one-step `pnpm run setup` that also runs `git config core.hooksPath scripts/hooks`, so nobody forgets step 2.

Target: a fresh clone to a green smoke test in under 15 minutes on a laptop with Docker. It's timed once at v1.0 and the number goes in the README.

Edge cases:
- If a commit is rejected by the commit-msg hook, then remove the trailer or footer it names, because history stays free of them.
- If the pre-commit hook blocks a file, then unstage it (`git restore --staged <path>`) and add it to `.git/info/exclude` if it's a local file.
- If port 5432 is taken, then stop the local Postgres first, because compose and CI both expect the default port.

## 15. Incidents and postmortems

Lightweight, because there's one owner and no production users. On-call doesn't apply: nobody relies on a running Relay. Trigger to revisit: a hosted demo other people use; then the lite version is checking `/ready` once a day.

**Severity.**

| Severity | Means | Example |
|---|---|---|
| S1 | A graded behaviour is broken | Duplicate in the ledger, gate bypassed, smoke test red on `main` |
| S2 | Degraded but graded checks pass | A drill takes twice its recovery target, the console can't load a trace |
| S3 | Cosmetic | A wrong label, a noisy log line |

**What to do.** George owns every incident.
1. Capture first: the `run_id`s, the api and worker logs for their `trace_id`, `GET /runs/{id}` for each, the mock world ledger (`GET /admin/ledger` on 9210), and the commit.
2. Follow [docs/RUNBOOK.md](RUNBOOK.md) for the symptom.
3. Fix forward on a `fix/<topic>` branch with a failing test first. Roll back to the previous tag only if `main` is unusable ([SAD.md 13.1.6](architecture/SAD.md#1316-deployment-and-release)).
4. For S1 and S2, write a postmortem.

**Postmortem template.** Blameless, about ten lines, kept in the `fix/` PR description and linked from the verification report if it happened after v1.0.

```text
What happened:
Impact (runs, effects, graded checks):
Timeline (detected, cause found, fixed):
Root cause:
What made it worse or slower to find:
What went well:
Actions (each with an owner and a REQ or task):
```

Any drill that fails after `v1.0-graded` gets one.
