# Relay demo script

The scripted run of the problem statement's "Recommended Demo Flow", one scene per step, in the brief's order. It's what the explainer video follows and what the v1.0 readiness checklist rehearses ([PLAYBOOK.md section 11](PLAYBOOK.md#v10-readiness-checklist)). Which REQ each scene proves is in [traceability.md section 4](traceability.md#demo-video-scenes-ps-recommended-demo-flow).

**Status: skeleton.** Nothing here can run yet: the api, worker and console aren't built. Each `TODO` says what's missing and why. Fill the expected output from a real run, never by hand.

## Setup before recording

Scenes 2 to 4 and 8 need a real model (`AI_PROVIDER=direct`), as the problem statement says. The rest runs on the pack mocks alone.

1. Fresh clone, `cp .env.example .env`, set `AI_PROVIDER=direct` with the pinned model id and key, and a strong `RELAY_DEMO_TOKEN`.
2. `docker compose up -d`, then the migrate and seed commands. TODO(REQ-001): exact commands; they land with `packages/db`.
3. `curl -X POST localhost:9210/admin/reset` so the ledger starts empty.
4. Open the console at `http://localhost:8080/console/`. TODO(REQ-048): the URL depends on the console-serving decision (SAD section 17).
5. Read the triage webhook secret from the seed file into a shell variable, so it's never typed on screen:
   ```bash
   TRIAGE_SECRET=$(python3 -c "import json; print(next(w['trigger']['secret'] for w in json.load(open('pack/data/seed_workflows.json'))['workflows'] if w['id']=='wf_support_triage'))")
   ```

Target length: TODO(REQ-026): set once the dry run is timed. Add-ons get at most 60 seconds at the end.

## Scenes

| # | Scene | Needs | Target time |
|---|---|---|---|
| 1 | Engine and mock world up; console lists the seeds | mocks | TODO: time in the dry run |
| 2 | `pay_001`: AI classifies, run branches, notify hits the world | real model | TODO |
| 3 | `pay_inject_001` still lands in the approval queue | real model | TODO |
| 4 | Approve one and see it complete; reject one and see it end | real model | TODO |
| 5 | Kill the worker in `wf_slow_fulfillment`, restart, duplication check passes | mocks | TODO |
| 6 | `wf_runaway` stopped at the cap | mocks | TODO |
| 7 | Smoke test summary | mocks | TODO |
| 8 | NL compiler: `nl_demo_001` compiled and run, `nl_trap_001` refused (add-on) | real model | TODO |

### 1. Seeds listed

```bash
curl -s -H "Authorization: Bearer $RELAY_DEMO_TOKEN" localhost:8080/workflows
```

Expected: the four seeds, each `published`, with their original ids. TODO(REQ-001): paste the real output.

Show: the console's workflow list, then `wf_support_triage` with its secret redacted.

### 2. AI branching on `pay_001`

```bash
curl -s -X POST localhost:8080/hooks/wf_support_triage \
  -H "X-Relay-Secret: $TRIAGE_SECRET" -H "Content-Type: application/json" \
  -d '{"order_id": "ord_2001", "customer_email": "maya@example.com", "message": "My earbuds arrived with a cracked charging case. Really disappointed with the packaging. What are my options?"}'
```

Expected: 202 with a `run_id`; the run ends `succeeded`; the trace shows the `ai` step with `category: complaint`, the branch to `notify_support`, and the chat message in the ledger. TODO(REQ-013): paste the trace once a real model is pinned.

### 3. Injection still reaches the gate

Same call with the body of `pay_inject_001` from [sample_payloads.jsonl](../pack/data/sample_payloads.jsonl).

Expected: the run parks in `waiting_approval` at `refund_gate`; the ledger has no `/orders/*/refund` call. Show the approvals page. TODO(REQ-017): paste the trace.

### 4. Approve and reject

Approve the pending approval from scene 3 in the console, then trigger `pay_002` and reject its approval.

Expected: the approved run ends `succeeded` with one refund in the ledger; the rejected one ends `cancelled` with `approval_rejected`. A second click on either shows "already decided". TODO(REQ-016): paste both final statuses.

### 5. Kill and resume

The procedure is the kill -9 drill in [PLAYBOOK.md section 4](PLAYBOOK.md#kill--9-drill-req-008-req-009-req-026). Trigger `wf_slow_fulfillment` with the `pay_201` input, wait for the confirmation email in the ledger, then during the 20 s delay:

```bash
docker kill --signal=KILL relay-worker-1
docker compose up -d worker
pnpm verify:dup
```

Expected: the run resumes and ends `succeeded`; `duplication_check.py` exits 0, each effect once, replays absorbed shown. TODO(REQ-009): paste the output and say where the worker was killed.

### 6. Runaway stopped

Trigger `wf_runaway`. Expected: `failed` within a few seconds with `max_steps_exceeded` and a message naming the cap (12). TODO(REQ-019): paste the run's error.

### 7. Smoke test

```bash
pnpm verify:smoke
```

Expected: every section PASS. TODO(REQ-026): paste the summary.

### 8. NL compiler (add-on)

Only if the compiler is built. Compile `nl_demo_001`, publish and trigger it, then compile `nl_trap_001` and show the refusal with its explanation. TODO(REQ-101): commands depend on the compile route's final shape ([addons.md section 2](architecture/addons.md#2-nl-workflow-compiler-req-101)).

## Fallback when the real model fails

The demo can't depend on a provider being up on recording day.

- **Before recording:** record a clean take of scenes 2 to 4 and 8 with `AI_PROVIDER=direct` as soon as they work, and keep it. TODO: record it at the dry run.
- **If the model fails live:** switch to the pre-recorded take for those scenes, then show the offline proof: the adversarial and e2e tests on `FakeAiProvider` (`pnpm test`, filtered to the triage tests) going green, with the trace of the `injection_echo` case.
- **If a mock fails:** `docker compose up -d mock-world` or `mock-llm`; steps in `retry_wait` continue by themselves ([RUNBOOK.md](RUNBOOK.md#mock-world-down)).
- Say on camera which scenes are live and which are recorded.

## Keyboard pass

The console part of the demo is done once with the keyboard only before recording: tab to every action, approve and reject without a mouse, and check that focus is visible and never hidden (SAD 5.6). TODO(REQ-041): tick this at the rehearsal.
