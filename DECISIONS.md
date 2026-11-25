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
