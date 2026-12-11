import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repo = fileURLToPath(new URL('../../..', import.meta.url));
const read = (path: string): string => readFileSync(join(repo, path), 'utf8');
const normalizeSql = (sql: string): string => sql.trim().replace(/\s+/g, ' ');

function psqlSections(sql: string): string[] {
  return sql.split(/\n-- psql call: [^\n]*\n/).filter((section) => section.trim().length > 0);
}

function migrationRoleCreationSql(): string {
  const match = /-- Roles are cluster-wide[\s\S]*?(DO \$\$[\s\S]*?END\n\$\$;)/.exec(
    read('packages/db/migrations/0005_db_roles.sql'),
  );
  expect(match?.[1]).toBeDefined();
  return match?.[1] ?? '';
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function temp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

/**
 * Runs a script with a stub `docker` on PATH that logs each call. `pg_dump` prints DUMP_TEXT,
 * and the stub records the SQL sent to psql while restoring.
 */
function run(script: string, args: string[], dumpText = 'PGDMP fake archive', recordFails = false) {
  const bin = temp('relay-db-stub-');
  const log = join(bin, 'calls.log');
  writeFileSync(log, '');
  writeFileSync(
    join(bin, 'docker'),
    `#!/usr/bin/env bash
echo "docker $*" >> "${log}"
case "$*" in
  *pg_dump*) printf '%s' "$DUMP_TEXT" ;;
  *"INSERT INTO backup_records"*) [[ -z "$RECORD_FAILS" ]] || exit 1 ;;
  *psql*) printf '\n-- psql call: %s\n' "$*" >> "${bin}/provision.sql"; cat >> "${bin}/provision.sql" ;;
  *) cat > /dev/null ;;
esac
exit 0
`,
  );
  chmodSync(join(bin, 'docker'), 0o755);
  const cwd = temp('relay-db-cwd-');
  const r = spawnSync('bash', [join(repo, script), ...args], {
    cwd,
    encoding: 'utf8',
    // /dev/null, not an empty pipe: in a sandbox that blocks socket shutdown, Node's stdin pipe
    // never reaches EOF and the stub docker's `cat` waits forever.
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PATH: `${bin}:${process.env['PATH'] ?? ''}`,
      DUMP_TEXT: dumpText,
      RECORD_FAILS: recordFails ? '1' : '',
    },
  });
  return {
    code: r.status,
    out: `${r.stdout}${r.stderr}`,
    calls: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
    provisioningSql: existsSync(join(bin, 'provision.sql'))
      ? readFileSync(join(bin, 'provision.sql'), 'utf8')
      : '',
    cwd,
  };
}

describe('db:backup', () => {
  it('REQ-205: writes a checked dump with mode 0600 in a 0700 directory, and nothing partial', () => {
    const r = run('scripts/db-backup.sh', []);
    expect(r.code).toBe(0);
    const dir = join(r.cwd, 'backups');
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^relay-\d{8}T\d{6}Z\.dump$/);
    const file = join(dir, files[0] ?? '');
    expect(readFileSync(file, 'utf8')).toBe('PGDMP fake archive');
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(r.calls).toEqual([
      'docker compose exec -T postgres pg_dump -U relay -Fc relay',
      'docker compose exec -T postgres pg_restore --list',
      `docker compose exec -T postgres psql -U relay -d relay -v ON_ERROR_STOP=1 -qc INSERT INTO backup_records (kind, bytes) VALUES ('dump', 18)`,
    ]);
    expect(r.out).toContain(`wrote backups/${files[0] ?? ''}`);
  });

  it('REQ-433: records the dump for System health, and a failed record only warns', () => {
    const r = run('scripts/db-backup.sh', [], 'PGDMP fake archive', true);
    expect(r.code).toBe(0);
    expect(r.out).toContain("couldn't record the backup for System health");
    expect(readdirSync(join(r.cwd, 'backups'))).toHaveLength(1);
  });

  it('REQ-205: an empty dump fails and leaves no file that looks like a backup', () => {
    const r = run('scripts/db-backup.sh', [], '');
    expect(r.code).toBe(1);
    expect(r.out).toContain('pg_dump wrote nothing');
    expect(readdirSync(join(r.cwd, 'backups'))).toEqual([]);
  });
});

describe('db:restore', () => {
  function dump(): string {
    const file = join(temp('relay-db-dump-'), 'relay.dump');
    writeFileSync(file, 'PGDMP fake archive');
    return file;
  }

  it('REQ-205: refuses to drop the database without --yes, and touches nothing', () => {
    const r = run('scripts/db-restore.sh', [dump()]);
    expect(r.code).toBe(2);
    expect(r.out).toContain('rerun with --yes');
    expect(r.calls).toEqual([]);
  });

  it('REQ-205: refuses a missing or empty dump', () => {
    const r = run('scripts/db-restore.sh', [join(tmpdir(), 'relay-no-such.dump'), '--yes']);
    expect(r.code).toBe(1);
    expect(r.calls).toEqual([]);
  });

  it('REQ-205, REQ-218: drops the volume, creates the group roles, restores into Postgres alone, then starts the rest', () => {
    const r = run('scripts/db-restore.sh', [dump(), '--yes']);
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([
      'docker compose down -v',
      'docker compose up -d --wait postgres',
      'docker compose exec -T postgres psql -U relay -d relay -v ON_ERROR_STOP=1 -q',
      'docker compose exec -T postgres pg_restore -U relay --no-owner --exit-on-error -d relay',
      'docker compose exec -T postgres psql -U relay -d relay -v ON_ERROR_STOP=1 -q',
      'docker compose up -d --wait',
    ]);
  });
  it('REQ-218: the restore creates the same group roles migration 0005 does', () => {
    const r = run('scripts/db-restore.sh', [dump(), '--yes']);
    expect(r.code).toBe(0);
    const restore = r.calls.findIndex((call) => call.includes(' pg_restore '));
    const firstPsql = r.calls.findIndex((call) => call.includes(' psql '));
    expect(firstPsql).toBeGreaterThanOrEqual(0);
    expect(restore).toBeGreaterThan(firstPsql);
    expect(normalizeSql(psqlSections(r.provisioningSql)[0] ?? '')).toContain(
      normalizeSql(migrationRoleCreationSql()),
    );
    expect(read('scripts/db-restore.sh')).toContain('relay_db_role_defaults_sql');
    expect(read('scripts/db-role-defaults.sh')).toMatch(
      /RELAY_DB_GROUP_ROLES=\(relay_api relay_worker relay_purge\)/,
    );
  });

  it('REQ-205 REQ-218: reapplies the 0037 role defaults after restore', () => {
    const r = run('scripts/db-restore.sh', [dump(), '--yes']);
    expect(r.code).toBe(0);
    const restore = r.calls.findIndex((call) => call.includes(' pg_restore '));
    const reapply = r.calls.findIndex((call, index) => index > restore && call.includes(' psql '));
    expect(reapply).toBeGreaterThan(restore);
    expect(r.provisioningSql).toContain(
      'ALTER ROLE %I SET idle_in_transaction_session_timeout = %L',
    );
    expect(r.provisioningSql).toContain('idle_in_transaction_session_timeout=30s');
    expect(r.provisioningSql).toContain('missing idle_in_transaction_session_timeout defaults');
  });

  it('REQ-597: provisions the Prism role before restoring Prism grants from the dump', () => {
    const r = run('scripts/db-restore.sh', [dump(), '--yes']);
    expect(r.code).toBe(0);
    expect(r.provisioningSql).toMatch(/CREATE ROLE prism_gateway NOLOGIN CONNECTION LIMIT 10;/);
    const provision = r.calls.findIndex((call) => call.includes(' psql '));
    const restore = r.calls.findIndex((call) => call.includes(' pg_restore '));
    expect(provision).toBeGreaterThanOrEqual(0);
    expect(restore).toBeGreaterThan(provision);
  });
});

describe('fired triggers', () => {
  it('REQ-205: install scripts run only for the packages listed', () => {
    const pkg: unknown = JSON.parse(read('package.json'));
    expect(pkg).toMatchObject({
      pnpm: { onlyBuiltDependencies: ['esbuild'] },
      scripts: {
        'db:backup': 'bash scripts/db-backup.sh',
        'db:restore': 'bash scripts/db-restore.sh',
      },
    });
  });

  it('REQ-205: dumps can never be committed', () => {
    expect(read('.gitignore')).toMatch(/^backups\/$/m);
    expect(existsSync(join(repo, 'backups'))).toBe(false);
  });

  it('REQ-205: ci:local fails on a Must Have with no test', () => {
    expect(read('scripts/ci-local.sh')).toContain('pnpm run --silent req:coverage --strict');
  });

  it('REQ-205: a nightly job runs the graded gate with its live drills', () => {
    const yml = read('.github/workflows/nightly-drills.yml');
    expect(yml).toMatch(/schedule:\n\s+- cron: "\d+ \d+ \* \* \*"/);
    expect(yml).toContain('pnpm gate:graded');
    expect(yml).not.toContain('--skip-suite');
  });
});
