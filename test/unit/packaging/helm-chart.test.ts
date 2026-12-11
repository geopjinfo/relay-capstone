import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ORG_DUE_CAP } from '@relay/db';
import { describe, expect, it } from 'vitest';
import { API_ENV_SCHEMA } from '../../../apps/api/src/config.js';
import { WORKER_ENV_SCHEMA } from '../../../apps/worker/src/config.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const chart = `${root}deploy/helm/relay`;
const read = (path: string): string => readFileSync(`${chart}/${path}`, 'utf8');

const record = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? { ...v } : {};
const num = (v: unknown): number => (typeof v === 'number' ? v : Number.NaN);

/** values.yaml as JSON, parsed by PyYAML: the repo has no YAML parser of its own. */
async function values(): Promise<Record<string, unknown>> {
  const { stdout } = await promisify(execFile)(
    'python3',
    [
      '-c',
      'import json,sys,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))',
      `${chart}/values.yaml`,
    ],
    { encoding: 'utf8' },
  );
  return record(JSON.parse(stdout));
}

const v = await values();

describe('Helm due-work scaling (REQ-643)', () => {
  const keda = record(v['keda']);
  const template = read('templates/keda.yaml');

  it('REQ-643: the repository and PostgreSQL trigger use the same capped SQL statement', () => {
    const repo = readFileSync(`${root}packages/db/src/repositories/job-repository.ts`, 'utf8');
    const chartQuery = template.match(/query: >-\n((?: {10}[^\n]+\n)+)/)?.[1];
    const repoQuery = repo.match(
      /`(SELECT count\(\*\) FROM \(SELECT 1 FROM jobs[\s\S]+?AS work)`/,
    )?.[1];
    const normalize = (query: string | undefined) => query?.trim().replace(/\s+/g, ' ');
    expect(chartQuery).toContain('LIMIT 100000');
    expect(normalize(repoQuery)).toBe(normalize(chartQuery));
  });

  it('REQ-643: defaults to PostgreSQL and requires a server address for Prometheus', () => {
    expect(keda['trigger']).toBe('postgresql');
    expect(record(keda['prometheus'])['serverAddress']).toBe('');
    expect(template).toContain('keda.prometheus.serverAddress is required');
    expect(template).toContain('type: prometheus');
    expect(template).toContain('max(relay_jobs_due_or_leased{');
    expect(template).toContain('threshold: {{ $per | quote }}');
  });

  it('REQ-643: ships an opt-in PrometheusRule for worker saturation', () => {
    expect(record(keda['prometheusRule'])['enabled']).toBe(false);
    const rule = read('templates/worker-prometheus-rule.yaml');
    expect(rule).toContain('kind: PrometheusRule');
    expect(rule).toContain('alert: RelayWorkersSaturated');
    expect(rule).toContain('for: 15m');
  });

  it('REQ-643: the chart uses the standalone saturation expression scoped to the release', () => {
    const readPrometheus = (path: string) =>
      readFileSync(`${root}ops/observability/prometheus/${path}`, 'utf8');
    const expressions = (yaml: string) =>
      Array.from(
        yaml
          .replaceAll(/^( *)- expr: >-$/gm, '$1  expr: >-')
          .matchAll(/^( *)expr: >-\n((?:\1 +\S[^\n]*\n)+)/gm),
        (match) => match[2]?.trim().replace(/\s+/g, ' '),
      );
    const chartExpr = expressions(read('templates/worker-prometheus-rule.yaml'))[0]
      ?.replaceAll('{{ .Release.Namespace | quote }}', '"default"')
      .replaceAll('{{ $name | quote }}', '"relay-worker"')
      .replaceAll('{{ printf "keda-hpa-%s" $name | quote }}', '"keda-hpa-relay-worker"');
    const standalone = readPrometheus('rules/relay-alerts.rules.yml')
      .split('alert: RelayWorkersSaturated\n')[1]
      ?.split('      - alert:')[0];
    expect(standalone).toBeDefined();
    const scopedExpr = expressions(standalone ?? '')[0]
      ?.replace(
        'kube_deployment_spec_replicas',
        'kube_deployment_spec_replicas{namespace="default",deployment="relay-worker"}',
      )
      .replace(
        'horizontalpodautoscaler=~"keda-hpa-.+"',
        'namespace="default",horizontalpodautoscaler="keda-hpa-relay-worker"',
      )
      .replace(
        'relay_jobs_due_or_leased',
        'relay_jobs_due_or_leased{namespace="default",deployment="relay-worker"}',
      );
    expect(chartExpr).toBeDefined();
    expect(chartExpr).toBe(scopedExpr);
    expect(expressions(readPrometheus('tests/relay-rules.test.yml'))).toContain(chartExpr);
  });

  it('REQ-745: both KEDA triggers scale on total due work, never on the per-org gauge', () => {
    const chartQuery = template.match(/query: >-\n((?: {10}[^\n]+\n)+)/)?.[1] ?? '';
    // One count over every org's jobs: no org filter or grouping, the REQ-643 statement.
    expect(chartQuery).toMatch(/^\s*SELECT count\(\*\) FROM \(SELECT 1 FROM jobs WHERE/);
    expect(chartQuery).not.toMatch(/org_id|GROUP BY/);
    const promQuery = template.match(/query: >-\n {10}(max\([^\n]+)\n/)?.[1] ?? '';
    expect(promQuery).toMatch(/^max\(relay_jobs_due_or_leased\{/);
    expect(template).not.toContain('relay_org_jobs_due');
    expect(read('templates/worker-prometheus-rule.yaml')).not.toContain('relay_org_jobs_due');
  });
});

describe('Helm noisy-neighbour rule (REQ-785)', () => {
  const rule = record(v['noisyNeighbourRule']);
  const template = read('templates/noisy-neighbour-prometheus-rule.yaml');
  const blockExpr = (yaml: string): string =>
    /^( *)expr: >-\n((?:\1 +\S[^\n]*\n)+)/m.exec(yaml)?.[2]?.trim().replace(/\s+/g, ' ') ?? '';

  it('REQ-785: the PrometheusRule is opt-in, multi only, with the standalone defaults', () => {
    expect(rule).toEqual({ enabled: false, dueShare: 0.5, queueWaitP95Seconds: 30, for: '10m' });
    expect(template).toContain('kind: PrometheusRule');
    expect(template).toContain('alert: RelayNoisyNeighbour');
    expect(template).toContain('noisyNeighbourRule needs worker.env.RELAY_TENANCY=multi');
    expect(template).toContain(
      "description: 'Other orgs wait behind its backlog. RUNBOOK: Noisy neighbour.'",
    );
  });

  it('REQ-785: at its defaults the chart expression is the standalone one scoped to the release', () => {
    const scope = 'namespace="default",deployment="relay-worker"';
    const chartExpr = blockExpr(template)
      .replaceAll('{ {{- $sel }},', `{${scope},`)
      .replaceAll('{ {{- $sel -}} }', `{${scope}}`)
      .replace('{{ $share }}', String(rule['dueShare']))
      .replace('{{ $cap }}', String(ORG_DUE_CAP))
      .replace('{{ $wait }}', String(rule['queueWaitP95Seconds']));
    const alerts = readFileSync(
      `${root}ops/observability/prometheus/rules/relay-alerts.rules.yml`,
      'utf8',
    );
    const standalone = alerts.split('alert: RelayNoisyNeighbour\n')[1]?.split('      - alert:')[0];
    const scoped = blockExpr(standalone ?? '')
      .replaceAll('relay_org_jobs_due{', `relay_org_jobs_due{${scope},`)
      .replaceAll('relay_org_jobs_due[', `relay_org_jobs_due{${scope}}[`)
      .replace('relay_queue_wait_seconds_bucket[', `relay_queue_wait_seconds_bucket{${scope}}[`);
    expect(chartExpr).toContain('max_over_time(relay_org_jobs_due{namespace="default"');
    expect(chartExpr).toBe(scoped);
    expect(standalone).toContain(`for: ${String(rule['for'])}`);
  });

  it('REQ-785: the chart fixes the cap branch at ORG_DUE_CAP and refuses a `for` that is no duration', () => {
    expect(template).toContain(`{{- $cap := ${String(ORG_DUE_CAP)} }}`);
    expect(template).toContain('noisyNeighbourRule.for must be a Prometheus duration');
    expect(template).toContain('{{ printf "%.4g" (mulf $share 100) }}%');
  });
});

describe('Helm AI gateway (REQ-410)', () => {
  const gateway = record(v['gateway']);
  const template = read('templates/gateway.yaml');
  const job = read('templates/gateway-migrate-job.yaml');
  const helpers = read('templates/_helpers.tpl');
  const script = readFileSync(`${root}scripts/helm-check.sh`, 'utf8');

  it('REQ-410: the gateway is off by default and renders nothing until enabled', () => {
    expect(gateway['enabled']).toBe(false);
    for (const t of [template, job])
      expect(t.startsWith('{{- if .Values.gateway.enabled }}')).toBe(true);
    expect(script).toMatch(/if grep -q 'relay-gateway' "\$out\/default\.yaml"/);
    expect(script).toContain('render gateway 1.30.0');
    expect(script).toContain('helm_validate.py" 1.30.0 "$out/gateway.yaml"');
  });

  it('REQ-410: the image is pinned by digest and RELAY_PROFILE comes from the chart profile', () => {
    expect(record(record(v['image'])['gateway'])).toEqual({
      repository: 'relay-prism-lite',
      tag: 'local',
      digest: '',
    });
    expect(template).toContain('include "relay.image" .Values.image.gateway');
    expect(job).toContain('include "relay.image" .Values.image.gateway');
    for (const t of [template, job]) {
      expect(t).toMatch(/- name: RELAY_PROFILE\n\s+value: \{\{ \.Values\.profile \| quote \}\}/);
    }
    expect(template).toContain('containerPort: {{ .Values.gateway.port }}');
    expect(template).toMatch(/livenessProbe:\n\s+httpGet: \{ path: \/health, port: http \}/);
  });

  it("REQ-410: its migration Job runs migrate-main as a hook after Relay's migrate Job", () => {
    expect(job).toContain('command: ["node", "dist/migrate-main.js"]');
    expect(job).toContain('helm.sh/hook: pre-install,pre-upgrade');
    // Helm runs hooks of one event in weight order and waits for each Job.
    expect(read('templates/migrate-job.yaml')).toContain('helm.sh/hook-weight: "0"');
    expect(job).toContain('helm.sh/hook-weight: "1"');
    expect(job).not.toContain('serviceAccountName');
  });

  it('REQ-597: both databases logins come from existing Secrets the chart never creates', () => {
    const secrets = record(v['secrets']);
    expect(secrets['gateway']).toBe('');
    expect(secrets['gatewayMigrate']).toBe('');
    expect(template).toContain('secrets.gateway is required');
    expect(job).toContain('secrets.gatewayMigrate is required');
    expect(`${template}${job}`).not.toMatch(/^kind: Secret$/m);
    expect(script).toContain("refuse 'secrets.gateway is required'");
    expect(script).toContain("refuse 'secrets.gatewayMigrate is required'");
  });

  it("REQ-597: the connection guard counts the gateway login's 10 connections when enabled", () => {
    const poolMax = /PRISM_POOL_MAX = (\d+);/.exec(
      readFileSync(`${root}apps/prism-lite/src/database.ts`, 'utf8'),
    )?.[1];
    const role = readFileSync(`${root}apps/prism-lite/migrations/0004_database_role.sql`, 'utf8');
    expect(poolMax).toBe('10');
    expect(role).toContain(`CONNECTION LIMIT ${String(poolMax)}`);
    expect(helpers).toContain(
      `$gatewayConnections := ternary ${String(poolMax)} 0 (dig "enabled" false (.Values.gateway | default dict))`,
    );
    expect(helpers).toContain('$connections = add $connections $gatewayConnections');
    expect(script).toContain(
      "refuse 'requires 110 connections, but postgres.maxConnections is 100'",
    );
  });

  it("REQ-410: with NetworkPolicies on, only the release's workers reach the gateway port", () => {
    expect(template).toContain('{{- if .Values.networkPolicy.enabled }}');
    expect(template).toMatch(
      /- ports:\n\s+- \{ port: \{\{ \.Values\.gateway\.port \}\}, protocol: TCP \}\n\s+from:\n\s+- podSelector:\n\s+matchLabels:\n\s+\{\{- include "relay\.selector" \(dict "root" \. "component" "worker"\)/,
    );
    const np = read('templates/network-policy.yaml');
    expect(np).toContain('$components = concat $components (list "gateway" "gateway-migrate")');
    expect(script).toContain('render gateway-netpol 1.30.0');
  });
});

/** Rendering and schema checks need Docker and live in `pnpm helm:check`; these hold the defaults. */
describe('Helm chart (REQ-270)', () => {
  const api = record(v['api']);
  const worker = record(v['worker']);
  const keda = record(v['keda']);

  it('REQ-270: grace periods outlast each drain, so SIGTERM drains before the kill', () => {
    const workerDrainMs = WORKER_ENV_SCHEMA.shape.WORKER_DRAIN_MS.parse(undefined);
    const apiDrainMs = API_ENV_SCHEMA.shape.API_DRAIN_MS.parse(undefined);
    expect(num(worker['terminationGracePeriodSeconds']) * 1000).toBeGreaterThan(workerDrainMs);
    expect(num(api['terminationGracePeriodSeconds']) * 1000).toBeGreaterThan(
      apiDrainMs + num(api['preStopSeconds']) * 1000,
    );
  });

  it('REQ-270: probes are /health for liveness and /ready for the api only; migrate is a pre-install and pre-upgrade hook', () => {
    const apiTemplate = read('templates/api.yaml');
    const workerTemplate = read('templates/worker.yaml');
    expect(apiTemplate).toMatch(/readinessProbe:\n\s+httpGet: \{ path: \/ready, port: http \}/);
    expect(apiTemplate).toMatch(/livenessProbe:\n\s+httpGet: \{ path: \/health, port: http \}/);
    expect(workerTemplate).toMatch(
      /livenessProbe:\n\s+httpGet: \{ path: \/health, port: metrics \}/,
    );
    expect(workerTemplate).not.toContain('readinessProbe');
    // WORKER_ID is never set, and only named to refuse it in worker.env (D-414).
    expect(workerTemplate).not.toMatch(/- name: WORKER_ID/);
    expect(workerTemplate).toMatch(/"owned" \(list [^)]*"WORKER_ID"\)/);
    const job = read('templates/migrate-job.yaml');
    expect(job).toContain('helm.sh/hook: pre-install,pre-upgrade');
    expect(job).toContain('command: ["node", "dist/migrate.js"]');
    // A pre-install hook runs before the release's ServiceAccount exists.
    expect(job).not.toContain('serviceAccountName');
  });

  it('REQ-270: images can be pinned by digest, secrets come from existing Secrets, and KEDA keeps a worker', () => {
    const image = record(v['image']);
    for (const name of ['api', 'worker']) expect(record(image[name])).toHaveProperty('digest');
    expect(read('templates/_helpers.tpl')).toContain('regexMatch "^sha256:[0-9a-f]{64}$"');
    expect(Object.keys(record(v['secrets'])).sort()).toEqual([
      'api',
      'gateway',
      'gatewayMigrate',
      'migrate',
      'worker',
    ]);
    const templates = readdirSync(`${chart}/templates`).map((f) => read(`templates/${f}`));
    expect(templates.some((t) => /^kind: Secret$/m.test(t))).toBe(false);
    expect(keda['enabled']).toBe(false);
    expect(num(keda['minReplicas'])).toBeGreaterThanOrEqual(1);
    expect(read('templates/keda.yaml')).toContain('keda.minReplicas must be at least 1');
    expect(read('templates/keda.yaml')).toContain('stabilizationWindowSeconds');
    expect(worker['poolMax']).toBeNull();
    expect(read('templates/worker.yaml')).toContain('include "relay.workerPoolMax" .');
    expect(read('templates/_helpers.tpl')).toMatch(
      /if eq \$value nil[\s\S]*"value" \.Values\.worker\.concurrency\) \| atoi[\s\S]*\$value = add1 \$concurrency/,
    );
  });

  it('REQ-270: NetworkPolicies are opt-in, admit metrics only from the sources named, and guard Postgres only when its pods are named', () => {
    const np = record(v['networkPolicy']);
    expect(np['enabled']).toBe(false);
    expect(np['apiFrom']).toEqual([]);
    expect(Array.isArray(np['metricsFrom']) && np['metricsFrom'].length).toBeGreaterThan(0);
    expect(record(np['postgres'])['podSelector']).toEqual({});
    const template = read('templates/network-policy.yaml');
    expect(template.startsWith('{{- if .Values.networkPolicy.enabled }}')).toBe(true);
    expect(template.match(/policyTypes: \[Ingress\]/g)).toHaveLength(3);
    // An empty source list would admit every pod, so the metrics rule is left out instead.
    expect(template).toMatch(/\{\{- with \$np\.metricsFrom \}\}\n\s+# A rule with no sources/);
    expect(template).toMatch(/\{\{- else \}\}\n\s+ingress: \[\]/);
    expect(template).toContain('{{- with $np.postgres.podSelector }}');
    expect(template).toContain('{{- $components := list "api" "worker" "migrate" }}');
    const script = readFileSync(`${root}scripts/helm-check.sh`, 'utf8');
    expect(script).toContain('helm_validate.py" 1.30.0 "$out/netpol.yaml"');
  });

  it('REQ-270: pnpm helm:check runs Helm pinned by digest', () => {
    const script = readFileSync(`${root}scripts/helm-check.sh`, 'utf8');
    expect(script).toMatch(
      /helm_image=mirror\.gcr\.io\/alpine\/helm:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}/,
    );
    expect(readFileSync(`${root}package.json`, 'utf8')).toContain(
      '"helm:check": "bash scripts/helm-check.sh"',
    );
  });
});

describe('Helm scaling guards (REQ-642)', () => {
  const api = record(v['api']);
  const worker = record(v['worker']);
  const postgres = record(v['postgres']);
  const keda = record(v['keda']);
  const helpers = read('templates/_helpers.tpl');
  const workerTemplate = read('templates/worker.yaml');
  const apiTemplate = read('templates/api.yaml');

  it('REQ-642: defaults leave room for the pools and drain with or without KEDA', () => {
    const apiPool = API_ENV_SCHEMA.shape.DATABASE_POOL_MAX.parse(undefined);
    const workerPool = num(worker['concurrency']) + 1;
    const drainMs = WORKER_ENV_SCHEMA.shape.WORKER_DRAIN_MS.parse(undefined);
    for (const replicas of [num(worker['replicas']), num(keda['maxReplicas'])]) {
      expect(replicas * (workerPool + 1) + num(api['replicas']) * apiPool).toBeLessThanOrEqual(
        num(postgres['maxConnections']),
      );
    }
    expect(num(worker['terminationGracePeriodSeconds']) * 1000).toBeGreaterThan(drainMs + 5000);
    expect(helpers).toContain(
      `"component" "api" "env" .Values.api.env "key" "DATABASE_POOL_MAX" "fallback" ${apiPool.toString()}`,
    );
    expect(helpers).toContain(
      `"component" "worker" "env" .Values.worker.env "key" "WORKER_DRAIN_MS" "fallback" ${drainMs.toString()}`,
    );
  });

  it('REQ-642: rejects over-budget KEDA replicas using the pools also rendered in the pods', () => {
    expect(workerTemplate).toContain('include "relay.connectionBudget" .');
    expect(workerTemplate).toContain('include "relay.workerPoolMax" .');
    expect(apiTemplate).toContain('include "relay.apiPoolMax" .');
    expect(helpers).toContain('if .Values.keda.enabled');
    expect(helpers).toContain('$kedaMaxReplicas := include "relay.kedaMaxReplicas" . | atoi');
    expect(helpers).toContain('$replicas = $kedaMaxReplicas');
    expect(helpers).toContain('if gt $connections $maxConnections');
    expect(helpers).toContain('Postgres connection budget exceeded');
  });

  it('REQ-642: rejects a grace period at or below WORKER_DRAIN_MS plus five seconds', () => {
    expect(workerTemplate).toContain('include "relay.drainBudget" .');
    expect(workerTemplate).toContain('include "relay.workerDrainMs" .');
    expect(helpers).toContain('if le (mul $graceSeconds 1000) (add $drainMs 5000)');
    expect(helpers).toContain('worker.terminationGracePeriodSeconds (%d s)');
    expect(helpers).toContain('WORKER_DRAIN_MS (%d ms)');
  });

  it('REQ-642: uses worker.replicas for the connection budget when KEDA is disabled', () => {
    expect(helpers).toContain(
      '$replicas := include "relay.replicas" (dict "setting" "worker.replicas" "value" .Values.worker.replicas) | default "1" | atoi',
    );
    expect(helpers).toContain(
      '$apiReplicas := include "relay.replicas" (dict "setting" "api.replicas" "value" .Values.api.replicas) | default "1" | atoi',
    );
    expect(helpers).toContain('mul $replicas $workerConnections');
    expect(helpers).toContain('mul $apiReplicas $apiPool');
  });

  it('REQ-642: defaults the connection cap to 100 when the Postgres values are missing', () => {
    expect(postgres['maxConnections']).toBe(100);
    expect(helpers).toContain('dig "maxConnections" 100 (.Values.postgres | default dict)');
  });

  it('REQ-642: validates guarded overrides and treats null env maps as empty', () => {
    expect(helpers).toContain('$env := .env | default dict');
    expect(helpers).toContain('printf "%s.env.%s" .component .key');
    expect(helpers).toContain(
      'include "relay.wholeNumber" (dict "setting" $setting "value" (get $env .key))',
    );
    expect(helpers).toContain('regexMatch "^[0-9]+$" $value');
    expect(helpers).toContain('%s must be a whole number');
    expect(apiTemplate).toContain('omit (.Values.api.env | default dict) "DATABASE_POOL_MAX"');
    expect(workerTemplate).toContain('omit (.Values.worker.env | default dict) "WORKER_DRAIN_MS"');
  });

  it('REQ-642: validates the worker pool override before rendering or counting it', () => {
    expect(helpers).toContain('$value := .Values.worker.poolMax');
    expect(helpers).toContain('if eq $value nil');
    expect(helpers).toContain('include "relay.wholeNumber" (dict "setting" "worker.poolMax"');
    expect(helpers).toContain('include "relay.workerPoolMax" . | atoi');
    expect(workerTemplate).toContain('include "relay.workerPoolMax" . | quote');
  });

  it('REQ-642: shares validated replica counts between rendering and the connection guard', () => {
    for (const [template, setting] of [
      [apiTemplate, 'api.replicas'],
      [workerTemplate, 'worker.replicas'],
    ] as const) {
      const validated = `include "relay.replicas" (dict "setting" "${setting}" "value" .Values.${setting})`;
      expect(template).toContain(validated);
      expect(helpers).toContain(`${validated} | default "1" | atoi`);
    }
    expect(helpers).toContain('include "relay.replicas" (dict "setting" "keda.maxReplicas"');
    expect(read('templates/keda.yaml')).toContain('include "relay.kedaMaxReplicas" .');
  });

  it('REQ-642: uses the Kubernetes worker grace default only for null', () => {
    expect(helpers).toContain(
      'ternary 30 .Values.worker.terminationGracePeriodSeconds (eq .Values.worker.terminationGracePeriodSeconds nil)',
    );
  });

  it('REQ-642: refuses guarded values longer than nine digits before converting them', () => {
    expect(helpers).toMatch(
      /if gt \(len \$value\) 9[\s\S]*fail \(printf "%s is too large[^"]*"[\s\S]*end -}}\n{{- atoi \$value/,
    );
  });
});
