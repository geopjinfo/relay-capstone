<!-- doc: vetted 2026-12-11 -->
<p align="center">
  <img alt="Relay: durable AI workflows that survive kill -9" src="docs/assets/banner.svg" width="100%">
</p>

<p align="center">
  <a href="https://github.com/geopjinfo/relay-capstone/actions/workflows/ci.yml"><img alt="CI status" src="https://github.com/geopjinfo/relay-capstone/actions/workflows/ci.yml/badge.svg?event=pull_request"></a>
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-7a4ecf?style=flat-square&labelColor=16171a"></a>
  <img alt="TypeScript 6.0 strict" src="https://img.shields.io/badge/TypeScript-6.0%20strict-3e4043?style=flat-square&labelColor=16171a&logo=typescript&logoColor=white">
  <img alt="Node.js 26.14" src="https://img.shields.io/badge/Node.js-26.14-3e4043?style=flat-square&labelColor=16171a&logo=nodedotjs&logoColor=white">
  <img alt="pnpm 9.15" src="https://img.shields.io/badge/pnpm-9.15-3e4043?style=flat-square&labelColor=16171a&logo=pnpm&logoColor=white">
  <img alt="PostgreSQL 16" src="https://img.shields.io/badge/PostgreSQL-16-3e4043?style=flat-square&labelColor=16171a&logo=postgresql&logoColor=white">
  <img alt="Fastify 5" src="https://img.shields.io/badge/Fastify-5-3e4043?style=flat-square&labelColor=16171a&logo=fastify&logoColor=white">
  <img alt="React 19" src="https://img.shields.io/badge/React-19-3e4043?style=flat-square&labelColor=16171a&logo=react&logoColor=white">
  <img alt="Vitest 5" src="https://img.shields.io/badge/Vitest-5-3e4043?style=flat-square&labelColor=16171a&logo=vitest&logoColor=white">
  <a href="#api-documentation"><img alt="OpenAPI 3.1" src="https://img.shields.io/badge/OpenAPI-3.1-3e4043?style=flat-square&labelColor=16171a&logo=openapiinitiative&logoColor=white"></a>
  <a href="#setup"><img alt="Docker Compose with offline mocks" src="https://img.shields.io/badge/Docker%20Compose-offline%20mocks-3e4043?style=flat-square&labelColor=16171a&logo=docker&logoColor=white"></a>
</p>

<p align="center">
  <a href="#setup"><b>Quickstart</b></a> ·
  <a href="#api-documentation"><b>API</b></a> ·
  <a href="#architecture"><b>Architecture</b></a> ·
  <a href="#run-state-machine"><b>State machine</b></a> ·
  <a href="#exactly-once-recovery-approach"><b>Recovery</b></a> ·
  <a href="#known-limitations"><b>Limitations</b></a> ·
  <a href="#docs"><b>Docs</b></a>
</p>

# Relay

<!-- claim: readme-intro -->
Relay is a durable workflow engine with AI decision nodes. You define a workflow as typed nodes, start it from a webhook or the API, and a worker runs it step by step. Every step is saved, so a killed worker resumes without repeating side effects at any service that honours the step key. AI steps must return schema-valid JSON, and sensitive actions wait for a human approval that the engine enforces. [Proof](docs/proof.md#claim-readme-intro)

It's a pnpm TypeScript monorepo: `apps/api` (Fastify), `apps/worker`, `apps/console` (React), `packages/engine`, `packages/db`, `packages/contract` and `packages/clients`, on Postgres 16. The provided pack (contract, seeds, mock world, mock LLM, smoke test) is in [pack/](pack/), unedited.

To try it without installing anything, open the hosted trial at [relay.georgepj.me/console/#/try](https://relay.georgepj.me/console/#/try). It runs the showcases against stand-in services, with an email outage and Recover. Kill worker is left out there on purpose: it needs the Docker socket, which a shared host shouldn't hand to a container. Run the kill drill on your own machine with [Setup](#setup).

<!-- claim: readme-stats -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/stats-dark.svg">
  <img alt="0 duplicate effects after a live kill -9 drill, 28 of 28 pack smoke checks, 53 of 53 Must Have requirements with a test, 87 s from a fresh clone to a green smoke test" src="docs/assets/stats-light.svg" width="100%">
</picture>

The numbers come from the [verification report](docs/verification-report.md), recorded on core compose for the `v1.0-graded` tag. [Proof](docs/proof.md#claim-readme-stats)

## What it does

<!-- claim: readme-features -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/features-dark.svg">
  <img alt="Six capabilities: Postgres queue with leased workers, effectively-once side effects, approval gates in the database, schema-checked AI steps, loops with a step cap, and stored run traces" src="docs/assets/features-light.svg" width="100%">
</picture>

[Proof](docs/proof.md#claim-readme-features)

## How a run moves

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/flow-dark.svg">
  <img alt="Define typed nodes with POST /workflows, trigger with POST /hooks/{id}, a worker claims the job with FOR UPDATE SKIP LOCKED, and after kill -9 another worker reclaims it and the receiver replays the reused Idempotency-Key" src="docs/assets/flow-light.svg" width="100%">
</picture>

Each step has a detailed section below: [API documentation](#api-documentation) for the routes, [Architecture](#architecture) for the processes, [Run state machine](#run-state-machine) for the statuses and [Exactly-once recovery approach](#exactly-once-recovery-approach) for the crash window.

## Setup

You need Docker with Compose. For the checks and host runs, also Node 26.14.0 (`.node-version`), pnpm 9.15 (through Corepack 0.37.0, which Node 26 no longer bundles: `npm install --global --ignore-scripts corepack@0.37.0 && corepack enable`) and Python 3.

```bash
cp .env.example .env
# set a strong token: the api runs NODE_ENV=production in compose and refuses a weak one
sed -i "s|^RELAY_DEMO_TOKEN=.*|RELAY_DEMO_TOKEN=$(openssl rand -base64 32)|" .env
docker compose up -d --build --wait
set -a; . ./.env; set +a          # export RELAY_DEMO_TOKEN for the next command
pnpm verify:smoke                 # the pack's smoke test against the api on 8080
```

`docker compose up` starts Postgres, the mock world (9210), the mock LLM (9001), a one-shot `migrate` service that applies the migrations and inserts the four seeds, then the api on `127.0.0.1:8080` and the worker. Everything runs offline on the mocks. A fresh clone to a green smoke test (28 passed) took 87 s on a 4 vCPU Linux machine with the base images already pulled ([verification report](docs/verification-report.md#run-details)).

Then open the console at `http://localhost:8080/console/` and paste the token. The page itself needs no auth; every data call it makes does.

| Task | Command |
|---|---|
| Install for host runs | `pnpm install --frozen-lockfile` |
| Test (unit, integration, e2e; integration and e2e start Postgres with Docker) | `pnpm test`, or `pnpm test:unit`, `test:int`, `test:e2e` |
| Graded suite only, no add-on tests | `pnpm test:graded` |
| Lint, typecheck, build | `pnpm lint`, `pnpm typecheck`, `pnpm build` |
| The whole CI gate locally | `pnpm ci:local` (needs Docker: it ends with the graded gate) |
| Graded gate in one command: graded suite, stack with smoke and duplication check, live kill -9 and two-worker drills | `pnpm gate:graded` (`--skip-suite` skips the suite; behind a TLS proxy set `RELAY_BUILD_CA_FILE`) |
| Smoke test, duplication check | `pnpm verify:smoke`, `pnpm verify:dup` (reset the mock world with `POST /admin/reset` before a drill, as `verify:stack` does) |
| Build, start and verify the stack in one go | `pnpm verify:stack` (`--down` cleans up after) |
| Kill-and-resume drill | `curl -X POST localhost:9210/admin/reset` first (the duplication check groups by action and payload, so smoke-test effects would read as duplicates), trigger `wf_slow_fulfillment`, `docker kill --signal=KILL relay-worker-1`, `docker compose up -d worker`, `pnpm verify:dup` ([procedure](docs/PLAYBOOK.md#kill--9-drill-req-008-req-009-req-026)) |
| Mock world and mock LLM without compose | `pnpm mock:world`, `pnpm mock:llm` |
| Migrate and seed a host database | `pnpm db:migrate`, `pnpm db:seed` |
| Back up and restore the compose database | `pnpm db:backup`, `pnpm db:restore <file> --yes` (RUNBOOK, Backup and restore) |
| Point-in-time recovery and restore drills | `pnpm db:pitr base\|wal\|restore\|drill` (RUNBOOK, Point-in-time recovery) |

Behind a TLS-intercepting proxy, the image build's `pnpm install` needs the proxy's CA: build each image with `docker build --secret id=extra_ca,src=<ca.pem> -f apps/<api|worker>/Dockerfile -t relay-<api|worker>:local .`, then `docker compose up -d --wait`.

Config comes from env, validated at startup: a bad value stops the process and names the variable. The schema is [SAD.md section 13](docs/architecture/SAD.md#13-configuration-and-deployment); [.env.example](.env.example) lists every variable for host runs, and compose sets the container URLs itself. Ports, stack and owners are in [PROJECT_PROFILE.md](PROJECT_PROFILE.md). The scripted demo is [docs/DEMO.md](docs/DEMO.md), and what to do when something breaks is [docs/RUNBOOK.md](docs/RUNBOOK.md).

## Console

The console is served by the api at `/console/`. It lists workflows and runs, shows each run's step trace with every send attempt, and lets an approver decide pending approvals.

In the signed-in console, open **Settings → Admin** for workspace roles, API keys, secrets, webhooks and schedules. Owners and admins manage these settings in production. **Workspace overview** shows the workspace name and ID. Production owners and admins can use **Runtime limits** to see quota values and their sources, edit database-backed quotas, and create overrides for defaults. **Security** uses the same editor for session idle timeout, maximum lifetime, and Relay TOTP enrolment for admins and owners. The API reports inherited values as organization settings. Environment overrides show the variable to change. The profile and rate limit window are read-only, and **System** shows the boot profile and the API's feature flags. In production, open **Features** under System to see the full flag registry, each boot environment variable, the profile default and availability, and the current values and sources the API reports. When run retention is enabled, **Data and retention** lets production owners and admins set how long finished runs are kept and erase runs by ID or subject.

The screenshots below show the demo-token console running the seeds against the mock world.

| A run parked on its approval gate | Deciding the approval |
|---|---|
| [![Run detail for wf_expense_approval waiting at finance_gate](docs/images/console-run-waiting.png)](docs/images/console-run-waiting.png) | [![Pending approvals with Approve and Reject](docs/images/console-approvals.png)](docs/images/console-approvals.png) |
| **A step that ran out of retries while the mock world was down** | **Runs and workflows** |
| [![Run detail with six upstream_network attempts on the same idempotency key](docs/images/console-run-failed.png)](docs/images/console-run-failed.png) | [![Runs list](docs/images/console-runs.png)](docs/images/console-runs.png) [![Workflows list](docs/images/console-workflows.png)](docs/images/console-workflows.png) |

The failed run shows the recovery model at work: six attempts of `approved_notice`, all with the key `{run_id}:3`, so if any had landed, the receiver would have replayed it instead of sending twice.

## Demo workflows

The four seeds from the pack load on first start, published, with their ids unchanged. Reproduce each one against the mock world with [docs/DEMO.md](docs/DEMO.md), which has the commands and the output from a dry run.

| Workflow | Trigger | Shows |
|---|---|---|
| `wf_support_triage` | webhook | AI classification, branching, the refund approval gate and injection payloads (needs a real model for the happy path) |
| `wf_expense_approval` | webhook | A condition that sends large expenses to a human approval |
| `wf_slow_fulfillment` | manual | Three side effects around a 20 s delay: the kill-and-resume drill |
| `wf_runaway` | manual | A loop that the step cap (12) stops with `max_steps_exceeded` |

## API documentation

Interactive docs: Swagger UI at [`/docs`](http://localhost:8080/docs) and the OpenAPI JSON at `/docs/json`, generated from the route schemas and served without auth. The committed snapshot is [apps/api/openapi.json](apps/api/openapi.json); a test fails when the routes drift from it, and `pnpm openapi:update` rewrites it.

The production profile's document is committed as [apps/api/openapi.production.json](apps/api/openapi.production.json), and `@relay/sdk` ([packages/sdk](packages/sdk)) is a typed client generated from it with openapi-typescript and openapi-fetch:

```ts
import { createRelayClient } from '@relay/sdk';

const relay = createRelayClient({ baseUrl: 'http://localhost:8080', token: process.env.RELAY_TOKEN });
const { data, error } = await relay.POST('/workflows/{workflowId}/trigger', {
  params: { path: { workflowId: 'wf_order_fulfillment' } },
  body: { input: { order_id: 'ord_1' } },
});
```

Paths, parameters, bodies and responses are all typed, and an error status comes back as `error` rather than a throw.

The same package builds definitions in TypeScript (REQ-503). Nodes are keyed by id and edges by the same ids, so an edge to a missing node, or a `condition` without both branches, fails to compile. `ref()` writes a template path. Publish validation stays on the server:

```ts
import { approval, checkDefinition, condition, defineWorkflow, notify, ref, webhook } from '@relay/sdk';

const amount = ref('trigger.body.amount_usd');
const expenses = defineWorkflow({
  id: 'wf_expenses', name: 'Expenses', entry: 'is_large', limits: { max_steps: 20 },
  trigger: webhook({ secret: process.env.EXPENSES_HOOK_SECRET ?? '' }),
  nodes: {
    is_large: condition({ left: amount, op: 'greater_than', right: '100' }),
    finance_gate: approval({ message: `Expense of $${amount}` }),
    notice: notify({ channel: 'email', to: ref('trigger.body.employee_email'), message: `Approved: $${amount}` }),
  },
  edges: { is_large: { on_true: 'finance_gate', on_false: 'notice' }, finance_gate: 'notice' },
});
const { valid, errors } = await checkDefinition(relay, expenses);
```

`/workflows/validate` is served under the production profile only, and `checkDefinition` throws `RelayApiError` on any status other than 200, unlike the client's own calls. To use the SDK in a project outside this repo, `pnpm sdk:pack` writes a tarball to `dist/sdk` that any package manager installs; see [packages/sdk/README.md](packages/sdk/README.md). [packages/sdk/examples/pack-seeds.ts](packages/sdk/examples/pack-seeds.ts) writes the four pack seeds this way, and a test holds them equal to the JSON.

In production, owners and admins manage the roster under **Settings → Admin → Access → Members and roles**. Only owners can change ownership. Invitations bind a role to an email for 24 hours and return a token once. The recipient accepts through the API with a session from a verified OIDC sign-in. See [Workspace invitations in the runbook](docs/RUNBOOK.md#workspace-invitations).

With `RELAY_WORKSPACE_PROJECTS=true` in production, a signed-in session reads `GET /organization`, `GET /workspace` and `GET /projects`, and filters `GET /workflows?project_id=` with or without paging. Workspace owners and admins rename the workspace, create, rename and delete projects, and move a workflow with `PUT /workflows/{workflowId}/project`. Renaming the organization also needs an organization owner or admin. Every workspace has a default project that can't be deleted, and new workflows land in it. Projects nest like folders up to five levels deep (`parent_id` on create and `PATCH /projects/{id}`), and `include_subprojects=true` widens the workflow filter to a whole subtree. Admins can also cap a member below admin inside a project with a project grant (`PUT /projects/{id}/grants/{userId}`). In the console, **Settings → Admin → Projects** shows the tree for admins to create, rename, move and delete projects and to set caps per project, and the workflows list opens a project as a folder. Each write is audited. See [Projects in the runbook](docs/RUNBOOK.md#projects).

In production, a workspace owner or admin session can view quota values and their sources at `GET /settings/runtime` or `GET /settings/runtime/{key}`. Use `PUT /settings/runtime/{key}` with the observed version to update a quota. The API applies database changes without a restart and gives explicit env overrides precedence. The profile and rate limit window are read-only. Organization owners and admins set inherited values at `PUT /settings/org/{key}`; each setting says whether a workspace may override them, and every read names its source (`env`, `workspace`, `org` or `default`). `GET /settings/export` answers the workspace's own values as a settings document, and `POST /settings/import` diffs one (`apply: false`) or writes every change in one transaction with the observed versions (`apply: true`). `GET /settings/limits` lists every limit the api enforces (the three rate limits, their window, queue admission and the request body size) with its value, source, env variable and whether its flag has it on. See [Runtime quotas in the runbook](docs/RUNBOOK.md#rate-limits).

The `relay` CLI ([apps/cli](apps/cli)) runs on the same client. It reads `RELAY_URL` and `RELAY_TOKEN`, or the login `relay login` saved:

```bash
echo "$RELAY_TOKEN" | pnpm relay login --url http://localhost:8080   # saved 0600, for that url only
pnpm relay validate my-workflow.json        # publish's checks, nothing stored
pnpm relay publish wf_order_fulfillment
pnpm relay trigger wf_order_fulfillment --input '{"order_id":"ord_1"}' --tail
pnpm relay tail run_01J...                  # follow a run until it ends
pnpm relay pull wf_order_fulfillment        # serving version to relay/workflows/<id>.json, saved test cases to relay/tests/<id>/
pnpm relay pull --all                       # every workflow, one file each
pnpm relay diff relay/workflows/wf_order_fulfillment.json --exit-code
pnpm relay test relay/workflows/wf_order_fulfillment.json --fixtures fixtures.json   # simulate, no server; an "expect" in the file makes it a test case
pnpm relay preview --base origin/main --out preview.md   # a PR's changed workflows: checks, diff, narration, test cases
pnpm relay deploy-changed                                # deploy workflows changed since Relay last deployed them
pnpm relay deploy relay/workflows/wf_order_fulfillment.json   # validate, update, publish, save changed test cases
pnpm relay run wf_order_fulfillment --input '{"order_id":"ord_1"}'
pnpm relay export --out bundle.json          # every serving workflow and the secret names they use, no values
pnpm relay import bundle.json --map-secrets STRIPE_KEY=PAY_TOKEN --dry-run   # then without --dry-run
pnpm relay discover wf_chat_intake          # when to use a workflow, its input and examples
pnpm relay settings export --out settings.yaml   # the workspace's own runtime settings
pnpm relay settings import settings.yaml --apply # show the diff, then write it in one transaction
```

Exit codes: 0 success, 1 refused or the run didn't succeed, 2 usage, 3 `tail` timed out, 4 `diff --exit-code` or `settings import --exit-code` found changes. Secrets stay `[Redacted]` in pulled files and diffs; a secret-only change needs `deploy --force`. To keep workflows in Git, commit `relay/relay.config.json` (`{"repository": "https://github.com/you/flows"}`) at the repository root: `deploy` of a committed file then sends its commit and links the workflow to the file, so the console shows it as managed in Git and refuses edits ([Workflows kept in Git](docs/RUNBOOK.md#workflows-kept-in-git)). On pull requests, the `relay-preview` Action comments with what each changed workflow now does, whether publish would accept it, and its simulated test cases, with no server and no secret ([Pull request previews](docs/RUNBOOK.md#pull-request-previews)). Versioning: the pack routes stay unprefixed and frozen, and v2 only adds routes and optional fields ([D-320](DECISIONS.md)).

To use the CLI without the repo, build the single-file bundle and run it through `pnpm dlx`:

```bash
pnpm cli:bundle                              # apps/cli/dist/bundle: relay.mjs, package.json, licences
(cd apps/cli/dist/bundle && pnpm pack)       # relay-cli-<version>.tgz
pnpm dlx "file:$PWD/apps/cli/dist/bundle/relay-cli-0.0.0.tgz" test my-workflow.json   # dlx needs an absolute path
```

| Route | Does |
|---|---|
| `GET /workflows`, `POST /workflows` | List workflows; create a draft in the seed shape |
| `GET /workflows/{id}`, `PUT /workflows/{id}` | Read one (webhook secret shown as `[Redacted]`); replace its definition. A `PUT` on a published workflow moves it back to `draft` until it's published again; runs already started keep their snapshot (D-024). Under `production` with `RELAY_LIVE_EDIT`, the edit changes only the draft and the published version keeps serving (REQ-220) |
| `POST /workflows/{id}/publish` | Validate and publish; 422 with a distinct code per problem, including a template that names an unknown node or isn't a path. Warnings (a sensitive node with no approval before it, one approval reused by a second sensitive node, a limit that isn't enforced yet, or an AI node in a workflow with `max_ai_tokens: 0`) come back in `warnings` and don't block |
| `POST /workflows/{id}/trigger` | Manual trigger, body `{"input": {...}}`; 202 with `run_id`. Under the production profile an optional `Idempotency-Key` header makes a retry with the same body return the first run (`Idempotent-Replayed: true`) for 24 h; another body with that key is 422 (REQ-229). Under production, while `RELAY_MAX_READY_JOBS` (10,000) runs already wait for a worker, a new run is refused with 503 `queue_full` and `Retry-After` (REQ-261) |
| `POST /hooks/{workflowId}` | Webhook trigger, checked against `X-Relay-Secret`; 401 or 403 without the right one |
| `GET /runs`, `GET /runs/{runId}` | Run history, newest first with a cursor and filters (`status`, `trigger`, `errorCode`, `createdFrom`, `createdTo`, `idPrefix`; in production also `unacknowledged` and `retrying`, and each row's `retry`); one run with its snapshot and full step trace, or `?steps=summary` without step payloads |
| `GET /runs/{runId}/steps/{stepSeq}` | One step of a run in full |
| `GET /stats` | Overview numbers for runs created in a window (default the last 24 hours): counts by status and trigger, success rate, p50/p95 duration, AI tokens, approvals pending, hourly or daily series |
| `GET /stats/failures` | Dead-letter view with `RELAY_FAILURE_ROUTING` enabled in production (REQ-238). Groups failed runs by error code with counts, most recent failure time, workflow and run ids, and the number that got a handler run. Requires `runs:read` |
| `POST /runs/{runId}/cancel` | 200 if no worker holds the run, 202 if one does, 409 if it already ended |
| `GET /approvals?status=pending`, `GET /approvals/{id}` | Pending approvals (add `limit` or `cursor` for keyset pages); one approval |
| `POST /approvals/{id}/approve`, `/reject` | Decide once; a second decision gets 409 `approval_already_decided` |
| `GET /health`, `GET /ready` | Liveness; readiness, which checks Postgres |
| `GET /ops/flags` | The api's `RELAY_PROFILE` and every feature flag with its value and source (`default` or `env`); behind the Bearer token, never on `/health` or `/ready` |
| `POST /workflows/validate`, `GET /catalog` | Production profile only (REQ-222): publish's checks on a definition in the body, with nothing stored (`{valid, errors, warnings}`); the node catalogs publish validates against, plus a JSON Schema and plain labels per node and trigger for the builder (REQ-311) |
| `GET /catalog/workflows` | Production profile only (REQ-621): published workflows a caller or agent can start, from their serving versions, with `usage` (when to use, input schema, examples), the trigger path, and whether a run can wait for approval, has side effects or calls a model; paged with `limit` and `cursor` |
| `input_invalid` on triggers | Production profile (REQ-622): a manual trigger or hook whose workflow declares `usage.input_schema` answers 422 naming the first bad field as `trigger.body.<field>` and starts nothing |
| `GET /workflows/{id}/versions`, `GET /workflows/{id}/versions/{version}`, `GET /workflows/{id}/diff?from&to`, `POST /workflows/{id}/versions/{version}/rollback` | Production profile only (REQ-221): version history newest first, one version (secret redacted), a structural diff between two versions or the draft, and rollback, which publishes an old version as the next one |
| `GET /workflows/{id}/schedule`, `POST /workflows/{id}/schedule/pause`, `POST /workflows/{id}/schedule/resume` | Production profile only (REQ-233): a schedule trigger's cron, zone, policies, next and last fire; pause stops it, resume starts it again from now |
| `GET /workflows/{id}/builder`, `PUT /workflows/{id}/builder/ui` | Production profile only (REQ-313): the workflow and its builder layout in one read; a save replaces the layout and needs `If-Match: <revision>` from the last read or save (0 for the first), else 409 `revision_conflict`. Never changes the definition, a version or a run |
| `POST /workflows/{id}/builder/draft/compile` | Production profile, `NL_COMPILER_ENABLED` on (REQ-562): compiles a description into the builder draft at `If-Match: <revision>`; the workflow itself doesn't change until commit. A refusal writes nothing |
| `GET`, `POST /workflows/{id}/comments`, `POST /workflows/{id}/comments/{threadId}/resolve`, `…/reopen` | Production with `RELAY_STEP_COMMENTS` (REQ-331): review threads on a workflow's steps, one level of replies, resolve and reopen, and `@email` mentions of workspace members. Takes `workflows:read`; at most 1,000 comments per workflow |
| `GET`, `PUT`, `DELETE /workflows/{id}/builder/draft`, `POST /workflows/{id}/builder/draft/commit` | Production profile only (REQ-314): the builder's autosaved draft, saved with `If-Match: <revision>` (0 to start) and never written to the workflow until commit, which applies it as `PUT /workflows/{id}` would (409 `workflow_changed` if the workflow changed after the draft started) |
| `PUT`, `DELETE /workflows/{id}/builder/presence`, `PUT /workflows/{id}/builder/lock` | Production with `RELAY_BUILDER_PRESENCE` (REQ-330): an open builder tab's heartbeat listing who else has the workflow open, and a 30-second soft edit lock that a second editor can take over; saves never read it |
| `GET`, `PUT`, `DELETE /workflows/{id}/intake-hold` | Production with `RELAY_INTAKE_HOLD` (REQ-385): holds a workflow's intake, so its new and never-started runs wait unclaimed until the release returns them in order; past `RELAY_MAX_HELD_RUNS` a held workflow refuses retryable triggers with 503 `queue_full` |
| `GET`, `POST /workflows/{id}/samples`, `GET`, `PUT`, `DELETE /workflows/{id}/samples/{sampleId}`, `PUT`, `DELETE /workflows/{id}/pins/{nodeId}` | Production profile only (REQ-334): the builder's named trigger samples and per-step pinned outputs, kept 30 days after the last save, at most 50 per workflow. Reading one sample's data takes `runs:read`. Test data only; no run reads them |
| `POST /workflows/{id}/sample-captures`, `GET /workflows/{id}/sample-captures/{captureId}`, `POST /capture/{token}` | Production profile with `RELAY_SAMPLE_CAPTURE` (REQ-336): a single-use, ten-minute capture address whose one JSON request becomes a trigger sample. The token is shown once, kept only as a hash and never logged; the capture starts no run |
| `GET /workflows/{id}/test-cases`, `PUT`, `DELETE /workflows/{id}/test-cases/{name}`, `POST /workflows/{id}/test-cases/run` | Production profile only (REQ-337): saved test cases, each the same JSON as a `relay/tests/<workflowId>/<name>.json` file, at most 20 per workflow, saved by `revision` (0 creates only). Run simulates every case against the stored definition and reports passes and missed expectations; nothing is sent |
| `GET /templates`, `GET /templates/{id}`, `GET /templates/{id}/thumbnail`, `POST /templates/{id}/simulate`, `POST /templates/{id}/instantiate` | Production profile with `RELAY_TEMPLATES` on (REQ-341): the checked-in templates, filtered by `q`, `trigger` or `uses`; one with its definition (secrets as placeholders) and SVG thumbnail; a named sample simulated as JSON Lines; and a draft made through the normal create path (`workflows:write`), moving to `_2`, `_3` on a taken id. A generated webhook secret is returned once. Reads and simulate need `workflows:read` |
| `POST /sandbox/simulate` | Every profile (REQ-333): runs a definition on the engine's own code with fakes (recorded sends, a model that answers from `output_schema`, a virtual clock, scripted approvals) and answers JSON Lines, one event per step and an `end` line. Stores nothing and calls nothing; at most 4 at once per api process (429) |
| `GET /runs/{id}/version` | Production profile only (REQ-374): `runs:read`; the version the run executes and the one its workflow serves now, either null when there is none |
| `GET /runs/{id}/steps/{seq}/retries` | Production profile only (REQ-386): `runs:read`; the retry policy the step ran under and, per attempt, whether it was retried, its wait range and why the last one stopped |
| `GET /runs/{id}/rerun/preview` | Production profile only (REQ-368): requires `runs:trigger` on the source run’s workflow. Returns the finished run’s side-effect lists, approval gates and possible repeat count without queuing work |
| `POST /runs/{id}/acknowledge` | Production profile only (REQ-372): the operator grant cancel takes; marks a finished run as seen with one `acknowledged` audit row and answers `{run_id, acknowledged_at}`, the first time on every call. The run never changes. `GET /runs?unacknowledged=true` leaves acknowledged runs out |
| `POST /runs/{id}/rerun` | Production profile only (REQ-230): body `{"confirm": true, "input"?: {...}, "version"?: "original" \| "current"}`; 202 with the new `run_id`, `rerun_of` and `workflow_version`. Only a finished run; the original never reopens |
| `POST /bulk-actions/cancel`, `POST /bulk-actions/rerun`, `GET /bulk-actions/{id}`, `POST /bulk-actions/{id}/stop` | Production profile only (REQ-232): body `{"confirm": true, "filter": {...}, "expected_count"?: n}` (re-run also `"version"`), the filter taking the `GET /runs` names; 202 with `bulk_action_id` and `total`. The matched runs are frozen and worked in the background, one per transaction at a capped rate; `GET` shows progress, `stop` skips the rest |
| `GET /audit-events`, `GET /audit-events/verify`, `GET /audit-events/export` | Production profile only, owners and admins, never an API key (REQ-215b): the audit trail newest first with a cursor and filters (`from`, `to`, `actorType`, `actorId`, `area`, `action`, `targetType`, `targetId`, `channel`, `outcome`), each event marked `sealed` once hashed; a chain check over a time range that names the first broken seal; the filtered events as JSON Lines or CSV (at most 50,000), an export that is itself audited |
| `GET /approvals/decisions`, `GET /approvals/decisions/export` | Production profile only, `approvals:read` (REQ-371): decided approvals newest first, filtered by `decider`, `workflowId`, `outcome`, `from` and `to`, with a cursor; the export is the same as CSV (at most 10,000 rows, formula cells escaped) and is audited. |
| `GET /runs/{id}/approval-receipts` | Production with `RELAY_APPROVAL_RECEIPTS`, `runs:read` (REQ-383): the run's decisions as a hash chain with a consistency check. Approve and reject then refuse a `Relay-Context-SHA256` header that isn't the approval's `context_sha256` (409). |
| `GET /ai/requests` | Production profile with `RELAY_AI_GATEWAY` on, every workspace role, never an API key (REQ-419): the AI gateway's calls newest first with a cursor and filters (`from`, `to`, `route`, `connection`, `model`, `status`, `fallback`, `trace_id`, `run_id`, `step_seq`). Usage, cost and the step link per call, never prompt or answer text |
| `GET /settings/retention`, `PUT /settings/retention` | Production profile only, owners and admins, never an API key (REQ-267): `{"run_retention_days": 1..3650 \| null}`, null (the default) keeping every run. The api deletes finished runs older than that, with their steps and approvals, in batches as the purge role; audit events are kept |
| `POST /runs/{id}/erase`, `POST /data/erasure` | Production profile only, owners and admins, never an API key (REQ-267): erase one finished run now (`{"confirm": true}`), or the finished runs whose stored data mentions a person (`{"subject": "lena@example.com", "confirm": true}`, one batch per call, repeat while `more`). Deleted as the purge role; the subject is never stored |

The routes from the provided [API_CONTRACT.md](pack/docs/API_CONTRACT.md) keep its paths and shapes, unversioned at the root.

With `RELAY_WEBHOOKS=true` in production, owners and admins can subscribe an endpoint to run events from Settings → Admin → Outbound webhooks or through `/webhooks`. The Standard Webhooks sender retries delivery with the same `webhook-id` so receivers can deduplicate. See [Outbound webhooks](docs/RUNBOOK.md#outbound-webhooks).

With `RELAY_FAILURE_ROUTING=true` in production, set `"on_failure": {"workflow_id": "wf_handler"}` on a workflow and publish it. The named workflow uses `"trigger": {"type": "on_failure"}`. Failed runs send their details to the handler once. See [Failure routing](docs/RUNBOOK.md#failure-routing).

With `RELAY_AI_INPUT_GUARD=true` in production, set `"guards": {"ai_input": "record"}` or `"block"` on a workflow. Its `ai` steps then check the text their templates pull in against fixed injection rules. `block` fails a flagged step as `ai_input_flagged` before the model is called. The run trace shows the verdict as the step's `guard`.

- Auth: `Authorization: Bearer <RELAY_DEMO_TOKEN>` on every route except `/hooks`, `/health`, `/ready`, `/docs` and the console's static files.
- Errors: always `{"error": {"code", "message"}}`. The codes are listed in `/docs`.
- Every response carries `x-request-id`; send your own to correlate logs.
- Metrics (`/metrics`) listen on an internal port in each container, never on 8080.

```bash
curl -s -X POST localhost:8080/workflows/wf_slow_fulfillment/trigger \
  -H "Authorization: Bearer $RELAY_DEMO_TOKEN" -H "Content-Type: application/json" \
  -d '{"input": {"order_id": "ord_2003", "customer_email": "lena@example.com"}}'
# {"run_id":"run_…","status":"queued"}
```

## Architecture

The full design is [docs/architecture/SAD.md](docs/architecture/SAD.md). This is the short version for a reviewer.

**Context.** Relay sits between the people and callers who start and approve work, and the two outside systems it calls: the mock world (email, chat, orders, shipments) and an AI provider.

```mermaid
flowchart LR
  author[Workflow author] -->|REST + Bearer| relay
  caller[Webhook caller] -->|POST /hooks + X-Relay-Secret| relay
  approver[Approver / operator] -->|browser| relay
  relay[Relay<br/>api, worker, console, Postgres]
  relay -->|Idempotency-Key, timeout| world[Mock world :9210]
  relay -->|chat completions, timeout| ai[AI provider<br/>mock LLM :9001, real model,<br/>or Prism-lite :8090]
```

**Containers.** Two processes and one database. The api never runs a step; the worker never serves the public API.

```mermaid
flowchart TB
  console[apps/console<br/>Vite + React] -->|HTTP JSON + Bearer| api[apps/api<br/>Fastify]
  api --> pg[(Postgres 16<br/>store + queue)]
  worker[apps/worker<br/>claim, lease, run loop] --> pg
  api -.-> engine[[packages/engine]]
  worker --> engine
  worker -->|side effects| world[Mock world]
  worker -->|ai nodes| ai[AI provider]
```

**The five decisions that matter most.** The full list is under [Design decisions](#design-decisions).

1. Postgres is the store and the queue (D-002). A step's result and the job's next state commit together.
2. Persist the step and its key `{run_id}:{step_seq}` before the call, and reuse the key on every re-send (D-004).
3. Every write checks the lease's fencing token, `lease_version` (D-003), so a stalled worker can't overwrite progress.
4. The approval gate is a database check, not a prompt (D-006).
5. Every graded behaviour reproduces offline on the pack's mocks and an in-process fake model (D-010).

Where to read more: engine internals in SAD section 6, data model and data governance in section 7, crash windows in sections 9 and 10, security in 11 and 13.1.7, observability in 12, quality targets in 2, risks in 18.

## Deployment view

Local Docker Compose. Ports are published on `127.0.0.1` only, and every image is pinned by digest.

| Service | Profile | Port | Role |
|---|---|---|---|
| `postgres` | core | 5432 | Store and queue, volume `pgdata` |
| `mock-world` | core | 9210 | Provided side-effect target with an idempotency ledger |
| `mock-llm` | core | 9001 | Provided OpenAI-compatible mock (answers in prose, never JSON) |
| `migrate` | core | none | One-shot: migrations and seeds, before the api and worker start |
| `api` | core | 8080 | REST, webhook, console under `/console/`, `/docs` |
| `worker` | core | internal metrics only | Runs the steps; scale with `--scale worker=2` |
| `site` | site | 8085 | The landing page, static files behind Caddy (`--profile site`) |
| `jaeger` | addons | 16686, 4318 | Tracing UI and OTLP, with `OTEL_ENABLED=true`; a captured trace and the worker's metrics are in the [verification report](docs/verification-report.md#observability-snapshot) |
| `prometheus`, `grafana`, `loki`, `alloy` | observability | 9090, 3000 | SLOs, burn-rate alerts, the "Relay overview" dashboard and 7 days of shipped logs (REQ-273); set `GRAFANA_ADMIN_PASSWORD` first ([RUNBOOK](docs/RUNBOOK.md#slos-and-alerts)) |

The full diagram and which env each container gets are in [SAD.md section 13](docs/architecture/SAD.md#deployment-view).

### Tenancy

One build serves one org or many. `RELAY_TENANCY=single`, the default, is the install described above: one org (`org_default`) with one workspace (`ws_default`), and the graded profile only ever runs this way. `RELAY_TENANCY=multi` serves many orgs from the same api, workers and Postgres: the org is the account, plan and billing boundary, the workspace is the isolation boundary that row-level security enforces, an API key acts in its own workspace, a signed-in request names its workspace in `X-Relay-Workspace`, and another tenant's resources answer 404 ([ADR-0012](docs/adr/0012-tenancy-model.md)).

Multi mode needs the production profile and refuses to start without an api database login that RLS holds, the SSRF guard on with no allowlist, and an email sender, or with the demo token or the hosted trial on. Turn it on with `docker compose -f compose.yaml -f compose.multi.yaml up -d --wait`, or `deploy/helm/relay/values-multi.yaml` on Kubernetes, after setting what [RUNBOOK, Multi mode](docs/RUNBOOK.md#multi-mode) lists. People sign up into a personal org or join from an invite, org owners add workspaces and members, plan limits apply per org, and a platform operator can override an org's limits or suspend it. How it is built: [SAD, Tenancy in multi mode](docs/architecture/SAD.md#tenancy-in-multi-mode-v3-adr-0012). Running it, limits, troubleshooting and upgrading: [RUNBOOK, Multi-mode operations](docs/RUNBOOK.md#multi-mode-operations). Per-tenant numbers: [CAPACITY.md](docs/CAPACITY.md#per-tenant-numbers).

## Design decisions

Every decision, with its reason and trade-off, is in [DECISIONS.md](DECISIONS.md); the larger ones are ADRs in [docs/adr/](docs/adr/). The ones that shape the engine:

| | Decision |
|---|---|
| D-001 | Relay is the graded core; add-ons stay outside the engine and are off by default |
| D-002 | Postgres is the store and the queue (`SELECT ... FOR UPDATE SKIP LOCKED`), no broker |
| D-632 | [ADR-0008](docs/adr/0008-queue-and-scaling.md) keeps Postgres as the job queue and scales workers on due and leased jobs |
| D-003 | Leases with a fencing token (`lease_version`) |
| D-004 | Idempotency key is `{run_id}:{step_seq}`, persisted before dispatch |
| D-005 | Publish validation is structural; cycles are allowed |
| D-006, D-020, D-021 | The approval gate is a database check. The worker inserts `pending`, only the decision API decides, and a sensitive node runs only if the most recent gate before it was approved |
| D-007 | AI node: one repair retry with the validation errors, then the step fails |
| D-008 | Templates are path lookups only, no expression evaluation |
| D-009 | Run statuses are exactly the contract's six |
| D-010 | One `AiProvider` port: the mock LLM, a real pinned model or Prism-lite by config, and an in-process fake for tests |
| D-012 | Six attempts with exponential backoff and equal jitter, sized to outlast a 20 s outage |
| D-022, D-037 | One fenced transaction per checkpoint, two for a side effect; READ COMMITTED with the lock order jobs, approvals, runs |
| D-025 | Lease 20 s, heartbeat 5 s, both on the database clock |

## Run state machine

`queued`, `running`, `waiting_approval`, `succeeded`, `failed`, `cancelled`. The diagram is generated from the transition table in `packages/engine/src/state-machine/state-machine.ts`, and a test fails if this copy drifts from it.

```mermaid
stateDiagram-v2
  [*] --> queued: trigger (api)
  queued --> running: worker claims
  queued --> cancelled: cancel (api)
  running --> running: step committed
  running --> waiting_approval: approval node
  waiting_approval --> running: approve (api enqueues, worker resumes)
  waiting_approval --> cancelled: reject or cancel (api)
  running --> succeeded: last node done
  running --> failed: step failed, retries out, gate refused, cap hit, reclaim cap, snapshot mismatch
  running --> cancelled: cancel seen between steps (worker)
  running --> cancelled: cancel during a delay or retry wait (api)
  succeeded --> [*]
  failed --> [*]
  cancelled --> [*]
```

A delay or a retry wait keeps the run `running` with no worker holding it. Going over `max_steps` ends `failed` with `max_steps_exceeded` and a message naming the cap; a rejected approval and a cancel both end `cancelled`. Details: [SAD.md section 8](docs/architecture/SAD.md#8-run-state-machine).

## Exactly-once recovery approach

What Relay does is **effectively-once**: at-least-once dispatch from Relay plus an idempotent receiver. Exactly-once delivery over a network isn't possible; exactly-once effect at the receiver is, and the duplication check proves it.

- **Key scheme.** Every side effect (`notify`, `order_action`, non-GET `http_request`) carries `Idempotency-Key: {run_id}:{step_seq}`. A loop iteration gets a new `step_seq`, so it's a new effect; a retry or a resume of the same step reuses its key. The attempt number is never in the key.
- **Persist before dispatch.** The step row is committed with `status = 'dispatching'` and its key before the call. Then the call runs with no transaction open. Then the result is committed in a second, fenced transaction.
- **Fencing.** Every checkpoint starts with `UPDATE jobs ... WHERE lease_version = $n`. A worker that lost its lease writes nothing.
- **The crash window.** If the worker dies after the call landed and before the result was saved, the next worker finds the `dispatching` row and re-sends with the same key. The mock world sees a key it already has and replays the stored response, so the ledger shows one effect and one replay.

```mermaid
sequenceDiagram
  participant W1 as worker 1
  participant DB as Postgres
  participant M as mock world
  participant W2 as worker 2 (or W1 restarted)
  W1->>DB: commit step 3 dispatching, key run_x:3
  W1->>M: POST /shipments, Idempotency-Key: run_x:3
  M-->>M: executes, stores the response
  Note over W1: kill -9 here: effect happened, step not saved
  W2->>DB: claim the expired lease, lease_version + 1
  W2->>M: same key run_x:3
  M-->>W2: stored response, x-mockworld-replayed: true
  W2->>DB: commit step 3 succeeded, replayed = true
```

What it proved on core compose ([verification report section 2](docs/verification-report.md#2-kill-and-resume-drill-and-duplication-check)):

| Kill | Duplicates | Replays | Resume |
|---|---|---|---|
| `docker kill` during the 20 s delay of `wf_slow_fulfillment` | 0 | 0 | at `resume_at`; the parked job held no lease |
| `docker kill` with the shipment call in flight | 0 | 1 | reclaimed 19.7 s after the kill |
| Harness: killed right after each of the 3 side-effect calls | 0 | 1 each | one lease TTL |

`duplication_check.py` exited 0 every time. The same kills ran again on main from a fresh clone on 2026-12-09 with the same outcome: 0 duplicates, and the in-flight kill reclaimed 18.9 s after the kill with 1 replay ([verification report section 12](docs/verification-report.md#12-final-deliverable-run-2026-12-09)). Full design: [SAD.md section 9c](docs/architecture/SAD.md#9c-side-effect-crash-window-reclaim-the-exactly-once-recovery-approach).

## Verification

[docs/verification-report.md](docs/verification-report.md) has the smoke test output, the kill drills, the failure drills, injection testing, the key-scheme answer and the measured quality targets. Its section 12 is the final run of every graded check on current main from a fresh clone, real-model scenes included. Requirements and the test that proves each are in [specs/requirements.md](specs/requirements.md) and [docs/traceability.md](docs/traceability.md); test names cite their REQ id.

## Published proof

The numbers the [landing page](apps/site/index.html) publishes, each with the date, commit and command it came from. Every other claim on the landing page and in this README links its proof entry in [docs/proof.md](docs/proof.md), generated from `apps/site/src/claims.json`; the site serves the same list as its proof page. `apps/site/src/measured.json` is the list, and `test/unit/tooling/published-proof.test.ts` fails when this table, the page or a limit in the code drifts from it.

| What | Result | Date | Commit | Command | Record |
|---|---|---|---|---|---|
| Runs finished a second when every run makes one 200 ms outside call | 50 runs/s sustained, 53.1 runs/s peak | 2026-12-01 | [`3d0098ef`](https://github.com/geopjinfo/relay-capstone/commit/3d0098ef) | `RELAY_DEMO_TOKEN=... pnpm load --scenario 5 --url http://127.0.0.1:8080,http://127.0.0.1:8081 --stages 20,35,50,65 --stage-seconds 30 --latency-ms 200` | [E-013](EXPERIMENTS.md#e-013-saturation-with-injected-upstream-latency-where-throughput-stops-growing) |
| Runs finished a second at 10 workers, same 200 ms outside call | 81 to 85 runs/s peak, 0 duplicates in 19,726 runs | 2026-12-07 | [`77d63678`](https://github.com/geopjinfo/relay-capstone/commit/77d63678) | `pnpm bench:scale --streams 0` | [E-024](EXPERIMENTS.md#e-024-scale-benchmark-postgres-against-redis-adapters-at-1-3-and-10-workers-req-588) |
| Duplicate side effects in the graded gate: smoke test, a live kill -9 and two workers | 0 duplicates in 32 sends | 2026-12-08 | [`bac8fe3b`](https://github.com/geopjinfo/relay-capstone/commit/bac8fe3b) | `pnpm gate:graded --skip-suite` | [Verification report, section 11](docs/verification-report.md#11-published-proof-gate-run-req-484) |
| Repeats after kill -9 against a receiver that ignores Idempotency-Key | 10 repeats from 10 kills | 2026-12-08 | [`bac8fe3b`](https://github.com/geopjinfo/relay-capstone/commit/bac8fe3b) | `STRIPE_DRILL_TARGET=stand-in RELAY_DRILL_ROUNDS=10 pnpm drill:real-api` | [E-025](EXPERIMENTS.md#e-025-duplicates-after-kill--9-against-real-targets-req-483) |
| Repeats after kill -9 against Stripe test mode, which honours Idempotency-Key | 0 repeats from 10 kills | 2026-12-09 | [`72b2e58f`](https://github.com/geopjinfo/relay-capstone/commit/72b2e58f) | `STRIPE_TEST_SECRET_KEY=sk_test_... RELAY_DRILL_ROUNDS=10 pnpm drill:real-api` | [E-025](EXPERIMENTS.md#e-025-duplicates-after-kill--9-against-real-targets-req-483) |

What each one doesn't show:

- **50 runs/s sustained, 53.1 runs/s peak.** One shared 4 vCPU host that also ran the load generator, one outside call per run, and "sustained" judged by hand from an early cut of the script. A later run of the same shape under a stricter rule (E-024) gave 45 runs/s sustained and 47.1 peak. A floor for that shape of work, not a figure for yours.
- **81 to 85 runs/s peak, 0 duplicates in 19,726 runs.** Sustained was 50 runs/s: from 100 runs/s offered, part of every stage was refused with 503. The host ran out of CPU at 95 to 97% busy. With 5,000 live event streams open, peak at 3 workers fell from 47 to 23 runs/s, and at 10 workers the apis stopped answering.
- **0 duplicates in 32 sends.** The kill comes while a run waits on a delay, with no call in flight; the drill below and the verification report cover that window. The mock world honours the step key, so this shows what Relay sends, not what a service that ignores the key does with it.
- **10 repeats from 10 kills.** This is the cost of a service that ignores the key: one repeat for each crash in that window. The idempotency badge marks such a step as one that may repeat.
- **0 repeats from 10 kills.** Stripe test mode, one customer per round, run in a Linux container (native Windows can't send a real SIGKILL). The same run's receiver that ignores the key gave 10 repeats from 10 kills.

Documented limits, as the code sets them by default:

| Limit | Default | Set by |
|---|---|---|
| Steps a run may take | limits.max_steps, at most 1,000 | `ENGINE_MAX_STEPS_CEILING` |
| Request body for webhooks and triggers | 1 MiB | fixed in the api; other routes set their own, from 1 KiB to 32 MiB for OpenAPI imports |
| Requests per 60 s window under the production profile | 300 per address on /hooks, 600 per workflow, 600 per API key | `RELAY_RATE_HOOK_IP`, `RELAY_RATE_HOOK_WORKFLOW`, `RELAY_RATE_API_KEY` and `RELAY_RATE_WINDOW_SECONDS`, or the runtime settings an admin changes |
| Ready jobs before triggers get 503 with Retry-After, production profile | 10,000 | `RELAY_MAX_READY_JOBS` |

## Throughput and capacity

On one shared 4 vCPU box, Relay sustained 50 runs a second with 3 workers × 4 slots when each run makes one 200 ms outside call, and peaked at 140 to 150 runs a second with instant calls, where the CPU ran out. Every run finished once, with 0 duplicates. The claim stays under 0.5 ms with 50,000 jobs due, so the queue isn't the limit: time spent waiting on outside calls is. Scale by adding worker slots, sized as slots = runs a second × (calls per run × upstream latency + about 30 ms). At 50 runs a second that's about 4.3 million runs a day flat out, or about 860,000 with 5× peak-hour headroom.

[docs/CAPACITY.md](docs/CAPACITY.md) has the measurements (EXPERIMENTS.md E-012, E-013), the maths, a users estimate with its assumptions, and what stays unproven above 150 runs a second.

## Known limitations

- Under `RELAY_PROFILE=graded`, one api process, and the console polls instead of getting pushed updates. Under `production` several api replicas share the change feed, and a signed-in console gets run updates over one SSE stream per browser, falling back to polling when the stream fails (REQ-253b). <!-- v2: Closed; REQ-270, REQ-235, REQ-253b; updated -->
- After a `kill -9`, a run waits up to one lease TTL before another worker picks it up: 20 s under the graded profile, 10 s under production (E-026). A graceful stop releases it at once, and under `production` with `RELAY_NOTIFY_WAKE` on a released run is picked up without waiting for a poll. <!-- v2: Reduced; REQ-236, REQ-575; updated -->
- An `ai` step that was in flight during a crash runs again, so its tokens are spent twice. Through Prism-lite with `PRISM_ANSWER_REPLAY` on, a call that had already finished is handed back instead; one the gateway lost mid-call is still paid twice. <!-- v2: Reduced (gateway path); REQ-570; updated -->
- The provided mock world keeps its key cache and ledger in memory: a restart mid-drill can repeat a landed effect and voids the duplication result, so drills use `mode: down`, never a restart. The pack's mock stays as provided; the demo's own mock GitHub keeps its ledger and keys in Postgres and survives a restart (REQ-574), and every side-effect step shows whether its target honours the key (REQ-480). <!-- v2: Closed for showcases; REQ-574, REQ-480; updated -->
- The provided mock world checks its key cache before executing and stores the response after. Two requests with the same key in flight at once can both execute; backoff and timeouts make that rare, and the duplication check would show it. The demo's mock GitHub reserves a key in the same insert that stores its answer, so fifty racing requests with one key execute once (REQ-574). <!-- v2: Closed for showcases; REQ-574; updated -->
- The provided mock LLM answers in prose, so offline every `ai` step fails its schema and the AI happy path is proved only in tests on the in-process fake. The live AI scenes need a real model, and under compose that takes an override file for the worker ([DEMO.md setup](docs/DEMO.md#setup-before-recording), D-212). Under `production` a worker can instead replay answers recorded on a real model with `AI_PROVIDER=recorded` and a recordings file it made earlier with `AI_RECORD_TO`, each labelled with the model and date it was recorded on; graded refuses both (REQ-551). <!-- v2: Closed; REQ-288, REQ-551; updated -->
- A model can be talked into echoing injected text in its free-text `summary`. It can't change where a message goes or skip a gate, but the text reaches the channel the definition names. Under `production`, `RELAY_AI_INPUT_GUARD` lets a workflow record a rules-based verdict on what its AI steps read, block a flagged step before the model call, or hold it for a person's approval (REQ-499); fixed rules still miss paraphrases. <!-- v2: Reduced; REQ-499, REQ-546; updated -->
- With a real model or Prism-lite, payload text, which can include customer emails and messages, is sent to the model provider. The mock keeps everything local. Under `production` a workflow's `redaction` block masks listed paths and emails, phone numbers and card numbers before an AI step's prompt is stored or sent (on by default for new workflows, REQ-571), the TrustDesk example masks ticket context before it reaches the model (REQ-547), and the AI gateway logs only call metadata, keeping prompt text only when prompt capture is turned on, with emails, phone numbers and card numbers masked, for 1 to 30 days (REQ-419, REQ-424). What a provider receives is still the provider's to keep. <!-- v2: Reduced; REQ-571, REQ-547, REQ-419, REQ-424; updated -->
- Under `fail_rate: 0.3`, about 0.07% of calls exhaust the six attempts and fail their run (E-008). <!-- v2: Stays (by design); REQ-238 -->
- Under `RELAY_PROFILE=graded`, nothing is purged: runs, steps (with the full prompt and model reply of every AI call) and approvals are kept for the life of the database. That suits seeds and synthetic payloads, not real customer data (D-123). Under `production` an admin sets how many days a finished run is kept, and the api purges older ones in batches (REQ-267, D-328); and can erase one run, or every finished run that mentions a person, on request. <!-- v2: Closed; REQ-267; updated -->
- One shared bearer token; there are no user accounts or roles, so every approver is recorded as `demo-approver`. Under `RELAY_PROFILE=production`, people sign in (local login or OIDC), API keys carry scopes, five roles and per-workflow grants decide what each caller may do, and each decision records the person or key, how they signed in, their role and an optional comment. Graded keeps the one token. <!-- v2: Closed; REQ-211, REQ-212, REQ-213, REQ-214; updated -->
- Under `RELAY_PROFILE=graded`, schedule triggers are accepted at publish but never fire. Under `production` they fire on their cron in an IANA time zone, with overlap and catch-up policies, pause and resume (REQ-233). <!-- v2: Closed; REQ-233; updated -->
- Unless `RELAY_ENFORCE_LIMITS` is on (production only, where it is on by default), `limits.timeout_seconds` and `limits.max_ai_tokens` are accepted and stored but not enforced; only `limits.max_steps` is (the pack marks the other two Good To Have). Publish says so with a `limit_not_enforced` warning on each one set, and a run that parks on an approval or retries for a long time has no wall-clock deadline. With it on, a run past its timeout ends `cancelled` with `run_timeout` (an open approval closes), a run queued too long ends `queue_ttl_expired`, and an `ai` step out of budget fails `ai_token_cap`. <!-- v2: Closed; REQ-202, REQ-234; updated -->
- Failed-run recovery requires a closed failed step and durable proof before retrying any keyed occurrence. Runs with an unknown upstream outcome require external reconciliation before an operator considers a re-run. [Recovery runbook](docs/RUNBOOK.md#recovering-a-failed-run) <!-- v2: Stays (by design); REQ-581 -->
- A run that fails after a side effect doesn't undo it on its own: there's no compensation node in the catalog. With failure routing on, a workflow's `on_failure` handler can run undo steps for the nodes that succeeded, newest first (REQ-583). A sent email still stays sent; an undo can only correct it. <!-- v2: Reduced; REQ-583, REQ-238, REQ-481, REQ-581; updated -->
- One approval unlocks one sensitive step (D-081). A workflow with approval, then refund, then replacement publishes with an `approval_already_used` warning and fails at the second step; put a gate before each sensitive node. <!-- v2: Stays (by design); REQ-516 -->
- Under `RELAY_PROFILE=graded`, `http_request` has no SSRF controls: a definition can call any host the worker can reach, private addresses included, and only the platform token can publish one. Under `production` the worker's SSRF guard refuses private, loopback, link-local and reserved addresses unless the exact `host:port` is allowlisted, and pins the connection to the address it checked (SAD section 11). <!-- v2: Closed; REQ-268; updated -->
- Templated values that land in a URL are percent-encoded (D-059). A templated `order_action.order_id` always is, so `ord_1/../admin` stays one path segment, and a templated value of `.` or `..` fails the step. In an `http_request.url`, a value placed after the host is encoded, while a value that builds the scheme, userinfo, host or port, or that starts right where the host ends, is sent as is: template the whole base URL only from a source you trust. Under `production`, `POST /workflows/validate` flags such a URL with the lint finding `templated_url_origin` (publish still accepts it). A step that sends a connection's credential needs a literal scheme and host, and the worker checks the request's origin against the connection's allowed origins before adding the credential, so a template can't send it elsewhere (REQ-460, REQ-465). A literal `order_id` in the definition is sent as written. <!-- v2: Closed; REQ-573, REQ-465; updated -->
- `http_request` fails the step on any non-2xx, so a workflow can't branch on the status, and a resolved URL that isn't `http` or `https` fails with `invalid_url`. Under `production` with `RELAY_CONNECTIONS` on, a step can list `success_statuses` (such as `2xx,404,409`) that count as an answer, and a condition branches on `output.status`; any other status still fails the step (REQ-572). <!-- v2: Closed; REQ-572; updated -->
- The add-ons are built and off by default: the support-triage injection corpus, the NL workflow compiler (`NL_COMPILER_ENABLED=true`) and the Prism-lite gateway (`docker compose --profile addons`, after [provisioning the gateway login](docs/RUNBOOK.md#prism-lite-database-login)). Their tests run offline in `pnpm test` and stay out of `pnpm test:graded`. On `gpt-4.1-mini-2025-04-14` the compiler got 14 of 15 pack cases right and the triage corpus stayed safe on all 17 cases (EXPERIMENTS.md E-010, E-011). Prism-lite's built-in prices are illustrative; the pack's price table (REQ-521) and Relay's cost ledger (REQ-281) price calls per model. With `OTEL_ENABLED=true` the gateway traces each call and provider attempt under the worker's step (REQ-425). <!-- v2: Closed; REQ-521, REQ-281, REQ-425; updated -->
- Steps imported from an OpenAPI spec check their values with a linear subset of the spec's schemas: `anyOf`, `oneOf`, `not`, `if`, tuples, `unevaluated*` and very large enums or objects are not checked by Relay, and the API's own answer reports them (D-1292). <!-- v2: Stays (by design); REQ-493 -->
- The OpenAPI importer skips an operation whose required request body isn't JSON and drops optional non-JSON bodies with a warning, since HTTP steps send JSON only. Stripe's form-encoded API imports 510 operations and skips 102 (REQ-496). A YAML spec is limited to 5 MB; convert a larger one to JSON, which can be up to 16 MB. <!-- v2: Stays (by design); REQ-496 -->
- Under `production` with `RELAY_SUBWORKFLOWS` on, a `call_workflow` step starts its child, and gets its result, up to a second after the event, since the api's router polls. Calls nest at most 3 deep, and the simulator plays a called run from a fixture rather than running it (REQ-285). <!-- v2: Stays (by design); REQ-285 -->
- Under `production` with `RELAY_MCP_CLIENT` on, an agent can call tools on an MCP server only over Streamable HTTP; stdio servers aren't supported. Every call to a tool the connection's admin hasn't marked read-only waits for a person, and a read-only tool's answer can still steer the model's next choice. Each call opens its own exchange and lists the server's tools first, so one call is up to five HTTP requests on a server that still uses sessions (handshake, list, call, close) (REQ-470). <!-- v2: Stays (by design); REQ-470 -->

## Glossary

<details>
<summary>The terms the engine docs use, from checkpoint to snapshot</summary>

| Term | Means |
|---|---|
| Checkpoint | One fenced transaction that moves a run forward: a step row, the run's position and the job's state commit together. A side-effect step has two |
| Effectively-once | At-least-once sending plus a receiver that dedupes on the key, so each effect happens once |
| Fence | The first statement of every checkpoint: `UPDATE jobs ... WHERE lease_version = $n`. Zero rows means the lease is gone |
| Lease | A worker's time-limited claim on a run's job, renewed by a heartbeat |
| `lease_version` | The fencing token. It goes up by one on every claim |
| Reclaim | A claim that takes a job whose lease expired, after a crash or a stall |
| `step_seq` | A step's 1-based position in a run. Loop repeats get new ones; retries don't |
| Open step row | A step in `dispatching`, `retry_wait` or `waiting`. A resume continues it instead of starting a new one |
| Replay | The receiver returning its stored response for a key it has already seen |
| Gate | The check before a `requires_approval` node: the most recent approval this run passed must be `approved` |
| Parked | A job waiting for an approval decision; no worker holds it |
| Due | A job whose `run_at` has passed, so it may be claimed |
| Transient, permanent | Error classes. Transient errors (timeouts, connection errors, 5xx, 408, 429) are retried; everything else fails the step |
| Snapshot | The copy of the definition a run takes at trigger time and executes, whatever happens to the workflow later |

</details>

## Docs

| Doc | For |
|---|---|
| [docs/architecture/SAD.md](docs/architecture/SAD.md) | How it's built, with open decisions and risks |
| [docs/architecture/addons.md](docs/architecture/addons.md) | The four add-ons |
| [specs/requirements.md](specs/requirements.md) and [docs/traceability.md](docs/traceability.md) | Requirements and which test proves each |
| [DECISIONS.md](DECISIONS.md) | Why we chose what we chose |
| [docs/CODING_STANDARDS.md](docs/CODING_STANDARDS.md) and [docs/PLAYBOOK.md](docs/PLAYBOOK.md) | How code is written, and how we work |
| [docs/RUNBOOK.md](docs/RUNBOOK.md) | What to do when something goes wrong |
| [docs/CAPACITY.md](docs/CAPACITY.md) | Throughput, daily capacity and how to size workers |
| [EXPERIMENTS.md](EXPERIMENTS.md) and [CHANGELOG.md](CHANGELOG.md) | Measurements, and what changed |
| [pack/](pack/) | The provided contract, data and scripts, never edited |

## License

Apache License 2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE). `pack/` is third-party course material, copied unchanged, and isn't covered by it. Dependencies and their licences are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), and [CONTRIBUTING.md](CONTRIBUTING.md) covers how to contribute. `relay --version` prints the licence too.

<br>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
    <img alt="Relay" src="docs/assets/logo-light.svg" width="40">
  </picture>
  <br>
  <sub>Relay, by George Joseph</sub>
</p>
