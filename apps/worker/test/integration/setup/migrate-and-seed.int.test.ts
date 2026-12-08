import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '@relay/db';
import { migrateAndSeed } from '../../../src/setup/migrate-and-seed.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

const PACK_DATA = new URL('../../../../../pack/data/', import.meta.url);
const TEMPLATES = new URL('../../../../../templates/', import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith('.sql'))
  .map((f) => f.replace(/\.sql$/, ''))
  .sort();
const seedFile: unknown = JSON.parse(
  readFileSync(new URL('seed_workflows.json', PACK_DATA), 'utf8'),
);
const workflows: unknown =
  typeof seedFile === 'object' && seedFile !== null && 'workflows' in seedFile
    ? seedFile.workflows
    : [];
const SEEDS = (Array.isArray(workflows) ? Array.from<unknown>(workflows) : [])
  .map((w) => (typeof w === 'object' && w !== null && 'id' in w ? String(w.id) : ''))
  .sort();

let db: TestDatabase;
const run = () =>
  migrateAndSeed({ databaseUrl: db.url, packDataDir: PACK_DATA, log: () => undefined });

beforeAll(async () => {
  db = await createTestDatabase({ empty: true });
});
afterAll(async () => {
  await db.drop();
});

describe('migrate and seed', () => {
  it('REQ-067: an empty database gets every migration, then the pack seeds published', async () => {
    const first = await run();
    expect(SEEDS.length).toBeGreaterThan(0);
    expect(first.applied).toEqual(MIGRATIONS);
    expect([...first.inserted].sort()).toEqual(SEEDS);
    expect(first.existing).toEqual([]);
    const rows = await db.pool.query<{ id: string; status: string }>(
      'SELECT id, status FROM workflows ORDER BY id',
    );
    expect(rows.rows).toEqual(SEEDS.map((id) => ({ id, status: 'published' })));
  });

  it('REQ-067: running it again applies nothing and leaves an edited seed as it is', async () => {
    await db.pool.query(
      `UPDATE workflows SET name = 'Edited', status = 'draft', published_version = NULL WHERE id = $1`,
      [SEEDS[0]],
    );
    const second = await run();
    expect(second.applied).toEqual([]);
    expect(second.inserted).toEqual([]);
    expect([...second.existing].sort()).toEqual(SEEDS);
    const row = await db.pool.query<{ name: string }>('SELECT name FROM workflows WHERE id = $1', [
      SEEDS[0],
    ]);
    expect(row.rows[0]?.name).toBe('Edited');
  });

  it('REQ-276: with seeding off, migrations run and no demo workflow is published', async () => {
    const fresh = await createTestDatabase({ empty: true });
    try {
      const lines: string[] = [];
      const res = await migrateAndSeed({
        databaseUrl: fresh.url,
        packDataDir: PACK_DATA,
        log: (m) => lines.push(m),
        seed: false,
      });
      expect(res.applied).toEqual(MIGRATIONS);
      expect(res.inserted).toEqual([]);
      expect(lines).toContain('demo seeds skipped (production without RELAY_SEED_DEMO=true)');
      const n = await fresh.pool.query<{ n: string }>('SELECT count(*) AS n FROM workflows');
      expect(Number(n.rows[0]?.n)).toBe(0);
    } finally {
      await fresh.drop();
    }
  });

  it('REQ-509: with the showcase on, the showcase templates are published next to the pack seeds', async () => {
    const fresh = await createTestDatabase({ empty: true });
    try {
      const seedOnce = () =>
        migrateAndSeed({
          databaseUrl: fresh.url,
          packDataDir: PACK_DATA,
          log: () => undefined,
          showcase: true,
          templatesDir: TEMPLATES,
        });
      const first = await seedOnce();
      expect([...first.inserted].sort()).toEqual(
        [...SEEDS, 'wf_incident_rollback', 'wf_refund_once', 'wf_triage_guarded'].sort(),
      );
      const rows = await fresh.pool.query<{ id: string; status: string; secret: string }>(
        `SELECT id, status, definition->'trigger'->>'secret' AS secret FROM workflows
          WHERE id IN ('wf_incident_rollback', 'wf_refund_once', 'wf_triage_guarded') ORDER BY id`,
      );
      expect(rows.rows.map((r) => [r.id, r.status])).toEqual([
        ['wf_incident_rollback', 'published'],
        ['wf_refund_once', 'published'],
        ['wf_triage_guarded', 'published'],
      ]);
      // A fresh random secret, never the template's redacted placeholder.
      for (const r of rows.rows) expect(r.secret).toMatch(/^whsec_/);
      const again = await seedOnce();
      expect(again.inserted).toEqual([]);
      expect(again.existing).toEqual(
        expect.arrayContaining(['wf_incident_rollback', 'wf_refund_once', 'wf_triage_guarded']),
      );
    } finally {
      await fresh.drop();
    }
  });

  it('REQ-067: a database it cannot reach fails the step', async () => {
    const url = new URL(db.url);
    url.pathname = '/relay_missing_database';
    await expect(
      migrateAndSeed({ databaseUrl: url.toString(), packDataDir: PACK_DATA, log: () => undefined }),
    ).rejects.toThrow();
  });

  it('REQ-067: the migrate entrypoint exits 1 on a bad or unreachable DATABASE_URL, 0 when done', () => {
    const entry = fileURLToPath(new URL('../../../src/migrate.ts', import.meta.url));
    const runEntry = (databaseUrl: string | undefined) =>
      spawnSync(process.execPath, ['--conditions=@relay/source', '--import', 'tsx', entry], {
        env: {
          PATH: process.env.PATH ?? '',
          ...(databaseUrl === undefined ? {} : { DATABASE_URL: databaseUrl }),
        },
        encoding: 'utf8',
        timeout: 30_000,
      });
    const missing = runEntry(undefined);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('DATABASE_URL');
    const url = new URL(db.url);
    url.pathname = '/relay_missing_database';
    const unreachable = runEntry(url.toString());
    expect(unreachable.status).toBe(1);
    expect(unreachable.stdout).toContain('migrate failed');
    // The URL's userinfo never reaches the log, whatever the password happens to be.
    expect(`${unreachable.stdout}${unreachable.stderr}`).not.toContain(
      `${url.username}:${url.password}@`,
    );
    expect(runEntry(db.url).status).toBe(0);
    // Three cold tsx boots in a row; the default 5 s is less than they take on a loaded runner.
  }, 90_000);
});
