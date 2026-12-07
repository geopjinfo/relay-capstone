// The arithmetic behind `pnpm bench:scale` (REQ-588), kept apart from the script so it can be
// tested without a running stack.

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
export function armRow({ adapters, workers, load, notify, sse, fallbacks }) {
  const atSustained = load.stages.find((s) => s.offered_rps === load.sustained_rps);
  const byStatus = load.runs_by_status ?? {};
  const settled = Object.entries(byStatus).filter(([status]) => status !== 'unfinished');
  const runsOk =
    (byStatus.unfinished ?? 0) === 0 && settled.every(([status]) => status === 'succeeded');
  const dupOk = load.duplication_check?.exit_code === 0;
  return {
    adapters,
    workers,
    peak_completed_rps: load.peak_completed_rps,
    sustained_rps: load.sustained_rps,
    schedule_to_start_p95_ms: atSustained?.schedule_to_start_ms.p95 ?? null,
    runs: settled.reduce((sum, [, n]) => sum + n, 0),
    notify_lock: notify,
    sse,
    adapter_fallbacks: fallbacks,
    duplication_check_exit: load.duplication_check?.exit_code ?? null,
    pass: runsOk && dupOk && sse.held === sse.target && sse.opened === sse.target,
  };
}

/** The table EXPERIMENTS.md carries, one line per arm. */
export function markdownTable(rows) {
  const head =
    '| Adapters | Workers | Sustained | Peak completed | Start p95 at sustained | NOTIFY lock waits | SSE held | Adapter fallbacks | Duplicates check |';
  const rule = '|---|---|---|---|---|---|---|---|---|';
  const lines = rows.map((r) =>
    [
      r.adapters,
      r.workers,
      r.sustained_rps === null ? 'none' : `${r.sustained_rps} runs/s`,
      `${r.peak_completed_rps} runs/s`,
      r.schedule_to_start_p95_ms === null ? 'n/a' : `${r.schedule_to_start_p95_ms} ms`,
      `${String(Math.round((r.notify_lock.share_with_waiters ?? 0) * 1_000) / 10)}% of samples, max ${String(r.notify_lock.max_waiters ?? 0)}`,
      `${r.sse.held} of ${r.sse.target}`,
      String(r.adapter_fallbacks),
      r.duplication_check_exit === 0 ? 'passed' : 'FAILED',
    ].join(' | '),
  );
  return [head, rule, ...lines.map((l) => `| ${l} |`)].join('\n');
}
