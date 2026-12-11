import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import {
  createDb,
  createPool,
  createWorkspaceKeyRepository,
  importOrgBundle,
  OrgImportError,
} from '@relay/db';
import { userToolDatabaseUrlFromProcess } from './config.js';

async function run(): Promise<number> {
  const { values } = parseArgs({
    options: { in: { type: 'string' }, replace: { type: 'boolean', default: false } },
    strict: true,
  });
  const input = values.in;
  if (input === undefined) {
    process.stderr.write('org-import: usage: org-import --in <bundle file> [--replace]\n');
    return 2;
  }
  const pool = createPool(
    {
      connectionString: userToolDatabaseUrlFromProcess(),
      max: 1,
      applicationName: 'relay-org-import',
      // A big org loads for minutes in one transaction; the idle guard still ends a hung one.
      statementTimeoutMs: 3_600_000,
      queryTimeoutMs: 3_610_000,
      idleInTransactionTimeoutMs: 60_000,
    },
    { onIdleClientError: () => undefined },
  );
  const db = createDb(pool);
  try {
    if (!(await createWorkspaceKeyRepository(db).seesEveryWorkspace())) {
      process.stderr.write(
        "org-import: this DATABASE_URL's role can't see every workspace; run it with the owner's DATABASE_URL\n",
      );
      return 2;
    }
    const lines = createInterface({ input: createReadStream(input, 'utf8'), crlfDelay: Infinity });
    const result = await importOrgBundle(pool, lines, {
      mode: values.replace ? 'replace' : 'fresh',
      actor: 'org-import',
    });
    process.stdout.write(
      `Imported org ${result.orgId} (${result.mode}, ${String(result.rows)} rows, ${String(result.usersReused)} existing accounts kept). It is suspended: check it, then lift the suspension.\n`,
    );
    return 0;
  } catch (err) {
    if (err instanceof OrgImportError) {
      process.stderr.write(`org-import: ${err.message}\n`);
      return 2;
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
    process.stderr.write(`org-import: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
