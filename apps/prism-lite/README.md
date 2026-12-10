<!-- doc: vetted 2026-12-08 -->
# Prism-lite

Prism-lite is an OpenAI-compatible LLM gateway. Callers send `POST /v1/chat/completions` with a virtual key; the gateway checks the key, holds money against its budget and a slot against its rate limit, routes the call along an alias's chain of providers with failover, settles what the call really cost, and logs it. In Relay it is the AI gateway behind the worker's `RELAY_AI_GATEWAY` flag ([ADR-0006](../../docs/adr/0006-ai-gateway.md)). On its own it is the Prism showcase: a gateway, two mock providers and a database, with no Relay service.

This page is the entry point for the Prism brief. The full design is in [addons.md section 3](../../docs/architecture/addons.md#3-prism-lite-gateway-req-120), the operating steps are in the [RUNBOOK](../../docs/RUNBOOK.md#prism-showcase-stack), and the last measured run is [prism-verification.md](../../docs/showcases/prism-verification.md).

## Setup

1. Set `PRISM_GATEWAY_PASSWORD` (16+ letters and digits), `PRISM_DEMO_KEY` (32+ characters) and `PRISM_ADMIN_TOKEN` (32+ characters) in `.env` or your shell. `openssl rand -hex 16` and `openssl rand -hex 24` are fine.
2. Start the stack: `docker compose -f compose.prism.yaml up -d --build --wait`. Postgres creates the `prism_gateway` login, `prism-migrate` applies the migrations and loads the pack in `apps/prism-lite/data`, then the gateway starts on `127.0.0.1:8091` with the mocks on 9101 (alpha) and 9102 (beta).
3. Call it:
   ```bash
   curl -s 127.0.0.1:8091/v1/chat/completions -H "Authorization: Bearer prism-team-alpha" \
     -H 'Content-Type: application/json' \
     -d '{"model":"fast","messages":[{"role":"user","content":"Explain idempotency keys"}]}' -D -
   ```
4. Open the ops console at `http://127.0.0.1:8091/console` and paste the admin token.
5. Check it end to end with `pnpm prism:verify` from the repo root ([RUNBOOK](../../docs/RUNBOOK.md#prism-verification)).
6. Stop it with `docker compose -f compose.prism.yaml down` (`-v` drops the database).

To run the tests: `npx vitest run --project prism-lite:unit`, and with Docker up, `--project prism-lite:int` and `--project prism-lite:e2e`.

### Keys in the pack

| Key | Aliases | Limit | Budget a month | Shows |
|---|---|---|---|---|
| `prism-team-alpha` | `fast`, `smart`, so `auto` too | 60 a minute | 5 USD | streaming, routing, failover, cache |
| `prism-team-beta` | `fast` | 30 a minute | 1 USD | `smart` refused 403 `model_not_allowed` |
| `prism-team-throttled` | `fast` | 2 a minute | 1 USD | the third call in a minute is 429 |
| `prism-team-broke` | `fast` | 60 a minute | 0 | every call is 402 |
| `PRISM_DEMO_KEY` | `fast`, `smart` | `PRISM_DEMO_RPM` (60) | `PRISM_DEMO_BUDGET_MICROS` (5 USD) | a `relay` key: one pass, no streaming, no semantic cache, no `auto` |

The pack keys are `showcase` keys: same-target retries with backoff, streaming and the semantic cache are on for them. The `fast` chain is `alpha-small` then `beta-small`; `smart` is `alpha-large` then `beta-large`. Prices are in `data/model_pricing.json`, local and illustrative.

## API

| Route | Auth | Does |
|---|---|---|
| `POST /v1/chat/completions` | virtual key | Chat completion, plain or `stream: true` |
| `GET /health` | none | Liveness |
| `GET /admin/usage?from&to&group_by=key\|model\|provider` | admin token | Calls, errors, cache hits, fallbacks, tokens, cost and settled charge per group, with totals (REQ-530) |
| `GET /admin/requests` | admin token | The request log, newest first (REQ-529) |
| `GET /admin/capture`, `PUT /admin/capture`, `GET /admin/requests/{id}/content` | admin token | Opt-in prompt capture for debugging |
| `GET /console`, `GET /console/app.js` | admin token in the page | The ops console, outside the production profile only (REQ-531) |
| `/admin/workspaces/{id}/connections`, `/routes`, `/run-key` | admin token | Relay's per-workspace provider keys, routes and run keys (G8); Relay's api calls these, never a browser |

The admin routes exist only when `PRISM_ADMIN_TOKEN` is set. The `/admin/workspaces/…` routes also need `PRISM_PROVIDER_CONNECTIONS=true` under `RELAY_PROFILE=production`, so the showcase stack doesn't serve them.

**Request headers.** `x-prism-timeout-ms` caps the whole call; `x-prism-cache: allow` opts a temperature-0 call into the exact-match cache (never a call marked `x-relay-call-phase: repair`), and `x-prism-cache-scope` keeps entries apart per tenant under one key; `x-prism-route-version` pins a workspace route version; `idempotency-key` and `x-relay-call-phase` are Relay's step key and attempt kind, used for answer replay and the log, never to dedupe; `x-relay-trace-id` and `traceparent` land in the log.

**Bring your own key** (REQ-653, D-1970). With `PRISM_BYOK_KEY` and `PRISM_BYOK_ALLOWLIST` set, under production only, the migrate step seeds a `byok` key. A call on it sends the caller's own provider key in `x-prism-provider-key` and names `provider/model` from the allowlist (the provider connections' format); it goes to that provider once with that key. The key is used for that call only: it is not stored, cached against, captured or logged, and the call can't stream. Any other key sending the header gets 400.

**Response headers** on every 200: `x-prism-provider`, `x-prism-fallback`, `x-prism-cost-usd` and `x-prism-cache` (`hit` or `miss`). Also `x-prism-route-reason` after an `auto` decision, `x-prism-route-version` on a workspace route and `x-prism-replay: true` on a replayed answer. A stream's `x-prism-cost-usd` is the hold; the charge comes in the closing `prism.usage` event.

### Errors

Every refusal from the chat route is `{"error": {"code", "type", "message"}}`, with `type` the OpenAI-style class so an OpenAI client can branch on it (D-236, REQ-529). The table lists every code it answers with. The admin routes answer `{"error": {"code", "message"}}` without a `type`, with codes of their own, such as `unauthorized` 401 for a wrong admin token, `invalid_request` 400, `not_found` 404, `internal` 500, and on the workspace routes `route_cache_zero_retention` (400, a route that requires zero retention asking for the cache), `route_version_conflict`, `run_key_taken` or a limit such as `route_limit` (409).

| Code | Status | Type | When | Relay retries |
|---|---|---|---|---|
| `invalid_request` | 400 | `invalid_request_error` | Body or header fails validation; the message names fields, never values | no |
| `invalid_api_key` | 401 | `authentication_error` | Unknown or disabled key | no |
| `budget_exhausted` | 402 | `insufficient_quota` | The hold doesn't fit in the month's budget | no |
| `model_not_allowed` | 403 | `permission_error` | Alias not on the key's list; `auto` from a key that isn't a showcase key or doesn't list both `fast` and `smart` (or `auto`); or an `auto` pick the key doesn't allow | no |
| `rate_limited` | 429 | `rate_limit_error` | Key over its per-minute limit, with `Retry-After` | yes, with backoff |
| `upstream_rejected` | 422 | `invalid_request_error` | A provider refused the request itself (a 4xx other than 408 and 429) | no |
| `upstream_rate_limited` | 429 | `rate_limit_error` | Every target in the chain was rate limited | yes |
| `upstream_unavailable` | 502 | `server_error` | Every target failed with a 5xx or an unusable answer | yes |
| `upstream_timeout` | 504 | `server_error` | Every target timed out | yes |
| `deadline_exceeded` | 504 | `server_error` | The caller's `x-prism-timeout-ms` ran out | yes |
| `request_too_large` | 413 | `invalid_request_error` | Body over the size limit | no |
| `not_found` | 404 | `not_found_error` | Unknown route | no |
| `internal` | 500 | `server_error` | A bug or a database failure; logged with the request id | yes |

A stream that breaks after its first event can't fail over any more; it ends with an error event and is logged with the upstream code or `client_closed`.

## Architecture

```mermaid
flowchart LR
  caller[Relay worker or any OpenAI client] -->|Bearer virtual key| route[chat route]
  route --> ctl[chat controller<br/>Zod body, headers]
  ctl --> gw[gateway service]
  gw --> keys[(keys)]
  gw --> meter[meter: rate slot + budget hold<br/>one transaction]
  gw --> cache[exact cache, answer replay,<br/>semantic cache]
  gw --> router[alias chain or auto router]
  router -->|attempt, failover| alpha[provider alpha]
  router -->|failover| beta[provider beta]
  gw --> settle[settle charge + request log]
  sweeper[sweeper every 30 s] --> meter
  admin[admin routes + ops console] --> log[(request log, usage)]
```

The code follows Relay's layering: `routes` (Fastify shell) call `controllers` (parse and shape), which call `services` (the gateway, caches, sweeper), which call `repositories` (SQL) and `clients` (upstream HTTP, the embedder) through the ports in `domain/ports.ts`. `domain` holds pure code shared by all of them: the ports, errors, prices, aliases, the router, the eval scoring. Everything lives in its own `prism` schema with its own migrations, and the gateway connects as its own `prism_gateway` login with a 10-connection limit.

One call, in order:

1. The controller validates the body (only the fields the hold can price; anything else is a 400) and the headers.
2. The key is looked up by hash. `auto` is resolved to `fast` or `smart` here.
3. The exact-match cache and answer replay are checked; a hit spends nothing.
4. The meter admits the call in one transaction: the rate row for this minute, then a guarded `UPDATE … RETURNING` that adds the hold (prompt tokens plus `max_tokens` at list price) only while spent plus held stays inside the budget, then the reservation row with its expiry.
5. The semantic cache is looked up after admission, so a hit still counts against the rate limit; its hold settles at 0.
6. The chain is walked: each attempt has its own timeout inside the caller's deadline, a showcase key retries a target with full-jitter backoff, and a 429, 5xx or timeout fails over to the next target.
7. The answer's usage is priced, the hold is settled at that cost (capped at the hold), the log row is written, and the answer goes back with its headers.

## Routing and failover

Aliases name chains, not models. A `relay` key makes one pass over its chain and never retries a target, because Relay owns retries and two layers of retries multiply calls (REQ-128): with Relay's default `HTTP_MAX_RETRIES=5`, one step makes at most 24 upstream calls across its attempts and its repair, not dozens. A showcase key with `max_retries` N tries each target up to 1 + N times on a retryable failure, waiting a uniform random time up to `min(PRISM_RETRY_CAP_MS, PRISM_RETRY_BASE_MS × 2^n)` before retry n, and skips a wait that would leave less than `PRISM_MIN_ATTEMPT_MS` of the deadline (REQ-522, D-1120). A provider's own 4xx stops the pass, because the next target would refuse it too. A stream fails over only before its first event (D-1130).

`model: "auto"` scores the latest user turn with a logistic model over nine hand-written features (length, the ask's length, how much is pasted material, reasoning, mechanical-task, code, maths, constraint and question cues) and picks `smart` at or above the fitted threshold (REQ-527, D-1100). The reply carries the reason, for example `x-prism-route-reason: smart score=0.91 drivers=reasoning_terms:high,code:high`. `pnpm prism:fit:routing` refits the weights on `data/routing/train.jsonl`; `pnpm prism:eval:routing` scores the router against a length-only baseline on the held-out set (REQ-528, D-1101).

## Caching and its scope

There are three caches, and none crosses virtual keys.

| Cache | On when | Keyed by | A hit |
|---|---|---|---|
| Exact match (REQ-280, D-593) | `PRISM_CACHE_TTL_SECONDS` > 0 and the call sends `x-prism-cache: allow` at temperature 0. On a workspace route the version must have `cache: true` (never with `requires.zeroRetention`, D-1893), and an answer is kept only if it finished with `stop` and, from a run key or under a `response_format`, parses as JSON (D-1892) | SHA-256 of key id, alias (with the version on a workspace route), `max_tokens` and the sorted body | costs 0, spends no hold or rate slot; the stored `usage` tokens are still logged, at cost 0 |
| Answer replay (REQ-570, D-1545) | `PRISM_ANSWER_REPLAY=true` and the call carries Relay's step key and call phase | key id, workspace, step key, phase, alias, `max_tokens` and body | returns the step's earlier answer with `x-prism-replay: true`, so a retried step isn't paid twice |
| Semantic (REQ-524, D-1723, D-1724) | `PRISM_EMBEDDER=onnx`, a TTL and `PRISM_SEMANTIC_CACHE_THRESHOLD`; showcase keys only, temperature 0 | the key, plus a scope hash over the alias, `max_tokens`, every parameter and every message before the last | the closest of the scope's newest `PRISM_SEMANTIC_CACHE_CANDIDATES` entries at or above the threshold, by cosine similarity of the last user message |

The semantic scope is strict on purpose: the same question after a different conversation, under different parameters or a different alias is never a hit, only a paraphrase of the last user turn is. Entries hold the vector and the answer, not the prompt text. A streamed hit is replayed as one chunk, a usage event at cost 0 and `[DONE]`. Relay keys never use the semantic cache: a repair call differs from the first mostly by the appended validation errors, so a near match could hand back the very answer the repair is meant to replace.

The threshold is never set by hand. `pnpm prism:eval:cache` picks the lowest threshold with no false hit on the calibration split of the hashed paraphrase set and reports hits and false hits on the held-out split at it (REQ-526, D-1725). Until it has run on the real model, the semantic cache stays off.

## Design decisions

| Decision | Why |
|---|---|
| Own app, schema, migrations, login and `PRISM_` env (D-235) | The gateway can be dropped without touching Relay, and its SQL can't share Relay's pool or role |
| Money in integer micro-dollars, admitted in one guarded `UPDATE` (D-237) | Parallel calls against one key serialise on its row, so none passes the check on a stale value (the integration tests run 50 at once); floats would drift |
| An expired hold costs 0 (D-237) | A holder that died leaves the outcome unknown; the sweeper frees the money rather than guessing |
| Key errors are permanent 4xx, a rate limit is a 429 with `Retry-After` (D-236) | Relay's existing error classes then retry exactly the calls worth retrying |
| Relay keys make one pass; only showcase keys retry (REQ-128, D-1120) | Retries at two layers multiply cost and duplicate side effects |
| Never dedupe on `Idempotency-Key` | Relay's repair call reuses the step key with a different body |
| A stream is settled once, when it ends, and is charged for what streamed (D-1131) | A client that leaves mid-stream has still used the tokens |
| The log records the charge beside the cost (D-1170) | Usage totals reconcile with budgets: per key and month, settled charges equal spent |
| `auto` is a fitted logistic model over hand-written features (D-1100) | Explainable per call, cheap, and measurable against a baseline; no model call to route a model call |
| Semantic cache scans a scope's newest entries in the gateway, no vector index (D-1723) | A scope is small and per key; a pgvector index would add an extension for no gain at this size |
| MiniLM on `onnxruntime-node`, pinned by hash, in the image only on request (D-1722) | No network call per prompt, and a changed model can't silently move the threshold |
| Showcase stack is its own Compose project (D-1011) | It runs beside the graded stack and never changes it |
| Ops console is a static page on the admin token with a strict CSP (D-1186) | No build step, no third-party script, nothing stored in the browser |
| Verification runs from outside the gateway (D-1726) | It proves what a caller sees and reconciles against the totals the console shows |

## Known limits

- The semantic cache is built but off: it needs the MiniLM model in the image and a threshold from the paraphrase eval run on it. The fixture and fake embedders can't separate the paraphrase set, so the cache eval and the cache row of the verification run are pending until the model is published.
- The gateway has no OpenTelemetry spans of its own. It logs `trace_id` and `otel_trace_id` per request, so a trace can be joined by id, but there is no gateway span in Jaeger.
- The rate limit is per calendar minute, so up to twice the limit can pass across a minute boundary.
- Embedding a prompt runs on the event loop. Each lookup logs `lookup_ms`; it is fine at MiniLM's size on short prompts, and a worker thread is the fix if it grows.
- Keys can't be minted or edited through the admin API yet; they come from the pack, the demo key and Relay's run keys.
- The ops console has no tour panel or chaos buttons; the demo uses `curl` against the mocks' `/admin/config`.
- The Helm chart doesn't deploy the gateway; production runs it beside the chart from the same image.
- Latency in the verification run is measured on mock providers, so it is the gateway's overhead, not a real model's.
- Prices are local and illustrative.

## Demo segment (60 to 90 s)

Recorded on the showcase stack from Setup, with the ops console open beside a terminal. Before recording: `export K=prism-team-alpha`, `export H='Content-Type: application/json'`, and load the console with the admin token. Each beat is one command and one thing to point at.

| # | Beat | Time | Show |
|---|---|---|---|
| 1 | Streaming | 10 s | Tokens arrive as events, then `prism.usage` with the real cost and `[DONE]` |
| 2 | `auto` routing | 15 s | Two prompts, two aliases, the `x-prism-route-reason` header explaining each |
| 3 | Budget rejection | 8 s | 402 `budget_exhausted` from the zero-budget key |
| 4 | Rate limit | 10 s | Two calls pass, the third is 429 with `Retry-After` |
| 5 | Paraphrase cache hit | 15 s | A reworded question answered from cache at cost 0 |
| 6 | Live failover | 20 s | Alpha down, the call still answers from beta, and the console shows the fallback |

```bash
# 1. Streaming
curl -sN 127.0.0.1:8091/v1/chat/completions -H "Authorization: Bearer $K" -H "$H" \
  -d '{"model":"fast","stream":true,"messages":[{"role":"user","content":"Explain retries"}]}'

# 2. auto routing: a one-liner goes fast, a reasoning task goes smart
for q in 'Translate "good morning" to French' \
         'Compare two designs for exactly-once delivery and argue which fails safer under a crash'; do
  curl -s -o /dev/null -D - 127.0.0.1:8091/v1/chat/completions -H "Authorization: Bearer $K" -H "$H" \
    -d "$(jq -n --arg q "$q" '{model:"auto",messages:[{role:"user",content:$q}]}')" | grep -i '^x-prism-route-reason'
done

# 3. Budget rejection
curl -s 127.0.0.1:8091/v1/chat/completions -H 'Authorization: Bearer prism-team-broke' -H "$H" \
  -d '{"model":"fast","messages":[{"role":"user","content":"hi"}]}'

# 4. Rate limit: 2 a minute, so the third is refused
for i in 1 2 3; do curl -s -o /dev/null -w '%{http_code}\n' 127.0.0.1:8091/v1/chat/completions \
  -H 'Authorization: Bearer prism-team-throttled' -H "$H" \
  -d '{"model":"fast","messages":[{"role":"user","content":"hi"}]}'; done

# 5. Paraphrase cache hit (needs the model build and threshold; see Known limits)
for q in 'How do I reset my password?' 'What are the steps to reset my password?'; do
  curl -s -o /dev/null -D - 127.0.0.1:8091/v1/chat/completions -H "Authorization: Bearer $K" -H "$H" \
    -d "$(jq -n --arg q "$q" '{model:"fast",temperature:0,messages:[{role:"user",content:$q}]}')" \
    | grep -iE '^x-prism-(cache|cost-usd)'
done

# 6. Live failover: take alpha down, call, press Load in the console, bring alpha back
curl -s -X POST 127.0.0.1:9101/admin/config -d '{"mode":"down"}'
curl -s -o /dev/null -D - 127.0.0.1:8091/v1/chat/completions -H "Authorization: Bearer $K" -H "$H" \
  -d '{"model":"fast","messages":[{"role":"user","content":"Explain failover"}]}' | grep -iE '^x-prism-(provider|fallback)'
curl -s -X POST 127.0.0.1:9101/admin/config -d '{"mode":"ok"}'
```

Expected: beat 2 prints a `fast` reason, then a `smart` one; beat 3 is `{"error":{"code":"budget_exhausted",…}}`; beat 4 prints `200`, `200`, `429` (the limit is per calendar minute, so start it just after a minute turns, and wait a minute before a retake); beat 5 prints `x-prism-cache: miss` then `x-prism-cache: hit` with `x-prism-cost-usd: 0.000000`; beat 6 prints `x-prism-provider: beta` and `x-prism-fallback: true`, and the console's recent requests show the row with fallback set.

Beat 5 needs the embedding model in the image and the cache turned on, with the threshold that `pnpm prism:eval:cache` picked on that model ([RUNBOOK](../../docs/RUNBOOK.md#prism-embedding-model)). Compose doesn't pass those variables through, so use an override file kept outside the repo, for example `~/prism-cache.yaml`:

```yaml
services:
  prism-lite:
    environment:
      PRISM_EMBEDDER: onnx
      PRISM_EMBED_VOCAB_SHA256: 07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3
      PRISM_CACHE_TTL_SECONDS: "3600"
      PRISM_SEMANTIC_CACHE_THRESHOLD: <threshold from the eval>
```

Build the image with the model under the name compose uses, then start without rebuilding:

```bash
docker build -f apps/prism-lite/Dockerfile --build-arg PRISM_MODEL=minilm-1 \
  -t relay-prism-showcase:local .
docker compose -f compose.prism.yaml -f ~/prism-cache.yaml up -d --no-build --wait
```

Until the model is published, record beats 1 to 4 and 6 and leave beat 5 out; the segment is then about 65 seconds.
