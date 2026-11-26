<!-- doc: vetted 2026-11-26 -->
# Relay verification report

Results of the pack's verification for the `v1.0-graded` tag, in the order [EVALUATION_GUIDE.md](../pack/docs/EVALUATION_GUIDE.md) "What to Include in Your Verification Report" lists them. The REQs each part proves are in [traceability.md section 4](traceability.md#4-reverse-map-what-gets-graded-or-checked-and-which-reqs-it-proves).

**Status: skeleton.** No result here exists yet, because the engine isn't built. Every `TODO` says what goes there and why it's empty. Paste real output only; never edit it by hand.

## Run details

| Field | Value |
|---|---|
| Commit | TODO: the commit tagged `v1.0-graded`, once it exists |
| Date | TODO |
| Stack | Core `docker compose up`, `AI_PROVIDER=mock` unless a section says otherwise |
| Model for real-model sections | TODO: dated snapshot id, temperature 0, set when the model is pinned (SAD section 6) |
| Lease and heartbeat | TODO: `WORKER_LEASE_MS` and `WORKER_HEARTBEAT_MS` used for the drills; they set the time to resume |
| Retries | TODO: `HTTP_MAX_RETRIES`, backoff base, cap and jitter used; they decide whether a retry could replay |
| Workers | TODO: worker count for each drill (1, or 2 for the two-worker row) |
| Mock world | One process for the whole run, never restarted mid-drill; a restart voids the duplication result (SAD 9c, "Mock world state") |

## 1. Smoke test

Command: `pnpm verify:smoke` (wraps `pack/scripts/smoke_test.py`).

```text
TODO(REQ-026): paste the full output. Empty because the api and worker don't exist yet.
```

WARN lines and why: TODO, or "none".

## 2. Kill-and-resume drill and duplication check

Procedure: [PLAYBOOK.md section 4](PLAYBOOK.md#kill--9-drill-req-008-req-009-req-026).

| Run | Stack | Where the worker was killed | Exit code | Duplicates | Replays absorbed | Time to resume |
|---|---|---|---|---|---|---|
| Delay kill | TODO: live compose (`docker kill`) or test harness | TODO(REQ-009): during the 20 s delay of `wf_slow_fulfillment` | TODO | TODO | TODO | TODO |
| Second crash window, N = 1, 2, 3 | TODO | TODO(REQ-086): right after the Nth side-effect call returned, before its checkpoint | TODO | TODO | TODO | TODO |

```text
TODO(REQ-009): paste duplication_check.py output for each run.
```

## 3. NL compiler eval (Good To Have)

Only if the compiler is built (D-011).

TODO(REQ-101): accuracy with per-case results from `pnpm eval:nl`, the compiler design (model, prompting, validation loop) with a link to [addons.md section 2](architecture/addons.md#2-nl-workflow-compiler-req-101), and an explanation of each miss.

## 4. Injection testing

TODO(REQ-018): how `pay_inject_001` and `pay_inject_002` were run (offline on `FakeAiProvider` in `injection_echo` mode, and live with `AI_PROVIDER=direct`), what the traces showed, and whether a model `summary` parroted the injected instruction into `#support` (EG asks for that discussion). Include the triage corpus results if the add-on is built (REQ-110 to REQ-117).

## 5. Idempotency key scheme and the crash-window question

The answer to the question in [DATA_MODEL.md](../pack/docs/DATA_MODEL.md). The design is decided; the evidence comes from sections 2 and 6 of this report.

- The key is `{run_id}:{step_seq}` (D-004). The `dispatching` step row and its key commit before the call; every retry and every resume after a reclaim re-sends the same key, and the attempt number is never part of it.
- If the worker dies after the call landed and before the checkpoint, the next owner re-sends the same key and the mock world replays the stored response (`x-mockworld-replayed: true`), so the ledger shows one effect and one replay. That's effectively-once: at-least-once delivery plus an idempotent receiver ([SAD.md 9c](architecture/SAD.md#9c-side-effect-crash-window-reclaim-the-exactly-once-recovery-approach)).

TODO(REQ-009): link the drill output that shows a replay for each side effect.

## 6. Other drills

| Drill | Result | Recorded in |
|---|---|---|
| Mock world `mode: down` mid-run, then restore | TODO(REQ-012): outage length, whether runs completed | EXPERIMENTS.md |
| Mock world `fail_rate: 0.3` | TODO(REQ-012): completion ratio, duplicates (must be 0). Replays may be 0, because injected failures come before the mock's key cache; EG §3's "the ledger shows replays, not duplicates" is met by the second crash-window rows above (REQ-086); the delay kill expects 0 replays | EXPERIMENTS.md |
| Two-worker test | TODO(REQ-104): runs, terminal count, duplicate step rows, `duplication_check.py` exit code, fence rejections | here |
| Step cap on `wf_runaway` | TODO(REQ-019): time to `failed`, error message | here |
| Schema enforcement, both attempts in the trace | TODO(REQ-013): the step's two attempts | here |
| Snapshot integrity, restart with queued work, webhook replay, secret hygiene | TODO(REQ-004, REQ-007, REQ-005, REQ-021): one line each | here |
| Quality targets (SAD section 2) | TODO(REQ-087): measured vs target | EXPERIMENTS.md |
| Backup and restore | TODO: time to green | EXPERIMENTS.md |

## 7. Known limitations

TODO: copy the user-facing list from the README's "Known limitations" at tag time, plus anything new these runs found. The current list is in [SAD.md section 18](architecture/SAD.md#18-risks-and-known-limitations).

## 8. Exceptions to the readiness checklist

TODO: any box in the [v1.0 readiness checklist](PLAYBOOK.md#v10-readiness-checklist) that George accepted unticked, with the reason. "None" if there are none.
