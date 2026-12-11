<!-- doc: vetted 2026-11-28 -->
# Project profile

Single source for stack, commands, paths and owners. Other docs link here instead of repeating these.

## Owner
- Owner and reviewer for all areas: George (`geopjinfo`)

## Stack
| Layer | Choice | Version (pin on first install) |
|---|---|---|
| Runtime | Node.js | 26.15.0 (26 LTS, D-1707, D-2665) |
| Language | TypeScript, `strict` | 6.0.3 |
| Package manager | pnpm workspaces | 9.15.0 |
| API | Fastify + Zod + @fastify/swagger | |
| DB | PostgreSQL (store and queue) | 16 |
| DB access | pg + Kysely, node-pg-migrate | |
| Schema validation | Ajv (draft 2020-12) | |
| HTTP client | undici, `AbortSignal.timeout` | |
| Tests | Vitest, Testcontainers | |
| Console | Vite + React + TanStack Query | |
| Observability | pino, OpenTelemetry SDK, prom-client | |
| Embeddings (Prism-lite only) | onnxruntime-node, hand-written WordPiece tokenizer, MiniLM pinned by sha256 | 1.31.1 |
| Local infra | Docker Compose (core default, `--profile addons`) | |
| CI | GitHub Actions | |
| Provided tooling | Python 3.9+ stdlib scripts in `pack/scripts` | |

## Layout
| Path | Owns |
|---|---|
| `apps/api` | REST routes, webhook, approval decisions. Never runs steps |
| `apps/worker` | Job claim, lease, step execution loop |
| `apps/console` | Workflows, runs, trace view, approvals |
| `apps/trustdesk` | TrustDesk support desk add-on: its own schema and dataset, `--profile addons` only |
| `packages/engine` | State machine, templates, schema check, approval gate, step cap, node executors |
| `packages/db` | Migrations, Kysely types, repositories |
| `packages/contract` | Zod request and response schemas shared by the api and the console (ADR-0001) |
| `packages/clients` | Outbound HTTP: mock world client and OpenAI-compatible provider, behind engine ports (ADR-0001) |
| `packages/sandbox` | The simulator (REQ-333): the engine on fakes, no I/O. The api runs it in a worker thread, the CLI in process |
| `pack/` | Provided starter data and scripts, copied verbatim (see below) |
| `examples/` | Add-on workflows (outside the engine) |
| `specs/` | Requirements with REQ ids |
| `test/e2e`, `test/adversarial` | Cross-app tests |
| `scripts/` | Dev and CI helpers only |

## Provided pack
- Source: `airtribe-projects/relay-capstone` at `fe30f4adc2e30ae3b6175ab363a20019f8944da1` (2026-07-04)
- Copied unchanged into `pack/data` and `pack/scripts`. Never edit; re-copy on upgrade.

## Commands
`package.json` defines every script marked "yes". Rows marked "deferred" are designed and not built.

| Purpose | Command | Works today |
|---|---|---|
| Setup | `docker compose up -d --build --wait` (the one-shot `migrate` service applies migrations and seeds, D-214); `pnpm install --frozen-lockfile` for host runs | yes |
| Dev | `pnpm --filter @relay/api dev`, `pnpm --filter @relay/worker dev` (tsx watch on source), `pnpm --filter @relay/console dev` (Vite); there's no root `pnpm dev` | yes, one per app |
| Test (all) | `pnpm test` | yes |
| Unit / integration / e2e | `pnpm test:unit`, `pnpm test:int`, `pnpm test:e2e` | yes |
| Graded suite (no add-on tests) | `pnpm test:graded` | yes |
| Lint, format, typecheck | `pnpm lint`, `pnpm format`, `pnpm typecheck` | yes |
| Build | `pnpm build` | yes |
| Hygiene gate | `scripts/hygiene-check.sh` (`pnpm hygiene`) | yes |
| REQ coverage | `pnpm req:coverage` | yes |
| Pack check | `pnpm verify:pack` | yes |
| Smoke test | `pnpm verify:smoke` (`python3 pack/scripts/smoke_test.py --url http://localhost:8080 --token $RELAY_DEMO_TOKEN`) | yes, with the stack up |
| Duplication check | `pnpm verify:dup` (`python3 pack/scripts/duplication_check.py --url http://localhost:9210`) | yes, after a drill |
| Mock world, mock LLM | `pnpm mock:world`, `pnpm mock:llm` | yes |
| Migrate, seed a host database | `pnpm db:migrate`, `pnpm db:seed` | yes |
| Back up, restore the compose database | `pnpm db:backup [dir]`, `pnpm db:restore <file> --yes` | yes |
| Point-in-time backups, restore, drill | `pnpm db:pitr base\|wal <dir>`, `pnpm db:pitr restore <dir> [--to <time>] --yes`, `pnpm db:pitr drill <dir>` (needs `RELAY_BACKUP_KEY_FILE` and `compose.pitr.yaml`) | yes |
| Backup and restore | `pg_dump` and `pg_restore` through `docker compose exec` ([RUNBOOK.md](docs/RUNBOOK.md#backup-and-restore)) | yes, by hand |
| Landing page counts | `docker compose logs --no-log-prefix site \| pnpm site:stats` (site built with `RELAY_SITE_ANALYTICS=on`, REQ-403) | yes |
| Load test | `pnpm load --scenario <1-4>` (SAD section 2 scenarios against a running stack) | yes, with the stack up |
| Purge | `pnpm db:purge` (SAD 13.1.5) | deferred |

## Feature flags
Every flag is an env var, off by default (PLAYBOOK section 9). Remove a flag once its feature is on by default or cut.

| Flag | Default | Owner | Removal trigger |
|---|---|---|---|
| `NL_COMPILER_ENABLED` | `false` | George | The compiler becomes core, or is cut (D-011) |
| `AI_PROVIDER=prism` | `mock` | George | Prism-lite cut, or adopted as the default gateway after an EXPERIMENTS.md entry |
| `RELAY_SITE_ANALYTICS` (site image build arg) | `off` | George | Landing analytics cut, or the demo instance turns it on for good (REQ-403) |
| `OTEL_ENABLED` | `false` | George | Tracing on by default after measuring its cost |
| `RELAY_EXT_CATALOG` | `false`; refused under `RELAY_PROFILE=graded` | George | On by default in the production profile once the first extension node ships (REQ-207, D-277) |
| `RELAY_API_KEYS` | `false`; `true` under `RELAY_PROFILE=production`; refused under `graded` | George | Removed when the graded profile is retired and keys are the only platform credential (REQ-212, D-283) |
| `RELAY_DEMO_TOKEN_DISABLED` | `true` under production since REQ-276 (D-408); refused under `graded` | George | Removed with the demo token itself, once nothing in the production profile uses it (REQ-212, D-283) |
| `--profile addons` (compose) | off | George | Never; it's how add-ons stay out of the core stack |

## Environments
| Name | Where | AI provider |
|---|---|---|
| local | Docker Compose | `mock` |
| ci | GitHub Actions, add-ons absent | `mock` |
| demo | local or Fly.io/Render (optional) | `direct` or `prism` |

## Ports
| Service | Port |
|---|---|
| relay-api | 8080 |
| console (dev) | 5173 |
| mock world | 9210 |
| mock LLM provider | 9001 |
| Postgres | 5432 |
| Prism-lite (addons) | 8090 |
| Landing page (`--profile site`) | 8085 |
| Second mock LLM provider, beta (addons) | 9002 |
| Jaeger UI (addons) | 16686 |
