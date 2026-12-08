import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// REQ-490 part one: the demo overlay runs a hosted trial with two labelled workers, and one
// edge serves the console, the trial api and only the chaos controller's visitor routes.
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string): string => readFileSync(join(repoRoot, path), 'utf8');
const record = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? { ...v } : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? Array.from<unknown>(v) : []);

const TOKENS = {
  RELAY_DEMO_TOKEN: 'x'.repeat(43),
  RELAY_CHAOS_TOKEN: 'c'.repeat(40),
  CHAOS_GATE_TOKEN: 'g'.repeat(40),
  RELAY_DEMO_SECRETS_KEK: Buffer.alloc(32, 7).toString('base64'),
  RELAY_DEMO_GITHUB_TOKEN: 'h'.repeat(40),
};

const out = execFileSync(
  'docker',
  [
    'compose',
    '-f',
    'compose.yaml',
    '-f',
    'compose.demo.yaml',
    '--profile',
    'demo',
    'config',
    '--format',
    'json',
  ],
  { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, ...TOKENS } },
);
const services = record(record(JSON.parse(out)).services);
const service = (name: string) => record(services[name]);
const env = (name: string) => record(service(name).environment);

describe('REQ-490: the chaos demo deployment', () => {
  it('REQ-490: runs the hosted trial in production with two labelled workers', () => {
    expect(env('api')).toMatchObject({ RELAY_PROFILE: 'production', RELAY_HOSTED_DEMO: 'true' });
    expect(env('migrate')).toMatchObject({
      RELAY_PROFILE: 'production',
      RELAY_SEED_DEMO: 'showcase',
    });
    expect(env('worker')).toMatchObject({ RELAY_PROFILE: 'production' });
    expect(record(service('worker').deploy).replicas).toBe(2);
    expect(env('chaos')['MOCK_WORLD_URL']).toBe('http://mock-world:9210');
  });

  it('REQ-490: a killed run is taken over within about 10 s and can be caught mid-call', () => {
    const lease = Number(env('worker')['WORKER_LEASE_MS']);
    expect(lease).toBe(10_000);
    expect(Number(env('worker')['WORKER_HEARTBEAT_MS'])).toBeLessThan(lease / 2);
    // Under the worker's 5 s HTTP timeout, or every mock call would fail.
    const latency = Number(env('chaos')['RELAY_DEMO_MOCK_LATENCY_MS']);
    expect(latency).toBeGreaterThan(0);
    expect(latency).toBeLessThan(5_000);
  });

  it('REQ-585: workers send email through the chaos relay, and fail an email step inside one outage', () => {
    const relay = new URL(String(env('worker')['NOTIFY_EMAIL_URL']));
    expect(relay.hostname).toBe('chaos');
    expect(relay.port).toBe(String(env('chaos')['RELAY_DEMO_EMAIL_PORT']));
    // No published port: only the workers on the compose network reach the relay.
    expect(service('chaos').ports).toBeUndefined();
    const outage = Number(env('chaos')['RELAY_DEMO_EMAIL_OUTAGE_MS']);
    const retries = Number(env('worker')['HTTP_MAX_RETRIES']);
    const base = Number(env('worker')['RETRY_BASE_MS'] ?? 2_000);
    // Each retry waits base * 2^n at most (D-012); all of them must end before email is back.
    let waits = 0;
    for (let n = 0; n < retries; n++) waits += Math.min(base * 2 ** n, 30_000);
    expect(waits).toBeLessThan(outage / 2);
    expect(outage).toBeLessThan(60_000);
  });

  it('REQ-585: the demo resets its refunded orders, which nothing else turns on', () => {
    expect(env('chaos')['RELAY_DEMO_ORDER_RESET']).toBe('true');
  });

  it('REQ-509: demo workers call the scripted model on the chaos controller, named for what it is', () => {
    const model = new URL(String(env('worker')['AI_BASE_URL']));
    expect(model.hostname).toBe('chaos');
    expect(model.port).toBe(String(env('chaos')['RELAY_DEMO_MODEL_PORT']));
    expect(model.pathname).toBe('/v1');
    expect(env('worker')['AI_MODEL']).toBe('relay-demo-scripted');
  });

  it('REQ-509: graded compose and the hosted deploy templates never name the scripted model', () => {
    const graded = record(
      JSON.parse(
        execFileSync('docker', ['compose', '-f', 'compose.yaml', 'config', '--format', 'json'], {
          cwd: repoRoot,
          encoding: 'utf8',
          env: { ...process.env, ...TOKENS },
        }),
      ),
    );
    const worker = record(record(record(graded['services'])['worker'])['environment']);
    expect(new URL(String(worker['AI_BASE_URL'])).hostname).toBe('mock-llm');
    // Only the chaos controller runs the model, and only the demo overlay starts it.
    for (const file of [
      'compose.yaml',
      'deploy/hosted-trial/render.yaml',
      'deploy/hosted-trial/railway/api.json',
      'deploy/hosted-trial/railway/worker.json',
      'deploy/hosted-trial/railway/mocks.json',
    ]) {
      expect(read(file)).not.toMatch(/relay-demo-scripted|RELAY_DEMO_MODEL_PORT|:9212/);
    }
  });

  it('REQ-490: the edge is the one way in, with no socket, no privileges and a pinned image', () => {
    const edge = service('demo-edge');
    expect(list(edge.profiles)).toEqual(['demo']);
    expect(String(edge.image)).toMatch(/^caddy:\d+\.\d+\.\d+-alpine@sha256:[0-9a-f]{64}$/);
    expect(list(edge.ports).map((p) => record(p).target)).toEqual([8088]);
    expect(JSON.stringify(edge.volumes)).not.toContain('docker.sock');
    expect(list(edge.cap_drop)).toEqual(['ALL']);
    expect(edge.read_only).toBe(true);
    // The chaos services themselves still publish nothing.
    for (const name of ['chaos', 'chaos-gate']) expect(list(service(name).ports), name).toEqual([]);
  });

  it('REQ-509: the showcases lead the Try page, seeded because RELAY_SEED_DEMO is showcase, with their guard on', () => {
    const ids = String(env('api')['RELAY_DEMO_WORKFLOWS']).split(',');
    expect(ids.slice(0, 2)).toEqual(['wf_refund_once', 'wf_triage_guarded']);
    // The scripted model has no answers for the pack's own triage prompt.
    expect(ids).not.toContain('wf_support_triage');
    expect(env('migrate')['RELAY_SEED_DEMO']).toBe('showcase');
    expect(env('api')['RELAY_AI_INPUT_GUARD']).toBe('true');
  });

  it('REQ-509: only the chaos demo seeds the showcases; core compose, the bench and the trial templates never do', () => {
    // Elsewhere the worker calls the prose mock model and the api's guard flag is off.
    for (const path of [
      'compose.yaml',
      'compose.bench.yaml',
      'deploy/hosted-trial/render.yaml',
      'deploy/hosted-trial/railway/api.json',
      'deploy/hosted-trial/railway/worker.json',
      'deploy/hosted-trial/railway/mocks.json',
    ])
      expect(read(path), path).not.toMatch(/RELAY_SEED_DEMO[\s\S]{0,40}showcase/);
  });

  it('REQ-509: the incident showcase reaches only the mock GitHub, with a token the demo stores once', () => {
    expect(String(env('api')['RELAY_DEMO_WORKFLOWS']).split(',').slice(0, 3)).toEqual([
      'wf_refund_once',
      'wf_triage_guarded',
      'wf_incident_rollback',
    ]);
    // The seeds' GitHub host is the alias and port chaos serves the mock on.
    const seedUrl = /DEMO_GITHUB_URL = '([^']+)'/.exec(
      read('apps/worker/src/setup/demo-showcase.ts'),
    )?.[1];
    expect(seedUrl).toBe('http://mock-github:9213');
    const aliases = record(record(service('chaos').networks)['default']).aliases;
    expect(list(aliases)).toEqual(['mock-github']);
    expect(env('chaos')['RELAY_DEMO_GITHUB_PORT']).toBe('9213');
    // The only extra host the workers' SSRF guard lets through.
    expect(env('worker')['RELAY_SSRF_ALLOWLIST']).toBe('mock-github:9213');
    for (const name of ['api', 'worker']) expect(env(name)['RELAY_SECRETS'], name).toBe('true');
    // One KEK for the api, the workers and the step that seals the token.
    const kek = env('api')['RELAY_SECRETS_KEK'];
    expect(kek).toBe(TOKENS.RELAY_DEMO_SECRETS_KEK);
    for (const name of ['worker', 'demo-secrets'])
      expect(env(name)['RELAY_SECRETS_KEK'], name).toBe(kek);
    // What the mock checks is what the store holds.
    expect(env('demo-secrets')['RELAY_SECRET_VALUE']).toBe(
      `Bearer ${String(env('chaos')['RELAY_DEMO_GITHUB_TOKEN'])}`,
    );
    expect(service('demo-secrets').command).toEqual([
      'node',
      'dist/secret-put.js',
      '--name',
      'GITHUB_TOKEN',
      '--if-absent',
    ]);
    expect(record(record(service('demo-secrets').depends_on)['migrate']).condition).toBe(
      'service_completed_successfully',
    );
    expect(record(record(service('api').depends_on)['demo-secrets']).condition).toBe(
      'service_completed_successfully',
    );
    expect(list(service('demo-secrets').ports)).toEqual([]);
  });

  it('REQ-509: core compose and the hosted deploy templates never name the mock GitHub', () => {
    for (const path of [
      'compose.yaml',
      'compose.bench.yaml',
      'deploy/hosted-trial/render.yaml',
      'deploy/hosted-trial/railway/api.json',
      'deploy/hosted-trial/railway/worker.json',
      'deploy/hosted-trial/railway/mocks.json',
    ])
      expect(read(path), path).not.toMatch(/mock-github|RELAY_DEMO_GITHUB/);
  });

  it('REQ-585: the demo api has recovery on, so a failed trial run can be recovered', () => {
    expect(env('api')['RELAY_RECOVERY']).toBe('true');
  });

  it('REQ-490: the edge passes only /chaos/demo/* to the controller, and the rest to the api', () => {
    const caddy = read('apps/chaos/edge.Caddyfile').replace(/^\s*#.*$/gm, '');
    const chaosBlock = /handle_path \/chaos\/\* \{([\s\S]*?)\n\t\}/.exec(caddy)?.[1] ?? '';
    expect(chaosBlock).toMatch(/handle \/demo\/\* \{\s*reverse_proxy chaos:8096\s*\}/);
    expect(chaosBlock).toMatch(/handle \{\s*respond 404\s*\}/);
    expect(caddy.match(/reverse_proxy \S+/g)).toEqual([
      'reverse_proxy chaos:8096',
      'reverse_proxy api:8080',
    ]);
    expect(caddy).toMatch(/admin off/);
  });
});
