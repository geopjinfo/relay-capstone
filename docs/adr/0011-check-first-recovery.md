<!-- doc: vetted 2026-12-07 -->
# ADR-0011: Recovery restarts a checked-first send at its lookup

- **Status:** Accepted (D-1543). Narrows one rule of ADR-0009.
- **Date:** 2026-12-07

## Context

ADR-0009 refuses to recover a run whose failed step may have sent: a persisted dispatch key without proof of no effect leaves the outcome unknown, and the child's key `{child_id}:{step_seq}` is new, so the target can't recognise a repeat. That rule is right for a bare send, but it leaves an operator with no way forward for a run that failed on a send the workflow already guards with a lookup.

REQ-481 part one gives that guard a shape: an `http_request` GET, then a `condition` that reads its output and leads to the send on one branch only (`isCheckedFirst` in `packages/contract/src/check-before-send.ts`). When the run reached the send straight from that lookup and condition, the lookup is a question the child can ask again.

## Decision

When the failed send has a key and no proof of no effect, recovery is allowed only if the send is checked first in the frozen snapshot and the two steps before it in the source are that lookup and its condition. The child then restarts at the lookup instead of the send:

- The carried prefix ends before the lookup, and `run_recoveries.boundary_seq` is the lookup's `step_seq`. Its meaning is unchanged: the source step the child restarts at.
- A re-asked gate continues to the lookup, not to the send.
- `remaining_steps` counts the lookup and the check, so a cap that can't fit them refuses with `step_cap`.
- The preview lists the lookup, the check and the send under `runs_again`, and marks the send `checked_first`.
- The ADR-0009 prefix copy (`relay_copy_recovery_prefix`, migration 0080) checks this independently. With the boundary two steps before the failed step, the step at the boundary must be a succeeded `http_request` whose snapshot node is a GET leading to the condition. The next step must be a succeeded `condition` with no `next`, whose `left` or `right` template reads the lookup's output and which leads to the failed node on exactly one branch. The child must carry the source's snapshot and start at the lookup, either directly or through a re-asked gate whose continuation targets it. Without all of that, the original rule stands.

A send proved to have sent nothing still restarts at itself, as before. Every other ADR-0009 rule is unchanged.

## Alternatives

| Option | Why not |
|---|---|
| Keep refusing | The run's only path forward is a hand-made new run, which skips the lookup the workflow was built around. |
| Transfer the source's key to the child | ADR-0009 forbids key transfer: the child's key is `{run_id}:{step_seq}` (D-004), and reusing another run's key breaks that invariant. |
| Check the whole graph in SQL as `isCheckedFirst` does | The planner already does. The database guards the path the run took, the edges the child will follow and where the child starts, which is what makes the child ask before it sends. |

## Consequences

- Best effort, as part one says: if the target's answer lags the send it received, the child can send again. The preview marks the send so the operator sees that the lookup decides.
- A send in a loop is recovered only from the occurrence that just failed; earlier occurrences stay carried.
- The database check rests on rows the api role can update (`runs.definition_snapshot`, `steps.node_type`). Under ADR-0009, proof of no effect could only come from a role that inserts steps, so this path trusts the api role more. It guards against a planner bug, not a compromised api role. Narrowing the api role's UPDATE grants to the columns it writes would close that gap and is left as a follow-up.
- The console's Recover dialog shows the `checked_first` mark with REQ-481 part three.
- The graded profile and its OpenAPI document are unchanged; recovery is production only.
