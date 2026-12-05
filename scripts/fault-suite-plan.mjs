// REQ-593: the fault catalogue and the checks every scenario must pass. Pure, so it is unit tested.

const SECOND = 1_000;

/**
 * holdMs: how long the fault stays before it heals; null keeps it until the wave ends.
 * boundMs: the stated recovery time, from the heal to every run in a terminal state.
 * expect: 'succeeded' needs every run to succeed; 'terminal' lets a run fail with an error code.
 * maxReclaims: per run, where the fault must not expire a lease; null when expiry is the point.
 */
export const SCENARIOS = Object.freeze(
  [
    {
      id: 'postgres-restart',
      fault: 'Postgres fast shutdown and restart while sends are in flight',
      holdMs: 0,
      boundMs: 60 * SECOND,
      expect: 'succeeded',
      maxReclaims: null,
      evidence: 'Postgres did not restart',
    },
    {
      id: 'pgbouncer-drop',
      fault: 'every connection on both PgBouncer legs cut, then allowed back',
      holdMs: 3 * SECOND,
      boundMs: 30 * SECOND,
      expect: 'succeeded',
      // A checkpoint that loses its connection gives the lease up to expiry, then a reclaim.
      maxReclaims: null,
      evidence: 'no worker connection was cut',
    },
    {
      id: 'latency',
      fault: '150 ms each way to Postgres and 700 ms each way to the mock world',
      holdMs: null,
      boundMs: 60 * SECOND,
      expect: 'succeeded',
      maxReclaims: 0,
      evidence: 'no send took longer than the added latency',
    },
    {
      id: 'postgres-partition',
      fault: 'worker to Postgres traffic blackholed for longer than the 20 s lease',
      holdMs: 30 * SECOND,
      boundMs: 60 * SECOND,
      expect: 'succeeded',
      maxReclaims: null,
      evidence: 'no lease expired during the partition',
    },
    {
      id: 'upstream-partition',
      fault: 'mock world responses blackholed, so sends land but the worker never hears back',
      holdMs: 12 * SECOND,
      boundMs: 60 * SECOND,
      expect: 'succeeded',
      maxReclaims: 0,
      evidence: 'no retried send was replayed by the mock world',
    },
    {
      id: 'clock-skew-ahead',
      fault: 'worker wall clock 5 min ahead',
      holdMs: null,
      skewMs: 300 * SECOND,
      boundMs: 60 * SECOND,
      expect: 'succeeded',
      maxReclaims: 0,
      evidence: 'the worker clock was not skewed',
    },
    {
      id: 'clock-skew-behind',
      fault: 'worker wall clock 5 min behind',
      holdMs: null,
      skewMs: -300 * SECOND,
      boundMs: 60 * SECOND,
      expect: 'succeeded',
      maxReclaims: 0,
      evidence: 'the worker clock was not skewed',
    },
    {
      id: 'disk-full',
      fault: 'Postgres data disk filled to the last byte while sends are in flight',
      holdMs: 20 * SECOND,
      boundMs: 90 * SECOND,
      expect: 'terminal',
      maxReclaims: null,
      evidence: 'Postgres logged no "No space left on device"',
    },
  ].map((s) => Object.freeze(s)),
);

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

export function selectScenarios(only) {
  if (only === undefined) return SCENARIOS;
  const ids = only
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (ids.length === 0) throw new Error('no scenario selected');
  const unknown = ids.find((id) => !SCENARIOS.some((s) => s.id === id));
  if (unknown !== undefined) throw new Error(`unknown scenario: ${unknown}`);
  return SCENARIOS.filter((s) => ids.includes(s.id));
}

/** Executed sends per idempotency key: 2xx and not a replay of an earlier key. */
function executedByKey(ledger) {
  const counts = new Map();
  for (const entry of ledger) {
    if (entry.replayed || entry.status < 200 || entry.status >= 300) continue;
    const key = entry.idempotency_key ?? '(no key)';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * observation: { runs: [{ run_id, status, error_code, reclaim_count }], ledger: mock world entries,
 * recoveryMs, faultObserved }. Returns the failures; empty means the scenario passed.
 */
export function evaluate(scenario, observation) {
  const failures = [];
  const { runs, ledger, recoveryMs, faultObserved } = observation;
  if (!faultObserved) failures.push(`the fault was not observed: ${scenario.evidence}`);

  for (const { run_id: id, status, error_code: code, reclaim_count: reclaims } of runs) {
    if (!TERMINAL.has(status)) failures.push(`${id} still ${status} after the bound`);
    else if (status !== 'succeeded' && scenario.expect === 'succeeded')
      failures.push(`${id} ended ${status} (${code ?? 'no code'}), expected succeeded`);
    else if (status === 'failed' && !code) failures.push(`${id} failed without an error code`);
    if (scenario.maxReclaims !== null && reclaims > scenario.maxReclaims)
      failures.push(
        `${id} was reclaimed ${reclaims} time(s), at most ${scenario.maxReclaims} allowed`,
      );
  }

  const executed = executedByKey(ledger);
  const ids = new Set(runs.map(({ run_id: id }) => id));
  for (const [key, count] of executed) {
    const runId = key.slice(0, key.lastIndexOf(':'));
    if (!ids.has(runId)) failures.push(`send from an unknown run: ${key}`);
    else if (count > 1) failures.push(`duplicate send for ${key} (${count} executed)`);
  }
  // Each run of this workload sends exactly one email, so a success without it lost a send.
  for (const { run_id: id, status } of runs) {
    if (status !== 'succeeded') continue;
    const keys = [...executed.keys()].filter((key) => key.startsWith(`${id}:`)).length;
    if (keys === 0) failures.push(`${id} succeeded without its send`);
    else if (keys > 1) failures.push(`${id} sent under ${keys} keys, expected one`);
  }

  if (recoveryMs > scenario.boundMs)
    failures.push(`recovery took ${recoveryMs} ms, bound ${scenario.boundMs} ms`);
  return failures;
}

export function resultLine(scenario, observation, failures) {
  const { runs, ledger, recoveryMs } = observation;
  const executed = executedByKey(ledger);
  const count = (status) => runs.filter((r) => r.status === status).length;
  const duplicates = [...executed.values()].reduce((sum, n) => sum + Math.max(0, n - 1), 0);
  const reclaims = runs.reduce((sum, r) => sum + r.reclaim_count, 0);
  const sends = [...executed.values()].reduce((sum, n) => sum + n, 0);
  const fields = [
    `runs=${runs.length}`,
    `succeeded=${count('succeeded')}`,
    `failed=${count('failed')}`,
    `sends=${sends}`,
    `duplicates=${duplicates}`,
    `reclaims=${reclaims}`,
    `recovery_ms=${recoveryMs}`,
    `bound_ms=${scenario.boundMs}`,
  ].join(' ');
  const verdict = failures.length === 0 ? 'PASS' : 'FAIL';
  const why = failures.length === 0 ? '' : ` ${failures.join(' | ')}`;
  return `${verdict} REQ-593 ${scenario.id} ${fields}${why}`;
}
