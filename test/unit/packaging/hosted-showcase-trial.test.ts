import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { API_ENV_SCHEMA } from '../../../apps/api/src/config.js';
import { CONTROLLER_ENV_SCHEMA } from '../../../apps/chaos/src/config.js';
import {
  MIGRATE_ENV_SCHEMA,
  SHOWCASE_ENV_SCHEMA,
  WORKER_ENV_SCHEMA,
} from '../../../apps/worker/src/config.js';
import { FLAG_NAMES } from '../../../packages/contract/src/flags.js';

// REQ-486 part five (D-1716): the Render Blueprint that runs the demo overlay's showcases.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string): string => readFileSync(`${root}${path}`, 'utf8');
const record = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? { ...v } : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? Array.from<unknown>(v) : []);

/** The Blueprint as JSON, parsed by PyYAML: the repo has no YAML parser of its own. */
async function yamlFile(path: string): Promise<Record<string, unknown>> {
  const { stdout } = await promisify(execFile)(
    'python3',
    ['-c', 'import json,sys,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))', path],
    { encoding: 'utf8' },
  );
  return record(JSON.parse(stdout));
}

const bp = await yamlFile(`${root}deploy/hosted-trial/render-showcase.yaml`);
const services = list(bp['services']).map(record);
const service = (name: string): Record<string, unknown> => {
  const s = services.find((x) => x['name'] === name);
  if (s === undefined) throw new Error(`no service ${name}`);
  return s;
};
const envOf = (s: Record<string, unknown>): Map<string, Record<string, unknown>> =>
  new Map(list(s['envVars']).map((e) => [String(record(e)['key']), record(e)]));
const valueOf = (s: Record<string, unknown>, key: string): unknown => envOf(s).get(key)?.['value'];
const from = (s: Record<string, unknown>, key: string): Record<string, unknown> =>
  record(envOf(s).get(key)?.['fromService']);

const edge = service('relay-trial-edge');
const api = service('relay-trial-api');
const worker = service('relay-trial-worker');
const chaos = service('relay-trial-chaos');
const site = service('relay-trial-site');

describe('hosted showcase trial Render Blueprint (REQ-486 part five)', () => {
  it('REQ-486: builds every service from a Dockerfile in the repo, with the edge as the only public api door', () => {
    expect(services.map((s) => [s['name'], s['type']])).toEqual([
      ['relay-trial-edge', 'web'],
      ['relay-trial-api', 'pserv'],
      ['relay-trial-worker', 'worker'],
      ['relay-trial-chaos', 'pserv'],
      ['relay-trial-mocks', 'pserv'],
      ['relay-trial-site', 'web'],
    ]);
    for (const s of services) {
      expect(s['runtime']).toBe('docker');
      expect(s['dockerContext']).toBe('.');
      expect(existsSync(`${root}${String(s['dockerfilePath'])}`), String(s['name'])).toBe(true);
    }
    expect(edge['healthCheckPath']).toBe('/ready');
    expect(from(edge, 'RELAY_API_HOST')).toEqual({
      name: 'relay-trial-api',
      type: 'pserv',
      property: 'host',
    });
    expect(from(edge, 'RELAY_CHAOS_HOST')).toEqual({
      name: 'relay-trial-chaos',
      type: 'pserv',
      property: 'host',
    });
    expect(list(bp['databases'])).toEqual([
      { name: 'relay-trial-db', postgresMajorVersion: '16', ipAllowList: [] },
    ]);
  });

  it('REQ-486: the edge passes only /chaos/demo/* to the controller, and the rest to the api', () => {
    const caddy = read('deploy/hosted-trial/edge.Caddyfile').replace(/^\s*#.*$/gm, '');
    expect(caddy).toMatch(/^:\{\$PORT:10000\} \{$/m);
    const chaosBlock = /handle_path \/chaos\/\* \{([\s\S]*?)\n\t\}/.exec(caddy)?.[1] ?? '';
    expect(chaosBlock).toMatch(
      /handle \/demo\/\* \{\s*reverse_proxy \{\$RELAY_CHAOS_HOST\}:8096 \{/,
    );
    expect(chaosBlock).toMatch(/handle \{\s*respond 404\s*\}/);
    expect(caddy).toMatch(/handle \{\s*reverse_proxy \{\$RELAY_API_HOST\}:8080 \{/);
    const docker = read('deploy/hosted-trial/edge.Dockerfile');
    // The demo overlay's edge base, by version and digest.
    const base = /^FROM (caddy:\S+)$/m.exec(docker)?.[1] ?? '';
    expect(base).toMatch(/^caddy:\d+\.\d+\.\d+-alpine@sha256:[0-9a-f]{64}$/);
    expect(read('compose.demo.yaml')).toContain(`image: ${base}`);
    expect(docker).toMatch(/^USER nobody$/m);
  });

  it('REQ-486: runs the showcases on the scripted model, with the guard, recovery and the secrets store on', () => {
    expect(valueOf(api, 'RELAY_PROFILE')).toBe('production');
    expect(valueOf(worker, 'RELAY_PROFILE')).toBe('production');
    expect(valueOf(api, 'RELAY_HOSTED_DEMO')).toBe('true');
    expect(String(valueOf(api, 'RELAY_DEMO_WORKFLOWS')).split(',')).toEqual([
      'wf_refund_once',
      'wf_triage_guarded',
      'wf_incident_rollback',
      'wf_expense_approval',
      'wf_slow_fulfillment',
    ]);
    for (const key of ['RELAY_AI_INPUT_GUARD', 'RELAY_RECOVERY', 'RELAY_SECRETS'])
      expect(valueOf(api, key), key).toBe('true');
    expect(valueOf(worker, 'RELAY_SECRETS')).toBe('true');
    expect(valueOf(worker, 'RELAY_SEED_DEMO')).toBe('showcase');
    expect(valueOf(worker, 'AI_MODEL')).toBe('relay-demo-scripted');
    expect(valueOf(worker, 'HTTP_MAX_RETRIES')).toBe('2');
    const command = String(worker['dockerCommand']);
    for (const part of [
      'MOCK_WORLD_URL="http://$MOCKS_HOST:9210"',
      'WORKER_LOOPBACK_TARGET="$MOCKS_HOST:9210"',
      'AI_BASE_URL="http://$CHAOS_HOST:9212/v1"',
      'NOTIFY_EMAIL_URL="http://$CHAOS_HOST:9211"',
      // The only host the workers' SSRF guard lets through: the mock GitHub.
      'RELAY_SSRF_ALLOWLIST="$CHAOS_HOST:9213"',
    ])
      expect(command).toContain(part);
    expect(command).toMatch(/exec node dist\/main\.js'$/);
    expect(String(worker['preDeployCommand'])).toBe(
      `sh -c 'RELAY_DEMO_GITHUB_URL="http://$CHAOS_HOST:9213" exec node dist/migrate.js'`,
    );
    for (const [key, name] of [
      ['CHAOS_HOST', 'relay-trial-chaos'],
      ['MOCKS_HOST', 'relay-trial-mocks'],
    ] as const)
      expect(from(worker, key)).toEqual({ name, type: 'pserv', property: 'host' });
  });

  it('REQ-486: runs the controller without a kill switch, with the relay, the model and the mock GitHub', () => {
    const env = envOf(chaos);
    // No gate token: Render has no Docker socket, so the kill routes answer 404 (D-1714).
    expect(env.has('CHAOS_GATE_TOKEN')).toBe(false);
    expect(env.has('CHAOS_GATE_URL')).toBe(false);
    expect(valueOf(chaos, 'RELAY_DEMO_EMAIL_PORT')).toBe('9211');
    expect(valueOf(chaos, 'RELAY_DEMO_MODEL_PORT')).toBe('9212');
    expect(valueOf(chaos, 'RELAY_DEMO_GITHUB_PORT')).toBe('9213');
    expect(valueOf(chaos, 'RELAY_DEMO_ORDER_RESET')).toBe('true');
    expect(String(chaos['dockerCommand'])).toBe(
      `sh -c 'export MOCK_WORLD_URL="http://$MOCKS_HOST:9210"; exec node dist/main.js'`,
    );
  });

  it('REQ-486: the edge hands each upstream only the visitor address, read past trusted hops', () => {
    const caddy = read('deploy/hosted-trial/edge.Caddyfile').replace(/^\s*#.*$/gm, '');
    // The controller counts the last X-Forwarded-For hop as the visitor; Render's proxy would be
    // that hop if the edge appended to the header.
    expect(
      caddy.match(/reverse_proxy [^\n]+ \{\s*header_up X-Forwarded-For \{client_ip\}\s*\}/g),
    ).toHaveLength(2);
    expect(caddy.match(/reverse_proxy /g)).toHaveLength(2);
    // Strict reads the header right to left, so a visitor's own X-Forwarded-For can't name it.
    expect(caddy).toMatch(
      /^\t\ttrusted_proxies static \{\$RELAY_EDGE_TRUSTED_PROXIES:private_ranges\}$/m,
    );
    expect(caddy).toMatch(/^\t\ttrusted_proxies_strict$/m);
    expect(valueOf(api, 'RELAY_TRUSTED_PROXIES')).toBe('10.0.0.0/8,172.16.0.0/12,192.168.0.0/16');
  });

  it('REQ-486: stores the GitHub token the mock checks, with one KEK for the api and the workers', () => {
    expect(envOf(chaos).get('RELAY_DEMO_GITHUB_TOKEN')).toMatchObject({ generateValue: true });
    expect(from(api, 'RELAY_DEMO_GITHUB_TOKEN')).toEqual({
      name: 'relay-trial-chaos',
      type: 'pserv',
      envVarKey: 'RELAY_DEMO_GITHUB_TOKEN',
    });
    expect(envOf(api).get('RELAY_SECRETS_KEK')).toMatchObject({ generateValue: true });
    expect(from(worker, 'RELAY_SECRETS_KEK')).toEqual({
      name: 'relay-trial-api',
      type: 'pserv',
      envVarKey: 'RELAY_SECRETS_KEK',
    });
    const pre = String(api['preDeployCommand']);
    expect(pre).toContain('export RELAY_SECRET_VALUE="Bearer $RELAY_DEMO_GITHUB_TOKEN"');
    expect(pre).toContain('node dist/secret-put.js --name GITHUB_TOKEN --if-absent; rc=$?');
    // Retries only exit 1 (no tables yet) while the worker's migrate step runs; 0 and 2 end it.
    expect(pre).toContain('[ $rc -ne 1 ] && exit $rc;');
    expect(pre).toMatch(/seq 1 30\).*sleep 10; done; exit 1'$/s);
  });

  it('REQ-486: names only variables each service reads, and puts no secret in the file', () => {
    const keys = (schema: { shape: object }): string[] => Object.keys(schema.shape);
    // What each service reads: its config, the flags, and the names its commands, its Caddyfile
    // or its build use.
    const reads: Record<string, ReadonlySet<string>> = {
      'relay-trial-edge': new Set([
        'PORT',
        'RELAY_API_HOST',
        'RELAY_CHAOS_HOST',
        'RELAY_EDGE_TRUSTED_PROXIES',
      ]),
      'relay-trial-api': new Set([
        ...keys(API_ENV_SCHEMA),
        ...FLAG_NAMES,
        'RELAY_PROFILE',
        'RELAY_DEMO_GITHUB_TOKEN',
      ]),
      'relay-trial-worker': new Set([
        ...keys(WORKER_ENV_SCHEMA),
        ...keys(MIGRATE_ENV_SCHEMA),
        ...keys(SHOWCASE_ENV_SCHEMA),
        ...FLAG_NAMES,
        'RELAY_PROFILE',
        'MOCKS_HOST',
        'CHAOS_HOST',
      ]),
      'relay-trial-chaos': new Set([...keys(CONTROLLER_ENV_SCHEMA), 'MOCKS_HOST']),
      'relay-trial-mocks': new Set(),
      'relay-trial-site': new Set(['PORT', 'RELAY_SITE_URL', 'RELAY_SITE_TRY_URL']),
    };
    const flags = new Set<string>(FLAG_NAMES);
    for (const s of services) {
      const name = String(s['name']);
      const known = reads[name];
      expect(known, name).toBeDefined();
      for (const [key, e] of envOf(s)) {
        expect(known?.has(key), `${name}: ${key}`).toBe(true);
        // A flag like RELAY_SECRETS is a switch, not a secret.
        if (!flags.has(key) && /TOKEN|SECRET|PASSWORD|KEK|_URL$/.test(key))
          expect(e['value'], `${name}: ${key}`).toBeUndefined();
      }
    }
    // Worker-only and api-only names stay where they are read.
    expect(reads['relay-trial-api']?.has('RELAY_SSRF_ALLOWLIST')).toBe(false);
    expect(reads['relay-trial-worker']?.has('RELAY_TRUSTED_PROXIES')).toBe(false);
    expect(envOf(api).get('RELAY_DEMO_TOKEN')).toMatchObject({ generateValue: true });
  });

  it('REQ-486: the site takes its own URL and the Try link as values set once the edge has its address', () => {
    expect(envOf(site).get('RELAY_SITE_URL')).toEqual({ key: 'RELAY_SITE_URL', sync: false });
    expect(envOf(site).get('RELAY_SITE_TRY_URL')).toEqual({
      key: 'RELAY_SITE_TRY_URL',
      sync: false,
    });
    // Render hands non-secret variables to the build as arguments; the site image reads both.
    const docker = read('apps/site/Dockerfile');
    expect(docker).toMatch(/^ARG RELAY_SITE_URL=/m);
    expect(docker).toMatch(/^ARG RELAY_SITE_TRY_URL=$/m);
  });

  it('REQ-486: the pack-only Blueprint is unchanged and names none of the showcase pieces', () => {
    const basic = read('deploy/hosted-trial/render.yaml');
    expect(basic).not.toMatch(/relay-demo-scripted|RELAY_DEMO_GITHUB|secret-put|showcase/);
  });
});
