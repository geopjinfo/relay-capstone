import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from '@relay/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// REQ-782 part two (D-2504), run by hand with `pnpm drill:one-org-restore`: two orgs share one
// database. Org A is exported with `org:export`, then damaged (runs deleted, renamed, a workflow
// added) while org B keeps working (a run written after the export). A is suspended and put back
// with `org:import --replace`. A must match its export row for row, B must keep every row it
// had, the later one included, and the api's role must still see one workspace at a time. The
// export and import times and the bundle size go to RELAY_DRILL_OUT.

const repo = fileURLToPath(new URL('../../', import.meta.url));
const PROJECT = 'relay-one-org-restore';
const PORT = process.env['RELAY_DRILL_PG_PORT'] ?? '55483';
const DATABASE_URL = `postgres://relay:relay@127.0.0.1:${PORT}/relay`;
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
const psql = (input: string): string =>
  run('docker', [...PSQL, '-v', 'ON_ERROR_STOP=1', '-qtA'], repo, input).trim();
// The operator tools as an operator runs them, on the owner's login.
const tool = (script: string, args: string[]): string =>
  execFileSync(
    join(repo, 'node_modules/.bin/tsx'),
    ['--conditions=@relay/source', `src/${script}.ts`, ...args],
    {
      cwd: join(repo, 'apps/api'),
      env: { PATH: process.env['PATH'] ?? '', DATABASE_URL, NODE_ENV: 'production' },
      encoding: 'utf8',
      timeout: STEP_MS,
    },
  );

const ORGS = [
  { org: 'org_drill_a', ws: 'ws_drill_a', runs: 2 },
  { org: 'org_drill_b', ws: 'ws_drill_b', runs: 2 },
] as const;

function runSql(ws: string, id: string): string {
  return `
INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, workspace_id)
  VALUES ('${id}', 'wf_${ws.slice(3)}', '{}', 'waiting_approval', 'manual', '${ws}');
INSERT INTO steps (run_id, step_seq, node_id, node_type, status, workspace_id)
  VALUES ('${id}', 1, 'gate', 'approval', 'waiting', '${ws}');
INSERT INTO approvals (id, run_id, node_id, step_seq, message, workspace_id)
  VALUES ('apr_${id.slice(4)}', '${id}', 'gate', 1, 'Ship ${id}?', '${ws}');`;
}

function seedSql(): string {
  return ORGS.map(({ org, ws, runs }) => {
    const perRun = Array.from({ length: runs }, (_, i) =>
      runSql(ws, `run_${ws.slice(3)}_${String(i + 1)}`),
    ).join('');
    return `
INSERT INTO organizations (id, name) VALUES ('${org}', '${org}');
INSERT INTO workspaces (id, org_id, name) VALUES ('${ws}', '${org}', '${ws}');
INSERT INTO workspace_keys (workspace_id, kek_id, wrapped_key)
  VALUES ('${ws}', '0123456789abcdef', '\\x${Buffer.from(ws).toString('hex')}');
INSERT INTO workflows (id, name, status, definition, workspace_id)
  VALUES ('wf_${ws.slice(3)}', 'wf_${ws.slice(3)}', 'draft', '{}', '${ws}');
INSERT INTO secrets (workspace_id, name, version, ciphertext)
  VALUES ('${ws}', 'API_TOKEN', 1, '\\x${Buffer.from(`sealed ${ws}`).toString('hex')}');${perRun}`;
  }).join('\n');
}

// Steps' ids are generated, so a restored step is compared by what it holds, not its id.
const TABLES: Record<string, string> = {
  workspaces: 'x.id, x.org_id, x.name, x.slug',
  workspace_keys: 'x.workspace_id, x.kek_id, x.wrapped_key',
  workflows: 'x.id, x.name, x.status, x.definition',
  runs: 'x.id, x.workflow_id, x.status, x.trigger_type',
  steps: 'x.run_id, x.step_seq, x.node_id, x.node_type, x.status',
  approvals: 'x.id, x.run_id, x.node_id, x.step_seq, x.message, x.status',
  secrets: 'x.name, x.version, x.ciphertext',
};

/** Per org: each table's row count and an md5 over its rows, so a changed value shows too. */
function snapshot(): Record<string, Record<string, string>> {
  return Object.fromEntries(
    ORGS.map(({ org, ws }) => {
      const tables = Object.fromEntries(
        Object.entries(TABLES).map(([t, cols]) => {
          const key = t === 'workspaces' ? 'id' : 'workspace_id';
          const q = `SELECT count(*) || ':' || coalesce(md5(string_agg(r, '|' ORDER BY r)), '-')
                       FROM (SELECT (${cols})::text AS r FROM ${t} x WHERE x.${key} = '${ws}') s`;
          return [t, psql(q)];
        }),
      );
      tables['organizations'] = psql(`SELECT name FROM organizations WHERE id = '${org}'`);
      return [org, tables];
    }),
  );
}

const SEEN = ['organizations', 'workspaces', 'workflows', 'runs', 'approvals', 'secrets'];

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

let work = '';
let exported: Record<string, Record<string, string>> = {};
let bLater: Record<string, string> = {};
let importOut = '';
let bundleBytes = 0;
let exportMs = 0;
let importMs = 0;

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), 'relay-one-org-restore-'));
  run('docker', ['compose', 'down', '-v', '--remove-orphans']);
  run('docker', ['compose', 'up', '-d', '--wait', 'postgres']);
  await migrate({ databaseUrl: DATABASE_URL, log: () => {} });
  psql(`BEGIN;${seedSql()}\nCOMMIT;`);
  exported = snapshot();
  const bundle = join(work, 'org_drill_a.jsonl');
  let started = Date.now();
  tool('org-export', ['--org', 'org_drill_a', '--out', bundle]);
  exportMs = Date.now() - started;
  bundleBytes = statSync(bundle).size;

  // After the export: B keeps working, A is damaged.
  psql(`BEGIN;${runSql('ws_drill_b', 'run_drill_b_3')}\nCOMMIT;`);
  psql(`BEGIN;
DELETE FROM approvals WHERE workspace_id = 'ws_drill_a';
DELETE FROM steps WHERE workspace_id = 'ws_drill_a';
DELETE FROM runs WHERE workspace_id = 'ws_drill_a';
UPDATE organizations SET name = 'damaged' WHERE id = 'org_drill_a';
INSERT INTO workflows (id, name, status, definition, workspace_id)
  VALUES ('wf_drill_a_late', 'late', 'draft', '{}', 'ws_drill_a');
INSERT INTO org_suspensions (org_id, reason, suspended_by)
  VALUES ('org_drill_a', 'restoring from export', 'drill');
COMMIT;`);
  bLater = snapshot()['org_drill_b'] ?? {};

  started = Date.now();
  importOut = tool('org-import', ['--in', bundle, '--replace']);
  importMs = Date.now() - started;
}, 6 * STEP_MS);

afterAll(() => {
  try {
    run('docker', ['compose', 'down', '-v', '--remove-orphans']);
  } finally {
    if (work !== '') rmSync(work, { recursive: true, force: true });
  }
});

describe('REQ-782: one-org restore drill', () => {
  it('REQ-782: the restored org matches its export row for row', () => {
    expect(importOut).toContain('Imported org org_drill_a (replace,');
    const after = snapshot();
    expect(after['org_drill_a']).toEqual(exported['org_drill_a']);
    expect(exported['org_drill_a']?.['runs']).toMatch(/^2:/);
    expect(psql(`SELECT count(*) FROM workflows WHERE id = 'wf_drill_a_late'`)).toBe('0');
  });

  it('REQ-782: the other org keeps every row, the one written after the export too', () => {
    const after = snapshot();
    expect(after['org_drill_b']).toEqual(bLater);
    expect(bLater['runs']).toMatch(/^3:/);
    const path = process.env['RELAY_DRILL_OUT'];
    if (path !== undefined && path !== '')
      writeFileSync(path, JSON.stringify({ bundleBytes, exportMs, importMs, after }, null, 1));
  });

  it('REQ-782: the restored org stays suspended and its audit trail says what happened', () => {
    expect(psql(`SELECT count(*) FROM org_suspensions WHERE org_id = 'org_drill_a'`)).toBe('1');
    expect(
      psql(`SELECT summary->>'mode' FROM audit_events
             WHERE action = 'org_imported' AND target_id = 'org_drill_a'`),
    ).toBe('replace');
  });

  it('REQ-782: row-level security still holds the api to one workspace after the restore', () => {
    expect(seenAsApi('ws_drill_a')).toEqual({
      organizations: 1,
      workspaces: 1,
      workflows: 1,
      runs: 2,
      approvals: 2,
      secrets: 1,
    });
    expect(seenAsApi('ws_drill_b')).toEqual({
      organizations: 1,
      workspaces: 1,
      workflows: 1,
      runs: 3,
      approvals: 3,
      secrets: 1,
    });
    expect(Object.values(seenAsApi(''))).toEqual([0, 0, 0, 0, 0, 0]);
  });
});
