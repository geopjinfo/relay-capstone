import { readdirSync, readFileSync } from 'node:fs';
import { ORG_DUE_CAP } from '@relay/db';
import { describe, expect, it } from 'vitest';

const read = (path: string): string =>
  readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const list = (dir: string): string[] =>
  readdirSync(new URL(`../../../${dir}`, import.meta.url)).map((f) => `${dir}/${f}`);

const RULE_FILES = list('ops/observability/prometheus/rules');
const DASHBOARD = 'ops/observability/grafana/dashboards/relay-overview.json';
const SLOS = ['availability', 'requests', 'schedule_to_start'] as const;
const WINDOWS = ['5m', '30m', '1h', '6h', '3d', '30d'] as const;

/** Every metric name the api and worker register, from their metric definitions. */
function definedMetrics(): Set<string> {
  const files = [
    ...list('apps/api/src/observability'),
    ...list('apps/worker/src/observability'),
  ].filter((f) => f.endsWith('.ts'));
  const names = files.flatMap((f) =>
    [...read(f).matchAll(/name: '((?:relay|http_server)_[a-z_]+)'/g)].map((m) => m[1] ?? ''),
  );
  return new Set(names);
}

/** The metric names an expression reads, with histogram suffixes folded to the family. */
function metricsIn(text: string): string[] {
  return [...text.matchAll(/\b((?:relay|http_server)_[a-z_]+)\b/g)]
    .map((m) => (m[1] ?? '').replace(/_(bucket|count|sum)$/, ''))
    .filter((n) => n !== '');
}

function dashboardExprs(): string[] {
  const parsed: unknown = JSON.parse(read(DASHBOARD));
  const exprs: string[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === 'object' && v !== null) {
      for (const [k, x] of Object.entries(v)) {
        if (k === 'expr' && typeof x === 'string') exprs.push(x);
        else walk(x);
      }
    }
  };
  walk(parsed);
  return exprs;
}

describe('observability config (REQ-273)', () => {
  it('REQ-273: every metric a rule or the dashboard reads is one the api or worker defines', () => {
    const defined = definedMetrics();
    const used = new Set([
      ...RULE_FILES.flatMap((f) => metricsIn(read(f))),
      ...dashboardExprs()
        .filter((e) => !e.startsWith('{'))
        .flatMap(metricsIn),
    ]);
    expect(used.size).toBeGreaterThan(10);
    expect([...used].filter((n) => !defined.has(n))).toEqual([]);
  });

  it('REQ-273: each SLO records its error ratio over every window its alerts and dashboard read', () => {
    const slo = read('ops/observability/prometheus/rules/relay-slo.rules.yml');
    const recorded = new Set([...slo.matchAll(/- record: (\S+)/g)].map((m) => m[1]));
    for (const s of SLOS) {
      for (const w of WINDOWS) expect(recorded).toContain(`relay:slo_${s}:error_ratio_${w}`);
    }
    const read_ = [
      ...RULE_FILES.flatMap((f) => [...read(f).matchAll(/relay:[a-z_:0-9]+/g)].map((m) => m[0])),
      ...dashboardExprs().flatMap((e) => [...e.matchAll(/relay:[a-z_:0-9]+/g)].map((m) => m[0])),
    ];
    expect(read_.filter((r) => !recorded.has(r))).toEqual([]);
  });

  it('REQ-273: each SLO pages at 14.4x over 1 h and 6x over 6 h, and tickets at 1x over 3 days', () => {
    const alerts = read('ops/observability/prometheus/rules/relay-alerts.rules.yml');
    const budget = { availability: '0.005', requests: '0.005', schedule_to_start: '0.05' };
    for (const s of SLOS) {
      for (const [long, short, factor, sev] of [
        ['1h', '5m', '14.4', 'page'],
        ['6h', '30m', '6', 'page'],
        ['3d', '6h', '1', 'ticket'],
      ] as const) {
        expect(alerts).toContain(
          `expr: relay:slo_${s}:error_ratio_${long} > (${factor} * ${budget[s]}) and relay:slo_${s}:error_ratio_${short} > (${factor} * ${budget[s]})`,
        );
        expect(alerts).toContain(`labels: { severity: ${sev}, slo: ${s}, window: ${long} }`);
      }
    }
  });

  it('REQ-273: every alert has a severity and names a RUNBOOK section that exists', () => {
    const alerts = read('ops/observability/prometheus/rules/relay-alerts.rules.yml');
    const blocks = alerts.split(/\n(?=\s+- alert: )/).slice(1);
    expect(blocks.length).toBeGreaterThan(10);
    for (const b of blocks) {
      expect(b).toMatch(/severity: (page|ticket)/);
      expect(b).toMatch(/RUNBOOK: [^."]+\./);
    }
    const headings = new Set(
      [...read('docs/RUNBOOK.md').matchAll(/^## (.+)$/gm)].map((m) => (m[1] ?? '').trim()),
    );
    const named = [...alerts.matchAll(/RUNBOOK: ([^."]+)\./g)].map((m) => m[1] ?? '');
    expect(named.length).toBeGreaterThan(5);
    expect(named.filter((h) => !headings.has(h))).toEqual([]);
  });

  it('REQ-273: the dashboard reads only the provisioned datasources', () => {
    const ds = read('ops/observability/grafana/provisioning/datasources/relay.yml');
    const uids = new Set([...ds.matchAll(/uid: (\S+)/g)].map((m) => m[1]));
    const used = [...read(DASHBOARD).matchAll(/"uid": "([^"]+)"/g)]
      .map((m) => m[1] ?? '')
      .filter((u) => u !== 'relay-overview');
    expect(used.length).toBeGreaterThan(0);
    expect(used.filter((u) => !uids.has(u))).toEqual([]);
  });

  it('REQ-273: Prometheus sends alerts to Alertmanager, which routes by severity and keeps secrets out', () => {
    const prom = read('ops/observability/prometheus/prometheus.yml');
    expect(prom).toMatch(
      /alerting:\s+alertmanagers:\s+- static_configs:\s+- targets: \["alertmanager:9093"\]/,
    );
    const am = read('ops/observability/alertmanager/alertmanager.yml');
    // Every severity an alert carries has a route to its own receiver, and both receivers exist.
    const alerts = read('ops/observability/prometheus/rules/relay-alerts.rules.yml');
    const severities = new Set([...alerts.matchAll(/severity: (\w+)/g)].map((m) => m[1] ?? ''));
    expect([...severities].sort()).toEqual(['page', 'ticket']);
    for (const severity of severities) {
      expect(am).toContain(`- matchers: ['severity="${severity}"']\n      receiver: ${severity}`);
      expect(am).toMatch(new RegExp(`^  - name: ${severity}$`, 'm'));
    }
    // A page inhibits its SLO's ticket; integrations, when added, read secrets from files.
    expect(am).toMatch(
      /source_matchers: \['severity="page"'\]\s+target_matchers: \['severity="ticket"'\]\s+equal: \[slo\]/,
    );
    const config = am
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('#'))
      .join('\n');
    expect(config).not.toMatch(/https?:\/\/|api_key:|password:|_url:/);
  });

  it('REQ-273: logs are kept 7 days in Loki, and ids never become labels', () => {
    const loki = read('ops/observability/loki/loki.yml');
    expect(loki).toMatch(/retention_period: 168h/);
    expect(loki).toMatch(/retention_enabled: true/);
    const alloy = read('ops/observability/alloy/config.alloy');
    const labels = /stage\.labels \{\s*values = \{([^}]*)\}/.exec(alloy)?.[1] ?? '';
    expect(labels).toContain('service');
    expect(labels).not.toMatch(/run_id|trace_id|request_id/);
  });
});

describe('noisy-neighbour alert and fair-share view (REQ-785)', () => {
  const alerts = read('ops/observability/prometheus/rules/relay-alerts.rules.yml');
  const block = alerts.split('- alert: RelayNoisyNeighbour\n')[1]?.split('- alert:')[0] ?? '';

  it('REQ-785: RelayNoisyNeighbour takes each org across workers, leaves out `other`, and needs a slow queue wait', () => {
    const org = 'max by (org_id) (max_over_time(relay_org_jobs_due{org_id!="other"}[2m]))';
    const total = 'scalar(sum(max by (org_id) (max_over_time(relay_org_jobs_due[2m]))))';
    const expr = /expr: >-\n([\s\S]*?)\n\s+for:/.exec(block)?.[1]?.replace(/\s+/g, ' ').trim();
    expect(expr).toBe(
      `( ${org} > 0.5 * ${total} or ${org} >= ${String(ORG_DUE_CAP)} ) and ${org} < ${total}` +
        ' and on () histogram_quantile(0.95, sum by (le) (rate(relay_queue_wait_seconds_bucket[5m]))) > 30',
    );
    expect(block).toMatch(/for: 10m\n\s+labels: \{ severity: ticket \}/);
  });

  it('REQ-785: the cap branch reads the per-org count cap the worker exports (ORG_DUE_CAP)', () => {
    expect(ORG_DUE_CAP).toBe(10_000);
    expect(block).toContain(`>= ${String(ORG_DUE_CAP)}\n`);
    expect(block).toContain(`at the ${String(ORG_DUE_CAP)} count cap`);
  });

  it('REQ-785: the alert names the org it fires for and the RUNBOOK section', () => {
    expect(block).toContain(
      "summary: 'Org {{ $labels.org_id }} has {{ $value }} due jobs, over 50% of all due work",
    );
    expect(block).toContain('RUNBOOK: Noisy neighbour.');
    expect(read('docs/RUNBOOK.md')).toMatch(/^## Noisy neighbour$/m);
  });

  it('REQ-785: the dashboard shows queue-wait p50, p95 and p99, total due work and the top orgs', () => {
    const exprs = dashboardExprs();
    for (const q of ['0.5', '0.95', '0.99']) {
      expect(exprs).toContain(
        `histogram_quantile(${q}, sum by (le) (rate(relay_queue_wait_seconds_bucket[5m])))`,
      );
    }
    expect(exprs).toContain('sum(max by (org_id) (max_over_time(relay_org_jobs_due[2m])))');
    expect(exprs).toContain('max(relay_jobs_due_or_leased)');
    expect(exprs).toContain('sort_desc(max by (org_id) (max_over_time(relay_org_jobs_due[2m])))');
    const titles = [...read(DASHBOARD).matchAll(/"title": "([^"]+)"/g)].map((m) => m[1]);
    expect(titles).toEqual(
      expect.arrayContaining(['Fair share (multi mode)', 'Top orgs by due work']),
    );
  });

  it('REQ-785: no two dashboard panels overlap', () => {
    const grid = (v: unknown, k: string): number => {
      const n: unknown = typeof v === 'object' && v !== null ? Reflect.get(v, k) : undefined;
      return typeof n === 'number' ? n : Number.NaN;
    };
    const parsed: unknown = JSON.parse(read(DASHBOARD));
    const panels: unknown =
      typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'panels') : [];
    const boxes = (Array.isArray(panels) ? panels : []).map((p: unknown) => {
      const g: unknown =
        typeof p === 'object' && p !== null ? Reflect.get(p, 'gridPos') : undefined;
      return { x: grid(g, 'x'), y: grid(g, 'y'), w: grid(g, 'w'), h: grid(g, 'h') };
    });
    expect(boxes.length).toBeGreaterThan(20);
    expect(boxes.filter((b) => Object.values(b).some(Number.isNaN))).toEqual([]);
    const cells = new Set<string>();
    for (const g of boxes) {
      for (let x = g.x; x < g.x + g.w; x++) {
        for (let y = g.y; y < g.y + g.h; y++) {
          expect(cells.has(`${String(x)},${String(y)}`)).toBe(false);
          cells.add(`${String(x)},${String(y)}`);
        }
      }
    }
  });
});
