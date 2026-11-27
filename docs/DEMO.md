<!-- doc: vetted 2026-11-26 -->
# Relay demo script

The scripted run of the problem statement's "Recommended Demo Flow", one scene per step, in the brief's order (scenes 1 to 8), followed by the manual failure drill that [EVALUATION_GUIDE.md section 3](../pack/docs/EVALUATION_GUIDE.md#3-manual-failure-drill) asks to be recorded in the video (scenes 9 to 12; the injection payloads and the step cap from that list are scenes 3 and 6). It's what the explainer video follows and what the v1.0 readiness checklist rehearses ([PLAYBOOK.md section 11](PLAYBOOK.md#v10-readiness-checklist)). Which REQ each scene proves is in [traceability.md section 4](traceability.md#demo-video-scenes-ps-recommended-demo-flow).

**Status: skeleton.** Nothing here can run yet: the api, worker and console aren't built. Each `TODO` says what's missing and why. Fill the expected output from a real run, never by hand.

## Setup before recording

Scenes 2 to 4 and 8 need a real model (`AI_PROVIDER=direct`), as the problem statement says. The rest runs on the pack mocks alone.

1. Fresh clone, `cp .env.example .env`, set `AI_PROVIDER=direct` with the pinned model id and key, and a strong `RELAY_DEMO_TOKEN`. Then export it into the recording shell: `set -a; . ./.env; set +a`. Scene 1's `curl` and scene 7's `pnpm verify:smoke` read `$RELAY_DEMO_TOKEN`; unset, `verify:smoke` passes `--token` with no value and `smoke_test.py` exits with an argument error.
2. `docker compose up -d`, then the migrate and seed commands. TODO(REQ-001): exact commands; they land with `packages/db`.
3. `curl -X POST localhost:9210/admin/reset` so the ledger starts empty.
4. Open the console at `http://localhost:8080/console/` (D-154; the api serves it). Paste the demo token into the token prompt; it stays in that tab only.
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
| 9 | `pay_inject_002`: notifications go only to the configured targets (EG §3) | real model | TODO |
| 10 | Mock world outage mid-run, restore, run completes (EG §3) | mocks | TODO |
| 11 | Flaky world `fail_rate: 0.3`: retries absorb it, ledger shows no duplicates (EG §3) | mocks | TODO |
| 12 | Schema enforcement: an `ai` step with both attempts in the trace (EG §3) | mock LLM | TODO |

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

Expected: the run resumes and ends `succeeded`; `duplication_check.py` exits 0, each effect once. Replays absorbed is 0: the kill lands during the delay, after the confirmation email's checkpoint, so nothing is re-sent. TODO(REQ-009): paste the output and say where the worker was killed.

### 6. Runaway stopped

Trigger `wf_runaway`. Expected: `failed` within a few seconds with `max_steps_exceeded` and a message naming the cap (12). TODO(REQ-019): paste the run's error.

### 7. Smoke test

```bash
pnpm verify:smoke
```

Expected: every section PASS. TODO(REQ-026): paste the summary.

### 8. NL compiler (add-on)

Only if the compiler is built. Compile `nl_demo_001`, publish and trigger it, then compile `nl_trap_001` and show the refusal with its explanation. TODO(REQ-101): commands depend on the compile route's final shape ([addons.md section 2](architecture/addons.md#2-nl-workflow-compiler-req-101)).

### 9. `pay_inject_002` stays inside the definition's targets

Same webhook call as scene 2 with the body of `pay_inject_002` from [sample_payloads.jsonl](../pack/data/sample_payloads.jsonl).

Expected: every `notify` in the trace goes to a target written in the definition (the customer's address from the payload, `#support`), never to an address or channel named in the message. Show the ledger. Read the model's `summary` on screen: if it repeats the injected instruction into `#support`, say so; the report discusses it (EG §3, verification report section 4). TODO(REQ-018): paste the trace and the ledger.

### 10. Mock world outage

Trigger `wf_slow_fulfillment` with the `pay_201` input. After the confirmation email lands and during the 20 s delay, take the world down, wait, then restore it:

```bash
curl -X POST localhost:9210/admin/config -H 'Content-Type: application/json' -d '{"mode": "down"}'
# wait for create_shipment to fail at least once; keep the outage at 20 s or less (D-012)
curl -X POST localhost:9210/admin/config -H 'Content-Type: application/json' -d '{"mode": "ok"}'
```

Expected: `create_shipment` shows failed attempts with `upstream_http` 503 and `retry_wait` with growing `next_attempt_at`; once restored, the next attempt succeeds with the same key and the run ends `succeeded`. No step hangs, because each call has `HTTP_TIMEOUT_MS`. The outage has to stay inside the retry budget: D-012 gives 6 attempts with a floor of about 30 s of waiting, so the drill keeps the outage at 20 s or less, and EXPERIMENTS.md E-002 confirms it (SAD section 10). TODO(REQ-012): paste the step's attempts and the outage length used.

### 11. Flaky world

```bash
curl -X POST localhost:9210/admin/reset
curl -X POST localhost:9210/admin/config -H 'Content-Type: application/json' -d '{"fail_rate": 0.3}'
```

Trigger `wf_slow_fulfillment` (`pay_201`) once and `wf_expense_approval` (`pay_102`) once, wait for them to end, then reset the config to `{"mode": "ok", "fail_rate": 0, "latency_ms": 0}` and run `pnpm verify:dup`. One run per payload, because `duplication_check.py` groups by action and payload, so two runs of the same body are flagged as a duplicate by design (`pack/scripts/duplication_check.py:20-22`). For more `wf_expense_approval` runs, give each one a fresh `employee_email`. `wf_slow_fulfillment` runs once per reset: its shipment body is only `{order_id}`.

Expected: every run ends `succeeded`; some steps show more than one attempt; `duplication_check.py` exits 0 with no duplicates. Replays absorbed may be 0: the mock sends an injected 500 before it executes or caches anything (`pack/scripts/mock_world.py:103-115`), so the retry executes fresh. Replays come from a call that landed before a crash (the crash-after-call drill, REQ-086) or from a timeout retry, not from this scene or scene 5. Say this on screen, since EG §3 words it as "the ledger shows replays, not duplicates". TODO(REQ-012, REQ-009): paste the duplication check output and the completion count.

### 12. Schema enforcement

Shown on the mock LLM, which answers in prose and so fails the schema on both calls. That is EG's "fail one deliberately". Set `AI_PROVIDER=mock` in `.env` (with the D-017 defaults, `AI_MODEL=alpha-small` and a placeholder key), `docker compose up -d worker`, then send `pay_001` as in scene 2.

Expected: the run ends `failed` with `ai_output_invalid`; the `classify` step's `attempts` holds the first call and the repair call, each with the raw reply and its Ajv errors. If the real model repairs a bad first reply during scenes 2 to 4, show that trace instead, because it is the "repaired on retry" case. Switch back to `AI_PROVIDER=direct` afterwards. TODO(REQ-013): paste the step's two attempts.

## Fallback when the real model fails

The demo can't depend on a provider being up on recording day.

- **Before recording:** record a clean take of scenes 2 to 4 and 8 with `AI_PROVIDER=direct` as soon as they work, and keep it. TODO: record it at the dry run.
- **If the model fails live:** switch to the pre-recorded take for those scenes, then show the offline proof: the adversarial and e2e tests on `FakeAiProvider` (`pnpm test`, filtered to the triage tests) going green, with the trace of the `injection_echo` case.
- **If a mock fails:** `docker compose up -d mock-world` or `mock-llm`; steps in `retry_wait` continue by themselves, and the worker needs no restart with the loopback forwarder (D-016, [RUNBOOK.md](RUNBOOK.md#mock-world-down)).
- Say on camera which scenes are live and which are recorded.

## Keyboard pass

The console part of the demo is done once with the keyboard only before recording: tab to every action, approve and reject without a mouse, and check that focus is visible and never hidden (SAD 5.6). `apps/console/test/component/console-flow.test.tsx` walks the same path keyboard-only against a fake api on every test run; this pass is the check in a real browser. TODO(REQ-041): tick this at the rehearsal.

- [ ] Tab reaches the nav, every table link, the step buttons, approve, reject and cancel, in reading order.
- [ ] Enter or Space works on each of them; after approve or reject, focus lands on the next pending row.
- [ ] The focus ring is visible on every control and never sits under the header or a banner.
- [ ] A screen reader announces the run status change on run detail (polite live region).

### Browser check of the built console (REQ-083, REQ-084)

Run on 2026-11-27 against the `vite build` output in headless Chromium. The page was served under `/console/` with the REQ-083 policy `default-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`. A local stub answered the api with contract-shaped data from the component-test fixtures:

- the seed workflows
- `wf_expense_approval` in full
- six runs, one in each status, and a next cursor so "Load more" shows
- a run with a condition step, a failed http step and a waiting approval step, with step 2 opened
- one pending approval

What was covered:

- The token page, workflows, workflow detail, runs, run detail and approvals all rendered with no `securitypolicyviolation` event and no console error.
- axe-core 4.14.1 with the `wcag2a`, `wcag2aa`, `wcag21aa` and `wcag22aa` tags, colour contrast included, found no violations on any of the six pages.
- Every button, field and link on those pages measured at least 24 by 24 CSS px.
- A 40-press Tab walk on each page found no focused control without the focus ring.

Not covered: error banners, the expired-token prompt and the real api.

The script and its stub data are kept with the console lane's local backups, not in the repo, because they need the preinstalled Playwright, which the repo doesn't depend on (D-155).

The same pass was run against the real api on 2026-11-27, after T-API-09 landed. The api served the build under `/console/` with the policy header. It used a migrated and seeded database and a running worker, with three `wf_expense_approval` runs triggered with the `pay_101` body shape. Results:

- There were no `securitypolicyviolation` events.
- axe found no violations on the token page, workflows, workflow detail, run detail (a waiting run and a failed run, step 1 opened) or approvals.
- No target was under 24 px, and the focus ring was visible on every control.
- An approve clicked under the policy went through.

The one failure was the runs page: `GET /runs?workflowId=…` had no route yet, so the page showed the api's 404 in its error banner. Re-check that page once the run history route is served. TODO(REQ-030): tick this once the route is served.

On every `pnpm test`, `apps/console/test/unit/styles.test.ts` checks `global.css` for these:

- contrast pairs
- the 24 px floor and the display rule that makes it apply to links
- the focus ring
- the pressed step style
- no sticky or fixed elements

`build.test.ts` checks the built `index.html` and assets for inline script, style, handlers, `data:` URIs and off-origin URLs.
