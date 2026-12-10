<!-- doc: vetted 2026-12-02 -->
# Throughput and capacity

How much work one Relay deployment takes, what sets the limit, and how to turn the measurements into the figures people ask for. Every measured number here comes from [EXPERIMENTS.md](../EXPERIMENTS.md): E-012, E-013, E-024 and E-029 for one install, E-031 to E-034 for one tenant beside another. Anything else is an estimate, marked as one, with its assumptions written down.

**In one paragraph.** On one shared 4 vCPU box, Relay sustained about 50 workflow runs a second when each run makes one 200 ms outside call, with every run finishing once and 0 duplicates. Flat out that is about 4.3 million runs a day. With instant calls it peaked at 140 to 150 runs a second, where the CPU ran out. The Postgres queue isn't the limit: the claim stays under 0.5 ms with 50,000 jobs due. Throughput is set by how long steps wait on outside calls, so you scale by adding worker slots, up to the database's connection budget.

## The three numbers

| Number | Unit | How you get it | Status |
|---|---|---|---|
| Throughput | Runs completed a second | Load test, scenario 5 | Measured |
| Daily capacity | Runs a day | Throughput × 86,400, divided by a peak factor | Derived from the measurement |
| Users | Daily active users | Daily capacity ÷ runs per user a day | Estimate, depends on assumptions |

Three words that get mixed up:

- **Throughput** is runs completed a second. It's what was measured.
- **Capacity** is the most a deployment sustains before latency climbs. On the measured box: about 50 runs a second with a 200 ms upstream, and 140 to 150 with instant calls, CPU-bound.
- **Latency** here is how fast a trigger is accepted: p99 at or under 30 ms at every stage the stack kept up with.

## What was measured

E-013 stepped manual triggers up through fixed rates against `wf_expense_approval` (one upstream email call per run), with every mock world call delayed by `--latency-ms`. Two api replicas, one or three workers and Postgres 16 all ran on one 4 vCPU, 15 GB host, with the load generator on the same box. "Sustained" is the last offered rate where the stage's own schedule-to-start p95 stayed within the 2 s target (SAD section 2); "peak" is the highest completion rate any stage reached.

| Upstream latency | Slots (workers × concurrency) | Sustained | Peak completed |
|---|---|---|---|
| 200 ms | 1 × 1 | 4 runs/s | 4.4 runs/s |
| 200 ms | 3 × 1 | 12 runs/s | 13.4 to 13.5 runs/s |
| 200 ms | 3 × 4 | 50 runs/s | 53.1 runs/s |
| 0 ms | 3 × 4 | 100, then 150 runs/s on a re-run | 137.6, then 149.7 runs/s |

- **Correctness under load.** Every run in every row succeeded (5,100 in the 3 × 4 row with 200 ms, 15,000 in each 0 ms run), and `duplication_check.py` passed each time: every call executed once, 0 duplicates, no replays.
- **The queue.** E-012 measured the claim at 0.2 to 0.4 ms whether 50 or 50,000 jobs were due, each probe stopping at the first row it can lock ([D-401](../DECISIONS.md)).
- **Trigger latency.** p99 at or under 30 ms while the stack kept up. It rose to 56 ms and 99 ms only in the overloaded stages of the 0 ms runs. A trigger writes one run and one job, so the api is never the bottleneck here.
- **Overload.** Past capacity, schedule-to-start grows for as long as the overload lasts. Under the production profile, queue admission bounds it: with `RELAY_MAX_READY_JOBS=300` against 13.4 completions a second, the wait held at 22.7 s against 22.4 s predicted, and callers got 503 `queue_full` with `Retry-After` instead ([RUNBOOK, Queue admission](RUNBOOK.md#queue-admission)).

## What sets the limit

With a slow upstream, each slot finishes one run about every 227 ms: the 200 ms call plus about 27 ms of engine work (claim, step rows, checkpoints, poll gaps). That gives about 4.4 runs a second per slot, and it scaled linearly from 1 slot to 12. Little's law turns that into the sizing rule the [RUNBOOK](RUNBOOK.md#queue-backlog) uses:

```
slots needed = target runs/s × (calls per run × upstream latency + ~30 ms)
```

It was measured with one call per run. A run with three 200 ms calls holds its slot for about 630 ms, so a slot finishes about 1.6 of those a second.

With instant calls the box itself is the limit. In the 0 ms re-run `vmstat` showed 7 to 9% CPU idle from the 150 runs/s stage on, against 82% idle with the 200 ms upstream. That CPU was shared by two apis, three workers, Postgres, Docker's port proxy and the load generator, so a dedicated host would likely do better. That hasn't been measured.

## Daily capacity

Flat out, 50 runs a second is 50 × 86,400 = 4.32 million runs a day. Real traffic isn't flat, so size for the peak hour, not the average:

| Assumption | Value |
|---|---|
| Sustained throughput | 50 runs/s (measured) |
| Peak hour against the daily average | 5× (rule of thumb, not measured) |
| Average you can plan on | 10 runs/s |
| Daily capacity with peak headroom | about 864,000 runs a day |

## Users: an estimate, not a measurement

Users isn't the unit for a workflow engine; runs a second is. If someone needs a users figure, derive it and say the assumptions out loud:

| Assumption | Value |
|---|---|
| Daily capacity with 5× peak headroom | about 864,000 runs a day |
| Runs per active user a day | 50 (assumption) |
| Daily active users | about 17,000 |

So: if a typical user triggers about 50 automations a day, one box like the measured one handles around 17,000 daily active users with 5× peak headroom. The answer moves directly with the assumption: at 10 runs per user a day it's about 86,000 users, and at 200 it's about 4,300.

## Estimates past what was measured

These apply the sizing rule beyond the measured range. None of them is measured, and anything above 150 runs a second stays unproven until a scale benchmark runs workers at 1, 3 and 10 against a Postgres on its own host.

| Case | Slots | Upstream time per run | Estimate |
|---|---|---|---|
| Slow model step on the measured setup | 12 (3 × 4) | 2 s | about 6 runs/s |
| Same, smaller deployment | 8 | 2 s | about 4 runs/s |
| Helm KEDA cap (`keda.maxReplicas` 10, `worker.concurrency` 4) | 40 | 200 ms | about 175 runs/s |
| Helm KEDA cap, slow model step | 40 | 2 s | about 20 runs/s |

- **Slow AI steps.** A 2 s model call holds a slot for about 2.03 s, so a slot finishes about 0.5 runs a second. The cure is more slots, not a bigger database.
- **At the KEDA cap.** 40 slots at 4.4 runs a second each is about 175, past the 140 to 150 one 4 vCPU box reached, so the workers have to spread over more nodes, and Postgres becomes the shared resource to watch. KEDA scales workers on due and running jobs, never below one ([RUNBOOK, Kubernetes](RUNBOOK.md#kubernetes-helm)).
- **Connections.** Each worker opens concurrency + 1 connections, plus one `LISTEN` session with `RELAY_NOTIFY_WAKE` on. Ten workers at concurrency 4 is about 60, before the api pools. Check the budget in [SAD section 13.1.5](architecture/SAD.md#1315-scalability) against Postgres `max_connections` before raising the cap.

## Webhooks

Webhooks weren't load-tested on their own. A webhook does the same write as a manual trigger (one run row and one job) after checking the workflow's secret, so its latency should be close to the trigger's, but that's unmeasured. Under the production profile the rate limits bite first: each 60 s window allows 600 accepted hooks per workflow (10 a second on average) and 300 per client address (5 a second), with 429 `rate_limited` past either ([RUNBOOK, Rate limits](RUNBOOK.md#rate-limits)). The windows are fixed, so a burst can use a whole window's allowance at once. The graded profile has no rate limits.

## Live event streams

Every open `GET /events` stream gets every run event in its workspace, about three per run. E-029 held 5,000 streams on two apis while 10 workers ran: 50 runs/s sustained and 62 peak, against 81 to 85 with no streams open (E-024). Each api writes a poll's events to a stream in one write, so the cost grows with streams more than with the event rate (D-1840). Before that change the same arm stalled, because Docker's userland port proxy for each api exited under the per-event writes. With thousands of streams, publish the apis through a load balancer or host networking rather than Docker's port proxy.

## Per-tenant numbers

With `RELAY_TENANCY=multi` many orgs share the api, the workers, the queue and Postgres ([SAD, Tenancy in multi mode](architecture/SAD.md#tenancy-in-multi-mode-v3-adr-0012)). The throughput above was measured in one workspace and is the install's total, shared by every org. What one org's load does to another's was measured in E-031 to E-034, on the same class of shared 4 vCPU, 15 GB box as E-013.

| Question | Measured | Source |
|---|---|---|
| What worker tenancy adds to each checkpoint fence | About 0.03 ms at p50 and 0.05 to 0.11 ms at p95, against step p95 set by 200 ms upstream calls | E-031 |
| How long org B's run waits to be claimed while org A has 10,000 due runs, 1 worker | p50 98.8 s, p95 186.1 s, max 195.0 s; A drains at 51.0 runs/s in 196 s | E-034 |
| The same, 3 workers | p50 31.6 s, p95 59.4 s, max 62.4 s; A drains at 157.2 runs/s in 63.6 s | E-034 |
| Whether separate orgs and workspaces change that | No: both tenants in one workspace, on the same box minutes later, came within 4% at 1 worker and 1% at 3 | E-034 (E-033 has the first shared-workspace run) |
| Org B's short request while org A's slow transactions hold all 4 connections of a pool | p95 4.0 ms alone, 988 ms beside A with no cap, 241 ms with a 250 ms hold cap and 0 failed; A's 156 transactions over the cap were cut | E-032 |

**What the numbers say.** Today's claim takes the oldest due job from any org, so another org's run waits for everything due ahead of it: its wait is about the backlog in front of it divided by the rate workers finish runs, from close to zero up to the whole drain time. Adding workers shrinks the wait only as fast as it speeds the drain. The hold cap bounds how long a slow tenant can hold a connection another tenant needs; it doesn't give each tenant a share of the pool.

**An estimate, not a measurement.** At E-013's 50 runs a second, a backlog of 10,000 due runs from one org keeps every other org's new runs waiting up to about 200 s (10,000 ÷ 50). Queue admission counts due jobs per workspace, so each workspace can queue `RELAY_MAX_READY_JOBS` (10,000) before its triggers get 503, and an org with several workspaces can queue that many in each.

**What one tenant can send.** The production defaults per 60 s window, each with 429 `rate_limited` past it ([RUNBOOK, Rate limits](RUNBOOK.md#rate-limits)):

| Limit | Default | Keyed by |
|---|---|---|
| Accepted hooks | 600 | Workflow |
| Hooks from one address | 300 | Client address (an IPv6 /64) |
| Platform requests | 600 | API key |
| Platform requests, signed in, multi mode only | 1,200 | Person, across every session and workspace they use (REQ-787) |

The signed-in limit is per person, not per org, so an org's total grows with its members (D-2111). Per-org request limits from the plan (REQ-756) are in review.

**Not measured yet.**

- Another org's wait with the fair claim on (REQ-742, in review). The bar is E-034's same-box rows: with it on, B's p95 should be about one claim cycle, not most of A's drain.
- Per-org admission (REQ-743) and plan enforcement (REQ-752); nothing caps one org's share of the queue today.
- The cost of restrictive worker policies on every statement (REQ-714 part two). E-031 asks for step p95 to be measured again with the scale benchmark when they land.
- Throughput with many orgs and workspaces. The claim and checkpoints are the same statements, so E-013's total should hold, but no run has spread the load over more than two tenants.
- How the api's per-workspace background loops (REQ-715) scale with the number of workspaces: each pass runs one tick per workspace in turn, so a pass lengthens as workspaces are added.
- Backup and restore time with many orgs. The two-org drill restored a 538 KB dump in 5.2 s ([RUNBOOK, Backup and restore](RUNBOOK.md#backup-and-restore)); a larger install's restore time is its dump size, not its org count, and hasn't been timed.

## Repeating it

E-013's command, with the apis started under `RELAY_DEMO_TOKEN_DISABLED=false RELAY_ENFORCE_LIMITS=false` so per-key limits don't change the numbers:

```bash
RELAY_DEMO_TOKEN=... node scripts/load.mjs --scenario 5 \
  --url http://127.0.0.1:8080,http://127.0.0.1:8081 \
  --stages 20,35,50,65 --stage-seconds 30 --latency-ms 200
```

Record a new run as its own EXPERIMENTS entry before quoting a different number.
