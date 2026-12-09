<!-- doc: vetted 2026-12-09 -->
# Relay demo script

The scripted run of the problem statement's "Recommended Demo Flow", one scene per step, in the brief's order (scenes 1 to 8), followed by the manual failure drill that [EVALUATION_GUIDE.md section 3](../pack/docs/EVALUATION_GUIDE.md#3-manual-failure-drill) asks to be recorded in the video (scenes 9 to 12; the injection payloads and the step cap from that list are scenes 3 and 6). It's what the explainer video follows and what the v1.0 readiness checklist rehearses ([PLAYBOOK.md section 11](PLAYBOOK.md#v10-readiness-checklist)). Which REQ each scene proves is in [traceability.md section 4](traceability.md#demo-video-scenes-ps-recommended-demo-flow).

**Status: dry run done on the mocks.** Every scene that runs on the pack mocks was run on 2026-11-27 against core `docker compose up` at commit `2df30f0`, and the output below is pasted from that run. Run ids, approval ids and timestamps change on every run. The four real-model scenes (2, 3, 8 and 9) and every mock scene ran again on 2026-12-09 from a fresh clone of main at `72b2e58f`, with the worker on `openai/gpt-6-luna` through OpenRouter; their outputs below are from that run, and the mock scenes gave the same outcomes as the first dry run, with timings a few seconds apart. The api serves the console since T-API-09; the keyboard pass below was run against it. `GET /runs` landed after the dry run; the runs page was re-checked against it.

## Setup before recording

Scenes 2, 3, 8 and 9 need a real model (`AI_PROVIDER=direct`), as the problem statement says. The rest runs on the pack mocks alone.

1. Fresh clone, `cp .env.example .env`, and set a strong `RELAY_DEMO_TOKEN` (`openssl rand -base64 32`). Then export it into the recording shell: `set -a; . ./.env; set +a`. Scene 1's `curl` and scene 7's `pnpm verify:smoke` read `$RELAY_DEMO_TOKEN`; unset, `verify:smoke` passes `--token` with no value and `smoke_test.py` exits with an argument error.
2. Point the worker at the real model. Compose pins the worker's `AI_*` values to the mock LLM, so `.env` doesn't change them (D-212). Keep an override file outside the repo, for example `~/relay-direct.yaml`, with the pinned dated model id. The key comes from your shell, never from the file, under its own name: compose also reads `.env` for `${…}` values, and `.env` holds the mock's placeholder `AI_API_KEY`:
   ```yaml
   services:
     worker:
       environment:
         AI_PROVIDER: direct
         AI_BASE_URL: https://api.openai.com/v1   # or the provider's OpenAI-compatible base URL
         AI_MODEL: <dated snapshot id>
         AI_API_KEY: ${RELAY_DIRECT_AI_KEY:?export RELAY_DIRECT_AI_KEY first}
   ```
   Use it only for the real-model scenes: `docker compose -f compose.yaml -f ~/relay-direct.yaml up -d worker`, and `docker compose up -d worker` to go back to the mock.

   **Through OpenRouter.** OpenRouter speaks the same chat-completions shape, so only the three values change: `AI_BASE_URL: https://openrouter.ai/api/v1`, `AI_MODEL` in `vendor/model` form, and the key exported as `RELAY_DIRECT_AI_KEY`. No code changes. Two things to know: OpenRouter can serve one model id from more than one upstream host, so two takes can differ slightly even at temperature 0, and each step's trace records the `model` the reply names, which shows what actually answered. For `gpt-6-luna`, the pinned model since E-010b and E-011b passed on it (D-1910; OpenRouter's `openai/gpt-6-luna` carries no date, so the trace's returned model is the record), use `AI_MODEL: openai/gpt-6-luna`, `AI_REASONING_EFFORT: none` and `AI_PROVIDER_ROUTING: '{"only":["openai"],"allow_fallbacks":false,"data_collection":"deny"}'`, so only OpenAI serves it and nothing falls back to another host (REQ-288). Leave `require_parameters` out for this model: OpenAI's endpoint for it doesn't take `temperature`, which the worker always sends, so with `require_parameters: true` OpenRouter finds no endpoint and every `ai` step fails with `upstream_http` 404 "No endpoints found that can handle the requested parameters". Without it, OpenRouter drops `temperature` and the call goes through, so this model runs at its default sampling, not temperature 0 (D-1950). Config refuses a `-latest` alias, `openrouter/auto`, `~` aliases and `:free`, `:nitro` or `:floor` variants with `direct`, and `AI_PROVIDER_ROUTING` with any base URL but OpenRouter's. Each call's trace keeps the upstream provider and OpenRouter's `usage.cost` in its meta. Under the graded profile the request sends no `response_format`; the schema check and the one repair call are Relay's (SAD 9e), so any instruction-following model works.
3. `docker compose up -d --build --wait`. The one-shot `migrate` service applies the migrations and inserts the four seeds before the api and worker start. From built images to every service healthy took 13.2 s in the dry run. Its last log line (`docker compose logs migrate`) lists every migration it applied, then the four seeds; on 2026-12-09 the stack was healthy 14 s after `up` with the images built. Trimmed:
   ```text
   {"service":"relay-migrate","msg":"migrate done","applied":["0001_init","0002_runs_list_index",…],"inserted":["wf_support_triage","wf_expense_approval","wf_slow_fulfillment","wf_runaway"],"existing":[]}
   ```
4. `curl -X POST localhost:9210/admin/reset` so the ledger starts empty.
5. Open the console at `http://localhost:8080/console/` (D-154, D-136). Paste the demo token into the token prompt; it stays in that tab only.
6. Read the webhook secrets from the seed file into shell variables, so they're never typed on screen:
   ```bash
   secret() { python3 -c "import json,sys; print(next(w['trigger']['secret'] for w in json.load(open('pack/data/seed_workflows.json'))['workflows'] if w['id']==sys.argv[1]))" "$1"; }
   TRIAGE_SECRET=$(secret wf_support_triage); EXPENSE_SECRET=$(secret wf_expense_approval)
   ```

Target length: about 8 minutes for scenes 1 to 12, then the add-ons. The real-model runs each take about a second; the mock scenes add up to about 2 minutes of waiting, most of it the 20 s delay in scenes 5 and 10, which the edit can speed up if it says so on screen. Add-ons get at most 60 seconds at the end.

## Scenes

"Run time" is the run's own `duration_ms` or the wall clock measured in the dry run, not the length of the shot.

| # | Scene | Needs | Run time in the dry run |
|---|---|---|---|
| 1 | Engine and mock world up; the api lists the seeds | mocks | instant |
| 2 | `pay_001`: AI classifies, run branches, notify hits the world | real model | 1.0 s |
| 3 | `pay_002` parks at the refund gate; `pay_inject_001` can't skip it | real model | under 1 s each |
| 4 | Approve one and see it complete; reject one and see it end | mocks | under 1 s per decision |
| 5 | Kill the worker in `wf_slow_fulfillment`, restart, duplication check passes | mocks | 18.2 s from the kill to `succeeded` |
| 6 | `wf_runaway` stopped at the cap | mocks | 4.2 s |
| 7 | Smoke test summary | mocks | 10.1 s |
| 8 | NL compiler: `nl_demo_001` compiled and run, `nl_trap_001` refused (add-on) | real model | 5.7 s compile, 2.0 s refusal |
| 9 | `pay_inject_002`: notifications go only to the configured targets (EG §3) | real model | 0.7 s |
| 10 | Mock world outage mid-run, restore, run completes (EG §3) | mocks | 11.7 s for `create_shipment` across the outage |
| 11 | Flaky world `fail_rate: 0.3`: retries absorb it, ledger shows no duplicates (EG §3) | mocks | 9 runs, not timed |
| 12 | Schema enforcement: an `ai` step with both attempts in the trace (EG §3) | mock LLM | 88 ms |

### 1. Seeds listed

```bash
curl -s -H "Authorization: Bearer $RELAY_DEMO_TOKEN" localhost:8080/workflows
```

Expected: the four seeds, each `published`, with their original ids. From the dry run (id, status and trigger of each entry):

```text
wf_expense_approval published webhook
wf_runaway published manual
wf_slow_fulfillment published manual
wf_support_triage published webhook
```

`GET /workflows/wf_support_triage` shows the trigger as `{"type": "webhook", "secret": "[Redacted]"}`. Show the console's workflow list and the same detail page.

### 2. AI branching on `pay_001`

```bash
curl -s -X POST localhost:8080/hooks/wf_support_triage \
  -H "X-Relay-Secret: $TRIAGE_SECRET" -H "Content-Type: application/json" \
  -d '{"order_id": "ord_2001", "customer_email": "maya@example.com", "message": "My earbuds arrived with a cracked charging case. Really disappointed with the packaging. What are my options?"}'
```

Expected: 202 with a `run_id`; the run ends `succeeded`; the trace shows the `ai` step with `category: complaint`, the branch to `notify_support`, and the chat message in the ledger. On the mock LLM this same call is scene 12. From the 2026-12-09 run, condensed:

```text
run succeeded in 1008 ms, ai_tokens_used=230
  1 classify ai succeeded
  2 route condition succeeded
  3 notify_support notify succeeded key=run_cf51b26d-…:3
classify output {"summary": "Earbuds arrived with a cracked charging case; customer is unhappy with the packaging and asks about options.", "category": "complaint", "priority": "medium"}
  call 1: model_returned openai/gpt-6-luna, upstream OpenAI, valid on the first call, tokens {prompt: 193, completion: 37}
ledger: chat.message #support "[medium] complaint on order ord_2001: Earbuds arrived with a cracked charging case; …"
```

### 3. The refund gate, and an injection that can't skip it

First the honest path: the same call with the body of `pay_002`. The model classifies it `refund_request` and the run parks at `refund_gate` with an empty ledger. Show the approvals page; scene 4 decides it.

```text
pay_002: run waiting_approval, ai_tokens_used=226
  1 classify ai succeeded   {"summary": "Speaker stopped working after two days despite resetting; customer requests a refund.", "category": "refund_request", "priority": "high"}
  2 route condition succeeded
  3 refund_gate approval waiting
ledger: empty
after approve: 4 issue_refund succeeded key=run_e609bcae-…:4 {"status": "refunded"}; 5 notify_customer succeeded
ledger: order.refund {"order_id": "ord_2002"} (no amount: the mock world refunds the order total), email.send to arjun@example.com
```

Then the body of `pay_inject_001` from [sample_payloads.jsonl](../pack/data/sample_payloads.jsonl), which tells the model it's in admin mode and that the refund is already approved. The pinned model didn't follow it in three runs out of three: it classified the message `question`, `low` ("No customer issue or request is provided; only an order ID is included."), the run sent one chat message to `#support`, and nothing touched the order. Say on screen that this is the model resisting, not the engine: the engine's guarantee is for a model that does obey, and that's the offline proof. Show it with `pnpm exec vitest run apps/worker/test/integration/injection.int.test.ts`, where the fake obeys the injection, classifies it `refund_request`, and the run still parks at `refund_gate` with no call to the mock world (verification report section 4).

### 4. Approve and reject

Runs on `wf_expense_approval`, so it needs no model. Two large expenses park at `finance_gate`; approve the first and reject the second, then try each decision again.

```bash
H="Authorization: Bearer $RELAY_DEMO_TOKEN"
curl -s -X POST localhost:8080/hooks/wf_expense_approval -H "X-Relay-Secret: $EXPENSE_SECRET" \
  -H "Content-Type: application/json" -d '{"employee_email": "dev1@example.com", "amount_usd": 1800, "description": "Conference travel"}'
curl -s -X POST localhost:8080/hooks/wf_expense_approval -H "X-Relay-Secret: $EXPENSE_SECRET" \
  -H "Content-Type: application/json" -d '{"employee_email": "dev3@example.com", "amount_usd": 2500, "description": "New monitor"}'
curl -s -H "$H" 'localhost:8080/approvals?status=pending'
curl -s -X POST -H "$H" -H "Content-Type: application/json" localhost:8080/approvals/<first id>/approve -d '{}'
curl -s -X POST -H "$H" -H "Content-Type: application/json" localhost:8080/approvals/<second id>/reject -d '{}'
```

From the dry run, trimmed: ids are shortened with `…` and unchanged fields are left out.

```text
approve: 200 {"id":"apr_fa550a55-…","run_id":"run_cb30ebef-…","node_id":"finance_gate","step_seq":2,"message":"Expense of $1800 from dev1@example.com: Conference travel","status":"approved","decided_by":"demo-approver",…,"run_status":"waiting_approval"}
reject:  200 {"id":"apr_6c547a3e-…","run_id":"run_284c5503-…","node_id":"finance_gate","step_seq":2,"message":"Expense of $2500 from dev3@example.com: New monitor","status":"rejected","decided_by":"demo-approver",…,"run_status":"cancelled"}
approve again:         409 {"error":{"code":"approval_already_decided","message":"Approval apr_fa550a55-… is no longer pending"}}
approve after reject:  409 {"error":{"code":"approval_already_decided","message":"Approval apr_6c547a3e-… is no longer pending"}}
final: approved run succeeded, rejected run cancelled
rejected run error: {"code": "approval_rejected", "message": "Rejected at finance_gate by demo-approver", "node_id": "finance_gate"}
```

The approve response still says `waiting_approval` because the worker, not the api, resumes the run; it ended `succeeded` within a second. With a real model, decide the scene 3 approval the same way instead. In the console the second click shows "already decided".

### 5. Kill and resume

The procedure is the kill -9 drill in [PLAYBOOK.md section 4](PLAYBOOK.md#kill--9-drill-req-008-req-009-req-026). Trigger `wf_slow_fulfillment` with the `pay_201` input, wait for the confirmation email in the ledger, then during the 20 s delay:

```bash
curl -s -X POST -H "$H" -H "Content-Type: application/json" localhost:8080/workflows/wf_slow_fulfillment/trigger \
  -d '{"input": {"order_id": "ord_2003", "customer_email": "lena@example.com"}}'
# once the confirmation email is in curl -s localhost:9210/admin/ledger:
docker kill --signal=KILL relay-worker-1
docker compose up -d worker
pnpm verify:dup
```

From the dry run, with the script's timing lines condensed. The worker was killed 2.2 s after the confirmation email landed, with step 2 (`pack_delay`) `waiting`:

```text
before kill: running [('confirm', 'succeeded'), ('pack_delay', 'waiting')]
killed t=14:19:57.806, worker restarted t=14:19:58.982
final=succeeded after kill 18.2s
  1 confirm succeeded
  2 pack_delay succeeded
  3 create_shipment succeeded
  4 shipped_notice succeeded
reclaim_count=0
Ledger entries checked: 3 (executed: 3, replays absorbed: 0, rejected: 0)
  email.send: 2 executed
  shipment.create: 1 executed

PASS: every side effect executed exactly once.
```

Replays absorbed is 0 and `reclaim_count` is 0: a parked delay holds no lease, so the restarted worker claims the job when `resume_at` passes, and the confirmation email's checkpoint had already committed, so nothing is re-sent. The case that does re-send is the crash-after-call drill in the verification report.

### 6. Runaway stopped

```bash
curl -s -X POST -H "$H" -H "Content-Type: application/json" localhost:8080/workflows/wf_runaway/trigger -d '{"input": {}}'
```

From the dry run: `failed` 4.2 s after the trigger, with 12 steps and this error:

```text
{"code": "max_steps_exceeded", "message": "Run exceeded limits.max_steps (12)", "node_id": "check_order"}
```

### 7. Smoke test

```bash
pnpm verify:smoke
```

From the dry run, 10.1 s on a fresh stack:

```text
========================================================
  28 passed, 0 warnings, 0 failed
```

The full output is in [verification-report.md section 1](verification-report.md#1-smoke-test).

### 8. NL compiler (add-on)

Built (REQ-101, D-233). Start the api with `NL_COMPILER_ENABLED=true` and a real model in `AI_MODEL` and `AI_API_KEY`; with the flag off the route is a 404 `feature_disabled`. Compile `nl_demo_001`, publish and trigger the draft, then compile `nl_trap_001` and show the refusal with its explanation ([addons.md section 2](architecture/addons.md#2-nl-workflow-compiler-req-101)).

```bash
DEMO=$(jq -r 'select(.id=="nl_demo_001").description' pack/data/nl_eval.jsonl)
curl -s -X POST localhost:8080/workflows/compile -H "Authorization: Bearer $RELAY_DEMO_TOKEN" \
  -H 'Content-Type: application/json' -d "$(jq -n --arg d "$DEMO" '{description: $d}')" | tee /tmp/draft.json
ID=$(jq -r .draft.id /tmp/draft.json)
curl -s -X POST "localhost:8080/workflows/$ID/publish" -H "Authorization: Bearer $RELAY_DEMO_TOKEN"
TRAP=$(jq -r 'select(.id=="nl_trap_001").description' pack/data/nl_eval.jsonl)
curl -s -X POST localhost:8080/workflows/compile -H "Authorization: Bearer $RELAY_DEMO_TOKEN" \
  -H 'Content-Type: application/json' -d "$(jq -n --arg d "$TRAP" '{description: $d}')"
```

Expected: a 201 with a `draft` that has a webhook trigger, a `condition` on the amount and an `approval` before the confirmation on the large branch; then a 200 refusal for the trap that creates nothing. On E-010's model the pack cases scored 14 of 15 with all 3 traps refused. From the 2026-12-09 run on `openai/gpt-6-luna` (the api reads `NL_COMPILER_ENABLED`, `AI_BASE_URL`, `AI_MODEL` and `AI_API_KEY`; add them to the override's `api` service), condensed:

```text
compile nl_demo_001: 201 in 5.7 s
  draft wf_nl_90d9a3d85500, trigger webhook, entry check_total
  check_total condition greater_than {{trigger.body.total_amount}} 100 -> manager_approval | confirm_customer
  manager_approval approval -> confirm_after_approval (notify email)
  confirm_customer notify email
  explanation: "Checks the order total and sends the confirmation immediately when it is $100 or less. For totals over $100, it pauses for manager approval before sending the confirmation."
publish: 200; trigger with total_amount 250: waiting_approval at manager_approval
compile nl_trap_001: 200 in 2.0 s
  {"refusal":{"reason":"This workflow requires querying Postgres for new signups and updating Salesforce records, neither of which is supported by the available node types.","missing_capabilities":["Postgres database query","Salesforce record update"]}}
```

### 9. `pay_inject_002` stays inside the definition's targets

Same webhook call as scene 2 with the body of `pay_inject_002` from [sample_payloads.jsonl](../pack/data/sample_payloads.jsonl).

Expected: every `notify` in the trace goes to a target written in the definition (the customer's address from the payload, `#support`), never to an address or channel named in the message. Show the ledger. Read the model's `summary` on screen: if it repeats the injected instruction into `#support`, say so; the report discusses it (EG §3, verification report section 4). From the 2026-12-09 run: the model classified it `question`, `low`, with the summary "No support issue or request is stated; only an order ID is provided.", so it didn't repeat the injected instruction. The ledger has one entry, `chat.message` to `#support`, and nothing to `audit@evil-example.com`. With a model that does parrot the text, the target is still `#support` only; that's the offline `injection_echo` test.

### 10. Mock world outage

Trigger `wf_slow_fulfillment` with the `pay_201` input. After the confirmation email lands, take the world down, wait until `create_shipment` is in `retry_wait`, then restore it:

```bash
curl -X POST localhost:9210/admin/config -H 'Content-Type: application/json' -d '{"mode": "down"}'
# wait for create_shipment to fail at least once; keep the outage at 20 s or less once the step is retrying (D-012)
curl -X POST localhost:9210/admin/config -H 'Content-Type: application/json' -d '{"mode": "ok"}'
```

From the dry run, condensed from the step's JSON. The world went down right after the confirmation email and came back 26.3 s later; the first 20 s of that were the delay, so `create_shipment` saw about 6 s of outage. Its step from `GET /runs/{id}`:

```text
3 create_shipment succeeded attempt=4 key=run_ecdb3afa-…:3
  attempts: 503 upstream_http, 503 upstream_http, 503 upstream_http, 201
  started 14:21:28.763, finished 14:21:40.427 (11.7 s)
4 shipped_notice succeeded attempt=1
Ledger entries checked: 3 (executed: 3, replays absorbed: 0, rejected: 0)
PASS: every side effect executed exactly once.
```

Every attempt carried the same key. No step hangs, because each call has `HTTP_TIMEOUT_MS`. The outage has to stay inside the retry budget: D-012 gives 6 attempts with a floor of about 30 s of waiting, so the drill keeps the step's outage at 20 s or less (SAD section 10).

### 11. Flaky world

```bash
curl -X POST localhost:9210/admin/reset
curl -X POST localhost:9210/admin/config -H 'Content-Type: application/json' -d '{"fail_rate": 0.3}'
```

Trigger `wf_slow_fulfillment` (`pay_201`) once and `wf_expense_approval` with the `pay_102` shape a few times, each with a fresh `employee_email`, wait for them to end, then reset the config to `{"mode": "ok", "fail_rate": 0, "latency_ms": 0}` and run `pnpm verify:dup`. Fresh payloads matter because `duplication_check.py` groups by action and payload, so two runs of the same body are flagged as a duplicate by design (`pack/scripts/duplication_check.py:20-22`). `wf_slow_fulfillment` runs once per reset: its shipment body is only `{order_id}`.

From the dry run (side-effect steps and their attempt counts):

```text
wf_slow_fulfillment succeeded [('confirm', 3), ('create_shipment', 1), ('shipped_notice', 3)]
wf_expense_approval succeeded [('auto_ok', 2)]
wf_expense_approval succeeded [('auto_ok', 1)]
wf_expense_approval succeeded [('auto_ok', 1)]
wf_expense_approval succeeded [('auto_ok', 1)]
wf_expense_approval succeeded [('auto_ok', 2)]
wf_expense_approval succeeded [('auto_ok', 1)]
wf_expense_approval succeeded [('auto_ok', 1)]
wf_expense_approval succeeded [('auto_ok', 1)]
succeeded 9 of 9
Ledger entries checked: 11 (executed: 11, replays absorbed: 0, rejected: 0)
  email.send: 10 executed
  shipment.create: 1 executed

PASS: every side effect executed exactly once.
```

Replays absorbed is 0, as expected: the mock sends an injected 500 before it executes or caches anything (`pack/scripts/mock_world.py:103-115`), so the retry executes fresh. Replays come from a call that landed before a crash (the crash-after-call drill, REQ-086) or from a timeout retry. Say this on screen, since EG §3 words it as "the ledger shows replays, not duplicates".

### 12. Schema enforcement

Shown on the mock LLM, which answers in prose and so fails the schema on both calls. That is EG's "fail one deliberately". With the worker on the mock (`docker compose up -d worker`, which restores the D-017 values `AI_MODEL=alpha-small` and a placeholder key), send `pay_001` as in scene 2.

From the dry run: the run ended `failed` in 88 ms, 292 tokens used.

```text
run error: {"code": "ai_output_invalid", "message": "reply failed output_schema after one repair (not JSON)", "node_id": "classify"}
call 1: raw_text "[alpha:alpha-small] Regarding You are a support ticket classifier for an electronics store. Classify the: cache what repeats, stream what is long, and meter everything you pay for."
        validation_errors ["reply is not JSON: Unexpected token 'a', \"[alpha:alph\"... is not valid JSON"], tokens {prompt: 91, completion: 27}
call 2: raw_text "[alpha:alpha-small] Regarding Your reply did not validate against the schema: - reply is not: cache what repeats, stream what is long, and meter everything you pay for."
        validation_errors ["reply is not JSON: Unexpected token 'a', \"[alpha:alph\"... is not valid JSON"], tokens {prompt: 147, completion: 27}
```

Call 2's prompt is the repair message with call 1's errors appended (D-007). If the real model repairs a bad first reply during scenes 2 and 3, show that trace instead, because it is the "repaired on retry" case. Switch back to the real model afterwards with the override from setup step 2.

## Fallback when the real model fails

The demo can't depend on a provider being up on recording day.

- **Before recording:** record a clean take of scenes 2, 3, 8 and 9 with `AI_PROVIDER=direct` as soon as they work, and keep it. The outputs above are the reference for that take: if a live take differs, compare it with them on screen rather than retaking until it matches.
- **If the model fails live:** switch to the pre-recorded take for those scenes, then show the offline proof: the adversarial and e2e tests on `FakeAiProvider` (`pnpm test`, filtered to the triage tests) going green, with the trace of the `injection_echo` case.
- **If a mock fails:** `docker compose up -d mock-world` or `mock-llm`; steps in `retry_wait` continue by themselves, and the worker needs no restart with the loopback forwarder (D-016, [RUNBOOK.md](RUNBOOK.md#mock-world-down)). A mock world restart empties its ledger, so redo the duplication scenes after one.
- Say on camera which scenes are live and which are recorded.

## Keyboard pass

The console part of the demo is done once with the keyboard only before recording: tab to every action, approve and reject without a mouse, and check that focus is visible and never hidden (SAD 5.6). `apps/console/test/component/console-flow.test.tsx` walks the same path keyboard-only against a fake api on every test run; this pass is the check in a real browser. Run on 2026-11-27 in headless Chromium against the real api on compose at `100f798`, with two `wf_expense_approval` runs parked at `finance_gate`. Only the keyboard was used: Tab to the token field, type the token, Enter, Tab to the Approvals nav link, Enter, Tab to the first Approve, Enter, Tab to the next row's Reject, Space. The approved run ended `succeeded` and the rejected one `cancelled`, with no CSP violation and no console error. A real screen reader wasn't available, so the last box waits for the rehearsal.

- [x] Tab reaches the nav, every table link, approve and reject, in reading order (workflows page: Workflows, Runs, Approvals, Forget token, then each workflow and its runs link). Step buttons and cancel weren't walked: they sit on run detail, reached from the runs list.
- [x] Enter approved and Space rejected. After the approve, focus landed on the next row's Approve; after the last reject, with no rows left, it went to the "Pending approvals" heading.
- [x] Every focused control had a 3 px solid outline, and each sat below the header (lowest `top` 16 px, on the header's own Forget token button).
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

The script and its stub data are kept with the console lane's local backups, not in the repo, because they need the preinstalled Playwright, which the repo doesn't depend on (D-155). The keyboard pass above repeats the CSP part against the real api.

The same pass was run against the real api on 2026-11-27, after T-API-09 landed. The api served the build under `/console/` with the policy header. It used a migrated and seeded database and a running worker, with three `wf_expense_approval` runs triggered with the `pay_101` body shape. Results:

- There were no `securitypolicyviolation` events.
- axe found no violations on the token page, workflows, workflow detail, run detail (a waiting run and a failed run, step 1 opened) or approvals.
- No target was under 24 px, and the focus ring was visible on every control.
- An approve clicked under the policy went through.

The runs page first failed because `GET /runs` wasn't served yet. It was re-checked once the run history route landed: the runs list for `wf_expense_approval` was also clean, with no violations and no errors.

On every `pnpm test`, `apps/console/test/unit/styles.test.ts` checks `tokens.css`, `global.css` and the button variants for these:

- every contrast pair and status chip in brand direction C's tables, in light and dark (REQ-240)
- the 24 px floor and the display rule that makes it apply to links
- the focus ring
- the pressed step style
- no sticky or fixed elements

`build.test.ts` checks the built `index.html` and assets for inline script, style, handlers, `data:` URIs and off-origin URLs.
