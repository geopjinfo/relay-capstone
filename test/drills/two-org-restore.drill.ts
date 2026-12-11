import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from '@relay/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// REQ-782 (D-2105), run by hand with `pnpm drill:two-org-restore`: two orgs, each with a
// workspace, a workflow, runs waiting on an approval and a secret, are dumped with
// scripts/db-backup.sh and restored with scripts/db-restore.sh into a fresh volume. Both orgs
// must come back row for row, and the api's role must still see only its own workspace. The
// scripts run unchanged against a Postgres-only compose project of the drill's own. The counts,
// dump size and restore time go to RELAY_DRILL_OUT.

const repo = fileURLToPath(new URL('../../', import.meta.url));
const PROJECT = 'relay-two-org-restore';
const PORT = process.env['RELAY_DRILL_PG_PORT'] ?? '55482';
const env = {
  ...process.env,
  COMPOSE_FILE: join(repo, 'test/drills/support/compose.restore-drill.yaml'),
  COMPOSE_PROJECT_NAME: PROJECT,
  RELAY_DRILL_PG_PORT: PORT,
};
const STEP_MS = 180_000;

const run = (cmd: string, args: string[], cwd = repo, input?: string): string =>
  execFileSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: STEP_MS, input });
const PSQL = ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'relay', '-d', 'relay'];
// On stdin, so a script of several statements runs as written.
const psql = (input: string): string =>
  run('docker', [...PSQL, '-v', 'ON_ERROR_STOP=1', '-qtA'], repo, input).trim();

const ORGS = [
  { org: 'org_drill_a', ws: 'ws_drill_a', runs: 1 },
  { org: 'org_drill_b', ws: 'ws_drill_b', runs: 2 },
] as const;

function seedSql(): string {
  return ORGS.map(({ org, ws, runs }) => {
    const wf = `wf_${ws.slice(3)}`;
    const perRun = Array.from({ length: runs }, (_, i) => {
      const id = `run_${ws.slice(3)}_${String(i + 1)}`;
      return `
INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, workspace_id)
  VALUES ('${id}', '${wf}', '{}', 'waiting_approval', 'manual', '${ws}');
INSERT INTO steps (run_id, step_seq, node_id, node_type, status, workspace_id)
  VALUES ('${id}', 1, 'gate', 'approval', 'waiting', '${ws}');
INSERT INTO approvals (id, run_id, node_id, step_seq, message, workspace_id)
  VALUES ('apr_${id.slice(4)}', '${id}', 'gate', 1, 'Ship ${id}?', '${ws}');`;
    }).join('');
    return `
INSERT INTO organizations (id, name) VALUES ('${org}', '${org}');
INSERT INTO workspaces (id, org_id, name) VALUES ('${ws}', '${org}', '${ws}');
INSERT INTO workspace_keys (workspace_id, kek_id, wrapped_key)
  VALUES ('${ws}', '0123456789abcdef', '\\x${Buffer.from(ws).toString('hex')}');
INSERT INTO workflows (id, name, status, definition, workspace_id)
  VALUES ('${wf}', '${wf}', 'draft', '{}', '${ws}');
INSERT INTO secrets (workspace_id, name, version, ciphertext)
  VALUES ('${ws}', 'API_TOKEN', 1, '\\x${Buffer.from(`sealed ${ws}`).toString('hex')}');${perRun}`;
  }).join('\n');
}

const TABLES = [
  'workspaces',
  'workspace_keys',
  'workflows',
  'runs',
  'steps',
  'approvals',
  'secrets',
];

/** Per org: each table's row count and an md5 over its rows, so a changed value shows too. */
function snapshot(): Record<string, Record<string, string>> {
  return Object.fromEntries(
    ORGS.map(({ org, ws }) => {
      const tables = Object.fromEntries(
        TABLES.map((t) => {
          const col = t === 'workspaces' ? 'id' : 'workspace_id';
          const q = `SELECT count(*) || ':' || coalesce(md5(string_agg(x::text, '|' ORDER BY x::text)), '-')
                       FROM ${t} x WHERE ${col} = '${ws}'`;
          return [t, psql(q)];
        }),
      );
      tables['organizations'] = psql(`SELECT count(*) FROM organizations WHERE id = '${org}'`);
      return [org, tables];
    }),
  );
}

const SEEN = ['organizations', 'workspaces', 'workflows', 'runs', 'approvals', 'secrets'];

/** What the api's role sees with one workspace named, as each api transaction does. */
function seenAsApi(ws: string): Record<string, number> {
  const counts = SEEN.map((t) => `(SELECT count(*) FROM ${t})`).join(` || ',' || `);
  const out = psql(`BEGIN;
SET LOCAL ROLE relay_api;
SELECT set_config('relay.workspace_id', '${ws}', true);
SELECT ${counts};
ROLLBACK;`);
  const line = out.split('\n').findLast((l) => l.includes(',')) ?? '';
  const values = line.split(',').map(Number);
  return Object.fromEntries(SEEN.map((t, i) => [t, values[i] ?? Number.NaN]));
}

function roleDefaults(): Record<string, string> {
  const out = psql(`SELECT r.rolname || '=' || coalesce(s.setting, '')
FROM (VALUES ('relay_api'), ('relay_worker'), ('relay_purge')) AS r(rolname)
LEFT JOIN pg_roles g ON g.rolname = r.rolname
LEFT JOIN LATERAL (
  SELECT replace(setting, 'idle_in_transaction_session_timeout=', '') AS setting
  FROM pg_db_role_setting s, unnest(s.setconfig) AS setting
  WHERE s.setrole = g.oid AND s.setdatabase = 0
    AND setting LIKE 'idle_in_transaction_session_timeout=%'
  ORDER BY setting
  LIMIT 1
) s ON true
ORDER BY r.rolname;`);
  return Object.fromEntries(
    out
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => {
        const [role, setting] = line.split('=');
        return [role ?? '', setting ?? ''];
      }),
  );
}

let work = '';
let before: Record<string, Record<string, string>> = {};
let dumpBytes = 0;
let restoreMs = 0;

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), 'relay-two-org-restore-'));
  run('docker', ['compose', 'down', '-v', '--remove-orphans']);
  run('docker', ['compose', 'up', '-d', '--wait', 'postgres']);
  await migrate({ databaseUrl: `postgres://relay:relay@127.0.0.1:${PORT}/relay`, log: () => {} });
  psql(`BEGIN;${seedSql()}\nCOMMIT;`);
  before = snapshot();
  run('bash', [join(repo, 'scripts/db-backup.sh'), join(work, 'backups')], work);
  // Written after the dump, so it must be gone once the dump is restored.
  psql(`INSERT INTO organizations (id, name) VALUES ('org_drill_late', 'after the dump')`);
  const dump = join(work, 'backups', readdirSync(join(work, 'backups'))[0] ?? 'missing.dump');
  dumpBytes = Number(run('wc', ['-c', dump]).trim().split(/\s+/)[0]);
  const started = Date.now();
  run('bash', [join(repo, 'scripts/db-restore.sh'), dump, '--yes'], work);
  restoreMs = Date.now() - started;
}, 4 * STEP_MS);

afterAll(() => {
  try {
    run('docker', ['compose', 'down', '-v', '--remove-orphans']);
  } finally {
    if (work !== '') rmSync(work, { recursive: true, force: true });
  }
});

describe('REQ-782: two-org backup and restore drill', () => {
  it('REQ-782: the restore replaced the database, so a row written after the dump is gone', () => {
    expect(psql(`SELECT count(*) FROM organizations WHERE id = 'org_drill_late'`)).toBe('0');
  });

  it('REQ-782: both orgs come back with the same rows and counts', () => {
    const after = snapshot();
    expect(after).toEqual(before);
    expect(before['org_drill_a']?.['runs']).toMatch(/^1:/);
    expect(before['org_drill_b']?.['runs']).toMatch(/^2:/);
    expect(before['org_drill_b']?.['approvals']).toMatch(/^2:/);
    const path = process.env['RELAY_DRILL_OUT'];
    if (path !== undefined && path !== '')
      writeFileSync(path, JSON.stringify({ dumpBytes, restoreMs, counts: after }, null, 1));
  });

  it('REQ-218: the restored cluster keeps the 0037 role defaults', () => {
    expect(roleDefaults()).toEqual({
      relay_api: '30s',
      relay_purge: '30s',
      relay_worker: '30s',
    });
  });

  it('REQ-782: row-level security still holds the api to one org after the restore', () => {
    expect(seenAsApi('ws_drill_a')).toEqual({
      organizations: 1,
      workspaces: 1,
      workflows: 1,
      runs: 1,
      approvals: 1,
      secrets: 1,
    });
    expect(seenAsApi('ws_drill_b')).toEqual({
      organizations: 1,
      workspaces: 1,
      workflows: 1,
      runs: 2,
      approvals: 2,
      secrets: 1,
    });
    // No workspace named: the api's role sees nothing.
    expect(Object.values(seenAsApi(''))).toEqual([0, 0, 0, 0, 0, 0]);
  });
});
