import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';
import { ORG_DUE_CAP, type DueByOrg, type QueueDepth } from '@relay/db';
import type { Logger } from './logger.js';

/** What the step service and runner report; prom-client stays behind this (CODING_STANDARDS 11). */
export interface WorkerMetrics {
  readonly registry: Registry;
  claimed(claim: { readonly reclaimed: boolean; readonly waitedMs: number }): void;
  stepFinished(nodeType: string, status: string, elapsedMs: number): void;
  attemptFailed(nodeType: string, errorClass: 'transient' | 'permanent'): void;
  retryScheduled(nodeType: string): void;
  aiFallback(provider: string): void;
  aiTokens(prompt: number, completion: number): void;
  /** One model reply that failed output_schema; `call` 1 is the first reply, 2 the repair. */
  aiSchemaFailure(call: 1 | 2): void;
  /** One send the receiver answered from its idempotency cache (REQ-051). */
  idempotentReplay(nodeType: string): void;
  /** A fenced write found another claim owned the run (SAD 9b). */
  leaseLost(): void;
  /** A lease handed back after a checkpoint failed on a database error; counts a reclaim (REQ-646). */
  leaseHandedBack(): void;
  runEnded(status: 'succeeded' | 'failed' | 'cancelled'): void;
  runnerError(): void;
  /** REQ-236: whether the LISTEN session is up, and each wake-up it delivered. */
  wakeListening(up: boolean): void;
  wakeNotified(): void;
  /** One webhook delivery attempt's outcome (REQ-237). */
  webhookAttempt(outcome: WebhookAttemptOutcome): void;
  /** An endpoint auto-disabled after failing for the whole window (REQ-237). */
  webhookEndpointDisabled(): void;
  /** The latest per-org due-work read (REQ-745); null drops every sample until the next one. */
  orgDue(due: Pick<DueByOrg, 'top' | 'other'> | null): void;
}

/** What a multi-tenant worker adds (REQ-745); a single worker registers neither. */
export interface FairShareMetricOptions {
  /** relay_queue_wait_seconds, observed on every claim of a ready job. */
  readonly queueWait: boolean;
  /** relay_org_jobs_due, set by the org due sampler. */
  readonly orgDue: boolean;
}

export type WebhookAttemptOutcome = 'succeeded' | 'retrying' | 'dead' | 'released';

export interface WorkerMetricSources {
  readonly queueDepth: () => Promise<QueueDepth>;
  readonly jobsDueOrLeased: () => Promise<number>;
  readonly pool: () => { readonly total: number; readonly idle: number; readonly waiting: number };
  readonly log: Logger;
}

// Step latency spans a 1 ms condition to a 15 s model call.
const STEP_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 15, 30];
// Due-to-claim: the poll interval (500 ms) is the floor in a healthy queue.
const WAIT_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60];
// Queue wait behind a noisy neighbour runs to minutes (E-033: 147 s p95), past WAIT_BUCKETS' top.
const QUEUE_WAIT_BUCKETS = [0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600, 1800];

/** The SAD section 12 list on a registry of its own, so tests and processes never share state. */
export function createWorkerMetrics(
  sources: WorkerMetricSources,
  fairShare: FairShareMetricOptions = { queueWait: false, orgDue: false },
): WorkerMetrics {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  const registers = [registry];

  // Registered before the queue-depth gauge: prom-client collects in order, and that gauge's
  // query would otherwise sit in the pool's queue while this one reads it (waiting=1 at rest).
  // Keep it first: any gauge with an async collect that touches the pool must come after it.
  new Gauge({
    name: 'relay_db_pool_connections',
    help: 'pg pool connections by state',
    labelNames: ['state'],
    registers,
    collect() {
      const p = sources.pool();
      this.set({ state: 'total' }, p.total);
      this.set({ state: 'idle' }, p.idle);
      this.set({ state: 'waiting' }, p.waiting);
    },
  });
  new Gauge({
    name: 'relay_queue_depth',
    help: 'Jobs not yet done, by state',
    labelNames: ['state'],
    registers,
    async collect() {
      try {
        const depth = await sources.queueDepth();
        for (const [state, n] of Object.entries(depth)) this.set({ state }, n);
      } catch (err) {
        // A scrape with the database down still answers; the gauge just has no samples.
        this.reset();
        sources.log.warn({ err }, 'queue depth unavailable for metrics');
      }
    },
  });
  new Gauge({
    name: 'relay_jobs_due_or_leased',
    help: "Due or leased jobs, capped at 100000 (the KEDA query's count); multi mode leaves out suspended orgs' due jobs and expired leases, which the PostgreSQL trigger counts",
    registers,
    async collect() {
      try {
        this.set(await sources.jobsDueOrLeased());
      } catch (err) {
        this.remove();
        sources.log.warn({ err }, 'due or leased job count unavailable for metrics');
      }
    },
  });
  const scheduleToStart = new Histogram({
    name: 'relay_step_schedule_to_start_seconds',
    help: 'Time from a job being claimable to a worker claiming it',
    buckets: WAIT_BUCKETS,
    registers,
  });
  // No org label (REQ-717): per-org waits come from the database, not Prometheus.
  const queueWait = fairShare.queueWait
    ? new Histogram({
        name: 'relay_queue_wait_seconds',
        help: 'Time from a ready job being due to a worker claiming it; reclaims not counted',
        buckets: QUEUE_WAIT_BUCKETS,
        registers,
      })
    : null;
  // At most topN orgs plus `other` per worker; orgs that leave the top N are dropped each read.
  const orgDue = fairShare.orgDue
    ? new Gauge({
        name: 'relay_org_jobs_due',
        help: `Due ready jobs of the orgs with the most, the rest under org_id="other"; each org is counted to ${String(ORG_DUE_CAP)}, so a value there means at least that many`,
        labelNames: ['org_id'],
        registers,
      })
    : null;
  const reclaims = new Counter({
    name: 'relay_lease_reclaims_total',
    // A hand-back bumps runs.reclaim_count like an expiry does, so the reclaim alerts see both.
    help: 'Claims that took an expired lease, plus leases handed back after a database failure',
    registers,
  });
  const stepDuration = new Histogram({
    name: 'relay_step_duration_seconds',
    help: 'Executor time per committed attempt',
    labelNames: ['node_type', 'status'],
    buckets: STEP_BUCKETS,
    registers,
  });
  const failures = new Counter({
    name: 'relay_step_attempt_failures_total',
    help: 'Failed attempts by error class',
    labelNames: ['node_type', 'class'],
    registers,
  });
  const retries = new Counter({
    name: 'relay_step_retries_total',
    help: 'Retries scheduled (retry_wait checkpoints committed)',
    labelNames: ['node_type'],
    registers,
  });
  const fallbacks = new Counter({
    name: 'relay_ai_fallbacks_total',
    help: 'ai calls a gateway answered from a fallback provider',
    labelNames: ['provider'],
    registers,
  });
  const tokens = new Counter({
    name: 'relay_ai_tokens_total',
    help: 'Model tokens spent',
    labelNames: ['kind'],
    registers,
  });
  const schemaFailures = new Counter({
    name: 'relay_ai_schema_failures_total',
    help: 'Model replies that failed output_schema, by call (1 first, 2 repair)',
    labelNames: ['attempt'],
    registers,
  });
  const replays = new Counter({
    name: 'relay_idempotent_replays_total',
    help: 'Side-effect sends the receiver answered from its idempotency cache',
    labelNames: ['node_type'],
    registers,
  });
  const leasesLost = new Counter({
    name: 'relay_lease_lost_total',
    help: 'Runs this worker stopped because another claim owned the lease',
    registers,
  });
  // The one owner of this name (D-275): the api counts its own cancels under another name.
  const runsEnded = new Counter({
    name: 'relay_runs_ended_total',
    help: 'Runs this worker ended, by terminal status',
    labelNames: ['status'],
    registers,
  });
  const runnerErrors = new Counter({
    name: 'relay_runner_errors_total',
    help: 'Unexpected run handler errors (poison-run catches)',
    registers,
  });
  const wakeListening = new Gauge({
    name: 'relay_worker_wake_listening',
    help: 'Whether the job wake-up LISTEN session is connected (REQ-236); 0 means polling only',
    registers,
  });
  const wakeups = new Counter({
    name: 'relay_worker_wakeups_total',
    help: 'Job wake-up notifications received, including one after each reconnect',
    registers,
  });
  const webhookAttempts = new Counter({
    name: 'relay_webhook_deliveries_total',
    help: 'Outbound webhook attempts by outcome (released: nothing sent, key service down)',
    labelNames: ['outcome'],
    registers,
  });
  const webhookDisabled = new Counter({
    name: 'relay_webhook_endpoints_disabled_total',
    help: 'Webhook endpoints auto-disabled after failing for the whole window',
    registers,
  });
  // Zero-valued series from the start, so a rate() over a fresh process isn't empty.
  for (const status of ['succeeded', 'failed', 'cancelled']) runsEnded.inc({ status }, 0);
  for (const kind of ['prompt', 'completion']) tokens.inc({ kind }, 0);
  for (const attempt of ['1', '2']) schemaFailures.inc({ attempt }, 0);
  for (const outcome of ['succeeded', 'retrying', 'dead', 'released']) {
    webhookAttempts.inc({ outcome }, 0);
  }

  return {
    registry,
    claimed({ reclaimed, waitedMs }) {
      scheduleToStart.observe(waitedMs / 1_000);
      if (reclaimed) reclaims.inc();
      // A reclaim's wait runs from the old lease's expiry, not from when the job fell due.
      else queueWait?.observe(waitedMs / 1_000);
    },
    stepFinished(nodeType, status, elapsedMs) {
      stepDuration.observe({ node_type: nodeType, status }, elapsedMs / 1_000);
    },
    attemptFailed(nodeType, errorClass) {
      failures.inc({ node_type: nodeType, class: errorClass });
    },
    retryScheduled(nodeType) {
      retries.inc({ node_type: nodeType });
    },
    aiFallback(provider) {
      fallbacks.inc({ provider });
    },
    aiTokens(prompt, completion) {
      if (prompt > 0) tokens.inc({ kind: 'prompt' }, prompt);
      if (completion > 0) tokens.inc({ kind: 'completion' }, completion);
    },
    aiSchemaFailure(call) {
      schemaFailures.inc({ attempt: String(call) });
    },
    idempotentReplay(nodeType) {
      replays.inc({ node_type: nodeType });
    },
    leaseLost() {
      leasesLost.inc();
    },
    leaseHandedBack() {
      reclaims.inc();
    },
    runEnded(status) {
      runsEnded.inc({ status });
    },
    runnerError() {
      runnerErrors.inc();
    },
    wakeListening(up) {
      wakeListening.set(up ? 1 : 0);
    },
    wakeNotified() {
      wakeups.inc();
    },
    webhookAttempt(outcome) {
      webhookAttempts.inc({ outcome });
    },
    webhookEndpointDisabled() {
      webhookDisabled.inc();
    },
    orgDue(due) {
      if (orgDue === null) return;
      orgDue.reset();
      if (due === null) return;
      for (const { orgId, due: n } of due.top) orgDue.set({ org_id: orgId }, n);
      orgDue.set({ org_id: 'other' }, due.other);
    },
  };
}
