<!-- doc: vetted 2026-12-08 -->
# ADR-0007: Runtime infrastructure behind ports, Postgres by default

- **Status:** Accepted
- **Date:** 2026-12-08

## Context

The api and worker leaned on Postgres for more than durable state. The run feed and its SSE stream came from a table filled by a trigger. Job wake-ups were `LISTEN`/`NOTIFY`. The REQ-260 rate limit buckets were rows that every request updated. The catalog, route metadata and the session activity memo were process-local maps. Each of these was wired in directly, so swapping one for a shared service across hosts meant touching domain code.

The durability rules don't move. The queue, leases, checkpoints, step keys, approvals and the ledger stay in one Postgres transaction model (ADR-0008, D-022, D-037). What can move is the work around them: who hears about a new event, who counts a request and what a replica caches.

E-024 measured both choices on one 4 vCPU host at 1, 3 and 10 workers. Moving rate limits and the run feed to Redis changed peak completions by 0.1 to 4 runs/s either way. The host ran out of CPU first. Every arm passed `duplication_check.py`.

## Decision

Put the event feed, job wake, rate limiter, cache and object store behind typed ports in `packages/platform` (D-642, D-647). The api and worker composition roots pick the adapters. Domain and engine code import only the port types, and ESLint refuses an adapter import there.

Postgres is the default, and the only choice under the graded profile. `RELAY_ADAPTERS=redis` (production only) moves two ports to a Redis-compatible server. The rate limiter moves to one Lua fixed window per check (D-1450). The run feed's fan-out moves to one replica that tails Postgres and publishes over Redis (D-1451). Both fall back to Postgres on any Redis failure. No durable write ever lands in Redis.

## Alternatives

| Option | Why not |
|---|---|
| Keep the direct Postgres calls | Works on one host, but every move to a shared store would rewrite domain code, and nothing would stop a domain module from reaching into a client |
| Move the queue to a broker as well | ADR-0008: it needs an outbox, consumer dedupe and the same lease fencing outside the broker. The step key and the fenced checkpoint already give the guarantee |
| Fail closed when Redis is down | Hooks and platform routes would go down with a cache. Failing open would drop rate limit protection. Falling back to Postgres keeps limits on at the cost of the hot-row writes Redis was meant to save |
| Redis as the default | E-024 showed no gain on one host, and it adds a service to the trust boundary (D-1451) |

## Consequences

- A port has a reusable contract suite, and each adapter must pass it: feed order and redelivery, payload-free wake fan-out, rate limit isolation, window and expiry, cache expiry, object put, get, delete and list. A new adapter starts from the suite.
- Every fallback counts in `relay_adapter_fallbacks_total{port=...}` and logs a warning, so a wrong Redis URL shows up as metrics, not as a failed start. RUNBOOK "Adapters (Postgres or Redis)" says what to watch.
- A client whose checks straddle a switch between stores can get one extra quota window. A live event reaches other replicas a poll later, as it did with polling.
- Redis becomes part of the trust boundary once it is on. A client that can publish there can put a well-formed fake event in front of a stream. It needs a password or ACL and a private network, like Postgres.
- Revisit Redis as the default only on a multi-host deployment where E-024's measurements, re-run there, show a gain. ADR-0008 holds the triggers for the queue and NOTIFY.
