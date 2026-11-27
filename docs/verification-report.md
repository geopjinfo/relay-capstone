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
| Delay kill, live compose | Core `docker compose up` on main 1e6e05d, one worker, default lease (20 s) | `docker kill` of the worker container during `pack_delay` (`waiting`, confirmation email already in the ledger), then `docker compose start worker` | 0 | 0 | 0 | No reclaim (`reclaim_count` 0): the run succeeded 20.8 s after the kill, at `resume_at` |
| Delay kill | Test harness: product worker processes, pack mock world on 9210, Postgres 16 (`test/e2e/mock-world-drills.e2e.test.ts`) | During the 20 s delay of `wf_slow_fulfillment` (`pack_delay` waiting) | 0 | 0 | 0 | At `resume_at`: the parked job holds no lease, so no reclaim |
| Second crash window, N = 1 (confirmation email) | Test harness, as above, with `test/harness/crash-after-call-worker.ts` | Right after call 1 returned, before its checkpoint | 0 | 0 | 1 | One lease TTL (5 s in the drill), then a reclaim |
| Second crash window, N = 2 (shipment) | As above | Right after call 2 returned | 0 | 0 | 1 | One lease TTL |
| Second crash window, N = 3 (shipped email) | As above | Right after call 3 returned | 0 | 0 | 1 | One lease TTL |
| Two workers, 20 runs (REQ-104) | As above, two product workers | No kill | 0 | 0 | 0 | n/a |
| Flaky world, `fail_rate: 0.3` (REQ-012) | As above, one product worker with `HTTP_MAX_RETRIES=10`, base 200 ms, cap 2 s (D-182) | No kill; 23 runs (3 `wf_slow_fulfillment`, 20 `wf_expense_approval` with distinct bodies) | 0 | 0 | 0 (injected 500s come before the key cache) | n/a; 10, 10 and 12 retries in three runs, every run `succeeded`. The output below is the first |
| Outage, `mode: down` for 20 s (REQ-012, E-002) | As above, product retry defaults (D-012) | No kill | 0 | 0 | 0 | Success 23 to 44 s after the first try, on attempt 5 or 6 of 6 |

Recorded 2026-11-27 on branches `feature/kill-drill` and `feature/flaky-world-drills` (local). Each run starts from `POST /admin/reset`.

```text
Delay kill:
Ledger entries checked: 3 (executed: 3, replays absorbed: 0, rejected: 0)
  email.send: 2 executed
  shipment.create: 1 executed
PASS: every side effect executed exactly once.

Crash after call N (same output for N = 1, 2, 3):
Ledger entries checked: 4 (executed: 3, replays absorbed: 1, rejected: 0)
  email.send: 2 executed
  shipment.create: 1 executed
PASS: every side effect executed exactly once.

Two workers, 20 runs:
Ledger entries checked: 26 (executed: 26, replays absorbed: 0, rejected: 0)
  email.send: 23 executed
  shipment.create: 3 executed
PASS: every side effect executed exactly once.

Flaky world, fail_rate 0.3, 23 runs, 10 retries:
Ledger entries checked: 29 (executed: 29, replays absorbed: 0, rejected: 0)
  email.send: 26 executed
  shipment.create: 3 executed
PASS: every side effect executed exactly once.

Outage, mode down 20 s, attempts 5, first try to success 25.9 s:
Ledger entries checked: 1 (executed: 1, replays absorbed: 0, rejected: 0)
  email.send: 1 executed
PASS: every side effect executed exactly once.
```

Live compose delay kill, `pnpm verify:dup` after the run succeeded (steps 1 to 4 `confirm`, `pack_delay`, `create_shipment`, `shipped_notice`, all `succeeded`):

```text
Ledger entries checked: 3 (executed: 3, replays absorbed: 0, rejected: 0)
  email.send: 2 executed
  shipment.create: 1 executed

PASS: every side effect executed exactly once.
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
| Mock world `mode: down` mid-run, then restore | Done: 20 s outage, the run succeeded on attempt 5 or 6 in three runs (section 2) | EXPERIMENTS.md E-002 |
| Mock world `fail_rate: 0.3` | Done in the drill: 23 of 23 runs, 0 duplicates, with a raised retry budget (section 2, D-182). Load scenario 3 at the default budget: 2,397 of 2,400 runs (99.875%, target 99.7%), 0 duplicates (E-003). Replays are 0 in both. That is expected, because injected failures come before the mock's key cache; EG §3's "the ledger shows replays, not duplicates" is met by the second crash-window rows above (REQ-086); the delay kill expects 0 replays | EXPERIMENTS.md E-003, E-008 |
| Two-worker test | TODO(REQ-104): runs, terminal count, duplicate step rows, `duplication_check.py` exit code, fence rejections | here |
| Step cap on `wf_runaway` | TODO(REQ-019): time to `failed`, error message | here |
| Schema enforcement, both attempts in the trace | TODO(REQ-013): the step's two attempts | here |
| Snapshot integrity, restart with queued work, webhook replay, secret hygiene | TODO(REQ-004, REQ-007, REQ-005, REQ-021): one line each | here |
| Quality targets (SAD section 2) | Met: trigger p99 19.6 ms (target 150), schedule-to-start p95 482 ms (2 s), completion at `fail_rate: 0.3` 99.875% (99.7%), trace read p95 8.2 ms (100 ms), claim 0.37 ms (10 ms), console initial JS 83.9 KB gzipped (200 KB, `pnpm check:bundle` at commit 94adf1b). Kill to resume: no reclaim needed for the delay kill (20.8 s, at `resume_at`) | EXPERIMENTS.md E-003, E-004 |
| Backup and restore | TODO: time to green | EXPERIMENTS.md |

## 7. Known limitations

TODO: copy the user-facing list from the README's "Known limitations" at tag time, plus anything new these runs found. The current list is in [SAD.md section 18](architecture/SAD.md#18-risks-and-known-limitations).

## 8. Exceptions to the readiness checklist

TODO: any box in the [v1.0 readiness checklist](PLAYBOOK.md#v10-readiness-checklist) that George accepted unticked, with the reason. "None" if there are none.
