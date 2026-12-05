<!-- doc: vetted 2026-12-05 -->
# Contact form webhook

A website contact form that starts a Relay workflow (REQ-625). It is the simplest integration: no extension node, no model, and no custom code in Relay. The input check does the validating, and a `condition` does the routing.

```
browser ──POST /contact──▶ your server ──POST /hooks/wf_contact_form──▶ Relay
                           adds X-Relay-Secret                          422 if the fields are wrong
                                                                        topic billing → #billing
                                                                        otherwise    → #support
                                                                        then an email to the sender
```

## Why the form posts to your server

The hook's `X-Relay-Secret` is its credential. A form that posts straight to `/hooks/wf_contact_form` would have to ship the secret to every visitor's browser. Your server receives the form, adds the secret, and forwards the fields as JSON.

Your server is also where abuse is stopped. Every accepted submission starts a run and emails the address it names, so a bot could use the form to send mail to strangers. Rate-limit per IP and add a bot check, such as a CAPTCHA, before forwarding.

## What the workflow checks

`workflow.json` (`wf_contact_form`) declares `usage.input_schema`:

| Field | Rule |
|---|---|
| `name` | required, 1 to 100 characters |
| `email` | required, an email address |
| `topic` | required, one of `billing`, `order`, `other` |
| `message` | required, 1 to 4000 characters |
| anything else | refused |

A submission that breaks a rule gets 422 `input_invalid` naming the field, such as `trigger.body.email`, and no run starts (REQ-622). Show that to the visitor; don't retry it.

Because `topic` is required and limited to three values, `{{trigger.body.topic}}` is there when the run starts, and a plain string `condition` can route on it. That holds while `RELAY_WORKFLOW_USAGE` is on. If it is turned off later, the published version keeps serving without the check, so keep it on.

## Run it

Use the production profile: on the compose stack, set `RELAY_PROFILE=production` in `.env` and restart the worker, then the api. `RELAY_WORKFLOW_USAGE` is on by default there, and publish refuses a `usage` block without it. The chat messages and the email go to the mock world. Production turns the shared demo token off (REQ-276), so make an API key with `workflows:read` and `workflows:write` as [API keys without the demo token](../../docs/RUNBOOK.md#api-keys-without-the-demo-token) shows, and put it in `RELAY_API_KEY`.

```bash
curl -s -X POST localhost:8080/workflows -H "Authorization: Bearer $RELAY_API_KEY" \
  -H 'content-type: application/json' -d @examples/form-webhook/workflow.json
curl -s -X POST localhost:8080/workflows/wf_contact_form/publish -H "Authorization: Bearer $RELAY_API_KEY"
```

The trigger's `secret` in `workflow.json` is a placeholder. Change it before you use it anywhere real, and keep real secrets out of your shell history.

Then post what your server would forward:

```bash
curl -s -X POST localhost:8080/hooks/wf_contact_form \
  -H 'content-type: application/json' -H 'X-Relay-Secret: contact-form-hook-secret-change-me' \
  -d '{"name":"Ana Lima","email":"ana@example.com","topic":"billing","message":"I was charged twice."}'
```

A bad email gets the 422 instead:

```bash
curl -s -X POST localhost:8080/hooks/wf_contact_form \
  -H 'content-type: application/json' -H 'X-Relay-Secret: contact-form-hook-secret-change-me' \
  -d '{"name":"Ana","email":"not an address","topic":"billing","message":"hi"}'
```

`pnpm relay discover wf_contact_form` prints the same fields, examples and start path from the published version.

## Retries

This hook is not signed, so a timed-out request may or may not have started a run. Your server should make one attempt and report a failure. For safe retries, give the trigger a `signing_secret` with `"dedupe": true` and send the same `webhook-id` on every attempt. That needs `RELAY_SECRETS` (off by default, and it needs a KEK) and `RELAY_TRIGGER_IDEMPOTENCY` (on by default in production); [Integrating with Relay](../../docs/integrations.md#5-retry-without-starting-a-second-run) has the rules.

## Tests

`test/unit/examples/form-webhook.test.ts` validates the definition with the usage flag on and checks that it is refused with the flag off. It runs every example through the hook's input check. A bad email, an unknown topic, an empty message and an extra field are each refused with the field they name, and a missing field is refused.
