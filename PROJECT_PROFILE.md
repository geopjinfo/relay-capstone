# Project profile

Single source for stack, commands, paths and owners. Other docs link here instead of repeating these.

## Owner
- Owner and reviewer for all areas: George (`geopjinfo`)

## Stack
| Layer | Choice | Version (pin on first install) |
|---|---|---|
| Runtime | Node.js | 22.x LTS |
| Language | TypeScript, `strict` | 5.x |
| Package manager | pnpm workspaces | 9.x |
| API | Fastify + Zod + @fastify/swagger | |
| DB | PostgreSQL (store and queue) | 16 |
| DB access | pg + Kysely, node-pg-migrate | |
| Schema validation | Ajv (draft 2020-12) | |
| HTTP client | undici, `AbortSignal.timeout` | |
| Tests | Vitest, Testcontainers | |
| Console | Vite + React + TanStack Query | |
| Observability | pino, OpenTelemetry SDK, prom-client | |
| Local infra | Docker Compose (core default, `--profile addons`) | |
| CI | GitHub Actions | |
| Provided tooling | Python 3.9+ stdlib scripts in `pack/scripts` | |

## Layout
| Path | Owns |
|---|---|
| `apps/api` | REST routes, webhook, approval decisions. Never runs steps |
| `apps/worker` | Job claim, lease, step execution loop |
| `apps/console` | Workflows, runs, trace view, approvals |
| `packages/engine` | State machine, templates, schema check, approval gate, step cap, node executors |
| `packages/db` | Migrations, Kysely types, repositories |
| `pack/` | Provided starter data and scripts, copied verbatim (see below) |
| `examples/` | Add-on workflows (outside the engine) |
| `specs/` | Requirements with REQ ids |
| `test/e2e`, `test/adversarial` | Cross-app tests |
| `scripts/` | Dev and CI helpers only |

## Provided pack
- Source: `airtribe-projects/relay-capstone` at `fe30f4adc2e30ae3b6175ab363a20019f8944da1` (2026-07-04)
- Copied unchanged into `pack/data` and `pack/scripts`. Never edit; re-copy on upgrade.

## Commands
| Purpose | Command |
|---|---|
| Setup | `pnpm setup` (install, compose up, migrate, seed) |
| Dev | `pnpm dev` |
| Test (all) | `pnpm test` |
| Unit / integration / e2e | `pnpm test:unit`, `pnpm test:int`, `pnpm test:e2e` |
| Lint, typecheck | `pnpm lint`, `pnpm typecheck` |
| Build | `pnpm build` |
| Hygiene gate | `scripts/hygiene-check.sh` |
| REQ coverage | `pnpm req:coverage` |
| Smoke test | `python3 pack/scripts/smoke_test.py --url http://localhost:8080 --token $RELAY_DEMO_TOKEN` |
| Duplication check | `python3 pack/scripts/duplication_check.py --url http://localhost:9210` |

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
| Jaeger UI (addons) | 16686 |
