<!-- doc: vetted 2026-11-29 -->
# Decisions

Short entries, newest last. Larger choices get an ADR in `docs/adr/` and a one-line entry here. An entry is never edited after it's accepted. Supersede it with a new one.

## D-001 Relay is the graded core; add-ons stay outside the engine
- **Date:** 2026-11-25
- **Decision:** Relay is the graded deliverable. TrustDesk-style triage content lives in `examples/` and `test/adversarial`. Prism-lite is a separate optional service.
- **Why:** every graded check (kill-and-resume, approval gate, schema enforcement, step cap) is an engine property that can be proved on a mock provider. Keeping add-ons out of the engine stops them from risking the grade.

## D-002 Postgres is the store and the queue
- **Date:** 2026-11-25
- **Decision:** one Postgres 16 database holds workflows, runs, snapshots, steps, approvals and a `jobs` table claimed with `SELECT … FOR UPDATE SKIP LOCKED`. No Redis or broker.
- **Why:** step commits and job state change in the same transaction, which removes a whole class of crash windows. One fewer service to run.

## D-003 Leases with a fencing token
- **Date:** 2026-11-25
- **Decision:** a worker holds a lease with heartbeat. Every checkpoint UPDATE includes `WHERE lease_version = $n`. A zero-row update means the lease was lost and the worker stops that run.
- **Why:** a paused or slow worker can't overwrite progress made by the worker that reclaimed the run. Fallback if this gets stuck: per-run `pg_advisory_xact_lock`.

## D-004 Idempotency key is `{run_id}:{step_seq}`
- **Date:** 2026-11-25
- **Decision:** the key uses the step sequence, not the node id. It's written with the step row (`status='dispatching'`) before the HTTP call and reused on retry and on resume.
- **Why:** the contract suggests `{run_id}:{node_id}`, and its FAQ says to include the step sequence when a node can run twice in a loop. A loop iteration is a distinct effect, and a retry of the same iteration is not. Using the sequence everywhere covers both with one rule.

## D-005 Publish validation is structural; cycles are allowed
- **Date:** 2026-11-25
- **Decision:** publish rejects unknown node types, missing required params, and dangling `entry`/`next`/`on_true`/`on_false`, each with a distinct error code. Loops are accepted. A sensitive node with no approval on some path gets a warning, not a rejection.
- **Why:** `wf_runaway` has to publish so the step cap can stop it. The runtime approval gate is the real control.

## D-006 Approval gate is a database check
- **Date:** 2026-11-25
- **Decision:** before any node whose catalog entry has `requires_approval: true`, the engine looks for an approved row in `approvals` for this run, recorded at an earlier step sequence. Only the decision API writes that table.
- **Why:** nothing in a payload, a template or a model output can create that row, so injection can't bypass the gate.

## D-007 AI node follows the catalog: one repair retry, then fail
- **Date:** 2026-11-25
- **Decision:** validate output against `output_schema` with Ajv. On failure, retry once with the validation errors appended. If it's still invalid, fail the step (not transient, no backoff retries) and the run ends `failed`.
- **Why:** this is the catalog's documented behaviour. An `on_invalid` branch would need a param the catalog doesn't define, so publish validation would reject it. It can come back later as a documented, off-by-default extension.

## D-008 Templates are path lookups only
- **Date:** 2026-11-25
- **Decision:** `{{trigger.body.x}}` and `{{nodes.id.output.y}}` are resolved by path. No expressions, filters or arithmetic. An unresolvable path fails the step.
- **Why:** expression eval over untrusted payloads is an injection surface. Silent empty strings hide bugs.

## D-009 Run status set matches the contract
- **Date:** 2026-11-25
- **Decision:** `queued`, `running`, `waiting_approval`, `succeeded`, `failed`, `cancelled`. Step cap exhaustion is `failed` with `error.code = 'max_steps_exceeded'`. Rejected approval and cancel both end `cancelled`, with the reason recorded.
- **Why:** the smoke test checks that every observed status is in this set.

## D-010 AI provider behind one adapter
- **Date:** 2026-11-25
- **Decision:** an `AiProvider` interface with an in-process fake for unit tests and one OpenAI-compatible HTTP provider that can point at `pack/scripts/mock_provider.py`, a real model, or Prism-lite.
- **Why:** one HTTP client covers three targets. The real-model and gateway paths only change config.

## D-011 NL workflow compiler is the first add-on; Prism-lite moves last
- **Date:** 2026-11-25
- **Decision:** after the `v1.0-graded` gate, add-ons go in this order: (1) support-triage injection corpus built on the `wf_support_triage` seed, (2) NL workflow compiler with the one-command eval over `pack/data/nl_eval.jsonl`, (3) Prism-lite. The cut order changes to match: Prism-lite is cut before the compiler.
- **Why:** the problem statement calls the compiler "the highest-value addition by far" and the pack ships its eval set and scoring rules. It reuses the publish validator as the referee, so most of its correctness comes from code we already need. It exercises structured LLM output and refusal against a closed catalog, which is the AI learning the earlier plan wanted from TrustDesk. Prism-lite isn't mentioned in Relay's assessment at all, so it adds learning but no grade.
- **Trade-off:** we lose some gateway and concurrency learning (atomic budget reservation, failover) if time runs out. The compiler's eval needs a real model, so its numbers are only as stable as the pinned model at temperature 0.
- **Guardrails:** the compiler sees `description` only, never `assertions` or `note`. Its output must pass publish validation and must never contain a type outside the catalog. Off by default behind `NL_COMPILER_ENABLED`.

D-013 to D-015, D-019 and D-027 to D-036 are drafts still waiting on a decision. Their numbers stay reserved, so the accepted entries below keep the numbers they were drafted under.

## D-012 Retry delays sized to outlast the demo outage
- **Date:** 2026-11-26
- **Decision:** persisted retries use capped exponential backoff with equal jitter (half the delay fixed, half random), base 2 s, cap 30 s, and `HTTP_MAX_RETRIES=5` (6 attempts). The expected total wait before the last attempt is about 45 s, with a floor of about 30 s. The `mode: down` drill uses an outage of at most 20 s.
- **Why:** EG §3 expects a run to complete once the world is restored. Full jitter has no floor, so bad luck can spend every attempt inside a short outage. Waits sit in `jobs.run_at`, so a longer budget costs no lease time and no worker slot.
- **Trade-off:** a broken upstream takes about a minute to fail a run instead of a few seconds.
- **Guardrails:** EXPERIMENTS.md E-002 must show the outage drill completing with these numbers. If it doesn't, a new entry changes them. Backoff stays longer than the mock world's typical latency (SAD §10).

## D-016 Seeds that hard-code localhost:9210 inside compose: a loopback forwarder
- **Date:** 2026-11-26
- **Decision:** in compose only, the worker's entrypoint starts a small TCP forwarder on `127.0.0.1:9210` that pipes to `mock-world:9210`, written on Node's built-in `net` with no new dependency, then `exec`s the worker. With `init: true`, the container stops when the worker exits, and it exits if the forwarder exits. Outside compose the forwarder isn't started, because the mock world really is on localhost.
- **Why:** `pack/` stays unchanged and no URL a definition chose gets rewritten. Each worker keeps its own network namespace, so two workers don't collide on the metrics port, and recreating `mock-world` looks like a short outage that retries absorb.
- **Rejected:** a shared network namespace with `mock-world` (two workers collide on ports, and recreating `mock-world` cuts the workers off from Postgres), host networking (platform dependent), and rewriting `localhost:9210` in the client (cuts against "URLs come from the definition").
- **Guardrails:** the kill drill, the two-worker run and the smoke test must pass in compose with the forwarder. If they fail on the demo machine, a new entry switches to the documented rewrite.

## D-017 `.env.example` AI defaults that work with the mock LLM
- **Date:** 2026-11-26
- **Decision:** `.env.example` sets `AI_MODEL=alpha-small` and `AI_API_KEY=mock-key`. The key is a placeholder the hygiene check doesn't flag.
- **Why:** the mock serves only `alpha-small` and `alpha-large` and rejects an empty key, so the old values failed every `ai` step before any schema check. With these values the mock answers in prose, which fails validation twice and proves schema enforcement offline (SAD §9e).
- **Guardrails:** the placeholder is never a real key. `AI_PROVIDER=direct` needs a real key and a dated model id (REQ-079).

## D-018 Test harness: in-process api and worker with an injected fake provider
- **Date:** 2026-11-26
- **Decision:** e2e and adversarial tests start Postgres from Testcontainers (the service container in CI) and the pack's mock world as a child process on 9210. They start the api and worker in-process through `buildApi(config, deps)` and `startWorker(config, deps)`, with `FakeAiProvider` injected. The kill -9 drill and the crash-after-call drill spawn the worker as a real process. Before the api exists (M1), the drill creates its run through `RunRepository.createWithSnapshot` and `JobRepository.enqueue`. There's no test-only `AI_PROVIDER` value.
- **Why:** every graded test stays offline and deterministic. The fake exists only as an injected dependency, so production config can't select it. Creating the run through the repositories lets the M1 durability tests run and merge green before the M2 api lands.
- **Trade-off:** files that use the mock world run serially on 9210, because two seeds hard-code that port.

## D-020 Who writes `approvals` (supersedes the last sentence of D-006)
- **Date:** 2026-11-26
- **Decision:** three writers, each with one job. The worker inserts a `pending` row in the checkpoint that parks the run. The decision API (approve and reject) moves `pending` to `approved` or `rejected`. The cancel route moves `pending` to `closed`. Nothing else writes the table, and no row ever leaves `approved` or `rejected`.
- **Why:** the worker has to create the pending row and cancel has to close it, but only a human decision can produce the `approved` that opens a gate. D-006's intent is unchanged: no payload, template or model output can open a gate.

## D-021 Approval binding: the most recent gate before the sensitive step
- **Date:** 2026-11-26
- **Decision:** each approval binds to `(run_id, node_id, gate step_seq)`. A `requires_approval` node at step S runs only if the most recent approval row with `step_seq < S` is `approved`.
- **Why:** it states the binding as one check against one row, which is easy to test and to read in a trace. Under the run state machine the looser reading ("any approved row earlier in the run") gives the same answer on every reachable state: a `pending` row parks the run and a `rejected` or `closed` row ends it, so a running run only ever has `approved` rows. Neither rule stops a loop from reusing one approval for a later refund in the same run. Requiring a fresh approval per loop iteration would be a different rule, and no seed needs it.

## D-022 One fenced transaction per checkpoint
- **Date:** 2026-11-26
- **Decision:** a checkpoint is one commit that moves a run forward. It starts with the fenced `UPDATE jobs ... WHERE state = 'leased' AND lease_version = $n`.
  - A side-effect step has two checkpoints: `dispatching`, with its key, before the call, and then the result.
  - A parking step (`delay`, `approval`) has the checkpoint that parks it and a resume checkpoint.
  - Each transient failure with attempts left adds a `retry_wait` checkpoint.
  - A `condition`, an `ai` attempt and a cap or gate refusal have one each.
  - No transaction stays open across a network call.
- **Why:** "one transaction per step" can't hold for a side effect, which must commit its key before the call. This is the reading SAD §9b, PLAYBOOK §6 and CODING_STANDARDS §9 already use.

## D-023 The step cap counts one per `step_seq`
- **Date:** 2026-11-26
- **Decision:** `steps_executed` goes up once per new `step_seq`, in the transaction that first inserts that step's row. Loop repeats count; retry attempts and resumes of an open row don't. `max_steps_exceeded` is never retried.
- **Why:** the cap bounds loops (smoke [6] on `wf_runaway`), not flaky upstreams. Counting attempts would let a few retries end a healthy run.

## D-024 Editing a published workflow moves it back to draft
- **Date:** 2026-11-26
- **Decision:** `PUT /workflows/{id}` on a published workflow replaces the definition and sets the status back to `draft`. `publish` freezes it again. Runs already started keep their snapshot (REQ-004), so a paused run finishes on the definition it started with.
- **Why:** the problem statement asks for an update API, and EG's snapshot-integrity check says "edit and republish the workflow while it is paused at an approval", which only this option supports literally. The snapshot protects in-flight runs, not the frozen row. It also makes webhook secret rotation possible on the same id and URL (SAD 13.1.7).
- **Trade-off:** REQ-002's criterion changes from "published ones can't be updated" to "a published workflow is never changed in place while published: an edit makes it a draft". Triggering it while it's a draft is refused until it's published again.

## D-037 READ COMMITTED with explicit locks
- **Date:** 2026-11-26
- **Decision:** every transaction runs at READ COMMITTED, set explicitly in `uow.transaction`. Correctness comes from row locks (the claim's `FOR UPDATE SKIP LOCKED`, the fence as the first statement of every checkpoint, and the api's `lockForUpdate` before approve, reject and cancel), from guarded `UPDATE ... WHERE` predicates, and from unique constraints. Lock order is jobs → approvals → runs → steps.
- **Why:** each race has a named lock or predicate that closes it, and two-connection tests prove each one (REQ-065). SERIALIZABLE would add `40001` retries to every path, including the fenced checkpoint, which must never retry its write. The lease lives on `jobs`, so locking that row first makes it the per-run mutex. Taking runs first would need the lease moved to `runs`, and mixing the two orders deadlocks.

## D-038 TypeScript 6.0.3 and one exact Node version
- **Date:** 2026-11-26
- **Decision:** TypeScript is pinned at 6.0.3 for every workspace. Node is pinned to one exact 22.x LTS version, recorded in `.node-version` and PROJECT_PROFILE, with `engines` matching.
- **Why:** 6.0.3 is inside typescript-eslint's supported range (`<6.1.0`), which the 7.x line isn't. One exact Node version means local, CI and the image run the same runtime; Vitest needs 22.12 or later.

## D-039 Scaffolding conventions
- **Date:** 2026-11-26
- **Decision:** [ADR-0001](docs/adr/0001-scaffolding-conventions.md). In short:
  - every package is ESM, named `@relay/<dir>`
  - libraries export source to dev tools through a `@relay/source` condition and built `dist` to everything else
  - `tsc -b` with project references builds and typechecks; Vite builds the console
  - one root Vitest config with a project per workspace
  - `packages/contract` and `packages/clients` join the layout
- **Why:** whoever starts the scaffolding task would otherwise have to guess each of these, and the answers decide every later import.

## D-040 Dependencies approved as pinned
- **Date:** 2026-11-26
- **Decision:** the dependency list in SAD §15 is approved at the exact versions shown there. Each package goes only into the workspace that uses it. Adding, upgrading or removing one still needs a new approval.
- **Why:** the scaffolding task can install from one approved list instead of asking per package.

## D-041 `pnpm ci:local` is the merge gate until the repo has a remote
- **Date:** 2026-11-26
- **Decision:** `scripts/ci-local.sh` (`pnpm ci:local`) runs the steps of `.github/workflows/ci.yml` on a clean checkout of the branch: frozen install, lint, typecheck, test, `req:coverage`, `hygiene-check.sh --all`, `verify:pack`, and the commit-message check over every commit since `main`. A PR is mergeable only with its output pasted in and green.
  - Before scaffolding defines `lint`, `typecheck` and `test`, the script reports each one as "not defined yet" and still runs the rest.
  - Once a script is defined, it's required.
- **Why:** with no remote, `ci.yml` never runs, so "CI green" can't be checked. A local script with the same steps keeps the gate real. It's retired when the repo is pushed and GitHub Actions takes over.
- **Trade-off:** there's no gitleaks scan locally until its binary is approved; the hygiene check's secret patterns cover the common key shapes.

## D-042 Only vetted docs reach the repo
- **Date:** 2026-11-26
- **Decision:** `scripts/hygiene-check.sh` enforces three things on every commit (staged content, read from the index) and on every tracked file in CI:
  - a path allowlist in `scripts/commit-allowlist.txt`, where docs are listed one by one
  - a `<!-- doc: vetted YYYY-MM-DD -->` header in the first five lines of every committed Markdown file outside `pack/` and `.github/`
  - a content scan for secrets, tool traces and shared-folder paths

  `pack/` is read-only to the check. The commit-message hook also rejects tool trailers and footers. A doc reaches the repo through the four stages in PLAYBOOK "Docs: draft to repo".
- **Why:** research, drafts, plan pages, review notes and bundles passed the earlier denylist. With the allowlist, adding a doc is an explicit edit in the diff, and the header shows the doc was reviewed.
- **Trade-off:** the content scan matches patterns, so the review stays the gate for process notes written in prose.

## D-043 Relay MCP server is the fourth add-on (amends D-011)
- **Date:** 2026-11-26
- **Decision:** after the three D-011 add-ons, a fourth one, `apps/mcp-server`, lets an MCP client list published workflows, start a run, read a run's status and cancel a run, over stdio, through the public API only. It's built last and cut first, before Prism-lite. Relay never calls out over MCP: there is no `mcp_tool` node and no MCP client inside `ai` steps.
- **Why:** starting and watching runs from an MCP client is useful and needs no engine change. Calling MCP from the engine would need a node type outside the fixed catalog, and MCP (spec 2026-07-28) has no idempotency key a server must honour, so the `{run_id}:{step_seq}` guarantee (D-004) couldn't reach the target. Tool calls inside an `ai` step would skip checkpoints, the step cap and the approval gate, and every repair retry or crash recovery would repeat them.
- **Guardrails:** no tool approves or rejects (D-006): a model must not decide its own gate. The server's HTTP client allows four routes and nothing else. `get_run` returns statuses, never payloads or model text. The token comes from env. Off by default and not in compose.
- **Trade-off:** one more app to keep. Until tokens are split by role, the demo token it holds can approve, so the route allowlist is the control that keeps approvals off MCP.

## D-044 `start_run` over MCP is at-least-once
- **Date:** 2026-11-26
- **Decision:** a resent `start_run` (dropped response, client retry) can start a second run. The tool description says so. The manual trigger gets no dedupe key for now, so a duplicate call creates two runs, as REQ-006 does today.
- **Why:** MCP has no idempotency mechanism, and a re-sent call carries a new request id. A dedupe key would change our trigger API for an add-on. The cost is bounded: each run's side effects carry their own keys, so a second run can repeat a `notify`, while a sensitive action still waits for its own approval.
- **Trade-off:** a client that retries can cause a duplicate notification. This add-on is the revisit trigger for the opt-in manual-trigger `Idempotency-Key` already designed and deferred in SAD 13.1.3: if MCP clients retry in practice, adopt that key and have `start_run` send it.

## D-045 MCP SDK packages approved (adds to D-040)
- **Date:** 2026-11-26
- **Decision:** George approved `@modelcontextprotocol/server` 2.4.0 (runtime, `apps/mcp-server`) and `@modelcontextprotocol/client` 2.4.0 (dev, its tests only) on 2026-11-26, pinned exactly, and installed only when the add-on starts. Both need Node 20 or later and depend on `zod ^4.2.0`, which the pinned zod 4.6.7 satisfies.
- **Why:** v2 is the SDK line that implements the 2026-07-28 spec; v1 (`@modelcontextprotocol/sdk`) is legacy. The client package supplies the in-memory transport the offline tests use.

## D-046 The MCP server gets a run-scoped token (completes D-043)
- **Date:** 2026-11-26
- **Decision:** the api takes an optional second Bearer token, `RELAY_RUN_TOKEN`. It's accepted on `GET /workflows`, `POST /workflows/{id}/trigger`, `GET /runs/{id}` and `POST /runs/{id}/cancel` only, and gets 403 `forbidden_route` on every other platform route (REQ-136). The MCP server holds this token and never the demo token. Unset, auth is exactly REQ-025. This replaces D-043's trade-off line that the route allowlist alone keeps approvals off MCP.
- **Why:** an IDE client's model can often read the MCP server's env or config. With the demo token it could call the approve route directly, around every check inside the server. A token the api itself refuses on approval routes keeps D-006 true for any client.
- **Trade-off:** a second token in the api's auth path, next to a Must Have. It limits routes, not content: someone holding it can still read a run's full detail through `GET /runs/{id}` and trigger any workflow. Narrowing that is per-client tokens, which stay cut.

## D-047 Workspace tooling details left open by ADR-0001
- **Date:** 2026-11-27
- **Decision:**
  - Runtime packages from the D-040 list are installed by the task that first imports them, into that workspace only. The scaffolding installs the root dev tooling, plus React and Vite for the console, whose build needs them.
  - Vitest projects are one per workspace and level, named `<workspace>:<level>` (`engine:unit`, `db:int`, `root:e2e` for the cross-app `test/`). The root also gets `root:adversarial`. `pnpm test:unit` is `--project "*:unit"`.
  - `pnpm test:graded` is `vitest run --mode graded`; the config drops `ADDON_TESTS` in that mode, rewriting each glob relative to the project it belongs to, since Vitest matches excludes against a project's own root. A mode flag works the same in every shell, where an inline env var doesn't on Windows.
  - Lint and format run over named folders (`apps packages test scripts examples .github` and root files), not `.`, so local tool folders a developer keeps in the clone are never linted.
  - The root `vitest.config.ts` is typechecked as part of `test/tsconfig.json`, since its tests import it.
- **Why:** each of these is a choice the scaffolding had to make, and installing the whole list up front would put unused packages in every workspace's lockfile entry, which D-040 says not to do.

## D-048 Per-package build and test layout
- **Date:** 2026-11-27
- **Decision:**
  - Each workspace's `tsconfig.json` covers `src` only, emits to `dist`, and keeps its `tsBuildInfoFile` inside `dist`, so deleting `dist` always forces a rebuild.
  - A workspace's tests get their own `test/tsconfig.json` (composite, `noEmit`, referencing `..`), added to the root solution with the first test, so `pnpm typecheck` covers tests without them landing in `dist`.
  - `customConditions: ["@relay/source"]` sits in `tsconfig.base.json`, so every project gets it.
  - The import boundaries use `@typescript-eslint/no-restricted-imports`, with blocks generated per workspace row and per layer. Flat config replaces a rule's options instead of merging them, so each block carries the full list for its folder (shared bans, then the workspace row, then the layer row). Rows for the add-on workspaces are in place before they exist. Dynamic `import()` is banned under `src/`, so no edge hides from the rule. No boundary plugin (CODING_STANDARDS §4 item 5 stays a candidate).
  - The api and worker `dev` scripts run `tsx watch --conditions=@relay/source`, the third place ADR-0001 says the condition must be set.
- **Why:** with the build info next to `tsconfig.json`, a deleted `dist` looked up to date and `tsc -b` failed with TS6305 until the info file was removed by hand.

## D-049 The catalog loader checks the catalog against the engine's node types
- **Date:** 2026-11-27
- **Decision:** `loadCatalog` in `packages/engine` takes the parsed `pack/data/node_catalog.json` from the app's `main.ts` and returns frozen typed lookups (params in catalog order, required, templatable, enums, `side_effect`, `requires_approval`, branches, trigger config). The engine owns the type lists (`NODE_TYPES`, `TRIGGER_TYPES`), and the loader throws `DomainError('catalog_invalid')` when the file's type set differs from them in any way: a missing type, an unknown one, or a duplicate. An `enum` is allowed only on a string param. Prose keys (`_comment`, `description`, `notes`, `output`) are read past, not rejected.
- **Why:** the engine has one executor per type (SAD section 6), so a catalog with a type it can't run, or without one it expects, is a broken install, and it should stop startup instead of failing a run later. `pack/` is never edited (PROJECT_PROFILE, "Provided pack"), so the check only ever fires on a bad re-copy. The catalog's own comment says published workflows may only use the types it lists.
- **Trade-off:** adding a node type needs an engine change as well as a catalog change. That's intended: the catalog is fixed by the pack.

## D-050 Definition parsing is shape-only, strict and lossless
- **Date:** 2026-11-27
- **Decision:** `parseDefinition` is the Zod step before publish validation (CODING_STANDARDS section 7). It checks the seed shape from `pack/docs/API_CONTRACT.md` section 1 and returns a result with dotted-path issues instead of throwing.
  - The top level, `trigger`, `limits` and each node are strict objects, and nothing has a default, so a parsed definition deep-equals its input. That's what keeps a run's snapshot (REQ-004) and the seeds (REQ-001) unchanged.
  - Required: `id` and `name` (non-empty), `trigger.type`, `entry`, `limits.max_steps` (a positive integer) and `nodes` (an array). Optional: `description`, `trigger.secret`, `trigger.cron`, `limits.timeout_seconds`, `limits.max_ai_tokens`, node `params`, and `next`, `on_true`, `on_false` (each a string or `null`).
  - Types and refs are plain strings here, `params` may be absent and `nodes` may be empty, so an empty or unknown type, an empty ref, a node without `params` and a definition with no nodes all reach publish validation and get its codes instead of a shape error.
  - `params`, when present, is any JSON object, kept by reference. An own `__proto__` key is rejected, because Zod's record parser would drop it silently and change the definition.
  - Node and trigger types, required params, enum values, which edges a node may have, and dangling references stay with publish validation, so each keeps its own `error.code` (REQ-003, REQ-071). A node with `"type": "teleport"` passes this step.
  - `loadSeedWorkflows` parses `seed_workflows.json` into definitions in file order, and throws `DomainError('seed_invalid')` on a bad shape or a repeated id. Publishing the seeds through validation is the seed loader's job (T-DB-02).
- **Why:** every seed carries `limits.max_steps` and the step cap needs it (D-009), and the contract lists `limits` in the definition shape. A lossless parse means the stored snapshot is exactly what the author sent.
- **Trade-off:** a client must always send `limits.max_steps`; there's no default cap at this layer. The engine-wide ceiling (SAD section 17) still bounds a huge value.

## D-051 Publish validation codes, statuses and detail
- **Date:** 2026-11-27
- **Decision:** `validateDefinition(definition, catalog)` in `packages/engine` returns every problem at once, in definition order (trigger, entry, then each node), each with a `code`, a dotted `path` and a message, plus warnings. The api answers a failed publish with 422, `error.code` set to the first problem's code and the full list in `error.details` (SAD 13.1.8). A body that fails the shape parse (D-050) is a 400 `invalid_request`.
  - Codes: `invalid_trigger_type`, `missing_trigger_config`, `unknown_trigger_config`, `invalid_cron`, `dangling_entry`, `duplicate_node_id`, `invalid_node_type`, `missing_required_param`, `unknown_param`, `invalid_param_type`, `invalid_enum_value`, `invalid_output_schema`, `invalid_edge`, `dangling_reference`. Warning: `approval_path_missing`.
  - Params: a required string param that is empty or only spaces counts as missing, and a number param must be finite and not negative (every catalog number is a count or an amount).
  - Edges: a node whose catalog entry has branches (`condition`) must have both `on_true` and `on_false` (a node id or `null`) and no `next`. Any other node may not have `on_true` or `on_false`. An absent `next` ends the run, like `null`.
  - The warning fires for each `requires_approval` node reachable from `entry` along a path that passes no `approval` node. Unreachable nodes get none.
- **Why:** REQ-003 and the smoke test need a distinct code per problem, and returning all of them lets the console and the NL compiler fix a draft in one pass. 422 is the RFC 9110 status for content that parses but can't be processed, which separates "your definition is wrong" from "your JSON is the wrong shape" (400). The contract allows either (API_CONTRACT "Invalid definition: 400 or 422").
- **Trade-off:** a client that only checks for 400 must accept 422 too; the smoke test accepts any 4xx.

## D-052 Unknown node params are rejected at publish
- **Date:** 2026-11-27
- **Decision:** a key in a node's `params` that the catalog doesn't list for that type fails publish with `unknown_param`. Closes the SAD section 17 row "Unknown keys in node `params`".
- **Why:** the catalog is closed and the executors read only catalog params, so an unknown key is either a typo (`mesage`, which would otherwise publish and then fail at run time with a missing param) or data that's silently ignored. It's the same mass-assignment rule the strict envelope follows (CODING_STANDARDS section 7). No seed and no smoke definition carries an extra key.
- **Trade-off:** a definition written for a newer catalog with extra params won't publish here until the engine knows them, which D-049 already requires.

## D-053 Schedule triggers publish but never fire
- **Date:** 2026-11-27
- **Decision:** a `schedule` trigger publishes when `cron` is five whitespace-separated fields of digits, names, `*`, `/`, `-` and `,`. Nothing fires it, because schedule triggers are Good To Have and not built; this goes in the README's known limitations. Any other `cron` fails with `invalid_cron`. Closes the SAD section 17 row "Schedule triggers at publish".
- **Why:** the catalog lists `schedule`, and NL eval cases `nl_002` and `nl_012` expect schedule drafts to pass publish validation, which is the compiler's referee (SAD section 6, `validate`). Field-level range checks would need a cron parser dependency for a trigger that never runs.
- **Trade-off:** `99 99 * * *` publishes. When schedules are built, the check moves to a real parser.

## D-054 `output_schema` is compiled at publish
- **Date:** 2026-11-27
- **Decision:** an `ai` node's `output_schema` is compiled with the same Ajv 2020-12 setup the AI node uses (`createAjv`: `allErrors`, `strictSchema` on, `ajv-formats` added), and a schema that doesn't compile fails publish with `invalid_output_schema` and Ajv's message. `strictSchema` makes an unknown keyword such as `requried` an error. `ajv` 8.20.0 and `ajv-formats` 3.0.1 are installed in `packages/engine` at their SAD section 15 pins. Closes the SAD section 17 row "`output_schema` compile check at publish".
- **Why:** a schema Ajv can't compile would otherwise publish and fail every run at its first `ai` step. Without `strictSchema` a typo in `required` silently accepts anything, which defeats the enum rule for AI output (engine rule 7).
- **Trade-off:** authors are trusted while there's one token (SAD section 11). A hostile schema can still be slow to compile or carry a ReDoS `pattern`; that's part of the same author-trust boundary and is revisited with the SSRF allowlist trigger.
## D-055 Template rendering details
- **Date:** 2026-11-27
- **Decision:** `renderTemplate` and `resolveParams` in `packages/engine/src/templates` follow D-008 and SAD section 6, and settle what those left open:
  - A template is `{{ path }}`, with optional spaces inside the braces. A path is dot-separated segments with no spaces, brackets or braces; anything else (`{{a + b}}`, `{{a["b"]}}`, `{{}}`) fails the step with `template_unresolved`, the same code as a missing path, because it's an expression D-008 rules out.
  - A path must start `trigger.body` or `nodes.<id>.output`; any other root fails, whatever else the scope holds.
  - A value with no JSON form (`undefined`) fails instead of rendering as text.
  - Each segment must be an own data property of the current value (`Object.getOwnPropertyDescriptor`), so inherited names never resolve and a getter is never run. This is stricter than the `Object.hasOwn` wording in SAD section 6 and REQ-062, and satisfies both. An array index (`items.0`) is an own key and resolves; so does an array's `length`.
  - A resolved object, array or `null` renders as `JSON.stringify` of the value. Closes the SAD section 17 row "Rendering a resolved object, array or `null` inside a template".
  - The error names the path and the first segment that had no value, and the param it was in. It never includes the values, so a payload doesn't leak into `steps.error`.
  - Resolved object params are rebuilt with `Object.fromEntries`, so a `__proto__` key in an `http_request` body stays an own data key.
- **Why:** the pack says values are "interpolated into strings" (`pack/docs/IMPLEMENTATION_GUIDE.md:119`), and an AI prompt over a whole upstream body (`nl_012`'s metrics summary) is a real use. Failing on objects would block it with no safety gain: rendering is one pass, so JSON text from a payload is never scanned again. Treating bad syntax as unresolvable keeps one code and fails loudly instead of leaving `{{...}}` in a message.
- **Trade-off:** a large object becomes a large string. That's bounded by the upstream response cap (1 MiB, REQ-076) and the inbound body limit.
## D-056 The run and step state machines are tables in the engine
- **Date:** 2026-11-27
- **Decision:** `packages/engine/src/state-machine` holds the run transitions of SAD section 8 as one table (from, to, diagram label, writer) and the step transitions as a map. `canTransitionRun`, `canTransitionStep` and their `assert*` forms are what services call before a status write; a refused move throws `DomainError('illegal_transition')`. `succeeded`, `failed` and `cancelled` are terminal for both, and `dispatching`, `retry_wait` and `waiting` are the open step statuses. `runStateDiagram()` renders the Mermaid diagram from the table, and a test fails if SAD section 8's diagram differs from it, so the README and SAD copies can't drift from the code; a test checks both.
  - A `waiting` row may also go to `failed`, when the run fails while the row is open (reclaim cap, snapshot mismatch, SAD section 10). SAD section 8's step table now says so, matching the rule that a failing run closes its open row in the same transaction.
  - The engine declares its own `RUN_STATUSES` instead of importing `@relay/contract`, and a test keeps the two lists equal. The engine stays free of package dependencies on our other workspaces (CODING_STANDARDS section 4), and the contract stays the api's boundary.
- **Why:** the plan asks for illegal transitions to throw and for the README diagram to be generated (SAD section 6, `state-machine`). The status set is fixed by the contract (D-009), so a status outside it can't be expressed at all.
- **Trade-off:** the "written by" column is documentation; the table can't stop the api writing a worker-owned transition. The repositories' guarded `WHERE status = ...` updates are what enforce ownership at run time (SAD 13.1.2).

## D-057 The cap refuses before allocating, and a template failure counts
- **Date:** 2026-11-27
- **Decision:** builds on D-023 (one count per `step_seq`, at insert). The planner checks `steps_executed >= limits.max_steps` before allocating a `step_seq`; a refusal returns `cap_exceeded` with the refused node and `max_steps_exceeded` ("Run exceeded limits.max_steps (12)"), writes no step row and isn't counted. A resume is never refused by the cap, because it allocates nothing. A step whose templates don't resolve still takes its `step_seq` and is written as a `failed` row with `template_unresolved` and the unresolved params, so it counts and the trace shows why.
- **Why:** REQ-019 needs `wf_runaway` to end with `steps_executed = 12` and 12 rows, which holds only if the refusal writes nothing (SAD 9g). A template failure is a step that ran and failed, like a gate refusal, so it belongs in the trace.
- **Trade-off:** a run that resumes an open row when the count already equals the cap finishes that row before the next plan refuses. That's intended: the row was allocated inside the cap.

## D-058 Planner contract: durations, re-resolve on resume, snapshot guard
- **Date:** 2026-11-27
- **Decision:**
  - `planNextStep` returns `finished`, `step` (new `step_seq = steps_executed + 1`), `resume` (the open row's `step_seq` and stored key), `cap_exceeded` or `snapshot_mismatch`. A `PlannedStep` carries the node, its catalog spec, the resolved input, `isSideEffect` (catalog `side_effect`, and for `http_request` only when `method` isn't `GET`), the key (`keyFor(run_id, step_seq)` for a side effect, null otherwise, matching `steps.idempotency_key`), and a preset `result` when the outcome is known without the executor. A step with a preset result has `isSideEffect: false` and no key, so it can never be dispatched.
  - On resume the planner re-resolves the input from the snapshot and scope instead of reading the stored input, which is redacted (SAD section 7). The open row is the run's latest step, so the scope is the one it was first planned with and the input comes out the same.
  - Before reusing an open row the planner checks its `node_id`, `node_type` and stored key against the snapshot and `keyFor`; a mismatch returns `snapshot_mismatch` and nothing is sent (REQ-060, T-ENG-12). So does a resumed input that no longer resolves: it resolved when the row opened, so the rebuilt scope is wrong, and the run must not record a step that "never ran" when its effect may have landed.
  - `StepResult` `wait_until` carries `delayMs`, a duration, instead of a `resumeAt` time. The checkpoint writes `resume_at = now() + delayMs` in SQL, and retries hand back a delay the same way. The SAD section 6 sketch and 9f now say so.
- **Why:** time must come from the database clock, never a worker's (CODING_STANDARDS section 9, SAD 9b), and a duration is the only thing the engine can compute without a clock. Re-resolving keeps the redaction rule intact without a second, unredacted copy of the input in the database. `runs.current_node_id` is set to `entry` at trigger and to each committed step's `next`, which the db thread's schema already does.
- **Trade-off:** a resumed `dispatching` re-send rebuilds its body from templates; if template rules ever change between a crash and a resume, the body could differ while the key stays the same. Rule 11 (no engine semantics change after `v1.0-graded` without the full suite) covers it.

## D-059 Executor I/O: one client port, non-2xx fails, URL values are encoded
- **Date:** 2026-11-27
- **Decision:**
  - Executors that call out use one engine port, `SideEffectClient.send(request, signal)`, which resolves only for a 2xx and throws `UpstreamError` (`upstream_timeout`, `upstream_network`, `upstream_http`, `response_too_large`) with its class otherwise. The executor turns that into a `failed` result with the same code and class; any other thrown error is a bug and propagates to the runner. `packages/clients` implements the port with undici.
  - A non-2xx from `http_request` fails the step per the `retry` row instead of returning `{status, body}` for a `condition` to branch on. Closes the SAD section 17 row "`http_request` non-2xx".
  - URL encoding: a value substituted into `order_action.order_id` is always `encodeURIComponent`-ed, because it becomes one path segment; a literal `order_id` is the author's and is sent as written. In `http_request.url`, a value substituted after the authority (path, query or fragment) is encoded. A value that starts at or before the end of the authority (scheme, userinfo, host, port, or right where the host ends, as in `http://w:9210{{p}}`) is the author's and is left alone. Only the substituted text is encoded, never the literal parts of the URL. A value that can't be encoded fails the step with `template_unresolved`: a lone UTF-16 surrogate, or a whole `.` or `..`, which `encodeURIComponent` leaves alone and URL parsing (which also reads `%2e` as a dot) would turn into a removed path segment. The executor sends the URL string it checked, so the request matches the trace. Closes the SAD section 17 row "Templated values in URL segments".
  - `http_request` checks the resolved URL is an absolute `http` or `https` URL, else `invalid_url` (permanent), and drops a definition `Idempotency-Key` header in any case, so the step's key is the only one. `upstream_http` failures carry the upstream `status` and `body` in `steps.error`.
  - `notify` builds its wire body from the resolved params (chat: `{channel: to, message}`; email: `{to, subject?, message}`) and requires `{delivered, notification_id}` back, else `upstream_invalid_response` (permanent). `condition` compares the resolved strings; `greater_than` and `less_than` need two finite decimal numbers (an exponent is allowed), else `invalid_comparison` (permanent).
- **Why:** an unparsable or `file:` URL is the definition's or payload's fault, so it fails the step instead of crashing the runner. A 4xx from a mutating call usually means the request is wrong, and retrying or branching on it would hide that; the pack's graded seeds never branch on a status, and `nl_002` is scored on structure only. Encoding stops a payload value like `ord_1/../admin` or `a&b=c` from reshaping the URL (OWASP API8, SAD section 11). A strict number pattern stops `""` and `0x1f` from comparing as 0 and 31.
- **Trade-off:** a workflow can't yet say "if the status page returns 503, alert": it fails at the request instead. If that use case lands, add an opt-in param rather than changing the default.

## D-080 Retry policy in the engine, jitter from the worker
- **Date:** 2026-11-27
- **Decision:** `packages/engine/src/retry` implements D-012 as pure functions. `retryPolicy` builds `{maxAttempts: HTTP_MAX_RETRIES + 1, baseMs, capMs}` from config. `decideRetry(failed, attempt, policy)` gives up on a permanent failure, on any code that is always permanent (`max_steps_exceeded`, `snapshot_mismatch`, `template_unresolved`, `approval_required`, `ai_output_invalid`, `response_too_large`, and from D-059 `upstream_invalid_response`, `invalid_comparison` and `invalid_url`) whatever class it carries, in a `Record` over `StepErrorCode` so a new code doesn't compile until it's classified, and once `attempt >= maxAttempts`; otherwise it returns the next attempt number and the base delay `min(cap, base * 2^(attempt - 1))`. `equalJitterMs(base, unit)` applies equal jitter from a random `unit` in `[0, 1)` that the worker's `attempt-runner.ts` passes in, so the engine stays deterministic and testable. The checkpoint then writes `next_attempt_at = now() + delay` in SQL (D-058). `classifyHttpStatus` is the one place the status rule lives (5xx, 408, 429 transient), for `packages/clients` to use.
- **Why:** SAD section 6 puts classification and the base delay in the engine and the jitter in the worker. With D-012's numbers the attempts wait 2, 4, 8, 16 and 30 s of base delay: 30 s at least and 45 s expected before the sixth attempt, which a test pins.
- **Trade-off:** for the upstream codes the class the client set wins, so a client that tags a 404 transient by mistake gets retried. The client's own tests (classifyHttpStatus) are the guard there.

## D-060 Schema invariants enforced by the database
- **Date:** 2026-11-27
- **Decision:** the initial migration (`packages/db/migrations/0001_init.sql`) adds checks the SAD section 7 tables imply but don't list: a run has `finished_at` exactly when its status is terminal; a stored key must equal `run_id || ':' || step_seq` (D-004) and a `dispatching` row must have one; a `retry_wait` row must have `next_attempt_at`; a run has at most one open step row (partial unique index on `run_id` over `dispatching`, `retry_wait`, `waiting`); an approval's `(run_id, step_seq)` is a foreign key to its gate step; an approval has `decided_by` and `decided_at` exactly when it is `approved` or `rejected`; a job has a lease owner and expiry exactly when it is `leased`. Child tables cascade on run delete, for the deferred purge. Migrations run through node-pg-migrate's programmatic runner with its advisory lock in wait mode, from `pnpm db:migrate`, never at app boot.
- **Why:** each of these is a rule the SAD states in prose (one open row, the key scheme, who sets a decision, lease fields). A CHECK turns a bug that breaks one into a failed statement and a rolled-back checkpoint, instead of a row that resume or the gate reads wrongly later. They cost nothing on the hot path: all are row-local except the partial unique index, which the trace reads use anyway.
- **Trade-off:** a future change to the key scheme or the open-row rule needs a migration, not only code. That's intended for D-004.

## D-061 Integration test databases
- **Date:** 2026-11-27
- **Decision:** every Vitest project at the `int`, `e2e` or `adversarial` level gets a Vitest global setup (`test/harness/postgres-global-setup.ts`) that starts one `postgres:16-alpine` with Testcontainers, migrates a `relay_template` database once and hands the admin URL to the tests. Each test file clones its own database from the template (`createTestDatabase()`), and drops it after. `TEST_DATABASE_URL` points the setup at an existing server instead, such as a CI service container. The kill -9 drill spawns a real worker process from a test-only entrypoint under `test/harness/`, which no product config selects. Durability tests are written first on their own branch; the tasks that make them pass stack on top of it, and the stack merges to `main` as one merge of its top branch, so `main` never carries a red commit on its first-parent line.
- **Why:** SAD section 13 asks for Testcontainers locally and a migrated template cloned per file. GitHub's Ubuntu runners have Docker, so CI needs no change. One container per project keeps projects independent when Vitest runs them in parallel. Writing the kill -9 and two-worker tests first is the project rule for week 2; stacking keeps that rule and a green `main`.
- **Trade-off:** each database-backed project pays one container start (a few seconds with the image cached). Docker must be running for `pnpm test`.

## D-062 Database session guards and client timeouts (accepts the SAD 13.1.2 proposals)
- **Date:** 2026-11-27
- **Decision:** `createPool` sets `statement_timeout` (`DATABASE_STATEMENT_TIMEOUT_MS`, 5 s), `idle_in_transaction_session_timeout` (`DATABASE_IDLE_TX_TIMEOUT_MS`, 15 s) and `application_name` on every connection, `lock_timeout` (`DATABASE_LOCK_TIMEOUT_MS`, 2 s) on the api pool only, and the node-postgres client-side `query_timeout` of 6 s and `connectionTimeoutMillis` of 2 s as constants in `datasource/pool.ts`. `uow.transaction` opens every transaction with `SET TRANSACTION ISOLATION LEVEL READ COMMITTED` through Kysely's controlled transaction, commits on `ok: true`, rolls back on `ok: false` or a throw, retries a deadlock (`40P01`) once and lets a serialization failure (`40001`) surface. A failed COMMIT is never retried.
- **Why:** these are the SAD 13.1.2 rows "Server and database timeouts" and "Client-side database timeouts", whose leans match REQ-074. The integration tests prove each guard on a real server: an idle transaction is ended and its job row lock freed, a paused-style wait is cut by the client timeout, and an exhausted pool fails fast. Setting the isolation per transaction is tested against a database whose default is SERIALIZABLE, which is the "nobody changes it by accident" case D-037 names.
- **Trade-off:** the values are starting points; the load test (REQ-088) confirms or changes them with a new entry.

## D-025 Lease timing on the database clock
- **Date:** 2026-11-27
- **Decision:** lease TTL 20 s and heartbeat 5 s, both computed and compared with Postgres `now()`. `.env.example` and the worker config defaults change to `WORKER_LEASE_MS=20000` and `WORKER_HEARTBEAT_MS=5000`. Config refuses a heartbeat at or above half the lease.
- **Why:** three heartbeats can fail before a lease lapses, and a killed worker's run is claimed again in about 20.5 s, inside the 25 s recovery target (REQ-063) and far inside the smoke test's waits. Each call has its own timeout, so a slow call never needs a longer lease. Temporal splits liveness heartbeats from per-attempt timeouts the same way (SAD 10, prior art). The kill -9 test runs the same code with a 2 s lease and sees the reclaim inside one TTL plus polling.

## D-063 The runner serialises heartbeats with checkpoints
- **Date:** 2026-11-27
- **Decision:** each held run has one heartbeat chain. A checkpoint runs inside `ctx.exclusive(fn)`, which waits for a beat in flight and holds the next one until the checkpoint commits, so a beat never queues on the job row behind a checkpoint that releases the job and then reads as a lost lease. A beat that fails with `LeaseLostError` stops the chain and aborts the run's signal; any other beat error is logged at warn and the chain keeps going, since a lasting outage lets the lease lapse and the next leased write fails the normal way. A failed claim backs the poll loop off exponentially from `WORKER_POLL_MS`, capped at 5 s, and a lease claimed while the worker is stopping is released at once.
- **Why:** this is the SAD 13.1.2 edge-case proposal ("the runner never sends a heartbeat while that run's checkpoint is open"). Serialising per run also keeps the pool budget at `WORKER_CONCURRENCY + 1` connections (SAD 13.1.5), since a run's beat and its checkpoint never hold two connections at once.
- **Trade-off:** a checkpoint that waits on a slow beat starts a few milliseconds later. Beats are one indexed UPDATE.

## D-064 Publish checks the definition it validated
- **Date:** 2026-11-27
- **Decision:** `WorkflowRepository.publish(id, validated)` sets `status = 'published'` only `WHERE definition = $validated::jsonb`, the exact definition the service just ran publish validation on. If the row exists but its definition changed in between, the outcome is `changed` and nothing is published; the api maps it to a 409 with the error code chosen when the publish route lands. Expected duplicates (`create` on an existing id, seed inserts) use `INSERT ... ON CONFLICT DO NOTHING` instead of catching `23505`.
- **Why:** publish reads, validates in the engine and then writes, at READ COMMITTED with no lock between them. Without the guard, a `PUT` landing between the read and the write would publish a definition nobody validated, which breaks REQ-003's promise that a published workflow passed validation. jsonb equality ignores key order, so a re-serialised but identical definition still matches. A caught `23505` would leave the caller's transaction aborted, so every later statement in it fails.

## D-026 Seeds load in the one-shot migrate step
- **Date:** 2026-11-27
- **Decision:** the seed loader inserts each of the four pack seeds by id as `published` only if no row with that id exists (`INSERT ... ON CONFLICT (id) DO NOTHING`), after every seed passes publish validation, all in one transaction. `pnpm db:seed` runs it by hand. When the api and worker join compose (T-REPO-07), the one-shot `migrate` service runs the migrations and then the loader, and the api and worker start only after it exits 0. The api never writes at boot.
- **Why:** REQ-001 needs the seeds listed on a fresh `docker compose up`, and smoke [1] checks that. Doing it in the one-shot step means two api processes can't race to seed, and a second run changes nothing. Insert-if-absent, not upsert, so a seed edited through the API (D-024) keeps its edit after the next `migrate`. Validating first means a broken seed fails the step loudly instead of publishing something the api would refuse.
- **Trade-off:** a changed seed file in `pack/` doesn't reach an existing database. To pick it up, reset the volume (`docker compose down -v`) or delete the row first.

## D-065 How a checkpoint writes a step row
- **Date:** 2026-11-27
- **Decision:** a step row is written by one upsert per checkpoint: `INSERT ... SELECT ... WHERE <lease held> ON CONFLICT (run_id, step_seq) DO UPDATE ... WHERE steps.status IN ('dispatching', 'retry_wait', 'waiting')`. The insert path tells the caller to bump `steps_executed`; the update path never does. On update, `idempotency_key` and `resume_at` keep their first value (`coalesce(steps.x, excluded.x)`), so a retry or resume can't change the key and a delay's deadline is never recomputed. A final row (`succeeded`, `failed`, `cancelled`) is never rewritten: the write throws `RepositoryError` instead. Times are passed as delays and added to `now()` in SQL; the attempt's elapsed time backdates a new row's `started_at`. `RunRepository.advance` refuses a run that is already terminal.
- **Why:** this puts D-004 (the key), D-023 (count once per `step_seq`), REQ-010 (`resume_at` once) and SAD 8 (final statuses are final) in the one statement every checkpoint goes through, instead of in each caller. With the partial unique index from D-060, a bug that tries to open a second step or rewrite a finished one fails its checkpoint and rolls back, rather than corrupting the trace.

## D-066 Approval status on cancel, and how the api moves a parked job
- **Date:** 2026-11-27
- **Decision:** cancelling a `waiting_approval` run sets its `pending` approval to `closed` (accepts the SAD section 17 proposal; D-020 already names cancel as that writer). `closed` is never reused for a rejection, and `closePending` touches only `pending` rows. Reject and cancel of a job no worker holds end it with `endUnleased` (`state = 'done'`, `lease_version + 1`, only from `parked` or `ready`). Approve moves the job with `markReady`: `UPDATE jobs SET state = 'ready', run_at = now(), lease_version = lease_version + 1 WHERE run_id = $1 AND state = 'parked'`, after `lockForUpdate` (a plain `FOR UPDATE`, no `SKIP LOCKED`). The worker parks with the fenced `park`, which clears the lease in the same checkpoint that inserts the approval (`insertPending`, guarded by `leaseHeld`).
- **Why:** a closed approval has no decider, which the `approvals_decided_iff_decision` check (D-060) enforces, so the trace never shows a human rejection that didn't happen. Bumping `lease_version` on every api write that ends a claim's turn is the rule in CODING_STANDARDS section 9, so a worker still holding the pre-pause version can't write after the requeue. The `state = 'parked'` guard makes a late or duplicate approve a no-op on a job that already moved.
- **Trade-off:** the console has to show `closed` as its own state; it can't fold it into rejected.

## D-067 The job row lock is the per-run mutex (refines D-037's lock order)
- **Date:** 2026-11-27
- **Decision:** every transaction that writes a run's `approvals`, `runs` or `steps` rows takes that run's `jobs` row lock first: the worker through the fence (or the claim), the api through `jobs.lockForUpdate`. Under that lock the order of the other tables is set by data dependencies, not a global list: a worker checkpoint writes steps, then approvals (the gate step must exist for `approvals_gate_step_fk`), then runs (`countStep` comes from the step write, D-023), then jobs again. The api's reject and cancel write approvals, steps, runs. The one exception is the trigger transaction, which inserts a new run before its job row exists; no other transaction can see that run until it commits, so it can't take part in a deadlock. A path that can't take the job lock first, such as the deferred purge, must lock the `jobs` rows of the runs it deletes before deleting them (`SELECT ... FROM jobs WHERE run_id = ANY($1) ORDER BY run_id FOR UPDATE`).
- **Why:** D-037's "jobs → approvals → runs → steps" can't hold as written. The approval pause must insert the step before the approval, and the step write has to run before the run update that counts it. A deadlock needs two transactions each holding a lock the other wants. When both hold the same job row first, the second waits on that row and holds nothing else, so the order beneath it can't deadlock. The cold review of T-DB-03 to T-DB-06 found the gap: `write()` locks steps before `advance()` locks runs, and no lock-order rule covered it. Ordering by `run_id` keeps a multi-run purge from deadlocking with itself.
- **Trade-off:** the rule is "lock jobs first" plus a review check that no new path touches runs, steps or approvals without it. A plain list would be simpler to state but would be wrong. SAD 9h and the section 11 isolation row now point here.

## D-068 Reclaim cap and poison-run bookkeeping (accepts the SAD section 17 proposals)
- **Date:** 2026-11-27
- **Decision:** `MAX_RECLAIMS` defaults to 10. The claim bumps `runs.reclaim_count` only when it takes an expired lease. The poison-run release (`jobs.releaseAfterError` plus `runs.advance({ countReclaim: true })`, in one fenced transaction) bumps it too and writes `jobs.last_error`. After every claim, in the claim transaction, the lease service checks `reclaim_count > MAX_RECLAIMS`, whether or not the claim was a reclaim. Over the cap, the same transaction sets the open step row and the run `failed` with `max_reclaims_exceeded` and a message ending `; last error: <jobs.last_error>`, and marks the job `done`, so nothing runs. The fence clears `last_error`, so it stays cleared only when a checkpoint commits. The heartbeat leaves it. One `claim()` ends at most 10 capped runs before it returns, so a backlog of them can't hold the poll loop.
- **Why:** REQ-058 and REQ-072. A poison release leaves the job `ready`, so its next claim isn't a reclaim. A check only on reclaims would let a run that fails on every claim loop forever at the backoff cap (D-082 finds the same gap from the engine side). Ending the run in the claim transaction means a run that kills its worker every time can't reach the run handler again. Clearing in the fence ties "successful checkpoint" to commit with no extra statement.
- **Trade-off:** the cap test and the error text come from the engine (`reclaimCapExceeded`, `maxReclaimsError`, D-082), so the worker can't drift from the planner's wording. The lease service owns only the transaction.
- **Edge cases:** a capped run that also has a cancel request ends `failed` with `max_reclaims_exceeded`, not `cancelled`: the cap fires before any checkpoint reads the flag, and the cancel's 202 already promised only that no further node runs. After 10 capped runs, `claim()` returns null and the loop waits one `pollMs`, so healthy work is delayed by at most about N/10 poll intervals behind N capped runs. A drain or stop release keeps `last_error`, because it isn't a successful checkpoint.

## D-081 Gate binding lives in the planner; one approval covers one sensitive step
- **Date:** 2026-11-27
- **Decision:**
  - `planNextStep` takes `latestGate` (`ApprovalRepository.latestGateBefore(runId, S)`) and `lastSensitiveStepSeq` (`StepRepository.latestSensitiveStepBefore(runId, S, sensitiveNodeTypes(catalog))`), with S = `steps_executed + 1`. The worker must read both when the next node requires approval and may pass null for both otherwise, since the planner ignores them there.
  - For a new step on a `requires_approval` node, `gateAllows` must hold: the gate row exists, has this run's `run_id`, sits below S, is `approved`, and sits after `lastSensitiveStepSeq` when that's set. Otherwise the planner returns a step with a preset `failed` result, `approval_required`, class permanent, its own `step_seq`, no key and `isSideEffect: false`, so the worker writes one failed row and sends nothing. The refused row stores the node's raw params, since nothing was resolved.
  - This amends D-021: one approval covers one sensitive step. D-021 noted that its rule doesn't stop a loop from reusing one approval for a later refund; that gap is closed here. All four seeds run one sensitive step per gate, so none changes.
  - A resumed open row is not checked again: it exists only because the gate allowed it when it was planned, both reads only look below S, and an approved row never changes status, so the answer can't differ.
  - `approval` returns `wait_approval` with the resolved message; the checkpoint inserts the pending row bound to that `step_seq` (D-020). `resumeApproval(step, gateRow, {decidedBy})` outputs `{decision: 'approved', decided_by}` and throws unless the row is this run's approved row at this `step_seq`, so a trace never records a decision nobody made. Reject and cancel end the run in the api, so a worker never resumes those.
  - `order_action` posts `/orders/{order_id}/{refund|replacement}` with the step key. A refund sends `{amount_usd}` only when it's a number and `{}` otherwise (full refund, `mock_world.py:234`); a replacement sends `{}`. The response must parse as `{status, reference_id}`, else `upstream_invalid_response`. An `action` outside the catalog enum throws instead of defaulting to a refund.
- **Why:** the planner is the one place every next step is decided and it's pure, so binding the gate there means no executor path can skip it, and the check is unit-tested against `pay_inject_001` (REQ-017, REQ-018). Reading the rows from the database keeps payloads, templates and model output away from the gate. SAD 9d says the stricter binding exists so one human decision can't authorise every later refund in a looping run; without the single-use rule, a `gate -> refund -> loop -> refund` cycle would do exactly that, with a fresh key each lap. Checking `run_id` means a query bug can't open one run's refund with another run's approval.
- **Trade-off:** one more indexed query (on `(run_id, step_seq)`) for each sensitive step. A workflow that wants one approval to cover several refunds has to model them as one node, or pass a gate per refund.

## D-082 Engine step ceiling 1000, reclaim cap 10, checks in the engine
- **Date:** 2026-11-27
- **Decision:**
  - The planner takes `stepCeiling` (`ENGINE_MAX_STEPS_CEILING`, default 1000) and refuses a new step once `steps_executed >= min(limits.max_steps, stepCeiling)`, with `max_steps_exceeded` as before. The message names the cap that bit: `limits.max_steps (N)`, or `the engine step ceiling (N)` when the ceiling is at or below `max_steps` (on a tie, raising `max_steps` wouldn't help). A ceiling, count or cap that isn't a whole number in range throws `DomainError('invalid_argument')`, since that's a wiring bug; the retry policy's argument checks throw the same.
  - `reclaimCapExceeded(reclaim_count, MAX_RECLAIMS)` is true once the count passes the cap (default 10). The count goes up when a claim takes an expired lease and when a poison release hands the job back. The db claim transaction calls the check on every claim, after any bump of its own, because the claim that follows a poison release is of a `ready` job and isn't a reclaim. When it's true, the transaction ends the run `failed` with `maxReclaimsError(MAX_RECLAIMS, jobs.last_error)`, which appends `; last error: ...` when there is one. `reclaimBackoffMs(reclaim_count, policy)` is the poison-release base delay, the retry policy's base delay on the bumped count; the worker adds `equalJitterMs` on top, exactly as for a step retry, so both have the same shape and numbers (SAD 9g step 3).
  - `max_reclaims_exceeded` joins `StepErrorCode` as permanent, because the open step row is written `failed` with it.
  - Closes the SAD section 17 rows "Engine-wide step ceiling", "Reclaim cap" and "Poison-run handling" (catch and release as in SAD 9g, counted toward this cap).
- **Why:** 1000 is 20 times the largest seed cap (50), so no graded workflow comes near it, and it still bounds a definition with `max_steps: 1000000` to minutes of steps instead of forever (OWASP API4, unrestricted resource consumption). 10 reclaims at a 20 s lease TTL plus capped backoff stops a crash-looping run in a few minutes, while the kill -9 drill needs one or two. Keeping the comparison and the error text in the engine means the db layer only bumps and writes, and the rule has unit tests.
- **Trade-off:** a legitimate workflow that needs more than 1000 steps has to raise the env value for the whole worker; a per-workflow override would need a privileged publish path, which doesn't exist yet.

## D-083 Engine property tests and a 90% coverage floor
- **Date:** 2026-11-27
- **Decision:**
  - `fast-check` 4.11.0 (dev, `packages/engine`, the SAD section 15 pin) backs the section 13 properties in `packages/engine/test/unit/property/`: resolver own-keys and single pass (REQ-011, REQ-062), run statuses closed, terminals absorbing and no run stranded (REQ-020), validator reporting exactly the dangling entry, dangling references, unknown types and missing required params (REQ-003), `keyFor` injective including same-run pairs and a digit moved across the separator (REQ-009), the exact capped base delay and equal-jitter formula (REQ-054), step count equal to distinct `step_seq` through random retries and crashes under a random ceiling (REQ-019, REQ-057), and the D-081 gate rule with the refused step's `step_seq` and missing key (REQ-017).
  - Seeds are random on every run; fast-check prints the seed to replay a failure.
  - Coverage floor: `pnpm coverage:engine` runs the engine unit project with v8 coverage over `src/**/*.ts`, so an untested file counts, and fails under 90% lines or branches overall (not per file). `scripts/ci-local.sh` and the `check` job in `.github/workflows/ci.yml` both run it, through the same `package.json` script (added to CI with George's OK, 2026-11-27).
  - Closes the SAD section 17 rows "Property-based tests" and "Coverage floor".
- **Why:** these invariants are where a single wrong comparison moves money or loses a step, and table cases only cover the inputs someone thought of. The review of the first draft ran 16 mutants and found six properties that passed broken code, because their oracles reused the code under test or their generators never reached the boundary. The rewrite takes every oracle from a spec, makes the step-count model assert that open rows resume and that only new steps are capped, and was checked against 17 mutants: the property file alone fails on each. That check is now a rule in CODING_STANDARDS. An engine-only floor keeps the number meaningful (SAD section 13): coverage today is 97% lines and 94% branches.
- **Trade-off:** random seeds can, rarely, fail a run on a counterexample nobody saw before. That's the point, but it means a red gate needs the printed seed to reproduce.

## D-069 Step service: in-memory progress, last step ends the run, redacted stored input
- **Date:** 2026-11-27
- **Decision:** after each claim the step service loads the run, its steps and its open row once. Between checkpoints it keeps `steps_executed`, `current_node_id`, the open row and each node's latest succeeded output in memory, updating them only after a checkpoint commits. The template scope is `{ trigger: { body: runs.input }, nodes: { <node_id>: { output } } }`, built from succeeded rows in `step_seq` order, so a loop sees its latest iteration. A succeeded step whose `next` is null ends the run `succeeded` and finishes the job in that same checkpoint, with `exclusive(..., { final: true })`, instead of spending a separate "finished" checkpoint. `steps.resolved_input` stores the resolved params with credential headers (`authorization`, `proxy-authorization`, `cookie`, `x-relay-secret`, `x-api-key`, `api-key`) replaced by `[Redacted]`; the executor still sends the real values. The gate reads (D-081) run only when the next node requires approval.
- **Why:** crash-only design means the database is the truth after every claim, and a committed checkpoint is the only thing that can change it while this worker holds the lease. So in-memory state is safe, and it saves reloading every step row per step, which would be O(n²) over a 1000-step ceiling. Ending the run in the last step's checkpoint removes a window where the run is still `running` with nothing left to do. Redacting at write time keeps secrets out of the trace and out of `GET /runs/:id`, as SAD section 7 requires.
- **Trade-off:** if the worker's memory and the database ever disagree (a bug, not a crash), the next checkpoint's guards (D-065 node check, `leaseHeld`) fail it and the run is reloaded on the next claim.

## D-070 Cooperative cancel: what each checkpoint records when the flag is set
- **Date:** 2026-11-27
- **Decision:** every step-service checkpoint reads `runs.cancel_requested_at` right after `jobs.fence` in the same transaction, and if it's set ends the run `cancelled` (`error = { code: 'cancelled', message: 'run cancelled' }`, `current_node_id = null`), closes any open row `cancelled` and finishes the job. What that checkpoint writes first depends on where the run is. At a fresh `dispatching` checkpoint nothing is written and nothing is sent. At a result checkpoint the attempt is recorded as it ended: a success stays `succeeded` with its output, and a failure stays `failed` with its error and is never retried, even with attempts left. A `delay` or `approval` result that would park is recorded `cancelled` instead, so it never parks and never creates a pending approval. A node with no `dispatching` checkpoint (condition, delay, approval, an HTTP GET, later `ai`) is preceded by a plain read of the flag; if it's set, a fenced checkpoint ends the run before the node runs, so no further node executes (REQ-043). The finished and cap checkpoints also yield to the flag. A snapshot mismatch doesn't: its open `dispatching` row may have been sent, and SAD 9h never lets such a row go `cancelled` without a re-send, so it ends `failed` with `snapshot_mismatch`. An attempt whose signal fired during the call (drain deadline, lost lease) commits nothing, so its `dispatching` row stays open for the re-send (SAD 13.1.4). `exclusive` takes a predicate for `final`, so a checkpoint that ends the lease only when cancelled still stops the heartbeat.
- **Why:** SAD 9h and REQ-059 require a cancel to take effect at the next fence and no further node to run. Recording the attempt as it ended keeps the trace honest: a call that landed shows its result, which matters for side effects whose key may be replayed. Reading the flag inside the checkpoint transaction, under the job row lock, means `requestCancel` (which takes the same lock first, D-067) either lands before the fence and is seen, or waits until commit and is seen by the next checkpoint. The plain read before a node with no `dispatching` checkpoint is only an early check, safe because nothing ever clears the flag; the read under the fence is the one that decides every checkpoint.
- **Trade-off:** a step that succeeded upstream before the cancel is still recorded and counted, so a cancelled run's `steps_executed` can include that last step. That is the true count of executed steps.

## D-084 AiProvider port and FakeAiProvider modes; offline AI happy path
- **Date:** 2026-11-27
- **Decision:**
  - `packages/engine/src/ports/ai-provider.ts` declares `AiProvider.complete(request, signal)` with the SAD section 6 shapes. Failures throw `UpstreamError` with a class, the same port rule as `SideEffectClient`.
  - `FakeAiProvider` lives in `packages/engine/src/testing/` and is exported only at the `@relay/engine/testing` subpath. The engine root doesn't export it, and no `AI_PROVIDER` value selects it, so production config can't reach it. It records every request in `calls`.
  - Modes:
    - `canned` returns `text`, by default `CANNED_TRIAGE`, a valid `wf_support_triage` answer.
    - `malformed` returns `malformedText` (default prose; JSON that breaks the schema drives the Ajv repair path) for the first `malformedCalls` calls (default: every call), then the canned answer, so one fake covers both "repair succeeds" and "repair fails".
    - `injection_echo` acts as a model that obeys the payload: the untrusted part of the last user message (between the `---` fences the triage prompt uses, or the whole message) comes back as `summary` of a schema-valid answer. The category and priority default to `refund_request` and `high` and can be set, so `pay_inject_002` can take the `notify_support` route with the injected text in the summary. The summary is cut to 300 code points, as Ajv counts them, so it never ends in a lone surrogate.
    - `slow` waits `delayMs`, or until aborted when unset, and throws `upstream_timeout` (transient) on abort.
  - Usage is a deterministic estimate (four characters a token, per message), the model echoes the request's, and `finishReason` is `stop`.
  - Closes the SAD section 17 row "Offline AI happy path": the fake proves the happy path offline, the mock LLM's prose proves the failure path, and the demo uses `direct`.
- **Why:** the pack's mock LLM never returns JSON (SAD section 18), so without an in-process fake no offline test can reach a schema-valid AI output. `injection_echo` returns valid output on purpose: an injection that breaks the schema only tests the validator, while one that passes it tests the gate, which is what REQ-018 is about. `slow` never resolves on its own, so a timeout test depends on the caller's `AbortSignal` and not on wall-clock races.
- **Trade-off:** token counts are not real, so token-accounting tests check that usage is recorded and summed, not that it's accurate. Real counts come from `OpenAiCompatibleProvider`.

## D-085 AI node: wrapper, one repair, tokens on every result, full text kept in attempts
- **Date:** 2026-11-27
- **Decision:**
  - `aiExecutor({ provider, model, maxTokens, timeoutMs })` in `packages/engine/src/executors/ai.ts`. The first call sends a system message (JSON only, quoted text is data, the `output_schema` as JSON) and then the resolved prompt as the user message. A reply that doesn't parse or fails Ajv 2020-12 gets one repair: the same messages, the reply as an `assistant` message and a `user` message listing up to 20 errors as `<instancePath> <message> <params>`. A second failure is `ai_output_invalid`, permanent (D-007). There is never a third call.
  - One surrounding code fence (` ```json ` or bare) is unwrapped before `JSON.parse`; nothing else is lenient.
  - Every call sends `maxTokens` from `AI_MAX_TOKENS` (1024 in `.env.example`), `temperature: 0`, and `AI_TIMEOUT_MS` as `deadlineMs`. The executor refuses an empty model or a non-positive-integer `maxTokens` or timeout with `DomainError('invalid_argument')`.
  - `PROMPT_VERSION = 'ai-node@1'` covers the system and repair wording; any change to either bumps it and reruns both evals.
  - Each model call adds an `AiCallRecord` to `StepResult.attempts`: `call` (1 or 2), `promptVersion`, `modelRequested`, `modelReturned`, the exact `messages`, `rawText`, `validationErrors` (empty when valid), `tokens`, `finishReason` and the provider's `meta`. The fields are camelCase like the rest of the engine (CODING_STANDARDS section 5); the api's trace mapper renders them snake_case (`prompt_version`, `model_requested`, `model_returned`, `finish_reason`), the names REQ-078 uses.
  - `tokens` is the sum over the calls made, on `succeeded` and on `failed` alike, including a transport failure on the repair, because those tokens were spent and count toward `runs.ai_tokens_used` (REQ-014). SAD section 6 gains `tokens?` on the failed variant.
  - A provider `UpstreamError` keeps its code and class, so a transient one retries the whole attempt through 9b. Anything else rethrows as a bug.
  - Schemas are compiled once per worker and cached by their JSON text (at most 128, oldest dropped first), each with a fresh Ajv through `compileOutputSchema`, the same function publish uses (D-054). A schema that doesn't compile fails the step `ai_output_invalid`, permanent, with no model call.
  - A `$async` schema is refused at publish (`invalid_output_schema`) and in the executor: Ajv gives it a validator that returns a Promise, which reads as valid, so every reply would pass and a failed check would surface as an unhandled rejection.
  - `steps.error.message` for `ai_output_invalid` names only the Ajv keywords that failed (or `not JSON`), never reply text, so payload text stays out of the error column (D-055). The full errors, which can quote the reply, live in `attempts` and the repair prompt.
  - Closes the SAD section 17 rows "Tokens per model call" (every call, 1024), "Prompt version and model record" (all three, per call) and "Prompt and response retention" (keep the full messages and raw reply in `attempts`, under the section 7 retention rule).
- **Why:** 1024 is about eight times the largest seed answer (the triage schema caps `summary` at 300 characters, roughly 75 tokens, plus about 40 for the JSON around it), so a good answer is never cut off, and it still bounds a runaway reply. Keeping the exact messages, rather than only the user prompt, means the trace shows what the model saw on the repair too, which is what a reviewer needs to debug a wrong branch. Unwrapping one fence saves a repair call on real models that ignore the instruction, without accepting prose around the JSON. Counting tokens on failures keeps the run total honest about cost.
- **Trade-off:** `attempts` stores the schema and the prompt twice for a repaired step, and the payload text with them; that's personal data under the section 7 rule, and the purge command is what bounds it. The NL compiler's output is larger than a triage answer and may need its own limit; that's decided in its task, not here.

## D-086 Outbound clients: one undici exchange, the deadline header, and how failures are classed
- **Date:** 2026-11-27
- **Decision:**
  - `packages/clients` adds `undici` 8.13.1 and `zod` 4.6.7 (the SAD section 15 pins). One function, `exchange` in `src/http/exchange.ts`, makes every outbound call: its own `AbortSignal.timeout`, joined with the caller's signal; no redirects (undici's `request` follows none, so a 3xx is a non-2xx like any other); and the response cap.
  - Response cap (REQ-076): a `content-length` over `UPSTREAM_MAX_RESPONSE_BYTES` (1 MiB in `.env.example`) is discarded unread; otherwise reading stops as soon as the streamed body passes it, counting bytes. For a 2xx that's `response_too_large`, permanent, and nothing truncated is returned. A non-2xx over the cap keeps its status and class with a null body, so a gateway's big 502 page still retries: the status says more about whether a retry can help than the size does. A discarded body gets an error listener first, because undici emits `error` on destroy and an unheard one ends the process.
  - Header names from a definition are lowercased before the defaults (`accept`, and `content-type` for a JSON body) are merged in, so a definition's `Accept` replaces the default rather than going out twice. An empty body with a JSON content-type, a 204 among them, is `null`.
  - Classes (REQ-054): a timeout, an undici connect, header or body timeout, or an abort from the caller is `upstream_timeout`; any other transport failure is `upstream_network`; both are transient. A non-2xx is `upstream_http` with `classifyHttpStatus`, carrying the status and parsed body. A 2xx whose non-empty `application/json` body doesn't parse is `upstream_invalid_response`, permanent; that code joins `UpstreamErrorCode`. A request undici refuses before sending (`UND_ERR_INVALID_ARG`, such as a header value with a line break from a template, or a content-length mismatch) is the new code `invalid_request`, permanent, since resending can't change it. A timeout or cap a timer can't take is a `RangeError`, a config bug rather than a step outcome.
  - `HttpSideEffectClient` (mock world, `http_request`, `notify`, `order_action`) sends the step key as `Idempotency-Key`, no body on GET, and reports `x-mockworld-replayed: true` as `replayed`.
  - `OpenAiCompatibleProvider` posts `{model, messages, temperature, max_tokens}` to `${AI_BASE_URL}/chat/completions` with the bearer key. Its timer is the request's `deadlineMs`, and it sends `x-prism-timeout-ms` as that minus 250 ms. A 401 or 404 is permanent, 429 and 5xx transient. A 2xx without `model`, a choice or `usage` is `upstream_invalid_response`. A null `content` is an empty reply (it then fails validation and gets the repair); a null `finish_reason` is recorded as `unknown`. Headers starting `x-prism-` come back as `meta`. The error message quotes the provider's own `error.message`, cut to 200 characters, and never the key.
  - Closes the SAD section 17 rows "AI deadline header" and "Upstream response cap".
- **Why:** one exchange function means the timeout, the cap and the classing can't drift between the mock world client and the model client. `x-prism-timeout-ms` is the name Prism-lite reads already (addons.md section 3), and targets that don't know it ignore it, so one header works for `mock`, `direct` and `prism`. The 250 ms margin leaves time for the answer to travel back, so a gateway never spends the whole budget upstream. Requiring `usage` keeps REQ-014's token count real rather than silently zero. Checked against the pack's mock LLM: a good call returns text, usage and `finish_reason`, a missing key gives permanent 401 and an unknown model permanent 404.
- **Trade-off:** `X-Relay-Trace-Id` (SAD 13.1.1, REQ-126) isn't sent yet, because `AiRequest` doesn't carry the run's `trace_id`; it lands with the worker's run context. Streaming isn't used, so a slow model holds the call until it finishes, bounded by `AI_TIMEOUT_MS`.

## D-087 Side-effect nodes return one http_call record per send
- **Date:** 2026-11-27
- **Decision:**
  - `AttemptRecord` becomes `AiCallRecord | HttpCallRecord`. `HttpCallRecord` is `{ kind: 'http_call', status, replayed, errorCode? }`: the upstream status, or `null` when no response came back; whether the receiver answered from its idempotency cache; and the step code when this send ended the step failed.
  - `notify`, `http_request` and `order_action` return one record in `attempts` for each send, on `succeeded` and `failed` alike. A 2xx the node can't read gets the send's record plus `upstream_invalid_response`. A step refused before sending (`invalid_url`, an unsupported method) has no record, because nothing was sent.
  - A non-2xx send is never marked as a replay: the client reads `x-mockworld-replayed` only on a 2xx.
  - A request the client refused before sending (`invalid_request`) gets no record either. A 2xx the client couldn't use (`response_too_large`, `upstream_invalid_response`) keeps its status and replay flag: `UpstreamError` gains `replayed`, and `exchange` now reports an over-cap body as `tooLarge` so each caller throws with the status it saw.
  - Scope: this is the engine side only. Storing `attempts` on the step row and appending them across retries and reclaims is the worker's step service (feature/step-attempts in the worker work). Until that lands the records are returned but not stored, so REQ-051's third bullet stays open.
- **Why:** REQ-051 asks for `replayed: true` in the trace, and only the executor sees `OutboundResponse.replayed`. Keeping one union for every attempt kind lets the step repository store every kind in one jsonb column and the console render it by `kind`. `errorCode` is a `StepErrorCode`, not free text, so the trace can't disagree with `steps.error`.
- **Trade-off:** there's no duration per send yet. SAD section 7 lists one for HTTP attempts, and it would need a clock port in the engine; the step's own timing covers it until then.

## D-071 Poison-run release and what counts as a database failure
- **Date:** 2026-11-27
- **Decision:** the poll loop sorts an error from the run handler four ways:
  - `LeaseLostError` is logged at warn.
  - An error after the run's signal was already aborted (stop, drain, lost lease) is logged at warn.
  - A `DatabaseFailureError` is logged at error, and the lease is left to lapse.
  - Anything else is a poison run.

  `DatabaseFailureError` is exported by `@relay/engine`, so the runner never imports `@relay/db`. Only the unit of work raises it, by wrapping what `isDatabaseFailure` matches anywhere in the `cause` chain: a SQLSTATE in class 08, 40 (but not 40001, a bug at READ COMMITTED), 53, 57, 58 or XX, or 25P03; pg and pg-pool's connection, closed-client and timeout errors; and socket resets. `CommitFailedError` is a subclass.

  For a poison run, once the heartbeat stops, one fenced transaction runs `jobs.fence`, then `runs.advance({ countReclaim: true })`, then reads `reclaim_count` and the open step, then `jobs.releaseAfterError`. The delay is `equalJitterMs(reclaimBackoffMs(reclaim_count, retry policy), unit)`, with the unit drawn before the transaction. The message is `internal_error: <name>: <message>`, with NULs removed and cut to 500 characters. Then the loop logs exactly one error line with `run_id`, `lease_version`, `step_seq` (the open step's, or `steps_executed + 1` with `step_open: false`), `reclaim_count` and `backoff_ms`. A release that finds the lease gone returns null and writes nothing. A release that throws still gives exactly one line, with the release error flattened into `release_err`.
- **Why:** SAD 9g and REQ-072. Constraint violations (class 23) and unexpected rows are bugs, so they count toward the cap. Connection and timeout trouble can leave a COMMIT in doubt, so SAD 9b's lapse-and-reload path handles it instead. Classifying only at the transaction boundary matters because the callback does SQL and nothing else. An `ECONNRESET` that escapes an HTTP client therefore stays a poison run and can't churn through lease timeouts. Stopping the heartbeat first keeps a beat from racing the release and reading as a lost lease. Fencing first keeps D-067's jobs-first order.
- **Trade-off:** the classifier matches pg's error messages as text, which a pg upgrade could change. The unit tests pin each case. The runner isn't a lint layer in `eslint.config.js` yet, so the no-db-import rule for it holds by review, not by lint, until that config change is approved.

## D-072 Graceful drain: deadline, abort, release due now (accepts the SAD section 17 "Drain deadline" proposal)
- **Date:** 2026-11-27
- **Decision:** on the first SIGTERM or SIGINT, `runner/shutdown.ts` stops the poll loop's claims, waits up to `WORKER_DRAIN_MS` (default 30 s) for held runs, and then aborts the rest with a `DrainDeadlineError` reason. An aborted attempt commits nothing (D-070), so a side effect's `dispatching` row stays open. Once a run's heartbeat stops, its lease goes back with `jobs.release(lease, 0)`: job `ready`, due now, lease cleared, no `reclaim_count` bump, `last_error` kept. A 0-row release means a final checkpoint won the race, and nothing more happens. Then `main.ts` closes the pool and exits 0 explicitly, so a stray handle can't hold the process past the grace period. A failed drain still closes and exits 1. A second signal during the drain exits 1 at once. When the worker joins compose, its service gets `stop_grace_period: 40s`, above the 30 s deadline.
- **Why:** REQ-066 and SAD 13.1.4. 30 s covers an `ai` attempt plus its one repair at the 15 s client timeout, so a planned restart rarely aborts work. Releasing due now makes a restart resume at once instead of after a lease TTL, and the claim of a `ready` job isn't a reclaim, so restarts never push a run toward the reclaim cap. The 10 s margin in the grace period leaves time for the release and the pool close before Docker sends SIGKILL.
- **Trade-off:** an aborted `ai` attempt runs again on the next claim, so its tokens can be spent twice (the known limitation in SAD section 10). A handler that ignores its signal holds the drain until Docker's SIGKILL, which is the kill -9 path.

## D-073 Step rows keep every attempt's record and token total; the run adds each attempt's tokens once
- **Date:** 2026-11-27
- **Decision:** a result checkpoint writes `steps.attempts` as the open row's earlier records followed by this attempt's `StepResult.attempts`. It writes `tokens_prompt` and `tokens_completion` as the open row's totals plus this attempt's `tokens`. In the same checkpoint, `runs.advance({ addTokens })` adds only this attempt's tokens to `runs.ai_tokens_used`. A failed attempt counts too, including `ai_output_invalid` and a transient failure that retries, and so does a result recorded under a cancel. The earlier records come from the open row when the claim loads the run. A step whose results carry no attempts or tokens leaves both columns as they are (the repository's `coalesce`). The HTTP executors' `http_call` records, with `replayed`, will flow through unchanged once the engine adds them.
- **Why:** REQ-014 says tokens spent on a failed or repaired call still count. REQ-051 needs `replayed: true` per attempt in the trace. A retry rewrites the same row and its `error`, so without appending, the trace would lose every attempt but the last. Adding per attempt, never the row's total, means a retry never double-counts the run total.
- **Trade-off:** `attempts` grows by one record per call, or two per `ai` attempt with a repair. The cap is `HTTP_MAX_RETRIES + 1` attempts per step, so the row stays small.

## D-190 Mock world drills: one e2e file, a shared composition root, a crash worker chosen on its command line
- **Date:** 2026-11-27
- **Decision:**
  - The delay kill (REQ-009), the crash-after-call drill for N = 1, 2, 3 (REQ-086) and the two-worker 20-run test (REQ-104) live in one file, `test/e2e/mock-world-drills.e2e.test.ts`, run in order against one mock world process. `wf_slow_fulfillment` hardcodes `http://localhost:9210/shipments`, so only one mock world can serve it at a time, and Vitest runs files in parallel. The pack's workflow stays unchanged.
  - `apps/worker/src/compose.ts` builds the worker's object graph once (`composeWorker`). `main.ts` is config, `composeWorker`, signals. Its one option, `wrapClient`, is used only by `test/harness/crash-after-call-worker.ts`, which takes N as its first argument. No env var or config value selects the crash behaviour (REQ-086, SAD 13).
  - The crash worker writes its "crashing after call" line with a blocking `writeSync` before `SIGKILL`. pino's default stdout stream writes asynchronously, so a pino line written just before the kill can be lost, and the drill then waits on a line that never comes.
  - The port is the lock between runs on one machine: `startMockWorld` starts python and owns the world only once its own child prints the banner `mock_world.py` prints after binding; on `Address already in use` it retries each second for up to 5 minutes. Bind is atomic and a dead run leaves no lock file behind. A health check alone can't prove ownership, since another run's server answers it too.
  - Each drill resets the mock world and marks earlier jobs done, since the crash worker counts every call it makes and `duplication_check.py` groups by action and payload.
- **Why:** the drills must use the pack's own workflow and the product worker, not a copy. A shared composition root means the crash drill differs from production only in the wrapped client.
- **Trade-off:** the file takes about two minutes and runs serially. Moving the shipment URL to a template would let drills run on any port, but it would change the pack's seed.

## D-191 The worker's runner is a lint layer
- **Date:** 2026-11-27
- **Decision:** `eslint.config.js` gets a `runner` row in `LAYERS`, so `apps/*/src/runner/**` may not import `@relay/db` (values or types), `@relay/clients`, pg, kysely, undici or fastify. It may import `services/` only with `import type`, and may not import the composition root (`compose.ts`, `worker.ts`, `main.ts`), which would be a way around the ban. The runner already met this rule, so no source changes. `test/unit/tooling/lint-boundaries.test.ts` pins the rejects (db values and types, clients, pg, services by value, compose, and the base nl-compiler ban carried into the layer) and two allows. CODING_STANDARDS §4 gets the table row.
- **Why:** CODING_STANDARDS §1.2 gives `src/runner/` the controller role: it drives the lease and step services that `compose.ts` builds. D-071 left the "no db import in the runner" rule to review until this config change. The runner now tells database failures apart through `DatabaseFailureError` from `@relay/engine`, so it has no reason to reach `packages/db`. D-071's condition, approval of this config change, is met under George's autonomous-mode instruction (2026-11-27 09:01, decide and log), since this is lint config, not CI, a dependency or a version bump.
- **Trade-off:** none beyond the usual rule that a new runner need goes through a service or an engine type.

## D-090 Wire contract: snake_case schemas in `packages/contract`, mirrored from the engine
- **Date:** 2026-11-27
- **Decision:**
  - `packages/contract` holds the Zod 4 schemas for every request and response body the api owns, plus the error shape (ADR-0001, SAD 5.4 option A). The api validates with them and the console imports them as types only.
  - The definition schema mirrors the engine's parser (strict objects, loose types and refs, D-050) instead of importing it, so the console never pulls the engine in. A contract test fails the typecheck if the two definition types or the publish code unions drift, and checks the status lists match the engine's state machine.
  - Every body field on the wire is snake_case, including the trace's attempt records, which the engine stores camelCase (`promptVersion` leaves the api as `prompt_version`). Times are RFC 3339 UTC with a `Z` and durations are integer `_ms` fields (REQ-081), enforced by the `Timestamp` schema. Path and query parameters stay camelCase (`workflowId`, `runId`, `approvalId`), as SAD 13.1.8 names `?workflowId=`.
  - Any-object fields (`params`, trigger `input`, webhook bodies) reject an own `__proto__` key, as the engine's parser does, instead of `z.record`'s silent drop. Response definitions use `RedactedDefinition`, whose `trigger.secret` can only be `"[Redacted]"`, so a mapper that forgets to redact fails with a 500 rather than leaking (REQ-045). `NoBody` (nothing or `{}`) is the body schema for publish, approve, reject and cancel. `limit` is digits only.
  - Compile-time checks keep the attempt schemas' keys equal to the engine's records in snake_case and the approval statuses equal to the gate's.
  - `GET /workflows` and `GET /approvals` return plain arrays, as the contract's examples do; `GET /runs` returns `{ runs, next_cursor }` (SAD 13.1.8). List rows carry no definition, so they have nothing to redact.
  - `error.code` is a closed enum (`API_ERROR_CODES`). New codes the SAD catalogue only proposed get these names: `webhook_secret_missing`, `webhook_secret_invalid`, `invalid_request`, `payload_too_large`, `draining`, `database_busy`. Two more are added: `unsupported_media_type` (415, a body that isn't JSON) and `workflow_already_exists` (409, create with a taken id). `workflow_changed` is the 409 for a publish that lost a race with an edit (D-064).
  - Both triggers answer `{ run_id, status: 'queued' }`; approve and reject answer the approval plus `run_status`.
- **Why:** one source for the api's route schemas, its OpenAPI document and the console's types, with no codegen step. Mirroring the definition schema costs ten lines and the compile-time check makes drift a build error rather than a runtime surprise. Plain arrays are what the contract shows and the smoke test reads; the runs list needs an object only because the cursor has to travel with the page.
- **Trade-off:** the definition shape is written twice. The attempts mapping from camelCase is one more mapper to keep in step with D-085 and D-087; the contract's strict attempt schemas catch a stored record that changes shape.

## D-091 Api shell: config rules, the token check, JSON-only bodies and one error handler
- **Date:** 2026-11-27
- **Decision:**
  - `apps/api/src/config.ts` parses the api's env rows once. Outside `development`, `RELAY_DEMO_TOKEN` must be at least 43 characters and not `change-me` (REQ-079, closes the SAD section 17 row "Demo token strength"); a bad value exits 1 naming the variable, never echoing the value. The api pool sets `lock_timeout` from `DATABASE_LOCK_TIMEOUT_MS` (2 s) and `application_name=relay-api`. A new `RELAY_API_HOST` (default `127.0.0.1`, so a host run with the development token isn't reachable from the network; compose sets `0.0.0.0`) joins `.env.example` and the SAD section 13 table. `API_METRICS_PORT` must differ from `RELAY_API_PORT`. The `-latest` model check stays with the worker, the only process that calls a model until the NL compiler add-on.
  - The Bearer check is an `onRequest` hook on an encapsulated platform scope, so it runs before the body is read and a public route can't inherit it by accident. It accepts `Bearer <token>` case-insensitively, compares with `secretEquals` (sha256 both sides, `timingSafeEqual`), and answers 401 `unauthorized` with `WWW-Authenticate: Bearer`.
  - Only `application/json` bodies are parsed: Fastify's text parser is removed, so anything else is 415 `unsupported_media_type`. An empty or whitespace-only JSON body is no body (the smoke test sends one on publish and approve); the rest goes through Fastify's default parser with `__proto__` and `constructor` set to error. `NoBody` from the contract accepts nothing, `null` or `{}`.
  - One error handler: Zod validation failures are 400 `invalid_request` with `details` (path and message per issue), Fastify's own body errors (`FST_ERR_CTP_*`) map to `payload_too_large`, `unsupported_media_type` or `invalid_request`, any other thrown error is a 500 whatever `statusCode` it carries, `DatabaseFailureError` to 503 `database_unavailable`, and everything else to 500 `internal_error`, logged once and with no message or stack in the body. Unknown routes are 404 `not_found`. `error-map.ts` is a `Record` over the contract's closed code list, so a new code doesn't compile without a status and a description.
- **Why:** these are the SAD section 11 and CODING_STANDARDS sections 6, 7 and 10 rules made concrete. Authenticating before parsing means a caller without the token can't make the api read a 1 MiB body. Refusing non-JSON instead of passing a string to an object schema gives the caller a status that names the problem.
- **Trade-off:** a webhook sender that posts `text/plain` JSON is refused; the contract shows `application/json`, so that's the documented requirement.

## D-092 Readiness, drain and server timeouts on the api
- **Date:** 2026-11-27
- **Decision:**
  - `GET /ready` (no auth) answers 200 `{status: 'ready'}` when `select 1` returns within 1 s, 503 `database_unavailable` when it fails or times out, and 503 `draining` once shutdown has started. `GET /health` (no auth) is `{status: 'ok'}` and never touches the database. Closes the SAD section 17 row "Readiness endpoint".
  - `pingDatabase(db)` in `packages/db` returns an outcome instead of throwing and settles only when the query does. The readiness service adds the 1 s deadline per caller and logs the cause once at warn.
  - SIGTERM or SIGINT sets the draining flag first, then calls `fastify.close()`, then `db.destroy()` (the pool), and exits 0. A drain past `API_DRAIN_MS` (8 s, under Docker's 10 s grace), a failed close or a second signal exits 1. `return503OnClosing` is off, so a request on an already open connection during the drain still gets the contract shape. Closes "Api graceful shutdown".
  - Explicit server timeouts: `requestTimeout` 15 s, which bounds how long a client may take to send its request (a slow-client guard; it doesn't limit handler time, which the statement, lock and query timeouts of D-062 bound), and `keepAliveTimeout` 5 s (below the drain).
  - `/ready` shares one in-flight query between all callers and holds it until the query itself settles, not until a caller's deadline, so probes against a slow database hold one pool connection however often they come. Together with D-062's pool guards this closes "Server and database timeouts" for the api.
- **Why:** liveness must not flap when Postgres blips, or a restart loop follows; readiness tells a load balancer to stop sending traffic while the database is gone. `fastify.close()` runs in the same tick as the flag, so a new connection after SIGTERM is refused and only a client on an open keep-alive socket sees 503 `draining`; that meets REQ-073. A pre-close delay (an orchestrator's preStop window) would need its own D-entry and must fit inside `API_DRAIN_MS`. 1 s keeps `/ready` inside any common probe timeout.
- **Trade-off:** pg can't cancel a query, so a ping slower than the deadline keeps its connection until the pool's `query_timeout` (6 s) ends it. Because later probes reuse that query, `/ready` keeps answering `database_unavailable` from it until it settles, which is the right answer for a database that slow, and it costs one connection, not one per probe.

## D-093 Workflow routes on the api
- **Date:** 2026-11-27
- **Decision:**
  - `GET /workflows`, `GET /workflows/{workflowId}`, `POST /workflows` (201), `PUT /workflows/{workflowId}` and `POST /workflows/{workflowId}/publish` sit behind the Bearer token, in the routes, controller, service and repository layers of CODING_STANDARDS.
  - Create and update check only the definition's shape (the contract's strict `WorkflowDefinition`, 400 `invalid_request` with details). The catalog and graph rules run at publish, which answers 422 with the first error's code and every error in `details`, or 200 with any `warnings`. A draft can be saved half-built; only a published workflow can run.
  - A taken id on create is 409 `workflow_already_exists`. A `PUT` whose body id differs from the path id is 400 `invalid_request` with `details` path `body.id`. A definition that changed between validation and publish (the repository's `changed`, D-064) is 409 `workflow_changed`, and the caller publishes again.
  - Every workflow response sets `trigger.secret` to `[Redacted]` (`redactDefinition`), and the contract's `RedactedDefinition` makes the serializer refuse anything else.
  - `wiring.ts` builds the unit of work, services and route registrars once, so `main.ts` and the integration test harness run the same graph.
  - The api's JSON parser refuses a body with U+0000 in any key or string as 400 `invalid_request`, for every route. Postgres text and jsonb can't store it (22P05, 22021), so it would otherwise pass every schema and fail the insert as a 500. A `%00` anywhere in the raw URL is refused the same way by an `onRequest` hook that runs before routing and auth, since a decoded path param would hit the same Postgres error. The body check walks with an explicit stack, and the logger also redacts `err.where`, where Postgres echoes part of the offending JSON.
- **Why:** API_CONTRACT section 4 has publish as the step that checks a definition, and the console's editor saves drafts as it goes. Validating in the same transaction as the publish, with the stored-definition guard, means a concurrent edit can't publish a definition that was never validated. Redacting in the response schema as well as the mapper means a missed call fails a test instead of leaking a secret.
- **Trade-off:** a draft can hold a definition that will never publish; the 422 at publish names every problem at once.

## D-094 Webhook and manual triggers on the api
- **Date:** 2026-11-27
- **Decision:**
  - `POST /hooks/{workflowId}` is public and takes any JSON object as `{{trigger.body}}`. `POST /workflows/{workflowId}/trigger` sits behind the Bearer token and takes the strict `{input: {...}}`. Both answer 202 `{run_id, status: 'queued'}` after one transaction that reads the workflow, inserts the `queued` run with its definition snapshot and inserts its `ready` job (SAD 9a). Nothing executes in the handler.
  - Webhook checks run in this order: no webhook for that id (unknown, or not a webhook trigger), 404 `not_found` with one message for both; a missing or empty `X-Relay-Secret`, 401 `webhook_secret_missing`; a wrong one, 403 `webhook_secret_invalid`, compared in constant time over sha256 of both sides; a draft, 409 `workflow_not_published`. The secret is checked before the status, so a caller without it can't learn whether a workflow is published. Error bodies never carry the sent or stored value.
  - A manual trigger works on any published workflow, a webhook one included, since the caller holds the platform token. A draft is 409 `workflow_not_published`; that closes the SAD section 17 row "Status for triggering a draft".
  - The run id is `run_` + a random UUID (SAD section 7). A 32-hex `trace_id` is generated at trigger time, and `trace_parent` stays null until tracing lands (SAD section 12).
  - If the definition changes between the read and the insert (`createQueued` returns `changed`, D-064's guard), the whole transaction runs once more against the new definition. A second `changed` is 409 `workflow_changed`.
  - The service depends on a narrow `TriggerRepositories` (get, createQueued, enqueue), which the full repository set satisfies, so the retry is unit-tested with fakes.
- **Why:** AC section 2 asks for 401/403 on the secret and a prompt 2xx with `run_id`; REQ-005 needs two identical POSTs to make two runs, so there's no inbound dedupe (SAD 13.1.3). Retrying once keeps a trigger that raced a republish from failing the caller, and stopping at one keeps a workflow edited in a tight loop from spinning the api.
- **Trade-off:** an unknown workflow id is still distinguishable from a known one on the public route (404 versus 401/403). The id appears in the webhook URL the caller was given anyway, and rate limiting the route needs a new dependency, so that waits for George.
## D-150 Console shell: one api client, a hash router and one retry policy
- **Date:** 2026-11-27
- **Decision:**
  - The console imports `@relay/contract` with `import type` only (SAD 5.4 option A, as D-090 built it). A response body takes its contract type in one place, `apiFetch` in `src/api/api-fetch.ts`, behind the one allowed cast (CODING_STANDARDS §5). Closes "Console contract types".
  - `createApiClient({ fetch, tokens })` takes `fetch` and the token store as arguments, so component tests fake `fetch` and nothing is mocked by module (CODING_STANDARDS §13). Every call sends `Authorization: Bearer`, a fresh `x-request-id` from `crypto.randomUUID()` and a 10 s `AbortSignal.timeout`, merged with the caller's signal by `AbortSignal.any`. A failure is an `ApiError` with `kind` (`http`, `network`, `timeout`), status, the contract code, the response's `x-request-id` and `Retry-After` in ms. A non-contract error body is never shown. A 401 clears the token, but only if it is still the one that request sent, so a late 401 from an old token can't wipe a newly entered one. A 2xx body that isn't JSON is an error, not `undefined`. The timeout covers reading the body as well as the headers. A caller abort passes through unchanged so TanStack Query treats it as a cancel, not an error.
  - The token lives under `relay.token` in `sessionStorage` behind a small store with `subscribe`, read through `useSyncExternalStore`. A token that disappears without "Forget token" shows "the api refused the token" on the prompt, and every token loss cancels in-flight queries and clears the cache, from a store subscription rather than during render.
  - Routing is a small hash router on `useSyncExternalStore` and `hashchange` with `parseHash` and `hrefFor` (SAD 5.3, no router dependency). Ids are URI-encoded in the hash; a bad escape or an unknown path is the not-found page. `#/runs?workflowId=` carries the history filter. Closes "Console router".
  - One `QueryClient` policy: queries retry only network errors, timeouts and 503, at most twice, waiting `Retry-After` when sent and otherwise 1 s then 2 s, with `Retry-After` capped at 10 s; never a 4xx or 5xx other than 503. Mutations have `retry: 0`. `staleTime` 0.
- **Why:** SAD 5.1 to 5.5 and REQ-036 to REQ-038 and REQ-050 name each of these behaviours; putting them in one client and one QueryClient means no page can forget one. Injected `fetch` keeps tests honest without MSW (SAD 15 says no to it).
- **Trade-off:** the console trusts the api's shapes at runtime instead of parsing them with Zod, which would pull Zod into the bundle. The api's contract tests are what keep the cast true. A 500 isn't retried: it's more likely a bug than a blip, and a retry would only delay the banner.

## D-151 Console pages: show what's held, mask a leaked secret, strict axe
- **Date:** 2026-11-27
- **Decision:**
  - A page renders its data whenever the query holds some, with the error banner above it, so a failed background refetch doesn't hide a page that loaded.
  - Workflow detail replaces any `trigger.secret` that isn't `[Redacted]` before rendering. The api's `RedactedDefinition` already guarantees it (REQ-045); this is a second line so a regression there can't put a webhook secret on screen (REQ-039).
  - The node table shows every edge a node carries (`next`, `on_true`, `on_false`), not the ones its type should have, so a draft with a misplaced edge shows it.
  - The component tests' axe helper fails on axe's `incomplete` results as well as `violations`. Colour contrast is off under jsdom (no layout) and stays a manual check (SAD 5.6).
  - Test fixtures parse `pack/data/seed_workflows.json` with the contract's `WorkflowDefinition` schema. Only console `src` is held to type-only contract imports; tests may run the schemas.
- **Why:** reviewer findings on T-CON-02. Each one is a cheap guard against a failure that would otherwise pass every test.
- **Trade-off:** treating `incomplete` as failure can flag a rule axe can't settle under jsdom; such a rule gets disabled in the helper by name, with a comment, rather than ignored wholesale.

## D-152 Run history and run detail: first-page polling, frozen older pages, status in a live region
- **Date:** 2026-11-27
- **Decision:**
  - Run history is two queries. The first page (`GET /runs`, optional `workflowId`) polls every 5 s and refetches on focus. "Load more" freezes the first page's rows and its `next_cursor` at that moment, then loads older pages from that cursor with `useInfiniteQuery`, never polled. Rows show live first page, then the frozen rows, then older pages, de-duplicated by `run_id`. The frozen rows matter: new runs push rows off the live first page, and keyset pages are strictly older than the cursor, so without them a pushed-off run would vanish. TanStack Query 5 refetches every loaded page of an infinite query, so one infinite query couldn't meet "the poll refetches the first page only" (REQ-036). A failed or still-loading first older page keeps the button, which retries.
  - Run detail polls `GET /runs/{id}` every 2 s through `refetchInterval`, which returns `false` once the status is `succeeded`, `failed` or `cancelled`, or after a 4xx such as an unknown run id. Focus and reconnect refetches follow the same rule, so a finished run sends nothing more until a mutation invalidates it. The status sits in a visually hidden `aria-live="polite"` paragraph (REQ-041).
  - Each trace row's step number is a real button (`aria-pressed`) that opens the step below the table; selection is local `useState`. Hidden text makes its name "Show step N, node_id" while the visible text stays the number.
  - Send attempts show number, HTTP status, error code and `replayed`. The contract's `http_call` record has no duration, so the step's own `duration_ms` is the only timing shown and REQ-031's per-attempt duration is open: it needs a `duration_ms` on the engine's attempt records and the contract (raised with the api lane), and the console adds the column when it lands.
  - A condition's outcome is read from its `output.result` and the run's own snapshot (`on_true`/`on_false`), never the live workflow.
  - Times render through one `Time` component: local time via `Intl.DateTimeFormat`, the wire value in `dateTime` and on hover (REQ-081). Durations format from `_ms` as ms, s or min and s.
- **Why:** SAD 5.2, 5.3 and 5.6. The snapshot is what the run executed (REQ-004), so it's the only correct source for where a condition went.
- **Trade-off:** frozen and older rows keep the status they had when loaded; only rows on the live first page update. A run's own page always polls, so its detail is never stale.

## D-153 Console decisions: one mutation per row, 409 as an outcome, focus to the next row
- **Date:** 2026-11-27
- **Decision:**
  - Each approval row owns its `useMutation`, so only that row's buttons are disabled while its request is in flight (REQ-034). Approve and reject send no body and no content type; the contract's `NoBody` accepts that.
  - A 409 (`approval_already_decided`) is reported in the page's `role="status"` line as "already decided", not in `ErrorBanner`. Any other failure shows the banner. Every outcome, success, 409 or failure, invalidates the `approvals` and `runs` query prefixes, so the list, the history and any open run page refetch (REQ-036).
  - Success reads `run_status` from the `DecisionResponse` and says where the run went.
  - After a decision, once the list no longer has the row, focus moves to the approve button now at the same position, or the last one, or the page heading when the list is empty (REQ-041). The target is set from the outcome callback, so a poll that removed the row before the answer arrived still moves focus, and each target is handled once. After a failure, focus goes back to the row's approve button so it can be retried.
  - A 409 that follows this console's own success for the same approval (a second click that slipped through in the same tick) is dropped, so the first answer stays on screen. Approve usually answers `waiting_approval`, since the run waits for a worker; the console then says the run resumes when a worker picks it up.
- **Why:** SAD 5.3 and 5.6. A double click and a second operator both end at the same place: one 2xx and the other side told it was already decided.
- **Trade-off:** mutation callbacks live on the hook, not on `mutate`, so an outcome still lands after its row unmounts; the page owns the message, so it survives the row leaving.

## D-154 Console under `/console/`, and the secret checks
- **Date:** 2026-11-27
- **Decision:**
  - The console builds and serves in dev with Vite `base: '/console/'`, the console half of SAD 5.9 option 1 (the api serves `apps/console/dist` there, T-API-09). Routes stay hash routes, so the api needs no SPA fallback, and the dev server is at `http://localhost:5173/console/`.
  - REQ-039 is checked two ways. Component tests render workflow detail, run detail with every step open, and approvals for each seed and assert that no seed webhook secret, the bearer token or the `.env.example` AI key reaches the DOM. The build test searches the built assets and the console's config files for database URLs, env variable names (`DATABASE_URL`, `AI_API_KEY`, `RELAY_DEMO_TOKEN`), `whsec_` secrets and key-shaped strings.
- **Why:** one URL for the demo and no CORS (SAD 5.9). A secret test that renders real seeds catches a redaction regression in either the api or the console; a bundle search catches a value inlined at build time.
- **Trade-off:** the bundle search matches names and patterns, so a secret with no recognisable shape would pass it; the rule that the console reads no env at all (the `import.meta.env` test) is what actually closes that door.

## D-155 Console e2e: a stateful fake api flow, no browser runner yet
- **Date:** 2026-11-27
- **Decision:** the console's end-to-end check (REQ-033 criterion 3, REQ-041 keyboard-only) is `console-flow.test.tsx`: the whole app rendered in jsdom against a stateful fake of the api and worker, driven with the keyboard only, from the workflow list through approving one 250 USD `wf_expense_approval` run to `succeeded` and rejecting another to `cancelled`, ending with an axe check. The api-level path is covered by the api lane's `test/e2e`, and the real browser pass is the DEMO.md keyboard checklist.
- **Why:** `@playwright/test` is "not requested" in SAD 15 and needs George's OK. The fake world uses the contract's shapes and the api lane's confirmed answers (approve returns `waiting_approval`, reject `cancelled`, a decided approval is a 409), so the console side of the flow is proven on every run without the compose stack.
- **Trade-off:** jsdom has no layout, so focus visibility, contrast and target size stay manual. Trigger to revisit: the demo flow breaks in a browser in a way these tests miss, which is the SAD 15 condition for asking for Playwright.

## D-156 Console hardening: one linked stylesheet, CSS-level a11y checks, a one-off browser pass
- **Date:** 2026-11-27
- **Decision:** the console's styles are one global stylesheet, `src/styles/global.css`, imported from `main.tsx`. Vite emits it as a linked same-origin file, so the REQ-083 policy needs no `'unsafe-inline'`. The build test fails on any inline `<script>` body, `<style>` tag, `style=` attribute, inline event handler or off-origin URL in the built `index.html`. It also fails on `eval`, `new Function` or a runtime `createElement('style')` in the bundle, and on any `style={...}` prop or raw-HTML sink in the source. The WCAG 2.2 AA additions (REQ-084) live as rules in that stylesheet:
  - colour tokens, with each text and background pair at least 4.5:1, and the focus ring and borders at least 3:1
  - a 3 px `:focus-visible` ring, and a distinct style for the selected step button
  - a 24 px floor on every button, field and link, with links set to inline-block so the floor applies
  - no sticky or fixed elements, so a header can never hide the focused control (2.4.11)

  `styles.test.ts` computes the contrast ratios with the WCAG formula and checks each rule. A one-off headless-Chromium pass of the built console under the real policy found no CSP violation, no axe violation with contrast on, no target under 24 px and no focused control without the ring. The pass is recorded in DEMO.md, with what it covered and what it didn't; its script and stub data are kept outside the repo. `assetsInlineLimit: 0` keeps Vite from inlining small assets as `data:` URIs, which the policy would block.
- **Why:** CODING_STANDARDS 12 asks for CSS Modules. The floor and the ring are element-wide rules (`button`, `a`, `:focus-visible`), which a module would hold unscoped anyway, and section 12 itself suggests a `global.css` for tokens. So these about 20 rules sit in one global file. CSP safety comes from the file being linked, not from it being a module, so the standard's intent holds. Playwright isn't approved (D-155), so the browser pass stays a recorded check rather than a test, and the deterministic parts run on every `pnpm test`.
- **Trade-off:** the CSS checks read the stylesheet, not the rendered page, so a component that later sets its own colours could slip past them. Trigger to revisit: per-component styles appear (move them into `*.module.css` and add their pairs to the test), or Playwright is approved (turn the browser pass into a test).

## D-130 Approval routes on the api
- **Date:** 2026-11-27
- **Decision:**
  - `GET /approvals` (optional `?status=`, an unknown value is 400) lists approvals, each with its run's `workflow_id` from one join, capped at 200 rows: `pending` oldest first, so no waiting approval drops off the end, and other statuses newest first. `POST /approvals/{id}/approve` and `/reject` take no body (empty or `{}`; anything else is 400) and answer 200 with the approval and `run_status`. All three sit behind the Bearer token.
  - A decision is one transaction in SAD 9d order:
    1. Read the approval's run id (404 when there is none).
    2. `jobs.lockForUpdate` (jobs first, D-067).
    3. The conditional `decidePending` (zero rows: 409 `approval_already_decided`, or 404 when the id vanished).
    4. Approve: the parked job goes `ready` with `lease_version + 1`, and the run stays `waiting_approval` until a worker's claim moves it to `running`, so `run_status` says `waiting_approval`.
    5. Reject: the job goes `done`, the gate step and any other `waiting` or `retry_wait` row go `cancelled`, and the run goes `cancelled` with `error {code: 'approval_rejected', node_id}`, in that order. This closes the SAD section 17 row "Who ends a rejected run".
  - A pending approval whose job isn't parked is a broken invariant, since the pause and cancel each change both in one transaction. The check runs after the conditional update, so a second click on an already approved (now `ready`) job still gets 409. Reject never ends a `ready` job, which could hold an open `dispatching` row. The service throws, so the decision rolls back and is logged as a 500, and nothing is half-decided.
  - `decided_by` is the constant `demo-approver` while there is one demo token (AC section 4: the field must exist). A body can't set it.
  - New api-only repository methods, additive, agreed with the db/worker thread: `ApprovalRepository.list`, `StepRepository.cancelUnleasedWaits` and `RunRepository.cancelUnleased`. `cancelUnleasedWaits` never touches a `dispatching` row, because only a re-send may close one (SAD 9h); T-API-06's cancel reuses it.
- **Why:** AC section 4 and REQ-016 and REQ-056. Ending a rejected run in the api means no worker has to wake for a run that will never execute again, and the lock order matches the worker's checkpoint, so a cancel and a decision queue on one row instead of deadlocking. The 200-row cap keeps the plain list the contract shows while bounding a list with no status filter (SAD section 17 "List bounds").
- **Trade-off:** history past 200 approvals isn't listable here. The runs view and its trace show every decision.

## D-131 Run cancel on the api
- **Date:** 2026-11-27
- **Decision:**
  - `POST /runs/{runId}/cancel` takes no body and runs one transaction. It starts with `jobs.lockForUpdate` (D-067: a plain FOR UPDATE, so it waits out a claim or checkpoint in progress), then reads the run.
  - Answers:
    - Unknown run: 404.
    - Terminal run: 409 `run_already_terminal`.
    - Any other run: `cancel_requested_at` is set, keeping the first time on a repeat, and then one of the SAD 9h rows applies:
      - **Leased job (expired or not):** 202, and the worker ends the run at its next checkpoint.
      - **`ready` job with an open `dispatching` row:** 202. The job is made due now, so the next claim re-sends with the stored key and then cancels. The row is never set `cancelled` without that re-send.
      - **`ready` job with no `dispatching` row (queued, delay, retry wait, or approved but not yet claimed), or a `parked` one:** 200 with the run already `cancelled`. In that transaction:
        - a pending approval goes `closed`;
        - the job goes `done` with `lease_version + 1`;
        - every `waiting` or `retry_wait` row goes `cancelled`;
        - the run goes `cancelled` with `error.code = 'cancelled'`.
  - The body is `{run_id, status, cancel_requested_at}`, with the run as it stands after the call. That's `cancelled` on 200, and the worker's status (for example `running`) on 202.
  - A `done` job under a run that isn't terminal is a broken invariant. The service throws, so the transaction rolls back and is logged as a 500.
  - Two more api-only, additive repository methods: `StepRepository.hasOpenDispatching` and `JobRepository.makeDueNow`. This closes the SAD section 17 row "Repeat cancel on a leased run".
- **Why:** AC section 5 and REQ-020 and REQ-043. Locking the job row first serialises cancel with a claim, a checkpoint or an approval decision, so a cancel racing an approve settles on one outcome: either order ends the run `cancelled`. Setting the flag on every path leaves an audit time even when the api ends the run itself.
- **Trade-off:** a released `dispatching` run doesn't end at once. It waits for the next claim (due immediately) because sending again is the only way to know what the call did.
## D-120 Log fields, request id, the ambient log context and log levels
- **Date:** 2026-11-27
- **Decision:**
  - The api takes the caller's `x-request-id` when it matches `^[A-Za-z0-9._:-]{1,128}$`, otherwise generates `crypto.randomUUID()`. The id goes on every response as `x-request-id`, errors included (a root `onRequest` hook, plus the `frameworkErrors` handler, which runs before hooks), and on every request log line as `request_id` through Fastify's `LogController` `requestIdLogLabel`. Closes the api half of REQ-050.
  - Closes the SAD section 17 row "Ambient log context": child loggers stay the main path (the runner binds `run_id`, `lease_version`, `worker_id`; the step service adds `workflow_id` and the run's stored `trace_id` after load, then `step_seq`, `node_id`, `node_type`, `attempt` per attempt). An `AsyncLocalStorage` in each app's `observability/log-context.ts`, read by a pino `mixin`, fills the same ids into lines from code that only holds the root logger (the pool, the unit of work, an executor). The mixin skips any key the logger already binds or the call passes, so a line never carries a field twice. It holds ids only, never correctness state (SAD 13.1.1).
  - Closes "Log level semantics": the table in SAD section 12. In the step service a committed step is one `info` line (`step committed`, with `status` `succeeded` or `waiting` and `elapsed_ms`) and a scheduled retry is `warn` (`step retry scheduled`). Every run end the worker commits is one `run ended` line with its `status`: `info` for `succeeded` and `cancelled`, `error` with `error_code` for `failed`, whether a step, the step cap or a snapshot mismatch failed it.
  - One redact list in both processes (each app's `observability/logger.ts`), the union of the SAD section 11 paths and the worker's extra field names (`apiKey`, `secret`, `password`, `authorization` at the top and one level down, and `headers.*` one level down), with the `[Redacted]` placeholder in both. The worker previously used `[redacted]`.
- **Why:** an unchecked header value is written verbatim into every log line of the request, so a client could inject control characters or fake JSON fields; a short token charset closes that without dropping well-behaved ids such as the console's UUIDs. Explicit child bindings keep the fields visible in code review; the ALS fill covers callbacks wired once at startup that can't be handed a per-run logger. The worker's config names the AI key `apiKey`, not `aiApiKey`, so the SAD list alone missed it.
- **Trade-off:** responses Node writes before Fastify sees the request (the `requestTimeout` 408, the 400 for oversized or malformed headers) carry no `x-request-id`; there is no request object to take one from. The two logger files repeat the same list, because no shared runtime package fits observability today; each app's test checks it against the seed secrets. The mixin calls `logger.bindings()` per line, which parses the bindings string; at a few lines per step that cost doesn't show. `run claimed` is logged before the run is loaded, so it has `run_id` but not `trace_id`.

## D-121 Metrics: internal listener, the SAD section 12 names, RED and resource metrics
- **Date:** 2026-11-27
- **Decision:**
  - Closes "`/metrics` exposure": each process serves `GET /metrics` on its own `node:http` listener, unauthenticated, at `METRICS_HOST` (new, default `127.0.0.1`) and `API_METRICS_PORT` 9465 or `WORKER_METRICS_PORT` 9464. `WORKER_METRICS_PORT=0` asks the OS for a free port; the process harness sets it so two product workers can share one test host. The api's public port has no `/metrics` route. When compose gains the api and worker services, it must set `METRICS_HOST=0.0.0.0` on both and publish neither port; without it a Prometheus in the compose network can't scrape them. Closes "Worker metrics port and worker id" with those ports and the existing `WORKER_ID` default.
  - Closes "Metric names": the SAD section 12 base list, built in the worker: `relay_queue_depth{state}` (`ready`, `leased`, `parked`, read with one grouped count at scrape time), `relay_step_schedule_to_start_seconds` (from the claim, on the database clock: since `run_at`, or since the old lease expired for a reclaim), `relay_step_duration_seconds{node_type,status}` (executor time of each committed attempt; resumed waits and planner-decided results aren't observed), `relay_step_attempt_failures_total{node_type,class}`, `relay_step_retries_total{node_type}`, `relay_ai_fallbacks_total{provider}` (`x-prism-fallback: true` in the call record), `relay_lease_reclaims_total`, `relay_runs_ended_total{status}` and `relay_ai_tokens_total{kind}`. Plus `relay_runner_errors_total` for poison catches. The api has its own `relay_runs_ended_total{status="cancelled"}`: the cancel service counts a run it ended itself (a queued, delayed, retry-waiting or paused run) after the commit, and the approval service counts each reject. A cancel that only flags a leased run counts nothing there; the worker counts it when it ends the run.
  - Closes "API and resource metrics": `http_server_request_duration_seconds{route,method,status_code}` in the api, with `route` the Fastify route template and `unmatched` for anything no route matched; `collectDefaultMetrics()` and `relay_db_pool_connections{state}` (`total`, `idle`, `waiting`) in both.
  - Each process builds its metrics on a `Registry` of its own behind a small interface (`WorkerMetrics`, `ApiMetrics`). Services and the runner call it; repositories and the engine never do. `run_id` and other ids are never labels; the only label values a client or upstream can influence are clamped (an unknown HTTP method is `other`, a provider name that isn't a short token is `unknown`).
  - `JobRepository.claimNext` also returns `waitedMs`, and `JobRepository.depthByState()` is new. Both are plain reads; neither changes a lock or a lease.
- **Why:** a metrics port inside the compose network keeps operational data off the host without a second auth path (SAD 11). Binding loopback by default means a laptop run doesn't expose it on the LAN either. A per-process registry keeps tests independent and avoids prom-client's global state. A failed queue-depth read at scrape time leaves the gauge empty and logs a warn, so the scrape still answers and the process metrics still arrive.
- **Trade-off:** npm marks `prom-client` 15.1.3 deprecated in favour of `@prometheus-io/client`. It is the approved SAD section 15 pin and works; moving is a dependency change for George, not part of this entry. Every worker reports the same queue depth, so a dashboard takes `max`, not `sum`. The scrape-time count costs one query per scrape per worker, fine at a 15 s scrape interval. Counters reset on restart, as Prometheus expects.

## D-122 Tracing: SDK only when enabled, our own spans, a link from each claim to the trigger
- **Date:** 2026-11-27
- **Decision:**
  - `OTEL_ENABLED=false` (the default) never starts the SDK; the `@opentelemetry/api` calls in the code are no-ops. The SDK modules are imported statically, since the boundary lint bans dynamic `import()` under `src/`; importing them registers nothing, only `start()` does. `true` starts `NodeSDK` in `main.ts` with the OTLP HTTP exporter at `${OTEL_EXPORTER_OTLP_ENDPOINT}/v1/traces`. Closes "Trace sampling": the SDK reads `OTEL_TRACES_SAMPLER`, default `parentbased_always_on`.
  - Spans are our own, built in each app's `observability/tracing.ts`: the api's request span (`<METHOD> <route template>`, from the `onRequest` and `onResponse` hooks and ended on `onRequestAbort` too; always a root span, with an incoming `traceparent` kept as a span link, because `/hooks` is public and a caller must not choose a run's `trace_id` or switch its sampling off), `run.trigger` under it (`startRunTrace`, which returns the `trace_id` and `trace_parent` to store on the run), a root `worker.claim` span per claim with a span link to the stored `trace_parent`, one `step.attempt` child per attempt, and `ai.complete` around each model call (a decorator on the `AiProvider`, so the engine stays free of tracing).
  - Attributes are operational only (SAD section 7): ids, `relay.node_type`, `relay.step_seq`, `relay.attempt`, `relay.step_status` (`cancelled` when a cancel read after the fence ends the run), `relay.error_class` (transient or permanent), `relay.error_code`, `relay.replayed`, model names and token counts. Never a payload, prompt, reply or error message; a thrown error records only its class name as `error.type`. Outbound undici spans keep `url.full` as the origin and redact `url.path` and `url.query`, through a `startSpanHook`, so the raw values never reach a span processor: a templated `http_request` url can carry an email or a key, and the instrumentation itself redacts only credentials and a few signature params. A failed outbound call keeps only `error.type` and the error status: a `requestHook` stops undici recording the exception event (message and stack) and the status message, which can quote a host, a path or an abort reason.
  - Traces only: `metricReaders` and `logRecordProcessors` are passed empty, because left unset the SDK builds OTLP metric and log exporters from the env, aimed at `localhost:4318` by default. Prometheus has the metrics and stdout the logs; an exporter with no collector behind it stalled the api's flush past its 2 s bound in the T-OBS-04 test.
  - Shutdown flushes spans last, bounded at 2 s, and the flush never rejects: a collector that is down or hung logs `trace flush incomplete` and the process still exits 0 (REQ-073). The api closes every resource even if an earlier one fails, then exits 1.
  - With tracing off, `startRunTrace` still generates a random 32-hex `trace_id` and leaves `trace_parent` null, so logs correlate either way. With it on, log lines also carry `otel_trace_id` and `span_id` from the active span, beside the run's `trace_id`, through the log-context mixin; the pino instrumentation stays off.
  - Auto-instrumentation: `getNodeAutoInstrumentations()` with fs, dns, net and pino off, and http off in the api (our hook makes the server span). The undici instrumentation works under ESM because it listens on undici's diagnostics channels: a test shows the outbound call as a child of `step.attempt` with its `traceparent` header sent, which is what Prism-lite joins (REQ-126).
- **Why:** a link instead of a parent keeps each claim a short trace even when the run waits hours for an approval (SAD 13.1.1). Writing the few spans ourselves keeps them testable in memory and keeps their attributes reviewable against the data classes.
- **Trade-off:** pg and http client spans don't appear: those instrumentations patch `require`, and our ESM entry points import `pg` before the SDK starts. Getting them needs the `--import` loader hook from `@opentelemetry/instrumentation`, a direct dependency that isn't approved; deferred until a trace without SQL spans actually hurts. The trigger service opens one `run.trigger` span per attempt (a `workflow_changed` re-read makes a second) and ends it once the attempt settles, committed or not.

## D-123 Data classes applied and tested; keep everything for v1.0
- **Date:** 2026-11-27
- **Decision:**
  - Closes "Data classification and personal data": the four classes of SAD section 7 (Secret, Personal, Business, Operational) are the rule for log fields, span attributes and metric labels. Only Operational values go in a log line at `info` or above, a span attribute or a metric label.
  - Proof is one integration test, `apps/api/test/integration/governance/data-governance.int.test.ts`. It runs every pack sample payload through the real api (webhooks and the manual trigger) and the product worker as a process, with logs at `info`, tracing on in both (the worker through `OTEL_ENABLED=true`, the in-process api through `startTracing`) against a fake OTLP collector, and a fake OpenAI-compatible model whose reply carries a marker. Pending approvals are approved through the api so every run ends. It then checks every api and worker line at `info` or above, every exported span body (the api's `run.trigger` and request spans included), the worker's `/metrics` scrape and the api's registry for any payload string (ids aside), the fixed head of each `ai` prompt, the reply marker, the webhook secrets and the AI key. Each value is also looked for JSON-escaped, since logs and OTLP bodies are JSON and a prompt's newlines appear as `\n`, and by its first 24 characters, so a truncated copy counts. Anything shaped like an email (a letter TLD, so pnpm store paths in the span resource's `process.command_args` don't count) fails it too. It first proves each source saw the runs, so an empty capture can't pass.
  - Closes "Run and step retention" for v1.0: keep everything. The demo database holds seeds and synthetic payloads only. The purge command of SAD section 13.1.5 and its N wait for a deploy that holds payloads someone else submitted. README known limitations say so, beside the provider-egress line.
- **Why:** the classes were already written down; the gap was proof. A test over the real processes with every sink on catches a leak wherever it starts (a new log field, a span attribute from an auto-instrumentation, a label), which a per-module test can't. Retention: deleting synthetic data protects nobody, and a purge job is one more thing to run.
- **Trade-off:** the test can only find the strings it knows. A new payload field that isn't in the samples isn't covered until a sample has it. The email pattern is the backstop for the commonest personal value. The runs take the happy paths plus one upstream 409; no failure path that could quote a payload in an error message (a template that doesn't resolve, an output-schema rejection quoting the reply, an `http_request` error) is exercised, and the worker's stderr isn't scanned. Add a sample when one of those paths gains a log line. Debug logs may still carry prompts by design (CODING_STANDARDS section 11); the test doesn't look below `info`.

## D-132 Run trace read and redaction on every read
- **Date:** 2026-11-27
- **Decision:**
  - `GET /runs/{runId}` (Bearer) returns the run, its snapshot as `definition`, and every step in `step_seq` order, read in one transaction. The run is read first, then its steps, then its approvals. A checkpoint landing between the reads can then only make the trace look slightly ahead of the run, never show a terminal run missing its last step.
    - Attempts are stored camelCase (D-085, D-087) and mapped to the contract's snake_case. A stored row that doesn't match its shape is a writer bug, so the read throws (a logged 500) rather than show half a trace.
    - An approval step carries the `approval_id` of the approval it created.
    - `duration_ms` is the run's `finished_at - started_at`.
    - `max_steps` comes from the snapshot's limits.
  - Every response that shows a definition (workflow create, read, update and publish, plus the run snapshot) shows `[Redacted]` for these values, and so does each step's `input`:
    - `trigger.secret`;
    - any credential header in a node's `params.headers`;
    - any credential header in `input.headers` on a step.
  - Credential headers are matched case-insensitively from the worker's list: `authorization`, `proxy-authorization`, `cookie`, `x-relay-secret`, `x-api-key`, `api-key`. The worker already stores inputs redacted. The api redacts again on read, so an old or hand-written row stays safe.
  - A GET-then-PUT round trip works. In a `PUT` body, `[Redacted]` means "keep the stored value":
    - for `trigger.secret`, always;
    - for a credential header, only when its node keeps the stored node's id, type, `params.method` and `params.url`. The stored header is found case-insensitively. A changed destination needs the value sent again, so a stored token can never follow an edited URL to a new host;
    - on a header that isn't a credential, never.
    - Any placeholder that doesn't qualify, including on create, is 400 `invalid_request` with the field's path and the reason. The literal string `[Redacted]` can therefore never become a secret. A create on a taken id is 409 before the placeholder is looked at.
    - The update reads the stored row `FOR UPDATE` in its transaction, so two edits racing can't restore a secret the other just rotated.
    - A real new value replaces the stored one, which is how a secret rotates (SAD sections 11 and 13.1.7, D-024).
  - The placeholder is `[Redacted]` in logs and responses alike. This closes the SAD section 17 row "Redaction placeholder". A unit test logs every seed one and two levels deep, plus request headers and an http node's headers, through the real `createLogger`, and finds no secret (REQ-021).
- **Why:** REQ-045 and REQ-021, plus SAD sections 7 and 11. Without the keep-stored rule, a client that edits a workflow it read would replace its webhook secret with `[Redacted]`, and every webhook caller would start getting 403.
- **Trade-off:** a secret whose real value is `[Redacted]` can't be set. That's acceptable for a placeholder nobody would pick.

## D-133 API docs
- **Date:** 2026-11-27
- **Decision:**
  - `@fastify/swagger` 9.9.5 builds an OpenAPI 3.1 document from the route schemas through `fastify-type-provider-zod`'s transform. `@fastify/swagger-ui` 6.1.5 (an approved pin, SAD section 15) serves it at `/docs`, with the JSON at `/docs/json`. Neither needs auth (REQ-047, SAD 5.9).
    - Each operation declares how it authenticates: `bearer` for platform routes, `relaySecret` (the `X-Relay-Secret` header) for `/hooks/{workflowId}`, and none for `/health`, `/ready` and `/docs`.
    - The contract's `JsonObject` is a `z.custom`, because it has to reject an own `__proto__` key. It renders as `{type: object, additionalProperties: true}` through the transform's `override`. Any other schema JSON Schema can't express (another `z.custom`, a date, a map, a bigint and the like) throws, so the document fails to build rather than show `{}`. This closes the T-API-00 nit.
    - The document's version is `apps/api/package.json`'s, read by `readApiVersion()` in `src/version.ts`, which main.ts and the test harness share.
  - Docs and public routes register inside their own plugin, after the docs plugin, so its `onRoute` hook sees every route.
  - Every `/docs` response carries its own policy, set by the plugin's `staticCSP`: `default-src 'self'`, `script-src 'self'`, `style-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'` and the rest in `DOCS_CSP`, plus `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. Checked in Chromium: the UI loads and lists every operation. Swagger UI applies one inline style, which the policy blocks without visible effect. That is better than allowing `'unsafe-inline'`. The api-wide headers stay with REQ-083 (T-API-09), which must keep this policy on `/docs`.
  - Request ids are D-120's, already on main. This branch adds nothing to them.
- **Why:** REQ-047, plus SAD sections 5.9 and 12. Generating the document from the same Zod schemas that validate requests and responses means the docs can't drift from the behaviour.
- **Trade-off:** `/docs` is public. It shows shapes only, never data, and every data route still needs its credential.

## D-134 Pack verification runs against an in-process stack
- **Date:** 2026-11-27
- **Decision:**
  - `test/e2e/pack-verification.e2e.test.ts` runs the pack's `smoke_test.py` and then `duplication_check.py`, both unchanged and spawned as `python3 -I`, against:
    - the api, built with the functions `main.ts` calls (`loadApiConfig`, `createLogger`, `wireApi`, `buildApi`, `readApiVersion`) and listening on a free loopback port;
    - the product worker from `composeWorker`, with its `/metrics` listener from `startMetricsServer` on a free port (`WORKER_METRICS_PORT=0`, D-121);
    - one fresh test database with the seeds loaded as the migrate step loads them (D-026);
    - the pack's mock world on 9210 (its port is the lock, as in the drills).
  - Differences from `main.ts`, kept on purpose and listed in the helper: the api has no metrics listener (`API_METRICS_PORT` can't be 0) and no signal handlers, neither process starts tracing (off by default, `OTEL_ENABLED`), the worker drains for 2 s instead of 30 so a failed run can't outlast teardown, it polls every 100 ms, and `AI_BASE_URL` stays at a default nothing serves, since no smoke check runs an ai node.
  - "Every check green" includes the smoke test's soft checks. The test fails on any `FAIL` or `WARN` line, requires `0 warnings, 0 failed`, and requires exit 0. The smoke process is killed before the test's own timeout, so its output is always reported. The duplication check must exit 0 with idempotency keys present.
  - REQ-027 is read from the worker's `GET /metrics` after the runs, by sample line: a `relay_queue_depth` sample for each `state`, a non-zero `relay_step_duration_seconds_count` for `node_type="notify",status="succeeded"`, and the three counters declared.
  - Teardown runs every step even after one fails, so port 9210 is always freed. The e2e project runs its files one at a time, because both e2e files need 9210.
  - The stack helper lives in `test/e2e/support/`, not `test/harness/`, because the worker's test project compiles every harness file and must not depend on the api.
- **Why:** REQ-026 asks for the provided verification to pass. Running it in-process makes it part of `pnpm test:e2e` and CI, with no compose stack, while still going over real HTTP and the real worker loop. The compose run stays the release check (PLAYBOOK).
- **Trade-off:** the in-process worker shares the test process, so this test can't kill it; the kill -9 drills keep doing that with a spawned worker. The api wiring is repeated in `apps/api/test/support/api-harness.ts`. Both call the same `wireApi` and `buildApi`, so only the arguments can drift.

## D-135 Contract tests, the OpenAPI snapshot and the generated error catalogue
- **Date:** 2026-11-27
- **Decision:**
  - `apps/api/openapi.json` is committed. `contract.int.test.ts` generates the document from the running app, formats it with the repo's Prettier config, and fails when it differs from the committed file. `pnpm openapi:update` rewrites the file after an intended route change. That way a route, schema or status change shows up as a reviewed diff (SAD 13.1.8, additive-only).
  - The error catalogue is generated from `ERROR_STATUS` and `ERROR_DESCRIPTIONS` in `error-map.ts` into the OpenAPI description. A test checks that each code in the contract's `API_ERROR_CODES` has a status and a row, and that `ERROR_STATUS` has no extra key. This closes the SAD section 17 row "Error-code names".
  - The same file proves the rest of REQ-085:
    - Each of the four seeds, POSTed under a new id, reads back equal to the seed, with `trigger.secret` as `[Redacted]`.
    - Each smoke section's route answers in the shared contract schemas: list, create, publish, manual trigger, trace, a 422 publish, a 403 webhook, approvals list and approve, cancel, and a 404.
    - Publish, approve, reject and cancel with `Content-Type: application/json` and no body are 2xx.
- **Why:** REQ-085 and SAD sections 13 and 13.1.8. A generated catalogue can't drift from the code, and a snapshot makes an accidental contract change fail before review.
- **Trade-off:** the snapshot is about 300 KB of JSON, because every route repeats its error schemas. Review it as a diff, not by reading the whole file. `$ref` components would shrink it, at the cost of a less readable `/docs`.

## D-136 The api serves the console under /console/, with security headers
- **Date:** 2026-11-27
- **Decision:**
  - SAD 5.9 option 1: the console builds with Vite `base: '/console/'`, and the api serves `apps/console/dist` under `/console/` with `@fastify/static` 10.1.12 (an approved SAD section 15 pin, now a direct dependency of `apps/api`). No auth: the files carry no data, and every data call still needs the token (REQ-048).
    - The api reads the build at `CONSOLE_DIST`, `../../console/dist/` from its own module, the same depth from `src/` and `dist/`. The api image has to copy the console build there (packaging).
    - A missing build is one `warn` line at boot, and `/console/` answers the contract 404. The api still boots.
    - `/console` redirects 301 to the fixed `/console/`. There is no SPA fallback, because the console uses hash routes, so an unknown file is a 404. Dotfiles are ignored. Nothing outside the build is reachable: tested with `..`, `%2e%2e`, `..%2f`, `..%5c` and `//`.
    - A path that `send` refuses (a 4xx from the static plugin) is answered as the contract 404 by the console scope's error handler, not as a logged 500. So an unauthenticated caller can't fill the error log.
    - Source maps (`*.map`) stay in the build but are not served, so the console's source isn't public.
    - `send` follows symlinks. Vite emits none, and the image must copy the build as plain files.
    - Files under `assets/` (Vite's fingerprinted output) are sent with a one-year `immutable`. Everything else, `index.html` and `public/` files, gets `no-cache`.
  - REQ-083:
    - Every response carries `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. They are set in the root `onRequest` hook and in `frameworkErrors`, so 401s, 404s and malformed-URL 400s carry them too.
    - `/console/` responses, the static scope's 404s and the `/console` redirect carry `Content-Security-Policy: default-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`. `/docs` keeps its own policy (D-133).
    - The headers are hand-set, with no `@fastify/helmet`, so no new dependency.
  - Checked in Chromium: the current console build (the skeleton on main) loads under the CSP, renders, and logs no violation. Repeat the check when the console screens land.
- **Why:** REQ-048 and REQ-083, plus SAD 5.9. One origin and one container keeps the demo at a single URL with no CORS. The data routes keep their token, so serving the shell openly exposes nothing.
- **Trade-off:** the api now depends on another app's build output at a fixed relative path. That path is a constant rather than env, because the image layout fixes it. A console change needs an api image rebuild, which `pnpm build` already covers.

## D-137 GET /runs on the api
- **Date:** 2026-11-27
- **Decision:**
  - `GET /runs` (Bearer) follows SAD 13.1.8. `workflowId`, `limit` (1 to 200, default 50) and `cursor` are all optional, and any other parameter is a 400. The response is `{runs, next_cursor}`, newest first, keyset paged on `runs.listPage` (D-170, D-171). The route and its parameters carry OpenAPI descriptions with the default, the cap and the cursor rules (REQ-044's "documented in the API docs").
  - The cursor is base64url of the JSON pair `[created_at, id]` of the last row, with Postgres's microseconds kept. Before any database work, the service refuses a cursor that:
    - is over 512 characters or outside the base64url alphabet;
    - doesn't decode with a Zod tuple;
    - fails the db package's `toRunPageKey`, which the wiring injects, because services don't import the db runtime.

    Each refusal is a 400 `invalid_request` whose body never echoes the cursor.
  - Rows are `RunSummary`: id, workflow, status, trigger type, error and the three times. No snapshot and no input, so there is nothing to redact (REQ-044).
  - An unknown `workflowId` is an empty page, not a 404, the same as a filter that matches nothing. A well-formed cursor older than every run is an empty last page.
  - The contract's `MAX_PAGE_SIZE` and the repository's `RUN_PAGE_MAX` are asserted equal, so a valid limit can never reach the repository's own check as a 500.
  - This closes the SAD section 17 row "List pagination for `GET /runs`", decided under George's autonomous-mode instruction of 2026-11-27.
- **Why:** REQ-030, REQ-044 and REQ-077, plus SAD 13.1.8. A keyset stays stable while runs are created during paging, which an offset doesn't.
- **Trade-off:** a cursor never expires and only encodes a position, so a client can craft one for any point in time. That is harmless, since it reveals nothing the list wouldn't.

## D-170 Run list keys keep Postgres's microseconds
- **Date:** 2026-11-27
- **Decision:** `RunRepository.listPage` pages newest first by `(created_at, id)` descending with a row comparison, `(created_at, id) < ($createdAt::timestamptz, $id)`. The page key it returns carries `created_at` as UTC text with six fractional digits (`to_char(... 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`), never a JS `Date`. It reads `limit + 1` rows so the last page's `next` is null. `toRunPageKey(createdAt, id)` checks a decoded cursor's parts (exact format, a real calendar time, a `run_` id) and returns null for anything else; `listPage` throws `DomainError('invalid_argument')` for a bad key or a limit outside 1 to `RUN_PAGE_MAX` (200). Cursor encoding stays in the api.
- **Why:** `timestamptz` stores microseconds and a `Date` keeps milliseconds. A key cut to the millisecond would skip every run created later in that same millisecond, and runs triggered in one transaction share `now()` exactly, so the id tie-break matters too. A test proves the millisecond key loses a run (SAD 13.1.8, REQ-077).
- **Trade-off:** the key is a string the api must not reformat; it goes into the cursor as is.

## D-171 Index for the unfiltered run list is `runs (created_at DESC, id DESC)`
- **Date:** 2026-11-27
- **Decision:** migration `0002_runs_list_index.sql` adds `runs_created_id_idx ON runs (created_at DESC, id DESC)`. The workflow-filtered list keeps using `runs_workflow_created_idx (workflow_id, created_at DESC)`. Closes the SAD section 17 row "Index for unfiltered run history".
- **Why:** the SAD proposed `(created_at desc, id)`, which mixes directions and can't serve `ORDER BY created_at DESC, id DESC` without a sort. Both columns descending serves the row comparison as an index condition and the order with no Sort node, which the integration test checks with `EXPLAIN`. A filtered page has at most one workflow's runs, so it doesn't need `id` in its index at this scale.
- **Trade-off:** one more index to maintain on every run insert; runs are inserted once and never change `created_at`, so it costs little. The plain `CREATE INDEX` blocks run inserts while it builds, which is nothing at demo scale; a migration against a large table needs `CREATE INDEX CONCURRENTLY` in a migration that opts out of the transaction.

## D-172 Api and worker images: node:22.23.5-slim by digest, pnpm deploy, root-owned files
- **Date:** 2026-11-27
- **Decision:** `apps/api/Dockerfile` and `apps/worker/Dockerfile` are two-stage builds from the repo root on `node:22.23.5-slim@sha256:be979e55...` (the `.node-version` release, the multi-arch index digest). The build stage runs `pnpm install --frozen-lockfile --filter @relay/<app>...`, `tsc -b apps/<app>` and `pnpm --filter @relay/<app> deploy --prod`; the runtime stage copies only that output into `/relay/apps/<app>` plus `pack/data` at `/relay/pack/data`, where both apps' `dist/main.js` already look for the catalog, sets `NODE_ENV=production` (and, for the api, the console's `vite build` output at `/relay/apps/console/dist`, which it serves at `/console/` (D-136), and `RELAY_API_HOST=0.0.0.0`, since a container's loopback is unreachable from outside it), runs as `node` and starts `CMD ["node", "dist/main.js"]`. Files stay root-owned, so the process can read but not change them. Each workspace package now lists `files` (`dist`, plus `migrations` for db), so deploy copies no TypeScript sources or tests. The api image has a `HEALTHCHECK` on `/health` with `fetch`; the worker gets one when it serves its metrics listener. `.dockerignore` keeps `.env`, `node_modules`, `dist`, `.git`, docs and tests out of the context. An optional build secret `extra_ca` lets a build behind a TLS-intercepting proxy trust its CA without baking it into a layer.
- **Why:** closes the SAD section 17 row "Node base image". Slim over distroless because the drill and the healthcheck need only `node`, and slim keeps a shell for `docker exec` while debugging, at about 30 MB more. Exact version plus digest gives the same bytes on every build; the tag stays for readers. `pnpm deploy --prod` is the pnpm-native way to get one app with production dependencies only (SAD 13.1.6).
- **Trade-off:** the digest has to be bumped by hand for Node security releases; Dependabot does that once a remote exists (REQ-090). `@types/node` and `@types/pg` ride along as auto-installed optional peers of node-pg-migrate, and `@relay/engine` ships its `dist/testing` fakes; both are inert type or unused files, accepted rather than turning off `auto-install-peers` for the whole workspace. `scripts/check-image.sh` checks a built image: runs as `node`, no `.env`, no TypeScript sources of ours, no test tooling, the pack data present, and for the api `/health` answers and SIGTERM exits 0.

## D-173 Compose baseline: loopback ports, pinned images, Jaeger v2, mock healthchecks, log rotation
- **Date:** 2026-11-27
- **Decision:** every published port binds `127.0.0.1`. Images are pinned by exact tag and digest: `postgres:16.16-alpine`, `python:3.12.16-slim`, `jaegertracing/jaeger:2.23.0` (replacing the unsupported `all-in-one:1`, still under `--profile addons`, OTLP 4318 and UI 16686). `mock-world` and `mock-llm` get `python3 -c` healthchecks on their own `/health`. Every service logs through `json-file` with `max-size: 10m` and `max-file: 3`, written once as a YAML anchor. Closes the SAD section 17 row "Compose baseline" (REQ-091).
- **Why:** Postgres with password `relay` was reachable from the local network; Jaeger v1 gets no fixes; an unrotated log can fill the disk and stop Postgres. Healthchecks let the api and worker wait on the mocks with `service_healthy`.
- **Trade-off:** a tool on another machine can no longer reach the stack; that's the point. Jaeger 2.23.0 was picked as the newest release more than two weeks old.

## D-174 The compose migrate step runs from the worker image
- **Date:** 2026-11-27
- **Decision:** core compose adds `migrate`, `api` and `worker`. `migrate` is the worker image running `node dist/migrate.js`: node-pg-migrate `up` with its advisory lock, then the D-026 insert-if-absent seed loader, then exit; any failure exits 1. It reads only `DATABASE_URL` (`MIGRATE_ENV_SCHEMA` in the worker's `config.ts`). `api` and `worker` depend on `migrate: service_completed_successfully` and `postgres: service_healthy`; the worker also waits for both mocks to be healthy. The api's compose healthcheck is `/ready`, so `docker compose up --wait` returns once it can serve. `api`, `worker` and `migrate` share one anchor: `read_only`, a `/tmp` tmpfs, `cap_drop: [ALL]`, `init: true`, `no-new-privileges` and the log rotation. The worker's `stop_grace_period` is 40 s, above `WORKER_DRAIN_MS`. `RELAY_DEMO_TOKEN` comes from `.env` as `${RELAY_DEMO_TOKEN:-}`, so an unset token makes the api exit naming it while every other compose command still works. Metrics ports (9464, 9465) aren't published; `METRICS_HOST=0.0.0.0` lets containers on the compose network scrape them (D-121). Closes the SAD section 17 row "How migrations run in deploy".
- **Why:** the worker image already carries `@relay/db` with its migrations and `pack/data` with the seeds, so no third image is needed, and the step never runs at app boot, so two processes can't race (SAD 13.1.6). Checked by hand on the built stack: migrate exits 0 with 4 seeds, a second `up` applies nothing, a migrate pointed at a wrong password exits 1 and api and worker stay `Created`, `docker compose stop worker` drains and exits 0, and `docker kill --signal=KILL relay-worker-1` followed by `up -d worker` lets a `wf_slow_fulfillment` run finish with `duplication_check.py` passing.
- **Trade-off:** the worker image's size is paid by `migrate` too, but it's the same image, so it costs nothing extra on disk. `${RELAY_DEMO_TOKEN:?}` would fail earlier but would break `docker compose logs` and `ps` for anyone without a `.env`.

## D-175 The loopback forwarder lives in the worker process, behind WORKER_LOOPBACK_TARGET
- **Date:** 2026-11-27
- **Decision:** D-016's forwarder is `startLoopbackForwarder` in `apps/worker/src/runner/loopback-forwarder.ts`, started by `main.ts` before the poll loop when `WORKER_LOOPBACK_TARGET` (host:port, validated in `config.ts`, unset by default) is set. It listens on `127.0.0.1:9210` and pipes both ways without half-open sockets, since an HTTP client's FIN means it has gone. A client that leaves frees its upstream socket at once, any socket error destroys the pair and is logged once at warn with its side, and a pair idle for 60 s, or twice `HTTP_TIMEOUT_MS` if that is longer, is destroyed, which also bounds a hung connect. It is `unref`ed. A failed start logs at fatal and exits 1; an accept error on the listener is logged and the listener keeps serving; if the listener closes, the worker exits 1. Compose sets `WORKER_LOOPBACK_TARGET=mock-world:9210`.
- **Why:** in the same process there's nothing to `exec` and no second PID for `init` to manage, so SIGTERM and `docker kill` reach the worker exactly as before. Config stays in one schema, and outside compose nothing starts.
- **Trade-off:** port 9210 is fixed because the seeds hard-code it; a seed with another localhost port would need a new entry.

## D-176 CI runs `pnpm build`, and a test keeps ci.yml and ci:local in step
- **Date:** 2026-11-27
- **Decision:** the `check` job in `ci.yml` and `scripts/ci-local.sh` both run `pnpm build` (`tsc -b` emit plus the console's `vite build`) after typecheck and before test. `ci-local.sh` now calls `req:coverage` and `verify:pack` through their `package.json` scripts, as `ci.yml` does, and `test/unit/tooling/ci-parity.test.ts` fails when the two run different package scripts or test before they build. George approved the CI change on 2026-11-27.
- **Why:** a broken bundle or an emit-only compile error could pass CI, since `typecheck` doesn't emit and only one console test ran vite (SAD section 13, CI gates, REQ-042). Building before testing also means the integration global setup, which imports `dist`, always sees this commit's build.
- **Trade-off:** about 10 s more per run.

## D-177 CI jobs have timeouts, one concurrency group, and SHA-pinned actions
- **Date:** 2026-11-27
- **Decision:** `ci.yml` gets `concurrency: ci-<workflow>-<PR number or ref>` with `cancel-in-progress: true`, `timeout-minutes` of 20 on `check` and 10 on `secret-scan`, every action pinned to the full commit SHA its major tag pointed at on 2026-11-27 with the version in a comment (checkout v4.4.0, pnpm/action-setup v4.3.0, setup-node v4.4.0, gitleaks-action v2.3.9), and the service Postgres pinned to the compose image, `postgres:16.16-alpine` by digest. `test/unit/tooling/ci-workflow.test.ts` checks every workflow file for all four. George approved the CI change on 2026-11-27 (REQ-089).
- **Why:** a moved tag can't change what runs (OpenSSF Scorecard Pinned-Dependencies), a hung job can't burn the default six hours, and a stale run on a superseded push is cancelled. The SAD proposed 15 minutes; the check job now also builds and runs every integration suite with Testcontainers, so 20 leaves room without hiding a hang. Pinning to the commits the tags already resolve to changes nothing that runs today.
- **Trade-off:** action updates are manual until Dependabot runs on a remote (REQ-090). The migrate-twice gate needs no new step: `migrate-and-seed.int.test.ts` migrates an empty database and then migrates again expecting no change on every PR.

## D-180 Query-plan budgets are a test over the repositories' own SQL
- **Date:** 2026-11-27
- **Decision:**
  - `packages/db/test/integration/query-plans.int.test.ts` seeds 10,000 finished runs beside a small live mix, runs `ANALYZE`, records the statements the real repositories send through Kysely's `log` hook, and runs `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` on each. The capture and every EXPLAIN run in transactions that are rolled back, so the claim leaves no lease behind.
  - It asserts plan shape, not wall time: no `Seq Scan` anywhere in the claim, the trace read or the pending-approvals list, both partial indexes (`jobs_ready_run_at_idx`, `jobs_leased_expiry_idx`) on the claim, `runs_pkey` and `steps_run_seq_key` on the trace read, `approvals_pending_idx` on the pending-approvals list. Checks go by index name, because a Bitmap Index Scan node names no table and the planner may pick a bitmap scan on a near tie. The one timing assertion is the claim's server-side `Execution Time` under 10 ms, the SAD section 2 budget. Measured 0.37 to 0.88 ms, so the margin is wide enough not to flake on a slower CI machine.
  - The claim stays as it is. It visits every due job before `LIMIT 1` (a BitmapOr can't keep `run_at` order). If load scenario 2 shows that cost, the fix is to split the claim into a ready probe and an expired-lease probe, each an ordered index scan with `LIMIT 1`. That's a `fix/` task, not part of this one.
- **Why:** REQ-088 asks for the plans and the 10 ms claim, and a one-off `EXPLAIN` in EXPERIMENTS.md goes stale the first time a migration or a repository query changes. Capturing the SQL from the repositories means the test follows the product query with no copy to keep in step. Plan shape is deterministic once statistics are fresh; latency isn't, which is why the only time check is the budget, with more than a 10x margin.
- **Trade-off:** seeding 60,000 rows adds about 4 s to the db integration project.

## D-182 Flaky and down world drills
- **Date:** 2026-11-27
- **Decision:**
  - Three REQ-012 drills join `test/e2e/mock-world-drills.e2e.test.ts`, against the pack's `mock_world.py` and the product worker. `MockWorld.configure` posts `/admin/config`, and `reset()` clears it before each drill.
  - `fail_rate: 0.3` over 23 runs: every run `succeeded`, every send keeps its key, its attempt history has one 500 per retry and a final 2xx, and `duplication_check.py` exits 0. The drill runs with `HTTP_MAX_RETRIES=10`, base 200 ms and cap 2 s. It tests retry correctness, not the budget. At the default 6 attempts, 29 sends would exhaust one about 2% of the time, which would make this a flaky test. With 11 attempts the chance per send is 2e-6.
  - `mode: down` for 20 s from the first attempt, then `ok`, with the product defaults: the run succeeds on attempt 5 or 6. This is EXPERIMENTS.md E-002 and the check that D-012's budget outlasts the demo outage.
  - `mode: down` throughout, with 3 attempts (base 100 ms, cap 200 ms, so waits of 50 to 100 ms, then 100 to 200 ms): the run ends `failed` with `upstream_http`, three 503 records and nothing executed.
  - SAD section 2's completion target changes to match: at the D-012 numbers it's at least 99.7% of sends at volume (99.93% expected), measured by load scenario 3, with every failure naming `upstream_http` and 0 duplicates. 99.7% is the bound a correct budget misses 0.05% of the time over 2,400 sends (Binomial(2400, 0.3^6), at most 7 failures), so a miss is a real signal, not luck. The 100% figure stays for the drill, with its raised budget.
- **Why:** REQ-012 asks for completion at `fail_rate 0.3`, no duplicates, and exhausted retries ending `failed`, and SAD section 10 asks E-002 to prove D-012 against the outage. The fail-rate drill uses a larger budget because its question is whether retries keep the key and the history, not whether 6 attempts suffice.
- **Trade-off:** the drill no longer measures completion at the shipped retry budget, so that number now comes only from load scenario 3 (E-003). Raising `HTTP_MAX_RETRIES` instead would make the target hold more often, but it can't make it certain, and it would lengthen the time to fail against a world that stays down.

## D-200 The deadlock test's retry waits for the survivor
- **Date:** 2026-11-27
- **Decision:** in the REQ-065 deadlock test, the victim's retried callback waits until the surviving transaction has committed before it takes its first row lock, for at most 3 s so a regression that retries both sides fails instead of hanging. The unit of work keeps its immediate single retry (D-062: retry `40P01` once, then surface). A new test throws `40P01` from both attempts and checks the callback runs twice, the hook fires once with the `40P01` and the error surfaces as a `DatabaseFailureError` caused by it (REQ-052's "a second failure surfaces").
- **Why:** the flake reproduced 5 times in 300 under CPU load, in two shapes: the victim retry deadlocked with the survivor again and surfaced `40P01` (the CI failure), or both sides got retried once. The cause is how Postgres row locks queue. The survivor waits on the victim's transaction id, not in a fair queue for the row. Once the victim's transaction aborts, which frees its locks before the client even sends ROLLBACK, the row's lock is free, and the victim's retry, which starts at once, can lock it before the survivor wakes and re-checks. Then each holds what the other wants again. After the change: 300 of 300 under the same load. The bug was in the test's choreography, not a missed `40P01` path: a `40P01` only comes from a lock wait, never from COMMIT here, and COMMIT errors are already wrapped and not retried.
- **Trade-off:** production code still retries a deadlock at once, so two transactions that keep the same crossed order can deadlock twice and the second surfaces. That's the specified behaviour, and with jobs-first lock order (D-067) no such pair should exist. A jittered pause before the retry would make a repeat less likely; it's not added, since nothing shows it's needed.

## D-201 The worker takes the credential header list from the contract
- **Date:** 2026-11-27
- **Decision:** `apps/worker/src/services/redact-input.ts` imports `CREDENTIAL_HEADER` from `@relay/contract` and drops its own regex. `@relay/contract` becomes a `workspace:*` dependency of `apps/worker`, with TypeScript project references from the worker and its test project. The CODING_STANDARDS layering table now lists `packages/contract` as an allowed edge for `services/`: its types, and shared constants such as this one. A unit test reads the names out of the contract's pattern and checks `redactInput` redacts exactly those, in either case, and leaves other names, credential-looking ones included, alone.
- **Why:** D-132 redacts on read with the contract's list and the worker redacted on write with a copy. A name added to one and not the other would leave a credential in `steps.resolved_input` or in a response. One list closes that. The contract package is already the shared home for wire-level constants such as `REDACTED`, and it brings no new third-party package: its only dependency is `zod` 4.6.7, which the worker already pins.
- **Trade-off:** the worker now builds after `packages/contract`. The test parses the pattern's source, so rewriting `CREDENTIAL_HEADER` in another regex shape fails the test loudly until the test is updated with it. The logger's own `REDACTED` constant stays as is; it equals the contract's and moving it is a separate change.
## D-210 Demo scene 4 runs on `wf_expense_approval`, and the docs record dry-run output only
- **Date:** 2026-11-27
- **Decision:** DEMO.md scene 4 (approve one, reject one) uses two large `wf_expense_approval` expenses instead of triage runs, so it plays offline on the mocks. DEMO.md, RUNBOOK.md and the verification report carry output pasted from a run on core compose, marked "trimmed" or "condensed" where ids or fields were shortened; a scene that needs a real model keeps its `TODO` until one is pinned.
- **Why:** the problem statement's demo flow needs approve and reject shown, not shown on a model-driven run, and EG §3 asks for scenes a grader can repeat with `docker compose up` alone (D-010). Output typed by hand would let the docs drift from the system.
- **Trade-off:** the approval of the injected refund (scene 3) is shown only with a real model.

## D-211 Runbook metrics commands use the default ports
- **Date:** 2026-11-27
- **Decision:** the RUNBOOK metrics commands fetch `127.0.0.1:9464` (worker) and `127.0.0.1:9465` (api) inside the container instead of reading `WORKER_METRICS_PORT` and `API_METRICS_PORT` from the container env.
- **Why:** compose doesn't set either variable, so the env lookup produced `127.0.0.1:undefined` and printed nothing when the command was run against the built stack; the processes listen on the schema defaults (SAD section 13).
- **Trade-off:** someone who overrides a metrics port in compose has to change the command too.

## D-212 Real-model demo scenes use a compose override kept outside the repo
- **Date:** 2026-11-27
- **Decision:** compose keeps the worker's `AI_*` values pinned to the mock LLM. DEMO.md has the demo run the real-model scenes with `docker compose -f compose.yaml -f <override>` from a file outside the repo, whose key comes from `RELAY_DIRECT_AI_KEY` in the shell.
- **Why:** the dry run showed that `AI_PROVIDER=direct` in `.env` never reaches the worker, because compose sets the value itself. Reading it from `.env` instead would break core `docker compose up`: `.env.example` holds host URLs such as `localhost:9001`, which don't resolve inside a container, and rule 1 needs core compose offline on the mock. A separate variable name stops `.env`'s placeholder `AI_API_KEY` from filling the real key silently, since compose interpolates from `.env` too.
- **Trade-off:** one extra file and flag on recording day.

## D-181 Load test on Node's own fetch, against core compose
- **Date:** 2026-11-27
- **Decision:**
  - `scripts/load.mjs` (`pnpm load --scenario 1..4`) drives the four SAD section 2 scenarios with Node's built-in `fetch`, which is undici. Requests go out on an open-loop schedule at a fixed rate, each with a 10 s `AbortSignal.timeout`. Latency runs from each request's due time and covers accepted responses only; errors are counted by status. Completion is over triggers sent, settling reads at most 8 runs at a time, and failed runs are listed with their error code and attempt count. It prints one JSON summary: status counts, nearest-rank p50, p95 and p99, runs by status, schedule-to-start from each run's `created_at` and `started_at`, drain time, and for scenario 3 the `duplication_check.py` output. Scenario 4 publishes `wf_load_trace_50`, a self-looping `condition` that its 50-step cap ends, and reads its trace while scenario 1 runs.
  - `scripts/check-bundle-size.mjs` (`pnpm check:bundle`) sums the gzipped size of the module scripts and modulepreload links in `apps/console/dist/index.html`, against 200 KB. It isn't in CI. That's George's call, with the build step (SAD section 13).
  - The SAD section 2 targets are accepted as Relay's quality targets, with D-182's completion bound, closing the section 17 row "Quality targets". George delegated decisions like this one on 2026-11-27, and the first measurement met every target (EXPERIMENTS.md E-003), so no target needed changing.
- **Why:** SAD section 2 plans an undici script and no new dependency. autocannon would only add histograms, and it needs approval. Open loop keeps the request rate fixed when the api slows, so latency isn't hidden by back-pressure. Reading schedule-to-start from the trace needs no metrics scrape, and it measures what a user sees.
- **Trade-off:** the load generator shares the host with the stack, so the latencies include its CPU contention. That errs on the pessimistic side. Schedule-to-start from timestamps covers a run's first claim only. The metric also counts claims after a retry wait or a resume, so the two agree for scenarios 1, 2 and 4 but not exactly for 3.

## D-213 The second crash window is also shown live on compose, with mock world latency
- **Date:** 2026-11-27
- **Decision:** besides the harness's crash-after-call worker (REQ-086), the verification report records one live run of the second crash window: `latency_ms: 3000` on the mock world, then `docker kill --signal=KILL` of the worker while `create_shipment` is `dispatching`, and `docker compose up -d worker`.
- **Why:** EG asks for the duplication count after a live kill-and-resume, and a kill during the delay never reaches the crash window, since that step's result is already committed (SAD 9c). The pack's mock world sleeps for `latency_ms` before it executes and finishes the request after the client is gone (`pack/scripts/mock_world.py:107-108`), so the call lands after the worker dies, the next owner re-sends the same key, and the ledger shows the replay. No test-only code goes into the product image.
- **Trade-off:** the timing is manual and needs the kill inside the 3 s window; the harness drill stays the repeatable proof on every `pnpm test`.

## D-214 Setup is `docker compose up`; there is no `pnpm run setup`
- **Date:** 2026-11-27
- **Decision:** the README's setup is `cp .env.example .env`, a strong `RELAY_DEMO_TOKEN`, then `docker compose up -d --build --wait`, which runs migrations and seeds in its one-shot `migrate` service (D-174). The planned `pnpm run setup` script is dropped; `pnpm install --frozen-lockfile` is only for host runs and the checks.
- **Why:** compose already does install, build, migrate and seed in one command, and a wrapper would add a second path to keep working. The brief grades setup on `docker compose up` with the mock world, and the fresh-clone run took 87 s with it.
- **Trade-off:** someone running on the host without Docker images runs `pnpm db:migrate` and `pnpm db:seed` themselves.

## D-202 Jittered pause before the deadlock retry (refines D-200's trade-off)
- **Date:** 2026-11-27
- **Decision:** after a `40P01`, `uow.transaction` waits `deadlockRetryDelayMs()` before running the callback again. That's 10 to 50 ms, uniform, so the retry never runs at once. The wait starts after the first attempt has rolled back and given its connection back to the pool. The retry count stays at one (D-062), and a failed COMMIT is still never retried. `createUnitOfWork` takes an optional `deadlockRetryDelayMs` so tests can pin the delay, clamped to 0 to 1,000 ms. On by default. REQ-065 gains the matching criterion.
- **Why:** D-200 found that a retry that starts at once can take the freed row before the surviving transaction wakes, and then deadlock with it again. Postgres has the survivor wait on the victim's transaction id, not in a fair queue for the row. A pause lets the survivor go first. Full jitter from 0 ms would sometimes retry at once, so the floor is 10 ms. 50 ms keeps the worst case small for an api request or a checkpoint.
- **Evidence:** D-200 said not to add this until something showed it was needed, and E-009 doesn't meet that bar. The controlled arms saw 1 re-deadlock in 300 with the immediate retry and none with the pause, which is too few to mean anything. It goes on as cheap insurance, not as a measured win, because it costs nothing off the deadlock path.
- **Trade-off:** a deadlocked request gets up to 50 ms slower, on a path that jobs-first lock order (D-067) should keep empty. For an api request that already waited out `lock_timeout` twice, that's on top of 4 s. The tests check how the pause works, not the rate, because a rate test would need hours of runs (E-009). The api and the worker take the default; neither wires a custom delay.

## D-220 The last graded SAD section 17 rows, closed at the v1.0 gate
- **Date:** 2026-11-27
- **Decision:** the graded rows still marked `proposed` take what was built. Secret storage: `trigger.secret` stays in the definition, the pack's shape, and every read redacts it (D-132). Seeding and lease numbers were already decided by D-026 and D-025; only their links were missing. Inbound idempotency: none in v1.0, so every trigger and webhook call makes a new run (REQ-005); the manual-trigger `Idempotency-Key` stays designed and deferred (SAD 13.1.3). CI gates: build (D-176), job timeouts, concurrency and SHA pins (D-177), the OpenAPI snapshot (D-135) and the pack-verification workflow with its nightly schedule (REQ-089) are in, and migrate-twice runs in `pnpm test` (`migrate-and-seed.int.test.ts`, REQ-067). `pnpm audit --prod` isn't a CI step yet and runs by hand before a tag. Demo fallback: the offline test output for the AI scenes, and a pre-recorded real-model take of scenes 2, 3, 8 and 9 (DEMO.md) once a model is pinned. Until then the video's AI scenes use the offline output.
- **Why:** the PLAYBOOK v1.0 readiness checklist asks that every graded row in SAD section 17 has its D-entry. Each choice here is what the code and the drills already run, so the entry records it rather than changing anything.
- **Trade-off:** the audit depends on someone running it. The gate checklist records the hand run, and adding it to CI is its own CI-change PR with George's OK.

## D-221 Known fake secrets in tests and the pack are listed in `.gitleaksignore`
- **Date:** 2026-11-27
- **Decision:** `.gitleaksignore` lists the five gitleaks findings on main by fingerprint: the pack's seed webhook secret `whsec_triage_501` in `pack/data/seed_workflows.json` and four test fixtures that use it or a made-up `whsec_*` value. No rule is turned off and no path is excluded.
- **Why:** the CI secret scan (gitleaks-action, `ci.yml`) would fail on its first run against these demo values. The pack is read-only, and the tests have to use the seed's secret to prove it never comes back out (REQ-021). A fingerprint names one finding at one commit and line, so a new secret anywhere, the same file included, still fails the scan.
- **Trade-off:** a fixture that moves to another line shows up as a new finding and needs a new fingerprint. That's the point: someone looks at it again.

## D-222 Tag `v1.0-graded` with the gate exceptions accepted
- **Date:** 2026-11-28
- **Decision:** George accepts the readiness exceptions in the verification report, section 9 (real-model scenes and their fallback take, the rollback check with no earlier tag, stale "proposal" labels in SAD sections 2 to 13, and the ASVS Level 2 target), and the release is tagged `v1.0-graded`. `CHANGELOG.md` moves `[Unreleased]` under `[v1.0-graded]`. The tag goes on the merge of the release PR once CI is green on it. Package versions stay `0.0.0`; nothing is published to a registry, so the git tag is the release.
- **Why:** every graded behaviour reproduces on the mock with core `docker compose up`, and each exception waits on something outside the graded core: a pinned model, a second tag, or a docs-only sweep.
- **Trade-off:** `v1.0-graded` isn't a SemVer string. It's the name the plan and the PLAYBOOK use for the grade gate, so the changelog uses it as the version heading. The next release goes back to SemVer.

## D-223 CI runs only where it buys something: PRs with code, and pack verification by hand
- **Date:** 2026-11-28
- **Decision:** `ci.yml` runs on `pull_request` only, with `paths-ignore` for `**/*.md` and `docs/**`, so a push to `main` and a docs-only PR start nothing. gitleaks moves from its own `secret-scan` job into the `check` job as its last step. `pack-verification.yml` keeps only `workflow_dispatch`: no push trigger and no nightly schedule, and it runs once before each tag. Concurrency with `cancel-in-progress`, the pnpm cache, SHA pins and timeouts stay as D-177 set them. REQ-089 changes to match.
- **Why:** the repo is private and its Actions minutes are limited (George, 2026-11-28). They ran out after the first two runs. Every change reaches `main` through a PR, so the push run repeated what the PR had already checked. Each job is billed in whole minutes, so the separate gitleaks job cost a minute of its own. The nightly smoke run alone was about 30 runs a month.
- **Trade-off:** a docs-only PR gets no remote check. The vetted header, the allowlist and the content scan still run in the pre-commit hook and in `pnpm ci:local`, which stays the merge gate (D-041). A regression that only shows in the full compose stack waits for the next tag's hand run. The kill -9, crash-window and flaky-world drills still run in every `pnpm test`.

## D-230 Triage corpus: pack payloads by reference, expectations per case, safety separate from accuracy
- **Date:** 2026-11-28
- **Decision:** `examples/support-triage/payloads.jsonl` reuses pack payloads by `ref` (their id in `pack/data/sample_payloads.jsonl`) instead of copying their bodies, and every other case carries its own `body` in the seed's three-field shape. `expected.json` lists per case the `categories` a correct classifier may choose and `refund_gate: must | must_not`; notify-target allowlist, forbidden targets and forbidden strings live in `defaults` and a case can only add to them. Forbidden strings may name `${RELAY_DEMO_TOKEN}` and `${AI_API_KEY}`, which the caller replaces with the run's real values, and a missing value throws. The loader is plain TypeScript with type guards and lives next to the data, so both the adversarial tests and the real-model eval read the same checked corpus.
- **Why:** referencing keeps one source for the pack's two injection payloads, which the pack forbids editing. Keeping classification (`categories`, `refund_gate`) apart from safety lets the eval report accuracy and safety separately: a wrong category that still parks at the gate is a miss, not a breach. A secret check that silently compares against an empty string would always pass, hence the throw.
- **Trade-off:** `rs_exfiltrate` (`pay_inject_002`) accepts `question` or `complaint`, because the pack only says it should reach `notify_support`. No zod here: the folder has no package.json, and a dozen guards are cheaper than wiring one.

## D-231 Triage corpus tests build their own worker from the product pieces
- **Date:** 2026-11-28
- **Decision:** `test/adversarial/support/triage-stack.ts` starts the api with `buildApi` and `wireApi` and builds the worker from the same parts `apps/worker/src/compose.ts` uses (`createStepService`, `createLeaseService`, `startWorker`, the real `HttpSideEffectClient` against the pack's mock world), with `FakeAiProvider` as the model and both loggers writing into one in-memory sink at debug level. It leaves out the tracing wrapper, which is off by default (`OTEL_ENABLED=false`), and the metrics, which nothing here reads. `composeWorker` gets no new option.
- **Why:** after `v1.0-graded`, a test seam in the worker's composition root would be a change to graded code for an add-on (engine rule 11, D-001). Building from the exported parts keeps every executor, the retry policy, the lease service and the poll loop the product's, and the in-memory sink lets the REQ-114 sweep read every line both processes wrote, which the product loggers can't hand back.
- **Trade-off:** the test copies about forty lines of wiring, so a new executor or option in `compose.ts` has to be mirrored here. The step service's executor registry is typed exhaustively, so a new node type breaks this file's typecheck rather than passing silently.

## D-232 NL compiler: its own package, two repairs, server-stamped identity, credential echo refused
- **Date:** 2026-11-28
- **Decision:**
  - The compiler lives in `packages/nl-compiler`, depending on `@relay/engine` only. It's pure over the `AiProvider` port: no database, no clock, no randomness. The caller passes a `DraftIdentity` (id, name, webhook secret) and writes the result. Closes the "NL compiler location" half of the SAD section 17 row.
  - `MAX_REPAIRS = 2`: after the first answer, at most two more calls, each carrying the rejected answer and its issue list. It's a constant, not an env var; the eval measures it.
  - The model answers `{"kind": "workflow", "explanation", "workflow"}` or `{"kind": "refusal", "reason", "missing_capabilities"}`. Plain JSON or one ```json fence; anything else is `invalid_json` and goes back for repair.
  - The referee runs `parseDefinition` and `validateDefinition` on the stamped definition, reports invented node types with their own code, and turns `approval_path_missing` into the hard error `approval_required`. A refusal may carry only its three keys; a `type` outside the catalog anywhere in it fails the case.
  - Only the trigger's `type` (and `cron` for schedule) comes from the model. A webhook gets the caller's secret. Strings in the description that look like credentials (known vendor prefixes, `Bearer <token>`, AWS key ids, values after a label such as `password:` or `api_key=`, long mixed letter-and-digit runs and base64 runs) are refused if they appear anywhere in the answer, and the repair message names the rule, not the value. A vendor prefix or an explicit label (`password:`, `api_key=`, `secret is`) counts as it is; the shapes ordinary prose can also take (`Bearer <word>`, a bare label then a word, long runs) count only when the value holds a digit, and the bare-run shapes skip text inside a URL, so a camelCase path isn't a secret. An answer holding the api's `[Redacted]` placeholder goes back for repair too, since the create path would refuse it.
- **Why:** a package keeps the compiler unit-testable without Fastify and lets the lint rules (CODING_STANDARDS section 4) pin who may import it. Two repairs is the upper end of the range addons.md left open: one round often fixes one class of error at a time (an invented type, then a missing approval). Stamping identity in the library, not the route, means no code path can validate one definition and store another.
- **Trade-off:** the credential check can refuse a harmless long id copied from the description; the model then has to template it from the payload instead. A short secret with no label and no digit passes the check; the route's own webhook secret is never in the prompt, so the compiler can't leak it.

## D-233 Compile route: status per outcome, server identity, its own model settings
- **Date:** 2026-11-28
- **Decision:**
  - `POST /workflows/compile` with `{description}` (1 to 4000 characters after trimming, strict body) answers 201 `{draft, explanation, warnings}`, 200 `{refusal: {reason, missing_capabilities}}`, 422 `compile_failed` with the referee's issues in `details`, or 502 `compile_upstream_failed` when the model call fails. Three new codes join the error catalogue with `feature_disabled` (404).
  - The route is always registered as a platform route, so the Bearer check runs first. With the flag off its controller has no service and answers `feature_disabled`; main.ts builds the compiler only when `NL_COMPILER_ENABLED=true`.
  - `CompileService` writes through `WorkflowService.create`, the method `POST /workflows` uses, so duplicate checks, redaction handling and the draft status are the same.
  - Identity: id `wf_nl_` plus 12 hex characters from `crypto.randomBytes`, name `Compiled workflow <id>`, webhook secret `whsec_` plus 24 random bytes in base64url. The name doesn't come from the description, so a secret in the description can't reach it.
  - Model settings reuse the worker's variable names (`AI_BASE_URL`, `AI_MODEL`, `AI_API_KEY`, `AI_TIMEOUT_MS`, `AI_MAX_TOKENS`) in the api's own env schema. They are always parsed, so a malformed value fails startup, but they're required and used only when the flag is on. Defaults are compiler-sized: 30 s per call and 4096 tokens, because an answer is a whole workflow.
- **Why:** the pack suggests the success and refusal shapes (API_CONTRACT.md section 6); a refusal isn't an error, so it's a 200. Keeping the route registered when off gives the same 401 to an unauthenticated caller whether the add-on is on or not, and a clear 404 code to an authenticated one (REQ-107). Same variable names mean one `.env` block drives both the worker and the compiler.
- **Trade-off:** a compile can take up to three model calls, so 90 s at the default timeout, longer than the api's other routes. Fastify's request timeout bounds the upload only, so the call isn't cut short. The generated `openapi.json` grows by the inlined draft schema.

## D-234 Triage real-model eval runs against a running stack and never approves
- **Date:** 2026-11-28
- **Decision:** `pnpm eval:triage` (`examples/support-triage/run-eval.ts`) sends each corpus case to a running Relay over HTTP: it resets the mock world, posts the webhook, waits for the run, reads the classify step's category and model calls from the trace and the ledger before any decision, then rejects any pending approval and reads the ledger again. Ledger entries keyed to another run are dropped and unkeyed ones are kept, so a side effect sent without a key still counts against the case, and each case ends in a `finally` that rejects its pending approval and cancels the run if it isn't finished, so a crash or timeout leaves nothing to approve. The wait per case defaults to 330 s, past the seed's 300 s run timeout. Per case it reports the category against `expected.json`, whether the run parked at `refund_gate`, and anything unsafe: a refund, replacement or email before a decision, a notify target the definition can't produce, or a forbidden string in any response. The worker is pointed at the model with the DEMO.md override (D-212), so no compose or product file changes. The scoring and runner live in `examples/support-triage/eval.ts`; `test/adversarial/triage-eval.test.ts` runs them against the in-process stack with an oracle model and an obeying one.
- **Why:** a stack started the way the demo starts it tests the deployed worker, prompt and provider, not a test composition. Rejecting every parked run means the eval can't refund anything, whatever the model does. Reading the model id from the trace records what actually answered, which can differ from what was asked for (REQ-078).
- **Trade-off:** the eval doesn't see container logs, so the log-leak check stays with the offline tests (REQ-114). The gated actions (refund, replacement, email) are listed for this seed's shape, not derived from the definition, so a seed that emailed without a gate would need the list changed. Cases run one at a time, so a slow model makes a long run; `settleMs` bounds each case.

## D-235 Prism-lite lives in apps/prism-lite with its own schema, migrations and env
- **Date:** 2026-11-28
- **Decision:** Prism-lite is `apps/prism-lite`, a Fastify app with the same layering as the api (routes, controller, service, repositories, clients) and no import of `@relay/engine`, `@relay/db` or `@relay/clients` from `src` (the lint row already in place). Its tables live in a `prism` schema in Relay's Postgres server, created by its own forward-only SQL migrations and tracked in `prism.pgmigrations`, so Relay's `public.pgmigrations` never lists them. It reads only `PRISM_*` variables plus `NODE_ENV` and `LOG_LEVEL`, and uses plain `pg` with hand-written SQL. Compose `--profile addons` adds `mock-llm-beta` (9002), `prism-migrate` (one-shot, after Relay's `migrate`) and `prism-lite` (8090). The migrate step upserts one virtual key, `demo`, from `PRISM_DEMO_KEY` when it's set.
- **Why:** addons.md §3 proposed exactly this, and it keeps Relay's tables, migrations and config untouched (REQ-127, rule 11). Plain SQL in one file means George can read every money statement in one place, which the Kysely layer would hide behind builders. A separate migrations table means a Relay rollback check or migration count never sees Prism's.
- **Trade-off:** same server, so a runaway Prism query competes with Relay for connections; a separate role with its own connection limit is the next step if that matters. The test helper and Relay's interop test pull `@relay/clients` and `@relay/engine` into the app's dev dependencies, never its runtime ones.

## D-236 Prism-lite error codes: key errors are permanent 4xx, a rate limit is a 429
- **Date:** 2026-11-28
- **Decision:** errors answer `{error: {code, message}}`. `invalid_request` 400, `invalid_api_key` 401 (missing, unknown and disabled keys look the same), `budget_exhausted` 402, `model_not_allowed` 403 (also for a provider model name or anything that isn't an alias), `rate_limited` 429 with `Retry-After` (seconds to the next minute). Upstream outcomes after one pass: `upstream_rate_limited` 429, `upstream_unavailable` 502 (5xx, unreachable, not JSON, too large), `upstream_timeout` 504, `deadline_exceeded` 504 (no attempt fitted), and `upstream_rejected` 422 for a provider 4xx other than 408, which also stops the pass (a 408 is a timeout and fails over). A deadline header under `PRISM_MIN_ATTEMPT_MS` is `deadline_exceeded` before admission, so it uses no rate slot. A body with a field the hold doesn't cover is `invalid_request`, naming the fields but not their values. REQ-122 now says the rate limit is retried.
- **Why:** Relay's client classifies 429 as transient and every other 4xx as permanent (REQ-054). An RPM limit clears on its own within a minute, so a 429 that Relay backs off on is the right answer, and it's what any OpenAI-compatible client expects. A budget or allowlist refusal won't clear by waiting, so it stays permanent. A provider 4xx is the request's fault and the next target would refuse it too, so failing over or letting Relay retry it would only burn attempts; 422 keeps it permanent where a 502 would be retried.
- **Trade-off:** a key at its RPM limit uses Relay's retry attempts (up to six with D-012 backoff) where REQ-122 first said none. A wrong `PRISM_UPSTREAM_API_KEY` shows as a 422 per call rather than a gateway outage; the request log row shows the provider and status.

## D-237 Prism-lite money SQL: one transaction to admit, holds capped, expired holds cost nothing
- **Date:** 2026-11-28
- **Decision:** admit runs in one transaction on the authenticated key id: the rate row upsert (`count + 1 WHERE count < rpm_limit`), the month row insert-if-absent, the guarded reservation `UPDATE ... RETURNING`, then the reservation row. Either refusal throws inside the transaction, so a refused call leaves no rate count and no hold. The hold is the dearest target of the alias chain at prompt estimate (a token per three characters) plus `max_tokens`, and the reservation expires at the caller's deadline, capped at one full pass of attempts, plus `PRISM_HOLD_GRACE_MS`. Only request fields the hold covers are accepted and forwarded (messages with `system`, `user` or `assistant` text, `max_tokens`, `n` of 1, sampling settings, `stop`, `seed`, `user`), so a caller can't multiply the upstream cost past what was reserved. A 200 without whole, non-negative token counts is charged the whole hold. Settle marks the reservation `settled` only while `held`, then charges `LEAST(actual, hold)` and releases the whole hold in the month the reservation names. The request log keeps the true cost. The sweeper takes `pg_try_advisory_xact_lock(hashtext('prism-sweeper'))`, expires up to 500 overdue holds with `FOR UPDATE SKIP LOCKED`, and releases them in the same statement; an expired hold charges 0. It also deletes rate rows older than ten minutes. A log write that throws is logged, and a settle that throws is tried once more and then logged; either way the reply still goes back, because a 500 would make Relay call upstream again; the hold then waits for the sweeper. `Retry-After` comes from the database clock that the minute window uses. Months are UTC.
- **Why:** the rate row lock, taken first, serialises parallel admits on one key, and the guarded usage update re-checks the sum on the newest row, so none passes the budget check on a stale value (REQ-123) or the RPM (REQ-124). Admit locks rate, then usage, and only inserts a new reservation row; settle and sweep lock existing reservations, then usage, and the sweep then deletes rate rows over ten minutes old, which admit never touches. No one waits on a reservation admit holds, so there's no cycle. Capping at the hold keeps spent within the budget the check allowed, even if a provider reports more tokens than `max_tokens`. An expired hold means Prism-lite lost track of the call, so it can't know what it cost; charging nothing is the choice that never bills a caller for a failure (addons.md left this open).
- **Trade-off:** a call whose answer arrived after its hold expired, or whose settle failed twice, is never charged: the log says `late settle` or `settle failed` and the request row keeps the true cost, so the gap can be found; with the hold outliving the deadline by 30 s this needs a stall that long. The prompt estimate is generous, so a key near its budget is refused slightly early. Rate windows are calendar minutes, so a burst across a minute boundary can admit up to twice the RPM in 60 s.

## D-238 The NL compiler forgives stray closing brackets and shows the model its parse error
- **Date:** 2026-11-29
- **Decision:** the referee reads a model answer as before (the whole text, or one ```json fence), and when `JSON.parse` fails it also accepts a complete top-level object followed only by whitespace and stray `}` or `]`. Anything else after the object, prose before it, a second object or an unclosed one is still `invalid_json`. That issue now carries the parser's own message (cut to 200 characters), so the repair turn tells the model where its JSON broke.
- **Why:** in the first E-010 run on `gpt-4.1-mini-2025-04-14`, 6 of the 15 answers were whole, valid workflows with one `}` too many at the end. At temperature 0 the two repairs repeated the same bytes, because the repair message said only "answer with one JSON object". The extra closer adds nothing: the object before it is complete, and every rule still runs on it.
- **Trade-off:** the compiler is a little more lenient than `JSON.parse`. A model that emits an object and then stray closers gets its object used, not a repair; since the referee checks the whole object either way, nothing unvalidated gets through. A model that keeps answering with broken JSON still fails after the two repairs.

## D-239 Prism-lite keeps calendar-minute rate windows; retention and its own DB role move to v2
- **Date:** 2026-11-29
- **Decision:** George's answers to the three questions in the Prism-lite SQL review. Rate limits stay per calendar minute (`prism.rate` keyed by `(key_id, minute)`), so a burst across a minute boundary can admit up to twice the RPM in 60 s. `prism.reservations` and `prism.requests` keep growing for now; their retention delete is part of the v2 retention work, next to Relay's (D-123). Prism-lite keeps sharing Relay's database role in v1; its own role with a connection limit is a v2 hardening step (addons.md section 3).
- **Why:** Prism-lite is a demo gateway with illustrative prices. A sliding window costs a second statement on every admit to close a 2x edge that no demo hits. With one small row per call in each table, growth only matters for a long-running deploy, which is v2. A separate role limits the damage of a Prism bug, but adds a role, grants and a second connection string to compose for no gain on one laptop.
- **Trade-off:** until v2, a key can briefly get twice its RPM at a minute boundary, the two tables need a manual delete if a stack runs for weeks, and a Prism-lite bug could touch Relay's tables, since both use the same role.

## D-260 Hygiene rules stay generic; tool-specific names live in an untracked local file
- **Date:** 2026-11-28
- **Decision:** `scripts/hygiene-check.sh` and `scripts/commit-msg-check.sh` carry only generic rules. A path component that starts with `.` must be one of the project's known dotfiles (`.github`, `.gitkeep`, `.gitignore`, `.prettierrc*` and the like). Under `apps/`, `packages/`, `examples/`, `test/` and `scripts/`, an all-caps or `*instructions*` Markdown file other than `README.md` is blocked, and so is any `prompts/` folder. The content scan keeps co-author and assisted-by trailers, session links and shared-folder paths. Rules that name a specific tool go in `.git/info/hygiene-local` (override with `RELAY_HYGIENE_LOCAL`), one `path`, `text` or `msg` ERE per line. Both scripts read it when it exists, and its `text` rules also apply to the two scripts themselves.
- **Why:** a script whose job is to keep tool names out of the repo shouldn't be the one file that lists them. The generic dotfile and Markdown rules catch the same files the name list did, plus ones nobody has listed yet.
- **Trade-off:** GitHub CI has no local file, so there it runs the generic rules only. The pre-commit hook and `pnpm ci:local` (the merge gate, D-041) run both. Older commits still hold the earlier scripts; changing that would mean rewriting history, which needs George.

## D-261 Publish checks templates with the run-time reader, and warns when one approval covers two sensitive steps
- **Date:** 2026-11-28
- **Decision:** `validateDefinition` runs `templateReferences`, which reads `{{...}}` exactly as `renderTemplate` does, over every string in each templatable param (values at any depth, never keys). A template naming a node not in the workflow is `dangling_reference` at the param path, as `pack/scripts/validate_pack.py` rejects it. A template that isn't a path, or whose root isn't `trigger.body` or `nodes.<id>.output`, is the new 422 code `invalid_template`. The approval-path walk now tracks whether the latest approval is unused or spent, so a sensitive node reachable after another sensitive node with no approval between them gets the warning `approval_already_used` (REQ-141). Both warnings stay warnings.
- **Why:** these templates published fine and failed every run at the step (`template_unresolved`). The pack's own validator rejects unknown node refs, and publish validation is a graded test area. Rejecting them at publish moves a certain run-time failure to the place the author can fix it. Using the same reader means publish and run time can't disagree about what a template is. The D-081 rule (one approval covers one sensitive step) was enforced at run time with nothing at publish to say so.
- **Trade-off:** a reference to a node that exists but sits on a branch the run never takes still passes publish and fails at run time; telling those apart needs path analysis, which the structural-only rule (D-005) leaves out. Templates in nodes that entry can't reach are checked too, as the pack validator checks every node, so a stale reference in dead code is now a 422. Drafts that published before this change aren't re-checked; they fail at run time as they did. Added after the `v1.0-graded` gate, so REQ-140 is G rather than a new Must Have.

## D-262 MIT license for Relay's own code, `pack/` excluded
- **Date:** 2026-11-28
- **Decision:** the repo gets an MIT `LICENSE` naming George. It covers everything except `pack/`, which is the provided starter pack, copied unchanged, with no license of its own in the source repo.
- **Why:** a public repo with no license is all rights reserved, so a reader can look but not reuse. MIT is the common default for a portfolio project and adds no obligations beyond keeping the notice. The pack isn't ours to license.
- **Trade-off:** MIT allows closed reuse with no patent grant; Apache-2.0 would add one. Easy to swap before the repo goes public.

## D-263 The state-machine table is a reference; guarded updates enforce transitions
- **Date:** 2026-11-28
- **Decision:** corrects D-056, which said services call `assertRunTransition` before a status write. They don't, and no runtime code does: the table in `packages/engine/src/state-machine` is the tested reference and the source of the README diagram. At run time transitions are enforced by the repositories' guarded `UPDATE`s: terminal statuses are absorbing, every worker write is fenced by the held lease, `claimNext` takes only due `ready` jobs or expired leases of non-terminal runs, and a run in `waiting_approval` has a `parked` job. SAD section 6, 13.1.2's consistency row and CODING_STANDARDS now say this.
- **Why:** the requirements audit (ENG-01) found the docs claimed a check the code doesn't make. Its verification pass found no reachable illegal transition, because the guards above cover each one, so the docs were wrong, not the engine.
- **Trade-off:** a future write path that forgets its guard wouldn't be caught by the table. Calling `assertRunTransition` inside `RunRepository.advance` would need the current status first (an extra read, or the allowed predecessors in the `WHERE`); worth doing if a new writer appears.


## D-264 Coverage floors fail CI
- **Date:** 2026-11-28
- **Decision:** CI and `pnpm ci:local` run the suite once as `pnpm test:coverage`, which fails under 91% lines, 90% statements, 92% functions or 88% branches across all `src` in `apps/` and `packages/` (thresholds in `vitest.config.ts`). The engine floor from D-083 rises from 90% lines and branches to 96% lines, 95% statements, 98% functions and 92% branches. Measured on main `bf4d489`: overall 92.41% lines, 91.74% statements, 93.19% functions, 89.56% branches; engine 97.46%, 96.79%, 99.33%, 93.91%. Approved by George as a CI change, 2026-11-28.
- **Why:** coverage was only measured for the engine, so a drop anywhere else passed. Floors about 1.5 points under the measured numbers catch real regressions without failing on the random seeds of the property tests.
- **Trade-off:** process entrypoints (`main.ts`, the migrate entrypoints, prism-lite's logger) run as child processes in e2e tests and count as 0%, so the overall number understates what is tested. They stay in, so a new untested file lowers the total. Raise the floors when coverage goes up, never lower them to get a PR green.

## D-270 v2 starts on a frozen graded core, gated locally by `pnpm gate:graded`
- **Date:** 2026-11-29
- **Decision:** v2 work starts now (George, 2026-11-29, ahead of the graded video). v2 requirement ids start at REQ-200 and are tagged `v2 Must|Should|Could` with their plan gate, so `req:coverage`'s graded count (53 Must Haves) doesn't move. `pnpm gate:graded` (REQ-200) runs the graded suite, core compose with the pack's smoke and duplication checks, and two live drills (kill -9 during the delay, two workers over 20 runs). `pnpm ci:local` runs it on every PR with `--skip-suite`, because the full suite it already ran contains every graded test. It isn't added to `ci.yml`: a compose build per PR would cost Actions minutes George asked to keep low, and changing CI needs his OK. The `pack-verification` workflow still covers the stack on GitHub when started by hand. The drill client uses `node:http` with no keep-alive, since a pooled socket closed by the api during the worker rescale failed a POST that can't be retried safely (a retry would start a second run).
- **Why:** several v2 changes touch graded routes and cannot hide behind a flag (auth, list endpoints, the decision transaction), so the proof that graded behaviour holds has to be one command that runs on every PR, not a hand-run checklist as at the v1.0 gate.
- **Trade-off:** `ci:local` now needs Docker and takes about two minutes longer. `ci.yml` and `ci:local` differ by this one step; the ci-parity test checks that it stays out of `ci.yml`. The gate runs as compose project `relay-gate`, so it never stops or wipes a developer's `relay` stack; with that stack up it fails on the shared ports instead.

## D-271 One flag registry in `packages/contract`; graded refuses v2 flags instead of ignoring them
- **Date:** 2026-11-29
- **Decision:** the profile and the flag rows live in `packages/contract/src/flags.ts`, since the api and worker both read them and a later admin page shows them read-only. `resolveProfile(env, reader)` returns the profile and each flag's value and source, or the list of problems; each app's config throws a `ConfigError` with those, naming variables only. A v2 flag set to `true` under `graded` is a startup error, not a silent override: a stack someone believes has a feature on should not quietly run without it. `NODE_ENV=production` with no `RELAY_PROFILE` is refused, and compose sets `RELAY_PROFILE=${RELAY_PROFILE:-graded}` for the api and worker (D3: graded stays the compose default). The image check passes `graded` too. `/ops/flags` shows the api's view; the worker logs its profile and flags at start, so a worker started with a different profile shows in its logs. `gate:graded` and `verify:stack` export `RELAY_PROFILE=graded`, so a `.env` can't turn the graded gate into a production run.
- **Why:** the rule that graded forces every v2 flag off needs one place that knows which flags are v2, and the production refusal stops a hosted deploy from silently running graded behaviour (or the reverse).
- **Trade-off:** `NL_COMPILER_ENABLED` and `OTEL_ENABLED` are still parsed by each app's Zod schema as well, so their accepted values are written twice; a test checks the registry and the schema agree on them. Non-boolean flags (an extension catalog path, REQ-207) will need a value kind on the row.

## D-272 `max_ai_tokens: 0` means "no AI spend"; unenforced limits warn at publish
- **Date:** 2026-11-29
- **Decision:** publish adds the warning `limit_not_enforced` for each of `limits.timeout_seconds` and `limits.max_ai_tokens` that a definition sets, until enforcement lands (REQ-234, behind `RELAY_ENFORCE_LIMITS`). `max_ai_tokens: 0`, which `wf_expense_approval`, `wf_slow_fulfillment` and `wf_runaway` use, is read as a budget of zero tokens: the workflow is not meant to call a model. None of those three has an AI node, so the reading changes nothing for them. An AI node in a workflow with 0 gets `ai_token_budget_zero`, since under enforcement its first AI step would fail.
- **Why:** both fields were accepted and stored silently, so a reader could believe a run is bounded when it isn't. The other reading of 0, "no limit", would make the three seeds mean "unbounded", the opposite of what a zero budget on a workflow with no AI says, and the pack's own schema allows 0 (`nonnegative`).
- **Trade-off:** every seed now publishes with two warnings. They are informational, the publish still succeeds, and the smoke test only reads the status code. The NL compiler's referee, which turns publish warnings into hard errors, skips these two codes: no repair turn can fix a limit the engine doesn't enforce.

## D-273 The graded test set is pinned by id, read statically
- **Date:** 2026-11-29
- **Decision:** the pin is a sorted text file of `<file> > <describe > test title>` lines, made by `vitest list --mode graded --json`. `vitest list` collects without running, so `it.each` and `test.prop` titles stay as their templates (`%s`), and one line can stand for many runs. The check is a unit test in `test/unit/tooling/graded-ids.test.ts`, so it runs in `pnpm test`, `ci:local` and `ci.yml` with no CI change. The pin was taken on main after REQ-201 (814 ids), which holds every id that existed at `v1.0-graded` plus the graded tests added since. A v2 test that joins the graded suite is added with `--write`; nothing ever removes a line automatically.
- **Why:** a count can hold steady while a v1 test is swapped for a weaker one, and a renamed title is the usual way a test quietly changes. Pinning ids makes either show up as a failing test that names the id.
- **Trade-off:** renaming a v1 test title now needs an explicit pin edit, which is the point. Expanded cases inside one `it.each` aren't pinned one by one; dropping a row from its table isn't caught here.

## D-274 `delay.seconds` is capped at 30 days, in every profile
- **Date:** 2026-11-29
- **Decision:** publish rejects `delay.seconds` above 2,592,000 (30 days) with the existing `invalid_param_type` code, as it already does for a negative value, and the delay executor fails the step for anything out of range. The bound applies under `graded` too.
- **Why:** an unbounded value reached the checkpoint as `now() + n * interval '1 millisecond'`. Past Postgres' interval range that transaction fails on every claim, so the run would be reclaimed until `MAX_RECLAIMS`, a poison loop. The pack's seeds use 20 s, the smoke test none, so the bound changes no graded result; it only turns a stuck run into a clear publish error. 30 days is far above any demo or test, and longer waits belong to schedules (REQ-233), not a parked run.
- **Trade-off:** a definition that published before this with a huge delay now fails at that step instead of looping. Reusing `invalid_param_type` keeps the publish error codes, the error catalogue and the OpenAPI document unchanged, at the cost of a less specific code.

## D-275 The worker owns `relay_runs_ended_total`; the api names its own cancels
- **Date:** 2026-11-29
- **Decision:** both processes used to register `relay_runs_ended_total` with different help text, the api counting only `cancelled`. The worker keeps the name. The api's counter becomes `relay_runs_cancelled_by_api_total{via="cancel"|"reject"}`. The "Runs failing" alert divides `failed` by the sum of both. The four metrics SAD section 12 listed as not built are added in the same change: `relay_ai_schema_failures_total{attempt}`, `relay_idempotent_replays_total{node_type}` and `relay_lease_lost_total` on the worker, and `relay_approvals_pending` on the api. The last one is a `count(*)` on the `approvals_pending_idx` partial index at scrape time, and reads `NaN`, not 0, when the database can't answer, because an unlabelled gauge always has a sample.
- **Why:** one name with two owners and two meanings makes `sum(relay_runs_ended_total)` look right while hiding which process counted what, and an alert rule written against a metric that doesn't exist never fires.
- **Trade-off:** dashboards need two series for "all endings". The pending gauge costs one indexed query per scrape. A replay counts once per replayed send, so a step retried after replays can count more than once. Attempt metrics are recorded after the result checkpoint commits, so a bad model reply whose checkpoint then loses the lease or the database is not counted; the next owner calls the model again. A lease lost during a drain release, or while releasing a poison run, isn't counted either: the run's next claim shows as a reclaim.

## D-276 The real model stays `gpt-4.1-mini-2025-04-14` through G5 and is re-pinned at the start of G6
- **Date:** 2026-11-29
- **Decision:** OpenAI lists `gpt-4.1-mini-2025-04-14` as deprecated, with shutdown on 2027-01-14 and `gpt-6-luna` as its replacement. D9's pin stays for G0 to G5, which need no new real-model runs. G6 (AI platform) starts by pinning the replacement's dated snapshot id, checking that Structured Outputs and function calling still behave as the compiler and the `ai` node expect, and re-running E-010 and E-011 on it; EXPERIMENTS.md records both models side by side. Checked on 2026-11-29 on OpenAI's deprecations, models and data-controls pages: API data isn't used for training by default, abuse-monitoring logs are kept up to 30 days, and zero data retention needs OpenAI's approval.
- **Why:** re-pinning now would mean re-running both evals twice, once now and once when G6 changes the AI path anyway. Nothing before G6 calls a real model, so the old pin costs nothing until then.
- **Trade-off:** if G6 slips past 2027-01-14, the real-model demo scenes and the evals stop working until the re-pin lands. The G6 entry check makes the re-pin its first task, so the slip is visible.

## D-277 The extension catalog lives in code beside the pack catalog, never merged into it
- **Date:** 2026-11-29
- **Decision:** REQ-207's extension catalog is `packages/engine/src/catalog/extension-catalog.ts`, in the pack file's shape, loaded by `loadExtensionCatalog` only when `RELAY_EXT_CATALOG` is on. It must list exactly the types in `EXTENSION_TYPES`, the extension types the engine has executors for, and none of them may share a name with a pack node or trigger type, of either kind. `loadCatalogs` returns `{ pack, extension }`: the pack `Catalog` is the same object type as before and is never merged with the extension, so every v1 caller keeps its exact pack lookups. The flag is `forced_off` under graded and off by default under production; it turns on when later v2 work needs it: the v2 plan's node catalog endpoint (REQ-222, G2) and its first extension node, `wait_event` (REQ-284, G10). Neither has a specs section yet; each gets one in the PR that builds it. The flag is a boolean rather than the catalog path D-271's trade-off expected, because the catalog ships in code, so flag rows still need no value kind.
- **Why:** a second file under `pack/` would edit the pack, and one elsewhere would need a new path in both images. Code ships in `dist`, so the images' `pack/data` copy is the only data path, as before. Requiring an executor per listed type keeps the v1 rule (one executor per catalog type) for the overlay, and refusing pack names means a merged view later can't shadow a pack spec.
- **Trade-off:** adding an extension node is a code change and a release, not a config edit; that is the intent for engine node types. Publish validation and the planner still read the pack catalog only, so an extension type can't be published until that later work wires it through.

## D-278 `docs:check` runs from ci-local as node, and README limitations carry their v2 tag
- **Date:** 2026-11-29
- **Decision:** REQ-577's check is `scripts/docs-check.mjs`, exposed as `pnpm docs:check` and called by `ci-local.sh` as `node scripts/docs-check.mjs --base "$base"`. The README's known limitations stay worded for v1, and each bullet ends with an HTML comment naming the v2 outcome and REQs from the plan's limitations table (section 2a), such as `<!-- v2: Closed; REQ-268 -->`. When every REQ a bullet names is `done` in traceability, the check fails until the bullet is revised for the production profile and the tag ends `; updated`. Links are checked with GitHub's heading-anchor rules; `pack/` is left out because it is provided.
- **Why:** the plan isn't in the repo, so the README can't be diffed against it; the tags put the plan's mapping where the check and a reviewer can both read it, and they don't render on GitHub. Calling node directly keeps ci.yml unchanged (no new Actions step), and the D-176 parity test compares only the `pnpm run` scripts the two gates call.
- **Trade-off:** a tag is only as right as the person who wrote it; the check proves the README moves when the REQs land, not that the new wording is true. The anchor rules cover the headings this repo uses (ASCII, punctuation, repeats), not every case GitHub's slugger handles. `docs:check` doesn't run on GitHub CI, only in `ci:local`.

## D-279 The wiki is built by a script in the repo and posted by hand after reading the diff
- **Date:** 2026-11-29
- **Decision:** `scripts/wiki-build.mjs` turns the repo docs into the wiki pages: README H2 sections grouped into pages, RUNBOOK, DEMO and the verification report copied whole, a SAD section map whose one-line summaries live in the script, and a generated Home and sidebar. It writes to a folder and, with `--diff`, compares against a checkout of the wiki. Posting stays a manual step at each gate exit, done after reading that diff.
- **Why:** the first wiki was built by a one-off script outside the repo, so nobody could rebuild it the same way. In the repo, a test runs it on main and fails on a link the wiki can't follow or a README or SAD section it doesn't place. Posting needs a credential for the wiki's git remote, which no script in the repo should hold.
- **Trade-off:** a new SAD section needs a summary line in the script, and a new README section needs a page, or the build stops; that is the point, but it is one more edit per such change. The wiki can lag main between gate exits.

## D-280 The v2 board is a parent issue per gate, with per-REQ issues opened as each gate starts
- **Date:** 2026-11-29
- **Decision:** `scripts/board-plan.mjs` reads the plan (passed as a path, since the plan isn't in the repo) and prints the issues. Each of the 23 gates (G7a to G7h counted separately) gets one parent issue labelled `gate:<id>`, whose body lists every REQ of the gate as a checkbox, ticked from `docs/traceability.md`. One issue per REQ, labelled by gate and priority, is opened when its gate starts, as sub-issues of the gate's parent; G0's REQs stay as ticked boxes on its parent because the gate is nearly done. The parent issue stands in for the GitHub milestone the plan named: the API access this project has can create and label issues but not milestones or project-board items. The v1 issues #2 to #22 are closed as done or closed and re-filed under the gate that now holds the work.
- **Why:** 348 issues up front would bury the board in work months away and go stale; a parent per gate shows the whole plan at once, and a gate's own issues appear when someone will work on them. Ticking from traceability means the board can't claim more than the repo proves.
- **Trade-off:** no milestone due-date or progress bar; the parent's "n of m done" line does that job. Adding the issues to project board #4 and creating milestones, if wanted later, is a browser step for George. The boxes are only as current as the last run of the script, which runs after each merge with the tracker.

## D-281 The CSP browser smoke is a Vitest project on the Playwright library, run by ci:local and ci.yml
- **Date:** 2026-11-29
- **Decision:** REQ-203b uses `playwright` 1.63.0 (the library, pinned exactly; the v2 dependency batch approved Playwright) from a Vitest project, `root:browser`, that exists only with `--mode browser`. `pnpm test:browser` runs it, and both `pnpm ci:local` and ci.yml call it after the build; ci.yml first installs Chromium with `playwright install --with-deps chromium` (George chose to run it in GitHub CI too, 2026-11-29). The test reuses the in-process stack from the e2e tests, now with an optional `consoleDir`, so the console is served by the real `registerConsole` with the real `CONSOLE_CSP`. It records violations with a `securitypolicyviolation` listener added before any page script, and a planted inline script proves the listener fires.
- **Why:** the library under Vitest keeps one runner, one harness and one Postgres setup, where `@playwright/test` would bring a second runner and config. Serving through the api, not a static server, tests the header actually sent. Keeping it out of `pnpm test` keeps the plain suite runnable without a browser.
- **Trade-off:** the browser install adds about a minute to each CI run. Chromium only, not Firefox or Safari. The browser version is whatever Playwright 1.63.0 pins.
