import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BENCH_DEFAULTS,
  armRow,
  failedRow,
  cpuBusy,
  markdownTable,
  metricValue,
  NOTIFY_WAITERS,
  notifyLockReport,
  parseAdapters,
  parseCounts,
  type LoadSummary,
} from '../../../scripts/bench-scale-report.mjs';

// REQ-588: the scale benchmark's arithmetic, checked without a running stack.

const latency = (p95: number | null) => ({ n: 10, p50: p95, p95, p99: p95 });
const stage = (offered: number, keptUp: boolean, p95: number, admitted = offered) => ({
  offered_rps: offered,
  responses_by_status: { '202': admitted * 30 },
  admitted_rps: admitted,
  completed_rps: offered,
  unsettled: 0,
  kept_up: keptUp,
  trigger_latency_ms: latency(12),
  schedule_to_start_ms: latency(p95),
});
const load = (over: Partial<LoadSummary> = {}): LoadSummary => ({
  stages: [stage(15, true, 40), stage(30, true, 90), stage(45, false, 4_000)],
  peak_completed_rps: 41.2,
  sustained_rps: 30,
  runs_by_status: { succeeded: 2_700, unfinished: 0 },
  duplication_check: { exit_code: 0 },
  ...over,
});
const sse = { target: 5_000, opened: 5_000, held: 5_000, refused: 0, run_frames: 9_000 };
const notify = notifyLockReport([0, 0, 1, 0]);

describe('REQ-588: bench:scale arguments', () => {
  it('REQ-588: worker counts are positive whole numbers', () => {
    expect(parseCounts('1,3,10')).toEqual([1, 3, 10]);
    expect(parseCounts(' 4 ')).toEqual([4]);
    expect(parseCounts('1,0')).toBeNull();
    expect(parseCounts('1,,3')).toBeNull();
    expect(parseCounts('2.5')).toBeNull();
  });

  it('REQ-588: adapter sets are postgres or redis only', () => {
    expect(parseAdapters('postgres,redis')).toEqual(['postgres', 'redis']);
    expect(parseAdapters('redis')).toEqual(['redis']);
    expect(parseAdapters('postgres,kafka')).toBeNull();
  });
});

describe('REQ-588: bench:scale measurements', () => {
  it('REQ-588: NOTIFY lock waits report the share of samples with a waiter and the peak', () => {
    expect(notifyLockReport([0, 2, 0, 1])).toEqual({
      samples: 4,
      share_with_waiters: 0.5,
      max_waiters: 2,
    });
    expect(notifyLockReport([])).toEqual({
      samples: 0,
      share_with_waiters: null,
      max_waiters: null,
    });
  });

  it('REQ-588: NOTIFY waiters are the backends not yet granted object 0 of pg_database, not any object lock', () => {
    const sql = NOTIFY_WAITERS.replace(/\s+/g, ' ');
    expect(sql).toContain('FROM pg_locks');
    expect(sql).toContain("locktype = 'object'");
    expect(sql).toContain("classid = 'pg_database'::regclass");
    expect(sql).toContain('objid = 0');
    expect(sql).toContain('NOT granted');
    // wait_event 'object' also matches a wait on a schema or a role, which isn't NOTIFY.
    expect(sql).not.toContain('wait_event');
    expect(readFileSync('scripts/bench-scale.mjs', 'utf8')).toContain(
      'client.query(NOTIFY_WAITERS)',
    );
  });

  it('REQ-588: host CPU busy share comes from two /proc/stat cpu lines', () => {
    // user nice system idle iowait irq softirq steal: 300 busy and 100 idle+iowait of 400.
    expect(cpuBusy('cpu  100 0 100 800 0 0 0 0', 'cpu  250 0 250 880 20 0 0 0')).toBe(0.75);
    expect(cpuBusy(null, 'cpu  1 0 0 0 0 0 0 0')).toBeNull();
    expect(cpuBusy('cpu  1 0 0 0', 'cpu  1 0 0 0')).toBeNull();
  });

  it('REQ-588: reads one labelled series from a metrics page, 0 when absent', () => {
    const page = [
      '# HELP relay_adapter_fallbacks_total x',
      'relay_adapter_fallbacks_total{port="rate_limit"} 3',
      'relay_adapter_fallbacks_total{port="event_bus"} 1',
    ].join('\n');
    expect(metricValue(page, 'relay_adapter_fallbacks_total', '{port="event_bus"}')).toBe(1);
    expect(metricValue(page, 'relay_adapter_fallbacks_total', '{port="rate_limit"}')).toBe(3);
    expect(metricValue('', 'relay_adapter_fallbacks_total', '{port="event_bus"}')).toBe(0);
  });
});

describe('REQ-588: bench:scale verdict', () => {
  const row = (over: Partial<LoadSummary> = {}, held = sse) =>
    armRow({ adapters: 'redis', workers: 3, load: load(over), notify, sse: held, fallbacks: 0 });

  it('REQ-588: takes start p95 from the sustained stage and passes a clean arm', () => {
    const r = row();
    expect(r).toMatchObject({
      sustained_rps: 30,
      schedule_to_start_p95_ms: 90,
      runs: 2_700,
      pass: true,
    });
  });

  it('REQ-588: a duplicate send fails the arm', () => {
    expect(row({ duplication_check: { exit_code: 1 } }).pass).toBe(false);
  });

  it('REQ-588: a failed or unfinished run fails the arm', () => {
    expect(row({ runs_by_status: { succeeded: 2_699, failed: 1, unfinished: 0 } }).pass).toBe(
      false,
    );
    expect(row({ runs_by_status: { succeeded: 2_699, unfinished: 1 } }).pass).toBe(false);
  });

  it('REQ-588: a stream refused or dropped before the end fails the arm', () => {
    expect(row({}, { ...sse, opened: 4_980, refused: 20, held: 4_980 }).pass).toBe(false);
    expect(row({}, { ...sse, held: 4_999 }).pass).toBe(false);
  });

  it('REQ-588: an arm that never kept up has no sustained rate or start p95', () => {
    const r = row({ stages: [stage(15, false, 4_000)], sustained_rps: null });
    expect(r.sustained_rps).toBeNull();
    expect(r.schedule_to_start_p95_ms).toBeNull();
  });

  it('REQ-588: a stage that refused triggers ends the sustained rate even if its runs started on time', () => {
    const r = row({ stages: [stage(15, true, 40), stage(30, true, 90, 25), stage(45, true, 80)] });
    expect(r).toMatchObject({ sustained_rps: 15, schedule_to_start_p95_ms: 40 });
  });

  it('REQ-588: prints one table line per arm with the duplicate verdict', () => {
    const table = markdownTable([row(), row({ duplication_check: { exit_code: 1 } })]);
    const lines = table.split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[2]).toContain(
      '| redis | 3 | 30 runs/s | 41.2 runs/s | 90 ms | 25% of samples, max 1 | n/a | 5000 of 5000 | 0 | passed |',
    );
    expect(lines[3]).toContain('FAILED');
  });

  it('REQ-588: an arm that read no runs back cannot pass', () => {
    expect(row({ runs_by_status: {} }).pass).toBe(false);
    expect(row({ runs_by_status: { unfinished: 0 } }).pass).toBe(false);
  });

  it('REQ-588: an arm that threw is listed as failed with its reason', () => {
    const failed = failedRow('postgres', 10, 'compose up timed out');
    expect(failed).toMatchObject({ pass: false, runs: 0, error: 'compose up timed out' });
    expect(markdownTable([failed]).split('\n')[2]).toContain('| FAILED: compose up timed out |');
  });

  it('REQ-588: by default both adapter sets run at 1, 3 and 10 workers with 5,000 streams and 200 ms upstream', () => {
    expect(BENCH_DEFAULTS).toMatchObject({
      adapters: 'postgres,redis',
      workers: '1,3,10',
      streams: '5000',
      latencyMs: '200',
      sampleMs: 100,
    });
    expect(parseCounts(BENCH_DEFAULTS.stagesPerWorker)).toEqual([5, 10, 15, 20]);
  });

  it('REQ-588: pnpm bench:scale runs the script', () => {
    const pkg: unknown = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(pkg).toMatchObject({ scripts: { 'bench:scale': 'node scripts/bench-scale.mjs' } });
  });
});
