# Relay

Relay is a durable workflow engine with AI decision nodes. You define a workflow as typed nodes, start it from a webhook or the API, and a worker runs it step by step. Every step is saved, so a killed worker resumes without repeating side effects. AI steps must return schema-valid JSON, and sensitive actions wait for a human approval that the engine enforces.

## Quick start

```bash
pnpm install
cp .env.example .env
docker compose up -d          # Postgres, mock world, api, worker
pnpm db:migrate && pnpm db:seed
open http://localhost:5173    # console
```

| Task | Command |
|---|---|
| Setup | `pnpm setup` |
| Test | `pnpm test` |
| Lint + typecheck | `pnpm lint && pnpm typecheck` |
| Build | `pnpm build` |
| Smoke test | `pnpm verify:smoke` |
| Kill-and-resume drill | `pnpm verify:drill` |

Environment variables are listed in `.env.example` and validated at startup.

## API

See `docs/api.md`. The fixed routes from the provided contract (`/workflows`, `/hooks/{workflowId}`, `/runs/{runId}`, `/approvals`) are unchanged. Auth is `Authorization: Bearer <demo-token>`. Webhooks use `X-Relay-Secret`.

## Architecture

<!-- mermaid flowchart: api, worker, engine, Postgres, mock world, AI provider -->

## Design decisions

Short list here; reasons are in `DECISIONS.md`.

## Run state machine

<!-- mermaid stateDiagram generated from the transition table in packages/engine -->

`queued`, `running`, `waiting_approval`, `succeeded`, `failed`, `cancelled`.

## Exactly-once recovery approach

<!-- Effectively-once: at-least-once dispatch plus an idempotent receiver. Key scheme, persist-before-dispatch, crash-window sequence diagram, what the duplication check proves. -->

## Verification

Smoke test output and the duplication check result are in `docs/verification-report.md`.

## Known limitations

<!-- fill as found -->
