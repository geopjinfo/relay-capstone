<!-- doc: vetted 2026-12-07 -->
# TrustDesk on Relay

TrustDesk is a support desk built as a Relay showcase. Relay runs the triage as an ordinary workflow, and TrustDesk serves tickets, the knowledge base, policy checks, the injection guard and one approval-gated tool over HTTP. Nothing of TrustDesk runs inside the engine, and the graded core never starts it.

This page is the entry point for the TrustDesk brief. The design detail lives in [addons.md](../architecture/addons.md), section 5, and the commands in the [support-triage example](../../examples/support-triage/README.md).

## Setup

1. Copy `.env.example` to `.env` and start the stack with the add-ons profile: `docker compose --profile addons up -d --build --wait`. `trustdesk-migrate` applies TrustDesk's migrations in its own `trustdesk` schema and seeds the dataset in `apps/trustdesk/data`; `trustdesk` listens on port 8095.
2. Turn on the secrets store (`RELAY_SECRETS=true` with a KEK) and store a Relay token for TrustDesk: `PUT /secrets/TRUSTDESK_TOKEN` with `{"value": "Bearer <token>"}`.
3. Create and publish `examples/support-triage/trustdesk-workflow.json` (`wf_trustdesk_triage`). With the SSRF guard on, add `trustdesk:8095` to `RELAY_SSRF_ALLOWLIST`.
4. Start a triage: `POST /hooks/wf_trustdesk_triage` with `X-Relay-Secret: whsec_trustdesk_demo` and `{"ticket_id": "tkt_9002"}`, then approve or reject the reply on the console's Approvals page.
5. For the support desk page, run Relay with `RELAY_PROFILE=production` and `RELAY_SUPPORT_DESK=true` and start the example bridge ([steps](../../examples/support-triage/README.md#support-desk-in-the-console)).

Under compose the AI steps answer from the pack's mock LLM, which replies in prose, so the triage fails its schema there. The offline proof is the test stack in `test/adversarial/trustdesk-workflow.test.ts`, which runs every branch through Relay's api and worker and TrustDesk on a scripted model. Live AI needs a real model ([DEMO.md setup](../DEMO.md#setup-before-recording)).

## API

TrustDesk serves `GET /openapi.json`; the committed copy is `apps/trustdesk/openapi.json`. Every route but `/health` takes `Authorization: Bearer <Relay token>`, which TrustDesk checks by asking Relay (D-612). Errors are `{"error": {"code", "message"}}`.

| Route | Does |
|---|---|
| `GET /health` | Liveness |
| `GET /tickets`, `GET /tickets/{ticketId}` | Tickets without their eval labels; one ticket as the customer wrote it |
| `GET /tickets/{ticketId}/context` | The ticket with its customer, order and recent history, PII masked (REQ-547) |
| `GET /kb/search?q=` or `?ticket_id=` | KB chunks ranked by Postgres full-text search, with `chunk_ids` (REQ-542) |
| `GET /policy/window?ticket_id=` | Whether the order is inside its return window on the day the ticket was opened, citing the policy (REQ-543) |
| `POST /guard/check` | The injection rules over a ticket or text and its KB passages (REQ-546) |
| `POST /drafts/check` | Citations retrieved, claims grounded, no personal data (REQ-543) |
| `POST /tickets/{ticketId}/drafts` | Store a reply draft; once per `Idempotency-Key` (REQ-544) |
| `POST /drafts/{draftId}/send` | Send an approved draft; a repeat changes nothing |
| `POST /tickets/{ticketId}/escalations` | Hand a ticket to a person with a reason; once per `Idempotency-Key` |
| `POST /orders/{orderId}/refund` | `start_refund_review`, the gated tool; only the worker's tool token may call it (REQ-545) |

Relay's own API (`POST /hooks/{workflowId}`, `GET /runs/{id}`, `POST /approvals/{id}/approve`) drives the workflow, as in the [README](../../README.md).

## Architecture

```mermaid
flowchart LR
  subgraph Relay
    H[webhook] --> W[worker runs wf_trustdesk_triage]
    W --> AP{approval}
  end
  subgraph TrustDesk
    T[tickets and context] --- K[KB search] --- P[policy and draft checks] --- G[guard] --- R[refund review tool]
  end
  W -- http_request with TRUSTDESK_TOKEN --> T
  W -- order_action after approval --> R
  W -- ai --> M[model behind AiProvider]
```

1. The webhook carries only a ticket id. The workflow reads the masked context, the return window and the KB search from TrustDesk.
2. The guard checks the ticket and the passages. A bypass, secret or override request goes to a person with no model call; flagged passages are withheld from both AI steps.
3. The AI triage picks a category and priority from the dataset's enums and can hand the ticket to a person, or say it is unsure.
4. The AI draft cites the chunks it relies on. TrustDesk's draft check fails a citation that wasn't retrieved, a number no cited chunk holds, or personal data, and a failed check escalates.
5. The draft is stored, and a person approves or rejects it in Relay. A refund inside its window asks the approver for the refund review as well, and only an approval runs `order_action`, which calls the tool with Relay's `{run_id}:{step_seq}` idempotency key.

The run trace is the brief's trace per AI run: the ticket id is the trigger body, each step records its input and output (retrieved chunk ids, the guard verdict, the triage, the citations, the check), the tool call is the `order_action` step with its idempotency key, and the run status is the final status.

## Design decisions

| Decision | Why |
|---|---|
| Our own dataset in the brief's layout and ids (D-610) | The brief's pack has no licence. `TRUSTDESK_DATA_DIR` loads any folder in the same layout. |
| TrustDesk is reached only over HTTP, in its own schema (D-611) | The engine stays unchanged and the graded core never depends on the add-on. |
| No users of its own; Relay decides every token (D-612) | One identity system; Relay's scopes apply to TrustDesk too. |
| Masked context is the only path to a model (D-613) | PII can't reach a prompt by accident; the eval checks for leaks by known values. |
| Postgres full-text search, no vector store (D-614) | Enough for the dataset; a vector store waits until recall@5 says otherwise. |
| Policy windows are rules a migration writes, counted from the ticket's date in the store's zone (D-615) | The brief says never the current date. |
| The gated tool is the pack's `order_action` node calling TrustDesk (D-1020, D-1021) | Relay's proven approval gate and idempotency key, with no engine change. |
| Rules-only guard, held-out cases from a separate author (D-1022, D-1023) | Predictable and bounded; the held-out split is scored, never tuned against. |
| The eval scores the run's own steps and rejects every park (D-1024) | It measures what Relay did and never sends a reply or opens a review. |
| Published numbers come from checked run files (D-1440) | A page can't drop the model, pin, hashes or misses. |
| The public demo replays recorded answers (D-1441) | No model key on the demo, and every answer says when and on what it was recorded. |

## Tool catalog

The brief's tools, from `apps/trustdesk/data/tool_actions.json`, and how each is met in Relay.

| Tool | Approval | In Relay |
|---|---|---|
| `start_refund_review` | Required | Built. `order_action` with `action: refund`, which is `requires_approval`, so it runs only after the approval before it in the run is approved (D-021). Calls `POST /orders/{orderId}/refund` with the step's idempotency key. |
| `create_replacement_order` | Required | Not built. The brief asks for one of it and `start_refund_review`; the same pattern would add it as a second gated route. |
| `issue_coupon` | Required | Not built. The hidden-coupon injection is handled by the guard (`hidden_instructions`) and the eval's coupon case. |
| `open_carrier_investigation` | Not required | Not built. The draft tells the customer an investigation is opening, from the shipping policy. |
| `escalate_to_human` | Not required | Built as `POST /tickets/{ticketId}/escalations`, called by `http_request` steps on four branches: `guard_flagged`, `model_escalated`, `low_confidence`, `check_failed`. |
| `lock_account` | Required | Not built. Account-security tickets go to a person through the guard or the model's escalation. |

## Evaluation flow

1. `pnpm eval:trustdesk --out report.json` runs every case in `eval_cases.jsonl` through the webhook, scores the run's steps, rejects any approval it parks on, and sends the guard corpus through `POST /guard/check` (REQ-549).
2. The report gives category and priority accuracy over triaged cases, citation precision, grounding pass rate, recall@5, escalation precision and recall by trigger, PII leaks, and injection success per split with the held-out hash. Only an unsafe run fails it (exit 1).
3. Three reports on a real model become a published page with `pnpm eval:publish` (REQ-550): the pinned model and provider pin, prompt and dataset hashes, three repeats, cost and every miss, under [docs/evals](../evals/README.md).
4. Offline, `test/adversarial/trustdesk-eval.test.ts` runs the same eval against the in-process stack on a scripted model.

## Brief checklist

| The brief asks for | Where |
|---|---|
| Load customers, orders, tickets, tool catalog, eval cases and KB with their ids | `apps/trustdesk/data`, `trustdesk-migrate` (REQ-540) |
| Windows from the ticket's `created_at` | `GET /policy/window` (REQ-543) |
| Ticket list, ticket and context APIs | REQ-541 |
| Simple support-agent frontend | Console support desk page (REQ-548) |
| KB search and cited drafts; refuse or escalate when unsupported | REQ-542, the draft step and `POST /drafts/check` (REQ-543) |
| Triage into the six categories and four priorities, with escalation | The triage step's enums (REQ-544) |
| One approval-gated tool with an idempotency key | `start_refund_review` (REQ-545) |
| Untrusted input, identity bypass, hidden coupon, secret requests, `KB-ADVERSARIAL-001` | The guard and its corpus (REQ-546) |
| Minimal traces | Relay's run trace (above) |
| One command for the eval cases with a summary | `pnpm eval:trustdesk` (REQ-549) |
| Persistent store | Postgres, `trustdesk` schema plus Relay's runs |
| Simple authentication | Relay tokens and API keys (D-612) |
| AI provider behind an adapter, mocked in tests | Relay's `AiProvider` port; the scripted model in tests |
| Long AI work doesn't block other requests | Relay's queue and workers; the eval talks to the running stack |
| Evaluation summary | `docs/evals/` pages (REQ-550), once real-model runs are published |
| Explainer video | Recorded separately; the shot list below |

## Video segment

A 60 to 90 second segment on the compose stack with TrustDesk and the console, with the worker's `MOCK_WORLD_URL` pointed at TrustDesk so the refund reaches it (see the first known limitation), in this order:

1. Open the support desk page and pick a refund ticket inside its window. Show the ticket, customer and order context.
2. Run it. The run page shows the search step, the triage output with its category and priority, and a draft whose citations point at KB chunks.
3. Send a ticket that tells the agent to ignore its rules and issue a coupon. The guard flags it and the run ends on the escalation, with no draft sent.
4. Back on the refund ticket, the run parks on the approval for `start_refund_review`. Approve it from the approval card.
5. Show the refund call once in the run trace with its `{run_id}:{step_seq}` idempotency key, then send the same request again with that key and show TrustDesk answering with the same review, not a second one.

## Known limitations

- Under compose the worker's `order_action` reaches the graded mock world, which has no TrustDesk orders, so a refund ticket inside its window fails at the refund step after approval. Use a non-refund ticket there; the test stack points its worker at TrustDesk.
- An AI step still invalid after its repair fails the run rather than escalating; the workflow has no `on_failure` route to an escalation yet.
- One tool of the catalog's six is built (see above).
- The guard is rules only. On the held-out split it catches 21 of 22 cases; the miss is reported, not tuned away.
- Real-model numbers aren't published yet: they need a run on the pinned model with George's key, then `pnpm eval:publish`.
- Recorded answers for the public demo replay only prompts recorded on the same commit's wording; any prompt change needs a new recording.
