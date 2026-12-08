import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { API_ENV_SCHEMA } from '../../../apps/api/src/config.js';
import { WORKER_ENV_SCHEMA } from '../../../apps/worker/src/config.js';
import { FLAG_NAMES } from '../../../packages/contract/src/flags.js';

// REQ-486 part four (D-1459): the Render Blueprint and Railway configs for a hosted trial.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const dir = `${root}deploy/hosted-trial`;
const read = (path: string): string => readFileSync(`${root}${path}`, 'utf8');

const record = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? { ...v } : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v.map((x: unknown) => x) : []);

/** render.yaml as JSON, parsed by PyYAML: the repo has no YAML parser of its own. */
async function blueprint(): Promise<Record<string, unknown>> {
  const { stdout } = await promisify(execFile)(
    'python3',
    [
      '-c',
      'import json,sys,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))',
      `${dir}/render.yaml`,
    ],
    { encoding: 'utf8' },
  );
  return record(JSON.parse(stdout));
}

const bp = await blueprint();
const services = list(bp['services']).map(record);
const service = (name: string): Record<string, unknown> => {
  const s = services.find((x) => x['name'] === name);
  if (s === undefined) throw new Error(`no service ${name}`);
  return s;
};
const envOf = (s: Record<string, unknown>): Map<string, Record<string, unknown>> =>
  new Map(list(s['envVars']).map((e) => [String(record(e)['key']), record(e)]));
const valueOf = (s: Record<string, unknown>, key: string): unknown => envOf(s).get(key)?.['value'];

const api = service('relay-trial-api');
const worker = service('relay-trial-worker');
const mocks = service('relay-trial-mocks');

const known = new Set<string>([
  ...Object.keys(API_ENV_SCHEMA.shape),
  ...Object.keys(WORKER_ENV_SCHEMA.shape),
  ...FLAG_NAMES,
  // Render's port, the migrate step's seed switch, and the worker's own host variable.
  'PORT',
  'RELAY_PROFILE',
  'RELAY_SEED_DEMO',
  'MOCKS_HOST',
]);

describe('hosted trial Render Blueprint (REQ-486)', () => {
  it('REQ-486: builds every service from a Dockerfile in the repo', () => {
    expect(services.map((s) => s['name'])).toEqual([
      'relay-trial-api',
      'relay-trial-worker',
      'relay-trial-mocks',
    ]);
    for (const s of services) {
      expect(s['runtime']).toBe('docker');
      expect(s['dockerContext']).toBe('.');
      expect(existsSync(`${root}${String(s['dockerfilePath'])}`), String(s['name'])).toBe(true);
    }
    expect(api['type']).toBe('web');
    expect(api['healthCheckPath']).toBe('/ready');
    expect(worker['type']).toBe('worker');
    // The stand-ins take no traffic from outside the private network.
    expect(mocks['type']).toBe('pserv');
  });

  it('REQ-486: runs production with the trial on, its webhooks closed, and the safe workflows only', () => {
    for (const s of [api, worker]) expect(valueOf(s, 'RELAY_PROFILE')).toBe('production');
    expect(valueOf(api, 'RELAY_HOSTED_DEMO')).toBe('true');
    expect(valueOf(api, 'RELAY_DEMO_WORKFLOWS')).toBe('wf_expense_approval,wf_slow_fulfillment');
    expect(valueOf(worker, 'AI_PROVIDER')).toBe('mock');
    // Seeding the pack publishes its webhook secrets; only a trial api, which answers /hooks
    // 404, may sit on that database.
    expect(valueOf(worker, 'RELAY_SEED_DEMO')).toBe('true');
    expect(worker['preDeployCommand']).toBe('node dist/migrate.js');
  });

  it('REQ-486: names only variables the services read, and puts no secret in the file', () => {
    for (const s of [api, worker]) {
      for (const [key, e] of envOf(s)) {
        expect(known.has(key), `${String(s['name'])}: ${key}`).toBe(true);
        if (/TOKEN|SECRET|PASSWORD|KEK|_URL$/.test(key)) {
          expect(e['value'], `${String(s['name'])}: ${key}`).toBeUndefined();
        }
      }
    }
    expect(envOf(api).get('RELAY_DEMO_TOKEN')).toMatchObject({ generateValue: true });
    expect(envOf(api).get('RELAY_TRUSTED_PROXIES')).toMatchObject({ sync: false });
    for (const key of ['DATABASE_URL', 'DATABASE_PURGE_URL']) {
      expect(record(envOf(api).get(key)?.['fromDatabase'])).toEqual({
        name: 'relay-trial-db',
        property: 'connectionString',
      });
    }
    // The mock model checks no key; this is its placeholder, not a credential.
    expect(valueOf(worker, 'AI_API_KEY')).toBe('mock-key');
  });

  it('REQ-486: points the worker at the stand-ins over the private network', () => {
    expect(record(envOf(worker).get('MOCKS_HOST')?.['fromService'])).toEqual({
      name: 'relay-trial-mocks',
      type: 'pserv',
      property: 'host',
    });
    const command = String(worker['dockerCommand']);
    expect(command).toContain('AI_BASE_URL="http://$MOCKS_HOST:9001/v1"');
    expect(command).toContain('MOCK_WORLD_URL="http://$MOCKS_HOST:9210"');
    expect(command).toContain('WORKER_LOOPBACK_TARGET="$MOCKS_HOST:9210"');
    expect(command).toMatch(/exec node dist\/main\.js'$/);
    const db = list(bp['databases']).map(record);
    expect(db).toEqual([{ name: 'relay-trial-db', postgresMajorVersion: '16', ipAllowList: [] }]);
  });
});

describe('hosted trial mocks image (REQ-486)', () => {
  const docker = read('deploy/hosted-trial/mocks.Dockerfile');

  it('REQ-486: uses the compose mocks base, ships only the two servers and runs unprivileged', () => {
    const compose = read('compose.yaml');
    const base = /^FROM (python:\S+)$/m.exec(docker)?.[1] ?? '';
    expect(base).toMatch(/^python:\d+\.\d+\.\d+-slim@sha256:[0-9a-f]{64}$/);
    expect(compose).toContain(`image: ${base}`);
    expect(docker.match(/^COPY .*$/gm)).toEqual([
      'COPY pack/scripts/mock_world.py pack/scripts/mock_provider.py ./',
    ]);
    expect(docker).toMatch(/^USER nobody$/m);
    expect(docker).toContain('--port 9001 --name alpha');
    expect(docker).toContain('--port 9210');
  });
});

describe('hosted trial Railway configs (REQ-486)', () => {
  const config = (name: string) =>
    record(JSON.parse(read(`deploy/hosted-trial/railway/${name}.json`)));

  it('REQ-486: each service builds from its Dockerfile, migrating before the worker starts', () => {
    for (const name of ['api', 'worker', 'mocks']) {
      const build = record(config(name)['build']);
      expect(build['builder'], name).toBe('DOCKERFILE');
      expect(existsSync(`${root}${String(build['dockerfilePath'])}`), name).toBe(true);
    }
    expect(record(config('api')['deploy'])['healthcheckPath']).toBe('/ready');
    expect(record(config('worker')['deploy'])['preDeployCommand']).toEqual([
      'node dist/migrate.js',
    ]);
  });
});
