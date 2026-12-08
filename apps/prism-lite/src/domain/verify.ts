// The Prism verification run's results and its report page (REQ-532, D-1726).

export type CheckStatus = 'pass' | 'fail' | 'pending';

export interface Check {
  readonly section: 'smoke' | 'admission' | 'load' | 'accounting' | 'routing' | 'cache';
  readonly name: string;
  readonly status: CheckStatus;
  readonly detail: string;
}

export interface LatencySummary {
  readonly calls: number;
  readonly ok: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
}

export interface VerifyRun {
  readonly commit: string;
  /** Uncommitted changes in the checkout the run came from. */
  readonly dirty: boolean;
  readonly startedAt: string;
  readonly gatewayUrl: string;
  readonly checks: readonly Check[];
  readonly latency?: {
    readonly gateway: LatencySummary;
    readonly direct: LatencySummary;
    readonly concurrency: number;
  };
  /** The evals' own reports, as printed. */
  readonly routingReport?: string;
  readonly cacheReport?: string;
}

/** Nearest-rank percentile of millisecond timings; 0 for none. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] ?? 0;
}

export function summarize(timings: readonly number[], ok: number): LatencySummary {
  return {
    calls: timings.length,
    ok,
    p50Ms: Math.round(percentile(timings, 50) * 10) / 10,
    p95Ms: Math.round(percentile(timings, 95) * 10) / 10,
  };
}

/** Failed if any check failed; incomplete if any waits on something; else passed. */
export function verdictOf(checks: readonly Check[]): 'passed' | 'failed' | 'incomplete' {
  if (checks.some((c) => c.status === 'fail')) return 'failed';
  if (checks.some((c) => c.status === 'pending')) return 'incomplete';
  return 'passed';
}

const SECTIONS: readonly [Check['section'], string][] = [
  ['smoke', 'Smoke'],
  ['admission', 'Admission under concurrency'],
  ['load', 'Load'],
  ['accounting', 'Accounting reconciliation'],
  ['routing', 'Routing eval'],
  ['cache', 'Cache eval'],
];

// Values come from the gateway and the evals; a pipe or newline would break the table.
const cell = (text: string): string => text.replaceAll('|', '\\|').replaceAll(/\r?\n/g, ' ');

/** The report page, `docs/showcases/prism-verification.md`. */
export function renderVerification(run: VerifyRun): string {
  const verdict = verdictOf(run.checks);
  const lines = [
    // The repo's doc header, dated by the run; the page is regenerated, never edited by hand.
    `<!-- doc: vetted ${run.startedAt.slice(0, 10)} -->`,
    '<!-- written by pnpm prism:verify; rerun it rather than editing by hand -->',
    '# Prism verification',
    '',
    `Run on ${run.startedAt} against ${run.gatewayUrl}, commit \`${run.commit}\`${run.dirty ? ' with uncommitted changes' : ''}.`,
    '',
    `Verdict: **${verdict}** (${String(run.checks.filter((c) => c.status === 'pass').length)} passed, ${String(run.checks.filter((c) => c.status === 'fail').length)} failed, ${String(run.checks.filter((c) => c.status === 'pending').length)} pending).`,
    '',
    "The stack is `compose.prism.yaml` with the pack's mock providers, so latency is the gateway's own overhead, not a real model's. How to rerun it is in the RUNBOOK under \"Prism verification\".",
  ];
  for (const [section, title] of SECTIONS) {
    const checks = run.checks.filter((c) => c.section === section);
    if (checks.length === 0) continue;
    lines.push('', `## ${title}`, '', '| Check | Result | Detail |', '|---|---|---|');
    for (const c of checks) lines.push(`| ${cell(c.name)} | ${c.status} | ${cell(c.detail)} |`);
    if (section === 'load' && run.latency !== undefined) {
      const { gateway, direct, concurrency } = run.latency;
      lines.push(
        '',
        `${String(gateway.calls)} calls each, ${String(concurrency)} at a time, the same body through the gateway and straight to the mock provider.`,
        '',
        '| Path | OK | p50 ms | p95 ms |',
        '|---|---|---|---|',
        `| Gateway | ${String(gateway.ok)}/${String(gateway.calls)} | ${String(gateway.p50Ms)} | ${String(gateway.p95Ms)} |`,
        `| Direct | ${String(direct.ok)}/${String(direct.calls)} | ${String(direct.p50Ms)} | ${String(direct.p95Ms)} |`,
        `| Overhead | | ${(gateway.p50Ms - direct.p50Ms).toFixed(1)} | ${(gateway.p95Ms - direct.p95Ms).toFixed(1)} |`,
      );
    }
    const report =
      section === 'routing' ? run.routingReport : section === 'cache' ? run.cacheReport : undefined;
    if (report !== undefined) {
      lines.push(
        '',
        '<details><summary>Full report</summary>',
        '',
        '```text',
        report.trimEnd(),
        '```',
        '',
        '</details>',
      );
    }
  }
  lines.push('');
  return lines.join('\n');
}
