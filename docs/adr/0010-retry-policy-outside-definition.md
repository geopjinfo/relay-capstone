<!-- doc: vetted 2026-12-07 -->
# ADR-0010: Retry policy outside the definition

- **Status:** Accepted (D-1476)
- **Date:** 2026-12-07

## Context

Every step retries by one worker-wide rule: `HTTP_MAX_RETRIES + 1` attempts, capped exponential backoff from `RETRY_BASE_MS` to `RETRY_CAP_MS`, equal jitter, and a fixed table that says which error codes are permanent (D-012, D-080, REQ-054). That suits the graded mock world, where every failure is the drill's 30% fail rate. Real targets differ: a payment API wants few attempts and long waits, a status page wants many quick ones, and some vendors treat a 5xx as "maybe done", so a team wants to stop retrying `upstream_http` on that one step. [Retry rule](../../packages/engine/src/retry/retry-policy.ts), [result checkpoint](../../apps/worker/src/services/step-service.ts).

The definition is the pack's fixed contract (`pack/docs/API_CONTRACT.md`) and its snapshot is what makes a run reproducible, so a `retry` field on a node would change the graded definition shape and the graded OpenAPI document. Approval policies (REQ-287, D-1280) already keep per-node behaviour outside the definition: an append-only version per workflow and node, pinned by run start time.

## Decision

Keep node retry policies in their own append-only table, `retry_policies`, versioned per workflow and node exactly like approval policies, and have each run follow the newest version created no later than the run (compared in SQL, `created_at` from `clock_timestamp()`). A version holds `max_attempts` (1 to 10, the first attempt included), `base_ms` (100 to 60,000), `cap_ms` (from `base_ms` to 900,000) and `retry_on`, a list drawn only from the codes whose class the failure itself decides (`upstream_timeout`, `upstream_network`, `upstream_http`, `secret_unavailable`, `connection_token_failed`). The engine, the contract and the table's CHECKs hold the same bounds.

A policy can only narrow retries: a code it leaves out gives up at once, and a failure the engine calls permanent (a 4xx, `ai_output_invalid`, a revoked secret) is never retried whatever the policy lists. The backoff stays capped exponential with equal jitter, so a policy changes the numbers, not the shape.

The worker reads the pinned version inside the result checkpoint of a failed attempt, after the fenced `jobs` UPDATE, and decides retry or give-up in that same transaction. The jitter unit is drawn before the transaction, so a 40P01 retry of the callback makes the same decision. A step with no version keeps the worker-wide rule.

Behind `RELAY_RETRY_POLICIES` (production only, forced off under graded). The api registers the routes only with it; a worker reads policies only with it and then declares the `retry_policies` engine feature, and the api refuses to start with the flag on while a live worker lacks that feature. No run needs the feature to be claimed: a run started before the flag simply has no version to follow.

## Alternatives

| Option | Why not |
|---|---|
| A `retry` block on each node in the definition | Changes the pack's definition shape and the graded OpenAPI document; a policy change would need a republish and a new workflow version. |
| Copy the policy into the run row at trigger time | Every trigger pays a read and a write for a feature most workflows don't use; the time pin gives the same answer from rows that already exist. |
| Read the policy once when the worker claims the run | A claim covers several steps and the read would sit outside the checkpoint; reading in the checkpoint keeps the decision with the row it writes. |
| Let a policy widen retries (retry a 4xx) | A permanent code describes the request or the run, so a retry can only repeat it, and for a side effect it is a second send of a request the target already refused. |
| Per-node jitter or backoff shapes | More knobs than the use cases above need; the numbers cover them. |

## Consequences

- A workflow can tune retries per step in production with no republish, audited as `retry_policy_changed`, and running runs never change mid-flight.
- Graded runs, the graded OpenAPI document and the drills are unchanged: the flag is forced off and no policy row exists there.
- A recovered child (ADR-0009) is a new run, so it follows the newest version at recovery time, not the source run's version.
- The pin has the same narrow window as approval policies: a version whose insert has run but whose transaction is still open when a run is created is invisible to that run's first failed attempt and visible to later ones. The api's write transaction holds only the insert and the audit row, so the window is milliseconds.
- Turning the flag on needs every live worker on this version with the flag on; turning it off on the workers puts every step back on the worker-wide rule at its next failure.
