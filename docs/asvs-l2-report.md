<!-- doc: vetted 2026-12-10 -->
# ASVS 5.0 Level 2 self-assessment

Relay against every OWASP ASVS 5.0 Level 1 and Level 2 requirement, 253 in all, under `RELAY_PROFILE=production` (REQ-276). Graded is the v1 demo profile and is not assessed. Each verdict was checked in the code, not taken from the docs. The evidence column cites files and lines as they were at commit `710bf25`, when the assessment ran. The "Now" column gives the verdict after the fixes in [D-406](../DECISIONS.md), [D-407](../DECISIONS.md), [D-408](../DECISIONS.md) and [D-409](../DECISIONS.md), and the documentation and exceptions in [D-420](../DECISIONS.md). The "Multi mode" column re-runs every row with `RELAY_TENANCY=multi` (REQ-768, [D-2109](../DECISIONS.md)); [Multi mode](#multi-mode) says how and lists the rows whose evidence or verdict changes.

## Summary

| Verdict | At assessment | Now | Multi mode |
|---|---|---|---|
| Met | 127 | 165 | 160 |
| Partial | 49 | 0 | 10 |
| Not met | 11 | 0 | 0 |
| Exception | 0 | 22 | 17 |
| N/A | 66 | 66 | 66 |
| Total | 253 | 253 | 253 |

N/A means the surface doesn't exist in Relay: no file upload, XML, LDAP, SMTP, WebSocket, GraphQL, WebRTC or self-issued JWT. An exception is a gap that stays, either accepted for a self-hosted single-tenant deploy or waiting on a decision, a tool or a planned requirement. Each one is listed below with its reason.

By chapter, now:

| Chapter | Met | Exception | N/A |
|---|---|---|---|
| V1 Encoding and sanitization | 14 | 1 | 12 |
| V2 Validation and business logic | 10 | 1 | 0 |
| V3 Web frontend security | 17 | 1 | 1 |
| V4 API and web service | 4 | 0 | 6 |
| V5 File handling | 3 | 0 | 6 |
| V6 Authentication | 22 | 6 | 7 |
| V7 Session management | 14 | 2 | 2 |
| V8 Authorization | 7 | 0 | 0 |
| V9 Self-contained tokens | 6 | 0 | 1 |
| V10 OAuth and OIDC | 7 | 0 | 22 |
| V11 Cryptography | 10 | 4 | 0 |
| V12 Secure communication | 6 | 1 | 2 |
| V13 Configuration | 10 | 3 | 0 |
| V14 Data protection | 9 | 0 | 0 |
| V15 Secure coding and architecture | 12 | 1 | 0 |
| V16 Security logging and error handling | 14 | 2 | 0 |
| V17 WebRTC | 0 | 0 | 7 |

## How the gaps were closed

- **Code, no new tool or dependency.** HTTP and session hardening (D-406). SSO must prove MFA, and `max_age` (D-407). Production defaults: no demo token, limits enforced, an operator key tool, and an audit gate in CI (D-408). TOTP secrets sealed under the KEK, secrets from files, and password context words (D-409).
- **Documentation.** SAD 11.1 (authentication pathways, field-level rules, cryptographic inventory, key management, patch timeframes, log inventory), SAD 2 (context), SAD data governance (v2 classes), SAD 13.1.9 (every limit), and RUNBOOK sections on accounts and sessions, plain HTTP, Postgres TLS, outbound traffic, clocks and logs.
- **Exceptions.** Listed below. Those marked P2, P4, P5, P7, P8, P9 and P11 were proposals that stay written exceptions until they are approved. P12 belongs to REQ-436.

## Exceptions

| Requirement | Kind | Why it stays |
|---|---|---|
| V1.3.6 | P7 | Outbound calls use a deny-list of private ranges, not an allowlist. Workflow authors are trusted; the RUNBOOK says to put the worker behind an egress allowlist. |
| V2.4.1 | accepted | Signed-in sessions and the demo token have no request rate limit; sessions belong to known people and the demo token is off by default under production. |
| V3.5.4 | accepted | /docs and the console share the api origin; /docs is behind auth under production and serves only Swagger UI. |
| V6.2.2 | REQ-435/436 | Self-service password change comes with the members and settings screens; until then the operator replaces the account (RUNBOOK). |
| V6.2.3 | REQ-435/436 | As V6.2.2. |
| V6.2.4 | P5 | No common-password list ships; it needs a vetted data asset. |
| V6.2.12 | P5 | No breached-password check; it needs a data set or an outbound service. |
| V6.3.1 | accepted | Sign-in is limited per account (REQ-216), not per address; the RUNBOOK puts a per-address limit at the proxy. |
| V6.5.5 | accepted | One step of drift either side, as RFC 6238 recommends; a code is never accepted twice. |
| V7.4.5 | accepted | Ending another person's sessions is an owner SQL statement in the RUNBOOK; single-tenant operators hold the owner login. |
| V7.5.2 | P12, REQ-436 | Listing and ending one's own sessions comes with the active-sessions screen. |
| V11.2.2 | accepted | KEKs rotate; workspace data keys and token hashes have no rotation path or algorithm tag yet. |
| V11.2.3 | accepted | The ID token signing algorithm is the provider's choice. |
| V11.3.2 | P9 | Backups use AES-256-CBC without a MAC; the ciphertext SHA-256 is checked before restore. Moving to authenticated encryption is in the REQ-272 off-site proposal. |
| V11.3.3 | P9 | As V11.3.2. |
| V12.3.3 | accepted | On one host every internal hop is loopback or a Docker bridge; the RUNBOOK says what to do when a hop leaves the host. |
| V13.2.1 | accepted | Internal services use individual least-privilege logins on a private network, without client certificates. |
| V13.2.4 | P7 | As V1.3.6: an egress allowlist belongs at the firewall or forward proxy (RUNBOOK "Outbound traffic"). |
| V13.2.5 | P7 | As V13.2.4. |
| V15.1.2 | P4 | Release images carry an SBOM (REQ-271); the source tree still has none. |
| V16.4.2 | accepted | Logs on the host are as safe as the host; the audit trail is hash-chained. |
| V16.4.3 | P8 | Shipping logs to another host is the operator's service; the RUNBOOK says how. |

Two more proposals have no row of their own:

- **P2, approvals by API key.** A key with `approvals:decide` can pass an approval gate without a person signing in with MFA. Approval rows record that a key decided (REQ-214), and keys are made only by admins or the operator. This is accepted until approvals by key are restricted.
- **P11, plain-HTTP outbound calls.** Production workflows can still call `http:` URLs (`http_request`, `notify`, `AI_BASE_URL`), within the SSRF guard. This is accepted because refusing them could break existing workflows.

## Multi mode

The re-run assesses the same 253 requirements with `RELAY_TENANCY=multi` under `RELAY_PROFILE=production`, started as `compose.multi.yaml` starts it: the api and worker connect as `relay_api` and `relay_worker`, there is no demo token, the hosted trial is off and the SSRF guard is on. It was checked against main at commit `afb2fa84e` on 2026-12-10.

The mode is read in a few places only: the startup refusals (apps/api/src/config.ts:695-718, apps/api/src/main.ts:186-190, apps/worker/src/config.ts:637-652,703-706), the request's workspace (apps/api/src/routes/auth-prehandler.ts:174,199,246-280), the signed-in request limit added after the run (REQ-787; it sits between the session lookup and the CSRF check in `sessionAuth`, so later line numbers in that file cited here are as of `afb2fa84e` and have moved since), server-picked workflow ids (apps/api/src/wiring.ts:1315), the webhook's workspace lookup (wiring.ts:2714-2716), per-workspace background loops (main.ts:540-560), the workspace on api log lines (apps/api/src/observability/log-context.ts:40-43) and the worker's deny list (apps/worker/src/config.ts:1005-1027). Every other control runs the same code in both modes, so its single-mode evidence holds and the multi-mode verdict equals "Now". The table below lists every row where multi mode changes the evidence or the verdict. A Partial or Not met row names the REQ that closes it.

### Run

| Suite | What it proves | Result at `afb2fa84e` |
|---|---|---|
| apps/api/test/integration/cross-tenant-leak.int.test.ts (REQ-760) | All 299 operations in `openapi.production.json` called in multi mode as tenant A's owner session with tenant B's ids: 140 probes answer 404 `not_found`, 59 lists, 35 writes and 7 upserts show nothing of B and leave B's rows unchanged; 58 are exempt with a reason | 262 passed |
| apps/api/test/unit/leak-matrix.test.ts (REQ-760) | Every operation has a matrix entry, and no entry names a removed one | 7 passed |
| packages/db/test/integration/migrations/tenant-leak-api.int.test.ts (REQ-761) | As a LOGIN member of `relay_api` with A's workspace set, every tenant table reads only A's rows, and an insert, update or delete aimed at B fails or touches nothing | 6 passed |
| packages/db/test/integration/migrations/rls-coverage.int.test.ts (REQ-703) | Every table with a `workspace_id` or `org_id` has RLS on with the restrictive api policy; a missing, permissive or one-command policy, or a readable partition or definer view, fails | 12 passed |
| packages/db/test/integration/two-tenant-fixture.int.test.ts (REQ-704) | The fixture seeds two orgs with rows in every tenant table | 5 passed |
| packages/db/test/integration/repositories/worker-tenancy.int.test.ts (REQ-714) | The lease, fence, heartbeat and release set the job's workspace for the transaction | 6 passed |
| apps/api/test/integration/tenancy/multi-routing.int.test.ts (REQ-705, REQ-710, REQ-713, REQ-716) | A non-member workspace is 404; workflow ids are `wf_<ulid>`; webhooks act in the workflow's workspace | 6 passed |
| apps/api/test/unit/config.test.ts and apps/api/test/unit/tenancy/ (REQ-701, REQ-710 to REQ-717) | Multi refuses the demo token and the hosted trial; the tenant context, cache and log rules | 93 passed |
| apps/worker/test/unit/config.test.ts and packages/clients/test/unit/ssrf-guard.test.ts (REQ-764) | Multi refuses the guard off and any allowlist, and denies the service hosts and metadata names | 63 and 22 passed |

### Findings

| Requirement | Now | Multi mode | Evidence in multi mode | What closes it |
|---|---|---|---|---|
| V1.3.6 | Exception | Partial | The guard is forced on and the allowlist must be empty (worker config.ts:648-652,703-706). The hosts of every service URL and the metadata names are refused before any lookup, and metadata addresses are blocked with no configuration (config.ts:1005-1027; ssrf-guard.test.ts REQ-764 cases). Any public host:port is still reachable, and tenants aren't trusted authors, so P7's reason no longer holds. | Tenants call public APIs by design, so the deny-list stays (D-2100). An operator puts the host's own public address in `RELAY_SSRF_DENY` (RUNBOOK). No REQ adds a tenant allowlist |
| V2.3.2 | Met | Partial | Per-definition limits, the step cap and body limits hold as in single mode. Plan limits per org (runs and steps per month, running and queued jobs) are stored (REQ-750) but nothing reads them yet (packages/engine/src/plans/plan-limits.ts:9-11). | REQ-752 (plan limits enforced), REQ-743 (per-org admission) |
| V2.4.1 | Exception | Partial | Each signed-in user's platform requests are now limited: with `RELAY_RATE_LIMITS` on, a session request counts against its user in the shared Postgres buckets, refused ones included, and over `RELAY_RATE_SESSION` (1200 a minute, an operator value no tenant can raise) is 429 with `Retry-After` and a `rate_limited` security event (REQ-787, D-2111; `sessionAuth` in apps/api/src/routes/auth-prehandler.ts, session-rate-limit.int.test.ts). The bound is per user, not per org, so a tenant's total rate grows with its member count; no per-org request limit exists yet. That covers one actor's request flows; the queue doesn't share fairly yet. Queue admission counts each workspace's due jobs on its own (packages/db/src/repositories/job-repository.ts:732-748), so every workspace may queue `RELAY_MAX_READY_JOBS`, and the claim takes the oldest due job from any workspace (job-repository.ts:488,552,650). One tenant's backlog delays every other tenant's runs. The single-mode reason, that sessions belong to known people, doesn't cover other tenants' availability. | REQ-743 (per-org admission with 429), REQ-742 (fair claim), REQ-752 (plan limits) |
| V6.3.2 | Met | Met | Multi mode adds no sign-up route: accounts are still made by the operator, and SSO finds only users the operator created (apps/api/src/services/oidc-login-service.ts:79). The sign-up guard (REQ-724) is built but not routed. | Sign-up (REQ-720, REQ-721) re-opens V6 when it lands |
| V7.4.2 | Met | Met | A member removed from a workspace gets 404 on the next request, not 403 (auth-prehandler.ts:277-280). | - |
| V7.4.5 | Exception | Partial | A workspace admin removes a member (`DELETE /workspace/members/{userId}`, apps/api/src/routes/members-routes.ts:71, REQ-435), which cuts their access to that workspace at once. Ending a user's sessions still needs SQL as the database owner, which the single-mode reason allowed because one operator owned everything. | REQ-733 (org membership removal), REQ-780 (platform operator role, suspend) |
| V8.2.2 | Met | Met | Every probe in the API leak suite answers 404 for B's id, B's child ids under A's own parent included (cross-tenant-leak.int.test.ts, 262 passed). Ids are unguessable: workflow ids are server-picked `wf_<ulid>` in multi mode (REQ-705, workflow-id.test.ts), and runs, keys and users use random UUIDs. A workspace the session isn't a member of is 404 (auth-prehandler.ts:277-280). | - |
| V8.3.1 | Met | Met | RLS is the second wall: the api refuses to start in multi mode on a role that bypasses it (main.ts:186-190, workspace-session.ts `roleBypassesRls`), and the DB leak suite holds `relay_api` to A's rows (tenant-leak-api.int.test.ts, 6 passed). | - |
| V8.4.1 | Met | Partial | The api side is proven: the API leak suite and the `relay_api` DB suite pass, and the SSE feed hands each stream only its own workspace's events (event-stream-service.ts:205-210). The worker sets the job's workspace on every lease (REQ-714 part one), but its policies on `workflows`, `runs`, `steps` and `jobs` are still `USING (true)` (migrations/0006_workspace_rls.sql:18-41), so a worker bug can cross tenants. The SSE feed is exempt from the leak suite and waits on the side-channel suite (leak-matrix.ts:556). | REQ-714 part two (restrictive worker policies), REQ-761 `relay_worker` half, REQ-762 (side-channel suite) |
| V13.2.2 | Met | Partial | `relay_api` is held by RLS, and multi refuses a role that isn't. `relay_worker` still reads every workspace (0006_workspace_rls.sql:18-41). | REQ-714 part two |
| V13.2.3 | Met | Met | Multi refuses `RELAY_DEMO_TOKEN` and `RELAY_HOSTED_DEMO` (apps/api/src/config.ts:712-718, config.test.ts REQ-701), and compose.multi.yaml clears the demo token. | - |
| V13.2.4 | Exception | Partial | As V1.3.6: no allowlist in multi mode, plus the deployment's own hosts and the metadata names denied by name. | As V1.3.6 |
| V13.2.5 | Exception | Partial | As V13.2.4. | As V1.3.6 |
| V15.2.2 | Met | Partial | Per-route and per-key limits hold, and per-role statement timeouts and the request hold cap are built (REQ-746, hold-cap.int.test.ts). The claim still takes the oldest due job from any org (as V2.4.1), and per-org caps on code steps and agent calls don't exist yet. | REQ-742 (fair claim), REQ-743 (per-org admission), REQ-765 (per-org runtime limits) |
| V16.2.1 | Met | Partial | Every api line in a request or per-workspace task carries `workspace_id` (log-context.ts:40-43, log-fields.test.ts). Worker lines carry `run_id` but no workspace or org (apps/worker/src/observability/log-context.ts), and no line carries `org_id`. | REQ-717 part two |
| V16.2.5 | Met | Met | Logs go to the operator only; no route returns a log line to a tenant. What tenants can read (runs, steps, audit events, exports) is covered by the API leak suite with B's ids and names as leak markers (cross-tenant-leak.int.test.ts). A check that A's request logs carry no B ids comes with the side-channel suite. | REQ-762 adds the log check |
| V16.3.2 | Met | Met | A non-member workspace is recorded as `session_forbidden` with reason `not_member` before the 404 (auth-prehandler.ts:278-280). Another tenant's resource id is simply not found under RLS, so it reads the same as a wrong id, by design (docs/adr/0012-tenancy-model.md, rule 5). | - |

By chapter, multi mode, where it differs from now: V1 Met 14, Partial 1, N/A 12; V2 Met 9, Partial 2; V7 Met 14, Partial 1, Exception 1, N/A 2; V8 Met 6, Partial 1; V13 Met 9, Partial 3, Exception 1; V15 Met 11, Partial 1, Exception 1; V16 Met 13, Partial 1, Exception 2.

## Requirements

### V1 Encoding and sanitization

| Requirement | At assessment | Now | Multi mode | Evidence | Change or reason |
|---|---|---|---|---|---|
| V1.1.1 | Met | Met | Met | Fastify decodes the URL once, and JSON is parsed once in a single content-type parser (apps/api/src/app.ts:308-329). The raw `%00` check runs before routing (app.ts:334-340). The console decodes each hash segment once (apps/console/src/app/router.ts:17-24). Nothing decodes again after validation. | - |
| V1.1.2 | Met | Met | Met | Encoding happens at the sink. React escapes at render time. Kysely binds parameters at execution. URL encoding is applied while each template value is substituted (packages/engine/src/templates/url-encoding.ts:22-29, resolve.ts:110). CSV cells are escaped at export (apps/api/src/lib/audit-export.ts:25-31). | - |
| V1.2.1 | Met | Met | Met | JSON goes through the Fastify/zod serializer (app.ts:302-303), and the console renders through React with no `dangerouslySetInnerHTML` or `innerHTML` (grep found 0). Header values are constants or numbers. The Content-Disposition filename comes from an enum (apps/api/src/controllers/audit-controller.ts:107). The Location header points at the configured IdP or at fixed paths (controllers/oidc-controller.ts:51-93). | - |
| V1.2.2 | Met | Met | Met | Console hrefs use encodeURIComponent and URLSearchParams (apps/console/src/app/router.ts:65-84, api/endpoints.ts:26). Engine URL templates encode every value placed after the authority and refuse `.`/`..` (url-encoding.ts:9-26). Only http: and https: reach the outbound client (packages/engine/src/executors/http-request.ts:28-35). The console renders no untrusted URLs as links. | - |
| V1.2.3 | Met | Met | Met | All JSON is built with the serializer or JSON.stringify. SSE frames are `data: ${JSON.stringify(...)}` with ids generated by the server (apps/api/src/services/event-stream-service.ts:52-53). The console has no inline script. | - |
| V1.2.4 | Met | Met | Met | All queries use the Kysely builder or the parameterized `sql` tag. Grep found no `sql.raw` or `sql.lit`. `sql.ref` only takes constant column names (packages/db/src/repositories/purge-repository.ts:139-150, page-key.ts:31). The LIKE prefix escapes `_` and is restricted to `[A-Za-z0-9_-]` (run-repository.ts:167,376-378). | - |
| V1.2.5 | Met | Met | Met | No runtime code uses child_process. It appears only in dev and ops scripts (scripts/load.mjs, gate-drills.mjs, docs-check.mjs, graded-ids.mjs), and none of them takes request input. | - |
| V1.2.6 | N/A | N/A | N/A | No LDAP client or LDAP queries. OIDC is the only external identity source. | - |
| V1.2.7 | N/A | N/A | N/A | No XML or XPath anywhere in apps/*/src or packages/*/src. | - |
| V1.2.8 | N/A | N/A | N/A | No LaTeX processing. | - |
| V1.2.9 | N/A | N/A | N/A | Every `new RegExp` is built from constants (apps/api/src/lib/oidc-flow.ts:20, packages/db/src/datasource/kysely.ts:46, nl-compiler/src/referee.ts:143-149). The condition node has no regex operator (packages/engine/src/executors/condition.ts:15-33). | - |
| V1.3.1 | N/A | N/A | N/A | No WYSIWYG or HTML input. Untrusted content is shown as escaped text (apps/console/src/components/json-view.tsx:5-17). | - |
| V1.3.2 | Met | Met | Met | Grep found no eval, new Function or vm in runtime code. Templates allow path lookups only (D-008; packages/engine/src/templates/resolve.ts:19-29). The console CSP has no 'unsafe-eval' (apps/api/src/console.ts:19-20). | - |
| V1.3.3 | Met | Met | Met | Template paths are limited to `trigger.body` and `nodes.*.output` own properties (resolve.ts:25-46). URL values are encoded (url-encoding.ts). The step's own Idempotency-Key header is dropped and only scalar header values are passed (http-request.ts:13-25; undici rejects CR/LF). The x-request-id header is limited to `[A-Za-z0-9._:-]{1,128}` (apps/api/src/observability/request-id.ts:8-14). | - |
| V1.3.4 | N/A | N/A | N/A | No SVG or other user-supplied files are accepted or served. | - |
| V1.3.5 | Met | Met | Met | Model output and payloads are rendered as `<pre>` text, never as Markdown or HTML (apps/console/src/components/ai-attempts.tsx:51, json-view.tsx:3-17; REQ-040). | - |
| V1.3.6 | Partial | Exception | Partial | RELAY_SSRF_GUARD is on in production (packages/contract/src/flags.ts:87-91). The guard blocks every non-public v4/v6 range, including mapped and NAT64 forms, and pins the DNS answer it checked against rebinding (packages/clients/src/http/ssrf-guard.ts:8-89,142-187). The protocol is limited to http(s) (http-request.ts:28-35) and redirects are not followed. This is a deny-list, though: there is no allowlist of domains or ports, so any public host:port is reachable. | P7: Outbound calls use a deny-list of private ranges, not an allowlist. Workflow authors are trusted; the RUNBOOK says to put the worker behind an egress allowlist. |
| V1.3.7 | Met | Met | Met | Templates are never compiled from input. The expression language is limited to path lookups, a resolved value is not scanned again, and `{{` in a payload stays literal (resolve.ts:89-125; D-008, REQ-018). | - |
| V1.3.8 | N/A | N/A | N/A | Node/TypeScript stack with no JNDI. | - |
| V1.3.9 | N/A | N/A | N/A | No memcache. State is in Postgres only. | - |
| V1.3.10 | Met | Met | Met | Log messages are constant strings with structured fields. Grep found no `util.format` and no template-literal log messages in runtime code. | - |
| V1.3.11 | N/A | N/A | N/A | No SMTP or IMAP. The notify node POSTs JSON to an HTTP endpoint and builds its body field by field (packages/engine/src/executors/notify.ts:15-29). | - |
| V1.4.1 | N/A | N/A | N/A | Memory-safe managed runtime (Node.js) with no native addons in the app code. | - |
| V1.4.2 | Met | Met | Met | Query integers must be at most 9 digits (packages/contract/src/common.ts:40-43, QueryInt). z.int() is used on the wire. The step cap uses ENGINE_MAX_STEPS_CEILING (packages/engine/src/planner/plan-next-step.ts:38,170). The SSE Retry-After value is capped. | - |
| V1.4.3 | N/A | N/A | N/A | Garbage-collected runtime. Resources such as streams, pools and spans are closed explicitly (apps/api/src/routes/event-routes.ts:127-129, app.ts:279-291). | - |
| V1.5.1 | N/A | N/A | N/A | No XML parser. The api accepts only application/json and removes every other parser (app.ts:310). | - |
| V1.5.2 | Met | Met | Met | The only format is JSON, through Fastify's parser with its `__proto__` and constructor guards (app.ts:305-308). JsonObject refuses an own `__proto__` (common.ts:17-19). Template lookups read own properties only (resolve.ts:37-43). No class or object-type deserialization. | - |

### V2 Validation and business logic

| Requirement | At assessment | Now | Multi mode | Evidence | Change or reason |
|---|---|---|---|---|---|
| V2.1.1 | Met | Met | Met | Wire validation rules are the zod contract in packages/contract/src/*.ts (mostly z.strictObject), referenced by specs/requirements.md (REQ-003 publish validation, REQ-077 paging) and docs/CODING_STANDARDS.md section 7. | - |
| V2.1.2 | Met | Met | Met | Cross-item rules are documented: REQ-003 and REQ-140 (graph and template references), REQ-141 (one approval covering two sensitive steps), and diff from/to (specs/requirements.md:974). Implemented in packages/engine/src/validate/validate-definition.ts and lint-definition.ts. | - |
| V2.1.3 | Partial | Met | Met | Limits are collected in docs/architecture/SAD.md 13.1.9 (lines 2029-2049) plus REQ-216 (login throttle) and REQ-260 (rate limits). The table is stale: line 2049 still says "Webhook request rate: per IP, value not decided, Not built", but limits are built and on in production (apps/api/src/lib/rate-limiter.ts:17-20: hook_ip 300/min, hook_workflow 600/min, api_key 600/min). Per-account login throttling and the 8 KiB production body limits are also missing from the table. | Documented (D-420): SAD 13.1.9 lists every limit, including API keys, sign-in and per-route bodies. |
| V2.2.1 | Met | Met | Met | Every route has zod body, query and param schemas. NoBody, QueryInt and strictObject are used throughout the contract (common.ts:35-43). NUL is refused in bodies and URLs (app.ts:114-131,334-340). Positive patterns are used, for example the API key prefix and the ID_PREFIX charset. | - |
| V2.2.2 | Met | Met | Met | Validation runs in the api (validatorCompiler, app.ts:302), services and DB CHECK constraints (e.g. packages/db/migrations/0021_rate_limits.sql:11). The console's validation is not relied on. | - |
| V2.2.3 | Met | Met | Met | Combined checks are enforced at publish: node graph, template refs, gate coverage (validate-definition.ts, lint-definition.ts). Workflow diff checks its from/to pair, and DB CHECKs cover related columns. | - |
| V2.3.1 | Met | Met | Met | Run and step transitions are checked by the state machine (packages/engine/src/state-machine/state-machine.ts:95-110). Approvals are decided only while pending (packages/db/src/repositories/approval-repository.ts:324,366,385). The OIDC callback needs the state, nonce and PKCE from its own `__Host-` flow cookie (apps/api/src/lib/oidc-flow.ts:37-45). Login takes password and TOTP in one request. | - |
| V2.3.2 | Partial | Met | Partial | Step cap, reclaim cap, queue admission, page size and body limits are enforced. The documented per-definition `limits.timeout_seconds` and `limits.max_ai_tokens` are enforced only with RELAY_ENFORCE_LIMITS, which defaults to off in production (packages/contract/src/flags.ts:161-167). Publish warns `limit_not_enforced` (DECISIONS.md:1090). | Fixed (D-408): `RELAY_ENFORCE_LIMITS` on by default under production. |
| V2.3.3 | Met | Met | Met | Each service action runs in one unit-of-work transaction, and `ok:false` rolls back (packages/db/src/datasource/unit-of-work.ts:14-18,115). Audit rows commit with their action (specs/requirements.md:839). | - |
| V2.3.4 | Met | Met | Met | Single-use resources are guarded. Approval decisions are conditional updates on `status='pending'` (approval-repository.ts:324-385). Run claims use leases with fencing (packages/db/src/repositories/lease-guard.ts). Jobs are locked first (D-067), and the TOTP step is accepted once (apps/api/src/services/login-service.ts:283-285). | - |
| V2.4.1 | Partial | Exception | Partial | Production has a Postgres rate limiter for webhooks (per IP and per workflow) and API keys (apps/api/src/routes/auth-prehandler.ts:153-156; apps/api/src/wiring.ts:348-378). It also has a per-account login throttle (packages/db/src/repositories/login-throttle-repository.ts), queue admission, bulk rate and per-caller SSE caps. Cookie-session requests and demo-token requests are not rate-limited (sessionAuth, auth-prehandler.ts:211-279). | accepted: Signed-in sessions and the demo token have no request rate limit; sessions belong to known people and the demo token is off by default under production. Multi mode limits each signed-in user (REQ-787, D-2111); per-org admission and the fair claim wait on REQ-743 and REQ-742. |

### V3 Web frontend security

| Requirement | At assessment | Now | Multi mode | Evidence | Change or reason |
|---|---|---|---|---|---|
| V3.2.1 | Met | Met | Met | API answers are JSON with nosniff (app.ts:226). Production adds `CSP default-src 'none'; frame-ancestors 'none'` and `CORP same-origin` (app.ts:90-96). The audit export is `Content-Disposition: attachment` (audit-controller.ts:107). The api serves no user-uploaded files. | - |
| V3.2.2 | Met | Met | Met | The console renders untrusted data as React text children or `<pre>` text (json-view.tsx, ai-attempts.tsx:51). Grep found no dangerouslySetInnerHTML or innerHTML. | - |
| V3.3.1 | Met | Met | Met | Every cookie uses `__Host-` and `Secure`: `__Host-relay_session` (packages/contract/src/auth.ts:8; apps/api/src/lib/session-token.ts:54-60) and `__Host-relay_oidc` (oidc-flow.ts:9,26-30). | - |
| V3.3.2 | Met | Met | Met | Both cookies are `SameSite=Lax`. Lax is needed because the IdP returns by a top-level GET. Unsafe methods also need the `x-relay-csrf: 1` header (auth-prehandler.ts:87-89, routes/auth-routes.ts:85-93). | - |
| V3.3.3 | Met | Met | Met | Both cookies use the `__Host-` prefix with `Path=/` and no Domain attribute (session-token.ts:55, oidc-flow.ts:26). | - |
| V3.3.4 | Met | Met | Met | Both cookies are HttpOnly. The token appears only in Set-Cookie: the login body is SessionView with no token (apps/api/src/controllers/auth-controller.ts:169-177,218-225), and only the SHA-256 is stored. | - |
| V3.4.1 | Met | Met | Met | Under RELAY_SECURITY_HEADERS (on in production, flags.ts:137-141), every response gets `max-age=31536000; includeSubDomains` (app.ts:91). It is set in onRequest and frameworkErrors and carried through the SSE hijack (app.ts:225-268, event-routes.ts:113-121). | - |
| V3.4.2 | Met | Met | Met | No CORS plugin is registered and the api sets no Access-Control-Allow-Origin anywhere (grep found 0). Only same-origin use is possible. | - |
| V3.4.3 | Partial | Met | Met | CSP is present everywhere: API `default-src 'none'` (app.ts:95), console (console.ts:19-20), docs (docs.ts:43-55). ASVS L2 requires `object-src 'none'` and `base-uri 'none'` at a minimum. The console CSP lacks `object-src 'none'`; it falls back to 'self'. The docs CSP has `base-uri 'self'`. The API CSP lacks `base-uri` (base-uri does not fall back to default-src). | Fixed (D-406): Console CSP adds `object-src 'none'`; API and /docs use `base-uri 'none'`. |
| V3.4.4 | Met | Met | Met | `x-content-type-options: nosniff` is set unconditionally on every response in onRequest and frameworkErrors (app.ts:226,247,268). | - |
| V3.4.5 | Met | Met | Met | `referrer-policy: no-referrer` is set on every response (app.ts:227). | - |
| V3.4.6 | Met | Met | Met | In production, `frame-ancestors 'none'` and X-Frame-Options DENY are on every response (app.ts:92,95). The console and docs CSPs always include `frame-ancestors 'none'` (console.ts:20, docs.ts:49). | - |
| V3.5.1 | Met | Met | Met | Requests are not checked by preflight. A cookie-authenticated unsafe method needs `x-relay-csrf: 1` plus SameSite=Lax (auth-prehandler.ts:81-89,241-245). Auth POSTs, login included, need the same header (auth-routes.ts:85-93). Webhooks use their own HMAC and no cookie. | - |
| V3.5.2 | Met | Met | Met | Sensitive calls need either an Authorization header or the custom CSRF header. Both force a preflight, which the api never answers, so a simple cross-origin request can't reach them. | - |
| V3.5.3 | Met | Met | Met | Every state-changing route is POST, PUT or DELETE. The only side-effecting GETs are /auth/oidc/start and /auth/oidc/callback, which are browser redirects protected by the `__Host-` state cookie (D-289). | - |
| V3.5.4 | Partial | Exception | Exception | The api, console (/console/) and Swagger UI (/docs) share one origin (console.ts:27-75, docs.ts). Swagger UI is a separate third-party application, and the session cookie authorizes /docs (app.ts:369-371). | accepted: /docs and the console share the api origin; /docs is behind auth under production and serves only Swagger UI. |
| V3.5.5 | N/A | N/A | N/A | No postMessage or message listeners in the console (grep found 0). | - |
| V3.7.1 | Met | Met | Met | React SPA built with Vite. No plugins, Flash, applets or other legacy client technology. | - |
| V3.7.2 | Met | Met | Met | The only redirects go to fixed internal paths (`/console/`, SIGN_IN_PATH, SIGNED_IN_PATH) or to the IdP authorization URL built from the operator's issuer config (oidc-controller.ts:51-93). None takes a return-URL parameter. | - |

### V4 API and web service

| Requirement | At assessment | Now | Multi mode | Evidence | Change or reason |
|---|---|---|---|---|---|
| V4.1.1 | Partial | Met | Met | JSON answers carry `application/json; charset=utf-8` (Fastify), SSE carries `text/event-stream; charset=utf-8` (event-routes.ts:122), CSV carries `text/csv; charset=utf-8`, and static files get a charset from @fastify/send. The JSONL audit export is `application/x-ndjson` with no charset (audit-controller.ts:62). | Fixed (D-406): The JSON Lines export declares `charset=utf-8`. |
| V4.1.2 | Partial | Met | Met | The api itself does no redirects (plain HTTP behind a proxy). The documented Caddyfile (docs/RUNBOOK.md:529-535, 553-560) uses Caddy's automatic HTTP to HTTPS redirect for every path, so API clients such as webhook senders, API-key and SDK callers are silently redirected and may send credentials in clear first. | Documented (D-420): RUNBOOK "TLS and the reverse proxy": redirect only `/console*`, refuse other plain-HTTP requests. |
| V4.1.3 | Met | Met | Met | X-Forwarded-For and -Proto are trusted only from RELAY_TRUSTED_PROXIES. The default is none and `/0` is refused (app.ts:231-232; apps/api/src/config.ts:23). x-request-id is accepted only as a safe token (request-id.ts:8-14). No other proxy-set header is trusted. | - |
| V4.2.1 | Met | Met | Met | Node's strict llhttp parser is used with no `insecureHTTPParser` (grep found 0). REQUEST_TIMEOUT_MS and keep-alive limits are set (app.ts:99-104,237-238). Caddy fronts with standard framing. | - |
| V4.3.1 | N/A | N/A | N/A | No GraphQL. | - |
| V4.3.2 | N/A | N/A | N/A | No GraphQL. | - |
| V4.4.1 | N/A | N/A | N/A | No WebSockets. Live updates are SSE over the same HTTPS origin (event-routes.ts). | - |
| V4.4.2 | N/A | N/A | N/A | No WebSockets. | - |
| V4.4.3 | N/A | N/A | N/A | No WebSockets. SSE uses the normal session or API-key auth and re-checks it (auth-prehandler.ts:270-279). | - |
| V4.4.4 | N/A | N/A | N/A | No WebSockets. | - |

### V5 File handling

| Requirement | At assessment | Now | Multi mode | Evidence | Change or reason |
|---|---|---|---|---|---|
| V5.1.1 | N/A | N/A | N/A | No file upload feature. The api accepts only application/json bodies (app.ts:310-311). | - |
| V5.2.1 | N/A | N/A | N/A | No file uploads. JSON bodies are capped at 1 MiB, and production routes at 8 KiB or 1 KiB (app.ts:76; apps/api/src/routes/body-limits.ts:6-8). | - |
| V5.2.2 | N/A | N/A | N/A | No file uploads. | - |
| V5.2.3 | N/A | N/A | N/A | No archive handling. Request Content-Encoding is not decompressed. node:zlib is used for crc32 only (apps/api/src/lib/api-key.ts:2). | - |
| V5.3.1 | N/A | N/A | N/A | No uploaded or generated files are stored. The console is a static build with dotfiles ignored and .map files not served (console.ts:52-73). | - |
| V5.3.2 | Met | Met | Met | Every file path is fixed or config-derived (CATALOG_URL, package.json, KEK file). Static serving is confined to the console dist root by @fastify/static (console.ts:52-60). No user-supplied filename reaches fs. | - |
| V5.4.1 | Met | Met | Met | The only download (audit export) sets its own Content-Disposition filename from an enum (audit-controller.ts:107). User filenames are never used. | - |
| V5.4.2 | Met | Met | Met | The served filename is `audit-events.{jsonl,csv}`, from the format enum only (audit-controller.ts:107). Nothing needs encoding. | - |
| V5.4.3 | N/A | N/A | N/A | The api stores or serves no files from untrusted sources. | - |

### V6 Authentication

| Requirement | At assessment | Now | Multi mode | Evidence | Change or reason |
|---|---|---|---|---|---|
| V6.1.1 | Partial | Met | Met | Lockout/throttle documented: RUNBOOK "Local login" (Lockout and rate limit), specs/requirements.md REQ-216, D-300, config `apps/api/src/config.ts:68-71`. | Documented (D-420): RUNBOOK "Accounts and sessions": lockout as an attack. |
| V6.1.2 | Not met | Met | Met | No context-specific word list in any doc (grep of docs/, specs/, DECISIONS.md). | Fixed (D-409): Context words documented and refused (`passwordContextWord`). |
| V6.1.3 | Partial | Met | Met | Each pathway is documented separately: SAD 11 (Platform auth, API keys, Local login, OIDC), D-283, D-288, D-289. | Documented (D-420): SAD 11.1 authentication pathways table. |
| V6.2.1 | Met | Met | Met | `MIN_PASSWORD_LENGTH = 12` in `apps/api/src/lib/password.ts:13`, enforced at `services/user-admin-service.ts:59`. | - |
| V6.2.2 | Not met | Exception | Exception | No password-change route or tool: auth routes are only login/session/logout/methods (`routes/auth-routes.ts:412-457`); `user-create` only creates (`user-create.ts`). RUNBOOK says reset = delete and recreate. | REQ-435/436: Self-service password change comes with the members and settings screens; until then the operator replaces the account (RUNBOOK). |
| V6.2.3 | Not met | Exception | Exception | No change function exists (see V6.2.2). | REQ-435/436: As V6.2.2. |
| V6.2.4 | Not met | Exception | Exception | `user-admin-service.ts:59` checks length only; no common-password list. | P5: No common-password list ships; it needs a vetted data asset. |
| V6.2.5 | Met | Met | Met | Only a length check (`user-admin-service.ts:59`), `LoginRequest.password` any string 1-256 (`packages/contract/src/auth.ts:21`). | - |
| V6.2.6 | Met | Met | Met | `apps/console/src/routes/sign-in-page.tsx:100` `type="password"`; token field too (`token-page.tsx:24`). | - |
| V6.2.7 | Met | Met | Met | Plain labelled inputs, `autoComplete="current-password"`/`one-time-code`, no paste handlers (`sign-in-page.tsx:92-111`, comment :25-26). | - |
| V6.2.8 | Met | Met | Met | Console sends password untrimmed (`sign-in-page.tsx:50`; only email/code trimmed); schema doesn't transform it (`auth.ts:21`); argon2 verify on raw string (`password.ts:180`). CLI reads first stdin line only (`user-create.ts:37`), stripping just the newline. | - |
| V6.2.9 | Met | Met | Met | Up to 256 accepted at create (`user-admin-service.ts:59`) and login (`auth.ts:21`). | - |
| V6.2.10 | Met | Met | Met | No password expiry anywhere (no `password_changed_at`/rotation logic in `packages/db/migrations/0007_local_login.sql` or services). | - |
| V6.2.11 | Not met | Met | Met | No context word check at create (`user-admin-service.ts:56-67`). | Fixed (D-409): `user-create` refuses `relay`, `workflow` and parts of the email. |
| V6.2.12 | Not met | Exception | Exception | No breached-password check. | P5: No breached-password check; it needs a data set or an outbound service. |
| V6.3.1 | Partial | Exception | Exception | Per-account throttle/lockout counted before password check (`login-service.ts:220-243`, REQ-216, D-300); unknown emails throttled alike. | accepted: Sign-in is limited per account (REQ-216), not per address; the RUNBOOK puts a per-address limit at the proxy. |
| V6.3.2 | Met | Met | Met | No seeded users: only `user-repository.ts` inserts users, called by the operator CLI; migrations insert none. | - |
| V6.3.3 | Partial | Met | Met | Local login requires TOTP (`login-service.ts:281-283`, D-288). OIDC sign-in performs no MFA verification (`oidc-client.ts:316-325`, `oidc-login-service.ts:464-511`). Demo token (single factor, every action incl. keys/secrets/audit/data: `permissions.ts:128`) is accepted by default under production (`flags.ts:62-67`). API keys are single factor and can carry `approvals:decide` with no expiry. No documented rationale for these relaxations. | Fixed (D-407, D-408): SSO must prove MFA through `amr` (or the operator vouches for the provider); the demo token is off by default under production. |
| V6.3.4 | Partial | Met | Met | All pathways appear in docs (SAD 11, RUNBOOK) but strength is not consistent: local=password+TOTP, OIDC=unverified, demo token/API key=single factor, and the console accepts a pasted demo token or key instead of a session (RUNBOOK "OIDC sign-in" para 1). | Fixed (D-408): The demo token, the one pathway that bypassed MFA, is off by default under production. |
| V6.4.1 | N/A | N/A | N/A | No system-generated initial passwords or activation codes: the operator supplies the password on stdin (`user-create.ts:58`); only the TOTP seed is generated. | - |
| V6.4.2 | Met | Met | Met | No hint or security-question fields in schema (`0007_local_login.sql`) or contract. | - |
| V6.4.3 | Partial | Met | Met | No self-service reset (good: nothing to bypass). The only process is operator delete-and-recreate, which re-enrols TOTP (RUNBOOK "Local login", last para; D-288 trade-off), but RUNBOOK documents it only for a lost TOTP device, not a forgotten password. | Documented (D-420): RUNBOOK "Accounts and sessions": forgotten password or lost authenticator. |
| V6.4.4 | Partial | Met | Met | Lost TOTP = operator deletes and recreates the user (RUNBOOK "Local login"); no identity-proofing step defined. | Documented (D-420): RUNBOOK "Accounts and sessions": proofing. |
| V6.5.1 | Met | Met | Met | Replay refused by step (`login-service.ts:283`) and atomically in the session transaction (`user-repository.ts acceptTotpStep`, conditional `totp_last_step < step`). | - |
| V6.5.2 | N/A | N/A | N/A | No lookup secrets / recovery codes exist. | - |
| V6.5.3 | Met | Met | Met | `generateTotpSecret()` = `randomBytes(20)` (`apps/api/src/lib/totp.ts:41-43`). | - |
| V6.5.4 | N/A | N/A | N/A | No lookup secrets or OOB codes. | - |
| V6.5.5 | Partial | Exception | Exception | 30-s step (`totp.ts:7`) but `WINDOW = 1` accepts the previous and next step (`totp.ts:10,34`), so a code is valid for up to ~90 s. | accepted: One step of drift either side, as RFC 6238 recommends; a code is never accepted twice. |
| V6.6.1 | N/A | N/A | N/A | No PSTN/SMS OTP. | - |
| V6.6.2 | N/A | N/A | N/A | No out-of-band authentication. | - |
| V6.6.3 | N/A | N/A | N/A | No code-based OOB mechanism. | - |
| V6.8.1 | Met | Met | Met | Identity keyed by `(issuer, subject)` (`oidc-login-service.ts:465`, migration `0008_user_identities.sql`); one issuer configured; local users never linked by email (:478-484). | - |
| V6.8.2 | Met | Met | Met | `enableNonRepudiationChecks` forces JWKS signature verification even from the token endpoint (`oidc-client.ts:263-266`); oauth4webapi accepts only asymmetric JWS algs (no `none`/HS). | - |
| V6.8.3 | N/A | N/A | N/A | No SAML. | - |
| V6.8.4 | Not met | Met | Met | ID token's `amr`, `acr`, `auth_time` are never read (`oidc-client.ts:316-325`); no `acr_values` or `max_age` sent (`:283-291`). An SSO-only user (no TOTP in Relay) gets a full session with the IdP's weakest method; no documented fallback assumption. D-289 only notes local users are not linked by email to avoid MFA bypass. | Fixed (D-407): `RELAY_OIDC_MFA=amr` refuses a one-factor ID token as `mfa_required`. |

### V7 Session management

| Requirement | At assessment | Now | Multi mode | Evidence | Change or reason |
|---|---|---|---|---|---|
| V7.1.1 | Met | Met | Met | 30 min idle / 12 h absolute documented with ASVS justification (RUNBOOK "Local login", D-288, `login-service.ts:67-74`); bounded config (`config.ts:65-66,150`). Polling tab keeping a session alive is documented (D-290 trade-off). | - |
| V7.1.2 | Not met | Met | Met | Unlimited concurrent sessions per user (no cap in `openSession`, `login-service.ts:139-160`); not documented anywhere. | Documented (D-420): RUNBOOK "Accounts and sessions": several sessions, and how to end them. |
| V7.1.3 | Partial | Met | Met | D-289 trade-off: no RP-initiated logout, no refresh tokens, Relay session ends on its own lifetimes. | Documented (D-420): RUNBOOK "Accounts and sessions": leaving. |
| V7.2.1 | Met | Met | Met | Every request hashes the cookie token and reads the row server-side (`routes/auth-prehandler.ts:216-229`, `session-repository.ts:72-109`). | - |
| V7.2.2 | Partial | Met | Met | Sessions use dynamic random tokens (`lib/session-token.ts:21-24`). But in production the console still accepts the static demo token or an API key as the "session" (token tab, D-290). | Fixed (D-408): The console takes the demo token only where an operator turns it back on. |
| V7.2.3 | Met | Met | Met | 32 bytes from `randomBytes`, stored as SHA-256 (`session-token.ts:10-28`). | - |
| V7.2.4 | Partial | Met | Met | A new token is minted on every login (`login-service.ts:289`, `oidc-login-service.ts:501`) but a session cookie already present on the request is neither deleted nor revoked; it stays valid until idle/absolute expiry (`controllers/auth-controller.ts:53-85`, `controllers/oidc-controller.ts:65-93`). | Fixed (D-406): A sign-in ends the session the browser already held. |
| V7.3.1 | Met | Met | Met | Idle enforced in SQL `last_seen_at > now() - idle` (`session-repository.ts:89`); touch debounced 60 s (`session-auth-service.ts:6`), documented. | - |
| V7.3.2 | Met | Met | Met | Absolute `expires_at` set at creation (`login-service.ts:151`) and checked (`session-repository.ts:88`). | - |
| V7.4.1 | Met | Met | Met | Logout deletes the row and clears the cookie (`login-service.ts:316-330`, `auth-controller.ts:96-105`); SSE streams re-check (`auth-prehandler.ts:276-283`). | - |
| V7.4.2 | Met | Met | Met | `findActive` refuses sessions of users with `disabled_at` (`session-repository.ts:90`); deleting a user cascades sessions (`0007_local_login.sql:24`); removed members get 403 (`auth-prehandler.ts:239-243`). | - |
| V7.4.3 | N/A | N/A | N/A | No password change, reset or MFA update function exists (V6.2.2); operator recreate deletes the user and cascades its sessions. | - |
| V7.4.4 | Met | Met | Met | "Sign out" button in the shell header on every signed-in page (`apps/console/src/app/shell.tsx:136-165`). | - |
| V7.4.5 | Partial | Exception | Partial | Possible only by SQL as the DB owner (RUNBOOK "Local login": `DELETE FROM sessions WHERE user_id=…`, `UPDATE users SET disabled_at`); no admin API/CLI. | accepted: Ending another person's sessions is an owner SQL statement in the RUNBOOK; single-tenant operators hold the owner login. |
| V7.5.1 | N/A | N/A | N/A | Users cannot modify email, MFA or recovery attributes at all; only the operator CLI can. | - |
| V7.5.2 | Not met | Exception | Exception | No route to list or end one's own sessions (`routes/auth-routes.ts`). | P12, REQ-436: Listing and ending one's own sessions comes with the active-sessions screen. |
| V7.6.1 | Partial | Met | Met | Documented that Relay ignores IdP session state (D-289 trade-off). No `max_age` sent and `auth_time` not checked, so a silent IdP SSO session of any age yields a fresh 12-h Relay session. | Fixed (D-407): `max_age` is sent and `auth_time` checked. |
| V7.6.2 | Met | Met | Met | Sessions only from an explicit login POST (CSRF header required, `auth-routes.ts:403-411`) or a user-started OIDC flow bound by the `__Host-` state cookie (`lib/oidc-flow.ts`, `oidc-client.ts:303-308`). | - |

### V8 Authorization

| Requirement | At assessment | Now | Multi mode | Evidence | Change or reason |
|---|---|---|---|---|---|
| V8.1.1 | Met | Met | Met | REQ-213, D-291, SAD 11 "Roles and permissions", RUNBOOK "Roles and grants"; code `lib/permissions.ts:86-100`, `routes/route-scopes.ts`. | - |
| V8.1.2 | Partial | Met | Met | Field-level rules exist only implicitly: secrets redacted in every response (`lib/redact.ts:26-34`, REQ-045), strict body schemas; not written as a field-access policy. | Documented (D-420): SAD 11.1 field-level rules. |
| V8.2.1 | Met | Met | Met | Every platform route maps to an action; unmapped routes are 403 for keys and sessions (`auth-prehandler.ts:167-171,252-256`); `decide()` the single rule set. | - |
| V8.2.2 | Met | Met | Met | Workspace check + per-workflow grants resolved from route params (`auth-prehandler.ts:257-266,287-311`); RLS restrictive policy per workspace (D-287). | - |
| V8.2.3 | Met | Met | Met | Response mappers redact secret fields for all callers (`lib/redact.ts`), `.strict()` bodies reject unknown fields; decision identity fields are server-set (REQ-214). | - |
| V8.3.1 | Met | Met | Met | All checks in the api's onRequest hook and services (`auth-prehandler.ts`); console only renders. | - |
| V8.4.1 | Met | Met | Partial | Keys and sessions held to the served workspace (`auth-prehandler.ts:163-166`, `permissions.ts:129-130`), RLS restrictive policies with transaction-local `relay.workspace_id` (D-287). | - |

### V9 Self-contained tokens

| Requirement | At assessment | Now | Multi mode | Evidence | Change or reason |
|---|---|---|---|---|---|
| V9.1.1 | Met | Met | Met | Only self-contained token consumed is the OIDC ID token; signature verified against JWKS (`oidc-client.ts:263-266,303-309`). Relay's own tokens are reference tokens. | - |
| V9.1.2 | Met | Met | Met | oauth4webapi 3.8.9 `checkSigningAlgorithm` uses the IdP's `id_token_signing_alg_values_supported` (fallback RS256) and `supported()` admits only RS/PS/ES/EdDSA, never `none` or HS. | - |
| V9.1.3 | Met | Met | Met | Keys come only from `jwks_uri` of the discovered, configured issuer over https (`config.ts` OIDC checks, `oidc-client.ts:258-266`); oauth4webapi ignores `jku`/`x5u`/`jwk` headers. | - |
| V9.2.1 | Met | Met | Met | oauth4webapi `validateJwt` checks `exp`, `nbf`, `iat`; flow cookie age checked server-side (`oidc-flow.ts:43-44`). | - |
| V9.2.2 | Met | Met | Met | ID token used only to authenticate; access token discarded; session cookie, API key (`rly_` + checksum) and demo token are distinct formats checked by distinct paths. | - |
| V9.2.3 | Met | Met | Met | `aud` (and `azp`) checked against `RELAY_OIDC_CLIENT_ID` by openid-client; `iss` against the configured issuer. | - |
| V9.2.4 | N/A | N/A | N/A | Relay issues no self-contained tokens. | - |

### V10 OAuth and OIDC

| Requirement | At assessment | Now | Multi mode | Evidence | Change or reason |
|---|---|---|---|---|---|
| V10.1.1 | Met | Met | Met | apps/api/src/lib/oidc-client.ts:117-139: the access, refresh and ID tokens from `authorizationCodeGrant` stay in the api process. Only the verified iss, sub, email and name are used, and the browser gets only a Relay session cookie (apps/api/src/controllers/oidc-controller.ts:90-93). No token is stored or logged (oidc-controller.ts:81). | - |
| V10.1.2 | Met | Met | Met | oidc-client.ts:92-96: state, nonce and PKCE verifier come from openid-client `randomState/randomNonce/randomPKCECodeVerifier` (32 CSPRNG bytes each) and are new for each flow. They are bound to the user agent in a `__Host-relay_oidc` cookie (Secure, HttpOnly, SameSite=Lax, 600 s) at apps/api/src/lib/oidc-flow.ts:23-27. Age is checked on the server and a doubled cookie is refused (oidc-flow.ts:37-46, session-token.ts `cookieFrom`). The cookie is cleared on success and on failure (oidc-controller.ts:51-54, 92). | - |
| V10.2.1 | Met | Met | Met | PKCE S256 (oidc-client.ts:101-102) plus `expectedState` checked at oidc-client.ts:117-121. A callback without a flow cookie is refused (oidc-login-service.ts:123). | - |
| V10.2.2 | N/A | N/A | N/A | Relay is configured with exactly one issuer (`RELAY_OIDC_ISSUER`, apps/api/src/config.ts:78, 478). Defence in depth: oauth4webapi:2088 validates the `iss` response parameter, and requires it when the AS advertises `authorization_response_iss_parameter_supported`. | - |
| V10.3.1 | N/A | N/A | N/A | Relay is not an OAuth resource server. Platform routes accept API keys, the demo token or session cookies (apps/api/src/services/api-key-auth-service.ts, session-auth-service.ts), never OAuth access tokens. | - |
| V10.3.2 | N/A | N/A | N/A | Same as V10.3.1: no access tokens are accepted. | - |
| V10.3.3 | N/A | N/A | N/A | Same as V10.3.1. (The RP-side equivalent, identifying users by iss+sub, is Met under V10.5.2.) | - |
| V10.3.4 | N/A | N/A | N/A | Same as V10.3.1. | - |
| V10.4.1 | N/A | N/A | N/A | AS requirement; Relay is not an AS. As a client, Relay sends one fixed, pre-registered redirect URI that the config checks (config.ts:445-458). | - |
| V10.4.2 | N/A | N/A | N/A | AS requirement (authorization code single use is the provider's job). | - |
| V10.4.3 | N/A | N/A | N/A | AS requirement. (Relay's own flow state expires after 600 s, oidc-flow.ts:11.) | - |
| V10.4.4 | N/A | N/A | N/A | AS requirement. Relay uses only `response_type=code` (oidc-client.ts:100), with no implicit or password grant. | - |
| V10.4.5 | N/A | N/A | N/A | AS requirement. Relay is a confidential client and discards refresh tokens (it never refreshes). | - |
| V10.4.6 | N/A | N/A | N/A | AS requirement. Relay as a client always sends S256 PKCE (oidc-client.ts:101-102). | - |
| V10.4.7 | N/A | N/A | N/A | AS requirement. Relay uses no dynamic client registration. | - |
| V10.4.8 | N/A | N/A | N/A | AS requirement. Relay keeps no refresh tokens. | - |
| V10.4.9 | N/A | N/A | N/A | AS requirement. | - |
| V10.4.10 | N/A | N/A | N/A | AS requirement. Client side: Relay authenticates to the token endpoint with its client secret (openid-client defaults to client_secret_post when a secret is passed, oidc-client.ts:73). | - |
| V10.4.11 | N/A | N/A | N/A | AS configuration. Relay requests only `openid email profile` (oidc-client.ts:47; docs/RUNBOOK.md:378). | - |
| V10.5.1 | Met | Met | Met | `expectedNonce` is passed at oidc-client.ts:120, and oauth4webapi:1433 refuses a nonce mismatch. ID token signature verified against JWKS (`enableNonRepudiationChecks`, oidc-client.ts:77-80). | - |
| V10.5.2 | Met | Met | Met | Accounts are found by `(issuer, subject)` (oidc-login-service.ts:133, `user_identities` key). The email is used only once to link an SSO-only user, and only when `email_verified === true` (oidc-login-service.ts:136-146, oidc-client.ts:137). It is never re-read afterwards, and local-login users are never linked by email. | - |
| V10.5.3 | Met | Met | Met | `oidc.discovery(s.issuer, ...)` (oidc-client.ts:72-81). oauth4webapi:305 refuses metadata whose `issuer` doesn't match the configured URL exactly. The issuer must be https (config.ts:436-443). | - |
| V10.5.4 | Met | Met | Met | oauth4webapi:1300-1308 checks that `aud` contains the client_id, and :1446 checks `azp`. Both run inside `authorizationCodeGrant` (oidc-client.ts:117). | - |
| V10.5.5 | N/A | N/A | N/A | No OIDC back-channel (or front-channel) logout endpoint exists. A grep for backchannel, logout+jwt and end_session finds nothing; Relay logout only deletes its own session row. | - |
| V10.6.1 | N/A | N/A | N/A | OP requirement; Relay is not an OpenID Provider. (It requests `code` only.) | - |
| V10.6.2 | N/A | N/A | N/A | OP requirement. | - |
| V10.7.1 | N/A | N/A | N/A | AS consent requirement; Relay is not an AS. | - |
| V10.7.2 | N/A | N/A | N/A | AS consent requirement. | - |
| V10.7.3 | N/A | N/A | N/A | AS consent requirement. | - |

### V11 Cryptography

| Requirement | At assessment | Now | Multi mode | Evidence | Change or reason |
|---|---|---|---|---|---|
| V11.1.1 | Partial | Met | Met | KEK lifecycle is documented in pieces: generation, storage as env or file, rotation with `RELAY_SECRETS_KEK_PREVIOUS` and rewrap, and retirement (docs/RUNBOOK.md:283-290, DECISIONS.md D-310). There is no single key-management policy naming custodians, rotation cadence or destruction for the KEK, demo token, OIDC client secret, backup passphrase, TOTP seeds and webhook signing keys, and nothing references SP 800-57. | Documented (D-420): SAD 11.1 key management. |
| V11.1.2 | Partial | Met | Met | The algorithms are known, but they are scattered: envelope AES-256-GCM (packages/clients/src/secrets/envelope.ts:11-14), argon2id (apps/api/src/lib/password.ts:1-18), SHA-256 token/key hashes (session-token.ts:21, api-key.ts:53), HMAC-SHA256 webhooks (standard-webhooks.ts:40), HMAC-SHA1 TOTP (totp.ts:18), backup AES-256-CBC+PBKDF2 (scripts/db-pitr.sh:75), and IdP JWKS. No inventory lists each key, where it may be used and what data it protects. | Documented (D-420): SAD 11.1 cryptographic inventory. |
| V11.2.1 | Met | Met | Met | Only node:crypto (OpenSSL), @node-rs/argon2, openid-client/oauth4webapi/jose, and the openssl CLI for backups. TOTP is RFC 4226 truncation over node:crypto HMAC, tested against the RFC vectors (totp.ts:1-23, D-288). There are no custom primitives. | - |
| V11.2.2 | Partial | Exception | Exception | Versioned and rotatable in several places: the sealed-value format byte (envelope.ts:16), the KEK id plus previous-KEK unwrap and rewrap tool (envelope.ts:87-112, RUNBOOK:289), and argon2 PHC strings (password.ts:3-4). Gaps: there is no data-key (DEK) rotation or value re-encryption ("No value is re-encrypted", RUNBOOK:289). Session and API-key hashes are bare SHA-256 with no algorithm tag. TOTP is fixed to SHA-1. | accepted: KEKs rotate; workspace data keys and token hashes have no rotation path or algorithm tag yet. |
| V11.2.3 | Partial | Exception | Exception | Everything Relay controls is at least 128-bit: AES-256, SHA-256, HMAC-SHA256, 256-bit session tokens (session-token.ts:7), about 131 unstored bits in API keys (api-key.ts:10-11), a 160-bit TOTP key with HMAC-SHA1. ID token signatures use whatever key the IdP publishes, and RS256 with RSA-2048 is about 112-bit. Relay doesn't pin `id_token_signed_response_alg` or check the key size. | accepted: The ID token signing algorithm is the provider's choice. |
| V11.3.1 | Met | Met | Met | No ECB anywhere. App encryption is GCM (envelope.ts:11). Backups use CBC with PKCS#7 padding offline, with no oracle (db-pitr.sh:75). No RSA encryption is used. RS256 (PKCS#1 v1.5 *signatures*) on IdP ID tokens is the provider's choice and isn't encryption padding. | - |
| V11.3.2 | Partial | Exception | Exception | The app uses only AES-256-GCM (envelope.ts:11-63). Backups and PITR WAL archives use `openssl enc -aes-256-cbc` (scripts/db-pitr.sh:75-77; SAD.md:813). | P9: Backups use AES-256-CBC without a MAC; the ciphertext SHA-256 is checked before restore. Moving to authenticated encryption is in the REQ-272 off-site proposal. |
| V11.3.3 | Partial | Exception | Exception | Secrets-store values and DEKs are AEAD (GCM) with AAD binding the row (envelope.ts:38-63, 115-120). Backup files are CBC without a MAC. A base backup's SHA-256 is stored *encrypted* beside it, which is an ad-hoc check and not an approved MAC. WAL files rely on gzip CRC (db-pitr.sh:4, SAD.md:813), which doesn't stop deliberate tampering. | P9: As V11.3.2. |
| V11.4.1 | Met | Met | Met | SHA-256 for all hashing (session-token.ts:21, api-key.ts:53, secret-compare.ts:3, audit-repository.ts:93, rate-limit-repository.ts:30). HMAC-SHA256 for webhooks. SHA-1 appears only inside HMAC for RFC 6238 TOTP, which is still approved for HMAC. CRC-32 in API keys is a typo check, documented as not a security boundary (api-key.ts:11-12). No MD5. | - |
| V11.4.2 | Met | Met | Met | argon2id at @node-rs/argon2 defaults: m=19456 KiB, t=2, p=1, the OWASP baseline (password.ts:1-18; library defaults confirmed in its index.d.ts). PHC strings let the parameters be raised later. | - |
| V11.4.3 | Met | Met | Met | Integrity and data authentication use SHA-256 or HMAC-SHA256 (256-bit): the audit hash chain (audit-repository.ts:93), canonical JSON hashes (canonical-json.ts:18), webhook signatures, and GCM tags of 128 bits. The KEK id is truncated to 64 bits (envelope.ts:80), but it is only an identifier and plays no integrity role. | - |
| V11.4.4 | Partial | Met | Met | The only password-to-key derivation is the backup passphrase: PBKDF2-HMAC-SHA256 with `-iter 10000` (db-pitr.sh:75). That is far below the OWASP 600k for PBKDF2-SHA256, justified only because the passphrase "is random (RUNBOOK)". The script checks the file's mode (db-pitr.sh:63-69) but not its strength, so a memorable phrase is accepted. | Fixed (D-406): `db:pitr base` and `wal` refuse a passphrase under 32 characters. |
| V11.5.1 | Met | Met | Met | Every secret comes from `crypto.randomBytes`: session tokens (32 B, session-token.ts:16), API keys (base62 without bias, api-key.ts:28-38), TOTP seeds (20 B, totp.ts:43), webhook secrets (24 B, compile-service.ts:40), DEKs (32 B, envelope.ts:35), and OIDC state/nonce/verifier (openid-client, 32 B). UUIDs and `Math.random` are used only for ids and retry jitter (poll-loop.ts:74, unit-of-work.ts:50), never as secrets. | - |
| V11.6.1 | Met | Met | Met | Relay generates no asymmetric keys. Symmetric keys come from the CSPRNG (envelope.ts:35), and the KEK must be 32 random bytes, not a passphrase (D-310). Signatures are verified by jose/oauth4webapi against the IdP's JWKS (oidc-client.ts:77). | - |

### V12 Secure communication

| Requirement | At assessment | Now | Multi mode | Evidence | Change or reason |
|---|---|---|---|---|---|
| V12.1.1 | Met | Met | Met | The api is plain HTTP behind a TLS-terminating proxy. The documented Caddy config (docs/RUNBOOK.md:525-535) uses Caddy defaults: TLS 1.2 minimum, TLS 1.3 preferred. compose publishes the api only on 127.0.0.1 (compose.yaml:115). | - |
| V12.1.2 | Met | Met | Met | Caddy's default suites are AEAD-only ECDHE (forward secrecy) with server preference (RUNBOOK:529-535). | - |
| V12.1.3 | N/A | N/A | N/A | No mTLS client-certificate authentication anywhere. | - |
| V12.2.1 | Met | Met | Met | TLS ends at Caddy, which redirects HTTP to HTTPS automatically. The production profile sends `Strict-Transport-Security: max-age=31536000; includeSubDomains` (apps/api/src/app.ts:86-91, 224-228). `__Host-`/Secure cookies (oidc-flow.ts:26). OIDC issuer and redirect must be https outside loopback (config.ts:426-458). | - |
| V12.2.2 | Met | Met | Met | Caddy obtains publicly trusted ACME certificates (RUNBOOK:529). | - |
| V12.3.1 | Partial | Met | Met | Inbound TLS is done at the proxy. OIDC discovery, token and JWKS calls must be https (config.ts:436-443). Gaps: (a) Postgres connections carry no TLS guidance, and nothing sets or requires `sslmode`. The RUNBOOK "Database roles" section (:246-255) is silent, and a grep for sslmode in apps/packages finds nothing. (b) Workflow `http_request`/`notify`/`order_action` URLs may be `http:` to public hosts in production (packages/engine/src/executors/http-request.ts:28-35), and so may `AI_BASE_URL`/`OTEL_EXPORTER_OTLP_ENDPOINT` (worker config.ts:67,73). | Documented (D-420): RUNBOOK "TLS and the reverse proxy": Postgres on another host with `sslmode=verify-full`. |
| V12.3.2 | Met | Met | Met | A grep for `rejectUnauthorized`, `NODE_TLS_REJECT_UNAUTHORIZED` and `checkServerIdentity` finds nothing. The SSRF-guarded undici agent swaps only `lookup` and keeps SNI and certificate checks (packages/clients/src/http/ssrf-guard.ts:142-186). `NODE_EXTRA_CA_CERTS` is set only for the image build step (apps/api/Dockerfile:12-15). | - |
| V12.3.3 | Partial | Exception | Exception | Internal hops are plain HTTP: proxy to api (RUNBOOK:527), worker to Prism-lite (compose.yaml), OTLP to Jaeger, the Prometheus scrape of `/metrics`, and api/worker to Postgres (see V12.3.1). They stay on loopback or a private Docker bridge (compose.yaml ports bound to 127.0.0.1, METRICS unpublished :114,:148). | accepted: On one host every internal hop is loopback or a Docker bridge; the RUNBOOK says what to do when a hop leaves the host. |
| V12.3.4 | N/A | N/A | N/A | No internal TLS is in use, so there are no internal certificates to pin (the gap is recorded under V12.3.3). | - |

### V13 Configuration

| Requirement | At assessment | Now | Multi mode | Evidence | Change or reason |
|---|---|---|---|---|---|
| V13.1.1 | Partial | Met | Met | The SAD system context (docs/architecture/SAD.md:99-121) still shows the v1 demo-token picture. It lists the mock world, the AI provider and Jaeger, but not the OIDC provider (discovery, JWKS, token endpoint), Postgres, Prometheus scraping, a KMS, or user-supplied destinations: `http_request`/`notify` URLs from definitions, which the SAD notes only in section 11 (:1325). | Documented (D-420): SAD 2 context table and diagram list the OIDC provider, workflow URLs, the proxy, Postgres logins and the backup host. |
| V13.2.1 | Partial | Exception | Exception | Each process has its own database login (relay_api_login / relay_worker_login / relay_purge_login, RUNBOOK:246-255, D-285), but they use static passwords. Prism-lite uses a static key. `/metrics` and OTLP are unauthenticated (metrics-server.ts:11-13), relying on loopback or an unpublished port. | accepted: Internal services use individual least-privilege logins on a private network, without client certificates. |
| V13.2.2 | Met | Met | Partial | Separate NOLOGIN group roles with pinned grants and RLS: relay_api (column-level UPDATE, workspace RLS), relay_worker (SELECT-only on secrets, pending-only approvals policy), relay_purge, with SECURITY DEFINER key lookups (DECISIONS D-285, :1180; RUNBOOK:246-255). Containers run read-only with cap_drop ALL and no-new-privileges as `node` (compose.yaml:12-18, Dockerfile `USER node`). Deployment must use the per-process logins (graded compose uses the owner). | - |
| V13.2.3 | Partial | Met | Met | Production refuses a weak demo token (config.ts:31, REQ-079). Nothing stops production from running on the compose default `postgres://relay:relay@…` owner credentials. compose.yaml:38 sets `POSTGRES_PASSWORD: relay`, and compose passes `RELAY_PROFILE` through, so `RELAY_PROFILE=production docker compose up` runs production on default credentials. | Fixed (D-406): A default or weak database login is a start-up warning under production. |
| V13.2.4 | Partial | Exception | Partial | Egress control is a denylist plus an exception list. The production SSRF guard refuses private, loopback, link-local and reserved ranges, and `RELAY_SSRF_ALLOWLIST` only exempts internal `host:port` pairs (specs/requirements.md:934-940, ssrf-guard.ts:142-186). Any public host is reachable from a published definition, by design. AI and OIDC endpoints are operator config. | P7: As V1.3.6: an egress allowlist belongs at the firewall or forward proxy (RUNBOOK "Outbound traffic"). |
| V13.2.5 | Partial | Exception | Partial | Same as V13.2.4. The api's own outbound calls are fixed by config (OIDC issuer, AI_BASE_URL). The worker's are definition-driven and limited only by the private-range denylist. | P7: As V13.2.4. |
| V13.3.1 | Partial | Met | Met | The KEK comes from env or `RELAY_SECRETS_KEK_FILE`, a Docker/K8s secret (config.ts:96, RUNBOOK:287). The KMS seam exists but has no implementation (envelope.ts:66-76). Other secrets (DB passwords, `RELAY_OIDC_CLIENT_SECRET`, `AI_API_KEY`, demo token) are plain env vars with no `_FILE` variant. TOTP seeds are stored raw in `user_credentials.totp_secret` (packages/db/src/schema/tables.ts:193; D-288 trade-off, never closed). No secrets in source apart from graded demo fixtures (pack seeds, compose relay/relay). | Fixed (D-409): TOTP secrets sealed under the KEK; `_FILE` for the demo token, OIDC client secret and `AI_API_KEY`. |
| V13.3.2 | Met | Met | Met | The secrets API is write-only, and `secrets:manage` is admin/owner only. The worker role gets SELECT only, and the api may update only status/revoked_at (D-310, DECISIONS.md:1432). The KEK is given only to api and worker. The rewrap tool refuses RLS-limited roles. The purge login is kept separate from the api (RUNBOOK:344). | - |
| V13.4.1 | Met | Met | Met | `.dockerignore` excludes `.git`, `.github`, `.env*`, docs and specs. The runtime image copies only `pnpm deploy` output, `pack/data` and the console dist (apps/api/Dockerfile). The console static server uses `dotfiles: 'ignore'` (apps/api/src/console.ts:58). | - |
| V13.4.2 | Met | Met | Met | Images set `NODE_ENV=production` and start `node dist/main.js` with no inspector. There are no debug routes. Error bodies never carry message or stack (app.ts:185). `/ops/flags` sits behind auth (ops-routes.ts:26-45). Source maps are not served (console.ts:60). | - |
| V13.4.3 | Met | Met | Met | @fastify/static is registered without `list` (default off) and with `index: ['index.html']`. Unknown files and refused paths return 404 (console.ts:43-58). | - |
| V13.4.4 | Met | Met | Met | No route registers TRACE (grep finds no `.all(` and no TRACE method). Fastify answers 404 to unrouted methods. | - |
| V13.4.5 | Met | Met | Met | `RELAY_DOCS_AUTH` defaults on in production, so `/docs` needs a credential (packages/contract/src/flags.ts:145-150, RUNBOOK:545). `/metrics` uses its own listener, loopback by default and unpublished in compose (metrics-server.ts:11-13, config.ts:52). `/health` and `/ready` are public by intent and carry no data (ops-routes.ts:10-23). | - |

### V14 Data protection

| Requirement | At assessment | Now | Multi mode | Evidence | Change or reason |
|---|---|---|---|---|---|
| V14.1.1 | Partial | Met | Met | SAD.md:760-790 (Data governance, D-123) classifies Secret / Personal / Business / Operational and where personal data lands. But the table is v1-only: the v2 data (argon2 hashes and TOTP secrets in `user_credentials` SAD.md:731, session token hashes, API key hashes, secrets-store ciphertext and wrapped DEKs, `RELAY_SECRETS_KEK`, `RELAY_OIDC_CLIENT_SECRET`, Standard Webhooks signing secrets, `audit_events` rows that carry approval comments, OTLP headers) is not classified, and no privacy regime (e.g. GDPR, which REQ-267 erasure implies) is named | Documented (D-420): SAD data governance: v2 additions and regulations in scope. |
| V14.1.2 | Partial | Met | Met | SAD.md:766-771 "Handling" column covers logging, API access and retention per class; backups encrypted (SAD PITR table, `openssl enc -aes-256-cbc`); secrets store sealed under KEK (REQ-223). No per-class statement for encryption at rest of the database/volume, integrity, or who may read logs holding Personal data | Documented (D-420): SAD data governance: protection at rest and integrity per class. |
| V14.2.1 | Met | Met | Met | Credentials are headers only: Bearer/API key (routes/auth-prehandler.ts:105-120), `X-Relay-Secret` and webhook-signature headers (routes/trigger-routes.ts:156-170), HttpOnly cookie (lib/session-token.ts:55). Erasure subject is in the body (contract/retention.ts:35-40). List filters (contract/runs.ts:187-217) hold no secrets. The OIDC callback's `code`/`state` query is protocol-mandated and its query is never logged (app.ts:192-221) | - |
| V14.2.2 | Met | Met | Met | No server-side response cache in the api; session-authenticated responses get `private, no-store` (auth-prehandler.ts:238), auth/OIDC answers `no-store` (auth-controller.ts:40, oidc-controller.ts:36); Authorization-bearing responses are not storable by shared caches (RFC 9111 3.5). The documented proxy is a plain Caddy `reverse_proxy` with no cache (RUNBOOK.md:529-535) | - |
| V14.2.3 | Met | Met | Met | Console has no third-party origin: CSP `default-src 'self'; connect-src 'self'` (console.ts:20); no analytics code in apps/console. Payload egress to the model provider is a documented, operator-chosen flow (`AI_PROVIDER=direct/prism`, SAD.md:790, LLM02 row SAD.md:1937); OTel spans carry no payloads (threat-model.md:80) | - |
| V14.2.4 | Met | Met | Met | Redaction as documented: pino `redact` paths (api observability/logger.ts:12-40, worker logger same list), secret `[Redacted]` on reads (REQ-045, lib/redact.ts), security events carry hashed `account_ref` only (security-events.ts:18-25); retention job and erasure implemented (services/retention-service.ts, erasure-service.ts, D-328/D-329); audit append-only grants (migrations/0020_audit_events.sql:148-153) | - |
| V14.3.1 | Met | Met | Met | Logout clears the HttpOnly cookie server-side (auth-controller.ts:96-106); console drops the React Query cache when a token is forgotten or a session leaves `signed_in` (console app/app.tsx:16-38); token lives in `sessionStorage` (main.tsx:17) and "Forget token" removes it (api/token-store.ts:23-27). No `Clear-Site-Data`, but client-side clearing works without the server | - |
| V14.3.2 | Partial | Met | Met | `no-store` is set for cookie sessions (auth-prehandler.ts:238), auth answers, 429s and API-key creation (api-key-controller.ts:57), but responses to Bearer demo-token and API-key requests (e.g. `GET /runs/{id}` with personal step data, read by the console in token mode) carry no `Cache-Control` at all | Fixed (D-406): Every platform answer is `cache-control: no-store`. |
| V14.3.3 | Met | Met | Met | Browser storage holds the Bearer token in `sessionStorage` (allowed: session token) and saved run-list filters in `localStorage` (hooks/use-saved-views.ts:13-34), whose values are limited to workflowId/status/error code/time/id prefix by `RunListQuery` (contract/runs.ts:187-217). Session cookie is HttpOnly | - |

### V15 Secure coding and architecture

| Requirement | At assessment | Now | Multi mode | Evidence | Change or reason |
|---|---|---|---|---|---|
| V15.1.1 | Not met | Met | Met | SAD.md:1961-1975 (Supply chain) and SAD.md:2419 cover pinning, frozen installs and a manual `pnpm audit`, but define no remediation time frames for vulnerable components nor a general update cadence ("monthly `pnpm outdated`" is only the fallback if no bot) | Documented (D-420): SAD 11.1 patch timeframes. |
| V15.1.2 | Partial | Exception | Exception | Direct deps inventoried with exact versions (SAD.md:2079 on), `pnpm-lock.yaml` with integrity hashes for every package, `.npmrc` `save-exact=true`, `engine-strict`, `onlyBuiltDependencies`. Release images carry a BuildKit SBOM (REQ-271); the source tree has no CycloneDX SBOM; registry trust is implicit (default npmjs) | P4: Release images carry an SBOM (REQ-271); the source tree still has none. |
| V15.1.3 | Met | Met | Met | SAD.md:2029 (13.1.9 Consumption bounds) names the expensive paths (model calls, upstream calls, bulk actions, SSE streams, login argon2, exports) and the defenses: async worker queue, step cap, timeouts, `max_tokens`, response cap, `RELAY_MAX_READY_JOBS` admission, per-key/IP rate limits, bulk rate per second | - |
| V15.2.1 | Partial | Met | Met | `pnpm audit --prod` today: 0 critical, 0 high, 3 moderate (`glob` <13.0.7 and `minimatch` <11.0.1, transitive under `@opentelemetry/auto-instrumentations-node` > resource-detector-gcp > gaxios > rimraf, and api tooling). Without V15.1.1 time frames compliance can't be shown, and `pnpm audit` is not a CI step (D-220, SAD.md:2370) | Fixed (D-408): `pnpm audit:prod` (high and critical) in CI and `ci:local`; the patch timeframes are in SAD 11.1. |
| V15.2.2 | Met | Met | Partial | Built: `RELAY_RATE_LIMITS` on in production (lib/rate-limiter.ts:171-182, auth-prehandler.ts:150-154), queue admission 503 `queue_full` (`RELAY_QUEUE_ADMISSION`), login throttle before argon2 (REQ-216), body limits and 15 s request timeout (app.ts:79,103), DB statement/lock/idle timeouts (config.ts), `RELAY_EVENTS_MAX_STREAMS`, `RELAY_BULK_RATE_PER_SECOND`, list `limit` <= 200 | - |
| V15.2.3 | Partial | Met | Met | Images ship only `dist` + prod deps via `pnpm deploy --prod` (apps/api/Dockerfile, package.json `files`); source maps not served (console.ts allowedPath); `/docs` behind auth (`RELAY_DOCS_AUTH`), `/metrics` on an internal port. But the one-shot migrate step always publishes the pack's demo seeds, whatever the profile (apps/worker/src/migrate.ts:21, setup/migrate-and-seed.ts:51): `wf_support_triage` and `wf_expense_approval` are published webhook workflows whose `X-Relay-Secret` (`whsec_triage_501`, `whsec_expense_774`) is public in pack/data/seed_workflows.json, so anyone can start runs (and spend model tokens) on a production deploy. Also the full-power demo token stays enabled in production unless `RELAY_DEMO_TOKEN_DISABLED=true` (flags.ts) | Fixed (D-406): No demo seeds under production unless `RELAY_SEED_DEMO=true`. |
| V15.3.1 | Met | Met | Met | Responses are serialized through Zod `strictObject` contract schemas (fastify-type-provider-zod serializerCompiler, app.ts) and hand-written mappers (controllers/run-mappers.ts, workflow-mappers.ts, approval-mappers.ts); `RunSummary` omits snapshot and input (contract/runs.ts:218); secrets redacted (REQ-045) | - |
| V15.3.2 | Partial | Met | Met | Worker outbound calls use undici `request`, which follows no redirects (clients/http/exchange.ts:146-182); OIDC via openid-client/oauth4webapi uses `redirect: 'manual'`. Prism-lite add-on calls upstream providers with global `fetch` and the default `redirect: 'follow'`, carrying `Authorization: Bearer <apiKey>` (apps/prism-lite/src/clients/upstream-client.ts:59-66) | Fixed (D-406): Prism-lite refuses upstream redirects. |
| V15.3.3 | Met | Met | Met | Every owned request body and query is `z.strictObject` (only `WorkflowListQuery` and `RunQuery` are loose, both read-only queries: contract/workflows.ts:82, runs.ts:162); server-owned fields (status, workspace, decided_by, timestamps) are never taken from bodies; the api's DB role has column-limited grants (RUNBOOK.md:248, 0020 migration:149) | - |
| V15.3.4 | Met | Met | Met | Fastify `trustProxy` is exactly `RELAY_TRUSTED_PROXIES` (app.ts:232), empty trusts none, `/0` refused (config.ts `isAddressOrRange`); `req.ip` is used for logs, security events and the `/hooks` per-IP limit (security-events.ts:41, rate-limiter.ts:179); RUNBOOK.md:537-543 documents the proxy address per topology | - |
| V15.3.5 | Met | Met | Met | TypeScript `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` (tsconfig.base.json:6-8), `typescript-eslint` `strictTypeChecked` (eslint.config.js:260); no loose `==`/`!=` in apps/packages src; all inputs typed by Zod; secrets compared by sha256 + `timingSafeEqual` (lib/secret-compare.ts) | - |
| V15.3.6 | Met | Met | Met | Fastify JSON parser with `__proto__`/`constructor` set to `error` (app.ts:308); definition params refuse own `__proto__` (engine/definition/definition.ts:38-41); templates read own properties only (templates/resolve.ts:37,142); secret-ref `setAt` uses `Object.hasOwn` + `fromEntries` (secrets/secret-ref.ts:106-123). Remaining dynamic-key writes (e.g. worker step-service.ts:791 `outputs[s.nodeId]`) can at most change that one object's prototype, not `Object.prototype` | - |
| V15.3.7 | Met | Met | Met | One source per parameter: JSON-only body parser (app.ts:310), strict query schemas reject repeated params (an array fails a string schema), path params typed; repeated credential headers are joined, not first/last-picked, so they fail the compare (trigger-routes.ts:29-31) | - |

### V16 Security logging and error handling

| Requirement | At assessment | Now | Multi mode | Evidence | Change or reason |
|---|---|---|---|---|---|
| V16.1.1 | Partial | Met | Met | Pieces exist but are scattered: log fields and levels (SAD.md:1333, D-120), where logs land and who reads them (SAD.md:787-788), json-file rotation 3x10 MB (compose.yaml:6-9, SAD.md:1509), audit events storage/retention/seals (SAD.md:1315-1316), security events (SAD.md:1313), OTel off by default. No single inventory, and stdout log retention/access in a production deploy (not compose) is unstated | Documented (D-420): SAD 11.1 log inventory. |
| V16.2.1 | Met | Met | Partial | pino lines carry `time` (ISO), `service`, `worker_id`, `request_id`, `trace_id`, `run_id`, `step_seq`, `user_id`/`session_id`/`api_key_id` when known (auth-prehandler.ts:141-142, 228-229), `client_ip` on security events; audit rows add actor, channel, target, request and trace ids (SAD.md:1315) | - |
| V16.2.2 | Partial | Met | Met | Timestamps are UTC ISO-8601 (`pino.stdTimeFunctions.isoTime`, api logger.ts:53, worker logger.ts:49); audit `occurred_at` is DB `timestamptz`; lockout uses DB time so replicas agree (SAD.md:1313). Prism-lite logs epoch ms (UTC). Clock synchronisation of hosts is nowhere documented | Documented (D-420): RUNBOOK: hosts run NTP. |
| V16.2.3 | Met | Met | Met | Code writes logs only to stdout (pino default destination), OTLP when `OTEL_ENABLED` (documented, off by default), and the `audit_events` table; all three are documented (SAD 12, SAD.md:787-788, 1315) | - |
| V16.2.4 | Met | Met | Met | One JSON format via pino across api, worker, prism-lite, migrate (`JSON.stringify` lines, migrate.ts:9); shared field names (D-120), `trace_id` correlation recipe in RUNBOOK.md:17 | - |
| V16.2.5 | Met | Met | Met | `REDACT_PATHS` covers Authorization, `X-Relay-Secret`, trigger/secret fields, http node headers, passwords, `err.where` (api logger.ts:12-40); request serializer logs method/url/ip only, not headers; OIDC callback query masked (app.ts:192-221); security events can't carry email/secret by type, email only as 16-hex SHA-256 `account_ref` (security-events.ts:18-25); personal payloads only at debug (SAD.md:787) | - |
| V16.3.1 | Partial | Met | Met | Local and OIDC sign-in success/failure: log line + audit row with method (auth-controller.ts:77, login-service.ts:284-294, auth-audit.ts), failures as security events; API-key and session requests tag `api_key_id`/`user_id`. Gaps: (a) a request authenticated by the demo token is not marked in any log line (auth-prehandler.ts:123-127 sets the actor only in a WeakMap); (b) a wrong or missing `X-Relay-Secret` or bad webhook signature on `/hooks` (trigger-service.ts:132-140, 220-273) is only a 401/403 in the access log, not a `security_event` | Fixed (D-406): Demo-token log lines carry `auth: "demo_token"`; `webhook_rejected` is a security event. |
| V16.3.2 | Met | Met | Met | Route-level authorization refusals are security events: `api_key_forbidden` (auth-prehandler.ts:158-176), `session_forbidden` with reason `role:<action>`/`not_member`/`no_session_route` (auth-prehandler.ts:240-270), `csrf_rejected`; the self-approval refusal (approval-service.ts:187-195) is logged as a 403 access-log line carrying `user_id` | - |
| V16.3.3 | Partial | Met | Met | Documented events (SAD.md:1313) are all emitted. Bypass/anti-automation attempts are not: 429s from the `/hooks` per-IP and per-workflow limits and the API-key limit (rate-limiter.ts:153-181, auth-prehandler.ts:150-153) and validation refusals produce only access-log status lines, so an operator alerting on `security_event`/`relay_security_events_total` misses them | Fixed (D-406): `rate_limited` is a security event. |
| V16.3.4 | Met | Met | Met | Unhandled errors logged once at error level and answered generically (app.ts:166-188, frameworkErrors handler); DB outages logged (`database unavailable`); outbound transport/TLS failures become `UpstreamError` with cause and the worker logs `step retry scheduled`/`run ended` with `error_code` (exchange.ts:64-100, step-service.ts:528-536, 750); SSRF blocks are `destination_blocked`; OIDC metadata failures logged (oidc-controller.ts:59-82) | - |
| V16.4.1 | Met | Met | Met | All logging is structured pino JSON, so CR/LF and quotes in values are escaped; user values never form the message string; the migrate step uses `JSON.stringify` (migrate.ts:9) | - |
| V16.4.2 | Partial | Exception | Exception | Audit trail: api/worker roles have SELECT/INSERT only, no UPDATE/DELETE (0020_audit_events.sql:148-153), hash-chained seals with `GET /audit-events/verify` (SAD.md:1315-1316). Application stdout logs sit in Docker json-file on the host, readable and deletable by anyone with Docker or root on that host | accepted: Logs on the host are as safe as the host; the audit trail is hash-chained. |
| V16.4.3 | Not met | Exception | Exception | Logs go to stdout/json-file on the same host; nothing ships them elsewhere by default (compose.yaml:6-9). OTLP export carries traces, not logs. Audit rows live in the same Postgres | P8: Shipping logs to another host is the operator's service; the RUNBOOK says how. |
| V16.5.1 | Met | Met | Met | Error handler maps only Fastify parser errors to 4xx and everything else to `internal_error` / "Internal error", never the message or stack (app.ts:156-188); DB failures become `database_unavailable`; malformed URL and long params answered without echo (app.ts:236-252); D-135 error map | - |
| V16.5.2 | Met | Met | Met | Timeouts on every outbound call (exchange.ts:168), capped retries with backoff, Prism-lite provider fallback, DB loss answered 503 with `/ready` failing and the worker backing off (RUNBOOK.md:90-92), queue admission, OIDC discovery failure answered as "could not start" (oidc-controller.ts:59) | - |
| V16.5.3 | Met | Met | Met | Auth hook is an async onRequest: any throw becomes a 500 before the handler, never a pass (app.ts:383, auth-prehandler.ts); SSRF guard fails the whole name if one address is blocked (ssrf-guard.ts:139); approval gate is a DB check in the action's transaction and refusals roll back (approval-service.ts:175-215, D-006); signed webhook with the store off is refused, never accepted unsigned (trigger-service.ts:208-237) | - |

### V17 WebRTC

| Requirement | At assessment | Now | Multi mode | Evidence | Change or reason |
|---|---|---|---|---|---|
| V17.1.1 | N/A | N/A | N/A | Relay has no WebRTC, TURN, media or signaling component (no such code or dependency in apps/ or packages/) | - |
| V17.2.1 | N/A | N/A | N/A | No DTLS / media server (no WebRTC) | - |
| V17.2.2 | N/A | N/A | N/A | No DTLS-SRTP media server (no WebRTC) | - |
| V17.2.3 | N/A | N/A | N/A | No SRTP media server (no WebRTC) | - |
| V17.2.4 | N/A | N/A | N/A | No SRTP media server (no WebRTC) | - |
| V17.3.1 | N/A | N/A | N/A | No WebRTC signaling server; the SSE stream `GET /events` is not signaling (and is capped by `RELAY_EVENTS_MAX_STREAMS`) | - |
| V17.3.2 | N/A | N/A | N/A | No WebRTC signaling server | - |
