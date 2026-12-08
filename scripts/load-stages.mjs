// The arithmetic behind `pnpm load --scenario 5` (REQ-275), kept apart from the script so it can
// be tested without a running stack.

/** Nearest-rank percentile in ms, rounded to 0.1. */
export function pct(sorted, p) {
  if (sorted.length === 0) return null;
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[Math.max(0, i)] * 10) / 10;
}

export function latency(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return { n: sorted.length, p50: pct(sorted, 50), p95: pct(sorted, 95), p99: pct(sorted, 99) };
}

export function countBy(items, key) {
  const out = {};
  for (const item of items) out[key(item)] = (out[key(item)] ?? 0) + 1;
  return out;
}

/** `--stages 5,10,20` as rates, or null when any entry isn't a positive number. */
export function parseStages(text) {
  const rates = String(text)
    .split(',')
    .map((s) => Number(s.trim()));
  return rates.length > 0 && rates.every((r) => Number.isFinite(r) && r > 0) ? rates : null;
}

// A stage kept up while its own runs' schedule-to-start p95 met SAD section 2's 2 s target. A
// growing backlog shows there within a stage, and runs in flight at a window edge don't count.
const KEPT_UP_START_P95_MS = 2_000;
export const ACCEPTED = new Set([200, 201, 202]);
/**
 * Why a trigger wasn't admitted, as `<status> <code>`: `503 queue_full` is admission control and
 * `503 database_failure` an overloaded api. A response with no api error body (a proxy's page, a
 * dropped connection) gets `no_code`.
 */
export function refusalCode(r) {
  const err = r.json?.error;
  const code = typeof err === 'string' ? err : typeof err?.code === 'string' ? err.code : 'no_code';
  return `${String(r.status)} ${code}`;
}

/** Refused responses counted by `refusalCode`; admitted ones aren't listed. */
export function refusalsByCode(responses) {
  return countBy(
    responses.filter((r) => !ACCEPTED.has(r.status)),
    refusalCode,
  );
}

/** A trigger response's run id, under either field name the api has used. */
export const runIdOf = (r) => r.json?.run_id ?? r.json?.id;
const round1 = (n) => Math.round(n * 10) / 10;

/**
 * One row per stage, from what each stage sent (`{rate, from, to, responses}`, times in ms) and
 * every run's trace once settled. A stage's completions are the runs that finished inside its
 * window, whichever stage admitted them, so a backlog carried over still counts as throughput.
 * `kept_up` is false once the stage's schedule-to-start p95 passes 2 s (the backlog is growing),
 * when it admitted nothing, or when any run it admitted never started or never settled, since a
 * p95 over only the runs that finished would hide exactly the ones that waited longest.
 */
export function stageReport(stages, traces) {
  const at = (iso) => new Date(iso).getTime();
  const byId = new Map(traces.map((t) => [t.run_id, t]));
  const rows = stages.map((st) => {
    const accepted = st.responses.filter((r) => ACCEPTED.has(r.status));
    const own = accepted.map((r) => byId.get(runIdOf(r))).filter(Boolean);
    const unsettled = accepted.length - own.filter((t) => t.started_at && t.finished_at).length;
    const windowSec = (st.to - st.from) / 1000;
    const finished = traces.filter(
      (t) => t.finished_at && at(t.finished_at) >= st.from && at(t.finished_at) < st.to,
    ).length;
    const starts = latency(
      own.filter((t) => t.started_at).map((t) => at(t.started_at) - at(t.created_at)),
    );
    return {
      offered_rps: st.rate,
      responses_by_status: countBy(st.responses, (r) => String(r.status)),
      refusals_by_code: refusalsByCode(st.responses),
      admitted_rps: round1(accepted.length / windowSec),
      completed_rps: round1(finished / windowSec),
      unsettled,
      kept_up: unsettled === 0 && starts.p95 !== null && starts.p95 <= KEPT_UP_START_P95_MS,
      trigger_latency_ms: latency(accepted.map((r) => r.ms)),
      schedule_to_start_ms: starts,
    };
  });
  // Capacity: the highest completion rate any stage reached. Sustainable: the highest offered
  // rate the stack kept up with, before the first stage it didn't.
  const firstBehind = rows.findIndex((r) => !r.kept_up);
  const keptUp = firstBehind === -1 ? rows : rows.slice(0, firstBehind);
  return {
    stages: rows,
    peak_completed_rps: rows.length === 0 ? null : Math.max(...rows.map((r) => r.completed_rps)),
    sustained_rps: keptUp.length === 0 ? null : keptUp[keptUp.length - 1].offered_rps,
  };
}
