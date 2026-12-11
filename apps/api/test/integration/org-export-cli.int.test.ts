import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyOrgBundle } from '@relay/db';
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

let db: TestDatabase;
let tenants: TwoTenants;
let tempDir: string;

async function orgExport(databaseUrl: string, args: readonly string[]): Promise<ToolResult> {
  try {
    const out = await run(TSX, ['--conditions=@relay/source', 'src/org-export.ts', ...args], {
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
  db = await createTestDatabase();
  tenants = await seedTwoTenants(db.pool, { a: 'fresh' });
  tempDir = await mkdtemp(join(tmpdir(), 'relay-org-export-'));
});

afterAll(async () => {
  await rm(tempDir, { recursive: true, force: true });
  await db.drop();
});

describe('org export CLI', () => {
  it('REQ-769: writes a bundle file and refuses to overwrite an existing output', async () => {
    const out = join(tempDir, 'org-a.jsonl');
    const ok = await orgExport(db.url, ['--org', tenants.a.orgId, '--out', out]);
    expect(ok.code, ok.stderr).toBe(0);
    expect(ok.stdout).toContain(`Exported org ${tenants.a.orgId}`);
    const bundle = await readFile(out, 'utf8');
    expect(() => verifyOrgBundle(bundle)).not.toThrow();
    // Member emails and sealed secrets: the owner reads it, nobody else.
    expect((await stat(out)).mode & 0o777).toBe(0o600);
    await expect(stat(`${out}.partial`)).rejects.toThrow();

    const refused = await orgExport(db.url, ['--org', tenants.a.orgId, '--out', out]);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain('refusing to overwrite');
    // Two cold tsx starts: the 5 s default is too tight under load.
  }, 30_000);

  it('REQ-769: refuses a non-owner database role with usage exit code', async () => {
    const login = `relay_export_${randomBytes(5).toString('hex')}`;
    const password = randomBytes(16).toString('hex');
    await db.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`);
    const url = new URL(db.url);
    url.username = login;
    url.password = password;
    const out = join(tempDir, 'non-owner.jsonl');
    const result = await orgExport(url.toString(), ['--org', tenants.a.orgId, '--out', out]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("owner's DATABASE_URL");
    await expect(stat(out)).rejects.toThrow();
  }, 30_000);

  it('REQ-769: refuses to start over a partial file another run left', async () => {
    const out = join(tempDir, 'crashed.jsonl');
    await writeFile(`${out}.partial`, 'half a bundle\n');
    const result = await orgExport(db.url, ['--org', tenants.a.orgId, '--out', out]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('partial output exists');
    expect(await readFile(`${out}.partial`, 'utf8')).toBe('half a bundle\n');
    await expect(stat(out)).rejects.toThrow();
  }, 30_000);

  it('REQ-769: reports an unknown org and leaves no output file', async () => {
    const out = join(tempDir, 'missing.jsonl');
    const result = await orgExport(db.url, ['--org', 'org_missing', '--out', out]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('no org org_missing');
    await expect(stat(out)).rejects.toThrow();
    await expect(stat(`${out}.partial`)).rejects.toThrow();
  }, 30_000);
});
