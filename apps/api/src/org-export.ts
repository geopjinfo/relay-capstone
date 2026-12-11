import { constants } from 'node:fs';
import { link, lstat, open, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import {
  createDb,
  createPool,
  createWorkspaceKeyRepository,
  exportOrgBundle,
  UnknownOrgExportError,
} from '@relay/db';
import { userToolDatabaseUrlFromProcess } from './config.js';

const codeOf = (err: unknown): unknown =>
  err instanceof Error && 'code' in err ? err.code : undefined;

// lstat, so a dangling link or an unreadable file still counts as there.
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return false;
    throw err;
  }
}

async function run(): Promise<number> {
  const { values } = parseArgs({
    options: { org: { type: 'string' }, out: { type: 'string' } },
    strict: true,
  });
  const org = values.org;
  const out = values.out;
  if (org === undefined || out === undefined) {
    process.stderr.write('org-export: usage: org-export --org <org id> --out <file>\n');
    return 2;
  }
  if (await exists(out)) {
    process.stderr.write('org-export: --out exists; refusing to overwrite\n');
    return 2;
  }
  const partial = `${out}.partial`;
  if (await exists(partial)) {
    process.stderr.write('org-export: partial output exists; remove it before retrying\n');
    return 2;
  }
  const pool = createPool(
    {
      connectionString: userToolDatabaseUrlFromProcess(),
      max: 1,
      applicationName: 'relay-org-export',
      // One FETCH from a big org's steps can sort millions of rows, so a statement gets an hour
      // (and the client a little more); the idle guard still ends a session left hanging.
      statementTimeoutMs: 3_600_000,
      queryTimeoutMs: 3_610_000,
      // Writing a batch to slow storage leaves the snapshot idle between reads.
      idleInTransactionTimeoutMs: 3_600_000,
    },
    { onIdleClientError: () => undefined },
  );
  const db = createDb(pool);
  let file: Awaited<ReturnType<typeof open>> | null = null;
  let created = false;
  try {
    if (!(await createWorkspaceKeyRepository(db).seesEveryWorkspace())) {
      process.stderr.write(
        "org-export: this DATABASE_URL's role can't see every workspace; run it with the owner's DATABASE_URL\n",
      );
      return 2;
    }
    file = await open(partial, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    created = true;
    await exportOrgBundle(pool, org, async (line) => {
      await file?.writeFile(`${line}\n`, 'utf8');
    });
    await file.sync();
    await file.close();
    file = null;
    // From here the bundle is whole, so no failure deletes it. link() fails on an existing
    // name, so a file that appeared at --out mid-export survives.
    created = false;
    try {
      await link(partial, out);
    } catch (err) {
      const why =
        codeOf(err) === 'EEXIST'
          ? '--out appeared during the export'
          : `can't link it to --out (${err instanceof Error ? err.message : String(err)})`;
      process.stderr.write(`org-export: ${why}; the finished bundle is ${partial}\n`);
      return 2;
    }
    await unlink(partial);
    const dir = await open(dirname(out), constants.O_RDONLY);
    await dir.sync().finally(() => dir.close());
    process.stdout.write(`Exported org ${org} to ${out}.\n`);
    return 0;
  } catch (err) {
    if (file !== null) await file.close().catch(() => undefined);
    if (created) await unlink(partial).catch(() => undefined);
    if (err instanceof UnknownOrgExportError) {
      process.stderr.write(`org-export: no org ${org}\n`);
      return 1;
    }
    throw err;
  } finally {
    await db.destroy();
  }
}

run().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`org-export: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
