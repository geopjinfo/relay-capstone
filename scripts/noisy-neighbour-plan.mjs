// Pure parts of the noisy-neighbour drill (REQ-740): option checks, batching and the wait summary.

/** Nearest-rank percentile of an ascending list, so a reported p95 is a wait that happened. */
export function percentile(sorted, p) {
  if (sorted.length === 0) throw new Error('percentile of no samples');
  if (!(p > 0 && p <= 100)) throw new Error(`percentile ${p} is outside (0, 100]`);
  return sorted[Math.min(sorted.length, Math.ceil((p / 100) * sorted.length)) - 1];
}

/** p50, p95 and max of a set of waits in milliseconds, rounded to whole milliseconds. */
export function waitSummary(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const ms = (value) => Math.round(value);
  return {
    count: sorted.length,
    p50Ms: ms(percentile(sorted, 50)),
    p95Ms: ms(percentile(sorted, 95)),
    maxMs: ms(sorted[sorted.length - 1]),
  };
}

/** [offset, size] pairs covering `total` rows, so the flood goes in as a few large inserts. */
export function batches(total, size) {
  if (!Number.isInteger(total) || total < 1) throw new Error('total must be a positive integer');
  if (!Number.isInteger(size) || size < 1) throw new Error('size must be a positive integer');
  const out = [];
  for (let offset = 0; offset < total; offset += size)
    out.push([offset, Math.min(size, total - offset)]);
  return out;
}

const integer = (name, text, min, max) => {
  if (!/^\d+$/.test(text)) throw new Error(`--${name} must be a whole number`);
  const value = Number(text);
  if (value < min || value > max) throw new Error(`--${name} must be between ${min} and ${max}`);
  return value;
};

/** Checks the drill's command-line values; the defaults are REQ-740's 10k flood at 1 and 3 workers. */
export function drillOptions(values) {
  const workers = (values.workers ?? '1,3')
    .split(',')
    .map((w) => integer('workers', w.trim(), 1, 16));
  if (workers.length === 0) throw new Error('--workers names no worker count');
  // `own` (each tenant its own org and workspace) since worker tenancy (REQ-714); `default` puts
  // both in ws_default, as E-033 ran before the worker wrote outside it (D-2110).
  const workspaces = values.workspaces ?? 'own';
  if (workspaces !== 'default' && workspaces !== 'own')
    throw new Error('--workspaces must be default or own');
  const claim = values.claim ?? 'default';
  if (claim !== 'default' && claim !== 'fair') throw new Error('--claim must be default or fair');
  if (values['org-cap'] !== undefined && claim !== 'fair')
    throw new Error('--org-cap needs --claim fair');
  // Both tenants in ws_default are one org, so the fair claim would have nothing to share (REQ-742).
  if (claim === 'fair' && workspaces !== 'own')
    throw new Error('--claim fair needs --workspaces own');
  // The fair claim is forced off under graded, so its run and the baseline it is read against
  // both take --profile production.
  const profile = values.profile ?? 'graded';
  if (profile !== 'graded' && profile !== 'production')
    throw new Error('--profile must be graded or production');
  if (claim === 'fair' && profile !== 'production')
    throw new Error('--claim fair needs --profile production');
  const orgCap =
    values['org-cap'] === undefined ? null : integer('org-cap', values['org-cap'], 1, 1_000_000);
  return {
    runs: integer('runs', values.runs ?? '10000', 1, 1_000_000),
    workers,
    bIntervalMs: integer('b-interval-ms', values['b-interval-ms'] ?? '1000', 10, 60_000),
    batchSize: integer('batch', values.batch ?? '1000', 1, 50_000),
    timeoutMs: integer('timeout-ms', values['timeout-ms'] ?? '1800000', 1_000, 7_200_000),
    ownWorkspaces: workspaces === 'own',
    profile,
    // kill -9 of one worker a third of the way into each flood, then the duplication check.
    kill: values.kill === true,
    fairClaim: claim === 'fair' ? { orgCap } : null,
  };
}

/** The worker env for the drill's profile and claim: graded and the shipped claim need none (REQ-742). */
export function workerClaimEnv({ profile, fairClaim }) {
  const base = profile === 'production' ? { RELAY_PROFILE: 'production' } : {};
  if (fairClaim === null) return base;
  return {
    ...base,
    RELAY_FAIR_CLAIM: 'true',
    ...(fairClaim.orgCap === null ? {} : { RELAY_FAIR_ORG_CAP: String(fairClaim.orgCap) }),
  };
}

/** Checks --world-port: a TCP port the drill can bind, not 0 (the banner names the asked port). */
export function portOption(text) {
  return integer('world-port', text ?? '9219', 1, 65_535);
}

/** One markdown table row per worker count, in the column order of the EXPERIMENTS.md entry. */
export function reportRow(phase) {
  const { workers, runs, b, a } = phase;
  const s = (ms) => `${(ms / 1000).toFixed(1)} s`;
  return `| ${workers} | ${runs.toLocaleString('en-US')} | ${b.count} | ${s(b.p50Ms)} | ${s(b.p95Ms)} | ${s(b.maxMs)} | ${s(a.drainMs)} | ${a.perSecond.toFixed(1)} |`;
}
