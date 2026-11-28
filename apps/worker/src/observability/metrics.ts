import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';
import type { QueueDepth } from '@relay/db';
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
  runEnded(status: 'succeeded' | 'failed' | 'cancelled'): void;
  runnerError(): void;
}

export interface WorkerMetricSources {
  readonly queueDepth: () => Promise<QueueDepth>;
  readonly pool: () => { readonly total: number; readonly idle: number; readonly waiting: number };
  readonly log: Logger;
}

// Step latency spans a 1 ms condition to a 15 s model call.
const STEP_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 15, 30];
// Due-to-claim: the poll interval (500 ms) is the floor in a healthy queue.
const WAIT_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60];

/** The SAD section 12 list on a registry of its own, so tests and processes never share state. */
export function createWorkerMetrics(sources: WorkerMetricSources): WorkerMetrics {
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
  const scheduleToStart = new Histogram({
    name: 'relay_step_schedule_to_start_seconds',
    help: 'Time from a job being claimable to a worker claiming it',
    buckets: WAIT_BUCKETS,
    registers,
  });
  const reclaims = new Counter({
    name: 'relay_lease_reclaims_total',
    help: 'Claims that took an expired lease',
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
  // Zero-valued series from the start, so a rate() over a fresh process isn't empty.
  for (const status of ['succeeded', 'failed', 'cancelled']) runsEnded.inc({ status }, 0);
  for (const kind of ['prompt', 'completion']) tokens.inc({ kind }, 0);

  return {
    registry,
    claimed({ reclaimed, waitedMs }) {
      scheduleToStart.observe(waitedMs / 1_000);
      if (reclaimed) reclaims.inc();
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
    runEnded(status) {
      runsEnded.inc({ status });
    },
    runnerError() {
      runnerErrors.inc();
    },
  };
}
