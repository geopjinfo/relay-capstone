import { parseArgs } from 'node:util';
import {
  createAuditRepository,
  createDb,
  createPool,
  createUnitOfWork,
  createWorkspaceKeyRepository,
  DEFAULT_ORG_ID,
} from '@relay/db';
import { userToolDatabaseUrlFromProcess } from './config.js';
import { shredOrgKeys } from './services/key-shred-service.js';

// The operator's crypto-shred for an org being deleted (REQ-763, RUNBOOK "Crypto-shred an org"):
//   node dist/secrets-shred.js --org <org id> --confirm <org id>
// destroys every data key of the org's workspaces, so nothing sealed under them opens again,
// backups included. It can't be undone. Run it with the owner's DATABASE_URL.

async function run(): Promise<number> {
  const { values } = parseArgs({
    options: { org: { type: 'string' }, confirm: { type: 'string' } },
    strict: true,
  });
  const org = values.org;
  if (org === undefined || values.confirm !== org) {
    process.stderr.write(
      'secrets-shred: name the org twice, --org <id> --confirm <id>; shredding cannot be undone\n',
    );
    return 2;
  }
  if (org === DEFAULT_ORG_ID) {
    process.stderr.write("secrets-shred: the install's own org is never shredded\n");
    return 2;
  }
  const pool = createPool(
    {
      connectionString: userToolDatabaseUrlFromProcess(),
      max: 1,
      applicationName: 'relay-secrets-shred',
      statementTimeoutMs: 10_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  const db = createDb(pool);
  try {
    if (!(await createWorkspaceKeyRepository(db).seesEveryWorkspace())) {
      process.stderr.write(
        "secrets-shred: this DATABASE_URL's role can't see every workspace's key; run it with the owner's DATABASE_URL\n",
      );
      return 2;
    }
    const shredded = await shredOrgKeys({
      uow: createUnitOfWork(db, (ex) => ({
        workspaceKeys: createWorkspaceKeyRepository(ex),
        auditIn: (workspaceId: string) => createAuditRepository(ex, { workspaceId }),
      })),
      orgId: org,
    });
    process.stdout.write(`Shredded the data key of ${String(shredded.length)} workspace(s).\n`);
    return 0;
  } finally {
    await db.destroy();
  }
}

run().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`secrets-shred: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
