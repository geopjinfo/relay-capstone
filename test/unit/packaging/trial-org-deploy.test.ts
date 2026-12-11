import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { loadControllerConfig } from '../../../apps/chaos/src/config.js';
import { loadWorkerConfig } from '../../../apps/worker/src/config.js';

// REQ-719 (D-2195, D-2196): the demo account as an org on the shared multi-mode stack, and the
// trial edge's switch to it from the separate account stack.
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const record = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? { ...v } : {};

const MULTI_ENV = {
  RELAY_SECRETS_KEK: Buffer.alloc(32, 7).toString('base64'),
  RELAY_SMTP_URL: 'smtps://mailer@smtp.example.com:465',
  RELAY_EMAIL_CHANNEL_CREDENTIAL: 'smtp-password',
  RELAY_EMAIL_FROM: 'Relay <relay@example.com>',
  RELAY_SSRF_DENY: '203.0.113.9',
};
const TRIAL_ORG = 'deploy/hosted-trial/compose.trial-org.yaml';
// What the demo org's stack needs beyond multi mode: the shared login, and the scripted model's
// and mock GitHub's tokens (REQ-719 part three).
const TRIAL_ENV = {
  ...MULTI_ENV,
  RELAY_DEMO_ACCOUNT_EMAIL: 'demo@trial.example',
  RELAY_CHAOS_TOKEN: 'c'.repeat(40),
  RELAY_DEMO_GITHUB_TOKEN: 'h'.repeat(40),
  RELAY_DEMO_LEDGER_DB_PASSWORD: '0f'.repeat(16),
};
const VPS_FILES = [
  'compose.yaml',
  'compose.demo.yaml',
  'deploy/hosted-trial/vps/compose.vps.yaml',
  'deploy/hosted-trial/vps/compose.vps-org.yaml',
];
const VPS_ENV = {
  RELAY_DEMO_TOKEN: 'x'.repeat(43),
  RELAY_CHAOS_TOKEN: 'c'.repeat(40),
  CHAOS_GATE_TOKEN: 'g'.repeat(40),
  RELAY_DEMO_SECRETS_KEK: Buffer.alloc(32, 7).toString('base64'),
  RELAY_DEMO_GITHUB_TOKEN: 'h'.repeat(40),
  RELAY_VPS_POSTGRES_PASSWORD: 'p'.repeat(64),
  RELAY_VPS_ORG_NETWORK: 'relay-trial-org',
};

function config(files: readonly string[], env: Record<string, string>, profile?: string) {
  return spawnSync(
    'docker',
    [
      'compose',
      ...files.flatMap((f) => ['-f', f]),
      ...(profile === undefined ? [] : ['--profile', profile]),
      'config',
      '--format',
      'json',
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    },
  );
}

function services(files: readonly string[], env: Record<string, string>, profile?: string) {
  const out = config(files, env, profile);
  if (out.status !== 0) throw new Error(out.stderr);
  return record(record(JSON.parse(out.stdout)).services);
}

describe('REQ-719: the demo org on the shared multi-mode stack', () => {
  const multi = ['compose.yaml', 'compose.multi.yaml', TRIAL_ORG];
  const svc = services(multi, TRIAL_ENV);
  const envOf = (name: string) => record(record(svc[name])['environment']);

  it('REQ-719: a one-shot step makes the demo org as the owner after migrate, and the api waits for it', () => {
    const step = record(svc['trial-org']);
    expect(step['command']).toEqual(['node', 'dist/trial-org.js']);
    expect(step['restart']).toBe('no');
    expect(envOf('trial-org')['DATABASE_URL']).toBe('postgres://relay:relay@postgres:5432/relay');
    expect(record(record(step['depends_on'])['migrate'])['condition']).toBe(
      'service_completed_successfully',
    );
    expect(record(record(record(svc['api'])['depends_on'])['trial-org'])['condition']).toBe(
      'service_completed_successfully',
    );
  });

  it('REQ-719: the api stays a multi-mode tenant api and turns the shared login on', () => {
    const api = envOf('api');
    expect(api).toMatchObject({
      RELAY_TENANCY: 'multi',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_DEMO_ACCOUNT: 'true',
      RELAY_DEMO_ACCOUNT_EMAIL: 'demo@trial.example',
      RELAY_DEMO_TOKEN_DISABLED: 'true',
    });
    expect(api['DATABASE_URL']).toMatch(/role%3Drelay_api$/);
    // Migrate still seeds nothing into ws_default; the demo workflows land in the org only.
    expect(envOf('migrate')['RELAY_SEED_DEMO']).toBe('');
    expect(Object.keys(record(record(svc['api'])['networks'])).sort()).toEqual([
      'default',
      'trial-edge',
    ]);
  });

  it("REQ-719: the api trusts X-Forwarded-For only from the edge network's own fixed subnet", () => {
    const out = config(multi, TRIAL_ENV);
    const edge = record(record(record(JSON.parse(out.stdout)).networks)['trial-edge']);
    expect(edge['name']).toBe('relay-trial-org');
    expect(edge['external']).toBeFalsy();
    const ipam = record(edge['ipam'])['config'];
    const subnets = (Array.isArray(ipam) ? ipam : []).map((c: unknown) => record(c)['subnet']);
    expect(subnets).toEqual(['172.31.219.0/24']);
    expect(envOf('api')['RELAY_TRUSTED_PROXIES']).toBe('172.31.219.0/24');
  });

  it('REQ-719: compose refuses to start without the demo account email', () => {
    const out = config(multi, { ...TRIAL_ENV, RELAY_DEMO_ACCOUNT_EMAIL: '' });
    expect(out.status).not.toBe(0);
    expect(out.stderr).toContain('RELAY_DEMO_ACCOUNT_EMAIL');
  });

  it("REQ-719: the trial edge sends the account's paths to the multi stack's api, with no account stack", () => {
    const vps = services(VPS_FILES, VPS_ENV, 'demo');
    const edge = record(vps['demo-edge']);
    expect(record(edge['environment'])['RELAY_ACCOUNT_HOST']).toBe('relay-org-api');
    expect(JSON.stringify(edge['volumes'])).toContain('edge-account.Caddyfile');
    expect(Object.keys(record(edge['networks'])).sort()).toEqual(['default', 'org']);
    expect(Object.keys(vps).filter((s) => s.startsWith('account-'))).toEqual([]);
  });
});

describe('REQ-719: the multi stack on the VPS publishes nothing and runs the GHCR images', () => {
  const files = [
    'compose.yaml',
    'compose.multi.yaml',
    TRIAL_ORG,
    'deploy/hosted-trial/vps/compose.vps-org-stack.yaml',
  ];
  const env = {
    ...TRIAL_ENV,
    RELAY_TRIAL_IMAGES: 'ghcr.io/geopjinfo/relay-trial',
    RELAY_TRIAL_TAG: 'sha-0123abc',
  };

  it('REQ-719: no service publishes a host port, and every Relay service pulls one tag', () => {
    const svc = services(files, env);
    for (const [name, s] of Object.entries(svc)) {
      expect(record(s)['ports'] ?? [], name).toEqual([]);
    }
    for (const [name, app] of [
      ['migrate', 'worker'],
      ['trial-org', 'worker'],
      ['trial-secrets', 'api'],
      ['trial-chaos', 'chaos'],
      ['api', 'api'],
      ['worker', 'worker'],
    ] as const) {
      expect(record(svc[name])['image'], name).toBe(
        `ghcr.io/geopjinfo/relay-trial-${app}:sha-0123abc`,
      );
      expect(record(svc[name])['build'], name).toBeUndefined();
    }
  });

  it('REQ-719: compose refuses to start without the images the trial runs', () => {
    const out = config(files, { ...env, RELAY_TRIAL_IMAGES: '' });
    expect(out.status).not.toBe(0);
    expect(out.stderr).toContain('deployed-images');
  });
});

describe('REQ-719: deploy.sh switches between the account stack and the demo org', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-trial-org-'));
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const fake = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  fake(
    'docker',
    [
      'if [ "$2" = version ]; then echo 2.29.1; exit 0; fi',
      `echo "$*" >> "${dir}/docker.log"`,
    ].join('\n'),
  );
  const run = (envFile: string) =>
    execFileSync('bash', ['deploy/hosted-trial/vps/deploy.sh', 'down'], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { PATH: `${dir}:${String(process.env.PATH)}`, HOME: dir, RELAY_VPS_ENV: envFile },
    });
  const envFile = join(dir, 'trial.env');
  run(envFile);
  const made = readFileSync(envFile, 'utf8');

  it('REQ-719: RELAY_VPS_ORG_NETWORK loads the cut-over file, and emptying it rolls back', () => {
    writeFileSync(envFile, `${made}RELAY_VPS_ORG_NETWORK=relay-trial-org\n`, { mode: 0o600 });
    rmSync(join(dir, 'docker.log'), { force: true });
    run(envFile);
    writeFileSync(envFile, made, { mode: 0o600 });
    run(envFile);
    const log = readFileSync(join(dir, 'docker.log'), 'utf8').trim().split('\n');
    expect(log[0]).toContain('-f deploy/hosted-trial/vps/compose.vps-org.yaml');
    expect(log[0]).not.toContain('compose.vps-account.yaml');
    expect(log[1]).not.toContain('compose.vps-org.yaml');
  });

  it('REQ-719: refuses the account stack and the demo org together, and a bad network name', () => {
    const both = join(dir, 'both.env');
    writeFileSync(
      both,
      `${made.replace('RELAY_VPS_ACCOUNT=', 'RELAY_VPS_ACCOUNT=true')}RELAY_VPS_ORG_NETWORK=relay-trial-org\n`,
      { mode: 0o600 },
    );
    expect(() => run(both)).toThrow(/not both/);
    const bad = join(dir, 'bad.env');
    writeFileSync(bad, `${made}RELAY_VPS_ORG_NETWORK=-bad/name\n`, { mode: 0o600 });
    expect(() => run(bad)).toThrow(/not a Docker network name/);
  });
});

describe("REQ-719 part two: the demo org reaches the stack's mock world, and no other org does", () => {
  const multi = ['compose.yaml', 'compose.multi.yaml', TRIAL_ORG];
  const env = TRIAL_ENV;
  const workerEnv = (files: readonly string[], extra: Record<string, string> = {}) =>
    record(record(services(files, { ...env, ...extra })['worker'])['environment']);
  const strings = (o: Record<string, unknown>): Record<string, string> =>
    Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]));

  it('REQ-719: the worker names org_trial and the mock world, and the worker config accepts it', () => {
    const worker = workerEnv(multi);
    expect(worker['RELAY_ORG_EGRESS_ALLOW']).toBe('org_trial=mock-world:9210,mock-github:9213');
    expect(worker['RELAY_SSRF_ALLOWLIST']).toBe('');
    const loaded = loadWorkerConfig(strings(worker));
    expect(loaded.tenancy).toBe('multi');
    expect(loaded.orgEgress).toMatchObject({
      orgId: 'org_trial',
      allow: ['mock-github:9213', 'mock-world:9210'],
    });
    // The database and model gateway stay out of reach by address too.
    expect(loaded.orgEgress?.services).toEqual(
      expect.arrayContaining(['postgres:5432', 'mock-llm:9001']),
    );
    // Every other org keeps REQ-764's deny list, mock world included.
    expect(loaded.ssrf.deny).toContain('mock-world');
  });

  it('REQ-719: the env file can name another org id, and a plain multi stack has no exception', () => {
    expect(
      workerEnv(multi, { RELAY_ORG_EGRESS_ALLOW: 'org_demo=mock-world:9210' })[
        'RELAY_ORG_EGRESS_ALLOW'
      ],
    ).toBe('org_demo=mock-world:9210');
    expect(
      workerEnv(['compose.yaml', 'compose.multi.yaml'])['RELAY_ORG_EGRESS_ALLOW'],
    ).toBeUndefined();
  });
});

describe("REQ-719 part three: the demo org's model and GitHub steps on the shared stack", () => {
  const multi = ['compose.yaml', 'compose.multi.yaml', TRIAL_ORG];
  const svc = services(multi, TRIAL_ENV);
  const envOf = (name: string) => record(record(svc[name])['environment']);
  const strings = (o: Record<string, unknown>): Record<string, string> =>
    Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]));

  it("REQ-719: the worker routes org_trial's model steps to the scripted model, and no other org's", () => {
    const worker = envOf('worker');
    expect(worker['RELAY_ORG_AI_BASE_URL']).toBe('org_trial=http://trial-chaos:9212/v1');
    const loaded = loadWorkerConfig(strings(worker));
    expect(loaded.ai.orgRoutes).toEqual([
      { orgId: 'org_trial', baseUrl: 'http://trial-chaos:9212/v1' },
    ]);
    // Every other org keeps the stack's own model, and no tenant step can call the scripted one.
    expect(loaded.ai.baseUrl).toBe('http://mock-llm:9001/v1');
    expect(loaded.ssrf.deny).toContain('trial-chaos');
    expect(record(record(record(svc['worker'])['depends_on'])['trial-chaos'])['condition']).toBe(
      'service_healthy',
    );
  });

  it('REQ-719: one controller serves the scripted model and the mock GitHub, with no kill switch, email relay or order reset', () => {
    const chaos = record(svc['trial-chaos']);
    expect(chaos['image']).toBe('relay-chaos:local');
    expect(chaos['ports'] ?? []).toEqual([]);
    expect(envOf('trial-chaos')).toMatchObject({
      RELAY_DEMO_MODEL_PORT: '9212',
      RELAY_DEMO_GITHUB_PORT: '9213',
      RELAY_DEMO_GITHUB_TOKEN: 'h'.repeat(40),
      RELAY_DEMO_EMAIL_PORT: '0',
      RELAY_DEMO_ORDER_RESET: 'false',
    });
    expect(envOf('trial-chaos')['CHAOS_GATE_TOKEN']).toBeUndefined();
    const aliases = record(record(chaos['networks'])['default'])['aliases'];
    expect(aliases).toEqual(['mock-github']);
  });

  it("REQ-719: the mock GitHub's ledger connects as its own relay_demo_mock login, and compose refuses without its password", () => {
    const loaded = loadControllerConfig(strings(envOf('trial-chaos')));
    expect(loaded.RELAY_DEMO_LEDGER_DATABASE_URL).toBe(
      `postgres://relay_demo_mock_login:${'0f'.repeat(16)}@postgres:5432/relay`,
    );
    const out = config(multi, { ...TRIAL_ENV, RELAY_DEMO_LEDGER_DB_PASSWORD: '' });
    expect(out.status).not.toBe(0);
    expect(out.stderr).toContain('RELAY_DEMO_LEDGER_DB_PASSWORD');
  });

  it('REQ-719: the demo workspace gets the GITHUB_TOKEN the mock GitHub expects, after the org exists and before the api starts', () => {
    const step = record(svc['trial-secrets']);
    expect(step['command']).toEqual([
      'node',
      'dist/secret-put.js',
      '--name',
      'GITHUB_TOKEN',
      '--workspace',
      'ws_trial',
      '--if-absent',
    ]);
    expect(step['restart']).toBe('no');
    expect(envOf('trial-secrets')['RELAY_SECRET_VALUE']).toBe(`Bearer ${'h'.repeat(40)}`);
    expect(envOf('trial-secrets')['RELAY_SECRETS_KEK']).toBe(MULTI_ENV.RELAY_SECRETS_KEK);
    expect(record(record(step['depends_on'])['trial-org'])['condition']).toBe(
      'service_completed_successfully',
    );
    expect(record(record(record(svc['api'])['depends_on'])['trial-secrets'])['condition']).toBe(
      'service_completed_successfully',
    );
  });

  it('REQ-719: compose refuses to start without the mock GitHub or controller token', () => {
    for (const name of ['RELAY_DEMO_GITHUB_TOKEN', 'RELAY_CHAOS_TOKEN']) {
      const out = config(multi, { ...TRIAL_ENV, [name]: '' });
      expect(out.status, name).not.toBe(0);
      expect(out.stderr, name).toContain(name);
    }
  });

  it('REQ-719: the env file can route another org id, and a plain multi stack routes none', () => {
    const routed = services(multi, {
      ...TRIAL_ENV,
      RELAY_ORG_AI_BASE_URL: 'org_demo=http://trial-chaos:9212/v1',
    });
    expect(record(record(routed['worker'])['environment'])['RELAY_ORG_AI_BASE_URL']).toBe(
      'org_demo=http://trial-chaos:9212/v1',
    );
    const plain = services(['compose.yaml', 'compose.multi.yaml'], MULTI_ENV);
    expect(record(record(plain['worker'])['environment'])['RELAY_ORG_AI_BASE_URL']).toBeUndefined();
  });
});
