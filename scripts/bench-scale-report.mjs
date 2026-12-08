// The arithmetic behind `pnpm bench:scale` (REQ-588), kept apart from the script so it can be
// tested without a running stack.

/** REQ-588's run: both adapter sets at 1, 3 and 10 workers, 5,000 streams, 200 ms upstream. */
export const BENCH_DEFAULTS = {
  adapters: 'postgres,redis',
  workers: '1,3,10',
  concurrency: '4',
  // Offered runs/s per worker for each stage, so every worker count is pushed past its slots.
  stagesPerWorker: '5,10,15,20',
  stageSeconds: '30',
  latencyMs: '200',
  streams: '5000',
  sampleMs: 100,
};

/** `1,3,10` as positive whole numbers, or null when any entry isn't one. */
export function parseCounts(text) {
  const counts = String(text)
    .split(',')
    .map((s) => s.trim());
  return counts.length > 0 && counts.every((s) => /^[1-9]\d*$/.test(s)) ? counts.map(Number) : null;
}

/** `postgres,redis` as adapter names, or null when any entry is neither. */
export function parseAdapters(text) {
  const names = String(text)
    .split(',')
    .map((s) => s.trim());
  return names.length > 0 && names.every((n) => n === 'postgres' || n === 'redis') ? names : null;
}

/**
 * Backends waiting on the lock every NOTIFY commit takes: AccessExclusiveLock on object 0 of
 * pg_database. Matched in pg_locks rather than by `wait_event = 'object'`, which also counts
 * waits on any other shared object, such as a role being altered.
 */
export const NOTIFY_WAITERS = `SELECT count(DISTINCT pid)::int AS n FROM pg_locks
  WHERE locktype = 'object' AND classid = 'pg_database'::regclass AND objid = 0
    AND objsubid = 0 AND NOT granted`;

/**
 * NOTIFY's commit lock, from samples of how many backends waited on it: the share of samples with
 * a waiter and the most at once. Postgres serializes the commits that sent a NOTIFY on one lock,
 * so waiters here are the cost the wake-ups add to writes.
 */
export function notifyLockReport(samples) {
  const waiting = samples.filter((n) => n > 0).length;
  return {
    samples: samples.length,
    share_with_waiters:
      samples.length === 0 ? null : Math.round((waiting / samples.length) * 1_000) / 1_000,
    max_waiters: samples.length === 0 ? null : Math.max(...samples),
  };
}

/** The share of a stage's offered triggers it must admit to count as kept up. */
export const ADMITTED_SHARE = 0.99;

/**
 * Host CPU busy share between two `/proc/stat` "cpu" lines (user nice system idle iowait irq
 * softirq steal ...), or null when either is missing. Docker runs on the same host here, so it
 * covers every container and the load generator.
 */
export function cpuBusy(before, after) {
  const parse = (line) =>
    typeof line === 'string' && line.startsWith('cpu ')
      ? // guest and guest_nice are already inside user and nice.
        line.trim().split(/\s+/).slice(1, 9).map(Number)
      : null;
  const a = parse(before);
  const b = parse(after);
  if (a === null || b === null) return null;
  const total = b.reduce((sum, v, i) => sum + v - (a[i] ?? 0), 0);
  const idle = b[3] - a[3] + (b[4] - a[4]);
  return total <= 0 ? null : Math.round((1 - idle / total) * 1_000) / 1_000;
}

/** Relay's metric line value, or 0 when the series isn't there. */
export function metricValue(text, name, labels = '') {
  const line = String(text)
    .split('\n')
    .find((l) => l.startsWith(`${name}${labels} `) || (labels === '' && l.startsWith(`${name} `)));
  return line === undefined ? 0 : Number(line.split(' ').at(-1));
}

/**
 * One arm's row from `pnpm load --scenario 5`'s summary and the side measurements. It passes when
 * every admitted run succeeded, the duplication check exited 0 and every stream it asked for was
 * opened and still open at the end.
 */
export function armRow({ adapters, workers, load, notify, cpu = null, sse, fallbacks }) {
  // Stricter than the load script's own rule: a stage that refused triggers (503 or timeouts)
  // didn't keep up either, even when the runs it did admit started on time.
  const firstBehind = load.stages.findIndex(
    (s) => !s.kept_up || s.admitted_rps < s.offered_rps * ADMITTED_SHARE,
  );
  const keptUp = firstBehind === -1 ? load.stages : load.stages.slice(0, firstBehind);
  const atSustained = keptUp.at(-1);
  const byStatus = load.runs_by_status ?? {};
  const settled = Object.entries(byStatus).filter(([status]) => status !== 'unfinished');
  const runs = settled.reduce((sum, [, n]) => sum + n, 0);
  // An arm that read no runs back proves nothing, so it can't pass.
  const runsOk =
    runs > 0 &&
    (byStatus.unfinished ?? 0) === 0 &&
    settled.every(([status]) => status === 'succeeded');
  const dupOk = load.duplication_check?.exit_code === 0;
  return {
    adapters,
    workers,
    peak_completed_rps: load.peak_completed_rps,
    sustained_rps: atSustained?.offered_rps ?? null,
    schedule_to_start_p95_ms: atSustained?.schedule_to_start_ms.p95 ?? null,
    runs,
    notify_lock: notify,
    cpu_busy: cpu,
    sse,
    adapter_fallbacks: fallbacks,
    duplication_check_exit: load.duplication_check?.exit_code ?? null,
    pass: runsOk && dupOk && sse.held === sse.target && sse.opened === sse.target,
  };
}

/** An arm that threw before it could measure: listed, failed, with the reason. */
export function failedRow(adapters, workers, reason) {
  return {
    adapters,
    workers,
    peak_completed_rps: null,
    sustained_rps: null,
    schedule_to_start_p95_ms: null,
    runs: 0,
    notify_lock: notifyLockReport([]),
    cpu_busy: null,
    sse: { target: 0, opened: 0, held: 0, refused: 0, run_frames: 0 },
    adapter_fallbacks: null,
    duplication_check_exit: null,
    pass: false,
    // One table cell: the first line only, with no column breaks.
    error: String(reason).split('\n')[0].replaceAll('|', '/'),
  };
}

/** The table EXPERIMENTS.md carries, one line per arm. */
export function markdownTable(rows) {
  const head =
    '| Adapters | Workers | Sustained | Peak completed | Start p95 at sustained | NOTIFY lock waits | Host CPU busy | SSE held | Adapter fallbacks | Duplicates check |';
  const rule = '|---|---|---|---|---|---|---|---|---|---|';
  const lines = rows.map((r) =>
    [
      r.adapters,
      r.workers,
      r.sustained_rps === null ? 'none' : `${r.sustained_rps} runs/s`,
      r.peak_completed_rps === null ? 'none' : `${r.peak_completed_rps} runs/s`,
      r.schedule_to_start_p95_ms === null ? 'n/a' : `${r.schedule_to_start_p95_ms} ms`,
      `${String(Math.round((r.notify_lock.share_with_waiters ?? 0) * 1_000) / 10)}% of samples, max ${String(r.notify_lock.max_waiters ?? 0)}`,
      r.cpu_busy === null ? 'n/a' : `${String(Math.round(r.cpu_busy * 100))}%`,
      `${r.sse.held} of ${r.sse.target}`,
      r.adapter_fallbacks === null ? 'n/a' : String(r.adapter_fallbacks),
      r.error !== undefined
        ? `FAILED: ${r.error}`
        : r.duplication_check_exit === 0
          ? 'passed'
          : 'FAILED',
    ].join(' | '),
  );
  return [head, rule, ...lines.map((l) => `| ${l} |`)].join('\n');
}
