<!-- doc: vetted 2026-12-05 -->
# Support chat gateway

A worked example of putting Relay behind a chatbot (REQ-624). The chat widget never talks to Relay directly. A small gateway service sits between them:

```
chat widget ──POST /chat──▶ gateway.ts ──POST /hooks/wf_chat_intake──▶ Relay
                              │  normalize                                │ match_input routes on shape
                              │  discover the hook                        │ order → lookup, question → AI
                              │  forward, retry only when signed          ▼
                              └───────────────◀── 202 {run_id} ──   reply on #chat-<session_id>
```

## The two halves of deterministic routing

**The gateway normalizes.** `normalize()` in `gateway.ts` trims and caps the text, and pulls an order id (`ord_1234`) out of the prose into its own field. Relay then routes on fields, not on free text.

**The workflow routes on shape.** `workflow.json` (`wf_chat_intake`) starts with a `match_input` node (REQ-623):

| Input | Route | What runs |
|---|---|---|
| has `order_id` | `order` | `http_request` GET the order, then a chat reply with its status. No AI call. |
| has a non-empty `text` | `question` | the `ai` node answers, then a chat reply. This is the only branch that calls a model. |
| neither | `empty` (the default) | a chat reply asking for a question or an order id |

A `condition` on `{{nodes.shape.output.route}}` picks each branch. A missing field never fails a template, because each branch only reads fields its route guarantees.

## What the workflow declares

`usage` (REQ-620) says when to use the workflow, the exact input it accepts and two examples. Publish checks every example against `input_schema`. `GET /catalog/workflows` (REQ-621) returns all of it, so the gateway finds the hook path from discovery instead of hard-coding it. It looks the path up on its first message, and again on the next message if that lookup failed.

With `RELAY_WORKFLOW_USAGE` on, `/hooks/wf_chat_intake` refuses a body that doesn't match `input_schema` with 422 `input_invalid` (REQ-622), before any run exists. The gateway turns that into a 400 for the widget and never retries it.

## Retries

A lost answer from `/hooks` might mean a run already started. With `RELAY_CHAT_SIGNING_SECRET` unset, the gateway makes one attempt and reports a 502 when it fails.

With it set, the gateway signs every attempt with the same `webhook-id` and makes up to three attempts, retrying after a timeout, a connection error, 429 or 5xx. That is safe only when the trigger has `signing_secret` and `"dedupe": true` (REQ-224): then a retry replays the first run (`Idempotent-Replayed: true`) instead of starting a second one. The gateway can't see the trigger's settings, so **set `RELAY_CHAT_SIGNING_SECRET` only after the trigger has both**. Signing needs `RELAY_SECRETS` on the api, and dedupe needs `RELAY_TRIGGER_IDEMPOTENCY` (on by default in production), with the key stored by `PUT /secrets/{name}` (see [the runbook](../../docs/RUNBOOK.md#signed-webhooks)). The shipped `workflow.json` is unsigned.

## Run it

`compose.yaml`'s api and worker don't pass `RELAY_EXT_CATALOG` (their settings stay pinned to the graded release), so run those two from source against the compose stack's database and mock world. `.env.example`'s URLs already point at localhost. Start the worker before the api, so no run lands on a worker without the extension:

```bash
docker compose stop api worker
set -a; . ./.env; set +a
# Production turns the shared demo token off (REQ-276); keep it on for this local try only.
export RELAY_PROFILE=production RELAY_EXT_CATALOG=true RELAY_DEMO_TOKEN_DISABLED=false
pnpm --filter @relay/worker dev    # terminal 1: wait until it logs that it started
pnpm --filter @relay/api dev       # terminal 2, after the same .env load and exports
```

Anywhere else, leave the demo token off and give the commands below an API key with `workflows:read` and `workflows:write` ([API keys without the demo token](../../docs/RUNBOOK.md#api-keys-without-the-demo-token)).

The order lookup and the chat replies go to the mock world (orders `ord_2001` to `ord_2003` are seeded). The stack's mock model answers in plain text, so on compose the question route ends `failed` with `ai_output_invalid`. To try that route, point the worker's `AI_BASE_URL` at a model that can return JSON. Then publish the workflow:

```bash
curl -s -X POST localhost:8080/workflows -H "Authorization: Bearer $RELAY_DEMO_TOKEN" \
  -H 'content-type: application/json' -d @examples/chat-gateway/workflow.json
curl -s -X POST localhost:8080/workflows/wf_chat_intake/publish -H "Authorization: Bearer $RELAY_DEMO_TOKEN"
```

Start the gateway. `RELAY_CHAT_HOOK_SECRET` must match the trigger's `secret`, which is a placeholder in `workflow.json`: change both before you use it anywhere real, and keep real secrets out of your shell history.

```bash
RELAY_DEMO_TOKEN=... RELAY_CHAT_HOOK_SECRET=chat-intake-hook-secret-change-me \
  node --conditions=@relay/source --import tsx examples/chat-gateway/run.ts
```

Then send a message:

```bash
curl -s -X POST localhost:8090/chat -H 'content-type: application/json' \
  -d '{"session_id":"s_1","text":"where is ord_2001?"}'
```

| Env | Default | What it is |
|---|---|---|
| `RELAY_URL` | `http://localhost:8080` | Relay's api |
| `RELAY_DEMO_TOKEN` | required | a token or API key with `workflows:read`, for discovery |
| `RELAY_CHAT_WORKFLOW` | `wf_chat_intake` | the workflow to forward to |
| `RELAY_CHAT_HOOK_SECRET` | required | the trigger's `X-Relay-Secret` |
| `RELAY_CHAT_SIGNING_SECRET` | unset | the trigger's signing key (`whsec_...`). Signs and retries every send, so set it only when the trigger also has `"dedupe": true` |
| `GATEWAY_PORT` | `8090` | where the widget posts |

[Integrating with Relay](../../docs/integrations.md) has the general pattern behind this example.

## Tests

- `test/unit/examples/chat-gateway.test.ts` covers normalizing, a signature Relay verifies, discovery paging, no retry on 422, a retry with the same `webhook-id` when signed, and no retry when unsigned.
- `test/e2e/chat-gateway.e2e.test.ts` runs the whole path: the gateway, the api and the worker under the production profile, the pack's mock world, and a stub model. It checks all three routes, that only the question route calls the model, and that an off-schema body is refused.
