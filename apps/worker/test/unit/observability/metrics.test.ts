import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkerMetrics, type WorkerMetrics } from '../../../src/observability/metrics.js';
import {
  startMetricsServer,
  type MetricsServer,
} from '../../../src/observability/metrics-server.js';

const log = pino({ level: 'silent' });

function metrics(
  queueDepth = () => Promise.resolve({ ready: 2, leased: 1, parked: 3 }),
  jobsDueOrLeased = () => Promise.resolve(2),
) {
  return createWorkerMetrics({
    queueDepth,
    jobsDueOrLeased,
    pool: () => ({ total: 4, idle: 3, waiting: 0 }),
    log,
  });
}

/** `name{labels} value` lines, so a test reads one sample without a parser. */
async function sample(m: WorkerMetrics, series: string): Promise<number | undefined> {
  const text = await m.registry.metrics();
  const line = text.split('\n').find((l) => l.startsWith(`${series} `));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
}

let server: MetricsServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe('worker metrics', () => {
  it('REQ-061: the pool gauge is read before the scrape queues its own queue-depth query', async () => {
    let waiting = 0;
    const m = createWorkerMetrics({
      // Like pg's pool.query: the request is queued synchronously, before the first await.
      queueDepth: () => {
        waiting += 1;
        return Promise.resolve({ ready: 0, leased: 0, parked: 0 }).finally(() => {
          waiting -= 1;
        });
      },
      jobsDueOrLeased: () => Promise.resolve(0),
      pool: () => ({ total: 1, idle: 1, waiting }),
      log,
    });
    expect(await sample(m, 'relay_db_pool_connections{state="waiting"}')).toBe(0);
  });

  it('REQ-061: exposes every relay_* series in the list, with no run_id label', async () => {
    const m = metrics();
    m.claimed({ reclaimed: true, waitedMs: 1_200 });
    m.stepFinished('notify', 'succeeded', 40);
    m.attemptFailed('http_request', 'transient');
    m.retryScheduled('http_request');
    m.aiFallback('beta');
    m.aiTokens(10, 5);
    m.aiSchemaFailure(2);
    m.idempotentReplay('notify');
    m.leaseLost();
    m.runEnded('succeeded');
    const text = await m.registry.metrics();
    for (const name of [
      'relay_queue_depth',
      'relay_step_schedule_to_start_seconds',
      'relay_step_duration_seconds',
      'relay_step_attempt_failures_total',
      'relay_step_retries_total',
      'relay_ai_fallbacks_total',
      'relay_lease_reclaims_total',
      'relay_runs_ended_total',
      'relay_ai_tokens_total',
      'relay_ai_schema_failures_total',
      'relay_idempotent_replays_total',
      'relay_lease_lost_total',
    ]) {
      expect(text).toContain(`# TYPE ${name} `);
    }
    expect(text).not.toMatch(/run_id|step_seq|workflow_id|trace_id/);
    expect(await sample(m, 'relay_queue_depth{state="parked"}')).toBe(3);
    expect(await sample(m, 'relay_lease_reclaims_total')).toBe(1);
    expect(await sample(m, 'relay_step_schedule_to_start_seconds_sum')).toBe(1.2);
    expect(
      await sample(
        m,
        'relay_step_attempt_failures_total{node_type="http_request",class="transient"}',
      ),
    ).toBe(1);
    expect(await sample(m, 'relay_ai_tokens_total{kind="completion"}')).toBe(5);
    expect(await sample(m, 'relay_runs_ended_total{status="failed"}')).toBe(0);
  });

  it('REQ-209: counts the AI schema failures, idempotent replays and lost leases the alert rules name', async () => {
    const m = metrics();
    m.aiSchemaFailure(2);
    m.idempotentReplay('notify');
    m.leaseLost();
    expect(await sample(m, 'relay_ai_schema_failures_total{attempt="2"}')).toBe(1);
    expect(await sample(m, 'relay_idempotent_replays_total{node_type="notify"}')).toBe(1);
    expect(await sample(m, 'relay_lease_lost_total')).toBe(1);
  });

  it('REQ-646: a hand-back after a database failure counts as a reclaim for the reclaim-storm alert', async () => {
    const m = metrics();
    m.claimed({ reclaimed: true, waitedMs: 0 });
    m.leaseHandedBack();
    // The claim after a hand-back is not an expired lease, so the run counts once.
    m.claimed({ reclaimed: false, waitedMs: 0 });
    expect(await sample(m, 'relay_lease_reclaims_total')).toBe(2);
  });

  it('REQ-082: exposes the pool gauge, the runner error counter and default process metrics', async () => {
    const m = metrics();
    m.runnerError();
    expect(await sample(m, 'relay_db_pool_connections{state="idle"}')).toBe(3);
    expect(await sample(m, 'relay_db_pool_connections{state="waiting"}')).toBe(0);
    expect(await sample(m, 'relay_runner_errors_total')).toBe(1);
    expect(await m.registry.metrics()).toContain('# TYPE process_cpu_user_seconds_total counter');
  });

  it('REQ-027: a scrape with the database down still answers, without queue samples', async () => {
    const m = metrics(() => Promise.reject(new Error('connection refused')));
    const text = await m.registry.metrics();
    expect(text).toContain('# TYPE relay_queue_depth gauge');
    expect(text).not.toContain('relay_queue_depth{');
  });

  it('REQ-643: the due-work gauge refreshes each scrape and omits its sample on query failure', async () => {
    const count = vi
      .fn<() => Promise<number>>()
      .mockResolvedValueOnce(4)
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockResolvedValueOnce(0);
    const m = metrics(undefined, count);
    expect(count).not.toHaveBeenCalled();
    const firstScrape = await m.registry.metrics();
    expect(firstScrape).toContain('# TYPE relay_jobs_due_or_leased gauge');
    expect(firstScrape).toContain('relay_jobs_due_or_leased 4');
    const failedScrape = await m.registry.metrics();
    expect(failedScrape).not.toMatch(/^relay_jobs_due_or_leased /m);
    expect(failedScrape).toContain('relay_queue_depth{state="ready"} 2');
    expect(await sample(m, 'relay_jobs_due_or_leased')).toBe(0);
    expect(count).toHaveBeenCalledTimes(3);
  });

  it("REQ-643, REQ-780: the due-work gauge's help says multi mode leaves out suspended orgs, unlike the PostgreSQL trigger", async () => {
    const help = (await metrics().registry.metrics())
      .split('\n')
      .find((l) => l.startsWith('# HELP relay_jobs_due_or_leased '));
    expect(help).toContain("the KEDA query's count");
    expect(help).toMatch(/multi mode leaves out suspended orgs'.+PostgreSQL trigger counts/);
  });

  it('REQ-061: two registries never share samples', async () => {
    const a = metrics();
    const b = metrics();
    a.runnerError();
    expect(await sample(b, 'relay_runner_errors_total')).toBe(0);
  });
});

/** A multi-tenant worker's metrics (REQ-745). */
function fairShareMetrics() {
  return createWorkerMetrics(
    {
      queueDepth: () => Promise.resolve({ ready: 0, leased: 0, parked: 0 }),
      jobsDueOrLeased: () => Promise.resolve(0),
      pool: () => ({ total: 1, idle: 1, waiting: 0 }),
      log,
    },
    { queueWait: true, orgDue: true },
  );
}

describe('fair-share metrics (REQ-745)', () => {
  it('REQ-745: a single-mode worker registers neither the queue-wait histogram nor the org gauge', async () => {
    const m = metrics();
    m.claimed({ reclaimed: false, waitedMs: 3_000 });
    m.orgDue({ top: [{ orgId: 'org_a', due: 4 }], other: 1 });
    const text = await m.registry.metrics();
    expect(text).not.toContain('relay_queue_wait_seconds');
    expect(text).not.toContain('relay_org_jobs_due');
  });

  it('REQ-745: the queue-wait histogram observes each ready claim in minute-wide buckets, without labels or reclaims', async () => {
    const m = fairShareMetrics();
    m.claimed({ reclaimed: false, waitedMs: 2_000 });
    m.claimed({ reclaimed: false, waitedMs: 150_000 });
    // A reclaim waited on the old lease's expiry, not the queue.
    m.claimed({ reclaimed: true, waitedMs: 900_000 });
    expect(await sample(m, 'relay_queue_wait_seconds_count')).toBe(2);
    expect(await sample(m, 'relay_queue_wait_seconds_sum')).toBe(152);
    expect(await sample(m, 'relay_queue_wait_seconds_bucket{le="120"}')).toBe(1);
    expect(await sample(m, 'relay_queue_wait_seconds_bucket{le="300"}')).toBe(2);
    expect(await sample(m, 'relay_queue_wait_seconds_bucket{le="1800"}')).toBe(2);
    const text = await m.registry.metrics();
    expect(
      text.split('\n').filter((l) => l.startsWith('relay_queue_wait_seconds')),
    ).not.toContainEqual(expect.stringMatching(/org_id|workspace_id/));
    // The existing schedule-to-start histogram is unchanged: it still counts all three.
    expect(await sample(m, 'relay_step_schedule_to_start_seconds_count')).toBe(3);
  });

  it('REQ-745: the org gauge holds the top orgs by id plus other, and drops orgs that leave the top', async () => {
    const m = fairShareMetrics();
    m.orgDue({
      top: [
        { orgId: 'org_a', due: 40 },
        { orgId: 'org_b', due: 3 },
      ],
      other: 5,
    });
    expect(await sample(m, 'relay_org_jobs_due{org_id="org_a"}')).toBe(40);
    expect(await sample(m, 'relay_org_jobs_due{org_id="org_b"}')).toBe(3);
    expect(await sample(m, 'relay_org_jobs_due{org_id="other"}')).toBe(5);
    m.orgDue({ top: [{ orgId: 'org_c', due: 7 }], other: 0 });
    expect(await sample(m, 'relay_org_jobs_due{org_id="org_a"}')).toBeUndefined();
    expect(await sample(m, 'relay_org_jobs_due{org_id="org_c"}')).toBe(7);
    expect(await sample(m, 'relay_org_jobs_due{org_id="other"}')).toBe(0);
    // A failed read clears it rather than leave a stale ranking.
    m.orgDue(null);
    expect(await m.registry.metrics()).not.toContain('relay_org_jobs_due{');
  });
});

describe('worker metrics server', () => {
  it('REQ-061: serves GET /metrics on its own port in the Prometheus text format', async () => {
    const m = metrics();
    server = await startMetricsServer(m.registry, { host: '127.0.0.1', port: 0 }, log);
    const res = await fetch(`http://127.0.0.1:${String(server.port)}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    expect(await res.text()).toContain('relay_queue_depth{state="ready"} 2');
  });

  it.each([
    ['another path', 'GET', '/'],
    ['another method', 'POST', '/metrics'],
  ])('REQ-061: answers 404 for %s', async (_name, method, path) => {
    server = await startMetricsServer(metrics().registry, { host: '127.0.0.1', port: 0 }, log);
    const res = await fetch(`http://127.0.0.1:${String(server.port)}${path}`, { method });
    expect(res.status).toBe(404);
  });
});
