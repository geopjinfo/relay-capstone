import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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
function values(): Record<string, unknown> {
  const json = execFileSync(
    'python3',
    [
      '-c',
      'import json,sys,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))',
      `${chart}/values.yaml`,
    ],
    { encoding: 'utf8' },
  );
  return record(JSON.parse(json));
}

/** Rendering and schema checks need Docker and live in `pnpm helm:check`; these hold the defaults. */
describe('Helm chart (REQ-270)', () => {
  const v = values();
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
    expect(Object.keys(record(v['secrets'])).sort()).toEqual(['api', 'migrate', 'worker']);
    const templates = readdirSync(`${chart}/templates`).map((f) => read(`templates/${f}`));
    expect(templates.some((t) => /^kind: Secret$/m.test(t))).toBe(false);
    expect(keda['enabled']).toBe(false);
    expect(num(keda['minReplicas'])).toBeGreaterThanOrEqual(1);
    expect(read('templates/keda.yaml')).toContain('keda.minReplicas must be at least 1');
    expect(read('templates/keda.yaml')).toContain('stabilizationWindowSeconds');
    expect(worker['poolMax']).toBeNull();
    expect(read('templates/worker.yaml')).toContain(
      'default (add1 (int .Values.worker.concurrency))',
    );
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
