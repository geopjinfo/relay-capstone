<!-- doc: vetted 2026-12-09 -->
# ADR-0012: Tenancy model

- **Status:** Accepted (D-2000, D-2001; webhook limits D-2176).
- **Date:** 2026-12-09

## Context

v2 built the org > workspace > project hierarchy (migrations 0003, 0043, 0046), workspace row-level security on every tenant table (REQ-219, `relay.workspace_id`), per-workspace data keys for secrets (REQ-223), and per-workspace budgets, rate limits, concurrency and throttle keys. The api still serves one workspace: repositories are built with `DEFAULT_SCOPE` (`ws_default`) in the composition root, the worker's role reads every workspace, and the hosted trial runs a separate stack per demo account. Hosting Relay for the public, and a self-hoster with several teams, both need many orgs on one install without a second codebase.

## Decision

1. **One build, two modes.** `RELAY_TENANCY=single|multi`, `single` by default. Single is multi with exactly one org and sign-up off: one code path, one test suite, RLS active in both. `RELAY_PROFILE=graded` refuses `multi`, so the pack contract (`POST /hooks/{workflowId}` with `X-Relay-Secret`, client-chosen workflow ids, response shapes) never meets it.
2. **Multi needs a hardened install.** It refuses to start unless `RELAY_PROFILE=production`, the api's database role is held by the workspace policies (not a superuser, `BYPASSRLS` role or table owner), the worker's `RELAY_SSRF_GUARD` is on and it has an email transport, and `RELAY_DEMO_TOKEN` and `RELAY_HOSTED_DEMO` are unset. Shared bearer tokens act as `ws_default`, so on a multi install they would reach one tenant with no user behind them.
3. **Boundaries.** The org is the account, quota, plan and billing boundary. The workspace stays the isolation boundary that RLS enforces. Quotas roll up from workspaces to the org.
4. **Shared database.** One Postgres with RLS on `workspace_id` for the api and worker roles. Every account belongs to an org; signing up alone creates a personal org of one.
5. **404 across tenants.** A resource in another tenant answers not found, never forbidden, so ids can't be probed.
6. **Ids.** In multi mode the server assigns workflow ids (`wf_<ulid>`) and the definition's `id` becomes a slug unique per workspace. Single mode keeps client-chosen ids exactly. Webhook URLs stay `/hooks/{workflowId}`: a generated id is unguessable, so no tenant slug is needed in the path. An id has 80 random bits, so guessing one is out of reach, and the per-address limit runs before the workflow lookup, so every probe of an unknown id is counted at the install's limit. Each workflow keeps its own limit, set by its workspace, so one tenant's traffic never spends another's (REQ-766).
7. **Worker under RLS.** The worker sets `relay.workspace_id` from the claimed job row in each job transaction, right after the fenced UPDATE, and its role gets restrictive workspace policies, in both modes. It runs tenant code (HTTP, code steps, agents), so code alone isn't a wall.
8. **Fair share.** A per-org running cap and round robin across orgs with due work, inside the existing `FOR UPDATE SKIP LOCKED` claim with `lease_version` fencing, behind `RELAY_FAIR_CLAIM` until the noisy-neighbour drill passes. With one org it is a no-op.
9. **Hosted AI is BYOK.** Tenant runs use the tenant's own model keys or the mock; the operator's key only when a plan includes it, and that spend is metered.

## Request flow

Principal resolver → tenant context `(user, org_id, workspace_id, role)` → scoped unit of work (`set_config('relay.workspace_id', …, true)` before the first statement) → repositories. Routes without a session (`/hooks/{workflowId}`, vendor webhooks, Slack and Teams callbacks, inbound email, approval links, invite tokens) find their workspace through narrow `SECURITY DEFINER` functions that return only the workspace id, then run scoped. The worker takes its workspace from the claimed job row.

## Alternatives

| Option | Why not |
|---|---|
| Database per tenant | Strongest isolation, but migrations fan out per tenant and connection counts grow with tenants. Kept as the silo option: an enterprise tenant gets its own single-mode deployment |
| Schema per tenant | The same migration and connection costs, plus catalog bloat |
| A separate fork or product for hosting | Two codebases drift; single would stop being tested as the multi path |
| Citus or sharding | One Postgres carries the measured load (`docs/CAPACITY.md`) |
| Composite workflow key `(workspace_id, id)` | Rewrites the 8 foreign keys into `workflows` and every run lookup |
| Tenant slug in webhook URLs | Changes the pack's webhook path for no gain once ids are generated |
| Worker unrestricted, isolation by code | The worker runs tenant-supplied steps; one missed filter is a cross-tenant read |

## Consequences

- Every route and background job needs a tenant context. `DEFAULT_SCOPE` survives only in the composition root as the single-mode fallback, and a lint rule keeps it there.
- The cross-tenant leak suite becomes a permanent CI cost: every production operation is called as tenant A with tenant B's ids.
- Metrics stay low-cardinality (no workspace label on histograms); per-tenant usage is read from the database.
- The graded path is untouched in single mode, and the single-mode pin suite runs on every v3 change.

## Verification

Single-mode pin suite (graded suite, production suite and smoke on the pinned test-id set), the RLS coverage lint on every migration, API, database and side-channel leak suites, the noisy-neighbour drill, kill -9 and two-worker drills with two orgs, and the single to multi upgrade drill.

## Migration path

Single to multi needs no data migration: `org_default` becomes tenant one. Multi back to single is allowed only while one org exists. An enterprise tenant moves to its own single-mode deployment through org export and import.
