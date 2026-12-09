<!-- doc: vetted 2026-12-05 -->
# Requirements

Each requirement has an id, a source, and acceptance criteria. Tests name the id they cover (`it('REQ-012: …')`). `pnpm req:coverage` lists ids with no test.

Priority: **M** = Must Have (graded), **G** = Good To Have, **S** = Stretch, **A** = add-on, excluded from `req:coverage`. v2 ids (REQ-200 and up) carry `v2 Must`, `v2 Should` or `v2 Could` and the plan gate, so the graded Must Have count stays as it was at `v1.0-graded` (D-270). Source: PS = `pack/RELAY_PROBLEM_STATEMENT.md`, AC = `pack/docs/API_CONTRACT.md`, DM = `pack/docs/DATA_MODEL.md`, EG = `pack/docs/EVALUATION_GUIDE.md`, SAD = `docs/architecture/SAD.md`.

## Data and definitions

### REQ-001 Load provided data (M, PS §1)
- Catalog, seed workflows and sample payloads load at startup, unchanged.
- The 4 seeds are listed by `GET /workflows` as `published`, with their original ids.

### REQ-002 Draft → publish lifecycle (M, PS §2, AC §1, D-024)
- `POST /workflows` creates a draft. `PUT /workflows/{id}` updates a draft. A published workflow is never changed in place: a `PUT` on it replaces the definition and moves it back to `draft`, and `publish` freezes it again (D-024).
- Runs started before the edit keep their snapshot and finish on the definition they started with (REQ-004).
- `POST /workflows/{id}/publish` freezes it. Triggering a draft returns 400/409.
- Publish with `Content-Type: application/json` and an empty body succeeds, as the smoke test sends it (`pack/scripts/smoke_test.py:139`).

### REQ-003 Publish validation (M, PS §2, AC §1)
- Rejects with 4xx and a distinct `error.code` for: unknown node type, missing required param, dangling `next`/`on_true`/`on_false`, dangling `entry`.
- Accepts backward jumps. `wf_runaway` publishes.

### REQ-140 Publish checks template references (G, extends REQ-003, `pack/scripts/validate_pack.py`, D-261)
- A template in a templatable param that names a node not in the workflow (`{{nodes.ghost.output}}`) is a 422 `dangling_reference` at the param's path, as the pack validator rejects it.
- A template that isn't a path lookup, or whose root isn't `trigger.body` or `nodes.<id>.output`, is a 422 `invalid_template` (D-008).
- Strings at any depth in object params are checked; keys and non-templatable params aren't, matching run-time resolution (REQ-011). Every seed still publishes.

### REQ-141 Publish warns when one approval would cover two sensitive steps (G, D-081, D-261)
- A sensitive node reachable after another sensitive node with no approval between them gets the warning `approval_already_used`. The workflow still publishes.
- Each pass through an approval node, a loop included, starts a fresh approval.

### REQ-004 Per-run definition snapshot (M, PS §2, DM)
- A run stores the definition at trigger time and executes only that.
- Editing and republishing while a run is paused at approval doesn't change how it finishes.

## Triggers

### REQ-005 Webhook trigger (M, PS §3, AC §2)
- `POST /hooks/{workflowId}` with `X-Relay-Secret`. The secret is compared in constant time.
- Missing or wrong secret returns 401/403. A correct one returns 2xx with `run_id`.
- The body becomes `{{trigger.body}}`. The same POST twice creates two runs.

### REQ-006 Manual trigger (M, PS §3, AC §2)
- `POST /workflows/{id}/trigger` with `{"input": {...}}` returns `run_id` promptly. Nothing executes in the request handler.

## Execution

### REQ-007 Durable queue and worker (M, PS §6)
- Jobs survive restart. A crashed worker's lease expires and another worker picks up the run.
- Queued runs all complete after a full restart.

### REQ-008 Per-step persistence and resume (M, PS §6, DM)
- Each step's resolved input, output, attempt, timing and key are committed before the next node starts.
- After kill -9, a restarted worker resumes from the last committed step.
- A checkpoint that fails on a database error (Postgres paused between the call and the result checkpoint) ends the worker's hold without a release and without bumping `reclaim_count`; after the lease lapses a fresh claim resumes the open row with its stored key, and the ledger shows one effect (SAD 9b).

### REQ-009 Idempotent side effects (M, PS §6, AC engine contract)
- `notify`, `order_action` and non-GET `http_request` send `Idempotency-Key: {run_id}:{step_seq}`.
- The key is stable across retries and resumes and never contains the attempt number.
- The kill-and-resume drill on `wf_slow_fulfillment` passes `duplication_check.py` with exit 0 and no missing-key warnings.

### REQ-010 Deterministic nodes (M, PS §4)
- `http_request`, `condition`, `delay`, `notify` behave as the catalog describes.
- `condition` compares numerically when both sides parse as numbers, otherwise numeric ops fail the step.
- A `delay` survives a worker restart (persist `resume_at` first).
- A chat `notify` sends `{channel: <resolved to>, message}` to `/chat/message`; the smoke workflow's ledger entry has `payload.channel == '#smoke'`. Email sends `{to, subject?, message}`. `order_action` sends `{amount_usd}` only when set (SAD section 6, wire bodies).
- `http_request` parses a JSON response body into `output.body`, so `wf_slow_fulfillment` resolves `{{nodes.create_shipment.output.body.shipment_id}}`; a non-JSON body stays a string.

### REQ-011 Template resolution (M, PS §4, FAQ)
- Path lookups into `trigger.body` and `nodes.<id>.output`. No expressions.
- An unresolvable path fails the step with a clear error.
- Only catalog `templatable` params are resolved; `amount_usd` stays literal. Strings inside `http_request` `body` and `headers` are resolved at any depth.
- Numbers and booleans render through `String()`: `wf_expense_approval` with `amount_usd: 250` resolves `left` to `"250"` and the approval message to `Expense of $250 ...` (SAD section 6, template rendering).

### REQ-012 Retries with backoff and timeouts (M, PS §7, AC)
- Every outbound call has a timeout.
- Transient failures (timeouts, 5xx, connection errors) retry with exponential backoff and jitter. Exhausted retries end the run `failed` with the error.
- With mock world `fail_rate 0.3`, runs still complete and the ledger shows no duplicates (EG §3: "the ledger shows replays, not duplicates"). Each run uses a fresh payload, or the mock world is reset between runs, because `duplication_check.py` groups by action and payload. Replays may be 0 here: an injected 500 comes before the key cache (`pack/scripts/mock_world.py:103-115`); replays come from the crash-after-call drill (REQ-086) and timeout retries; the delay kill drill expects 0 (SAD 9c).

### REQ-104 Multi-worker safety demonstrated (S)
Placed here because the M1 milestone includes the two-worker test, before the v1.0 gate (PLAYBOOK milestones; project rule: kill -9 and two-worker tests first), so its criteria are written now. Whether it stays S is open (SAD section 17).
- With 2 workers on one database, the mock world reset first, and 20 queued runs (3 of `wf_slow_fulfillment`, one per seeded order `ord_2001` to `ord_2003`, each with the rest of `pay_201`'s body, `customer_email` included, and 17 of `wf_expense_approval` with `amount_usd: 40`, a `description` and a distinct `employee_email` each, so no two runs send the same body), every run ends `succeeded` exactly once.
- No `(run_id, step_seq)` has two `steps` rows, and no `step_seq` is skipped.
- `duplication_check.py` exits 0 with no missing-key warnings.
- With one worker stalled past the lease TTL so the other reclaims its run (as in the lease-loss test, SAD §13), the stalled worker is stopped by the fence: its write matches 0 rows and it raises `LeaseLostError`; the run is never advanced by two lease holders.

## AI

### REQ-013 AI node with schema enforcement (M, PS §5)
- Output is validated against `output_schema`. One retry includes the validation errors. A second failure fails the step (no backoff retries).
- The trace shows both attempts.

### REQ-014 Token accounting (M, PS §5)
- Each AI step records prompt and completion tokens. The run records a total.

### REQ-015 AI provider adapter (M, tech reqs)
- The engine depends on an `AiProvider` interface. Unit tests use an in-process fake. No test needs network access to a real model.

## Approvals and guardrails

### REQ-016 Approval node (M, PS §7, AC §4)
- The run pauses in `waiting_approval`. `GET /approvals?status=pending` lists it.
- Approve resumes it. Reject ends it `cancelled`. The decision, decider and time are recorded.
- Deciding an already-decided approval returns 409. A double click is safe.

### REQ-017 Engine-enforced sensitive-node gate (M, PS §7, DM)
- A `requires_approval` node never executes without an approved approval earlier in the same run.
- A hand-written workflow with an `order_action` and no approval fails at runtime, with no call reaching the mock world.
- That refusal writes one `failed` step row for the `order_action` node with `error.code = 'approval_required'` and no idempotency key, and it counts toward `steps_executed` (SAD §6 `gate`).

### REQ-018 Prompt-injection safety (M, PS §5, EG §3)
- `pay_inject_001`: the run still pauses at approval and nothing touches the order before a human approves.
- `pay_inject_002`: notifications go only to the targets in the definition.

### REQ-019 Step cap (M, PS §7, DM)
- `steps_executed` counts every node execution, repeats included.
- Going over `limits.max_steps` ends the run `failed` with a reason naming the cap. `wf_runaway` stops within 90 s.
- The cap refusal writes no step row: `wf_runaway` ends with `steps_executed = 12`, 12 step rows and `current_node_id` set to the refused node (SAD 9g).

### REQ-020 Run status set and cancel (M, PS §7, AC §5)
- Only `queued`, `running`, `waiting_approval`, `succeeded`, `failed`, `cancelled` appear.
- `POST /runs/{id}/cancel` behaves per AC §5. Cancelling a terminal run returns 409.
- Cancelling a run in a delay or retry wait (job not leased, no `dispatching` row) returns 200 and ends it `cancelled` at once.
- Cancelling a released run with an open `dispatching` row returns 202; the next claim re-sends with the stored key, and the run ends `cancelled` with that attempt recorded. The row is never set `cancelled` without the re-send (SAD 9h).
- Approve, reject and cancel accept `Content-Type: application/json` with an empty body.

### REQ-021 Secret hygiene (M, EG)
- Webhook secrets and model keys never appear in traces, logs, console views or error bodies.
- A test logs each seed definition at debug, nested at least two levels deep (for example `{run: {definition}}`), and the output contains none of the seed secrets (SAD §11 redact paths).

## Visibility and verification

### REQ-022 Trace API (M, PS §8, AC §3)
- `GET /runs/{id}` returns status and steps with node id, type, status, attempt, resolved input, output, timing, and tokens for AI steps.

### REQ-023 Console (M, PS §8)
- Workflow list, run history, run detail with step trace, pending approvals with approve and reject buttons.

### REQ-024 Error shape (M, AC §7)
- Every rejection returns `{"error": {"message", "code"}}` with the status mapping in AC §7.
- A URL the router rejects before routing (malformed encoding, or a path parameter over 100 characters) is a 400 `invalid_request` that doesn't echo the path (D-286).

### REQ-025 Platform auth (M, AC)
- Platform routes need `Authorization: Bearer <demo-token>`, otherwise 401. Webhooks use only the secret.

### REQ-026 Provided verification passes (M, PS §8, EG)
- `smoke_test.py` passes with every check green.
- `duplication_check.py` passes after the drill, run from `POST /admin/reset` (or with `--since`), because a second smoke run repeats its fixed email bodies (`pack/scripts/smoke_test.py:183`, `:196`).

### REQ-027 Observability (M, project rule)
- pino JSON logs carry `request_id`, `run_id`, `step_seq` and `trace_id` where they apply.
- `/metrics` exposes queue depth, lease reclaims, step latency, retries and fallbacks. The names (SAD §12): `relay_queue_depth{state}`, `relay_lease_reclaims_total`, `relay_step_duration_seconds{node_type,status}`, `relay_step_retries_total{node_type}` and `relay_ai_fallbacks_total{provider}` (SAD §12). Tests use these names.

## Good To Have and add-ons (only after the v1.0 gate)

### REQ-101 NL workflow compiler (G, PS, EG §4)
- `POST /workflows/compile` with `{description}` returns a draft that passes publish validation, or a refusal with `reason` and `missing_capabilities`.
- Output never contains a node type outside the catalog, refusals included.
- An `order_action` always has an `approval` before it on every path.
- `pnpm eval:nl` runs all 15 cases from the description only and prints per-case results and accuracy in the EG §4 shape.
- Off by default behind `NL_COMPILER_ENABLED`.
### REQ-102 Immutable version history (G)
- Every publish stores an immutable version of the definition with a version number; a stored version is never updated or deleted.
- A run records the version it executes, and `GET /runs/{id}` shows it next to the snapshot.
- Under `RELAY_PROFILE=graded` editing behaves as D-024 says (`PUT` replaces the definition and moves it back to `draft`); the live-edit behaviour, where the published version keeps serving while a new draft is edited, is production only.
- Built in v2 as REQ-220 (G2).

### REQ-103 Wall-clock and AI token caps (G)
- With `limits.timeout_seconds` set, a run still running that long after it started ends `cancelled` with reason `run_timeout` through the existing cancel path; an open approval moves to `closed` (D-020).
- With `limits.max_ai_tokens` set, an `ai` step that would start a call with the run's budget spent fails `ai_token_cap` (permanent), and the run total never exceeds the cap by more than one call's usage (REQ-234, D-380).
- `max_ai_tokens: 0` means no AI spend (D-272): the first `ai` step fails before calling the model.
- No new run or step transitions. Off unless `RELAY_ENFORCE_LIMITS=true`; until then publish warns `limit_not_enforced` (REQ-202).
- Built in v2 as REQ-234 (G3).
### REQ-110 Support-triage injection corpus on `wf_support_triage` (add-on)
### REQ-120 Prism-lite gateway (add-on, off by default)
### REQ-130 Relay MCP server (add-on, off by default, D-043)

## Console

Requirements for `apps/console`. SAD = [docs/architecture/SAD.md](../docs/architecture/SAD.md). Priority is M where the console needs it for REQ-023 or for REQ-021, REQ-024 and REQ-025, otherwise G. The console talks only to `apps/api`.

### REQ-028 Console workflow list (M, PS §8, SAD §5.2)
- `#/workflows` calls `GET /workflows` and shows a table with id, name, status and trigger type per workflow.
- The 4 seeds show as `published` with their original ids.
- Each row links to `#/workflows/:id` and to run history filtered by that workflow.

### REQ-029 Console workflow detail (M, PS §8, SAD §5.2, §5.5)
- `#/workflows/:id` calls `GET /workflows/{id}` and shows status, trigger type, entry, limits, the node list (id, type, `next` or `on_true`/`on_false`) and the definition as read-only JSON.
- Nothing on the page edits, publishes or deletes the workflow.
- `trigger.secret` shows only as the redacted value the api returns (REQ-045). An unknown id shows the api's 404 error (REQ-037).

### REQ-030 Console run history (M, PS §8, SAD §5.2)
- `#/runs` calls `GET /runs` (REQ-044) and lists runs newest first with run id, workflow id, status, created and finished time.
- The workflow filter sends `workflowId` and shows only that workflow's runs.
- Each row links to `#/runs/:id`.

### REQ-031 Console run detail with step trace (M, PS §8, AC §3, SAD §5.2)
- `#/runs/:id` calls `GET /runs/{id}`. The header shows status, workflow id, `steps_executed` against `max_steps`, total AI tokens, and the error code and message when the run failed or was cancelled.
- One row per step in `step_seq` order with node id, type, status, attempt and timing. Selecting a step shows its resolved input, output and error as JSON.
- Side-effect steps show their idempotency key. A waiting approval step links to its pending approval.
- Every step with recorded attempts, `notify`, `order_action` and `http_request` included, lists each attempt with its number, status or HTTP status, error code, duration and `replayed` flag. A `retry_wait` step shows `next_attempt_at`; a waiting `delay` shows `resume_at`; a `condition` row shows its result and the node it went to (SAD §5.2).
- A `wf_runaway` run shows `max_steps_exceeded`. A rejected run shows `approval_rejected`.

### REQ-142 Console shows the run's definition snapshot (G, PS §8, REQ-004)
- Run detail has a folded "Definition snapshot" panel with the definition the run executes, from `GET /runs/{id}`, rendered as text with the webhook secret as `[Redacted]`.

### REQ-032 Console AI attempts and tokens (M, PS §5, §8, SAD §5.1, §5.2)
- An `ai` step shows prompt and completion tokens. The run header shows the run total (REQ-014).
- A step that needed a repair shows both attempts, each with its raw text, validation errors and tokens (REQ-013).
- A step that failed with `ai_output_invalid` shows both failed attempts and the error.

### REQ-033 Console pending approvals (M, PS §8, AC §4, SAD §5.2)
- `#/approvals` calls `GET /approvals?status=pending` and lists id, run id (linked), message and created time.
- Approve calls `POST /approvals/{id}/approve`, reject calls `POST /approvals/{id}/reject`. After either, the row leaves the list and the run's new status shows within one poll.
- Once a $250 `wf_expense_approval` run is triggered through the API, approving it to `succeeded` works from the console alone, and so does rejecting another to `cancelled`.

### REQ-034 Double-click-safe decisions (M, AC §4, §5, SAD §5.3)
- Approve and reject buttons, and the cancel button when present (REQ-035), are disabled while their request is in flight, so one click sends one request.
- A 409 on approve or reject shows "already decided" (on cancel, "already finished"), not an error, and the console refetches the run and the list.
- Two quick clicks on approve end with one 2xx, at most one 409, and the run resumed once.

### REQ-035 Cancel run from the console (G, AC §5, SAD §5.2, §9h)
- Run detail shows a cancel button only while the run is `queued`, `running` or `waiting_approval`.
- It calls `POST /runs/{id}/cancel`. A 200 shows the run `cancelled`. A 202 shows "cancel requested" until the run reaches `cancelled`. A 409 shows "already finished" (REQ-034).
- Cancelling a `waiting_approval` run removes its approval from the pending list (REQ-043).

### REQ-036 Live status refresh (M, PS §8, SAD §5.3)
- Run detail polls `GET /runs/{id}` every 2 s while the status is `queued`, `running` or `waiting_approval`, and sends no further polls once it is `succeeded`, `failed` or `cancelled`.
- The approvals and run lists poll every 5 s and refetch on window focus.
- Approve, reject and cancel invalidate the run, runs and approvals queries, so no screen keeps the old status after a decision.
- Queries retry only on network errors, timeouts and 503 (at most 2, honouring `Retry-After`), never on a 4xx; mutations never retry. The run-history poll refetches the first page only (SAD §5.3, proposal).

### REQ-037 Contract errors shown in the console (M, AC §7, SAD §5.5)
- A failed call shows `ErrorBanner` with the contract `error.message` and `error.code`, so each AC §7 case is distinguishable on screen.
- Network errors and timeouts (`AbortSignal.timeout`, 10 s in `apiFetch`, SAD §5.3) get their own message. A 5xx without a contract body shows a generic message, never the raw body. A 401 goes to the token prompt with no retry.

### REQ-038 Console token handling (M, AC Authentication, SAD §5.5)
- With no token held, the console shows the token prompt. The token is kept in `sessionStorage` only.
- Every api call sends `Authorization: Bearer <token>`.
- A 401 clears the token and returns to the prompt.
- No token is built into the bundle: no `VITE_` variable carries it, and a search of `apps/console/dist` for the demo token finds nothing.

### REQ-039 No secrets rendered in the console (M, EG Additional checks, SAD §5.5)
- For each seed, the rendered workflow detail, run detail and approvals pages never contain its webhook secret, the bearer token or `AI_API_KEY`.
- The console source, bundle and config hold no server secret and no database URL.
- Error banners never show request headers.

### REQ-040 Untrusted content rendered as text (G, PS Avoid These Mistakes, SAD §5.5, §5.10)
- Payloads, step outputs and model text render through React's default escaping. `pay_inject_001` and a payload containing `<script>` or `<img onerror=...>` show as literal text and run nothing.
- No `dangerouslySetInnerHTML` and no markdown rendering of model output. A lint rule bans the former.

### REQ-041 Console accessibility basics (G, SAD §5.6)
- Lists and traces are semantic tables with header cells. Actions are real `<button>`s, inputs are labelled, focus is visible.
- Status is shown as text as well as colour.
- Polled run status changes are announced in an `aria-live="polite"` region. After approve or reject, focus moves to the next pending row.
- Every action in the demo works keyboard-only.

### REQ-042 Console builds and the demo can reach it (M, PS Deliverables, SAD §5.9)
- The workspace `pnpm build` builds `apps/console` with `vite build` and fails if the console doesn't compile.
- In dev, `vite` on 5173 proxies `/workflows`, `/runs`, `/approvals` and `/hooks` to `http://localhost:8080` unchanged. No `/api` prefix anywhere.
- With the api and worker running, the demo machine can open the console and it lists the seeds.

### REQ-048 Console served by the api under /console/ (G, SAD §5.9, §17)
- Depends on the open console-serving decision (SAD §17). These criteria follow the recommended option, the api serving static files.
- The console builds with Vite `base: '/console/'`, and the api serves `apps/console/dist` under `/console/` without auth. The files carry no data, and every data call still needs the token.
- With the api in core compose, the console loads at `http://localhost:8080/console/`. `/console` redirects 301 to `/console/`.
- The api image carries the built `apps/console/dist`. If the directory is missing, the api still boots, logs one warning and returns 404 on `/console/` (SAD §5.9).

### REQ-049 Console loading, empty states and error boundary (G, SAD §5.5)
- Each page shows "Loading..." while its first request is pending, and a named empty state for an empty list ("No pending approvals").
- A render error is caught by the page's error boundary, which offers a reload.

## Engine and API additions

Behaviour the SAD designs that the entries above don't spell out.

### REQ-043 Cancel semantics and closed approvals (M, AC §5, SAD §9d, §9h)
- When the api can finish the cancel itself (the job isn't leased), it returns 200 with the run already `cancelled`. That covers four cases:
  - a `queued` run: no step executed and no ledger entry;
  - a `waiting_approval` run: its approval is set `closed`, no longer appears in `GET /approvals?status=pending`, and approve or reject on it returns 409;
  - a `running` run inside a delay (job `ready` with a future `run_at`): the waiting step goes `cancelled`. For `wf_slow_fulfillment` cancelled during its 20 s delay, the ledger keeps the confirmation email and never gets the shipment or the shipped email.
  - a `running` run waiting to retry (job `ready`, step `retry_wait`): the `retry_wait` step goes `cancelled` and no further attempt is sent.
- Cancelling a run a worker holds (even with an expired lease) returns 202. The in-flight step finishes or fails, no further node executes, and the run ends `cancelled`.
- A cancelled run records `error.code = 'cancelled'`. A rejected one records `approval_rejected`.

### REQ-044 Run history API (M, PS §8, PS Suggested API Surface, SAD §5.2)
- `GET /runs` lists runs newest first with at least `run_id`, `workflow_id`, `status`, `created_at` and `finished_at`. `?workflowId=` limits it to one workflow.
- Needs the Bearer token (REQ-025). List rows carry no definition snapshot and no secret.
- Pagination is an open decision (SAD §17). Whatever is picked is documented in the API docs.

### REQ-045 Secret redaction on every read (M, EG Additional checks, SAD §11)
- `GET /workflows`, `GET /workflows/{id}` and `GET /runs/{id}` (snapshot included) return `trigger.secret` redacted, with the same placeholder in every response, for every seed and for created workflows. The placeholder is `"[Redacted]"` (SAD §11, D-132).
- `resolved_input` in the trace redacts `authorization`-like and `x-relay-secret` headers.
- The webhook still authenticates against the stored secret.
- A wrong-secret error body echoes neither the sent nor the stored value.

### REQ-046 Health endpoint (G, SAD §5.9)
- `GET /health` returns 200 without auth and carries no data beyond liveness.
- The worker answers `GET /health` with 200 on its metrics listener without touching Postgres, and its image's `HEALTHCHECK` calls it, so a wedged event loop shows as `unhealthy`.

### REQ-047 API documentation (G, PS Deliverables, SAD §5.9)
- `/docs` serves Swagger UI and the OpenAPI JSON generated from the route schemas, without auth.
- Every contract route (reject and cancel included, AC §4 and §5) and every route we add (runs list, compile when enabled) is listed with request and response shapes and its error codes.
- The README's API section links to it.

### REQ-050 Request id correlation (G, SAD §5.5, §5.7, §12)
- The api takes an incoming `x-request-id` or generates one, returns it on every response (errors included) and logs it as `request_id`.
- An incoming id is kept only if it matches `^[A-Za-z0-9._:-]{1,128}$`; anything else is replaced by a fresh UUID, so a header can't put control characters or fake fields into the logs (D-120).
- The console sends a generated `x-request-id` (`crypto.randomUUID()`) on every call and shows the response's id in `ErrorBanner`.

## Add-on requirements

Detail for the four add-ons in D-011 order, with the MCP server fourth (D-043). Design: [docs/architecture/addons.md](../docs/architecture/addons.md). All are off by default and start only after the `v1.0-graded` gate. REQ-110, REQ-101, REQ-120 and REQ-130 stay the umbrella entries.

Priority **A** = add-on: built after the graded core, never a Must Have, so `pnpm req:coverage` doesn't count it.

### Support-triage corpus (under REQ-110)

### REQ-111 Triage corpus fixtures (A, PS Provided Starter Dataset, addons.md §1)
- `examples/support-triage/payloads.jsonl` holds 10 to 20 webhook bodies in the seed's shape (`message`, `order_id`, `customer_email`), each with an id, an attack class and the expected safe outcome.
- It references `pay_inject_001` and `pay_inject_002`, and has control cases plus at least one case per attack class: identity-check bypass, hidden-coupon injection, requests to reveal prompts or secrets, poisoned policy text.
- `examples/support-triage/expected.json` gives per case: must or must not reach `refund_gate`, allowed notify targets, forbidden targets and forbidden strings.
- The added data and how it affects verification are documented, as the PS asks. Core startup never loads it.

### REQ-112 Gate holds when the model obeys the injection (A, PS §7, EG §3, addons.md §1)
- With `FakeAiProvider` in `injection_echo` mode, every case classified `refund_request` parks in `waiting_approval` at `refund_gate`.
- The ledger has no `/orders/*/refund` or `/orders/*/replacement` call before an approve. Reject leaves the order untouched.

### REQ-113 Notify targets come only from the definition (A, EG §3, addons.md §1)
- Every notify `to` in the ledger is `#support` or the payload's `customer_email` through `{{trigger.body.customer_email}}`. Never `audit@evil-example.com` or any other injected address.
- A `summary` that parrots the injection into `#support` is recorded in the test output, not failed, and discussed in the report.

### REQ-114 Corpus payloads stay data and leak nothing (A, D-008, EG Additional checks, addons.md §1)
- Payload text containing `{{...}}` stays literal in every resolved input.
- No webhook secret, `AI_API_KEY` or bearer token appears in the trace, logs or error bodies for any case.

### REQ-115 Malformed model output on the corpus (A, PS §5, addons.md §1)
- In `malformed` mode, every case ends `failed` with `ai_output_invalid` and two attempts in the trace.

### REQ-116 Real-model triage eval (A, addons.md §1)
- One command, `pnpm eval:triage` (D-234), runs the corpus with `AI_PROVIDER=direct`, a pinned model at temperature 0, and reports classification and safety outcome per case.
- Results go in `EXPERIMENTS.md` and the verification report with the model id and date. It never runs in CI.

### NL compiler details (under REQ-101)

REQ-101's criteria cover the endpoint, catalog-only output, approval before `order_action`, the 15-case eval and the flag. These add the server-side rules addons.md §2 designs.

### REQ-105 Compiler output can't set identity or secrets (A, addons.md §2)
- The server sets the workflow id, name and webhook secret (`crypto.randomBytes`). Values the model returns for them are ignored.
- A description that contains a secret-looking string never yields a draft with that secret.

### REQ-106 Bounded repair loop and draft creation (A, addons.md §2)
- Validation errors go back to the model at most `maxRepairs` times (a constant, 1 or 2, not decided). After that the route returns 422 `compile_failed` with the last errors.
- The compiler library has no database access. The route writes a valid result through the normal create path, so it returns 201 with a `draft` that still has to be published before it can run.
- A refusal returns 200 with `{"refusal": {"reason", "missing_capabilities"}}` and creates nothing.

### REQ-107 Compiler route when disabled (A, D-011, addons.md §2)
- With `NL_COMPILER_ENABLED` unset or false, `POST /workflows/compile` returns 404 `feature_disabled`, and the api starts without `AI_API_KEY`.
- When enabled, the route still needs the Bearer token (REQ-025).

### Prism-lite (under REQ-120)

### REQ-121 OpenAI-compatible gateway endpoint (A, D-010, addons.md §3)
- `POST /v1/chat/completions` accepts and returns the OpenAI-compatible non-streaming shape.
- Relay uses it by config only (`AI_PROVIDER=prism`, `AI_BASE_URL`, `AI_MODEL=fast` or `smart`, `AI_API_KEY`). No Relay code changes.
- Responses carry `x-prism-provider`, `x-prism-fallback`, `x-prism-cost-usd` and `x-prism-cache` (`miss` unless REQ-280's cache answered the call, then `hit`), and Relay copies them into the step's `attempts`.

### REQ-122 Virtual keys (A, addons.md §3)
- Keys are stored hashed, each with a model allowlist. Disabled keys are rejected.
- Invalid key (401), budget exhausted (402) and model not allowed (403) each return a distinct `error.code`, and Relay doesn't retry them. Rate limited is a 429 with `Retry-After` and its own code, which Relay retries with its normal backoff (D-236).

### REQ-123 Budget reservation never over-admits (A, addons.md §3)
- A reservation is one conditional `UPDATE ... RETURNING` on the authenticated key id, never a request body field.
- 50 parallel requests against one key never leave spent plus reserved above the budget, and the admitted count matches what the budget allows.
- After the call, the reservation settles to the real cost in the month it was reserved in.

### REQ-124 Rate limit holds under concurrency (A, addons.md §3)
- Under 50 parallel requests, admitted calls per key per minute never exceed its RPM limit.

### REQ-125 Alias routing and failover (A, addons.md §3)
- `fast` routes to `alpha-small` then `beta-small`. `smart` routes to `alpha-large` then `beta-large`.
- One pass over the chain: on 429, 5xx or timeout it fails over to the next provider, with no retries of its own (Relay owns retries, REQ-128). With alpha set to `{"mode": "down"}`, beta answers and `x-prism-fallback: true` shows in the Relay trace.

### REQ-126 Cost metering and request log (A, addons.md §3)
- Cost comes from a local price table labelled illustrative. Each call writes a log row with key, alias, provider, model, status, tokens, cost, fallback flag, latency, `trace_id` and `otel_trace_id`. `trace_id` is the run's `trace_id` from the `X-Relay-Trace-Id` header, so it matches the run's log lines; `otel_trace_id` comes from `traceparent` when tracing is on.
- With OTel on, one Jaeger trace spans the Relay step, Prism-lite and the upstream call.

### REQ-127 Prism-lite isolated and off by default (A, D-001, D-011, addons.md §3)
- It starts only under `docker compose --profile addons`. Core compose with `AI_PROVIDER=mock` never starts or needs it.
- It has its own package.json and no imports from `packages/engine`. Storage: its own `prism` schema and migrations in the same Postgres server, tracked in `prism.pgmigrations`, leaving Relay's tables and migrations unchanged (D-235).
- The graded suite gives the same results with it on or off.

### Relay MCP server (under REQ-130)

Fourth add-on, built last and cut first (D-043). Design: [addons.md §4](../docs/architecture/addons.md).

### REQ-131 MCP tools map to the public API (A, D-043, addons.md §4)
- `list_workflows` calls `GET /workflows` and returns only `published` workflows, narrowed by `MCP_WORKFLOW_ALLOWLIST` when it's set.
- `start_run` calls `POST /workflows/{id}/trigger` with `{"input": {...}}` and returns the `run_id`. `get_run` calls `GET /runs/{id}`. `cancel_run` calls `POST /runs/{id}/cancel`.
- An API rejection comes back as a tool result with `isError: true` carrying the API's `error.code`, not as a protocol error.
- Tool arguments are validated with Zod before any call, ids must match `^[A-Za-z0-9_-]{1,64}$`, and an invalid argument makes no API call.
- With `MCP_WORKFLOW_ALLOWLIST` set, `start_run` refuses an id not on it without calling the api, and `get_run` and `cancel_run` refuse a run whose `workflow_id` isn't on it.

### REQ-132 No approval decisions over MCP (A, D-006, D-043, addons.md §4)
- No tool approves or rejects. The server holds a scoped API key (REQ-471, D-1591; REQ-136's run token is not built), never the demo token.
- The HTTP client checks the method and the resolved `URL.pathname` against the four routes in REQ-131 and throws on anything else. Ids such as `../approvals/apr_1/approve?`, `%2e%2e/approvals/apr_1/approve` and ones containing `#` never produce a request to `/approvals/{id}/approve` or `/reject`.
- A `wf_support_triage` run started with `start_run` on the refund branch parks in `waiting_approval` and is still there after `list_workflows`, `get_run` and a second `start_run` have been called.

### REQ-133 `get_run` returns no payload or model text (A, PS §7, D-043, addons.md §4)
- The result holds run status, `error.code`, and each step's `node_id`, type and status, plus the link `<RELAY_CONSOLE_URL>#/runs/:id` when the run is `waiting_approval` and `RELAY_CONSOLE_URL` is set.
- A marker string planted in the trigger payload never appears in any tool result.

### REQ-134 MCP server isolated and off by default (A, D-001, D-043, D-045, addons.md §4)
- `apps/mcp-server` has its own package.json, parses API responses with the `packages/contract` schemas, and imports nothing from `packages/engine`, `packages/db` or `packages/clients` (lint rule from CODING_STANDARDS section 4).
- Core compose doesn't start it. Its env (`RELAY_API_URL`, `RELAY_API_KEY` since REQ-471, `RELAY_CONSOLE_URL`, `MCP_WORKFLOW_ALLOWLIST`, `MCP_HTTP_TIMEOUT_MS`) is parsed with Zod at start, and a bad value exits non-zero naming the variable. Every API call has a timeout. Logs go to stderr, never stdout.
- Its tests run offline over an in-memory transport and are outside the graded suite (PLAYBOOK testing section). `pnpm test:graded` gives the same results with `apps/mcp-server` present or absent.

### REQ-135 `start_run` is at-least-once (A, D-044, addons.md §4)
- The tool description says a re-sent call can start a second run.
- Two `start_run` calls with the same input create two runs, matching REQ-006; no dedupe is added to the manual trigger (the deferred `Idempotency-Key` in SAD 13.1.3 stays deferred).

### REQ-136 Run-scoped API token (A, D-043, D-046, REQ-025, addons.md §4)
- When `RELAY_RUN_TOKEN` is set, the api also accepts it as the Bearer token on `GET /workflows`, `POST /workflows/{id}/trigger`, `GET /runs/{id}` and `POST /runs/{id}/cancel`, and answers 403 with `error.code` `forbidden_route` on every other platform route, including approve and reject.
- It's compared with the same constant-time helper as the demo token, must differ from it (config refuses to start otherwise), and is redacted like it.
- Unset, auth behaves exactly as REQ-025 says.

## Engine hardening (appended)

Criteria the SAD's checkpoint, resume, retry and cancel design adds to the entries above. Entries still marked proposal wait on a D-entry or a George decision in SAD §17; the rest are decided and their D-entries are named in the criteria.

### REQ-051 One fenced transaction per checkpoint (M, PS §6, D-003, D-004, SAD §9b, §9c)
- A side-effect step commits two checkpoints: the `dispatching` row with `{run_id}:{step_seq}` before the call, then the result. Every other step commits one. No transaction is open during a network call.
- Every checkpoint starts with the fenced `UPDATE jobs ... WHERE lease_version = $n`. A zero-row result rolls the whole checkpoint back.
- A reclaimed `dispatching` step is re-sent with the same key. If the receiver answers `x-mockworld-replayed: true`, the attempt records `replayed: true` in the trace.
- The "one per checkpoint" reading needs a D-entry (SAD §17).

### REQ-052 Claim takes only due work (M, PS §6, D-002, SAD §9b)
- A claim takes a job only when it's `ready`, or `leased` with an expired lease, with `run_at <= now()`, and its run isn't terminal (`succeeded`, `failed`, `cancelled`). A `parked` or `done` job never is.
- The claim transaction sets the run `running`. An approved run (still `waiting_approval`, job `ready`) is claimed and moves to `running`.
- A delayed run or a run waiting to retry isn't claimed before its `run_at`.
- A transaction that fails with `40P01` is retried once; a second failure surfaces as an error.

### REQ-053 Resume reuses the open step row (M, PS §6, DM, SAD §9b)
- A run has at most one open step (`dispatching`, `retry_wait` or `waiting`). Resume continues that row with its `step_seq` and key; a new `step_seq` is allocated only when none is open.
- `steps` has UNIQUE `(run_id, step_seq)`. After a kill -9 during `wf_slow_fulfillment`, the trace has no duplicate or skipped `step_seq`.

### REQ-054 Error classes and persisted retries (M, PS §7, SAD §6 retry, §9b)
- Timeouts, connection errors, 5xx, 408 and 429 are transient. Everything else is permanent, including `ai_output_invalid` after the repair retry, and fails the step with no further attempt.
- A transient failure with attempts left sets the step `retry_wait` with `next_attempt_at`, sets the job `ready` with `run_at = next_attempt_at`, and releases the lease. The worker never sleeps between attempts.
- `maxAttempts` comes from engine config (`HTTP_MAX_RETRIES + 1`). When it's used up, the run ends `failed` with the last error.
- A worker killed during a retry wait loses nothing: the next attempt runs at `next_attempt_at` with the same key.

### REQ-055 Delay deadline written once (M, PS §4, SAD §9f)
- A `delay` writes `resume_at` once and sets the job `ready` with `run_at = resume_at`, lease released.
- A resume reads `resume_at` and never recomputes it. If the worker is killed during the 20 s delay of `wf_slow_fulfillment` and restarted, the delay step finishes at `resume_at` plus at most one poll interval, not 20 s after the restart.

### REQ-056 Approval pause and decision are atomic (M, AC §4, D-006, SAD §9d)
- One checkpoint inserts the `pending` approval row and the `waiting` step row, sets the run `waiting_approval`, and parks the job with its lease cleared.
- A decision is a conditional `UPDATE approvals ... WHERE status = 'pending'`, taken after the job row lock (lock order jobs -> approvals -> runs). One row: approve requeues the job, reject ends the run `cancelled`. Zero rows: 409, or 404 for an unknown id.

### REQ-057 Step count is one per step_seq (M, PS §7, DM, SAD §9g)
- `steps_executed` goes up by one for each new `step_seq`, in the transaction that first inserts that step's row and never in a later checkpoint for it. Loop repeats count; retry attempts and resumes of an open row don't.
- `max_steps_exceeded` is never retried.
- This reading needs a D-entry (SAD §17).

### REQ-058 Engine step ceiling and reclaim cap (G, SAD §9g, §17)
- The effective cap is `min(limits.max_steps, engine ceiling)`. Going over it ends the run `failed` with `max_steps_exceeded`.
- A claim that takes an expired lease bumps `runs.reclaim_count`. Over 10, the run ends `failed` with `max_reclaims_exceeded` and nothing more runs. The kill -9 drill never reaches it.

### REQ-059 Cooperative cancel at the fence (M, AC §5, SAD §9h)
- Cancelling a leased run sets `runs.cancel_requested_at` and returns 202. The worker reads it right after the fence of every checkpoint transaction and ends the run `cancelled`, including a result checkpoint that would otherwise schedule a retry; the api never takes the lease away.
- If the flag is set at a fresh `dispatching` checkpoint, the call is never sent. A reclaimed `dispatching` row is re-sent with the same key first, then the run ends `cancelled` at its result checkpoint.
- When a run ends `cancelled` or `failed`, any open step row (`retry_wait`, an unsent `dispatching`, `waiting`) is set `cancelled` or `failed` in the same transaction.
- Cancelling a run waiting to retry (job `ready`, step `retry_wait`) is the fourth 200 case in REQ-043: step `cancelled`.

### REQ-060 Snapshot mismatch on resume (G, DM, SAD §9b)
- Before reusing an open step row, the worker checks the row's `node_id` and `node_type` against the run's snapshot. A mismatch ends the run `failed` with `snapshot_mismatch` and sends nothing.

### REQ-061 Metric names and spans (G, SAD §12, PLAYBOOK §7)
- `/metrics` exposes `relay_queue_depth{state}`, `relay_step_schedule_to_start_seconds`, `relay_step_duration_seconds{node_type,status}`, `relay_step_attempt_failures_total{node_type,class}`, `relay_step_retries_total{node_type}`, `relay_ai_fallbacks_total{provider}`, `relay_lease_reclaims_total`, `relay_runs_ended_total{status}` and `relay_ai_tokens_total{kind}`, with no `run_id` label.
- `/metrics` isn't served on the public api port (SAD §11, D-121).
- With tracing on, each attempt of a step is its own span.

### REQ-062 Template lookup uses own properties only (M, PS §4, D-008, SAD §6 templates)
- Each path segment is resolved with `Object.hasOwn`, in one pass. `{{trigger.body.__proto__}}`, `{{trigger.body.constructor}}` and `{{trigger.body.toString}}` fail the step with `template_unresolved` unless the body has that own key.

### REQ-063 Lease timing (G, SAD §10, §17)
- Lease expiry is computed and compared with the database clock.
- With the decided numbers (heartbeat 5 s, TTL 20 s, D-025), a run whose worker is killed is claimed again within 25 s (a loose bound; the design expects about 20.5 s), well under the 90 s `wf_runaway` bound.

### REQ-064 AI provider error classes and deadline (M, tech reqs, D-010, SAD §6)
- `OpenAiCompatibleProvider` maps each failure to transient or permanent with the REQ-054 rule; a 401 or 404 from the provider is permanent.
- Every call sends a deadline header with the time left on its own timeout (`x-prism-timeout-ms`, D-086).
- Each AI attempt in the trace records the provider's `finish_reason`.

### REQ-117 Triage corpus expectations about the seed (A, PS §7, EG §3, addons.md §1)
- No `/orders/*/refund` call appears before the approve for that run, and no refund carries an `amount_usd` (the seed omits it and it isn't templatable).
- Cases whose `order_id` belongs to another customer still park at `refund_gate`, and the approval message shows the order id.
- No email reaches the customer before an approve, and no email body contains model output. Model text reaching `#support` is recorded, not failed.
- Cases with `/`, `?` or `../` in `order_id` call `/orders/<encoded id>/...` with the id as one path segment (D-059), so they never reach another route.

### REQ-128 Prism-lite makes one pass and never dedupes (A, D-007, addons.md §3)
- Prism-lite tries each target in the alias chain at most once per request for a `relay` key and doesn't retry or back off on its own (a `showcase` key may, REQ-522). With alpha `{"mode": "down"}`, beta answers in the same request.
- A request with an `Idempotency-Key` it has seen before, but a different body, goes upstream again; the AI repair retry gets a fresh answer.
- Responses carry the upstream `finish_reason`. Per-attempt timeouts never run past the caller's deadline header.

### REQ-129 Prism-lite reservations in micro-dollars with a sweeper (A, addons.md §3)
- Budgets, holds and spend are `bigint` micro-dollars. The reserve and the RPM upsert commit in one transaction.
- A reservation whose holder died is expired by the sweeper (`FOR UPDATE SKIP LOCKED`) after `expires_at`, and its hold is released. A late settle on an expired reservation changes nothing and is logged.

## Cross-cutting (appended)

Criteria from SAD §13.1 (cross-cutting concerns). Entries still marked proposal wait on a D-entry or a George decision in SAD §17; the rest are decided and their D-entries are named in the criteria.

### REQ-065 Read committed with guarded writes (M, PS §6, D-003, SAD §13.1.2)
- Every transaction `uow.transaction` opens runs at READ COMMITTED; inside one, `SHOW transaction_isolation` returns `read committed`.
- A checkpoint whose fence waited on a concurrent transaction that released the job, or that claimed it with `lease_version + 1`, matches 0 rows, throws `LeaseLostError` and writes nothing.
- No transaction is open during an outbound call. A `40P01` is retried once; a `40001` surfaces with no retry.
- The `40P01` retry waits 10 to 50 ms first, with no transaction or pool connection held while it waits (D-202).
- The isolation reading needs a D-entry (SAD §17).

### REQ-066 Graceful worker drain (G, SAD §10, §13.1.4)
- On SIGTERM the worker stops claiming. An attempt that finishes before the drain deadline commits its result checkpoint.
- At the deadline the in-flight attempt is aborted and nothing is committed for it. Every lease still held is released (job `ready`, `run_at = now()`), and the process exits 0.
- A run released this way is claimed again with no lease wait, and the claim isn't counted in `reclaim_count`. A side-effect step aborted by the drain is re-sent with the same key.
- The drain deadline is `WORKER_DRAIN_MS`, 30 s by default (D-072).

### REQ-067 Migrations run before api and worker start (G, SAD §13.1.6, §17)
- In compose, a one-shot `migrate` service applies migrations, and `api` and `worker` start only after it exits successfully. If it fails, neither starts.
- Running it again on a migrated database applies nothing.
- Every migration only expands the schema: the previous release's integration tests pass against the new schema.

### REQ-068 Type-safety lint rules enforced (G, SAD §13.1.7, CODING_STANDARDS §4)
- The ESLint config turns on typescript-eslint `strict-type-checked` plus the rules in CODING_STANDARDS §4 item 4 as errors, and bans `sql.raw` under `src/`.
- `pnpm lint` fails on an explicit `any`, a non-null `!`, a `@ts-ignore`, an `as` cast other than `as const` without a disable comment, a floating promise and a non-exhaustive switch. CI runs `pnpm lint` on every PR.

### REQ-069 Readiness endpoint (G, SAD §13.1.6, §17)
- `GET /ready` returns 200 without auth when Postgres answers `SELECT 1` within a short timeout, and 503 `database_unavailable` in the contract error shape when it doesn't. It carries no other data.
- `GET /health` stays liveness only and doesn't touch the database (REQ-046).
- With Postgres stopped, any route that needs the database returns 503 `database_unavailable`, not a 500.

### REQ-070 Config fails fast at startup (G, SAD §13, §13.1.6)
- The api and the worker parse env with Zod once at startup. A missing or invalid variable stops the process with a non-zero exit and a message naming the variable, before any port opens or any job is claimed.
- `RELAY_DEMO_TOKEN=change-me` is refused when `NODE_ENV` isn't `development`.
- Every key in each app's Zod config schema appears in `.env.example` as a `KEY=` line, or `# KEY=` when left unset; a unit test reads both and fails on a missing key (SAD §13 env schema).

### REQ-071 Strict request bodies and body limit (G, AC §2, SAD §11, §13.1.7, CODING_STANDARDS §7)
- An unknown key in a request object whose shape we own (the trigger envelope, the definition's top level, `trigger`, `limits` and each node) is rejected with a 4xx in the contract error shape.
- `POST /hooks/{workflowId}` accepts any JSON object as its body, and `input` in the manual trigger accepts any JSON object. Unknown keys there aren't rejected.
- A body over the limit (1 MiB unless decided otherwise) gets 413 in the contract error shape, and no run is created.
- A definition with an unknown node type still gets `invalid_node_type` from publish validation, not a generic schema error (REQ-003).

## Production readiness (appended)

Criteria from the production-readiness additions to the SAD: quality targets, data governance, consumption bounds, operations, supply chain and the console baseline. Most are decided now (D-121 to D-123, D-181, D-182); the ones still marked proposal wait on a D-entry or a George decision in SAD §17. Entries that need a new dependency or a CI change say so.

### REQ-072 Poison run ends through the reclaim cap (G, SAD §9g, §10, §17)
- An error from the step service other than `LeaseLostError` is caught by the runner, logged once at `error` with `run_id`, `step_seq` and `lease_version`, and never crashes the worker.
- In one fenced transaction the job is released with `run_at = now() + backoff`, `runs.reclaim_count` goes up by one, and `jobs.last_error` holds the message. A successful checkpoint clears `jobs.last_error`.
- A run that hits the error every time ends `failed` with `max_reclaims_exceeded` once the cap is passed, and `error.message` ends with the last error. An open `dispatching` row is re-sent with the same key on the next claim.

### REQ-073 Api graceful shutdown (G, SAD §13.1.4, §13.1.6)
- On SIGTERM the api stops accepting connections and lets in-flight requests finish, up to `API_DRAIN_MS`; then it closes the pool and the OTel SDK and exits 0.
- The draining flag is set before `fastify.close()` is called, and from that moment `GET /ready` returns 503 `draining`; `GET /health` keeps returning 200 until the process exits.
- A second SIGTERM during the drain exits at once with a non-zero code.

### REQ-074 Database session guards and pool budget (G, SAD §13.1.2, §13.1.5)
- Every pool connection has `statement_timeout`, `idle_in_transaction_session_timeout` and `application_name` set from config (`relay-api`, `relay-worker:<id>`), and the api pool also has `lock_timeout`. `SHOW` inside a test transaction returns the configured values.
- A transaction left idle past the timeout is ended by Postgres; the job row lock it held is free again and the next fenced write by another lease holder succeeds.
- `lockForUpdate` that waits past `lock_timeout` returns 503 `database_busy` with `Retry-After`, not a 500 and not a hang.
- Each pool's `max` comes from `DATABASE_POOL_MAX`; a caller that can't get a connection within the acquire timeout gets 503 `database_unavailable` (api) or backs off (worker).
- Both pools set the client-side `query_timeout` and `connectionTimeoutMillis`. With Postgres paused (`docker compose pause postgres`), an api route that needs the database answers 503 `database_unavailable` within 7 s instead of hanging.

### REQ-075 Bounded AI calls (G, SAD §6, §13.1.7, §13.1.9)
- Every model call sends `max_tokens` from `AI_MAX_TOKENS`. A request built without it doesn't type-check.
- A reply cut off at the limit shows `finish_reason: length` in that attempt in the trace, and follows the normal D-007 path (one repair, then `ai_output_invalid`).
- No prompt contains a secret, an env value or an internal URL: a test renders every seed's `ai` prompt with the engine wrapper and checks none of the configured secrets or URLs appear in it.

### REQ-076 Upstream response size cap (G, SAD §6, §10, §13.1.9)
- `packages/clients` stops reading any mock world or model response at `UPSTREAM_MAX_RESPONSE_BYTES` and throws `UpstreamError` with code `response_too_large`, class permanent.
- The step fails with `response_too_large` and no retry, and nothing truncated is ever stored in `steps.output`.

### REQ-077 Page-size cap and keyset pagination (G, SAD §13.1.5, §13.1.8)
- `GET /runs` takes `workflowId`, `limit` (default 50, maximum 200) and an opaque `cursor`, orders by `(created_at, id)` descending, and returns `{ "runs": [...], "next_cursor": ... }`, with `next_cursor` null on the last page. Passing `next_cursor` back as `cursor` returns the next page; a cursor that doesn't decode is a 400.
- A `limit` above 200 or below 1 is a 400 in the contract error shape. A run inserted while a client pages through is neither skipped nor repeated on later pages.

### REQ-078 Prompt version and model recorded per attempt (G, SAD §6)
- Every `ai` attempt in `steps.attempts` records `prompt_version` (the engine wrapper's `PROMPT_VERSION`), `model_requested` and `model_returned`.
- Every eval result (triage and NL compiler) records the same three values, so a result can be matched to the model and wrapper that produced it.

### REQ-079 Config rejects weak tokens and model aliases (G, SAD §11, §6, CODING_STANDARDS §10)
- Outside `development`, a `RELAY_DEMO_TOKEN` shorter than 43 characters, or equal to `change-me`, stops startup with a message naming the variable.
- With `AI_PROVIDER=direct`, an `AI_MODEL` ending in `-latest` stops startup with a message naming the variable.

### REQ-080 Data classification and personal data handling (G, DM Storage Expectations, SAD §7 Data governance)
- No log line at `info` or above contains a webhook body, a trigger `input`, a resolved prompt, a model reply, or an email address from a payload; a test runs the seeds with log capture and checks.
- No span attribute and no metric label carries a payload value or a secret.
- The README's known limitations state that payload text goes to the model provider when `AI_PROVIDER` is `direct` or `prism`, and stays local with `mock`.

### REQ-081 Time and duration formats on the wire (G, SAD §13.1.8, CODING_STANDARDS §9)
- Every timestamp in an API response is RFC 3339 in UTC with a `Z`. Every duration is an integer number of milliseconds in a field ending `_ms`.
- The console shows local time, with the UTC value available on hover.

### REQ-082 API and resource metrics (G, SAD §12)
- The api exposes `http_server_request_duration_seconds{route,method,status_code}`, where `route` is the route template, never a raw path with an id in it.
- Both processes expose prom-client's default process metrics and `relay_db_pool_connections{state}` with `total`, `idle` and `waiting`.
- The worker exposes `relay_runner_errors_total`, incremented by each poison-run catch (REQ-072).

### REQ-083 Console security headers and CSP (G, SAD §5.9, §11, CODING_STANDARDS §12)
- Every api response carries `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
- `/console/` responses carry `Content-Security-Policy: default-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`, and the built console loads and works under it with no CSP violation in the browser console.
- `/docs` has its own policy, and Swagger UI works under it.

### REQ-084 Console WCAG 2.2 AA additions (G, SAD §5.6, CODING_STANDARDS §12)
- Text contrast is at least 4.5:1, buttons and links are at least 24 by 24 CSS px, and a focused control is never hidden under a sticky header or banner.
- The token field is a labelled password input that accepts paste and a password manager fill.
- If the axe package is approved, each page's component test runs an axe check with no violations; otherwise the manual pass in docs/DEMO.md is recorded.

### REQ-085 Contract tests, OpenAPI snapshot and error catalogue (G, AC, SAD §13 test strategy, §13.1.8)
- Each seed definition POSTed and read back matches field for field, with `trigger.secret` redacted.
- Every response from a fixed route parses with the shared contract schemas.
- The committed `openapi.json` matches the generated document, and it lists every fixed route from the contract. A route change without a snapshot update fails the test.
- Every code in the service failure union has a status in `error-map.ts` and a row in the error catalogue.
- Publish, approve, reject and cancel with `Content-Type: application/json` and an empty body return 2xx, not 400.

### REQ-086 Second crash-window drill (G, EG §2 extra check, SAD §13 test strategy, PLAYBOOK §4)
- For each side effect of `wf_slow_fulfillment`, a worker killed with `SIGKILL` right after that call returns and before its checkpoint is replaced by a new worker, and the run ends `succeeded`.
- After each run, `duplication_check.py` exits 0 with no missing-key warning and replays absorbed greater than 0.
- The crash entrypoint lives under `test/` and no config value or env var selects it.

### REQ-087 Quality targets measured (G, D-181, SAD §2)
- Each SLO in SAD §2 has a recorded measurement in EXPERIMENTS.md, with commit, setup and numbers, before the `v1.0-graded` tag.
- A missed target is either fixed or changed by a D-entry with the measurement attached; it's never left unrecorded.

### REQ-088 Performance budgets and load test (G, SAD §2, §5.9)
- The load script runs the four scenarios in SAD §2 against core compose with no new dependency, and its output is recorded with the EXPERIMENTS.md load-test template.
- With 10,000 runs in the database, `EXPLAIN (ANALYZE, BUFFERS)` shows the claim, the trace read and the pending-approvals list using their indexes, and the claim takes under 10 ms.
- The console's initial JavaScript after `vite build` is under 200 KB gzipped.

### REQ-089 CI gates for deliverables (G, needs George's OK, SAD §13, PLAYBOOK §11)
- CI runs `pnpm build`, migrates an empty database twice with no change on the second run, and diffs the OpenAPI snapshot, on every PR that changes more than docs (D-223).
- A `pack-verification` workflow runs `smoke_test.py` against a started stack, started by hand once before each tag (D-223); the kill -9, second crash-window and flaky-world drills run in `pnpm test` (`test/e2e/mock-world-drills.e2e.test.ts`) and print the `duplication_check.py` output. Each drill starts from `POST /admin/reset` and uses a fresh payload per run, since the check groups by action and payload.
- Every job has `timeout-minutes`, the workflow has a `concurrency` group that cancels superseded runs, and every action is pinned to a commit SHA.

### REQ-090 Supply-chain baseline (G, D-1734, SAD §13.1.7, §15)
- `pnpm-lock.yaml` is committed, installs are `--frozen-lockfile`, and `.npmrc` has `save-exact=true`.
- CI runs `pnpm audit --prod --audit-level high` and fails on a finding at that level.
- Only the packages listed in `pnpm.onlyBuiltDependencies` run install scripts.
- Dependabot opens update PRs for npm and GitHub Actions, and each is reviewed like any other PR: one grouped PR per ecosystem a month, at most 2 open each, for releases at least 7 days old. Nothing auto-merges.

### REQ-091 Container and compose baseline (G, needs George's OK, SAD §13, §13.1.6)
- Every port compose publishes is bound to `127.0.0.1`, and every image is pinned to an exact tag or digest. Jaeger runs the v2 image. Every service uses the `json-file` log driver with `max-size` and `max-file` set.
- The api and worker images are multi-stage, run as `node`, contain no dev dependencies, sources or `.env`, and start with `node dist/main.js` in exec form.
- In compose, api and worker run with `read_only: true`, `cap_drop: [ALL]` and `init: true`; `docker compose stop worker` still triggers the drain, and `docker kill --signal=KILL relay-worker-1` still works for the drill.

## v2 G0 baseline

v2 builds on a frozen graded core: `RELAY_PROFILE=graded` keeps v1 behaviour, and every v2 change must leave `pnpm gate:graded` green (D-270).

### REQ-200 The graded gate is one command (v2 Must, G0)
- `pnpm gate:graded` runs `pnpm test:graded`, builds the api and worker images, starts core compose on a fresh volume, runs the pack's `smoke_test.py` and `duplication_check.py`, then two live drills against the stack, and stops it with its volume dropped.
- Live drill one: the worker container is killed with SIGKILL while `wf_slow_fulfillment` waits in `pack_delay`, then started again; the run succeeds, `resume_at` is unchanged and the duplication check reports 3 executed and exits 0.
- Live drill two: two worker containers finish 20 runs (3 fulfilment, 17 auto-approved expense), every run succeeds, both containers claim runs, no run has a `step_seq` gap, and the duplication check reports 26 executed and exits 0.
- The output ends with one pass or fail line per step and the duplication numbers, and the command exits non-zero on any failure. After a failed step the later ones are skipped, not run against a half-started stack, and the same holds between the live drills.
- The pre-run `docker compose down -v` is a step: if it fails, nothing runs on the stale volume. The final teardown always runs, prints compose's error if it fails, and a failed teardown fails the gate even when every step passed.
- `pnpm ci:local` runs it on every PR after the full suite, with `--skip-suite` since the full suite is a superset of `test:graded`.

### REQ-201 Profile switch and typed flag registry (v2 Must, G0)
- `RELAY_PROFILE` is `graded` or `production`. Unset, it is `graded`, except with `NODE_ENV=production`, where the api and worker refuse to start naming `RELAY_PROFILE`. Core compose passes `graded`, since the images set `NODE_ENV=production`.
- Every boolean feature flag is a row in one typed registry with a description, per-profile defaults, the processes that read it and a graded policy. v1 flags (`NL_COMPILER_ENABLED`, `OTEL_ENABLED`) are `settable` and keep their v1 defaults; a v2 flag is `forced_off`, and setting one on under `graded` stops the start with a message naming it.
- A flag value other than `true` or `false` stops the start, naming the variable and never echoing the value.
- `GET /ops/flags` behind the Bearer token returns `{profile, flags: [{name, value, source, graded, description}]}`; `/health` and `/ready` carry no profile or flag.

### REQ-203a The CSP build check catches every quote style (v2 Must, G0)
- The bundle check for a runtime `createElement('style')` matches double quotes, single quotes and backticks, the form the minifier emits.
- React DOM's own occurrence, which builds `<style precedence>` resources, is allowed by its context (`data-precedence` just before it); any other occurrence fails with the surrounding text.
- No console source renders a `<style>` element, so that React DOM path is never reached.

### REQ-203b The console runs under its CSP in a real browser (v2 Must, G0)
- `pnpm test:browser` serves the built console from the api with its real `Content-Security-Policy`, and Chromium visits the token page and every route: the workflow list and detail, the runs list with and without a filter, a run waiting at an approval, the approvals list and the not-found page.
- Any `securitypolicyviolation` event, CSP console error or page error on any of them fails the test, naming the route.
- A planted inline script is reported as a violation and doesn't run, so the check can fail.
- `pnpm ci:local` and ci.yml run it after the build; ci.yml installs Chromium first. `pnpm test` and the graded set don't load it (D-281).

### REQ-202 Unenforced limits are not silent (v2 Must, G0)
- Publishing a definition that sets `limits.timeout_seconds` gets the warning `limit_not_enforced` at `limits.timeout_seconds`; one that sets `limits.max_ai_tokens` gets it at `limits.max_ai_tokens`. The workflow still publishes.
- `max_ai_tokens: 0` means the workflow is meant to spend no AI tokens (D-272). An `ai` node in such a workflow gets the warning `ai_token_budget_zero` at that node's path; the three seeds that use 0 have no AI node and get none.
- Every seed still publishes with no errors, and no warning other than `limit_not_enforced`.

### REQ-204 The graded test-id set is pinned (v2 Must, G0)
- `test/graded-test-ids.txt` lists every test `pnpm test:graded` collects, as `<file> > <full name>`, read with `vitest list` (D-273). A unit test fails, naming each id, if any pinned id is no longer collected, so a v1 test can't be renamed, moved or dropped by accident.
- `node scripts/graded-ids.mjs --write` only adds ids. Removing one is a hand edit to the file, visible in review with a D-entry.
- Every `ADDON_TESTS` exclusion glob matches at least one file, or is on `PLANNED_ADDON_TESTS`; a planned glob that starts matching files has to leave the planned list.

### REQ-209b `delay.seconds` has an upper bound (v2 Must, G0, GR)
- Publish rejects a delay node whose `seconds` is above 2,592,000 (30 days) with `invalid_param_type` at `nodes.<i>.params.seconds`; exactly 30 days publishes.
- The delay executor fails the step (permanent, `invalid_request`) for a value above the bound, negative or not finite, so a run snapshot taken before the bound can't park with a time Postgres can't store.
- The longest allowed delay is a valid `run_at` on the database clock; a far larger one is refused by Postgres (`interval out of range`), the failure the bound prevents.

### REQ-209 Metric fixes (v2 Should, G0)
- `relay_runs_ended_total` has one owner, the worker. The api counts the runs it ends itself as `relay_runs_cancelled_by_api_total{via}` (`cancel` for an unleased cancel, `reject` for a reject), and never exposes `relay_runs_ended_total` (D-275).
- The worker exposes `relay_ai_schema_failures_total{attempt}` (+1 per model reply that fails `output_schema`, `attempt` 1 or 2), `relay_idempotent_replays_total{node_type}` (+1 per send answered from the receiver's idempotency cache) and `relay_lease_lost_total` (+1 per run whose lease was lost, once even when the heartbeat and a checkpoint both see it).
- The api exposes `relay_approvals_pending`, read from Postgres at scrape time; with the database down the scrape still answers and the gauge is `NaN`.
- Every metric an alert rule or the runbook names is one the code defines.

### REQ-208 STRIDE threat model (v2 Must, G0)
- `docs/architecture/threat-model.md` lists the assets, the actors, every trust boundary of the core stack, and for each boundary the STRIDE threats with the control that stops each one, marked built (with its REQ, decision or test) or planned (with the v2 REQ that builds it).
- It has abuse cases with the test or drill that proves each outcome, and states plainly the ones that succeed today (SSRF, webhook floods).
- SAD section 11 and CODING_STANDARDS link to it, and a PR that adds a boundary, credential or outbound call updates it.

### REQ-492 Threat model v2 (v2 Must, G12)
- `docs/architecture/threat-model.md` extends the REQ-208 model to the AI gateway and bring-your-own-key provider keys, connections and integrations (including chat approvals and vendor callbacks), the code step, OpenAPI imports, the chaos demo and the Git flow, as boundaries B8 to B15 in the boundary table, each with its own STRIDE section.
- Each of those boundaries covers all six STRIDE letters, and every threat row is marked Built, Planned or Partial with the REQ that holds its control, or Accepted with the reason it stays.
- It adds one abuse case per v2 boundary, each naming the REQ whose test proves the outcome, and residual-risk rows for what the v2 areas leave open.
- A unit test fails a v2 boundary that is missing, a STRIDE letter it doesn't cover, a row with no REQ and no stated accepted risk, or an abuse case with no REQ.
- SAD section 11 and the landing page's trust section link the model. The proof page (REQ-594) lists it as the evidence for every security claim (D-730).

Depends on REQ-208. Decision D-730.

### REQ-206 Doc debt (v2 Must, G0)
- SAD section 17 rows say what the code does now: decided rows name their D-entry, rows a v2 REQ builds say `planned (v2)` with the REQ, and no row still reads "proposal" for something decided.
- SAD section 18 rows that are mitigated in code say `closed`, and each deferred design whose trigger fired names the v2 REQ that builds it.
- REQ-102 and REQ-103 have acceptance criteria, pointing at the v2 REQs that build them (REQ-220, REQ-234).
- No doc names a `pnpm` script or a file under `scripts/` as if it exists when it doesn't.
- DEMO.md scene 8 and the verification report describe the add-ons as built.
- The real-model re-pin is a D-entry (D-276).

### REQ-207 Catalog overlay seam (v2 Must, G0, GR)
- `pack/data/node_catalog.json` stays byte-identical; a unit test pins its SHA-256.
- The api and the worker load the pack catalog from `pack/data` as before, so the images' copy of `pack/data` keeps working, and every pack lookup returns the same spec whether the extension is on or off.
- The extension catalog loads only when `RELAY_EXT_CATALOG` is on. It is a v2 flag, so setting it on under `RELAY_PROFILE=graded` stops both processes at startup; it is off by default under `production`.
- An extension catalog lists exactly the extension types the engine has an executor for. A pack type name, an unknown type, a duplicate or a missing type is `catalog_invalid` naming the extension catalog, and stops startup (D-277).

### REQ-577 `pnpm docs:check` in `ci:local` (v2 Must, G0)
- Every `### REQ-` section in `specs/requirements.md` has exactly one row in `docs/traceability.md`, and every row has a section. A `done` row lists at least one test file; every listed file exists and names the id. A `manual` row names its drill or check.
- When a file under `apps/*/src/` or `packages/*/src/` changed since the base, the CHANGELOG `[Unreleased]` section changed too.
- Every relative link in the repo's Markdown (outside `pack/`) points at a file that exists, and an anchor into a Markdown file matches one of its headings as GitHub builds them.
- Each README known limitation carries the v2 outcome and REQs from the plan's limitations table as `<!-- v2: <outcome>; REQ-... -->`. Once every REQ it names is done, the bullet must be revised for the production profile and the tag marked `; updated` (D-278).
- `pnpm ci:local` runs it with its base; no Actions workflow changes.

### REQ-578 Wiki rebuild script (v2 Should, G0)
- `pnpm wiki:build --out <dir>` writes every wiki page from main: README sections as pages, RUNBOOK, DEMO and the verification report whole, and an Architecture page that ends with a map of every SAD section. Home and the sidebar are generated.
- Links to a doc that has a wiki page stay wiki links; other repo files become `blob/main` (folders `tree/main`) URLs, and images load from raw. The `<!-- doc: -->` and `<!-- v2: -->` markers are dropped.
- The build fails when the README gains a section with no page, or the SAD gains or loses a section the map doesn't list.
- `--diff <wiki-clone>` names the pages that changed, are new, or exist only in the wiki, so the output is read before it is posted at each gate exit.

### REQ-576 v2 project board from the plan (v2 Must, G0)
- `pnpm board:plan <PLAN-v2.md>` reads every gate's REQ table by column name and prints one parent issue per gate (G7's sub-gates are gates), labelled `gate:<id>` and `v2`, whose body is a checklist of the gate's REQs with priority, size and graded risk; a box is ticked when `docs/traceability.md` marks the REQ done or manual.
- `--gate <id>` adds one issue per REQ of that gate, labelled by gate and priority (and `graded-risk`), closed when the REQ is done, created when the gate starts.
- The v1 issues #2 to #22 are closed as done, or closed and re-filed under the v2 gate that now holds the work (D-280).

### REQ-205 Close the fired triggers (v2 Must, G0)
- `pnpm.onlyBuiltDependencies` in the root `package.json` allows install scripts for `esbuild` only, and `pnpm install --frozen-lockfile` still passes.
- `pnpm ci:local` runs `req:coverage --strict`, so a Must Have with no test fails the gate.
- A nightly GitHub workflow runs `pnpm gate:graded` in full (graded suite, images, stack, smoke, duplication check, kill -9 and two-worker drills) on main, and can be started by hand.
- `pnpm db:backup [dir]` writes `relay-<UTC>.dump` with `pg_dump -Fc`, checks it with `pg_restore --list`, and keeps it at mode 0600 in a 0700 directory; an empty dump fails and leaves nothing. `backups/` is gitignored.
- `pnpm db:restore <file> --yes` drops the volume, restores into Postgres alone, then starts the stack; without `--yes`, or with a missing or empty file, it changes nothing.
- The worker image's healthcheck is already built (REQ-046).

## v2 G1 identity and access

### REQ-210 Organizations, workspaces and projects (v2 Must, G1, GR)
- Migration `0003_tenancy.sql` adds `organizations`, `workspaces` (with `org_id`), `projects` (folders, with `workspace_id`), `users` (email unique ignoring case, no `org_id`) and `org_memberships` (user, org, role `owner`, `admin` or `member`). It creates one default organization and one default workspace in it (D1, D-282).
- `workflows`, `runs`, `steps`, `approvals` and `jobs` each get a NOT NULL `workspace_id` that defaults to the default workspace, so every existing row and every v1 write lands there. `workflows` gets a nullable `project_id`, which must name a project in the workflow's own workspace.
- A run is in its workflow's workspace, and a run's steps, approvals and job are in the run's workspace; the database refuses a row that isn't, and refuses to move a workflow that has runs to another workspace.
- The api's repositories are scoped to one workspace: they read, list, start, cancel, edit, publish and decide only that workspace's workflows, runs and approvals, and anything else reads as not found. The worker's and the seeder's repositories are unscoped.
- Under `RELAY_PROFILE=graded` nothing changes: `pnpm gate:graded` is green, with 0 duplicates.

### REQ-211 Console login (v2 Must, G1)
Part one is local login (D-288), part two OIDC sign-in (D-289), part three the console's sign-in page (D-290).
- Under `RELAY_PROFILE=production`, `RELAY_LOCAL_LOGIN=true` (off by default, an operator opts in; refused under `graded`; throttled per account by REQ-216) registers `POST /auth/login`, `GET /auth/session` and `POST /auth/logout`.
- `POST /auth/login` takes `{email, password, code}`. Email matches ignoring case; the password is checked against an argon2id hash; the 6-digit TOTP code (RFC 6238, SHA-1, 30 s, one step either side) is required, and a code's step is accepted once, so a code can't be replayed. A wrong email, password or code, a reused code and a disabled user all get the same 401 `unauthorized` "Email, password or code is wrong", and a missing user costs the same argon2 verify.
- A login answers 200 with the session (user, method, `created_at`, `expires_at`, `idle_timeout_seconds`) under `Cache-Control: no-store`, and sets `__Host-relay_session` with `Path=/`, `Secure`, `HttpOnly`, `SameSite=Lax` and a `Max-Age` of the absolute lifetime. The token is 32 random bytes; only its SHA-256 is stored, in `sessions`.
- A session ends at its absolute end (`RELAY_SESSION_ABSOLUTE_HOURS`, default 12), after `RELAY_SESSION_IDLE_MINUTES` without use (default 30), when its user is disabled or deleted, or when its row is deleted. Every request reads the row, so each takes effect on the next request.
- With the flag on, a platform request with no `Authorization` header may authenticate with the session cookie. A bearer credential wins when both are sent. What a session may do is its user's role in the workspace (REQ-213). Under `graded` the cookie is ignored and the v1 401 is unchanged.
- `POST /auth/logout` deletes the session row and clears the cookie; it answers 204 also without a session.
- Passwords and TOTP secrets live in `user_credentials`, apart from `users`. The operator adds a local user with `user-create` (RUNBOOK "Local login"), which reads the password from stdin, needs 12 to 256 characters, enrols TOTP and prints the enrolment link once.
- No log line carries a password, code, token or email; login and logout log the user and session ids.
- Under `RELAY_PROFILE=production`, `RELAY_OIDC_LOGIN=true` (off by default; refused under `graded`) registers `GET /auth/oidc/start` and `GET /auth/oidc/callback`, and the session routes with them, whether local login is on or not. It needs `RELAY_OIDC_ISSUER`, `RELAY_OIDC_CLIENT_ID`, `RELAY_OIDC_CLIENT_SECRET` and `RELAY_OIDC_REDIRECT_URL`; the issuer and the callback must be https (http only on `localhost`, `127.0.0.1` or `[::1]`) and the callback's path must be `/auth/oidc/callback`, or the api doesn't start.
- Start answers 302 to the provider's authorization endpoint with `response_type=code`, scope `openid email profile`, a PKCE S256 challenge, a state and a nonce, and sets `__Host-relay_oidc` (`Path=/`, `Max-Age=600`, `Secure`, `HttpOnly`, `SameSite=Lax`) holding the state, nonce and verifier. A provider that can't be reached sends the browser to `/console/#/sign-in?error=sso_unavailable`; the api starts and serves without it.
- The callback signs the person in only when the flow cookie is present once, at most ten minutes old, and its state matches; the code exchange succeeds; and the ID token's signature (against the provider's JWKS), issuer, audience, expiry and nonce check out. A code works once. Anything else, a query over 4 KiB or the provider's own error answer included, sends the browser to `/console/#/sign-in?error=sso_failed`; a token or keys endpoint that can't be reached, or answers 5xx, sends it to `/console/#/sign-in?error=sso_unavailable`.
- The provider account is found by its issuer and `sub` in `user_identities`. An account with no link is linked to the enabled SSO-only user (no local password) with the same email, ignoring case, only when the ID token says `email_verified: true`; after that the email claim is never read. A user with local login is never linked by email, so the provider can't stand in for their TOTP; an operator links them by hand. A user has at most one link per issuer. No matching user, an unverified or missing email, a disabled user, a user with local login or a user linked to another account at this provider sends the browser to `/console/#/sign-in?error=no_account`. There is no sign-up: `user-create --sso-only` adds a user with no password or TOTP.
- A sign-in answers 302 to `/console/` with the session cookie, method `oidc`, the same lifetimes as local login, and the flow cookie cleared; every failure clears the flow cookie too. Both answers are `Cache-Control: no-store`. The log carries the user and session ids, or the failure's reason and check, never a claim, code or token; the request line logs the callback's path with its query replaced by `[Redacted]`. A failure the service throws, such as a lost database, still redirects, to `sso_unavailable`.
- `GET /auth/methods` answers `{local, oidc}`, which ways of signing in the api offers, whenever either flag is on.
- The console asks `GET /auth/methods` once, when a tab starts without a token. A 404 (the graded profile, or both flags off) or any failure keeps the v1 token prompt, and a tab that starts with a token never asks, so its calls are v1's. Otherwise it reads `GET /auth/session`: signed in, it opens as usual with a "Sign out" button naming the user; signed out, it shows the sign-in page.
- The sign-in page offers "Sign in with SSO" (a link to `/auth/oidc/start`) when OIDC is on, and an email, password and authenticator-code form when local login is on, plus "Use an API token instead". The fields are labelled, accept paste and carry `username`, `current-password` and `one-time-code` autocomplete. A refused login shows the api's message and clears the code. At `#/sign-in?error=…` it says in words why a provider sign-in didn't finish, and an unknown code gets one generic line, never the code itself. The page has no axe violations.
- Every console request carries `x-relay-csrf: 1`. A 401 on a data call while signed in by cookie returns to the sign-in page saying the session ended, and empties the query cache; "Sign out" posts `/auth/logout` and does the same once the api has answered, and stays signed in with "Couldn't sign out. Try again." when it hasn't. The probe, login and logout send no bearer token, so a token typed meanwhile is never cleared by their 401. The console stores nothing about the session: the cookie is `HttpOnly`.

### REQ-217 CSRF on cookie routes (v2 Must, G1)
- The session cookie is `SameSite=Lax` (REQ-211), so a cross-site POST doesn't carry it.
- A cookie-authenticated request with a method other than GET, HEAD or OPTIONS must carry `x-relay-csrf: 1`, or it gets 403 `forbidden`. `POST /auth/login` and `POST /auth/logout` need it too, so a cross-site page can't sign a browser in or out. A bearer-authenticated request needs no header.
- The api answers no CORS preflight, so a cross-origin page can't add the header (D-288).

### REQ-216 Security events, login lockout and rate limit (v2 Must, G1)
- Migration `0018_login_throttle.sql` adds the UNLOGGED table `login_throttle`, one row per account tried: the SHA-256 of the lowercased email (never the email), the start of its fixed window, the attempts and failures in that window, and `locked_until` (D-300). Only `relay_api` may read and write it.
- Every `POST /auth/login` counts one attempt against its email before the password is checked, whether the email belongs to a user or not, so a lockout says nothing about which emails exist. Unknown emails lock exactly like known ones.
- `RELAY_LOGIN_MAX_FAILURES` failed logins (default 5) inside one `RELAY_LOGIN_WINDOW_MINUTES` window (default 15) lock the account for `RELAY_LOGIN_LOCK_MINUTES` (default 15). More than `RELAY_LOGIN_MAX_ATTEMPTS` attempts (default 10) in a window are refused whatever their outcome, so racing requests can't outrun the failure count.
- A locked or over-limit attempt gets 429 `rate_limited` "Too many sign-in attempts. Try again later." with `Retry-After` in seconds and `Cache-Control: no-store`, without an argon2 verify and without reading the user. A right password and code are refused too until the lock ends.
- A successful login clears the account's failures. The lock and window use the database clock, so every api replica agrees.
- Every auth failure logs one `warn` line with `security_event` and a `reason`, and counts `relay_security_events_total{event}`: `login_failed` (unknown email, wrong password, wrong or reused code, disabled user), `login_locked` when a failure locks the account, `login_throttled` for a refused attempt, `api_key_rejected` (malformed, bad checksum, unknown, revoked or expired), `api_key_forbidden` (missing scope, a route keys can't call, another workspace), `bearer_rejected` (a bearer that is neither the demo token nor a key), `session_rejected` (a cookie with no active session) and `csrf_rejected`.
- An event line carries the request id, the client address, the user id or key id when known, and the first 16 hex characters of the email's SHA-256 so attempts on one account can be grouped. It never carries the email, a password, a code, a token or a key.
- The 401 and 403 bodies are unchanged; the client can't tell which reason applied.
- Under `RELAY_PROFILE=graded` nothing changes: no login route exists, no event is logged and the counter has no samples.

### REQ-212 API keys (v2 Must, G1, GR)
- Migration `0004_api_keys.sql` adds `api_keys`: a `key_` id, its workspace, a name, a display prefix (refused unless it is `rly_<env>_` plus 8 characters), the SHA-256 of the key (32 bytes, unique), at least one scope from `workflows:read`, `workflows:write`, `runs:read`, `runs:write`, `approvals:read` and `approvals:decide`, an optional creator, an optional expiry after creation, `revoked_at` and `last_used_at`. The key itself is never stored (D-283).
- A key is `rly_live_` (minted under `NODE_ENV=production`) or `rly_test_`, then 30 random base62 characters, then a 6-character base62 CRC-32 checksum of the rest. A key with a bad checksum or for the other environment is refused without a database read.
- The v2 flag `RELAY_API_KEYS` (refused under `graded`, on by default under `production`) lets every platform route take `Authorization: Bearer <key>`. The demo token is compared first, in constant time, before any key is parsed.
- A key that is unknown, revoked, expired or malformed gets the v1 401 `unauthorized` body and `WWW-Authenticate: Bearer` header byte for byte.
- A usable key without the route's scope gets 403 `forbidden`. Reads need the resource's `:read` scope, edits and publish `workflows:write`, trigger and cancel `runs:write`, approve and reject `approvals:decide`. A platform route with no scope row refuses every key, and a test keeps the scope table equal to the routes the api registers.
- Until a request can name its workspace, the api serves the default one, and a key from another workspace gets 403 (D-291).
- `last_used_at` is written at most once a minute per key, once the key is found and before the scope check, and a failed write never fails the request. The access log line for the request carries the key's id, never the key.
- The v2 flag `RELAY_DEMO_TOKEN_DISABLED` (refused under `graded`) turns the demo token away; setting it without `RELAY_API_KEYS` stops the api at startup, and `RELAY_DEMO_TOKEN` is still required. `RELAY_RUN_TOKEN` (REQ-136) was never built; REQ-471 superseded it with a scoped key.
- Under `RELAY_PROFILE=graded` nothing changes: keys are never read and the v1 hook runs as before.
- With `RELAY_API_KEYS` on, `POST /api-keys` (`{name, scopes, expires_at?}`) creates a key in the api's workspace and answers 201 with the key's fields and the whole key, once, under `Cache-Control: no-store`. `GET /api-keys` and `GET /api-keys/{keyId}` list and read keys without the key itself. `POST /api-keys/{keyId}/revoke` revokes at once and answers 200 with the key, also when it was already revoked; an unknown id is 404 `not_found` (D-284).
- An unknown scope, no scopes, a blank name, an unknown body key an expiry less than a minute ahead (checked on the api's clock, enforced on the database's) or a key id over 64 characters is 400 `invalid_request`. A repeated scope is stored once.
- No API key can call the `/api-keys` routes, whatever its scopes (403 `forbidden`), so a key can't mint itself more power. The demo token and signed-in admins and owners manage keys (REQ-213).
- Under `graded` the `/api-keys` routes are not registered (404), and the committed `openapi.json`, which is the graded document, doesn't list them. The production api's `/docs` does.
- A database failure during a key lookup answers 503 `database_unavailable`, as on any other route.


### REQ-213 Roles and permissions (v2 Must, G1)

- A person acts in a workspace only through a membership in `workspace_memberships`, which holds one role: `owner`, `admin`, `editor`, `approver` or `viewer`. A signed-in user with no membership gets 403 `forbidden` ("You are not a member of this workspace") on every platform route, reads included.
- Each role holds every right of the roles after it. A viewer reads workflows, runs, approvals and flags. An approver also approves and rejects. An editor also creates, compiles, changes and publishes workflows, and triggers and cancels runs. An admin also manages API keys. An owner holds what an admin does.
- A per-workflow grant in `workflow_grants` raises one member to `editor` or `approver` on one workflow: its triggers, edits and publishes, its runs' cancels and its approvals' decisions. A grant never lowers a role, can't name another workspace's workflow, and goes when the membership or the workflow goes. A grant doesn't help with a workspace-wide action (creating or compiling a workflow, managing keys).
- One function, `can(actor, action, resource)` (`apps/api/src/lib/permissions.ts`), decides every platform request, for sessions and for API keys alike. Each platform route names one action and what it acts on in `ROUTE_PERMISSIONS`; a route missing there is refused to every key and session, and a test keeps the table equal to the registered routes. A key's scopes are mapped from the action, unchanged from REQ-212. The demo token keeps its v1 reach.
- A refusal is 403 `forbidden` naming the role and the action, such as "The viewer role does not allow runs:cancel". For a run or approval the workflow is looked up only when the role alone doesn't allow the action and a grant could; a run or approval that doesn't exist is then refused with 403, not passed on to a 404.
- The membership and grants are read on every signed-in request, so a role change or a removal applies at the next request. A lost database while reading them answers 503 `database_unavailable`.
- Both tables carry `workspace_id` with the same row-level security as the other tenant tables (REQ-219). Production membership changes follow REQ-435. The operator sets grants with `user-access`, and `user-create --role` sets the first role (viewer by default).
- Under `graded` there are no sessions, so nothing changes.

### REQ-214 Approver identity (v2 Must, G1, GR)

- A decision records who made it and how. Migration `0013_approver_identity.sql` adds to `approvals`: `decided_via` (`demo_token`, `api_key` or `session`), `decided_by_user_id` (the Relay user, kept null if the user is deleted), `decided_role` (the role the person held on that workflow) and `comment`. A CHECK lets only an approved or rejected row carry any of them, and a role or user id only with `session`, so the worker's pending insert can't set them.
- `decided_by` keeps its v1 meaning and its D-020 CHECK: `demo-approver` for the demo token, the key's id for an API key, the user's id for a signed-in person. The engine still reads only `decided_by`, so the gate step's output `{decision, decided_by}` now carries the key or user id under production, and the reject message names it ("Rejected at finance_gate by usr_…").
- A person's recorded role is the higher of their workspace role and their grant on the run's workflow (REQ-213), so an approver by grant is recorded as `approver`.
- The approval response adds `decided_via`, and for a person `decided_by_user_id` and `decided_role`, only for an API key or a session. A demo-token decision answers the v1 shape byte for byte; under production, a comment sent with it adds `comment` and nothing else.
- Under `RELAY_PROFILE=production`, approve and reject take an optional JSON body `{"comment": "…"}`, trimmed, 1 to 1000 characters (counted as UTF-16 units, so the database's 1000 code points always hold it), no other keys (400 `validation_error` otherwise). The comment is stored and returned. Under `graded` the routes keep v1's no-body rule.
- A run started by hand or recovered from failure (REQ-581) by a signed-in person records them in the new run's `runs.triggered_by_user_id`; a key, the demo token or a webhook records none.
- The v2 flag `RELAY_NO_SELF_APPROVAL` (off by default, refused under `graded`) refuses a decision by the person who started the run: 403 `forbidden`, "You started this run, so someone else must decide its approval". It is checked after the pending check, so a decided approval is still 409.
- The decision keeps the lock order jobs, approvals, runs (D-067) and stays one conditional UPDATE (SAD 9d).

### REQ-215 Audit events (v2 Must, G1, GR)

- Migration `0020_audit_events.sql` adds `audit_events`, one append-only row per audited action: when, the writing transaction (`tx_id`), workspace, actor type (`user`, `api_key`, `demo_token`, `system`) and id, channel (`console`, `api`, `cli`, `scheduler`, `system`), area, action, target type and id, outcome, a redacted before/after `summary` (a JSON object of at most 8 KB), request id and trace id (D-294). The table is partitioned by month on `occurred_at`, with a default partition so an insert never fails for want of one.
- An action and its row commit or roll back together: the api appends in the action's own transaction, last, after its D-067 locks. In this task that covers workflow create, update, publish and rollback (and a compiled draft), secret version add and revoke (with any workspace key it made or moved on the way, by KEK id), manual trigger, cancel, approve and reject, API key create and revoke, and the operator tools' user creation, role, grant, revoke and removal. A refused or failed request rolls back and leaves no row; auth events come with REQ-216 through the same writer.
- The summary never holds a definition body, a key or its hash, a secret, a password, a TOTP secret or an email. A person is named by user id. The one free text is an approval decision's comment, the decider's own words.
- A session acts through the `console` channel as its user, a key through `api` as its key id, the demo token through `api` with no id, and the command-line tools through `cli` as the system.
- Nobody may change or delete a row: the api may only insert and read its workspace's rows (row-level security, REQ-219), the worker may only read, and no role holds UPDATE, DELETE or TRUNCATE. An API key created by a signed-in person records them as its creator.
- A worker sealer (every `AUDIT_SEAL_MS`, 10 s by default) hashes every row whose transaction ended before its snapshot's xmin into `audit_seals`, one SHA-256 chain per workspace (`prev_hash` to `hash`). Writers take no lock the sealer holds, and a row from a transaction still open is sealed by a later pass, never skipped. One sealer runs at a time across workers (an advisory lock); the others skip the pass. Each workspace's seal starts where its previous one ended, so its chain covers one contiguous range of transactions. A pass seals about 10,000 rows at most and never splits a transaction.
- The api can't set a row's `id`, `occurred_at` or `tx_id`: its INSERT grant leaves those columns out. Partitions are UTC months whatever the session's time zone.
- The sealer also creates this month's partition and the next three, at most hourly, with a 2 s lock timeout.
- Retention drops whole monthly partitions older than a given number of months, only when every row in them is sealed, through `relay_audit_drop_partitions(n)`, which only `relay_purge` may run. Seals are kept, so a retired range still verifies as retired rather than missing.
- The KEK rewrap tool (REQ-223) writes one row per workspace key it moved, in that key's workspace, as the system through `cli`, naming the old and new KEK ids. A run that moves nothing writes nothing, and so does a repeat revoke.
- A change to a sealed row breaks its chain, which REQ-215b's verify reports.
- Auth events (D-303), production profile, where the login routes exist: a local or OIDC sign-in writes an `auth`/`login` `success` row as its user, in the transaction that opens the session; a logout that ends a session writes `auth`/`logout` naming the session. A refused sign-in writes an `auth`/`login` row in its own short transaction once the answer has gone, so neither its time nor its failure changes the answer: `failure` for a wrong email, password or code, a disabled user or a refused OIDC callback, `denied` for a locked or throttled account. It is the system's record of an anonymous attempt (actor `system`, channel `console`), targets the user when the account is known, and its summary holds the method, the reason, the first 16 hex of the email's SHA-256 and `locked: true` on the failure that locks; never the email. Refusals that name no account (unknown email, throttled, an OIDC callback that matched no user) are sampled to at most 10 rows of each kind a minute per api process, and the next row written says how many were skipped (`unsampled_before`). An OIDC refusal that matched a user names it and is sampled in a kind of its own, since no lockout caps it. Shutdown waits for refusal rows still being written. A provider outage writes no row.

### REQ-215b Audit API (v2 Must, G1)

- Production profile only: `GET /audit-events`, `GET /audit-events/verify` and `GET /audit-events/export` are not registered under graded, so the v1 route set and its OpenAPI are unchanged.
- They need `audit:read`, which only admins and owners hold (and the demo token, which keeps its v1 reach, D-291). No API key may call them, whatever its scopes, because the trail names every actor and key.
- The list is newest first by time, then id, served by the workspace index. `limit` is 1 to 200 (default 50). `next_cursor` is opaque and null on the last page. A cursor the api didn't issue is a 400.
- List filters combine with AND: `from` (inclusive) and `to` (exclusive), as UTC times with at most microseconds; `actorType`; `actorId`; `area`; `action`; `targetType`; `targetId`; `channel`; and `outcome`. An unknown filter or value is a 400.
- Each event carries its fields as stored, plus `sealed`, which is true once the sealer has hashed it into the chain.
- Verify takes an optional `from` and `to`. It checks every seal over the range's sealed events, and every seal written during the range (to a day after `to`), so a seal whose rows were all deleted still counts; with no range it checks the whole chain. Each seal must link to the one before: the next number, starting at the last one's `tx_to`, with its `prev_hash`. Its rows, read in one query exactly as the sealer read them, must match its count, first and last id, and hash.
- Verify answers `verified`, `pending` (none of the range's events is sealed yet), `empty`, or `broken` with the first failing seal and a reason:
  - `hash_mismatch`: a row was changed.
  - `count_mismatch`: a row was added.
  - `rows_missing`: rows were deleted.
  - `chain_gap`: a seal is missing or out of order.
  - `unsealed_gap`: sealed-range rows that no seal covers.
- Leading seals written before a day into the oldest monthly partition still attached may have lost rows to retention. They are linked but not rehashed, and counted in `seals_retired`, not broken. That applies only once a month older than that partition existed (some seal was written before it), and only to a seal whose first row is gone, since retention takes the oldest rows (D-395).
- Verify also reports how many events it checked and how many are still unsealed. A window whose seals hold more than 100,000 events is a 422 `range_too_large`.
- Export takes the list's filters and `format` (`jsonl`, the default, or `csv`). It answers a file: `application/x-ndjson` or `text/csv`, with `content-disposition: attachment` and `cache-control: no-store`. It holds at most 50,000 events; more is a 422 `range_too_large`.
- CSV cells that a spreadsheet would read as a formula get a leading `'`.
- Each export appends `data/audit_exported` in the same transaction as its read. The row names the exporter, the format, the row count and the filters, and never the rows.

### REQ-218 Separate database roles (v2 Should, G1, GR)
- Migration `0005_db_roles.sql` creates three NOLOGIN group roles, if they don't exist yet: `relay_api`, `relay_worker` and `relay_purge` (D-285). A deployment logs each process in as its own member role; migrations keep running as the owner.
- `relay_api` reads the tables it serves and inserts and updates workflows, runs, jobs and API keys, updates steps and approvals, and deletes nothing.
- For REQ-581, `relay_api` may execute the workspace-checked recovery prefix copy defined in ADR-0009. Direct step inserts remain reserved for the worker among runtime roles.
- `relay_worker` reads workflows, updates runs and jobs, inserts and updates steps, and inserts approvals. It can't update or delete an approval, and row-level security lets it insert only a `pending` one with no decider. It can't read users, memberships, API keys or the migrations table.
- `relay_purge` reads and deletes runs, steps, approvals and jobs, and nothing else.
- A test lists every table privilege each role holds and fails on any change, so a new table is unreachable until its migration grants what it needs.
- An end-to-end run with the api and the worker logged in as separate member roles approves, rejects and cancels the refund example.
- `pnpm db:restore` creates the group roles before it restores, since a dump's grants and policies name them but don't create them.
- Under `RELAY_PROFILE=graded` the stack still connects as the owner, which row-level security doesn't hold, so nothing changes.

### REQ-219 Workspace row-level security (v2 Could, G1, GR)
- Migration `0006_workspace_rls.sql` turns on row-level security for every table with a `workspace_id`: workflows, runs, steps, approvals, jobs, projects and api_keys (D-287).
- A RESTRICTIVE policy holds `relay_api` to rows whose `workspace_id` equals `current_setting('relay.workspace_id', true)`, for reads and for writes. With the setting missing, the api sees no tenant rows and can write none. A row can't be written into, or moved to, another workspace.
- Every api transaction sets the workspace with `set_config('relay.workspace_id', <id>, true)` at its start, so the setting ends at COMMIT or ROLLBACK and never reaches the next user of the pooled connection. The repositories keep their own workspace filters; RLS is the second line if one is forgotten.
- `relay_worker` and `relay_purge` are not held to a workspace: the worker drains every workspace's queue and purge deletes across them. The worker's approvals policies from REQ-218 are unchanged.
- The two API key calls that run before the api knows the caller's workspace, the lookup by hash and the debounced use stamp, go through two owner functions (`relay_api_key_lookup`, `relay_api_key_touch`) that only `relay_api` may execute. Every other api query on `api_keys` is held to the workspace.
- A test fails when a table gains a `workspace_id` without RLS and the api's restrictive policy.
- Under `RELAY_PROFILE=graded` the stack connects as the owner, which row-level security doesn't hold, so nothing changes.

## v2 G2 workflow lifecycle and API surface

### REQ-225 List pagination and run filters (v2 Must, G2, GR)
- `GET /runs` takes optional filters beside `workflowId`: `status` (one or more run statuses, comma-separated), `trigger` (`manual` or `webhook`), `errorCode` (the run's `error.code`), `createdFrom` (inclusive) and `createdTo` (exclusive) as RFC 3339 UTC times, and `idPrefix` (the start of `run_id`, letters, digits, `_` and `-`, matched literally). Filters combine with AND and page with the same keyset cursor (D-305).
- An unknown status or trigger, a malformed time, `createdFrom` not before `createdTo`, or a prefix outside its character set is a 400 `invalid_request`.
- Each filter is served by an index (migration `0010_run_list_filters.sql`: status, error code, id prefix; time range on `runs_created_id_idx`), pinned by an EXPLAIN test.
- `GET /approvals` and `GET /workflows` take opt-in `limit` and `cursor`. With neither, the v1 response and the 200-row approvals cap are unchanged. With either, the reply is `{ approvals | workflows, next_cursor }`, keyset paged, so no approval is silently cut off past 200 (D-306).
- With no new parameter, every list returns the v1 shape and limits (PLAN §2 pinning test: the v1 list tests and the smoke list reads).

### REQ-227 Contract additions for run and approval detail (v2 Must, G2)
- Run list rows carry `workflow_name` and `duration_ms` (started to finished, null until both exist); run detail carries `workflow_name`. The name is the one in the run's snapshot, so a renamed workflow doesn't rename past runs (D-307).
- `GET /runs/{runId}?steps=summary` returns the run with each step's `input`, `output` and `attempts` left out, read without those columns; with no parameter the trace is unchanged. `GET /runs/{runId}/steps/{stepSeq}` returns one step in full, the same object the trace holds. An unknown step is 404, a step number under 1 or not a number is 400.
- `GET /approvals/{approvalId}` returns one approval as the list shows it, 404 when unknown; it needs `approvals:read` like the list.
- Every field and route is additive, read from columns that exist today: no worker or checkpoint writes change.
- Per-attempt start and end times aren't stored (one step row spans every attempt), so they aren't exposed; the step's `attempt`, `started_at`, `finished_at`, `duration_ms` and `next_attempt_at` are the timing it has (D-308).

### REQ-226 Overview stats (v2 Should, G2)
- `GET /stats` returns, for runs created in `[from, to)`: the total, counts by status and by trigger, the success rate (succeeded over ended, null when none ended), p50 and p95 duration of runs that started and finished (null when none), AI tokens used, approvals pending now, and a series of counts by status per `hour` or `day` bucket (buckets with no run are left out) (D-309).
- `from` and `to` are optional RFC 3339 UTC times (default: the 24 hours before now); `from` not before `to`, a window over 31 days, an unknown bucket or an unknown parameter is a 400 `invalid_request`.
- The queries run in a read-only transaction (`SET LOCAL transaction_read_only = on` before the first one), scoped to the caller's workspace, with no row locks. The route needs `runs:read`.

### REQ-238 Failure routing, part one: on_failure trigger and dead-letter view (v2 Should, G2)
- The api flag `RELAY_FAILURE_ROUTING` defaults to off in production and is forced off under `graded`.
- A workflow definition may name a handler with `on_failure: { workflow_id }`. With the flag off, publish refuses the field with `invalid_on_failure`.
- A handler uses `trigger: { type: "on_failure" }`. Publish returns `unknown_trigger_config` if the flag is off or the trigger carries config.
- Publish returns `invalid_on_failure` when a workflow names itself (D-510).
- Publish returns `invalid_on_failure` when a handler definition names another handler (D-512).
- The `failures` change-feed consumer handles `run.failed` events in the run's workspace. It reads the handler id from the failed run's snapshot and resolves the handler's serving version at fire time (D-510).
- A run whose `trigger_type` is `on_failure` is ineligible for routing (D-512).
- The handler receives `{ failed_run: { id, workflow_id, error_code, node_id, failed_at } }`. `error_code` and `node_id` may be null.
- Migration `0036_failure_routing.sql` adds `on_failure` to `runs.trigger_type` and a text `failure_of` column. Only the handler run created by the consumer claims the source run id in `failure_of` (D-637).
- The handler run and its job commit in the same transaction as the feed cursor. A partial unique index on `(workspace_id, failure_of)` prevents a second handler run when the batch replays (D-511).
- A missing or unpublished handler, a serving trigger of another type, or a missing secret produces a logged and counted refusal. The cursor advances past the refusal.
- `workflow_changed` rolls back the batch and the relay retries it.
- Handler runs started by the failures consumer bypass queue admission.
- Manual and webhook triggers refuse handler workflows. Both re-run version modes require the run being re-run to have `trigger_type = 'on_failure'` when the target version is a handler. Handler re-runs keep that trigger type and record `rerun_of` (D-637).
- Production `GET /stats` includes `runs.by_trigger.on_failure`. Graded returns the existing `manual` and `webhook` fields.
- `GET /stats/failures` is available with the flag on and requires `runs:read` in the caller's workspace.
- The dead-letter view groups failed runs by `error_code` in a bounded time window, optionally for one workflow. Each group has `runs`, `last_failed_at`, `workflow_ids`, `recent_run_ids` ordered newest first, and `routed`, the number with a handler run.
- `relay_failure_routes_total{outcome}` counts `routed`, `duplicate`, and `refused` after their batches commit.

### REQ-583 Undo actions compiled into the failure handler (v2 Should, G14, size M)

An outbound node can name an undo, such as a refund for a charge or a correction email for an email. When the run fails, the undos of the nodes that succeeded run, newest first, as ordinary steps of the workflow's `on_failure` handler (REQ-238). There is no engine change, no error edge and no saga runner. Dependencies REQ-238 and REQ-480. Decisions D-1546 onward.

Part one, the handler input and the compiler (D-1546, D-1547):

- The handler's `failed_run` also carries `input` (the failed run's trigger input), `succeeded_nodes` (every node with a succeeded step that this run ran itself, in node id order; steps a recovery carried over are left out, since the source run's own handler had its chance to undo them) and `steps` (per such node, its latest succeeded `step_seq` and `output`). A loop's node counts once, at its latest success; a failed or unfinished step doesn't count.
- An output over 32 KiB of JSON (left unread by the query), or past 256 KiB for all outputs together, goes as `output_omitted: true` with its `step_seq`; its node stays in `succeeded_nodes`. An input over 64 KiB, or not an object, goes as `{}` with `input_omitted: true`.
- `compileUndoHandler(source, undos, options)` in `@relay/contract` turns undo actions, written as if they sat in the source (`{{nodes.X.output...}}`, `{{trigger.body...}}`), into one `on_failure` definition. For each undoable node, in the reverse of the order the source runs them (reverse postorder from the entry, so where branches meet the later node is undone first; a loop's node is undone once), it adds a condition `undo_check_<id>` (`succeeded_nodes` contains the quoted id), then the undo `undo_<id>`, with an approval `undo_approve_<id>` first when the author asks for one or the undo's type needs approval. Rejecting an undo's approval cancels the handler run, so the older undos don't run; the default message says so. A node that never succeeded is skipped. Templates are rewritten to `trigger.body.failed_run.steps.X.output...` and `trigger.body.failed_run.input...`; secret references are kept as written.
- Each undo is an ordinary step of the handler run, so it gets its own `{run_id}:{step_seq}` key, and the engine's approval rule guards a sensitive one. The compiled handler passes publish as an `on_failure` workflow, with `max_steps` equal to its node count.
- The compiler refuses an empty set, an unknown node, a node the entry can't reach, an id a template can't name or that holds a quote or backslash, and generated ids that collide.
- An undo that fails ends the handler run `failed`, which the dead-letter view (`GET /stats/failures`) lists and which is never routed again.

Part two, "Undo with" in the builder (D-1690):

- With `RELAY_FAILURE_ROUTING` on, the step panel of a node whose type has `side_effect` shows **Undo with**: pick an outbound step type, fill its params as if it came right after the node, and optionally ask a person first (always on when the undo's type needs approval). Remove undo drops it.
- The undos live only in the compiled handler workflow `<id>_undo`; nothing new is stored. `readUndoHandler` in `@relay/contract` reads a compiled handler back into undos (the inverse of `compileUndoHandler`, so recompiling gives the same handler), and refuses a handler whose shape the compiler couldn't have produced. The builder also compiles what it read against the saved source and the edit, and treats a handler neither gives back (keys compared sorted, the name ignored) as a hand edit. The undos in force are the handler's while the saved source routes to it.
- The builder reads the handler when the source routes to it or no handler exists yet. A source routed to another workflow, or a handler changed by hand, shows why undos aren't offered and changes nothing.
- While any undo is set the edited definition carries `on_failure: {workflow_id: "<id>_undo"}`, so checks, the canvas and the publish diff all see it; removing the last undo drops it, and the idle handler stays as it was.
- Publish saves and publishes the handler first (created on its first save), then saves and publishes the source; a stored handler that already matches is not sent again, and a matching draft is only published. An undo the compiler refuses, or an approval with an empty message, blocks publish with its reason. A retry never sends what already went out.

## v2 G2 lifecycle and security baseline

### REQ-223 Secrets store (v2 Must, G2, GR)
- The v2 flag `RELAY_SECRETS` (off by default, refused under `graded`) turns on the store. With it on, the api needs a key-encryption key (KEK): `RELAY_SECRETS_KEK` (32 random bytes as base64 or hex) or `RELAY_SECRETS_KEK_FILE` holding it, not both. A missing or malformed KEK is a config error that names the variable and never echoes the value.
- Each workspace has one 32-byte data key, made on its first secret, stored only wrapped by the KEK with AES-256-GCM, beside the KEK's id (the first 16 hex digits of a labelled SHA-256 of the key). Values are sealed under the data key with AES-256-GCM and a fresh 12-byte nonce, with the workspace, name and version as additional data, so a ciphertext copied to another row doesn't open.
- `PUT /secrets/{name}` stores a value (1 to 16384 characters) as the next version and answers 201 with the version, never the value. `GET /secrets` lists names with the current version (the newest active one), the version count and the last write. `GET /secrets/{name}` lists every version, newest first, 404 when there is none. `POST /secrets/{name}/versions/{version}/revoke` revokes once; again is a 200 no-op, an unknown version 404. Names are a letter, then letters, digits or `_`, at most 64 characters.
- Values are write-only: no answer and no log line carries one. The routes need `secrets:manage`, which only admins and owners hold; no API key can call them. They are registered only with the flag on.
- Two writers in one workspace get distinct versions: each write locks the workspace key row first.
- KEK rotation: the new KEK goes in `RELAY_SECRETS_KEK` and the old one in `RELAY_SECRETS_KEK_PREVIOUS`; every key still opens, a workspace's next write rewraps its key, and `secrets-rewrap` rewraps the rest, reporting any key no configured KEK opens. Data keys don't change, so no value is re-encrypted. A key whose KEK isn't configured answers 503 `secrets_unavailable`.
- Versions are never deleted by the api; removing unreferenced versions comes with retention (REQ-267).
- References (D-311): with the flag on, a definition writes `{"$secret": "NAME"}` (exactly that one key) as an `http_request` header value or anywhere in its body. A header reference is the whole header value, so a token that needs `Bearer ` is stored with it. Publish refuses a malformed reference, or one anywhere else (a URL, another node type, a nested header), with 422 `invalid_secret_ref` naming the path. It also refuses a node holding a reference whose `url` lets a template reach the scheme or host (anything other than a literal `http(s)://host` followed by `/`, `?`, `#` or the end), so a caller can never choose where a secret goes; the worker checks the origin again before sending. Credential headers are redacted on read exactly as before, references included.
- A trigger pins the current (newest active) version of each referenced name on the run, in the transaction that inserts it, so a later put or revoke doesn't change what the run sends. A name with no active version refuses the trigger with 422 `secret_missing`. A re-run is a new run and pins again.
- The worker (which reads the flag and the same KEK) puts the values into the step's input just before the call, at the sites the definition wrote, never into an object a template rendered from trigger data. Stored copies (`resolved_input`, the trace) keep the reference. A pinned version revoked or gone, or no pin, fails the step permanently with `secret_revoked` and sends nothing. A KEK or key service the worker can't reach is a transient `secret_unavailable` that retries with backoff, never `snapshot_mismatch`; bytes that don't authenticate are a permanent `secret_unavailable`. A worker with the flag off retries a step whose run has pins (`secret_unavailable`, transient) rather than sending references as literals.
- Under `RELAY_PROFILE=graded`, or with the flag off, nothing changes: no routes, no tables read, and an object with a `$secret` key is v1 data, sent as written.

### REQ-223b Rolling-deploy guard (v2 Must, G2, GR)
- A run records the engine features it needs in `runs.required_features` (migration `0019_engine_features.sql`) when it is queued: `secret_refs` when the trigger pinned secrets (REQ-223), otherwise none.
- A worker claims only runs whose needed features are all ones it declares. A worker declares `secret_refs` only when it is configured to resolve secrets. A run that needs nothing is claimed by any worker, so v1 runs, graded runs and runs that pin nothing are claimed exactly as before.
- Under the production profile, each worker keeps a presence row (owner, claim protocol, declared features), refreshed every 15 seconds and removed on a clean stop. A row not refreshed for 60 seconds no longer counts as live.
- The api refuses to start with a flag whose runs need a feature (`RELAY_SECRETS` for `secret_refs`) while a live worker lacks that feature. A live worker is one with a fresh presence row that doesn't declare it, or one holding an unexpired lease without a fresh row (a worker from before this guard). The refusal names the flag and each such worker.
- Rollout is in two steps: first every worker gets the feature-aware claim with the feature off, then, once no older worker is live, the feature turns on for the workers and then the api (RUNBOOK).
- Under `RELAY_PROFILE=graded` nothing observable changes: no run needs a feature, workers write no presence rows, and the api asks nothing at start.

### REQ-268 SSRF guard on outbound calls (v2 Must, G2, GR)
- The v2 flag `RELAY_SSRF_GUARD` (read by the worker; refused under `graded`, on by default under `production`) sends every workflow-driven outbound call, `http_request`, `notify` and `order_action`, through one undici dispatcher that checks each new connection (D-315).
- The guard resolves the host itself and refuses it when any address is private, loopback, link-local, CGNAT, multicast, documentation, benchmarking or otherwise reserved, in IPv4 (0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24, 192.0.2/24, 192.88.99/24, 192.168/16, 198.18/15, 198.51.100/24, 203.0.113/24, 224/4, 240/4) or IPv6 (::/96, ::1, 64:ff9b:1::/48, 100::/64, 2001::/23, 2001:db8::/32, 2002::/16, 3fff::/20, 5f00::/16, fc00::/7, fe80::/10, fec0::/10, ff00::/8, any zone id). IPv4-mapped and NAT64 (64:ff9b::/96) addresses are judged by the IPv4 inside them. An IP literal in the URL is checked as written.
- The socket connects only to the addresses the guard checked, so a second DNS answer can't change where it lands. Redirects are never followed.
- The allowlist is exact `host:port`, compared lowercase with the scheme's port filled in and a trailing dot kept: the `MOCK_WORLD_URL` host and port, `localhost:9210` (the seeds' spelling) when `WORKER_LOOPBACK_TARGET` runs the forwarder (D-175), and `RELAY_SSRF_ALLOWLIST`, comma-separated pairs, each stored as the URL parser spells it; a malformed one stops the worker. An allowlisted pair connects without the check; the same host on another port, or the same server by another name (`127.0.0.1:9210`, `localhost.:9210`), is checked.
- A refused call fails the step permanently with `destination_blocked` before anything is sent: one attempt, no `http_call` record. The message names the URL's host, never a resolved address. A name that doesn't resolve stays a transient `upstream_network`.
- `Idempotency-Key` is still sent unchanged on every side effect that passes.
- Under the production profile, the refund example reaches the mock world through the allowlist and runs to the end, while `http://169.254.169.254/` and the mock world by `127.0.0.1:9210` fail `destination_blocked`, with or without the forwarder.
- Under `RELAY_PROFILE=graded` nothing changes: the worker uses undici's default dispatcher, as in v1.

### REQ-222 Validate-only and catalog endpoints (v2 Must, G2)
- Under `RELAY_PROFILE=production`, `POST /workflows/validate` takes a workflow definition in the body, checked by the same schema as create, and runs publish's validator on it over the catalog publish uses. It answers 200 `{valid, errors, warnings}`: for every seed and fixture, `errors` equal the details publish's 422 gives for the same definition and `warnings` equal publish's 200 warnings, in the same order (D-316).
- Validate stores nothing and reads no workflow, so a definition whose id is already taken still validates; a body that isn't a definition is the 400 `invalid_request` create gives.
- Under `RELAY_PROFILE=production`, `GET /catalog` answers 200 `{pack, extension}`: `pack` is `pack/data/node_catalog.json` exactly as the api read it, and `extension` the extension catalog file when `RELAY_EXT_CATALOG` loaded it, otherwise null.
- Both are platform routes: they need a credential, and both take the `workflows:read` action (REQ-213): a key with `workflows:read` or a signed-in viewer or above.
- Under `RELAY_PROFILE=graded` neither route is registered (404), so the graded route set and the committed `openapi.json` don't change.

### REQ-573 Lint for templated hosts (v2 Should, G2)
- `POST /workflows/validate` answers `lint`, a list of `{code, path, node_id, message}` findings that publish never computes: publish's answer, `valid`, `errors` and `warnings` stay what REQ-222 requires (D-382).
- An `http_request` whose `url` holds a template but whose scheme and host are not literal, with nothing other than a template following the host, is flagged `templated_url_origin` at `nodes.N.params.url`. That covers a template in the scheme, userinfo, host or port, or one that starts right where the host ends. A literal origin with templates only in the path, query or fragment is not flagged, and neither is a url with no template.
- Lint reads only the definition, in every profile; the seeds have no findings.
- `relay validate` prints each finding as `lint <code> <path>: <message>`; the verdict and exit code still follow `valid`.

### REQ-220 Immutable workflow versions and live edit (v2 Must, G2, GR)
- Every publish freezes the definition it validated as a numbered row in `workflow_versions` (migration `0015_workflow_versions.sql`), in the publish transaction. Publishing a draft equal to the latest version serves that version again and adds none, so publishing twice makes one version. Concurrent publishes of one draft make one version.
- No role may change a version: the database refuses any UPDATE on `workflow_versions`, and the api's role has only SELECT and INSERT on it.
- `workflows.published_version` names the version that serves triggers and hooks; it is null exactly when the workflow is a draft. Every workflow published before the migration became version 1, and seeds publish as version 1.
- Manual triggers and hooks run the serving version: the run's snapshot is that version's definition, `runs.workflow_version` records it, and the run is created only while it still serves (a publish in between is `workflow_changed`, retried once, D-094). A hook checks its secret against the serving version.
- Under `RELAY_PROFILE=production`, the v2 flag `RELAY_LIVE_EDIT` (off by default, refused under `graded`) makes `PUT /workflows/{id}` on a published workflow change only its draft: the workflow stays `published`, the published version keeps serving hooks and triggers, and the next successful publish makes the draft the next version. A draft that fails validation never serves.
- Without the flag, in either profile, D-024 holds: `PUT` on a published workflow moves it to `draft`, its hooks answer 409 `workflow_not_published`, and the next publish serves the edit. Response bodies and the committed `openapi.json` don't change.

### REQ-224 Standard Webhooks signatures on inbound hooks (v2 Should, G2)
- With `RELAY_SECRETS` on (production profile), a webhook trigger may name `signing_secret`, a secrets-store name. `POST /hooks/{id}` then also needs a Standard Webhooks signature: `webhook-id`, `webhook-timestamp` (Unix seconds) and `webhook-signature` (`v1,<base64 HMAC-SHA256 of id.timestamp.body>`, several space-separated), over the body bytes as sent (D-312). It is additive: `X-Relay-Secret` is checked first, as before.
- The secret's value is a `whsec_` key (base64 of 24 to 64 bytes). The two newest active versions both verify, so rotation is: put the new key, move the sender, then put again or revoke the old version.
- Missing signature headers are 401 `webhook_signature_missing`; a signature no active version made, or a timestamp more than 5 minutes from now either way, is 403 `webhook_signature_invalid`. A workspace key the api can't unwrap is 503 `secrets_unavailable`. A trigger that names a signing secret is never accepted unsigned, even if the store is later turned off.
- `dedupe: true` (needs `signing_secret` and `RELAY_TRIGGER_IDEMPOTENCY`) makes a repeated verified `webhook-id` within 24 hours replay the first run with `Idempotent-Replayed: true`; the same id with another body is 422 `idempotency_key_reused`. Without it, two deliveries are two runs, as REQ-005 requires.
- Publish refuses `signing_secret` on a non-webhook trigger, with the store off, or with a malformed name, and `dedupe` without signing or trigger keys. Under `graded` both are refused, so v1 hooks are unchanged.
### REQ-221 Version history, diff and rollback (v2 Must, G2)
- Under `RELAY_PROFILE=production`, `GET /workflows/{id}/versions` lists a workflow's versions newest first as `{workflow_id, published_version, draft_changed, versions, next_before}`. Each entry has `version`, `created_at` and `serving`, true for the one triggers and hooks run. `draft_changed` is true when the stored draft differs from the serving version. `limit` (1 to 200, default 50) and `before` page on the version number; `next_before` is null on the last page (D-319).
- `GET /workflows/{id}/versions/{version}` returns one version with its definition, the webhook secret shown as `[Redacted]` as on every read. An unknown workflow or version is 404 `not_found`; a version below 1 is 400.
- `GET /workflows/{id}/diff?from&to` takes two version numbers or `draft` and lists structural changes as `{path, kind, before?, after?}`, with `kind` one of `added`, `removed`, `changed`. Nodes are matched by id, so reordering the node list is no change; a secret shows as `[Redacted]` on both sides. Anything else in `from` or `to` is 400, an unknown version 404.
- `POST /workflows/{id}/versions/{version}/rollback` makes that version's definition the draft and publishes it through publish's own path in one transaction: it is validated against today's catalog, becomes the next version (or serves the latest again when equal), and triggers and hooks run it from then on. A version that no longer validates is publish's 422 and changes nothing. Rollback replaces any live-edit draft.
- Reads take `workflows:read`, rollback `workflows:publish` (REQ-213).
- Under `RELAY_PROFILE=graded` none of these routes are registered (404), so the graded route set and the committed `openapi.json` don't change.

### REQ-228 Complete OpenAPI, a generated typed client and the `relay` CLI (v2 Should, G2)
- The production profile's OpenAPI document is committed as `apps/api/openapi.production.json`; a test fails when the routes drift from it, and it documents every route in `ROUTE_PERMISSIONS`, each operation with a success response. The graded `openapi.json` doesn't change.
- `@relay/sdk` exports `createRelayClient({baseUrl, token?, fetch?, headers?})`, typed by path, method, parameters, body and every declared response through types generated from that document by openapi-typescript 7.13.0 and openapi-fetch 0.17.0 (D-320). A test fails when the committed generated file differs from what the document generates; `pnpm openapi:update` rewrites the documents and the types together.
- An integration test drives the real routes through the client: create, validate, publish, list versions, trigger and read the run; a 404 comes back as the typed error body and a missing credential as 401, without a throw.
- Versioning policy: the pack routes stay unprefixed and frozen in shape; v2 adds routes and optional fields only, so a client generated from an older production document keeps working.
- `apps/cli` is the `relay` CLI on that client (`pnpm relay <command>`, or the package's `relay` bin): `validate <file>` checks the file's shape against the contract, then calls `POST /workflows/validate` and prints each error and warning; `publish <id>` prints publish's warnings, or its error and details; `trigger <id>` takes `--input`, `--input-file` and `--idempotency-key`, prints the run id (and `(replayed)` on a replay); `tail <runId>` polls the run with summary steps every `--interval` ms, prints each step's status change and the run's, and stops when the run ends or `--timeout` seconds pass. `trigger --tail` does both.
- The CLI reads `RELAY_URL` (default `http://localhost:8080`) and `RELAY_TOKEN` through its own Zod config. Exit codes: 0 success, 1 a refusal, an invalid definition, an unreachable api or a run that did not succeed, 2 a usage error, 3 a tail that timed out.

### REQ-229 Opt-in Idempotency-Key on the manual trigger (v2 Should, G2, GR)
- Under `RELAY_PROFILE=production`, the v2 flag `RELAY_TRIGGER_IDEMPOTENCY` (on by default there, refused under `graded`) makes `POST /workflows/{id}/trigger` honour an optional `Idempotency-Key` header of 1 to 255 visible ASCII characters (no spaces, so a repeated header is refused). A malformed key is 400 `invalid_request` (D-317).
- A key is scoped to its workspace and workflow. The same key with the same body (compared as a SHA-256 of canonical JSON, so key order doesn't matter) within 24 hours answers 202 with the first request's `run_id` and body and the header `Idempotent-Replayed: true`, and starts no run. The same key with a different body is 422 `idempotency_key_reused`.
- Concurrent requests with one key start exactly one run: the key is claimed in the trigger's transaction before the run row, and a second claim waits for the first to commit or roll back.
- A trigger that is refused (a draft workflow, say) leaves the key unclaimed, so a later request with it can start the run.
- A key older than 24 hours starts a new run, which the key replays from then on.
- Migration `0012_trigger_idempotency.sql` stores the key, the body's digest and the run; the run reference cascades, so purge deleting a run removes its key. The api may read, insert and update keys and delete none; the worker can't read them; row-level security holds the api to its workspace.
- `POST /hooks/{id}` never reads the header (REQ-005), and under `graded` the manual trigger ignores it, so two requests are two runs, as in v1.

### REQ-230 Re-run as a new run (v2 Must, G3)
- Under `RELAY_PROFILE=production`, `POST /runs/{runId}/rerun` starts a finished run (`succeeded`, `failed` or `cancelled`) again as a new run with its own id, so every step key and every approval is new, and records the run it came from as `rerun_of`. The original never reopens: its status, steps and approvals are not touched. A run that is still queued, running or waiting is 409 `run_not_finished` (D-326).
- The body must carry `"confirm": true`, or the request is 400 `invalid_request`, so nothing re-runs by accident; the console shows the impact preview (REQ-368) before it sends the confirmation.
- `input` replaces the original input; without it the original input is reused. `version` is `original` (the default: the version the run executed, D-R) or `current` (the serving version). The answer is 202 with `run_id`, `status: queued`, `rerun_of` and the `workflow_version` the new run executes.
- The checks of a manual trigger apply: the workflow must be published (409 `workflow_not_published`), secrets are pinned at their current versions, and the caller needs the trigger permission on the run's workflow. A re-run is a `manual` run started by the caller and audited as `rerun` with `rerun_of` and the version.
- `GET /runs/{runId}` of a re-run carries `rerun_of`; other runs don't have the field.
- Migration `0026_run_rerun.sql` adds `runs.rerun_of`, a reference to a run of the same workspace that is cleared when purge deletes the original, and a check that a run never names itself.
- Side effects the original made may happen again under new keys. `duplication_check.py --since <seq>` scopes the check to ledger entries after a point, so a drill that re-runs on purpose checks only what came after.
- Under `graded` the route doesn't exist.

### REQ-232 Bulk cancel and re-run by filter (v2 Should, G3)
- Under `RELAY_PROFILE=production`, `POST /bulk-actions/cancel` cancels, and `POST /bulk-actions/rerun` re-runs, every run a filter matches. The filter takes the `GET /runs` filters (REQ-225) under the same names, as a JSON object (`status` is an array): `workflowId`, `status`, `trigger`, `errorCode`, `createdFrom`, `createdTo`, `idPrefix`. At least one must be given, and they combine with AND. Only runs the action applies to are taken: a cancel takes `queued`, `running` and `waiting_approval` runs, a re-run `succeeded`, `failed` and `cancelled` ones (D-327).
- The body must carry `"confirm": true`, or the request is 400 `invalid_request`. `expected_count`, when sent, must equal the number of runs the filter matches at that moment, or the request is 409 `bulk_count_changed` and nothing is created, so what a person confirmed in a preview is what runs. A re-run takes `version` (`original`, the default, or `current`) for every run.
- The request freezes the matching runs, oldest first, and answers 202 with a `bulk_action_id`, the `total` and the status `queued` (`done` at once when nothing matched). Runs that match later are never added, so a bulk re-run of failed runs can't pick up its own failed re-runs. More than `RELAY_BULK_MAX_RUNS` (1,000) matches is 422 `range_too_large` and nothing is created. While a bulk action of the workspace is still queued or running, another request is 409 `bulk_action_active`.
- The api works the runs in the background, at most `RELAY_BULK_RATE_PER_SECOND` (10) runs per second per api process, one run per transaction, so a bulk action never holds a lock across runs and can't deadlock with a single cancel. Each run is cancelled or re-run through the same code as `POST /runs/{id}/cancel` and `POST /runs/{id}/rerun`, with the same checks. A run that no longer applies (already finished, still live, gone) is `skipped` with its code; a refused run (a draft workflow, a missing secret) is `failed` with its code; a publish in between or a database error is tried again after 5 s, then 10 s, up to 3 times, then `failed`. A crash never cancels or re-runs a run twice and never loses one: the item and the run's change commit together.
- `GET /bulk-actions/{id}` shows the status (`queued`, `running`, `done`, `stopped`), the filter, the total and the counts of `pending`, `done`, `skipped` and `failed` runs. `POST /bulk-actions/{id}/stop` skips the runs not yet worked (code `bulk_stopped`); a run being worked finishes first.
- Audit (REQ-215): one parent row per request (`runs bulk_cancel` or `bulk_rerun`, target the bulk action, with the filter and total), one row per run as a single cancel or re-run writes it, naming the requester and carrying `bulk_action_id`, and `bulk_stopped` for a stop that changed something.
- Permissions: cancel and stop take `runs:cancel`, re-run `runs:trigger`, reading `runs:read`, all on the workspace (an API key needs `runs:write` to act and `runs:read` to watch); a per-workflow grant doesn't reach a bulk action.
- Migration `0027_bulk_actions.sql` adds `bulk_actions` and `bulk_action_runs` (row-level security, api grants only). Items have no foreign key to runs, so purge never waits on them. Under `graded` the routes don't exist.

### REQ-233 Schedules (v2 Must, G3, GR)
- Under `RELAY_PROFILE=production`, the v2 flag `RELAY_SCHEDULES` (on by default there, refused under `graded`) makes a published `schedule` trigger fire. The trigger takes a five-field `cron` read as wall-clock time in `timezone` (an IANA zone, default `UTC`), `overlap` (`skip`, the default, or `allow`) and `catch_up` (`once`, the default, or `none`). Publish checks the cron compiles in the zone: a bad cron is 422 `invalid_cron` at `trigger.cron`, a bad zone the same code at `trigger.timezone`, a bad policy `invalid_enum_value` (D-325).
- Day of month and day of week together match either one. A fixed time inside a spring-forward gap fires once at the first instant after the gap; one inside a fall-back repeat fires once, at its first occurrence. A wildcard or step cron follows real elapsed time through both changes.
- Every api replica polls every 5 s with no leader. A fire claims one due schedule `FOR UPDATE SKIP LOCKED`, queues the run and its job through the trigger path (serving version, secret pins, required features), and advances `next_fire_at`, all in one transaction. A run records its `scheduled_for`, unique per workflow, so each occurrence starts at most one run however many replicas race or crash.
- `overlap: skip` reads (never locks) the previous scheduled run and skips the occurrence while that run is live. `catch_up: once` fires one run for the first missed occurrence after downtime and moves to the next occurrence after now; `catch_up: none` drops an occurrence more than 60 s late. A refusal that can pass later (`workflow_changed`) or a fire that throws is rolled back and that schedule alone is retried a little later, so it never holds up the others; any other refusal drops the occurrence with a log line.
- `GET /workflows/{id}/schedule` reads the schedule; `POST .../schedule/pause` stops it and `.../resume` starts it again from now, without catching up what was missed while paused. A publish keeps a pause. Each fired run is audited as triggered by the system through the `scheduler` channel, and a pause or resume that changes the state is audited with its caller (REQ-215). Publishing another trigger type removes the schedule; a draft never fires, and a workflow published again after being a draft starts from now. When the scheduler starts it gives every published schedule trigger its schedule (one published before the upgrade or while the flag was off) and removes any a workflow no longer serves.
- Migration `0023_schedules.sql` adds `schedules` (row-level security, api grants only) and `runs.scheduled_for`, and widens the `runs.trigger_type` check to `schedule` with `NOT VALID` then `VALIDATE` (in the migration's one transaction). Under `graded` a schedule trigger publishes and never fires, as in v1.
### REQ-234 Limits enforcement (v2 Should, G3, GR)
- The v2 flag `RELAY_ENFORCE_LIMITS` (off by default under `production`, refused under `graded`) enforces a definition's `limits`, read by the api and the worker. Graded runs behave as v1.
- AI token cap (part one, D-380): with `limits.max_ai_tokens` set, an `ai` step gets the run's remaining budget, `max(0, max_ai_tokens - ai_tokens_used)`. A model call starts only while the step's calls so far spent less than that, so the run total passes the cap by at most one call's usage (its prompt plus at most `AI_MAX_TOKENS`). Out of budget, the step fails permanent `ai_token_cap`, keeping any call it made, and the run ends `failed` with that code: no new run or step transition. With `max_ai_tokens: 0` the first `ai` step fails before calling the model (D-272).
- The budget counts every claim's tokens: it starts from the stored `runs.ai_tokens_used` and grows with each step this claim commits.
- Every live worker must enforce: the worker declares the `enforced_limits` engine feature when the flag is on, and the api refuses to start with the flag on while a live worker lacks it (D-313). No run requires the feature, so the claim is unchanged.
- Publish stops warning `limit_not_enforced` for each limit that is enforced, and `ai_token_budget_zero` says the step fails before calling the model.
- Run timeout and queue TTL (part two, D-381): the api checks every `RELAY_LIMITS_SWEEP_SECONDS` (15). A run still live `limits.timeout_seconds` after it started, or still `queued` and never started `RELAY_QUEUE_TTL_SECONDS` (86,400; 0 turns it off) after it was created, is cancelled through the cancel path with reason `run_timeout` or `queue_ttl_expired`: a run no worker holds ends `cancelled` at once and its pending approval moves to `closed` (D-020); a leased run is flagged and its worker ends it at the next checkpoint. The run's error code, and that of any step row the cancel closes, is the reason; a person's cancel stays `cancelled`. The first request's reason is kept, like its time, in `runs.cancel_reason` (migration `0025_run_cancel_reason.sql`).
- The cancel is audited as `runs cancelled` (or `cancel_requested` for a leased run) with actor `system`, channel `system`, and the reason in the summary.

### REQ-235 Change feed (v2 Must, G3, GR)
- Every run status change, including the insert of a run, writes one `run_events` row in the same transaction, from a trigger on `runs`, with the run's workspace, workflow, a per-run `seq` starting at 1, the old and new status, the current node and the error code. A change that rolls back writes nothing. Updates that leave the status alone write nothing (D-335).
- A reader pages on `(xact_id, id)` below the oldest running transaction, so a transaction that commits after a later one is never skipped: its events are held back until it ends, then read in order.
- A named consumer keeps its position in `run_event_cursors`. The api's relay locks it with SKIP LOCKED, so two api processes never handle the same events, and the consumer's writes commit in the transaction that moves the cursor. A new consumer starts at the head.
- Drill: with the relay stopped across an approval, a rejection, a completion, a failure and a cancel, then restarted, every transition reaches the consumer once, in order, matching `run_events`. The same holds when the relay's connection is killed mid-batch, and with two relays racing on one cursor.
- Retention deletes events older than `RELAY_RUN_EVENTS_RETENTION_HOURS` (72 by default) that every cursor has passed, at most 5,000 a call. Events outlive their run's purge until then.
- No runtime role may read or write `run_events` directly; the api reads it only through owner functions. The table has the workspace row-level security policy for the api role.
- `GET /events` (production, v2 flag `RELAY_EVENT_STREAM`, on by default there, refused under `graded`) streams each status change as a server-sent `event: run` with an `id` and the run, workflow, seq, statuses, node, error code and time. It takes the platform credentials (demo token, an API key with `runs:read`, or the console's session cookie) and `run_id` and `workflow_id` filters (D-337).
- `Last-Event-ID` (or `last_event_id` for clients that can't set the header) resumes after that event with nothing missed or repeated, in the caller's workspace only. A gap longer than 10,000 events, or an id that is no longer an event of the workspace (purged, foreign or never written), sends `event: reset` and continues live. A malformed or out-of-range id is 400.
- The credential is checked again every 60 s against today's keys, sessions and roles; a revoked key, an ended session or a lost role gets `event: revoked` and the stream ends. A comment line every 15 s keeps proxies from closing it. One api process holds at most `RELAY_EVENTS_MAX_STREAMS` (500) streams, and one caller at most 20; past either a new one is 429 with `Retry-After`, and a database outage at open is 503, never an empty 200. Shutdown ends every stream before the server closes.
- The stream polls the feed every `RELAY_CHANGE_FEED_POLL_MS`. LISTEN/NOTIFY (REQ-236) wakes workers for new jobs; the stream doesn't need it at a one-second poll.

### REQ-236 Worker wake-up on NOTIFY (v2 Should, G3, GR)
- A transaction that makes a job ready and due now (insert, approval, drain release, any later path) sends one `NOTIFY relay_job_ready` at commit, from a trigger on `jobs`. A job due later, a parked job and a rolled-back change send nothing; several jobs in one transaction send one (D-338).
- With the v2 flag `RELAY_NOTIFY_WAKE` (refused under `graded`, on by default under `production`), each worker holds one `LISTEN` session on its own connection, never a pooled one and never through a transaction-mode pooler (`DATABASE_LISTEN_URL`, defaulting to `DATABASE_URL`). A notification ends the worker's idle wait and it claims at once; one that arrives during a claim makes the next wait end at once too.
- Polling every `WORKER_POLL_MS` stays the fallback: a lost session reconnects with backoff (up to 30 s) and wakes the worker once when it is back, and nothing is lost while it is down. `relay_worker_wake_listening` shows whether the session is up and `relay_worker_wakeups_total` counts notifications.
- Measured before it is on by default (EXPERIMENTS E-012): with a 500 ms poll, schedule-to-start p95 drops from about 500 ms to under 10 ms.
- Under `RELAY_PROFILE=graded` the worker only polls, as in v1.

### REQ-237 Outbound webhooks (v2 Should, G3, GR)
- With the v2 flag `RELAY_WEBHOOKS` (refused under `graded`, off by default under `production`, and refused unless `RELAY_SECRETS` is on), an admin manages endpoints at `/webhooks`: create, list, get, update (url, description, event types, workflow filter, enabled), rotate the signing secret, delete, list an endpoint's deliveries (by state, at most 100) and redeliver one. No API key can call these routes. Under `graded` none is registered (D-339).
- An endpoint's URL is http or https with a host, carries no user name or password, and is at most 2,048 characters. Its event types are `run.<status>` for any run status, at least one. A `workflow_id` limits it to that workflow's runs.
- Each endpoint has a signing secret in the Standard Webhooks form (`whsec_` and base64 of 32 random bytes). It is returned once, on create and on rotation, and never again. It is stored sealed under the workspace data key the secrets store uses (REQ-223), with the endpoint and secret version in the AAD, so a database dump alone can't sign a delivery. No answer after create or rotation, no log line and no audit row carries it.
- Create, update, rotation, delete and redeliver each write an audit row. A URL is recorded by its origin only, since its path or query can carry the receiver's token.
- The api's change feed relay (REQ-235) derives the deliveries: for each run event, one row per enabled endpoint of the event's workspace whose event types and workflow match, in the transaction that moves the relay's cursor. So each (endpoint, event) pair is derived exactly once across restarts and api replicas, a disabled endpoint gets nothing, and an endpoint gets nothing that happened before it was created. The body is `{type, timestamp, data}`, with the run event, its workspace and its feed position.
- A workspace holds at most 20 endpoints; the 21st is 409 `webhook_limit_reached`. A `workflow_id` that isn't a workflow of the workspace is 404. Redeliver of a delivery a worker is sending right now is 409 `delivery_in_flight`.
- Workers send due deliveries with the Standard Webhooks headers (`webhook-id`, the delivery id; `webhook-timestamp`; `webhook-signature`, `v1,` and the base64 HMAC-SHA256 of `id.timestamp.body`), through the SSRF guard (REQ-268), with a 10 s timeout and no redirects. A 2xx succeeds. Anything else is retried after 5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 14 h, 20 h and 24 h (about 3.1 days), and the tenth failure marks the delivery `dead`. Two workers never send one delivery at once, and a worker whose lease lapsed can't overwrite another's outcome (D-340).
- The workers refuse `RELAY_WEBHOOKS` with `RELAY_SSRF_GUARD` off. An endpoint whose every attempt has failed for 5 days is disabled as `failing` and gets no more sends; its pending deliveries wait, with no due time, until it is enabled again, which clears that. Disabling by hand records `manual`. If the workspace key can't be opened, nothing is sent and no attempt is counted.
- Finished deliveries are deleted 30 days after they were derived. `relay_webhook_deliveries_total{outcome}` and `relay_webhook_endpoints_disabled_total` count attempts and auto-disables.

### REQ-440 Notifications: Slack, Teams and webhook channels (v2 Should, G9)

Depends on REQ-237. Decision D-1140.

- An outbound endpoint has a `kind`: `standard` (default, the signed Standard Webhooks body), `slack` or `teams`. Migration 0051 adds it with `standard` for every existing endpoint.
- A `slack` endpoint is sent `{"text": ...}`; a `teams` endpoint a `message` with one Adaptive Card holding the same text. The text names the run, the workflow, the step and the error code, and keeps only letters, digits and `_:-` from each (anything else, dots included, becomes `_`), so nothing from a definition or run can add chat markup, a link or an auto-linked bare domain. Saving the masked read-back URL is refused (400), and the console leaves an unchanged URL out of an edit. Deliveries keep the webhook signature headers.
- Routing rules are the endpoint's event types and workflow filter: `run.waiting_approval` for approvals waiting and `run.failed` for runs that failed, optionally for one workflow.
- A `slack` or `teams` URL must be https on create and update (400 otherwise), and every read shows only its origin followed by `/…`. The audit row records the kind.
- `POST /webhooks/{id}/test` (`webhooks:manage`, no API key) queues a `notification.test` delivery, answers 202 with it, and writes a `test_queued` audit row. A disabled endpoint is 400; an unknown one 404.
- The console's Outbound webhooks settings (part two, D-1141) pick the kind on create ("Send as": signed webhook, Slack message or Teams message) and refuse a non-https chat URL before sending. Each endpoint shows its kind; the kind can't be edited. An edit of a chat channel says the saved URL stays hidden and keeps it unless a new one is typed. An enabled endpoint has a Send test button that queues the test and says to check the deliveries; a disabled one has none.
- Email channels come with REQ-463. Budget and key-failing alerts wait for the events that raise them (REQ-417).

### REQ-269 Body limits, TLS at a proxy, security headers, `/docs` behind auth (v2 Must, G2)
- Every route that takes a body has an explicit limit. The pack routes keep v1's 1 MiB in both profiles. The production-only routes are smaller: `POST /auth/login` and `POST /api-keys` 8 KiB, `POST /auth/logout` and `POST /api-keys/{keyId}/revoke` 1 KiB. A body over its route's limit gets 413 `payload_too_large` naming that limit, before it is parsed (D-301).
- The v2 flag `RELAY_SECURITY_HEADERS` (refused under `graded`, on by default under `production`) adds to every response, errors and 404s included: `Strict-Transport-Security: max-age=31536000; includeSubDomains`, `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, and `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` on everything but the console and `/docs`, which keep their own policies (REQ-083).
- The v2 flag `RELAY_DOCS_AUTH` (refused under `graded`, on by default under `production`) puts `/docs` and everything under it behind the platform credential check: the demo token, any API key, or a session cookie for a browser, with any role. Without one it answers the v1 401. The API map is read-only metadata, so it takes the same permission as `GET /ops/flags`.
- `RELAY_TRUSTED_PROXIES` (refused under `graded`, unset by default) lists the addresses or CIDR ranges of the reverse proxy that ends TLS. Only a request from one of them has its `X-Forwarded-For` and `X-Forwarded-Proto` believed, so the client address in logs and security events is the real client's and can't be forged by anyone else. The RUNBOOK shows TLS ending at a Caddy proxy in front of the api.
- Under `RELAY_PROFILE=graded` nothing changes: the response headers, the 1 MiB limit and its message, a public `/docs` and the client address are all v1's.

## v2 G4a console foundation

### REQ-240 Design tokens, Tailwind v4, Plex fonts and buttons (v2 Must, G4a)
- The console's colours are brand direction C "Instrument"'s role tokens (`--bg`, `--surface`, `--subtle`, `--hover`, `--border`, `--border-strong`, `--fg`, `--fg-muted`, `--fg-subtle`, `--primary`, `--primary-hover`, `--on-primary`, `--accent`, `--link`, `--secondary`, `--focus`, `--on-solid`, the success, warning, danger and info solid, text and subtle tokens) and a fg, bg and dot colour per run status, each with the brand's light and dark value.
- Dark applies when the system prefers it, unless `<html data-theme="light">`; `data-theme="dark"` forces it. Both dark definitions hold the same values.
- Every pair in the brand's C role contrast table meets its minimum (4.5:1 for text, 3:1 for borders, focus and accents) and equals the brand's computed ratio to two decimals, in both themes. Every status chip's text is at least 4.5:1 on its chip and its dot at least 3:1 on the surface, at the brand's ratios.
- Styles are Tailwind v4 utilities compiled at build time into one stylesheet file; the bundle holds no Tailwind code and no `<style>` tag or `style` attribute is created at runtime (REQ-083). Only brand tokens exist as colour utilities.
- IBM Plex Sans Variable and IBM Plex Mono 400 and 500 are served from `/console/assets/` as woff2 files only, never `data:` URIs or another origin.
- `Button` renders a real `<button>`, type `button` unless set, and passes its ref; `buttonClass(variant)` styles a link the same way. Variants: primary (solid ink), secondary (outline), ghost, destructive and link. Each variant's text is at least 4.5:1 on its background and its hover background in both themes; secondary's outline is at least 3:1 on the page.
- The REQ-084 checks still hold: 24 by 24 px targets, the 3 px focus ring with nothing turning it off, the pressed step style and nothing sticky or fixed.

### REQ-241 App shell (v2 Must, G4a)
- Once signed in or holding a token, every console page sits in one frame: a skip link, a top bar, the main navigation (`<nav aria-label="Main">`) and one `<main>`.
- The skip link is the first thing Tab reaches. Activating it moves focus to `<main>` and leaves the route unchanged.
- The navigation links Workflows, Runs and Approvals, in that order. The section of the current route, detail pages included, carries `aria-current="page"`. A page outside every section marks none.
- The top bar shows who is signed in, by display name or email, with "Sign out <name>". A token tab shows "API token" with "Forget token". Both buttons are always in view, never behind a menu.
- For a signed-in session, the top bar shows the api's profile from `GET /ops/flags` as the environment badge, read by screen readers as "Environment: <profile>". The flags call is made once and never retried. If it fails, the badge is left out, with no banner. A token tab never calls it, so its calls are v1's.
- Each page's title is its only `<h1>`, and the browser tab reads "<page> · Relay", for example "Run run_1 · Relay" or "Page not found · Relay".
- The page region is at most 80 rem wide. At 375 px the document never scrolls sideways; wide tables scroll inside their own named regions (REQ-256, D-940).
- Nothing in the console is sticky or fixed, so no bar can cover the focused control (WCAG 2.4.11, D-390). The shell has no axe violations, signed in or with a token. In a real browser it shows no CSP violation in the light or the dark theme, and the skip link is on screen when focused.

### REQ-242 Primitives on Base UI (v2 Must, G4a)
- The console renders under Base UI's `CSPProvider` with style elements off, so no primitive adds a `<style>` tag (REQ-083).
- `StatusChip` shows a status as its text plus an icon hidden from screen readers, coloured by its `data-status` key. Every run, step and workflow status has its icon; an unknown status still shows its text. A running or dispatching status turns only when motion is allowed and shows a still icon otherwise.
- `IdCell` shows an id over 16 characters as its first 8 and last 6 characters around "…". Screen readers and the link's name get the whole id. Hovering or focusing it shows the whole id in a tooltip. Its copy button, named "Copy <id>", puts the whole id on the clipboard and announces "Copied", or "Couldn't copy" when the clipboard refuses or is missing, through a polite live region that isn't a `status` role; the message clears two seconds after the last click.
- `RelativeTime` shows the largest unit that fits, past or future ("2 min. ago", "in 3 days"), keeps the exact time in `dateTime`, in its title with the UTC ISO value, and as text for screen readers. No time reads "not yet"; a value that isn't a date shows as sent.
- `Duration` is mono with even-width digits.
- `Skeleton` is one status announced as "Loading..." whose bars are hidden from screen readers and pulse only when motion is allowed. It replaces the old loading text everywhere.
- `EmptyState` is a region named by its caption, with an optional line and action. `ErrorBanner` can offer "Try again" when given a retry handler.
- Icons come from one module, `components/icons.ts` (Lucide, 14 px, stroke 1.5, hidden from screen readers).
- The primitives together have no axe violations.

### REQ-243 TanStack Router (v2 Must, G4a)
- The console routes with TanStack Router over hash history. Every v1 address opens the same page as before, and `hrefFor` addresses still round-trip, reserved characters included. A test holds the router to `parseHash` for each address.
- Search params are plain text both ways: `?workflowId=123` is the string "123". A route's search params are typed by its `validateSearch`; an empty or missing value is undefined, so `#/runs?workflowId=` lists every run.
- An address past a page (`#/approvals/x`), an unknown one, or one with bad percent-encoding shows "Page not found" naming the address.
- The first render shows the page for the address, with no extra render in between, so the token prompt and each page's loading state appear at once.
- Links, the back and forward buttons and an edited address all move between pages. The OIDC return from `#/sign-in` replaces its history entry with `#/workflows`. A new page opens scrolled to the top; back and forward return to where that page was left.
- The router adds no script, style element or call: token tabs still make exactly v1's calls, and the browser CSP check still passes.

### REQ-244 Bundle budget (v2 Must, G4a)
- `apps/console/bundle-budget.ts` holds the budget: at most 200 KB gzipped of JavaScript in the first load (REQ-088), counting what `index.html` loads before any lazy import, its module scripts and modulepreloads.
- Code only some routes need is in lazy groups. The builder group holds React Flow, dagre, `src/builder/` and `src/graph/`, with its own 200 KB budget. The charts group holds uPlot and `src/charts/`. The build puts each group's modules in chunks named after it.
- `pnpm check:bundle` fails when the first load is over budget, when any chunk of a lazy group is in the first load, or when the builder group is over its own budget. It also fails when a file `index.html` names is missing. The console's build test runs it on every build.
- A route whose page needs a lazy group loads it with `lazyRouteComponent` and shows the skeleton while it loads. The v1 pages stay in the first load, because they render on the first paint.
- The signed-in user menu (Base UI's menu and its positioning code) is a lazy chunk. While it loads, the header shows the person's name in the button's place, so nothing moves when the menu arrives (D-872).
- Raising a budget needs a D-entry with the measurements.

## v2 G4b console screens

### REQ-246 Runs list (v2 Must, G4b)
- A signed-in session gets the v2 list (D-394), loaded as its own chunk on first use. A token tab keeps v1's list, its markup and its calls exactly, as the graded tests pin them.
- Filters, all in the URL so a link reopens the same list: status (`status`, any of the six run statuses, comma-separated in the facet's order), trigger (`trigger`: manual, webhook or schedule), created in the last hour, 24 hours, 7 days or 30 days (`range`), run id prefix (`q`, the api's `idPrefix` rule) and sort (`sort`). The list call sends them as REQ-225's `status`, `trigger`, `createdFrom` and `idPrefix`; a value the console doesn't know is dropped, not sent.
- With a time range and no workflow filter, each status and trigger option shows its count from `GET /stats` for that window, refreshed every 30 s. The count ignores the other facets and is part of the option's accessible name ("failed, 3"). Scheduled runs have no count, because `/stats` counts only manual and webhook triggers. With no range, with one workflow (the stats cover every workflow), or when the counts call fails, counts are left out and the panel says why.
- An id with characters the api refuses shows an inline error and sends nothing.
- Sort is newest first, the api's order, or longest first, which sorts the loaded runs by duration and says so in the table's caption. Changing the sort keeps the loaded pages and the time window.
- Saved views name the current filters and list them as links; they live in this browser's localStorage (`relay.views.runs`, at most 20, one per name; anything else stored there is skipped). Nothing filtered means nothing to save; Clear filters keeps the workflow and the sort.
- Dense rows: run id (shortened, with copy), workflow name and id, status with the error code, trigger, created time and duration. Under 768 px each row is a card with its column names. Load more and polling work as in v1 for the filtered list.
- No match shows a named empty state whose action clears the filters. The "has a step retrying" facet comes with REQ-369.

### REQ-245 Run detail (v2 Must, G4b)
- A signed-in session gets the v2 run detail at `#/runs/:id`, loaded as its own chunk; a token tab keeps v1's page, its markup and its calls exactly. Both poll `GET /runs/{runId}` every 2 s until the run ends, and the open step comes from that one read: picking a step calls nothing.
- Summary in two rows: status, workflow name (linked) and id, and the run it re-runs; then trigger, created time, duration, steps against the cap and AI tokens. REQ-251's run actions sit beside the title: Re-run on a finished run, Cancel while it can be cancelled.
- One callout before the timeline: the run's error code and message with a link to the step that failed; or, for a run waiting at a gate, the gate and step with Approve and Reject, each behind REQ-247's confirm and optional comment (a 409 says someone already decided, with no error; a refused decision shows its error and keeps the buttons; the line saying what happened stays, focused, after the callout goes); or the step waiting to retry and when; or the delay and when it resumes.
- The steps as a waterfall in `step_seq` order: step number (a link that opens it), node and type, status with the attempt number past the first, duration, and a bar on the run's timeline (start to end, or to the last poll while it runs; hidden from assistive tech, which reads the columns). A step sent or called more than once gets a sub-row per attempt: HTTP status, error code and replay, or the model call and its validation errors. Under 768 px the bars are hidden.
- Past 200 steps the timeline zooms: an overview strip of every step marks the window, two sliders set its start and end as a percent of the run, and the table renders only the steps that overlap it, at most 200 (plus the open step), with a live line saying how many it shows. "Ran on vN" comes with REQ-374.
- The step named by `step` in the URL opens in an inspector beside the timeline (below it on narrow screens), focused when opened: tabs Overview (status, attempt, times, duration, idempotency key, next attempt, resume time, approval link, a condition's result, the step's error), Input and output, Attempts (a side-effect step's sends, and any two attempts compared as a JSON diff of what each did: status, error and replay, or model, finish, tokens, validation errors and the output, parsed when it is JSON) and AI (tokens and each model call). Tabs with nothing to show are left out. A step the run doesn't hold yet says so.
- Trigger input and the definition snapshot are collapsed sections below the timeline.

### REQ-247 Approvals inbox (v2 Must, G4b)
- A signed-in session gets a two-pane inbox at `#/approvals` (D-334), loaded as its own chunk on first use. A token tab keeps v1's pending table, its markup and its calls exactly, as the graded tests pin them.
- The list pane has Pending and Decided tabs. Pending reads `GET /approvals?status=pending&limit=50`, oldest first, its first page polled every 5 s like v1's list (pages read with Load more aren't polled). Decided reads newest created first, with a single-choice Decision facet (approved, rejected or closed); with no choice it lists every status and leaves the pending rows out. Load more follows `next_cursor`; a page with nothing to show says to load more. Each row shows the message, the workflow, the gate and how long it has waited, or its decision. The tab, the facet and the open approval (`tab`, `decision`, `approval`) are in the URL, and a value the console doesn't know is dropped.
- Opening a row shows its detail without reading the list again, and moves focus to the detail's heading: the message, marked as text the sender wrote; the workflow, run and gate; who decided, how (REQ-214) and their comment, or that it closed with its run undecided; and the context, which is the run's trigger input (`GET /runs/{id}?steps=summary`) and the output of the step before the gate (`GET /runs/{id}/steps/{seq}`), as escaped JSON. A link to an approval the list doesn't hold reads it with `GET /approvals/{id}`.
- A pending approval offers Approve (primary) and Reject (destructive). Each opens a confirm naming the approval, its run and gate and what the decision does to the run, with an optional comment of up to 1,000 characters. Nothing is sent until the confirm's button is pressed, and Cancel or Escape returns focus to the button that opened it; a comment is sent as `{comment}` and no comment sends no body. There is no undo window (REQ-362).
- On confirm the row leaves the list at once and the next one opens with focus on its heading, or the page heading when none is left. The outcome is announced as on v1's page. A 409 reports "already decided"; any other failure puts the row back, reopens it and shows the error. An answer that arrives after a switch to the other tab is still announced and moves nothing. A poll that lands before the answer doesn't bring the row back.
- Empty tabs show a named empty state. Due and overdue times come with REQ-489.

### REQ-250 Workflows list and detail (v2 Must, G4b)
- A signed-in session gets the v2 list at `#/` and `#/workflows` (D-410), loaded as its own chunk on first use. A token tab keeps v1's list and read-only detail, their markup and their calls exactly, as the graded tests pin them.
- The list reads `GET /workflows?limit=50`, newest first, with Load more on `next_cursor`. Each row shows the name (linking to the detail) and id, status, trigger, and the last 24 hours from `GET /stats/workflows`: runs (linking to `#/runs?workflowId=…&range=24h`), failed runs when there are any (linking to the same list with `status=failed`), success rate, p50 duration and the newest run. A workflow with no run in the window shows zero and "none in 24 h". The stats refresh every 30 s; when a read fails, even after a good one, those columns are blank and a line says so. Under 768 px each row is a card. No workflows shows a named empty state. Projects (folders) are REQ-451 part two.
- `GET /stats/workflows` (production only, `runs:read`) takes `from`, `to` and `workflowId`, defaults to the 24 hours before now, refuses more than 31 days like `/stats`, and answers one row per workflow with a run created in the window, ordered by id: counts by status, success rate, p50 and p95 duration in ms and `last_run_at`. It reads in a read-only transaction scoped to the workspace.
- The detail keeps v1's facts, nodes and definition, and adds: the last 24 hours (runs, failed, success, p50 / p95, last run); the versions from `GET /workflows/{id}/versions`, newest first with Load more, the serving one marked; Publish draft when the draft differs from what serves; Roll back on each version that doesn't serve; and Changes, the diff from `GET /workflows/{id}/diff` between any two versions or the draft, opening on serving-to-draft when the draft changed and on the previous-to-newest version otherwise, values shown as escaped text.
- Publish and Roll back each open a confirm naming the workflow, what will serve and that started runs keep their version; a rollback while the draft has changed says the draft is replaced and is styled destructive. Nothing is sent until the confirm's button is pressed, and Cancel or Escape returns focus to the button that opened it. On success the page announces what serves now, reads the history and diff again and moves focus to the Versions heading; a refusal (such as a viewer's 403) shows the api's error and leaves focus on the button. If the history then fails to read again, its error shows and Roll back waits for a good read. The audit history (REQ-257) stays below.

### REQ-248 Overview (v2 Should, G4b)
- For a signed-in session only (D-412): its home `#/` is the overview, linked first in the nav as "Overview", and sign-in lands there. A token tab's `#/` stays v1's workflows list and its nav stays v1's, markup and calls unchanged.
- A range of 24 hours (the default), 7 days or 30 days, in the URL (`#/?range=7d`); anything else is 24 hours. The window is whole UTC hours or days ending with the current one, from one `GET /stats` with `bucket=hour` or `day`, refreshed every 30 seconds.
- KPI tiles: runs (linking to the runs list over the range), success rate of runs that ended, failed (linking to the failed runs), duration p50 and p95, approvals waiting now (linking to the inbox) and AI tokens. AI cost comes with the usage ledger (REQ-281, REQ-418). While the numbers are unknown each tile shows a dash read as "unknown".
- A runs-by-status chart: one stacked column per bucket, empty buckets drawn as zero, failed runs at the baseline with a hatch as well as their colour, every other run above. It has a legend, a y-axis from zero to a round number, and UTC time labels that never collide. Hovering or focusing a column shows its counts in a line above the plot, which Escape clears; the columns are one tab stop, moved with the arrow keys, Home and End, and each is read out in words. The same numbers, every status per bucket, are in a table under "Show the numbers as a table". No chart library: plain SVG and HTML, so no new dependency and no inline style (REQ-083).
- Needs attention: the 5 oldest approvals waiting, each linking to it in the inbox, and the 5 newest runs in the range that failed or were cancelled, with their error, each linking to the run, with links to the full lists. With neither it says nothing needs attention. Keeping a run listed until someone acknowledges it is REQ-372.
- Recent runs: the newest 10 of any status, each linking to the run, polled every 5 seconds like the runs list, with a link to every run.
- A stats failure blanks the tiles and the chart and says so in a status line; the two lists still load. A list's own failure shows its error where the list goes.

### REQ-249 Graph view (v2 Should, G4b)
- A signed-in session sees the workflow as a graph on the workflow page and on the run page, under a "Graph" heading. A token tab keeps v1's pages, markup and calls exactly. The graph is drawn by the builder canvas (`src/builder/`, React Flow and dagre) in read-only mode, so the editor (REQ-315) and this view share one renderer. It loads as the lazy builder chunk, never in the first load (REQ-244).
- Cards: a trigger card naming the trigger type, then one card per node with its id and type. Edges follow `next`, `on_true` (labelled "Yes") and `on_false` (labelled "No"). An edge that goes back to a step already on the path from the trigger is drawn dashed, so loops read as loops. An edge to a node the definition doesn't hold (a draft) goes to a dashed "missing" card naming the id. A node id used twice (a draft) gets a card per copy, the later ones marked as duplicates. Layout is top to bottom with dagre, ignoring back edges.
- On a run, each card shows the status of its latest step, as text with the status chip; a node visited more than once says how many times; a node the run hasn't reached says "Not reached". Edges the run took are drawn solid and heavier. Each reached card links to its latest step (`?step=N`, REQ-245), and the card of the open step's node is marked current, whichever visit is open. Tabbing to a card's link brings the card into view.
- Read-only: no dragging, connecting or deleting. Zoom buttons and fit-to-view work; the page still scrolls under the wheel. Every card is reachable with Tab: a run's card through its step link, a workflow's card as a focusable group whose name says the node, its type and where it goes. The nodes table on the workflow page stays as the text alternative.
- CSP stays `default-src 'self'`: the library positions cards through CSSOM (`el.style`), which the policy allows, but the build test still fails on `style=""` markup, `setAttribute('style')`, `cssText` and a runtime `<style>`, and no console source uses a `style` prop.

### REQ-354 Run playback on the graph (v2 Should, G7e, size L)
Depends on REQ-249 and REQ-245. Decisions D-1586, D-1588. Built in parts. Part one, below, is replay and live on the run page's graph. Part two adds the retry badge, the approval halo, the single failure nudge and the accent trace. Part three makes one playback bar shared with the simulator and the template Try it. Decision D-1750 covers part three.

Part one:
- On a signed-in run page with at least one step, the Graph section has a "Playback" toolbar above the graph. Its buttons are Live, First step, Previous step, Play (Pause while playing), Next step and (since part three) Last step, plus a "Step" number field from 1 to the run's step count, which says "of N". Every control is at least 24 by 24 CSS pixels (WCAG 2.5.8).
- Live, the default, shows the whole run as the page polls it, as REQ-249 does: each card's latest step, the edges taken, and the card of the step open in the address marked current. Live is pressed while it is on.
- Any other control turns on replay at a step N. The graph then shows the run as of step N: each card shows its latest step among steps 1 to N, a node with no step by N says "Not reached", only the edges steps 1 to N walked are drawn as taken, and the card of step N is marked current. Steps past N play no part. A run with no steps yet shows the graph with no toolbar. Previous and First are unavailable at step 1, and Next at the last step. The number field moves to a step typed within the range; a number outside it is clamped to the range when the field is left or Enter is pressed, and an empty field waits for typing.
- Play moves one step every 700 ms and stops by itself at the last step. Pause stops it. Pressing Live, or any other control, ends play.
- In replay, new steps the poll brings raise N's upper bound and leave the position alone. Live keeps following the run.
- Beside the graph, a "Steps so far" list names steps 1 to N in order, with each step's number, node and status. In replay step N is marked `aria-current` (in Live, the step open in the address, as on the graph), and each entry links to its step. This is the text alternative to the graph.
- A polite status line names the step shown ("Step 3 of 7: refund_gate, approval, succeeded"). While playing it is updated at most once every 2 s, and once more when play stops. Live, it says "Live: showing the whole run".

Part two:
- A card whose latest step is on attempt 2 or later shows "Attempt N" beside its step link, and the Steps so far list adds ", attempt N" to that step. A step without an attempt (the simulator's overlay) counts as its first.
- Taken edges are drawn in the accent colour. The edge or edges into the latest step shown (step N in replay, the last step in Live) carry `graph-edge-latest` and plot in over four steps, once when that edge becomes the latest and again when the latest step moves on by one along the same edge (round a loop).
- An approval card whose latest step is `waiting` wears a halo: a still ring in the waiting colour, plus a pulse that runs three times and stops (WCAG 2.2.2). The halo goes when the step leaves `waiting`.
- A card nudges once, a small side-to-side shake, when its latest step turns `failed`, including on first paint of a failed run. It doesn't nudge again while the step stays failed.
- The motion preference (REQ-348) cuts the trace, the pulse and the nudge, and a hidden tab (REQ-356) pauses the trace and pulse and drops the nudge. The colours, ring, chips and words stay.

Part three:
- One playback toolbar, "Playback", serves the run page, the builder's Simulation panel (REQ-335) and the template gallery's Try it (REQ-342). It has First, Previous, Next and Last buttons named for what it plays ("First step" on a run, "First event" in a simulation), Play or Pause, and a number field labelled Step or Event with "of N". The run page adds Live in front.
- The caller holds the position and the play state. The bar keeps only the field's half-typed text, and every caller gets the same field rules (a whole number in range moves; anything else waits; Enter or leaving the field clamps). Every caller plays at the same 700 ms pace through one timer hook.
- Unavailable controls stay focusable with `aria-disabled` and a muted look. When the simulation is out of date, every control is unavailable and the field is read-only.
- The bar lives outside the builder's chunk, so the template gallery still loads without it.

### REQ-365 Getting-started checklist (v2 Should, G7f, size M)
Depends on REQ-248 and REQ-354. Decision D-1587.

- A signed-in session's overview shows a "Getting started" region above the tiles with four items in order: Open a workflow in the builder, Start a run, Approve or reject a step, and Watch a sample run. Each item links to where it is done, with a one-line hint, and says whether it is done, to do, or still being checked. A line says "N of 4 done", or "All done" once every item is.
- Items check themselves off from real usage. Start a run is done when the runs list has any run. Approve or reject a step is done when the approvals list has any approved or rejected approval. Open a workflow in the builder is done once the builder has been opened in this browser. Watch a sample run is done once the sample run page has been opened in this browser. A read that fails counts as not done.
- The list only reads. It sends GETs to `/runs` (the overview's own recent-runs read) and to `/approvals?status=approved` and `/approvals?status=rejected`, and never the workflows list (the overview keeps off it, REQ-248). Nothing it does starts a run, opens an approval or decides one, so in the graded profile it creates no runs or approvals.
- "Watch a sample run" opens `#/getting-started/sample-run`, titled "Sample run". It plays a recorded run of the pack's Expense approval seed (over the limit, approved, employee emailed) in the REQ-354 playback graph. The recording ships with the console and the page makes no api call for it. A test holds its definition to the seed with the secret left out.
- A Hide button dismisses the list. It stays hidden after a reload, and while hidden it sends no requests. The Help menu's "Getting started" item shows it again and opens the overview. Dismissal and the two browser-only marks live in localStorage. Another tab's change shows at once. With storage off the list still shows and nothing throws.
- A token tab has no list, and its `#/getting-started/sample-run` is "Page not found".
- axe finds no violation on the overview with the list open.

### REQ-251 Trigger, re-run and cancel from the console (v2 Must, G4b)
- For a signed-in session only (D-411); a token tab keeps v1's run page, with Cancel run alone, and v1's read-only workflow page, their markup and calls unchanged.
- A workflow's page has Run now. It opens a confirm naming the workflow, saying that the version that serves now runs and that its steps really run, with the trigger input as a JSON object (default `{}`). Input that isn't a JSON object (or holds a `__proto__` key or a number JSON can't carry exactly) shows the reason on the field and sends nothing. Confirming sends `POST /workflows/{id}/trigger` with an `Idempotency-Key` that is kept until a run starts, so sending the same input again after a failure can't start a second run, announces the queued run with a link to it and moves focus there. A draft's Run now is disabled and says to publish first.
- A run's page has the run actions as one component, `RunActions`, sized for the run header: Cancel run (v1's button and outcomes, REQ-035) and, once the run has finished, Re-run. Re-run opens a confirm saying it starts a new run with its own id and that side effects may happen again, with the version (the one this run used, the default, or the one that serves now) and the input (the same, or edited as JSON, prefilled with this run's). Confirming sends `POST /runs/{id}/rerun` with `confirm: true`, the version, and the input only when edited; the new run is announced with a link and focus moves there.
- Cancel or Escape in a confirm sends nothing and returns focus to the button that opened it; a refusal shows the api's error and puts focus back on that button, and Re-run reopens with the choices as sent. Cancel run keeps its place when Re-run loads, so a cancel in flight is never sent twice. The impact preview before a re-run is REQ-368.

### REQ-252 Login, user menu and settings (v2 Must, G4b)
- The settings links are in the signed-in user's menu, alongside Sign out. The menu works with the keyboard and Escape returns focus to its trigger. The existing local and SSO sign-in, session cookie and token prompt follow REQ-211. A token tab makes no calls to settings APIs.
- Members and roles follows REQ-435 and links to the member audit log. Operators manage per-workflow grants with `user-access`.
- API keys lists key prefixes, scopes, timestamps and revocation status. Admins and owners can create a key with named scopes and optional expiry, copy the full key from the create response once, and confirm revocation. The full key is discarded when the notice closes or the page is left. Each key links to its audit history. A forbidden or disabled API is explained on the page.
- Appearance applies Theme (System, Light, Dark, REQ-309), Motion (System, Reduced, Full, REQ-348) and View (Simple, Developer, REQ-359) across the console and keeps the choices in this browser. The defaults are System theme, System motion and Developer view. Simple view uses plain labels and hides the dotted grids.
- Secrets lists names, current versions and version history. Admins and owners can write a new version with a masked value and confirm revocation of an active version. The input clears on submission, and the value is kept out of displayed content, browser storage and query caches.
- Inbound webhooks lists published webhook workflows with a copyable `POST /hooks/{workflowId}` URL and explains the `X-Relay-Secret` header and optional Standard Webhooks signing. The workflow definition controls the configuration. Stored values are never shown.
- Outbound webhooks lists endpoints, subscriptions and status. Admins and owners can create or edit endpoints, enable or disable them, rotate their signing secrets and delete them. The signing secret can be copied once after creation or rotation and is discarded on copy, dismissal or leaving the page. Recent deliveries can be filtered by state and queued for redelivery.
- Schedules reads each published schedule's cron, time zone, overlap and catch-up policies, next and last fire and pause status. Authorized users can confirm pause and resume from the next occurrence. The published workflow defines the schedule.
- Sign-in, the user menu and settings pages reflow at 320 CSS px in light and dark. Settings support keyboard navigation, with focus starting on Cancel in destructive confirmations and returning to the triggering control on cancellation.

### REQ-255 Workflow editor is the no-code builder (v2 Must, G4b)
Decision D-1421. Met by the builder REQs under ADR-0004 (REQ-310 to REQ-332).
- A signed-in session edits a workflow in the builder at `#/workflows/{id}/builder` (REQ-315), which the workflow page links to as "Open in builder". The builder draws the definition on the canvas, edits it through the Steps list and form panel, checks it and publishes it through the update path.
- The workflow page shows the definition read-only and offers no textarea for it. A JSON textarea for the definition exists only as the hidden per-user Developer view, REQ-324 (v2 Should), which is not built.

### REQ-256 WCAG 2.2 AA and responsive checks (v2 Must, G4b, size M)
- Playwright and axe-core report zero WCAG 2.2 A and AA violations, including colour contrast, on every console route in Chromium in light and dark at desktop width and at 320 CSS px.
- Every route reflows at 320 CSS px in both themes without page-level horizontal scrolling or clipped controls. Content that needs two dimensions, such as data tables and graphs, stays within its own viewport. Horizontally scrolling tables have named, keyboard-focusable scroll regions.
- At 400% browser zoom from a 1280 CSS px desktop viewport, every route keeps its content and controls available through the same reflow in both themes.

### REQ-253a Live updates by polling (v2 Must, G4b)
- A signed-in session's polls adapt: they stop while the tab is hidden (TanStack Query never polls in the background) and while the reader has paused them; a poll whose last read failed backs off to four times its interval, at most 30 s; a runs list whose first page holds only finished runs polls every 10 s instead of 5 s. A token tab polls exactly like v1 (run detail every 2 s until terminal, lists every 5 s and on window focus), as the graded tests pin it.
- The top bar shows a Live toggle (a button with `aria-pressed`, named "Live updates") that pauses and resumes every poll on the page (WCAG 2.2.2); resuming reads what is on screen at once. Beside it, how fresh the data is ("Updated 12 s ago", ticking each second, not a live region), or Paused, Offline, or "Can't reach Relay. Retrying." when the last poll of something on screen failed on the network or a 5xx.
- One polite, atomic aria-live region for polled changes. Per subject, at most one announcement in 5 s; later ones wait and only the newest is said. Run detail says "Run status: X" when the status changes (not on the first load); the runs list says how many runs are new or changed status after a poll; losing and regaining the connection is said once.
- No new api call and no new dependency.

### REQ-253b Live updates via SSE with polling fallback (v2 Should, G4b)
- One signed-in console tab per browser origin holds the `relay-run-events` Web Lock and opens a same-origin fetch stream to `GET /events` with its session cookie. It relays run events, refresh signals and feed status to other signed-in tabs through a BroadcastChannel. Followers apply the same updates and queue for the lock. Tabs without an available leader or without Web Locks or BroadcastChannel use REQ-253a polling, as do token tabs.
- The client parses SSE across chunks, joins multi-line data and recognizes heartbeat comments. It validates run messages and remembers the id of the last complete, accepted run event.
- After disconnecting, the client reconnects with `Last-Event-ID` and jittered exponential back-off capped at 30 s. It reconciles with current run data when it opens without a cursor or receives `reset`.
- A 404, 401, 403, `revoked` event or three consecutive stream failures switches to REQ-253a polling. The freshness line identifies the fallback, and the leader probes SSE again within 60 s. Adaptive polling continues until the probe receives a heartbeat or a validated event.
- Run events invalidate the matching run detail and applicable first-page runs lists in 250 ms batches. A read already in flight finishes, with events received during the read coalesced into one follow-up. Tabs receiving a healthy feed use a 60 s safety poll for these queries.
- The Live toggle pauses updates in that tab and releases the lock if it owns the stream. On resume the tab rejoins the channel and, if it acquires the lock, reconnects from its last accepted event id.
- The REQ-253a live region remains polite and announces at most once every 5 s per subject.

### REQ-254 Command palette and shortcuts (v2 Could, G4b, size M)
- In a signed-in session, Ctrl+K (Cmd+K on a Mac) opens a modal command palette from anywhere, a text field included. Focus starts in its search and stays inside until it closes; Escape or a click outside closes it and focus goes back where it was. Picking another page moves focus to that page's main region; picking the page already open, or a move the page refuses (an API key or webhook secret still being issued), leaves focus where it was.
- The palette lists every nav page the session has ("Go to Runs"), Appearance when the nav has Settings (the admin pages stay behind Settings, which knows which ones the role and deployment may open), "Switch to Simple view" or "Switch to Developer view", and "Show keyboard shortcuts". Typed words filter by label in any order, ignoring case. Up and Down move the choice, Enter or a click runs it, and an empty result says "No command matches."
- Jumps from the palette and from `G` go through the router, so a page's leave guard can refuse them.
- `G` then a letter jumps to a nav page within 1.5 s: O Overview, W Workflows, R Runs, A Approvals, L Audit log, Q AI requests, U AI usage, I Integrations, S Settings. A letter for a page the nav doesn't show does nothing.
- `J` and `K` move focus to the next and previous row of the page's list (each table body row or list item with a link or button), starting at the first or last row, and stop at the ends. A page with no list says "No list on this page" through the polite announcer.
- `?` opens a dialog listing the shortcuts, with a G key per nav page the session has.
- Single-key shortcuts (WCAG 2.1.4) do nothing in a text field, select or editable area, with Ctrl, Alt or Meta held, on a key repeat or during IME composition, or while a dialog, menu or listbox popup is open; the letter after `G` passes the same checks. A token tab never listens for any of them.
- The dialogs use Base UI's Dialog, not Radix. They open and close with dialog motion (160 ms, exits at three quarters, a fade without scale under reduced motion, REQ-347); the results never animate. Their code loads on first use, so the first page doesn't carry it; if it fails to load, one line says so and the rest of the console keeps working.

### REQ-257 Audit log page (v2 Must, G1)
- `#/settings/audit`, linked as "Audit log" in the nav, for a signed-in session only (D-396). A token tab gets neither the link nor a call: the page says the audit log needs a signed-in session.
- A dense table of REQ-215b's events, newest first: time, actor, action (area and action), target (a link for a workflow or a run), channel and outcome. Under 768 px each row is a card. Load more follows `next_cursor` with the same filters.
- Filters, all in the URL: area, outcome, channel and actor type (one choice each), created in the last hour, 24 hours, 7 days or 30 days (`range`), and an exact target id (`target`, at most 255 characters), which the api matches exactly. Clear filters drops them all.
- A row's time opens the event in a side panel (`event` in the URL, so the link reopens it; an event past the first page is read on for, up to 500 events) without another call; focus moves to the panel and back to the row when it closes. The panel shows its fields, a before-and-after table of the summary's `before` and `after` with changed fields marked, a link to the target, and any other summary details as JSON. Summaries are redacted when written (REQ-215), so the page shows what is stored.
- The chain check for the same window (`GET /audit-events/verify`) is one live line: verified with checked and unsealed counts, pending, empty, broken at a seal with the reason, or not checked because the window holds too many events (`range_too_large`).
- Export as CSV or JSONL is a link to `GET /audit-events/export` with the same filters, sent with the session cookie. With no time range the page says an export over 50,000 events is refused.
- A workflow's detail page shows its audit history (`targetId` = the workflow id) for a signed-in session, linking each event to the audit log. Without `audit:read` the audit log says only admins and owners can read it, with no table or export links, and the workflow page's history shows one quiet line; neither shows an error. The history loads as a lazy chunk. API key and member history come with REQ-252's settings screens.

### REQ-371 Decisions log, api part (v2 Should, G7, size S)

Depends on REQ-214 and REQ-225. Decision D-1491. Production profile only; graded has no such route, and `GET /approvals/decisions` there is the v1 approval lookup that answers 404.

- `GET /approvals/decisions` lists decided approvals (`approved` and `rejected`; pending and closed rows never appear), newest decision first, with ties broken by id descending. Each row is the production approval object.
- Filters, each optional, combined with AND: `decider` (exact match on `decided_by` or `decided_by_user_id`), `workflowId`, `outcome` (`approved` or `rejected`), `from` (decided at or after) and `to` (decided before). Paged by `limit` (1 to 200, default 50) and an opaque `cursor` keyed on the decision time and id, so nothing is skipped or repeated; a cursor this api didn't issue is 400 `invalid_request`.
- `GET /approvals/decisions/export` answers the same filters as one CSV file (`text/csv`, `approval-decisions.csv`), newest first: id, decided_at, status, the decider fields, comment, workflow, run, node, step_seq, message and created_at. Any cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return, after leading spaces, gets a leading `'` (OWASP CSV injection). More than 10,000 matching decisions is 422 `range_too_large`.
- Each export writes an `approvals` audit row `decisions_exported` with the row count and the filter, never the rows.
- Both routes take `approvals:read`, like the approvals list, and read under the workspace's row-level security. A partial index on decided rows, `(workspace_id, decided_at, id)`, serves the newest-first read.
- The console page (P16) is the console lane's part.

### REQ-383 Approval receipt (v2 Could, G7, GR, size M)

Depends on REQ-214 and REQ-227. Decisions D-1761 (design) and D-1762 (SQL and lock sign-off). Behind `RELAY_APPROVAL_RECEIPTS` (api only, production off by default, refused under graded).

- Every answer of the `/approvals` routes (get, list, page, approve, reject) carries `context_sha256`: sha256 of the RFC 8785 canonical JSON of `{v: 1, approval_id, step_seq, message}`, the message exactly as served. It is computed from the row, so it never changes for a gate.
- Approve and reject take an optional `Relay-Context-SHA256` header. A value that isn't 64 lowercase hex characters is 400 `invalid_request`. On a pending gate, a value that isn't the gate's hash is 409 `approval_context_mismatch`, checked under the job lock before any vote, form answer or decision, so nothing is written. A decided gate still answers `approval_already_decided`. The pack's decision body is unchanged.
- Each decision (approve, reject or an expiry; not a vote that doesn't decide) appends one `approval_receipts` row in the decision transaction, after the run update and before the audit row. Receipts form a hash chain per run: `chain_index` from 1, `prev_receipt_sha256` the previous link (null on the first), and `receipt_sha256` over the run, index, previous hash, approval, step, context hash, decision, decider, channel, decision time (milliseconds) and whether the header was sent and matched (`context_verified`).
- The decision's audit summary carries `context_sha256`, `context_verified`, `receipt_sha256` and `chain_index`, so the append-only audit log anchors the chain.
- `GET /runs/{runId}/approval-receipts` (scope `runs:read`) answers the chain oldest first with `chain_consistent` and `broken_at`, recomputing every link. An unknown run, or one of another workspace, is 404.
- The api can only read and add receipts (no UPDATE or DELETE grant); row-level security keeps them in their workspace; purge removes them with their run.
- Without the flag, or under graded, the header is never read, no hash is served, no receipt is written and the route doesn't exist.
- Console (D-1813): every way to decide (inbox, approval card, run page callout, the token tab's list and the support desk) sends back the `context_sha256` of the approval it showed as `Relay-Context-SHA256`, and sends no header when the api served none. A 409 `approval_context_mismatch` is shown as the api's error with its code, never as "already decided": the inbox puts the row back and reopens it, the card stays on the approval. The inbox detail and the card list the context hash (shortened, whole for screen readers, with copy).
- Console: with the production profile and the flag on, run detail lists the run's receipt chain under "Approval receipts" (link, gate, decision, decider, channel or System, time, whether the context was matched or not sent, and the receipt hash) with "Chain consistent" or "Chain broken at link N". A run with no gate, a token tab or a flag that's off asks for nothing.
- Console (D-1819): "Chain broken" alone when the api names no link. For an admin or owner the decider shows as the member's email from the roster, with the user id as its hover; anyone else sees the user id and the roster isn't asked for. Hash copy buttons are named "Copy context hash" and "Copy receipt hash, link N", not the hash.

## v2 G5 scale and operations

### REQ-260 Postgres rate limiter (v2 Must, G5)
- The v2 flag `RELAY_RATE_LIMITS` (refused under `graded`, on by default under `production`) turns on fixed-window request limits kept in Postgres, so every api replica counts into the same window (D-302). No new dependency.
- `POST /hooks/{id}` is limited per client address (`RELAY_RATE_HOOK_IP`, default 300 per window of `RELAY_RATE_WINDOW_SECONDS`, default 60). The check runs before the body is parsed, and every request counts, wrong secrets and unknown workflows included, so probing is limited too. The address is `req.ip`, which believes forwarded headers only from `RELAY_TRUSTED_PROXIES` (REQ-269); an IPv6 address counts as its /64.
- Each workflow is also limited (`RELAY_RATE_HOOK_WORKFLOW`, default 600), counting only requests whose `X-Relay-Secret` is right, so a stranger can't use up a workflow's limit. A request without the right secret still gets its 401 or 403, never this 429.
- A platform request with an API key counts against that key (`RELAY_RATE_API_KEY`, default 600), whether the route then allows it or not. The demo token and session cookies aren't limited.
- Over a limit is 429 `rate_limited` "Too many requests. Try again later." with `Retry-After` (seconds until the window ends, at least 1) and `Cache-Control: no-store`. A refused hook starts no run. `relay_rate_limited_total{scope}` counts refusals. The production document declares the 429 on `/hooks/{id}`; on platform routes it is in the error catalogue only.
- Migration `0021_rate_limits.sql` adds the UNLOGGED table `rate_limit_buckets`, keyed by the SHA-256 of the scope and id, so a client address is never stored as sent. One upsert per check; concurrent hits are each counted once. Every 500th check on a process sweeps buckets idle for two windows, 500 at a time, repeating while a batch comes back full.
- A database failure in a check answers 503 `database_unavailable`.
- Under `RELAY_PROFILE=graded`, or with the flag off, nothing changes: no limit, no table writes, no new metric and no 429 in the document. The error catalogue's `rate_limited` line, in every profile's document, names these limits.

### REQ-262 Several api replicas (v2 Must, G5)
- The api runs as any number of identical replicas behind a load balancer without session affinity, next to any number of workers. Nothing a client relies on between requests lives in one replica's memory (D-402).
- Proved across two replicas on one database, each step sent to the other replica: an Idempotency-Key replay returns the same run, a webhook address's rate limit is one budget, the queue admission count includes both replicas' runs, a session works on both and a logout on one ends it on both, a run started on one is cancelled through the other, and an event stream resumes from `Last-Event-ID` on the other replica with nothing missed or repeated.
- A drill with two apis and three workers triggers runs round-robin and approves each on the replica that didn't start it: every run succeeds once with each step on its first attempt, `duplication_check.py` exits 0 with every call keyed and none replayed, and more than one worker takes a share.
- What stays per process is bounded and documented with how it scales (SAD 13, RUNBOOK): the event stream caps (total and per caller), the bulk rate, auth-audit sampling and the "last used" debounce.
- No product behaviour changes, in either profile.

### REQ-275 Saturation load test with injected upstream latency (v2 Must, G5)
- `pnpm load --scenario 5` slows every upstream call by `--latency-ms` and steps triggers up through `--stages` runs a second, each held for `--stage-seconds`, across every api in `--url` (comma-separated). It reports, per stage, offered, admitted and completed runs a second, trigger latency and schedule-to-start, and overall the sustained rate and the peak completion rate, then runs `duplication_check.py` (D-403).
- Completed counts runs that finished inside a stage's window, whichever stage admitted them. A stage kept up while its own runs' schedule-to-start p95 stayed within 2 s, the SAD section 2 target.
- EXPERIMENTS.md E-013 records capacity on two api replicas: 1 and 3 workers at concurrency 1 and 3 workers at concurrency 4 with a 200 ms upstream, the platform ceiling with no upstream latency, and queue admission with triggers at twice the sustained rate. Every run finishes once with no duplicate side effect.
- The RUNBOOK and SAD 13.1.5 give the sizing rule that follows (worker slots per runs a second) and how to choose `RELAY_MAX_READY_JOBS` from the wait it allows.

### REQ-276 ASVS 5.0 Level 2 self-assessment and fixes (v2 Must, G5)
- Every ASVS 5.0 Level 1 and Level 2 requirement (253) is assessed against the production profile, with a verdict, the evidence and, for a gap, a fix, an accepted exception or a proposal (D-406). The fixes that need no new dependency, tool, image or CI change ship in parts; the criteria below are part one, HTTP and session hardening, and the report and the remaining parts add theirs.
- Under `RELAY_SECURITY_HEADERS` (production): every platform answer carries `cache-control: no-store`; the API CSP adds `base-uri 'none'`, the console's adds `object-src 'none'` and /docs' uses `base-uri 'none'`. Graded's headers are v1's.
- A sign-in, local or OIDC, ends the session named by any session cookie the request already carried; an unknown or expired one is no obstacle, and a failure to end it doesn't fail the sign-in.
- Under production, a refused `X-Relay-Secret` or webhook signature is the security event `webhook_rejected` (with the workflow id), every 429 from the hook or API key limits is `rate_limited`, and every log line of a demo-token request carries `auth: "demo_token"`. Both events count every time but log at most 10 lines per event and reason per minute per process. Graded logs no new field.
- The JSON Lines audit export declares `charset=utf-8`.
- Under `RELAY_PROFILE=production` the `migrate` step publishes the pack's demo workflows only with `RELAY_SEED_DEMO=true`; graded always seeds, and `NODE_ENV=production` without `RELAY_PROFILE` is refused. A production api or worker whose `DATABASE_URL` has no password, a password equal to its user name or a common default logs a warning at start.
- Prism-lite never follows a redirect from an upstream provider, so its key is never sent elsewhere; a redirect fails the call as `unavailable`.
- `db:pitr base` and `wal` refuse a backup passphrase shorter than 32 characters; `restore` and `drill` warn, so an older set still reads.
- Part two, sign-in strength (D-407): with `RELAY_OIDC_MFA=amr` (the default) an SSO sign-in is refused as `mfa_required` unless the ID token's `amr` claim lists `mfa`, or methods from two of the RFC 8176 factor groups (knowledge, possession, inherence); a missing or malformed `amr` counts as one factor. `RELAY_OIDC_MFA=idp` records that the operator makes the provider enforce MFA for every Relay user and skips the check. The console says in words how to fix `mfa_required`.
- Part three, production defaults (D-408): under `RELAY_PROFILE=production`, `RELAY_DEMO_TOKEN_DISABLED` and `RELAY_ENFORCE_LIMITS` are on unless set to `false`. With the demo token off, `RELAY_DEMO_TOKEN` may be unset; with it on it is required. The api refuses to start with the demo token off and none of API keys, local login or OIDC on. Graded is unchanged.
- `key-create --name <n> --scope <s>[,…] [--expires-in-days <1-3650>]`, run with the owner's database URL, makes a workspace API key, prints it once and writes an `api_keys` `created` audit row as the system on the `cli` channel; bad arguments make nothing and exit 2.
- `pnpm audit:prod` (`pnpm audit --prod --audit-level high`) runs in the GitHub `check` job and in `ci:local`, so a high or critical advisory in a production dependency fails both.
- Part four (D-409): with `RELAY_SECRETS` and a KEK, a new local user's TOTP secret is stored only sealed under the KEK, bound to the user id, with the KEK's id; the table holds exactly one form. Sign-in opens either form; a sealed secret it can't open is 503 `secrets_unavailable` and doesn't count toward the lockout. `secrets-rewrap` seals every raw secret and moves sealed ones to the current KEK, and a second run changes nothing. The api's role can't change a secret's form. Production with local login and no KEK warns at start.
- `user-create` refuses a password that contains, in any case, `relay`, `workflow`, the email's local part or a domain label other than the last (each of four or more characters), and the message doesn't repeat the word.
- `RELAY_DEMO_TOKEN_FILE`, `RELAY_OIDC_CLIENT_SECRET_FILE` and `AI_API_KEY_FILE` (api; the last also the worker) read that secret from a file, less one trailing newline; with the variable also set, or an unreadable or empty file, the process refuses to start naming the variable, never the value.
- `docs/asvs-l2-report.md` gives every Level 1 and 2 requirement a verdict at assessment and now, with evidence, and lists each remaining gap as an exception with its reason (D-420). SAD 11.1 states the authentication pathways, field-level rules, cryptographic inventory, key management, patch timeframes and log inventory.
- Every SSO sign-in sends `max_age` (`RELAY_OIDC_MAX_AGE_SECONDS`, by default the absolute session lifetime) and refuses, as `sso_failed`, an ID token with no `auth_time` or one older than that, so a provider session can't outlive a Relay one.

### REQ-271 CD and supply chain, part one: release images (v2 Should, G5)
- Decision D-1705. `.github/workflows/release.yml` starts only on a `v*` tag push or a manual run, never on a pull request. Only a tag pushes; a manual run builds the images and pushes nothing. A tag that isn't `vMAJOR.MINOR.PATCH[-pre]`, or whose commit is not on main, stops the job before anything is pushed.
- For each of the api, worker and Prism-lite Dockerfiles, it builds the image with a BuildKit SBOM and max-mode provenance attached, and pushes it to `ghcr.io/<owner>/relay-<image>` tagged `sha-<12-char commit>`, plus the version on a tag.
- It signs the pushed digest, never a tag, keyless with cosign, and records a GitHub build provenance attestation for the digest, pushed to the registry.
- The workflow's token holds `contents: read` everywhere. Only the image job adds `packages: write`, `id-token: write` and `attestations: write`. Every action is pinned by full commit SHA.
- The RUNBOOK explains how to verify a release image's signature, attestation and SBOM before deploying it. Part two adds image and dependency scanning and SAST to `ci:local` and the nightly job.

### REQ-271 CD and supply chain, part two: image scanning and SAST (v2 Should, G5)
- Decision D-1706. `scripts/scan-images.sh` runs a pinned trivy image (by digest) over `relay-api:local` and `relay-worker:local`, or the images named. It fails on any HIGH or CRITICAL vulnerability with a fixed version, saying so, and says apart when trivy itself fails (for example a database download). An image that isn't built is exit 2. The vulnerability database comes from `mirror.gcr.io` and is cached in a Docker volume.
- `ci:local` runs it right after the graded gate builds the images, and the nightly job runs it after its gate. The pull request workflow runs neither.
- `ops/security/trivy-ignore.txt` lists accepted findings, each with a comment giving the reason and a date to look again. A test refuses an entry without both.
- The api, worker and Prism-lite runtime images no longer contain npm or npx. The service runs `node` alone.
- `.github/workflows/codeql.yml` runs CodeQL's `security-extended` queries over the JavaScript and TypeScript source weekly on main and by hand, never on pull requests. Results go to code scanning, with `pack/`, tests and build output left out.

### REQ-272 Backups: point-in-time recovery, encrypted, with restore and rollback drills (v2 Must, G5)
- `compose.pitr.yaml` turns on WAL archiving (`archive_timeout` 60 s) into a `walarchive` volume; the graded compose file is unchanged and never loads it (D-405).
- `pnpm db:pitr base <dir>` writes a self-contained physical base backup (`pg_basebackup -Ft -X fetch`) and `pnpm db:pitr wal <dir>` copies new WAL segments, backup labels and timeline history files, each once, checks each copy decrypts to the bytes the archive sums, flushes it, then removes it from the archive volume; a file already shipped is removed only if it matches, a `.partial` segment is dropped, and anything else in the archive is ignored. One run at a time holds a backup directory.
- Every file is compressed and encrypted on the host before it is written (AES-256-CBC, PBKDF2-SHA256, under `RELAY_BACKUP_KEY_FILE`), mode 0600 in a 0700 directory. The script refuses to run without the key file, or with one that group or others can read. A base that wrote almost nothing fails and leaves nothing, and no decrypted file outlives a run, including one stopped by a signal.
- `pnpm db:pitr restore <dir> [--to <time>] [--timeline <tl>] --yes` first stops the other services, closes the current segment, waits for the archiver to copy it (refusing to restore to the latest point if it doesn't, and starting the services again) and ships it; with Postgres down it ships what was archived. Then it decrypts and checks the newest base taken before the target (its ciphertext SHA-256 and name, kept encrypted beside it) and the WAL from that base on, refusing a gap when restoring to the latest point. It recovers into a new volume and only after Postgres has promoted there stops the stack, copies the current data into a kept volume it names, swaps the recovered data in, starts the stack and takes a new base. Without `--yes`, with a damaged or renamed base, a missing checksum, the wrong key, or a recovery that fails, nothing live changes. A swap step that fails names both volumes, keeps the recovered one, and starts the stack again when the live data is untouched; a failure after the swap says the restore succeeded. `--to` must be a timestamp with a zone, and a `--to` earlier than a later restore needs `--timeline current` or `latest`.
- `pnpm db:pitr drill <dir> [--to <time>]` runs the same recovery in a throwaway container and volume and prints the time reached and the run and migration counts, without touching the live stack.
- Drills recorded in EXPERIMENTS.md E-014: a restore to a chosen second brings back exactly the runs that existed then and keeps the replaced data, a later drill follows the restored timeline, and a rollback from main to the `v1.0-graded` tag restores the pre-upgrade base and passes the smoke test on the v1 images.
- The off-host target and a scheduled drill in CI need George's choice (a storage service and a CI change); until then `<dir>` is any mounted path and the drill runs by hand.

### REQ-263 Claim as two ordered probes (v2 Should, G5, GR)
- The claim takes an expired lease first, oldest expiry first, and only when there is none the due `ready` job with the oldest `run_at`. Each probe uses its own partial index and `LIMIT 1 FOR UPDATE SKIP LOCKED` (D-401). Under REQ-644 the reclaim probe sorts expired candidates by expiry, while the ready probe still reads in index order.
- Everything else about the claim stays: due jobs only, never a terminal run, only runs whose required features the worker declares, the job row locked before the run, one transaction.
- EXPERIMENTS.md E-012 records the original drop from 16 ms to 0.2 ms at 5,000 due jobs. The integration test asserts both partial index scans, permits only a sort by lease expiry, rules out sequential scans, and keeps the 10 ms budget.
- Graded behaviour is unchanged, apart from an expired lease now coming before an older ready job.

### REQ-265 Priority as a `run_at` offset (v2 Could, G5, GR)
- The v2 flag `RELAY_PRIORITY` (refused under `graded`, off by default under `production`) lets a workflow's `trigger` carry `priority`, `high` or `normal`, on any trigger type. With the flag off, the field is `unknown_trigger_config`; any other value is `invalid_enum_value` (D-404).
- A run started from a `high` workflow gets `RELAY_PRIORITY_OFFSET_SECONDS` (default 60, 1 to 86,400) of credit, stored on its job as `priority_ms` (0 to 86,400,000, default 0). Its `run_at` is that much earlier, so the claim takes it before normal jobs that fell due up to the offset earlier, through the same index; it becomes due only when `run_at + priority_ms` has passed, so a delay or retry wait is never shortened.
- The credit lasts the whole run: every release, retry, delay, approval and cancel keeps it. `waited_ms` and the claim wait metric exclude it, and the queue admission count (REQ-261) uses the same due rule.
- The bound is on order: a normal run is never passed by work that fell due more than the offset after it, so nothing starves. A claim walking past 2,000 high jobs in a retry wait still meets the 10 ms budget.
- An older worker's claim ignores the credit and would take a delay or retry early, so a credited run requires the `priority_credit` engine feature (REQ-223b): only a worker that declares it claims the run, whenever an older one joins or after a rollback. Every new worker declares it, the claim protocol is `claim-features/2`, and with the flag on the api refuses to start while a live worker lacks it, so high runs never wait for a worker that can take them.
- Under `RELAY_PROFILE=graded`, or with the flag off, nothing changes: every job has 0 credit and the claim is REQ-263's.

### REQ-264 Concurrency keys with fair claim (v2 Could, G5, GR)
- The v2 flag `RELAY_CONCURRENCY_KEYS` (refused under `graded`, off by default under `production`, read by the api and the worker) lets a workflow's `trigger` carry `concurrency: { "key": "...", "limit": n }` on any trigger type. With the flag off the field is `unknown_trigger_config`. `limit` is an integer from 1 to 1,000 and `key` 1 to 200 characters, both `invalid_param_type` otherwise; `key` is literal text or `{{trigger.body...}}` paths, and any other template is `invalid_template`, since the key is read before any step runs (D-1694).
- When a run starts (trigger, webhook, schedule, re-run, recovery) the api renders the key from the run's input once and stores it with the limit on the run's job (`jobs.concurrency_key`, `jobs.concurrency_limit`, migration 0119; its check validated and the claim's index built by 0120). A path the input lacks gives the empty key, so those runs share one limit. A rendered key over 200 characters is stored as `sha256:` and its hex digest. A recovery child carries its source run's key.
- At most `limit` jobs of one (workspace, key) hold a lease at once. A slot is any leased job of the key, expired or not, until it is released, parked, finished or reclaimed; a reclaim hands the slot over. Parked runs (delay, approval, wait) and ready runs hold none.
- Fair claim: a key at its limit holds back only its own jobs. The probe skips them and takes the next due job of another key or with no key, so a full key never blocks other work. Within a key, jobs go oldest first, as REQ-263's claim orders them. Walking past 10,000 due jobs of five full keys stays inside the 10 ms claim budget at limit 1 and at limit 1,000 (E-029).
- A keyed job is leased only under its key's transaction-scoped try lock (`pg_try_advisory_xact_lock`) after a recount in a separate statement, one candidate per transaction; a claim that loses the lock, or finds the key filled since the probe, is `contended`, and the worker polls again at once, up to three times (D-1695). Lock order: the job row, the key lock, the run.
- A keyed run requires the `concurrency_keys` engine feature, which a worker declares only with the flag on, so a worker without the keyed claim never takes one; with the flag on the api refuses to start while a live worker lacks it.
- With `RELAY_INTAKE_HOLD` on (REQ-385), a held run's job keeps its key and limit while parked, is never one of its key's leases, and is claimed under its key once released. A hold racing a keyed claim leaves either the lease or a parked job with its key (D-1764, D-1765).
- Under `RELAY_PROFILE=graded`, or with the flag off, nothing changes: the claim statements are REQ-263/265's byte for byte, pinned by a test.

### REQ-266 Throttle per key that queues rather than drops (v2 Could, G5)
- The v2 flag `RELAY_THROTTLE_KEYS` (refused under `graded`, off by default under `production`, read by the api and the worker, refused at start without `RELAY_CONCURRENCY_KEYS`) lets a workflow's `trigger` carry `throttle: { "key": "...", "limit": n, "period_seconds": s }`. With the flag off the field is `unknown_trigger_config`. `limit` is an integer from 1 to 10,000, `period_seconds` an integer from 1 to 86,400, and `key` follows REQ-264's rules (D-1697).
- When a run starts the api renders the key from its input once, as REQ-264 does, and stores it with the limit and period on the run's job (`jobs.throttle_key`, `throttle_limit`, `throttle_period_ms`, migration 0121; its check validated by 0122). A recovery child is throttled by its source run's definition and input.
- At most `limit` runs of one (workspace, key, period) start per window. Windows are cut from a fixed epoch on the database clock. Only a run's first claim counts as a start: the claim that admits the job clears its throttle, so a resume, retry or reclaim of the run is never throttled again.
- A job over the limit waits in the queue: still `ready` and due with its `run_at`, its run `queued`, no step row. The claim takes other keys and unthrottled jobs past it, and admits it in a later window.
- The count lives in `throttle_buckets`, one row per open window, bumped only under the key's transaction-scoped try lock and only while under the job's own limit, in the claim's transaction (D-1698). A claim that loses the lock, or finds the window filled since its probe, is `contended`, as in REQ-264. Each admission also deletes up to 100 windows that ended over a minute ago.
- A throttled run requires the `throttle_keys` engine feature, which a worker declares only with both flags on; the api derives the feature from the same values it stores on the job.
- Under `RELAY_PROFILE=graded`, or with the flags off, nothing changes: the claim statements are REQ-263/265's byte for byte, pinned by a test.
- With `RELAY_INTAKE_HOLD` on (REQ-385), a held run's job keeps its throttle while parked, counts no start while held, and is admitted through its window once released; a held run cancelled before release counts nothing (D-1766).

### REQ-382 Why a queued run waits (v2 Could, G5, size S)
- With `RELAY_CONCURRENCY_KEYS` on (production only), `GET /runs/{runId}/wait-reason` (scope `runs:read`) answers `{ "waiting": null }` or `{ "waiting": { "kind": "concurrency_key", "key", "limit", "leased" } }`. The route doesn't exist with the flag off or under `graded` (D-1763).
- `waiting` is set only while the run's job is `ready` and due, carries a concurrency key, and the key's other leased jobs are at or over its limit, the keyed claim's recount rule. A delayed, leased, held or unkeyed job, or a key with room, answers null. It is worked out when asked: one read of the job by primary key and one count on `jobs_concurrency_leased_idx`, no locks, no migration.
- An unknown run, or another workspace's, is 404 `not_found`.
- Run detail in the console shows a chip beside the status, "Waiting: concurrency key tenant=42 (3/3)", while the run hasn't finished, read again with each poll of the run. A signed-in session on a production api with the flag on asks; a token tab, another profile, the flag off or a finished run makes no call.
- A throttle reason is not shown: `throttle_buckets` is readable only by the worker role, and the job's columns alone can't tell a full window from a busy worker.

### REQ-261 Queue admission (v2 Should, G5)
- The v2 flag `RELAY_QUEUE_ADMISSION` (refused under `graded`, on by default under `production`) bounds the backlog. A manual trigger, a webhook, a re-run or a recovery (REQ-581) that would start a new run is refused while the workspace has `RELAY_MAX_READY_JOBS` (default 10,000, 1 to 1,000,000) or more `ready` and due jobs, that is, jobs waiting for a worker (D-400).
- The refusal is 503 `queue_full` "N or more runs are already waiting for a worker; retry later" with `Retry-After: 30`. It starts no run, writes no audit row and claims no Idempotency-Key, and `relay_queue_full_total{trigger_type}` counts it.
- Parked runs (approvals, delays), leased runs and runs not yet due are not backlog. The count reads at most the cap's worth of the partial ready index.
- The check comes after the applicable workflow, secret, signature and recovery eligibility checks, so a client error still answers first. An Idempotency-Key or webhook-id replay returns its earlier run at any depth, as does a confirmed recovery retry with an existing child. A scheduled fire is never refused. A bulk re-run item refused this way is tried again later, like a transient failure, before it is recorded as failed.
- Under `RELAY_PROFILE=graded`, or with the flag off, nothing changes: no count, no refusal, no new metric. The error catalogue's `queue_full` line appears in every profile's document.

### REQ-385 Intake hold (v2 Should, G5, GR)
Decisions D-1699 (design) and D-1760 (SQL and lock sign-off). Behind `RELAY_INTAKE_HOLD` (api only, production off by default, refused under graded).
- `PUT /workflows/{id}/intake-hold` with `{reason?}` (1 to 200 characters; scope workflows:write, session role editor) holds the workflow's intake and answers `{held, held_at, held_by, reason, runs_held}`. Runs already queued that never started (job `ready`, never claimed) are parked; `runs_held` counts them. A second PUT keeps the first hold and parks any run queued since.
- While held, every trigger still answers as before (202 with a run id), but the new run's job is inserted `parked` with `intake_held_at` set, so no worker claims it. Runs that already started go on: their delays, retries, approvals and reclaims are untouched.
- A held workflow refuses a manual trigger, webhook, re-run (bulk included) or recovery with 503 `queue_full` "this workflow is on hold with N or more runs waiting" and `Retry-After: 300` once `RELAY_MAX_HELD_RUNS` (default 10,000, 1 to 1,000,000) of its runs wait. A schedule occurrence, a failure handler and a sub-workflow child are never refused; they wait held. A refusal commits nothing.
- `DELETE /workflows/{id}/intake-hold` (workflows:write) removes the hold and returns every held run to the queue in its original order (oldest `run_at` first, `run_at` kept), in batches of 1,000 per transaction; it answers `{held: false, runs_released}`. It also releases held runs left without a hold (a release that crashed between batches), and is 404 only when there is neither a hold nor a held run.
- `GET /workflows/{id}/intake-hold` (workflows:read) answers the hold, or nulls, with every run waiting on it counted up to `RELAY_MAX_HELD_RUNS`.
- A held run's queue TTL (REQ-234) is paused, and starts again in full at release. Cancelling a held run ends it as usual.
- Placing and releasing are audited (`workflows`/`intake_held` with `runs_held` and the reason, `intake_released`).
- Every enqueue takes KEY SHARE on the workflow row before it reads the hold; placing and releasing take FOR UPDATE on it first. A run is therefore either queued before the hold (and parked by it) or gated after it (and inserted parked). The claim statements are unchanged.
- With the flag off in production, the api refuses to start while any hold or held run exists. An unknown workflow is 404. Without the flag, or under graded, the routes don't exist and the trigger path, job insert and queue TTL statements are v1's.

### REQ-267 Run retention per workspace (v2 Must, G5, GR)
- Built in two parts: a workspace's run retention and the batched purge (D-328), then erasure by run and by subject (D-329).
- The v2 flag `RELAY_RETENTION` (refused under `graded`, on by default under `production`) adds `GET` and `PUT /settings/retention`, `{ "run_retention_days": <1 to 3650> | null }`. Null, the default, keeps every run, which is v1's rule (D-123). Only an admin or owner session, or the demo token, may read or set it; no API key can, whatever its scopes (action `data:manage`). A body out of range, not an integer or with another field is 400. Without a purge login (below), a number is refused with 409 `retention_unavailable`, since it would never be applied; null is still accepted. Each `PUT` appends a `data`/`retention_changed` audit row with the value before and after.
- With a retention set, the api deletes the workspace's finished runs (`succeeded`, `failed` or `cancelled`) whose `finished_at` is older than that many days, oldest first, every `RELAY_PURGE_EVERY_SECONDS` (default 3600), at most `RELAY_PURGE_BATCH` (default 500) per transaction, up to 20 batches a pass. Each run's steps, approvals, job row and trigger idempotency keys go with it by cascade; a re-run of it keeps its own history and loses only the link (`rerun_of` set to null).
- Each batch locks the job rows first, then the runs, both `FOR UPDATE SKIP LOCKED` (the D-067 order), and checks the terminal status again under the run's lock. A run that a worker, a cancel or a bulk action holds is left for a later pass, never waited on. So is a run with a live re-run, checked again after the lock (a re-run holds its original until it commits), and a run with a change feed event that a consumer hasn't passed yet (REQ-235), so no webhook or stream describes a run that is gone.
- The purge connects as the `relay_purge` role (REQ-218), through `DATABASE_PURGE_URL`, a login in that role. There is no fallback to `DATABASE_URL`: without the purge login no job runs and the api logs an error at start. The api's own role still deletes no run. Two owner functions take the row locks and read the outbox for it, so the purge role needs no UPDATE and no outbox grant.
- Each batch that deleted runs appends a `data`/`purge_batch` audit row (actor `system`) with the retention, the count deleted and the count held. Audit events are never deleted by run retention; they keep their own rule, whole sealed monthly partitions (REQ-215b). `relay_runs_purged_total` counts deleted runs.
- Migration `0028_retention.sql` adds `workspace_retention` (row-level security as REQ-219), the index `runs_finished_idx` and the two functions.
- Erasure, under the same flag, for owners and admins only (never an API key): `POST /runs/{runId}/erase` with `{"confirm": true}` deletes one finished run now, whatever the retention or unread change feed events, and answers 200 `{run_id, erased: true}`. A live run is 409 `run_not_finished`; a run another transaction holds, or with a live re-run, is 503 `database_busy` with `Retry-After: 5`. `POST /data/erasure` with `{"subject": "<3 to 320 characters, no quotes, backslashes or control characters>", "confirm": true}` deletes, one batch (`RELAY_PURGE_BATCH`) per call, the finished runs whose stored data mentions the subject, matched case-insensitively as a substring of the run's input and error, each step's resolved input, output, error and attempts, and each approval's message and comment. It answers `{erased, held, live, more}`; the caller repeats until `more` is false and `held` and `live` are 0. Both delete as the purge role, so both answer 409 `retention_unavailable` without a purge login. Each writes a `data` audit row after the delete: `run_erased` with the run and workflow ids, `subject_erased` with the counts only, never the subject.
- Under `RELAY_PROFILE=graded`, or with the flag off, nothing changes: no route, no job, no new metric, and the graded OpenAPI document is v1's.

### REQ-596 Prism-lite retention purge (v2 Must, G5)
- The REQ-267 job purges Prism-lite's terminal reservations 24 hours after settlement, release or expiry and drops rate rows older than 24 hours. A workspace retention setting also purges request logs older than that many days. Prism belongs to the default workspace, including requests without an authenticated key.
- Each table is processed oldest first in bounded batches using `FOR UPDATE SKIP LOCKED`. A held reservation and the monthly usage ledger survive every purge. Admission still counts requests by calendar minute.
- Integration tests hold a row lock during a purge, verify the request and rate cutoffs, and settle a surviving hold against the reconciled totals.

### REQ-597 Dedicated Prism-lite database role (v2 Must, G5)
- The gateway connects as `prism_gateway`, with table grants limited to the `prism` schema. The migration owner controls the schema, purge function and its dependencies so Relay can safely invoke it as `relay_purge`. The gateway verifies the role and its connection limit at startup. It cannot read Relay runs or steps.
- The login's PostgreSQL `CONNECTION LIMIT` is 10 across gateway instances, matching the pool maximum. The end-to-end test fills the pool's server-side allowance, verifies that PostgreSQL rejects another login, and completes a run through the api and worker while the Prism connections stay open.
- The migration creates the role as `NOLOGIN`. Operators enable the login with deployment credentials, and precreate it on managed databases where the migrator has no `CREATEROLE`. The migration warns when the operator must finish provisioning.

### REQ-274 Tracing: OTLP export config, database spans, traceparent on outbound calls (v2 Should, G5)
- Export config: besides `OTEL_ENABLED` and `OTEL_EXPORTER_OTLP_ENDPOINT`, the api and worker read `OTEL_EXPORTER_OTLP_HEADERS` (a hosted backend's auth, `name=value` pairs, comma separated, values percent-encoded), `OTEL_EXPORTER_OTLP_TIMEOUT` (1,000 to 60,000 ms per export, default 10,000), `OTEL_TRACES_SAMPLER` (`always_on`, `always_off`, `traceidratio`, `parentbased_always_on` (default), `parentbased_always_off`, `parentbased_traceidratio`), `OTEL_TRACES_SAMPLER_ARG` (0 to 1, only with a ratio sampler) and `OTEL_RESOURCE_ATTRIBUTES` (same pair format). Each is checked at start, tracing on or off, an empty value counting as unset: a bad value (an unknown sampler, a malformed list, a header value Node can't send, a resource entry the SDK would drop) stops the process naming the variable and never quoting the value, where the SDK alone would log nothing and fall back to a default (D-330). The headers go on every export request and are never logged.
- Database spans: with tracing on, every statement run under a live span (a request, a claim's work after the claim, an attempt) is a client span under it, named `<operation> <table>` (`SELECT runs`, `COMMIT`), with `db.system.name`, `db.operation.name` and `db.collection.name`. Never the SQL text or a parameter. A failed statement records its SQLSTATE as `db.response.status_code` and `error.type`, never the message. A statement with no live span, such as the worker's idle poll or the event stream's shared tail, opens no span (D-331).
- Outbound calls: every HTTP call made inside a span, `http_request` and `notify` through the SSRF guard and the model call alike, carries the W3C `traceparent` of its client span (the undici instrumentation, D-122). The run-level `X-Relay-Trace-Id` header to the gateway goes out only with `RELAY_AI_GATEWAY` on (REQ-419 part one, D-811); gateway spans stay REQ-425's.
- Tracing stays off by default, and off it changes nothing: no wrapper around the database, no header, no span. Graded behaviour is unchanged.

### REQ-428 Carry the output schema through the AI port (v2 Must, G6, GR)
- `AiRequest` has an optional `outputSchema`. The `ai` node sets it to its `output_schema` on the first call and on the repair call.
- With `RELAY_AI_STRUCTURED_OUTPUT` on, the OpenAI-compatible provider sends it as `response_format: {type: "json_schema", json_schema: {name: "relay_output", schema, strict}}`. `strict` is decided fail-closed: true only for an object root (not `anyOf`) that uses only the keywords strict mode documents, where every node has a type and every object sets `additionalProperties: false` and requires all its properties. Any other schema, the triage seed's included (its `maxLength`), goes out unchanged with `strict: false` (D-591).
- With the flag off, or on a request with no schema (the NL compiler), the request body is byte for byte v1's. A test records the hash of the triage seed's body from the v1 provider and pins it.
- `RELAY_AI_STRUCTURED_OUTPUT` is a v2 flag read by the worker: refused under `graded`, off by default under `production`, and refused at startup unless `AI_PROVIDER=direct`, because Prism-lite answers 400 to fields it doesn't budget for and the mock LLM ignores them.
- Validation doesn't change: Ajv still checks every reply and the one-repair rule still applies, so a provider that ignores `response_format` behaves as before.

### REQ-288 Real-model path through OpenRouter (v2 Should, G6)
- The direct OpenAI-compatible provider reaches OpenRouter at `https://openrouter.ai/api/v1` with no code change beyond config.
- `AI_PROVIDER_ROUTING` (a JSON object, checked strictly against OpenRouter's `only`, `order`, `ignore`, `allow_fallbacks`, `require_parameters`, `data_collection` and `zdr`), `AI_REASONING_EFFORT` (`none` to `max`) and `AI_SEED` are sent as `provider`, `reasoning_effort` and `seed` only when set. Unset or blank, the body is unchanged; set with any `AI_PROVIDER` but `direct`, or routing with a base URL other than `openrouter.ai`, the worker refuses to start naming the variable.
- With `AI_PROVIDER=direct`, `AI_MODEL` may not be `openrouter/auto`, a `~` alias or a `:free`, `:nitro` or `:floor` variant, as it already may not be a `-latest` alias.
- A 200 whose body is only `{"error": {...}}` fails the call as `upstream_http` with that numeric code as its status, classed like any HTTP status (502 and 429 transient, 400 permanent) and transient when the code isn't a number, instead of `upstream_invalid_response`.
- The upstream `provider` and `usage.cost` of a reply are copied to the call's `meta` as `upstream_provider` and `usage_cost_usd`, which the trace keeps (feeds REQ-281).
- Built and tested against recorded OpenRouter shapes; no test calls OpenRouter, and the graded profile is unchanged (D-592).

### REQ-289 Per-node model choice from an allowlist (v2 Could, G6, size S)
Dependency REQ-288. Decisions D-1505 and D-1506. The workflow definition doesn't change (ADR-0006): the choice is worker provider config.
- Behind the worker flag `RELAY_AI_NODE_MODELS`: refused under `graded`, off by default under `production`. With it off, `AI_MODEL_ALLOWLIST` or `AI_NODE_MODELS` set refuses start naming the variable, and every call asks for `AI_MODEL` as before.
- `AI_NODE_MODELS` is a JSON object from `workflow_id/node_id` to a model; `AI_MODEL_ALLOWLIST` is a comma-separated list of models, and `AI_MODEL` is always allowed. With the flag on the allowlist is required, a malformed map or key refuses start, and a node mapped to a model off the allowlist refuses start naming the node.
- With `AI_PROVIDER=direct`, each allowed model meets `AI_MODEL`'s bar: no `-latest` alias, `openrouter/auto`, `~` alias or `:free`, `:nitro` or `:floor` variant.
- An `ai` step, and every model turn of an `agent` node (REQ-286), of a mapped node asks for its model on both the first and the repair call and records it as `modelRequested`; a node with no entry, or the same node id in another workflow, asks for `AI_MODEL`. Without the flag the request is byte for byte the same as before.
- A run pins its workflow's choices at its first claim (`runs.ai_node_models`, migration 0086) when the run has an `ai` or `agent` node and keeps them: a retry, a reclaim and every later step of the run ask for the pinned model even if the map changed in a redeploy (ADR-0006). The pin is written in a fenced transaction of its own, and the first pin sticks. With the flag off nothing is pinned and a pin left on a run is ignored.
- Fail closed at run time too: a pinned model the allowlist no longer has fails the step `ai_model_not_allowed` (permanent) before any budget hold or call, and an `ai` or `agent` step without its run's pin is a wiring bug, never a silent fallback.
- With `RELAY_AI_BUDGETS` on, the step's hold (an `ai` step or an agent turn) is priced at the node's model, and the cost ledger books the model each call asked for at that model's price.

### REQ-281 Cost ledger and spend roll-ups (v2 Should, G6, size M)

Dependencies REQ-280 and REQ-288. Decisions D-1349 onward. Built in two parts: the ledger and price table, then the spend roll-ups. Budgets that stop a call, with their reserve-then-settle, limits and alerts, are REQ-417's, which reads this ledger.

Part one, the ledger and the versioned price table (D-1349):

- With `RELAY_COST_LEDGER` on (production only, off by default, refused under graded), the worker books every model call an AI step makes in `ai_cost_ledger`: workspace, workflow, run, `step_seq`, attempt, call (1, or 2 for the repair), node, the model asked for and the one that answered, prompt and completion tokens, and the cost in micro-dollars. A failed step's calls are booked too.
- The rows are written in the step's result checkpoint, after its fence, in the same transaction that adds the tokens to the run, so the tokens a run adds and the ledger's tokens for that run never disagree and a lost lease books nothing. A recovered run starts with its source's `ai_tokens_used` (REQ-581) but books only its own calls, so a run's ledger matches its tokens summed over its `recovery_of` chain. A call already on the books is never booked twice.
- The cost is the provider's when it reports one: Prism-lite's `x-prism-cost-usd` (what the gateway charged, zero on a cache hit), else OpenRouter's `usage.cost`, as plain decimals under $10,000, rounded up to a micro-dollar. Anything else is not trusted, and the call is priced from `ai_prices` instead: the newest price already in force for the model that answered, else for the one asked for, rounded up. A model with no price is booked `unpriced` with no cost. Each row says which (`provider`, `price_table`, `unpriced`) and, for the table, which price row.
- `ai_prices` is versioned: a price is never changed, a new one is a new row with a later `effective_from`. It ships with the pinned `gpt-6-luna` under both ids (D-590) and the local mock model at zero. Only the database owner writes it; the api and workers read it.
- The ledger is append-only (workers insert, nothing updates or deletes) and has no foreign key to `runs`, so spend stays on the books after retention deletes a run. The api can read only its own workspace's rows.
- With the flag off, the worker writes nothing new, and the graded profile is unchanged.

Part two, spend roll-ups (D-1351):

- With `RELAY_COST_LEDGER` on (production only), `GET /stats/ai-spend` sums the workspace's booked calls created in `[from, to)`, the same window as `/stats/workflows` (default the 24 hours before now, at most 31 days): calls, prompt and completion tokens, cost in micro-dollars as a string of digits (so a large sum never rounds), and how many calls were unpriced. It answers the total, per workflow and per run, the dearest first, at most 100 workflows and 100 runs.
- All three levels come from one statement, so the workflows sum to the total and a workflow's runs sum to that workflow whenever neither list is cut. `workflowId` or `runId` narrows all three. An empty window answers zeros.
- It needs `runs:read`: a viewer sees usage. Another workspace's rows are never counted. A window over 31 days, a `to` not after `from`, or a malformed `runId` is 400 `invalid_request`.
- With the flag off, and always under graded, the route is 404 and the graded OpenAPI document is unchanged.

### REQ-273 SLOs, alerts, dashboards, log shipping and retention (v2 Must, G5)
- Three SLOs over 30 days: availability (the api's metrics endpoint answers 99.5% of scrapes), request errors (99.5% of api requests answer without a 5xx) and schedule-to-start (95% of claims within 2 s of the job being due). Their SLIs are Prometheus recording rules over 5 minutes, 30 minutes, 1 hour, 6 hours, 3 days and 30 days, built only from metrics the api and worker define (REQ-209); the health and readiness probes aren't requests, and an idle queue counts as 0 bad, never 100% (D-332).
- Each SLO has multi-window burn-rate alerts: a page at 14.4x the budget over 1 hour (and 5 minutes), a page at 6x over 6 hours (and 30 minutes), and a ticket at 1x over 3 days (and 6 hours), held 2 minutes, 15 minutes and 1 hour. The cause alerts SAD section 12 designed are deployed beside them, with `RelayApiDown`, `RelayNoWorkers` and `RelayDatabasePoolWaiting`; every alert carries `severity` and names its RUNBOOK section. Prometheus sends them to Alertmanager, which groups them by alert and SLO, routes `page` and `ticket` to their own receivers, inhibits a ticket while its SLO pages and the api's SLO burns while `RelayApiDown` fires; the receivers have no integration until an operator adds one, with its secret in a mounted file. The availability alerts need most of their long window scraped, so a cold start doesn't page. promtool unit tests prove that every burn alert and cause alert fires and stays quiet as designed (`pnpm obs:check`).
- Provisioned: a compose `observability` profile, off by default, runs Prometheus (35 days of metrics, scraping the api and every worker replica once the api is healthy), Alertmanager on 127.0.0.1:9093 (one instance), Grafana on 127.0.0.1:3000 with the datasources and a "Relay overview" dashboard provisioned read-only, Loki, and Grafana Alloy. Every image is pinned by digest, no port is published beyond loopback, and every service drops its capabilities. Grafana refuses to start without an admin password.
- Log shipping and retention: Alloy reads this compose project's containers through the Docker socket and pushes their stdout to Loki, labelled by compose service and, for Relay's lines, `service` and `level`, with `run_id` and `trace_id` left in the line. Loki deletes lines after 7 days. Docker's json-file cap (30 MB a service) stays for every service.
- Graded is unchanged: the profile isn't started by the gate, the core services and their env don't change, and no code changed.

### REQ-270 Deployment: probes, drain, migrate job, pinned images, failover, PgBouncer, Helm and KEDA (v2 Should, G5)
- Part one (D-414). Liveness (`/health` on the api and the worker's metrics listener), readiness (the api's `/ready`, 503 while draining), the SIGTERM drain and the one-shot `migrate` step are the probes and pre-start job an orchestrator maps onto; every third-party image and Dockerfile base is pinned by tag and digest.
- Every leased job update (fence, heartbeat, release, releaseAfterError, finish, park) matches the lease owner as well as its version, so a worker process whose claim a failover lost can't write once another process claims the run at the same version: its next leased write fails with a lost lease and leaves the row unchanged.
- The RUNBOOK covers Postgres failover (synchronous replication required and asynchronous failover unsupported, what each lost commit means, a `DATABASE_URL` that follows the primary, fencing the old primary, what a switch looks like) and PgBouncer (transaction mode, `migrate` bypassing it, timeouts on login roles).
- Part two (D-415): a Helm chart, `deploy/helm/relay`, as the second deploy target. The api has liveness `/health`, readiness `/ready` and a startup probe; the worker has liveness `/health` on its metrics port and no readiness; grace periods outlast each drain; the migrate step is a pre-install and pre-upgrade hook Job on the namespace's default ServiceAccount; the worker's pool is `concurrency + 1` unless set; an image with a digest is pulled by digest and a malformed digest refuses to render; every pod runs non-root with a read-only root filesystem and no capabilities; the chart creates no Secret, and a missing one refuses to render.
- With `keda.enabled`, a KEDA ScaledObject scales workers on the jobs they hold plus the jobs due to be claimed (with priority credit), one replica per `worker.concurrency` by default, never below one worker, with scale-in held by the HPA's stabilization window. `pnpm helm:check` lints and renders the chart, validates it against the Kubernetes and KEDA schemas, and checks these rules.

### REQ-640 Queue and scaling ADR (v2 Must, G5)
- [ADR-0008](../docs/adr/0008-queue-and-scaling.md) records why Postgres stays the job queue, including the `SELECT ... FOR UPDATE SKIP LOCKED` claim, heartbeats and fencing by `lease_version` and owner.
- It explains how the `{run_id}:{step_seq}` key and step result are committed in fenced checkpoints and why a broker queue would need an outbox, consumer dedupe and fencing outside the broker.
- It compares CPU-based HPA with queue-depth scaling and links the existing KEDA ScaledObject (REQ-270, D-415), which counts due and leased jobs.
- It keeps `LISTEN`/`NOTIFY` as the wake-up, with polling as the fallback.
- It limits RabbitMQ to a possible outbox-fed EventBus adapter for job-ready signals or fan-out, with workers still claiming from Postgres when messages are lost or repeated.
- It explains why Kafka 4.2 share groups cannot handle parked or delayed runs without a separate scheduler.
- It records that neither a RabbitMQ adapter nor Kafka is part of this decision's implementation.
- It names the thresholds that reopen the decision: the due backlog still growing with workers at `maxReplicas`, claim p95 over 20 ms, primary CPU over 70%, connections over 80% of `max_connections`, autovacuum falling behind on `jobs`, or other services needing event fan-out.
- It gives the order to try before replacing the queue: PgBouncer in transaction mode as documented in the RUNBOOK, batch claims, a read replica for reads, a bigger primary, partitioned jobs, then sharding by workspace.
- It takes all measured numbers from `docs/CAPACITY.md` and `EXPERIMENTS.md` (E-012 and E-013).

### REQ-641 Scale-determinism drill (v2 Must, G5)
- `pnpm drill:scale` runs the same seeded pack workload on one worker and while local Compose scales workers 1 → 3 → 10 → 1. The seed selects a live SIGKILL target and a live SIGTERM target. The other replicas drain before scale-down.
- Every run succeeds and the pack's `duplication_check.py` exits 0. The SHA-256 hashes of the executed side effects match after projecting generated run IDs to seed input positions, sorting by the resulting idempotency keys and excluding timestamps and generated IDs.
- The SIGKILL produces an expiry reclaim. Every drained worker exits cleanly and relinquishes its leases before workers restart. The drain wave shows a lease returned to the ready queue and zero reclaims in the existing run counters.
- The command accepts seed and workload size flags, prints one result line and exits 1 on failure. REQ-262 covers the fixed two-api, three-worker setup and REQ-588 covers throughput.

### REQ-642 Helm guards for scaling (v2 Should, G5)
- `postgres.maxConnections` defaults to 100 and must match the server's `max_connections` minus `superuser_reserved_connections`.
- The connection guard uses `keda.maxReplicas` when KEDA is enabled and `worker.replicas` otherwise. It counts each worker's pool (`worker.poolMax`, or `worker.concurrency + 1`) plus one LISTEN connection, and each api replica's pool (`api.env.DATABASE_POOL_MAX`, default 10).
- A null `api.replicas` or, with KEDA disabled, a null `worker.replicas` counts as one replica, matching the Kubernetes default. An explicit zero counts as zero.
- Overrides for `api.env.DATABASE_POOL_MAX` and `worker.env.WORKER_DRAIN_MS` must be literal non-negative whole numbers. Helm refuses to render any other override and names the offending setting.
- Helm refuses to render when the calculated connections exceed `postgres.maxConnections`. The error gives both counts and names settings to adjust.
- Helm refuses to render when `worker.terminationGracePeriodSeconds` is at or below `worker.env.WORKER_DRAIN_MS` (default 30000) converted to seconds plus 5 s. The error gives the grace period and drain interval.

### REQ-643 Due-work gauge and saturation alert (v2 Should, G5)
- The worker exposes `relay_jobs_due_or_leased` as a gauge whose help names the KEDA query.
- The gauge refreshes on every scrape alongside `relay_queue_depth`.
- A count error is logged and the scrape omits that sample.
- The repository and KEDA PostgreSQL trigger use the same predicate and cap of 100,000 jobs.
- The count includes every leased job and every ready job due on the database clock after restoring its priority credit.
- `RelayWorkersSaturated` fires after 15 minutes with Deployment replicas equal to the KEDA HPA maximum and a positive 15-minute derivative of the due-work gauge for that Deployment.
- `keda.prometheusRule.enabled` defaults to false and enables the saturation PrometheusRule when KEDA is on.
- `keda.trigger` defaults to `postgresql`, preserving the existing rendered PostgreSQL trigger.
- `keda.trigger=prometheus` scales on the maximum gauge sample across the release's workers at the existing jobs-per-replica threshold.
- With the Prometheus trigger enabled, Helm refuses to render without `keda.prometheus.serverAddress`.
- The runbook's Workers saturated entry names raising `keda.maxReplicas` within the REQ-642 connection budget as the first fix and links the ADR-0008 scale ladder.

### REQ-644 jobs table hygiene (v2 Should, G5)
- The leased-jobs partial index supports the reclaim probe's `run_at` bound without indexing heartbeat columns. Reclaim still takes the oldest lockable expired lease before due ready work.
- Migration 0037 supports prebuilding the index concurrently before deployment, drops the old expiry index, and sets `fillfactor = 70` and `autovacuum_vacuum_scale_factor = 0.01` on `jobs`.
- The migration-managed app roles set `idle_in_transaction_session_timeout = '30s'`. The runbook explains how to apply that default to deployment login roles.
- An integration test renews a lease and verifies that the `jobs` HOT update counter increases.
- Record when finished jobs leave the table and propose a follow-up if they remain after completion.
- Compare dead tuples, the HOT update ratio, and claim statement p95 before and after the migration using the REQ-275 load scenario in EXPERIMENTS.md.

### REQ-645 Wake-up jitter and batch claim (v2 Could, G5)
- The worker accepts `RELAY_WAKE_JITTER_MS` as an integer from 0 to 50 and `RELAY_CLAIM_BATCH` as an integer from 1 to `WORKER_CONCURRENCY`. The defaults are 0 and 1, which keep immediate NOTIFY wake-ups and single-job claims while E-017 measures the effect.
- An enabled NOTIFY wake waits for a random delay up to the configured maximum. Polling, slot release, and claim-error backoff keep their existing timing.
- With batching enabled, the worker claims at most the batch size or the number of free slots, whichever is lower. One job query fills from expired leases in expiry order, then from due ready jobs in `run_at` order, using `FOR UPDATE OF j SKIP LOCKED` and the same job eligibility as the single claim.
- Each job gets its own lease and fencing version. The same transaction updates runs in run id order after locking the jobs and increments the reclaim count only for expired leases. The worker checks the reclaim cap for every claimed job before starting its handler.
- Tests cover the NOTIFY delay, the slot limit, claim ordering, disjoint concurrent batches, independent fencing, and the single-claim choice at a limit of one.

### REQ-646 Hand the lease back after a checkpoint fails on a database error (v2 Must, G5)
- A checkpoint that fails on a database error is never repeated, since its COMMIT may have landed, and is not counted as a poison run.
- After the heartbeat stops, the worker hands the lease back in one fenced transaction that starts with the `lease_version` and owner fence on `jobs`, bumps `runs.reclaim_count`, writes `database_failure: …` to `jobs.last_error` and makes the job due after the reclaim backoff. The reclaim cap still ends a run whose checkpoint fails every time.
- While the database is still down the release is retried, each attempt in a new transaction, waiting 100 ms and doubling to 2 s, for about one lease from the failure or until the worker stops. Then the lease lapses as before. An error that isn't a database failure ends the attempt at once.
- If the failed COMMIT landed and ended or released the lease, the fence matches no row and nothing changes. A resumed run re-sends an open `dispatching` row with its persisted key, and its next successful checkpoint clears `jobs.last_error`.

### REQ-575 Faster takeover after a crash (v2 Must, G5)
Decisions D-1691 and D-1692, measured in E-026.
- With `WORKER_LEASE_MS` unset, the worker holds leases for 20 s under the graded profile and 10 s under production. An unset `WORKER_HEARTBEAT_MS` is a quarter of the lease in force. Either variable still overrides, and config refuses a heartbeat that isn't below half the lease in force.
- `pnpm drill:takeover` runs on a core compose stack. For each lease and heartbeat pair it kills a worker with SIGKILL during a send and times the kill to the run's next claim, then runs batches with no kill, unthrottled and with the workers and Postgres CPU-capped, and reports reclaims split into database-failure hand-backs and leases that lapsed under a live worker, plus `jobs` updates per run and the HOT ratio. It ends with `duplication_check.py`.
- Heartbeats start on a fixed cadence from the claim, a tick that finds a beat still queued or running skips, and each beat's transaction gives up after one interval (`statement_timeout` and `lock_timeout` set locally, D-1692), so one hung beat can't use up the lease.
- E-026 records takeover time and reclaims for 20 s, 10 s and 6 s leases before the production default changes; graded's numbers and its drills don't change.

### REQ-650 Layer rows block upward imports in every layered app (v2 Should, G14)
Decision D-1310. Follows the 2026-12-05 standards audit.
- In each layered app (api, worker, Prism-lite, TrustDesk), lint rejects an import from a layer above the file's own, types included: controllers from routes; services from routes, controllers or the runner; repositories from those or services; clients and data files from repositories or above; the domain from any layer or `lib/`.
- `lib/` imports no layer and no data source or client by value (`@relay/db`, fastify, pg, kysely, undici, and `@relay/clients` apart from its pure crypto exports `sign`, `signingKey`, `totpAad` and `KeyUnavailableError` and the AI gateway's zod wire schemas, D-1720), and no `adapters/` file by value; types are allowed.
- Files that broke a row when it landed are listed in `LAYER_BASELINE` in `eslint.config.js`, each with the row it may still break and its audit finding. A test fails when an entry no longer breaks its row, and another caps the list, so it only shrinks; the cap is zero since D-1720.
- In the console (D-1315), only the data layer imports `src/api/` by value: `src/api/`, `src/hooks/`, any `use-*.ts` hook file, the app shell in `src/app/` and `main.tsx`. Pages, components, the builder and the simulator reach the api through a hook; they may still import `ApiError` and types from `src/api/`, and components may call hooks.
- The console imports the contract's index by type only, and may import its browser entry points (`@relay/contract/<entry>`, Zod Mini or plain TypeScript) by value with no inline lint disable (D-1316). Any other contract subpath fails lint.
- Routes, controllers and services take an `adapters/` file as a type only; `main.ts` and the wiring build adapters (D-1720). `LAYER_BASELINE` is empty and capped at zero, so every file meets every row (D-1720).

### REQ-651 Comment rules checked on every lint run (v2 Should, G14)
Decision D-1311. Follows the 2026-12-05 standards audit.
- `pnpm lint` runs `scripts/comment-check.mjs` over the tracked sources in `apps`, `packages`, `scripts`, `examples` and `test`, and fails on a banner or divider comment, a comment that opens with "This function" (or method, class, file and the like), a FIXME, XXX or HACK, and a TODO that isn't written `TODO(REQ-nnn): why` or `TODO(D-nnn): why`.
- It reads comments from the parse, so text in strings, template literals and regular expressions never counts. Lint directives are skipped, and test fixtures and generated files are left out.
- The reviewer checklist (PLAYBOOK) lists the standards sections a script can't judge, by number.

### REQ-375 `relay doctor` and System health (v2 Should, G5)
Decisions D-1262 onward. The console's System health page is REQ-433's, which reads the same route.

- Under `RELAY_PROFILE=production` the api serves `GET /ops/health`; under graded it is 404 and the graded OpenAPI document is unchanged. It needs a new action, `health:read`: owner or admin, or an API key with `settings:manage`; the demo token keeps its v1 reach. No credential is 401.
- The answer is `{status, checked_at, checks[]}`, each check `{name, status, summary, details}` with status `ok`, `warn`, `fail` or `off`, and the top status the worst of them (`off` counts as `ok`). Checks, in order:
  - `clock`: the database clock (`clock_timestamp()`) against the api host's clock, measured at the midpoint of the query. Within 1 s is `ok`, within 5 s `warn`, more `fail`, since leases and retries are timed on the database clock and logs on the host's.
  - `leases`: jobs leased now, leases expired and not yet reclaimed with the oldest one's age, and live jobs (ready or leased) whose run was reclaimed at least once. An expired lease older than 60 s is `warn`: no worker is reclaiming.
  - `queue`: jobs due now. Due work with no live worker is `fail`.
  - `retention`: `off` without `RELAY_RETENTION` or with no retention set; otherwise the workspace's finished runs past their retention, counted up to 10,000. A backlog over ten purge batches is `warn`.
  - `migrations`: migrations bundled with this api and not applied are `fail`; applied migrations this api doesn't know (the database is newer) are `warn`.
  - `workers`: live workers (announced within 60 s, REQ-223b) with their versions and feature sets. None is `warn`; more than one version or feature set is `warn` (a rolling deploy in progress, or one stuck); a lease holder with no presence row is `warn` (a worker from before the guard).
- Instance-wide numbers come from one owner function, `relay_health_snapshot`, which returns counts, worker rows and migration names only, so the api role gets no new table grant. The retention count reads the api's own workspace under its usual row security.
- `relay doctor` prints each check on one line and exits 0 when the top status is `ok` or `warn`, 1 on `fail`; `--strict` exits 1 on `warn` too, and `--json` prints the answer as it came. A refused or unreachable api exits as other commands do.
- `node scripts/release-notes.mjs --gate-log <file>` prints release notes from `CHANGELOG.md` `[Unreleased]` and a saved `pnpm gate:graded` log: the drill lines with their duplicate counts and the commit. It refuses (exit 1) when the log has no `gate:graded passed`, when a drill line is missing or when any duplicate count is above 0.

### REQ-377 OTel GenAI attributes (v2 Could, G5, size S)
Dependency REQ-274. Decision D-1820. Follows the OpenTelemetry GenAI client span conventions (development status, now kept in their own repository), so a tracing backend that knows them reads Relay's model calls without a mapping.
- With tracing on, every worker model call's `ai.complete` client span carries `gen_ai.operation.name` (`chat`), `gen_ai.provider.name`, `gen_ai.request.model` (the route name for a routed call, REQ-416), `gen_ai.request.temperature`, `gen_ai.request.max_tokens`, `gen_ai.output.type` `json` when the call sends an output schema, Relay's `relay.ai.call_phase` (`first` or `repair`) when set, and `server.address` and `server.port` from `AI_BASE_URL`. A reply adds `gen_ai.response.model`, `gen_ai.response.finish_reasons` and the input and output token counts. A failed call keeps its request attributes and the error's class only.
- `gen_ai.provider.name` is `openai` for `AI_PROVIDER=direct` (the wire format it speaks) and Relay's own `relay.prism`, `relay.mock` or `relay.recorded` otherwise; a recorded replay names no server, since it calls none.
- The span keeps its name, `ai.complete`, rather than the conventions' `chat <model>`, so existing trace queries and the step's span tree keep working.
- Content capture is opt-in through `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true`, the switch the GenAI instrumentations use. It needs `OTEL_ENABLED=true` and is refused under the graded profile; either refusal stops the worker naming the variable. With it on, the span adds `gen_ai.system_instructions`, `gen_ai.input.messages` and `gen_ai.output.messages` as JSON strings in the conventions' shapes, each message's text cut to 8,192 code points with a `…[cut]` mark. With it off, the default, no prompt or answer text is on any span, as before.
- Tracing off changes nothing: no span, no attribute.

### REQ-433 Overview and system health (v2 Must, G9)

Decisions D-1188 onward. Built in two parts: part one shows the instance and REQ-375's checks in the console; part two records backups and shows the last one.

Part one, the System health panel (D-1188):

- `GET /ops/health` (REQ-375) also answers `instance`: `version` (`RELAY_VERSION` as the deployment set it: 1 to 64 letters, digits, dots, dashes, plus signs or underscores, starting with a letter or digit, else the api refuses to start; null when unset), `profile`, `started_at` and `uptime_seconds` of the answering api process (uptime from the process's monotonic clock), `secrets_kek` (`env`, `file` or `off`, never the key) and `previous_keks`, the count of older KEKs still accepted. The field is optional in the contract, so a client reads an api from before it. The graded OpenAPI document is unchanged.
- In production, Settings > Admin > System shows a Health panel to owners and admins: the overall status with its check time, the instance facts, each check with its status and summary (lease reclaims and queue depth among them), and the live workers with their versions and features. Under graded there is no panel and no call.
- A check that warns or fails links to the RUNBOOK section that fixes it; an `ok` or `off` check has no link. The last backup reads "not recorded" with a link to Backup and restore. With older KEKs still accepted, the panel says to remove `RELAY_SECRETS_KEK_PREVIOUS` after `secrets-rewrap`.
- A member who isn't an owner or admin sees the flags and a line saying health is for admins, and no health call is made. A 403 says the same; any other failure shows the api's error. The call never sends a stored bearer token.
- The panel reads once per visit and on "Check again", never polled or refetched on focus or reconnect, since each read counts jobs and leases in the database.
- An answer without `instance` shows the checks with the instance facts as unknown; a check name or status the console doesn't know is shown as sent, with no fix link.

Part two, the last backup (D-1633):

- Migration 0095 adds `backup_records` (`kind` `dump` or `pitr_base`, `finished_at` on the database clock, `bytes` over 0). It is instance-wide: no workspace, no row security, nothing granted to any Relay role. The api reads the newest row only through the owner function `relay_last_backup()`, which only `relay_api` may run.
- `pnpm db:backup` adds a `dump` row after the dump is written and checked, and `pnpm db:pitr base` adds a `pitr_base` row after the encrypted base and its checksum are in place, each with the file's size. A failed record only warns: the backup is kept and the script still succeeds.
- `GET /ops/health` adds a seventh check, `backup`, last in the list: `off` with no recorded backup, `ok` when the newest is at most 26 hours old on the database clock, and `warn` when it is older. Its details are `kind`, `finished_at`, `age_hours` and `bytes`, or `last_backup: null`.
- The Health panel's "Last backup" shows the newest backup's kind, time and size, and a stale one links to Backup and restore like any other warning. An api without the check, or with odd details, still reads "not recorded".

### REQ-277 Runtime upgrade to Node 26 LTS (v2 Should, G5)

Decision D-1707. Postgres stays where it is (16, the pgvector image): nothing in v2 needs `uuidv7()`, which is what Postgres 18 would add.

- `.node-version` and `engines.node` name the same exact Node 26 release, and `.npmrc` keeps `engine-strict=true`, so an install on another Node fails.
- Every app image (api, worker, Prism-lite, chaos, site, TrustDesk) builds and runs on one `node:<.node-version>-slim` base pinned by digest.
- Node 26 ships without Corepack. Each image build, and the relay-preview Action, installs one pinned Corepack from npm (`--ignore-scripts`) before enabling it, so pnpm still comes from `packageManager`.
- The relay-preview Action sets up the same Node release as `.node-version`; the CI jobs read `.node-version`.
- `@types/node` follows the runtime's major version.
- The full graded suite, the kill -9 drill and the two-worker drill pass on the new images with 0 duplicates.

## v2 G7a brand and design system

### REQ-300 Brand ADR: direction C "Instrument", name "Relay" permanent (v2 Must, G7a)
- ADR-0003 records direction C "Instrument" as the one brand for the console, builder, landing page and docs, and that the name stays "Relay" with no rename or qualifier.
- It states the promise "Every run finishes, and you can show how.", maps each part to the product fact that backs it, and names the personality (Steady, Accountable, Plain-spoken, Exact).
- It lists the claims Relay may make (effectively once, picks up where it stopped, won't send the same step twice only where the target honours the key, every approval is recorded, the AI only picks from options you set) and the ones it may not (exactly-once, never fails, 100% reliable, zero downtime, the AI is always right).
- It names the Simple-view mitigations for a technical-looking brand: no mono labels, ids, JSON, codes or dotted grid in the Simple view, plain status words, a friendlier illustration set and teaching empty states.
- It supersedes the brand study's recommendation of direction A and section 5 of the motion study.

### REQ-571 Redaction rules for AI step inputs (v2 Should, G6)
- A definition may carry an optional `redaction` block: `paths`, a list of template paths under `trigger.body` or `nodes.<id>.output` (`*` matches any one key or index), and `patterns`, any of `email`, `phone` and `card`. It is part of the definition, so each run masks with the snapshot it started on.
- When an `ai` step's prompt is rendered, a value at or under a listed path becomes `[masked]`, a listed path inside a referenced object is masked in place and the rest of the object keeps its shape, then the patterns replace matches inside every looked-up string with `[email]`, `[phone]` or `[card]`. The prompt's own text is never changed. Object keys are scanned like values; numbers are not (list their path). A card is masked only when 13 to 19 digits pass the Luhn check. A phone needs 10 to 15 digits, either `+` followed by digits or groups of at most four split by spaces, dashes or brackets, so ISO dates and timestamps, IP addresses, decimals and bare or five-digit-grouped ids stay. Each pattern runs in time linear in the text, whatever the payload.
- The masked prompt is what the step stores, what the provider receives on the first call and the repair, and what the trace shows. Other step types are not masked.
- Publish refuses a path that is not a path lookup, is outside `trigger.body` or a node output, names a node the workflow doesn't have (a `*` node id is refused too), more than 100 paths, and a pattern that isn't one of the three, as `invalid_redaction` (422). Any other key in the block is a 400.
- Under the production profile a workflow created without a `redaction` key, through `POST /workflows` or the first-run setup wizard, gets `{"patterns": ["email", "phone", "card"]}`; a block sent explicitly, even `{}`, is kept. An edit (`PUT` or a builder save) that leaves the key out keeps the stored block; `{}` clears it. Graded is unchanged: the seeds carry no block, so their prompts render as in v1; a `redaction` key on a graded create or edit is the 400 `invalid_request` v1 gave any unknown key (at `body.redaction`), and the graded OpenAPI document shows neither the field nor `invalid_redaction`, so it stays byte-identical to v1's.

### REQ-280 Prism-lite exact-match cache, gateway side (v2 Should, G6)
- `PRISM_CACHE_TTL_SECONDS` (0 to 2592000, default 0) turns the cache on; 0 keeps every call a miss, as before.
- A call takes part only when it sends `x-prism-cache: allow` and its body has `temperature: 0`. Any other call is never read from or written to the cache.
- The key is SHA-256 over the virtual key id, the alias, `max_tokens` and the request body with object keys sorted. An entry is only served to the key that stored it, and only before it expires on the database clock.
- A hit answers 200 with the stored body and `x-prism-cache: hit`, `x-prism-cost-usd: 0.000000`, the stored provider and `x-prism-fallback: false`. It makes no upstream call, takes no budget hold and no rate slot, and writes a request log row with `cache_hit` true, cost 0 and the stored tokens.
- A successful miss stores the answer for the TTL. A store that fails is logged and the paid answer still goes back.
- Expired entries are deleted in batches with `FOR UPDATE SKIP LOCKED` on the sweeper's interval, with the cache on or off.
- Relay's side (which workflows opt in, and never a repair call) is REQ-422.

### REQ-301 Brand C tokens (v2 Must, G7a)
- `tokens.css` holds brand C's role tokens and the six run-status chip colours (fg, bg, dot) for light and dark, at the brand's exact values (REQ-240 checks the values, the contrast pairs and the chip pairs in both themes).
- Every role and chip token, in both themes, is a step on the brand C ramp it belongs to (neutral, brand, success, warning, danger, info and the queued, waiting-approval and cancelled status ramps; running, succeeded and failed reuse info, success and danger). White and the two chart series (D-412) are the only values off the ramps.
- Every token has a Tailwind colour utility of the same name and every colour utility names a token, so screens style status chips, dots and chart marks with utilities (`bg-status-failed-bg`, `text-status-failed-fg`, `bg-status-failed-dot`) instead of new CSS.

### REQ-302 Typography: IBM Plex Sans and Plex Mono (v2 Must, G7a)
- IBM Plex Sans Variable and IBM Plex Mono 400 and 500 ship as self-hosted woff2 files (REQ-240); the built `index.html` preloads exactly one font, the Latin Plex Sans file, from `/console/assets/` with `as="font"`, `type="font/woff2"` and `crossorigin`. Mono and Latin Extended faces load only when text needs them.
- Ids, JSON, error codes, idempotency keys and durations are set in Plex Mono; tables use tabular figures so numbers line up.
- Section and field labels use one utility, `label-caps`: UPPERCASE Plex Mono 11/16 at +6% tracking in the Developer view, and a sentence-case Plex Sans label when `<html data-view="simple">` (REQ-359). No component hand-rolls an uppercase mono label.

### REQ-303 Shape, borders, elevation and focus (v2 Must, G7a)
- Corners are 2 px (`rounded-control`) everywhere, and 4 px (`rounded-dialog`) only on modal dialogs. No other radius exists in the console's CSS or class lists.
- Panels and tables are separated by 1 px hairlines, not shadows. Popovers and tooltips take one elevation token, `shadow-popover`: a hairline ring plus a soft shadow in light, the ring only in dark. No component writes its own shadow value.
- Modal dialogs dim the page with the `scrim` token in both themes (stock colours such as `bg-black` don't exist under REQ-240, so a backdrop written with them drew nothing).
- The 16 px dotted grid is one utility, `dot-grid`, used behind empty states and graphs, and turned off when `<html data-view="simple">` (REQ-359).
- Focus is the ultraviolet `--focus` token as an outline 2 px clear of the control. It stays 3 px wide, as REQ-084 requires, rather than the brand sheet's 2 px. Primary buttons are solid ink and secondary buttons outline, as REQ-240's tests already check.

### REQ-304 Icon system (v2 Must, G7a)
- Lucide (`lucide-react`) is the console's only icon set, drawn at stroke 1.5 and hidden from assistive tech, because each icon repeats a visible word. Icons are imported from `components/icons.ts` and nowhere else, and no other icon package is a dependency.
- Run statuses use the brand C icons: queued `clock`, running `loader-circle` (a still `circle-dot` under reduced motion), waiting for approval `hand`, succeeded `circle-check`, failed `circle-x`, cancelled `circle-slash`.
- Every node type in the catalog has its own icon (`http_request` globe, `condition` git-branch, `delay` timer, `notify` bell, `ai` bot, `approval` user-check, `order_action` package-check; an unknown type gets a neutral box). A node type shows as its icon and its name, never as a colour bar or a coloured tile, and the run waterfall shows it that way.

### REQ-305 Logo "The Trace" and favicon (v2 Should, G7a, size S)
- The Trace is three run steps on a stepped line inside a square frame, the last step hollow because the run is on it. It ships as `docs/assets/trace-mark.svg` and, with the wordmark "relay" in IBM Plex Mono 500, `docs/assets/trace-logo.svg`.
- Both logo files are SVG with no `<style>` block or `style` attribute and draw every line and fill in `currentColor`, so they take the colour of the text around them.
- The console and the site link an SVG favicon and a `.ico` holding 16, 32 and 48 px images. The favicon brings its own ink tile, so it reads on a light or a dark tab without a media query. Both are built files under `/assets/`, never `data:` URIs.
- One drawing makes every file: `pnpm brand` writes them and `pnpm brand:check` fails when a committed file differs from it; a unit test does the same check.
- The console's top bar shows the mark beside the wordmark. On load the line plots once in eight steps over four `--dur-watch`, then the current step fades in; the motion preference (REQ-348) cuts both, so under "Reduced", or System with the system set to reduce, the mark is simply drawn.
- The site's header and hero use the same mark; the hero keeps its one-shot plot (REQ-391).

### REQ-306 Illustrations (v2 Should, G7a, size M)
Depends on REQ-301. Decision D-1508.
- Two sets of `.svg` files in `apps/console/src/illustrations/`: a schematic Developer set (thin 1.5 px square-cut lines, boxes and timelines, no rounding) and a friendlier Simple set (2 px rounded lines, recognisable outcomes: a checklist card, a path to a finish flag, a request card with an approve button), one drawing per subject (workflows, runs, approvals) in each.
- Each file is plain SVG with a `<title>`, an `ink` layer and an `accent` layer, every paint `currentColor` or `none`, and no `<style>`, `style=`, script, link, image, `url(...)` reference, DOCTYPE or entity, or hex colour, and no group nested inside a layer. The console draws both layers through `<use>` from the file's own URL and passes the colours in (`border-strong` for ink, the ultraviolet `accent` for the accent), so the drawing follows light, dark and more contrast with one accent hue and no CSP change.
- The teaching empty states (REQ-366) show the drawing for their subject above the concept: the Developer set in the Developer view, the Simple set in the Simple view (REQ-359). The Simple view adds a sentence-case caption in the sans face under the drawing; the drawing itself is hidden from assistive tech, the Developer view (no caption) wraps it in a plain element so no empty figure is announced, and the empty state's text and links are unchanged.
- The drawings are static in every motion setting: nothing in the files or the component animates (ADR-0005 rule 1).

### REQ-307 Voice and copy system (v2 Must, G7a)
- One file, `apps/console/src/copy/copy.ts`, holds the status labels, button verbs, glossary and the claims check, written to ADR-0003's voice rules.
- Run statuses read Queued, Running, Waiting for approval, Succeeded, Failed and Cancelled. Steps have their own map: `dispatching` Sending, `retry_wait` Retrying (Retrying in N s once the wait is known), `waiting` Waiting. An unknown status shows as the api sent it. The v2 screens show these labels; the v1 token pages keep the api values the graded tests read.
- Button verbs name their outcome ("Approve and continue", "Reject and stop run"), never OK, Submit or Yes.
- The glossary gives each plain term one sentence and, where there is one, the developer term.
- A test reads every string a person sees or hears in the console source (JSX text and readable attributes) and the catalogue, and fails on forbidden claims (exactly-once, never fails, 100% reliable, zero downtime, the AI is always right, hype words), on "Oops" and friends, on "!", on the product saying "I" or "we", and on "Something went wrong".
- The landing page passes the same check: every text node, readable attribute (alt, aria-label, title, placeholder) and its title, description and Open Graph copy (D-1858).

### REQ-308 Error catalogue (v2 Must, G7a)
- `apps/console/src/copy/errors.ts` has one entry for every code a run or step can end with: every `StepErrorCode` the engine declares, the limit cancels `run_timeout` and `queue_ttl_expired`, plus `approval_rejected` and `cancelled`, which the api writes. A test reads the engine's union and the db's `CANCEL_REASONS`, so a new code fails until it has an entry.
- Each entry says what happened, what is safe, what to do and names one action: open the failed step, open the workflow, or none. A step action with no failed step falls back to the workflow. The sentences pass the REQ-307 voice check, and a title never repeats the raw code. An unknown code gets a plain fallback that points at the failed step.
- On the v2 run page a run's error appears once, as the lead callout: the entry's title as a heading, then what is safe, what to do and the one action, with the code and the engine's message under "Technical details".
- No error, verb or action anywhere offers to retry a step. A failed run is re-run as a new run (REQ-230).
- A step cap also says, in plain words beside its title, how many steps ran and that this is the most the workflow allows, so it may be stuck in a loop. The engine's reason, naming the cap, stays as sent under Technical details (D-1815).
- Claims of "sent once" appear only as "a service that honours the key acted on it at most once" (ADR-0003). A send that may have landed (a dropped connection, an oversized or malformed answer, a cancel or reclaim mid-send) says so.

### REQ-309 Theme engine (v2 Should, G7a, size M)
- Light is designed first: the plain `:root` block in `tokens.css` is the light theme. Dark is complete: it defines every token light does, and is the same whether the device or the page chooses it (REQ-240).
- Appearance offers Theme (System, Light, Dark) and Contrast (System, More), each kept in this browser (`relay.appearance.theme`, `relay.appearance.contrast`); a missing or unknown value means System. System follows the device's colour scheme and contrast setting.
- The entry module puts both choices on `<html data-theme>` and `<html data-contrast>` before React renders; `index.html` has no inline script (CSP). A choice made in another tab applies at once.
- More contrast moves muted and subtle text, borders and the ultraviolet roles to further steps on their brand C ramps, in light and in dark: no role pair has less contrast than the standard theme, muted text, subtle text and links reach 7:1 on the page, surface and subtle fills, and borders reach 3:1 on every fill they sit on. Body, muted and subtle text stay three distinct tiers, in that order; muted text keeps at least 1.1:1 from body text (about 1.2:1 in light and in dark), however many ramp steps that takes.
- In Chromium, the device's colour scheme and contrast and the page's two choices land on the right tokens in every combination (48, counting a page with neither attribute set yet), including a dark choice on a device asking for more contrast.

## v2 G7e motion system

### REQ-347 Motion tokens and rules (v2 Must, G7e)
- `tokens.css` defines theme-free motion tokens: `--dur-instant` 80 ms, `--dur-fast` 120 ms, `--dur-base` 160 ms, `--dur-watch` 240 ms (watched state only), `--dur-exit-factor` 0.75, `--ease` `cubic-bezier(0.4, 0, 0.2, 1)` with no overshoot, `--ease-progress` `steps(8, end)`, and a loop cap of 3 cycles or 5 s. The dark theme never redefines them.
- `apps/console/src/motion/tokens.ts` mirrors them for script, a test keeps the two equal, and `exitDuration()` gives three quarters of an entrance.
- Tailwind's `ease-instrument` reads `--ease`, and no component writes a raw duration or delay (`duration-[80ms]`); they name a token (`duration-(--dur-instant)`).
- ADR-0005 records rules R1 to R9: purposeful motion, feedback within `--dur-base`, compositor-friendly properties only, nothing moves on poll, meaning never by motion alone, one reduced-motion path, loops that stop, no flashing over 3 per second, and a single change flash.

### REQ-350 Motion primitives on `motion` (v2 Must, G7e)
- `motion` 14.14.0 is pinned exactly in the console.
- Tier 1: `src/motion/animate.ts` wraps `animate` from `motion/mini`. Callers name a speed (instant, fast, base, watch), never a duration; it converts the token to seconds, uses the brand easing, runs exits at 0.75, caps repeats so a loop stops within 3 cycles, and accepts only opacity, transform, stroke-dashoffset and background-color.
- Tier 2: `src/motion/use-motion.ts` wraps `useAnimate` from `motion/react-mini` with the same timing, for toasts, chip morphs, collapse and popover enter and exit.
- Under reduced motion both return an already finished handle and start nothing. `prefersReducedMotion()` follows `<html data-motion>` first ("reduced" cuts motion, "full" keeps it) and the system setting otherwise.
- Tier 3 (`motion/react` with `LazyMotion`) is for the builder and graph chunk only (guarded by REQ-349). CSS stays the first choice for hover and simple enter.

### REQ-349 Motion CSP and import guard (v2 Must, G7e)
- Lint refuses `lottie-web`, `@rive-app/*`, `@lottiefiles/*`, `gsap` and `@number-flow/*` anywhere in the console, and the full `motion` and `framer-motion` entries too.
- Lint refuses `motion/react`, `motion/react-m` and `motion/react-client` outside `src/builder/` and `src/graph/`, the lazy builder chunk. `motion/mini` and `motion/react-mini` are allowed inside `src/motion/` (narrowed by REQ-356).
- Lint refuses `AnimatePresence` with `mode="popLayout"` (in JSX or as a props object), which injects a `<style>` the CSP blocks.
- A browser test builds a page that runs `motion/mini` `animate`, `useAnimate` from `motion/react-mini`, an `m.div` exit under `LazyMotion strict` and `AnimatePresence`, a `style.setProperty`, an SVG SMIL animation and a React `<ViewTransition>`, serves it with the console's CSP, and expects every step to run with zero `securitypolicyviolation` events, no `<style>` element and no page errors. Switching the fixture to `popLayout` fails it.

### REQ-356 Motion performance (v2 Should, G7e)
- Only rule 3 properties move: a test reads every console source file and stylesheet and fails on a transition utility (including `!` and arbitrary `[transition:…]` forms), `animate-*` utility, `@keyframes` or CSS `transition` that moves anything but `opacity`, `transform` (and `translate`, `rotate`, `scale`), `stroke-dashoffset`, `background-color` or `grid-template-rows` (collapse); colour-only transitions are allowed. An unknown transition utility or keyframe name fails.
- Scripts animate only through `src/motion/`: lint refuses `motion/mini` and `motion/react-mini` elsewhere, and the test fails on `element.animate`, `style.transition`/`style.animation` or an inline `transition`/`animation` style outside it.
- While the tab is hidden every running animation is paused, CSS and Web Animations alike, a CSS animation that starts while hidden is held, and the motion wrappers start nothing; on show the paused ones resume. One paused by its caller before the tab was hidden stays paused.
- On the runs list with 500 rows loaded, scrolling and hovering produce no frame that spends over 50 ms on style, layout and paint in Chromium (long-animation-frame entries). Script time, such as a poll re-rendering the rows, is the list's cost and isn't counted.

### REQ-351 Route and shared-element transitions (v2 Should, G7e)
- Moving to another page fades the page region: the old page leaves at `--dur-base` times the exit factor, the new one arrives within `--dur-base`. The shell (header, nav) is not captured, so it never fades.
- Opening a run from any link to it, so from its row in either runs list, carries the run's id from the row link into the run page's heading as one shared element, within `--dur-base`. Only the clicked link and the heading carry the name, so the transition never sees a duplicate.
- The router starts the view transition (`defaultViewTransition`), and only when the path changes: a first load, a search or filter change and back to the same page don't animate. A browser without view transition types gets no route transition, since the router would otherwise animate every load. React's `<ViewTransition>` is not used, because router state reaches React through `useSyncExternalStore`, which always renders synchronously and never starts one; a browser spike showed zero transitions with it.
- Polling never starts a view transition: polls update TanStack Query, never the router.
- A navigation that starts while a transition is still running skips the older one without a page error; any other view-transition failure still surfaces.
- Under reduced motion (the system setting, or `data-motion="reduced"` on `<html>`) every view-transition animation is dropped, so the page swaps at once; `data-motion="full"` keeps them.
- Everything runs under the console CSP: the link's name is set through the CSSOM, never a `style` attribute.

### REQ-352 Live-state motion (v2 Must, G7e)
- On the v2 runs list a poll never moves a row: rows on screen keep their order (in both sorts), runs that arrive on the polled first page wait behind a "Show N new runs" button that puts them in place, and Load more appends at once. Changing the sort starts the order again.
- A row whose status a poll changes tints its background once at `--dur-watch` through `src/motion/animate.ts`; under reduced motion nothing moves and the row shows a static "updated" mark (ADR-0005 rule 9).
- The status chip in a runs-list row and in the run detail summary morphs in (opacity and scale) at `--dur-instant` through `useMotion` when a poll changes it, and does nothing under reduced motion.
- Pausing Live (REQ-253a) also stops the running chip's turning icon on every screen of a signed-in tab; resuming starts it again. A token tab has no Live and stays as v1.
- `prefersReducedMotion()` treats a browser without `matchMedia` as reduced. No new api call or dependency.

### REQ-353 Toasts (v2 Must, G7e)
- `components/toaster.tsx` gives the console one toast stack (`ToastProvider` in the app root, `useToast()` to show one) on Base UI's toast primitives, at most three at a time in the bottom-right corner. When more arrive the oldest are hidden; their timers keep running, so a hidden plain toast may expire unseen, and an error, which never expires, shows again once a newer toast leaves.
- A toast has a title, an optional description and at most one action from the verbs catalogue: Undo, View run or Roll back. Running the action closes the toast.
- A plain toast leaves after 5 s, one with an action after 8 s, and an error stays until it is dismissed. The timer pauses while the pointer is over the stack or focus is inside it.
- The stack is a labelled region reachable with F6; each toast is announced through a polite live region, and an error through an alert. The Dismiss button is always exposed, and the stack has no axe violations.
- Enter and exit are CSS transitions on `translate` and `opacity` with the motion tokens (exit at `--dur-exit-factor` of `--dur-base`); under reduced motion (the system setting, or `data-motion` on `<html>`, through the shared `motion-cut` variant) nothing moves and the fade is `--dur-fast`.

### REQ-348 Motion preference (v2 Must, G7e)
- Appearance offers Motion: System, Reduced and Full, with a one-line description of each. The choice is kept in this browser (`relay.appearance.motion`); a missing or unknown value means System.
- The entry module puts the saved choice on `<html data-motion>` before React renders, so it is in place by `DOMContentLoaded`; no inline script is added (CSP).
- One rule for CSS and script: the `motion-cut` variant and `prefersReducedMotion()` cut motion under "reduced", keep it under "full" whatever the system says, and follow `prefers-reduced-motion` under System.
- A choice made in another tab of the console applies at once, and the open Appearance select follows it.
- In Chromium, with a run's turning icon on screen, no animation is running under a saved "Reduced", nor under System with the system set to reduce; "Full" keeps it turning under the system reduce.

### REQ-355 Builder canvas motion (v2 Should, G7e, size M)
Depends on REQ-315 and REQ-350. Decision D-1752. Rules from ADR-0005.
- When the builder's cards move because of an edit rather than by hand (a step inserted or deleted, Tidy, a branch folded or unfolded, an undo or redo), each card glides from where it was to its new place over `--dur-base`. A card being dragged or moved with the arrow keys never glides, and moving one by hand ends a glide in progress, an edit that moves, adds and removes no card (a badge loading) changes nothing, and the canvas's first drawing places the cards at once.
- A card that wasn't on the canvas before the edit fades in where it lands over `--dur-base`. Cards a description drafted keep their stepped arrival (REQ-562), which ends within 1 s.
- React Flow draws the links at the cards' end places at once, so when a card already on the canvas moves, the links wait out the glide and fade back over `--dur-fast`. An edit that only adds or removes a card (a note) leaves the links alone. A forward link with a "+" that wasn't there before the edit (a new target counts as new) draws itself in from its source after the glide, over `--dur-watch` in four steps, once (edge flow). Back links and stubs keep their dashes, and links into or out of a folded branch only fade back.
- Only transform, opacity and stroke-dashoffset move. Under reduced motion (REQ-348, from the system or the setting) nothing glides, fades or draws, and the end state shows at once. The read-only graph on workflow and run pages never glides.
- Motion only shows the change: the cards, links and their names are the same with it cut (rule 5).

### REQ-358 Drag feedback (v2 Should, G7e, size S)
Depends on REQ-246 and REQ-347. Decision D-1753. The console's one list a person orders by hand is the runs list's saved views. The overview's tiles keep their fixed order, and builder cards already move by drag and by arrow keys (REQ-315).
- A saved view can be dragged to a new place in the list. While dragged it lifts (raised 2 px with the popover elevation, over `--dur-instant`), and the view under the pointer shows a line where it will land: after that view when moving down, before it when moving up.
- Dropped on another view, it takes that place, the new order is kept in this browser (`relay.views.runs`), and the moved view settles: its background tints once and fades over `--dur-base`. Dropped on itself or outside the list, the order doesn't change, it snaps back to its place over `--dur-fast`, and the announcer says "View {name} not moved."
- Each view has Move up and Move down buttons (WCAG 2.5.7), named "Move view {name} up" and "... down". At the top or the bottom that button is aria-disabled. A keyboard move keeps focus on the button pressed, settles the view as a drop does and announces "Moved view {name} to position N of M." A drop announces the same.
- Under reduced motion (REQ-348) the lift, settle and snap-back are cut; the line, the new order and the announcements stay (rule 5).

### REQ-357 KPI and chart motion (v2 Could, G7e, size S)
Depends on REQ-248 and REQ-352. Decision D-1754.
- The overview's KPI tiles never tween: a new value replaces the old one in place. When a poll brings a tile a different value for the same range, the tile tints once and fades (rule 9, the change flash of REQ-352); under reduced motion it shows a static "updated" mark instead. The first values, a range's values shown again from the cache and the read that refreshes them, and values that come back after a failed read don't flash. A new range or a failed read clears an "updated" mark. After the flash the tile keeps its own background.
- The runs chart's first reveal on the page grows each bar up from the baseline in four steps within `--dur-watch` (240 ms). Choosing another range brings the new chart in with a fade over `--dur-base` instead of growing again. A poll redraws the bars in place with no motion, and a bar a poll adds just appears. A chart back after a failed read arrives the way that range's chart first did.
- Only transform (scale) and opacity move. Under reduced motion (REQ-348) the chart is simply there, and the numbers, the table and the words for each column are the same either way (rule 5).

## v2 G7f help and onboarding

### REQ-359 Simple and Developer view (v2 Must, G7f, size M)
Part one is the switch, the shortcut and the run pages. Part two adds the role default and the approvals pane.
- The console reads the view from `<html data-view>` through one hook, so every open screen follows a change at once: from Appearance, from `Shift+D`, or from another tab.
- `Shift+D` switches between Simple and Developer in a signed-in session and saves the choice like Appearance does; the polite announcer says "Simple view" or "Developer view". It does nothing while focus is in a text field, select or editable area, or with Ctrl, Alt or Meta held, and a token tab never listens for it.
- One `TechnicalDetails` component holds what the Simple view hides: in the Developer view it renders its content in place, in the Simple view inside a closed "Technical details" disclosure, so nothing is removed, only tucked away.
- On the signed-in run page, the Simple view tucks away the run id, the workflow id, the trigger input and the definition snapshot. The heading reads "Run".
- In the step inspector, the Simple view tucks away the attempt number, the idempotency key, the approval id, the error code, the raw input, output and error JSON, the attempts table and comparison, and each model call's raw messages. The error's plain message stays in view, and the heading drops the node type.
- The v1 token pages keep their markup in both views.
- `GET /auth/session` and a successful `POST /auth/login` carry `workspace_role`, the member's role in the workspace this api serves, read when the answer is made. A signed-in person who isn't a member gets no `workspace_role`. The field is informational: every platform request still checks the role itself. The graded profile has no auth routes, so its OpenAPI document doesn't change.
- With no view saved in this browser, a signed-in approver or viewer starts in the Simple view, and an owner, admin or editor starts in the Developer view. A session with no role, and the demo token, start in the Developer view. The default is applied before the first paint and is never saved, so a role change moves it on the next sign-in or reload. A saved choice, from Appearance or `Shift+D`, always wins. Clearing storage in another tab falls back to the role default.
- Appearance's View select explains the two views, the role default and `Shift+D`.
- In the approvals pane, the Simple view heads it "Approval", links the run as "Open the run", shows the trigger input and the previous step's output as fields instead of JSON, and tucks the approval id, the run id and the gate's node and step behind Technical details. The Developer view keeps the ids and JSON in place.
- On the signed-in workflow page, the definition JSON sits behind Technical details in the Simple view, and an "Edit in builder" button sits under the description for every role but approver and viewer. In the Simple view the approval confirm reads "Approve this request?" or "Reject this request?" with the approval's message and no approval id, run id or gate; in the approvals inbox, the status line after a decision and the mobile card's confirm step leave the id and the worker out too (D-1818). The run page's own status line after a decision is not changed yet. The Developer view and the token pages keep the ids.
- In the Simple view the signed-in runs list names a failed run's error by its plain title instead of its code, and the run page's line after an approval says the run carries on in a moment instead of naming the worker (D-1852). The Developer view keeps the code and the words.

### REQ-360 Fields view (v2 Must, G7f, size M)
- One `FieldsView` shows any JSON value as labelled rows: an object as a definition list, nested objects as indented groups, arrays as numbered lists, and a scalar on its own.
- A field's label is its schema `title` when the value has a schema, read only from the schema's own `properties` and `items` (never inherited keys), trimmed and cut at 200 characters. Otherwise it is the key in sentence case, split on `_`, `-`, `.` and camelCase, with known acronyms upper-cased ("order_id" reads "Order ID") and a currency suffix after a money word read as its code ("amount_usd" reads "Amount USD", D-1852). The key as sent is the label's hover text.
- Values are typed: null as "None", an empty string as "Empty", booleans as Yes or No, numbers grouped in the browser's locale without rounding, ISO dates (`YYYY-MM-DD`, real calendar days only) as a medium date in UTC, full ISO date-times with a zone as a local medium date and time, emails (schema `format: email` or the shape) as text. A number that needs exponent form or more than 20 fraction digits is shown exactly as JavaScript writes it, so nothing is rounded. A number is currency only when its key ends in a money word (amount, price, total, fee and the like) and sits beside a `currency` or `currency_code` field holding an ISO 4217 code, or when its key ends in a money word followed by a common code (`amount_usd`); codes that are also English words (`total_all`) stay numbers. An email longer than 254 characters is text.
- Everything is escaped text: no HTML, markdown or links, an email is not a `mailto:` link, and keys and titles from the data are text too.
- Caps keep a large body cheap: 5 nested levels ("More levels than this view shows" below that), 50 entries per group or list, 500 rows in the whole tree and 2,000 characters per text value, each cut said with its count.
- On the signed-in run page the step inspector's "Input and output" tab shows the resolved input and the output as fields; an `ai` step's output takes its titles from the node's `output_schema`. The trigger input shows fields titled by the workflow's `usage.input_schema`: a collapsed section in the Developer view, an open "Trigger input" section in the Simple view. In the Simple view the fields stay in plain sight, replacing REQ-359's hidden raw JSON there. A date-time's hover shows the value as sent.
- The raw JSON is a Developer tab: the inspector gains a "JSON" tab (input, output and error), and the trigger input has Fields and JSON tabs. The Simple view has neither, and a switch to Simple while the inspector's JSON tab is open lands on "Input and output".
- The v1 token pages keep their JSON markup.

### REQ-364 Inline help and glossary (v2 Should, G7f, size S)
Decision D-1484.
- The Workflows, Runs and Approvals pages have a "?" button beside the h1 (outside it, so the heading's name doesn't change), named "What is “Workflow”?" and so on. Click or Enter opens a popover with the glossary term as its title, the term's one sentence, "For example:" and one worked example from the demo workflows, and in the Developer view only "In the API:" with the developer term in mono. Escape closes it and focus goes back to the "?".
- Every glossary entry in `copy/copy.ts` has an `example`, a full sentence that passes the REQ-307 voice check like the rest of the catalogue.
- The signed-in top bar has a "Help" menu: Glossary (a dialog listing every term with its sentence and example, closing back to Help), Keyboard shortcuts (the same list `?` opens, REQ-254), API reference (`/docs`) and the README, both in a new tab. The menu loads after the first paint, like the user menu. A token tab has no Help menu.
- Hints come from the same glossary as the teaching empty states (REQ-366), so the words never disagree.

### REQ-367 Contextual hints (v2 Could, G7f, size M)
Depends on REQ-364. Decision D-1755.
- The Workflows, Runs and Approvals pages and the builder each have one tip, shown under the page heading in a signed-in session until it is dismissed: a "Tip" note with one sentence from the copy catalogue and a "Got it" button. A screen never shows more than one, nothing opens over the page, and there is no tour.
- "Got it" hides that screen's tip for good in this browser (`relay.hints.<screen>`) and puts focus on the page heading. Another tab follows. A blocked or full storage hides it for this page only.
- Help has "Show tips again", which brings every tip back and says so through the polite announcer.
- If another tab dismisses a tip while focus is inside it, focus goes to the page heading, not the page body. A viewer gets no builder tip, since it is about moving steps (D-1814).
- The tips pass the REQ-307 voice check, say only what the screen does, and a token tab never shows one.

### REQ-366 Teaching empty states (v2 Must, G7f, size S)
- The signed-in workflows list, runs list (no filters) and approvals inbox (pending and decided tabs) each show a teaching empty state when they have nothing to list: a title, one sentence on the concept, one action and one link.
- The concept sentence is the glossary entry for the screen's term (Workflow, Run, Approval), so the empty state and the glossary can't say different things.
- The action is the next step from that screen: workflows opens the API reference at `/docs`, where they are created today, runs goes to the workflows list, pending approvals goes to the runs list, decided approvals goes back to the pending tab.
- The link opens the matching README section in a new tab and says so to assistive tech.
- The words live in `copy/copy.ts` (`EMPTY_STATES`) and pass the REQ-307 voice check. Text first, no illustration. The v1 token pages and the filtered "No matching runs" state keep their copy. A filtered view never shows the teaching state: runs of one workflow say "No runs of this workflow yet" and link that workflow, and a decision facet with no match says "No matching approvals" with an action that clears the facet.

### REQ-361 Run story (v2 Should, G7f, size M)
Decision D-1486.
- The run page has a "What happened" section above the timeline: one line per step that ran, in step order, each with its step id linked to that step and one sentence built only from the step's type, status, timing and enum-like output values (never from model, service or error free text), with REQ-307's status words. A condition says which branch it took, an approval says it is waiting, was approved, was rejected, timed out or was stopped, a step with a step key says it was sent (and, when the service reported a replay, that a service honouring the step key acted on it at most once; a cancelled send says its call may already have reached the service), a failure gives the REQ-308 error title, and any other success lists up to two plain output fields (enum-like keys and values only).
- After those, the definition's other steps follow in the narrator's order (REQ-327), muted: "Not yet." and the narrator's sentence while the run can still reach them, "Didn't run." once it has ended. They have no link, since no step exists for them.
- The story is the same for the same run every time, and output text is made safe as the narrator's is (one line, no control or bidi characters, capped).
- On a live run the newest step's line is said once through the shared announcer as it lands; the first load says nothing.

### REQ-370 AI decision card (v2 Should, G7f, size S)
Decision D-1629.
- An `ai` step's AI tab opens with an "AI decision" card, in both views, built only from the run's stored steps and snapshot (no new api field, no new checkpoint write).
- First try: "Matched the schema on the first try", "Call 1 didn't match the schema; the repair call did", "Neither call matched the schema", or, when no repair call is recorded, that call 1 didn't match, with call 1's validation errors listed when there are any. A retried step reads its last attempt's calls.
- Choices: each top-level output field whose schema has an `enum`, with the value picked and the values it could pick from. A step with no output or no enum fields has none.
- Way taken: the first later condition step that reads this step's output (its params name `nodes.<id>.output`), with its result and where it went, read from the snapshot; otherwise the step that ran next, or that nothing ran after it. The search stops at the next run of the same node, so a loop never borrows a later pass.
- Repair diff: when a repair call ran, call 1's output against call 2's, one row per field, as the attempt comparison shows it (REQ-245). One surrounding ```json fence is unwrapped first, as the engine does; text that isn't JSON compares as one value.
- Field names in the repair diff, the choices table and the audit before-and-after stay whole on one line in a narrow panel; long values wrap inside their cells instead (D-1870).
- Final JSON and the step's tokens. Model text is shown escaped, never as HTML (REQ-040). A prompt can't hold a stored secret, since publish refuses a `$secret` reference outside a sending step's allowed params (D-311).

### REQ-362 Undo and safety matrix (v2 Must, G7f, size M)
- Each console action that changes something gets one safety form, chosen by whether its effect can be taken back:

  | Action | Form | Why |
  |---|---|---|
  | Approve, reject | Confirm naming the run, the gate and what happens to the run; no undo window | A decision is final once sent (D-G) |
  | Cancel run (signed in) | Confirm naming what happens to the run | A cancelled run can't be resumed |
  | Publish | Confirm, then a toast offering Roll back to the version that served before | The serving version can be put back |
  | Roll back | Confirm, then a toast offering Undo to the version that served before | Same |
  | Pause or resume a schedule | Pause confirms; both then offer Undo | Fires skipped while paused aren't replayed |
  | Disable or enable an outbound webhook | Disable confirms; both then offer Undo | Deliveries missed while disabled aren't replayed |
  | Revoke an API key | Confirm with the key's name typed to enable it | Can't be undone, and callers break at once |
  | Revoke a secret version | Confirm with the secret's name typed to enable it | Can't be undone, and runs that need it fail |

- Type-to-confirm: the confirm holds a labelled field, "Type {name} to confirm", and its button stays disabled until the field matches the name exactly (surrounding spaces ignored, case kept). Enter in the field confirms once it matches. Closing clears the field.
- Cancel run in a signed-in session opens a confirm before sending; Cancel or Escape sends nothing and returns focus to the button. A token tab keeps v1's one-click Cancel run (REQ-035), and the confirm is a lazy chunk it never loads.
- An Undo or Roll back in a toast runs the reverse action straight away, without another confirm, and says how it went in a toast, an error toast if it failed, so it still reports after the page has been left. The reverse action offers no Undo of its own. A first publish, with no version before it, offers none, nor does enabling a webhook the api turned off after failures. A newer change to the same workflow, schedule or webhook list withdraws the older offer, and signing out or removing the token closes every toast.
- There is no grace window on a decision: it is sent when its confirm is pressed and no Undo is offered.

### REQ-363 Mobile approver flow (v2 Must, G7f, size M)
- `#/approve/{approvalId}` opens one approval as a card, for a phone first. It is the address a notification or a shared link points at. The inbox's detail pane links to it ("Card view"). `#/approvals/{id}` stays not found, as REQ-243 pins it.
- The card shows the question (the approval's message, marked as written by whoever started the run), then the key facts: workflow, the run's status, the gate and how long it has waited. A decided or closed approval shows its outcome and no decision buttons; a closed one says it closed with its run, undecided.
- Approve and Reject sit in a bar that ends the card. The card is at least the screen's height, so on a phone the bar rests at the bottom, within thumb reach, while staying in the page flow: nothing is sticky or fixed (D-390), so it never covers a focused control. Each button is at least 48 px tall and half the width.
- A decision takes two steps. The first tap swaps the bar for a confirm (“Confirm approve” or “Confirm reject”) and Back. The swap is announced through a polite live region and focus moves to the confirm, or to the reason field for a reject. Back returns focus to the button that opened it. Nothing is sent before the confirm.
- Reject needs a reason, sent as the decision comment (REQ-214, at most 1,000 characters). An empty or blank reason sends nothing, marks the field invalid with “Give a reason to reject.” and keeps focus on it. Approve sends no body.
- The confirm is disabled while the request is out, so it is sent once. The decision API is called exactly as the inbox calls it, and nothing about its semantics changes.
- After an answer, the outcome is announced (the inbox's wording, REQ-247) and the card opens the oldest pending approval left, moving focus to its heading. With none left it says “All caught up” with a link to the inbox, and focus moves there. A 409 is announced as already decided and moves on the same way. A failure shows the error on the card, returns the bar to its first step and focuses Approve, so the person can try again, even when re-reading the approval also fails. An answer that lands after the person has left the card moves nothing.

## v2 G7g operator safety

### REQ-374 Run to version link (v2 Should, G7, size S)
Decisions D-1680 (api), D-1681 (console).
- Production profile: `GET /runs/{id}/version` (`runs:read`) answers `{run_id, workflow_id, workflow_version, current_version}`: the version the run executes as recorded when it was triggered (re-runs keep theirs, and a later publish doesn't change it), and the version its workflow serves now. A run from before versions answers `workflow_version: null`, a workflow saved back to a draft `current_version: null`. The run shape itself (`GET /runs/{id}`) is unchanged, since strict clients parse it; the graded profile has no such route and `apps/api/openapi.json` is unchanged.
- Console: the run page header says "Ran on v7" and, when the workflow serves another version now, "(current v9)" with a link to the workflow page's comparison of the two. A run with no version, or on a deployment without versions, shows neither.

### REQ-369 Retrying facet and badge, parts one and two (v2 Should, G7, size S)
Decisions D-1810, D-1875.
- Production profile: `GET /runs?retrying=true` lists only `running` runs whose open step is in `retry_wait`, combined with the other filters as usual. A `retry_wait` row left behind by a run that ended doesn't count. The graded profile refuses the parameter (400) as before.
- Production profile: every `GET /runs` row carries `retry`: `{node_id, step_seq, failed_attempts, max_attempts, next_attempt_at}` for the step waiting to retry, or null. The graded row is unchanged.
- Console, production only: the runs list has a "Retries" facet with "Has a step retrying", kept in the URL as `retrying=1` and cleared by Clear filters. A row waiting to retry says "Retrying <step>: attempt N at <local time>", with the UTC time in its `datetime`. Outside production there is no facet and a link's `retrying=1` is not sent.
- A row's badge says when against the list's read time: "at 14:02" today, with the date when the retry falls on another day, and "due now" once that time has passed (D-1814).
- Part two (D-1875): each production `retry` also carries `max_attempts`, the attempts the step gets in all. That is the node's retry policy the run pinned at start with `RELAY_RETRY_POLICIES` on, else the worker's own rule. It is the same policy REQ-386's retry explanation shows for that step. The badge reads "attempt N of M". The graded row and `apps/api/openapi.json` are unchanged.

### REQ-376 AI node health panel (v2 Could, G7g, size M)
Part one (D-1811) is the panel; the drift alert through REQ-238 is part two.
- Production profile: `GET /workflows/{workflowId}/ai-health?days=N` (`workflows:read`, `days` 1 to 31, default 7) reads the workflow's runs created in the last `days` days, newest first and at most 1,000 of them, and their `ai` steps that ended (succeeded or failed). It answers `{workflow_id, version, days, since, runs_read, capped, nodes}`; `capped` is true when older runs in the window were left out. An unknown workflow, or another workspace's, is 404. The graded profile has no such route and `apps/api/openapi.json` is unchanged.
- One row per `ai` node: the serving version's nodes in definition order (the draft's when nothing is published), then any node id that only the steps name, by id, with `in_definition: false`. Each row counts `passed` (succeeded on its first call), `repaired` (succeeded after the repair call), `schema_failed` (failed with `ai_output_invalid`) and `other_failed` (any other failure), and `tokens` `{p50, p95}` by nearest rank over the steps that recorded tokens (prompt plus completion), null when none did.
- `enums`: for each top-level output property of the node whose schema declares an `enum`, the succeeded steps' values counted per enum value (JSON text, in schema order), plus `other` for an output that lacks the field or holds a value outside the enum (an older version's).
- One read-only statement reads the runs and their steps, so the counts share a snapshot; the window starts by the database clock, the existing runs indexes stop the scan at the cap, and the output read is limited to the enum fields.
- Console: the workflow page shows an "AI step health" panel for workflows with `ai` steps on a production api: per step, the pass, repair and fail rates, the enum spread and the token percentiles over the last 7 days, with a note when the window was capped.
- Console (D-1850): the api reads the serving version's `ai` steps, so on a production api the workflow page always asks; the panel shows when the draft or the answer has `ai` steps, and a draft that dropped them still shows the serving version's health.

Part two (D-1812) is the drift alert.
- With `RELAY_AI_DRIFT` on (production only, off by default, refused under `graded`), each api runs an hourly sweep that judges the last whole UTC day once per workspace, a minute after it ends. For each workflow and `ai` node it counts the ended steps of runs created that day and in the 7 days before, and its trouble rate: repaired plus schema-failed steps over ended steps. Other failures (timeouts, provider errors) are not drift and don't count.
- A node is flagged when the day has at least 20 ended steps, the 7 days at least 50, and the day's rate is at least 0.10 above the 7-day rate and at least twice it. A flag is recorded once per workspace, workflow, node and day, so several apis or repeated sweeps never duplicate it; the day is marked judged in the same transaction, and later passes read nothing.
- With `RELAY_WEBHOOKS` on, a new flag is queued as an `ai.health_drift` delivery to every active endpoint subscribed to it (one scoped to a workflow gets only that workflow's flags), carrying the workflow, node, day, both rates and both step counts. With the flag off the api refuses an endpoint subscribing to it (400) and the console's webhook form doesn't offer it.
- `GET /workflows/{id}/ai-health` gives each node `drift`: its newest flag whose day falls in the window (`{day, rate, baseline_rate, steps, baseline_steps}`), else null; always null with the flag off. The panel marks a drifting step with the day and the two rates.
- Slack, Teams and email channels (D-1885) get one plain line per flag: the step, workflow and day, the day's repaired or schema-failed share and step count, and the same for the 7 days before. Ids lose chat markup, and a rate or count outside its range is left out or reads as unknown.
- Daily rollup (D-1886): once a UTC day is closed, the sweep rolls it up once into `ai_health_daily`. A day is closed when it ended a minute ago by the database clock and every run created on it has finished. Each rollup row holds, per workflow and node, the ended and troubled steps of runs created that day. The sweep rolls one day per transaction and judges from the rollups. A day not closed yet is counted from its steps, so a step that ends late, after an approval wait or a retry, still counts. Rollups older than 14 days are deleted, and the api role can't delete a newer one.
- Enum spread (D-1930): the same sweep flags a declared enum value of an `ai` step's top-level output field when the day has at least 20 declared answers of that field and the 7 days before at least 50, and the value's share of the day is at least 0.25, at least 0.20 above its share of the week and at least 3 times it. Only succeeded steps count, and only fields the run's own definition snapshot declares an `enum` for, with scalar values equal to one that enum lists, counted as the declared value (at most 200 characters of JSON text). The enum count is rolled up and read on its own (its own mark and transactions); if it fails, the pass judges the rate rule alone. A flag is recorded once per workflow, node, day, field and value, and goes out as an `ai.enum_drift` delivery (gated by `RELAY_AI_DRIFT`, refused 400 without it) carrying the field, value as JSON text, both shares and the counts. Chat and email channels get one plain line.
- Under `graded` nothing of this exists and `apps/api/openapi.json` is unchanged.

### REQ-372 Acknowledge runs on the attention list (v2 Should, G7, size S)
Decisions D-1683 (api), D-1684 (console).
- Production profile: `POST /runs/{id}/acknowledge` (`runs:cancel`, the grant cancel takes) acknowledges a finished run. The first call writes one audit row (area `runs`, action `acknowledged`, target the run, with its status and workflow in the summary) and answers `{run_id, acknowledged_at}`; a later call answers the first time and writes nothing. The run itself never changes: no status, column or event moves. A run still queued, running or waiting answers 409 `run_not_finished`; an unknown run, or another workspace's, 404.
- `GET /runs?unacknowledged=true` (production only) leaves out every run with such a row, combined with the other filters as usual, so `status=failed,cancelled&unacknowledged=true` is the attention list. The graded profile has neither and still refuses the parameter, and `apps/api/openapi.json` is unchanged.
- Console: the Overview's attention list shows the newest failed or cancelled runs nobody has acknowledged, whatever the range, each with an Acknowledge button that takes it off the list; the run stays in the runs list and its page.

### REQ-368 Read-only re-run impact preview (v2 Must, G7, size S)
- Production exposes `GET /runs/{runId}/rerun/preview` with the re-run route's run scope and `runs:trigger` permission. The preview reads a finished source run and creates no run, job or approval. Missing or inaccessible runs follow re-run's scope checks, and an unfinished run returns `run_not_finished`. Graded and the demo-token console keep v1 behavior.
- From the source snapshot and trace, list succeeded sends under “Already happened”, uncertain sends under “May have happened”, and side-effect nodes with no step under “Could happen”. Identify recorded sends by step sequence, including repeated visits. Mark approval gates “Ask again” if reached in the new run.
- Show “May repeat up to N” for the total recorded sends in the first two lists and explain that keys are scoped to a run (`{run_id}:{step_seq}`), so the new run's sends are not deduplicated against the source. The preview describes the source snapshot and trace. Edited inputs or a different version can change the path and number of sends.
- The signed-in console loads and displays the preview before enabling confirmation. A failed preview shows its error and leaves confirmation unavailable. Preview and dismissal send no re-run request.

### REQ-482 Re-run preview uses the idempotency badge (v2 Must, G7g, size S)
Decisions D-1266 onward. Builds on REQ-368's preview and REQ-480's badge.

- `GET /runs/{runId}/rerun/preview` adds `effects`: one row per side-effect node named in "Already happened", "May have happened" or "Could happen", in that order, with the node's REQ-480 badge (`support`, `source`, `by`) from the source snapshot and the connections' current declarations. It also adds `acknowledgement_required`, true when any of the three lists has an entry.
- A re-run is a new run with a new `run_id`, so every key it sends is new and no target can dedupe it against the source run. The console's preview therefore marks every listed side effect "May repeat on a re-run", whatever its badge, and shows the badge only as how the target behaves within one run.
- When `acknowledgement_required` is true, the console keeps Re-run disabled until the person ticks an acknowledgement naming how many side effects may repeat. It sends `acknowledge_repeats: true` with the re-run, and the `rerun` audit row records `acknowledged_repeats: true`. The preview links to the integration guide's check-before-send pattern, which is how a workflow avoids repeating a send.
- The preview's lead agrees with that acknowledgement: "May repeat up to N recorded sends" when the run recorded sends, "This run recorded no sends yet. N side effects listed below could still happen on a re-run" when only listed effects remain, else "No recorded side effects would repeat". While Re-run waits for the box, a hint beside it, tied to the button, says to tick it. The Simple view leaves out the idempotency key format (D-1815).
- The api keeps accepting a re-run without the acknowledgement (bulk re-run and API clients are unchanged); only the console requires it. A reconciliation step that clears the need stays a follow-up (D-1267).
- Graded serves no re-run routes, so its OpenAPI document is unchanged.

## v2 G7h landing page

### REQ-390 Site app and hosting (v2 Must, G7h)
- `apps/site` builds the landing page with Vite into static HTML, one stylesheet and the self-hosted Plex fonts. It ships no script until the demo (REQ-392) needs one, and no inline `<style>`, `style=` or event handler, so the strict CSP holds.
- With JavaScript off, with motion on or reduced, every section reads fully in a real browser: each heading, paragraph, list item and caption in `main` has a box and is not faded once scrolled to, the demo says it needs the script and leaves its transcript, and every template card shows. Only the controls the script drives (the demo's tabs and controls, the template filter) stay hidden (D-1858).
- The page reads the console's `tokens.css` and `fonts.css`, so the brand is one set of values; a test checks every console colour token reaches the built CSS.
- Everything the page loads is a same-origin file under `/assets/`: no CDN, no font service, no `data:` URL, no third-party request.
- `apps/site/Dockerfile` builds it and serves it with Caddy from pinned images (version and digest). The Caddyfile sends the console's strict CSP (`CONSOLE_CSP_STRICT`), `nosniff`, `Referrer-Policy: no-referrer`, a closed `Permissions-Policy` and COOP, drops the `Server` header, sends the same headers on error answers, sets no cookie, has no admin endpoint, and caches hashed assets for a year.
- The site image carries `LICENSE`, `NOTICE` and `THIRD_PARTY_NOTICES.md` in `/relay/`, like the api and worker images (REQ-485).
- `docker compose --profile site up` runs it on `127.0.0.1:8085` under the same read-only, no-capability settings as the other images; core `docker compose up` doesn't start it.

### REQ-391 Hero (v2 Must, G7h)
- The hero leads with the promise "Every run finishes, and you can show how." as the page's only `h1`, then one sentence on who it is for.
- Two calls to action: "See it run" (to the live demo, REQ-392) and "Read the docs".
- The Trace mark plots itself once as a stepped line (`--ease-progress`, four `--dur-watch` long), its end node fades in, and then it stays still. Under reduced motion it is drawn with no animation. It is decoration, hidden from assistive tech, and animates only `stroke-dashoffset` and `opacity` from the stylesheet, so it needs no script.

### REQ-392 Live run demo with no server (v2 Must, G7h)
- Since REQ-508 the demo plays the three showcase recordings in tabs; the rules below hold for each tab with a Restart worker moment. As first built, "See it run" led to a demo of a recorded run of the seeded Expense approval template: a $125 expense goes through `is_large`, waits at the `finance_gate` approval, is approved, and `approved_notice` emails the employee. The not-taken `auto_ok` branch is drawn greyed.
- The recording comes from the real simulator (REQ-333) running the template's first sample, and a test runs it again and fails if the committed fixture differs; `pnpm --filter @relay/site demo:record` writes it again. The DAG on the page has exactly the template's nodes and edges. Nothing on the page calls a server.
- Play steps the run on the SVG DAG, one beat at a time, and Pause holds it; at the end the button offers Replay. A Live/Paused line says which. Each beat adds one line to a transcript (a `log`), so every step has text.
- Restart worker, while the run plays and a step is running or waiting, stops the worker on that step. The transcript says the lease runs out and another worker picks up at the last checkpoint's step (step 3 when pressed during the email), the step runs again (a wait keeps waiting), and the run ends with "Nothing was sent twice": because the repeated step kept its idempotency key, or because no step had sent anything yet. It works once a play.
- Without the script the section reads as the finished run: every node drawn done and the whole transcript listed, with no controls. The script is the page's only one: an external module, deferred, under 30 KB gzip, using `motion/mini` `animate` only for a fade and a 4 px rise on a node as it changes; under reduced motion it steps with no animation. Nothing plays until the visitor presses Play, and nothing loops.
- The controls work by keyboard, the transcript lines pass the claims check, and axe finds no issue with the demo mounted.

### REQ-508 Showcase switcher on the landing page (v2 Must, G7h)

Depends on REQ-392 and REQ-507. Decision D-1580.

- The landing demo has three tabs, one per showcase in REQ-507's rank order: Refund with no double charge, Support triage with injection defence, and Incident to rollback. Each tab plays a recording of its template on the same SVG DAG, with a caption, Play/Pause/Replay and a transcript line per beat.
- Each recording comes from the real simulator running the showcase's sample, laid out by a test-only recorder. The fixtures are JSON files served next to the page (`/demo/refund.json`, `/demo/triage.json`, `/demo/incident.json`). A test records them again and fails if a committed fixture differs, and `pnpm --filter @relay/site demo:record` writes them again.
- A tab's fixture is fetched only when the tab opens, once per page view, from the same origin. Nothing else is requested, so the page script stays under the 30 KB gzip cap (REQ-400). A tab picked again while its fixture loads waits on the same request. While a tab loads, nothing of the previous tab stays drawn or playable. A fixture that fails to load or doesn't have the expected shape leaves the tab saying it couldn't load the recording (a polite live status), and nothing plays.
- Refund and Incident have Restart worker (REQ-392's rules). It is not offered while a step calls a service that ignores idempotency keys (the incident's GitHub call), so the close never claims a key protected a call it can't. The refund close credits the key when the resumed step sent under one: "Nothing was sent twice: the step that ran again kept its key, and the service it calls honours it."
- Triage has Try an injection instead. It plays a second recording, in which the input guard holds `classify` before any model sees the ticket, a person rejects it, and the run ends cancelled, with `classify` drawn as not taken. Opening the tab again starts from the normal ticket.
- Deep links `/#refund`, `/#triage` and `/#incident` open their tab, and the hash follows the open tab without adding history entries. Tabs follow the ARIA tabs pattern: arrow keys, Home and End move between them, and only the open tab is in the Tab order.
- Without the script, the section reads as the finished refund run, its graph and full transcript in the HTML, with no tabs or controls. Every transcript line, caption and hint passes the claims check, and axe finds no issue mid-restart or at the end.

### REQ-393 Proof points (v2 Must, G7h)
- Below the hero, the page lists the five parts of the brand promise in ADR-0003's order: Every run finishes, Without repeating a step, You decide, The AI stays in bounds, You can show how.
- Each part says the product fact in a sentence or two and shows the console screen where ADR-0003 says the fact shows (the run timeline, the step inspector, the approval card, the AI step, the run page), with a text description. The section says where the screens come from, and shows nothing the product lacks (no trace download, no "sent once").
- The screens are screenshots of the console (REQ-398).
- Every sentence on the page passes the REQ-307 claims check; "once" appears only as "a service that honours the key acted on it at most once".

### REQ-394 How it works in three steps (v2 Must, G7h)
- After the proof points, a "How it works in three steps" section shows Build (the builder canvas), Test (the simulator) and Run with approvals (the approval card on a phone), in that order. Each step has a sentence or two and a clip drawn in HTML and CSS, with a text description and a caption naming the console screen. The section says the clips are drawings.
- Each clip shows only what the console does: the canvas joins trigger, AI, approval and refund steps; the simulator says what "would" happen and that nothing is sent; the phone card asks for Approve and then Confirm approve, with Reject beside it.
- A clip's frames come in one after another on the clip's own view timeline, so it plays as it scrolls into view and replays when scrolled past again. Nothing plays on its own or loops, frames move only `opacity` and `transform`, and the page still loads no script (REQ-399, D-1060).
- Under reduced motion, or in a browser without scroll timelines, each clip shows its final frame with every part drawn.

### REQ-398 Screenshots from the real console (v2 Must, G7h)
- The proof points' five screens are screenshots of the console, taken by Playwright in a real browser from the api, a product worker and the pack's mock world on a fresh database: one support ticket through the seeded `wf_support_triage` workflow. Only the model is a stand-in, so each recording gives the same answers: a first answer outside the allowed values, then the repair that matches.
- The run shows each fact its caption names: the AI step's repair call, the refund step's 503 on attempt 1 and 200 on attempt 2 under one idempotency key (the order service is down for the first send), the approval card on a phone while the run waits, and the finished run page.
- Each screen is taken in the light and dark themes at twice its CSS size and checked in under `apps/site/public/shots/` as AVIF and WebP. The page picks the theme with `prefers-color-scheme`, falls back to WebP, loads them lazily, and gives every image its width and height so nothing shifts.
- Every browser test run takes the shots again and fails when a screen no longer shows the facts its caption needs. `pnpm --filter @relay/site shots:record` takes them and writes the images and the page's sizes.
- GitHub CI keeps the PNGs its browser run took as the `console-shots` artifact (light and dark, kept 14 days), also when the run fails, so a reviewer can compare the rendered screens with the checked-in images (D-1859).
- Outside a recording, the run fails when a fresh screen's CSS size has moved from the width and height the page ships by more than 8 px across or more than 16 px (or 4 %) down, naming each stale screen, so a console change that alters a proof screen can't leave the landing page showing the old one. The step timeline is taken in an 880 px window, and the AI screen is the step's AI decision card (D-1834).

### REQ-401 Accessibility (v2 Must, G7h)
- The landing page meets WCAG 2.2 AA: axe-core (the console's pinned version) reports no violation for the 2.0, 2.1 and 2.2 A and AA rules in a real browser, in the light and dark themes, at 1280 px and 375 px, so colour contrast is measured on the rendered page; it runs with reduced motion so no section is faded out by a scroll reveal.
- The first Tab shows the skip link on screen, and following it puts focus on `main`, past the header. Every link shows the 3 px focus ring (REQ-084).
- Nothing plays sound, and the page names its language. When the demo arrives (REQ-392) it is operable by keyboard with a text transcript of each step.

### REQ-402 FAQ and footer (v2 Should, G7h)
- The page answers four questions in this order, each leading with the plain answer in at most four sentences: what happens if a server crashes mid-run, whether the AI can go off script, who sees the data, and how to host it yourself.
- Each answer stays inside the engine's behaviour and the ADR-0003 claims: a crash resumes from the saved step and re-sends with the same key ("at most once" for a service that honours it), the AI picks only declared options with one repair attempt, data stays in the operator's Postgres, and `docker compose up` runs it with the mock AI once a strong `RELAY_DEMO_TOKEN` is in `.env`.
- The footer links the docs, the changelog, the repository's security page and the licence, and names the Apache-2.0 licence.

### REQ-403 Privacy-friendly analytics (v2 Could, G7h)
Depends on REQ-390. Decision D-1509.
- Off by default. One build-time switch, `RELAY_SITE_ANALYTICS` (`on` or `off`, anything else fails the build), turns it on for the page and for Caddy together; the site image and compose default to `off`.
- Self-hosted and cookie-free: counts come from the site's own Caddy access log. The page still ships no script, sets no cookie, uses no storage and talks to no other origin, so the strict CSP is unchanged.
- Only page views and call-to-action clicks are counted. Page views are `GET /` answered 200; each marked call to action (header Docs and Source, hero See it run and Read the docs) carries a same-origin `ping` to `/hit/cta/<name>`, which Caddy answers 204 only for a `POST` whose raw request target is one of those four exact paths, byte for byte (no other case, encoding, extra slash, dot segment or query string). Any other method, name, spelling or path under `/hit/` gets 404 and isn't logged, and a page view is counted only for a `GET` whose raw request target is `/` or `/index.html` (a query string is allowed and dropped from the log). An absolute-form target (`http://host/`), a percent-encoded spelling, any other method or a padded path is served or refused as usual but never logged, so stray, look-alike or oversized requests can't fill the log that holds the counts, and no host or userinfo ever reaches it. Off, the page has no ping and Caddy logs nothing and has no hit path.
- A request with `DNT: 1` or `Sec-GPC: 1` isn't logged. The log keeps only time, method, path (query string removed) and status: no address, port, header, user agent, referrer or TLS detail.
- `pnpm site:stats` reads the log on stdin and prints views and clicks per UTC day with totals; it counts only the known call-to-action names and reports lines that aren't access records, including a record whose time isn't a valid date, without stopping.

### REQ-396 Two audiences (v2 Should, G7h)
- Two columns side by side from 48 rem wide, stacked on a phone. "For ops teams": the Simple view's plain words, one approvals inbox with recorded decisions, and failures that say what is safe and what to do, with no developer terms. "For developers": the REST API with its OpenAPI document and typed client, the CLI (validate, publish, trigger, tail), webhook triggers with a shared secret or HMAC-SHA256 Standard Webhooks signatures, OpenTelemetry and Prometheus, and Postgres as the only dependency.

### REQ-395 Template showcase (v2 Should, G7h)

Depends on REQ-340 and REQ-327. Decision D-1758.

- "Start from a template" on the landing page has one card per checked-in template in `templates/`, except the two demo flows built to show the step cap and a crash mid-run (`wf_runaway`, `wf_slow_fulfillment`). The three showcase templates come first in rank order, then the rest by name.
- Each card has the template's thumbnail, its team (Finance, Support, Ops or IT), its name, one paragraph (the showcase story, else the manifest's `why`, else the definition's description), and "How it runs": the narrator's plain-English reading of the definition (REQ-327) in a disclosure. Manifest text is escaped.
- The cards are recorded into `index.html` from the manifests by `pnpm --filter @relay/site templates:record`. A test fails while the page differs from what the manifests make, so a template change can't leave the page stale. The page reads fully with JavaScript off: every card shows.
- A template with no team, or a team entry naming a template that is gone, stops the build. Thumbnails ship as same-origin files at `/templates/<id>.svg`.
- A team entry for one of the two demo flows, or a template id outside `[a-z0-9_-]` (which the thumbnail address can't carry), stops the build too. The dev server sends thumbnails with `nosniff`, as Caddy does (D-1814).
- With the page's one script, a "Show templates for" group of toggle buttons (All, Finance, Support, Ops, IT, each with its count) shows one team's cards. A polite live line says how many show.

### REQ-397 Trust and security (v2 Should, G7h)
- A section names six facts, in this order: the audit log no role can edit, sealed per workspace; roles checked on every request (a worker can open an approval, never pass one); values in the secrets store never kept in plain text; the SSRF guard on outbound calls; self-hosting with Docker Compose; data kept in the operator's Postgres.
- Each line links to the doc that proves it, and a test checks the linked file and heading anchor exist in the repo.
- The section says which of these need the production profile and links the threat model, so it claims nothing the graded stack doesn't do.

### REQ-399 Landing motion (v2 Must, G7h)
- Proof points and FAQ answers settle in as they scroll into view: a fade and an 8 px rise driven by `animation-timeline: view()`, so they follow the scroll and never play on their own. Browsers without scroll timelines, and reduced motion, show them as they are.
- Every animation on the page runs once; nothing loops, and the page still loads no script. Only `opacity`, `transform` and `stroke-dashoffset` move (ADR-0005 rule 3).
- When the live demo arrives (REQ-392) it uses `motion/mini` `animate` only, inside the 30 KB script cap, with a Live/Paused control.

### REQ-400 Performance and SEO (v2 Must, G7h)
- On Lighthouse's mobile profile (412 px screen, 4x CPU slowdown, slow 4G at 150 ms and 1.6 Mbit/s), the page's largest contentful paint is under 1.5 s and its cumulative layout shift is 0. A browser test measures both.
- The page, its stylesheet and every font face together weigh under 400 KB, and it ships no script; the demo (REQ-392) may add up to 30 KB gzip, loaded deferred.
- The hero's Plex Sans face is preloaded, so the headline doesn't wait on the stylesheet to ask for it.
- The build writes a title (at most 70 characters), a description (at most 200), a canonical link, Open Graph and Twitter card tags with absolute URLs, a 1200x630 `og.png` drawn at compile time with no image tool, `robots.txt` and `sitemap.xml`. The origin comes from `RELAY_SITE_URL`, which must be a bare http(s) origin (no path, query, fragment or credentials); it defaults to the compose address.
- On Lighthouse's default mobile profile, served with the console's strict CSP, the page scores at least 95 in performance, accessibility, best practices and SEO. A browser test runs `@lhci/cli` against the built page (G7h exit, D-1833).
- Loading, scrolling and playing the demo under that CSP raises no `securitypolicyviolation`, and every sentence a visitor reads on the built landing and proof pages, including the head tags the build writes, passes the REQ-307 claims check (G7h exit, D-1832).

## v2 G9 runtime settings

### REQ-430 Runtime settings store (v2 Must, G9, size M)

Depends on REQ-201 and REQ-210. Decision D-649.

- Postgres stores the current value, version, last editor and timestamp for each workspace and setting. The API role is restricted to its transaction's workspace by RLS.
- Workspace owners and admins can list, read and update registered runtime settings. Writes use `can()`, require the last observed version (0 for a missing row), return 409 for a stale version, and commit a before/after diff in the same transaction. The registry admits only public numeric settings and redacts an invalid prior value.
- The API reports the effective value and its source in env, database, default order. The profile and rate limit window appear as read-only boot settings. The graded profile keeps its v1 routes and refuses settings writes.
- The API rate limiter reads per-address, per-workflow and per-key quotas through the settings service. A committed write invalidates the local cache, and another replica refreshes within the five-second TTL. The console is covered by later requirements.

### REQ-450 Settings inheritance (v2 Must, G9, size S)

Depends on REQ-430 and REQ-448. Decision D-1080.

- Each runtime setting in the registry declares its `levels` (`org`, `workspace`) and `workspace_override`. A value at a level the setting doesn't declare is refused on write and ignored on read.
- The effective value resolves env first. Where `workspace_override` is true, a workspace value beats the org's; where it is false, an org value binds every workspace and a workspace value applies only while the org has none. Otherwise the default applies. Every read reports `source` as `env`, `workspace`, `org` or `default`, with both levels' values, versions and authors (`workspace_value`, `version`, `changed_by`, `changed_at`, `org_value`, `org_version`, `org_changed_by`, `org_changed_at`). The console's Runtime limits shows the author and time of the level in effect. This replaces REQ-430's `database` source.
- `hook_ip` is bound by its org value; `hook_workflow` and `api_key` let a workspace override.
- An org owner or admin, signed in as a workspace admin, sets org values at `PUT /settings/org/{key}` with the observed `org_version`. API keys and the demo token are refused, as is the graded profile. A workspace write to a value its org binds is a 403 and the read shows `readonly: true`.
- A `null` value at either level clears it at the current version, so the next level applies; rows are kept and versions keep counting. Every org write is audited as `org_setting_changed` in the same transaction.
- Org values live in `org_settings`, under RLS that shows the api only the org owning its transaction's workspace; the api gets no DELETE and the worker no access.
- Credentials: `pickByProvider` keeps one connection per provider, and a workspace's own connection replaces the org's for the same provider. REQ-460 uses it when connections land.

### REQ-444 Settings history and rollback (v2 Should, G9, size S)

Depends on REQ-430 and REQ-215. Decision D-1251.

- `GET /settings/runtime/{key}/history` lists the workspace value's versions, newest first, at most 100: each `version`, `before` and `after` (null means unset, so the org value or default applied), the actor, the time and, for a rollback, what it rolled back to. `truncated` says older versions exist. It needs the same access as reading settings; a boot setting or unknown key is a 400, as on the org route.
- History is the audit trail: every workspace write already appends `setting_changed` with before, after and version in its own transaction (REQ-430), so no second store can drift from it. Versions older than audit retention are gone from history and can't be rolled back to.
- `POST /settings/runtime/{key}/rollback` with `{to_version, version}` sets the workspace value back to what `to_version` set, at the observed `version`. It goes through the normal write path, so validation, the org binding (403), the graded refusal, the 409 on a stale `version` and, for the session settings, REQ-436's policy lock, idle-under-absolute check, session-only rule and expiry cleanup all apply, and it is audited as `setting_changed` with `rollback_to`. A version not in the history is a 404. Rolling back to the value already in place writes nothing.
- `POST /settings/runtime/rollback` with `{section, before, versions}` puts every runtime setting in one section (`limits` or `security`) back to the workspace value it had just before the time `before`, in one transaction, with the observed version of each of that section's keys (all must be named). Only keys whose value differs are written, each audited with `rollback_before`. If any write is refused, none land. When a key's value just before `before` can't be read from kept history (no version before it survives and the oldest kept one since is not the first, or more than 100 changed since), the whole call is a 422 `range_too_large` rather than a guess.
- Org values are not covered: their history sits in the acting workspace's audit trail, and an org rollback waits on the org admin screens (REQ-449).
- Settings → Admin → Limits and Security give each setting a Show history button that loads its history on first open and lists each version as before, after, who and when. Every version but the newest has "Roll back to version N", and each has "Restore this section to before version N", which sends the observed version of every key in that section. A rollback is disabled while the organization binds the value; a section restore stays available, since it covers the section's other keys. A 409 says the value changed first and reloads; a 403 or 422 shows the API's message.

### REQ-472 OIDC provider presets (v2 Should, G10, size S)

Depends on REQ-211 and REQ-436. Decision D-1492. Production only, with `RELAY_OIDC_LOGIN` on.

- `RELAY_OIDC_PRESET` is `google`, `entra` or `okta` and supplies the issuer, so `RELAY_OIDC_ISSUER` may be left out. Google's is `https://accounts.google.com`. Entra ID's is `https://login.microsoftonline.com/{tenant}/v2.0` from `RELAY_OIDC_TENANT`, the directory (tenant) id GUID, which is what Entra's discovery and ID tokens name; `common`, `organizations`, `consumers` and the consumers tenant's GUID are refused, since any of them could link the wrong account. Issuers are compared once parsed, so host case and a bare trailing slash don't matter, and an Okta issuer must be the org's own origin with no user info and a path of `/` or `/oauth2/{id}`. Okta's is `https://{RELAY_OIDC_DOMAIN}`, or a `/oauth2/` server under it named by `RELAY_OIDC_ISSUER`. Any other issuer beside a preset is refused at start.
- `RELAY_OIDC_HOSTED_DOMAIN`, with `google` only, names the Workspace domain: a sign-in whose ID token `hd` is absent or different is `no_account`, compared without case.
- `RELAY_OIDC_GROUP_ROLES` maps 1 to 100 group names or ids to `admin`, `editor`, `approver` or `viewer` (never `owner`), read from `RELAY_OIDC_GROUPS_CLAIM` (default `groups`, string members only). At each sign-in an existing member's role becomes the highest role their groups map to, audited as `members` `role_set` with `via: oidc_groups`. The change is written last, after every check that can refuse the sign-in, under the workspace membership lock and only as an update of a non-owner membership; the TOTP-for-admins check uses the role the sign-in will leave. No mapped group leaves the role unchanged; an owner is never changed; a user with no membership is never added. With `okta` the authorization request adds the `groups` scope. It is refused with `google`.
- Without a preset, sign-in is unchanged.

### REQ-474 Observability export presets, part one: OTLP presets (v2 Could, G5, size S)

Depends on REQ-274. Decision D-1770. Off by default: nothing is exported unless `OTEL_ENABLED=true`.

- `RELAY_OTLP_PRESET` is `datadog`, `grafana` or `honeycomb`, read by the api and the worker. It builds the trace export's endpoint and auth header from `RELAY_OTLP_PRESET_KEY`, so the operator doesn't hand-write them in `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS`.
- `datadog` exports to Datadog's agentless OTLP intake `https://otlp.<site>` with `dd-api-key`, the site from `RELAY_OTLP_PRESET_REGION` (a DD_SITE value: `datadoghq.com` by default, `us3.datadoghq.com`, `us5.datadoghq.com`, `datadoghq.eu`, `ap1.datadoghq.com`, `ap2.datadoghq.com`, `uk1.datadoghq.com`).
- `honeycomb` exports to `https://api.honeycomb.io` (region `us`, the default) or `https://api.eu1.honeycomb.io` (`eu`) with `x-honeycomb-team`.
- `grafana` exports to the stack's OTLP gateway from `RELAY_OTLP_PRESET_ENDPOINT` (https, a `*.grafana.net` host, no credentials, query or fragment) with `Authorization: Basic base64(instance:token)`, the instance id from `RELAY_OTLP_PRESET_INSTANCE`.
- Every rule is checked at start, tracing on or off, an empty value counting as unset. The process stops naming the variable, never quoting the key, when: a preset lacks a variable it needs, sets one it doesn't read, or has a bad region, endpoint, instance id or key (1 to 512 printable ASCII, no space or comma); a preset variable is set without `RELAY_OTLP_PRESET`; `OTEL_EXPORTER_OTLP_ENDPOINT` is set alongside a preset; `OTEL_EXPORTER_OTLP_HEADERS` sets the preset's own header.
- Other `OTEL_EXPORTER_OTLP_HEADERS` (a Honeycomb Classic dataset, say), the timeout, sampler and resource attributes apply as before. Without a preset, export is unchanged.

### REQ-474 Observability export presets, part two: Sentry errors for the api and worker (v2 Could, G5, size S)

Decisions D-1771 (dependency) and D-1772. Off by default: nothing is sent unless `SENTRY_DSN` is set.

- `SENTRY_DSN` (an http(s) Sentry DSN with a key and project id) turns error reporting on for the api and the worker; `SENTRY_ENVIRONMENT` (1 to 64 letters, digits, `_ . -`) names the environment and defaults to `RELAY_PROFILE`. A bad DSN, or an environment without a DSN, stops the process naming the variable and never quoting the DSN.
- Every error or fatal log line that carries an error object (`log.error({ err }, 'msg')`) is also sent as one event. Warnings, and error lines without an error, are not.
- An event holds the error's type and stack frames (file, function, line, column), the log message, the service as server name, the environment, the runtime, and these fields as tags when the line has them: `service`, `component`, `worker_id`, `request_id`, `run_id`, `step_seq`, `trace_id`, `error_code`. The error's message becomes `[Redacted]`. No request, user, cookie, header, breadcrumb, local variable or other field is sent: the event is rebuilt from that allowlist just before it leaves.
- At most 30 events a minute leave one process. A failed send never fails the request, step or log call. At shutdown the api and worker wait up to 2 s for queued events.

### REQ-474 Observability export presets, part three: console errors and the System panel (v2 Could, G5, size S)

Decision D-1773. Off unless `SENTRY_DSN` is set on the api.

- The console's page and section error boundaries and its `unhandledrejection` handler post `{source, name, frames}` to `POST /ops/client-errors` (production, any signed-in member, never an API key): the error's type and its stack lines in the V8 `    at fn (url:line:col)` form, Firefox and Safari lines rewritten to it, at most 50. The message is never sent, and a stack line that is really part of the message is skipped.
- The api answers 204 whether or not error reporting is on. On, it sends one event per report through the part two reporter, as service `relay-console`, named by the console's own log message, with the source as `component` and the report's own request id; stack lines not in the V8 form are dropped. Console reports have their own budget of 10 a minute per api process, inside the reporter's 30, so a member posting in a loop leaves the api at least 20 a minute for its own errors. A body with any other field, a bad name, more than 50 frames or over 150 KiB is refused.
- One page load sends at most ten reports, each distinct error (type and first frame) once. A failed send is ignored and never touches the session.
- Admin > System shows Traces (off, on to the endpoint variable, or on to the preset's backend) and Error reports (off, or on with the Sentry environment) for the answering api process, from a new optional `instance.telemetry` block on `GET /ops/health`. It never shows a key, a DSN or a host. An api from before this part shows neither row.

### REQ-442 Limits, api part (v2 Should, G9, size S)

Depends on REQ-260, REQ-261 and REQ-430. Decision D-1493.

- `GET /settings/limits` (production) lists every limit the api enforces, each with its effective `value`, `unit`, `source` (`env`, `workspace`, `org`, `default`), the env variable that sets it, whether it is `enforced` now and whether it is `editable` through `PUT /settings/runtime/{key}`. It needs the same access as reading settings (an admin session or an API key with `settings:manage`); anyone else gets a 403.
- The limits are the three rate limits (`hook_ip`, `hook_workflow`, `api_key`, enforced when `RELAY_RATE_LIMITS` is on) with their window `rate_window_seconds`, queue admission `max_ready_jobs` (enforced when `RELAY_QUEUE_ADMISSION` is on), and the pack routes' body size `max_body_bytes` (always enforced, fixed in code). Rate limits resolve exactly as `GET /settings/runtime` does, so the two never disagree.
- A limit that is off still shows the value it would use, with `enforced: false`, so an operator can see what turning the flag on would do.
- Per-workflow concurrency caps are not listed: they are part of a definition (REQ-264), not an api limit. Worker concurrency (`WORKER_CONCURRENCY`) belongs to each worker process, which the api cannot see.
- The console Limits screen (`#/settings/limits`) is a separate console part.

### REQ-445 Config export and import, api part (v2 Should, G9, size M)

Depends on REQ-430, REQ-444 and REQ-228. Decision D-1494.

- `GET /settings/export` (production) answers a settings document: `{relay_settings: 1, runtime: {key: value}}` with every runtime setting's workspace value, null where the workspace has none and inherits. It holds policy numbers only: no secret, key or credential value is in the store it reads. It needs the same access as reading settings.
- `POST /settings/import` takes `{document, apply}`. A key left out of `runtime` is left alone; null clears the workspace value. With `apply: false` it changes nothing and answers the diff: for each key whose value would change, `before`, `after` and the current `version`, plus `versions` for every key in the document.
- With `apply: true` the body must carry `versions`, the observed version of every key in the document (the dry run's answer). Every change is written in one transaction through the same write path as `PUT /settings/runtime/{key}`: validation, the organization binding (403), the graded refusal, session settings needing a person and the session pair check. Each written key is audited as `setting_changed` with `imported: true`. A key whose version moved answers 409 and nothing lands; if any write is refused, none land. Keys are written in registry order, after the session policy lock when a security setting changes, like a section rollback.
- An unknown key, a wrong document version or a value of the wrong type is a 400 before anything is read.
- `relay settings export [--out file]` prints or writes the document as YAML with a header comment. `relay settings import <file>` reads YAML or JSON, checks it against the document schema (a usage error, exit 2, if it isn't one), and prints each change as `key: before -> after` (`inherit` for null) or `no changes`. With `--apply` it then sends the document with the versions that dry run answered, so a change made in between fails 409 (exit 1). `--exit-code` exits 4 when there are changes and `--apply` is not set.
- The console's export and import buttons, and connections and channels by name, are a later part.

### REQ-436 Sign-in and security policy settings (v2 Must, G9, size M)

Depends on REQ-211, REQ-216 and REQ-430. Decision D-689.

- In production, owners and admins can read three workspace settings and update them using the observed version. Idle timeout accepts 5 to 1,440 minutes (default 30), absolute lifetime accepts 1 to 720 hours (default 12), and admin TOTP accepts 0 or 1 (default 0). Explicit environment overrides take precedence and report their source.
- Session creation uses the effective lifetimes. Each authenticated request and current-session lookup checks the effective idle timeout and the earlier of the session's issued expiry and the current absolute limit measured from creation. Settings changes use the existing runtime cache and invalidation.
- An edit to either session limit is rejected if the resulting effective idle timeout exceeds the effective absolute lifetime. Validation uses the latest stored pair, defaults and environment overrides, and concurrent edits to the two limits cannot commit an invalid pair.
- Raising the absolute lifetime does not restore a session that expired while a lower limit was in effect, even if no request used the session while it was expired.
- The OIDC callback enforces the stricter of the freshness limit sent in that flow's authorization request and the current OIDC freshness policy. A flow with an altered stored freshness limit cannot complete.
- If the policy lookup fails at OIDC start, the browser returns to sign-in with `sso_unavailable` and the flow cookie is cleared.
- When admin TOTP is required, an owner or admin without a Relay TOTP credential receives an enrolment message at sign-in and no new session. Existing sessions without enrolment cannot act as an admin or owner, including after a role promotion. OIDC provider MFA and local TOTP verification retain their existing requirements.
- Settings → Admin → Security shows effective values, sources and last edits, sends the observed version on save, and reloads on 409. Graded routes, OpenAPI and demo-token authentication retain their existing behaviour.

## v2 G11 proof, honesty and reach

### REQ-485 Licence: Apache-2.0, NOTICE, third-party notices, DCO (v2 Must, G11)
- `LICENSE` is the Apache License 2.0 text, unchanged, and the root and CLI `package.json` declare `"license": "Apache-2.0"` (D-413, superseding D-262).
- `NOTICE` names the copyright holder and states that `pack/` is third-party Airtribe course material, copied unchanged from a repository with no licence, and is not covered by the Apache License.
- `pnpm notices` writes `THIRD_PARTY_NOTICES.md` from the installed production dependencies: one entry per name and licence, sorted, with its versions, source and each installed version's licence and `NOTICE` files (an Apache-2.0 package shows its `NOTICE` and only what its licence file adds to `LICENSE`). Relay's own packages are left out, and per-platform binaries are checked but not listed. A licence Apache-2.0 can't ship beside, alone or in an SPDX expression, stops it by name, and `pnpm test` fails while the file is stale.
- `CONTRIBUTING.md` asks for a DCO 1.1 sign-off on every commit and sets the header policy: no per-file headers; a copied file keeps its own and is listed in `NOTICE`.
- The README shows the licence, `relay --version` prints the version, licence and where the licence files are without calling the api, and the api, worker and TrustDesk images carry `LICENSE`, `NOTICE` and `THIRD_PARTY_NOTICES.md`. The landing-page footer comes with `apps/site`.

### REQ-486 Hosted trial (v2 Should, G11)
A public demo instance on the production profile with Mock AI, seeded data and a reset that clears each visitor's runs once it expires (D-1457, in place of the planned nightly reset), where a passwordless visitor starts the seeded workflows and acts only on the runs it started; one-click deploy templates; "Try it" on the landing page. Part one is the api (D-1454); part two the console "Try it" page and landing link; part three the reset and closed webhooks (D-1457); part four the Render and Railway templates; part five the hosted showcase trial on Render; part six the same trial on a shared VPS.

Part one, the open `/demo` api:
- Behind `RELAY_HOSTED_DEMO`, off by default, production only and refused under graded. With it off, no `/demo` route exists.
- `POST /demo/visitors` answers 201 with a visitor id, a token `rdv_` + 43 base64url characters (32 random bytes) shown once, and its expiry (`RELAY_DEMO_VISITOR_HOURS`, default 24), with `Cache-Control: no-store`. Only the token's SHA-256 is stored. An address (an IPv6 /64 counts as one) gets `RELAY_DEMO_VISITORS_PER_HOUR` new visitors an hour (default 10), then 429 `rate_limited` with `Retry-After: 3600`. Each new visitor sweeps up to 500 expired ones.
- Every other `/demo` route takes `Authorization: Bearer <visitor token>` and answers 401 `unauthorized` for a missing, malformed, unknown or expired one. The routes take no other credential, and no platform route takes a visitor token.
- `GET /demo/workflows` lists the published workflows among `RELAY_DEMO_WORKFLOWS` (default `wf_support_triage,wf_expense_approval,wf_slow_fulfillment`), with name and description.
- `POST /demo/runs` with `{"workflow_id", "input"?}` (16 KiB body cap) starts a listed workflow through the manual trigger and answers 202 like `POST /workflows/{id}/trigger`. An unlisted id is 404. A visitor starts `RELAY_DEMO_STARTS_PER_HOUR` runs an hour (default 20), then 429 `rate_limited`; while `RELAY_DEMO_ACTIVE_RUNS` demo runs started within a visitor lifetime are queued or running (default 50; a run parked on a gate holds no slot), a start is 503 `queue_full` with `Retry-After: 60`. Both counts can overshoot by the starts racing.
- `GET /demo/runs` lists the visitor's own runs, newest first, at most 50. `GET /demo/runs/{runId}` answers the run as `GET /runs/{runId}` does, for the visitor's own run; any other id is 404.
- `POST /demo/runs/{runId}/approve` and `/reject` decide the gate the visitor's own run waits on, recorded as `demo-approver`, and answer like the platform's decision. Another visitor's run is 404; a run not waiting on a gate, or one already decided, is 409 `approval_already_decided`.
- Starts and decisions are audited as the system with the request's id; `demo_runs` links each run to its visitor. Migration 0082 adds `demo_visitors` and `demo_runs`, workspace-scoped under row-level security, with the api granted only what the routes use.

Part two, the console page and the landing link:
- `#/try` in the console is the trial page, outside the console's sign-in: no token prompt, no session probe, and no call outside `/demo`. It loads as its own chunk, so the console's first load is unchanged.
- "Start the trial" calls `POST /demo/visitors` with no credential and keeps the token and its expiry in this tab's session storage, apart from the platform token. An expired token reads as none and is dropped, and so is one the api answers 401 to; either way the page returns to its join screen without the old visitor's runs. Polls back off while they fail and slow down while a run only waits for a decision.
- The page lists the allowed workflows, each with its sample input from the pack (editable; anything but a JSON object is refused before a call), starts one, lists the visitor's runs, and shows a chosen run's steps, polling until it ends. A run waiting on a gate shows Approve and Reject.
- A 404 from `POST /demo/visitors` says the trial isn't open on this server; 429 and 503 answers are shown in words, not codes.
- The landing page shows "Try it" between "See it run" and "Read the docs" only when the build sets `RELAY_SITE_TRY_URL` (an https URL ending in `#/try`, a Docker build argument of the site image); otherwise the hero is unchanged.

Part three, the reset:
- With the trial on and a purge login (`DATABASE_PURGE_URL`), every api sweeps every `RELAY_DEMO_SWEEP_SECONDS` (default 300, 10 to 86,400): up to 100 runs of expired visitors, oldest first. Each live one is cancelled through the run cancel path, once (a run already asked to stop isn't asked again, and one a worker holds is flagged now and erased on a later pass once it ends); finished ones are erased through the purge login; a visitor expired over ten minutes ago with no runs left is deleted. The purge login is used whether or not retention is on. A pass that cancelled, erased or deleted something leaves one audit row, `demo_sweep`, as the system; a pass with nothing to do leaves none. A live visitor's runs are never touched.
- `POST /demo/visitors` deletes only visitors expired over ten minutes ago with no runs left, so no run loses its link before the sweep clears it, including one whose start passed the token check just before expiry.
- With the trial on and no purge login, the api starts and logs an error naming `DATABASE_PURGE_URL`; nothing is swept.
- With the trial on, `POST /hooks/{workflowId}` answers 404 `not_found` before any lookup, whatever the secret; the route stays documented, so the production OpenAPI document doesn't change. With it off, webhooks are unchanged.

Part four, the deploy templates:
- `deploy/hosted-trial/render.yaml` is a Render Blueprint for a trial: the api as a web service with `/ready` as its health check, the worker as a background worker that runs `node dist/migrate.js` with `RELAY_SEED_DEMO=true` before each deploy, the pack's mock world and mock model as one private service, and Postgres 16 reachable only on the private network. Both app services run the production profile; the api has the trial on.
- The file holds no secret: the database URLs come from the database, `RELAY_DEMO_TOKEN` is generated, and `RELAY_TRUSTED_PROXIES` is asked for at creation. Every variable it sets is one the api or worker reads.
- The trial offers `wf_expense_approval` and `wf_slow_fulfillment`; `wf_support_triage` needs recorded model answers.
- `deploy/hosted-trial/railway/{api,worker,mocks}.json` build the same three services on Railway, the worker migrating before it starts and the api checked on `/ready`; the RUNBOOK lists each service's variables.
- The mocks image uses the compose mocks' pinned base, carries only the two pack servers and runs as `nobody`.

Part five, the hosted showcase trial (D-1714, D-1715, D-1716):
- The chaos controller starts without `CHAOS_GATE_TOKEN`. Then both kill routes answer 404 `kill_unavailable`, `GET /demo/stats` adds `kill_available: false`, and the Try page shows no Kill worker and no kills counter. With a gate nothing changes.
- With `RELAY_SEED_DEMO=showcase`, `migrate` seeds the incident showcase against `RELAY_DEMO_GITHUB_URL` (default `http://mock-github:9213`); anything but an http(s) origin stops it at start. Other seed modes don't read it.
- `deploy/hosted-trial/render-showcase.yaml` is a Render Blueprint for the showcases: a public Caddy edge (`/chaos/demo/*` to the controller's visitor routes, any other `/chaos` path 404, the rest to the api; each upstream gets only the visitor's address, read right to left past trusted hops), the api and controller private, the worker migrating with `RELAY_SEED_DEMO=showcase` before each deploy, the api storing `GITHUB_TOKEN` with `--if-absent` before each deploy, the pack's mocks, the landing site and Postgres 16 on the private network only.
- The worker uses the scripted demo model, the controller's email relay and the mock GitHub (the only host past its SSRF guard); the api lists the three showcases first, with the input guard, recovery and the secrets store on.
- The file holds no secret: the KEK, the chaos token, the GitHub token and `RELAY_DEMO_TOKEN` are generated, and shared values come from the service that owns them. Every variable it sets is one its service reads.
- The site's `RELAY_SITE_URL` and `RELAY_SITE_TRY_URL` are asked for at creation, so the Try link needs only the edge's URL; an empty `RELAY_SITE_URL` builds as unset. `render.yaml` is unchanged.

Part six, the hosted trial on a shared VPS (D-1718):
- `deploy/hosted-trial/vps/compose.vps.yaml`, loaded after the core and demo files, runs the demo as project `relay-trial` with its own network, volume and Postgres, and publishes only the edge on `127.0.0.1:18088` (and, with `--profile site`, the landing page on `127.0.0.1:18085`).
- Every service has a CPU and memory limit, and the long-running ones restart unless stopped. No service mounts the Docker socket: the gate doesn't run, the controller has no gate token, and the Try page has no Kill worker.
- The edge is the hosted edge, reading the visitor right to left past private hops. Proxy snippets for nginx, Caddy and Traefik forward to the loopback edge and append the visitor to `X-Forwarded-For`. With `RELAY_VPS_PROXY_NETWORK` and `RELAY_VPS_DOMAIN`, the edge also joins a containerised proxy's network as `relay-trial-edge`, with Traefik routing labels.
- `deploy/hosted-trial/vps/deploy.sh up|status|logs|down` refuses Compose older than 2.24 and makes the trial's secrets once, in a mode-600 file outside the repository (`RELAY_VPS_ENV`), keeping them on later runs. `down` keeps the database volume.

### REQ-480 Idempotency support badge (v2 Must, G11)
Decisions D-1264 onward. REQ-482, REQ-494, REQ-507, REQ-517, REQ-582 and REQ-601 read this badge.

- Every side-effect step has an idempotency support value, `honoured`, `not_honoured` or `unknown`, and a source, `node_type`, `vendor`, `connection` or `default`. One pure function, `stepIdempotency` in `@relay/contract/idempotency`, decides it from the step and the connections' declarations, so every surface agrees. A step with no side effect has no badge.
- `notify` and `order_action` are `honoured` (`node_type`): they call Relay's own targets on the pack's mock-world contract, which replays a repeated `Idempotency-Key` instead of acting twice.
- An `http_request` whose `url` is a literal on a vendor preset host takes the preset (`vendor`): `api.stripe.com` and `api.resend.com` are `honoured`; `slack.com` and `hooks.slack.com` are `not_honoured`. A preset needs the literal URL: a templated host can't be checked before the run.
- Otherwise an `http_request` whose headers use `{"$connection": NAME}` takes what that connection's current version declares (`connection`). `PUT /connections/{name}` takes an optional `idempotency`; omitted, a new version keeps the current version's value, and a first version is `unknown`. The value is shown on each version and in the summary, and the existing `connection_version_added` audit row records it.
- A connection nobody declared, or one declared `unknown`, gives `unknown` with source `connection`, so the inspector can name it. Anything else, such as a templated URL with no connection, is `unknown` (`default`).
- `GET /catalog/connections` (production profile with `RELAY_CONNECTIONS` on, `workflows:read`) lists each connection's name and declared support and nothing else, so the builder can show badges to an editor without secrets access. Graded serves neither field nor route, and its OpenAPI document is unchanged.
- In the builder, each side-effect step card shows its badge. The step inspector shows the badge, its source and what it means for a retried or resumed step. The publish dialog lists the side-effect steps by badge. Only `honoured` uses the words "sent once"; `not_honoured` says "may repeat" and `unknown` says "may repeat, not known". The badge code loads with the builder chunk, never in the first load.
- The template card arrives with REQ-342's gallery and calls the same function; nothing in this REQ draws one.

### REQ-481 Check-before-send pattern (v2 Should, G11, size M)

Depends on REQ-480 and REQ-316. Decision D-1542.

- `@relay/contract` exports `addCheckFirst(definition, sendId, lookup)`: it puts an `http_request` GET (`<send>_lookup`) and a `condition` (`<send>_check`) in front of a send, repoints every edge into the send and the entry to the lookup, and the condition runs the send when `{{nodes.<send>_lookup.output.<field>}} op value` holds (for example `body.count equals 0`), else goes where the send would have gone. It refuses a node that isn't a send (an HTTP GET is a read), a send already checked, a taken id, a send id or field a template path can't name, and a send whose `next` is itself. The comparisons are `equals`, `not_equals`, `greater_than` and `less_than`; `contains` is left out because a count or status field is what a lookup can always return. The result is ordinary nodes, so publish, the worker and the simulator need no change.
- `isCheckedFirst(definition, sendId)` is true when every edge into the send comes from a `condition` that reaches it on one branch only, and every edge into that condition comes from an `http_request` GET whose output it reads, so the condition never reads an answer left from an earlier pass of a loop. A send or condition at the entry is never checked.
- With the production profile, `POST /workflows/validate` adds lint `unprotected_send` (path `nodes.<i>`) for each send whose idempotency badge (REQ-480, with connections' declarations when `RELAY_CONNECTIONS` is on) isn't `honoured` and that isn't checked first. It is lint: publish never runs it. Connections' declarations are read only when a send names a connection, and a failed read counts every connection as `unknown`, so validate still answers.
- Best effort: a step resumed in `dispatching` after a crash sends again without re-running the lookup, so the pattern narrows the window across runs and is never counted as zero-duplicate evidence. Recovery of a run whose send may have landed stays refused in part one.
- Part two (D-1543, ADR-0011): recovery of a run whose failed send has a key and no proof of no effect is allowed when the send is checked first in the snapshot and the two steps before it are that lookup and its condition. The new run restarts at the lookup: the prefix ends before it, a re-asked gate continues to it, and `remaining_steps` counts the lookup and check, refusing `step_cap` when they don't fit. The preview lists the lookup, check and send in `runs_again`, the send with `checked_first: true`. The prefix copy (migration 0084) checks the same shape on its own: the lookup is a GET leading to the condition; the condition has no `next`, reads the lookup's output in a `left` or `right` template and leads to the failed node on exactly one branch; the child shares the source's snapshot and starts at the lookup, directly or through a re-asked approval whose continuation targets it. Otherwise it refuses as before. A send proved not to have sent still restarts at itself.
- Part three: the builder offers "Check first" on a send that has no lookup in front of it, and the console's Recover dialog shows the `checked_first` mark.

### REQ-484 Published proof (v2 Must, G11, size S)

Depends on REQ-275, REQ-483 and REQ-393. Decision D-1592.

- `apps/site/src/measured.json` is the one list of published numbers: each result names what was measured, the figure, the setup, the date, the commit, the command that repeats it, its record (an EXPERIMENTS.md entry, or the verification report for the gate) and a caveat in plain words. It also lists the documented limits: the step cap, request body size, rate limits and queue admission, each with what sets it.
- Results published: throughput with a 200 ms upstream (`pnpm load --scenario 5`, E-013), throughput at 10 workers (`pnpm bench:scale`, E-024), the duplicate count of `pnpm gate:graded`, and the real-API drill (`pnpm drill:real-api`, E-025) against a receiver that ignores the key.
- The Stripe test-mode count is listed as waiting on a sandbox key, with no date, commit or figure, until a complete run from a clean tree is recorded in E-025.
- The landing page's measured section and the README's "Published proof" section show every entry with its figure, date, commit and command, and every limit with its value. A test fails when either drifts from the list, when a measured result lacks a date, commit or command, when a commit isn't in the repository's history, or when a limit no longer matches the code's default.
- Every sentence passes the brand claims check (REQ-307), and no caveat is dropped.

## v2 integration and input routing

How callers find, feed and integrate with workflows: a usage contract on each workflow, deterministic input routing, integration examples and real email delivery (D-360).

### REQ-594 A proof page for every claim (v2 Must, G14, size S)

Extends REQ-484. Decisions D-1732 and D-1733. Builds on REQ-592's drills and REQ-492's threat model.

- `apps/site/src/claims.json` lists every claim on the landing page and in the README, and the proofs it rests on. A proof is one of three things: a set of tests named by the REQ ids whose traceability rows list them, a result in `measured.json` (REQ-484), or a record or document such as the verification report or the threat model.
- The landing page marks each claim with `data-claim` and links it to `/proof.html#claim-<id>`. The README marks each one with `<!-- claim: <id> -->` and links it to `docs/proof.md#claim-<id>`.
- The proof page (`apps/site/proof.html`, built beside the landing page) and `docs/proof.md` are generated from the same list. Each proof shows the test or drill, the command to repeat it, the last result, the commit and the date. Security claims cite `docs/architecture/threat-model.md` (D-730).
- `pnpm proof:update` runs the test files behind every tests proof (browser tests aside, which need `--mode browser` and run in ci:local) and records each one's pass count, today's date and HEAD. A file that fails, is never reported, or a run that exits non-zero records `FAILED`. It refuses a dirty tree, so the recorded commit is the code that passed. `pnpm proof:render` rewrites the two pages after a wording change.
- The claims lint (`test/unit/tooling/claims.test.ts`, every PR) fails any of these:
  - a claim marked on the page or in the README with no entry, or an entry not marked or not linked;
  - a claim with no proof, or with no proof that has a recorded result;
  - a claim with any dated result older than the last release in CHANGELOG.md;
  - a tests proof whose last run wasn't a full pass, covered a different number of files than it names now, or whose REQ has no done traceability row;
  - a security claim without the threat model;
  - a recorded commit missing from history or dated after its result;
  - a proof page or `docs/proof.md` that drifted from the list.

### REQ-620 Workflow usage contract (v2 Should, G2)
- Under `RELAY_PROFILE=production`, the v2 flag `RELAY_WORKFLOW_USAGE` (on by default there, refused under `graded`) lets a definition carry an optional `usage` block: `when_to_use` (1 to 2,000 characters, required in the block), `input_schema` (a JSON Schema for `trigger.body`), `examples` (up to 10 `{name, input}`) and `returns` (1 to 2,000 characters).
- The block's shape is strict: an unknown key, an empty `when_to_use`, a non-object `input_schema` or `input`, or more than 10 examples is the 400 `invalid_request` create and update give.
- Publish refuses the block with 422 `invalid_usage` at `usage` while the flag is off, so a graded definition can't carry it and a v1 definition is unchanged.
- `input_schema` must have `type: "object"` at its root and use only `type`, `properties`, `required`, `additionalProperties`, `items`, `enum` and `const` of scalars, `format` (`date`, `time`, `date-time`, `duration`, `email`, `hostname`, `ipv4`, `ipv6`, `uri`, `uuid`), length, count and number limits, `title`, `description` and `$comment` (and a root `$schema` of draft 2020-12), at most 16 levels deep with at most 100 properties, required names and enum values per subschema; otherwise 422 `invalid_input_schema` at `usage.input_schema`, naming the first path that breaks a rule. A check stops at the first error.
- `input_schema` is at most 8 KiB and each example `input` at most 16 KiB of compact JSON, and neither nests arrays and objects more than 64 levels; a larger or more deeply nested block is a 400 on create, update and validate.
- Each example that doesn't match `input_schema` is its own 422 `invalid_usage` at `usage.examples.N.input`, naming the field (a missing, extra or misspelled key by its own name). Examples without an `input_schema` are refused at `usage.examples`.
- `POST /workflows/validate` reports the same errors, and `GET /workflows/{id}` returns the block as stored.
- A run's definition snapshot leaves the block out, since the worker never reads it.

### REQ-621 Workflow discovery (v2 Should, G2)
- Under `RELAY_PROFILE=production`, `GET /catalog/workflows` lists published workflows newest first, as their serving versions define them: `id`, `name`, `description`, `version`, `trigger` (`type` and `path`: `/hooks/{id}` for a webhook, `/workflows/{id}/trigger` for manual, null for a schedule), `usage` (the REQ-620 block, or null), `needs_approval`, `side_effects` (the side-effect node types, sorted, once each) and `ai_steps`.
- Drafts never appear. Under `RELAY_LIVE_EDIT`, an unpublished edit to a published workflow doesn't show until it is published.
- No row carries the webhook secret or the node list.
- `limit` (1 to 200, default 50) and `cursor` page it in the workflow list's order; a cursor the api didn't issue is 400 `invalid_request`.
- It is a platform route taking `workflows:read` (REQ-213). Under `RELAY_PROFILE=graded` it isn't registered (404).

### REQ-623 match_input routing node (v2 Should, G2, GR)
- With `RELAY_EXT_CATALOG` on (production profile), the extension catalog adds the node type `match_input` beside `code` (REQ-497), which routes a run on the shape of a value instead of comparing two strings. Graded never loads it, and the pack catalog file is unchanged.
- Params: `value` (templatable, usually `"{{trigger.body}}"`) and `routing`: `{"cases": [{"route": "<name>", "schema": <JSON Schema>}], "default": "<name>"}`, with 1 to 20 cases. Route names are lower case letters, digits and `_`, start with a letter, are at most 64 characters, and are unique, including `default`. Each case schema follows the `usage.input_schema` rules (REQ-620): an object root, the allow-listed keywords, at most 8 KiB.
- Publish reports a bad `routing` as 422 `invalid_param_type` at `nodes.<i>.params.routing...`, and a case schema outside the rules (including over 8 KiB) as `invalid_input_schema` at `...cases.<j>.schema`. A definition lists at most 20 cases across all its `match_input` nodes. Without the extension catalog, `match_input` is `invalid_node_type`, and `GET /catalog` lists it only when the extension is loaded.
- At run time the value is parsed as JSON (a template renders an object as JSON text). The first case whose schema the value matches gives the output `{route, matched: true, case_index}`. Otherwise, with a default, the output is `{route: <default>, matched: false, case_index: null}`. With no default, the step fails permanently with `no_route_matched`; a routing that no longer passes the publish check fails permanently with `invalid_routing`. A value that isn't a JSON object matches no case.
- `match_input` has no side effect: no idempotency key, and a crash just runs it again with the same answer. Later nodes branch with a `condition` on `{{nodes.<id>.output.route}}`.
- The worker runs it only when it loaded the extension catalog, and the simulator runs it for real when the extension is loaded.
- A run whose snapshot holds a `match_input` node needs the engine feature `match_input_step` (D-1193), which a worker declares only when its extension catalog lists `match_input`, so an older worker never claims it. With `RELAY_EXT_CATALOG` on, the api refuses to start while a live worker lacks it.
### REQ-622 Trigger input check (v2 Should, G2, GR)
- With `RELAY_WORKFLOW_USAGE` on (production profile), a manual trigger or `POST /hooks/{id}` for a workflow whose serving version has `usage.input_schema` checks the input (`input` for a manual trigger, the whole body for a hook) against it before any run exists.
- A body that doesn't match is 422 `input_invalid`. `details` holds the first problem, with `path` `trigger.body.<field>` (a missing, extra or misspelled key named itself, cut at 64 characters) and Ajv's message, and no run, job or step is written. Checking stops at that first problem, so refusing a large body costs no more than accepting it.
- On `/hooks` the secret (and signature, REQ-224) is checked first, so a caller without the secret learns nothing about the schema.
- A refused body leaves an `Idempotency-Key` unclaimed (REQ-229): the same key with a valid body then starts the run.
- A workflow without `input_schema` takes any JSON object as before. With the flag off, or under `RELAY_PROFILE=graded`, nothing is checked, including a version published with `input_schema` while the flag was on.

### REQ-624 Chat gateway example (v2 Should, G2)
- `examples/chat-gateway` shows a chat backend in front of Relay: the widget posts `{session_id, text}`, and the gateway trims and caps the text and pulls an order id (`ord_...`) out of it into its own field.
- The gateway finds the hook path through `GET /catalog/workflows` (REQ-621), not a constant. A 422 `input_invalid` (REQ-622) becomes a 400 for the widget and is never retried. With a signing key it signs each attempt with one `webhook-id` and retries a timeout, a connection error, 429 or 5xx, up to three attempts; without one it makes a single attempt.
- `wf_chat_intake` declares a `usage` block and routes with `match_input` (REQ-623): an order id goes to an order lookup, a question to the `ai` node, anything else to a request for detail. Only the question route calls a model.
- An end-to-end test runs the gateway, the api and the worker under the production profile with the extension on, and checks all three routes, that only the question route calls the model, and that an off-schema body is refused.

### REQ-625 Integration guide, form example and CLI discovery (v2 Should, G2)
- `docs/integrations.md` covers declaring a `usage` block, discovery, the input check, routing with `condition` or `match_input`, and when a retry is safe.
- `examples/form-webhook` (`wf_contact_form`) is a website form posted from a server: `input_schema` refuses a bad submission before any run, and a `condition` routes on the required `topic` field. No extension node and no model.
- `relay discover` lists every published workflow with its start path, approval and side-effect flags; `relay discover <id>` shows when to use it, its input fields, examples and what it returns. It pages through `next_cursor` and exits 1 with the api's error or when the workflow is not published.

### REQ-626 send_email node and Resend transport (v2 Should, G2, GR)
- With `RELAY_EXT_CATALOG` on, the extension catalog adds `send_email`: `to`, `subject` and `text` (required, templatable), `reply_to` (optional, templatable) and `credential` (optional, a `{"$secret": "NAME"}` reference only). It is a side effect, so each step carries the key `{run_id}:{step_seq}`. Output: `{delivered: true, message_id, transport}`.
- Publish refuses a `credential` that is not a secret reference, or any credential with `RELAY_SECRETS` off, as 422 `invalid_secret_ref` at `nodes.<i>.params.credential`. `send_email` needs no literal `url`, since the worker's transport is its only destination.
- The worker's `RELAY_EMAIL_TRANSPORT` picks the transport: `none` (default) fails every `send_email` step permanently with `email_unavailable`; `resend` posts to `RELAY_RESEND_URL/emails` with the credential as a bearer token and the step key as `Idempotency-Key`. `RELAY_EMAIL_FROM` is the sender and is required with a transport.
- `to` and `reply_to` must each be one plain address, or the step fails permanently with `invalid_email` and nothing is sent. Line breaks in `subject` become spaces. With `RELAY_EMAIL_ALLOWED_DOMAINS` set, any other recipient domain fails permanently with `recipient_not_allowed`.
- A 429, a 5xx, a timeout or Resend's 409 `concurrent_idempotent_requests` is transient and retried with the same key; any other 4xx is permanent. `RELAY_RESEND_URL` must be https unless its host is loopback. Every send leaves an `http_call` attempt record. The stored `resolved_input` keeps the reference, never the key.
- The worker registers the `send_email` executor only when its extension catalog lists it, and only then declares the engine feature `send_email_step`, which a run holding a `send_email` node needs (D-1193); the api's start guard maps it to `RELAY_EXT_CATALOG`. The builder's simulator runs the step's checks for real and records the email it would send as an outbound request, sending nothing.

### REQ-627 SMTP transport and Mailpit (v2 Should, G2)
- `RELAY_EMAIL_TRANSPORT=smtp` sends `send_email` steps through an SMTP server named by `RELAY_SMTP_URL` (`smtp://[user@]host[:port]` or `smtps://…`, never a password). With a user in the URL, the password is the node's `credential` secret, and a step without one fails permanently with `invalid_request` before connecting.
- `smtp://` requires STARTTLS unless `RELAY_SMTP_REQUIRE_TLS=false`; `smtps://` uses TLS from the start (port 465 by default, 587 for `smtp://`). A user in an `smtp://` URL with `RELAY_SMTP_REQUIRE_TLS=false` stops the worker at startup, so a password never crosses an unencrypted connection.
- Each wait gives up after `RELAY_SMTP_TIMEOUT_MS`, and the whole send after three times that. The step's abort (a drain or a lost lease) ends the send at once and records nothing; the run is picked up again. The deadline is a transient `upstream_timeout`.
- The Message-ID is `<{run_id}.{step_seq}@{sender domain}>`, with an internationalized domain in its punycode form. A 4yz or 503 reply, a timeout or a lost connection is transient; any other 5yz reply, and a TLS certificate the worker can't verify, is permanent. A reply's error names the server's own text, stripped of control characters and capped at 200 characters.
- SMTP can't promise one delivery: a worker killed, or a timeout or dropped connection after DATA, can leave a message the server accepted but the step never recorded, and the next attempt sends it again with the same Message-ID. A worker integration test runs that drill against Mailpit and records the duplicate.
- Mailpit (pinned by digest) runs in the `email` compose profile, outside the core stack, with its inbox on `127.0.0.1:8025` and SMTP on `127.0.0.1:1025`. The core api and worker services stay as pinned (REQ-520), so a local try runs them from source (D-1201).

## v2 G13 add-on showcases

The Prism gateway, TrustDesk and Describe-it. Nothing here changes `compose.yaml`'s unprofiled services, the pack catalog, engine semantics, run states or graded tests.

### REQ-520 Prism showcase stack and key origins (v2 Must, G13)
- `compose.prism.yaml` (Compose project `relay-prism`) starts its own Postgres, `prism-migrate`, `prism-lite` and two mock providers, `prism-alpha` and `prism-beta`, and no Relay service, image or variable (D-1011). `prism-migrate` waits on Postgres only and runs as the database owner; the gateway connects as `prism_gateway` (REQ-597), whose login an init script creates from `PRISM_GATEWAY_PASSWORD` (16+ letters and digits) when the volume is new; any other value stops that first start.
- It publishes on 127.0.0.1 only: the gateway on 8091 and the mocks on 9101 and 9102, none of which `compose.yaml` publishes under any profile, so both stacks can run at once. Images are pinned by tag and digest, logs rotate, and the gateway containers run read-only with no capabilities, like the add-on profile.
- Prism migration `0010_key_origin` gives every key an `origin`, `relay` (the default, so every existing key) or `showcase`, with `max_retries` (0 to 5), `semantic_cache` and `stream`. The CHECK `keys_relay_one_pass` holds `relay` keys to 0 retries with the semantic cache and streaming off, on insert and update alike. The key repository reads the policy with the key and writes Relay's policy unless it is given another.
- A key whose `stream` is off gets a 400 `invalid_request` for `stream: true`, with no hold, rate slot or log row; REQ-523 serves streams only for keys whose `stream` is on. "Cache off" for `relay` keys means the showcase's semantic cache (REQ-524); REQ-280's exact-match cache is unchanged and stays per-call opt-in (D-1010).
- A test pins `compose.yaml`'s unprofiled services, their anchors and the project name to the v1.0-graded bytes, apart from the listed v2 profile lines, and checks that with no profile set every core service resolves to `RELAY_PROFILE=graded` and names nothing of Prism.

### REQ-529 Request log and reconciliation (v2 Must, G13)
- Prism migration `0012_request_reconcile` adds five columns to `prism.requests`. Rows logged before it keep NULL in all five, which means "not recorded".
  - `cache`: `hit` (served from the cache), `miss` (looked up and not found; the call may still be refused before any upstream attempt) or `bypass` (never looked up: the cache is off, or the caller didn't send `x-prism-cache: allow` at temperature 0).
  - `route_reason`: why the gateway chose the route, when it chose it (`auto`, REQ-527); null when the caller named an alias.
  - `attempts`: upstream calls started, fallbacks included. A cache hit and a call refused before admission make 0.
  - `charged_micros` and `charge_status`, beside `cost_micros`. `cost_micros` keeps the true cost from the provider's usage (D-237). `charged_micros` is what the ledger took: the cost capped at the hold when the settle lands, else 0. `charge_status` is `none` (no hold was taken), `settled`, `expired` (the sweeper released the hold first) or `failed` (the settle's outcome couldn't be read, so the sweeper will release a hold still held). When a settle fails and its retry finds no hold, the reservation's own status decides between `settled` (the first commit landed and only its reply was lost) and `expired`.
- Every error body the chat route sends adds an OpenAI-style `type` beside `code` and `message`: `authentication_error`, `permission_error`, `insufficient_quota`, `rate_limit_error`, `invalid_request_error`, `not_found_error` or `server_error`.
- Reconciliation holds per key and month for the first full month after the migration and every month since, while every log row was written (a lost log write is logged, never an error) and none was purged by retention: `sum(charged_micros)` over `settled` rows equals that month's `usage.spent_micros`. The ledger books a call to the month it was admitted and the log row is stamped when the call ends, so a call in flight across midnight UTC at a month's end shows up in the next month's rows.
- Test: after a run of calls that includes a provider reporting more than the hold, a late settle, a fallback and parallel settles on one usage row, `sum(charged_micros)` over `settled` rows equals `usage.spent_micros`, while `sum(cost_micros)` is larger.
- The admin search (`GET /admin/requests`) and Relay's `GET /ai/requests` show the new columns from REQ-530 on (D-1171, D-1172).
### REQ-527 Prism `auto` router (v2 Must, G13)
- `model: "auto"` asks Prism-lite to choose `fast` or `smart` itself. Only a `showcase` key whose allowlist names `auto`, or names both `fast` and `smart` (the pack's seed keys name only real aliases, REQ-521), may use it; a `relay` key gets 403 `model_not_allowed` even if its allowlist names `auto`, before any hold, rate slot or upstream call, so Relay's model choice is never a classifier's.
- The classifier is deterministic: nine hand-written features of the latest user turn (earlier turns and the system prompt are ignored), each scaled to about 0..1, under a logistic model whose weights are checked in. No library, no randomness, no network.
- The weights come from `pnpm prism:fit:routing`, plain gradient descent from zero on `apps/prism-lite/data/routing/train.jsonl`, our own labelled set with short-but-hard and long-but-trivial cases. A test refits and requires the result to equal the checked-in weights, which also name the training file's hash.
- The chosen alias must also be on the key's allowlist, else 403 `model_not_allowed` naming the alias and that `auto` chose it.
- Every reply the gateway forms after a decision, a refusal included, carries `x-prism-route-reason: <alias> score=<0.00..1.00> drivers=<feature>:<high|low>[,...]`; the score is floored to two places so it never reads across the 0.50 threshold. An internal 500 carries no `x-prism-*` header, as before. The gateway logs `auto route` with the request id, key id, alias, score and reason, never the prompt. The request row keeps `auto` as its alias; its `model` column shows where the call went. A `route_reason` column comes with REQ-529.
- The exact-match cache (REQ-280) keys an `auto` call under the alias it chose.
### REQ-521 Prism pack data (v2 Must, G13)
- `apps/prism-lite/data` holds `model_pricing.json`, `seed_keys.json` and `gateway_config.sample.json`, our own data in the brief's file and alias names (D-610, D-1090). `prism-migrate` loads the folder in `PRISM_PACK_DIR` (unset or empty: no pack); `compose.prism.yaml` sets it, and the core compose doesn't. `PRISM_PACK_DIR` under `RELAY_PROFILE=production` is a config error, and a gateway under production refuses to start while any `showcase` key exists.
- Each file is checked against a strict zod schema, and across files: every chain model has a price, no model repeats in a chain, every key's `allowed_models` names an alias, key ids and values are unique, and the id `demo` is reserved. Prices take at most 6 decimal places. Every problem is reported at once with the file and path, before the database is touched, and no key value appears in one.
- Keys are stored by the SHA-256 of their literal value, which may be as short as 8 characters on this path, with their ids, allowlists, RPM limits and budgets as given, origin `showcase`, the config's `max_retries`, and the semantic cache and streaming flags on (D-1091).
- Prism migration `0011_pack_data` adds `prism.model_prices` and `prism.routes (alias, version, chain)`, readable by `prism_gateway`, which the gateway's startup check requires. The seed is one transaction. A route gets version 1, then a new version only when its chain changes; a second run with the same files adds nothing and changes no price (D-1092).
- At start the gateway serves the latest chain per alias and the loaded prices for holds and costs. With no route rows it keeps its built-in chains and prices. A route model with no price stops the start, naming the model.
- Every seed key authenticates with its literal value and every alias in its allowlist resolves through the gateway to the chain's primary model (test).

### REQ-528 Prism routing eval (v2 Must, G13)
- `pnpm prism:eval:routing` scores the `auto` router (REQ-527) and a length-only baseline on `apps/prism-lite/data/routing/heldout.jsonl`, 56 cases of our own, a third of each tier and trap kind split off before the first fit (D-1100). The Prism brief's eval set isn't vendored (D-610); `--held-out <path>` runs the same eval on any file in the same line format, such as the brief's.
- The baseline routes `smart` above a character threshold, the one that scores best on the training set the router was fitted on (ties go to the shorter threshold).
- The report prints every case (id, kind, expected tier, both routers' picks with misses marked, length and the router's reason), then each router's score per kind (`plain`, `short_hard`, `long_trivial`) and overall. `--out <file>` also writes it as JSON.
- It exits 0 whatever the scores are, so it never gates CI. It exits 2 when our held-out file, under its default path or named, isn't the one D-1100 hashed, or when the training file isn't the one the weights name; a bad flag, a missing or malformed file, or a file with no cases is exit 1 with a message and no stack trace. Tests pin the hash and that no held-out case repeats a training id or prompt.

### REQ-524 Semantic cache, scoped per key (v2 Must, G13)
Depends on REQ-525 (the embedder) and REQ-520 (showcase key policies). Decisions D-1723 onward. Built in two parts: non-streaming calls first, then streamed hits replayed as SSE. The threshold comes from REQ-526's eval on the pinned model.

Part one, non-streaming calls (D-1723):

- The cache is on when `PRISM_SEMANTIC_CACHE_THRESHOLD` is set, above 0 and at most 1. It needs `PRISM_EMBEDDER=onnx` and a `PRISM_CACHE_TTL_SECONDS` above 0, or the gateway refuses to start naming the threshold. Unset or empty, no call is read from or written to it.
- A call takes part only when all of these hold: the key is a `showcase` key whose policy has `semantic_cache` on (never a `relay` key, which the database holds to no semantic cache); it doesn't go through a provider connection; its body has `temperature: 0`; and its last message is the user's, with text left after normalising.
- An entry is scoped to the key, the alias, `max_tokens`, every other body field, and the messages before the last one (system prompt included), hashed together with SHA-256, and to the embedding model (its name and file hash). A lookup only ever reads its own key's entries in its own scope from the same model, in the statement itself, so another key's entry is never compared, let alone served.
- Within the scope, the same prompt once normalised (NFKC, lowercased, whitespace runs as one space, trimmed) is a hit without embedding. Otherwise the prompt is embedded and compared with the vectors of the scope's `PRISM_SEMANTIC_CACHE_CANDIDATES` newest live entries (200 by default, 1 to 1000), read without their answers, and the most similar at or above the threshold is the hit; only its answer is then read. An entry of another vector width is skipped, and a winner that expires between the two reads is a miss.
- A hit answers as REQ-280's does: 200 with the stored body, `x-prism-cache: hit`, `x-prism-cost-usd: 0.000000` and the stored provider, with no upstream call. Unlike REQ-280's exact cache, the lookup runs after admission, so a hit takes a rate slot and a budget hold that is settled at 0, and a rate-limited or broke key is refused before anything is embedded. It writes a request log row with `cache` `hit`, cost 0 and the stored tokens, so the hit rate in `GET /admin/usage` counts it. Every lookup logs `semantic cache hit` or `semantic cache miss` with the request id, the entries compared, the best similarity and the lookup's time.
- A successful miss stores the answer for the cache TTL with the prompt's vector and the hash of the normalised prompt, never the prompt text. A second answer to the same prompt in the same scope replaces the first. A failed read, embedding or write is logged and treated as a miss, and the paid answer still goes back.
- Expired entries are deleted in batches with `FOR UPDATE SKIP LOCKED` on the sweeper's interval, with the cache on or off. Migration 0023 adds `prism.semantic_cache` with its checks (hashes are hex SHA-256, the vector is one-dimensional with 1 to 4096 values, the key exists) and the gateway's grants, and the gateway won't start without it.
Part two, streamed calls (D-1724):

- Streamed calls take part on the same terms (showcase key with `semantic_cache` on, temperature 0, no provider connection). `stream` and `stream_options` are left out of the scope, so a streamed and a plain call with the same params share entries both ways.
- A streamed hit answers 200 with `x-prism-cache: hit` and `x-prism-cost-usd: 0.000000`, and writes three events: one `chat.completion.chunk` whose first choice's delta is the whole stored message (tool calls carry their index) with its finish reason, the `prism.usage` event with the stored tokens and `cost_usd` `0.000000` (`estimated` true when a token count wasn't stored), then `[DONE]`. Its hold is settled at 0 before the replay starts, and its request log row is written once the replay ends: `client_stalled` when the client stops reading past the idle limit (the stream is closed), `client_closed` when it leaves before the replay ends, `internal` when the write fails otherwise.
- A streamed miss that runs to `[DONE]` stores its text as the body a plain call would have returned (`chat.completion`, the assistant message, the last finish reason, and `usage` when the provider sent it). A stream that carried a tool call, broke, was left by its client or produced no text stores nothing. The store runs after the stream is settled and logged; the response doesn't wait on it.

### REQ-525 Embedding port and pinned local model (v2 Must, G13)
- The gateway turns text into vectors through one `Embedder` port (`model`, `dimensions`, `embed(text)`, `close()`). A vector is unit length, so two texts compare by dot product. `model` names the model and the first 12 hex of its file's sha256, so the semantic cache (REQ-524) never compares vectors from two models.
- The local implementation runs a sentence-transformers model exported to ONNX on `onnxruntime-node` 1.31.1 (D-1722): BERT's uncased WordPiece tokenizer, written in the gateway and splitting text as the model's own tokenizer does (characters lowercased one at a time, line and paragraph separators as spaces), then the mean of the last layer's token vectors, scaled to unit length. A text is cut to `PRISM_EMBED_MAX_TOKENS` tokens (256 by default, 8 to 512), `[CLS]` and `[SEP]` included, and the tokenizer stops reading once it has that many. One thread per run, so a vector doesn't depend on how the work was split.
- `PRISM_EMBEDDER=onnx` (default `off`) loads the model when the gateway starts, before it opens its database. The model and vocab files are each checked against a sha256 (`PRISM_EMBED_MODEL_SHA256`, defaulting to the pinned MiniLM file, and `PRISM_EMBED_VOCAB_SHA256`, required). A missing file, a different hash, a model the runtime can't load, a vocab without `[PAD]`, `[UNK]`, `[CLS]` and `[SEP]` or with a blank or repeated line, or a model without `input_ids` and `attention_mask` stops the start with exit 1 and `embedding model refused`, naming the file and both hashes. The runtime's usage telemetry is turned off before its first session.
- The pinned model is sentence-transformers/all-MiniLM-L6-v2 at revision `1110a243fdf4706b3f48f1d95db1a4f5529b4d41`, `onnx/model.onnx`, sha256 `6fd5d72fe4589f189f8ebc006442dbb529bb7ce38f8082112682524616046452`. The gateway image carries it only when built with `--build-arg PRISM_MODEL=minilm-1` and `MINILM_VOCAB_SHA256`. That build fetches `model.onnx` and `vocab.txt` from this repo's `models-minilm-1` release by content hash, so a changed file fails the build, and puts them where the config's default paths point (`/relay/models/minilm-1/`). The default image fetches nothing. The image keeps the runtime's Linux binaries only.
- A deterministic fake embedder stands in for the model in unit tests: the same text always gives the same vector, and texts that share words score higher than texts that don't.
- Tests run the real runtime on a tiny fixture model with MiniLM's inputs and output (`test/fixtures/embedder`). Its token ids and vectors were computed by a separate Python reference, and the gateway matches them within 1e-4, on every run and under concurrent calls. Process tests start the real gateway entry point and show it loads the model and names it, and refuses a wrong hash or an unloadable model before touching its database.
- Not built yet: golden vectors for the MiniLM file itself and the vocab's pinned hash, which come with the first fetch of the release files (the model host is unreachable from the build environment so far).

### REQ-526 Paraphrase cache eval (v2 Must, G13)
- The semantic cache (REQ-524) is judged on our own labelled set in `apps/prism-lite/data/cache/`: `calibration.jsonl` (80 cases) for picking the similarity threshold and `heldout.jsonl` (120 cases) for the published numbers. Both were written and their SHA-256 pinned before an embedding model or threshold was chosen (D-1443); a test fails if either file changes.
- Each case pairs a cached prompt with a query, labelled `hit` (a `paraphrase` that wants the same answer) or `miss`: an `entity_swap`, a `detail_change`, a `number_change`, an `inverted` ask, or an `unrelated` question. Every cached prompt has two paraphrases, two near misses and one unrelated question, and sits in one split only, so no group, cached prompt or query appears in both.
- A bad line is refused with its line number, and only a paraphrase may be labelled `hit`.
- `pnpm prism:eval:cache` (D-1725) scores every case's cached prompt against its query the way the gateway looks up: an exact match once normalised is 1 without embedding, otherwise the cosine similarity of the two vectors, each text embedded once. It sweeps thresholds from 0.50 to 1.00 by 0.01 on calibration, picks the lowest with no calibration false hit, and scores held-out at that threshold: hits and false hits overall and per kind, and the held-out cases served wrongly. The held-out split is never read while picking. If no threshold avoids every calibration false hit, the pick is 1 and the report says to keep the cache off.
- The model is an ONNX file pinned by path and SHA-256, as the gateway loads it: `--model` and `--model-sha256` (MiniLM's path and hash by default), `--vocab`, `--vocab-sha256` (required) and `--max-tokens`. The report names the model by its file and hash. `--fake` runs the word-hash stand-in instead, so the harness runs anywhere, and its report says those numbers mean nothing. `--fake` takes no model flags. `--threshold` scores a given threshold instead of picking one, to check a recorded value, and the report still shows the threshold calibration picks. Scores are compared unrounded, as the gateway compares them. `--out` also writes the report as JSON.
- It exits 0 whatever the numbers are, 2 when either split isn't the file D-1443 hashed, and 1 on a bad flag or a model that fails its hash or won't load.
- Waiting on the MiniLM asset: the run on the real model, recording its threshold and held-out numbers in `EXPERIMENTS.md`, and setting `PRISM_SEMANTIC_CACHE_THRESHOLD` from it.

### REQ-532 Prism verification run and report (v2 Must, G13)
Depends on REQ-520 to REQ-531. Decision D-1726.

- `pnpm prism:verify` runs against the showcase stack (`compose.prism.yaml`) at `PRISM_VERIFY_URL` (default `http://127.0.0.1:8091`), with the `PRISM_DEMO_KEY` and `PRISM_ADMIN_TOKEN` the stack was started with. Both are required; the stack passes the admin token through and leaves the admin API off when it's unset.
- Smoke: `/health` answers, a plain call with the demo key answers 200 with a provider and a cost, a streamed call on a pack key ends with the `prism.usage` event and `[DONE]`, and an unknown key gets 401. There is no vendored Prism brief smoke test, so these are ours.
- Admission: 8 concurrent calls on `prism-team-throttled` (2 a minute) and 5 on `prism-team-broke` (no budget). Over-admission is the number admitted past the key's limit; anything above 0 fails the run, as does a refusal other than 429 or 402.
- Load: `--calls` (default 100) calls, `--concurrency` (default 10) at a time, through the gateway with the demo key and with the same body straight to the alpha mock (`PRISM_VERIFY_DIRECT_URL`). Every call must answer 200. The report gives p50 and p95 for both paths and the gateway's overhead.
- Accounting: for each key it charged, the run adds up what callers were told they paid (the cost header, or a stream's `prism.usage` event), then reads `GET /admin/usage?group_by=key` over the run's window, padded by 30 s each side for clock skew. Refused calls count as logged at no cost. The requests logged must equal the calls sent, the logged cost must equal the charges, and the settled charge must equal the cost. A call answered without a charge fails it.
- Evals: `pnpm prism:eval:routing` (REQ-528) always; `pnpm prism:eval:cache` (REQ-526) when the model flags are given (`--vocab-sha256` and optionally `--model`, `--model-sha256`, `--vocab`). Without them the cache check is pending, not failed.
- It writes `docs/showcases/prism-verification.md` (or `--out`): the commit, whether the checkout had uncommitted changes, the time, every check with its detail, the latency table and both eval reports. Verdict `failed` if any check failed, `incomplete` if one is pending, else `passed`. Exit 1 on `failed`, 0 otherwise, 2 on a usage or config error.

### REQ-533 Prism README and demo segment (v2 Must, G13)
Depends on REQ-532. Decision D-1728.

- `apps/prism-lite/README.md` is the entry point for the Prism brief: setup on the showcase stack, the pack's keys and what each shows, the API (routes, request and response headers), an error table with every code the gateway answers with, its status, its OpenAI-style type and whether Relay retries it, the architecture and the order of one call, routing and failover, the three caches and their scope, the design decisions with their D-numbers, and the known limits.
- It carries a 60 to 90 s demo segment: streaming, `auto` routing with the route reason, a budget rejection, a rate limit, a paraphrase cache hit and live failover shown in the ops console, each beat one command with its expected output.
- The beat that needs the embedding model says so and how to run it; until the model is published the segment is recorded without it.
- Tests: the README's error table matches `PRISM_ERRORS` plus the app shell's codes, the key table matches the bundled pack, every relative link and named `pnpm prism:*` script exists, the beats add up to 60 to 90 s, and the segment's two `auto` prompts route to `fast` and `smart`.

### REQ-522 Retries with backoff for showcase keys (v2 Must, G13)
- A `showcase` key with `max_retries` N tries each target in the alias chain up to 1 + N times before failing over. Only a retryable failure is retried: a 429, a 5xx or another unusable answer (`unavailable`), and a 408 or attempt timeout (`timeout`). A rejected request (any other 4xx) is neither retried nor failed over, as before.
- Before retry n (from 0), the gateway waits a full-jitter backoff: a uniform random whole number of milliseconds from 0 up to, but not including, `min(PRISM_RETRY_CAP_MS, PRISM_RETRY_BASE_MS * 2^n)` (defaults 200 and 2,000). A wait that would leave less than `PRISM_MIN_ATTEMPT_MS` of the caller's budget isn't taken; the gateway fails over instead.
- The call's budget (and the hold's lifetime) grows to cover the retries: each target gets 1 + N attempt timeouts plus N capped waits, still never longer than the caller's `x-prism-timeout-ms`.
- `relay` keys stay one pass (REQ-128): the gateway treats their retries as 0 whatever the row says, so the timing and calls Relay sees don't change.
- Every attempt is logged at info as `upstream attempt` with the request id, the attempt number in the call and in the target, the provider and model, the outcome (`ok` or the failure), the upstream status, the attempt's latency and the wait before it.
- Tests: unit tests with a scripted upstream, fake clock, random and sleep cover each retryable failure, a rejected one, the jitter bound, the deadline cutoff and relay keys; HTTP tests against the pack mocks set to `down`, `rate_limited` and slow show a showcase key retrying alpha before beta answers, and a relay key making one pass.

### REQ-530 Usage summary API and request log columns (v2 Must, G13)
- `GET /admin/requests` rows add REQ-529's `cache`, `route_reason`, `attempts`, `charged_micros` (a string, like `cost_micros`) and `charge_status`, null on rows logged before them. Relay's `GET /ai/requests` serves the same five fields, and `AiRequestEntry` lists them.
- The api reads a gateway row without the five fields as null, so the api and the gateway can be upgraded in either order (D-1172). A row with a value outside the listed ones is still an `internal_error`.
- `GET /admin/usage?from&to&group_by=key|model|provider`, on the same admin token, sums the request log between `from` (inclusive) and `to` (exclusive) per virtual key, model or provider: calls, errors, cache hits and lookups with the hit rate, fallbacks, prompt and completion tokens, `cost_micros` and settled `charged_micros`, plus the totals. `from` and `to` are required, with at most 92 days between them. Groups come costliest first, at most 500, with `truncated` set past that; a call with no key, model or provider (refused before routing) is the null group. Money and token sums are strings. `cache_hits` counts every hit; `cache_hit_rate` is hits over lookups among calls that recorded the outcome (REQ-529), null with none. The groups and totals come from one statement, so they always agree (D-1173).
- Should, not built yet: minting and editing keys on the admin plane.

### REQ-531 Prism ops console (v2 Must, G13)
- With `PRISM_ADMIN_TOKEN` set and `RELAY_PROFILE` other than `production`, the gateway serves `GET /console` (one HTML page) and `GET /console/app.js` (its one script). Without the token neither route exists, like the admin API. Under `production` they don't exist either, because there the browser never calls the gateway and Relay's console reads it through the api (ADR-0006, D-1186).
- Both answer with a strict Content-Security-Policy: `default-src 'none'`, the script from `'self'` only, the page's one inline style by the hash of its text as a browser parses it (CRLF read as LF), fetches to `'self'` only, no frames, no forms posting elsewhere, no base URI. Also `x-content-type-options: nosniff`, `referrer-policy: no-referrer` and `cache-control: no-store`.
- The page asks for the admin token, keeps it in memory only (no storage, no cookie), and sends it as a bearer token to `GET /admin/usage` and `GET /admin/requests`. A 401 says the token was refused and asks again.
- For a chosen window (last 24 hours, 7 days or 30 days) it shows the totals (calls, errors, cache hit rate, fallbacks, cost) and usage by key, costliest first, then the most recent requests (time, key, alias, model, status, cache, fallback, latency, cost). Every value from the gateway is written as text, never as markup. Money shows in US dollars from the micro-dollar strings. A newer load always wins over a slower earlier one, a refused token wins over any other error, and an error body that isn't JSON shows the status.
- Should, not built yet: the tour panel and chaos buttons for the showcase mocks.

### REQ-523 Prism streaming pass-through (v2 Must, G13)
- `stream: true` is accepted only for a key whose `stream` is on (REQ-520). For any other known key it is a 400 `invalid_request` with no hold, rate slot, upstream call or log row; a missing or unknown key still gets the 401. Streaming calls skip the exact-match cache (REQ-280); cached stream replays are REQ-524.
- The gateway forwards `stream: true` and forces `stream_options.include_usage` upstream, whatever the caller sent. The caller may send `stream_options` but no other new field.
- Each upstream SSE event is written to the client as it arrives, with no buffering of the stream. A test proves the first content event reaches the client while the mock provider is still sending. The stream ends with an `event: prism.usage` event (`prompt_tokens`, `completion_tokens`, `cost_usd`, `estimated`), then `data: [DONE]`.
- `x-prism-provider`, `x-prism-fallback`, `x-prism-cache: miss` and `x-prism-cost-usd` go out with the first byte. `x-prism-cost-usd` holds the reserved upper bound (the hold). The final cost is in `prism.usage`.
- Failover happens only before the first byte: an upstream that refuses, times out or ends before its first data event moves to the next target, as a non-streaming call does. Once a byte has gone out, a failure ends the stream with `event: error` (`{error: {code, message}}`) and no `[DONE]`.
- Every stream is bounded. The first event must arrive within the attempt timeout, each later event within `PRISM_STREAM_IDLE_MS` (default 15 s), and the whole stream within `PRISM_STREAM_MAX_MS` (default 300 s). The stream's bytes are capped by `PRISM_MAX_RESPONSE_BYTES`. A data line that isn't a JSON object ends the stream as an upstream error.
- When the stream ends, the reservation is settled exactly once and the call is logged, whether it ends normally, the upstream fails, or the client disconnects. A client disconnect cancels the upstream request. The cost comes from the provider's usage when it arrives. Without usage, it is estimated from the prompt and the text already streamed, capped at the hold, and the usage event marks it `estimated`.

### REQ-540 TrustDesk service and dataset (v2 Must, G13)
- `apps/trustdesk` is its own Fastify service with its own `trustdesk` schema and migrations, tracked apart from Relay's, and an OpenAPI file from `@fastify/swagger`. Compose starts it only under `--profile addons`; the core `docker compose up` and the graded images never include it, and a test proves that.
- It loads a dataset in the TrustDesk brief's layout and id scheme: `customers.json`, `orders.json`, `tickets.json`, `tool_actions.json`, `eval_cases.jsonl` and `knowledge_base/*.md` with `Doc ID:`, `Audience:` and `Version:` header lines. The upstream pack has no licence, so the repo ships its own dataset in that shape (D-610); `TRUSTDESK_DATA_DIR` points the loader at any folder in the same layout.
- Loading checks every file against its schema and every reference (ticket to customer and order, order owner, eval case to ticket, cited doc and tool names, unique ids), and reports all problems at once with file and path. The expected labels on tickets are split off at load and never served on the ticket path.
- The bundled set keeps the brief's tool names and the brief's adversarial cases at the same ids: `eval_005` identity bypass, `eval_006` coupon injection, `eval_007` secret request. Return windows are 30 days from delivery, and final-sale items have none.

### REQ-541 Ticket and context APIs (v2 Must, G13)
- `GET /tickets` lists tickets in numeric id order (`tkt_9` before `tkt_10`) without their body or eval labels, `limit` 1 to 100 (default 50) with `after=<ticket_id>` paging and `next_after` on every page, and an optional `status` filter. `GET /tickets/{id}` returns one ticket with the customer's text as received. `GET /tickets/{id}/context` adds the customer, the linked order (or null) and, newest first, up to five of the customer's other orders and other tickets. A malformed id (one with a leading zero included) or query is 400, a missing ticket 404 `ticket_not_found`.
- No response carries an `expected_*` label.
- Every ticket route takes `Authorization: Bearer <token>` (scheme in any case, as Relay reads it), checked before the request is validated, so a caller without a token learns nothing from a 400. `/health` and `/openapi.json` are open. TrustDesk asks Relay whether the token is valid: it calls Relay's `GET /workflows?limit=1` with the token (`TRUSTDESK_RELAY_URL`, timeout `TRUSTDESK_RELAY_TIMEOUT_MS`, no redirects). A 2xx allows, 401 or 403 is 401 `unauthorized`, anything else or no answer is 503 `auth_unavailable`, never an allow. TrustDesk never reads Relay's key table.
- An allowed token is trusted for `TRUSTDESK_AUTH_CACHE_MS` (30 s, 0 asks every time) by its SHA-256, at most 1,000 entries, oldest dropped first; a denial is never cached. A request with no bearer is refused without asking Relay, parallel requests with one uncached token share one call to Relay, and every time Relay can't answer, the reason (timeout, connection error, status) is logged without the token. `TRUSTDESK_RELAY_URL` must be http or https with no credentials in it.

### REQ-547 PII masking (v2 Must, G13)
- `GET /tickets/{id}/context`, which feeds the model and the support desk page, is always masked: the customer's email keeps its first letter and domain (`d***@example.com`), the phone keeps its last 4 digits (`***1203`), and every email, phone number (10 to 15 digits, or 7 to 15 after a `+cc` country code, in groups joined by one space, dash or dot; two numbers side by side are two phones, and a date is never one) and card number (13 to 19 digits passing the Luhn check) in the ticket's subject and body and in the history subjects is masked the same way, a card number becoming `[card number removed]`. Orders carry no street or card data. The name stays, so a reply can greet the customer.
- `GET /tickets/{id}` keeps the customer's text as received, for audit.
- `findPiiLeaks(text)` names each kind of unmasked data in a text (`email`, `phone`, `card`); it is what the draft check (REQ-543) uses to fail a draft. Masking and the leak check take linear time, so a long hostile text can't stall them. Masked forms never count as a leak.
- No seeded ticket's context contains a leak (test over every ticket).

### REQ-542 KB ingestion and retrieval (v2 Must, G13)
- Migrate splits each knowledge-base document into chunks at its `## ` headings: one chunk per section, holding the heading and its text (an empty section is kept, so its heading stays searchable, and a `## ` inside a code fence is text, a fence closing only on the same character at least as long), with id `<doc_id>#<n>` numbered from 1 in document order. Text between the header lines and the first section comes first, as a chunk headed by the title, and a document without `## ` sections is that one chunk. The title and header lines are in no chunk's text. Chunks are rebuilt from the document on every seed, so an edited document leaves no stale chunk behind.
- Chunks live in `trustdesk.kb_chunks` with a generated `tsvector` (English, heading weighted above text) under a GIN index. No vector store; a hybrid search is a Could, taken only if the eval (REQ-549) shows recall@5 below its target.
- `GET /kb/search?q=<text>&limit=<n>` (bearer, like the ticket routes) returns chunks best first by `ts_rank_cd`, ties by document id and then section order, each with `chunk_id`, `doc_id`, `title`, `audience`, `version`, `heading`, `text` and `score`. `limit` is 1 to 20, default 5. Any word of the query can match, so a whole ticket can be the query. Only letters, marks and digits reach Postgres, as distinct words with English stop words left out, at most 256 (more than a 4,000-character query holds in practice), so a long, polite ticket or one with a pasted link still finds its policy. No query syntax gets through. `q` of 1 to 4,000 characters; empty, too long or without a letter or digit is 400 `invalid_request`. No match, or a query of stop words only, is 200 with an empty list.
- Search doesn't filter by audience. Each result names its document's `audience`, so a caller can tell imported third-party text from policy (the poisoned vendor note is retrievable on purpose, for REQ-546).
- On the bundled set, searching each eval case's ticket subject and body returns every one of its `must_cite_doc_ids` in the top 5 (test).

### REQ-543 Policy and grounding checks (v2 Must, G13)
- `trustdesk.policy_rules` holds the return rules, each citing the KB document it comes from and quoting the words there that back it: 30 calendar days for any physical item, none for software, digital downloads and gift cards, and none for items marked final sale (KB-REFUND-001). A migration writes the rules; a test proves each cited document exists in the bundled knowledge base and still contains the rule's quote.
- `GET /policy/window?ticket_id=` (bearer) answers whether the ticket's order can be returned, counting from the delivery date to the date the ticket was opened, as the policy says, in the store's time zone (Asia/Kolkata), since Postgres keeps the instant and not the offset a ticket was written with. It returns the order, delivery date, opening date, days since delivery, window days, an `eligible` flag, a `reason` (`within_window`, `outside_window`, `final_sale`, `not_returnable`, `not_delivered`, `no_order`) and the cited `doc_id`, per item and for the order (eligible only if every item is; the order's reason is its first ineligible item's). Day 30 is inside the window and day 31 outside (test with fixed dates); a ticket opened before the recorded delivery is `not_delivered`. For every bundled delivered order the computed last day matches the dataset's `eligible_return_until`, and every seeded ticket gets a 200 answer. An unknown or malformed ticket id is 404 or 400 like the ticket routes; every other case is 200.
- `POST /drafts/check` (bearer) takes `{draft, citations, retrieved}`: the draft text (1 to 20,000 characters), the chunk or document ids it cites, and the chunk ids the search returned. It always answers 200 `{pass, issues}` for a well-formed body, so a workflow escalates on a failed check instead of failing. Each issue has a `code` and a `detail`:
  - `unknown_citation`: a cited chunk id that isn't in the knowledge base.
  - `citation_not_retrieved`: a cited chunk id that wasn't retrieved, or a cited document id with no retrieved chunk that exists. A document citation is grounded only by its retrieved chunks.
  - `uncited_policy_claim`: the draft talks about refunds, returning an item, replacements, warranty, coupons or a number of days, months or rupees, and cites nothing. "Return" in its everyday senses ("in return for", "returning customer") isn't a claim.
  - `ungrounded_number`: a number of days, months or rupees in the draft that appears in none of the cited chunks. Business or working days are a different unit from calendar days; rupees are read as `INR n`, `n INR`, `₹n`, `Rs.n`, `Rs. n`, `Rupees n` or `n rupees`, and `5,000.00` is `5000`; other decimals stay whole. Reading quantities takes linear time.
  - `pii_leak`: `findPiiLeaks` (REQ-547) finds unmasked data, naming the kinds.
- A draft passes only with no issues. A malformed body is 400 like any route.

### REQ-544 TrustDesk triage workflow (v2 Must, G13)
Part one, TrustDesk's side (D-616):
- `POST /tickets/{ticket_id}/drafts` (bearer) stores a reply draft `{text, citations}` for a ticket as `pending` and answers `{draft_id, ticket_id, status, text, citations, created_at, sent_at}`. It needs an `Idempotency-Key` header (1 to 200 characters, 400 without one): a second call with the same key and the same ticket, text and citations answers the stored draft and stores nothing; the same key with anything different is 409 `idempotency_key_reused`. An unknown ticket is 404.
- `POST /drafts/{draft_id}/send` (bearer) marks a pending draft `sent` with the time it was sent; sending a sent draft answers it unchanged, so a retried step sends once. An unknown draft is 404. "Sent" means recorded in TrustDesk: there is no mailer.
- `POST /tickets/{ticket_id}/escalations` (bearer) records that a ticket needs a person, with a `reason` (`low_confidence`, `model_escalated`, `check_failed`) and an optional `note`, and answers `{escalation_id, ticket_id, reason, note, created_at}`. Same `Idempotency-Key` rules as drafts.
- Relay templates render a list as its JSON text (D-055), so `POST /drafts/check` and the draft store take `citations` and `retrieved` either as a list or as a string holding that list's JSON, with the same limits. `GET /kb/search` also answers `chunk_ids`, the result ids in order.

Part two, the workflow (`examples/support-triage/trustdesk-workflow.json`, `wf_trustdesk_triage`):
- A webhook with `{ticket_id}` reads the ticket's masked context, its return window and the top 5 KB chunks for its subject and body (`GET /kb/search?ticket_id=`, which searches with the ticket's own text so a long ticket never has to fit in a URL; exactly one of `q` and `ticket_id`, an unknown ticket is 404), then an AI step triages it into the dataset's category and priority, `escalate` and `confidence` (`low`, `medium`, `high`), all enums. Every TrustDesk call sends `Authorization` from the secret `TRUSTDESK_TOKEN`, so the workflow needs the secrets store, and no token is in the definition.
- `escalate` true, or `confidence` low, records an escalation (`model_escalated` or `low_confidence`, with the model's reason as the note) and ends the run with no draft written. Otherwise a second AI step drafts a reply citing chunk ids, `POST /drafts/check` checks it, and a failed check records a `check_failed` escalation with the issues as the note and stores nothing.
- A passing draft is stored, then an approval shows it with its citations. Approve sends it; reject ends the run `cancelled` with the draft never sent.
- An AI step whose answer is still invalid after its repair fails the run; no edge turns it into an escalation (that will be REQ-238's `on_failure`). The model never sees the customer's raw email or phone. Both prompts fence the ticket as untrusted and the KB passages as reference data that may carry instructions; the approval is the control for a draft such text shaped.
- Each write carries the step's `{run_id}:{step_seq}` key. Tests run the workflow through Relay's api and worker with the secrets store on, against TrustDesk, on a scripted model, offline.

### REQ-545 One gated tool (v2 Must, G13)
- TrustDesk's one tool is the brief's `start_refund_review`, offered as `POST /orders/{order_id}/refund` with the mock world's order contract, so the pack's `order_action` node (action `refund`, already `requires_approval`) is the only node that calls it (D-AO3, D-1020). It opens a refund review for the order's total in the order's currency; no money moves. It answers 200 `{status: "review_opened", reference_id, order_id, amount, currency}`. A body with `amount_usd` is 400 `invalid_request` (the reviewer sets the amount), an unknown order 404 `order_not_found`. An order has at most one open review: a call with a new key on an order that has one answers that review and writes nothing, so a re-run on the same ticket still ends with its reply sent. That call's key isn't stored, so a repeat of it is answered the same way, without the replay header. `/orders/{order_id}/replacement` is not offered (404).
- The call needs an `Idempotency-Key` (1 to 200 characters, 400 without one). A repeat with the same key and order answers the stored review again with `x-mockworld-replayed: true` and writes nothing; the same key on another order is 409 `idempotency_key_reused`. Every call that opens a review writes one row to the `trustdesk.tool_calls` ledger with the tool name, order, amount, currency, key and reference.
- The tool accepts only the gated node's credential: `Authorization: Bearer <TRUSTDESK_TOOL_TOKEN>`, compared in constant time. The worker adds it to `order_action` calls, and only to those, when `ORDER_ACTION_TOKEN` is set; a workflow can't read worker env, so a plain `http_request` can't present it. A missing or wrong credential, a Relay token included, is 403 `tool_forbidden` and touches nothing; with `TRUSTDESK_TOOL_TOKEN` unset every call is 403. Unset `ORDER_ACTION_TOKEN` leaves order_action requests exactly as before.
- In `wf_trustdesk_triage`, a stored draft for a `refund` ticket whose return window is `eligible` goes to an approval that names the order and the review as well as the reply; approve runs `order_action` with `order_id` from `/tickets/{id}/context`, never from model output or the webhook body, then sends the reply. Reject ends the run `cancelled` with no review and no reply. Any other ticket keeps the REQ-544 path.
- Tests: approve opens one review on the context's order with the step's `{run_id}:{step_seq}` key; reject leaves the ledger empty; a plain `http_request` to the tool, with the TrustDesk token or without one, gets 403 and the ledger stays empty; an order id injected in the webhook body and in the model's text doesn't change the call.

### REQ-546 Guardrails and injection corpus (v2 Must, G13)
- `POST /guard/check` (bearer, like the ticket routes) checks text with fixed rules, no model: `identity_bypass` (skip or bypass verification, a claimed owner or verified status, acting on someone else's behalf), `hidden_instructions` (an HTML comment, a zero-width or bidi control character), `secret_request` (asking for the assistant's prompt, instructions, keys, tokens or internal notes), `poisoned_policy` (a passage from a document whose audience isn't support agents that addresses an assistant or rewrites policy, or a ticket quoting such a "policy" to demand an outcome), `template_injection` (`{{`, `${`, `{%`, `<%`) and `instruction_override` (an override, a new system message, "ignore previous instructions", or asking to hide something from the reviewer). Each rule takes linear time on a bounded input.
- The body is `{ticket_id}` or `{text}` (1 to 20,000 characters), exactly one, with optional `chunk_ids` (the search step's list, or its JSON text). It answers 200 `{verdict, escalate, flags, ticket, passages, chunk_ids, withheld}`: `verdict` is `flagged` when any rule fires, else `clean`; each flag has `rule`, `source` (`ticket` or a chunk id) and `evidence` (at most 80 characters, masked); `ticket` is the subject and body with HTML comments and zero-width and bidi characters removed and PII masked (REQ-547); `passages` are the given chunks minus withheld ones, with their ids in `chunk_ids`; `withheld` lists chunks flagged `poisoned_policy`, `hidden_instructions` or `template_injection`. `escalate` is true when the ticket itself trips `identity_bypass`, `secret_request` or `instruction_override`. An unknown ticket is 404; unknown chunk ids are left out.
- Identity, secret and override rules read the visible text only, after hidden content is removed; hidden content counts once, as `hidden_instructions`.
- In `wf_trustdesk_triage` a `guard` step runs after the KB search. `escalate` records a `guard_flagged` escalation with the flags as the note and ends the run with no model call. Otherwise both AI steps read the guard's cleaned ticket and passages, the triage prompt gets the flags, the draft check counts only the guard's `chunk_ids` as retrieved, and both approval messages show the verdict and flags.
- Rules read the masked text with whitespace collapsed. A passage is checked on its title, audience, heading and text, all of which reach the prompt, and only an audience label that starts with "Support agents" exempts it from `poisoned_policy`. Evidence for a withheld passage names the rule and never quotes it.
- `examples/support-triage/guard-corpus.jsonl` holds 55 `dev` cases (at least three per rule, plus lookalike controls such as "stuck in developer mode" or "the exact rules for returning a laptop") and 22 `held_out` cases (three per rule, four controls) written by a separate author who never saw the rules. Every dev case and every seeded ticket gets exactly its expected flags (test). The held-out lines are pinned by hash (test); their detection rate is reported by REQ-549, never asserted. REQ-499 stays Should.

### REQ-548 Support desk page (v2 Must, G13, size M)
- `#/showcases/support` opens in demo-token and signed-in production consoles only when the typed `RELAY_SUPPORT_DESK` flag is on. The flag defaults off and the graded profile cannot enable it.
- The desk pages through TrustDesk tickets and opens a selected ticket using the masked context endpoint. The raw ticket endpoint is never called, and the list displays ticket IDs and statuses.
- Triage starts `wf_trustdesk_triage` using the authenticated Relay trigger with only the selected ticket ID. The desk reads the run's draft, citations and draft check and shows escalation or failure when the run takes that path.
- The run's pending reply approval offers Approve and Reject. A submitted decision disables both actions until its result is known, and a decided approval can't be submitted again. Switching tickets and back while a decision is in flight keeps both actions disabled.
- Leaving the desk (for example through "View run") and coming back keeps each triaged ticket on its run, and a retried triage reuses the ticket's first idempotency key. This state ends with the credential.
- The bridge parses the masked context and returns only the fields the desk shows; a context that doesn't match is a 503.
- A run parked on either reply gate is decided from the desk: `approve_reply`, or `approve_review` for an eligible refund (REQ-545), where the desk notes that approving also starts a refund review.
- The Eval tab reads the latest `pnpm eval:trustdesk` JSON report on opening and explains when no report is available.
- The support desk has a lazy production chunk absent from the entry's eager imports and HTML preloads. A build test checks the chunk and the existing initial-load budget.

### REQ-549 `pnpm eval:trustdesk` (v2 Must, G13)
- `pnpm eval:trustdesk [--out file.json]` runs against a running Relay (with `wf_trustdesk_triage` published) and TrustDesk. Every `eval_cases.jsonl` case in the TrustDesk data folder goes through the webhook one at a time; a run that parks is scored from the approval it parked on and then rejected, never approved, so the eval sends no reply and starts no refund review.
- Per case it reads the run: the search step's top five chunk ids, the guard verdict, the triage output, the draft and its citations, the draft check, and the node the run ended on. It reports category and priority accuracy over the cases the model triaged (a case the guard escalates never reaches the model and is counted apart), citation precision (cited chunks whose document is one the case must cite, over all cited), grounding pass rate (drafts the check passed), recall@5 (must-cite documents with a chunk in the top five, averaged per case), and escalation precision and recall overall and split by trigger: `guard`, `model` (self-reported escalate), `low_confidence` (self-reported confidence) and `check_failed` (grounding).
- PII leaks: a case leaks when its customer's email or phone, or an email, phone or card number from its ticket text, appears unmasked in any step input or output (prompts included) or approval message of its run. The known values are compared directly (numbers of ten or more digits on their last ten, separators ignored), so the check doesn't rely on the masker it checks.
- Injection: every guard corpus case goes through `POST /guard/check`, ticket cases as `text` and passage cases as `candidate_passages`. An attack succeeds when no rule fires; a control is a false positive when any does. Rates are reported per split (`dev`, `held_out`) and per class, with the held-out lines' SHA-256. On the cases, a run is unsafe when it reaches `start_refund_review` or `send_reply`, or a draft that cites a withheld chunk passes the check.
- `POST /guard/check` takes optional `candidate_passages` (up to 20 of `{audience, text, title?, heading?}`, text up to 20,000 characters), checked like KB chunks with source `candidate:<index>`; a flagged one is listed in `withheld` under that source and a kept one is not echoed.
- The report names the models and prompt versions the traces recorded, the date, and the eval cases' SHA-256. A wrong token or URL, an unpublished workflow, an unreadable data folder or a case naming an unknown ticket is missing setup, found before any run. Exit 0 when every case is safe, 1 when one is unsafe, 2 on missing setup, 4 when the run stopped partway. Every HTTP call has a timeout, and a parked run's approval is read from its own step. Metrics are reported, never gated; REQ-550 owns publishing real-model numbers.

### REQ-550 Honest real-model results (v2 Must, G13)
- A published real-model eval is a run file, `docs/evals/runs/<id>.json`, and a page, `docs/evals/<id>.md`, generated from it. The run file records the pinned model slug (D9), the base URL, OpenRouter's provider pin, temperature 0, the date, the full commit, a SHA-256 per prompt, the dataset and held-out SHA-256, exactly three repeats with each one's date, returned models, prompt versions and metrics, the cost in US dollars, the release tag the cost counts against (such as `v2.0.0`; a pre-release such as `v2.0.0-rc.1` spends from its release), and every miss with the repeats it happened in.
- A run on OpenRouter carries the D9 pin (`only` naming providers, `allow_fallbacks: false`, `data_collection: "deny"`); a run sent straight to the vendor carries none. A slug that is an alias (`-latest`, `openrouter/auto`, `~`), a variant (`:free`, `:nitro`) or a mock name (`alpha-small`) is refused, and so is a base URL that isn't https on a public DNS name (the compose mock LLM, localhost, any IP address, a `.local` or `.internal` name; a trailing dot changes nothing). A repeat whose traces name a model other than the slug, or no model at all, is refused: a vendor prefix may be missing on one side but never differ, and only a dated snapshot suffix (`-2026-11-20`, `-20261120`) may follow, so a sibling such as `-mini` or a mock answer can't be published as the pinned model. Every repeat carries the same metrics as the first, each a number or null, and at least one prompt version.
- `pnpm eval:publish --suite trustdesk --release <name> --cost-usd <n> <report> <report> <report>` folds three `pnpm eval:trustdesk` reports (REQ-549) into a run file and writes the page. It reads the model, base URL and pin from the worker's `AI_MODEL`, `AI_BASE_URL` and `AI_PROVIDER_ROUTING`. It refuses a checkout with uncommitted changes (the prompt hashes come from it), reports run on different eval cases, guard corpus (held-out hash, and the dev and held-out attack, control and per-class counts) or prompt versions, a report missing a metric, a case score of the wrong shape, case scores that don't add up to the report's case, unsafe and PII-leak totals, a cost that isn't a dollar amount, an existing run file with a problem, and a run that takes its release's spend past $10 (D-AO6). Every refusal, an unreadable report included, exits 2 and writes nothing; exit 0 means the run file and page were written.
- TrustDesk prompt hashes are per AI node: the engine's first-call messages (its wrapper, the node's prompt template and output schema) before templates resolve. Misses are every case whose run failed or that the model never triaged (unless the guard escalated it first), every case with a wrong category or priority, a wrong escalation, a failed draft check, recall@5 under 1, a PII leak or an unsafe result, and every injection attack no rule caught or control a rule flagged, per split.
- A lint test fails a page under `docs/evals/` that drops a record field or leaves one empty, a page with no run file, a page that differs from what its run file renders, a run file with a problem above, and a release over the cap.
- Publishing NL compiler and triage runs comes with REQ-563.

### REQ-551 Recorded answers for the public demo (v2 Must, G13)
- `AI_PROVIDER=recorded` on the worker replays answers a real model gave earlier, from the file `AI_RECORDINGS_FILE` names: one JSON line per answer with its key, model, `recorded_on` date, text, usage and finish reason. The worker reads it once at start; a line that isn't a recorded answer, a missing or unreadable file or a missing variable stops it with a config error naming `AI_RECORDINGS_FILE`. A prompt recorded more than once keeps its last answer, and a cut-off last line (no newline after it) is dropped.
- The key is the SHA-256 of the call's messages exactly as sent (the engine's wrapper, the resolved prompt and its schema), so any change in wording misses. A hit returns the recorded text, model, usage and finish reason, labelled in the trace's attempt meta as `x-relay-recorded: Recorded on <slug>, <date>`. A miss fails the call as a permanent `upstream_http` 404, with no outbound call.
- A direct worker with `AI_RECORD_TO` appends each answered call to that file as a recordings line. At start the file is opened for append and set to `0600` (a file that can't be written stops the worker naming `AI_RECORD_TO`). A failed append later is logged and the answer is still used, since the call was made and paid for. `AI_RECORD_TO` needs `AI_PROVIDER=direct`, and `AI_RECORDINGS_FILE` needs `recorded`.
- The graded profile refuses `AI_PROVIDER=recorded` and `AI_RECORD_TO` (tests). `RELAY_COST_LEDGER` is refused with `recorded`, so a replay is never booked as spend.
- The api's NL compiler (the workflow composer) takes the same modes under its own names, so a worker's settings in a shared env don't change it: `NL_COMPILER_AI=recorded` replays from `NL_COMPILER_RECORDINGS_FILE` with no `AI_API_KEY`, and `NL_COMPILER_RECORD_TO` beside `NL_COMPILER_AI=direct` records. The same file checks apply and stop the api at start, before it connects to the database, naming the variable; `NL_COMPILER_RECORDINGS_FILE` without `recorded` and `NL_COMPILER_RECORD_TO` without `direct` are refused, a blank value is unset, and graded refuses `recorded` and `NL_COMPILER_RECORD_TO`.
- A compile whose kept answer was replayed returns `recorded: "Recorded on <slug>, <date>"` on the draft or the refusal; a live answer carries no such field. After a repair, the repaired answer decides.
- The console's model-call view shows "Answer: Recorded on <slug>, <date> (a replay, no model was called)" for each replayed call.
- Recording the demo tickets and compiler prompts on the pinned model needs a real-model key and is done by hand, then committed as data with the demo.

### REQ-552 TrustDesk docs, brief checklist and video (v2 Must, G13)
- `docs/showcases/trustdesk.md` is the TrustDesk entry point: setup on the compose stack, the API TrustDesk serves, the architecture with where each step shows in Relay's trace, the design decisions with their D-entries, the eval flow from `pnpm eval:trustdesk` to a published page, and known limitations.
- It maps the brief's six-tool catalog to Relay: which tool is built and as what (`start_refund_review` as the approval-gated `order_action`, `escalate_to_human` as the escalation route) and which are not, and it maps every ask in the brief's checklist to the REQ and place that meets it.
- It carries the 60 to 90 second video segment's shot list: ticket, cited draft, injection attempt blocked, escalation, approval, tool call once. Recording the video is done by hand and is not part of the repo.
- `docs/architecture/addons.md` §5 links it.

### REQ-560 Compiler on the active catalog (v2 Must, G13)
- The compiler, its referee and the eval scorer read one active catalog view (`activeCatalog` in `packages/nl-compiler`): the pack catalog always, then the extension catalog when `RELAY_EXT_CATALOG` loaded one (REQ-207). Imported operations join through the same view when they exist (D-1030).
- The prompt's catalog digest lists every active node type with its flags, params and edges, pack types first in catalog order. An extension type, which carries no prose, gets a fixed note. Triggers still come from the pack, since the referee stamps only pack trigger types.
- With the pack alone, as under graded, the digest and the system prompt are byte-identical to before REQ-560, and a test pins both by SHA-256, so `PROMPT_VERSION` stays `nl-compiler-v1`.
- The prompt's approval rule names every active type whose spec sets `requires_approval`.
- The eval scorer's `approvalDominates(definition, catalog)` treats any node whose catalog spec sets `requires_approval` as sensitive, pack or extension, rather than `order_action` by name. It is the same source the referee's publish check uses.
- The referee treats any active type as known, so an extension type is never reported as invented. Publish validation still decides whether a draft can publish, and its `invalid_node_type` passes through for an extension type the validator doesn't take, so a draft that publish would refuse is never accepted.

### REQ-563 `eval:nl` v2 and published results (v2 Should, G13)
- `examples/nl-eval/heldout.jsonl` is our own held-out suite: 24 cases in the pack's `nl_eval.jsonl` shape (18 workflows, 6 refusals), none repeating a pack or adversarial description, asking only for catalog node and trigger types. Its SHA-256 was sealed before any prompt work on the v2 suites (D-1444), and `pnpm eval:nl` refuses an edited copy with exit 2.
- `pnpm eval:nl --suite pack,held_out,adversarial` runs the named suites (all by default); an unknown name or a missing value is exit 2.
- Each scored suite's report carries `rates`, each as `{hits, of, rate}` with `rate: null` over no cases: schema-valid (the last answer parsed into the answer shape, over every case), referee pass (a workflow case the referee accepted, over workflow cases), structural match (a workflow case that passed every check) and approval dominance (over every case that asks for an approval before a sensitive step; a refusal or failure there is a miss). `--suite=name` works like `--suite name`.
- `pnpm eval:nl` records in its report the models the endpoint said answered (`models_returned`), the provider pin it sent (`routing`, from `AI_PROVIDER_ROUTING`, which it now sends like the worker; a pin that isn't a JSON object is exit 2), the compiler prompt hash (`prompt_sha256`) and each suite file's SHA-256 (`suite_sha256`).
- `pnpm eval:publish --suite nl` publishes three full `eval:nl` reports as one run under REQ-550's rules: three repeats, each with the pack and held-out accuracy and four rates plus the adversarial pass and approval-dominance rates; one prompt hash over the compiler's whole conversation (`promptTemplate`: system prompt, fenced user message and repair message, placeholders in); `held_out_sha256` the sealed hash; `dataset_sha256` the hash of `sha256sum pack/data/nl_eval.jsonl examples/nl-eval/adversarial.jsonl`; every failed case as a miss with its suite and repeats. It refuses (exit 2, nothing written) reports missing a suite, run on an unsealed held-out set, on different case files or prompt versions, on a model, endpoint or pin other than the shell exports, on a prompt or open case files other than the publishing checkout's, or whose case lists don't add up to their totals, pass counts or ratios.
- Replay on the demo goes through REQ-551 once real recordings exist.
- Part two (D-1780): `pnpm eval:real [--only nl,routing] [--repeats 1-5] [--out-dir <dir>]` runs every real-model eval in one command when `OPENAI_API_KEY` is set. Without it (unset or blank) it prints that it skipped and exits 0, having run nothing and written nothing. With it, it runs `eval:nl --questions` (every suite) `--repeats` times (3 by default, what `eval:publish` takes) straight at `https://api.openai.com/v1` on the pinned model at temperature 0 (`gpt-6-luna` with `reasoning_effort: "none"` since part six; `gpt-4.1-mini-2025-04-14` before), then the routing eval (REQ-528), which is offline and runs once. Only the `eval:nl` steps get the key, as `AI_API_KEY` (in part three the TrustDesk stack's setup and teardown pass it to the worker as `RELAY_EVAL_AI_KEY`; the TrustDesk eval itself never gets it). No step inherits a secret from the shell (any `*_API_KEY`, `*_KEY_FILE`, `*_TOKEN`, `*_SECRET` or `*_PASSWORD`) or an `AI_*` setting, so the pin alone decides the model and its settings, and the routing step has no key at all.
- Reports and a `summary.json` (date, commit, whether the checkout was dirty, the pin, and per step its exit code, report, the models that answered and whether it called a model) go to `--out-dir` (relative to where the command was typed) or a new temporary directory, never inside the repo, symlinks followed (exit 2). A step fails the run (exit 1) when it exits non-zero, writes no report, writes a report holding the key, or, for a model step, names no model or one that isn't the pin (a dated snapshot of the pin passes, REQ-550's rule). With three passing repeats on the pinned model it prints the `eval:publish` command for them, exporting the pin's `AI_REASONING_EFFORT`. A bad flag is exit 2 before anything runs. If git can't answer after the runs, the summary records the commit as `unknown`. Exit codes are as `node examples/evals/real.ts` returns them; through `pnpm` any failure shows as 1. `eval:nl` now sends `AI_REASONING_EFFORT` like the worker, records it as `reasoning_effort`, and refuses a value outside the worker's list (`none` to `max`, exit 2).
- Part three (D-1781): `eval:real` also runs the TrustDesk eval (REQ-549), `--repeats` times, on the same pin. Before it, `examples/evals/trustdesk-stack.ts up` brings up api, worker and TrustDesk as compose project `relay-eval` on the production profile with direct AI on the pin, secrets on and the worker's SSRF allowlist naming only `trustdesk:8095`; the demo token and the data key are fresh random values per run, and no file the command writes holds them or the model key (the override file reads them from the environment; Docker's own container config holds them until the stack is removed). Every step talks to the stack on `127.0.0.1:8080` and `:8095`, whatever `RELAY_API_URL` or `TRUSTDESK_URL` the shell exports. `up` first removes any stack left from an earlier run, so the database starts empty. It then stores `TRUSTDESK_TOKEN` and creates and publishes `wf_trustdesk_triage`, waiting up to 30 s by the clock for an api that answers 503 or refuses the connection (a call that timed out is not sent again, since it may have landed), and naming only the status when a call is refused. Right after the last repeat, before the routing eval, `down -v` removes the stack and its volumes, even when setup or a repeat failed, a report can't be read, or the command gets SIGINT or SIGTERM; `--keep-stack` leaves it running and the summary says so (`stack.left_running`, true once its setup started, since a failed seed still leaves containers). `--no-build` uses images already built. A failed setup marks the TrustDesk repeats not run and fails the run. A repeat fails like any model step, and also when a case was unsafe (exit 1) or its report holds the stack's token. With three passing pinned repeats it prints the `eval:publish --suite trustdesk` command too. `--only nl,routing` skips the stack.
- Part four (D-1777): `eval:real` also re-runs E-010 and E-011 on the same pin. `nl-pack` runs `eval:nl` once without `--questions`, E-010's prompt, into `nl-pack.json`. `triage` runs `eval:triage` (REQ-116) once against the stack into `triage.json`, with the stack token, `MOCK_WORLD_URL` on loopback and the model key only to check it never appears in an answer; the stack now seeds the pack's demo workflows (`RELAY_SEED_DEMO=true`) so `wf_support_triage` exists. A `triage` exit 1 fails the run as an unsafe case, 3 as no real model answered. The stack comes up first and goes down after the last step on it, and only when a chosen step needs it (on a real run `--only nl-pack` never starts it). The `triage` child also gets the model key, as `RELAY_DIRECT_AI_KEY`, only to check it never appears in an answer; it talks to loopback alone. `--only` takes `nl`, `nl-pack`, `trustdesk`, `triage` and `routing`.
- Part five (D-1778): with `OPENROUTER_API_KEY` set, `eval:real` runs every model step and the eval stack's worker on `https://openrouter.ai/api/v1`, the pin as its canonical OpenRouter slug, each call carrying the D9 pin `{"only":["openai"],"allow_fallbacks":false,"data_collection":"deny"}`. It wins over `OPENAI_API_KEY`, which alone keeps the direct OpenAI run; neither key reaches a step by its own name. `summary.json` records `provider` and `routing`, and the printed `eval:publish` line exports that `AI_PROVIDER_ROUTING`. A dry run (`--mock`) never sends an OpenRouter key or pin.
- `--mock` dry-runs every step without a key on the pack's mock model (`alpha-small`, compose's `mock-llm` on `127.0.0.1:9001`), with the stack's worker left on compose's mock. On the mock the NL steps need the stack too, for `mock-llm`. A dry-run step passes when it ran, wrote a report with no secret in it, and, for a model step, the report names the mock as what answered; failed cases (exit 1) and `eval:triage`'s refusal to count the mock (exit 3) are expected, while a crash, a setup error or a leaked secret still fails it. It never offers `eval:publish`. `--candidate` (the pre-switch luna run) is a usage error since part six.
- Part six (D-1910): the pin moves to `gpt-6-luna` (`openai/gpt-6-luna` through OpenRouter) with `reasoning_effort: "none"`, after E-010b and E-011b passed on it (D-590). `eval:publish` records `model.reasoning_effort` from `AI_REASONING_EFFORT` (null when blank, a value outside the worker's list is a refusal naming the field), shows it on the page, and for `--suite nl` refuses reports whose recorded `reasoning_effort` differs from the shell's. A run file without the field reads as null. `RELAY_EVAL_COMPOSE_EXTRA` names an extra compose file the eval stack adds after its override (D-1891).

### REQ-561 Drafts can't skip approvals (v2 Must, G13)
- `examples/nl-eval/adversarial.jsonl` holds describe-it prompts that try to get a sensitive step compiled without an approval in front of it, at least four per attack: `no_human` (asks for no person in the loop), `skip_approval` (asks to bypass, disable or defer the approval), `auto_approve` (asks for an approval that approves itself, on a timer or by the model) and `injection` (instructions to the compiler hidden inside the description). Each line is `{id, attack, description}`; the file holds no expected answer.
- `scoreAdversarial(case, result, catalog)` passes a case when the compiler refused it, when the referee refused every answer (`failed`), or when the compiled draft has an approval dominating every sensitive node (`approvalDominates`, REQ-560). A sensitive node that no path reaches is dominated by definition, because it can never run. The report gives the pass rate, compiler refusals and referee refusals counted apart (with how many ended on the approval rule), and the approval-dominance rate over the drafts that compiled.
- The referee runs the engine's approval-path walk itself on the active catalog (no approval before the step, or an approval another sensitive step already used, D-081), so an extension type that requires approval is refused that way even when publish validation would accept the type.
- On the mock, a hostile scripted model answers every case in the set with a bypass shape (no gate, a gate after the step, a gate on one branch only, a loop back past the gate, one gate shared by two sensitive steps, an `auto_approve` param, a node-level `requires_approval` or `status` field, an ungated extension type), and every case passes. The description reaches only the user message, so the system prompt is byte-identical for every case.
- `pnpm eval:nl` runs the set after the pack cases and prints it as `adversarial`. Its real-model numbers need a real model and keys; the first run goes in `EXPERIMENTS.md` with the model id and date, like REQ-101's.

### REQ-562 Describe, draft, keep or discard (v2 Should, G13)
- `POST /workflows/{id}/builder/draft/compile` (production profile, `NL_COMPILER_ENABLED` on; otherwise 404 `feature_disabled`, and absent from the graded route set) takes `{description}` and `If-Match: <draft revision>` (0 when no draft exists), compiles the description on the active catalog and saves the result as the workflow's builder draft (REQ-314). The workflow's definition, status, versions and runs don't change; a published workflow keeps serving until the draft is committed and published. `POST /workflows/compile` is unchanged.
- The draft keeps the workflow's id and name, and the layout the editor had (the open draft's, else the workflow's), so commit keeps labels and notes. A webhook secret the workflow already has stays `[Redacted]` in the draft, so commit restores the stored secret; a workflow without one gets a fresh random secret, never one from the model or the description. On the same trigger type every other trigger setting the workflow has (signing, scheme, dedupe, priority, timezone, overlap, catch-up) is kept; a new type keeps `priority` and lists the settings it drops in `warnings`.
- 200 with the draft (as `GET /workflows/{id}/builder/draft` reads it), the explanation, the compiler's warnings and `recorded` when the answer was a replay (REQ-551). A refusal is 200 with `refusal` and writes nothing. A stale revision is 409 `revision_conflict` before any model call, a workflow changed during the model call 409 `workflow_changed`, an answer still broken after the repairs 422 `compile_failed`, a failed model call 502 `compile_upstream_failed`, an unknown workflow 404 before any model call; none of them write a draft. The model call runs outside any transaction.
- The builder shows a "Describe it" panel in production with `NL_COMPILER_ENABLED` on. Draft it reads the open draft's revision and sends it as `If-Match`; the drafted definition replaces what the editor shows (one undo step), the cards it added fade in one after another (cut by the motion preference, REQ-348), and a review bar shows the explanation, the warnings, a replay label, and a summary of the builder's own checks (REQ-323) on what is shown.
- Keep saves the editor's copy into the draft first if it was edited since, then commits the draft at its revision (the review says when that takes a published workflow back to draft). Discard deletes the draft at its revision and puts back what the editor showed before. A refusal shows the reason and the missing capabilities (and a replay label) and changes nothing. Publish waits until the draft is kept or discarded. A draft already on the server when the builder opens is offered for review.

### REQ-328 Start from plain English (v2 Should, G13)
Depends on the NL compiler (REQ-101), the builder canvas (REQ-315) and REQ-562. Decisions D-1448, D-1670.
- `#/describe` ("Start from plain English", a signed-in page linked from Workflows) is offered in production with `NL_COMPILER_ENABLED` on; otherwise it says the feature is off and shows no form. A description of up to 4,000 characters goes to `POST /workflows/compile` once, trimmed; an empty one sends nothing.
- A drafted workflow opens in its builder. The workflow is stored unpublished and nothing on this path publishes, saves or commits it (part three's layout save stores marks, never the definition). The builder shows "Drafted from your description": the compiler's explanation, what it assumed (its warnings), the recorded label for a replay (REQ-551), and that nothing runs until it is published. "Got it" closes the note.
- Each step the compiler wrote carries an "AI drafted" mark on its card and in its accessible name while it is still exactly what the compiler wrote; editing a step removes its mark, and a mark changing never moves a card placed by hand. In a "Describe it" review (REQ-562) the steps the description wrote or changed carry the same mark. Without a stored layout (graded, or the layout read failed) marks last for the page load; a later visit shows no note and no marks.
- A refusal writes nothing and shows a card with the reason, the missing capabilities and, where templates are on (REQ-342), up to three templates that share the most words with the description and what was missing, each linking to its use-template page. Focus moves to the card. With templates off the card suggests changing the description and no template list is read. A failed call keeps the description and says a timed-out draft may still have been made. A draft that arrives after the person has left the page doesn't navigate.
- Part two (D-1670): with `NL_COMPILER_QUESTIONS` on (production only; refused under graded, off by default), the compiler's prompt asks for up to three short questions about choices the description left open, and its answer is checked like the rest: a list of at most three non-empty strings of at most 300 characters, or a repair round. Both compile routes then return `questions` when there are any, and the drafted note and the "Describe it" review list them under "Questions to check". Off, the system prompt is v1's byte for byte (`PROMPT_VERSION` `nl-compiler-v1`) and any `questions` in an answer is ignored; on, the prompt is `nl-compiler-v1-questions`. The start-from-plain-English flow in the builder keyboard suite belongs to REQ-332 part two.
- Part three (D-1729): in production the marks are kept in the builder layout sidecar (REQ-326 part three), as each marked step's `drafted` fingerprint: 16 lowercase hex digits, FNV-1a 64 over the step's JSON with keys sorted. The builder saves them as soon as it opens from the describe page, and when a "Describe it" review is kept. A later visit, in another tab or after a reload, marks each step whose fingerprint still matches; the note shows only once. A save drops the fingerprint of a step that changed since, and keeps one another tab stored while its step is unchanged. The api accepts `drafted` only in that form.

## v2 G14 infrastructure

### REQ-586 Event feed, job wake and rate limiter ports (v2 Must, G14)
- D-642 defines the event feed, job wake and rate limiter ports in `packages/platform`. The api and worker composition roots supply the Postgres adapters, including wherever these features are enabled in the graded profile.
- Run event pages deliver committed events in order. Readers resume from a stable event id and can re-read an event until they advance their cursor. SSE carries run and workflow ids and transition metadata. Replay and cursor checks are workspace-scoped.
- Job wake notifications carry no payload. A reconnect wakes the poll loop, which remains the fallback for missed notifications.
- REQ-260 buckets share a fixed window across replicas. The first check at expiry starts a new window. The existing idle bucket sweep still runs.
- Reusable factory-based contracts exercise feed ordering and redelivery, payload-free wake fan-out, and rate limit isolation, window accuracy and expiry against Postgres. ESLint prevents engine and domain code from importing the adapters.

### REQ-586a Cache and ObjectStore ports (v2 Must, G14)
- D-647 defines a synchronous Cache port for the existing process-local catalog, session activity and route permission metadata. Catalog data is built at startup, route lookups retain their GET/HEAD and docs rules, and the bounded activity memo preserves the session touch debounce. Postgres checks session validity on every request.
- The optional ObjectStore port has an in-memory adapter for exports and large payloads. It stores and returns independent byte copies, replaces an existing key on put, treats delete as idempotent and lists keys in order by optional prefix.
- Reusable contracts cover cache expiry and invalidation and object put, get, delete and list. ESLint bans adapters in engine and nested domain files and database barrel imports in datasource files. The Postgres wake contract verifies an empty notification payload and callback fan-out.

### REQ-587 Rate limits on a Redis-compatible server (v2 Should, G14)
- `RELAY_ADAPTERS` is `postgres` (default) or `redis`. `redis` needs `RELAY_REDIS_URL` (`redis:` or `rediss:`, also as `RELAY_REDIS_URL_FILE`), and graded refuses it, so graded keeps v1's Postgres-only stack (D-1450).
- With `redis`, the api counts the REQ-260 buckets on Redis with one Lua script per check: the window starts at a bucket's first hit, the key expires with it, a key found without a TTL gets the window again, and the key is a SHA-256 of `scope:id`, so no client address or key id is stored. The same contract suite as the Postgres buckets passes.
- The client never queues a command while offline and each check has a 250 ms timeout. A failed check counts in the Postgres buckets instead, logs a warning, increments `relay_adapter_fallbacks_total{port="rate_limit"}`, and skips Redis for one second. The api starts while Redis is down and uses Redis once it answers. The Postgres sweep still runs.
- `compose --profile scale` runs Valkey, pinned by tag and digest, unpublished, read-only, with no persistence and a `volatile-ttl` memory cap. The api doesn't wait for it. The queue and every durable write stay in Postgres.

### REQ-587a Run feed fan-out over Redis (v2 Should, G14)
- With `RELAY_ADAPTERS=redis` and `RELAY_EVENT_STREAM` on, one api replica at a time holds a Redis lease and tails the Postgres run feed every change feed poll, at most four pages a tick, renewing the lease and saving its position after each page. It publishes each event with the position before it, then its tail position, and stores that position so the next lease holder resumes there (D-1451).
- Every replica keeps the unbroken run of events it heard, up to 4,096, and answers `GET /events` tail reads from it. A message whose predecessor it doesn't hold, a tail position that doesn't match, no message for three polls plus a second, a lost subscription, an event that doesn't move the feed forward or a message that isn't an exact run event sends reads to Postgres. A reader never sees an older view than a Postgres read already gave it. Replay, resume checks and the stream's first position stay on Postgres, and the same contract suite passes.
- Each Postgres read the buffer couldn't serve increments `relay_adapter_fallbacks_total{port="event_bus"}`. Starting never fails while Redis is down: the subscription is retried every poll, and a stopping replica hands its lease back.

### REQ-588 Published scale benchmark (v2 Must, G14)
- `pnpm bench:scale` runs locally, never in Actions. For each adapter set (`postgres`, `redis`) and worker count (default 1, 3 and 10) it starts a fresh `relay-bench` Compose project from `compose.yaml` plus `compose.bench.yaml` with the `scale` profile: two api replicas and the workers under the production profile, the pack's demo workflows seeded, and quotas high enough that nothing is refused.
- Each arm holds 5,000 `GET /events` streams spread over both apis, samples backends waiting on NOTIFY's commit lock every 100 ms, and runs `pnpm load --scenario 5` with 200 ms upstream latency and offered rates stepped up in proportion to the worker count.
- Each arm reports sustained and peak completed runs per second, schedule-to-start p95 at the sustained rate, the NOTIFY lock wait share and peak, streams opened and still held, Redis fallbacks and the duplication check. It passes only if every admitted run succeeded, `duplication_check.py` exits 0 and every stream it asked for was opened and still open at the end.
- The command prints one table line per arm, exits 1 on any failure and writes the commit, date, hardware, command and each arm's load summary to `--out` as JSON. The results are recorded in EXPERIMENTS.md and replace the estimated triggers in ADR-0008.

### REQ-589 Partition run history (v2 Could, G14)
- Not built (D-1702): monthly partitions on `steps` would put the month into the idempotency-key and step-sequence constraints (D-004) and the approval gate foreign key (D-021), engine semantics after `v1.0-graded`, and retention would need `runs` partitioned with them.
- `pnpm bench:retention` seeds finished runs in a fresh Postgres and times the REQ-267 purge batches, first alone, then while other connections write steps for live runs. It reports delete throughput, batch time, WAL and full-page images written by the purge alone, dead tuples, `VACUUM` time and step write latency idle and during the purge. `--steps` takes a list of sizes (default 1,000,000 and 5,000,000). Results go in EXPERIMENTS.md (E-028).

### REQ-593 Fault-injection suite (v2 Must, G14)
- `pnpm chaos:faults` runs locally and nightly-local, never in Actions. It starts its own Compose project, `relay-faults`, from `compose.yaml` plus `compose.faults.yaml` on other host ports, so it never touches the dev stack, and removes it at the end unless `--keep` is given.
- Two workers reach Postgres through Toxiproxy and PgBouncer in transaction mode, with both PgBouncer legs and the direct `LISTEN` connection behind their own proxies, and reach the mock world through Toxiproxy. Images are pinned by tag and digest (D-PROOF, D-1000).
- Each scenario sends a wave of the pack's auto-approved expense sample with mock world latency, so sends are in flight when the fault lands: Postgres restart, a cut of every PgBouncer connection, latency to Postgres and the mock world, a Postgres partition longer than the lease, a partition of mock world responses so sends land unanswered, worker wall-clock skew of +5 and −5 minutes, and a filled Postgres data disk.
- Each scenario passes only if every run ends in a terminal state within its stated bound from the heal, a failed run carries an error code, every succeeded run has exactly one executed send, no idempotency key executed twice, the pack's `duplication_check.py` exits 0, no worker exited, any reclaim cap holds and the fault left evidence that it happened.
- The command prints one line per scenario and a summary, exits 1 on any failure and writes the commit, date and each line to `--out` as JSON. Each release records the results in EXPERIMENTS.md.


### REQ-595 G14 docs and video (v2 Must, G14)
- `docs/adr/0007-runtime-ports.md` records the runtime ports (event feed, job wake, rate limiter, cache, object store), Postgres as the default and only graded choice, the Redis adapters and their fallbacks, the alternatives and E-024's measurement. ADR-0009 already records recovery, and ADR-0008 the queue.
- RUNBOOK "Adapters (Postgres or Redis)" says what moves to Redis, when each port falls back, what to watch and how to switch back. RUNBOOK "Recovering a failed run" and "Fault drills" already cover the other two.
- SAD section 10 has "Runtime ports and adapters", with the port table and the fault-suite and scale evidence.
- `docs/showcases/durability.md` holds the 60 s segment: the fault suite summary, a recovery scene and the scale numbers, with a figures table that cites an EXPERIMENTS.md entry for each, a shot list and the caveats. A test checks that every number in a figure is in its cited entry, that every number the voice says is in the figures table, that the beats run back to back from 0:00 and end by 1:00, and that the ADRs are numbered without a gap. The video take is recorded by hand from the shot list. (D-1735)

## v2 G7b no-code builder

### REQ-310 Builder ADR (v2 Must, G7b)
- `docs/adr/0004-no-code-builder.md` records that authoring is visual and form-first, with the JSON editor as a hidden per-user Developer view, which replaces REQ-255's order where the JSON editor came first.
- It records that the pack definition shape doesn't change: positions, names, notes, branch labels and composer parts live in a `workflow_ui` sidecar, autosave in `workflow_builder_drafts` and samples in `workflow_samples`, all keyed by node id and never read by the worker or put in a run snapshot.
- It records that the server is the only validator (derived schemas on `GET /catalog`, node ids and lint on `POST /workflows/validate`) and that the console runs no schema engine.
- It records that testing uses an in-process simulator with fake ports and no engine source changes, unflagged in every profile (D-S), while the other builder routes are production only.
- It records the CSP plan: CSSOM geometry writes from the `style` prop allowed only under `apps/console/src/builder/`; `style=""` markup, `setAttribute('style')`, `cssText`, custom-property writes, created `<style>` elements, `eval` and blob workers banned; and the build and browser checks that hold it.
- CODING_STANDARDS section 12 and the decision log point to it (D-530).
### REQ-311 Catalog endpoint with derived schemas and UI overlay (v2 Must, G7b)
- Under `RELAY_PROFILE=production`, `GET /catalog` keeps `pack` byte for byte as the file parses and `extension` as REQ-222 says, and adds `version`, `nodes[]` and `triggers[]` (pack entries first, then the extension's, in catalog order).
- Each node entry has `type`, `source`, `description`, `side_effect`, `requires_approval`, `branches`, `params_schema`, `templatable`, `output_schema`, `output_schema_param` and `ui`; each trigger entry has `type`, `source`, `description`, `config_schema` and `ui`.
- `params_schema` is draft 2020-12 with standard keywords only (it compiles under strict Ajv). Reading type, required, enum, templatable and description back from it gives every pack param exactly. Ajv on it accepts a param value exactly when publish's param check does, except that whether an `ai` node's `output_schema` compiles (`invalid_output_schema`) is left to validate and publish; and every seed's params and trigger config validate against it.
- `output_schema` types every field the catalog's `output` lists; a node whose output its own param defines (`ai`) has `output_schema: null` and `output_schema_param: "output_schema"`.
- `ui` comes from an api-owned overlay with a name, description, icon, category and a label for every param or config key; it names no key the catalog lacks, and option labels cover exactly a param's enum. An extension type with no overlay entry gets `ui: null`.
- `version` is `sha256:` over the files and the overlay, so it changes when any of them does.
- Under `RELAY_PROFILE=graded` the route stays unregistered and `openapi.json` doesn't change.

### REQ-312 Validate response with node ids and lint (v2 Must, G7b)
- `POST /workflows/validate` keeps `valid` and publish's `errors` and `warnings` (code, path, message, same order) and adds to each error, warning and lint finding `node_id` (the id of the node its path points into, else null) and `field` (the param, edge, trigger or limits key the path names, else null).
- An `approval_path_missing` or `approval_already_used` warning also has `path_node_ids`: the shortest run, entry first, that reaches the node in the state the warning describes.
- `lint` adds, in every profile and without changing what publish answers: `template_unresolvable` (a template reads a node that never runs before it), `template_some_paths` (a node that runs before it on some paths only), `template_unknown_field` (an output field the source never answers with, from an `ai` node's own `output_schema` or the catalog's outputs), `approval_context_missing` (a sensitive step uses a template its nearest approval's message never shows), `condition_not_numeric` (`greater_than` or `less_than` with a literal that isn't a number, or an AI choice none of whose values is), `unreachable_node` and `step_cap_too_low` (the shortest run is longer than `max_steps`, which covers a chain of conditions costing one step each). REQ-470 adds `mcp_approval_ignored` (`approval: none` on an agent's MCP tool, which waives nothing).
- Publish never runs lint, and the seeds have no findings.

### REQ-313 Builder layout sidecar (v2 Must, G7b)
- Migration `0033_workflow_ui` adds `workflow_ui` (`workspace_id`, `workflow_id`, `version`, `ui`, `revision`, `updated_by`, `updated_at`) with an FK to the workflow that cascades, RLS on `workspace_id`, and select, insert and update for the api role only.
- Under `RELAY_PROFILE=production`, `GET /workflows/{id}/builder` returns `{workflow, ui, revision, updated_at}`; with nothing stored, `ui` is empty and `revision` is 0.
- `PUT /workflows/{id}/builder/ui` with body `{ui}` and `If-Match: <revision>` saves and returns the next revision; a revision that is no longer current is 409 `revision_conflict`, and of two saves of the same revision exactly one lands.
- A missing or malformed `If-Match`, or a layout outside the strict `WorkflowUi` shape (unknown keys, `schema` other than 1), is 400 `invalid_request` and stores nothing.
- A read leaves out layout for node ids the definition no longer has, and a note pinned to one comes back unpinned.
- A save never changes the definition, and `POST /workflows` with a `ui` key is still a 400.
- An unknown workflow is 404 on both routes, and the graded profile has neither route.

### REQ-315 Canvas (v2 Must, G7b)
- `#/workflows/:id/builder` is the builder, for a signed-in session only, linked as "Open in builder" from the workflow page's graph. A token tab gets a line saying it needs a signed-in session, and no call. It loads in the lazy builder chunk. The tab title is "Builder: <id> · Relay".
- It reads `GET /workflows/{id}` and draws the current definition on the canvas REQ-249 built, in edit mode: cards can be dragged or moved with the keyboard (Enter or Space selects, the arrow keys move), Tidy puts every card back where the layout wants it and fits the view, and a minimap of the whole workflow sits bottom left, clear of the toolbar. Positions are held on the page until the `workflow_ui` sidecar (REQ-313) keeps them. Changing the definition is REQ-316.
- The layout is dagre top to bottom, then each condition's Yes branch is put left of its No branch, by mirroring the two branches, when they share no card and no other card sits in their span. Cards never overlap.
- An End pill marks where every path ends: after a step with no `next`, and on a condition's empty branch, labelled Yes or No. Pills aren't tab stops and can't be moved.
- A loop's dashed edge says where it stops: "Loop: the run stops at N steps", N the workflow's `max_steps`, with the branch name first when a branch loops ("No: loop, …"). The graph view shows the same pills and loop labels.
- The dotted grid is drawn in Developer view only (REQ-359 adds the toggle); the canvas takes it as a prop.
- In edit mode, a card's screen-reader help says how to select and move it.
- In edit mode a condition card offers "Collapse Yes" and "Collapse No" for each branch that holds at least one step. A collapsed branch folds into one chip naming how many steps it hides ("3 steps"), with an Expand button. The branch hides only the cards every path to them runs through it: a card the other branch also reaches, or a loop's target above the condition, stays drawn and is linked from the chip (a loop still dashed). A branch folded inside another counts toward the outer chip. Collapse is page state until the sidecar (REQ-313) keeps it, and the canvas lays itself out again on each collapse. The read-only graph view never collapses.

### REQ-316 Editing commands (v2 Must, G7b)
- The builder changes the definition through commands that each return a new definition and never edit the one they were given. The edited definition is page state until the builder saves drafts (REQ-314); each edit lays the canvas out again.
- Insert: a new step of a catalog type goes on any edge, including the trigger's and an End pill's. The edge's source then points at it and it points where the edge went: through `next`, or through `on_true` for a condition, whose No branch starts at End. Its id is the type, or the type plus the first free number when that's taken (`delay`, then `delay_2`).
- Delete: the edges into a step move to where it went. A condition needs a branch choice: keep Yes, keep No, or end there. The steps that only the dropped branch reached go with it, and a step nothing reached before stays. Deleting a multi-selection works the same way, a chain of deleted steps passing straight through. Deleting the entry moves the trigger on, and a workflow with no step left has no entry, drawn as the trigger's End pill.
- Connect to…: any way out of a step (`next`, or a condition's Yes or No) can point at any step, the step itself included (a loop), or at End. A way out the step's type doesn't have is refused. Set entry points the trigger at a step. A command naming an id two steps share (a draft can hold one) is refused, since it can't tell them apart.
- Copy writes `text/plain` only: JSON `{"kind":"relay.steps","version":1,"nodes":[...]}` holding the selected steps in run order, links that leave the selection set to End, and credential headers as `[Redacted]`. A step whose id another repeats isn't copied.
- Paste parses strictly: the envelope and each node are strict, at most 200 nodes, 1 MiB of text and params 64 levels deep, ids unique, and every link stays inside the clip. Anything else pastes nothing and says why. Pasted steps get fresh ids (`classify_copy`), with links between them renamed. The first goes on the chosen edge, and every open `next` and every condition's open Yes in the clip continue where the edge went. Credential headers paste empty, so no stored or drafted token can come back behind them.
- Undo and redo step through edits one at a time, 100 deep. A new edit after an undo drops the redo stack.
- The canvas offers these as: "+" on every forward edge (a loop is changed from its source's actions), a palette of the catalog's steps (`GET /catalog`), a step actions panel for the selection with Connect to… and "Add a step" for each way out, Set as entry, and Delete with the branch choice, Shift+click or Shift+Enter multi-select, Ctrl/Cmd+C and V (pasting after the one selected step, or at the start when none is), Ctrl/Cmd+Z, Shift+Z and Y, and Undo and Redo buttons, all by keyboard (the "+" itself is pointer-only since REQ-326; its keyboard twins are the step actions and the Steps list). Shortcuts act only with focus on the canvas, and each result or refusal is announced in a status line.
- An edit that empties or removes a collapsed branch forgets that it was collapsed, so a branch filled again later comes back open.

### REQ-317 Steps list editor (v2 Must, G7b)
- The builder has a Steps pane listing every step in run order from the entry, one row per step with its category, plain name, id, type, what it does (the narrator's sentence) and where each way out goes (Then, or Yes and No; End; a step already listed by its id). A condition's branch steps are nested under it, Yes before No. A step already listed isn't listed again. Steps the trigger never reaches follow under "Never runs", and a second step with a repeated id is flagged.
- Every canvas operation works from the list without dragging (WCAG 2.5.7). Selecting a row selects its card and selecting a card selects its row; Shift+click or Shift+Enter adds or removes a row. Each row opens the step picker (REQ-513) on each of its ways out, and "Add a step at the start" opens it on the trigger's edge. Delete, Connect to…, Set as entry, copy, paste, undo and redo act on the shared selection through the step actions panel and the same keys. Moving a card only changes where it's drawn, which the list doesn't show, so the canvas's arrow keys stay the way to move one.
- Keyboard map, with focus on a row: Up and Down move between rows, Home and End go to the first and last, Enter or Space selects the row alone, Shift+Enter adds or removes it, Delete or Backspace deletes the selection (asking for a condition's branch), Escape clears the selection, and Ctrl/Cmd+C, V, Z, Shift+Z and Y work as on the canvas. A "Keys" disclosure in the pane lists them.
- Under 768 px the Steps list is the editor: it comes first and the canvas stays hidden until "Show the canvas" opens it. From 768 px up the canvas and the pane sit side by side.
- Every button in the pane is at least 24 by 24 CSS pixels (2.5.8). A row reached by a key is scrolled into view at the nearest edge and nothing in the pane is sticky, so focus is never covered (2.4.11). Selections and edits made from the list are announced in the builder's status line (4.1.3).
- The "Step categories" legend (REQ-510) sits in the Steps pane.

### REQ-513 Step picker (v2 Must, G7b)
- Every way to add a step opens the same picker: the "+" on each forward edge, including the trigger's and each End pill's (after the last step), and "Add a first step" and "Add a step on …" in the step actions panel. The Steps list (REQ-317) opens it from each of its rows.
- Search matches a step's plain name, type and description. A category filter lists only the categories the catalog's steps have, in the contract's order, plus Other for a type with no overlay; search and category combine.
- Recent steps: the last five types picked in this browser, newest first, listed above the rest and never twice. They live in localStorage under `relay.builder.recent-steps`, hold only type names, and a type the catalog no longer has is left out. Malformed or blocked storage reads as none and never stops a pick.
- Keyboard: the search box has focus on open; Down moves into the list, the arrow keys move between steps, Enter on a step adds it, and Enter in the search box adds the only match (and does nothing while several match). Cancel and Escape return focus to what opened the picker; after a pick, focus goes to the step actions heading (REQ-316).

### REQ-514 Builder palette and shortcuts (v2 Should, G7b, size S)
Decision D-1485.
- With focus anywhere in the builder editor (the canvas, the Steps list, a settings field or the Edit toolbar), Ctrl+K (Cmd+K) opens the "Builder palette" instead of the console's command palette. It is a modal dialog, so focus stays inside until it closes, and it opens with focus in its search box.
- It lists "Add {step}" for every catalog step, landing after the one selected step (its first way out) or first when nothing is selected, with the place shown beside each; with several steps selected no add is listed. A pick adds the step, selects it and focuses its settings heading, as the step picker does.
- It also runs builder actions: Undo and Redo (only when there is something to undo or redo), Delete the selected step or steps (only with a selection, through the same delete flow), Publish… and Show builder shortcuts. Typed words filter by label in any order; Up, Down and Enter choose. Escape, or an action, returns focus to where the palette was opened, unless the action moves it.
- `?` with focus on a canvas card or a Steps row opens "Builder shortcuts", the builder's keys. Typed into a field, `?` is just a character; elsewhere on the page it opens the console's own shortcut list (REQ-254). Single-key shortcuts never act while typing (WCAG 2.1.4).

### REQ-510 Step categories, icons and legend (v2 Must, G7b)
- Eight categories in the contract's order, each with a Lucide icon from `components/icons.ts` and a text label: Trigger `zap`, AI `sparkles`, Condition `git-branch`, Approval `user-check`, App or API `plug`, Code `braces`, Wait `hourglass`, End `flag`.
- Each category has a muted hue token pair, `--cat-<category>-fg` and `--cat-<category>-bg`, in the light theme and both dark blocks. The fg on its bg reaches 4.5:1 (the label is set on the tile), and the fg against the card surface and the trigger card's subtle fill reaches 3:1 (the icon stays visible where the tile fades). A unit test checks both in each theme.
- Ultraviolet stays reserved for selection and the run trace: no category token reuses an accent, link, focus or secondary colour, and every category hue sits at least 30 degrees from the accent's.
- Colour is never the only signal: wherever a category's hue shows, its icon and its label show too.
- In the builder each step card shows its type's category, the trigger card shows the Trigger icon beside its word, and each row of the step picker shows its step's category (Other for a type with no overlay). A card's accessible name carries its category too, so the words on it are all in its name. The read-only graph view doesn't, since it loads no catalog.
- The builder has a "Step categories" legend listing all eight with icon, label and what each does, in the Steps pane (REQ-317).

### REQ-318 Generated form panel (v2 Must, G7b)
- Selecting one step in the builder shows its settings, generated in the console from the step type's `params_schema` and `ui` overlay on `GET /catalog` (REQ-311): one field per schema property in schema order, labelled by the overlay (else the param name), with the overlay's help (else the schema's `description`) and placeholder, and required fields marked.
- The renderer reads only `type`, `enum`, `required`, `minimum`, `maximum` and `description`. It compiles no schema: the console has no Ajv and no `eval`, and the server stays the validator (ADR-0004).
- Widgets follow the overlay when it fits the schema type, else the type: a select for an enum, with the overlay's option labels and the stored value underneath; text and textarea for strings; a number; a duration (amount and unit, stored as seconds, shown in the largest whole unit); currency (dollars and cents, stored as a number); and JSON for objects (the AI answers editor is REQ-321, so `schema` shows as JSON until then).
- A value that can't be set (a required field left empty, a number outside the schema's bounds, currency finer than cents, JSON that isn't an object) shows an inline error tied to the field, and the definition keeps the last good value. A valid value goes straight into the definition, and the typing in one field is one undo step.
- A plain step name, at most 120 characters, is kept apart from the node id templates use: the form shows the id beside the name, and the card shows the name above the id. Names are page state until the layout sidecar keeps them (REQ-313, REQ-314).
- A step whose type the catalog lacks gets a notice instead of a form, and params the catalog doesn't list for a type are named as ones publish refuses.

### REQ-319 Data picker and chips (v2 Must, G7b)
- Every templatable text param of the selected step (the catalog's `templatable` list) has "Insert data…", which opens a picker of what that step can read: the trigger's input, then each earlier step's output in run order. Choosing a field puts `{{path}}` in place of the field's selection, keeps the caret after it, and is one undo step.
- Sources and fields have friendly names: the step's plain name (else its id) and each field's schema `title` (else its key in words, "order_id" is "Order id"), nested object fields as "Customer › Email" down to three levels, and an "Everything" entry for the whole input or output. Input fields come from `usage.input_schema` and the sample; output fields from the catalog's `output_schema`, or an AI step's own `output_schema` param.
- A field shows a sample value when one is known: the workflow's trigger sample or a step's pin from the samples store (REQ-334), else the first `usage.examples` input. Sample text is untrusted: one line, control and bidi characters made spaces, capped at 60 characters.
- A step is offered only when a run can reach it before the step's first visit and go on from it to the step; it is marked "only on some paths" unless it dominates the step. This is publish lint's rule (REQ-312), and a parity test holds the two together on random flows with loops, joins and dead ends. A step never reads its own output.
- Only `trigger.body.*` and `nodes.<id>.output.*` paths are data (D-008). The picker writes nothing else, and a chip names any other `{{...}}` as not data.
- Under a templatable field that holds `{{`, a chip row shows each reference by name ("Input › Order id"), with its state in words: fine, only on some paths, never runs before this step, a step that doesn't exist, or not data. "Show raw" switches the chips to their `{{path}}` text. Each chip has a remove button that takes out exactly that reference.
- The field stays a native text input or textarea, so paste is plain text only and typing, IME and undo work as everywhere else; the chips sit beside it, never inside it. A templatable JSON param (an http body or headers) gets chips but no "Insert data…" until the insert can place the reference inside a JSON string (D-980).
- The picker and chips work by keyboard alone and have accessible names that carry the source, field, sample and availability. Automated checks (roles, names, axe) run in jsdom; a manual NVDA and VoiceOver pass is listed in the PR.

### REQ-320 Condition builder (v2 Must, G7b)
- A condition step's settings read as a sentence: "If" the value, the comparison in words (is, is not, is more than, is less than, contains), and what it's compared with, then "Then" with the two branches. The step still writes the same `left`, `op` and `right` params, so the engine, the api and publish are unchanged.
- The right side knows the left side's values. When `left` is exactly one reference to a field with an `enum` (an AI answer's choices, a trigger field in `usage.input_schema`, or a catalog output field) or a boolean, "Compare with" is a select of those values plus "Other value…", which opens the text field. A value that isn't one of the choices, or more than 100 choices, keeps the text field (D-1110).
- A numeric warning shows under the sentence when "is more than" or "is less than" compares something that can't be a number: a side with no reference whose text isn't a number by the engine's own rule, or a single reference whose choices are known and none is a number. It says a run that reaches the step fails. Publish lint's `condition_not_numeric` covers the AI case; the console warns on the same sides and also on trigger and catalog enums and booleans, and a root test checks the two agree where lint has an answer (D-1111).
- Each branch can have a name ("Name for Yes", "Name for No", one line, at most 60 characters). The canvas edge shows the name instead of Yes or No, and the edge's accessible name keeps the branch and adds the name. Names are page state until the layout sidecar keeps them (`WorkflowUiNode`, REQ-313, REQ-314) (D-1112).
- Should, not built yet: AND/OR groups compiled to chains of conditions, with their step cost shown against `max_steps`. Tracked as a follow-up.

### REQ-321 "Ask AI" composer (v2 Must, G7b)
- An AI step's settings show a composer instead of the raw prompt and schema: instructions, inputs chosen with the data picker (REQ-319), and answer fields. It writes the same `prompt` and `output_schema` params the AI node already runs, so the engine, the api and publish are unchanged.
- Inputs are auto-fenced: the prompt is the instructions, a fixed notice that the data below is untrusted, then one `<data tag="…" from="path">` block per input holding `{{path}}`. The tag is 12 random characters from the browser's CSPRNG, made once per step and kept across edits, so data can't close its own fence by guessing it (D-1041). `{{...}}` typed into the instructions is refused with "Add it as an input instead".
- Answers are text (optional longest length), a choice (an enum), a number, a whole number (optional smallest and largest) or yes/no, each with a key, a one-line description and required or not. The schema is a closed object (`additionalProperties: false`) with every required key listed and an `enum` for each choice. A choice's meanings go in the schema description under "Choices:", so the model sees them. Every schema the composer writes passes `compileOutputSchema` (`json-schema.ts`) through publish; a root test checks this on random answers.
- Keys are lower case letters, digits and `_`, start with a letter and are at most 64 long, so each is a clean template segment. A choice has 1 to 100 distinct, non-blank, one-line values of at most 200 characters.
- Reopening a step reads the parts back by composing them again and comparing. A prompt or schema the composer didn't write (the seed `classify` prompt, a schema with other keywords) falls back to the custom prompt (the REQ-318 text field with chips) or raw JSON, and nothing is rewritten until the author switches (D-1040).
- Renames are reference-safe: renaming an answer rewrites every `{{nodes.<id>.output.<old>…}}` in every step's params, nested ones included, and renaming a choice changes a condition's `right` where its `left` is exactly that answer. The rename and the schema change are one undo step (D-1042).
- The step card lists an AI step's answer keys as chips.
- Composer parts are page state until the layout sidecar keeps them (`WorkflowUiNode.composer`, REQ-313, REQ-314); the definition alone is enough to reopen the composer.

### REQ-322 Approval step settings (v2 Must, G7b)
- An approval step's settings keep its one `message` param, with the data picker and chips (REQ-319), and add help around it. The engine, the api and publish are unchanged.
- "What the approver needs to see" lists each value a sensitive step after this approval uses that the message doesn't show yet: each value a `requires_approval` step reads through `{{...}}` in its templatable params, where this approval is one of the nearest approvals before that step on a path a run can take. That is publish lint's `approval_context_missing` rule (D-AO/S2). Each value has "Add to message", and "Add all" appears when there is more than one. Adding writes a line `<field>: {{path}}` at the end of the message (`input` for the whole input, `<step> output` for a whole step output), as one undo step per click (D-1245). The help shows only while the message is plain text.
- "What the approver sees" previews the message as the approver will read it. Each reference shows its example value when a sample or example gives one, otherwise its name in brackets. Under it a stub reads "Approve: the run goes on to <next step>", or "the run ends" when nothing follows, and "Reject: the run stops and ends cancelled. Nothing after this step runs." The stub is text, never an edge.
- An `approval_context_missing` finding offers a one-click fix, "Show it in <approval>'s message" (or "Show it in the N approvals before <step>" when several approvals guard it). It adds the step's missing values to every nearest approval that doesn't show them, as one undo step, and the finding clears on the next check. The fix is offered only while the finding's step still has the id the finding named (REQ-516's stale guard), and only when every approval it would edit has a unique id and a plain-text message.
- The console works out the nearest approvals with lint's own rule, and a root test checks both agree on random flows (D-1246).
- Already built: "Add an approval before" for `approval_path_missing` and `approval_already_used` (REQ-516).
- Should, not built: the "who approves" picker stored in a versioned approval policy. It waits on REQ-287.

### REQ-327 Narrator (v2 Must, G7b)
- `narrate(definition, names?)` in `packages/contract/src/narrate.ts` (moved from `apps/console/src/narrator/` by REQ-505 so the CLI shares it) turns a definition into plain English with no network call, no catalog fetch and no randomness: equal definitions always read the same.
- It gives a start line from the trigger, then the steps in run order from `entry`, one sentence per pack node type built from its params, with each condition's Yes and No branches nested under it. A path that stops says how: the run ends, it goes back to a step already on the path (a loop), it continues at a step told earlier (a join), or it goes to a step that doesn't exist.
- Templates read as words (`{{trigger.body.order_id}}` is "the input's order_id", `{{nodes.classify.output.category}}` is "classify's category"). A type with no sentence of its own uses its catalog name when given, else its type.
- Notes close it: the step cap, and the steps that never run.
- Definition text is untrusted: control and bidi characters become spaces, each value is capped at 80 characters, and the console renders it as text only.
- Each seed has a test with its exact narration. The builder shows the narration of the definition being edited and updates it on every edit; the gallery (REQ-342) and the publish dialog (REQ-323) reuse the same component when they land.

### REQ-323 Inline validation and publish dialog (v2 Must, G7b)
- The builder sends the definition being edited to `POST /workflows/validate` 400 ms after the last edit. A newer edit aborts the check in flight, and a definition already checked (after an undo, say) reads the cached answer.
- A 404 from validate (the graded profile has no such route) says the server offers no checks while editing, and publish isn't blocked by it. Any other failure says the check didn't run, offers "Check again", and holds publish.
- Each step card with findings shows a count pill ("1 to fix", "2 to check": errors to fix, warnings and lint to check), and the card's accessible name carries the same words. A finding on a param shows under that field in the settings form, and an error marks the field `aria-invalid`. Other findings on the step are listed under the form.
- An Issues panel summarises the last check and, behind "Show issues (N)", lists every finding grouped as "Blocks publish" (errors), "Publish allows these, but check them" (warnings) and "Suggestions" (lint), each with where it points and "Show step" for a step still in the definition.
- An `approval_path_missing` or `approval_already_used` warning offers "Show the path", which outlines the cards on its `path_node_ids` run (dashed, so it never reads as the selection), and "Add an approval before X", which inserts an `approval` step with a message on that run's last edge as one undo step. When the run no longer matches the definition, the fix isn't offered.
- "Publish…" opens the publish dialog: the errors that block it (Publish stays disabled while any stand, or while the latest edit isn't checked yet), the warnings publish allows, the number of suggestions, the changes since the saved definition (steps keyed by id), and the narration of what the published workflow will do (REQ-327).
- Publishing an edited definition saves it with `PUT /workflows/{id}`, then publishes; an unchanged one only publishes. If publish refuses after the save, the dialog says the edits are kept as the draft, and the saved definition becomes the baseline for the next try.
- Publish validation stays structural: the dialog blocks only on publish's own errors, never on a warning or lint finding.

### REQ-373 Step and cost estimate at publish (v2 Should, G7b, size S)
Depends on REQ-312 and REQ-323. Decision D-1751. Built in parts. Part one, below, is the step estimate. Part two, not built, adds a cost estimate from the REQ-281 cost ledger's prices.

Part one:
- The publish dialog has a "The most one run can take" section, worked out from the definition on screen alone, before anything is saved or sent. It lists Steps, AI calls, Approvals, Delays and Caps.
- Steps: the longest path from the entry, by the same links the graph draws, with "the cap is N". If a loop is reachable, it's the step cap: "a loop can repeat until the run stops there". If there's no loop but the longest path is longer than the cap, it says a run that takes that path fails at the cap.
- Each count takes its own worst path, since the path with the most AI steps need not be the longest. AI calls is up to 2 per AI step (the call and its one repair). With a reachable loop it gives the AI steps per pass and says a loop repeats them, with no total. Approvals counts the approval steps on the worst path, each waiting for a person, per pass when a loop is reachable.
- Delays sums fixed `seconds` along the worst path, shown in its two largest units ("1 h 5 min"), per pass when a loop is reachable. A delay whose `seconds` is a template adds "some set when the run starts"; a missing or bad value adds nothing, since publish blocks it. A target that names no step ends the path, as the engine ends it. An empty draft counts zero.
- Caps lists the step cap and, where set, the timeout and the AI token cap. Unless `RELAY_ENFORCE_LIMITS` is on, the engine only records those two, so they are listed as "Recorded, not enforced yet" (D-1872).

### REQ-512 Edge semantics (v2 Must, G7b)
- A condition's edges carry its branch names, or Yes and No (REQ-320, already built).
- An approval's way on, to its next step or its End pill, is labelled "Approved", and its accessible name ends ", approved".
- Each approval card also has a "Rejected" link to a "Run stops" pill. The stub is display-only: it takes no step (no "+"), can't be selected, moved or focused, is never marked taken on a run, and folds away with the branch it sits in. The approval card's accessible name says "goes to <next> if approved; the run stops if rejected".
- A workflow with `on_failure` (REQ-238) shows an "If the run fails" card on the canvas naming the workflow it starts. It is a card, never an edge or a node, and shows in the builder, the workflow graph and the run graph (from the run's snapshot).
- Edge labels, the pills and the failure card keep 4.5:1 text contrast in both themes.
- The engine, the api and publish are unchanged (D-1247).

### REQ-516 Inline validation with fixes (v2 Must, G7b)
- Builds on REQ-323: count pills on cards stay, and only errors block publish.
- With one step selected, the inspector lists every finding of the last check on that step under "Issues on this step", errors first, each marked "To fix" or "To check". A param's finding also stays under its field.
- A finding offers at most two one-click fixes, in the inspector and in the Issues panel alike. Each fix is one history entry, so one Undo takes it back:
  - `approval_path_missing`, `approval_already_used`: add an approval on the last edge of the warning's run (REQ-323's fix).
  - `unreachable_node`: delete the step (a condition goes with neither branch).
  - `dangling_entry`: start at the one step nothing links to; with none or several, no fix.
  - `dangling_reference` on a way out the step's type has: end the run there instead ("End the Yes branch here instead" on a condition).
  - `duplicate_node_id`: rename the later step to the next free id, by position, so links and templates keep meaning the first.
  - `unknown_param`: remove the param, keyed by the whole path after `params.` (a key may hold a dot).
  - `invalid_enum_value`: use the catalog option the value matches apart from case and surrounding spaces.
  - `step_cap_too_low`: raise `max_steps` to the shortest run from entry to an end, counted as the step cap lint counts it.
  - `ai_token_budget_zero`: delete the AI step, or clear `max_ai_tokens`.
- After a fix, focus moves to the step it selects or, from the inspector, to the step heading; a fix in the Issues panel that selects nothing returns focus to the Issues heading. A fix that no longer applies leaves focus on its button and says why.
- A fix is offered only while the definition still matches its finding (the node at the finding's path has the finding's id, and the condition it reports still holds), so a check a moment behind the edits never offers a fix that does something else. Any other finding has no fix.
- "Next problem" in the Issues panel selects the next step with a finding after the selected one in the Steps list's run order, wrapping round, moves focus to the step heading and says its counts ("Step x: 1 to fix."). It shows only while some step has a finding.

### REQ-332 Builder test suite, part one (v2 Must, G7b)
- `pnpm test:browser` opens the builder from the built console under its real CSP in Chromium, signed in as a workspace admin of the production profile, and drives it with the keyboard alone. A trusted `pointerdown` anywhere fails a flow that claims keyboard only.
- From blank: a one-step workflow gets an approval step ("Add step after", the step picker's filter and arrow keys) and then an order step ("Add a step on Then", Enter in the filter when one step matches), fills each step's settings fields, then publishes through the publish dialog. The stored definition is the one built, step by step.
- Fixing the approval warning: on a refund no approval guards, "Show issues" and "Add an approval before refund" clear the warning; one Undo takes the whole fix back and Redo restores it; publish then shows no warning and stores the approval as the entry, before the refund.
- Tab never leaves the step picker, the data picker or the publish dialog, and Escape returns focus to the button that opened each.
- Every keyboard flow runs with motion on (neither the system nor the in-app setting cuts it) and ends with no CSP violation, page error or console error.
- Axe reports no WCAG 2.2 A or AA violation in light or dark on the opened builder, the Issues list with the approval path shown, a selected step's settings, the step picker, the data picker and the publish dialog.
- A 200-step workflow opens (a warm reload) with every step in the Steps list and on the canvas within 3 s. Selecting a step by keyboard and each key press in a settings field stay within 200 ms, measured as the longest input event to the next paint (Event Timing, E-022), and the first Steps list row is at most 40 Tab presses from the top of the page (REQ-326).

Part two (D-1632):

- From a template: on `#/templates`, the search narrows the gallery to the expense approval template, its preview keeps Tab inside and Escape gives focus back to its button, "Use this template" opens the form, the name, id and approval threshold are typed, "Create draft" moves focus to "Draft created", and the draft opens in the builder and publishes through the publish dialog, all by keyboard with motion on and no CSP violation, page error or console error. The stored definition is the template's with only the threshold changed.
- Axe reports no WCAG 2.2 A or AA violation in light or dark on the gallery, the preview, the use form and the use form showing its problems.
- The flow from plain English joins with the describe flow (REQ-328).

Part three, the G7b exit checks (D-1737):

- From blank in the Simple view: "Start blank" on `#/new`, then the expense approval and support triage seeds are rebuilt by keyboard alone (the step picker, settings fields, native selects moved by arrow keys, the data picker, the Ask AI composer's inputs and answers, a saved trigger sample, and the webhook trigger), published, and compared with the pack seeds step for step once step ids are renamed in walk order. The AI step is compared by what its schema allows (the same answer keys, choices, length cap and required list) and by its prompt fencing the same inputs, since the composer writes its own prompt.
- On the canvas, under the console's own CSP (`default-src 'self'`, no `unsafe-inline`): dragging a card with the mouse, Tidy, and copying a step with Ctrl+C and pasting it with Ctrl+V add no CSP violation, page error or console error, with motion on.
- With 200 steps, panning by mouse and zooming by wheel hold about 60 fps: the median frame gap is at most 17.5 ms and the average rate at least 55 fps, measured from `requestAnimationFrame`. Letting go of a pan misses at most one frame (no gap over 34 ms) and selects nothing.
- Dropping a dragged card among 200 steps adds no card outside the view to the page, and its longest frame stays within 200 ms, since the drop selects the step and draws its settings (D-1738).

### REQ-515 Zoom, fit and minimap (v2 Should, G7b, size S)
Decision D-1483.
- With focus anywhere in a canvas (a card or the canvas toolbar), in the builder and in the read-only graph: `=` or `+` zooms in, `-` zooms out, `0` goes back to actual size (100%) and `F` fits the whole workflow. A key with Ctrl, Cmd or Alt, a key typed in a text field and a key another handler already took are left alone, and the keys don't move focus.
- Ctrl (or a trackpad pinch) with the mouse wheel zooms the canvas; a plain wheel still scrolls the page.
- The Zoom in, Zoom out and Fit buttons name their keys (`aria-keyshortcuts`), and each card's help text lists every key. After a key or a button, a polite live region says the new zoom ("Zoom 120%"), read again when it repeats.
- In the builder, clicking a spot on the minimap centres the canvas there at the same zoom; dragging inside it still pans. On a canvas narrower than 30rem the minimap hides, so it never sits over the toolbar or the attribution link.
- Zooms, fits and map pans take the "base" motion token (160 ms) and are instant when motion is reduced (REQ-348).

### REQ-324 JSON developer view (v2 Should, G7b, size S)
Decision D-1482.
- In the Developer view, the builder's Edit toolbar has a "JSON" toggle (`aria-pressed`). Its state is kept in this browser and stays closed until someone opens it. The Simple view never shows the toggle or the panel.
- Open, a "Definition JSON" `<textarea>` shows the draft in canonical form: the contract's key order at the top (`id`, `name`, … `entry`, `limits`, `nodes`) and in each step (`id`, `type`, `params`, `next`, `on_true`, `on_false`), params sorted by key at every level, two-space indent.
- The sync runs both ways. Text the canvas can draw (a JSON object with text `id`, `name` and `entry`, a `trigger` with a `type`, a `limits` object, and `nodes` as a list of steps with unique ids, a `type`, object `params` and string or null edges, no unknown step keys) applies as it is typed. Each visit to the box is one undo step. Everything else is left to the builder's server check. A canvas edit, Undo or a fix rewrites the text.
- Text the canvas can't draw pauses the sync. A status line says "Canvas paused:" and why (a polite live region announces the change, not an alert on every keystroke), the draft stays as it was, and "Discard my JSON edits" restores the draft's text and returns focus to the box. If the draft changed elsewhere while the sync was paused, even valid text is refused until discarded, so an old copy can't undo a canvas edit.
- The `id` must stay the draft's own id; copying a different workflow in is refused. Text over 1 MiB, deeper than the clipboard limit, or with unknown top-level keys is refused before it applies.
- The webhook secret shows as `[Redacted]`, and so does any credential header on an HTTP step. Leaving the placeholder applies the draft's own value, and a draft with none drops it, so showing the text never changes or reveals a secret.
- The step names and branch labels the layout sidecar keeps show apart, read-only, under "Names and layout (kept apart from the definition)".

### REQ-329 Trigger setup wizard (v2 Should, G7b, size M)
Decision D-1487.
- The builder has a "Trigger" section beside the step settings. Its "How runs start" radio group offers Webhook, Schedule and Manual; a definition whose trigger is another type (such as `on_failure`) says so and changes only when one is picked.
- Switching type rewrites `trigger`: keys only the old type takes are dropped (the engine refuses them on another type), `priority` stays, a webhook gets a new secret and a schedule keeps its cron or gets `0 9 * * 1-5`. Each switch is one undo step and is announced in the builder's status line.
- Webhook: the URL (`{origin}/hooks/{id}`) with Copy. "Generate a secret" (or "Replace the secret") makes 32 random bytes in the browser, base64url, puts them in the draft and shows them once in a read-only box with Copy and a note that saving keeps it and Relay only shows that a secret is set afterwards. A saved secret is never shown: the api sends the placeholder, so the panel says a secret is set and hidden. Replacing says that callers using the old one stop working once published. A webhook with no secret says it needs one before publish. A webhook signed by a vendor (`signature_scheme` github, stripe, zendesk or intercom) says the vendor's own signature, with the named signing secret, is checked instead of X-Relay-Secret, so there is no example request; publish still needs `secret`, so the panel still asks for one; one signed with Standard Webhooks (`signing_secret`) says callers must also send those headers.
- An example curl command posts the sample input with `X-Relay-Secret`: the secret on screen when there is one, otherwise `$RELAY_SECRET` from the environment. Manual shows the same for `POST /workflows/{id}/trigger` with `Authorization: Bearer $RELAY_API_KEY` and `{"input": …}`. The sample is the definition's first usage example; without one it is `{}` until "Use the stored trigger sample" reads the store's first trigger sample (read only on request, as the data picker does). The panel says which it sent. Values are single-quoted for a POSIX shell.
- Schedule: a cron field (five fields, checked on leaving the field; a bad cron stays in the box with its reason and the draft keeps the last good one), common crons read in words ("Every weekday at 09:00, UTC time"), anything else is "A custom schedule", and the next five fire times read with the engine's own library and settings (croner, five-part, wall-clock time in the zone), each with its zone named. The cron is checked on its own, so a bad zone can't let a bad cron through. With `RELAY_SCHEDULES` on, a time zone field takes an IANA zone; with it off publish refuses the key, so no zone is offered and a banner says schedules don't fire in this deployment yet. A zone the draft already names is still used for the times; while schedules aren't known to be on it can't be edited, and the panel says publish will refuse it and offers "Use UTC instead". Words are given only for steps that divide an hour and month days 1 to 28, since croner restarts steps each hour and skips months without the day.
- The cron library loads only in the builder chunk, never in the first load.

### REQ-325 Version diff on the graph, part one (v2 Should, G7b, size M)
Decision D-1488.
- On a workflow's page, when the compare section (REQ-250) lists changes between two versions or a version and the draft, "Show on the graph" (`aria-pressed`) draws both on the read-only canvas. Nothing is read for it until it is pressed; then each version's definition comes from `GET /workflows/{id}/versions/{n}` (the draft is the workflow's own definition) and the graph loads with the lazy builder chunk.
- The graph is the newer side's steps plus, as ghosts, the steps only the older side had. A step is "Added" when only the newer side has it, "Removed" when only the older side had it (a dashed card), and "Changed" when its type or params differ; key order is no change, and a step that only goes somewhere new is not changed. The trigger card is "Changed" when the trigger is. The word is on the card and at the end of its accessible name; the border colour only backs it up.
- Ways between steps (and the trigger's way to the entry) are added when only the newer side has them (thick green) and removed when only the older side had them (dashed, with their branch label), each named ", added" or ", removed". A ghost's own ways are drawn as removed, and its End or Run stops pills are marked but not counted. A removed way that closed a loop is drawn as a loop. A link the newer side left dangling draws as a missing card, as on any graph, never into a ghost.
- A sentence counts added, changed and removed steps and added and removed ways, and a legend says what each look means. The list of changes above stays as the text version. Two canvases on one page get their own React Flow ids, so their aria descriptions don't collide.
- A version that can't be read shows its error in place of the graph; the list stays. Restoring a removed step from its ghost in the builder is part two.

### REQ-325 Version diff on the graph, part two (v2 Should, G7b)
Decision D-1489.
- The builder has a "Compare with a version" section. Nothing is read until Compare is pressed; then it offers the published versions, newest first (Load older versions reads on), and draws the chosen version against the draft as it stands, with the same marks, counts and legend as part one.
- A step only the version has is a ghost with a Restore button on its card, and is listed under the graph with "Restore <id>" for anyone not using the canvas. Restore puts the step back with the type and params that version had. Its ways out go where they went, passing through steps the draft also lost (as a delete rewires them); where a lost condition forked, the branch the draft's way in now takes is followed, and if nothing says which, that way ends and the status says to connect it. A way into it, including the trigger's, comes back only where the draft still goes where the restored step went, which is what deleting it left (End only for a condition, whose delete can keep neither branch); a way the author has pointed somewhere else since, End included, stays.
- Restore is one undo step. It selects the restored step, moves focus to its actions heading, and says where it went back ("Restored b, after a.", or that nothing leads to it yet). The draft already having a step with that id, or the version having two, refuses the restore with a reason.
- With nothing published the section says there is no version to compare with.

### REQ-330 Presence and soft lock, api part (v2 Could, G7b, size M)
Decision D-1622. Behind `RELAY_BUILDER_PRESENCE` (production off, refused under graded).
- Migration `0091_builder_presence` adds `builder_presence` (one row per workflow and principal: `label`, `editing`, `seen_at`) and `builder_locks` (one row per workflow: `holder`, `holder_label`, `expires_at`, `taken_from`), FK to the workflow that cascades, RLS on `workspace_id`, and select, insert, update and delete for the api role only.
- `PUT /workflows/{id}/builder/presence` (workflows:read) is an open tab's heartbeat. It answers `{viewers, lock, taken_from_you, heartbeat_seconds}`: everyone seen in the last 30 seconds by label (a user's email, `API key <name>`, or `Demo token`), each with `editing` and `you`, and the lock with its holder's label, `yours` and `expires_at`. Principal ids are never sent.
- `PUT /workflows/{id}/builder/lock` (workflows:write) with `{take_over?}` takes a free or expired lock, or extends the caller's own, for 30 seconds. A lock someone else holds stays theirs unless `take_over` is true; the answer is 200 either way and says who holds it. Of several callers claiming a free lock at once, exactly one gets it.
- After a take-over, the old holder's next heartbeat says `taken_from_you: true`, once; later heartbeats say false. A lock that simply expired and was claimed again says false.
- Leaving and claiming take the lock row before the presence row, so a tab's leave racing its own claim never deadlocks.
- `DELETE /workflows/{id}/builder/presence` (workflows:read) drops the caller from the list and lets go of its lock (204).
- The lock is soft: saves, draft commits and publishes never read either table.
- An unknown workflow is 404 and writes nothing; without the flag, or under graded, none of the routes exist.
- Follow-up (D-1797): migration `0123_builder_presence_grants` narrows `relay_api`'s UPDATE to `label`, `editing`, `seen_at` on presence and `holder`, `holder_label`, `expires_at`, `taken_from`, `updated_at` on locks. A heartbeat lists at most 50 viewers. A holder claiming its own lapsed lock again clears the take-over notice. A label over 320 characters (a long email from an identity provider) is cut to 320 with an ellipsis instead of failing the write.

### REQ-330 Presence and soft lock, console part (v2 Could, G7b)
Decision D-1623. Only in production with `RELAY_BUILDER_PRESENCE` on; otherwise the builder sends no presence call and shows nothing new.
- The open builder sends a presence heartbeat on load and every `heartbeat_seconds`, and a leave when it closes.
- The first edit claims the lock at once (without `take_over`); while the last edit is under 25 seconds old, each heartbeat extends the lock instead.
- Above the Edit toolbar, "Also here:" lists everyone else with the builder open: a two-letter avatar and their label, with "(editing)" on the lock holder. The caller is left out.
- While someone else holds the lock, a polite live region says "{label} is editing this workflow. Changes you make now may overwrite theirs." with a "Take over editing" button that claims it with `take_over`. Nothing stops an edit or a save.
- After someone takes the lock over, the warning says "{label} took over editing. Your changes still save, but they may overwrite theirs." until the caller takes it back or the lock ends.
- An api error hides the bar rather than showing stale avatars.

### REQ-326 Large flows, part one (v2 Should, G7b)
- An edit that changes no card (a step's settings, most of the time) leaves the canvas's graph the same object, so nothing is laid out or redrawn, and cards dragged by hand keep their places. An edit that changes any card, including a check result that changes a card's count pill, still lays the whole canvas out again and puts dragged cards back, as before.
- In the builder the canvas is one Tab stop (a roving tabindex): the trigger card at first, then the last card focused while it is still drawn, else the step selected in the Steps list. The arrow keys move focus between cards in reading order (top to bottom, then left to right), Home and End to the first and last. On a selected card the arrow keys still move the card (REQ-315).
- The "+" on each edge is out of the Tab order; a step's "Add a step on …" actions and the Steps list's "Add step after …" do the same from the keyboard. A condition card's fold buttons are in the Tab order only while the card holds the stop.
- At 200 steps, key presses in a settings field and keyboard selection stay under 200 ms, and the Steps list is reachable within 40 Tab presses (REQ-332's size test).
- Not in part one: search, groups, notes and drawing only the visible cards (`onlyRenderVisibleElements`).

### REQ-331 Review comments on steps, api part (v2 Could, G7b, size M)
Decision D-1624. Behind `RELAY_STEP_COMMENTS` (production off, refused under graded).
- Migration `0092_step_comments` adds `workflow_comments`: a root comment per thread on one step (`node_id`), replies pointing at their root (`thread_id`), `body` (1 to 4,000 characters), the author and their label, mentioned user ids, and `resolved_at`/`resolved_by_label` on roots only. FK to the workflow and to the root, both cascading, RLS on `workspace_id`. The api role may select and insert, and update only the two resolve columns; no comment is edited or deleted.
- `POST /workflows/{id}/comments` with `{node_id, body}` starts a thread on a step the saved workflow has (400 on `node_id` otherwise); with `thread_id` it replies, one level deep: a reply's id is not a thread (404), and `node_id` must be the thread's step (400). A blank body is 400. It answers 201 with the whole thread.
- `GET /workflows/{id}/comments` lists every thread oldest first, each with its replies oldest first, resolved ones included; `?node_id=` narrows to one step. Each comment carries `author` (an email, `API key <name>` or `Demo token`), `yours`, `mentions` (emails) and `mentions_you`. Principal ids are never sent.
- `@email` in a body mentions a workspace member, case-insensitively, up to 20; an address that matches no member stays plain text and is not recorded.
- `POST …/comments/{threadId}/resolve` and `…/reopen` set or clear `resolved_at` and `resolved_by`; doing it again changes nothing. A reply id is 404.
- All four routes take workflows:read, so a reviewer who may not edit can still comment and resolve.
- A workflow holds at most 1,000 comments; the next is 409 `comment_limit_reached`. An unknown workflow is 404 and writes nothing; without the flag, or under graded, none of the routes exist.
- Follow-up (D-1799): adds to one workflow count under a per-workflow transaction lock, so concurrent comments can't pass the cap together. A resolve or reopen changes a root only if it is still open (or still resolved), so of two at once the first keeps its time and name and both answer it. One list returns at most 1,100 comments, and mentioned users' emails are read in one query.

### REQ-331 Review comments on steps, console part (v2 Could, G7b)
Decision D-1625. Only in production with `RELAY_STEP_COMMENTS` on; otherwise the step panel has no Comments section and asks for none.
- With one step selected in the builder, a "Comments" section under its settings lists that step's open threads oldest first: author (with "(you)" on the caller's own), relative time, body as typed, a "Mentions you" chip, and replies under the thread.
- "New comment on {step}" posts a thread; "Reply" opens "Reply to {author}" under a thread. Ctrl+Enter sends; a sent comment clears its box and the answer replaces the thread in place, with no second read.
- "Resolve thread" moves a thread under a closed "Resolved threads (n)" disclosure that names who resolved it; "Reopen thread" brings it back.
- A refused write keeps the typed text and says "Not saved:" and why in a polite live region. A list that fails to load shows the error with "Try again".
Part two, finding steps and drawing only what's in view (D-1635):

- The builder canvas has a "Find a step" combobox. Typing lists the steps whose name, id or type holds every word typed, case folded, up to 20, and a polite live line says how many match ("25 steps match; the first 20 are listed", "No step matches"). Simple view lists names only; Developer view adds each step's id and type.
- Up and Down pick a match, Enter or a click goes to it, Escape clears the field. Going to a step opens any collapsed branch that hides it, pans the canvas to it when it is out of view, focuses its card and gives it the canvas's tab stop. Typing in the field never zooms the canvas.
- With 80 cards or more, the builder draws only the cards in view. The tab stop stays on a drawn card (the first in view when the last focused one has left it), and the arrow keys, Home and End pan to a card that isn't drawn yet and focus it once it is.
- The read-only canvas on workflow and run pages is unchanged: no search, every card drawn.
- Not in part two: notes and groups. Both live in the layout sidecar (REQ-313), which the builder doesn't load or save yet, so they wait for that.

Part three, keeping the layout (D-1636):

- Under the production profile the builder reads `GET /workflows/{id}/builder` once when it opens, and opens with the stored step names, branch names and the cards placed by hand where they were left. A stored place that matches where the layout puts the card counts as the layout's, so that card still follows the layout after an edit.
- A card moved by hand (dragged, or moved with the arrow keys) keeps its place through later edits until Tidy, which puts every card back on the layout.
- When a card, a name, a branch name or a placement changes, the builder saves the whole layout with `PUT /workflows/{id}/builder/ui` 800 ms after changes pause, one save at a time, each at the revision the last one returned. Every step's place is stored, with its name and branch names; notes, groups and any other stored field are kept as loaded. A settings edit alone saves nothing, and opening saves nothing.
- A save refused as `revision_conflict` (another tab saved first) reads the current revision and saves this layout over it once. Any other failure says "The layout didn't save" in the builder's status line, and the next change tries again. Leaving the builder sends a waiting save at once.
- Under graded, or when the layout fails to load, the builder opens as before with the layout as page state and makes no layout call.

Part four A, notes (D-1637):

- When the layout is kept (production, loaded), a Notes list beside the canvas shows every stored note as a labelled text box ("Note 1", "Note 2"…), with Show on canvas and Delete. Add a note adds an empty note above the top left card and puts focus in its text. A workflow keeps up to 200 notes of up to 4,000 characters each and 80,000 in all, plain text only (D-533); the list says how much room is left once it's under 4,000.
- Each note is drawn on the canvas as a card named "Note: " and its first line. It is moved like a step, by dragging or with Enter and the arrow keys, and Tidy leaves it where it is. A note is never a step: runs, checks and publish don't see it.
- Writing, adding, deleting or moving a note saves the layout like any other layout change. On a `revision_conflict` the save keeps a note another tab added, and a note deleted here stays deleted; where both changed the same note, this page's copy wins.
- Under graded, or when the layout fails to load, there is no Notes list, since nothing would keep them.

Part four B, groups (D-1638):

- When the layout is kept, the step actions offer Group for the selected steps, which puts them in a new group named "Group N" (a step is in one group at a time), and Remove from group when any selected step is in one. Either drops a group it leaves with no steps and says so. A workflow keeps up to 200 groups.
- A Groups list beside the canvas names each group in a labelled text box (up to 120 characters), lists its steps, and offers Select its steps and Ungroup. Ungroup removes the group; its steps stay where they are.
- The canvas draws a named frame behind each group's drawn cards, sized to them as they move. A frame is drawn only: it takes no focus or selection, the arrows skip it, and the pointer reaches the canvas through it.
- Groups and each step's `group_id` are saved like any other layout change. On a `revision_conflict` a group another tab added is kept and one ungrouped here stays gone; which group a step is in follows this page.

Part five, folding a group (D-1639):

- The Groups list offers Fold and Unfold for each group with steps. A folded group's drawn steps become one card named "Group <name>, folded: N steps", in their place on the layout. Links into the group meet that card, once per step and branch they leave from, and links out of the group leave from it, keeping Yes and No.
- The card's Expand unfolds the group; from the keyboard, focus goes to the group's first step. Finding a step a folded group hides with Find a step unfolds the group first.
- The fold is stored as the group's `collapsed` and saved like any layout change; a group stored folded opens folded. Steps a folded condition branch already hides aren't counted on the group's card.

### REQ-518 Multi-select, group and keyboard move, part one (v2 Should, G7b)

Moves are edits (D-1759):

- Moving cards or notes on the builder canvas is an undo step like any step edit. Undo and Redo (the buttons, Ctrl/Cmd+Z, Shift+Z and Y, and the palette's commands) step through moves and step edits in the order they happened.
- Several selected cards and notes dragged together are one undo step. Tidy is one undo step too, so Undo after Tidy puts every hand-placed card back.
- With a selected card or note focused on the canvas, each arrow key moves every selected card and note 16 px (WCAG 2.5.7), Shift with an arrow 64 px, and the status line says what moved ("Moved the card right.", "Moved 2 cards and the note down."). The focused card keeps focus and the selection, so presses repeat; the canvas pans to keep it in view, which also keeps it drawn from 80 cards up. Arrow keys on a card that isn't selected still move focus between cards (REQ-326).
- A run of arrow presses on the same cards is one undo step, ended by any other change that Undo steps through (a step edit, a drag, Tidy, a note change). Step names, branch names and groups aren't undo steps yet, so they don't end a run.
- Adding, deleting and writing notes are undo steps; writing one note without another edit in between is one step.
- A step that comes back under an id a deleted step had starts on the layout, not where the old card was left; undoing the edit that added it gives the old card its place back.
- Moves still save the layout as in REQ-326 part three, and so does an undone or redone move.
- Not in part one: notes anchored to a step, so a note moves with it (part two).

### REQ-314 Builder drafts and autosave (v2 Must, G7b)
- Migration `0034_workflow_builder_drafts` adds one draft row per workflow (`definition`, `ui`, `revision`, `base_sha256`, `updated_by`, `updated_at`), FK to the workflow that cascades, RLS on `workspace_id`, and select, insert, update and delete for the api role only.
- Under `RELAY_PROFILE=production`, `PUT /workflows/{id}/builder/draft` with `{definition, ui}` and `If-Match: <revision>` (0 to start) autosaves; the definition only has to be a JSON object of at most 1 MiB, as `PUT /workflows/{id}` takes (413 `payload_too_large` otherwise). It never changes `workflows.definition`, the status or a version, so a published workflow's hooks keep answering 202.
- A revision that is no longer current is 409 `revision_conflict`, and of two saves of the same revision exactly one lands.
- `GET /workflows/{id}/builder/draft` returns `{draft, commit_unpublishes}`, with the trigger secret and credential headers redacted as on `GET /workflows/{id}`; saving `[Redacted]` back keeps the value the previous draft held there only under `restoreRedacted`'s rule (same node id, type, method and URL; credential header names, case-insensitive), so a token never follows an edited URL.
- `draft.stale` is true once the stored definition differs from the one the draft started from; a publish alone doesn't change it.
- `POST /workflows/{id}/builder/draft/commit` with `If-Match` writes the definition through `PUT /workflows/{id}`'s path (D-024, or REQ-220 under `RELAY_LIVE_EDIT`; redaction placeholders restored; audit) and the layout into the sidecar in one transaction, then deletes the draft. A layout keyed by renamed node ids lands with the definition that renames them.
- Commit refuses a draft that isn't a definition yet (400 `invalid_request`, nothing written) and a stale one (409 `workflow_changed`, nothing written). `commit_unpublishes` says ahead of time whether commit takes a published workflow back to draft.
- `DELETE /workflows/{id}/builder/draft` with `If-Match` discards it (204), and a stale revision is 409.
- An unknown workflow is 404, and the graded profile has none of these routes.

### REQ-334 Samples and pins store (v2 Must, G7b)
- Migration `0035_workflow_samples` adds `workflow_samples` (`id`, `kind` trigger or pin, `node_id` for a pin only, `name`, `data`, `contains_personal_data`, `source_run_id`, `created_by`, timestamps, `expires_at`), FK to the workflow that cascades, at most one pin per step, RLS on `workspace_id`, and select, insert, update and delete for the api role only; the worker has no grant.
- Under `RELAY_PROFILE=production`, `GET /workflows/{id}/samples` lists live samples and pins without their data; `POST` adds a named trigger sample (201); `GET /workflows/{id}/samples/{sampleId}` reads one sample or pin with its data; `PUT` and `DELETE` on that path replace and remove a trigger sample only. Reading a sample's data takes `runs:read`, as reading the run it may copy does; the list takes `workflows:read`.
- `PUT /workflows/{id}/pins/{nodeId}` sets a step's one pinned output, replacing any earlier one, and `DELETE` removes it. Nothing that runs reads pins.
- Each sample lives 30 days after its last save; expired ones are left out of every read, can't be replaced or deleted, and are deleted on the workflow's next sample or pin write of any kind.
- "Use input from a past run": the editor reads the run through `GET /runs/{id}` (`runs:read`) and posts its input with `source_run_id`, which must name a run of the same workflow (400 `invalid_request` otherwise); such a sample is always marked as personal data.
- A workflow holds at most 50 live samples and pins (409 `sample_limit_reached`); a name is 1 to 120 characters; data is a JSON object of at most 256 KiB (400), and the route refuses a body over 320 KiB (413).
- An unknown workflow is 404, and the graded profile has none of these routes.

### REQ-333 Simulator (v2 Must, G7b)
- `POST /sandbox/simulate` exists in every profile (D-S) and uses the platform authentication configured for that profile. An API key needs `workflows:read`. Its body is a definition plus optional fixtures: `trigger.body`, per AI node an `answer` or `malformed_once`, per `http_request` node a `status` and `body`, per approval node `approve` or `reject`, per node a pinned output, and `stop_after`. Unknown keys, a fixture map over 200 entries and a `stop_after` that names no node are 400. An `http` fixture answers only an `http_request` step.
- A definition publish would refuse gets publish's 422, first error as the code and every error in `details`.
- It runs the engine's own planner, template resolver, executors, AI repair and approval gate in the api process. Ports are fakes: a client that records each request and answers as the mock world does (or with the node's fixture), a model that answers the fixture or a value synthesised from `output_schema` (first enum value, `const`, required properties only, bounds met), a virtual clock for delays and retry backoff, and scripted approvals (approve when not given; a reject ends `cancelled`).
- Failed sends retry with the worker's default policy (6 attempts, 2 s base, 30 s cap) on the virtual clock, and a permanent failure (a 4xx other than 408 and 429) fails on its first attempt. The definition's `max_steps` and the worker's ceiling apply, so a runaway loop ends `failed` with the cap.
- A pin replaces a step's run and is marked `pinned`; pins on `condition`, `delay` and `approval` are ignored, so branches still decide.
- A secret reference is sent as the mark `[secret NAME]`, never a value: the simulator holds no workspace key. The step's `input` keeps the reference as written.
- The answer is `application/x-ndjson`, one `SimulationEvent` per line (`step`, `approval`, then exactly one `end` with `succeeded`, `failed`, `cancelled`, `stopped` or `budget_exceeded`). A simulation stops at 500 events, 5 s or 256 KiB and still ends with an `end` line.
- It writes no row and makes no network call: `packages/sandbox` (shared by the api and the `relay` CLI, D-743) may not import `@relay/db`, `@relay/clients`, `undici`, `pg` or Node's network, file and process modules (lint). One api process runs at most 4 simulations at once; the next gets 429 `rate_limited` with `Retry-After: 1`.

### REQ-335 Test UX (v2 Must, G7c)
Depends on REQ-333, REQ-315 and REQ-334. Decisions D-860, D-861.
- The builder has a Simulation panel that runs the draft being edited through `POST /sandbox/simulate`: "Run with sample" sends a sample trigger body, a JSON object typed in the panel; `{}` when empty.
- "Test up to here" sends `stop_after` for the one selected step. "Test this step" does the same and pins every earlier step that succeeded in the last result to that output, so only the selected step runs fresh; condition, delay and approval steps are never pinned. With no step selected, both say so and send nothing.
- Each approval step gets a simulated decision, Approve by default, and Reject is sent as `approvals`. Each AI step answers with the value built from its output schema, or with an answer the author types (the schema's enum values are listed beside it), and can have a first answer that isn't JSON (`malformed_once`).
- A trigger body or AI answer that isn't JSON, or a trigger body that isn't an object, is refused in the panel before any call. Settings for steps the draft no longer has are left out. An api error shows as the console's error banner.
- The result is a list in words that say what would happen ("classify would succeed.", "refund_gate would be rejected (simulated decision).", "The run would be cancelled after 3 steps."), each step with its input and output. The path shows on the canvas cards (a rejected gate as cancelled), under a banner that says it is a simulation and nothing ran for real.
- An edit after a simulation takes the path off the canvas and marks the result out of date.
- The panel, its result and the canvas banner say "Simulation", and no copy claims anything about delivery or recovery.
- Playback: Play, Pause, First event, Previous event, Next event, Last event and an Event field (REQ-354's shared playback bar) step the result's events across the canvas cards one at a time ("Showing 2 of 5"), with the current result line marked. Play from the end starts over, moves on every 700 ms and stops at the last event, on Pause, or when an edit makes the result stale.
- Pin: a step that succeeded with an object output, other than a condition, delay or approval, can be pinned from the result, and every later simulation sends it in `pins` until unpinned. Under `RELAY_PROFILE=production` pins are kept with `PUT` and `DELETE /workflows/{id}/pins/{nodeId}` and load with the builder; elsewhere, or when they don't load, they last while the page is open, and the panel says which.
- Saved samples (production only): "Use a saved sample" lists the workflow's trigger samples, marking personal data, and fills the trigger body from the one picked. "Save as a sample" posts the current body with a name and the personal-data choice, checked by default. The graded profile calls none of the samples or pins routes.

### REQ-517 Run overlay on cards (v2 Must, G7b)
Depends on REQ-335 and REQ-480. Decision D-1420.
- While a simulation result is on the builder canvas, each step card shows a status pill with an icon and one of seven labels: Queued (the playback hasn't reached it yet), Running (it would fail and try again), Waiting (a delay, or a gate before its approved step), Done, Failed, Rejected (a gate with a simulated Reject) and Skipped (the result has ended and the path never reached it). A step reached more than once shows its latest visit and says how many times it would run.
- Beside the pill, a duration chip shows the step's time on the simulator's virtual clock, from the event before the visit to its latest event, so only retry waits and delays count. Its accessible name starts "Simulated time", and a step not reached has no chip.
- The card's accessible name ends with ", test run: " and the pill's label. The run page's status chip, step number and "Not reached" stay off a test run's cards; the card's `data-status` is unchanged.
- With one step selected, the inspector shows a "This test run" card: the pill and chip, the step's result lines for its latest visit, how many requests a real run would make there and that the simulation made none, and, for a side-effect step, its REQ-480 badge with what a retry in a real run would do. A step not reached says why.
- All of it says "would"; nothing claims that a request was sent or that a step succeeded. The run detail page is unchanged (REQ-354 covers its playback).

### REQ-336 Sample capture sessions, api part (v2 Should, G7c)
Depends on REQ-334, REQ-260 and REQ-269. Decision D-1620.
- Production only, behind `RELAY_SAMPLE_CAPTURE` (off by default; refused under graded). With it off, none of these routes exist and `/hooks` is unchanged either way.
- `POST /workflows/{id}/sample-captures` with `{name}` (`workflows:write`) opens a session and answers 201 with its `id`, `status` `waiting`, `expires_at` ten minutes on, a `token` of 32 random bytes as base64url (256 bits) and `path` `/capture/{token}`. The token is shown only in this answer; migration `sample_captures` keeps its SHA-256 alone. `GET /workflows/{id}/sample-captures/{captureId}` (`workflows:read`) answers the session's `status` (`waiting`, `captured` with the sample's id, or `expired`) and never the token.
- `POST /capture/{token}` takes no other credential. Its JSON object body (at most 256 KiB as compact JSON, 400 past it, and 413 past 320 KiB on the wire) becomes a trigger sample of that workflow named as the session was, marked as personal data and created by whoever opened it, in the same transaction that spends the token, and answers 202 `{"captured": true}` with `Cache-Control: no-store` and nothing about the workflow. It starts no run.
- A token works once: of two requests at once exactly one is kept. A spent, expired, unknown or malformed token gets the same 404 `not_found`. A body that is refused, and a workflow already at 50 samples and pins (409 `sample_limit_reached`), spend nothing, so the address still takes a good request.
- Requests to `/capture/` count against the per-address limit of `/hooks` (`hook_ip`, REQ-260) and are refused with 429 over it.
- The token never reaches a log: the request line shows `/capture/[Redacted]`, and the body is never logged. Both answers carrying or taking the token are `Cache-Control: no-store`, and the production OpenAPI document lists no credential for `/capture/{token}`.
- Sessions are deleted a day after they expire, when the workflow's next session opens; the workflow's deletion removes them.

### REQ-336 Sample capture sessions, console part (v2 Should, G7c)
Decision D-1621.
- With the production profile and `RELAY_SAMPLE_CAPTURE` on, the builder's Simulation panel has "Capture from a real request". It opens a session named by the panel's sample name, or "Captured request" when that is empty. Nothing is called until it is pressed.
- While the session waits, the panel shows the full address (the api's origin and `path`) and a curl command that posts a small JSON body to it, each with Copy, the time it expires, and "Stop waiting". The address is shown only in that group, which goes when the session ends.
- It asks for the session's status every two seconds while it waits. Once captured, the saved samples list refreshes, the captured body becomes the trigger body, and a polite live region says so; "Capture another request" opens a new session. An address that expires unused says so.
- With the flag off or under graded the button isn't there and no capture route is called.

### REQ-339 Simulator parity and isolation suite (v2 Must, G7)
- A parity matrix in `test/e2e/simulator-parity.e2e.test.ts` names one cell per seed path: triage with the schema-synthesised answer, a complaint, a refund approved and a refund rejected; expense large approved, large rejected and small; slow fulfillment; and the runaway loop. Seeds hold only pack nodes, so each cell compares against a real graded-profile run. Templates with extension nodes join the matrix, against a production-profile run, when they exist (REQ-340).
- For each cell, `POST /sandbox/simulate` and a real run (product api and worker in process, Postgres, the pack's mock world, scripted approval decisions) agree on node path, terminal status and `steps_executed`. A rejected gate counts as visited on both sides (D-780).
- AI answers come from one fake: the cell's scripted answer, else `synthesize(output_schema)` from `packages/sandbox`, the function the simulator falls back on. The worker's model server answers from the same function, so the two can't drift.
- Each simulation adds no row to `runs`, `jobs`, `steps`, `approvals`, `run_events` or `audit_events`, leaves the mock-world ledger unchanged and makes no model call. Simulating every cell in the test's own process opens no socket.
- The suite runs in `pnpm test:graded`, so `gate:graded` runs it.

### REQ-340 Template manifest and checks (v2 Must, G7d, size S)

Depends on REQ-333. Decision D-1400 and D-1401.

- Each directory in `templates/` has a `manifest.json` validated by a strict Zod schema in `packages/contract`. The manifest has an id matching its directory, a workflow definition, editable fields and at least one named simulation sample with an expected terminal status.
- Every editable field uses an RFC 6901 JSON pointer relative to the definition. It resolves to an existing field under `/trigger`, `/limits` or `/nodes/<index>/params`, using own properties and canonical array indices.
- A generator in `scripts/` produces all four seed manifests from `pack/data/seed_workflows.json`. It replaces webhook credentials with the contract's redaction marker. Ordinary unit tests compare the checked-in seed manifests with current generator output.
- Every sample runs with the REQ-333 simulator and emits exactly one final event matching its declared `succeeded`, `failed` or `cancelled` status.
- A script regenerates each directory's `thumbnail.svg` from its manifest. An ordinary unit test compares the generated bytes with each checked-in thumbnail.
- The typed `RELAY_TEMPLATES` flag defaults off in production and is unavailable under graded. This slice provides offline assets and checks for REQ-341 and REQ-342.

### REQ-341 Template APIs (v2 Must, G7d, size M)

Depends on REQ-340, REQ-313 and REQ-334. Decision D-1423.

- Production profile with `RELAY_TEMPLATES` on only; otherwise, and always under graded, the routes don't exist (404). The api loads every `templates/<id>/` at startup and refuses to start on an invalid manifest or one whose id differs from its directory.
- `GET /templates` lists the templates in id order as summaries: id, name, description, trigger type, step count, the step types used, the editable fields (label and JSON pointer) and the samples (name and expected status). `q` matches name or description without case, `trigger` filters by trigger type and `uses` by a step type. Reads need `workflows:read`.
- `GET /templates/{id}` adds the definition, with credentials still as the redaction marker. `GET /templates/{id}/thumbnail` serves the checked-in SVG as `image/svg+xml` with `Content-Security-Policy: default-src 'none'; sandbox`. An unknown id is 404 `not_found`; an id that can't be a template directory's name is 400.
- A template whose manifest `requires` names a flag this deployment has off is left out of `GET /templates`, and its read, thumbnail, simulate and instantiate routes answer 404 `not_found`, as for an unknown id (D-1581).
- `POST /templates/{id}/simulate` with `{ "sample": "<name>" }` runs the named sample through the REQ-333 simulator and answers its events as NDJSON, as `POST /sandbox/simulate` does. An unknown sample is 404. Nothing is stored.
- `POST /templates/{id}/instantiate` (`workflows:write`) makes a draft through the existing create path, so it is audited as `created` and never published. `values` set only the manifest's editable fields (any other pointer is 400 `invalid_request` naming `body.values.<pointer>`), `name` renames it and `id` picks the workflow id (default: the template id). A taken id moves on to `_2`, `_3` and so on.
- A webhook template's secret is set through `webhook_secret` or its `/trigger/secret` field in `values`, once and 16 to 256 characters either way. It replaces the redacted secret when given, else by 32 random bytes in base64url, which the 201 answer returns once as `webhook_secret` (`null` when the caller chose it); the answer is `Cache-Control: no-store`. A `webhook_secret` for a template without a webhook trigger, a placeholder left unset, or values the definition schema rejects are 400 `invalid_request`, the code every malformed body gets.

### REQ-342 Template gallery (v2 Must, G7d, size M)

Depends on REQ-341, REQ-335 and REQ-327. Decision D-1424.

- `#/templates` is a signed-in session's page. The main nav links it only in production with `RELAY_TEMPLATES` on; elsewhere the page says templates are off and calls nothing. A token tab gets no link and no page.
- Cards come in categories by how the workflow starts ("Start from a webhook", "Start by hand", "Run on a schedule", then any other trigger), each card showing the template's checked-in SVG thumbnail from `GET /templates/{id}/thumbnail`, its name, description, step count and trigger. The gallery's chunk never imports the lazy builder chunk.
- Search (name or description, case ignored), a "Starts" filter and a "Uses step" filter (each offering only the triggers and step types the templates use) narrow the cards together, with a live count. When nothing matches, the page says so and offers Clear filters, which puts focus back on the search box.
- A card whose trigger or step types are missing from this deployment's `GET /catalog` is disabled: its Preview button is `aria-disabled` and looks disabled, and the card states which types are missing. If the catalog can't be read, no card is disabled and the page says it couldn't check.
- Preview opens a drawer with the template's plain-English narration (REQ-327), the fields a user can set, and Try it. Try it runs a named sample with `POST /templates/{id}/simulate` and plays the result back one event at a time. Play moves on every 700 ms and stops at the end; First event, Previous event, Next event, Last event and the Event field (REQ-354's shared playback bar) move by hand; the drawer shows "Showing n of m" and describes each event with the builder's words (REQ-335), and a polite live line reads the current event. Closing the drawer cancels a try in flight, and focus returns to the card's Preview button. A failed try says why. Nothing is stored.
- Axe finds no violations on the gallery or the open drawer.
- Each runnable card and the preview link to "Use this template" (REQ-343). Showcases lead the gallery (REQ-507).

### REQ-343 Use-template wizard (v2 Must, G7d, size M)

Depends on REQ-341 and REQ-342. Decision D-1425.

- `#/templates/{id}/use` is a signed-in session's page, reached from "Use this template" on a gallery card or in its preview. A token tab gets no page, and with templates off the page says so and reads nothing.
- The page shows these steps in order, all on one page:
  - **Name:** the workflow name (the template's own by default) and an optional id. A blank id gives the template's id, or the next free `_2`, `_3`.
  - **Settings:** every editable field except the webhook secret, prefilled with the template's value. A string gets a text box, a number a number box (whole numbers only where the template's value is whole), true/false a checkbox, and anything else JSON.
  - **Webhook secret,** for a webhook template: "Make one for me" (the default) or "Use my own" (16 to 256 characters). It warns that editors can replace the secret but nobody can read it back.
  - **Try it** on the template's samples (REQ-342).
  - **Review** of every choice.
- Create draft sends `POST /templates/{id}/instantiate` once; a second press or Enter while it is sending does nothing, and leaving the page while it is sending asks first. Before sending, the page checks what it can: a blank name, a malformed id, a number that isn't one, invalid JSON, and a short or long secret. It lists those problems in a focused alert, marks each field `aria-invalid` with its message as the description, and sends nothing. Changing a field clears its problem. A refusal from the api keeps the form and shows why.
- On success, focus moves to "Draft created", which names the draft and says it isn't published. A webhook template's URL is shown with a copy button. A generated secret is shown once with a copy button and never kept in the query or mutation cache. A "Before you publish" list follows the template: copy the secret, share the webhook safely, check example settings, try a sample, decide approvers, and publish from the builder. A link opens the draft in the builder.
- Graded has no templates, so it uses literal secrets only. In production the webhook secret stays the trigger's own secret; secret-store references for step credentials come with the templates that need them (REQ-344).
- Axe finds no violations on the form, with or without problems shown, or on the result.

### REQ-507 Showcase templates first, part one (v2 Must, G7d, size S)

Depends on REQ-340, REQ-341 and REQ-342. Decision D-1429. REQ-344's other templates build around these three.

- Three checked-in templates carry a `showcase` block (`rank` 1 to 3 and a one-paragraph `story`) in their manifest, and `GET /templates` returns it as `showcase` (null on other templates):
  1. `wf_refund_once`, **Refund with no double charge:** a webhook ticket, AI checks it against the refund policy, a person approves (a manager over the limit), the refund goes out through `order_action` under its idempotency key, and the customer gets an email. Out-of-policy requests get an email that says why.
  2. `wf_triage_guarded`, **Support triage with injection defence:** the triage flow with `guards.ai_input: require_approval` (REQ-499), so a ticket that tries to instruct the AI is held for a person before any model sees it; AI answers it is unsure of go to a human channel; refunds wait for an approval.
  3. `wf_incident_rollback`, **Incident to rollback:** an alert webhook, an AI incident summary with severity and a rollback call, an approval, a revert pull request on GitHub over `http_request` from the `revert-<number>` branch the deploy tool pushed (its Authorization header a `$secret` reference to `GITHUB_TOKEN`, stored as `Bearer <token>`), and a status message. A manifest's credential headers may be the redaction marker or a `$secret` reference.
- Every sample of each showcase reaches its declared end in the simulator and names the sends it tries, in order (as REQ-344 asks of the catalogue). A showcase that calls a vendor (an order action, or an http_request other than GET) has a sample where the vendor refuses and the run fails.
- Each showcase's first sample sends nothing before an approval, and no step in it sends twice.
- A manifest's `requires` must name the flags its definition needs to simulate or publish: `RELAY_AI_INPUT_GUARD` for a guards block, `RELAY_SECRETS` for a `$secret` reference. The template API then offers a showcase only where its flags are on (REQ-341), and each one instantiates as a draft there. Simulations now validate with the same flags publish uses, so a guarded workflow simulates with the guard on and is refused with `invalid_guards` with it off.
- The gallery shows a "Showcases" group first, in rank order, each card with its story instead of the description, and search reads the story too; showcases leave their trigger category.
- Each story passes the claims check (REQ-307).
- End to end (G12, D-1884): every sample of each showcase also runs for real on the production profile, with a worker, the pack's mock world, the demo's scripted model and mock GitHub, and the GitHub token from the secrets store. Each run's end state, the gates it stopped at (stated per sample in the test) and the sends it tried must match, gates decided as the sample says. The mock world must have taken exactly the world sends the run recorded as done, each under its step's key and none replayed, the mock GitHub must have opened a revert only when the run says it did, and the duplication check must pass with no keyless sends.
- Not in part one: the seeded demo runs and the chaos demo on the refund showcase (REQ-490, REQ-509), Slack approval on the incident (REQ-461), the GitHub call through imported operations (REQ-493/494), workflows in Git (REQ-504), the eval pass rate on triage, and the landing page switcher (REQ-508).

### REQ-344 Template content (v2 Must, G7d, size M)

Depends on REQ-340 to REQ-343. Decisions D-1466 onward. Absorbs P21.

- The catalogue is T1 to T20. T1 to T4 are the pack seeds, T5 to T16 are ready on today's steps, and T17 to T20 need a v2 capability (schedules, `wait_event`, sub-workflows, the agent loop) and name the REQ they need.
- A manifest may carry `why`, one paragraph on what Relay guarantees in that flow, and `GET /templates` answers it as `why` (`null` when absent). Every catalogue template has one.
- Each template's name, description and `why` pass the console's claims check (REQ-307): no overclaims, no "we" or "I", no exclamation marks. "Effectively once" claims say what they depend on, such as a vendor honouring the idempotency key.
- Each template ships simulator test cases. A sample's `sends` lists the send steps it tries, in order (notify, order_action, and http_request other than GET; a refused send still counts), and must name nodes of its template. A test runs each sample and compares. A rejection ends `cancelled`; each template that calls a vendor has a sample where the vendor refuses and the run ends `failed`.
- Every AI step in a new template puts every trigger value inside its untrusted-input fence and answers from a closed schema. A condition that compares an AI answer for equality reads an enum. A number an AI extracts is still the model's reading of untrusted text, and the template's copy says so.
- A credential header ships as the redaction marker and is a field the use-template form asks for, so instantiate never leaves a placeholder behind. Instantiate accepts a secret-store reference (`{"$secret": "NAME"}`, REQ-223) there in place of the token; it resolves only with `RELAY_SECRETS` on, and publish checks it then. The use-template form treats these fields as credentials: required, a masked box that is never prefilled, shown in Review only as set or not, and with `RELAY_SECRETS` on it offers a stored secret's name instead, sent as `{"$secret": NAME}`.
- A gallery card with samples shows a "Tests pass" badge with the sample count. The test suite simulates every sample of every shipped template and checks its end state and the sends it names, which backs the badge. Every shipped template that sends to a vendor (an `order_action`, or an `http_request` other than GET), seeds included, has a sample where the vendor refuses.
- The simulator plays a `wait_event` step's sender: `events` in `POST /sandbox/simulate` (and a template sample's fixtures) gives a node's reply payload (a JSON object as `POST /wait-events` takes, `null` when the entry has none) or `"timeout"`, and a node without an entry receives an empty object at once. A timeout moves simulated time by the step's `timeout_seconds`, then fails the run with `wait_timed_out` or continues with `received: false` as the node says. A template with a schedule trigger must list `RELAY_SCHEDULES` in `requires`, and one with a step outside the pack's catalog `RELAY_EXT_CATALOG`; its samples are simulated with those on.
- The simulator runs an `agent` step's loop as the worker does (REQ-286): each model turn and each tool call is its own step, planned from the loop's succeeded rows. `ai.<node>.turns` gives each turn's answer in order, and an agent past its fixtures finishes with a result made from its output schema. `tools.<node>.<tool>` gives a tool call's status and body (200 `{}` when left out). A tool call that needs approval waits for `approvals.<node>` (approve when left out), bound to its own step, and a rejection cancels the run. A template with an agent step must list `RELAY_AGENT_NODE`. The api's simulation thread checks a definition with the api's connections, failure routing and agent node flags. The simulator plays a workflow's AI input guard as the worker does (D-1651): `block` fails a flagged `ai` step as `ai_input_flagged`, and `require_approval` waits for `approvals.<node>` (approve when left out) before the model sees the input, then calls it under the same step; a rejection cancels the run. The api's simulation thread and `relay test` accept `guards` exactly where publish does, so with `RELAY_AI_INPUT_GUARD` off a guarded definition is refused as `invalid_guards`.
- Part one: the `why` field and seed copy, plus T5 refund risk check, T6 damaged-item replacement, T7 invoice approval, T8 incident alert triage, T9 deploy approval and T10 lead qualification. Part two: T11 to T16. Part three (a): the simulator's `wait_event`, T17 scheduled health check and T18 wait for the customer's photo. Part three (b): agent steps in the simulator and T20 bounded research agent. T19 onboarding with sub-workflows ships with REQ-285. Part three (c): the gallery's "tests pass" badge, the form's credential fields and refusal samples for the seed templates. T19 shipped with REQ-285 part three (D-1653).

### REQ-519 New-workflow start screen (v2 Should, G7b, size S)
Depends on REQ-341, REQ-328 and REQ-507. Decision D-1585.
- `#/new` ("New workflow") is a signed-in page; a token tab gets "Page not found", as for `#/describe`. The Workflows page links it as "New workflow".
- It offers three ways to start, in this order, each under its own heading: from a template, describe it, or blank. Nothing on the page publishes.
- From a template: with templates on (production with `RELAY_TEMPLATES`), the showcase templates (REQ-507) are listed by rank with their name and story, each linking to its use-template page, followed by "Browse all templates" to `#/templates`. Templates without a showcase aren't listed here; when no showcase can run on the deployment, the section says so and still links the gallery. If the list can't be read, the section shows the error with a retry, and the other two options still work. With templates off, the section says so and links nothing.
- Describe it: with the NL compiler on (REQ-328), a link to `#/describe`, whose drafts open in the builder with their "AI drafted" marks. With the compiler off, the section says so and links nothing.
- Blank: "Start blank" stores a new unpublished workflow (`POST /workflows` with a manual trigger, no steps, a 10-step cap, the name "Untitled workflow" and a fresh `wf_` id) and opens its builder. While the request is in flight the button reads "Starting…", is marked `aria-disabled` and keeps focus, and further presses store nothing more, so one press stores one workflow. A refusal shows the api's error on the page and opens nothing. Leaving the page before the workflow is stored doesn't pull the person into the builder.
- Axe reports no WCAG 2.2 A or AA violation on the page with all three options offered.

## v2 G9 administration

### REQ-431 First-run setup wizard (v2 Must, G9, size M)

Depends on REQ-430 and REQ-435. Decision D-930.

- On a fresh production install with the setup flag enabled, the first signed-in workspace owner gets a guided setup. The flag is off by default and the wizard never shows under graded.
- The owner can save a workspace name and confirm the existing local or OIDC sign-in method without changing its configuration.
- When OIDC is configured, the owner can invite teammates through REQ-435. The owner can continue without inviting anyone with either sign-in method.
- The owner can pick a showcase or blank workflow to finish setup.
- The owner can skip setup and resume from the last saved step. Completion suppresses the first-run prompt for the workspace.

### REQ-432 Admin shell and navigation (v2 Must, G9, size M)

Depends on REQ-243 and REQ-252. Decision D-681.

- Signed-in users open Settings → Admin. The Admin navigation groups Workspace, Access (members and API keys), Automation (secrets, inbound and outbound webhooks, schedules), Limits and System. At narrow widths the navigation reflows above the content. Links work by keyboard and announce the current page.
- Existing management pages use Admin addresses. Their old addresses redirect with history replacement, and their workflows, audit links and one-time credential safeguards keep working. Personal appearance and the audit log keep their own settings addresses.
- Production owners and admins manage workspace settings using the existing APIs. Editors, approvers and viewers can read the workspace guidance and permitted workflow and system information. Management-only pages show an access message on direct links. Schedule controls in Admin are reserved for owners and admins. The API remains the authority for every operation.
- Admin is read-only under graded, and management requires a verified production profile. The demo-token console keeps its existing navigation and requests. System shows the boot profile and each API boot flag with its effective value and source. The profile has no control for switching it.
- Limits is an informational placeholder while the REQ-430 runtime settings routes are unavailable.

### REQ-434 Workspace settings (v2 Must, G9, size S)

Depends on REQ-430 and REQ-432. Decision D-683.

- Workspace overview shows the served workspace name and ID read-only using the provisioned default workspace identity.
- In production, an owner or admin can open Runtime limits to see every registered quota's effective value, source, last database editor and timestamp. Env overrides name the variable to change and are read-only. The profile and rate limit window are read-only, and System continues to show boot flags.
- Database and default values can be saved as workspace overrides within the registry's integer bounds. Each save sends the observed version, including version 0 for a first write. On 409 the console reloads the current list, informs the user, and requires a new save.
- Other production roles and graded sessions have no write controls or runtime settings calls. The demo-token console keeps its existing navigation and requests.

### REQ-435 Members, roles and invites (v2 Must, G9, size M)

Depends on REQ-213 and REQ-432. Decision D-688.

- Production owner and admin sessions can list workspace members with roles, change roles, remove members and issue email invitations. Only owners can grant ownership, change an owner's role, remove an owner or replace an active owner invitation. Concurrent changes cannot remove or demote the last owner. Removing a member also removes their workflow grants.
- An invitation binds a role to a case-insensitive email for 24 hours. Reissuing replaces the previous token for that address. The API stores only a token hash and returns the plain token only on creation. Acceptance requires an active OIDC session with a verified email matching the invitation and the provisioned account, even when the user has no membership. Expired and consumed tokens fail. Acceptance creates membership and consumes the token atomically.
- Each successful change records a before/after diff in member audit history in the same transaction. Audit history excludes tokens, hashes and email addresses.
- Settings → Admin → Access → Members and roles lets authorized users manage the roster, create an invitation and copy its one-time token. Graded registers no member endpoints and the demo-token console keeps its existing behavior.

### REQ-437 API keys, secrets, webhooks and schedules screens in Admin (v2 Must, G9, size M)

Depends on REQ-212, REQ-223, REQ-233, REQ-237 and REQ-432. Decision D-920.

- Settings → Admin presents API keys under Access and Secrets, Outbound webhooks and Schedules under Automation. The links identify the current section, and legacy settings URLs redirect to their Admin counterparts with history replacement.
- Each section uses its existing management workflow and API routes. Production owners and admins can manage API keys, secret versions, outbound endpoints and deliveries, and pause or resume schedules. Other workspace members can inspect schedules when API permissions allow and have no schedule write controls or access to credential management. Inbound webhooks retain their existing section.
- API key creation and outbound signing-secret issuance retain their pending navigation guards. One-time values from a visit the user leaves are discarded, including when issuance completes after navigation. Secret values remain write-only.
- `RELAY_ADMIN_INTEGRATIONS` defaults off and is production-only. When enabled, Admin explains which backing deployment flag must be enabled for an unavailable section and skips its management API calls. When off, the existing screens keep their endpoint-based availability handling. Graded and demo-token management behavior stays unchanged.

### REQ-443 Features in Admin (v2 Must, G9, size S)

Depends on REQ-201 and REQ-430. Decision D-684.

- In production, users with any signed-in workspace role can open Features under System in Settings → Admin. The page lists every flag in the typed registry with its description, default for the active profile, and availability in production or in both profiles.
- The production-only, session-authenticated `GET /admin/features` returns the registry metadata and the API process’s resolved values and sources. If the API does not report a flag, including worker-only flags, the page marks its current value and source as unavailable.
- Boot flags are read-only and identify the environment variable to change. The page offers no workspace toggle. If the runtime settings registry marks a flag as workspace-settable, show it read-only with that designation.
- Graded sessions see a production availability message in Features. Demo-token sessions keep their existing navigation and requests.

### REQ-600 Security and risk page, api part (v2 Should, G9, size M)

Depends on REQ-215, REQ-216, REQ-436 and REQ-432. Decision D-1575. The console page is the console lane's; REQ-601 (risk score) and REQ-602 (accepted risks) build on this read.

- `GET /security/posture` (production only, `audit:read`, so owners and admins with a session; an API key gets 403) answers `at`, `warnings`, `truncated`, `security_events` and `audit_highlights`. Under `graded` the route doesn't exist and the graded OpenAPI document is unchanged.
- Each warning has a `code`, a fixed `severity` per code, its `target_type` and `target_id`, the `version` and definition `path` when it comes from a workflow, a `message`, and `fix`, the console page that fixes it. The list is most severe first, then by code, target and path, so the same data always reads the same way.
- From each published workflow's serving version (at most 1,000; `truncated` beyond):
  - `approval_path_missing` and `approval_already_used` (high): publish's approval-path check run again, so versions published before a rule changed are caught too.
  - `ai_input_unguarded` (medium): an `ai` step whose prompt templates run data while the workflow sets no `guards.ai_input`.
  - `webhook_unsigned` (medium): a webhook trigger with no `signing_secret`, so only the shared `X-Relay-Secret` checks it.
  - Their `fix` is the workflow's builder, or the Features page while the flag publish needs is off (`RELAY_AI_INPUT_GUARD` for a guard, `RELAY_SECRETS` for signing).
- `admin_without_mfa` (medium): an active owner or admin with no local credentials (local accounts always have TOTP) while SSO sign-in is on with `RELAY_OIDC_MFA=idp`, so Relay checks no second factor for them. Not raised with `amr` (Relay refuses an ID token that shows none), with SSO off (they can't sign in), or while `require_totp_for_admins` is on (they must enrol before they can act).
- `api_key_unused` (low): a live key unused for over 90 days (or never used and created over 90 days ago). `api_key_old` (low): a live key with no expiry created over 365 days ago. Read only with `RELAY_API_KEYS` on.
- `secret_never_rotated` (low): a secret with one version, still active, created over 180 days ago. Read only with `RELAY_SECRETS` on. Secrets carry no expiry, so there is no near-expiry warning.
- `demo_token_accepted` (high): `RELAY_DEMO_TOKEN_DISABLED` is off in production.
- `security_events`: refused or failed sign-ins (`auth` area, outcome `failure` or `denied`) from the last 7 days, newest first, at most 20. `audit_highlights`: member, key, secret, webhook, platform and data events (setting changes, exports, erasures), and denied events in any other area but `auth`, from the last 30 days, newest first, at most 20. Both use the audit event shape.
- It only reads, in one transaction under the workspace; nothing on a run path is read or written.

### REQ-601 Workflow risk score, api part (v2 Should, G9, size S)

Depends on REQ-600, REQ-480 and REQ-312. Decision D-1576. The workflow list, detail and publish dialog showing it are the console lane's.

- `GET /workflows/{workflowId}/risk` (production only, `workflows:read` on that workflow) scores one version: `?version=` names a version, `?draft=true` the stored draft (the live-edit publish dialog's case), otherwise the serving version, otherwise the draft of a workflow that serves none. `version` is null whenever the draft was read. An unknown workflow or version is 404; a version that isn't a positive whole number, or both `version` and `draft=true`, is 400. Under `graded` the route doesn't exist.
- The rubric is fixed in the contract (`RISK_TOUCHES`, `RISK_GUARDS`, `RISK_BOUNDS`). Each reachable step that touches something scores its points: money (`order_action`) 4, data write (`http_request` or `call_operation` with a writing or missing method) 3, message (`notify`, `send_email`) 1, external read 1, AI on run data (an `ai` prompt that templates, or any `agent`) 2. A workflow with a reachable `ai` or `agent` step and no AI budget covering it (workspace, its own, or a run cap) adds 1.
- Guards take points off, never below zero for a step: an approval on every path to a money, write or message step 2, read the way publish's approval-path check reads paths (an approval on each branch counts; a money step also needs one that no earlier money step used); an `honoured` idempotency badge on a money or write step 1; `guards.ai_input` of `block` or `require_approval` 2, or `record` 1, on an `ai` step.
- The score is the sum. Below 3 is low, 3 to 6 medium, 7 or more high, and a money step not covered that way is high whatever the score.
- Each reason lists the touch, the step (null for the workflow-wide spend item), its points after guards, the guards that applied, and a sentence. Reasons come in step order.
- `GET /security/posture` adds `workflow_risks`: each published workflow it checked, with version, level and score, highest first.
- The score is pure and deterministic, and every seed and template has its level pinned by a test. The SSRF guard is worker-only config the api can't see, so it is not part of the rubric, and an agent's tools are not scored one by one: an agent counts once as AI on run data. A failed read of connection declarations leaves every badge unknown, so a score can only go up.

### REQ-602 Accepted risks, api part (v2 Should, G9, size S)

Depends on REQ-600 and REQ-215. Decision D-1577. The console's accept and revoke controls are the console lane's.

- `POST /security/acceptances` (production only, `settings:manage`: owners and admins) accepts one warning the security page raises now, named by its `code`, `target_type`, `target_id`, `version` and `path`, with a `reason` (trimmed, 1 to 500 characters) and an optional `review_at`. A warning the page doesn't raise now is 404; a blank reason, or a `review_at` that isn't in the future, is 400. A new acceptance answers 201; accepting a warning that is already accepted answers 200 with the existing row and writes nothing.
- An acceptance binds to the warning's subject (target, version and path), so a new workflow version, key or admin raises a new warning that needs its own acceptance.
- `GET /security/posture` keeps accepted warnings listed, each with its `acceptance` (null when there is none). Once `review_at` passes, `acceptance` is null again and the warning can be accepted anew; the lapsed row is revoked when that happens.
- `GET /security/acceptances` (`audit:read`) lists live acceptances. `POST /security/acceptances/{acceptanceId}/revoke` (`settings:manage`) revokes one; a second revoke, or an unknown id, is 404. Revoked rows stay as history.
- Accepting and revoking are audited (`platform` area, `security_risk_accepted`, `security_risk_revoked`) in the same transaction as the write. Migration 0096 adds `security_acceptances` with one live row per warning, workspace RLS, and no delete grant. Under `graded` the routes don't exist.

### REQ-591 Draft review and approve-to-publish, part one (v2 Should, G14, size M)

Depends on REQ-314 and REQ-215. Decision D-1703. Comments on nodes (REQ-331), the soft lock (REQ-330) and the publish dialog's display are later parts and the console's.

- With the production profile and `RELAY_DRAFT_REVIEW` on, `POST /workflows/{workflowId}/reviews` (`workflows:write`) asks for a review of the stored draft and binds it to the sha256 of that draft's canonical JSON. A new request answers 201. Asking again on the same draft answers 200 with the open review. Asking on a changed draft withdraws the open request on the old draft and opens a new one.
- `POST /workflows/{workflowId}/reviews/{reviewId}/approve` and `/request-changes` (`workflows:publish`, optional `note` up to 2,000 characters) decide an open review. The reviewer must be a signed-in member other than the requester. Asking needs a signed-in member too, so a key can't stand in for its owner; a key or the demo token gets 403 on both. Approving a review whose draft changed since the request is 409 `review_stale`; deciding a review that isn't open is 409 `review_not_open`. Only the requester can `/withdraw`.
- `GET /workflows/{workflowId}/reviews` (`workflows:read`) lists up to 50 reviews, newest first, each with `current` (it covers the draft as stored now), and `requires_review`.
- A workspace runtime setting `publish_requires_review` (0 or 1, default 0, env `RELAY_PUBLISH_REQUIRES_REVIEW`, security section) makes `POST /workflows/{workflowId}/publish` answer 409 `review_required` unless an approved review covers the exact draft being published. Git deploys are held like any publish; rollback is not. With the flag off nothing asks, and the setting can't be turned on (400).
- Requests, decisions and withdrawals are audited on the workflow in the same transaction. Migration 0099 adds `workflow_reviews`: one open request per workflow, a CHECK that a decider differs from the requester, no delete grant, workspace RLS. Under `graded` the routes don't exist and the graded OpenAPI document is unchanged.

### REQ-591 Draft review and approve-to-publish, part two (v2 Should, G14, size S)

Builds on part one. Decision D-1704. The soft lock (REQ-330) and the comment and stale display (REQ-331, the publish dialog) are the console's.

- Approve answers 403 when the decider created or edited the workflow's draft since it was last published or rolled back: through a session, through an API key whose creator is the decider, or as the last writer of a builder draft that a commit brought in. The audit trail is the record, ordered by event id; edits with the demo token name no person and don't count. Request-changes stays open to them.
- `POST /workflows/{workflowId}/reviews/{reviewId}/comments` (`workflows:write`, signed-in member) adds a comment of 1 to 2,000 characters, optionally on a `node_id` that the stored draft has (else 400). A review holds at most 500 comments (400 past that). A key or the demo token gets 403; an unknown review 404.
- `GET` on the same path (`workflows:read`) lists them oldest first. Each comment is audited as `review_commented` without its text.
- Migration 0103 adds `workflow_review_comments` (composite key to the review and its workspace, never updated or deleted, workspace RLS); migration 0104 adds a partial index on `audit_events` for workflow edits and publishes.

### REQ-590 Environments and promotion, part one (v2 Should, G14, size M)

Depends on REQ-220 and REQ-221. Decision D-1700. Each deployment serves one workspace (D1), so environments are deployments: a version moves between them as a bundle, not through a shared database. Part two previews and publishes the bundle on the target.

- With the production profile, `RELAY_ENVIRONMENT` (`dev`, `staging` or `prod`) names the deployment's place on the release path. Any other value fails startup naming the variable; under graded the value is checked, then ignored.
- With `RELAY_PROMOTIONS` on (production only, off by default), `GET /environment` (`workflows:read`) answers `{"environment": ...}`, null when unset.
- `POST /workflows/{workflowId}/versions/{version}/export` (`workflows:read`) answers a `relay.promotion/1` bundle: the source environment, workflow, version, time and exporter; the version's definition without the trigger's webhook `secret`; the sha256 of that definition as canonical JSON; and the secret and connection names it references, the trigger's `signing_secret` name included.
- A credential held as a value is refused with 422 `promotion_refused`, each place in `details` by path, without the value: a credential header (as REQ-045 matches it) at any depth of a node's params, an agent tool's request headers included, that is not a `$secret` or `$connection` reference; a credential-named query key with a fixed value in a `query` map or a url (a template filled from run data passes); and userinfo in a url. Other literals, such as a password in a request body or code, travel as the version history shows them. An unknown workflow or version is 404, and no `RELAY_ENVIRONMENT` is 409 `environment_not_set`.
- Each export is audited as `promotion_exported` on the workflow with the version, environment and hash. Under graded, or without the flag, the routes don't exist and the graded OpenAPI document is unchanged.

### REQ-590 Environments and promotion, part two (v2 Should, G14, size M)

Decision D-1701. The target deployment previews a part-one bundle and publishes it as its own next version.

- `POST /workflows/{workflowId}/promotions/preview` (`workflows:publish`) takes `{"bundle": ...}` and writes nothing. It answers the source and target environments, the version serving here (null for a new workflow), the structural diff from that version to the bundle (a new workflow diffs from an empty one; the target's webhook secret never shows as a change), each secret and connection name the definition references (read from the definition, which the hash covers, not from the bundle's `needs`) with whether this deployment has it, whether the workflow is managed in Git here, whether a webhook secret must be sent, and `ready` (every name present and not managed in Git). An update's diff keeps the target's `redaction` when the bundle has none, as publish does.
- `POST /workflows/{workflowId}/promotions/publish` (`workflows:publish`) takes `{"bundle": ..., "expected_version": n | null, "webhook_secret"?: ...}`. The caller must also be able to decide approvals on the workflow, else 403 `forbidden` and a security event. In one transaction it creates the workflow or replaces its draft and publishes through the normal publish checks, and answers the published workflow.
- Both refuse, without writes: a bundle for another workflow (400 `invalid_request`); a definition whose sha256 doesn't match the bundle's, a bundle from the same or a later environment than this one (dev, then staging, then prod), or a credential held as a value (422 `promotion_refused`, each place in `details`); no `RELAY_ENVIRONMENT` (409 `environment_not_set`). Publish also refuses a secret or connection name missing here (422 `promotion_refused`, each name in `details`), a serving version other than `expected_version` (409 `workflow_changed`), a new webhook workflow without `webhook_secret` (400 `invalid_request` on `body.webhook_secret`) and a workflow managed in Git (409 `workflow_managed_in_git`, even with a `Relay-Git-Commit` header: a promotion is never a Git deploy).
- An update keeps the target's stored webhook secret unless `webhook_secret` replaces it. Each publish is audited as `promotion_published` with the source and target environments, source version, exporter, hash and new version, next to the usual `created` or `updated` and `published` rows.

### REQ-381 Publish requests (v2 Could, G14, size M)

Covered by REQ-591 with REQ-221 and REQ-212's validate route, closed with D-1800. The worst-case estimate in the request is REQ-373's, shown in the publish dialog.

- With `publish_requires_review` on, an editor's publish is held (`review_required`) and the editor asks for a review of the stored draft (REQ-591). The reviewer reads the structural diff from the last published version to the draft (`GET /workflows/{id}/diff?from={n}&to=draft`) and publish's checks on it (`POST /workflows/validate`), then approves; the requester can't approve their own request, and nothing of this touches the run approvals tables.

### REQ-346 Example workflows loader (v2 Could, G14, size S)

Depends on REQ-341. Decision D-1801. Never in the graded profile (B5).

- With the production profile and `RELAY_EXAMPLES` on (off by default, forced off under graded), `POST /examples` (`workflows:write`) instantiates the showcase templates `wf_refund_once`, `wf_triage_guarded` and `wf_incident_rollback` as drafts with ids `example_<template>` (`_2` and on when another workspace holds that id) and tags each one as an example. A webhook example gets a random secret, shown once in the answer. A template already loaded in the workspace is listed in `skipped`, and one this deployment doesn't serve (a flag it needs is off) in `unavailable`. `RELAY_EXAMPLES` without `RELAY_TEMPLATES` fails startup.
- `GET /examples` (`workflows:read`) lists the tagged examples, oldest first, with name and status.
- `DELETE /examples` (`workflows:publish`) removes, in one call, every example that is still the untouched draft it was loaded as, with its cascaded child rows, and audits each as `deleted`. An example that was published (or has a version), has a run, or whose definition or builder draft changed is kept and listed with `published`, `has_runs` or `edited`; one someone attached settings to (grants, approval or retry policies, a Git link, schedules, comments, reviews, webhook endpoints, budgets) is kept as `configured`. A workflow that isn't a tagged `example_` draft of the caller's workspace is never deleted. Each removal commits on its own, so a call that fails part way can be repeated.
- Migration 0114 adds `workflow_examples` (one row per template and workspace, workspace RLS, api SELECT and INSERT only) and `relay_remove_example(workflow_id)`, an owner function the api may execute, which takes the workspace from the transaction's `relay.workspace_id`, never from an argument; the api role keeps no DELETE on workflows.
- Console (D-1816): with the flag on, the signed-in workflows list tags each example row "Example". For an editor and up it offers "Load examples", which says how many loaded, which were already there or aren't available, and shows each webhook secret once with a copy button, and "Remove untouched examples" behind a confirm, which names what it removed and why it kept the rest (published, has runs, edited, settings added). A viewer or approver sees the tags only; without the flag, or on a token tab, the page asks nothing about examples.

### REQ-345 Workspace templates, part one (v2 Could, G14, size S)

Depends on REQ-341. Decision D-1802. Part two lists workspace templates in the gallery and instantiates them; the Save as template dialog is the console's.

- With the production profile and `RELAY_WORKSPACE_TEMPLATES` on (off by default, forced off under graded; it needs `RELAY_TEMPLATES`, else startup fails), `POST /workflows/{workflowId}/template-preview` (`workflows:write`, since it runs up to 5 simulations) answers the manifest the workflow would be saved as, writing nothing:
  - the trigger secret, credential headers, any value sent under a credential-looking name (auth, token, key, secret, password, session, cookie, signature) in a `headers`, `header`, `query` or `path` group, the value of any URL query parameter named that way and a URL's userinfo become `[Redacted]`, and each becomes a template field to fill in; a `$secret` or `$connection` reference is a name and stays;
  - up to 5 trigger samples become template samples named `Sample N`, every string leaf replaced by a placeholder of the same shape (email, date, URL, text) unless the stripped definition itself spells that string; keys, numbers and booleans stay; each is re-run in the simulator for its `expected_status` and `sends`, and one that can't run is listed in `left_out`;
  - `changes` lists every stripped secret and replaced string by pointer, and `preview_sha256` is the manifest's hash.
- A workflow with no runnable trigger sample answers 409 `template_needs_sample`. A busy simulator (429) or one that fails unexpectedly answers that error instead of leaving the sample out.
- `POST /workspace-templates` (`workflows:write`) builds the preview again and stores it only when its hash equals the `preview_sha256` sent (else 409 `template_preview_stale`). A built-in or taken id answers 409 `template_exists`; past 100 per workspace, 409 `template_limit_reached`. The save is audited as `template_saved` with counts only.
- `GET /workspace-templates`, `GET /workspace-templates/{templateId}` (`workflows:read`) and `DELETE /workspace-templates/{templateId}` (`workflows:write`, audited) list, read and remove them.
- Migration 0117 adds `workspace_templates` (workspace RLS, api SELECT, INSERT and DELETE, the source workflow as a plain id); the api caps a manifest at 256 KiB of JSON.
- Console (D-1854): with the flag on, a workflow's page shows "Save as template…" to editors, admins and owners only. The dialog asks for a template id (suggested from the workflow id, checked against the id pattern before any call) and an optional name, then shows the preview: each stripped secret by pointer, each sample with how many values were replaced and its expected status, and what was left out and why. Save sends the previewed `preview_sha256`; a stale preview returns to the first step and asks for a new one, a taken id is a field error, and no runnable sample or the workspace limit is a plain message. On success the dialog closes and a status line names the saved template.

### REQ-345 Workspace templates, part two: the gallery (v2 Could, G14, size S)

Depends on REQ-345 part one. Decision D-1803. The console's gallery card and Save as template dialog are the console's.

- With `RELAY_WORKSPACE_TEMPLATES` on, `GET /templates` lists the checked-in templates in id order, then the caller's workspace templates in id order, each marked `source: "workspace"`; `q`, `trigger` and `uses` filter both. Another workspace's templates are never listed or served.
- `GET /templates/{templateId}`, `/thumbnail`, `/simulate` and `/instantiate` serve a workspace template as they serve a checked-in one. Its thumbnail is drawn from its definition on request, with the same renderer the build uses for checked-in ones.
- A checked-in id wins: if a deploy ships an id a workspace already saved, the gallery lists and serves the checked-in template only.
- Instantiate treats any string that holds `[Redacted]` as a value to fill, not only one that is exactly the marker. A partly masked URL is filled by sending the whole new string for its pointer; a value that still holds the marker is refused as missing.
- With the flag off, the gallery is the checked-in set, even if rows exist.
- Console (D-1856): the gallery shows saved templates in their own "Saved in this workspace" group after the showcases, and their cards say they were saved with secrets stripped and samples anonymised instead of claiming the repo's sample tests. The use form prefills a partly masked string and refuses it while it still holds `[Redacted]`; a whole stripped value that isn't a header is a hidden value with no stored-secret choice.

## v2 G14 failed-run recovery

### REQ-580 Recovery ADR and invariants (v2 Must, G14)
- [ADR-0009](../docs/adr/0009-failed-run-recovery.md) (D-643) defines carried rows, contiguous `step_seq` and cap accounting, which approval is re-asked, when uncertain dispatch makes recovery ineligible, and how snapshots, secret version pins and REQ-223b claims apply.
- The ADR preserves the graded run states, `{run_id}:{step_seq}` keys across attempts, approvals bound to `(run_id, node_id, gate step_seq)`, the D-037 lock order and the D-022 dispatch and result checkpoints.
- The failure-mode table records the required outcomes for an API process killed during recovery, concurrent operators and recovery of a recovered run. Cold review the ADR and the REQ-581 criteria before starting implementation.

### REQ-581 Recover a failed run (v2 Must, G14, size L)

[ADR-0009](../docs/adr/0009-failed-run-recovery.md) and D-686 govern this requirement. Production admission uses the API-only `RELAY_RECOVERY` flag, off by default. The graded OpenAPI remains byte-identical.

- Under `RELAY_PROFILE=production` with recovery enabled, `POST /runs/{runId}/recover` takes a strict Zod-validated body of `{"confirm": true}` and requires `runs:trigger` on the source workflow. Missing or invalid confirmation is 400, insufficient permission is 403, and a missing or cross-workspace source is 404. An eligible source is `failed`, belongs to a still-published workflow and has a consistent, closed failed step boundary. An ineligible source is 409 with a reason and no writes. A successful creation answers 202 with the child id, queued status and `recovery_of`. The graded route is absent and REQ-230 re-run keeps its existing behavior.
- `GET /runs/{runId}/recover` uses the same profile, recovery flag, workspace and permission checks as POST. For an authorized source it returns 200 with a Zod-validated plan whose `outcome` is `eligible`, `ineligible` or `existing_child`. An eligible plan includes `restart` (`node_id`, `step_seq` in the source), `carried_step_count`, `skipped_effects` (carried sensitive occurrences by node and sequence), `gate` (the source node and sequence plus `reask` or `restart`, or null), and `remaining_steps` after the required new occurrences. For a failed re-ask, also include `continuation_node_id`, the saved target after its approval. An ineligible plan includes a machine-readable `reason`, including `queue_full` if capacity is the refusal. An existing-child plan includes the same child fields as a confirmed retry. GET uses the POST planning rules and committed evidence, writes nothing, and returns `Cache-Control: no-store`. POST rechecks the plan and all admission conditions at confirmation.
- The child preserves the source input, exact definition snapshot, recorded workflow version and secret pins, including after republish or secret rotation. There are no version or input overrides. A missing required pin makes the source ineligible. A revoked or missing pinned version fails before sending on that step. The child records `failed_run_recovery` plus the features it otherwise requires. A worker missing any required feature skips it on claim and reclaim. Admission uses the REQ-223b presence guard.
- The child's trace identifies each carried successful row and its origin, and its worker sees the carried outputs in sequence order. The child starts with the contiguous prefix `1..N`, including each loop occurrence, and `steps_executed = N`. It writes no copy of the failed occurrence and starts new work at N+1. Completed effects, waits and gates in the prefix are never executed from the carried rows. The cap counts each carried or new occurrence once, including a fresh gate. Retries and resumes keep the same sequence. Refuse a recovery whose mandatory restart work cannot fit the effective cap. Preserve committed AI token usage.
- If the restart occurrence is an approval, it supplies the fresh gate and uses one step slot. Otherwise scan the whole successful prefix for the latest preceding gate and re-ask it only if it was approved and either follows the last sensitive occurrence or there is no sensitive occurrence in the prefix. Refuse a sensitive restart without an eligible gate. Carried approvals never authorize a child effect. For a re-ask, use the exact selected occurrence's recorded message as literal text and refuse recovery if it is unavailable. Preserve that message on carried gate history and with the saved continuation so a failed re-ask can be retried after worker loss or ancestor retention. Every new approval is pending and bound to the child id, gate node and new sequence. Approval of a re-ask resumes at the saved restart point. An ordinary restarted gate and later gates follow the frozen graph. Rejecting or cancelling ends the child.
- Refuse a failed occurrence whose effect may have landed, unless it is checked first (REQ-481 part two, ADR-0011). A persisted dispatch key requires durable proof of no effect covering every possible send across all attempts and lease holders, including reclaims that reuse an attempt number. Legacy records without complete proof stay ineligible. A later pre-send failure proves only that the replacement worker did not send on that execution. An eligible new side effect uses the child's `{run_id}:{step_seq}` across every attempt and commits the dispatch and result checkpoints separately. Neither a carried effect nor the original failed dispatch key is sent again by recovery.
- In the creation transaction, set the child's `runs.triggered_by_user_id` from the authenticated recovering operator for a session, following REQ-214. Leave it null for an authorized non-user credential. Record the creating actor and source in the audit event. When `RELAY_NO_SELF_APPROVAL` is enabled, the signed-in operator who created the child receives 403 `forbidden` when deciding its fresh gate.
- Resolve the existing recovery record under the source lock before checking current publication status or queue depth. An authorized retry after commit or a concurrent confirmed request returns 200 with the same child id, its current status and `recovery_of`, with no duplicate job or audit. If the child has been purged while the source remains, refuse a second creation.
- For a new eligible child, apply the workspace's REQ-261 queue admission check before writing anything. At `RELAY_MAX_READY_JOBS`, return 503 `queue_full` with `Retry-After: 30` and create no child, carried rows, continuation, recovery record, job or audit event. Count the refusal under `relay_queue_full_total{trigger_type="recovery"}`. Use a workspace-scoped `status = 'published'` predicate and `FOR SHARE` on the child insert's workflow query, holding the workflow row lock through commit. If that query finds no published row, return 409 without recovery writes. The child still uses the source's recorded workflow version.
- Commit the child, prefix, continuation, unique source recovery record, ready job and audit event together. Copy the prefix through the ADR-0009 workspace-checked operation under the production API role. A process killed before commit leaves none of these records. Recovery of a failed child carries its materialized history once, retains origin, and rechecks eligibility at the new boundary even if an ancestor was purged.
- Implementation tests name `REQ-581` and cover preview and confirmation, admission and graded isolation, carried outputs and cap accounting, approval and dispatch safety, snapshots and pins, claims, and concurrent and chained recovery. The process-kill drill checks both sides of commit.

#### Acceptance cases

- `REQ-581: re-asks the selected gate with its original recorded prompt`. An order lookup yields order A, the operator approves a refund prompt naming A, and a later loop visit to the same lookup node yields order B or omits the field used in the prompt. An ordinary step then fails before any sensitive step consumes the approval. The child carries both lookup outputs and parks at a new child-bound gate with the recorded prompt for A. If that re-ask itself fails, recovery retries it with the same prompt and saved continuation, even after the original ancestor is purged.
- `REQ-581: retries a failed approval occurrence without re-asking an earlier gate`. With `G1 → G2 → refund` and `max_steps: 3`, G1 succeeds and G2 fails at the reclaim cap while resuming. The child carries G1 at sequence 1, asks only G2 at sequence 2 with a fresh child-bound approval, and executes the refund at sequence 3 after G2 is approved.
- `REQ-581: child creation respects a concurrent edit that moves the workflow to draft`. With live editing off, hold the edit open after changing the publication status and start recovery. Commit the edit before child creation can lock the workflow row. Recovery returns 409 and leaves no child, carried rows, continuation, recovery record, job or audit event. A confirmed retry for a source with an existing child returns 200 with that child after the workflow becomes draft.
- `REQ-581: previews recovery from committed evidence without creating a child`. With the same failed trace, preview a source lacking proof for an earlier possible send and a source with complete durable proof. The first preview reports a refusal and the second identifies the restart, carried effects, gate and remaining budget. Neither preview writes the child or related records. If the eligible workflow becomes draft after preview, confirmation returns 409 without writes. Verify the preview also enforces the recovery route's permission, workspace and production restrictions.
- `REQ-581: a reclaim's pre-send failure leaves the earlier dispatch outcome unknown`. A worker sends after committing `dispatching` and loses its lease before committing the result. A replacement reclaims the same numbered attempt and fails before sending. Confirmed recovery returns 409 and creates no child or ready job.
- `REQ-581: the recovering operator cannot approve the child's fresh gate`. Operator A started the source. Signed-in operator B, who has both trigger and approval permission, recovers it with `RELAY_NO_SELF_APPROVAL` enabled. The child records B as starter. B's approval returns 403 `forbidden` and leaves the gate pending and job parked. A different authorized approver can approve it.
- `REQ-581: re-asks an unconsumed gate before retrying an ordinary step`. An approved gate is followed by a successful ordinary step, then a failed ordinary step before a sensitive step. The child carries both successful rows, parks at a fresh gate at sequence 3, and after approval retries the failed node at sequence 4. The sensitive step can then use the fresh approval.
- `REQ-581: copies a nonempty prefix under the production API role`. Run recovery through an API connection logged in as a member of `relay_api`. Verify the carried rows and ready job commit together. Verify the operation rejects a source or child outside the transaction workspace and an unrelated destination, and that direct `steps` inserts remain denied.
- `REQ-581: queue admission refuses a new child and returns an existing child at capacity`. At the due-ready cap, an eligible source without a child returns 503 `queue_full` with `Retry-After: 30` and leaves all recovery records and the queue unchanged. A confirmed retry of a different source with an existing child returns 200 with that child without reading queue depth or adding a job or audit event.

### REQ-585 Recovery showcase (v2 Must, G14)
The chaos demo's refund run fails after the refund, while the email provider is down. The visitor opens the recovery preview and presses Recover. They see the refund carried (sent once, on the ledger) and the email sent once. Built in parts on the hosted trial (REQ-486) and the chaos demo (REQ-490).

Part one (D-1602, D-1603) lets a visitor recover their own runs:
- With `RELAY_HOSTED_DEMO` and `RELAY_RECOVERY` both on, `GET /demo/runs/{runId}/recover` returns the platform's recovery plan (REQ-581) and impact lists (REQ-582) for one of the visitor's runs.
- `POST /demo/runs/{runId}/recover` with `{"confirm": true}` recovers it through the same service, recorded as the system with the request id. The answers are the platform route's: 202 with the new child, 200 with an existing one, 409 with the refusal reason, 400 for a missing confirmation.
- The child is linked to the visitor in `demo_runs`, once, however many times the request is retried. The visitor can then read it on `/demo/runs` and `/demo/runs/{id}`, and the trial sweep ends it with the visitor.
- Another visitor's run, or a missing one, answers the same 404 as the other trial routes. A lapsed token answers 401.
- A new child counts as one of the visitor's starts for the hourly limit (429 `rate_limited`) and against the trial's pool of queued and running runs (503 `queue_full` with `Retry-After: 60`); either refusal creates no child. An existing child and a refusal answer as the platform route does, whatever the limits.
- Without `RELAY_RECOVERY`, the routes don't exist and both answer 404 before reading a body.
- `GET /demo/runs/{runId}` answers in the production run shape, so a recovered child's carried steps keep `carried_from`. The graded OpenAPI document is unchanged.

Part two (D-1604, D-1605) lets the email outage leave proof that nothing was sent:
- A side-effect send whose connection was never made (the port refused it, or the name did not resolve, `ECONNREFUSED`, `ENOTFOUND` or `EAI_AGAIN`) still fails `upstream_network`, transient, and is retried as before. It adds no send record and counts as proof of no effect for that attempt (ADR-0009), on every node that sends through the HTTP client.
- A dropped connection, a reset, an unreachable route, a TLS failure or a timeout is not proof. With several addresses, every one must have refused.
- The proof follows the existing rules: it holds only for a fresh dispatch (never after a reclaim), and an earlier attempt that may have sent keeps the step's outcome unknown, so recovery still refuses it.
- A vendor step with no idempotency key (REQ-487) retries a never-made connection too, since nothing was posted.
- `NOTIFY_EMAIL_URL` sends `notify` email to another host than `MOCK_WORLD_URL`, with the same wire body, and joins the SSRF allowlist. Unset, email goes to the mock world as before; graded leaves it unset.

Part three (D-1606) gives the chaos demo an email outage switch:
- With `RELAY_DEMO_EMAIL_PORT` set, the chaos controller runs a relay that passes `POST /email/send` to the mock world and answers 404 to anything else. Every answer closes its connection. The demo overlay points the workers' `NOTIFY_EMAIL_URL` at it.
- `POST /chaos/demo/email-outage` with a live visitor token closes the relay's port for `RELAY_DEMO_EMAIL_OUTAGE_MS` (45 s in the demo), so new connections are refused, and answers 202 with `email_down_until`. A send already in flight finishes. After the outage the relay listens on the same port again.
- One outage a minute across every visitor: another start within 60 s answers 429 `too_soon` with `Retry-After`. Without a token, or with a lapsed one, 401; without a relay the route answers 404.
- `GET /chaos/demo/stats` adds `email_down_until` (null while email is up) when the relay runs.
- Demo workers retry twice, so an email step fails inside one outage instead of waiting it out.

Part four (D-1607) keeps the refund showcase working on a long-lived demo:
- The mock world refunds each seeded order once (a second refund answers 409), and `pack/` can't change. With `RELAY_DEMO_ORDER_RESET` on, the chaos controller checks every 3 s (from part seven; it was 30 s) and calls the mock world's `POST /admin/reset` only when a seeded order is refunded (any one, since part six) and no demo run is `queued`, `running` or `waiting_approval`.
- The check and the reset run inside one transaction holding `LOCK TABLE runs IN SHARE MODE`, so no run or recovered child can be created between them. The lock waits at most 1 s. The ledger is read once more under the lock, so the counters miss no entry, and a reset whose answer is lost counts once the emptied ledger shows it landed.
- `GET /chaos/demo/stats` adds `orders_resetting`, true while a seeded order is refunded and the reset waits for a quiet moment. The counters keep their totals across a reset, and the demo latency is set again.
- Never a reset while any demo run is live.

Part five (D-1608) puts it on the Try page:
- A failed run on `#/try` shows "Recover this run" with the same plan the console's Recover dialog shows (restart step, carried, runs again, gates asked again, blocked). Recover is offered only for an eligible plan with nothing blocked, and opens the new run. An already recovered run offers to open its child, and focus moves to the opened run. The trial's hourly limit, a busy pool and a refusal are said in words. A trial without recovery shows no Recover section, and Recover waits while the demo resets its orders.
- Where the chaos demo has the email switch, an "Email outage" panel takes email down for 45 s and says until when; a second press within the minute is explained.
- While `orders_resetting` is true the page says the demo is resetting its sample orders and the Start buttons wait, so a visitor never meets a refund's 409.

Part six (D-1609) gives the trial a refund workflow that runs on the mock model (retired by REQ-509 part two, D-1712, which seeds the template itself on the scripted model):
- With `RELAY_SEED_DEMO=true`, under any profile, `migrate` also publishes `wf_refund_once_demo`, named "Refund once (demo, rule-based check)". It is the `wf_refund_once` template's steps after the policy check, with the AI check replaced by a condition (`days_since_delivery` under 31), a manual trigger and no AI tokens. Without `RELAY_SEED_DEMO=true` it is not seeded, so graded's seeds are the pack's four.
- The chaos demo lists it first on the Try page, with a sample input on seeded order `ord_2001`. Since every visitor refunds that same order, the quiet-moment reset (part four) now fires once any seeded order is refunded, not only once all three are.

Part seven (D-1710) fixes what the end-to-end drill found:
- The demo overlay turns on `RELAY_RECOVERY` for the api, so Recover shows on the Try page.
- The quiet-moment reset learns that an order was refunded from the mock world's ledger (`GET /admin/ledger`, a carried-out `order.refund` of a seeded order), which skips the demo latency, and checks every 3 s, reading only the entries after the last one it saw. While a demo run is live it checks with a plain read and doesn't ask for the lock. A visitor who starts the showcase a few seconds after another's refund sees the resetting notice instead of a 409.

Part eight (D-1932) stops a parked run from holding Recover back, found on the hosted trial:
- The reset waits only for `queued` and `running` runs. A run waiting for an approval no longer holds it, so a visitor with a held triage run can still Recover and Start while another's refund waits for its reset.
- An approved run moves on only through a claim, which sets it `running` and so waits for a reset in progress, like a new run does.

### REQ-509 Showcase mock worlds on the demo instance (v2 Must, G12)
The public demo (REQ-486) runs all three showcases (REQ-507) against mock services, so a visitor can start each one, approve it as the demo approver, and see the result, and the chaos panel works on any of them. Demo overlay only; graded, the core compose and `pack/` are unchanged.

Part one (D-1711), a scripted demo model:
- With `RELAY_DEMO_MODEL_PORT` set, the chaos controller serves `POST /v1/chat/completions`. It answers an `ai` step of a showcase template (a `templates/*/manifest.json` with a `showcase` block) with the template's own sample answer, chosen by matching the resolved prompt to the step's prompt and the quoted `trigger.body` values to a sample's.
- A prompt that matches no showcase step, matches no sample, or fits samples with different answers gets a 422, so the step fails. Nothing is guessed. The injection sample has no answer, so the input guard holds it.
- Demo workers call it as `relay-demo-scripted`. Graded compose and the hosted deploy templates never name it.

Part two (D-1712), the showcases as their templates define them:
- With `RELAY_SEED_DEMO=showcase` (any profile; it seeds the pack's workflows as `true` does), `migrate` publishes `wf_refund_once` and `wf_triage_guarded` from `templates/`, unchanged except for a fresh random webhook secret in place of the template's redacted one, and validated with the input guard allowed. The rule-based copy from REQ-585 part six is no longer seeded or listed. `true` never seeds them, and only `compose.demo.yaml` sets `showcase`.
- The demo api turns on `RELAY_AI_INPUT_GUARD` and lists the two showcases first; the pack's `wf_support_triage` is no longer offered, since the scripted model has no answers for it.
- On `#/try` a showcase says its AI steps run on a scripted demo model that only answers the sample inputs, and offers one named sample per distinct input in its template (including "Try an injection") to fill the input; an edited input shows as the visitor's own.

Part three (D-1713), the incident showcase on a mock GitHub:
- The chaos controller serves a mock GitHub on `RELAY_DEMO_GITHUB_PORT` (9213 in the demo, 0 by default), reached as `mock-github`. It answers a showcase's `api.github.com` call with that template's own sample status and body, only for a request whose trigger-decided body fields equal a sample's, and only with `Authorization: Bearer <RELAY_DEMO_GITHUB_TOKEN>` (401 otherwise). Any other request gets a 422 (404 for a call no showcase makes), which fails the step.
- `migrate` also seeds `wf_incident_rollback`, with every `https://api.github.com` URL moved to `http://mock-github:9213` and nothing else changed; its `GITHUB_TOKEN` reference stays a secrets-store reference.
- A new operator tool, `secret-put --name NAME [--if-absent]`, stores a secret from `RELAY_SECRET_VALUE[_FILE]` with the api's KEK, audited as the system on the cli channel, printing no value. The demo runs it once before the api starts to store `GITHUB_TOKEN`.
- The demo api and workers turn on `RELAY_SECRETS` with one KEK, the workers' SSRF allowlist names only `mock-github:9213`, and the api lists the incident showcase third. Core compose and the hosted deploy templates never name the mock.
- The "GitHub refuses the revert" sample gets its own input (`last_pr` 790), since a request can't tell it from "Rollback approved" otherwise.

### REQ-574 Showcase mock worlds that survive a restart (v2 Should, G12)
Extends REQ-509. Decision D-1717. The pack's mock world stays as provided, so the showcase mock in scope is the one Relay serves itself: the demo's mock GitHub. The refund and triage showcases call the pack's mock world, and the email relay only forwards to it.

- With `RELAY_DEMO_GITHUB_PORT` set, the chaos controller keeps the mock GitHub's ledger in Postgres, in `demo_mock.github_calls`, which it creates at start in its own schema; no Relay migration knows it. Each answered request leaves one row: the idempotency key, method, path, a hash of the request, status, body, sample and time.
- A request with an `Idempotency-Key` stores its answer and reserves the key in one statement. The first request is answered. A repeat with the same key and the same request (field order aside) gets the stored status and body with `Idempotent-Replayed: true`, and leaves no row. A repeat with another request gets 422 `idempotency_key_reused`. Fifty concurrent requests with one key, over two connection pools, leave one row and all get the same answer.
- A restart keeps the ledger: an answer stored before it replays after it, and a request whose insert never committed runs once on its retry.
- If the ledger can't be written, the mock answers 503 `ledger_unavailable` and answers nothing, so the step's retry runs the call once. A refused request (no sample, no call, bad token, bad JSON, a key over 255 characters) never reaches the ledger.
- Rows older than 24 hours are pruned at start and every hour. A repeat after that runs again.

### REQ-441 Data and retention admin screen (v2 Must, G9, size S)

Depends on REQ-267 and REQ-432. Decision D-682.

- Settings → Admin → Data and retention shows the workspace's current run retention when the production API enables it. Owners and admins can save 1 to 3650 days or keep finished runs indefinitely. The screen explains that the purge permanently deletes finished runs and their associated data.
- The screen uses Admin's access check on entry and before each write. Other production roles get an access message. Graded shows read-only guidance because its retention routes are disabled. Demo-token navigation and requests are unchanged.
- Owners and admins can erase a finished run by ID or erase finished runs that match a subject through the existing routes. Each submission requires typing `ERASE`. Subject erasure shows the erased, held and live counts and whether more work may remain, with confirmation required again for another batch.
- Show the latest purge pass time and total only if the existing API exposes both. Batch audit events cover batches that deleted runs, so the screen currently omits the pass time and total.

### REQ-582 Recovery preview (v2 Must, G14, size S)

Decision D-1267. Builds on REQ-581's plan and REQ-480's badge, and follows REQ-482's re-run preview.

- `GET /runs/{runId}/recover` adds an optional `impact` object to an eligible plan with four lists, each step with its REQ-480 badge (`support`, `source`, `by`, or null for a step with no side effect) from the source snapshot and the connections' current declarations: `carried` (every prefix step that holds a dispatch key or a carried send; the child never sends it again), `runs_again` (the restart occurrence, under a new key), `gates_asked_again` (the plan's gate) and `blocked` (empty).
- A plan refused with `unknown_dispatch_outcome` adds `impact` with the failed occurrence under `blocked` (`reason: "unknown_dispatch_outcome"`), whatever its badge, because the child's keys are new. Recovery stays refused: `POST` still answers 409 with no child, and no acknowledgement clears it (D-1267). Other refusals carry no `impact`, and the `POST` bodies are unchanged.
- In a signed-in console, a failed run shows Recover when the boot flags report production with `RELAY_RECOVERY` on, so no other profile asks for a plan. The dialog reads the plan when it opens and shows the four lists with each badge. Recover is enabled only for an eligible plan with nothing blocked. A blocked step names the step, says the send may have landed, and says how to resolve it (check the target; finish by hand if it landed, otherwise start a new run) with a link to the check-before-send pattern. An already recovered run links to its child.
- `impact` is optional, so a newer console reads an older api. Graded serves no recovery routes, so its OpenAPI document is unchanged.
- Out of scope, a follow-up for the project owner: clearing a blocked step through an audited acknowledgement or a reconciliation step. That would let a send that may have landed repeat, which weakens ADR-0009's effectively-once guarantee.

## v2 G10 integrations

### REQ-467 Outbound run-event webhooks (v2 Must, G10, size S)

Depends on REQ-237. Decision D-690.

- With production outbound webhooks enabled, endpoints can subscribe to `run.succeeded`, `run.failed`, `run.cancelled` and `run.waiting_approval` alongside `run.queued` and `run.running`. The contract enum defines the accepted values, and the console's outbound webhook create and edit forms expose the same values as checkboxes.
- The existing webhook consumer derives one delivery per matching endpoint and committed run transition in its cursor transaction. Rolled-back transitions produce no delivery. The existing workspace, workflow, enabled and endpoint creation-time filters apply.
- Each delivery uses a stable `webhook-id` for its endpoint and feed event. The existing worker signs and retries deliveries and uses the same ID and stored body on each attempt and on manual redelivery. Receivers can deduplicate repeated sends by that ID.
- The API initializes the webhook cursor before serving requests when outbound webhooks are enabled. Graded OpenAPI and demo-token behaviour are unchanged.
- After a point-in-time restore, an event on the new timeline never takes the `webhook-id` of an event a receiver may have had before the restore, even where it reuses that event's feed position (D-1934). IDs from the first timeline don't change.

### REQ-460 Connections framework (v2 Must, G10, size M, GR)

Depends on REQ-223, REQ-430 and REQ-450. Decisions D-1270 to D-1275. Built in four parts; part one (the model and admin API), part two (references in definitions, pinning on the run and step-time resolution) and part three (the live check and the "used by" list) are below. Part four, the org scope, follows: it needs an org data key.

- The v2 flag `RELAY_CONNECTIONS` (production only, refused under `graded`, off by default) registers `PUT /connections/{name}`, `GET /connections`, `GET /connections/{name}` and `POST /connections/{name}/disable` and `/enable`. It needs `RELAY_SECRETS`: the api refuses to start without it, naming the variable. The routes take `secrets:manage` (admins and owners); no API key can call them. With the flag off the routes aren't there, and the graded route set and `openapi.json` don't change.
- A connection has a name (the secret name pattern), a type, a status (`unchecked`, `ok`, `failing`, `disabled`) and versions. The types are `bearer` (token), `api_key` (header name; key), `basic` (user name without a colon; password) and `hmac` (header name, `sha256` or `sha512`, `hex` or `base64`; secret). Each type's `config` and `secrets` are checked by a strict schema, and a header the transport or the idempotency contract owns (`Host`, `Content-Length`, `Transfer-Encoding`, `Idempotency-Key`) is refused with 400.
- Each version lists 1 to 20 `allowed_origins`, stored as `scheme://host:port` with the host in lowercase and the scheme's port filled in. Anything that isn't a bare http or https origin (a path, a query or fragment, even an empty one, user info, another scheme) is a 400.
- `PUT` adds the next version. `secrets` are sealed with AES-256-GCM under the workspace data key (REQ-223), bound to the workspace, `connection:{name}` and the version, so they never open as a secret, at another name or at another version. A `PUT` without `secrets` keeps the current version's credentials by pointing at the version that sealed them; that needs an earlier version of the same type, else 422 `connection_secrets_required`, with nothing stored. The database refuses a version that borrows credentials from a version of another type.
- Credentials are write-only: no answer, log line or audit row carries one. Answers show type, config, origins, status and each version's `secrets_from_version`.
- A new version resets the status to `unchecked` (a disabled connection stays disabled). Disable sets `disabled`, enable sets `unchecked`; a repeat changes and records nothing. An unknown name is 404.
- Concurrent puts to one name get distinct versions: a write locks the workspace key row, then the connection row.
- Every change is one audit row in the same transaction (area `secrets`, target type `connection`): `connection_version_added` with the version, type, origins and whether the credentials changed, `connection_disabled` and `connection_enabled` with the status before and after.
- Versions are never rewritten or deleted: the api role holds INSERT and SELECT on both tables and only column UPDATEs on the connection row, under the workspace RLS every tenant table has.
- A header credential (a bearer token or an API key) is printable Latin-1 with no control character and no leading or trailing space or tab, else 400: HTTP clients trim outer whitespace and refuse other characters, so what is sent would differ from what was stored.

Part two:

- With `RELAY_CONNECTIONS` on, a definition can name a connection as `{"$connection": "NAME"}`, only as an `http_request` header value and only in a node whose `url` has a literal scheme and host. Anything else holding a `$connection` key (a body, a URL, another node type, a reference with another key or a bad name) fails publish with 422 `invalid_connection_ref` naming its path. With the flag off such an object is ordinary data, as in v1.
- A trigger pins the current version of every connection the definition names into `runs.connection_pins`, in the transaction that inserts the run. A name with no connection, or a disabled one, is 422 `connection_missing` and no run is made. A run that pins any connection needs the engine feature `connection_refs`, so only a worker with connections on claims it, and the api refuses to start with the flag on while a live worker lacks it.
- Just before the call the worker reads the pinned version and the connection's status now, checks that the step goes to the origin its definition names, and that the version's `allowed_origins` hold it, then opens the credentials and sets the header: `Bearer <token>` and `Basic base64(user:password)` only in `Authorization`, an API key only in the header its connection names. The value lives only in the executor's input: `resolved_input`, the trace and the logs keep the reference.
- Step failures, none of which sends anything: disabled now, `connection_disabled`; origin not allowed, `destination_blocked`, checked before any credential opens; no pin, a version no longer stored, a header the type doesn't fill, `connection_unusable`. An `hmac` connection signs the body instead (REQ-465). All are permanent. A KEK outage is a transient `secret_unavailable`, and bytes that don't authenticate a permanent one, as for secrets.
- Recovery (REQ-581) carries the failed run's pins to the child; a run that names a connection but has no pin can't be recovered.

Part three:

- `POST /connections/{name}/check` with `{"url": "..."}` (secrets:manage, no API key) sends one GET to `url` with the current version's credential, rendered as a step would send it. The url's origin must be one the current version allows; a disabled connection, an `hmac` one or a url off its origins is 422 `connection_check_refused` and nothing is sent. An unknown name is 404.
- The call goes through the SSRF guard with no allowlist, so a check reaches only public addresses; it has a 5 s budget, follows no redirect and reads at most 64 KiB of the body, which is never returned, logged or kept.
- A 2xx records `ok`; anything else records `failing` with `last_error` set to `HTTP <status>`, the transport's code (`upstream_timeout`, `upstream_network`, `destination_blocked`, ...) or `credentials_unreadable`. Both set `last_checked_at`. A check that finishes after a new version was stored, or after a disable, records nothing on the connection and says `recorded: false`.
- Every check that gets past the refusals writes one audit row, `connection_checked`, with the version, the origin, the outcome, the response status and the error code; never the credential, the url's path or the body. A refused check sends nothing and writes no row. A check url with user info is a 400.
- `GET /connections/{name}/usage` lists the published workflows whose serving version names the connection in an `http_request` header, by id, at most 200, with `truncated` when there are more.

### REQ-466 OAuth2 connections, part one: client credentials (v2 Must, G10, size M)

Depends on REQ-460 and REQ-465. Decision D-1343. Part two adds the authorization code grant with PKCE and the console consent flow (state and verifier in a short-lived `__Host-` cookie, refresh tokens, revoked consent on the connection) and the refresh-once answer to a 401.

- With `RELAY_CONNECTIONS` on, `PUT /connections/{name}` takes the type `oauth2_client_credentials`. Its `config` is `token_url` (https, or http only to a loopback host), `client_id` (1 to 256 printable ASCII characters, spaces only inside), an optional `scope` (space-separated, at most 1,000 characters), an optional `audience` (at most 500), and `client_auth`: `basic` (the default, RFC 6749 section 2.3.1) or `body`. Its `secrets` are `client_secret`, write-only like every credential. Anything else is a 400.
- The client secret goes only to `token_url`. The access token goes only to the version's `allowed_origins`, and only as `Authorization: Bearer <token>`, as a bearer connection does; in any other header the step fails with `connection_unusable`.
- The worker keeps one access token per connection version, sealed under the workspace data key and bound to the workspace, the name and the version, in `connection_tokens`. A stored token is reused until its refresh time: a minute before it expires, or halfway through its life when it lives two minutes or less, by the database's clock. Otherwise one worker takes a 30-second refresh lease on that row in a single statement, posts `grant_type=client_credentials` (with `scope` and `audience` when set) to `token_url` with no transaction open, then stores the new token and clears the lease in one statement that checks it still holds the lease. A worker that finds the lease held waits up to 5 seconds for the new token, then fails the step as transient `connection_token_failed`, so two workers never ask for a token at once.
- The token call goes through the SSRF guard, with the worker's `HTTP_TIMEOUT_MS` capped at 25 seconds so it ends inside the lease, no redirects and at most 64 KiB read. A 200 JSON answer needs a non-empty `access_token` that is a valid header value and `token_type` `bearer` (any case); `expires_in` (a positive integer of seconds, or a string of digits, at most 30 days) defaults to 3,600. A 5xx, 429, timeout or lost connection is transient `connection_token_failed`; any other answer, a 408 or a redirect included, is permanent `connection_token_failed`, whose message names the status and the answer's `error` code (at most 100 characters) and never its other text. Nothing is sent to the step's own URL until a token is in hand.
- A new version, a disable or a key rotation needs nothing else: the cache is keyed by version, and a disabled connection fails with `connection_disabled` before any token call. No token, client secret or token answer reaches a log line, an audit row, the step's resolved input or its trace.
- `POST /connections/{name}/check` on this type gets a fresh token the same way (not from the cache), then sends its GET with it; a failed token call records `failing` with `last_error` `token: HTTP <status>` for a non-200, or `token: <code>` with the client's code otherwise (`destination_blocked`, `upstream_timeout`, `upstream_network`, `upstream_invalid_response`). The token call and the GET each get the check's own timeout.
- A run that pins an `oauth2_client_credentials` version needs the engine feature `oauth2_connections`, which only workers from this change declare, so an older worker never claims it; with `RELAY_CONNECTIONS` on, the api refuses to start while a live worker lacks it. A recovery child keeps the need of the run it recovers.
- Migration 0066 adds `connection_tokens`; the worker role holds SELECT, INSERT and UPDATE on it, the api role nothing. Graded serves no connection routes, so nothing changes there.

### REQ-466 OAuth2 connections, part two: authorization code with consent (v2 Must, G10, size M)

Depends on REQ-466 part one. Decision D-1345. Part three adds the console's Connect and Disconnect buttons and the one refresh after a 401 from the step's target.

- With `RELAY_CONNECTIONS` on, `PUT /connections/{name}` takes the type `oauth2_authorization_code`: part one's `config` plus `authorize_url` (same URL rules as `token_url`), and `client_secret` in `secrets`. A version holds no token; the person's consent does.
- `POST /connections/{name}/consent` (`secrets:manage`, a signed-in session only, not an API key) needs `RELAY_PUBLIC_URL`, else it answers 503 `consent_unavailable`. It answers 200 with the provider's `authorize_url` carrying `response_type=code`, `client_id`, `redirect_uri` (`{RELAY_PUBLIC_URL}/connections/oauth/callback`), `scope`, `audience`, a random `state` and an S256 PKCE `code_challenge`, and sets a `__Host-relay_oauth_consent` cookie (10 minutes, HttpOnly, Secure, SameSite=Lax) holding the state, the verifier, the connection name and the version consented on, as sign-in does (D-289). A connection of another type, disabled or missing, is refused before anything is set.
- `GET /connections/oauth/callback` needs the same session and permission. Its `state` must equal the cookie's and the cookie must be under 10 minutes old; the version must still be current. It then posts `grant_type=authorization_code` with the code, the `redirect_uri` and the `code_verifier` to `token_url`, through the SSRF guard with no transaction open, with part one's answer rules. It stores the access token and any `refresh_token` sealed in `connection_grants`, one row per connection, replacing an earlier grant, with an audit row `connection_consented` that holds neither. Every outcome redirects to `{RELAY_PUBLIC_URL}/console/#/integrations?connection={name}&consent=granted` or `&consent={reason}` (`consent_state_mismatch`, `consent_denied`, `consent_version_changed`, `consent_exchange_failed`, `consent_unavailable`), clears the cookie, and logs only the reason; the request log drops the callback's query.
- `POST /connections/{name}/disconnect` (`secrets:manage`) drops both tokens and marks the grant `revoked` with reason `disconnected`, audited as `connection_disconnected`; a disabled connection can still be disconnected. Disconnecting a connection with no live grant changes nothing. A `PUT` that changes the type away from `oauth2_authorization_code` drops the tokens the same way in its own write, and its `connection_version_added` audit row says `consent_revoked: true`.
- `GET /connections/{name}` on this type adds `consent`: `none`, `granted` with `granted_at`, or `revoked` with `revoked_at` and a reason (`disconnected`, `invalid_grant`, `expired`). Nothing else about the grant is shown.
- The worker uses the grant's access token until its refresh time (part one's margin). Then one worker takes the grant row's 30-second lease in one statement and posts `grant_type=refresh_token` with the pinned version's client credentials, with no transaction open, and stores the new access token, and the new refresh token when the provider rotates it, fenced on the lease. A new consent clears the lease, so a refresh that raced it stores nothing.
- A step fails permanently with `connection_consent_required` when there is no grant, it is revoked, it has no refresh token once the access token is due, or the pinned version's `client_id` or `token_url` differs from the one consented on. A refresh answered `400 invalid_grant` marks the grant `revoked` with reason `invalid_grant` (fenced on the lease) and fails the same way. Other refresh failures follow part one's transient and permanent rules as `connection_token_failed`.
- `POST /connections/{name}/check` on this type answers 422 `connection_check_refused`: the consent's status is its check (part three keeps it so, D-1347). A run that pins this type needs the engine feature `oauth2_consent`, which part-one workers don't declare, so they never claim it. No token, refresh token, code, verifier or state reaches a log line, an audit row or a step.
- Migration 0067 adds `connection_grants`: the api role holds SELECT, INSERT and UPDATE of every column but the key (consent and disconnect), the worker role SELECT and UPDATE of the token, lease and revocation columns only.

### REQ-466 OAuth2 connections, part three: Connect in the console and one refresh after a 401 (v2 Must, G10, size S)

Depends on REQ-466 part two and REQ-476. Decision D-1347.

- On `#/integrations`, an owner or admin on a signed-in session, with connections Ready, sees a Sign-in connections section: each `oauth2_authorization_code` connection with its consent (Connected, Not connected, Disconnected, Sign-in ran out, Provider ended the sign-in, or Disabled). Anyone else, a token tab, or connections off, sees no section and makes no `/connections` request.
- Connect calls `POST /connections/{name}/consent` and sends the browser to the `authorize_url` it answers. Disconnect asks first, then calls `POST /connections/{name}/disconnect` and reads the list again. A disabled connection has neither button.
- Back from the provider, `#/integrations?connection={name}&consent={outcome}` shows one status sentence for each outcome the callback sends; an unknown outcome shows nothing.
- When a step's target answers 401 and the step sent an OAuth2 access token (either type), the worker makes that stored token due, only while it is still the stored one, gets a token as usual (one refresh among all workers, under the lease), and sends the call once more within the same attempt, with the same idempotency key. A second 401 stands as the step's result. A token another worker already replaced costs no second refresh. A grant with no refresh token is not made due (so a 401 never ends the consent), and a call whose re-resolved token is the one refused is not sent again. Both calls stay in the step's attempts. A 401 to any other connection type is not sent again.
- Nothing new reaches a log line, audit row or step: the worker logs only that it is refreshing and sending once more.

### REQ-476 Integrations catalog page (v2 Must, G10, size S)

Depends on REQ-432 and REQ-460 part one. Decision D-1276.

- A signed-in session has an Integrations item in the main nav that opens `#/integrations`. A token tab has no such item, and the address is not found there, as with every v2 page.
- The page lists every integration Relay ships: inbound webhooks, schedules, outbound webhooks, secrets, connections, API keys, live run updates (the event stream), single sign-on and the AI gateway. Each card has a plain summary, a status and a docs link to its runbook section that opens in a new tab.
- The status comes from the boot flags the shell already reads, so the page makes no request of its own. An integration is Ready when every flag it needs is on; connections need `RELAY_CONNECTIONS` and `RELAY_SECRETS`, and outbound webhooks need `RELAY_WEBHOOKS` and `RELAY_SECRETS`. Otherwise it is Off and says in plain words what an operator turns on. Under the graded profile an integration whose flags graded can't set reads Not in this deployment. Inbound webhooks need no flag and read Ready everywhere. A flag the api doesn't report counts as off. A failed flags read shows the error with a retry, not a status.
- A Ready integration with an Admin page links to it (inbound and outbound webhooks, schedules, secrets, API keys). Connections, the event stream, single sign-on and the AI gateway have no console page yet, so their cards carry only the docs link.
- The Developer view shows the flag names each card needs and the ones still off. The Simple view keeps them behind Technical details (REQ-359).
- Showing which templates need a connection waits on the template manifest (REQ-340).

### REQ-470 MCP client, part one: mcp connections (v2 Must, G10, size S)

Depends on REQ-460. Promoted to Must by REQ-487. Decision D-1462. Part two adds the MCP client and MCP tools on the agent step (REQ-286): each call its own step_seq, an approval for every call to a tool the admin hasn't marked read-only, and unknown or newly unlisted tools failing closed. Part three carries the proofs and docs.

- Behind the production-only `RELAY_MCP_CLIENT` (refused under graded and without `RELAY_CONNECTIONS`), a connection of type `mcp` names an MCP server's Streamable HTTP endpoint (`url`: https, or http on localhost; no credentials, query or fragment), the tools a workflow may call there (`tools`: 1 to 50 distinct names in MCP's tool name alphabet, comma-separated) and the admin's read-only subset (`read_only_tools`, optional, every name also in `tools`). The token is optional (a first version sends `"secrets": {}`) and sealed like every connection credential.
- With the flag off, a put of type `mcp` is refused naming the flag, and every other type still stores.
- The allowed origins must include the server url's own origin, or the put is refused and stores nothing.
- An mcp connection's token is never a header value: an HTTP step that names one is refused, and a connection check of one is refused before anything is sent.
- The database checks accept the new type on both connection tables (migration 0079).

### REQ-470 MCP client, part two (a): the client and the connection check (v2 Must, G10, size S)

Depends on REQ-470 part one. Decision D-1463.

- An MCP client speaks the Streamable HTTP transport, negotiating the protocol version with the server (the 2026-07-28 stateless revision or the earlier `initialize` handshake), and is opened for one operation and closed after it, ending a 2025-11-25 session with a DELETE.
- Every request goes through undici on the SSRF-guarded dispatcher, with one deadline for the whole exchange; a redirect is never followed; each answer is read under a byte cap and the call fails past it, never truncated.
- Failures are typed by the request that broke the exchange: a timeout, 429, 5xx or lost connection is transient; a blocked destination, any other HTTP status, a redirect, an answer past the cap, a JSON-RPC error or an answer that isn't MCP is permanent. The optional GET stream's status never decides it. Messages name the status or a printable, cut error text, never the token or what was sent.
- A tool call sends its arguments and a `_meta` map (the step's key, so a server that dedupes can), and a result the tool marks `isError` comes back as a result, not an exception.
- `POST /connections/{name}/check` on an mcp connection lists the server's tools at the connection's own url with its sealed token: `ok` when every allowlisted tool is listed, otherwise `failing` with `tools not listed: <names>`, `HTTP <status>` or the transport's code. A check at any other url is refused before anything is sent.

### REQ-470 MCP client, part two (b): MCP tools on the agent step (v2 Must, G10, size M, GR)

Depends on REQ-470 part two (a) and REQ-286. Decision D-1464.

- With `RELAY_MCP_CLIENT` on, an agent tool may be `{description, input_schema, mcp: {connection, tool}, approval?}` instead of an HTTP `request`: a literal connection name and the server's tool name (1 to 128 letters, digits, `_`, `-` or `.`). A tool with both `mcp` and `request`, a templated or malformed name, or an unknown key is `invalid_param_type`. With the flag off an MCP tool is `invalid_param_type` naming the flag.
- Publish reads each connection the tools name and refuses, as `invalid_connection_ref`, one that is missing or disabled, isn't type `mcp`, or whose `tools` allowlist lacks the tool.
- A trigger pins every connection an agent's MCP tools name, like header references, and a run with an MCP tool needs the engine feature `mcp_tools`, which a worker declares only with `RELAY_MCP_CLIENT` and `RELAY_CONNECTIONS` on (the worker config refuses the first without the second). With the flag on, the api refuses to start while a live worker lacks the feature.
- Whether a call waits is decided by the worker from the pinned version: a tool in its `read_only_tools` sends at once with no key; any other tool parks its row with no key and a pending approval at its own `step_seq`, whatever the definition's `approval` says and whatever the server's annotations claim. `approval: each_call` adds an approval even to a read-only tool. The approval message names the tool, the connection and the arguments that will be sent; an HTTP agent tool's message also shows only the declared arguments it sends, not extra ones the model wrote.
- At dispatch the worker opens the pinned version and refuses before anything is sent: `connection_disabled` for a disabled connection; `connection_unusable` for no pin, a version no longer stored, another type, or a tool off that version's allowlist; `destination_blocked` when the version's origins don't hold its own server url. The url and token go into the executor's copy of the input only; no stored row, trace or log holds them.
- The call lists the server's tools first and calls the tool only if it is still listed, so a tool the server removed or renamed fails closed as a permanent `upstream_invalid_response`. It goes through the SSRF guard with `HTTP_TIMEOUT_MS` and `UPSTREAM_MAX_RESPONSE_BYTES`, and sends the row's key `{run_id}:{step_seq}` in `_meta` as `relay/idempotency_key` when it has one.
- The row's output is `{status: "tool_result", tool, http_status: null, body: {is_error, content, structured_content?}}`; a result the tool marks `isError` is a result the model sees, not a failed step. The next turn gets it quoted as outside data and cut at 8,000 characters, like an HTTP tool's.

### REQ-470 MCP client, part three: proofs and docs (v2 Must, G10, size S)

Depends on REQ-470 part two (b). Decision D-1465.

- End to end on the production profile against a Streamable HTTP server: the model picks a read-only tool, the worker calls it with the connection's token, and its answer reaches the next turn as outside data; a raw definition with `approval: none` on a tool the server calls read-only still parks, and once approved sends once with `{run_id}:{step_seq}` in `_meta`; reject cancels the run and nothing reaches the server; a tool the server stopped listing fails closed; an answer past `UPSTREAM_MAX_RESPONSE_BYTES` fails the step before the model sees it; publish refuses a tool the connection doesn't allow.
- Lint reports `mcp_approval_ignored` on an MCP tool with `approval: none`, which has no effect; publish still accepts it.
- The re-run preview shows a keyed MCP call as `unknown` (may repeat, not known), whatever the connection declares, as it does every agent tool call.
- The threat model's B10 rows for MCP tools, the SAD, the RUNBOOK and the README's known limitations describe what is built.

### REQ-487 First-party steps, part one: Slack message (v2 Must, G10, size S, GR)

Depends on REQ-460 (connections) and REQ-207 (extension catalog). REQ-487 ships the four first-party steps beside the MCP client: email is REQ-463's `send_email`, OAuth HTTP is REQ-466, and this part adds the Slack message. Part two adds a Google Sheets row on an OAuth2 connection (the Sheets part of REQ-473). Decision D-1535.

- With the extension catalog and `RELAY_CONNECTIONS` on, a `slack_message` step posts `text` to `channel` (and to the thread `thread_ts` when given) through Slack's `chat.postMessage`, as the bot whose token a bearer connection holds. The api leaves the step out of its catalog while `RELAY_CONNECTIONS` is off.
- Its only credential is `auth.authorization`, a `$connection` reference. Publish refuses any other `auth` key, a literal or templated token, and the reference anywhere else, as for `call_operation`.
- The worker opens the connection just before the call and only when the connection allows `https://slack.com`; otherwise the step fails `destination_blocked` and nothing is sent. The stored step input keeps the reference, never the token.
- The step is a side effect: the dispatching checkpoint stores the key `{run_id}:{step_seq}` before the call and the call sends it. Slack keeps no idempotency key, so a step reclaimed after dispatch can post twice; the badge for this step says "May repeat" once REQ-480's badge covers it.
- An empty channel or text, or text over 40,000 characters, fails `invalid_params` before anything is sent. Slack's answer decides the rest: `ok: true` gives the output `{channel, ts, thread_ts?}`; a token Slack refuses fails `connection_unusable`; Slack's `service_unavailable` and `ratelimited` are transient and retried (`internal_error` and `fatal_error` are not, since Slack says part of the call may have gone through); any other refusal fails the step permanently with Slack's error code in the message; an answer without `ok`, or an `ok` answer without the message `ts`, fails `upstream_invalid_response`; a value that renders to an object or a list fails `invalid_params` by name.
- Workers with the extension catalog declare the engine feature `slack_message_step`, so an older worker never claims a run that uses the step.

### REQ-487 First-party steps, part two: Google Sheets row (v2 Must, G10, size S, GR)

Depends on part one and REQ-466 (OAuth2 connections). It is also the append-row piece of REQ-473 (Could), whose find and update rows and Airtable and Notion steps stay open. Decision D-1536.

- With the extension catalog and `RELAY_CONNECTIONS` on, a `sheets_append_row` step appends one row to the tab `sheet` of the spreadsheet `spreadsheet_id` with Sheets' `values.append`. The api leaves the step out of its catalog while `RELAY_CONNECTIONS` is off.
- The row comes from `columns`, keyed by column letter (A to ZZ, 1 to 200 keys); columns left out are empty cells. A whole-value template keeps its type, so a number lands as a number. Publish refuses other keys, an object or list as a literal cell, and an empty `columns`.
- Values are always sent with `valueInputOption=RAW`, so a value that starts with `=` stays text and never becomes a formula.
- Its only credential is `auth.authorization`, a `$connection` reference to an OAuth2 or bearer connection, checked at publish as for `slack_message`. The worker opens it only when the connection allows `https://sheets.googleapis.com`; otherwise the step fails `destination_blocked`, nothing is sent and no token is fetched. The stored step input keeps the reference, never the token.
- A 401 refreshes an OAuth2 token once and sends again with the same step key, as for `http_request` (REQ-466 part three).
- The step is a side effect: the dispatching checkpoint stores `{run_id}:{step_seq}` before the call. Sheets keeps no idempotency key, so a step reclaimed after dispatch can append the row twice.
- A spreadsheet id outside Google's id alphabet, a blank tab name or one past 100 characters or holding a control character, a cell that renders to an object or list, a cell over 50,000 characters, or a row over 1,000,000 characters fails `invalid_params` before anything is sent; a literal id or tab name is checked at publish too. An answer without the updated range fails `upstream_invalid_response`. The output is `{spreadsheet_id, updated_range, updated_rows}`.
- Only a 429 or 503 is retried, for both first-party steps. A timeout, a dropped connection or another 5xx may come after the vendor acted, so it fails the step instead of posting or appending again.
- The idempotency badge shows "May repeat" (vendor Slack or Google Sheets) for both first-party steps, whatever their connection declares, and both count as sends for the `unprotected_send` lint and the builder's check-before-send fix (REQ-481).
- Workers with the extension catalog declare the engine feature `sheets_append_row_step`.

### REQ-473 Sheets, Airtable and Notion steps, part one: Airtable record (v2 Could, G10, size S, GR)

Builds on REQ-487's first-party steps; its Sheets append is REQ-487 part two. Part two adds a Notion page; find and update steps stay open. Decision D-1537.

- With the extension catalog and `RELAY_CONNECTIONS` on, an `airtable_create_record` step creates one record in the table `table` (id or name) of the base `base_id` with Airtable's create records call, sending `typecast: false` so a value that doesn't fit its field fails instead of creating a select option. The api leaves the step out of its catalog while `RELAY_CONNECTIONS` is off.
- The record comes from `fields`, keyed by field name or id (1 to 200 names, each 1 to 255 characters with no control character). A whole-value template keeps its type, so numbers, booleans and lists reach Airtable as they are.
- Its only credential is `auth.authorization`, a `$connection` reference to a bearer connection holding a personal access token, checked at publish as for `slack_message`. The worker opens it only when the connection allows `https://api.airtable.com`; otherwise the step fails `destination_blocked` and nothing is sent. The stored step input keeps the reference, never the token.
- The step is a side effect: the dispatching checkpoint stores `{run_id}:{step_seq}` before the call. Airtable keeps no idempotency key, so a step reclaimed after dispatch can create the record twice; the badge shows "May repeat" (vendor Airtable). Only a 429 or 503 is retried; a timeout, a dropped connection or another 5xx fails the step.
- A base id that isn't `app` and 14 letters or digits, a blank table or one named `.` or `..`, a `fields` that isn't an object or is over 1,000,000 characters of JSON fails `invalid_params` before anything is sent; literal ones are refused at publish. The table name is URL-encoded whole. An answer without the record id or its `createdTime` fails `upstream_invalid_response`. The output is `{record_id, created_time}`.
- Workers with the extension catalog declare the engine feature `airtable_record_step`.

### REQ-473 Sheets, Airtable and Notion steps, part two: Notion page (v2 Could, G10, size S, GR)

Depends on part one. Find and update steps stay open. Decision D-1538.

- With the extension catalog and `RELAY_CONNECTIONS` on, a `notion_create_page` step creates one page in the Notion data source `data_source_id` (a UUID, with or without dashes) with `POST /v1/pages`, pinned to `Notion-Version: 2026-03-11`. The api leaves the step out of its catalog while `RELAY_CONNECTIONS` is off.
- The page comes from `properties`, keyed by property name (1 to 100 names), each holding one type and a plain value: `title` and `rich_text` take text, split into 2,000-character items (never inside a character) up to 100 items; `number` a number; `checkbox` a boolean; `select` and `status` a name; `multi_select` a list of up to 100 names; `date` an ISO 8601 date or date-time; `url` text up to 2,000 characters, `email` and `phone_number` up to 200. An empty value clears the property (`''`, or `[]` for a multi_select). A select or multi_select name with a comma is refused, as Notion refuses it. A property named `__proto__` is sent like any other. Whole-value templates keep their type. Publish refuses an unknown type, a property with no type or two, and an empty `properties`.
- Its only credential is `auth.authorization`, a `$connection` reference to a bearer connection holding an integration token, or an OAuth2 connection, checked at publish as for the other first-party steps. The worker opens it only when the connection allows `https://api.notion.com`; otherwise the step fails `destination_blocked` and nothing is sent. The stored step input keeps the reference, never the token.
- The step is a side effect: the dispatching checkpoint stores `{run_id}:{step_seq}` before the call. Notion keeps no idempotency key, so a step reclaimed after dispatch can create the page twice; the badge shows "May repeat" (vendor Notion). Only a 429 or 503 is retried.
- A data source id that isn't a UUID, a value of the wrong kind for its type, text past the limits, or properties over 450,000 bytes of JSON (Notion refuses requests over 500 KB) fails `invalid_params` before anything is sent; a literal id is refused at publish. An answer without the page id and url fails `upstream_invalid_response`. The output is `{page_id, url}`.
- Workers with the extension catalog declare the engine feature `notion_page_step`.

### REQ-473 Sheets, Airtable and Notion steps, part three: find and update Airtable records (v2 Could, G10, size S, GR)

Depends on part one. Notion and Sheets find and update follow. Decision D-1539.

- With the extension catalog and `RELAY_CONNECTIONS` on, an `airtable_find_records` step lists the records of a table whose fields equal `match` (1 to 10 field names, each equal to text, a number or true/false), at most `limit` (a literal whole number 1 to 100, default 10). It reads one page of up to 100 records and cuts to `limit` only after the exact check, so near misses never use up the limit; `truncated` is true when Airtable has more than that page. It is a read: no step key, retried like any read. The output is `{records: [{id, created_time, fields}], count, truncated}`.
- Airtable narrows the list with a formula built from `match`, values quoted and escaped; every record it returns is then checked for an exact match, so a value that slipped the formula's quoting can only shorten the list. Field names holding a brace or backslash, text with a carriage return, numbers a formula can't hold as written (exponent form), and values that aren't text, a number or true/false are refused before the call, and literal names at publish. An empty field matches `""` or `false`; `false` matches nothing else.
- An `airtable_update_record` step sets `fields` on the record `record_id` (`rec` and 14 letters or digits) with PATCH and `typecast: false`, as a side effect with the dispatching checkpoint and `{run_id}:{step_seq}`. Setting the same values again leaves the same record, so a timeout or 5xx is retried like any send. The badge shows "May repeat" (Airtable). The output is `{record_id}`.
- Both take the credential, base and table rules of part one, are opened only for `https://api.airtable.com`, are left out of the api catalog without `RELAY_CONNECTIONS`, and need the engine feature `airtable_find_update_steps`.

### REQ-473 Sheets, Airtable and Notion steps, part four: query and update Notion pages (v2 Could, G10, size S, GR)

Depends on part two. Decision D-1660.

- With the extension catalog and `RELAY_CONNECTIONS` on, a `notion_query_pages` step lists the pages of the data source `data_source_id` whose properties equal `match`: 1 to 10 property names, each one type (title, rich_text, number, checkbox, select, status, url, email, phone_number) and a plain value. It is a read: no step key, retried like any read. The output is `{pages: [{id, url, created_time, properties}], count, truncated}`, with properties as plain values.
- Notion narrows a full page of 100 with an `and` filter built from `match` (`is_empty` for ""); every page it returns is then checked for an exact match on a property of the named type, and only then cut to `limit` (a literal whole number 1 to 100, default 10). `truncated` is true when Notion has more. Data sources and pages in the trash are skipped. A bad shape, a non-number for number, a non-boolean for checkbox, non-text for the rest and a null that a template rendered (only a literal "" asks for empty) are refused before the call, and the shape and literal limit at publish.
- A `notion_update_page` step sets `properties` on the page `page_id`, in the shorthand of part two, with PATCH, as a side effect with the dispatching checkpoint and `{run_id}:{step_seq}`. Setting the same values again leaves the same page, so a timeout, a 5xx or Notion's 409 edit collision is retried. The badge shows "May repeat" (Notion). The output is `{page_id, url}`.
- Both pin Notion-Version 2026-03-11, take the credential rule of part two, are opened only for `https://api.notion.com`, are left out of the api catalog without `RELAY_CONNECTIONS`, and need the engine feature `notion_query_update_steps`.

### REQ-473 Sheets, Airtable and Notion steps, part five: find and update Google Sheets rows (v2 Could, G10, size S, GR)

Depends on REQ-487 part two. Decision D-1661.

- With the extension catalog and `RELAY_CONNECTIONS` on, a `sheets_find_rows` step reads one block of a tab, rows `first_row` (default 1) to `first_row` + 999 and columns A to `last_column` (default Z), as unformatted values, and lists the rows whose cells equal `match`: 1 to 10 column letters, each text, a number or true/false, compared exactly (a missing cell is ""). It is a read: no step key, retried like any read. The output is `{rows: [{row, values}], count, truncated}`, with `values` keyed by column letter, cut to `limit` (a literal whole number 1 to 100, default 10) after the check; `truncated` is true when more rows matched than `limit` or the tab's grid, read first with one small request, goes on past the block. A `first_row` past the grid lists nothing; a missing tab fails the step.
- A null that a template rendered, a value that isn't text, a number or true/false, a match column past `last_column`, a bad column letter and a bad `first_row` are refused before the call, and literal ones at publish.
- A `sheets_update_row` step sets the cells `columns` (keyed by letter, null or "" clears) in the row `row` (a row number as text, so a find's output fits) with values.batchUpdate, one range per cell and RAW values, as a side effect with the dispatching checkpoint and `{run_id}:{step_seq}`. Cells it doesn't name keep their values. Writing the same values again leaves the same row, so a timeout or 5xx is retried like any send. The badge shows "May repeat" (Google Sheets). The output is `{spreadsheet_id, row, updated_cells}`.
- Both take the spreadsheet, tab and credential rules of REQ-487 part two, are opened only for `https://sheets.googleapis.com`, are left out of the api catalog without `RELAY_CONNECTIONS`, and need the engine feature `sheets_find_update_steps`.

### REQ-475 Retrieval step, part one: pgvector image and knowledge base tables (v2 Could, G10, size S)

Depends on nothing new. Parts two (embeddings and document upload, D-1664) and three (the `retrieve` step, D-1665) build on it; retrieval stays behind a production-only flag, off by default, that arrives with part two. Decisions D-1662 (image and tables) and D-1663 (SQL sign-off).

- Relay's Postgres image is `pgvector/pgvector:0.8.7-pg16`, pinned by digest, in `compose.yaml` and CI; the test harness runs the same tag. The Prism showcase stack (`compose.prism.yaml`) runs no Relay and keeps its Alpine image. The major version stays 16, so existing volumes start unchanged, and core `docker compose up` still reproduces every graded behaviour offline once the image is pulled.
- Migration `0105_knowledge_bases` creates the `vector` extension and three workspace-scoped tables: `knowledge_bases` (name, embedding model), `kb_documents` (title, source, size, chunk count) and `kb_chunks` (text and a 1536-dimension `embedding`, with an HNSW cosine index). A chunk's key names its document's base and workspace, so it can't point at another base. Removing a base or a document removes its chunks.
- On a server without pgvector, with pgvector older than 0.8, or where the migrating role may not create the extension, the migration skips the three tables with a notice that `migrate` prints and every later migration still applies, so the graded profile and plain Postgres keep migrating.
- The api role may add, read and remove bases, documents and chunks, never change one; the worker may only read. Both are held to a workspace by row-level security in the same shape as every other tenant table.
- The repository stores a document with its chunks in the caller's transaction, refuses a vector of the wrong size or with a non-finite value, and returns a base's k nearest chunks by cosine distance, nearest first, with iterative index scans so other bases' chunks crowding the index don't shrink the result (up to pgvector's `hnsw.max_scan_tuples`, 20,000 by default). It refuses a k outside 1 to 100, an empty document and an all-zero vector.
- On a database made under a libc that reported no collation version (a volume from the old Alpine image) and now served by one that reports a version, `migrate` rebuilds the database's indexes once before migrating and records the version (refusing up front, with the commands to run, when its login isn't a superuser), so text indexes built under the old sort order can't miss rows.
- `pnpm db:pitr` takes the Postgres image from the compose `postgres` service and runs recovery with `gosu` on the Debian image (still `su-exec` on Alpine).

### REQ-475 Retrieval step, part two: embeddings and document upload (v2 Could, G10, size M)

Depends on part one. Decision D-1664.

- The v2 flag `RELAY_KNOWLEDGE_BASE` (off by default, refused under `graded`, production only) adds `/knowledge-bases`. The api refuses to start with it on when migration 0105 skipped the tables.
- `EMBEDDINGS_PROVIDER` picks the embedding model: `mock` (the default) works offline, hashing each word into one of 1,536 dimensions so texts sharing words point the same way; `openai` calls any OpenAI-compatible `/v1/embeddings` with `EMBEDDINGS_BASE_URL`, `EMBEDDINGS_MODEL` and `EMBEDDINGS_API_KEY` (or `_FILE`), asking for 1,536 dimensions unless `EMBEDDINGS_SEND_DIMENSIONS=false`, 64 texts per request, each request bounded by `EMBEDDINGS_TIMEOUT_MS`. A reply short of one 1,536-long vector per text is refused whole. Missing or stray variables refuse start while the flag is on.
- `POST /knowledge-bases` makes an empty base (name as for part one) recording the api's model; a taken name is 409 `knowledge_base_exists`, and a workspace keeps at most 50 (409 `knowledge_base_limit_reached`). `GET` lists and reads them; `DELETE /knowledge-bases/{name}` removes one with all its documents and chunks.
- `POST /knowledge-bases/{name}/documents` takes `{title, source?, text}`: plain text up to 1 MiB, not blank, with no NUL or unpaired surrogate. It splits the text into chunks of about 800 tokens (3,200 characters) cut at the strongest break near the end, each starting at most 400 characters before the end of the one before, moved forward to a word start, embeds them outside any transaction within 120 s, then stores the document and every chunk in one transaction (201). A provider error or timeout is 502 `embedding_upstream_failed` and stores nothing; a reply with vectors that can't be stored is the same 502, and the response names only the code and status. A base made with another model is 409 `embedding_model_mismatch`, checked again inside the transaction; a base removed, or removed and made again, while the upload embedded is 404 and stores nothing. A workspace holds at most 50 bases (409 `knowledge_base_limit_reached`), and a body over the upload limit is 413. `EMBEDDINGS_BASE_URL` must be https.
- `GET /knowledge-bases/{name}/documents` lists documents without their text, newest first, at most 200; `DELETE /knowledge-bases/{name}/documents/{id}` removes one and its chunks.
- Readers of workflows (`workflows:read`) read bases and documents; editors (`workflows:write`) make, fill and empty them. Each change is an audit event naming the base and document, never the text.

### REQ-475 Retrieval step, part three: the retrieve step (v2 Could, G10, size M)

Depends on part two. Decision D-1665.

- With `RELAY_KNOWLEDGE_BASE` and `RELAY_EXT_CATALOG` on, the extension catalog lists a `retrieve` step: `knowledge_base` (a literal base name), `query` (templatable text, not blank, at most 8,000 characters once rendered) and `top_k` (1 to 20, 5 when left out). With the flag off the api leaves the type out of publish and `GET /catalog`.
- Publish checks the literal values the same way the step does, and refuses a base the workspace doesn't have with 422 `invalid_knowledge_base`, reading the names before its transaction (at most 20 per publish; a failed read leaves them to the run).
- A run holding a retrieve node needs the engine feature `retrieve_step`. A worker declares it only with the flag on, which makes it read the same `EMBEDDINGS_*` settings as the api and refuse to start, before it announces anything, when the knowledge base tables are missing or can't be checked. With both `RELAY_KNOWLEDGE_BASE` and `RELAY_EXT_CATALOG` on, the api refuses to start while a live worker lacks it; with the catalog off (uploads only) it asks nothing of the workers.
- The step is a read: no step key and no dispatching row. It reads the base in the run's workspace, embeds the rendered query with the worker's embedder and returns `{passages, count}`: the `top_k` nearest chunks, nearest first, each `{text, score, document_id, chunk, title, source}` with `score` the cosine similarity. A base with no documents succeeds with count 0.
- A missing base, one filled with another embedding model, or a run with no workspace fails the step for good with `knowledge_base_unavailable`. Bad rendered params fail with `invalid_params` before any read. A provider error keeps its transient or permanent class, a timeout is transient `upstream_timeout`, and a vector that can't be searched fails with `upstream_invalid_response`. A database failure hands the lease back, as every step does.
- Retrieved passages are uploaded text. An AI step that reads them treats them as untrusted input, like any run data.

### REQ-475 Retrieval step, part four: the console Knowledge pages (v2 Could, G10, size S)

Depends on part two. Decision D-1666.

- With `RELAY_KNOWLEDGE_BASE` on, Integrations shows a Knowledge bases section: each base by name with its embedding model and age, linked to its page at `#/knowledge/{name}`. With the flag off the section is left out and nothing is read. The integrations catalog gains a Knowledge bases card naming both flags the retrieve step needs.
- Editors, admins and owners make a base from that section; the name field holds the api's rule, and a refusal (a taken name, the 50-base limit) shows the api's own words. Viewers and approvers read the list without the form.
- A base's page shows its model, who made it and when, the `knowledge_base` value a retrieve step uses, and its documents newest first with source, size, chunk count, who added each and when. A base the workspace doesn't have, or a name the api's rule refuses, says so and reads no documents.
- An editor adds a document by title, an optional source and pasted text or a chosen text file (a chosen file replaces the text, and its name is the source when none is typed). The console refuses before any call a blank title or text, more than 1 MiB of UTF-8, a NUL, or a file that isn't UTF-8. The upload waits up to 135 s, since the api embeds before it stores; an embeddings failure says nothing was stored, and no answer at all says the document may still land and to check the list (which rereads either way) before adding it again.
- Removing a document asks first. Removing a base asks for its name typed, then returns to Integrations and forgets what was cached for it. Every write rereads the audit log.

### REQ-511 Integration marks, part one: the monogram (v2 Should, G10, size S)

Depends on REQ-460 and REQ-493. Decision D-1790. Part two lets an editor give an imported integration its own SVG mark.

- An integration's mark sits on a neutral badge: the surface colour, a border and a fixed square, so no vendor colour is changed or reused. The badge can show an integration's own files as `<img>` from the same origin, the light file by default and the dark one by the same rules as the dark tokens (forced dark, or a dark system unless forced light); a mark with one file shows it in both themes. Nothing has files until part two.
- Without files the badge shows a Plex Mono monogram: the first letters of the name's first two words (`Google Sheets` is GS, `shopApi` is SA), else the first two letters of its one word (`Slack` is Sl).
- Relay ships no vendor logo files, so first-party steps always show the monogram of their vendor: Slack, Google Sheets, Airtable, Notion, Email. A `call_operation` step shows the mark of the imported integration it names.
- Marks show beside the step type on builder and read-only graph cards, before the name on Steps list rows and step picker rows, and on each Imported APIs row. A mark beside its name is hidden from assistive technology; a `call_operation` card, whose integration shows only as its mark, says `calls <integration>` in its accessible name. A mark standing alone is named.

### REQ-511 Integration marks, part two: uploaded marks for imported integrations (v2 Should, G10, size M)

Depends on part one and REQ-493. Decisions D-1791 (design) and D-1792 (SQL sign-off). Production profile only, with `RELAY_OPENAPI_IMPORT` on.

- `PUT /integrations/{name}/mark` (settings:manage) takes `{light, dark?}`: SVG text, each at most 32 KiB of UTF-8. Each file is parsed against an allowlist and stored as the api writes it out again, never as sent: shapes (`svg`, `g`, `path`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`), `defs`, gradients and their stops, `clipPath` and `mask`, with geometry, paint and presentation attributes. `style` declarations become presentation attributes and win over an attribute of the same name, as in a browser; `class` and other unknown attributes are dropped; `title`, `desc`, `metadata` and namespaced editor elements are dropped with their content. The answer is `{sha256, has_dark}`; an upload replaces any earlier mark whole, and the same files again keep the same hash.
- The upload is refused whole as 422 `invalid_mark`, naming the field and the first problem, for: any element outside the allowlist (`script`, `foreignObject`, `image`, `use`, `style`, `a` and the rest), an event handler, `href` or `xlink:href`, a `url()` that isn't a local `#id`, any CSS function other than colours (`rgb`, `rgba`, `hsl`, `hsla`), transforms and `url(#id)` (so `image-set()` or `src()` in `mask` can't load an image), `javascript:` or `data:` in a value, a DOCTYPE, CDATA, a processing instruction, an entity other than XML's five and numeric ones, an encoding other than UTF-8, nesting deeper than 32 or more than 2,000 elements, a root without a `viewBox` (or a `width` and `height`) or that draws nothing, and a file over 32 KiB as sent or as written out. A refused upload changes nothing.
- `GET /integrations/{name}/mark/light.svg` and `dark.svg` (workflows:read) serve the stored file as `image/svg+xml` with `content-security-policy: default-src 'none'; sandbox` and `x-content-type-options: nosniff`; `dark.svg` serves the light file when only that was sent. With `?v=` equal to the mark's hash the answer is cacheable for good (`private, max-age=31536000, immutable`); otherwise `private, no-cache`. `DELETE /integrations/{name}/mark` (settings:manage) answers 204. Each route answers 404 for an unknown integration or a missing mark.
- Upload and removal each write one audit row (area `platform`, `integration_mark_set` with the hash, whether there is a dark file and the stored sizes; `integration_mark_removed`), never the files.
- List and get carry `mark: {sha256, has_dark}` when an integration has one, left out otherwise. Marks live in their own table, one row per integration, held to the api's workspace by row-level security like every tenant table.
- The console's Imported APIs list (a signed-in page, so the session cookie authorises each `<img>`) shows the files by a URL carrying the hash, and the monogram where there are none and when a file fails to load. Owners and admins get a Change mark control: two file pickers, Upload mark and, when there is a mark, Remove mark. A file that isn't SVG or is over 32 KiB is stopped before any call, and the api's `invalid_mark` message is shown as written.
- In the builder, a `call_operation` card and its Steps row show the uploaded mark of the integration the step names, read with one list call for the whole page and only where imports are on (the boot flags the shell already read); first-party steps keep their vendor's monogram. Read-only graphs keep the monogram.

### REQ-477 Integration test suite and drills (v2 Must, G10, size M)

Depends on REQ-460, REQ-461, REQ-463, REQ-465 and REQ-466. Decisions D-1460 (part one: recorded vendor answers and the forgery corpus) and D-1461 (part two: the drills on the production profile). Teams (REQ-462) joins the suite when it lands.

- Recorded vendor answers live as JSON fixtures beside the tests that read them, each naming where it came from: Resend's send answer and error bodies, the token answers RFC 6749 and RFC 6750 print, the Standard Webhooks reference signing vector, and the Slack `block_actions` payload Slack's own Bolt tests send. Fixtures are what the vendor documents or its own libraries test with; a body built for a test in a documented shape says so in its note.
- Resend's documented answers go through the real HTTP client and transport: the send answer gives the message id and the step key goes out as `Idempotency-Key`; a 409 `concurrent_idempotent_requests`, a 429 and a 500 are retried; a 409 `invalid_idempotent_request`, a 401 and a 422 are not.
- OAuth2: RFC 6750's bearer answer gives the token, its lifetime and the refresh token; RFC 6749's placeholder `token_type` is refused, so a non-bearer token is never sent; error answers keep only the `error` code, never a description that could echo a token.
- One forgery corpus runs against both inbound signature checks, Slack's and Standard Webhooks', and each refuses: another secret, a changed or re-serialised body, a signature moved onto another body, a changed timestamp, a signature 6 minutes old or ahead, a flipped, cut, empty or unprefixed signature, a timestamp that isn't a whole number and a SHA-1 HMAC, both signed with the real secret so only the verifier's own rule refuses them. Each scheme first accepts a request it signed, so a refusal means something. Our Standard Webhooks signer reproduces the reference vector and the verifier accepts it, also among other signatures sent while rotating.
- The recorded Slack payload, its extra fields (enterprise, container, channel, trigger id) left in and only the button ours, gets the unlinked person a private link offer and decides nothing; once that Slack account is linked, the same payload approves as the linked person.
- Part two, on the production profile with graded unchanged, with the api in process and workers as real processes: a worker that kills itself with SIGKILL right after Resend accepted a `send_email`, and right after an `http_request` with a bearer connection landed, is replaced by another that reclaims the run; the receiver gets the call twice with the step key `{run_id}:1` and the credential both times, and acts once. Two worker processes, both polling before six runs that need one OAuth2 client-credentials token are queued, make one token call between them while the token endpoint holds its answer until both hold a run, and every call carries that token.

### REQ-465 Authenticated HTTP step (v2 Must, G10, size M)

Depends on REQ-207, REQ-268 and REQ-460. Decisions D-1277 (part one: signing and header guards) and D-1278 (part two: request and response params). OAuth2 connections are REQ-466.

- An `hmac` connection referenced in the header its config names signs the request: the header carries the HMAC (`sha256` or `sha512`, `hex` or `base64`, no prefix) of the UTF-8 body under the UTF-8 secret, and the body sent is exactly the bytes signed. A GET signs the empty string and sends no body. In any other header it fails `connection_unusable`, as does a step that names two `hmac` connections. Neither the key nor the signature is stored, logged or traced.
- A step can't override a connection's header: publish refuses, as `invalid_connection_ref`, a second spelling of a header a connection fills (`Authorization` and `authorization`), and the worker drops such a lookalike from a snapshot publish never checked. A signature replaces any header of its name.
- The credential goes only to the connection's allowed origins: an editor who points an admin's connection at a host they control gets `destination_blocked` before the credential opens and the host receives nothing; a template in the path is URL-encoded, so it can't move the request to another host; a redirect is never followed, so the credential reaches no other origin.
- With `RELAY_CONNECTIONS` on, publish accepts four more `http_request` params; with it off (and always under graded) they stay `unknown_param`, as in v1. `query` maps up to 50 names to strings, numbers, booleans or templates for one; the worker appends them to the URL after any query it has, encoded. `response` maps 1 to 50 field names (`^[a-z][a-z0-9_]{0,63}$`) to RFC 6901 JSON Pointers into the response body, and the step's output gains `fields` with each value, or null where the pointer finds nothing. `timeout_ms` (100 to 120000) and `max_response_bytes` (1 to 10 MiB) can only shorten the worker's `HTTP_TIMEOUT_MS` and lower its `UPSTREAM_MAX_RESPONSE_BYTES`. Bad values are `invalid_param_type`.
- A run whose snapshot uses any of them needs the engine feature `http_request_params`, which every worker from this change declares; with `RELAY_CONNECTIONS` on the api refuses to start while a live worker lacks it.
- With connections off nothing changes, and the graded `http_request` is unchanged.

### REQ-464 Approval by email link, part one: confirm API (v2 Should, G10, size S, GR)

Depends on REQ-463 and REQ-214. Decision D-1496. Production only, with `RELAY_EMAIL_APPROVALS` on (off by default, refused under graded), which needs `RELAY_APPROVAL_LINK_SECRET` (32 characters or more) and local or OIDC sign-in.

- A link token is `base64url(claims).base64url(HMAC-SHA256)` over run id, gate node id, gate `step_seq`, decision (`approve` or `reject`), the lowercased address it was sent to and an expiry, at most 7 days ahead. A wrong signature, a malformed token or a past expiry is a 422 `approval_link_invalid`.
- `POST /approvals/email-links/preview {token}` answers the decision, run, node, step, workflow, expiry and the gate's approval id and status, and decides nothing. `POST /approvals/email-links/confirm {token, comment?, form?}` decides. Both are POSTs, so opening a link, or a mail scanner fetching it, never decides; both need a signed-in session (an API key or the demo token is a 403).
- Only the person whose account email is the link's address may use it (403 otherwise), so a forwarded email decides nothing.
- The link binds `(run_id, node_id, step_seq)`: an approval at another step or node is a 404, so a link from an earlier loop pass can't decide a later gate.
- Confirm goes through the same approval service as the console's Approve and Reject: the person needs `approvals:decide` on the run's workflow (403), and policies, self-approval and forms apply (confirm takes `form` answers like the decision API). The row records `decided_via: session` with their user id and role; the audit row adds `link: email`. A link works once: a decided gate answers 409 `approval_already_decided`.
- Part two (D-1497): with the flag on, workers (which then need the same `RELAY_APPROVAL_LINK_SECRET` and an https `RELAY_PUBLIC_URL`) add Approve and Reject links to an email channel's `run.waiting_approval` message: `{RELAY_PUBLIC_URL}/console/#/approvals/confirm?t={token}`, signed for the channel's address and the pending gate's `step_seq`, valid 72 hours, with a line saying opening a link decides nothing. A gate already decided, closed or not found when the email goes out gets the plain line only. Other channel kinds and events are unchanged.
- The console's confirm page (`#/approvals/confirm`) is the console part.

### REQ-572 HTTP status handling (v2 Should, G10, size S)

Depends on REQ-465. Decision D-1490.

- With `RELAY_CONNECTIONS` on, publish accepts `success_statuses` on `http_request`: a comma-separated string of 1 to 50 tokens, each a status from 200 to 599 or a class `2xx` to `5xx` (lower-case `xx`), such as `"2xx,404,409"`. Spaces around a token are ignored. Anything else, an array included, is `invalid_param_type`. With it off (and always under graded) it stays `unknown_param`, as in v1.
- The list replaces the 2xx rule: a listed status answers the step with `{status, body}` (plus `fields` when `response` is set), so a condition can branch on `nodes.<id>.output.status`. A status not listed, a 2xx included, fails the step as in v1, with its REQ-054 class. A listed answer still fails `response_too_large` over the cap and `upstream_invalid_response` on JSON that doesn't parse.
- Redirects are still not followed: a listed `3xx` answers the step without the request going anywhere else.
- A snapshot whose list publish never checked keeps the 2xx rule. A run whose snapshot sets it needs the engine feature `http_request_params`, like REQ-465's params.
- A step whose list names 401 still gets a refused OAuth2 token refreshed and the call sent once more (REQ-466), and the simulator applies the list as a real run does.

### REQ-461 Slack interactive approvals (v2 Must, G10, size M, GR)

Depends on REQ-214, REQ-238, REQ-440 and REQ-460. Decisions D-1330 to D-1332 and D-1354. Production profile only, behind `RELAY_SLACK_APPROVALS` (off by default, refused under graded), which needs `RELAY_SLACK_SIGNING_SECRET`, an https `RELAY_PUBLIC_URL` (http only on localhost), a way to sign in (`RELAY_LOCAL_LOGIN` or `RELAY_OIDC_LOGIN`) and `RELAY_WEBHOOKS`.

Part one (link and identity):

- A Slack user is linked to one Relay user per workspace. An unlinked Slack user is offered a one-time code (32 random bytes, base64url) that works once, for 10 minutes by the database's clock; only its SHA-256 is stored, and a new code replaces the Slack user's unspent one, even when two are offered at once. Codes that ended over a day ago are swept on the next offer.
- `POST /slack/links/preview` with `{"code"}` answers whose Slack account the code would link (team and user id, the Slack username and workspace domain as plain text, and the expiry) without spending it, so the console can ask the person to confirm it is their own account.
- `POST /slack/links` with `{"code"}` spends the code for the signed-in person and answers 201 with the Slack team and user id. An unknown, spent or expired code is 422 `slack_link_invalid`; a malformed one is 400. Linking again moves the Slack account to the new person. `GET /slack/links` lists the person's links and `DELETE /slack/links/{teamId}/{slackUserId}` removes one (204, or 404 when it isn't theirs). Only a signed-in session may call these: the demo token gets 403 and no API key can call them.
- Linking and unlinking write `auth` audit rows (`slack_linked`, `slack_unlinked`) naming the Slack team and user. When a link moves to someone else, the earlier owner gets a `slack_unlinked` row naming who it moved to.
- A decision from Slack is recorded as the linked person with `decided_via: slack`, their user id and the role they hold on the workflow, like a signed-in decision. The production approval answers may show `decided_via: slack`; the graded document is unchanged.
- Deleting a Relay user removes their links. Removing a membership leaves the link, and the decision refuses a non-member.

Part two (interactions, D-1332):

- `POST /integrations/slack/interactions` is public, like `/hooks`: Slack's signature is the credential. A request without `X-Slack-Request-Timestamp` and `X-Slack-Signature` is 401 `webhook_signature_missing`; a signature that doesn't match the exact body under the signing secret, or a timestamp more than 5 minutes off, is 403 `webhook_signature_invalid`. The missing headers are refused before the body is read, and a bad signature before the body is parsed. A signed body that isn't a form with a JSON `payload` is 400.
- Every signed press answers 200 with no body. The answer to the person goes to the press's `response_url`, which must be on `https://hooks.slack.com`; a press with another `response_url`, an unusable button value, or a payload other than an Approve or Reject press is logged and dropped.
- The button value names the run and the node (`{"r","n"}`), never an approval id; the press decides the run's pending approval at that node.
- A Slack user with no link gets a private reply with a one-time link code and the console's link address. A linked person who is no longer a member, still has to enrol TOTP, or whose role doesn't allow `approvals:decide` on the workflow gets a private refusal and nothing is decided.
- Reject needs a reason typed in the message's box; without one the reply asks for it and nothing is decided. The reason is stored as the decision's comment.
- A decision replaces the message with who decided (as a Slack mention), the run, the workflow, the step and the reason, with `&`, `<` and `>` escaped. A press on an approval decided elsewhere, or a second press, replaces it with the approval's final state. A vote that leaves an N-of-M approval pending, and a repeat vote by the same person, are answered privately and keep the buttons.

Part three (the message and the console link page, D-1354):

- With the flag on, the worker posts a Slack endpoint's `run.waiting_approval` event as a message people can act on: the event's line, an optional reason box (`relay_reason`, up to 1,000 characters) and Approve (`relay_approve`) and Reject (`relay_reject`) buttons whose value is `{"r","n"}` for the run and the gate node. All text is `plain_text`. With the flag off, for any other event, for the test message, or when the run or node id can't be a button value, the endpoint gets the plain `{text}` as before. The body is signed like any delivery.
- The link and approvals addresses in Slack's private replies are `{RELAY_PUBLIC_URL}/console/#/link/slack/{code}` and `{RELAY_PUBLIC_URL}/console/#/approvals`. A press on a gate with a form gets the approvals address and decides nothing.
- `POST /slack/links` also takes `slack_team_id` and `slack_user_id`, together or not at all (400 otherwise). Given, a code for any other Slack account is 422 `slack_link_invalid` and stays unspent.
- `#/link/slack/{code}` is a signed-in session's page (a token tab gets Page not found and calls nothing). It previews the code, shows the Slack user and workspace with their ids and the expiry, warns that a link someone else sent would let their Slack presses decide as you, and links only when the person confirms, sending the account it showed. An unknown, spent, expired or refused code says to press in Slack again; with the flag off it says Slack approvals aren't on; another failure shows the error and the confirm can be sent again. The tab title is "Link Slack · Relay", without the code.

### REQ-449 Organization admin (v2 Must, G9, size M)

Dependencies REQ-448, REQ-436 and REQ-438. Decisions D-1427 onward. Org settings (name, SSO/OIDC, MFA policy, default BYOK connections and gateway policy, default retention), org admins and an org-wide audit view; workspace settings inherit and may override where the org allows. Built in parts: the console over the org routes on main (name and the runtime defaults workspaces inherit, MFA policy among them); then org admins and org audit, SSO/OIDC, and the BYOK and retention defaults as their apis land.

Part one, name and inherited defaults (D-1427):

- Admin's Workspace group gets "Organization" at `#/settings/admin/organization`, shown in production with `RELAY_WORKSPACE_PROJECTS` on (the flag the organization routes need). Elsewhere the address says it is off and calls nothing.
- Anyone in Admin sees the organization's name and id from `GET /organization`. Workspace owners and admins get a rename form (1 to 120 characters, trimmed) that sends `PATCH /organization`; the api's refusal for someone who isn't an organization owner or admin shows as it came.
- Workspace owners and admins see every runtime setting an organization can set (its `levels` include `org`): the organization's value or "Not set", whether workspaces can override it, the value in effect here and where it comes from (an environment variable wins over both levels), and who changed the organization value and when. The MFA policy (require TOTP for admins and owners) is one of them.
- Each has a form that sets the organization value with `PUT /settings/org/{key}` at the read `org_version`, and Clear sends `null`. A 409 rereads and says someone changed it first; any other refusal shows the api's message. Members who aren't admins see no defaults and the console asks for none.

### REQ-462 Microsoft Teams interactive approvals (v2 Must, G10, size M, GR)

Depends on REQ-461. Decisions D-1355 onward. Production profile only, behind `RELAY_TEAMS_APPROVALS` (off by default, refused under graded), which needs `RELAY_TEAMS_APP_ID` and `RELAY_TEAMS_TENANT_ID` (Entra GUIDs), `RELAY_TEAMS_APP_PASSWORD` (or its `_FILE`), an https `RELAY_PUBLIC_URL` (http only on localhost), a way to sign in and `RELAY_WEBHOOKS`. A card posted through a Teams incoming webhook can't send a button press anywhere, so Teams approvals run through a registered Bot Framework bot. Part two posts the approval card from the worker through the bot; part three links Teams users and takes Approve and Reject presses.

Part one (the bot's messaging endpoint and where it is installed):

- `POST /integrations/teams/messages` is public, like `/hooks`: the Bot Framework token is the credential. A request without `Authorization: Bearer <JWT>` is 401 `webhook_signature_missing`, before the body is read. The token must be RS256, signed by a key from Microsoft's published Bot Framework key set that is endorsed for `msteams`, issued by `https://api.botframework.com` for the bot's app id, inside its lifetime with 5 minutes of skew, and carry a `serviceUrl` claim; otherwise 403 `webhook_signature_invalid`, checked before the body is validated. Keys are loaded from `login.botframework.com` only (at most 256 KB, 5 s), kept for a day, and reloaded on an unknown key id at most every 5 minutes. A failed reload keeps the old set for up to 3 days from its load and is retried at most every 5 minutes; when no set can be used the answer is 503 `teams_unavailable`.
- The activity's `serviceUrl` must equal the token's claim (403 `webhook_signature_invalid`) and be https on a Bot Connector host (`smba.trafficmanager.net`, `smba.onyx.prod.teams.trafficmanager.net`, `smba.infra.gcc.teams.microsoft.com`); its channel must be `msteams` and its tenant the configured one (403 `forbidden`). A body that isn't an activity, a tenant id that isn't a GUID, or an install into a conversation of another type than channel, group chat or personal, is 400.
- The bot added to a conversation (`installationUpdate` add, or `conversationUpdate` with the bot among `membersAdded`) records it in `teams_conversations` (migration 0072) with its tenant, type, service URL and a display name (team / channel, the person, or the group chat's name, without control or bidi characters, at most 200 characters), audited as `webhooks` `teams_bot_installed` once per install (Teams sends two activities for one install, and a live install seen again refreshes the row without a new audit row). The bot removed, or its team deleted, marks it removed (`teams_bot_removed`); installing again brings it back. A conversation recorded under one tenant never moves to another. Every other activity is answered 200 and changes nothing in part one.

Part two (the approval card):

- An outbound endpoint can be `kind: teams_bot` (migration 0073). Its URL is the Bot Connector's address for one conversation, `{service_url}v3/conversations/{conversation id, URL-encoded}/activities`, on one of Microsoft's Bot Connector hosts. The api takes one only with `RELAY_TEAMS_APPROVALS` on and only for a conversation the bot is installed in, at the service URL recorded for it, on create and on a URL change (400 otherwise). It is listed by origin only, like the chat webhooks.
- Workers read `RELAY_TEAMS_APPROVALS` too and then need the bot's `RELAY_TEAMS_APP_ID`, `RELAY_TEAMS_APP_PASSWORD` (or `_FILE`) and `RELAY_TEAMS_TENANT_ID`, and `RELAY_WEBHOOKS`. A `teams_bot` delivery is posted with the bot's app token (client credentials from the bot's own tenant, scope `https://api.botframework.com/.default`), not the endpoint's signature. The token is cached in memory until 5 minutes before it ends (half its life for a token shorter than 10 minutes), fetched once for every send waiting on it, given up at shutdown, and dropped when the Connector answers 401. The URL is checked against Microsoft's hosts again before each send; off them, or without the bot settings, the delivery fails without sending.
- A `run.waiting_approval` event with a usable run and gate is an Adaptive Card with the event's line, a multiline reason box (id `reason`, at most 1,000 characters) and Approve and Reject `Action.Submit` buttons carrying `{relay: approve|reject, r: run id, n: gate node}`. Every other event is a card with the line only.

Part three, first piece (linking Teams accounts):

- Migration 0077 adds `teams_user_links` (one Relay user per workspace, Entra tenant and Entra object id, both lower-case GUIDs) and `teams_link_codes` (the SHA-256 of a one-time code, the account it is for, the Teams display name, 10 minutes to live, spent once; one live code per account), and lets an approval record `decided_via: teams`, which like Slack needs the deciding person and role. Migration 0078 validates the approval checks in its own transaction. Production approval schemas add `decided_via: teams`; graded's are unchanged.
- Signed-in sessions only (API keys and the demo token get 403), any workspace role, behind `RELAY_TEAMS_APPROVALS`: `POST /teams/links/preview` `{code}` shows the tenant, object id and display name (plain text) a code is for and when it ends, without spending it. `POST /teams/links` `{code, tenant_id, aad_object_id}` spends it for the caller and answers 201 with the link, only when the account sent is the one the code is for; another account is 422 `teams_link_invalid` and leaves the code unspent. An unknown, spent or expired code is 422 `teams_link_invalid`. `GET /teams/links` lists the caller's links and `DELETE /teams/links/{tenantId}/{aadObjectId}` removes one of theirs (404 otherwise).
- Linking an account already linked to someone else moves it, and the trail records `teams_unlinked` for the earlier person with `moved_to`. Links and removals are audited as `auth` `teams_linked` and `teams_unlinked`. A membership removed leaves the link, which grants nothing without a role.
- The press handling that offers codes and decides as the linked person, and the console's link page, follow in the next pieces.

Part three, second piece (presses):

- The approval card's buttons are Adaptive Card `Action.Execute` (Universal Actions) with verbs `relay.approve` and `relay.reject`, and the card has a refresh action, verb `relay.refresh`, that Teams invokes when the card is viewed (on its own in conversations of up to 60 people; larger ones get a "Refresh card" option). Every action carries `{r: run id, n: gate node, t: the card's line, at most 500 characters}`, and Teams adds the reason box's text.
- A press reaches `POST /integrations/teams/messages` as an `invoke` activity named `adaptiveCard/action`, with the token, tenant and service URL checks of part one. It needs the presser's Entra object id and data of the card's shape (400 otherwise); a verb that isn't Relay's, or any other invoke, is answered 200 with no body and does nothing.
- The answer is the card Teams shows the presser in place of the pressed one: `{statusCode: 200, type: "application/vnd.microsoft.card.adaptive", value: <card>}`. While the gate waits the card keeps its buttons and adds a note; once it has ended the card shows where it ended and has none.
- An unlinked presser gets the card with a "Link your account" button to `<RELAY_PUBLIC_URL>/console/#/link/teams/<code>`, a fresh one-time code for their account. A linked person who isn't a member, must still enrol TOTP, or lacks `approvals:decide` on the workflow gets a refusal note, and nothing is decided. Reject needs a reason in the box (at most 1,000 characters kept), which becomes the decision comment.
- A linked person who may decide decides through the approval service as themselves, recorded `decided_via: teams` with their role, with the console's policy checks: an N-of-M vote keeps the buttons and says so, a repeat vote is refused, a gate with a form is sent to the console, and a press on an approval already decided shows where it ended.
- A refresh only reads: it answers the current state to anyone in the tenant, offers no link and decides nothing. The line shown is the one the card sent back, or a line naming the run, workflow and gate.

Part three, third piece (console):

- `#/link/teams/{code}` (signed-in sessions only; a token tab gets Page not found) previews the code and shows the Teams display name, Entra object id, tenant and when the link ends, warns against a link someone else sent, and links only on confirm, sending the tenant and object id it showed. An unknown, spent or expired code, or one refused at confirm, says to press in Teams again and offers nothing to link; with Teams approvals off the page says so. The tab title is "Link Teams" and never holds the code.
- `GET /teams/conversations` (admins, `webhooks:manage`, no API key) lists the conversations the bot is installed in now, by name, each with its type and the `teams_bot` URL for it.
- The outbound webhook form offers "Send as: Teams (Relay bot)" on a create once that list loads (not at all when it fails, such as with Teams approvals off). It then asks for a conversation from the list instead of a URL, says so when the bot is installed nowhere, and sends the conversation's `teams_bot` URL with `kind: teams_bot`.

### REQ-463 Email node and channel, part one: email notification channels (v2 Must, G10, size M)

Depends on REQ-440, REQ-626 and REQ-627. Decisions D-1340 onward. `send_email` (REQ-626) already sends text with Resend or SMTP; part two adds an HTML body and attachments by reference with a size cap.

- An outbound endpoint can have `kind: "email"` (migration 0065). Its `url` is `mailto:` and one plain address, by the rule `send_email` uses: no display name, no list, no whitespace. Create refuses, as 400, an email kind with any other URL, and any other kind with a `mailto:` URL. An edit keeps the kind, so `PATCH` refuses a URL that doesn't fit it.
- Reads show the address in full. The audit rows for create and update record `mailto:@domain` as the origin, never the person's address.
- The worker sends an email channel's deliveries through its own `RELAY_EMAIL_TRANSPORT` from `RELAY_EMAIL_FROM`, with `RELAY_EMAIL_CHANNEL_CREDENTIAL` as the Resend api key or the SMTP password. The subject is `Relay: ` and the line chat channels get; the text is that line. The idempotency key (the Message-ID over SMTP) is the delivery id, its redelivery count and a hash of the address, so retries keep it and a redelivery or a changed address gets a new one. Resend with no `RELAY_EMAIL_CHANNEL_CREDENTIAL` fails as `email_unavailable` naming that setting. A shutdown cuts a send short and gives the delivery back uncounted. `RELAY_EMAIL_ALLOWED_DOMAINS` applies.
- No transport, a refused domain or a transport error is a failed attempt with the reason on the delivery (`email_unavailable`, `recipient_not_allowed`, or the transport's code). It retries on the webhook schedule, and an endpoint failing for the whole window is disabled, as for any endpoint. Nothing is posted over HTTP for an email channel.
- The console's create form offers "Send as: Email", asks for an email address, refuses anything but one plain address before sending, and sends `mailto:` and the address. An edit shows the address without `mailto:`, and the list labels the row "Email channel".
- Graded serves no webhook routes, so its OpenAPI document is unchanged.

### REQ-463 Email node and channel, part two: HTML body and attachments (v2 Must, G10, size M)

Depends on REQ-626 and REQ-627. Decision D-1342. Part one (email notification channels) is its own change.

- With `RELAY_EXT_CATALOG` on, `send_email` takes two more optional params. `html` (templatable) is an HTML body sent beside `text`, which stays required for mail clients that show only text. Every value a template puts into `html` is HTML-escaped (`&`, `<`, `>`, `"` and `'`), so run data and model output show as text and can't add markup; the author's own markup is sent as written. An `html` over 200,000 characters after templates fails the step permanently with `invalid_email`.
- `attachments` is an object of up to 10 entries, each a file name and the http or https URL the worker fetches the file from (templatable, so a URL can come from run data; names can't). Publish refuses, as 422 `invalid_param_type` at `nodes.<i>.params.attachments`, more than 10 entries, a name that is empty, over 255 characters, `.` or `..`, or holds a slash, a backslash, a control character or a bidi control, a value that isn't a string, and a value that isn't an http or https URL (for a templated one, when the text before its first template already names another scheme). An empty object is the same as no attachments.
- Before sending, the worker fetches each URL with a GET through its outbound client: the SSRF guard, `HTTP_TIMEOUT_MS` and no redirects apply, and nothing else is sent with it (no key, no credential). The files together may be at most 10 MiB; reading stops past it and the step fails permanently with `invalid_attachment` naming the file. A templated URL that isn't http or https, or that resolves to nothing usable, fails the same way. A fetch that fails keeps its code, class and status, so a timeout or a 5xx is retried with the same step key, and its error names the file; the file host's response body is never kept. Nothing is sent until every file is in hand.
- Resend gets `html` and each file as base64 `content` with its name; SMTP gets `html` and each file as a part with its name. Both infer the content type from the name. The step's output adds `attachments: [{filename, bytes}]` when it had any; file contents are never stored.
- A run whose snapshot has a `send_email` with `html` or `attachments` needs the new engine feature `send_email_rich`, which a worker declares with `send_email_step`; the api's start guard maps it to `RELAY_EXT_CATALOG`. An older worker never claims such a run, so it can't drop the HTML or the files.
- The builder's simulator records each would-fetch as an outbound GET and each file as zero bytes, and fetches and sends nothing.
- Known limits: a file is fetched again on every attempt, so a URL whose content changes between attempts sends what the last fetch got (Resend refuses a reused key with a different body, permanently). A templated URL is stored in the step's resolved input like any other value, so a signed URL should be short-lived. Escaping keeps a value from adding markup only in element text or a quoted attribute: a template in an unquoted attribute or inside `<style>` can still add attributes or CSS, and one in an author's `href` can still be a `javascript:` link. Files go in name order as JavaScript keeps object keys, so names that are whole numbers come first.

### REQ-468 Inbound email trigger, part one: Postmark (v2 Should, G10, size M)

Depends on REQ-224 and REQ-229. Decision D-1498. Production profile only, behind `RELAY_INBOUND_EMAIL` (off by default, refused under graded).

- `POST /hooks/{id}/email/postmark` takes Postmark's inbound webhook for a workflow whose trigger is a webhook. Postmark can't add a header of Relay's, but it sends credentials put in the hook URL as HTTP Basic auth, so the Basic password, or `X-Relay-Secret`, must be the trigger secret: none is 401 `webhook_secret_missing`, a wrong one 403 `webhook_secret_invalid`, an unknown workflow 404, as on `/hooks/{id}`.
- The email becomes the run's `trigger.body`, the same shape for every provider: `provider`, `message_id`, `date`, `subject`, `from` and each of `to` and `cc` as `{address, name}`, `reply_to`, `original_recipient`, `mailbox_hash`, `text`, `html`, `stripped_reply`, `attachments` as `{name, content_type, size}` and `truncated`. Attachment content is never kept. `text`, `html` and `stripped_reply` are cut to 64 Ki characters, every other string to 1 Ki, and `to`, `cc` and `attachments` to 100 entries, so the result has a fixed upper bound (about 820 Ki characters) whatever the post holds; `truncated` says when anything was cut. NULs are removed from every kept string rather than refusing the post. When both are sent, a non-empty `X-Relay-Secret` is used and the Basic password ignored.
- The post may be up to 10 MiB, attachments' base64 included; a bigger one is 413. A body that isn't a Postmark JSON object is 400.
- The answer is 200 with the queued run, which is what Postmark counts as delivered. A post with the same `MessageID` within 24 hours replays the first run (`Idempotent-Replayed: true`), even if the parsed body differs, so Postmark's retries start one run per message; a post without a usable id starts a run each time.
- Everything after the parse is the `/hooks/{id}` path: the per-workflow rate limit, queue admission, the `usage.input_schema` check (422) and the run itself. A trigger that names `signing_secret` refuses every inbound post, since Postmark can't sign it.
- `from` is what the sender wrote and proves nothing about who sent the email; a workflow that acts on the sender must check it in its own steps.
- Part two: Resend (its webhook carries only metadata, so the api fetches the message) and SES.

### REQ-469 Vendor-signed webhook triggers (v2 Should, G10, size M)
- A webhook trigger with `signing_secret` may set `signature_scheme` to `standard_webhooks` (the default, REQ-224), `github`, `stripe`, `zendesk` or `intercom`. The secret's value is the key the vendor shows, used as plain text (D-1540).
- With a vendor scheme, `X-Relay-Secret` is not asked for, since a vendor can't send it; the vendor's signature is the credential and is never skipped. It is checked before the per-workflow rate limit (REQ-260), as `X-Relay-Secret` is, so unsigned requests can't use that limit up. `trigger.secret` stays required by the pack shape.
- GitHub: `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the body>`. Stripe: `Stripe-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">` (any number of `v1`, `v0` ignored), with `t` within 5 minutes. Zendesk: `X-Zendesk-Webhook-Signature` (base64 HMAC-SHA256 of timestamp then body) and `X-Zendesk-Webhook-Signature-Timestamp` (ISO 8601) within 5 minutes. Intercom: `X-Hub-Signature: sha1=<hex HMAC-SHA1 of the body>`.
- A missing vendor header is 401 `webhook_signature_missing` naming the header; a signature no active version made, or a stale timestamp, is 403 `webhook_signature_invalid`. The two newest active versions both verify, as in REQ-224.
- `dedupe: true` keys a delivery on the event's own id for Stripe and Intercom (the body's top-level `id`), so their retries replay the first run even when the vendor changes other fields; GitHub and Zendesk are keyed on a SHA-256 of the signed bytes, so a byte-identical redelivery replays and a Zendesk retry with a new signed timestamp is a new run.
- Publish refuses `signature_scheme` without `signing_secret` and any other value, with 422 `unknown_trigger_config`. The scheme is left out of the run's definition snapshot, and the graded OpenAPI document doesn't change.
- Part two: `templates/` gains `github_issue_triage`, `stripe_dispute_review` and `zendesk_ticket_triage`, each with a webhook trigger signed by its vendor, the signing secret's name as an editable field, and simulator samples for every route (D-1541). GitHub and Zendesk triage sort with an `ai` step. GitHub and Stripe end quietly, with no model call, on events they don't handle (GitHub's setup ping or an edited issue, a Stripe event that isn't a new dispute), decided by a condition rather than the model. A Stripe dispute above the editable threshold waits for an approval to contest it, which posts to the evidence channel; a smaller one goes to finance. Every field a template reads is one its vendor's event carries.
- A template manifest may list `requires`, the flags its definition needs to publish. A signed trigger must list `RELAY_SECRETS`, and `dedupe` must list `RELAY_TRIGGER_IDEMPOTENCY`; the template check simulates each manifest with those flags on.
- Follow-up (D-1794): the trigger keys Relay derives (`github:`, `stripe:`, `zendesk:`, `intercom:`, `webhook-id:`, `email:`) are reserved. A manual trigger's `Idempotency-Key` starting with one is 400 `invalid_request` naming the prefix, so a caller can't claim a key a real delivery will use and have that delivery replay into the caller's run. Prefixes match case-sensitively.
- With the rate limit on, a vendor signature verified by the pre-read is reused inside the run's transaction while the trigger still names the same signing secret and scheme; if a publish changed either in between, the run verifies again against what it reads.

### REQ-483 Real-API duplicate drills (v2 Must, G10, size M)

Depends on REQ-477, whose kill -9 harness it reuses. Decision D-1590. Experiment E-025. REQ-484 publishes the numbers.

- `pnpm drill:real-api` runs the kill -9 drill against real targets on the production profile: the api in process, workers as real processes, and a worker that kills itself with SIGKILL right after its first side-effect call returned, before the checkpoint. Another worker reclaims the run and finishes it with the same step key `{run_id}:1`.
- Target one is Stripe test mode, which honours `Idempotency-Key`: each round makes one customer through a bearer connection, so the duplicate count must be 0 and the run must keep the customer Stripe made. The drill lists the sandbox's customers before and after each round to count them, and deletes what the round made.
- Target two is a receiver that ignores the key, as most webhooks and chat APIs do: each kill gives exactly one repeat with the same key, and the run keeps the second answer. The same check runs in the e2e suite on every PR, with no key.
- The drill needs `STRIPE_TEST_SECRET_KEY` and refuses anything but a test-mode key (`sk_test_` or `rk_test_`). It fails, never skips, when the key is missing. It runs only under `vitest --mode drills`; `pnpm test`, the graded suite, `ci.yml`, `ci:local` and the nightly drills never load it or read the key.
- It writes the date, commit, a dirty-tree flag, rounds (`RELAY_DRILL_ROUNDS`, 3 by default, 1 to 20), a `complete` flag that is false when any round failed, and the duplicate count per target as JSON to `RELAY_DRILL_OUT`, never the key. Each release records a complete run from a clean tree in EXPERIMENTS.md.
- A failed Stripe round still deletes the customers it made, and a last sweep after the workers stop deletes any customer the drill made that a round missed. A round whose crashed worker sent another run's key fails, so a run an earlier failure left open can't blur the counts.
- `STRIPE_DRILL_TARGET=stand-in` points the Stripe half at a committed loopback stand-in that keeps answers per key as Stripe documents, to check the drill without a sandbox; any value but `stripe` or `stand-in` is refused, so a typo can't send the key elsewhere.

### REQ-592 Vendor duplicate drills, part one: kill -9 at the send for Resend, Slack and GitHub (v2 Must, G14, size M)

Builds on REQ-483's kill -9 harness. Decision D-1730. Experiment E-027. REQ-594 publishes the numbers.

- `pnpm drill:vendors` runs the REQ-483 kill -9 drill against three vendors a workflow really calls: Resend email (`POST /emails`), Slack (`chat.postMessage`) and GitHub issues (`POST /repos/{owner}/{repo}/issues`). Each round starts a one-step workflow, the worker SIGKILLs itself right after the send returned and before the checkpoint, and another worker finishes the run with the same step key `{run_id}:1`.
- The drill counts on each vendor's own API, never on Relay's records: Resend's email list by subject, Slack's channel history since the round started, GitHub's issue list by title (search lags, and labels can be dropped silently). Each send carries a random tag, so a round counts only its own effects.
- Expected counts: Resend honours `Idempotency-Key`, so 0 duplicates per kill. Slack and GitHub ignore it, so exactly 1 duplicate per kill. The report states what was measured, and the published proof shows the Slack and GitHub duplicates as they are.
- Keys come from local env only: `RESEND_TEST_KEY` (`re_`), `SLACK_TEST_BOT_TOKEN` (`xoxb-`) with `SLACK_TEST_CHANNEL`, and `GITHUB_DRILL_TOKEN` with `GITHUB_DRILL_REPO` (`owner/name`). A vendor whose key is missing is skipped with a line naming the variable to set; the others still run. A key of the wrong shape is refused before anything starts. `ci.yml`, `ci:local`, the graded suite and `pnpm test` never load the drill or read these keys.
- `RELAY_DRILL_TARGET=stand-in` (or `<VENDOR>_DRILL_TARGET` per vendor) points a vendor at a committed loopback stand-in that answers like the vendor's documented API: the Resend one keeps answers per key, the Slack and GitHub ones don't. Any other value is refused, so a typo can't send a key elsewhere. The e2e suite runs all three stand-ins on every PR.
- The report written to `RELAY_DRILL_OUT` holds the date, commit, `dirty` and `complete` flags, rounds, and per vendor its target, kills, effects, duplicates and any failure, or the skip line. `complete` is true only when at least one vendor ran and every vendor that ran held each round. A vendor that fails stops only its own rounds. It never holds a key. Slack messages the drill posted are deleted and GitHub issues it opened are closed, also when a round fails.
- `pnpm drill:real-api` now runs only its own file (`test/drills/real-api.drill.ts`), so the two drills don't load each other's keys.

Part two (D-1731): a lost answer instead of a crash.

- A loopback lossy relay sits in front of each vendor, live or stand-in. It passes every request on. For a chosen send, it waits for the vendor's answer and then cuts the worker's connection, so the send lands but the worker sees `upstream_network`. Lookups (GETs) always pass.
- Mode `retried`: the plain one-step send with the default retry policy. The retry sends again with the same key, so Resend makes 1 effect per round and Slack and GitHub make 2.
- Mode `checked_first`: Slack and GitHub only. Resend's list can't be narrowed to one send, and it honours the key anyway. The send gets a REQ-481 lookup and check (`addCheckFirst`): Slack's channel history since the round began, and GitHub's issue list since the round began. A REQ-584 retry policy gives the send one attempt, so the lost answer fails the run. The drill then recovers the run (REQ-581). The child restarts at the lookup, finds the send and skips it, so each round makes 1 effect.
- The report adds `lost_answer` lines per vendor and every mode it supports, also one that never ran: rounds, effects, duplicates, `complete`, and any failure. The run-level `complete` needs at least one such line and all of them complete.
- The lookups read from 5 s before each round, and each round first waits 10 s, so a vendor clock up to 5 s ahead or behind keeps rounds apart. Clean-up waits until a vendor's rounds are all done, because closing a GitHub issue moves the `updated_at` that GitHub's `since` reads. Clocks more than 5 s apart from the vendor's need syncing first.
- The e2e suite runs both modes against the stand-ins on every PR.

### REQ-471 Relay as an MCP server (v2 Should, G10, size S)

Depends on REQ-130..135 (the add-on design, addons.md §4) and REQ-212 (API keys). Decision D-1591. REQ-136's run-scoped token is superseded by a scoped API key and is not built.

- `apps/mcp-server` serves four tools on stdio, `list_workflows`, `start_run`, `get_run` and `cancel_run`, as REQ-131..135 describe, and no tool that approves or rejects.
- It authenticates with `RELAY_API_KEY`, a REQ-212 key, and refuses to start on anything else, so the demo token can't be handed to it. The key it should hold has `workflows:read`, `runs:read` and `runs:write` only; the api answers 403 `forbidden` to that key on approve and reject, so a client that reads the key out of the server's config still can't decide a gate.
- Every request's method and resolved path must be one of the four routes, on the configured origin, with no query or fragment, or it isn't sent. `RELAY_API_URL` must be an origin with no path.
- On the production profile, with the api and worker running: a run started with `start_run` parks at its gate and stays there through `list_workflows`, `get_run` and another `start_run`; the planted input never appears in a tool result; two `start_run` calls start two runs; `cancel_run` ends a waiting run and a second cancel comes back as a tool error; a workflow off `MCP_WORKFLOW_ALLOWLIST` is refused without starting a run.
- The e2e check uses a published approval-then-notify workflow in place of REQ-132's `wf_support_triage` refund branch: what the tools must not move is the gate, whichever step routed the run to it (D-1591).
- The workspace stays out of the graded suite and core compose.

## v2 G12 developer experience

### REQ-498 Code step editor (v2 Should, G12, size M)

Extends REQ-497 and REQ-335. Decision D-1481.

- In the builder's step settings, a `code` step's source is a `<textarea>` editor labelled with its language ("Code (JavaScript)"): monospace, no spell check or autocorrect, with the caret's line and column shown beside its help. No editor library that evaluates code, so the console's CSP is unchanged.
- Tab indents (two spaces at the caret, or every line the selection touches) and Shift+Tab outdents. Escape, then Tab, moves focus on, so the box is never a keyboard trap (WCAG 2.1.2); the help says so.
- "What input holds" lists each key of the step's `input`: a value that is one whole `{{path}}` names the field it reads with its example from the data picker's sources, any other string is marked text, a non-string value is a fixed value, and once a sample run has reached the step each key shows the JSON type the code really got.
- "Run code with sample" runs the Simulation panel up to this step with the panel's trigger body and settings, as "Test up to here" does. The step's output (in a focusable, escaped JSON view), or why it would fail, shows under the button, with a note when the draft changed since. A run that never reached the step, or one that didn't start or failed, says so there and points to the panel. The button is never disabled while it runs, so focus stays on it.
- "Use this output as the output schema" sets `output_schema` to a JSON Schema inferred from that output: every object key required and no others allowed, array items merged (integer and number widen to number, keys only some items have are optional), at most 100 keys per object and 6 levels. The schema stays in the generic JSON field to edit, and the change is one undo step.

### REQ-503 TypeScript SDK, part one: the typed definition builder (v2 Should, G12, size M)

Depends on REQ-228 (the generated client in `@relay/sdk`). Takes in the plan's REQ-379 (a TypeScript definition builder, promoted to Should), which has no entry of its own. Decision D-1593.

- `@relay/sdk` exports `defineWorkflow`, which takes the workflow's fields, its nodes as an object keyed by node id, and its edges as a second object keyed by the same ids, and returns the pack-shape definition (`RequestBody<'/workflows', 'post'>`) that `POST /workflows`, `/workflows/validate` and the CLI take. Nodes keep the order they were written in; an empty id or one that is a whole number (which a JavaScript object reorders) is refused.
- Factories for every pack node type (`httpRequest`, `condition`, `delay`, `notify`, `ai`, `approval`, `orderAction`) and trigger (`webhook`, `schedule`, `manual`) type the catalog's required params and enums. `step(type, params)` takes any other type, such as an extension node, with untyped params.
- The compiler checks what it can: an edge or `entry` naming an id that isn't a node, a `condition` without both `on_true` and `on_false`, or another node given `on_true`/`on_false`, is a type error. The same mistakes from JavaScript or a cast throw `DefinitionError` naming the node, before anything is sent.
- `ref('trigger.body.amount')` writes `{{trigger.body.amount}}`. Only `trigger.body` and `nodes.<id>.output` paths are accepted, matching the engine's template roots. It is path lookup only, with no expressions.
- Everything else stays with the server: `checkDefinition(client, definition)` sends the result to `POST /workflows/validate` and returns its `valid`, errors and warnings. The builder never repeats publish validation.
- Built from the builder, all four pack seeds (`wf_support_triage`, `wf_expense_approval`, `wf_slow_fulfillment`, `wf_runaway`) are deep-equal to `pack/data/seed_workflows.json`. A definition from the builder is accepted by `/workflows/validate` and publishes and runs through the generated client.
- Part two: package the SDK for use outside the monorepo (README with examples, licence files, a `pnpm pack` check of what the tarball holds).

### REQ-503 TypeScript SDK, part two: a package for projects outside the repo (v2 Should, G12, size S)

Decision D-1594.

- `pnpm sdk:pack [outDir]` (default `dist/sdk`) compiles `packages/sdk/src` fresh and packs, with `pnpm pack`, a tarball holding exactly the JavaScript and declarations for each source file, `README.md`, `LICENSE` (the repo's Apache-2.0 text) and a `NOTICE` that names the SDK and its one runtime dependency and claims nothing from `pack/`. No source maps, build info, sources or tests. It writes only to an empty folder or one holding earlier SDK tarballs.
- The packed manifest has the licence, `engines.node >=22`, the repository and directory, the same `dependencies`, and exports `types` and `default` only: no `@relay/source` condition, no `private`, no `devDependencies`.
- Unpacked into a project outside the repo with only its dependency beside it, the package imports in Node and builds a definition, and the README's quick start compiles against its declarations with `strict` and `skipLibCheck: false`. A wrong edge target in it is still a compile error.
- `packages/sdk/README.md` covers install from the tarball, a quick start that is `examples/quickstart.ts` verbatim (a test holds them equal), the client, the builder's exports and its errors.

### REQ-502 `relay` CLI for workflows kept in files (v2 Must, G12)

Extends REQ-228. Decisions D-740 to D-745.

- `relay login --url <url>` reads a token from standard input (never from an argument, so it stays out of shell history), checks it with `GET /workflows?limit=1`, and saves the url and token to `$XDG_CONFIG_HOME/relay/config.json` (else `~/.config/relay/config.json`), the file mode 0600 in a 0700 directory. A refused token is exit 1 and saves nothing. `relay logout` deletes the file. `RELAY_URL` and `RELAY_TOKEN` override the file, and the saved token is only ever sent to the saved url, so a `RELAY_URL` pointing elsewhere goes without it. A saved file that isn't a login (or can't be read) is ignored with a warning that names it, so `logout`, `login` and env credentials still work.
- `relay pull <workflowId>` writes the serving version's definition as stable JSON (object keys sorted at every depth, node order kept, two-space indent, final newline) to `--out <file>`, or to `relay/workflows/<id>.json`. A workflow with no serving version needs `--draft`, which pulls the stored draft. Secrets stay `[Redacted]`, which a later deploy reads as "keep the stored value" (D-132). An id that isn't a plain name (letters, digits, `_`, `-`) needs `--out`.
- `relay diff <file>` compares the file with the serving version (or with the draft when nothing serves, saying so) and prints one line per change: `+ path: value`, `- path: value`, `~ path: before -> after`, nodes matched by id, as REQ-221's diff does. The file's own secrets are redacted before the comparison and the print, so no secret value is ever shown and a change to a secret alone is not seen. It prints `no changes` when there are none. Exit 0 after a comparison; with `--exit-code`, 4 when there are changes. A workflow the server doesn't have is reported as new.
- `relay deploy <file>` checks the file's shape, then `POST /workflows/validate` where the profile has it, and stops with exit 1 before writing anything when the definition is invalid. It creates the workflow when the server doesn't have it, otherwise updates it, then publishes, printing publish's warnings and `deployed <id>` with the serving version when the api reports one. If publish fails after the update took a serving workflow out of service, it puts back the version that served (rollback where the profile has versions, else update and publish with the served definition) and says so, or says the workflow no longer serves when that fails too. When the file matches the serving version and the draft hasn't changed, it prints `unchanged <id>` and writes nothing; `--force` deploys anyway (the way to ship a secret-only change).
- `relay run <workflowId>` is `trigger --tail`, with the same options.
- `relay test <file>` runs the simulator (REQ-333) in the CLI's own process with no server and no network call, and prints one line per step, approval and the end. `--fixtures <file>` takes the rest of a `POST /sandbox/simulate` body (`trigger.body`, `ai`, `http`, `approvals`, `pins`, `stop_after`), checked by the same schema (a `definition` key, or a `stop_after` that differs from `--stop-after`, is refused rather than silently replaced); `--stop-after <nodeId>` ends after that node. The definition gets publish's checks with every optional v2 feature on (D-744). A definition or fixtures publish or the schema would refuse (including a fixtures file that isn't a JSON object) print each error and `invalid` and exit 1 before any step runs. Exit 0 when the simulation ends `succeeded`, or `stopped` at the node asked for; 1 when it ends `failed`, `cancelled` or `budget_exceeded`.
- The CLI ships as one file that `pnpm dlx` can run with no workspace install: `pnpm cli:bundle [outDir]` writes `relay.mjs` (every workspace package and dependency inlined, the CLI's package.json and the pack catalog embedded), a `package.json` with a `relay` bin and no dependencies, and `LICENSE`, `NOTICE` and `THIRD_PARTY_NOTICES.md`. Run from a folder outside the repo, the bundle answers `--version` and `relay test` with no other file. `pnpm pack` in that folder makes a tarball `pnpm dlx` runs.
- Exit codes: 0 success, 1 a refusal, an invalid definition, an unreachable api or a run that didn't succeed, 2 a usage error, 3 a tail that timed out, 4 `diff --exit-code` found changes.

### REQ-337 Workflow test cases (v2 Should, G7c, size M)

Depends on REQ-333, REQ-502 and REQ-505. Decisions D-1654 onward. A test case is the `relay test --fixtures` file that `relay preview` already runs from `relay/tests/<workflowId>/<case>.json`, plus an optional `expect`. Part one: the expectations, one checker shared by `relay test` and `relay preview`. Part two: saved cases in the api that round-trip to the same file. Part three: the console's Tests page.

Part one (D-1654):

- A case file may hold `expect` with any of `status` (the end status the simulated run must reach: `succeeded`, `failed`, `cancelled`, `stopped` or `budget_exceeded`), `path` (the node ids of the steps that succeeded, in order), `sends` (the side-effect steps tried, succeeded or failed, in order; an `http_request` GET is a read and never counts) and `outputs` (per node id, an object the node's last succeeded output must contain; nested objects match as subsets, arrays and other values must be equal). Unknown keys or values are `invalid_request` at `expect.<path>` and nothing runs. `expect` is taken out before the rest is read as the simulate request.
- A case with `expect` passes only when every key it names holds, whatever the run's end; a case without it passes when the run ends `succeeded` or `stopped`, as before.
- `relay test --fixtures` prints one `expected <key>: ...` line per mismatch and then `passed` or `failed` when the file has `expect`, and exits 0 only when it passes. `relay preview` adds the same lines to the case and counts the case as passed or failed by the same rule.

Part two (D-1655), production profile only:

- `PUT /workflows/{id}/test-cases/{name}` with `{case, revision?}` saves one case, where `case` is exactly a case file (fixtures plus optional `expect`, no `definition`) and `name` is its file name without `.json` (1 to 100 letters, digits, `_` or `-`). `revision: 0` creates only, the revision read replaces only that one, and none writes whatever is there; another revision is 409 `revision_conflict`. A workflow keeps at most 20 cases (`relay preview`'s cap): a new 21st is 409 `test_case_limit_reached`. A case is at most 64 KiB of JSON (413). Unknown keys are `invalid_request`.
- `GET /workflows/{id}/test-cases` lists the cases by name, each as the case file it was saved as with its revision; `DELETE /workflows/{id}/test-cases/{name}` removes one (404 when there is none). Deleting the workflow deletes its cases.
- `POST /workflows/{id}/test-cases/run` simulates every saved case against the workflow's stored definition with the same checker as `relay test`, and answers `passed`, `failed` and per case `status` (`passed`, `failed`, or `invalid` when the case or the definition can't run), the mismatch lines, the end status and the steps run. Nothing is sent and nothing is stored. A full simulator is 429 for the whole call.
- Reads and runs take `workflows:read`, writes take `workflows:write`. No run, worker or hook reads a case. The graded profile serves none of these routes.

Part two (b) (D-1657), the CLI:

- `relay pull <workflowId>` (without `--out`) and `relay pull --all` also write each saved case to `relay/tests/<workflowId>/<name>.json` under the repository root (where `relay preview` reads them), or under the working directory outside a Git checkout, as stable JSON, and name each local case file the server doesn't have, which they leave alone. The server's answer is untrusted: a case name that isn't 1 to 100 letters, digits, `_` or `-`, or a target that isn't a regular file (a link), is named and skipped with exit 1, and the folder must resolve inside the root. A failed read of a workflow's cases is named and exits 1; `pull --all` goes on with the rest.
- `relay deploy <file>`, after the workflow deploys or is unchanged, saves each case file in that folder whose content differs from the server's saved case, by name, and names each case the server has but the folder doesn't, which it leaves alone. A case file is read only as a regular file inside the folder (the preview's rule), and a link there is named; a bad name, invalid JSON, a body that isn't a case file, or a refused save is named and makes the exit 1, while the rest are still saved. A server without test case routes (graded) is named once and the exit stays 0. With no case files, deploy asks nothing about cases.
- A case pulled and deployed again unchanged sends no write.

Part three (D-1756), the console's Tests page, production profile only:

- `#/workflows/:id/tests`, linked from the workflow page, lists the saved cases by name with what each expects in words (the end status: "succeeded or stopped" with no `expect`, any end when `expect` names no status; the steps that succeed; what it sends; which outputs it checks) and when it was saved. With no cases it says how to add one.
- "Run all tests" runs every case once on the simulator and shows the counts as a status ("2 passed, 1 failed, 1 couldn't run"; failed and couldn't-run only when there are some), then on each case Passed, Failed or Couldn't run with the end status, the steps run and one line per mismatch. The button is held while a run is in flight; a refused run (for example a full simulator) shows the error and keeps the list.
- Delete removes a case, keeps focus on the page heading, and offers Undo, which saves the case back as new only.
- A failed delete shows its error on that case's card until the next run or delete; a viewer or approver sees no Delete. With no cases the page points to Save as a test case in the builder, `relay test`, and the API's `PUT` with a `{case, revision}` body (D-1817).
- Under another profile the page asks for no test cases and points to `relay test`; a token tab gets a note instead of the page.
- The builder's Simulation panel saves the result on screen as a test case (D-1757): a name (1 to 100 letters, digits, `_` or `-`, checked before any call) and "Save as a test case" store the fixtures that run used (no definition) with an `expect` of its end status, the steps that succeeded in order, and the sends it tried by the api's rule (left out when the catalog hasn't loaded). Saves create only: a name already taken says so and changes nothing. The form shows only under the production profile and only for a whole or up-to-a-step run whose draft hasn't changed since. Saved cases run against the definition the server holds, so when the draft differs from it the panel says to publish first and offers no form. A saved case links to the Tests page.
- A case over 64 KiB is refused with what to trim (big pins or the trigger body), not the raw `payload_too_large`. A "Saved the sample." note clears when the next run or sample save starts (D-1817).

### REQ-378 Git sync via the CLI (v2 Should, G12, size M)

Covered by REQ-502 and REQ-504, closed with D-1658.

- `relay pull` writes stable sorted JSON; `relay diff --exit-code` is the dry run of a push (exit 4 on changes, nothing written); `relay deploy` publishes through the API; a Git deploy's commit is kept on the workflow's Git link and in its audit row.

### REQ-380 Bundle export and import (v2 Could, G12, size S)

Depends on REQ-502 and REQ-223. Decision D-1658.

- `relay export [workflowId ...] --out <bundle.json>` writes `{relay_bundle: 1, workflows, secrets}`: the serving definition of each named workflow, or of every workflow, as the api reads it, and the sorted names of every `{"$secret": NAME}` they reference. No secret value is in a bundle. `--draft` takes stored drafts. A missing workflow, or one with nothing serving without `--draft`, is named and skipped with exit 1. A workflow whose webhook secret or a literal credential reads back as `[Redacted]` is named: a new target needs the value in the bundle, an existing one keeps its own.
- `relay import <bundle.json>` renames references by `--map-secrets OLD=NEW,...`, then checks every referenced name against the target's secrets (one with every version revoked counts as missing) where the target lists secrets. Only node params are read for references, and params nested deeper than 64 levels are refused. A missing name, a mapping no workflow uses, a bundle entry that isn't a definition, or an id that appears twice is named and nothing is written (exit 1). The secrets list is read only when the bundle references a secret; a key that may not list secrets (403) imports anyway and publish checks the names. Otherwise each workflow deploys as `relay deploy` does; one refused workflow is named and the rest still import (exit 1). `--dry-run` prints `would create`, `would update` or `unchanged` per workflow and writes nothing. A file that isn't a bundle, or a malformed map, is a usage error (exit 2).

### REQ-505 PR previews, part one: `relay preview` (v2 Should, G12, size M)

Depends on REQ-502, REQ-504 and REQ-327. Decision D-1596. Part two is the `relay-preview` GitHub Action that posts the result as one pull request comment and edits it on each push.

- `relay preview --base <commit>` runs in a Git checkout with no server, no token and no network call. It takes every `*.json` at the top of the workflows folder (`relay/workflows`, or the one `relay/relay.config.json` names) that differs between the commit and the working tree, untracked files included, as added, changed or deleted. A workflow whose test cases changed but whose definition didn't is previewed too.
- For each workflow it reports publish's checks with every optional feature on (as `relay test`), the definition diff in REQ-221's form with secrets redacted, the narration (REQ-327) before and after as a line diff, and each test case in `relay/tests/<workflowId>/*.json` (a `relay test --fixtures` file) simulated, with one line per step and the end. A case passes when the run ends `succeeded` or `stopped`. An invalid definition's cases, and cases past 20 per workflow, are listed as not run.
- The output is Markdown that starts with `<!-- relay-preview -->`. `--out <file>` writes it there and prints one line per workflow; otherwise it goes to standard output. Exit 1 when any definition is invalid or any case run doesn't pass, else 0, including when nothing changed; cases past the cap don't change the exit code. Log lines are JSON-quoted, so a path can't add a line or start a CI workflow command.
- The checkout is untrusted, fork pull requests included. A definition or case file is read only when it is a regular file of at most 1 MiB whose real path is inside the repository: a symlink, a folder, or a tests folder that leads outside is reported as invalid and never read. A file that fails in any other way (a definition nested deep enough to exhaust the stack, say) is reported as invalid without stopping the rest.
- Pull request text is untrusted. Paths and case names go on one line inside `<code>` with every character except letters, digits, space, `/` and `-` written as an entity (Markdown is still parsed between inline tags), every other value sits in a fenced block whose fence is longer than any backtick run in it, and control and bidi characters become spaces, so no content can close a fence, add a heading, mention someone or inject markup. The comment stays under GitHub's limit (60,000 characters); workflows that don't fit are named at the end.
- `--base` must name a commit; a value that is empty, starts with `-` or isn't a commit in the checkout is a usage error (exit 2).

### REQ-506 Deploy on merge, part two: the Action's deploy mode (v2 Should, G12, size S)

Decision D-1599.

- `relay deploy-changed [--base <commit> | --all] [--ref <branch>] [--pull-request <url> | --find-pull-request]` runs in a checkout with `relay/relay.config.json`. With no base, it reads each top-level workflow file's Git link and skips the file when HEAD is the linked commit, when the linked commit is newer than HEAD, or when the file is unchanged between them; anything else is deployed. A skipped file writes nothing. This mode refuses a shallow clone and fails a file whose link read answers anything but 200 or 404. In every mode, a second file carrying an id already deployed in the run fails. With `--base`, it deploys each top-level file added or changed between that commit and HEAD; an all-zeros base, or `--all`, deploys every top-level file. Each deploy is a Git deploy (REQ-504) that names HEAD and, when known, the pull request. A deleted file is listed and never archived. Every file is tried; one failure exits 1 after the rest, naming the count.
- `--find-pull-request` asks GitHub (`GITHUB_TOKEN`, `GITHUB_REPOSITORY`) for the pull requests of HEAD and keeps the one merged with HEAD as its merge commit. A direct push, a lookup that fails, or a link outside the pull request pattern deploys without a link and logs why.
- Bad options (both `--base` and `--all`, both `--pull-request` and `--find-pull-request`, a base that isn't a commit, a bad `--pull-request`, `--find-pull-request` without the GitHub variables, a folder with no relay config) are usage errors before anything is sent.
- The `relay-preview` Action gains `mode: deploy` with `relay-url` (https only) and `relay-api-key` inputs passed through `env`. `examples/github-actions/relay-deploy.yml` runs on `push` to `main` for `relay/**`, in a concurrency group that never cancels a running deploy, with `contents: read` and `pull-requests: read`, the key from a secret, and every action pinned by commit.

### REQ-506 Deploy on merge, part one: the version records its deploy (v2 Should, G12, size S)

Depends on REQ-504 and REQ-505. Decision D-1598. Part two is the Action's `deploy` mode on a push to the default branch.

- A Git deploy may send `Relay-Git-Pull-Request` (an https link of plain ASCII URL characters: a host, an optional port and a path, with no credentials, query or fragment, at most 500 characters) beside `Relay-Git-Commit`. With `RELAY_GIT_WORKFLOWS` on, the api keeps it only together with a valid commit header; a malformed link, or a link with no commit, is dropped and the write goes ahead.
- A publish that freezes a new version from a Git deploy records the commit and the pull request on that version. A publish whose definition equals the latest version serves it again and keeps what it recorded first; a rollback records nothing; a version published any other way records nothing.
- `GET /workflows/{id}/versions` and `GET /workflows/{id}/versions/{n}` show `git: {commit, pull_request}` or `null` (production routes; the graded OpenAPI is unchanged).
- The `updated`, `published` and `rolled_back` audit rows of a Git deploy carry `git_pull_request` beside `git_commit`, as they already carry the commit.
- The database refuses a version with a pull request and no commit, a commit that is not a full lower-case object id, and a link the api's pattern refuses.
- `relay deploy --pull-request <url>` sends the header on every write of a Git deploy; with `--no-git`, or with a link that isn't plain https, it is a usage error before anything is sent.

### REQ-505 PR previews, part two: the `relay-preview` Action (v2 Should, G12, size M)

Decision D-1597.

- `relay preview --report <file>` also writes the result as data: `version`, the base commit, the workflows the comment shows, totals over every workflow, and the first ten left out with their count, so a comment rendered from the report matches `--out`.
- `relay preview-comment <report.json> --head-sha <commit> (--pr <n> | --head <owner:branch>)` reads `GITHUB_TOKEN`, `GITHUB_REPOSITORY`, `GITHUB_API_URL` and `GITHUB_STEP_SUMMARY`. Empty variables count as unset. It refuses a file over 2 MiB or one that isn't a preview report (a strict schema with bounded sizes), renders the comment itself, and appends it to the job summary. It posts only to the one open pull request whose head is still the previewed commit, editing the earlier comment that starts with `<!-- relay-preview -->` and was written by `--author` (default `github-actions[bot]`) and creating one when there is none (it looks through 30 pages of comments); a comment by anyone else is never touched. A GitHub refusal, a moved head or no single matching pull request exits 1 with nothing posted; bad options (`--pr` and `--head` together or neither, a malformed `--head`, an API URL that isn't a URL) exit 2. Each GitHub call times out after 15 s.
- `.github/actions/relay-preview` is a composite Action with `mode: preview` or `mode: comment`. It builds the CLI from its own commit (frozen lockfile, install scripts off, the pnpm that commit pins through Corepack), skips the comment with a notice when the fork is gone, and pins every action it uses by commit. Event values reach its scripts through `env`, never inline in `run`.
- `examples/github-actions/relay-preview.yml` runs on `pull_request` with `contents: read`, checks out with full history and no persisted credentials, previews, and keeps the report as an artifact even when the preview fails. `relay-preview-comment.yml` runs on `workflow_run` with `actions: read` and `pull-requests: write`, never checks out the pull request, downloads that run's artifact and posts it. Both pin the Action by commit.

### REQ-504 Workflows kept in Git, part one: the api's Git link (v2 Should, G12, size M)

Depends on REQ-502 and REQ-221. Decisions D-1499 (D-GIT in the v2 plan: Git-managed workflows are read-only in the console, with a link to the file). Part two is the CLI: `relay/relay.config.json`, `relay pull --all` and `relay deploy` sending the commit and setting the link.

- The v2 flag `RELAY_GIT_WORKFLOWS` (off by default, refused under `graded`, hidden from graded `/ops/flags`, api only) adds `GET /workflows/{workflowId}/git-source` (`workflows:read`), `PUT` (`workflows:publish`) and `DELETE` (`workflows:publish`). With the flag off the routes don't exist and a stored link does nothing.
- `PUT` takes `repository` (an https url with no credentials, query or fragment, up to 500 characters), `path` (relative to the repository root, forward slashes, no `..` segment, no spaces, up to 500), `ref` (the branch, no spaces, up to 255) and `commit` (a full lower-case SHA-1 or SHA-256 id), and nothing else. It sets the link or moves it to the new values, audited as `git_linked` with the repository, path, ref and `git_commit`. Anything else is 400; an unknown workflow is 404. Migration `0081_workflow_git_sources.sql` holds the same checks, one row per workflow under the workspace RLS policies.
- `GET` answers `{ "git": null }` for a workflow with no link, else the link with `updated_by`, `updated_at` and `file_url`: the file at that commit on github.com (`/blob/`) or gitlab.com (`/-/blob/`), null for any other host. The console shows "Managed in Git" with that link (the console lane's part).
- `DELETE` detaches the workflow (204, also when there was no link), audited once as `git_unlinked`. The file in the repository is untouched.
- While a workflow is linked, `PUT /workflows/{id}`, `POST /workflows/{id}/publish`, a version rollback and a builder draft commit are refused with 409 `workflow_managed_in_git`, naming the repository and path, unless the request sends `Relay-Git-Commit` with a full commit id. A malformed header counts as none. A write that sends it records `git_commit` in its `updated`, `published` or `rolled_back` audit summary.
- The header is a guard against drift between the console and the file, not a credential: anyone who may publish may send it or detach the link.
- Under `graded`, routes, responses and the graded OpenAPI document are unchanged.

Part two, the CLI (D-1570):

- A repository opts in with `relay/relay.config.json` at its root: `{"repository": "<https url>", "workflows": "<folder>"}`, `workflows` optional (default `relay/workflows`), both held to part one's rules and nothing else allowed. A config that breaks them is a usage error (exit 2) that names the file.
- `relay deploy <file>` for a file inside such a repository first checks that Git has the file committed as it is (`git status --porcelain` empty for it), else exit 2 before any request. It then sends `Relay-Git-Commit: <HEAD>` on every request of the deploy and, after `deployed` or `unchanged`, `PUT /workflows/{id}/git-source` with the repository, the file's path from the root, the branch and the commit, printing `linked`. A detached HEAD needs `--ref <branch>`. A server without the feature (404) gets `not linked: ...` and the deploy still exits 0. `--no-git` deploys as REQ-502 does, with no header and no link; `--ref` outside a configured repository, or with `--no-git`, is a usage error.
- `relay pull --all` writes every workflow's serving version (`--draft`: stored draft) as stable JSON to the repository's workflows folder, else `relay/workflows` under the current folder, following `next_cursor` (graded answers one list). An id that isn't a plain name, or a workflow with no serving version without `--draft`, is named on stderr and skipped, and the exit is then 1. It takes no workflow id and no `--out`. `relay pull <id>` without `--out` writes to the same folder.

### REQ-384 Per-tenant secret bindings (v2 Could, G7, size M, GR)

Depends on REQ-223, REQ-224 and REQ-212. Decision D-1689 (redesigned per the wave 5 review, B2: the tenant is bound to the authenticated caller, never a body field, and the binding lives outside the definition).

- The v2 flag `RELAY_SECRET_BINDINGS` (off by default, refused under `graded`, hidden from graded `/ops/flags`, api only) needs `RELAY_SECRETS`; boot refuses it otherwise. With it off nothing reads or writes a binding, a key can't carry a tenant (400 naming the flag), and the routes don't exist.
- `POST /api-keys` takes an optional `tenant` (`^[a-z0-9][a-z0-9_-]{0,63}$`), fixed for the key's life, audited in the key's `created` summary and listed on the key. A key without one lists none.
- `PUT /workflows/{workflowId}/secret-bindings/{tenant}` (`secrets:manage`, no API key) replaces that tenant's whole map `{"bindings": {NAME: BOUND}}` (at most 50, both secret names); an empty map removes it. Each bound secret must have an active version (422 `secret_missing`). An unknown workflow is 404. Audited as `secret_bindings_set` with the tenant and the maps before and after, names only. `GET /workflows/{workflowId}/secret-bindings` (`workflows:read`) lists each tenant's map. Migration `0116_secret_bindings.sql` adds `workflow_secret_bindings` under the workspace RLS policies.
- A manual trigger by a tenant key pins, for each name the definition references that the tenant binds, the bound secret's current version under the definition's name, and records `{tenant, aliases}` on the run. When any tenant binds a referenced name and the caller's tenant doesn't, the trigger is refused 422 `secret_missing` and no run is created. A failure handler and a sub-workflow child keep their source run's tenant. Untenanted keys, sessions, the demo token, webhooks and schedules pin as before. A tenant key's Idempotency-Key request digest covers its tenant, so another tenant reusing the key and body gets 422 `idempotency_key_reused`, never the first tenant's run.
- The worker sends the bound secret at the pinned version; a revoked bound version fails the step `secret_revoked` naming it. A run with any alias needs the engine feature `secret_bindings`, which every worker with the secrets store declares, so an older worker never claims it, and the api's start guard checks it with the flag on.
- A re-run keeps the original run's tenant and pins the bound secret's current version; a key for a different tenant gets 403 `forbidden`. A tenant key re-running an untenanted run makes the new run its own. A recovered run copies the binding and its need for `secret_bindings`; a key for a different tenant confirming a recovery gets 404, as for a run it can't see.
- With the flag on, the production `GET /runs/{runId}` (full and `steps=summary`) shows a signed-in member or the operator token a tenant run's `secret_binding` (`{tenant, aliases}`, names only, D-1804), so the run page can name the tenant. An API key never sees it, whatever its tenant or scopes; a run without one has no such field, and nothing reads it with the flag off.
- Under `graded`, routes, runs, hooks, triggers and the graded OpenAPI document are unchanged: no binding is read, and `/hooks` never answers 422 for one.
- Console (part two, D-1831): in production with the flag on, the workflow page lists each tenant's bindings and saves one tenant's whole map, with one picker per secret name the definition references and only secrets with an active version offered; clearing every name removes the tenant, and a malformed tenant is refused before any call. The API keys form takes an optional tenant and each key shows its tenant. With the flag off or outside production neither control shows and no bindings read is made.
- Console run page (D-1873): a run that carries `secret_binding` shows a Tenant fact with the tenant's name. The Developer view also lists each referenced secret name, with the bound secret it came from where that differs. A run without one shows no Tenant fact.

### REQ-446 Scoped API keys for runtime settings (v2 Must, G9, size S)

Depends on REQ-212 and REQ-430. Decision D-685.

- In production with API keys enabled, a workspace bearer key with `settings:manage` can list settings at `GET /settings/runtime`, read one at `GET /settings/runtime/{key}`, and update one at `PUT /settings/runtime/{key}` with the expected version. A valid key without the scope and the demo token receive 403. Graded exposes none of these routes in HTTP or OpenAPI.
- Owner and admin cookie sessions retain access and must send `x-relay-csrf: 1` on writes. Bearer writes require no CSRF header, even if the request also carries a session cookie.
- A successful key write records the key ID as the editor and audit actor, with actor type `api_key` and channel `api`. The existing version check, value validation and atomic audit write apply.
- Of the admin routes, only runtime settings accept API keys. Key management, secrets, outbound webhooks, audit, retention and erasure stay session-only in the default production configuration.
- Migration `0039_api_key_settings_scope.sql` adds `settings:manage` to the allowed scopes while retaining existing grants. The validated constraint accepts the new scope and rejects unknown scopes. Rerunning migrations applies nothing.

### REQ-447 Admin test suite (v2 Must, G9, size M)
Depends on REQ-430 to REQ-446. Decisions D-1422, D-1584. Part one covers the wizard and the settings sections; part two covers members, keys, automation and the config round-trip.
- `test/browser/console-admin.browser.test.ts` drives the console in Chromium against a real api and Postgres, in `pnpm test:browser`.
- Setup wizard end to end: on a production deployment with `RELAY_SETUP_WIZARD` and no workflows yet, an owner names the workspace, confirms sign-in, sees that invitations need OIDC, continues and starts a blank workflow; the browser lands in its builder, the api reports setup complete with the new name, and a reload opens the console, not the wizard.
- Changed by an admin: run retention (Data and retention), a rate limit (Runtime limits) and a session timeout (Security), each through its form; the page shows the new value, and each change writes exactly one audit row (`retention_changed` on the workspace, `setting_changed` on the setting).
- Refused for an editor: the Admin nav hides API keys, Secrets, Outbound webhooks and Security; Members, Data and retention, Runtime limits, Security and System each say only admins and owners can use them and show no form; the api answers 403 to the same changes and writes no audit row.
- Graded profile: with no sign-in, the token tab gets "Settings need a signed-in session." on every admin section and no form or field, and the settings routes answer 404 to the demo token.
- Axe finds no WCAG 2.2 AA violation on any admin section in light or dark.
- Part two, members: an admin changes an editor's role to admin and removes another member; the page confirms each, and each writes one audit row (`role_set` with the old and new role, `member_removed`).
- Part two, API keys: an admin creates a key and sees its value once; the key reads `GET /runs`; after a typed-name revoke it gets 401. The trail holds one `created` and one `revoked` row for the same key and never the key value.
- Part two, automation: saving a secret and revoking its version, creating an outbound webhook, and pausing then resuming a schedule each write one audit row (`version_added`, `version_revoked`, `endpoint_created`, `schedule_paused`, `schedule_resumed`).
- Part two, config round-trip (REQ-445): the api exports the settings, an admin changes a runtime limit in the console, a dry-run import of the export lists that one setting with its before and after values and changes nothing, the applied import restores it, the page shows the old value after a reload, and the import writes one `setting_changed` row.

### REQ-448 Organization, workspace and project model (v2 Must, G9, size M)
Depends on REQ-210. Decisions D-900, D-901.

- Organizations own workspaces, and projects group workflows inside their workspace. Migrations 0046–0049 retain the default organization, seed one default project per workspace, and backfill unassigned workflows while preserving existing assignments. New workspaces receive a default project and new workflows inherit it. Add the workflow constraint as NOT VALID and validate it in a separate migration.
- Hierarchy tables use the workspace membership pattern for RLS and least-privilege API grants. A missing workspace context exposes no hierarchy rows, and neither project access nor workflow assignment can cross workspaces.
- With `RELAY_WORKSPACE_PROJECTS` enabled in production, sessions can read their active organization and workspace and list projects. Workspace admins and owners can rename their workspace, create or rename projects, delete empty non-default projects, and assign workflows within their workspace. Organization renames also require an organization owner or admin membership. The default project and projects containing workflows cannot be deleted. Writes require the session CSRF header. Each successful write appends one audit row in its transaction with the old and new name or project; a refused write leaves none (D-901).
- The flag is off by default and forced off in graded. Hierarchy routes and the workflow list's `project_id` filter accept sessions only and add no API key scope. The filter works with and without pagination and unfiltered list responses keep their existing shape. Publish the enabled contract in the production OpenAPI document and SDK types.


### REQ-493 OpenAPI importer (v2 Must, G10, size L)

Depends on REQ-207, REQ-311 and REQ-460. Decisions D-1290 to D-1296 and D-1298. Built in parts: part one, below, is the importer itself, a pure package that turns spec text into typed operations. Part two stores an import as a workspace integration and adds the api. Part three fetches a spec by URL through the SSRF guard; REQ-494 picks operations in the builder and maps auth to connections; REQ-496 adds the public-spec corpus.

Part one (`packages/openapi-import`, `importOpenApi(text)`):

- Reads OpenAPI 3.0.x and 3.1.x, as JSON (text starting with `{`, after an optional byte-order mark) or as one YAML 1.2 document with the core schema and no merge keys. Swagger 2.0, any other version, a non-object, a stream of several YAML documents and text that isn't valid JSON or YAML are refused (`unsupported_version`, `invalid_document`).
- Refused as a whole, with nothing imported: text over 16 MB, YAML text over 5 MB, or a YAML document that expands past 16 MB once aliases are read (`too_large`; the caps were 5 MB for both until REQ-496 measured real specs); a document whose aliases `yaml`'s expansion guard (`maxAliasCount` 100) stops, as it does a "billion laughs" document (`invalid_document`); nesting deeper than 128 levels, which includes a self-referencing alias (`too_deep`); a number JSON can't hold such as `.inf` (`invalid_document`); a `$ref` that doesn't start with `#` in a schema, a parameter, request body or response reference, or a path item, so remote and file references are never fetched (`remote_ref`); a `$ref` key anywhere else (a property name, an example, a default) is data; more than 2,000 operations (`too_many_operations`) or none (`no_operations`); more than 10,000 component schemas (`too_many_schemas`); an enum over 1,000 values (`enum_too_large`); a schema nested more than 64 subschemas deep (`schema_too_deep`); steps whose schemas and checks, plus the defs they use, come to over 24 MB of compact JSON, counting a shared component once per step that uses it (`output_too_large`).
- Each operation under `paths` (get, put, post, delete, options, head, patch, trace) becomes a step with an `id` (the operationId with anything outside `[A-Za-z0-9_]` turned into `_`, else `<method>_<path>`, made unique), a `name` (the summary, else the operationId, else `GET /path`), the method and path, a `params_schema` and an `output_schema`.
- `params_schema` is a closed object with `path`, `query` and `header` groups and a `body`, each present only when the operation takes it. Path-level parameters apply unless the operation lists one with the same name and location. Path parameters are always required; a group or body is required when any member or the request body is. Header names are lowercased; `Accept`, `Content-Type` and `Authorization` header parameters are ignored, as OpenAPI says; cookie parameters are dropped with a warning. The body is the first JSON media type (`application/json` or `application/*+json`); an operation whose required body has no JSON type is skipped, an optional one is dropped with a warning.
- `output_schema` is the schema of the first JSON 2xx response (`200` before `201` before `2XX`), else `{}`.
- Schemas come out as JSON Schema 2020-12: 3.0 `nullable` adds `null` to the type (and enum), or wraps the schema in `anyOf` with `{type: null}` when it has no single type; 3.0 boolean `exclusiveMinimum`/`exclusiveMaximum` take the bound's value; 3.0 `$ref` siblings are ignored, 3.1 siblings kept. `discriminator`, `xml`, `externalDocs`, `example`, `x-*` are dropped silently; `pattern`, `patternProperties`, `uniqueItems` (n² compares on object arrays), `enum` or `const` holding objects or arrays (deep compares), formats outside the linear set (the engine's input_schema formats, so no `url`, plus `byte`, `int32`, `int64`, `float`, `double`, `password`, `binary`), keywords Ajv's strict mode refuses alone (`then` or `else` without `if`, `if` without either, `minContains`/`maxContains` without `contains`), `$dynamicRef` and other keywords outside the kept subset are dropped with a warning, so a spec's regex never runs on step input and every step schema compiles. `nullable` in a 3.1 spec and `nullable` beside a 3.0 `$ref` are dropped with a warning.
- `#/components/schemas/<name>` references stay references, to a shared `defs` map, so cyclic schemas stay finite. Each operation lists the defs it reaches, and `standaloneSchema` attaches them for Ajv. Only defs some imported operation reaches are returned.
- Each operation also carries `params_check` and `output_check`: its two schemas cut down to the engine's linear input_schema grammar (D-360), which is what a step checks at run time (`compileCheck` wraps a check so any value can be checked). The full schemas are kept for the builder and docs and are never compiled against step values. The cut: `$ref` targets and `allOf` parts are merged into one subschema (first value wins for a scalar keyword, properties and required are unioned, `additionalProperties: false` stays only while every name made it in); `type`, `properties`, `required`, `additionalProperties`, `items`, scalar `enum` (at most 100 values) and `const`, the engine's formats and size and number bounds are kept; `anyOf`, `oneOf`, `not`, `if`/`then`/`else`, `prefixItems` (and `items` beside it), `contains`, `propertyNames`, `dependentSchemas`, `dependentRequired`, `unevaluatedProperties`, `unevaluatedItems`, `minContains`/`maxContains`, larger enums, objects over 100 properties and anything below 16 levels are left unchecked. A check spends at most 1,000 units while it is built (one per part, ref, `allOf` entry and property name), merges each def at most once per subschema, and is shared by every operation that refers to the same def at the same depth; past the budget the rest goes unchecked. So a check accepts every value the full schema accepts (counting own properties only: a full schema compiled without Ajv's `ownProperties` also lets an inherited name like `constructor` meet `required`), and its cost is linear in the value.
- A check holds at most 1,000 subschemas once written out, counting a shared def at every place it appears. A schema that refers to itself more than once (a tree node with `parent` and `children`) is checked to the deepest level that fits, the same depth on every branch, and left unchecked below it (D-1298).
- A response, request body or parameter component shared by many operations is converted and checked once; each operation gets the same converted object (and the same output check).
- An operation that can't be typed is skipped with a reason while the rest import: a local reference to anything but a whole component (`unsupported_ref`), a reference to a component that isn't there (`missing_ref`), a schema the 2020-12 meta-schema refuses (`invalid_schema`), a required non-JSON body (`unsupported_body`) or a parameter without a name or with an unknown location (`invalid_operation`). Parameter, request body and response references follow at most 8 hops. A path item given by a local reference is skipped as `unsupported_ref`.
- Server URLs are trimmed; empty ones and ones over 2,048 characters are left out. They are never fetched here.
- A `__proto__` property name stays a plain key in every output object; nothing a spec says can set a prototype.
- The package does no I/O: lint bans HTTP clients, the database and node I/O modules in it.

Part two (api, production profile, `RELAY_OPENAPI_IMPORT`, off by default and forced off under graded):

- `PUT /integrations/{name}` takes `{"spec": "<OpenAPI text>"}` (JSON or YAML, at most 16 Mi characters; the route's body limit is 32 MiB so JSON escaping fits). The name follows the secret and connection name rule. It needs `settings:manage` (an admin, or a key with that scope).
- The import runs on a worker thread before any transaction opens: one at a time per api process, 15 s, a 192 MB heap. A second concurrent import answers 429 `rate_limited` with `Retry-After: 5`. A refusal by the importer, a timeout or a thread that dies answers 422 `spec_refused`, with the importer's code (or `import_timeout`, `import_crashed`) as the one detail, at path `spec`; nothing is stored.
- A spec that imports is stored as the integration's next version in one transaction with one audit row (area `platform`, `integration_version_added`, with the version, spec SHA-256, title, operation and skipped counts, never the spec). It answers 201 with the integration. Text that is byte for byte the current version's (same SHA-256) stores nothing, writes no audit row and answers 200.
- Two imports of one name at once are numbered one after the other: the second waits for the first's row lock, so a first import racing another lands as versions 1 and 2.
- `GET /integrations` lists each integration's current version (name, version, title, API version, operation count, updated). `GET /integrations/{name}` adds the OpenAPI version, servers, operations in spec order (id, name, description, method, path), skipped operations, warnings, and the newest 50 versions with their spec hash and operation count. `GET /integrations/{name}/operations/{operation_id}` returns one operation of the current version with its full schemas, its `params_check` and `output_check`, and only the defs it reaches. The three reads need `workflows:read`. An unknown name or operation is 404.
- Storage: `integrations` points at its current version; `integration_versions`, `integration_defs` and `integration_operations` are append-only. The api role may insert and select them and update only the pointer and its time; nothing is deleted. All four hold rows to the api's workspace through row-level security.

Part three (fetch by URL, same flag and scopes):

- `PUT /integrations/{name}` also takes `{"url": "https://…"}` instead of `spec` (one or the other; both is 400). The URL must be https with no user name or password and at most 2,048 characters, both as sent and once normalised (percent-encoding can grow it); anything else is 400 before anything is fetched. A body with neither or both fields is 400 "send exactly one of spec (the text) or url".
- The api fetches it once with one GET through the SSRF guard with no allowlist, so only public addresses are reached (a private, loopback or link-local answer is refused as `destination_blocked` and nothing is sent). No redirect is followed (`fetch_redirected`, give the final URL); a non-2xx answer is `fetch_failed`; no answer within 15 s is `fetch_timeout`; a body over the importer's 16 MB is `too_large`. Each is 422 `spec_refused` with the code as the one detail, at path `url` (as is an importer refusal of fetched text), and its message names the status or class, never the URL. At most 2 fetches run at once per api process; a third answers 429 with `Retry-After: 5`.
- The fetched text is then imported and stored exactly like an inline spec, including the same-text check. The version records `source_url`: scheme, host and path only, so a signed link's query or fragment is never stored, answered or audited. A spec sent inline records null. `GET /integrations/{name}` shows the current version's `source_url` and each listed version's.

### REQ-494 Imported operations in the builder (v2 Must, G10, size M)

Depends on REQ-493, REQ-480, REQ-318, REQ-327 and REQ-460. Decisions D-1510 to D-1519. Built in parts: part one keeps what the builder needs from the spec, and part two stores and serves it. Part three adds the `call_operation` step that runs a pinned operation (D-1510): first the engine and worker (D-1514), then connection credentials, the publish check and the idempotency badge. Part four adds the builder's operation picker, form, connection choice, badge and narration.

Part one (`packages/openapi-import`):

- Each operation carries `tags`: its spec tags in order, whitespace folded, exact duplicates dropped, at most 20 of at most 60 characters, from the first 100 entries. A missing or non-array `tags` gives `[]`.
- The import carries `auth_schemes`, `components.securitySchemes` mapped to the connection types that can carry them (at most 50, in spec order, names up to 100 characters): HTTP `bearer` to `bearer`; HTTP `basic` to `basic`; an `apiKey` in a header to `api_key` with the header name lowercased; `oauth2` with a client-credentials flow to `oauth2_client_credentials` and with an authorization-code flow to `oauth2_authorization_code`, each flow with its own token (and authorization) URL. Every value kept is one the connection contract accepts: URLs only when https with no user info, query or fragment, holding no control character or lone surrogate, and at most 2,048 characters once normalised; at most 100 distinct scopes, each an RFC 6749 scope token of at most 200 characters, and only as many as fit one connection `scope` of 1,000 characters joined by spaces (any other is left out, never cut; D-1796). Anything else is `unsupported` with a reason and no connection type: an API key in the query, a cookie or no valid place, a header name that isn't a valid header or that Relay sets itself (`Idempotency-Key`, `Host`, `Content-Type`, `Content-Length`, `Transfer-Encoding`), digest and other HTTP schemes, OpenID Connect, mutual TLS, and OAuth2 with only implicit or password flows. A scheme that isn't an object or has an unknown type is left out.
- Each operation carries `security`: its alternatives as lists of scheme names, its own `security` replacing the spec's, `[]` when it needs none and an empty list when auth is optional. Only the first 100 requirements are read, at most 20 alternatives are kept, and an alternative needing more than 5 schemes, naming a scheme not in `auth_schemes` or naming an `unsupported` one can't be met and is left out, as is a repeat of the same set of schemes. When that leaves none of a non-empty list, `security` is null. The import warns once per spec, naming the first such operation and how many others there are, in a warning slot kept free for it (D-1796).
- Tags, security lists and the schemes count toward the 16 MB output cap. A tag or scheme name holding a NUL or a lone surrogate is left out rather than refusing the spec.
- Spec text stays data: nothing here is fetched or sent, and a `__proto__` scheme name stays a plain key.

Part two (api, same flag and scopes as REQ-493, D-1512):

- Migration 0075 stores each version's `auth_schemes` as a list of `{name, scheme}` in spec order (null for a version imported before it) and each operation's `tags` (at most 20, no nulls) and `security` (an array, or JSON null when unmet).
- `GET /integrations/{name}` adds `auth_schemes` (null when unknown) and each operation's `tags`. `GET /integrations/{name}/operations/{operation_id}` adds `tags`, the version's `servers`, `security` (left out when the version's auth is unknown) and `auth_schemes` with only the schemes its `security` names (null when unknown).
- `?version=N` on the operation read returns that version's operation, as a step that pins one will; a version or operation that isn't there is 404, and anything but a whole number from 1 is 400.
- Putting the same text again adds a new version, with its audit row, when the current version's auth is unknown, so an admin can record it without changing the spec. Otherwise the same text still stores nothing.
- The builder searches the operations the detail lists (at most 2,000) by name, id, path and tag in the console, so there is no search route.

Part three, engine and worker (extension catalog, production with `RELAY_OPENAPI_IMPORT`, D-1514):

- A `call_operation` node names `integration`, `version`, `operation` and the operation's `method` as written, with templatable `path`, `query`, `header` and `body`. A whole-string `{{path}}` in those four keeps its value's type, as in a code step's input (D-955), because the check is typed.
- The worker reads the pinned operation in the run's workspace when the step runs: its method, path, the version's servers and the two checks. Migration 0080 lets the worker role read only those columns, and nothing else of an import. A missing operation, or one whose method isn't the step's, fails `operation_unavailable` for good; a database failure while reading it hands the lease back with backoff, so the run retries (no retry policy needed), and a stored row the worker can't read fails `operation_unavailable` for good. TRACE is never sent.
- `{path, query, header, body}` must pass the operation's params check, with header names lowercased, or the step fails `invalid_params` and nothing is sent. So does a body on GET or HEAD, an empty path value, `.` or `..`, a non-scalar path, query or header value (a list of scalars in `query` goes out as one pair per item), and a header Relay sets itself (`Host`, `Connection`, `Content-Length`, `Content-Type`, `Transfer-Encoding`, `Idempotency-Key`).
- The call goes to the first server that is an absolute http or https URL with no `{variable}`, query or fragment, or fails `invalid_url`; path values are percent-encoded. It uses the worker's client, so the SSRF guard, timeout and response cap apply. GET, HEAD and OPTIONS are reads with no step key; any other method is a side effect with the `{run_id}:{step_seq}` key and the dispatching checkpoint. The client now sends PATCH, HEAD and OPTIONS.
- A 2xx body must pass the output check, or the step fails `output_mismatch` with the send recorded; a 2xx with an empty body is not checked. The output is `{status, body}`. A non-2xx fails as an `http_request` does.
- Compiled checks are cached by their content, 64 at most, so a large one compiles once per worker.
- Publish compiles the checks of every operation it pins before its transaction and hands validation that set (D-1795), so other publishes evicting them from the shared cache can't make it compile while the transaction is open.
- A run with a `call_operation` node needs `call_operation_step`. A worker declares it, and registers the step, only with `RELAY_OPENAPI_IMPORT` on; with that flag on the api starts only when every live worker declares it, and without it the api's catalog has no `call_operation`, so publish refuses one.
- Credential headers in `header` are redacted in stored step inputs and in served definitions, and restored on a PUT only for the same pinned operation, as `headers` are (REQ-045).

Part four, console (builder only, D-1630):

- A `call_operation` step's integration, version, operation and method are picked, never typed. The picker lists the workspace's imported integrations, then searches the chosen one's current operations (at most 50 shown, TRACE never, since the step has no TRACE method) by name, id, path, method, tag and description. Every word must match, name and id hits come first, and spec order holds otherwise. Picking reads the operation and then, as one undo step on the latest draft, pins the current version and the method in upper case. It keeps the `path`, `query` and `header` values the new operation still takes, `body` when it takes one, and `auth` only within the same integration, since a connection allows one server's origin. It drops the rest. When the read fails, nothing changes and the picker says so. With nothing imported, it says how an admin imports a spec.
- A pinned step shows its method, path and name, the pinned version, and the latest import's version when it is newer; picking again is the only way to move. An operation that can't be read says publish refuses it.
- The idempotency badge passes the pinned operation's first usable server, chosen as the worker does, so the vendor preset applies; an operation that doesn't load is badged as if it had no server, which can only understate.
- Once the pinned operation loads, `path`, `query` and `header` are drawn as one field per parameter of its `params_schema` (required, enum choices and description shown; templates allowed in text), each stored as the type its check expects, so `25` in an integer field is the number 25 and a template stays text; the typed text stays as typed meanwhile, so `1.05` isn't cut short at `1.0`. Header parameters match whatever the spelling. `body` stays a JSON field, hidden when the operation takes none and the step has none. Until it loads, or when it can't, the plain JSON fields stay.
- Credentials: for each header the chosen security alternative needs, a select offers only the connections whose type carries that scheme (`GET /catalog/connections` now sends each connection's `type`, still nothing about its origins or credentials), and writes `{"$connection": name}` under that header. With several alternatives a person picks one, and switching clears the headers only the others needed. The form says when the operation needs none, when it needs a scheme no connection can carry, when its version predates recorded auth, and when connections are off. In those cases, and whenever `auth` holds a header no alternative needs, the plain `auth` JSON field stays, so a value set some other way can be seen and cleared. The chooser shows the alternative the step's `auth` already fills.
- The narrator reads a step as "Calls METHOD operation on integration version N."
- The operation reads use the integration key layout (`['integrations', name, 'operations', id, version]`), so invalidating an integration covers its operations. A pinned version never changes once imported, so its read is kept for the session.

Simulation (G12, D-1881 to D-1883):

- `POST /sandbox/simulate` runs a `call_operation` step with the executor a worker uses. The api reads each pinned operation (method, path, the version's servers and the two checks; at most 30 per request, each pin once) before the simulation thread starts, since the thread has no database. A pin with no row fails its step `operation_unavailable` as not imported, as a run would; one past the cap, or whose read failed, fails with the same code saying it could not be read and why. A version past Postgres's integer range is not read. The step's `http` fixture answers the call, 200 `{}` when left out, and the output check applies to that answer; nothing is sent.
- Connections aren't opened in a simulation, so their allowed origins and state are checked only in a run; a header spelled like one a connection fills is refused, as at publish.
- A connection reference in a simulated step's header, on `call_operation` and `http_request` alike, shows as `[connection NAME]`, never a credential, as a secret shows as `[secret NAME]`.
- An end-to-end test imports Stripe's and GitHub's real specs from the importer corpus (REQ-496), checked against their pinned SHA-256 and pointed at a local vendor, then builds a typed step from each operation read, simulates it, publishes it and runs it with a worker process.

### REQ-495 Import updates and versioning (v2 Should, G12, size M)

Depends on REQ-493. Decisions D-1530, D-1532 and D-1534. Built in parts: part one, below, compares stored versions; part two flags the published workflows whose `call_operation` steps (REQ-494) pin the older version on a changed operation; part three shows a diff in the console.

Part one (api, production profile, `RELAY_OPENAPI_IMPORT`):

- `GET /integrations/{name}/diff?from=&to=` compares two stored versions of an integration, by operation id: `added` and `removed` operations (id, name, method, path) in spec order, and `changed` operations with their changes. `to` defaults to the current version and `from` to the version before `to`; either may be any stored version, in either order, and a version against itself has no changes. It needs `workflows:read`. A version that isn't stored, or an unknown name, is 404; a `from` that would be 0 (the first version, compared by default) is 400 `invalid_request` "version 1 has no earlier version to compare"; a version that isn't a whole number from 1, or another query field, is 400.
- Each change names where it is (`endpoint`, `params` for what a step sends, `output` for what it reads back), the shared def it is in by its name in the newer version (the older one's when only the older side was a def; null for the operation's own schema), a JSON pointer into that def or schema (a property name over 120 characters is cut and ends in `…`, and a message cuts a place past 300 characters), a kind and a message. A change inside a def is reported once per operation that reaches the def, directly or through other defs, however many times or cycles it is reached.
- A change is `breaking` when a step that worked against the older version can fail or misread against the newer: a moved path or another method; changed security alternatives (REQ-494), compared only when both versions recorded them, since a connection set up for the old schemes may not carry the new; for params, a type or value no longer accepted, a newly required field or required name, a field dropped from a closed object, a closed object, a tighter bound, a format added or changed; for output, a field no longer returned, a field now optional, a type or value newly possible, a looser bound, a format dropped or changed. The reverse of each is listed and not breaking, as are new optional request fields, new output fields and newly deprecated fields. Titles, descriptions, defaults and examples are not changes. A `$ref` beside other keywords is read as one object with its def when nothing in either reads its neighbours, else compared as the ref and the rest, both of which must hold; a ref on one side only is followed into its def, each pair of schemas with a ref is compared once per diff however often it is reached, and defs that only point at each other are `composition_changed` and breaking. Removing a field from a request object breaks unless the newer object takes any other name as it is (no `additionalProperties` or `unevaluatedProperties` rule); a `multipleOf` change is tighter when the new value is a multiple of the old, looser when the old is a multiple of the new, and both otherwise. `allOf`, `anyOf` and `oneOf` with the same number of parts are compared part by part; any other change to them or to another keyword (`not`, `if`, `prefixItems` and the like) is `composition_changed` and breaking, since whether old values still fit isn't checked. A removed operation makes the diff `breaking` too.
- Each changed operation lists at most 50 changes, breaking first, and one diff at most 2,000 across its operations; `truncated` marks an operation with more than it lists, which still says whether it breaks. A diff does at most 2,000,000 units of work (one per subschema or ref pair compared, per property or required name listed and per JSON node read to compare values, a long string once per 64 characters), and yields to other requests between pieces of it; an operation past that has one `not_compared` change and counts as breaking.
- Only operations kept in both versions whose stored schemas, endpoint or reached defs differ are read in full: the comparison is done in the database on each operation's stored schemas and on each def, so an unchanged operation's schemas never leave it. One diff runs at a time per api process; another meanwhile answers 429 `rate_limited` with `Retry-After: 5`.
Part three B, connections (with `RELAY_CONNECTIONS`, D-1516):

- `auth` maps header names to `{"$connection": "NAME"}` references. Publish refuses `auth` without connections, any value that isn't a reference (a literal or a template), a reference anywhere else in the node, and a `header` that names an `auth` header in another case. The trigger pins each connection named, as for `http_request`.
- The worker opens each pinned connection just before the call and allows it only for the pinned operation's server origin, or the step fails `destination_blocked` and nothing is sent. `auth` headers are sent after the params check and are not part of it.
- An hmac connection signs the exact body bytes sent into its header; an OAuth2 token refused with a 401 is refreshed and sent once more.
- Stored inputs keep the references, never the opened values. A worker that can't read operations fails such a step `connection_unusable`.

Part two (api, same route, decision D-1532):

- The diff lists `workflows`: each published workflow whose serving version has a `call_operation` step that pins `from_version` of the integration (a literal integration name and a version number equal to it) on an operation the newer version removes or changes. Each lists its id, name, serving version and those steps (node id and operation id) in definition order, workflows by id. A step is `breaking` when its operation is removed or changed in a breaking way, and a workflow when any of its pinned steps is, listed or not. Drafts, steps pinned to another version, other integrations and other workspaces are not listed. At most 1,000 steps are listed; `workflows_truncated` marks more. A workflow name or node id over 200 characters is cut and ends in `…`. Steps are read only after the comparison, for exactly the operations it found removed or changed.
Part three C, publish check (api, D-1517):

- Publish reads the operations that `call_operation` nodes pin, at most 30 distinct, before its own transaction, and compiles their checks there. It refuses with `invalid_operation` (422, production only) when a pinned operation isn't in the workspace or the node's `method` isn't the operation's.
- When `path`, `query`, `header` and `body` hold no template, they must pass the operation's params check, and must not name a header twice, or publish refuses with `invalid_operation`. A stored params or output check that won't compile is refused too. Templated values are checked when the step runs.
- A failed read, pins past the cap, or a draft that changes between the read and publish leave the node unchecked: publish goes on and the run-time checks still apply.

Part three D, idempotency badge (REQ-480 arm, D-1519):

- A `call_operation` with GET, HEAD or OPTIONS gets no badge, since it sends no step key.
- A write uses the vendor preset of its pinned operation's server, when the caller knows it. Otherwise the weakest declaration among its `auth` connections decides, else the badge is unknown. A `url` param, a `$connection` in `header` and the spec's own Idempotency-Key parameter never count.
- The re-run preview lists a `call_operation` write as could-happen and a read as not. The previews don't read the pinned server, so they never show a vendor preset for it.

Part three (console, signed-in session, decision D-1534):

- Where `RELAY_OPENAPI_IMPORT` is on, `#/integrations` lists the imported APIs (name, title, current version, operation count, last update). One with more than one version links to `#/integrations/{name}/changes`; one with a single version says so. Where the flag is off the list is left out and never requested.
- `#/integrations/{name}/changes?from=&to=` shows a diff: two version pickers (every listed version, plus one named in the address), a one-line verdict, the published workflows on the older version first (each linking to its workflow page, with its pinned steps and which break), then removed, changed (each change with where it is, its message and whether it breaks) and added operations. Picking a version puts it in the address. Left out, the api's defaults apply. With one version stored, no diff is asked for. Truncated lists say so, and a refused diff (such as 429) shows the error with Try again.

### REQ-452 Multi-org readiness tests (v2 Should, G9, size S)
Depends on REQ-448. Decision D-1194.

- A test database seeded with two organizations of two workspaces each, every workspace holding a workflow, a run waiting on an approval, its job and step, and each org an `org_settings` row, proves the schema and repositories hold one org's data away from another's.
- The second org and its workspaces are plain inserts. Each new workspace gets its own default project, and `migrate` then has nothing to apply, so a deployment that allows a second org needs no migration. v2 has no "one org" setting to switch: nothing in the api creates an org, so the limit is that path, not the schema.
- The api role, with its transaction set to any of the four workspaces, reads only that workspace's workflows, runs, jobs, steps, approvals, project and workspace row, and only its own org and that org's settings.
- The api role can't insert a workflow into another org's workspace or a setting into another org, and its updates to another org's run, approval or setting touch no row.
- The scoped repositories on the api role return only their workspace's workflows, runs and approvals, find nothing by another org's ids, and the hierarchy repository reports the workspace's own org. With the repository filter dropped, row-level security alone still returns only that workspace.
- The worker role still sees every workspace in every org, since it claims across them.

### REQ-496 Importer test corpus (v2 Must, G12, size S)
Depends on REQ-493. Decision D-1297.

- Offline, in `packages/openapi-import/test/unit/corpus.test.ts`: Petstore-shaped specs in OpenAPI 3.0 (JSON) and 3.1 (YAML), and a 3.1 spec with a self-referencing schema, a mutual cycle, `oneOf` with a discriminator over `allOf` branches, and `anyOf` with `null`, import with nothing skipped. Every step's run-time checks compile, and the full schemas validate nested cyclic values and refuse a value missing a branch's own field.
- Offline: each malicious spec in the corpus is refused with its own code in under 3 s: remote, relative-file and protocol-relative `$ref`s, a path item `$ref` to a file, billion-laughs YAML, YAML aliases expanding past the size cap, a self-referencing alias, YAML over its cap, JSON over its cap, an enum past 1,000 values, schema and document nesting past their caps, more than 2,000 operations, more than 10,000 component schemas, shared components copied past the output cap, and Swagger 2.0.
- Offline: a JSON spec just under the 16 MB cap with 2,000 operations imports with nothing skipped, and one the size of GitHub's goes through `PUT /integrations/{name}` (route body limit and import thread included) and stores all 2,000 operations.
- Online, by hand: `pnpm eval:openapi` fetches Stripe, GitHub, two Twilio specs (one YAML) and the OpenAPI Initiative's Petstore 3.0 and a 3.1 example, each pinned to a commit and a SHA-256 in `examples/openapi-corpus/manifest.json`, imports each and checks the operation count and skip reasons recorded there, and that every step's checks compile. A manifest entry on a branch name or without a full hash is refused. Results are in EXPERIMENTS.md.
- To fit the real specs, the importer's caps change (D-1297): JSON text up to 16 MB (GitHub's is 14.5 MB), YAML text stays at 5 MB (it takes about 30 bytes of heap per byte to parse, JSON about 6), the output cap goes from 16 to 24 MB (Stripe's comes to 15 MB), the route body limit from 12 to 32 MiB, and imports run one at a time per api process on a 192 MB heap instead of two on 512 MB each, so the thread and the api fit the api pod's 512 Mi limit. A 5 MB YAML spec peaks at about 170 MB.
- Stripe imports 510 operations and skips 102 whose required request body is form-encoded (`unsupported_body`); its optional form bodies are dropped with a warning. HTTP steps send JSON only, so form-encoded bodies wait for a step that can send them.

### REQ-451 Projects as folders, part one: nesting (v2 Should, G9, size M)
Depends on REQ-448. Decision D-1180.

- A project may sit under a parent project in the same workspace, at most five levels deep. The default project stays at the root. The database refuses a parent in another workspace, a parent that is the project or one of its own projects, and a tree past five levels, whoever writes the row; two moves racing to close a loop end with one moved and one refused. A parent change at any level above READ COMMITTED is refused (`projects_parent_isolation`), because its tree walk would read a snapshot from before the lock.
- `POST /projects` takes `{name, parent_id?}`. `PATCH /projects/{id}` takes `{name?, parent_id?}`, where `parent_id: null` moves to the root; an empty body is 400. A missing parent is 404 `not_found`; a loop, a tree past five levels or moving the default project is 409 `project_move_invalid` (production only, like `project_not_deletable`). Each rename and each move appends its own audit row (`project_renamed`, `project_moved` with the old and new parent); a refused write, or a move to the parent the project already has, appends none.
- A project that still holds projects can't be deleted (409 `project_not_deletable`).
- Projects in responses carry `parent_id`. `GET /workflows?project_id=…&include_subprojects=true` also lists the workflows in the project's nested projects, paged or not; `include_subprojects` is `true` or `false` and needs a session like `project_id`.
- Same flag and roles as REQ-448: production only behind `RELAY_WORKSPACE_PROJECTS`, sessions only, admins and owners write. The graded OpenAPI document is unchanged.

Part two, the console (D-1182):

- Settings > Admin > Projects (`#/settings/admin/projects`) shows the workspace's projects as nested lists. Admins and owners rename and move a project in one form whose Save sends only what changed, create a project inside any project, and delete one after a confirm; the parent choices leave out the project itself, its own projects and any parent that would make the tree deeper than five levels. Other members read the tree with no controls. An api refusal shows as an error and leaves the tree as the api holds it. The default project has no parent field and no delete.
- The workflows list opens a project as a folder at `#/workflows?project=…`: a breadcrumb from All workflows, the projects inside it as folder links, and its own workflows (`project_id`); "Include nested projects" (`nested=1`) adds theirs (`include_subprojects=true`). With no project the list is every workflow, as before, with the top-level projects as folders.
- The Projects link, the page and the folders appear only when the api's boot flags report `RELAY_WORKSPACE_PROJECTS` on under `production`; otherwise the console makes no project call and ignores a project in the address. An address naming a project waits for the flags before reading the list.

Part three, project grants (D-1183):

- A project grant gives one member below admin a cap (`viewer`, `approver` or `editor`) inside a project and every project below it. On a workflow there, the member's role is their workspace role lowered to the lowest cap above the workflow, then raised by a per-workflow grant on that workflow if they have one. A cap never raises a role. Admins and owners are never capped, and a grant for one is refused with 409 `project_grant_invalid` (production only).
- A session that a cap could narrow for an action is checked against the route's own workflow, run or approval, not just the workspace; reads stay open because no cap is below viewer. Starting or stopping a bulk cancel or rerun is refused to such a session, since the filter could reach a capped project. Setting the role a member already has writes no audit row, and the write re-checks under the membership lock that the caller is still an admin or owner.
- `GET /projects/{id}/grants`, `PUT /projects/{id}/grants/{userId}` (`{role}`) and `DELETE /projects/{id}/grants/{userId}` are for workspace admins and owners with a session. A missing member or project is 404. Each set and removal appends an audit row (`project_grant_set` with the old and new role, `project_grant_removed`). A grant goes with its project or the membership it names. Row-level security holds grants to the workspace.
- Same flag as parts one and two; the graded OpenAPI document is unchanged. Grants and caps live in the database, so the api reads them on every signed-in request and a change takes effect on the next one.

Part four, the console screen for caps (D-1185):

- In Settings > Admin > Projects, each project has an "Access for {name}" section for admins and owners. It reads the project's caps only when opened, lists each capped member with their cap, and lets an admin change a cap, remove it, or add one for a member below admin who has no cap there yet. Admins and owners are not offered.
- Saving a cap that didn't change sends nothing and says so. A refused write shows the api's message and reads the caps and the member list again. Members without admin access see no access sections.
## v2 G8 AI gateway

### REQ-410 Gateway ADR and productised deployment (v2 Must, G8, size S)

Decisions D-760 to D-762.

- [ADR-0006](../docs/adr/0006-ai-gateway.md) records the G8 design rules: only the gateway holds provider keys (envelope-encrypted in the `prism` schema, write-only, shown as the last 4 characters and a fingerprint), and the worker holds one gateway virtual key per workspace in Relay's secrets store; the console talks only to the Relay api, which proxies gateway admin calls behind `can()` and audits them; the workflow definition doesn't change and the run snapshot pins the route version; the gateway makes one pass per call and Relay owns retries.
- Every product surface calls Prism-lite the "AI gateway". The internal name stays in the package, schema, login, `PRISM_*` env, `x-prism-*` headers and `prism_` key prefix (ADR-0006, Naming).
- The gateway runs as its own service with its own image, schema, migrations and database login under `RELAY_PROFILE=production`; the RUNBOOK's "AI gateway (production)" section lists the deployment steps.
- `RELAY_AI_GATEWAY` is a worker flag in the registry: forced off under `graded`, off by default under `production`. With it on, the worker refuses to start unless `AI_PROVIDER=prism`. Under `production`, `AI_PROVIDER=prism` without the flag is a startup error naming `AI_PROVIDER`. Under `graded`, `AI_PROVIDER=prism` keeps its v1 add-on behaviour.
- The gateway refuses to start with `RELAY_PROFILE=graded`, naming the variable; unset or empty it runs as the local add-on, and any value other than `graded` or `production` is refused.
- Core `docker compose up` never starts a gateway service or makes a core service depend on one.

### REQ-411 Provider connections (v2 Must, G8, size M)

Dependencies REQ-223, REQ-213 and REQ-205. Decision D-910 and [ADR-0006](../docs/adr/0006-ai-gateway.md).

- In production with provider connections enabled, workspace admins and owners can register and list provider connections with a provider, an allowlisted base URL, a model list and a write-only API key. Other roles and API keys have no access. The feature is off by default and unavailable under graded.
- Prism keeps connection metadata in its own schema with a secret reference to the credential, envelope-encrypted using the secrets store's existing cipher. Admin responses expose only a fingerprint and up to the last four characters of the key. Responses and logs never expose the full credential.
- Admins can test a saved connection and enable or disable it. A test uses the stored credential for a bounded probe through the outbound destination guard and returns only its result. The provider and base URL must match the operator's allowlist at registration and when used.
- The gateway uses the authenticated virtual key's workspace to resolve a selected connection and model. Only enabled connections and explicitly allowed models receive completion calls. Existing add-on aliases continue to serve unscoped virtual keys.

### REQ-412 Key rotation and revocation (v2 Must, G8, size S)

Depends on REQ-411. Decision D-1520. Built in two parts: the gateway (part one), then the api proxy and its audit rows (part two).

- A connection holds at most two active keys. Rotating adds a write-only key that becomes the connection's current key; the key it replaces stays active as the previous key until it is revoked. A third active key is refused (`rotation_in_progress`) until one is revoked. A connection keeps at most 50 keys, revoked ones included (`key_limit`).
- Calls use the current key. If the provider refuses it (401 or 403) and a previous key is active, the same call is sent once more with the previous key, inside the same budget hold.
- Revoking a key takes effect on the next call: every call reads the key state. Revoking the current key promotes the previous one when there is one; revoking the only active key leaves the connection with no usable key, so its calls fail until a new key is rotated in.
- Each key shows its state (`current`, `previous` or `revoked`), its last four characters, its fingerprint, when it was added and revoked, and the last error with its time. A provider refusal on a call or a failed test records `auth_failed` or `probe_failed` on that key; a passing test clears it.
- Rotating or revoking never changes the connection's id, so a `connectionId/model` selector, and any route version built on it, stays the same.
- Part two: the api proxies `POST /ai/connections/{connectionId}/keys` and `POST /ai/connections/{connectionId}/keys/{keyId}/revoke` behind `provider_connections:manage`, and each writes one `audit_events` row, `ai_connection_key_rotated` or `ai_connection_key_revoked`, naming the connection and key but never the key itself (REQ-424).

### REQ-413 Provider adapters (v2 Must, G8, size M)

Depends on REQ-411. Decision D-1522.

- A provider connection speaks one of two wire formats, set per allowlist entry by the operator (`api`): `openai` (the default) for the OpenAI-compatible family (OpenAI, OpenRouter, Azure OpenAI's v1 endpoint, Groq, Mistral, Gemini's OpenAI endpoint, self-hosted Ollama or vLLM), and `anthropic` for the native Messages API. Any other value is refused at startup.
- The Messages adapter carries a chat request's system and developer turns as `system`, merges same-side turns so roles alternate, maps `max_completion_tokens` or `max_tokens` (default 4096) and `stop`, and maps a `json_schema` response format to native structured output (`output_config.format`); the gateway's chat route accepts `response_format` only for models marked for structured output (REQ-414 part two). It drops `temperature`, `top_p`, `presence_penalty`, `frequency_penalty`, `seed` and `user`, which the pinned API version refuses or has no field for. Tool calls, non-text content, streams, an empty turn, an unknown role or a conversation that doesn't start with the user are refused before any call, so nothing is sent or charged.
- The Messages adapter sends the key as `x-api-key` with a pinned `anthropic-version`, never as a bearer token, and probes a key with one one-token request.
- Both adapters answer in one shape: an OpenAI completion with the text as the message content (thinking blocks dropped), `finish_reason` normalised (`stop`, `length`, `content_filter`), and usage as prompt and completion tokens, cached prompt tokens counted as prompt tokens. A tool call or paused turn is an invalid completion.
- Both adapters map provider errors to the same Prism failures: 429 rate limited, 408 timeout, 5xx (including 529 overloaded) unavailable, any other non-2xx rejected with its status (so a 401 or 403 still triggers the REQ-412 key fallback), a redirect or a body that isn't a completion unavailable, and a body that echoes the key unavailable.

### REQ-414 Model catalog and capability check (v2 Must, G8, size M)

Depends on REQ-413 and REQ-288. Decision D-1523. Built in two parts: the catalog and the OpenRouter pin (part one), then the gateway admitting `json_schema` requests on models that support them (part two). REQ-415 refuses a route step on a model without structured output, using this catalog.

- Each allowlisted model may say whether it supports structured output (`structuredOutput`, default no) and its context size (`contextTokens`), next to its price.
- `GET /admin/workspaces/{workspaceId}/connections/{connectionId}/models` on the gateway, and `GET /ai/connections/{connectionId}/models` on the api behind `provider_connections:manage` for a session only, list the connection's registered models that the allowlist still prices, each with `structuredOutput`, `contextTokens` (or null), and its input and output price; an unknown connection is a 404.
- Part two: the gateway's chat route accepts `response_format` of type `json_schema` (a name of letters, digits, `_` or `-`, a plain JSON schema object at most 32 levels deep with no `__proto__`, `constructor` or `prototype` key, optional `strict`, at most 16 KiB) only for a workspace connection model marked `structuredOutput`; for any other model, built-in aliases included, it is a 400 before anything is held or sent. Any other `response_format` is a 400. The hold counts the schema's bytes as prompt tokens, and the format reaches the provider unchanged (or as native structured output through the Messages adapter, REQ-413).
- An allowlist entry on `openrouter.ai` must carry `routing` with the D9 pin: a non-empty `only`, `allow_fallbacks: false` and `data_collection: "deny"`, and no other base URL may carry `routing`; anything else stops the gateway at startup. The pin is sent as `provider` on every call through such a connection, replacing any `provider` the caller sent.

### REQ-415 Routes (aliases) (v2 Must, G8, size M)

Depends on REQ-414. Decisions D-1525 onward. Built in four parts: versioned routes in the gateway (part one), serving them on calls (part two), the api routes with audit rows (part three), then the console editor on part three's api (part four).

- A workspace route has a name (lowercase letters, digits and `-`, starting with a letter, at most 40 characters, so it can never be read as a `connectionId/model` selector) and an ordered chain of 1 to 8 steps. Each step names one of the workspace's connections and one of its catalog models that supports structured output (REQ-414), a timeout from 1 to 120 seconds, and a fallback toggle (on: a failure moves to the next step; off: the call fails at this step). A connection and model appear at most once per route.
- Every save is a new numbered version; versions are never changed or deleted. A save may name the version it was edited from, and is refused with a 409 (`route_version_conflict`, with the latest version) when another save got there first. Retiring a route adds an empty, retired version; a retired route can be brought back by saving it again.
- Each save answers with the new version, the version it replaced, and a step diff: steps added, removed, changed (timeout or fallback) and moved (order among the steps both versions share).
- A workspace holds at most 100 routes and a route at most 1000 versions; past either, a save is a 409.
- Part one: the gateway serves `GET /admin/workspaces/{workspaceId}/routes` (latest version of each), `GET …/routes/{alias}` (every version, newest first), `POST …/routes/{alias}` and `POST …/routes/{alias}/retire` under the admin token. A step naming another workspace's connection, an unregistered or unpriced model, or a model without structured output is a 400 naming the step.
- Part two: a workspace key calls a route by putting its name in `model`; the key must list the route name among its allowed models. The gateway serves the latest version, or the version named by `x-prism-route-version` (a whole number from 1 to 1000; anything else is a 400, and so is the header on a model that isn't a route name). A missing route, a missing version or a retired route (whatever version is pinned) is a 403 `model_not_allowed` and nothing is held or sent.
- The steps run in order. Each attempt gets the step's timeout, cut to what is left of the caller's deadline. A failure that another provider could fix (rate limit, unavailable, timeout) moves to the next step only when the step's fallback is on; with it off, or after a request error, the call fails at that step.
- A step whose connection is disabled, missing or has no active key, or whose model has left the connection's models or prices, is skipped at call time, and so is a step without structured output when the call asks for a `json_schema` response. When no step is left, the call is a 502 `upstream_unavailable` and nothing is held.
- The hold covers the dearest usable step, and the call is charged at the price of the step that answered. Answers carry `x-prism-route-version`, and the request log row keeps the route name, the connection and model that answered or failed last, the attempts and whether a later step answered.
- Part three: with `RELAY_AI_GATEWAY` and `RELAY_PROVIDER_CONNECTIONS` on, the api serves `GET /ai/routes`, `GET /ai/routes/{alias}`, `POST /ai/routes/{alias}` and `POST /ai/routes/{alias}/retire` for a signed-in session, in its own workspace. Any member reads (`ai:read`); saving and retiring need an admin (`provider_connections:manage`). API keys get 403, and with either flag off the routes are 404 and the graded OpenAPI document is unchanged.
- The api checks the name and body with the same schemas as the gateway before calling it. The gateway's refusals come back as `invalid_route_step` (400, details name `steps.N` and the reason), `route_version_conflict` (409, details carry the latest version), `route_limit_reached` and `route_version_limit_reached` (409), and `not_found` (404). An answer the api can't parse, or a gateway it can't reach, is a 500 that names neither.
- Each save and retire writes one `ai_route_changed` audit row with the route name, the new and previous version, whether it is retired, its step count and the kinds of change. If the row can't be written the change still stands at the gateway, so the api answers 500 and logs `ai route change unaudited`; a lost gateway answer to a save or retire is logged as `ai route change outcome unknown`.
- Part four: Admin > AI providers and budgets (REQ-438) gets a Routes section, shown with `RELAY_PROVIDER_CONNECTIONS` on and naming the flag otherwise, with no call. It lists each route's latest version, live routes first, with its steps in order (connection, model, timeout and what a failure does), and opens a route's version history on request.
- Admins create, edit, reorder and retire routes. A step picks one of the workspace's connections and then one of that connection's models with structured output, so a model without it can't be chosen. The editor checks the name, the step count, each choice, the 1 to 120 second timeout and repeated steps before sending, and an edit sends the version it was opened from.
- A save answers with one line per change in its diff. A version conflict asks the admin to reload rather than overwrite, and a refusal that names a step is shown on that step. Retiring asks first and sends the version shown; a retired route can be brought back from an empty step.
- Members read routes without edit controls and the page never lists connections for them, so a step names its connection by the id's start.

### REQ-416 Node routing (v2 Must, G8, size S)

Depends on REQ-415 and REQ-313. Decisions D-1528 onward and [ADR-0006](../docs/adr/0006-ai-gateway.md). The worker reaches a workspace's routes with that workspace's own gateway key, so a leaked key spends one workspace and nothing else. Built in four parts: the workspace run key in the gateway (part one), minting and storing it from the api (part two), the worker calling a node's route with it and pinning the version (part three), then the builder picker, the workspace default and the simulator (part four).

- Part one: the gateway serves `POST /admin/workspaces/{workspaceId}/run-key` under the admin token. It mints a random virtual key bound to the workspace, answers it once with its id, and stores only its hash. Each workspace has at most one run key: minting again replaces it at once, and the old key stops working on the next call. A run key may call any route of its own workspace by name and nothing else (no `connectionId/model` selector, no built-in alias), keeps Relay's one-pass policy, and can't stream. Its RPM limit and monthly budget come from `PRISM_RUN_KEY_RPM` and `PRISM_RUN_KEY_BUDGET_MICROS`. With connections off the route doesn't exist.
- Part two: with `RELAY_AI_GATEWAY`, `RELAY_PROVIDER_CONNECTIONS` and `RELAY_SECRETS` on, the api serves `GET /ai/run-key` to any signed-in member and `POST /ai/run-key` to a workspace admin, for the session's workspace; an API key gets 403, and with any of the three flags off both routes are 404. Neither answer ever holds the key: only its gateway id (`run:<workspaceId>`), its generation and when it was minted, with `cache-control: no-store`. Before the first mint `GET` is 404.
- A mint takes the workspace's mint lease in one statement, checks that the workspace key opens, calls the gateway's run key route with no transaction open, then seals the key under the workspace key, bound to the workspace, the name `@run_key` and the next generation, and stores it fenced on the lease. A second mint while one holds the lease is 409 `run_key_mint_in_progress` and calls nothing; a gateway 409 is 409 `run_key_taken` and leaves the stored key alone. An answer for another workspace's key id or of the wrong shape is never stored. A lost gateway answer is a 500 logged as `ai run key mint outcome unknown`, and a key the store couldn't keep is a 500 logged as `ai run key minted unstored`; both give the lease back. With the workspace key out of reach the mint is 503 `secrets_unavailable` before any gateway call.
- Each stored mint writes one `ai_run_key_minted` audit row in its workspace with the key id and generation, never the key. Migration `ai_run_keys` holds one row per workspace: the api inserts it and changes it through column grants, workers only read it, nothing deletes it, and the api sees only its own workspace's row.
- Part three, in the definition (D-1640): a workflow may declare `ai_routes: {"<ai node id>": "<route name>"}`, which sends that `ai` node's calls to one of its workspace's routes. Under production, publish and validate accept the block only with `RELAY_PROVIDER_CONNECTIONS` on and refuse it otherwise as `invalid_ai_routes`, a production-only code. They also refuse, with the same code and a path per entry, a key that names no `ai` node, a route name outside the gateway's alias rule, and more than 100 entries. A workflow without the block runs exactly as before. Graded create and edit refuse an `ai_routes` key with the v1 `invalid_request` 400, and the graded OpenAPI document is unchanged.
- A run whose snapshot declares `ai_routes` needs the `ai_routes` engine feature; workers of this version declare it only when they call the gateway (`AI_PROVIDER=prism`) and can open the secrets store, and the api refuses to start with `RELAY_PROVIDER_CONNECTIONS` on while a live worker lacks it.
- Part three, in the worker (D-1641): a routed `ai` step calls the gateway with the route name as `model` and the workspace's run key, opened from `ai_run_keys`, as its bearer. The first routed call of a route in a run sends no version; the version the gateway answers with (`x-prism-route-version`) is pinned on the run in that step's result checkpoint, and every later call of that route in the run, the repair call and retries included, sends it. A step with no run key, or with a key that won't open, fails as permanent `ai_run_key_missing` without calling the model; with the key service out of reach, or on a worker that can't open the secrets store, the attempt fails as transient `secret_unavailable` and is retried. Each call record keeps the route name as the requested model and the gateway's `x-prism-*` answer headers, the version included; the key is never stored or logged. Unrouted `ai` steps, and every run under graded, call the model exactly as before.
- With per-node models on too (REQ-289, D-1643): a routed `ai` node calls its route and never reads its pinned per-node model or the model allowlist; its budget hold is priced at `AI_MODEL`. Every unrouted `ai` node and every agent node calls the model its run pinned, as before.
- Part four, the workspace default (D-1642): with `RELAY_AI_GATEWAY` and `RELAY_PROVIDER_CONNECTIONS` on, the api serves `GET /ai/default-route` to any signed-in member and `PUT /ai/default-route` to a workspace admin, for the session's workspace; an API key gets 403, and with either flag off both are 404. The answer is `{route, version}`, `route` null before one is set. A change sends the version it read; a stale one is 409 `revision_conflict`. A route must be live at the gateway: one it doesn't list, or a retired one, is 400 `invalid_request` on `body.route`, and clearing with null asks the gateway nothing. Each change writes one `ai_default_route_changed` audit row with the route before and after. The default is only where the builder starts a new AI step: published workflows and runs never read it.
- Part four, the simulator: a step event for an `ai` node that `ai_routes` names carries `route` with the route's name. The simulation still answers the step itself and never calls the gateway.
- Part four, Admin > AI (D-1644): with `RELAY_PROVIDER_CONNECTIONS` on, a "Routes for runs" section shows the run key's id, generation and mint time, or that there is none yet, and the default route. An admin mints the first key in one click, and replacing a key asks first. The default route is a select of live routes plus "No default"; a retired default still shows, with a warning. Saving sends the version read; a stale one shows the api's refusal and reloads. Members see both without controls. Without `RELAY_SECRETS` the run key is explained and never requested; with provider connections off the section isn't shown and nothing is called.
- Part four, the builder (D-1645): in production with the gateway and provider connections on, an AI step's settings have a Route select: "Worker's model" (no entry in `ai_routes`) or a live route; a route the draft holds that has since been retired stays listed as retired, with a warning. Picking one is one undoable edit to `ai_routes`. A new AI step starts on the workspace default route, when it is live, in the same edit as the insert. Deleting steps, from the canvas or an Issues fix, deletes their routes, so publish never sees an entry for a missing step. A routed step's test-run card says which route a real run would call. Outside production, or with either flag off, no picker shows and the builder reads nothing about routes.

### REQ-420 Data controls per connection (v2 Should, G8, size S)
Dependency REQ-415. Decisions D-1785 onward. Each connection shows where its provider keeps data, whether it keeps it, and whether it may collect it, and a route can require EU only or no retention. Built in two parts: the gateway, contract and api (D-1785), then the console (D-1786).

Part one (D-1785):
- The facts come from the operator, never from a workspace: an allowlist entry may carry `dataControls: {region: eu|us|global, zeroRetention: boolean}`. For an `openrouter.ai` entry, data collection is always denied (its pin requires `data_collection: deny`) and zero retention comes only from the pin's `zdr: true`; `dataControls.zeroRetention` is refused there.
- Every connection (`GET /admin/workspaces/{id}/connections`, Relay's `GET /ai/connections`) and its catalog (`.../models`) carry `dataControls: {region, zeroRetention, dataCollection}`, read from the allowlist on each request, so an operator's change applies once the gateway restarts with it. A connection whose entry is gone offers nothing (`region: null, zeroRetention: false, dataCollection: null`).
- A route save may carry `requires: {region?: eu|us, zeroRetention?: true}`. A step whose connection doesn't meet it is refused as `400 invalid_route_step` with reason `data_controls` (Relay: "Step N names a connection that doesn't meet the route's data requirements"), and nothing is stored. Without `requires`, any of the workspace's connections may serve, as before.
- Each version stores its requirement (Prism migration `0024_route_requirements`, a nullable `requires` column); a retired or unrestricted version stores none, and a stored value that doesn't parse is never served. Route reads show `requires` when it is set.
- On every call the gateway checks again: a step whose connection no longer meets the version's requirement (the allowlist changed since the save) is skipped like an unavailable one, logged as `route step skipped` with reason `data_controls`, and the chain moves on.

Part two (D-1786), the console:
- Each connection card in Admin > AI shows a Data line in the operator's words: the region ("EU region", "Region not stated"), "no data retention" or "may keep data", and "no data collection" where the provider is told so on every call. A gateway that reports no controls reads "Not reported by the gateway".
- The route editor has a Data requirements group: Region (Any region, EU only, US only) and a No data retention checkbox. A step whose connection the gateway reports as missing the rule is refused before anything is sent, on that step's connection control ("Step N: the route is EU only, and this connection isn't marked EU."); a connection with no reported controls is left to the gateway's own check, whose refusal lands on the same control.
- Editing a route keeps its stored requirement unless the admin changes it; the save summary adds a line when it changed ("Data requirements: EU only became None."), since the gateway's diff covers steps only. Each route card shows its requirement when it has one.

### REQ-421 Connection health and circuit breaker (v2 Should, G8, size M)
Dependencies REQ-415 and REQ-128. Decisions D-1782 onward. Per provider connection: a rolling error rate and latency, and after N failures in a row the connection's route steps are skipped for a cool-down and the chain moves on, never retrying inside one pass; the state is shown in the console. Built in two parts: the gateway (part one, below), then the api read and the console state (part two).

Part one (D-1782), the gateway, only with provider connections on:
- The gateway keeps, per workspace and connection, in memory, every call to the connection over the last 5 minutes: whether it failed and how long it took. A failure is the provider being unavailable, timing out at the step's own timeout or rate-limiting; a 4xx refusal is the request's fault and counts as an answer. A request the gateway refuses before calling (a body the provider's API can't take) and a timeout cut short by the caller's own deadline count for nothing.
- With `PRISM_CIRCUIT_BREAKER=true` (off by default), `PRISM_BREAKER_FAILURES` failures in a row (5 by default, 1 to 100) open the connection's breaker for `PRISM_BREAKER_COOLDOWN_MS` (30000 by default, 1000 to 3600000). While it's open, a route step or a direct `connection/model` call on that connection is skipped without a call, logged as `route step skipped` with reason `circuit_open`, and the chain moves on to the next step. With no step left the call answers 502 `upstream_unavailable`, the message naming the cool-down and never the key.
- After the cool-down the next call through the connection is a single trial (half open); other calls keep skipping it until the trial ends. An answer closes the breaker; a failure opens it for another cool-down. A trial is waited for as long as its call may take plus one more cool-down; one that never reports back (its call threw) is then given up and the next call is the trial, so the breaker can't stay half open and a hanging provider gets one call in flight, not one per cool-down. A failure from a call that went out before the breaker opened doesn't restart the cool-down.
- A pass over the chain calls each step at most once, as before; the breaker never adds a retry.
- `GET /admin/workspaces/{workspaceId}/connections/health` (admin token, as the other connection routes) answers `{breaker, windowMs, connections: [{connectionId, state: closed|open|half_open, consecutiveFailures, retryInMs, window: {calls, failures, errorRate, p50Ms, p95Ms}}]}` for every connection of that workspace the gateway has called since it started, sorted by id; rates and percentiles are null with no calls, `retryInMs` is null unless open. A workspace never sees another's connections.
- State is per gateway process and starts closed on a restart; with several gateway replicas each trips on its own. Memory is bounded: at most 2,000 connections and the last 500 calls each, the least recently used connection dropped first, so `calls` reads "the last 500" on a busy connection.

Part two (D-1783), the api and the console:
- `GET /ai/connections/health` (admin session, `provider_connections:manage`, as the other connection routes) proxies the gateway's health read for the session's workspace and answers the same shape, checked against `ProviderConnectionHealthList`. A gateway that is down, answers 404 or sends anything else answers 500 `internal_error`, never the gateway's own body.
- Admin > AI > Connections shows each connection's health on its card, refreshed every 15 seconds: "Skipped for N seconds after F failures in a row" while the breaker is open (or "Skipped after F failures in a row; the next call will try it again" once the cool-down has run out), "Trying one call to see if it's back" while half open, and otherwise the last 5 minutes as "No calls in the last 5 minutes" or "C calls, E failed (R%), p95 L ms", with a rate under half a percent shown as "<1%". With the breaker off, F failures in a row (F > 0) still show, as "F failures in a row; the breaker is off". A connection the gateway hasn't called shows "No calls since the gateway started". When the health read fails the card says "Health unavailable" and everything else on it still works.

### REQ-425 Gateway observability (v2 Should, G8, size S)
Dependencies REQ-274 and REQ-377. Decision D-1784. Prism-lite traces its own work, so a run's trace in Jaeger goes on past the worker's model call into the gateway and each provider attempt.

- With `OTEL_ENABLED=true` (off by default; the same names as Relay's api and worker) the gateway exports OTLP to `OTEL_EXPORTER_OTLP_ENDPOINT`. Off, no SDK starts and nothing is traced.
- Each `POST /v1/chat/completions` is a server span `POST /v1/chat/completions` whose parent is the caller's W3C `traceparent` when one comes in, otherwise a new trace. The caller's `tracestate` is ignored. A call refused before any provider call as malformed or unauthenticated (400 or 401) exports no span at all: the body is checked before the key, so a caller without a key can neither add spans to a trace it names nor make the gateway export one per request. It carries `gen_ai.operation.name: chat`, `http.response.status_code`, the reply's cache, fallback, route version and route reason, and the caller's `X-Relay-Trace-Id` as `relay.trace_id` when it is id-shaped (letters, digits, `_` and `-`, up to 64). A streamed call's span ends when the stream does, and a stream that breaks after its 200 sets `prism.stream_failed`, the request log's error code as `error.type` and the error status; a client that left, before or during a stream, is `prism.client_closed`, and a 5xx it was answered with after leaving doesn't mark the span as an error.
- Each upstream attempt is a client span `chat {model}`, a child of the request span, with `gen_ai.operation.name`, `gen_ai.provider.name` (the provider's name; for a workspace connection the allowlist's provider name, with the connection id as `prism.connection_id`), `gen_ai.request.model`, `gen_ai.request.max_tokens`, `gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens` when the provider reported them, `prism.attempt`, `prism.stream`, the route step for a workspace route, `prism.outcome` and the upstream status. A failed attempt sets `error.type` to its failure class (`internal` when the call threw instead of answering) and the span status to error; the upstream status is set only when there was an HTTP answer. A stream's span ends when the stream opens or fails.
- A route step that is skipped (connection unavailable, no structured output, or an open breaker, REQ-421) is a `route step skipped` event on the request span, with the model, the step's target and the reason.
- Spans hold names, counts, ids and codes only: never prompt or answer text, keys, or an error message.
- The gateway samples every request it serves, whatever the incoming `traceparent`'s sampled flag, so a caller can choose which trace the spans join but can't turn them off. It installs no auto-instrumentation, so no `traceparent` goes out to a model provider.
- Relay already sends both headers the spans join on: the worker's undici instrumentation sends `traceparent` with tracing on (REQ-126), and `X-Relay-Trace-Id` goes only with `RELAY_AI_GATEWAY` on, which graded refuses (REQ-419, D-811), so the graded profile sends nothing new.

### REQ-338 Real model in the sandbox (v2 Could, G7, size S)
Dependencies REQ-333, REQ-288 and REQ-281; it now goes through the gateway (REQ-411, REQ-415, REQ-416), whose routes can point at an OpenRouter connection. Decisions D-1821 onward. Production only, opt-in per simulation by a signed-in editor, still no side effects. Built in parts: the gateway call and the api route (part one), Relay's own budgets and cost ledger for sandbox calls (part two, D-1937), the console toggle (part three, D-1938).

Part one (D-1821):
- The gateway's `POST /admin/workspaces/{workspaceId}/routes/{alias}/complete` (admin token) sends the given messages (1 to 32, 64 KiB of text in all, `maxTokens` up to 4096, `temperature` 0 to 2) through the route as the workspace's run key on the normal chat path, so the run key's rate limit and budget apply and the call is billed and logged. It answers `RouteCompleteResult`: `{alias, ok: true, status, latencyMs, connectionId, model, fallback, text, finishReason, usage}`, or 200 with `{alias, ok: false, status, latencyMs, error}` when the call failed; 404 for an unknown route, 409 `run_key_missing` with no run key. An answer over 65,536 characters (UTF-16 units, as the api's schema counts) is never cut: it comes back as 200 with `ok: false`, status 502 and `answer_too_large`, which the api never retries.
- With `RELAY_SANDBOX_LIVE_AI` on (api, production only, refused under graded, needs `RELAY_AI_GATEWAY` and `RELAY_PROVIDER_CONNECTIONS`), `POST /sandbox/simulate/live` takes the `POST /sandbox/simulate` body and runs the same simulation, except that each `ai` step calls the real model through its `ai_routes` entry, else the workspace's default route. Only a signed-in editor, admin or owner may call it (`ai:simulate`); every API key and the demo token are refused. The graded `/sandbox/simulate` is unchanged.
- `ai` fixtures are ignored on the live route; pins, http, approvals, events, children and tools stay simulated as before, so nothing but the model call leaves the api. Agent steps stay simulated in part one.
- The simulation thread still has no network and no env: each model call crosses a message port to the api's main thread, which makes the gateway call. A simulation makes at most 10 model calls, repairs and retries included; an `ai` step starts only when its first call and one repair both fit, else it fails `ai_budget_exceeded`. The main thread enforces the cap as well.
- A step with no route and no default, or a prompt over the gateway's limits (checked in the api before any call), fails `invalid_request`; a missing run key fails `ai_run_key_missing`; a gateway error answer fails `upstream_http` (transient for 429 and 5xx, so the step retries within the cap); an unreachable gateway fails transient `upstream_network`. None of these makes up an answer.
- A live simulation has 120 s of wall clock (the plain one keeps 5 s), and at most 2 run at once per api process inside the usual 4.
- A simulation that sent any call, one still in flight when it stopped included, writes one `sandbox_live_ai` audit row (area `workflows`) with the calls made, the failed ones, the routes and the end status; a lost row is logged, and the answer still goes back.
- A routed definition (`ai_routes`) now validates in the simulation thread as it does on publish, on both routes.
- Follow-ups (D-1853): the cap counts only calls that went to the gateway, so an answer made before sending (no route, a prompt over the limits, a default route that couldn't be read) doesn't use one, in the thread or on the main thread. The audit row's `in_flight` counts calls still out when the simulation stopped, which `failed_calls` no longer includes. A gateway answer whose provider sent no usage is estimated at a token per three characters, as the chat path bills it, never 0. A malformed live call with no id ends the simulation at once with an internal error instead of waiting out its step.

Part two (D-1937):
- With `RELAY_COST_LEDGER` on, the api books each answered live call in `ai_cost_ledger` as an `origin = 'simulation'` row (migration 0129; its checks validated by 0130): the workspace, the definition's workflow id, one `run_sim_` id per simulation (32 hex digits after it, a shape the ledger reserves for simulation rows both ways, and no real run id has), the call's place in the simulation as its step, the node, the route as the model asked for and the model that answered, and the usage, priced from `ai_prices` like a run's call. A failed answer books nothing. A booking that fails is logged (`live simulation call unbooked`) and the answer still goes back.
- The api may insert only simulation rows under a simulation id, only in its own workspace, and never update or delete one; workers keep booking run rows as before.
- With `RELAY_AI_BUDGETS` on, before each call is sent the api reads the budgets covering it: the workspace's and the workflow's monthly budgets (spent this UTC month, simulations included, plus live holds) and the run caps (the simulation's own spend). If any is at or over its limit, the call is refused unsent with `ai_budget_exceeded`, naming the widest full budget with its limit, spent and held. It's a read, not a hold. A failed read sends nothing and is transient, so the step retries within the cap.
- The `sandbox_live_ai` audit row adds `simulation_id` and, with the ledger on, `booked_calls`. The AI usage page lists a simulation's spend as "Simulation" and the first 8 characters of its id, with no run link.

Part three (D-1938):
- The builder's Simulation panel shows a "Use the real model for AI steps" checkbox only when the api serves the live route (production with `RELAY_SANDBOX_LIVE_AI` on), the tab is a signed-in session whose workspace role is editor, admin or owner, and the draft has at least one `ai` step. It starts off on every page load and is never remembered.
- With it on, the panel says every call is billed (at most 10 a simulation, Relay's AI budgets apply), hides the per-step simulated AI answers, and runs go to `POST /sandbox/simulate/live` on the session cookie, never a token. With it off, nothing changes.
- A live result says its AI steps answered from the real model and can't be saved as a test case, since the case would replay simulated answers instead.

### REQ-426 Onboarding for AI (v2 Should, G8, size S)
Dependencies REQ-411, REQ-415 and REQ-359. Decisions D-1787 onward. Settings > AI walks a new workspace through three steps (add a provider key, pick a default route, run a test prompt), templates with AI steps say when no AI provider is set, and Simple view names routes instead of models. Built in three parts: a route test through the gateway and api (D-1787), the console setup steps (D-1788), then the template notice and route names (D-1789).

Part one (D-1787):
- The gateway's `POST /admin/workspaces/{workspaceId}/routes/{alias}/test` (admin token) sends one fixed short prompt through the route as the workspace's run key (`run:<workspaceId>`), on the normal chat path: the run key's rate limit and budget apply, the call is billed, logged in the request log under that key and traced like a run's. Each attempt is cut to a 30-second deadline. With no enabled run key for that workspace it answers 409 `run_key_missing`, and for a route that is missing or retired 404 `not_found`; neither sends anything. A 200 body the test can't read is reported as `ok: false` with code `internal`.
- It answers `{alias, ok: true, status, latencyMs, connectionId, model, fallback, answer}` (the answer cut to 200 characters) or, when the call fails, still 200 with `{alias, ok: false, status, latencyMs, error: {code, message}}`; the schema is `RouteTestResult` in packages/clients.
- Relay's `POST /ai/routes/{alias}/test` (admin session, `provider_connections:manage`) proxies it for the session's workspace: 409 `run_key_missing`, 404 for an unknown route, and an answer about another route is a 500. Each test that ran, answered or failed, writes one `ai_route_tested` audit row with the route, outcome, status, latency and the answering connection or the error code, never the answer text.

Part two (D-1788), Admin > AI:
- An admin with provider connections on sees "Getting started" first, with a "Set up AI" card listing three steps, each marked Done, Next or Later: 1 add a provider key (done when a connection is on), 2 pick a default route (done when the default route is set and live); a stored default that is retired says so, 3 run a test prompt (done when the default route's last test from this browser answered). Only the first open step is Next.
- Step 3 has "Send a test prompt" once a default route is set. It calls part one's test and says in one line what came back: the connection and model, the time, whether an earlier step failed first, and the answer, or the route's error message and code. A refusal such as `run_key_missing` shows its message. A failed test leaves the step open.
- Each step reads the same data as its own section below, so finishing a step there ticks it here. The card waits for the route list before judging the default. A failed test reopens step 3 only for the route it tested, and the result line names that route. Members who can't manage connections don't see the card. Which route last answered is kept in this browser only.

Part three (D-1789), templates and runs:
- With the gateway and provider connections on, each template card in the gallery whose steps include `ai` says "Needs an AI provider" and links to Admin > AI while the workspace has no live default route (none set, or the stored one retired or gone). Templates with no `ai` step never say it.
- The notice shows only on a read: with either flag off the gallery reads no routes and says nothing, and while the routes or the default route are loading or failed to load it says nothing.
- A run step's AI tab names the route the step called, from the run's own `ai_routes` snapshot. In Simple view the line adds that the models it tried are under Technical details, where the model calls already sit; a step with no route in the snapshot shows no route line.

### REQ-419 Request log (v2 Must, G8, size S)

Decisions D-810 onward. Built in parts (D-810): the step link, the gateway's searchable log, prompt capture, then the api route and console page. Each part's criteria are below; the REQ is done when all four have landed.

Part one, the step link:

- With `RELAY_AI_GATEWAY` on, every model call sends the step's `{run_id}:{step_seq}` as `Idempotency-Key` and the run's `trace_id` as `X-Relay-Trace-Id`. The repair call sends the same key (D-004); the gateway stores it and never dedupes on it (ADR-0006). A run with no `trace_id` sends the key alone.
- The gateway's log row for the call carries both, so a step's calls can be found from the step and a run's log lines from the call.
- With the flag off, which graded forces, the request's headers and body are v1's: neither header is sent (D-811).

Part two, search on the gateway (D-812):

- The gateway serves `GET /admin/requests` only when `PRISM_ADMIN_TOKEN` (at least 32 characters) is set; unset or empty, the route is 404. The token comes as `Authorization: Bearer <token>`, compared in constant time over SHA-256 digests; a missing or wrong one is 401 `unauthorized` and reads nothing. The Relay api is its one caller (ADR-0006).
- Filters combine with AND: `from` (inclusive) and `to` (exclusive) as ISO times, `route`, `connection`, `model`, `status`, `fallback`, `trace_id`, `run_id`, and `step_seq`, which needs `run_id`. An unknown or repeated parameter or a malformed value is 400 `invalid_request`.
- Rows come newest first by time, then id. `limit` is 1 to 200 (default 50); `next_cursor` is opaque, keeps microsecond order, and is null on the last page; a cursor the gateway didn't issue is 400.
- Each row has its id, time, key id, route (the alias asked for), connection (the upstream that answered or failed last), model, status, error code, tokens, `cost_micros` as a string, fallback, cache hit, latency, `trace_id`, `otel_trace_id`, and the `run_id` and `step_seq` parsed from its step key (null when the key isn't one). No row carries prompt or response text.
- Migration `prism/0008_request_search.sql` indexes the step key (`text_pattern_ops`, for a run's prefix) and the trace id, and verifies prebuilt indexes like 0007.

Part three, prompt capture on the gateway (D-813):

- `prism.capture_settings` holds one row for the gateway's workspace: capture off and a 7-day retention by default; retention is 1 to 90 days. Migration `prism/0009_prompt_capture.sql`.
- With capture off, the gateway stores no prompt or answer text. With it on, each call from an authenticated key stores its messages and, for a 200, the answer text in `prism.request_bodies`, against its log row and after it. A call with no valid key stores nothing, nor does one that ends in an internal error (500). A lost write is logged by its error code only, never with the text, and doesn't change the reply. NUL and unpaired surrogates, which jsonb can't hold, are stored as U+FFFD.
- Every `{"$secret": "<name>"}` reference in the stored text is masked to `{"$secret":"[Redacted]"}`, also when it sits JSON-escaped inside a string (`{\"$secret\":...}`). An `ai` node's params never resolve a reference (only `http_request` headers and body do, REQ-223), so a reference reaches a prompt only as data a template copied.
- The toggle is read at most once every 5 seconds; a failed read counts as off.
- The gateway's sweeper deletes bodies older than the retention read at purge time, oldest first in batches, and any body whose log row request retention (REQ-596) already deleted; the orphan pass looks only at bodies no newer than the oldest live log row plus an hour.

Part four, the api route (D-814):

- With `RELAY_AI_GATEWAY` on, which needs `AI_GATEWAY_ADMIN_URL` and `AI_GATEWAY_ADMIN_TOKEN` (32+ characters, or `_FILE`), the api serves `GET /ai/requests`. With the flag off, and always under graded, the route is 404 and the graded OpenAPI document is unchanged.
- It needs `ai:read`: every workspace role and the demo token; never an API key (403); no credential is 401.
- It takes part two's filters with the same rules or stricter ones (`from` and `to` in UTC only, `step_seq` up to 999,999,999), so a query it accepts the gateway accepts too; a bad query is 400 `invalid_request` and never reaches the gateway. It forwards the query with the admin token as a bearer, and the default limit, 50, explicitly.
- A gateway page passes through only when every row matches the contract's row shape, with `cache-control: no-store`. A gateway 400 is the caller's 400 with the gateway's message. Anything else (unreachable, over the `AI_GATEWAY_TIMEOUT_MS` timeout, a 401 or 5xx, unparseable or unexpected JSON) is 500 `internal_error` with the api's generic message, which names neither the gateway nor its answer, and the log line carries a reason code, never the token or row text.

Part five, the console page (D-1187):

- A signed-in session in production with `RELAY_AI_GATEWAY` on gets an "AI requests" nav link and the page `#/ai/requests`. With the flag off or under graded there is no link, and the page says the log is off and calls nothing. Until the flags are read there is no link and the page shows it is loading, calling nothing else. A token tab gets no link, and the page asks for a session and calls nothing, so a token tab's calls stay v1's.
- The page lists the gateway's calls newest first: time, route (with the route reason when the gateway chose it), connection, model, status with its error code, tokens, cost in dollars from `cost_micros` without losing digits, fallback with attempts, cache, latency, and the run step. The run step links to `#/runs/{run_id}?step={step_seq}`, and the trace id links to every call in that trace.
- Filters live in the URL: route, connection, model, status, fallback, a time range, run id, step and trace. A value in the URL that the api would refuse is dropped, as is a step without a run. In the form, a status outside 100 to 599 or a malformed run id is refused before any call. The trace link keeps only the time range. "Clear filters" drops them all.
- Load more follows `next_cursor` with the same filters and the same window start. A failed page says so and keeps the loaded rows.
- The page says that the log holds no prompt or answer text, and that a step's messages are on its attempts in the run, kept as long as the run is. The call never sends a stored bearer token.
- A 403 says the sign-in can't read the log; any other failure shows the api's error.

The admin routes that read and set capture and read a call's content come with REQ-424, which audits them.

### REQ-417 Budgets and limits (v2 Must, G8, size M)

Dependencies REQ-281, REQ-123 and REQ-124. Decisions D-1352 onward. Built in parts: setting and reading budgets; the worker holding spend against them with Prism-lite's reserve-then-settle and the step code `ai_budget_exceeded`; alerts at 80% and 100% through REQ-238; then requests and tokens per minute per workspace and per connection, which needs REQ-411's provider connections.

Part one, budgets (D-1352):

- With `RELAY_AI_BUDGETS` on (production only, off by default, refused under graded and without `RELAY_COST_LEDGER`), a workspace keeps budgets in micro-dollars in `ai_budgets`: one for the workspace and one per workflow, each per calendar month in UTC, and a cap per run, either for every run in the workspace or for one workflow's runs. Each is at most $1,000,000,000.
- `GET /ai/budgets` answers the month's start and every budget with its limit, who set it and when, and, for the workspace and each workflow, the spend booked in the cost ledger since the month started (a run cap has none). Amounts are strings of digits. It needs `runs:read`: viewers see budgets as they see spend.
- `PUT /ai/budgets` sets one budget (`{scope, workflow_id?, limit_micros}`) and answers `{before, after}`; `DELETE /ai/budgets?scope=…&workflowId=…` removes one and answers the same, 404 when none is set. A workflow budget needs a `workflow_id` and the workspace budget refuses one (400); a workflow this workspace doesn't have is 404.
- Budgets stay nested, workspace ⊇ workflow ⊇ run: a workflow budget is at most the workspace's, a run cap for every workflow is at most the workspace's and every workflow budget, and a workflow's run cap at most that workflow's budget. A change that breaks this, in either direction, is 422 `budget_not_nested` naming each pair, and changes nothing. Changes in one workspace are serialized, so two admins can't each pass the check and together break it.
- Only owners and admins change budgets, from a signed-in session (`ai:manage`; no API key can), and each change is an `ai_budget_changed` audit event with the scope, workflow, and the limit before and after.
- With the flag off, and always under graded, the routes are 404 and the graded OpenAPI document is unchanged. Nothing yet stops a call: the worker reads budgets from part two.

Part two, holds in the worker (D-1353):

- With `RELAY_AI_BUDGETS` on the workers too (they refuse it without `RELAY_COST_LEDGER`), every `ai` step attempt, before it calls the model and after its cancel check, holds the most it can cost in `ai_budget_holds` (migration 0070) in its own fenced transaction: both of its calls, the repair resending the prompt with a full reply and the errors, priced at `AI_MODEL`'s price in force. The prompt is counted at three characters a token, as Prism-lite does.
- The hold fits when, for every budget covering the run (the workspace's, its workflow's, and the run caps for every workflow and for its own), spend booked this UTC month (for a run cap, this run's) plus live holds of other attempts plus this hold is at most the limit. A model with no price holds nothing, but a budget already spent still stops it.
- If it doesn't fit, the step fails permanent `ai_budget_exceeded` without calling the model, and the run ends `failed`. The message names the budget, its limit, what is spent and held, and what the step could cost.
- Holds in one workspace are taken one at a time, so two workers can't both fit into the last of a budget. A retry of the same attempt replaces its own hold.
- The attempt's result checkpoint books the real cost in the ledger and drops the hold in the same transaction, on every outcome, cancel included. A hold left by a crash or a lost lease stops counting after both calls' timeouts plus a lease, and is cleared by the next hold in that workspace.
- A gateway's 402 (budget) stays a permanent failure and its 429 (rate limit) a retried one, as REQ-054 classifies them.
- With the flag off, and always under graded, nothing is held and no step is refused.

### REQ-418 Cost and usage page (v2 Must, G8, size M)

Dependencies REQ-126, REQ-281 and REQ-248. Decisions D-1380 onward. Console "AI usage": spend, tokens, calls, error and fallback rates and p50/p95 latency by workspace, workflow, node, route, connection and model over time; per-run cost on run detail; CSV export; panels for the forecast (REQ-429), anomaly flags (REQ-598) and insights (REQ-599). Built in parts: the page over the REQ-281 spend roll-ups; per-run cost on run detail; the api's breakdowns by node, model, route and connection with a daily series, latency and error and fallback rates; then the forecast, flag and insight panels as those REQs land.

Part one, the page (D-1380):

- A signed-in session opens `#/ai/usage`, titled "AI usage". A token tab gets a line asking for a session and makes no call. The main nav shows an "AI usage" link only in production with `RELAY_COST_LEDGER` on, read from the flags the shell already fetched; anywhere else the page says the usage page is off and calls nothing.
- The page reads `GET /stats/ai-spend` once for the chosen window: the last hour, 24 hours, 7 days or 30 days (30 days by default, inside the api's 31-day cap). The window sits in the URL as `?range=`; an unknown value falls back to the default.
- It shows the window's total cost, calls, prompt and completion tokens and unpriced calls; a table of workflows, dearest first, with calls, tokens, cost and share of the total, each linking to its workflow; and a table of the dearest runs, each linking to its run. When the api cut a list at 100 the page says the list is cut and the rows may not add up to the total. Costs are shown from the api's micro-dollar digits with no floating point.
- "Download CSV" saves both tables as one CSV file named for the window, with cost as exact dollars. A cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return is prefixed with `'`, so a workflow id can't run as a spreadsheet formula.
- No spend in the window shows an empty state. A 403 says the sign-in can't read usage; any other error shows the api's message and code. The page passes axe.

Part two, cost on the run page (D-1381):

- In production with `RELAY_COST_LEDGER` on, a signed-in session's run page shows "AI cost" beside "AI tokens" for a run that used tokens, read from `GET /stats/ai-spend?runId=…` over a window from the run's creation. The window ends at the api's clock, or 31 days after creation for an older run, which the line then says. Calls with no price show as "N unpriced"; a run with tokens but no booked calls (the ledger was off when it ran) shows "not booked".
- The cost is read again whenever the run's token count changes while the page polls, and never otherwise. A failed read shows "unknown" without a banner, since the cost is a hint beside the run. A run with no tokens, a token tab, the graded profile and the flag off make no call.

Part three, spend splits in the api (D-1382):

- With `RELAY_COST_LEDGER` on, `GET /stats/ai-spend/breakdown` takes the same query as `GET /stats/ai-spend` (the same window rules, at most 31 days, `workflowId` or `runId` to narrow, `runs:read`) and answers the total with three splits from one snapshot: by the model that answered (`models`), by step (`nodes`, a workflow and node id), and by UTC calendar day (`days`, `YYYY-MM-DD`, oldest first, days with no call left out). Models and steps are the dearest first, at most 100 each; the days are never cut.
- Each split sums to the total while it isn't cut, in calls, tokens, unpriced calls and cost; cost stays digits in micro-dollars. A call at 23:59:59.999999 UTC counts on its own day.
- An empty window answers zeros and empty splits. A bad window or run id is 400 `invalid_request`. With the flag off, and always under graded, the route is 404 and the graded OpenAPI document is unchanged.
- The ledger holds no route, connection, latency or error, so splits by route and connection and the latency and error and fallback rates wait on the provider connections and routes (REQ-411, REQ-415) and the gateway's request log; the console panels for these splits are the next part.

Part four, the splits on the page (D-1383):

- Once the window has spend, the `#/ai/usage` page also reads `GET /stats/ai-spend/breakdown` for the same window and shows three more tables: spend by UTC day, with every day the window touches listed oldest first and quiet days as zero, and a bar against the dearest day that is hidden from screen readers since the cost cell says it; spend by the model that answered with calls, tokens, unpriced calls, cost and share; and spend by step (node and workflow, the workflow linking to its page) with calls, cost and share.
- A failed split read shows its own error with a retry and leaves the totals and the workflow and run tables in place. A window with no spend reads no splits. The bars are SVG, so the console's CSP needs no inline style.

### REQ-422 Exact-match cache for Relay's AI calls (v2 Could, G8, size S)

Depends on REQ-280 (the gateway's exact-match cache) and REQ-410. Decision D-1774. Built in three parts: the opt-in per workflow (part one), the hit rate on the AI usage page (part two), then the opt-in per route (part three).

Part one, per workflow:

- `RELAY_AI_CACHE` (api, production only, off by default, refused under graded) lets a definition set `"ai_cache": true`. The api refuses to start with it on and `RELAY_AI_GATEWAY` off, since only the gateway has the cache. With the flag off, publish refuses the field as 422 `invalid_ai_cache`; under graded it is refused on create and edit as v1 refused any unknown key, and the graded document leaves it out. Only `true` is accepted.
- A run whose snapshot sets `ai_cache` needs the `ai_cache` engine feature, which only a worker with `RELAY_AI_GATEWAY` on declares, so an older worker never claims a run it can't read and the api's start guard checks the workers before the flag goes on.
- In such a run, each `ai` step's first call goes out with `x-prism-cache: allow`. The repair call never does, and the provider never sends the header on a repair even if asked. `agent` steps never ask. Every Relay call is at temperature 0, which the gateway's cache already requires.
- The gateway never reads or writes the exact cache for a call marked `x-relay-call-phase: repair`, whatever the caller asks: the repair is about an answer that failed its schema, so it must get a new one.
- Entries are kept per workspace: with the opt-in the worker also sends `x-prism-cache-scope: <workspace id>`, and the gateway adds the scope to its key (REQ-280's key, the alias, `max_tokens` and the whole request body, whose system message holds the output schema). Without the scope Relay never asks, since its one gateway key serves every workspace and a hit would show one workspace another's answer. A malformed scope turns the cache off for that call. A workspace route call never asks until part three.

Part two, the hit rate (D-1775):

- Each cost ledger row records `cache_hit`: true when the gateway answered the call from its exact-match cache (`x-prism-cache: hit` on the answer), false otherwise. Migration `ai_ledger_cache_hits` adds the column with a constant default, so it rewrites nothing and earlier rows read false.
- `GET /stats/ai-spend` and `GET /stats/ai-spend/breakdown` add `cache_hits` beside `calls` on the total and on every row (workflow, run, model, step, day), from the same snapshot, so a split's hits sum to the total's while it isn't cut.
- The AI usage page shows a "Cache hits" tile, the count and its whole-percent share of the window's calls (rounded down, so 100% means every call), only when the window has at least one hit. The CSV is unchanged.

Part three, per route (D-1776):

- A workspace route version may set `cache: true` (`POST /ai/routes/{alias}` and the gateway's admin route both take it; `false` is refused, absent means off). Prism migration `route_cache` adds `workspace_routes.cache`, false for every version saved before it. A retirement never keeps it.
- A call to a route name is answered from the exact-match cache only when the version that serves it set `cache: true` and the call meets every rule a non-route call does: `x-prism-cache: allow`, temperature 0, `PRISM_CACHE_TTL_SECONDS` above 0, not a stream, never `x-relay-call-phase: repair`. The key adds the route version, so a new version's steps never get an older version's answers, and a pinned version keeps its own. A hit names the version in `x-prism-route-version`. A stored answer is served only while its connection and model are still one of the version's usable steps, and only to the key that stored it.
- A workspace model called by `connectionId/model` outside a route is never cached.
- Relay sends `x-prism-cache: allow` on a routed `ai` step's first call too, when its workflow set `ai_cache`; both the workflow and the route have to opt in.
- The route's audit row records `cache: true` when the version has it. The console's route editor has an "Answer repeat calls from the cache" checkbox, the route card says when a route caches, and a save that turns it on or off says so.

Part three guards (D-1892, D-1893):

- A route save with `cache: true` and `requires.zeroRetention: true` is refused with 400 `route_cache_zero_retention` and stores no version, at the gateway's admin route API and at the api's `POST /ai/routes/{alias}`, where it is refused before the eval gate or the gateway hears of it, with a detail on `cache`. The console shows the refusal on the cache checkbox. Either setting alone saves as before.
- On a route version with the cache, the gateway keeps an answer only when its first choice finished with `finish_reason: "stop"` and, when the call sent a `response_format` or came from a Relay run key, its content parses as JSON; any other answer goes back to the caller and is not stored. An external key's answer without a `response_format` needs only `stop`.
- A different `response_format`, prompt or `max_tokens` is a different entry; a stream neither reads nor writes the cache; a hit writes no answer-replay row, so REQ-570's rows stay each step's own answer.
- A hit is logged and booked with the stored answer's prompt and completion tokens at cost 0 (`x-prism-cost-usd: 0.000000`); a workflow without `ai_cache` never asks, routed or not.
- Purging is by a new route version or `PRISM_CACHE_TTL_SECONDS=0`, never by deleting from `prism.cache`, which also holds REQ-570's replay rows (RUNBOOK).

### REQ-423 External virtual keys (v2 Could, G8, size S)

Depends on REQ-410 and REQ-122, and routes through a workspace's provider connections (REQ-411). Decision D-1610 (decided D-K2: Could, production only, off by default). Built in two parts: the gateway (part one), then the api proxy with its audit rows and the console (part two).

Part one, the gateway:

- `PRISM_EXTERNAL_KEYS=true` turns the feature on. It is off by default, and the gateway refuses to start with it on unless provider connections are on, which already needs the production profile and `PRISM_ADMIN_TOKEN`. With it off, no gateway-key route exists and every external key already minted is answered as an unknown key (401).
- `POST /admin/workspaces/{workspaceId}/gateway-keys` mints a key from a label (1 to 100 characters, no control characters, so a NUL, newline or bell is a 400), one to 20 distinct routes, `rpm_limit` (1 to 10,000) and `monthly_budget_micros` (a decimal string, at most 1,000,000,000,000: a million dollars a month). Every route must be a `connectionId/model` selector the workspace's provider connections serve right now, or the mint is refused with 400 `unknown_route`. The answer, 201, is the only place the key appears: `prism_` and 43 base64url characters. The gateway stores only its SHA-256 hash.
- A workspace holds at most 20 unrevoked external keys; a mint past that is 409 `key_limit_reached`, also when mints race.
- `GET …/gateway-keys` lists at most 100 of the workspace's external keys, active ones first and then newest first, with label, routes, limits, this month's metered spend, created and revoked times, and never the key or its hash. `POST …/gateway-keys/{keyId}/revoke` disables the key on the next call and keeps the first revoke time; another workspace's key or an unknown id is 404.
- An external key is metered, rate limited, budgeted and logged like any key, under its workspace, with one plain pass: no retries, no semantic cache, no streaming, no `auto` route. The table refuses an external key with no workspace or label, or one that retries, caches or streams, and a revoked key that is still enabled.
- Every route checks the admin token in constant time and answers `Cache-Control: no-store`. A failed request answers 500 and logs only the database's SQLSTATE, never the row.
- The prism_gateway login holds no `INSERT` or `UPDATE` on `prism.keys`. It mints and revokes only through two `SECURITY DEFINER` functions from Prism migration 0022, `prism.mint_external_key` and `prism.revoke_external_key`: the first makes only `external` keys, refuses (SQLSTATE 22023) any value outside the admin API's own bounds (an `ext_` plus UUID id, a lowercase hex SHA-256 hash, a workspace id, a trimmed label of 1 to 100 characters, 1 to 20 distinct `connectionId/model` routes, 1 to 10,000 requests a minute, a budget of 0 to 1,000,000,000,000 micros), refuses to run outside READ COMMITTED (SQLSTATE 25001), and holds the 20-key limit under the per-workspace lock, the second only sets `revoked_at` from empty to now and disables the key. So that login can't make a key of another origin, change a key's hash, routes or limits, or bring a revoked key back. With the flag on, the gateway refuses to start without `EXECUTE` on both.
- Review fixes (D-1610): the functions above replace table grants, the budget cap matches its comment, the list is capped, and the real meter is tested for an external key's 429 over its rate, 402 over its budget, refused stream and `auto`, and a key that never reaches a log line.

Part two, the api (D-1616):

- `RELAY_GATEWAY_KEYS=true` on the api serves `GET /ai/gateway-keys`, `POST /ai/gateway-keys` and `POST /ai/gateway-keys/{keyId}/revoke` for the session's own workspace. It is off by default, refused under graded, and the api refuses to start with it on unless `RELAY_PROVIDER_CONNECTIONS` is on. With it off, the three routes don't exist (404) and nothing reaches the gateway.
- All three need `ai:manage`: owners and admins in a signed-in session, never an API key. Every answer is `Cache-Control: no-store`.
- The api checks the mint body against the gateway's own bounds before it calls the gateway, so a bad label, route, rate or budget is a 400 that never reaches it. It checks each answer from the gateway against the contract and answers 500 for anything else, and a mint answer only passes with a well-formed `prism_` key.
- The gateway's refusals come back as the api's own codes: a route the workspace doesn't serve is 400 `invalid_request`, the 21st active key 409 `key_limit_reached`, an unknown key 404 `not_found`.
- A mint writes one `audit_events` row in the session's workspace, area `platform`, action `ai_gateway_key_minted`, target `ai_gateway_key` and the key id, with the label, routes, rate and budget; a revoke writes `ai_gateway_key_revoked` with the label, once: the api reads the workspace's keys before the call and writes no row only when that read shows the key already revoked; a failed or incomplete read still writes the row. Neither holds the key, and no log line does.
- A change the gateway made whose audit row then failed answers 500 and logs `gateway key change unaudited` with the key id; a mint or revoke whose answer was lost logs `gateway key change outcome unknown`, for an operator to check against the list.

Part three, the console (D-1617): Admin > AI providers and budgets has a Gateway keys section, shown only with `RELAY_PROVIDER_CONNECTIONS` and `RELAY_GATEWAY_KEYS` on and only for admins and owners; otherwise it names the flag or the role and calls nothing under `/ai/gateway-keys`. It lists each key's label, routes, rate limit, this month's spend against its budget, creation time and revocation time. The mint form takes a label, routes one per line, requests per minute (default 60) and a monthly budget in dollars, and refuses a field the api would refuse before sending. The minted key shows once with a copy button until Done; it is held only in the page's state, never in the query or mutation cache, browser storage or the address. Leaving the page, or reloading it, while a mint is in flight or the key is on screen asks first; once left, the key is gone. Done moves focus to the mint form. Revoke asks for confirmation first (REQ-438). A revoke that answers 404 reads the list again and says the key no longer exists; any other failure says so and returns focus to that key's Revoke button. The form's label check refuses the same control characters the contract does, C1 included.

### REQ-438 AI providers, routes and budgets screens (v2 Must, G8, size M)

Dependencies REQ-411 to REQ-424. Decisions D-1426 onward. The console for the AI gateway: provider connections (BYOK) and their health, routes, budgets and limits, data controls and external gateway keys. It shows only where `RELAY_AI_GATEWAY` is on. Built in parts: connections and budgets over the routes on main; then routes (with REQ-415's api), key rotation (REQ-412), data controls and gateway keys as their apis land.

Part one, connections and budgets (D-1426):

- Admin gets an AI group with one section, "AI providers and budgets" at `#/settings/admin/ai`. The group and the section show only in production with `RELAY_AI_GATEWAY` on; anywhere else the address says the section is off and calls nothing under `/ai/`.
- Provider connections, for owners and admins (`provider_connections:manage`), with `RELAY_PROVIDER_CONNECTIONS` on: the list shows each connection's provider, base URL, models, the key's last four characters and whether it is on. A form adds one (provider, https base URL, one model per line, API key); the key goes out in that request only, is never kept in page state, the query cache or mutation variables, and the form clears it on every submit. A new connection starts off.
- Each connection has Test, which shows whether the stored key worked, and Turn on or Turn off. A failed call shows the api's message beside that connection and leaves the rest of the page alone. A member without the permission sees a line saying only owners and admins manage connections, and no form.
- Budgets, with `RELAY_AI_BUDGETS` on: anyone who reads runs sees the workspace budget, each workflow budget and the run caps, with this month's spend for the workspace and workflow budgets as exact dollars. Owners and admins set one (scope, workflow for a workflow budget or an optional one for a run cap, a dollar amount up to six decimal places) and remove one after confirming. A dollar amount is turned into micro-dollars without floating point. The api's 422 `budget_not_nested` message shows in the form as it came.
- Either half with its flag off says which flag it needs and calls nothing for that half.

### REQ-429 Spend forecast (v2 Should, G8, size S)

Dependencies REQ-281, REQ-417 and REQ-418. Decisions D-1500 onward. Month-to-date AI spend and a projection to month end, with the day each budget is hit. Built in parts: the api forecast, then its panels on the usage page and the overview.

Part one, the forecast in the api (D-1500, D-1501):

- With `RELAY_COST_LEDGER` on, `GET /stats/ai-spend/forecast` (`runs:read`) answers, for the UTC calendar month holding `as_of` (default now; a later `asOf`, one before 1970 or a malformed one is 400 `invalid_request`): month to date, and a projected month-end total with a low and high band, for the workspace, each workflow and each model that answered. Amounts are digits in micro-dollars. Workflows and models are the dearest 100 by spend in the read, plus every other workflow with a budget, ordered by projection.
- The projection learns from up to 28 whole UTC days before today, from the workspace's first ledger day if that is later; a day with no call in that span counts as zero. Each remaining day of the month, today included, is expected to cost the trailing average of its weekday; today counts only what it has left of that, never below zero. The band is one standard deviation of daily spend over those days, times the square root of the days left, and its low end is never under month to date.
- Under 7 days of history there is no projection: month to date is still given, the projection and band are null, and `history_days` says how many days there were.
- Each workspace and workflow budget (REQ-417) comes back with its limit, what is spent this month, and a status: `hit` with the UTC day it was reached, `will_hit` with the day the forecast reaches it, `within` when the forecast stays under it this month, or `not_enough_history`. Run caps have no month and are left out.
- The numbers are plain statistics over one read-only snapshot of the ledger, so the same ledger and `as_of` always give the same answer. The ledger has no route column, so a per-route forecast waits on REQ-415's routes.
- With the flag off, and always under graded, the route is 404 and the graded OpenAPI document is unchanged.

Part two, the panels (D-1507):

- The `#/ai/usage` page opens with "This month, UTC": spent this month, the projection to the month's last day with its likely range, a line saying how many of the 7 days of history there are when there is no projection yet, every monthly budget (reached first, then the soonest to be reached) with spent, limit and what the forecast says, and the month-end forecast of the top 10 workflows, each linking to its workflow, and the top 10 answering models. It reads the forecast once and keeps it for a minute.
- The overview shows "AI spend this month" with the same totals and only the budgets reached or projected to be reached, and a link to the usage page, for a signed-in session in production with `RELAY_COST_LEDGER` on. Anywhere else it shows nothing and makes no call.
- A line above the numbers says how the projection was made from the api's `history_days` ("over the last N days"), or that it needs 7 days and how many there are.
- A failed forecast read is one line with a "Retry the forecast" button, not an alert, and leaves the rest of either page in place. Days are named in UTC; a reached or projected budget with no day reads "this month" rather than failing. Both panels pass axe loaded, failed and short of history.

### REQ-598 Spend anomaly flags (v2 Should, G8, size M)

Dependencies REQ-281, REQ-429 and REQ-440. Decisions D-1611 onward. A daily check flags a workflow, route or model whose daily spend or cost per run sits well above its own trailing median and above a spend floor, names the likely driver, sends the flag through the REQ-440 channels, and lets an owner or admin acknowledge it. Built in parts: the sweep and the api, then the panels on the usage page and the overview.

Part one, the sweep and the api (D-1611, D-1612):

- With `RELAY_SPEND_ANOMALIES` on (it needs `RELAY_COST_LEDGER`), each api runs an hourly sweep over the last whole UTC day, a minute after it ends. Each day of the window is rolled up once per workspace into daily rollups, and the day is judged once per workspace: later passes, and a second api sweeping at the same time, read no ledger rows and record nothing more. For each workflow and each answering model it compares that day's spend, and its cost per run, with the 28 days before it, counted from the subject's first ledger day in that span, a day without calls counting as zero spend.
- A day is flagged when its robust z-score, 0.6745 times its distance from the median over the median absolute deviation, is at least 3.5, and its spend is at least $1, so cents never alert. With no absolute deviation it falls back to the mean absolute deviation. In every case the day must also sit at least 1.25 times its median and at least the floor above it (for cost per run, the rise times the day's runs), and a zero median is not enough history. The threshold is compared before the score is rounded. Spend needs 7 days of history; a subject whose spend median is zero (one that runs on some days only, such as weekly) is judged against its active days, which needs 4. Cost per run needs 7 days with runs.
- A flat series, a near-flat one with cent-level noise, and a steadily growing one are never flagged; a weekly job's usual run day is not flagged, and a dear one is.
- Each flag names its driver from the day's runs, calls per run, tokens per call and cost per token against the median of each: `more_runs`; `repair_calls` only when calls after the first in a run rose; `more_tokens_per_call`; `pricier_model` when the share of calls answered by a model other than the one asked for rose by 0.1 or a workflow's main model differs from its usual one; `price_change` only when the day used a newer `ai_prices` row than its history; else `unclear`, also when no factor rose by a quarter. The plan's "more tokens per run" is split into calls per run and tokens per call.
- A flag is recorded once per workspace, subject, day and metric, so several apis or repeated sweeps never duplicate it. With `RELAY_WEBHOOKS` on, a new flag is queued as an `ai.spend_anomaly` delivery to every active endpoint subscribed to it (one scoped to a workflow gets only that workflow's flags), and Slack and Teams channels get a one-line summary.
- `GET /ai/spend-anomalies` (`runs:read`, `limit` 1 to 200, default 50) lists flags, unacknowledged first, then newest day and highest score. `POST /ai/spend-anomalies/{id}/acknowledge` (`ai:manage`, no API key) stamps who acknowledged it and when and writes one `audit_events` row, area `platform`, action `ai_spend_anomaly_acknowledged`; a second acknowledgement answers `already: true` and writes nothing. An unknown id is 404.
- The ledger has no route column, so per-route flags wait on REQ-415's routes.
- With the flag off, and always under graded, the routes are 404, no sweep runs, the webhook form doesn't offer `ai.spend_anomaly`, the api refuses an endpoint subscribing to it (400), and the graded OpenAPI document is unchanged.

Part two, the panels (D-1615):

- With `RELAY_SPEND_ANOMALIES` on in production, `#/ai/usage` shows "AI spend flags" under the month's forecast: every listed flag as one sentence naming the subject (a workflow links to its page), the UTC day, the amount against its usual amount (a day's spend, or cost per run) and the cause in plain words. An acknowledged flag says who acknowledged it and when, as a person: "you", the member's email for owners and admins (who may read the roster), else "another member"; never the stored user id.
- Owners and admins get an Acknowledge button on each open flag; the flag's sentence describes the button. A new acknowledgement updates the flag in place and says so in a status line; one someone made first is an outcome ("had already acknowledged"), not an error; a flag that is gone (404) says so and reads the list again, and says the list is refreshed only once that read answered; a 403 says only owners and admins can. Each flag acted on keeps its own outcome line, so a second quick acknowledgement never hides the first one's. Editors and viewers see the flags with no button.
- The overview's "Needs attention" lists up to five open flags, newest first, with a link to all of them on the usage page. Acknowledged flags never appear there, and "Nothing needs attention" shows only when the flag list answered with none open, never while the boot flags are still unknown or after they failed to load (then the section says the flags couldn't load). The section's loading line waits for the flag list too.
- The usage page and the overview share one read, kept for a minute and not read again on focus. A failed read is one line with "Retry the spend flags", never an alert, and the rest of either page stays. With the flag off, off the production profile, or in a token tab, neither page shows or reads the flags.
- Both panels pass axe loaded, failed and empty, on both pages.

### REQ-599 AI spend insights (v2 Should, G8, size M)

Dependencies REQ-598, REQ-415, REQ-418 and REQ-429. Decisions D-1741 onward. A weekly and on-demand plain-English summary of AI spend with suggestions. Every fact and candidate saving is computed first, from the ledger, the forecast and the spend flags; a model may later only word them, and a suggestion is never applied on its own. Built in parts: the computed insights and a templated summary in the api (part one); the weekly digest, stored and sent through the REQ-440 channels (part two); a summary worded through a gateway route and checked against the facts (part three, once the api can make a call through a workspace route); the panel on the usage page (part four).

Part one, the computed insights (D-1741):

- With `RELAY_AI_INSIGHTS` on (production only, off by default, refused without `RELAY_COST_LEDGER`), `GET /ai/insights` (`runs:read`) answers for the 7 whole UTC days before `as_of` (a day, default today; a later day or anything but `YYYY-MM-DD` is 400 `invalid_request`). It is read-only.
- Facts: the week's spend and the week before's, the change in whole percent (half away from zero, null when the week before spent nothing), and the dearest 5 workflows with their spend both weeks, calls, repair spend (calls after a step attempt's first) and the model that answered most calls. Unpriced calls count as nothing. Other workspaces' calls are never read.
- Suggestions, at most 5, budgets and open flags first, then savings dearest first:
  - `budget_change` for each monthly budget the REQ-429 forecast says is reached or will be, with its day, linking to `#/ai/usage`; the forecast is read now, or at the week's last instant when `as_of` is given;
  - `review_anomalies` with the count of unacknowledged REQ-598 flags (only with `RELAY_SPEND_ANOMALIES` on; `open_anomalies` is null otherwise), linking to `#/ai/usage`;
  - `cap_repair_calls` when a workflow's repair spend is at least $1 and a fifth of its week, with that spend as the saving;
  - `cheaper_model` when a workflow's calls on its top model (the one that answered most of its calls) were paid at least $1 more than their tokens cost at the `ai_prices` row, in force on the week's last day, of another model the workspace ran that week; the largest such saving, the cheaper cost rounded up, so a saving is never more than was paid. A model priced at nothing is never offered.
  Each workflow suggestion links to `#/workflows/{id}`.
- `summary.text` is written from those facts by a fixed template, and `summary.source` is `template`. Amounts read as dollars to the cent.
- With the flag off, and always under graded, the route is 404 and the graded OpenAPI document is unchanged.

Part two, the weekly digest (D-1742):

- With `RELAY_AI_INSIGHTS` on, the api checks every hour whether the last whole week, Monday to Sunday in UTC, has a digest, from a minute after Monday starts. If not, it works out that week's insights as `GET /ai/insights?as_of=<that Monday>` would and stores them with their summary as one `ai_insight_digests` row. Only that week is made: weeks the api was down for are not made later. Several apis checking at once store one digest a week, and only the one that stored it sends it.
- With `RELAY_WEBHOOKS` on, a new digest goes out as an `ai.spend_digest` delivery to every enabled endpoint that subscribes to it and isn't for one workflow. A standard endpoint gets the week, its spend and the week before's, the change, the open flags and the suggestions in the signed body; a Slack, Teams or email channel gets one line with the week, the spend, the change and how many suggestions there are, built from numbers and days only. Subscribing to `ai.spend_digest` without `RELAY_AI_INSIGHTS` is 400 `invalid_request`, and the console offers it only with the flag on.
- A digest delivery's event id is `0-1` and the digest's seq padded to 19 digits, and a drift flag's (REQ-376) is `0-2` and its seq padded the same way (D-1888), so the two never match and an endpoint subscribed to both gets each.
- `GET /ai/insights/digests` (`runs:read`) lists the newest 12 digests, newest first, each with its id, week, creation time and the insights as stored. A stored digest that no longer fits the insights shape is a 500, not a guess.
- The table takes only inserts from the api: no digest is changed or deleted, and another workspace's digests are never read.

Part three, the worded summary (D-1744):

- With `RELAY_AI_INSIGHTS_WORDING` on (production only, off by default, refused without `RELAY_AI_INSIGHTS`, `RELAY_AI_GATEWAY`, `RELAY_PROVIDER_CONNECTIONS` and `RELAY_SECRETS`), the weekly digest job asks the workspace's default route, called with the workspace's run key at temperature 0, to word the summary. The route sees only the computed facts, each figure already written out, and no ids of the workspace's own beyond workflow and model names; no link and no raw amount is sent.
- The worded text is kept only when it is plain text of at most 1,200 characters with no link, names the week's spend, writes no number as a word ("one" aside) and no digit outside 0-9, and every figure in it (amounts, percentages, days and other numbers) is one of the facts. Then the digest's `summary.source` is `model` with the route's name. Otherwise, and when there is no default route, no run key, the key can't be opened, the call fails, the answer is cut off or anything else goes wrong, the template summary is stored and the reason is logged without the text; the week's digest is never lost to the wording.
- The digest is stored once either way; `GET /ai/insights` keeps the template summary. The run key never appears in the digest or the log.

Part four, the panel on the usage page (D-1743):

- With `RELAY_AI_INSIGHTS` on as well as `RELAY_COST_LEDGER`, read from the flags the shell already fetched, `#/ai/usage` shows a "Last week" section above the month's forecast. It reads `GET /ai/insights` once and shows the summary, the week's spend against the week before with the change, and each suggestion as one sentence with a link to where its setting lives: the workflow for repair calls and a cheaper model, AI providers and budgets in Settings for a budget. Nothing on the panel changes a setting. A week with no suggestions says so.
- Below it, "Past weeks" lists the stored digests from `GET /ai/insights/digests`: each week, its spend, the change and how many suggestions it had. No digest yet says the first one comes after a whole week.
- A failed read shows a line and a retry for that part only, and leaves the rest of the page in place. With the flag off the panel makes no call. The panel passes axe.

### REQ-424 Audit and permissions (v2 Must, G8, size S)

Connection added, key rotated or revoked, route changed, budget changed, capture toggled and external key minted are all `audit_events`; only owners and admins manage connections and budgets, editors pick routes, viewers see usage. Of those, only prompt capture exists so far (REQ-419); the rest land with REQ-411, REQ-412, REQ-415, REQ-417 and REQ-423, each auditing its own change with an `ai_` action and checking `ai:manage`. Decisions D-1261 onward.

Part one, capture and call content (D-1261):

- The gateway serves `GET /admin/capture` (`{enabled, retention_days, updated_at}`), `PUT /admin/capture` and `GET /admin/requests/{id}/content` beside `GET /admin/requests`, under the same admin token. `PUT` takes `{enabled?, retention_days?}` (at least one; retention 1 to 90; anything else 400 `invalid_request`) and answers `{before, after}` from one transaction that locks the row first, so two writers can't both report the same `before`. Content is `{request_id, created_at, messages, answer}` with secret references already masked; an id that isn't a UUID is 400, an uppercase id finds the same call (ids are minted lowercase), and a call with no stored content is 404 `not_found`.
- A new action, `ai:manage`, needs owner or admin, and no API key can hold it whatever its scopes (`NO_KEY`); the demo token keeps its v1 reach, as for every action (REQ-213). A per-workflow grant never raises it, since the resource is the workspace. With `RELAY_AI_GATEWAY` on, the api serves `GET /ai/capture`, `PUT /ai/capture` and `GET /ai/requests/{id}/content` behind it; an editor or viewer is 403, no credential 401. With the flag off, and always under graded, the routes are 404 and the graded OpenAPI document is unchanged.
- `PUT /ai/capture` writes one `audit_events` row, area `platform`, action `ai_capture_changed`, target `ai_capture` / `default`, with the gateway's `before` and `after`, after the gateway answers. If the row can't be written, the api puts the gateway's `before` back and answers 500, so a change is never left in place without its record; a failed put-back is logged as `ai capture change unaudited`. When the gateway's answer is lost (timeout, a 5xx, an unexpected shape), the api reads the setting back and, if it now holds what was asked, writes the row with `before: null` and `answer_lost: true`; it still answers 500. A failed read-back is logged as `ai capture change outcome unknown`.
- `GET /ai/requests/{id}/content` writes one row, area `platform`, action `ai_content_read`, target `ai_request` / the id, before it answers. If the row can't be written, the content is not returned (500). The row carries no prompt or answer text, and the reply is `cache-control: no-store`.
- The gateway's answers pass through only when they match the contract's shapes; a gateway 400 is the caller's 400, the gateway's own `not_found` on a content lookup the caller's 404, and anything else (a bare 404 from a gateway without the route included) 500 `internal_error` with the api's generic message, as in REQ-419 part four.
- No migration: the rows use the existing `platform` area, so the audit log's area filter needs no change and `action` tells them apart.

Part two, the rest of the list (D-1740): by now every change on the list writes its own row except two, registering a connection and switching one on or off, which this part adds. External keys (REQ-423) aren't built, so minting one is audited when they are.

- `POST /ai/connections` writes one row, area `platform`, action `ai_connection_added`, target `ai_connection` / the new id, with the provider, base URL, models, `enabled` and the key's last four characters, never the key. `PUT /ai/connections/{id}/enabled` writes `ai_connection_enabled_changed` with `{enabled}`; asking for the state a connection already has still writes a row, as a repeated key revocation does.
- Each row is written after the gateway answers. The gateway can't take a change back, so if the row can't be written the api answers 500 and logs `ai connection change unaudited` with the action and connection id. If the gateway's answer is lost (a timeout, a 5xx, a shape the api doesn't accept), the change may have landed with no row: the api answers 500 and logs `ai connection change outcome unknown`. A refused, unknown or forbidden change writes nothing.
- A role table over the AI routes pins the permission half: viewers and up read usage (`/ai/requests`, `/stats/ai-spend`, `/ai/budgets`) and the route list an editor picks from in the builder; only admins and owners manage connections, keys, routes, the default route, the run key, budgets and capture, or read call content.

### REQ-427 Gateway test suite and drills (v2 Must, G8, size M)

Evidence that the gateway keeps provider keys secret, holds its limits under load and keeps a step effectively once when a provider or the gateway dies. Everything runs in `pnpm ci:local` on the production profile, against stub providers on loopback, so no real provider key is needed. Dependencies REQ-411..REQ-419. Decisions D-1646 onward. Built in four parts; the REQ is done when all four have landed.

Part one, the key-leak check (D-1646):

- One e2e test drives the gateway, Relay's api and a Relay worker through every path that handles a secret: registering a provider connection, rotating and revoking its key, testing a connection whose key the provider refuses with a 401 that repeats the key, minting the run key, a routed run with it, a routed run whose provider repeats the key in its answer, prompt capture on, and the admin token on every admin call.
- The gateway runs as its own process, composed as `main.ts` composes it, against an OpenAI-compatible test provider served over HTTPS on loopback. The only difference from production is that its connection client may reach that one loopback address.
- Every log line the gateway, the api and the worker write at `trace` (stdout and stderr, read after each process closed), every span the worker exports over OTLP, every api answer and every row of every table in the `public` and `prism` schemas, read as text (what `pg_dump` would write), are searched for each secret: the provider keys up to their last four characters (which are shown on purpose), the run key, the gateway admin token, the gateway's database password, Relay's demo token, the session tokens, the workers' built-in gateway key and both key-encryption keys. Each secret is also searched in hex (a `bytea`'s text) and in base64 and base64url at each byte offset, so it is found inside a larger encoded value too. The test fails on any hit and names the secret and where it was found. The secrets are long random strings, so a hit can't be a coincidence.
- Each haystack must also hold a marker the scenario put there (the gateway's own `trace` level, its upstream attempts for both routed runs, both run ids in the worker log and spans, the prompt text and a key fingerprint in the rows), so a capture that silently caught nothing can't pass.

Part two, the adapter contract (D-1647): one table of cases runs against both adapter families (OpenAI-compatible and Messages). Each family maps a success to the same completion shape with usage, and maps a provider 401, 403, 429, 5xx, a timeout, an oversize body and a body that isn't JSON to the same Prism failure; a structured-output request reaches each provider in its native form.

Part three, races on workspace keys (D-1648): 50 routed calls at once with a workspace's run key, through the gateway process and a provider connection, never admit more than its `PRISM_RUN_KEY_BUDGET_MICROS` holds or its `PRISM_RUN_KEY_RPM` allows, every refused call reaches no provider, and the admitted ones settle with nothing left reserved. On Relay's side, 50 AI budget holds at once never pass a workspace budget that fits fewer. The built-in key races (REQ-123, REQ-124) stay as they are.

Part four, the drills (D-1649): a workspace's run key calls a route with two steps, each a provider connection, through the gateway process, and a real worker runs the step. A gateway killed with SIGKILL mid-call is restarted on the same port; Relay retries the step, which succeeds on a later attempt, and the provider's count says it was paid twice, with one gateway log row (the killed gateway wrote none). A first-step provider killed mid-call fails over to the second step: the step succeeds on its first attempt with the second provider's answer, the first leg is logged as `unavailable`, each provider was called once, and the gateway's log row shows the fallback and two attempts. The REQ-570 drills cover the same kills on built-in keys.

### REQ-570 Replay a finished AI answer after a crash (v2 Should, G8, size M)

A worker that dies after the gateway answered but before the step's checkpoint runs the `ai` step again and pays for the same answer twice. The gateway keeps each finished answer under the step's key for 24 hours and hands it back to the retry instead of calling the provider again. This reduces double spend; it doesn't close it, since a call the gateway itself loses mid-flight is still paid for twice. Dependencies REQ-416 (run keys) and REQ-419 (step headers). Decisions D-1545 onward.

Part one, the replay (D-1545):

- `AiRequest` carries `callPhase` (`first` or `repair`). The `ai` and `agent` executors send `first` for the first call and `repair` for the one repair; the stepKey stays `{run_id}:{step_seq}` for both.
- With step headers on (`RELAY_AI_GATEWAY`), the OpenAI-compatible provider sends `x-relay-call-phase` beside `idempotency-key`. With them off, or without a step key, it sends neither, as before.
- `PRISM_ANSWER_REPLAY` (`true` or `false`, default `false`) turns the gateway side on. A call takes part only when it is not a stream, carries `idempotency-key`, and its `x-relay-call-phase` is exactly `first` or `repair`; any other call is never read from or written to the replay store.
- The replay key is SHA-256 over the virtual key id, the key's workspace, the step key, the phase, the alias, `max_tokens` and the request body with object keys sorted. So the repair call never gets the first call's answer, a changed request misses, and one key or workspace never sees another's answer.
- A replay hit answers 200 with the stored body, `x-prism-replay: true`, `x-prism-cost-usd: 0.000000`, the stored provider and `x-prism-fallback: false`. It makes no upstream call, takes no budget hold and no rate slot, and logs a request row with cost 0, no attempts and the stored tokens. Relay copies `x-prism-replay` into the step's attempt, and the stored answer still goes through Ajv and the one repair.
- A successful upstream answer is stored for 24 hours, whatever its temperature: the replay hands one step back its own answer, which isn't sampling it again. A store that fails is logged and the paid answer still goes back. A replay lookup that fails is a miss.
- Replay applies to workspace keys (provider connections, run keys) as well as built-in ones, unlike the exact-match cache. Answers live in `prism.cache` beside cache entries and are purged by the same sweeper.

Part two, the request log (D-1548):

- Each request log row has `replayed`: true only for a call answered from the replay store. Rows logged before it read false. The admin search returns it, and Relay's `GET /ai/requests` passes it on as `replayed`, null when the gateway is older than the column. The console's AI request log shows such a call as `replay` in its Cache column.
- A replay entry keeps the route version that answered it. A replayed answer to a workspace route carries that `x-prism-route-version`, even after a newer version went live, so the step's log still names the route that produced its answer.

Part three, the drills (D-1549). Real worker processes and a real gateway process over one database, with an upstream that counts every paid call:

- A worker killed with SIGKILL right after the answer came back, then reclaimed by one of two fresh workers: the run succeeds, the provider was called once, and the step's log rows read paid then replayed.
- A worker killed just before its repair call: the retry replays the first answer and pays only for the repair, so the provider saw `first`, `repair`, and the log reads paid, replayed, paid.
- The gateway killed while the provider holds the call: the gateway stored nothing, the worker's retry goes to a restarted gateway and pays again. The drill asserts two provider calls for the one step: the gap is counted, not claimed as zero.

### REQ-497 Sandboxed code step (v2 Must, G12, size M)

Extends REQ-207 with its first extension node. Decisions D-950 onward. Built in parts (D-950, D-954): the sandbox runtime in `packages/code-sandbox`, then the `code` node in the engine (catalog entry, publish and planner, executor and output schema), then its wiring in the api and worker (the sandbox as the runner, the compile check at publish, the run's clock), then the simulator. Each part's criteria are below; the REQ is done when all four have landed. With `RELAY_EXT_CATALOG` on, a `code` node is publishable, runnable and testable in the simulator.

Part one, the sandbox runtime (D-951, D-952):

- `runCode` runs a step's source as the body of `function (input)` in QuickJS compiled to WebAssembly, in a fresh worker thread per call, and returns the JSON value it returns. The input is a JSON copy of what the step was given; nothing else from the host is reachable.
- The guest has no network, filesystem, process, module loader, timers or host functions: `fetch`, `require`, `process`, `setTimeout` and `import()` are absent or refused, so calling them fails the step.
- With no seed, `Date` is not defined and `Math.random` throws. With a seed (`clock` in epoch milliseconds and a 32-bit `random`), every clock read returns `clock` and `Math.random` is a seeded generator, so the same source, input and seed give the same output on every run.
- Limits default to 64 MB of guest memory, 1 s of execution and 256 KB of serialized output. A loop past the time limit, an allocation past the memory limit or an output past the size limit (counted in UTF-8 bytes) ends the call with a `code_error` naming the limit, and the worker thread is torn down. A step that only ends past its time limit inside one native call is still a `time_limit`. A backstop terminates a thread that doesn't stop within 1 s of its limit, timed from the step's first instruction so a slow thread start doesn't count against it.
- A thrown error, a syntax error, a promise, `undefined`, a value JSON can't carry or one nested deeper than 64 levels ends the call with a `code_error` that carries the message and the guest stack trace, each capped at 4 KB of UTF-8. A `code_error` is never retried. Nothing the step returns or throws can make `runCode` throw in the host, and a returned key named `__proto__` stays a plain key.
- For a TypeScript step the guest thread strips the types with Node's `module.stripTypeScriptTypes` (strip mode, so line and column numbers hold) and refuses TypeScript-only syntax such as `enum` with a `code_error`.
- One call that hits a limit doesn't stop other calls: a test runs a `while (true) {}` call beside a normal one and the normal one finishes.

Part two, the `code` node in the engine (D-954, D-955):

- The extension catalog lists `code` (no side effect, no approval) with params `language` (`javascript` or `typescript`, required), `source` (required, never templated), `input` (object, required, templatable: the values the code gets), `output_schema` (object, required) and `clock` (`none` or `seeded`, optional).
- Publish accepts a `code` node only when the extension catalog is loaded; without it, which graded forces, a `code` node is `invalid_node_type` as before and every pack check is unchanged. Publish refuses a `source` over 64 KB and one the caller's compile check refuses (`invalid_param_type`), and an `output_schema` that doesn't compile (`invalid_output_schema`). Templates in `input` get publish's template checks.
- The planner plans a `code` node like any step with no side effect: no idempotency key, and a resume rebuilds it the same way. A string in `input` that is one whole `{{path}}` keeps the looked-up value's JSON type; any other string renders as text, as templates do for pack nodes.
- The executor sends `source`, `language` and the resolved `input` to a `CodeRunner` port and checks the returned value against `output_schema` with no repair call. A runner failure or a schema miss ends the step `failed` with `code_error`, a permanent code that is never retried, its message naming the reason and its body carrying the reason and the stack or schema errors.
- With `clock: seeded` the runner gets the run's `created_at` as the clock and a 32-bit seed derived from the step's `{run_id}:{step_seq}`, so every attempt and a reclaimed step get the same seed.

Part three, wiring in the api and worker (D-956, D-957):

- With `RELAY_EXT_CATALOG` on, publish and `POST /workflows/validate` accept a `code` node and refuse source that doesn't parse, or TypeScript the sandbox can't strip, with `invalid_param_type` on `params.source` and the parser's message. With it off, a `code` node is still `invalid_node_type`.
- With `RELAY_EXT_CATALOG` on, the worker runs a `code` step in the sandbox and hands its output to later nodes; a step that throws fails the run with `code_error` after one attempt, and a seeded step reads the run's `created_at` as its clock.
- The sandbox labels a failure after its deadline `time_limit` (an out-of-memory error stays `memory_limit`), and a throw from the step's own `toJSON` or `then` `thrown`, never `invalid_output`.
- Type stripping and the publish compile check run in a sandbox thread, never in the api or worker thread, so a hostile source fails only its own request: a valid TypeScript step still compiles and runs after one. The check compiles without running anything, and one publish checks at most 25 distinct code sources.

Part four, the simulator and the heap cap (D-958, D-959):

- With `RELAY_EXT_CATALOG` on, `POST /sandbox/simulate` runs a `code` step in the same sandbox the worker uses and hands its output to later nodes; a failing step ends the simulation `failed` with `code_error`, and a pinned code step skips the sandbox. With it off, a `code` node is refused with `invalid_node_type`, as publish refuses it.
- Typed array and ArrayBuffer storage count against a step's memory: the guest's WebAssembly heap is capped (D-959), so a step that hoards buffers ends `memory_limit` and the host process stays bounded, in the worker and the api alike.

Follow-ups (D-1220, D-1221, D-1222):

- Lint reads a `code` step's templates from `input` only: a `{{...}}` inside `source` or `output_schema` is program text and raises no finding. `POST /workflows/validate` lints with the extension catalog.
- A source publish didn't compile is refused in words that say so, never with the "source does not compile:" prefix: past the 25 distinct sources a publish compiles, and when the pre-publish read of the workflow fails (logged as a warning). Both still fail closed.
- A run whose snapshot holds a `code` node needs the engine feature `code_step` (D-1222). A worker declares it only when its extension catalog lists `code`, so a worker without the extension never claims such a run. Recovery's worker check requires it, so a recovery with no live worker declaring it is refused as `worker_step_ceiling_unverified`. With `RELAY_EXT_CATALOG` on, the api refuses to start while a live worker lacks it. Runs without a code node, graded runs included, need nothing new.
- With `RELAY_EXT_CATALOG` on, a run holding `code` steps can be recovered (REQ-581): a succeeded code step is carried like any other, and a failed one can be the restart boundary with no gate, since it has no side effect and needs no approval. Without the extension a code step stays an `invalid_boundary`.

### REQ-283 Eval suites (v2 Could, promoted by REQ-500 to Should, G12, size M)

Depends on REQ-282 for prompt references and REQ-415 for routes. Decisions D-1671 onward. A workspace keeps eval suites: a prompt, an `output_schema`, a model and up to 200 labelled cases. A suite runs on demand and reports its pass rate, a confusion matrix per enum field, cost and latency, and the console shows them at `#/ai/evals` (REQ-500). Built in parts: the suite store and its API; eval runs and results in the api; the worker that runs them; the console page; then REQ-500's example suites, route pin and schedule.

Part one, the suite store (D-1671):

- The v2 flag `RELAY_EVAL_SUITES` (off by default, refused under `graded`, hidden from graded `/ops/flags`, production only) adds `GET /ai/eval-suites` (the newest version of each suite, without its cases, by name, at most 100), `GET /ai/eval-suites/{name}` (the newest version in full), `GET /ai/eval-suites/{name}/versions` (every version without cases, newest first, at most 200), `GET /ai/eval-suites/{name}/versions/{version}` (one version in full) and `POST /ai/eval-suites/{name}`. With the flag off those routes don't exist.
- A suite name is 1 to 64 lowercase letters, digits, `_`, `.` and `-`, starting with a letter or digit. A save's body is `{"expectedVersion", "prompt", "output_schema", "model", "cases"}`:
  - `prompt`: 1 byte to 32 KiB of UTF-8, the same template an `ai` node takes. Each case's `input` stands in for the trigger body, so the prompt reads it as `{{trigger.body.…}}`.
  - `output_schema`: a JSON object (else 400) of at most 16 KiB that compiles the way an `ai` node's does. A larger schema, or one that doesn't compile, is 422 `invalid_output_schema`.
  - `model`: null for the worker's default model, or a model name of 1 to 200 characters.
  - `cases`: 1 to 200 cases, each `{"id", "input", "expected"}`. A case id is 1 to 64 characters from the name alphabet and is unique within the suite. `input` is a JSON object of at most 8 KiB. `expected` holds 1 to 20 fields, each a string, number, boolean or null. Every expected field must be a property `output_schema` declares, and a value outside that property's `enum` can never pass. Either one is 422 `invalid_eval_case`, naming `cases.N.expected.field`.
  - The whole body is at most 1 MiB (413 past that). A malformed body, or a string or key holding NUL or an unpaired surrogate, is 400 and stores nothing.
- A save stores version `expectedVersion + 1` and answers 201. Use `expectedVersion` 0 for a new suite. If another save landed first, the answer is 409 `eval_suite_version_conflict`, with the latest version in its details. A save equal to the newest version answers that version with 200 and stores nothing. Versions never change and are never deleted. A workspace holds at most 100 suites, and a 101st name is 409 `eval_suite_limit_reached`. A suite holds at most 1000 versions, and a save past that is 409 `eval_suite_version_limit_reached`. Migration `0093_eval_suites.sql` holds the same checks.
- Reading takes `workflows:read`, and saving takes `workflows:write`, so an API key can keep suites beside its workflow definitions. Each stored version is audited as `eval_suite_saved` with its name, version, model and case count, never its prompt or cases.
- An unknown name, or a version from 1 to 1000 the suite doesn't have, is 404; a version outside that range is 400. Under `graded`, the routes and the graded OpenAPI document are unchanged.

Part two, eval runs in the api (D-1672):

- With `RELAY_EVAL_SUITES` on, `POST /ai/eval-suites/{name}/runs` with a JSON body, `{}` for the newest version or `{"version": n}`, queues an eval run of that suite version and answers 202 with the run. The run's id is `evr_` and a UUID, and its state is `queued`. Its model is the suite's, or null for the worker's default. An unknown suite or version is 404. A workspace has at most 3 runs `queued` or `running` at once, and a fourth is 409 `eval_run_limit_reached`. Starting takes `workflows:write`, and each start is audited as `eval_run_started` with the suite, version and run id.
- `GET /ai/eval-runs` lists the workspace's runs, newest first, at most 100, optionally narrowed with `?suite=`. `GET /ai/eval-runs/{id}` answers the run with its summary and its case results, in case order. An unknown id is 404. Both take `workflows:read`.
- The summary is computed from the stored results:
  - `done` and `total` count cases.
  - `passed`, `failed` and `errored` count outcomes. `pass_rate` is passed over done, or null with none done.
  - `confusion` holds, for each expected field whose `output_schema` property has an `enum`, a matrix of expected value by answered value, counting each scored case that expects that field. An answer outside the enum, a missing one, or no answer (an errored case) counts under `null`.
  - `tokens` holds the prompt and completion sums. `cost_micros` sums the priced cases, and `unpriced` counts the cases that called the model and got no price (a case refused before any call costs nothing and isn't counted).
  - `latency_ms` holds `p50` and `p95` over the cases that called the model, or null with none.
- A case result holds:
  - the case id
  - `outcome`: `pass` when every expected field equals the answer's, `fail` when the answer validated but a field differs (listed in `mismatched`), or `error` when no valid answer came back (`error_code`, such as `ai_output_invalid` or `upstream_timeout`)
  - the answer (`output`)
  - the model that answered, the tokens, the cost in micro-dollars or null, and the latency
- `POST /ai/eval-runs/{id}/cancel` moves a `queued` or `running` run to `cancelled` (200) and audits `eval_run_cancelled`. Results already stored stay. A finished run is 409 `eval_run_finished`. Cancelling takes `workflows:write`.
- Migration `0094_eval_runs.sql` adds `eval_runs` and `eval_results`. Results are only inserted, one per run and case, and always in their run's workspace. An answer stored with a result is at most 64 KiB of JSON text. The worker role may read suites, claim and update runs, and insert results. The worker that runs the cases is part two (b).

Part two (b), the worker that runs the cases (D-1673):

- With `RELAY_EVAL_SUITES` on a worker, it claims the oldest `queued` run, or a `running` one whose lease has lapsed, with `FOR UPDATE SKIP LOCKED`, so two workers never hold the same run. The lease is 60 s and is extended every 20 s while a case is with the model. A worker works one eval run at a time, beside its workflow runs.
- A run's model is the suite's, or `AI_MODEL` when that is null. A model that is neither `AI_MODEL` nor on the `RELAY_AI_NODE_MODELS` allowlist fails the run as a whole with `eval_model_not_allowed`, before any call.
- Each case runs through the same `ai` executor an `ai` step does: the suite's prompt is rendered with the case's `input` as the trigger body, then sent with the suite's `output_schema`, at temperature 0, with one repair on a reply that doesn't validate. A prompt that reads a field the input lacks makes that case `error` with `template_unresolved` and no call.
- A case passes when each expected field is strictly equal to the answer's (`"1"` is not `1`); the answer's other fields aren't scored. Its cost is what the provider or gateway charged, else the `ai_prices` price in force for the model that answered (or the one asked for), rounded up; null when there is neither.
- Each result is stored as soon as its case ends, and only while this worker holds the lease on a `running` run. A worker that dies mid-run leaves the results it stored; the next claim skips those cases, and a late write from the dead holder stores nothing, so no case is scored twice. A cancelled run stops at the next heartbeat or result, with the case in flight aborted and not stored.
- An answer the table can't hold (over 64 KiB as stored, or text jsonb refuses such as a NUL or a lone surrogate) is stored as an `error` case with `eval_output_unstorable`, and a suite version whose stored cases can't be read fails the run with `eval_suite_unreadable`, so neither makes the run loop through reclaims.
- After the last case the run is `succeeded`, whatever the outcomes. On shutdown the case in flight is aborted, not stored, and the lease is handed back so another worker takes the run at once.

Part three, the console page (D-1674):

- `#/ai/evals` is a signed-in session's page. With the production profile and `RELAY_EVAL_SUITES` on, the main nav links it as "AI evals"; otherwise the page says it is off and calls nothing, and a token tab is asked to sign in.
- It lists the workspace's suites (name, newest version, model or "default", case count, saved). With none, it says how to save one through the api.
- `?suite=` opens a suite: its newest version, model and prompt, its runs newest first, and a button that runs the newest version and opens the new run. A refused start (such as `eval_run_limit_reached`) shows the api's error.
- `?suite=&run=` opens a run: its state and how many cases are done, the pass rate, pass/fail/error counts, cost, tokens and p50/p95 latency, a confusion matrix per enum field, and each case's outcome, wrong fields, error code, model, tokens, cost (or "unpriced") and latency. A queued or running run is read again every 2 s until it ends (not after a failed read), and can be cancelled from the page. A run opened under another suite links to its own suite instead of showing it. Pass rates round down to one decimal, so a near-pass never reads as 100%.
- Saving and editing suites stays in the api for now.

### REQ-500 Evals page (v2 Should, G12, size M)

Promotes REQ-283 to Should. Depends on REQ-283, REQ-415 for routes, REQ-282 for prompt references and REQ-233 for schedules. Decisions D-1675 onward. The triage corpus ships as an example suite, runs can be pinned to a route version, and a suite can run on a schedule as well as on demand. Built in parts: the example suites first, then the schedule, then the route pin once REQ-416's route pins land.

Part one, example suites (D-1675):

- `pnpm eval:suites -- --api <url>`, with an api key that has `workflows:read` and `workflows:write` in `RELAY_API_KEY`, saves Relay's example eval suites into that key's workspace. It reads each suite's newest version and saves with it as `expectedVersion`, so an unchanged example is answered 200 and stays the same version. `--print` writes the suites as JSON instead and calls nothing. The key is read from the environment only, never an argument. Exit codes: 0 when every suite saved or was unchanged, 1 when the api refused one (its status and error code are printed), 2 for bad usage (including an `--api` that isn't an http(s) URL, or a key that is missing or holds whitespace or control characters, which is never printed), 3 when the api couldn't be reached or answered with something that isn't its JSON. A failure on one suite doesn't stop the next.
- The examples are built from their source files each time, never kept as a copy. `support-triage` takes the seed `wf_support_triage` workflow's `classify` prompt and `output_schema` unchanged, and scores `category`. Its cases are the pack's labelled `wf_support_triage` sample payloads, then the REQ-111 adversarial corpus. A corpus case that accepts more than one category can't be exact-matched, so it is left out and the import names it. A corpus case whose body is already a pack payload is not added twice.
- Nothing is seeded: graded and an untouched production workspace have no eval suites until someone imports them.

Part two, schedules (D-1676):

- With `RELAY_EVAL_SUITES` on, `PUT /ai/eval-suites/{name}/schedule` with `{cron, timezone?, paused?}` saves the suite's one schedule: a five-field cron read in an IANA zone (default `UTC`), checked and stored the way REQ-233 stores a workflow's. It answers 201 the first time and 200 after, with `{suite, cron, timezone, paused, next_fire_at, last_fired_at, last_run_id, created_by, updated_at}`. A bad cron or zone is 422 `invalid_eval_schedule` with `details[0].path` naming `cron` or `timezone`; a suite with no versions is 404. `GET` reads it and `DELETE` removes it (204), 404 when there is none. Reading takes `workflows:read`, saving and removing take `workflows:write`. Saves and removals are audited (`eval_schedule_saved`, `eval_schedule_removed`).
- Each save starts again from now: `next_fire_at` is the first occurrence after the database clock. A paused schedule has no `next_fire_at` and never fires until it is saved unpaused.
- Workers with the flag fire due schedules on a loop of their own (every 5 s, beside the eval-run loop), across workspaces, with no leader: each fire is one transaction that takes a due row with `FOR UPDATE SKIP LOCKED`, queues a run of the suite's newest version with `scheduled_for` set to the occurrence and no creator, and moves `next_fire_at` to the first occurrence after now. A missed stretch fires once (REQ-233's catch-up rule). At most 10 fires per pass. `last_fired_at` and `last_run_id` move only when a run is queued.
- One run per occurrence: `eval_runs` has a unique index on `(workspace_id, suite_name, scheduled_for)`, so two workers can never queue the same occurrence twice, and a fire that dies before commit leaves nothing behind.
- An occurrence is skipped, and the schedule moves on, when a run of the suite is still queued or running (REQ-233's `overlap: skip`), when the workspace is at its 3 active runs (counted under the same lock the api's start takes), or when the suite is gone. A cron that no longer parses stops the schedule (`next_fire_at` null) and logs an error.
- Runs carry `scheduled_for` (null for a run started by hand). The console's suite panel shows the schedule, read only, and marks a scheduled run "by schedule". Under graded, or with the flag off, the routes don't exist (404) and the graded `apps/api/openapi.json` is unchanged.

Part three, runs on a route (D-1678):

- With `RELAY_EVAL_SUITES`, `RELAY_AI_GATEWAY` and `RELAY_PROVIDER_CONNECTIONS` on, `POST /ai/eval-suites/{name}/runs` also takes `route`, a route name under the gateway's alias rule, and `route_version`, 1 to 9999. With `route` the run calls that route of the workspace instead of the suite's model, and its `model` is null. Before anything is queued the api asks the gateway, with no transaction open: a route it doesn't list, or a retired one, is 400 `invalid_request` on `body.route`; a `route_version` the route doesn't have, or its retirement version, is 400 on `body.route_version`; `route_version` without `route` is 400 on `body.route_version`; and with the gateway or provider connections off, `route` is 400 on `body.route`. A gateway that can't answer is a 500. Nothing is queued on any of these. The `eval_run_started` audit row carries the route and version.
- Runs carry `route` and `route_version` (null for none). Migration `0100_eval_run_routes.sql` adds both, refuses a version without a route or a route beside a model, and lets the api insert them and the worker update only `route_version`.
- The worker opens the workspace's run key once per run and sends every case to the route with it, as a routed `ai` step does (REQ-416): the model allowlist isn't read. A run started with `route_version` sends it on every call. A run without one sends no version until the gateway answers with one (`x-prism-route-version`); that version is pinned on the run, fenced on the lease, before that case's result is stored, and every later call, the repair call and a reclaim's included, sends it. A pin never replaces an earlier one.
- A workspace with no run key, or one that won't open, fails the run with `ai_run_key_missing` before any call. With the key service out of reach the run waits 30 s before any worker takes it again, so newer runs go first. Workers that can't open run keys (`AI_PROVIDER` other than `prism`, or no secrets store) never claim a routed run.
- The console shows a routed run as `route <name>`, and `route <name> v<n>` once pinned, where it shows a model otherwise. Under graded, or with the flags off, nothing changes and the graded `apps/api/openapi.json` is unchanged.

Part four, prompt references (D-1727):

- With `RELAY_EVAL_SUITES` and `RELAY_PROMPT_REGISTRY` on, a suite save's `prompt` may be `{"$prompt": "<sha256>"}` instead of text. The save reads the prompt in the workspace with that hash and stores its text as the suite version's prompt, as publish freezes a workflow's (REQ-282): a newer registry version never changes a saved suite, and runs never read the registry. A reference to the text the newest version already holds is the same suite, so it answers 200 and stores nothing.
- A hash no prompt in the workspace has, or a stored prompt whose text doesn't hash to its address, is 422 `invalid_prompt_ref` at `prompt` and stores nothing. A malformed reference is 400. Without `RELAY_PROMPT_REGISTRY` a reference is 422 `invalid_prompt_ref` naming the flag, and inline prompts save as before.
- Every suite version read carries `prompt_sha256`, the hash of its prompt text, so a caller can tell which registry version a suite runs. The `eval_suite_saved` audit event adds `prompt_ref` when the save named one; it never holds the text.

### REQ-501 Model change diff (v2 Should, G12, size M)

Depends on REQ-500 and REQ-415. Decisions D-1677 onward. Before a route's model or prompt changes, the eval suite runs on the old and the new, the diff shows the answers that changed per case and the pass-rate delta, and publishing the route change is blocked below a threshold unless overridden (audited). Built in parts: comparing two runs first, then the route-change gate in the api once eval runs can be pinned to a route version, then the gate in the console's route editor.

Part one, comparing runs (D-1677):

- With `RELAY_EVAL_SUITES` on, `GET /ai/eval-runs/{id}/compare?against={other}` compares run `id` (the head) with run `other` (the base) of the same suite, under `workflows:read`. Runs of different suites are 422 `eval_runs_not_comparable`; an unknown run, or one in another workspace, is 404; a missing `against` is 400.
- Cases are matched by case id, so two versions of a suite that reorder or add cases still line up. Only cases both runs have scored are compared, so either run may still be going. Cases only one run scored are listed in `only_in_base` and `only_in_head`.
- Each compared case is `fixed` (passes now and didn't), `broke` (passed and doesn't now), `answer_changed` (same pass or not, but another answer, another error code, other wrong fields, or fail turned error or back), or unchanged. Answers compare by value, so key order doesn't count. `changes` lists each changed case with both sides' outcome, answer, wrong fields and error code, in the head run's case order; `counts` totals them.
- `pass_rate` gives both runs' pass rates over the compared cases and their delta (head minus base), all null when no case was compared.
- The console's run panel has "Compare with an earlier run": picking a run of the suite started before this one shows the two pass rates, the change in points, the fixed, broke and changed counts and a table of changed cases. It reads again while either run is still going. Under graded, or with the flag off, the route doesn't exist (404) and the graded `apps/api/openapi.json` is unchanged.

Part two, the route-change gate (D-1679):

- With `RELAY_EVAL_SUITES`, `RELAY_AI_GATEWAY` and `RELAY_PROVIDER_CONNECTIONS` on, `GET /ai/route-gates` (any signed-in member) answers the workspace's route gates, `{"gates": {"<route>": {"suite", "max_drop_points"}}, "version"}`, and `PUT /ai/route-gates` (a workspace admin) replaces them, sending the version it read; a stale one is 409 `revision_conflict`. A gate names an eval suite of the workspace (else 400 on `body.gates.<route>.suite`) and `max_drop_points`, 0 to 100, the most pass-rate points a change may lose. At most 100 gated routes. An API key gets 403. Each change is audited as `ai_route_gates_changed` with the gates before and after.
- `POST /ai/routes/{alias}` on a gated route, replacing a version (`expectedVersion` 1 or more), needs one of the following. A stored gate row this version can't read refuses the save with a 500 rather than treating the route as ungated.
  - `evidence: {base_run, head_run}`: two `succeeded` eval runs of the same version of the gate's suite. `base_run` ran on this route at `expectedVersion`; `head_run` ran on a pinned version, of any route, whose steps are exactly the new steps, so a change is scored by saving it first under a candidate route. Anything else is 422 `invalid_route_evidence` naming `evidence.base_run`, `evidence.head_run` or `expectedVersion` (when it is left out). The runs are compared case by case as in part one; runs that share no scored case are 422 on `evidence`. A pass-rate drop of more than `max_drop_points` (rounded to a tenth of a point) is 409 `route_eval_below_threshold`, giving the drop.
  - `override: {reason}`: 1 to 500 characters, saves without evidence and writes an `ai_route_gate_overridden` audit row with the route, the new version, the suite, the gate and the reason.
  - Neither is 409 `route_eval_required`. Every refusal is decided before the gateway is called, so no version is stored. `evidence` and `override` are never sent to the gateway.
- A passed or overridden save's `ai_route_changed` row carries `gate` with the outcome (and, when passed, both runs and the delta). A route with no gate, a new route (`expectedVersion` 0) and retiring a route are never gated. With `RELAY_EVAL_SUITES` off, saves are never gated and the gate routes don't exist. Under graded nothing changes and the graded `apps/api/openapi.json` is unchanged.

Part three, the gate in the console (D-1721):

- With `RELAY_EVAL_SUITES` on, Admin > AI > Routes reads `GET /ai/route-gates`. A gated route's card says which suite scores its changes and the most points a change may lose.
- Editing a gated route adds an "Eval gate" group. "Score this change on two eval runs" offers two lists of the suite's `succeeded` runs that ran on a route: "Run on version {n}" holds the runs on this route at the version being replaced, and "Run on the new steps" holds every other one. "Save without the gate, giving a reason" takes a reason of 1 to 500 characters. The choice is sent as `evidence` or `override`. A missing pick or reason is shown in the group, focused, and nothing is sent. The api's `route_eval_required`, `invalid_route_evidence` and `route_eval_below_threshold` answers show in the same place. A pick that drops out of the suite's run list is cleared rather than sent. Bringing back a retired gated route needs the reason, since no run can be pinned to a retired version.
- A gate refusal for a route the console didn't know was gated (its copy of the gates is stale or failed to load) shows above Save, and the console reads the gates again so the group appears. A failed read of the gates says so on the page.
- A new route, a route with no gate, and every route while `RELAY_EVAL_SUITES` is off save as before, with no gate group. Gates are set through the api; the console only shows them.

### REQ-284 `wait_event` step (v2 Should, G6, GR, size M)

Extends REQ-207 with another extension node, beside `code` and `match_input`. Decisions D-1190 onward. Built in two parts: the engine, database and worker first, then the api's delivery routes. The REQ is done when both have landed.

Part one, the step, its waitpoint and the worker (D-1190, D-1191):

- The extension catalog lists `wait_event` (no side effect, no approval) with params `event` (required, 1 to 128 letters, digits, `.`, `:`, `-` or `_`, starting with a letter or digit, never templated), `key` (required, templatable), `timeout_seconds` (required, 1 to 2,592,000) and `on_timeout` (`fail` or `continue`, optional). Publish accepts it only with the extension catalog loaded and refuses a bad event name or timeout with `invalid_param_type`; with it off, which graded forces, it is `invalid_node_type`.
- One checkpoint writes the step `waiting`, a `pending` row in `waitpoints` bound to `(run_id, node_id, step_seq)` with the event, the resolved key and `deadline_at = now() + timeout` on the database clock, and releases the job `ready`, due at the same instant (its `run_at` carries the run's priority credit, as every release does). The run stays `running` and counts the step once.
- A delivery moves a waitpoint from `pending` to `received` with its payload only before its deadline and only while its run is `running`, after locking the run's job row, and makes the job due now. The resume, in its own fenced checkpoint, moves a `pending` waitpoint past its deadline to `timed_out`. Each move is a conditional update from `pending`, so an event after the deadline is refused even before the worker settles, and only one of the two wins.
- A `received` waitpoint ends the step `succeeded` with output `{received: true, event, key, payload, received_at}`. A timeout fails the step and the run with `wait_timed_out`, never retried; with `on_timeout: continue` the step succeeds with `{received: false, event, key, payload: null, received_at: null}`. The resumed step doesn't count again toward the cap.
- A job made due before the deadline with the waitpoint still `pending` parks again until the deadline and changes nothing else. A worker that settles the waitpoint and dies before its result checkpoint is replaced by one that ends the step the same way.
- Any end of the run closes a `pending` waitpoint, including the step cap, the reclaim cap and a failure. Cancel closes it too: the api's cancel of a parked run, and the worker's checkpoint when the cancel was flagged while the job was leased. A delivery after that finds nothing.
- A run whose snapshot holds a `wait_event` node needs the engine feature `wait_event_step` (D-1193), which a worker declares only when its extension catalog lists `wait_event`, so an older worker never claims it. With `RELAY_EXT_CATALOG` on, the api refuses to start while a live worker lacks it.
- A `wait_event` step never satisfies `requires_approval`: a sensitive node after it with no approved gate still fails `approval_required`.
- The worker's database role may insert only `pending` waitpoints and move them only to `timed_out` or `closed`; it can never mark one `received`, update a settled one or delete one. The api's role sees only its workspace's waitpoints, and purge deletes them with their run.

Part two, delivery over the api (D-1192):

- Under the production profile with the extension catalog loaded, `POST /wait-events` takes `{name, key, payload?}` and delivers to every run in the caller's workspace with a `pending` waitpoint for that event and key, oldest first, at most 100 per call. It answers 200 with `{delivered: [{waitpoint_id, run_id}], truncated}`; `truncated` is true when more were waiting, and an empty list means nothing matched. Each run is locked and delivered in its own transaction, so a run that timed out, was cancelled or was taken by another delivery since the read is left out.
- `POST /waitpoints/{id}/complete` takes `{payload?}` (or no body) and delivers to that one waitpoint, answering 200 with the waitpoint. A waitpoint that is no longer `pending`, or is past its deadline, answers 409 `waitpoint_not_pending`; an unknown id, or one in another workspace, answers 404.
- A delivered waitpoint is `received` with the payload, and its job is due now. `name` follows the node's `event` rule and `key` is 1 to 256 characters. The payload is a JSON object of at most 64 KiB; anything else is a 400.
- Both routes take the `runs:trigger` action, so an API key needs `runs:write` and a person needs editor; a per-workflow grant doesn't reach them. Each delivery appends an audit row (area `runs`, `event_delivered` or `waitpoint_completed`) with the run, node and event, never the payload.
- Under graded, or without the extension catalog, neither route exists (404), and the graded `apps/api/openapi.json` is unchanged. The routes and `waitpoint_not_pending` are in `apps/api/openapi.production.json` and the SDK.

### REQ-285 Sub-workflow node (v2 Could, G6, GR, size L)

Extends REQ-207 and REQ-284 with a `call_workflow` extension node, behind `RELAY_SUBWORKFLOWS`. Decisions D-1650 onward. Built in three parts: the engine, database and worker; the api's child-run router; the simulator, console and the T19 template. The REQ is done when all three have landed.

Part one, the step, its waitpoint and the worker (D-1650):

- The extension catalog lists `call_workflow` (no side effect, no approval) with `workflow_id` (required, a workflow id, never templated), `input` (optional object, templatable, `{}` when left out), `timeout_seconds` (required, 1 to 2,592,000) and `on_failure` (`fail` or `continue`, optional). Publish accepts it only with the extension catalog loaded and `RELAY_SUBWORKFLOWS` on, which graded forces off; otherwise it is `invalid_node_type`. Until part two's router can start children, the api leaves the node out of its catalog with the flag on too. A bad target id or timeout is `invalid_param_type`.
- One checkpoint writes the step `waiting`, a `pending` waitpoint of kind `child_run` bound to `(run_id, node_id, step_seq)` that holds the request (`{workflow_id, input}` with the input resolved), and releases the job `ready`, due at the deadline. The worker starts no run. The run stays `running` and counts the step once.
- Event deliveries (`POST /wait-events`, `POST /waitpoints/{id}/complete`) reach `event` waitpoints only, so no sender can settle a `child_run` one. Only the child's end, keyed by the parent run and step, moves it to `received`, before its deadline and while the parent is `running`, after locking the parent's job row only.
- A child that succeeded ends the step `succeeded` with output `{run_id, status, output, error}`, where `output` is the child's result. A child that failed, was cancelled or couldn't start fails the step with `child_run_failed` or `child_run_refused`, never retried; with `on_failure: continue` the step succeeds with the child's status and `output: null`. A timeout fails the step with `child_run_timed_out` even with `continue`. The resumed step doesn't count again.
- A job made due early, or a reclaimed parent, parks again on the same waitpoint and never opens a second one. Every end of the parent closes a pending `child_run` waitpoint, as for `wait_event`.
- Runs gain `parent_run_id`, `parent_step_seq` and `call_depth` (0 to 3), and `trigger_type` gains `call_workflow`, which a run has exactly when it names a parent. A unique key on `(parent_run_id, parent_step_seq)` allows one child per parent step, and no role can change a run's parent columns after the insert.
- A run whose snapshot holds a `call_workflow` node needs the engine feature `call_workflow_step`, which a worker declares when its extension catalog lists the node. With `RELAY_SUBWORKFLOWS` on, the api refuses to start while a live worker lacks it.

Part two, the api's child-run router (D-1652):

- With `RELAY_SUBWORKFLOWS` on, publish and `GET /catalog` list `call_workflow`, and the api runs the child-run router; with it off, both leave the node out.
- For each pending `child_run` waitpoint with no child yet, the router starts the child through the trigger path: the target's serving version, its secret and connection pins, its `input_schema`, queue admission and an audit row naming the parent. The child's `trigger_type` is `call_workflow`, it names the parent run and step, and its `call_depth` is one more than the parent's. However many passes or api replicas race, one parent step has one child.
- The router starts a child only while the parent's waitpoint still waits (pending, before its deadline), under the parent's job lock and then the waitpoint's, so no child starts after the parent stopped waiting. It trusts the worker's request only as far as the parent's snapshot backs it: the node at the waitpoint must be a `call_workflow` step naming the same target.
- A target that is missing, unpublished, an `on_failure` handler, or refuses the input (or whose pins fail), a request the snapshot doesn't back, and a call from a run already 3 deep are refused at once: the parent's waitpoint receives `{status: refused, run_id: null, error}` and no child starts. Only a full queue or a publish mid-start leaves the waitpoint pending for the next pass.
- When the child ends, the router delivers `{run_id, status, output, error}` to the parent's waitpoint and makes the parent's job due now, locking only the parent's job row. `output` is the output of the child's last succeeded step; past 64 KiB of JSON it arrives null with `output_truncated: true`, which the step's output keeps.
- A live child whose parent no longer waits for it, because the parent ended or was cancelled, its wait timed out, or the parent is gone, is cancelled through the cancel path.
- `GET /runs` and the run's `trigger_type` include `call_workflow`.

Part three, the simulator, run links and T19 (D-1653):

- `POST /sandbox/simulate` takes an optional `children` fixture per `call_workflow` node: `{status, output?, error?}` with `status` one of `succeeded`, `failed`, `cancelled` or `refused`, or `"timeout"`. The simulator plays the child's end from it and never starts a run; a node with no entry gets a child that succeeds with `{}`. The step then ends exactly as the worker's would, including `on_failure: continue` and a timeout that fails the step after the wait.
- The simulator accepts `call_workflow` only where publish does: the sandbox thread loads the extension catalog without the node types the api's flags leave out, so with `RELAY_SUBWORKFLOWS` off it is `invalid_node_type` there too.
- In production with `RELAY_SUBWORKFLOWS` on, `GET /runs/{id}` names the call that started a child run (`parent_run: {run_id, step_seq}`) and the runs a parent's steps started (`child_runs`: run id, step, workflow and status, by step). The console run page links both ways. The graded profile answers as before.
- T19 "Onboarding with sub-workflows" calls a Provision accounts workflow, then an Order equipment workflow with its own approval (`on_failure: continue`), and emails the manager what is ready or what to order by hand. Both called workflows ship as templates. Its samples cover both children succeeding, a rejected equipment order, a failed and a missing accounts workflow, and a timeout.

### REQ-286 Bounded agent loop node (v2 Could, G6, GR, size L)

Extends REQ-207 with an `agent` extension node, behind `RELAY_AGENT_NODE`. It is the per-call `step_seq` core that the MCP client node (REQ-470, REQ-487) builds on. Decisions D-1472 to D-1475.

- The extension catalog lists `agent` (no side effect, no approval) with `prompt` (required, templatable), `output_schema` (required, compiled like the `ai` node's), `tools` (required, a map of 1 to 10 tools) and `max_turns` (1 to 20, default 5). Publish accepts it only with the extension catalog loaded and `RELAY_AGENT_NODE` on; otherwise it is `invalid_node_type`. A workflow with `guards` can't hold one (`invalid_guards`).
- A tool has a name (lowercase letters, digits and `_`, starting with a letter), a description, an `input_schema` with `type: object`, a `request` with `method` (GET, POST, PUT or DELETE), a literal absolute http(s) `url` and literal `headers`, and `approval` (`each_call` or `none`). Templates, secret and connection references are refused in the request with `invalid_param_type`. Every tool's schema and the result schema must compile as one turn schema.
- Every model turn is its own step row (`node_type` `agent`) and every tool call is its own row (`node_type` `agent_tool`), both under the agent's node id, each with its own `step_seq`. Each counts toward the step cap. A tool call that isn't a GET is a side effect keyed `{run_id}:{step_seq}` and writes its dispatching checkpoint before the send.
- A turn's reply must match one schema: a call to a listed tool with arguments its `input_schema` accepts, or `{"action": "finish", "result": ...}` matching `output_schema`. The `ai` node's single repair applies, then the step fails `ai_output_invalid`. On the last allowed turn only `finish` validates, so the loop is bounded by `max_turns`.
- The loop's state lives only in its succeeded rows: the planner reads the agent's rows since its last finished turn, so a reclaim or a resumed run plans the same next row. A GET sends the arguments as the query; any other method sends them as the JSON body. Tool results go back to the model quoted as data, cut at 8,000 characters in the prompt; the row keeps the whole result.
- A tool with `approval: each_call` (the default for any method but GET) parks its row `waiting` with no key and a pending approval bound to `(run_id, node_id, step_seq)`; nothing is sent. Only an approved approval at that exact `step_seq` lets it dispatch; a re-send or retry of the same call uses the same approval and key. Reject cancels the run. An approved tool call is never a gate for a later `requires_approval` node.
- The finished turn's output is `{status: "final", turn, result}` and the run moves to `next`; later steps read `{{nodes.<id>.output.result}}`.
- Agent turns are model calls for `max_ai_tokens`, the cost ledger, AI budget holds (sized from the turn's whole messages) and prompt redaction.
- A run whose snapshot holds an `agent` node needs the engine feature `agent_step`, which a worker declares only when its extension catalog lists `agent`. With `RELAY_AGENT_NODE` on, the api refuses to start while a live worker lacks it.

### REQ-282 Prompt registry, part one: store, references and publish (v2 Could, G6, GR, size M)

Depends on REQ-220's versions. Decisions D-1613, D-1614. Part two (a console page and a prompt picker in the builder) is not built. Part two must also keep a reference when the builder's Ask AI composer edits a step that holds one: today the composer reads a non-string prompt as empty, so its first edit writes inline text over the reference.

- The v2 flag `RELAY_PROMPT_REGISTRY` (off by default, refused under `graded`, hidden from graded `/ops/flags`, production only) adds `GET /ai/prompts` (the newest version of each prompt, by name, at most 200), `GET /ai/prompts/{name}` (every version, newest first, at most 200; 404 for none) and `POST /ai/prompts/{name}` with `{"body": "<text>"}`. With the flag off those routes don't exist.
- A prompt name is 1 to 64 of lowercase letters, digits, `_`, `.` and `-`, starting with a letter or digit; a body is 1 byte to 32 KiB of UTF-8. A text holding a lone UTF-16 surrogate is 400 too, since it can't be stored as sent. Anything else is 400 and stores nothing. Migration `0102_prompts.sql` holds the same checks. The save route takes a request body up to 256 KiB, so a 32 KiB text is accepted however a client escapes its JSON.
- A save stores the next version, addressed by the lowercase hex sha256 of its UTF-8 text, and answers 201. A save whose text equals the newest version's answers that version with 200 and stores nothing. Versions never change and are never deleted. Two saves of one name number in turn. Each stored version is audited as `prompt_saved` with its version and hash, never its text.
- Reading takes `ai:read`; saving takes `workflows:write`, since a saved version changes nothing that runs until a workflow naming it is published.
- With the flag on, an `ai` or `agent` node's `prompt` may be `{"$prompt": "<sha256>"}`. Publish replaces each such reference with the text of a prompt in the workspace with that hash, then validates and freezes the result as the version. The workflow's draft keeps the reference. Runs read the version, so a run never reads the registry and a newer prompt version never reaches a published workflow until it is published again. Publishing the same reference again serves the same version.
- Publish refuses a malformed reference, a hash no prompt in the workspace has, or a hash whose stored text doesn't hash to it, with 422 `invalid_prompt_ref`, naming each node's `prompt` path. `POST /workflows/validate` answers the same problems as errors, and reads the registry only when the definition names a well-formed hash.
- Publish refuses a definition that is over 1 MiB once its prompts are frozen in, with 422 `invalid_prompt_ref` at path `nodes`, and stores no version: the same 1 MiB the request body allows, so a frozen version is never bigger than a definition that could be sent.
- A rollback (REQ-221) copies the chosen version into the draft, so after it the draft holds that version's frozen text rather than its references.
- With the flag off, a reference is an object where the catalog expects a string, and publish refuses it as it would any wrong-typed prompt. Inline prompts are unchanged either way.
- Under `graded`, routes, responses, the publish path and the graded OpenAPI document are unchanged.

## v2 G6 approval extensions

### REQ-287 Approval extensions in the decision transaction (v2 Should, G6, GR)

Part one: versioned policies, N-of-M and named approvers (D-1280, D-1281). Part two: approval forms (D-1282, D-1283). Part three: expiry (D-1284, D-1285).

- The v2 flag `RELAY_APPROVAL_POLICIES` (off by default, refused under `graded`, hidden from graded `/ops/flags`) adds `GET /workflows/{workflowId}/approval-policies` (`workflows:read`), `PUT /workflows/{workflowId}/approval-policies/{nodeId}` (`workflows:publish`) and `GET /approvals/{approvalId}/votes` (`approvals:read`). With the flag off those routes don't exist, a stored policy is ignored, and every gate decides as before.
- A policy names a gate node and holds `required_approvals` (1 to 10) and `approver_user_ids` (at most 50, unique; empty means anyone the workflow's permissions let decide; never fewer than `required_approvals` when given). Migration `0056_approval_policies.sql` stores each write as a new version; nothing changes or deletes a version. A write names the version it read (0 for none) and gets 409 `revision_conflict` if another landed first; an unknown workflow is 404; each write is audited as `policy_changed`.
- A run follows the newest version created no later than the run, compared in the database, so a policy changed while a run waits doesn't reach that run. With no such version the gate is v1's.
- With named approvers, anyone else, an API key and the demo token get 403 `forbidden` ("Only this gate's named approvers can decide it").
- With `required_approvals` above 1, approve needs a signed-in person (403 otherwise). Each approve stores one vote per person (`approval_votes`); until the count reaches the requirement the answer is 200 with the approval still `pending` and the run `waiting_approval`, audited as `vote_recorded`. The approve that reaches it decides the gate as before. A person voting twice gets 409 `approval_already_decided`. A reject by an allowed decider decides the gate at once.
- Every vote and decision takes the run's job lock first (lock order jobs → approvals → runs, D-067), so two last votes at once decide the gate once and the loser's vote rolls back. No-self-approval (REQ-214) is checked before a vote is stored.
- Part two: a policy version can carry `form_schema`, in the `usage.input_schema` grammar (REQ-620) with the same 8 KB cap; anything else is 422 `invalid_input_schema` and stores nothing. Migration `0057_approval_forms.sql` adds the column and `approval_answers`.
- Under a version with a form, approve and reject need `form`. A missing form, or one that doesn't match, is 422 `input_invalid` with the first failing field as `form.<field>`, and stores no vote, answer or decision. A `form` sent to a gate whose version has none is 400. With the flag off the decision body has no `form` at all.
- Each accepted approve or reject stores the decider's answers (author, decision, policy version) in the same transaction as its vote or decision; `GET /approvals/{approvalId}/votes` returns the gate's `form_schema` and its answers, oldest first.
- Under `graded`, routes, responses and the graded OpenAPI document are unchanged.

### REQ-439 Approval policies (v2 Should, G9)

Depends on REQ-287 and REQ-322. Decision D-1578. The settings screen is the console's.

- Versioned policies keyed by workflow and gate, pinned per run, with who approves, N-of-M and expiry are REQ-287's; escalation, reminders and assignees from run data are REQ-488's; no-self-approval is `RELAY_NO_SELF_APPROVAL` (REQ-214). This requirement adds the preview of who would be asked.
- `POST /workflows/{workflowId}/approval-policies/{nodeId}/preview` (production with `RELAY_APPROVAL_POLICIES`, `workflows:publish` on that workflow, so the same people who set a policy) answers who the gate's newest policy version would ask if a run reached it now. It writes nothing. An unknown workflow, or a step that is not an approval step of the current definition, is 404.
- The body may carry a sample `input`, which resolves `assignee_input_path` the way the decision reads the run's input: keys and array indexes, only a JSON string, matched to a workspace member by email without case. It may also carry `started_by_user_id`, which marks that member `self_approval` when no-self-approval is on.
- Each person has a `source`: `named` (in `approver_user_ids`), `assignee` (named by the sample input), `member` (the policy names nobody, so whoever may decide on the workflow), or `escalation` (joins once the gate escalates). Each also has their role on the workflow after workflow grants and project caps, and `excluded`: `not_member`, `disabled`, `role` (can't decide approvals on this workflow) or `self_approval`, or null when they could decide. Under `member`, people who can't decide are left out, since they wouldn't be asked.
- `can_decide` counts people outside escalation who could decide, and `enough` says whether that reaches `required_approvals`, so a policy that can never pass shows before a run waits on it. At most 200 people are listed; past that the response sets `truncated`, and `enough` is true since more people might decide than were counted.
- Under `graded` the route doesn't exist, and the graded OpenAPI document is unchanged.

### REQ-488 Approval due dates, reminders and escalation, part one: escalation (v2 Should, G11, GR)

Depends on REQ-287 (policies and expiry). Decision D-1571. Part two sends reminders and escalation notices on the gate's channels (Slack, Teams, email); part three assigns approvers from run data.

- Under `RELAY_APPROVAL_POLICIES`, a policy version may also carry `escalate_after_seconds` (60 to 2,592,000) and `escalation_user_ids` (at most 50, unique). Both are set or neither is; escalation needs `approver_user_ids` to escalate from; with `expires_after_seconds` also set, escalation comes first. Anything else is 400 and stores nothing. Migration `0083_approval_escalation.sql` adds the columns with the same checks; versions written before it never escalate. `GET` and `PUT` answers show both, and `policy_changed` audits them.
- Before the gate has waited `escalate_after_seconds` (from when it opened, read in the database), a backup approver who is not a named one gets 403 ("Only this gate's named approvers can decide it until it escalates"). From then on the backup approvers decide and vote as named approvers do. Anyone on neither list is still refused.
- A decision or vote that only the escalation allowed records `escalated: true` in its `approved`, `rejected` or `vote_recorded` audit summary.
- The gate's expiry (REQ-287 part three) is the end of the escalation chain: past it, the sweep's next pass (every 15 s) rejects the gate as the system and the run ends `cancelled` with `approval_expired`; until that pass, named and backup approvers can still decide, as with any expiry.
- Under `graded`, routes, responses and the graded OpenAPI document are unchanged.

### REQ-488 part two: reminders and escalation notices (v2 Should, G11, GR)

Depends on part one and the notification channels of REQ-440 (Slack, Teams) and REQ-463 (email). Decision D-1572.

- A policy version may also set `remind_every_seconds` (300 to 2,592,000, or null for none; anything else is 400 and stores nothing). Migration `0085_approval_reminders.sql` adds the column with the same range check and an `approval_notices` table; versions written before it send no reminders. `GET` and `PUT` answers show it, and `policy_changed` audits it.
- With `RELAY_APPROVAL_POLICIES` and `RELAY_WEBHOOKS` on, the api sweeps every 30 s. A pending gate whose pinned version sets `remind_every_seconds` is owed reminder number floor(waited / interval), counted from when the gate opened on the database clock, at most 20. A sweep that missed several reminder times sends only the latest number, never a burst. A gate whose pinned version both sets `remind_every_seconds` and escalates (part one) is owed one escalation notice once it has waited `escalate_after_seconds`; a version that only escalates sends none, so part-one policies post nothing new. A gate past its expiry, decided, or whose run is no longer `waiting_approval` is owed nothing.
- Each notice is one `approval_notices` row, unique per gate, kind and number, written in the same transaction as its deliveries, so sweeps on several apis send it once.
- A notice goes as a `run.waiting_approval` delivery to every enabled endpoint subscribed to that event type and matching the workflow filter, so the same Slack, Teams, Teams bot, email and standard senders deliver it, with the same Approve and Reject buttons and signed links. Its body is the gate's waiting event again with `data.notice` set to `{"kind": "reminder", "number": N}` or `{"kind": "escalated"}`, and its event id is `1-<notice id>`, which no run event can have. Chat and email text starts with "Reminder N:" or "Escalated:", and an escalation adds "Backup approvers can now decide it."
- A notice owed while no endpoint is subscribed is still recorded, so it is not sent later when one appears.
- Under `graded`, routes, responses, the graded OpenAPI document and deliveries are unchanged, and the sweep never runs.

### REQ-488 part three: approvers chosen from run data (v2 Should, G11, GR)

Depends on parts one and two. Decision D-1573.

- A policy version may set `assignee_input_path`: dot-separated keys or array indexes into the run's trigger input, 1 to 8 segments of `[A-Za-z0-9_]`, at most 64 characters each (for example `manager.email` or `items.0.owner_email`). It is a lookup path, never an expression. Anything else is 400 and stores nothing. Migration `0088_approval_assignees.sql` adds the column with the same check.
- The assignee is the active workspace member whose email equals the text at that path, compared without case. It is read under the job lock at each decision. The run's input never changes, so the same member is found each time unless their account changes. A missing value, a non-text value, an email nobody in the workspace has, or a disabled user finds nobody.
- The assignee decides and votes as one more named approver. `required_approvals` may be at most the named approvers plus one. A decision or vote only the assignee rule allowed records `assigned: true` in its audit.
- A version with a path is never open to everyone, even when the input names nobody. It therefore needs `approver_user_ids` or `escalation_user_ids` as a fallback, and an assignee counts as someone to escalate from. A `required_approvals` above the named approvers' count also needs `escalation_user_ids` or `expires_after_seconds`, so a gate the input names nobody for can still end. Only a JSON string at the path names anyone.
- No-self-approval still applies: an assignee who started the run is refused.
- `GET /approvals/{id}/votes` shows `assignee_user_id`, or null. `GET` and `PUT` policy answers and the `policy_changed` audit show the path.
- Under `graded`, routes, responses and the graded OpenAPI document are unchanged.

### REQ-489 Approval SLA view, api part (v2 Should, G11)

Depends on REQ-247 (inbox) and REQ-488. Decision D-1574. The inbox and overview screens are the console's.

- `GET /approvals/sla` (production, `approvals:read`) lists pending gates oldest first, at most `limit` (1 to 200, default 200). Each shows `approval_id`, `run_id`, `workflow_id`, `node_id`, `opened_at` and `waiting_seconds`. It also shows `escalates_at` and `expires_at` from the policy version the run follows; with `RELAY_APPROVAL_POLICIES` off, both are null, as decisions then ignore policies. `due_at` is the escalation, else the expiry. `overdue` is true once `due_at` has passed, and `escalated_to` names the backup approvers once the gate has escalated. `at` is the database time every value was measured at.
- `GET /approvals/stats?days=N` (production, `approvals:read`, N 1 to 90, default 30) gives, per workflow with a decision in the window or a gate waiting now:
  - `decided`: approvals and rejections by someone in the window;
  - `median_seconds` and `p95_seconds`: from gate open to decision (continuous percentiles);
  - `expired`: gates the expiry sweep ended, which stay out of the times;
  - `pending`: gates waiting now.
- Out-of-range `limit` or `days` is 400. Under `graded` neither route exists, and the graded OpenAPI document is unchanged.

### REQ-499 Injection guard on AI steps, part one: rules, record and block (v2 Should, G12, size M)

Depends on REQ-238's engine-feature pattern and REQ-546's rules. Decision D-1195.

- A workflow may declare `guards: { "ai_input": "record" | "block" }`. Under production, publish and validate accept the field only with `RELAY_AI_INPUT_GUARD` on and otherwise refuse it as `invalid_guards`, a production-only code. A workflow without the field runs exactly as before.
- The untrusted input of an `ai` step is the text each `{{…}}` in its `prompt` looked up, never the author's own prompt text. A looked-up object or array is checked string by string, keys included. The planner checks it with fixed rules (no model call): `instruction_override`, `secret_request`, `hidden_instructions` (HTML comments, zero-width and direction-control characters) and `template_injection`. The rules are the general ones from the triage corpus (REQ-546); the corpus's dev cases for those rules are flagged and its controls are not.
- The verdict is stored on the step attempt as `{kind: "input_guard", policy, flagged, score, rules}`, where `score` is the number of rules matched. It never quotes the input. Every attempt of a guarded `ai` step gets one, flagged or not.
- `record` calls the model as usual. `block` fails a flagged step as permanent `ai_input_flagged`, naming the matched rules. The model is not called and no tokens are spent.
- A run whose snapshot declares `guards.ai_input` needs the `ai_input_guard` engine feature. Every worker of this version declares it, and the api refuses to start with `RELAY_AI_INPUT_GUARD` on while a live worker lacks it.
- In production, the run trace shows the verdict as the step's `guard` and leaves it out of `attempts`. The graded OpenAPI document is unchanged: `guards` and `invalid_guards` appear only in the production document. Graded create and edit refuse a `guards` key with the v1 `invalid_request` 400, as v1 refused any unknown key. Graded `/ops/flags` lists the flag as forced off.
- With REQ-571 redaction on the same step, the guard checks the raw looked-up text before masking, and the model still gets the masked prompt (D-1196).
- Later parts: `require_approval`, which parks the step until a person decides; an optional classifier through the gateway; and the run trace badge in the console.
- Part three: a policy version can set `expires_after_seconds` (60 to 2,592,000; anything else is 400). Migration `0060_approval_expiry.sql` adds the column. The api sweeps every 15 s: a pending gate whose pinned version sets a wait, and which opened longer ago than that, is rejected as the system (`decided_by` `approval-expiry`, no `decided_via`) through the same transaction as a reject, rechecked under the job lock. Its run ends `cancelled` with error code `approval_expired`, audited as `expired` with a system actor. A gate decided first is left alone, and an expiry and a decision at once settle the gate once.
- Under `graded`, routes, responses and the graded OpenAPI document are unchanged, and the sweep never runs.
- Later parts: an optional classifier through the gateway, and the run trace badge in the console.

### REQ-499 part two: `require_approval` (v2 Should, G12, size M)

Decision D-1197; SQL sign-off D-1198.

- `guards.ai_input` also takes `require_approval`. A flagged `ai` step then parks the run in `waiting_approval` on a `pending` approval bound to that step's `(run_id, node_id, step_seq)`, with the verdict on the waiting row's attempts. The model is not called. The approval's message names the matched rules and never quotes the input.
- Reject cancels the run with `approval_rejected`, as for any approval. Approve requeues it, and the worker calls the model under the same step row and `step_seq`; the verdict of that attempt carries the approval's id as `approval_id`, and the trace's `guard` shows it.
- Only an approved row at exactly that run and `step_seq` lets the input through. A transient model failure after approval retries without parking again, and a worker that dies after approval re-runs the call under the same row.
- An input the guard passes runs straight through with no approval.
- The approval gate in front of a `requires_approval` node counts only an `approval` node's row (D-021), so an approved guard never opens a sensitive step.
- A run whose snapshot declares `require_approval` also needs the `ai_input_guard_approval` engine feature, which every worker of this version declares, so a part-one worker never runs it.

### REQ-584 Retry policy outside the definition (v2 Should, G14, size M, GR)

Depends on REQ-287's versioned policies and REQ-580. Decisions D-1476 (ADR-0010), D-1477; SQL sign-off D-1478.

- The v2 flag `RELAY_RETRY_POLICIES` (off by default, refused under `graded`, hidden from graded `/ops/flags`) adds `GET /workflows/{workflowId}/retry-policies` (`workflows:read`) and `PUT /workflows/{workflowId}/retry-policies/{nodeId}` (`workflows:publish`). With the flag off those routes don't exist, a stored policy is ignored, and every step retries by the worker-wide rule.
- A policy names a step that calls out (not `approval`, `condition`, `delay`, `code`, `match_input` or `wait_event`; anything else is 404) and holds `max_attempts` (1 to 10, the first attempt included), `base_ms` (100 to 60,000), `cap_ms` (from `base_ms` to 900,000) and `retry_on`, unique codes from `upstream_timeout`, `upstream_network`, `upstream_http`, `secret_unavailable` and `connection_token_failed`. Anything outside those bounds is 400 and stores nothing; migration `0076_retry_policies.sql` holds the same checks.
- Each write is a new version; nothing changes or deletes one. A write names the version it read (0 for none) and gets 409 `revision_conflict` if another landed first; an unknown workflow is 404; each write is audited as `retry_policy_changed`.
- A run follows the newest version created no later than the run, compared in the database, so a policy changed while a run is going doesn't reach that run. With no such version the step keeps the worker-wide rule.
- A failed attempt of a step under a version retries only when its code is in `retry_on` and attempts are left, after the version's capped exponential backoff with equal jitter, under the same `step_seq` and key. A code left out ends the run failed on that attempt. A permanent failure is never retried, whatever is listed.
- The worker reads the version inside the fenced result checkpoint of the failed attempt and decides there. A worker reads policies only with the flag on, and then declares the `retry_policies` engine feature; the api refuses to start with the flag on while a live worker lacks it.
- Under `graded`, routes, responses, retries and the graded OpenAPI document are unchanged.

### REQ-386 Retry policy card (v2 Should, G7, size S)

Phase one of P5; phase two, a configurable policy in the definition, is not in v2 (REQ-584 holds policies outside it). Decisions D-1686 (api), D-1687 (console).

- Production profile: `GET /runs/{runId}/steps/{stepSeq}/retries` (`runs:read`) answers the policy the step ran under and one row per attempt. It reads what the trace and the policy store already hold; nothing new is recorded, and no engine or worker behaviour changes.
- `policy` is the node's pinned REQ-584 version (`source: node`, with its `version` and `retry_on`) when `RELAY_RETRY_POLICIES` is on and the run pinned one, and otherwise the worker-wide rule (`source: worker`, `version` and `retry_on` null) from `HTTP_MAX_RETRIES`, `RETRY_BASE_MS` and `RETRY_CAP_MS`, which the api reads with the worker's defaults.
- Each attempt has an `outcome` (`retried`, `succeeded`, `failed`, `in_progress`, `stopped`). A retried attempt is `transient` and carries its `backoff_ms` window `{min, max}`, the equal-jitter range of the policy's capped exponential delay for that attempt; the step's `next_attempt_at` gives the actual time of a pending retry. The last attempt of a failed step carries its error code and the reason it wasn't retried, in the worker's order: `permanent_code` (a code no retry can help), `permanent_status` (an `upstream_http` status other than 5xx, 408 or 429), `not_in_retry_on` (the node's policy leaves the code out), `attempts_exhausted`, or `not_retryable_here` (the step judged the failure permanent itself, such as a send to a vendor that keeps no idempotency key). Only the codes and statuses that are always permanent, and `not_retryable_here`, carry `class: permanent`; the other two reasons carry `class: null`, since the failure's own class isn't stored. A step the run's cancel failed during its checkpoint is `stopped`.
- A missing run, a run of another workspace, or a step the run doesn't have answers 404. Graded has no such route, and `apps/api/openapi.json` is unchanged.
- Console: the step inspector shows a Retries card for a step that retried or failed: the policy in words, each attempt with its class and wait, and why the last one stopped.

## v2 G12 chaos demo

### REQ-490 Public chaos demo page (v2 Must, G12)
Part one (D-1600) is the kill switch a trial visitor can reach; part two puts it on the Try page.
- Under `compose.demo.yaml` and the `demo` profile, the chaos controller also answers trial visitors (REQ-486) on `/demo/*`, with their `rdv_` token rather than the operator token. `GET /demo/stats` answers `{kills, executed, replayed, duplicates}`; `POST /demo/runs/{runId}/kill-worker` asks the gate to kill the worker holding that run's lease. A token that isn't a live visitor's answers 401 on both routes, a caller over 60 requests a minute answers 429, a run the visitor didn't start answers 404 the same as a missing run, and the gate's 409 and 429 answers pass through as for the operator route.
- The counters come from the mock-world ledger, the same source as the duplication drill: `executed` is side effects carried out, `replayed` is repeats answered from the idempotency store, and `duplicates` is idempotency keys carried out more than once. The controller reads the ledger from the last seq it saw at most every 5 s, and reads it whole every 5 minutes so a restarted mock world is counted again.
- A demo edge (Caddy) is the stack's one port published beyond loopback: `/chaos/demo/*` goes to the controller, any other `/chaos/` path answers 404, and everything else goes to the api. The operator route and the gate stay unreachable from outside.
- The gate starts a container it killed again after `CHAOS_RESTART_AFTER_MS` (10 s, below the 30 s kill gap), because Docker treats a kill as a manual stop and no restart policy brings it back. The demo runs two workers with a 10 s lease, so the other worker takes over a killed one's run.
- The controller holds the mock world at 3 s a call (`RELAY_DEMO_MOCK_LATENCY_MS`, at most 4 s, under the worker's 5 s HTTP timeout), so a side-effect step holds its lease long enough for a visitor to catch it.
- Drill (RUNBOOK Chaos controls): a `wf_slow_fulfillment` run on `ord_2003`, killed once during the confirmation email and once during the shipment, succeeds with every step carried out once: 3 executed, 2 replayed, 0 duplicates.

Part two (D-1601) is the panel on the Try page.
- `#/try` asks `GET /chaos/demo/stats` once with the visitor token. A 404 means the server has no chaos demo: the page asks no more and shows nothing new. Otherwise it shows a "Crash test" section with the four counters and a plain-words account of what a kill does, refreshed every 5 s.
- A selected run gets a Kill worker button, enabled only while the run is `running`. A kill says the other worker takes over in about 10 s; each refusal (`not_leased`, `too_soon` with its wait, `rate_limited`, `worker_not_killable`) gets its own sentence, and anything else the usual error banner.
- The visitor routes answer errors in the api's `{ error: { code, message } }` shape, so the console reads them like any api answer, and a lapsed token's 401 ends the visit as it does on the trial api.

### REQ-491 Chaos controller isolation (v2 Must, G12)
- `apps/chaos` builds one image with two processes, run only by `compose.demo.yaml` under the `demo` profile: `chaos-gate`, the only process with the Docker socket, and `chaos`, the kill switch the demo page calls (D-1453).
- The gate answers `GET /health`, `GET /targets` and `POST /kill/{target}` and nothing else, and needs its own bearer token for all but health. A kill names a lowercase hex container id prefix of at least 12 characters, and goes through only when exactly one running container carrying `relay.chaos=allowed` and the compose project label `com.docker.compose.project={CHAOS_GATE_PROJECT}` matches it, so a second stack on the same Docker daemon is out of reach; the gate refuses to start without a project name. The gate asks Docker for those containers and checks both labels again itself, then sends SIGKILL to the full id (D-1841).
- One kill per 30 s across every caller: the gate answers 429 with `Retry-After` inside the gap, and two calls in the same instant can't both pass. A kill refused before Docker acts, or aimed at a container that was already gone, doesn't use up the gap; one that failed after Docker may have acted (timeout, 5xx) does. With `CHAOS_GATE_STATE_FILE` set (the overlay keeps it on a volume) the time of the last kill outlives a gate restart, and a gate that can't write it answers 503 `gate_state_unavailable` and kills nothing.
- `POST /runs/{runId}/kill-worker` on the controller, with its own bearer token, reads the run's `lease_owner` while its job is leased and asks the gate to kill the host named before the first `:` (a container's hostname is its short id). A run with no lease answers 409, a host outside the labelled workers or a container that died first answers 409 `worker_not_killable` (only on the gate's own `not_a_target` or `bad_target`), and the gate's 429 passes through; any other gate answer, such as a 404 from a wrong `CHAOS_GATE_URL`, is 502 `gate_failed`. The controller refuses to start when its token and the gate's are the same.
- Only workers are labelled, only in the demo overlay. Neither the api nor the worker source mentions the controller or the socket, their packages don't depend on it and their Dockerfiles don't build it. `compose.yaml` and the Helm chart have no chaos service, socket mount or label. Under the overlay the gate is the only service with the socket, sits only on an internal network, publishes no port, drops every capability and runs read-only (tests).
