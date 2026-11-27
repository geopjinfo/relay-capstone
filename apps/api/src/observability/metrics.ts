import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';

/** What the api reports; prom-client stays behind this (CODING_STANDARDS 11). */
export interface ApiMetrics {
  readonly registry: Registry;
  /** `route` is the route template (`/runs/:id`), never the raw path (REQ-082). */
  observeRequest(route: string, method: string, statusCode: number, seconds: number): void;
  /** Reject and cancel end runs on the api side; the worker counts the rest. */
  runEnded(status: 'succeeded' | 'failed' | 'cancelled'): void;
}

export interface ApiMetricSources {
  readonly pool: () => { readonly total: number; readonly idle: number; readonly waiting: number };
}

// OpenTelemetry's recommended HTTP server buckets, in seconds.
const HTTP_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10];
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

export function createApiMetrics(sources: ApiMetricSources): ApiMetrics {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  const registers = [registry];

  const requests = new Histogram({
    name: 'http_server_request_duration_seconds',
    help: 'Api request duration by route template',
    labelNames: ['route', 'method', 'status_code'],
    buckets: HTTP_BUCKETS,
    registers,
  });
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
  const runsEnded = new Counter({
    name: 'relay_runs_ended_total',
    help: 'Runs the api ended, by terminal status',
    labelNames: ['status'],
    registers,
  });
  runsEnded.inc({ status: 'cancelled' }, 0);

  return {
    registry,
    observeRequest(route, method, statusCode, seconds) {
      // A client picks the method, so an unknown one can't mint a series.
      const m = METHODS.has(method) ? method : 'other';
      requests.observe({ route, method: m, status_code: String(statusCode) }, seconds);
    },
    runEnded(status) {
      runsEnded.inc({ status });
    },
  };
}
