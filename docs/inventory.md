<!-- doc: vetted 2026-11-26 -->
# Starter pack inventory

Read from `airtribe-projects/relay-capstone` at `fe30f4a` (2026-07-04).

## Contents
| Path | What it is |
|---|---|
| `RELAY_PROBLEM_STATEMENT.md` | Must Have, Good To Have, Stretch, assessment weights (Must Have = 60%) |
| `docs/API_CONTRACT.md` | Fixed contract the smoke test drives, error shapes, cancel semantics |
| `docs/DATA_MODEL.md` | Entities and correctness rules (persist then ack, key scheme, crash window) |
| `docs/EVALUATION_GUIDE.md` | Smoke test, kill-and-resume drill, manual failure drill, NL eval |
| `docs/IMPLEMENTATION_GUIDE.md` | Build order, demo scenarios, FAQ |
| `data/node_catalog.json` | 3 triggers (`webhook`, `schedule`, `manual`), 7 node types |
| `data/seed_workflows.json` | `{ workflows: [...] }`, 4 seeds |
| `data/sample_payloads.jsonl` | Payloads with expected branches, includes `pay_inject_001/002` |
| `data/nl_eval.jsonl` | 15 NL compiler cases (12 buildable, 3 traps) |
| `scripts/mock_world.py` | Mock email/chat/orders/refunds/shipments, idempotency ledger, failure injection |
| `scripts/mock_provider.py` | OpenAI-compatible mock LLM, supports streaming |
| `scripts/smoke_test.py`, `duplication_check.py`, `validate_pack.py` | Verification |

All scripts are Python 3.9+ stdlib. No install step.

## Fixed contract (must match exactly)
- Definition shape: `id`, `name`, `trigger`, `entry`, `limits`, `nodes[]` with `next` or `on_true`/`on_false`.
- Routes: `GET /workflows`, `POST /workflows`, `POST /workflows/{id}/publish`, `POST /workflows/{id}/trigger`, `POST /hooks/{id}` (secret in `X-Relay-Secret`), `GET /runs/{id}`, `GET /approvals?status=pending`, `POST /approvals/{id}/approve`.
- Status set: `queued`, `running`, `waiting_approval`, `succeeded`, `failed`, `cancelled`.

## Seeds
| Id | Trigger | max_steps | Nodes | Used for |
|---|---|---|---|---|
| `wf_support_triage` | webhook `whsec_triage_501` | 50 | ai → condition → approval → order_action, notify × 2 | AI branching, injection |
| `wf_expense_approval` | webhook `whsec_expense_774` | 20 | condition → approval → notify, notify | $40 auto, $250 pauses |
| `wf_slow_fulfillment` | manual | 20 | notify → delay → http_request → notify | kill-and-resume drill |
| `wf_runaway` | manual | 12 | http_request → condition → delay (loop) → notify | step cap |

## Node catalog
| Type | Side effect | Needs approval | Notes |
|---|---|---|---|
| `http_request` | yes (non-GET) | no | method enum GET/POST/PUT/DELETE |
| `condition` | no | no | ops: equals, not_equals, greater_than, less_than, contains |
| `delay` | no | no | must survive restart |
| `notify` | yes | no | email → `/email/send`, chat → `/chat/message` |
| `ai` | no | no | `prompt`, `output_schema`; one retry then fail |
| `approval` | no | no | reject ends run `cancelled` |
| `order_action` | yes | **yes** | refund / replacement |

## Mock world
- Honours `Idempotency-Key`. A repeat returns the original response with `x-mockworld-replayed: true` and a ledger entry marked replayed. The dedupe-proxy fallback isn't needed.
- Admin: `GET /admin/ledger?since=N`, `POST /admin/reset`, `POST /admin/config` (`mode: down`, `fail_rate`, `latency_ms`).
- Business rules: refund above the order total is rejected. A second refund without replay returns 409.

## Where the pack differs from the earlier plan
| Earlier plan | Pack says | What we do |
|---|---|---|
| Webhook at `/webhooks/:workflowId` | `/hooks/{workflowId}` + `X-Relay-Secret` | Use the pack route |
| Terminal states `rejected`, `step_cap_exceeded` | Only `failed` and `cancelled` | D-009 |
| AI `on_invalid` branch | Retry once, then fail the step | D-007 |
| Key `{run_id}:{step_seq}` | `{run_id}:{node_id}`, add sequence for loops | D-004, keep step_seq |
| Cancel not planned | `POST /runs/{id}/cancel` with defined semantics | REQ-020 |
| Add-ons: TrustDesk, Prism-lite | NL compiler is the "highest-value" Good To Have | Open question for George |
| New `support_ticket_triage` workflow | `wf_support_triage` seed already exists | Build on the seed |
