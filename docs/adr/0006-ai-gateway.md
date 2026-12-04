<!-- doc: vetted 2026-12-04 -->
# ADR-0006: The AI gateway in production

- **Status:** Accepted
- **Date:** 2026-12-04

## Context

Prism-lite is on main as an add-on ([addons.md section 3](../architecture/addons.md#3-prism-lite-gateway-req-120), D-235 to D-237). It is an OpenAI-compatible gateway with hashed virtual keys, per-key monthly budgets reserved in micro-dollars, RPM limits, `fast` and `smart` aliases that fail over from one upstream to the next, an opt-in exact-match cache (REQ-280) and a request log. It runs as its own process (`apps/prism-lite`, image `relay-prism-lite`), stores everything in its own `prism` schema with its own migrations, and connects as its own `prism_gateway` login with a connection limit (REQ-597). Its upstreams and their one API key are fixed in env, and compose starts it only under `--profile addons`. The worker reaches it purely through config (`AI_PROVIDER=prism`, `AI_BASE_URL`, `AI_MODEL` as an alias, `AI_API_KEY` as a virtual key), and `OpenAiCompatibleProvider` doesn't change for it (D-010).

G8 turns it into a product feature: workspaces bring their own provider keys, and every AI step goes through the gateway for routing, fallback, budgets and usage. Three things had to be settled before any of REQ-411 to REQ-427 is built: where provider keys live, how the gateway is deployed and switched on, and how it stays out of the graded stack, whose behaviour is frozen at `v1.0-graded` (engine rule 11).

## Decision

**Only the gateway holds provider keys.** They are envelope-encrypted in the `prism` schema under the gateway's own data key, using the same envelope code as Relay's secrets store (REQ-223). The admin API is write-only for them: a key is never returned, and the console shows only its last 4 characters and a fingerprint. The worker never sees a provider key. It holds one gateway virtual key per workspace, kept in Relay's secrets store, so a leaked virtual key spends one workspace's budget and reaches nothing else (threat model B8).

**The console talks to one origin.** The Relay api proxies the gateway's admin calls behind its own `can()` checks, writes an `audit_events` row for each change (REQ-424) and keeps its strict CSP. The browser never calls the gateway.

**The workflow definition doesn't change.** An `ai` node still names an alias. Which route a node uses lives in the builder sidecar or the provider config (REQ-289, REQ-416), never in the pack definition shape. The run snapshot pins the route version at start, so a resumed or reclaimed run uses the same chain it started with.

**Relay keeps owning retries.** The gateway makes one pass over its chain per call (REQ-128) and never dedupes on the step key, because the repair call reuses `{run_id}:{step_seq}` with a different body. Failover inside a pass is not a retry, so it never creates a duplicate step.

**Deployment.** The gateway is its own service: its own image, process, port (8090), schema, migrations (`prism-migrate`, run after Relay's `migrate`) and database login. It runs under `RELAY_PROFILE=production` and is switched on with one worker flag:

| Setting | Graded | Production |
|---|---|---|
| `RELAY_AI_GATEWAY` (worker, flag registry) | Forced off: setting it on is a startup error | Off by default. On means the operator routes `ai` steps through the gateway, so the worker refuses to start unless `AI_PROVIDER=prism`. Mutually exclusive with `RELAY_AI_STRUCTURED_OUTPUT`, which needs `direct` |
| `AI_PROVIDER=prism` (worker) | Allowed as the v1 add-on path, an operator's choice, unchanged | Refused unless `RELAY_AI_GATEWAY=true`, so the provider label and the flag can't disagree |
| Gateway process with `RELAY_PROFILE=graded` | Refuses to start, naming `RELAY_PROFILE` | Starts |
| Core `docker compose up` | Never starts the gateway or waits on it; a test holds it | Not applicable |

The gateway reads `RELAY_PROFILE` only to refuse `graded`. That is the one Relay variable it shares; everything else stays under its own `PRISM_` prefix (D-235). Unset or empty, it runs as the add-on beside a local stack, as compose's `--profile addons` runs it today. A host run from `.env.example`, which sets `RELAY_PROFILE=graded`, starts it with `RELAY_PROFILE=` in front.

These checks compare config labels; they don't inspect `AI_BASE_URL`. A worker whose base URL points at the gateway under `direct`, or at a provider under `prism`, still starts. The checks catch the common misconfiguration, and the key-leak grep (REQ-427) and per-workspace keys (REQ-411) carry the rest.

**Naming.** Every product surface calls it the **AI gateway**: console screens, settings, user docs and audit event labels. Prism-lite stays the internal name where renaming would break a contract or a migration: the `apps/prism-lite` package, the `prism` schema and login, the `PRISM_*` env, the `x-prism-*` response headers Relay copies into step meta, and the `prism_` prefix on external keys (REQ-423).

## Alternatives

| Option | Why not |
|---|---|
| Keep provider keys in Relay's secrets store and pass them to the gateway per call | The worker would hold every provider key, and each AI call would carry one across the network. One holder is easier to audit, rotate and leak-test (REQ-427 greps logs, traces and a `pg_dump` for the value) |
| Fold the gateway into the worker as a library | Budgets, rate limits and failover state would be per worker process, and the reservation SQL would share Relay's pool and role. A separate service keeps its own login and connection limit (REQ-597) and scales on its own |
| Make graded force `AI_PROVIDER=mock` | Graded's `AI_PROVIDER` already accepts `direct` and `prism` for the v1 real-model and add-on demos. Taking that away changes a v1 setting after the tag; keeping every G8 feature behind a flag that graded forces off gives the same guarantee without that |
| Rename everything from Prism to "AI gateway" | Renaming the schema, headers and env breaks the D-235 migrations, the recorded `x-prism-*` trace meta and every operator's config, for a name users never see |

## Consequences

- No G8 feature can run under graded: the flag is refused, the gateway refuses a graded profile it is given, and the core stack doesn't start it. An operator who runs the add-on profile and points a graded worker at it with `AI_PROVIDER=prism` still can; that is the v1 add-on path, kept on purpose.
- Production needs one switch on the worker plus a deployed gateway with its own database login. The RUNBOOK's AI gateway section lists the steps.
- Each G8 REQ builds on these rules and cites this ADR. A change to any of them (key holder, retry owner, definition shape) needs a new ADR that supersedes this one.
- The Helm chart doesn't deploy the gateway yet; it follows as its own change with the gateway's Deployment, Service, migration Job and secret off by default. Until then a production gateway is deployed beside the chart from the same image.
- The gateway is one more hop on every AI call in production. Relay's timeout and retry still wrap each call, and the kill-the-gateway drill (REQ-427) measures what a mid-call crash costs.
