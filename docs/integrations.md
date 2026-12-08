<!-- doc: vetted 2026-12-05 -->
# Integrating with Relay

How another system starts Relay workflows: a chat backend, a website form, a script or a CI job. It covers finding the right workflow, sending it input it accepts, routing on the input's shape, and retrying safely.

Everything here needs the production profile (`RELAY_PROFILE=production`). Under the default `graded` profile none of these routes or fields exist.

## The pattern

```
caller ──▶ your backend ──▶ Relay
            normalize          /hooks/{id} or /workflows/{id}/trigger
            discover           input check (422 before any run)
            sign, retry        match_input or condition routes the run
```

Three rules hold for every integration:

1. **Never call a hook from a browser or a mobile app.** `X-Relay-Secret` is the hook's credential, and anything shipped to a client is public. Put a small backend in between.
2. **Send fields, not prose.** Your backend knows what it has: a session id, an order id, a form's dropdown value. Send each as its own field, so the workflow routes on data and only free text reaches a model.
3. **Let the workflow say what it takes.** Read the workflow's `usage` block through discovery instead of hard-coding a URL and a body shape.

## 1. Declare what a workflow takes

A definition can carry a `usage` block (REQ-620). Publishing one needs `RELAY_WORKFLOW_USAGE`, which is on by default in production.

```json
"usage": {
  "when_to_use": "A visitor submitted the website contact form. Not for chat messages or refunds.",
  "input_schema": {
    "type": "object",
    "required": ["email", "topic", "message"],
    "properties": {
      "email": { "type": "string", "format": "email" },
      "topic": { "enum": ["billing", "order", "other"] },
      "message": { "type": "string", "minLength": 1, "maxLength": 4000 }
    },
    "additionalProperties": false
  },
  "examples": [
    { "name": "billing", "input": { "email": "ana@example.com", "topic": "billing", "message": "Charged twice" } }
  ],
  "returns": "A message on #billing or #support."
}
```

- `when_to_use` is one paragraph: what the workflow is for, and what it is not for. A person or an agent choosing between workflows reads it.
- `input_schema` describes `trigger.body`. It is JSON Schema draft 2020-12, limited to a small set of keywords so that checking a body is always cheap:
  - `type`, `properties`, `required`, `additionalProperties`, `items`
  - `enum` and `const` of scalars
  - `format`: date, time, date-time, duration, email, hostname, ipv4, ipv6, uri, uuid
  - size and number limits, and `title`, `description` and `$comment`

  There is no `pattern`, `$ref`, `allOf`, `anyOf` or `oneOf`. The root must be `{"type": "object"}`. Each subschema has at most 16 levels, 100 properties and 100 enum values, and the whole schema is at most 8 KiB. Anything else is refused at publish. [D-360](../DECISIONS.md#d-360-workflow-usage-contract-lives-on-the-definition-behind-its-own-flag) explains each limit.
- Publish checks every example against `input_schema` and refuses the definition if one fails, so the examples are always correct.

## 2. Find the workflow

`GET /catalog/workflows` (REQ-621) lists published workflows as their serving versions define them, newest first. It needs a token or API key with `workflows:read`.

```bash
curl -s localhost:8080/catalog/workflows -H "Authorization: Bearer $RELAY_TOKEN"
```

The rows come under `workflows`. Each has `id`, `name`, `description`, `version`, `trigger.type`, `trigger.path` (where to start a run) and the `usage` block or null. Three more fields help decide whether to call it unattended: `needs_approval` (a run can wait for a person), `side_effects` (node types that change something outside Relay) and `ai_steps`. It never returns a secret or the node list. For the next page, pass `next_cursor` back as `?cursor=`.

From a terminal, the CLI does the same. It reads `RELAY_URL` and `RELAY_TOKEN`:

```bash
pnpm relay discover                    # every published workflow, with where to start it
pnpm relay discover wf_chat_intake     # when to use it, its input fields, examples and returns
```

A backend should look the path up on first use rather than hard-code it. Look it up again when discovery fails or the hook answers 404, so the backend follows the workflow.

## 3. Send input it accepts

While `RELAY_WORKFLOW_USAGE` is on, both `POST /hooks/{id}` and `POST /workflows/{id}/trigger` check the body against the serving version's `usage.input_schema` before any run exists (REQ-622). For the manual trigger, `trigger.body` is the `input` object you send.

```http
HTTP/1.1 422 Unprocessable Entity

{
  "error": {
    "code": "input_invalid",
    "message": "trigger.body.email must match format \"email\" (input_schema of version 3)",
    "details": [{ "code": "input_invalid", "path": "trigger.body.email", "message": "must match format \"email\"" }]
  }
}
```

- Only the first problem is reported. Its `path` names the field as a template would: `trigger.body.<field>`.
- Nothing is written: no run, no job, no step. A claimed `Idempotency-Key` or `webhook-id` is released, so the corrected request can reuse it.
- A 422 is the caller's fault. Show it to the user or log it, and never retry it unchanged.
- A workflow without `input_schema` accepts any JSON object, as before.

**Keep the flag on.** Publishing a `usage` block needs the flag. But if the flag is turned off later, versions already published keep serving without the check, and a template that relies on a required field can then fail mid-run. Keep `RELAY_WORKFLOW_USAGE` on wherever a workflow relies on `input_schema`.

## 4. Route on the input's shape

With the check on, every field that `required` names is in the body when the run starts, so a template can read it without failing the step. There are two ways to route.

**A `condition` on a required field.** When the backend sends a field that decides the route, such as a form's topic or a ticket's priority, compare it as a string. The [form webhook](../examples/form-webhook/workflow.json) does this with `{{trigger.body.topic}}`. No extension is needed.

**A `match_input` node on the shape** (REQ-623). When the route depends on which fields are present, a `match_input` node checks a value against an ordered list of cases. It outputs the first route whose schema the value matches:

```json
{
  "id": "shape",
  "type": "match_input",
  "params": {
    "value": "{{trigger.body}}",
    "routing": {
      "cases": [
        { "route": "order", "schema": { "type": "object", "required": ["order_id"] } },
        { "route": "question", "schema": { "type": "object", "required": ["text"], "properties": { "text": { "type": "string", "minLength": 1 } } } }
      ],
      "default": "empty"
    }
  },
  "next": "is_order"
}
```

The output is `{ "route": "order", "matched": true, "case_index": 0 }`. A `condition` on `{{nodes.shape.output.route}}` then picks the branch.

- Each case schema uses the same rules as `input_schema`.
- A workflow's `match_input` nodes list at most 20 cases in all.
- With no `default`, an input that matches no case fails the step with `no_route_matched`, which is never retried.

`match_input` is an extension node type, so the api and every worker need `RELAY_EXT_CATALOG=true`. Turn it on for every worker first, then the api: a run of a version that uses `match_input` fails as unrunnable on a worker without the extension instead of waiting for one (D-1150), and the api accepts such a version only while its own flag is on.

**Keep the model on its own branch.** Route first, then call `ai` only on the branch that has free text. An order lookup or an empty message never needs a model, and a route a schema decides is the same every time.

## 5. Retry without starting a second run

If a request times out, the run may already exist, and a blind retry can start a second one. Retry only when the retry is safe:

| Setup | Safe to retry? | How |
|---|---|---|
| Hook with `signing_secret` and `"dedupe": true` | Yes | Send the same `webhook-id` on every attempt; a repeat replays the first run with `Idempotent-Replayed: true`. Needs `RELAY_SECRETS` (off by default, and it needs a KEK) and `RELAY_TRIGGER_IDEMPOTENCY` (on by default in production). Store the signing key with `PUT /secrets/{name}` as [the runbook](RUNBOOK.md#signed-webhooks) describes. |
| `POST /workflows/{id}/trigger` with `Idempotency-Key` | Yes | Send the same key on every attempt. Needs `RELAY_TRIGGER_IDEMPOTENCY`. |
| Hook without dedupe, or a manual trigger without `Idempotency-Key` | No | Make one attempt. On a timeout, report the failure; don't guess. |

When a retry is safe:

- Retry on a timeout, a connection error, 429 or 5xx, with backoff. Don't retry any other 4xx.
- Send the same body, byte for byte, and the same `webhook-id` or `Idempotency-Key`, within 24 hours. A different body with the same id is refused with 422 `idempotency_key_reused`.
- Sign each signed retry again with a fresh `webhook-timestamp`. Relay refuses a timestamp more than 5 minutes off.

## 6. Re-run without repeating a send

A re-run is a new run with a new `run_id`, so every side-effect step sends a new `Idempotency-Key` (`{run_id}:{step_seq}`). A target that dedupes on the key can't tell a re-run's charge or message from a new one. The re-run preview marks each side effect "may repeat on a re-run" for this reason, and the console asks you to acknowledge it before it starts the re-run (REQ-482).

To make a send safe to repeat across runs, check before you send:

1. Give the effect a key of your own that stays the same across runs, such as the order id from the input (`{{trigger.body.order_id}}`), and send it in the body or a header the target stores.
2. Before the send, add an `http_request` GET that asks the target whether that key already has an effect (a refund for this order, a note on this ticket). The lookup must answer 2xx whether or not it finds one: any other status fails the step, and the run with it, before anything can branch. A search endpoint that returns a list or a count fits; a `GET /refunds/{id}` that answers 404 for "none" doesn't.
3. Add a `condition` on a field the lookup always returns, such as `{{nodes.lookup.output.body.count}}` equals `0`, so the send runs only when nothing was found. Templates are path lookups, and a path that doesn't resolve fails the step, so don't branch on a field that exists only when something was found.

`addCheckFirst` in `@relay/contract` builds steps 2 and 3 for you: give it the send's node id, the lookup's URL, the field and the comparison under which the send should run (such as `body.count` `equals` `0`), and it adds `<send>_lookup` and `<send>_check` in front of the send. Validate's lint `unprotected_send` lists every send whose badge isn't "Sent once" and has no such lookup in front of it. In the builder, that finding on a step carries a **Check before … sends** button that adds both steps with `body.count` `equals` `0` and selects the lookup, so you only fill in its URL and adjust the comparison. A run that fails on a checked-first send after it may have sent can still be recovered: the new run restarts at the lookup and asks again (ADR-0011).

Within one run, the step's own badge still applies: a "Sent once" step is safe to retry or resume after a crash, because the key doesn't change. Check-before-send covers the case the key can't: a second run.

## Examples

| Example | Shows |
|---|---|
| [Chat gateway](../examples/chat-gateway/README.md) | A chat backend that normalizes messages, discovers the hook, and signs and retries. `match_input` sends order ids to a lookup and only questions to the model |
| [Form webhook](../examples/form-webhook/README.md) | A website form posted from a server. The input check refuses bad submissions, and a `condition` routes on the topic field |
| [`relay` CLI](../apps/cli) | `discover` finds a workflow and shows its input (REQ-625, over REQ-621's route); `trigger` starts it from a script or CI job (REQ-228) |

## Checklist for a new integration

- [ ] The workflow has a `usage` block with `when_to_use`, an `input_schema` with `additionalProperties: false`, and at least one example
- [ ] `RELAY_WORKFLOW_USAGE` stays on wherever the workflow is served
- [ ] The caller posts from a backend, and `X-Relay-Secret` and any signing key live in that backend's secret store
- [ ] The backend sends separate fields, not one blob of text
- [ ] The hook path comes from discovery, not a constant
- [ ] A 422 `input_invalid` is shown or logged, and never retried
- [ ] Retries happen only with `dedupe` signing or an `Idempotency-Key`, with the same body and id
- [ ] Only the branch with free text calls a model
- [ ] A send that must never repeat across runs checks the target first (section 6)
