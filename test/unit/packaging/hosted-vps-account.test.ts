import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

// REQ-652 and REQ-653 (D-1974): the hosted trial's demo account and add-ons on the shared VPS.
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string): string => readFileSync(join(repoRoot, path), 'utf8');
const record = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? { ...v } : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? Array.from<unknown>(v) : []);

const PASSWORD = 'p'.repeat(64);
const ENV = {
  RELAY_DEMO_TOKEN: 'x'.repeat(43),
  RELAY_CHAOS_TOKEN: 'c'.repeat(40),
  CHAOS_GATE_TOKEN: 'g'.repeat(40),
  RELAY_DEMO_SECRETS_KEK: Buffer.alloc(32, 7).toString('base64'),
  RELAY_DEMO_GITHUB_TOKEN: 'h'.repeat(40),
  RELAY_VPS_POSTGRES_PASSWORD: PASSWORD,
  PRISM_BYOK_KEY: 'b'.repeat(64),
  PRISM_GATEWAY_PASSWORD: 'G'.repeat(20),
  RELAY_BYOK_MODELS: 'openai/gpt-4.1-mini',
  PRISM_BYOK_ALLOWLIST: '[]',
  RELAY_DEMO_ACCOUNT_EMAIL: 'demo@trial.example',
};
const VPS = 'deploy/hosted-trial/vps/compose.vps.yaml';
const ACCOUNT = 'deploy/hosted-trial/vps/compose.vps-account.yaml';
const ACCOUNT_SERVICES = [
  'account-api',
  'account-chaos',
  'account-migrate',
  'account-mock-world',
  'account-secrets',
  'account-worker',
];

const hostEnv = { ...process.env };
delete hostEnv['COMPOSE_PROJECT_NAME'];
delete hostEnv['COMPOSE_FILE'];

const out = execFileSync(
  'docker',
  [
    'compose',
    ...['compose.yaml', 'compose.demo.yaml', VPS, ACCOUNT].flatMap((f) => ['-f', f]),
    '--profile',
    'demo',
    'config',
    '--format',
    'json',
  ],
  { cwd: repoRoot, encoding: 'utf8', env: { ...hostEnv, ...ENV } },
);
const stack = record(JSON.parse(out));
const services = record(stack['services']);
const service = (name: string) => record(services[name]);
const env = (name: string) => record(service(name)['environment']);
const networks = (name: string) => Object.keys(record(service(name)['networks'])).sort();

describe('REQ-652, REQ-653: the demo account and add-ons on the VPS', () => {
  it('REQ-652: the account runs on a database of its own in the trial Postgres', () => {
    for (const name of [
      'account-api',
      'account-worker',
      'account-chaos',
      'account-migrate',
      'account-secrets',
    ])
      expect(String(env(name)['DATABASE_URL']), name).toBe(
        `postgres://relay:${PASSWORD}@postgres:5432/relay_account`,
      );
    expect(env('account-api')).toMatchObject({
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_DEMO_ACCOUNT: 'true',
      RELAY_DEMO_ACCOUNT_EMAIL: 'demo@trial.example',
      RELAY_BYOK: 'true',
    });
    // The visitors' api keeps its own database and gets only the add-ons.
    expect(env('api')['DATABASE_URL']).toBe(`postgres://relay:${PASSWORD}@postgres:5432/relay`);
    expect(env('api')).toMatchObject({ RELAY_BYOK: 'true', RELAY_HOSTED_DEMO: 'true' });
    expect(Object.keys(env('api'))).not.toContain('RELAY_DEMO_ACCOUNT');
  });

  it('REQ-652: the account services sit on an internal network with no way out; only Prism-lite and the edge bridge it', () => {
    expect(record(record(stack['networks'])['account'])['internal']).toBe(true);
    for (const name of ACCOUNT_SERVICES) expect(networks(name), name).toEqual(['account']);
    expect(networks('prism-lite')).toEqual(['account', 'default']);
    expect(networks('demo-edge')).toEqual(['account', 'default']);
    expect(networks('postgres')).toEqual(['account', 'default']);
    // The account worker's mock GitHub is the account's controller, not the trial's.
    expect(record(record(service('account-chaos')['networks'])['account'])['aliases']).toEqual([
      'mock-github',
    ]);
    expect(env('account-worker')).toMatchObject({
      MOCK_WORLD_URL: 'http://account-mock-world:9210',
      AI_BASE_URL: 'http://account-chaos:9212/v1',
      NOTIFY_EMAIL_URL: 'http://account-chaos:9211',
    });
  });

  it('REQ-653: Prism-lite runs with only its byok key, publishes nothing, and both apis call it', () => {
    expect(env('prism-lite')).toMatchObject({
      RELAY_PROFILE: 'production',
      PRISM_BYOK_KEY: ENV.PRISM_BYOK_KEY,
      PRISM_BYOK_ALLOWLIST: '[]',
    });
    for (const key of [
      'PRISM_DEMO_KEY',
      'PRISM_ADMIN_TOKEN',
      'PRISM_ALPHA_URL',
      'PRISM_UPSTREAM_API_KEY',
    ])
      expect(Object.keys(env('prism-lite')), key).not.toContain(key);
    for (const name of ['api', 'account-api'])
      expect(env(name), name).toMatchObject({
        RELAY_BYOK_GATEWAY_URL: 'http://prism-lite:8090/v1',
        RELAY_BYOK_GATEWAY_KEY: ENV.PRISM_BYOK_KEY,
      });
    // REQ-597: the gateway serves as prism_gateway; only its migrate step is the owner.
    expect(env('prism-lite')['PRISM_DATABASE_URL']).toBe(
      `postgres://prism_gateway:${ENV.PRISM_GATEWAY_PASSWORD}@postgres:5432/relay`,
    );
    expect(env('prism-migrate')['PRISM_DATABASE_URL']).toBe(
      `postgres://relay:${PASSWORD}@postgres:5432/relay`,
    );
    const published = Object.entries(services).flatMap(([name, s]) =>
      list(record(s)['ports']).map((p) => `${name} ${String(record(p)['published'])}`),
    );
    expect(published).toEqual(['demo-edge 18088']);
  });

  it('REQ-652: caps every new service and keeps Traefik off them', () => {
    for (const name of [...ACCOUNT_SERVICES, 'prism-lite', 'prism-migrate']) {
      const limits = record(record(record(service(name)['deploy'])['resources'])['limits']);
      expect(Number(limits['memory']), name).toBeGreaterThan(0);
      expect(record(service(name)['labels'])['traefik.enable'], name).toBe('false');
    }
    // compose.yaml already hardens the Prism services; merging the overlay's *app into them again
    // repeats their lists, which some Compose releases refuse ("items at 0 and 1 are equal").
    const overlay = read(ACCOUNT);
    for (const name of ['prism-migrate', 'prism-lite']) {
      expect(service(name)['read_only'], name).toBe(true);
      expect(service(name)['security_opt'], name).toEqual(['no-new-privileges:true']);
      const block = overlay
        .slice(overlay.indexOf(`\n  ${name}:\n`) + 1)
        .split(/\n {2}[a-z][\w-]*:\n/)[0];
      expect(block, name).not.toMatch(/<<: \*app|security_opt|cap_drop|tmpfs/);
    }
  });

  it('REQ-652: the edge sends /demo and /chaos to the trial and everything else to the account', () => {
    const edge = service('demo-edge');
    expect(list(edge['volumes']).map((v) => record(v)['source'])).toEqual([
      join(repoRoot, 'deploy/hosted-trial/vps/edge-account.Caddyfile'),
    ]);
    expect(record(edge['environment'])).toMatchObject({
      RELAY_API_HOST: 'api',
      RELAY_ACCOUNT_HOST: 'account-api',
    });
    const caddy = read('deploy/hosted-trial/vps/edge-account.Caddyfile');
    expect(caddy).toMatch(/handle \/demo\/\* \{\s+reverse_proxy \{\$RELAY_API_HOST\}:8080/);
    expect(caddy).toMatch(/handle \{\s+reverse_proxy \{\$RELAY_ACCOUNT_HOST\}:8080/);
    expect(caddy).toContain('trusted_proxies_strict');
  });
});

describe('REQ-652: deploy.sh with the demo account', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-vps-account-'));
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const fake = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  // psql's user count answers 0, so the account is made; stdin is kept per call.
  fake(
    'docker',
    [
      'if [ "$2" = version ]; then echo 2.29.1; exit 0; fi',
      `n=$(wc -l < "${dir}/docker.log" 2>/dev/null || echo 0)`,
      `case "$*" in *" exec "*) cat > "${dir}/stdin.$n" ;; esac`,
      `echo "$*" >> "${dir}/docker.log"`,
      'case "$*" in *"-qtA"*) echo 0 ;; esac',
    ].join('\n'),
  );
  fake('curl', 'exit 0');
  fake(
    'crontab',
    `if [ "$1" = - ]; then cat > "${dir}/crontab.txt"; else cat "${dir}/crontab.txt" 2>/dev/null; fi`,
  );
  const run = (args: readonly string[], envFile: string) =>
    execFileSync('bash', ['deploy/hosted-trial/vps/deploy.sh', ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { PATH: `${dir}:${String(process.env.PATH)}`, HOME: dir, RELAY_VPS_ENV: envFile },
    });
  const calls = () => readFileSync(join(dir, 'docker.log'), 'utf8').trim().split('\n');
  const base = `compose -p relay-trial -f compose.yaml -f compose.demo.yaml -f ${VPS} -f ${ACCOUNT} --profile demo`;

  const envFile = join(dir, 'account.env');
  run(['status'], envFile);
  writeFileSync(
    envFile,
    readFileSync(envFile, 'utf8').replace('RELAY_VPS_ACCOUNT=', 'RELAY_VPS_ACCOUNT=true'),
  );

  it('REQ-652: is off until the env file says so, then adds its settings once', () => {
    expect(read('deploy/hosted-trial/vps/deploy.sh')).toContain('RELAY_VPS_ACCOUNT=\n');
    rmSync(join(dir, 'docker.log'), { force: true });
    expect(run(['down'], envFile)).toContain("Added the demo account's settings");
    const settings = readFileSync(envFile, 'utf8');
    expect(settings).toMatch(/^RELAY_DEMO_ACCOUNT_PASSWORD=[A-Za-z0-9]{20}$/m);
    expect(settings).toMatch(/^PRISM_BYOK_KEY=[0-9a-f]{64}$/m);
    expect(settings).toMatch(/^RELAY_DEMO_ACCOUNT_EMAIL=demo@trial\.example$/m);
    expect(settings).toMatch(/^PRISM_GATEWAY_PASSWORD=[A-Za-z0-9]{20}$/m);
    expect(calls()).toEqual([`${base} down --remove-orphans`]);
    run(['down'], envFile);
    expect(readFileSync(envFile, 'utf8')).toBe(settings);
  });

  it('REQ-652: up makes the account database and the editor, with the password on stdin only', () => {
    rmSync(join(dir, 'docker.log'), { force: true });
    // An earlier pull's record must not outlive a build, or the next reset starts those images.
    writeFileSync(join(dir, 'deployed-images'), 'RELAY_TRIAL_TAG=sha-old\n');
    run(['up', '--build'], envFile);
    expect(existsSync(join(dir, 'deployed-images'))).toBe(false);
    const password =
      /^RELAY_DEMO_ACCOUNT_PASSWORD=(.+)$/m.exec(readFileSync(envFile, 'utf8'))?.[1] ?? '';
    const log = calls();
    expect(log).toEqual([
      `${base} build`,
      `${base} up -d --wait postgres`,
      `${base} exec -T postgres psql -q -v ON_ERROR_STOP=1 -U relay -d relay`,
      `${base} exec -T postgres psql -q -v ON_ERROR_STOP=1 -U relay -d relay`,
      `${base} exec -T postgres psql -q -v ON_ERROR_STOP=1 -U relay -d relay`,
      `${base} up -d --wait --remove-orphans`,
      `${base} exec -T postgres psql -qtA -v ON_ERROR_STOP=1 -v email=demo@trial.example -U relay -d relay_account`,
      `${base} exec -T account-api node dist/user-create.js --email demo@trial.example --name Demo account --org-role member --role editor`,
    ]);
    expect(readFileSync(join(dir, 'stdin.3'), 'utf8')).toContain(
      'CREATE DATABASE relay_account OWNER relay',
    );
    const gateway = /^PRISM_GATEWAY_PASSWORD=(.+)$/m.exec(readFileSync(envFile, 'utf8'))?.[1] ?? '';
    const role = readFileSync(join(dir, 'stdin.4'), 'utf8');
    expect(role).toContain(
      "SELECT 'CREATE ROLE prism_gateway NOLOGIN CONNECTION LIMIT 10' WHERE NOT EXISTS",
    );
    expect(role).toContain(
      `ALTER ROLE prism_gateway LOGIN CONNECTION LIMIT 10 PASSWORD '${gateway}';`,
    );
    expect(readFileSync(join(dir, 'stdin.7'), 'utf8')).toBe(`${password}\n`);
    expect(log.join('\n')).not.toContain(password);
    expect(log.join('\n')).not.toContain(gateway);
  });

  it('REQ-652: reset-account drops and remakes only the account, and install-reset schedules it nightly', () => {
    rmSync(join(dir, 'docker.log'), { force: true });
    run(['reset-account'], envFile);
    const services =
      'account-mock-world account-chaos account-migrate account-secrets account-api account-worker';
    expect(calls().slice(0, 4)).toEqual([
      `${base} stop ${services}`,
      `${base} exec -T postgres psql -q -v ON_ERROR_STOP=1 -U relay -d relay`,
      `${base} exec -T postgres psql -q -v ON_ERROR_STOP=1 -U relay -d relay`,
      `${base} up -d --wait --no-build --no-deps --force-recreate ${services}`,
    ]);
    expect(readFileSync(join(dir, 'stdin.1'), 'utf8')).toBe(
      'DROP DATABASE IF EXISTS relay_account WITH (FORCE);\n',
    );
    run(['install-reset'], envFile);
    run(['install-reset'], envFile);
    const cron = readFileSync(join(dir, 'crontab.txt'), 'utf8').trim().split('\n');
    expect(cron).toHaveLength(1);
    expect(cron[0]).toMatch(
      /^17 3 \* \* \* cd '.*' && RELAY_VPS_ENV='.*account\.env' bash deploy\/hosted-trial\/vps\/deploy\.sh reset-account >>'.*reset\.log' 2>&1 # relay-trial-reset$/,
    );
    // Cron reads % as a newline and the paths sit in single quotes, so neither may appear.
    const odd = join(dir, '50%.env');
    writeFileSync(odd, readFileSync(envFile, 'utf8'), { mode: 0o600 });
    expect(() => run(['install-reset'], odd)).toThrow(/has a ' or %/);
    expect(readFileSync(join(dir, 'crontab.txt'), 'utf8').trim().split('\n')).toEqual(cron);
  });

  it('REQ-652: refuses a bad email or password, and reset without the account', () => {
    const bad = join(dir, 'bad.env');
    writeFileSync(
      bad,
      readFileSync(envFile, 'utf8').replace(
        /^RELAY_DEMO_ACCOUNT_EMAIL=.*$/m,
        'RELAY_DEMO_ACCOUNT_EMAIL=not-an-email',
      ),
      { mode: 0o600 },
    );
    expect(() => run(['status'], bad)).toThrow(/not an email address/);
    writeFileSync(
      bad,
      readFileSync(envFile, 'utf8').replace(
        /^RELAY_DEMO_ACCOUNT_PASSWORD=.*$/m,
        'RELAY_DEMO_ACCOUNT_PASSWORD=short',
      ),
      { mode: 0o600 },
    );
    expect(() => run(['status'], bad)).toThrow(/16 to 128/);
    writeFileSync(
      bad,
      readFileSync(envFile, 'utf8').replace(
        /^PRISM_GATEWAY_PASSWORD=.*$/m,
        'PRISM_GATEWAY_PASSWORD=has-dash-in-it-12345',
      ),
      { mode: 0o600 },
    );
    expect(() => run(['status'], bad)).toThrow(/PRISM_GATEWAY_PASSWORD .* letters and digits/);
    const off = join(dir, 'off.env');
    run(['status'], off);
    expect(() => run(['reset-account'], off)).toThrow(/demo account is off/);
  });
});
