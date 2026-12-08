<!-- doc: vetted 2026-12-03 -->
# ADR-0008: Postgres job queue and queue-depth scaling

- **Status:** Accepted
- **Date:** 2026-12-02

## Context

A worker claims a due job or an expired lease with `SELECT ... FOR UPDATE SKIP LOCKED`. The claim records the lease owner and increments `lease_version` in the same Postgres transaction that sets the run running. A heartbeat extends the lease, and each checkpoint checks both owner and version before writing. A worker that loses its lease cannot commit a stale result.

The result checkpoint commits the step result and its `{run_id}:{step_seq}` key with the run's progress and any resulting change to the job, all in one fenced transaction. A side effect has an earlier fenced checkpoint that commits the same key before dispatch (D-022). This lets a new owner resume from the last commit and retry a call with the same key. Moving the queue to a broker would need a transactional outbox to publish work, consumer dedupe for repeated deliveries and the same lease fencing outside the broker to protect Postgres writes.

After the claim was split into two ordered probes, E-012 measured 0.2 to 0.4 ms of claim execution at depths from 50 to 50,000 due jobs. E-013 sustained 50 runs/s on three workers with four slots each and one 200 ms upstream call per run, with zero duplicate calls. Workers waiting on upstream I/O still hold leases and occupy slots while CPU is low, so queue depth tells the autoscaler how much work is waiting and how much is already held. [Capacity](../CAPACITY.md), [E-012 and E-013](../../EXPERIMENTS.md).

## Decision

Keep Postgres as the job queue and `LISTEN`/`NOTIFY` as the wake-up, with polling as the fallback. Scale workers with the existing KEDA ScaledObject, which drives the HPA from the count of due jobs (including priority credit) plus leased jobs (REQ-270, D-415). [Helm ScaledObject](../../deploy/helm/relay/templates/keda.yaml).

George chose this on 2026-12-02 (D-QUEUE, D-632). Brokers are only an option for EventBus signals or fan-out. This decision ships without a RabbitMQ adapter or Kafka.

## Alternatives

| Option | Why not |
|---|---|
| CPU-based HPA | CPU can stay low while all slots wait on upstream calls and due jobs pile up. A plain HPA could use a custom queue metric with an adapter. The chart already uses KEDA to query Postgres and supply that metric to the HPA. |
| RabbitMQ as the job queue | A broker would add the outbox, consumer dedupe and fencing work described above. RabbitMQ's only role here would be an EventBus adapter fed from the outbox, for a job-ready signal or fan-out. A lost or repeated signal is harmless to execution because workers still poll and claim from Postgres. |
| Kafka 4.2 share groups as the job queue | Share groups acknowledge records individually but have no delayed delivery. Relay would still need a scheduler to hold runs until a delay expires or an approval arrives, along with the outbox, dedupe and fencing. [Kafka 4.2 share consumer API](https://kafka.apache.org/42/javadoc/org/apache/kafka/clients/consumer/KafkaShareConsumer.html). |

## Consequences

Reopen the decision when any of these holds:

- The due backlog keeps growing with workers at `maxReplicas`.
- Claim p95 goes over 20 ms.
- Primary CPU goes over 70%.
- Connections go over 80% of `max_connections`.
- Autovacuum falls behind on `jobs`.
- Other services have a concrete need for event fan-out.
- NOTIFY's commit lock has waiters in more than 10% of samples at a steady load on a primary that isn't CPU-bound. E-024 saw under 1% up to 47 runs/s, and two thirds or more at 80+ runs/s, but on a 4 vCPU host that was 95% busy, so it can't separate rate from CPU starvation. Try batch claims and fewer wake-ups (REQ-645) before moving the signal off Postgres.
- Live event streams outgrow the api replicas. Each run event is written once per matching stream, about three events per run, so plan replicas by streams times run events per second. Two apis on 4 vCPU kept up with about 225,000 frames/s (5,000 streams at 15 runs/s), with trigger p99 already near 1 s; at 10 workers they stopped answering (E-024).

REQ-587's Redis adapters (rate limits and run feed fan-out) are built but off by default: on one host, in one run per arm, they made no measurable difference to throughput (E-024). Turn them on when several api replicas on separate hosts make the per-replica feed polls or bucket updates show up in Postgres, not before.

Tune `jobs` first (REQ-644, REQ-645). Then try these in order:

1. Put PgBouncer in transaction mode in front of the application pools, keeping the worker's `LISTEN` session direct to Postgres. [RUNBOOK](../RUNBOOK.md#postgres-failover-and-pgbouncer).
2. Claim jobs in batches.
3. Move eligible reads to a read replica.
4. Give the primary more capacity.
5. Partition `jobs`.
6. Shard by workspace.
