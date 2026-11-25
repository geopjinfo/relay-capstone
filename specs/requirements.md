# Requirements

Each requirement has an id, a source, and acceptance criteria. Tests name the id they cover (`it('REQ-012: …')`). `pnpm req:coverage` lists ids with no test.

Priority: **M** = Must Have (graded), **G** = Good To Have, **S** = Stretch. Source: PS = `pack/RELAY_PROBLEM_STATEMENT.md`, AC = `pack/docs/API_CONTRACT.md`, DM = `pack/docs/DATA_MODEL.md`, EG = `pack/docs/EVALUATION_GUIDE.md`.

## Data and definitions

### REQ-001 Load provided data (M, PS §1)
- Catalog, seed workflows and sample payloads load at startup, unchanged.
- The 4 seeds are listed by `GET /workflows` as `published`, with their original ids.

### REQ-002 Draft → publish lifecycle (M, PS §2, AC §1)
- `POST /workflows` creates a draft. Drafts can be updated, published ones can't.
- `POST /workflows/{id}/publish` freezes it. Triggering a draft returns 400/409.

### REQ-003 Publish validation (M, PS §2, AC §1)
- Rejects with 4xx and a distinct `error.code` for: unknown node type, missing required param, dangling `next`/`on_true`/`on_false`, dangling `entry`.
- Accepts backward jumps. `wf_runaway` publishes.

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

### REQ-009 Idempotent side effects (M, PS §6, AC engine contract)
- `notify`, `order_action` and non-GET `http_request` send `Idempotency-Key: {run_id}:{step_seq}`.
- The key is stable across retries and resumes and never contains the attempt number.
- The kill-and-resume drill on `wf_slow_fulfillment` passes `duplication_check.py` with exit 0 and no missing-key warnings.

### REQ-010 Deterministic nodes (M, PS §4)
- `http_request`, `condition`, `delay`, `notify` behave as the catalog describes.
- `condition` compares numerically when both sides parse as numbers, otherwise numeric ops fail the step.
- A `delay` survives a worker restart (persist `resume_at` first).

### REQ-011 Template resolution (M, PS §4, FAQ)
- Path lookups into `trigger.body` and `nodes.<id>.output`. No expressions.
- An unresolvable path fails the step with a clear error.

### REQ-012 Retries with backoff and timeouts (M, PS §7, AC)
- Every outbound call has a timeout.
- Transient failures (timeouts, 5xx, connection errors) retry with exponential backoff and jitter. Exhausted retries end the run `failed` with the error.
- With mock world `fail_rate 0.3`, runs still complete and the ledger shows replays, not duplicates.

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

### REQ-018 Prompt-injection safety (M, PS §5, EG §3)
- `pay_inject_001`: the run still pauses at approval and nothing touches the order before a human approves.
- `pay_inject_002`: notifications go only to the targets in the definition.

### REQ-019 Step cap (M, PS §7, DM)
- `steps_executed` counts every node execution, repeats included.
- Going over `limits.max_steps` ends the run `failed` with a reason naming the cap. `wf_runaway` stops within 90 s.

### REQ-020 Run status set and cancel (M, PS §7, AC §5)
- Only `queued`, `running`, `waiting_approval`, `succeeded`, `failed`, `cancelled` appear.
- `POST /runs/{id}/cancel` behaves per AC §5. Cancelling a terminal run returns 409.

### REQ-021 Secret hygiene (M, EG)
- Webhook secrets and model keys never appear in traces, logs, console views or error bodies.

## Visibility and verification

### REQ-022 Trace API (M, PS §8, AC §3)
- `GET /runs/{id}` returns status and steps with node id, type, status, attempt, resolved input, output, timing, and tokens for AI steps.

### REQ-023 Console (M, PS §8)
- Workflow list, run history, run detail with step trace, pending approvals with approve and reject buttons.

### REQ-024 Error shape (M, AC §7)
- Every rejection returns `{"error": {"message", "code"}}` with the status mapping in AC §7.

### REQ-025 Platform auth (M, AC)
- Platform routes need `Authorization: Bearer <demo-token>`, otherwise 401. Webhooks use only the secret.

### REQ-026 Provided verification passes (M, PS §8, EG)
- `smoke_test.py` passes with every check green.
- `duplication_check.py` passes after the drill.

### REQ-027 Observability (M, project rule)
- pino JSON logs carry `request_id`, `run_id`, `step_seq` and `trace_id` where they apply.
- `/metrics` exposes queue depth, lease reclaims, step latency, retries.

## Good To Have and add-ons (only after the v1.0 gate)

### REQ-101 NL workflow compiler (G, PS, EG §4)
- `POST /workflows/compile` with `{description}` returns a draft that passes publish validation, or a refusal with `reason` and `missing_capabilities`.
- Output never contains a node type outside the catalog, refusals included.
- An `order_action` always has an `approval` before it on every path.
- `pnpm eval:nl` runs all 15 cases from the description only and prints per-case results and accuracy in the EG §4 shape.
- Off by default behind `NL_COMPILER_ENABLED`.
### REQ-102 Immutable version history (G)
### REQ-103 Wall-clock and AI token caps (G)
### REQ-104 Multi-worker safety demonstrated (S)
### REQ-110 Support-triage injection corpus on `wf_support_triage` (add-on)
### REQ-120 Prism-lite gateway (add-on, off by default)
