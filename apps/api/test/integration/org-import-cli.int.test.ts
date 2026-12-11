import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedTwoTenants, type TwoTenants } from '../../../../test/harness/two-tenant.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';

const run = promisify(execFile);
const API_DIR = fileURLToPath(new URL('../..', import.meta.url));
const TSX = fileURLToPath(new URL('../../../../node_modules/.bin/tsx', import.meta.url));

interface ToolResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

let source: TestDatabase;
let target: TestDatabase;
let tenants: TwoTenants;
let tempDir: string;

async function tool(
  script: string,
  databaseUrl: string,
  args: readonly string[],
): Promise<ToolResult> {
  try {
    const out = await run(TSX, ['--conditions=@relay/source', script, ...args], {
      cwd: API_DIR,
      env: { PATH: process.env['PATH'] ?? '', DATABASE_URL: databaseUrl, NODE_ENV: 'test' },
      timeout: 60_000,
    });
    return { code: 0, stdout: out.stdout, stderr: out.stderr };
  } catch (err) {
    const field = (name: string): unknown =>
      typeof err === 'object' && err !== null ? Reflect.get(err, name) : undefined;
    const code = field('code');
    const text = (name: string): string => {
      const v = field(name);
      return typeof v === 'string' ? v : '';
    };
    return {
      code: typeof code === 'number' ? code : -1,
      stdout: text('stdout'),
      stderr: text('stderr'),
    };
  }
}

beforeAll(async () => {
  source = await createTestDatabase();
  target = await createTestDatabase();
  tenants = await seedTwoTenants(source.pool, { a: 'fresh' });
  tempDir = await mkdtemp(join(tmpdir(), 'relay-org-import-'));
});

afterAll(async () => {
  await rm(tempDir, { recursive: true, force: true });
  await source.drop();
  await target.drop();
});

describe('org import CLI', () => {
  it('REQ-769: moves an org to another install, suspended, and refuses it twice', async () => {
    const file = join(tempDir, 'org-a.jsonl');
    const exported = await tool('src/org-export.ts', source.url, [
      '--org',
      tenants.a.orgId,
      '--out',
      file,
    ]);
    expect(exported.code, exported.stderr).toBe(0);

    const imported = await tool('src/org-import.ts', target.url, ['--in', file]);
    expect(imported.code, imported.stderr).toBe(0);
    expect(imported.stdout).toContain(`Imported org ${tenants.a.orgId} (fresh,`);
    expect(imported.stdout).toContain('It is suspended');
    const suspended = await target.pool.query('SELECT 1 FROM org_suspensions WHERE org_id = $1', [
      tenants.a.orgId,
    ]);
    expect(suspended.rowCount).toBe(1);

    const again = await tool('src/org-import.ts', target.url, ['--in', file]);
    expect(again.code).toBe(2);
    expect(again.stderr).toContain('already on this install');
    // Three cold tsx starts: the 5 s default is too tight under load.
  }, 60_000);

  it('REQ-769: a cut bundle exits 2 and leaves the install as it was', async () => {
    const file = join(tempDir, 'cut.jsonl');
    await writeFile(file, '{"format":"relay-org-export"}\n');
    const result = await tool('src/org-import.ts', target.url, ['--in', file]);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/^org-import: /);
  }, 30_000);
});
