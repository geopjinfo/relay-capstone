import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// REQ-782 (D-2105): the multi-mode compose override and Helm values carry every setting
// RELAY_TENANCY=multi refuses to start without, and the backups cover every tenant.

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string): string => readFileSync(join(repoRoot, path), 'utf8');
const record = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? { ...v } : {};

const MULTI_ENV = {
  RELAY_SECRETS_KEK: Buffer.alloc(32, 7).toString('base64'),
  RELAY_SMTP_URL: 'smtps://mailer@smtp.example.com:465',
  RELAY_EMAIL_CHANNEL_CREDENTIAL: 'smtp-password',
  RELAY_EMAIL_FROM: 'Relay <relay@example.com>',
  RELAY_SSRF_DENY: '203.0.113.9',
};
// The caller's own environment must not fill a placeholder the test means to leave empty.
const cleanEnv = (extra: Record<string, string>): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME };
  return { ...env, ...extra };
};

function composeConfig(env: Record<string, string>) {
  return spawnSync(
    'docker',
    ['compose', '-f', 'compose.yaml', '-f', 'compose.multi.yaml', 'config', '--format', 'json'],
    { cwd: repoRoot, encoding: 'utf8', env: cleanEnv(env) },
  );
}

function services(): Record<string, Record<string, unknown>> {
  const out = composeConfig(MULTI_ENV);
  if (out.status !== 0) throw new Error(out.stderr);
  const all = record(record(JSON.parse(out.stdout)).services);
  return Object.fromEntries(Object.entries(all).map(([k, v]) => [k, record(v)]));
}

const envOf = (s: Record<string, unknown> | undefined): Record<string, unknown> =>
  record(s?.['environment']);

describe('REQ-782: multi-mode compose override', () => {
  const svc = services();

  it('REQ-782: api, worker and migrate run production with RELAY_TENANCY=multi', () => {
    for (const name of ['api', 'worker', 'migrate']) {
      const env = envOf(svc[name]);
      expect(env['RELAY_PROFILE'], name).toBe('production');
      expect(env['RELAY_TENANCY'], name).toBe('multi');
    }
    // The pack's demo workflows carry public webhook secrets.
    expect(envOf(svc['migrate'])['RELAY_SEED_DEMO']).toBe('');
  });

  it('REQ-782: the api and worker connect as roles row-level security holds', () => {
    expect(envOf(svc['api'])['DATABASE_URL']).toMatch(/options=-c%20role%3Drelay_api$/);
    expect(envOf(svc['worker'])['DATABASE_URL']).toMatch(/options=-c%20role%3Drelay_worker$/);
  });

  it('REQ-782: no shared tokens on the api', () => {
    const api = envOf(svc['api']);
    expect(api['RELAY_DEMO_TOKEN']).toBe('');
    expect(api['RELAY_RUN_TOKEN']).toBe('');
    expect(api['RELAY_DEMO_TOKEN_DISABLED']).toBe('true');
  });

  it('REQ-782: the worker has the SSRF guard on, an empty allowlist, a deny list and no mock-world pass', () => {
    const worker = envOf(svc['worker']);
    expect(worker['RELAY_SSRF_GUARD']).toBe('true');
    expect(worker['RELAY_SSRF_ALLOWLIST']).toBe('');
    expect(worker['RELAY_SSRF_DENY']).toBe(MULTI_ENV.RELAY_SSRF_DENY);
    expect(worker).not.toHaveProperty('WORKER_LOOPBACK_TARGET');
  });

  it('REQ-782: the worker sends email through a configured sender', () => {
    const worker = envOf(svc['worker']);
    expect(worker['RELAY_EMAIL_TRANSPORT']).toBe('smtp');
    expect(worker['RELAY_SMTP_URL']).toBe(MULTI_ENV.RELAY_SMTP_URL);
    expect(worker['RELAY_EMAIL_FROM']).toBe(MULTI_ENV.RELAY_EMAIL_FROM);
  });

  it('REQ-782: secrets are required placeholders, never values in the file', () => {
    const file = read('compose.multi.yaml');
    for (const name of [
      'RELAY_SECRETS_KEK',
      'RELAY_SMTP_URL',
      'RELAY_EMAIL_CHANNEL_CREDENTIAL',
      'RELAY_SSRF_DENY',
    ]) {
      expect(file).toMatch(new RegExp(`${name}: \\$\\{${name}:\\?[^}]+\\}`));
      const missing = composeConfig({ ...MULTI_ENV, [name]: '' });
      expect(missing.status, name).not.toBe(0);
      expect(missing.stderr, name).toContain(name);
    }
  });

  it('REQ-782: the base compose file stays single, so graded never meets multi', () => {
    expect(read('compose.yaml')).not.toContain('RELAY_TENANCY');
  });
});

/** values-multi.yaml as JSON, parsed by PyYAML as the chart test does. */
function multiValues(): Record<string, unknown> {
  const stdout = execFileSync(
    'python3',
    [
      '-c',
      'import json,sys,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))',
      join(repoRoot, 'deploy/helm/relay/values-multi.yaml'),
    ],
    { encoding: 'utf8' },
  );
  return record(JSON.parse(stdout));
}

describe('REQ-782: multi-mode Helm values', () => {
  const v = multiValues();
  const apiEnv = record(record(v['api'])['env']);
  const workerEnv = record(record(v['worker'])['env']);

  it('REQ-782: the profile is production and both processes read RELAY_TENANCY=multi', () => {
    expect(v['profile']).toBe('production');
    expect(apiEnv['RELAY_TENANCY']).toBe('multi');
    expect(workerEnv['RELAY_TENANCY']).toBe('multi');
    expect(apiEnv['RELAY_DEMO_TOKEN_DISABLED']).toBe('true');
  });

  it('REQ-782: the worker has the SSRF guard on, an empty allowlist and a deny list', () => {
    expect(workerEnv['RELAY_SSRF_GUARD']).toBe('true');
    expect(workerEnv['RELAY_SSRF_ALLOWLIST']).toBe('');
    expect(typeof workerEnv['RELAY_SSRF_DENY']).toBe('string');
    expect(workerEnv['RELAY_EMAIL_TRANSPORT']).toBe('smtp');
  });

  it('REQ-782: holds no secret values; the processes read them from existing Secrets', () => {
    const text = JSON.stringify(v);
    expect(text).not.toMatch(
      /RELAY_DEMO_TOKEN"|RELAY_SECRETS_KEK|RELAY_SMTP_URL|RELAY_EMAIL_CHANNEL_CREDENTIAL|DATABASE_URL|postgres:\/\//,
    );
  });

  it('REQ-782: pnpm helm:check renders and validates the multi values', () => {
    const script = read('scripts/helm-check.sh');
    expect(script).toContain('-f /c/relay/values-multi.yaml');
    expect(script).toMatch(/helm_validate\.py" 1\.30\.0 "\$out\/multi\.yaml"/);
  });
});

describe('REQ-782: backups cover every tenant', () => {
  it('REQ-782: db:backup dumps the whole database, with no schema, table or workspace filter', () => {
    const backup = read('scripts/db-backup.sh');
    // Only pg_dump's own arguments: `exec -T` before it is compose's.
    const dump =
      backup
        .split('\n')
        .find((l) => l.includes('postgres pg_dump'))
        ?.split('postgres ')[1] ?? '';
    expect(dump).toContain('pg_dump -U relay -Fc relay');
    expect(dump).not.toMatch(/\s(-n|-N|-t|-T|--schema|--table|--exclude)|workspace|org_/);
  });

  it('REQ-782: db:restore restores every object in the dump', () => {
    const restore = read('scripts/db-restore.sh');
    const line =
      restore
        .split('\n')
        .find((l) => l.includes('postgres pg_restore -U'))
        ?.split('postgres ')[1] ?? '';
    expect(line).not.toMatch(/\s(-n|-t|-L|--schema|--table|--use-list)|workspace|org_/);
  });

  it('REQ-782: the two-org restore drill has a pnpm script', () => {
    const pkg = record(JSON.parse(read('package.json')));
    expect(record(pkg['scripts'])['drill:two-org-restore']).toBe(
      'vitest run --mode drills --project root:drills test/drills/two-org-restore.drill.ts',
    );
  });

  it('REQ-782: the one-org restore drill has a pnpm script', () => {
    const pkg = record(JSON.parse(read('package.json')));
    expect(record(pkg['scripts'])['drill:one-org-restore']).toBe(
      'vitest run --mode drills --project root:drills test/drills/one-org-restore.drill.ts',
    );
  });
});
