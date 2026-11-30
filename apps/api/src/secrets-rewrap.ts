import { createLocalSecretCipher } from '@relay/clients';
import {
  createAuditRepository,
  createDb,
  createPool,
  createUnitOfWork,
  createWorkspaceKeyRepository,
} from '@relay/db';
import { secretsToolKeksFromProcess, userToolDatabaseUrlFromProcess } from './config.js';
import { rewrapWorkspaceKeys } from './services/secret-rewrap-service.js';

// The operator's tool for the last step of a KEK rotation (REQ-223, RUNBOOK "Secrets KEK
// rotation"): with the new KEK in RELAY_SECRETS_KEK and the old one in RELAY_SECRETS_KEK_PREVIOUS,
//   node dist/secrets-rewrap.js
// rewraps every workspace key under the new KEK. Run it with the owner's DATABASE_URL: the
// api's role sees one workspace. It prints counts only; no key ever reaches the output.

async function run(): Promise<number> {
  const keks = secretsToolKeksFromProcess();
  if (!keks.ok) {
    for (const i of keks.issues) process.stderr.write(`secrets-rewrap: ${i.path}: ${i.message}\n`);
    return 2;
  }
  const pool = createPool(
    {
      connectionString: userToolDatabaseUrlFromProcess(),
      max: 1,
      applicationName: 'relay-secrets-rewrap',
      statementTimeoutMs: 10_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  const db = createDb(pool);
  try {
    if (!(await createWorkspaceKeyRepository(db).seesEveryWorkspace())) {
      process.stderr.write(
        "secrets-rewrap: this DATABASE_URL's role can't see every workspace's key (row-level security); run it with the owner's DATABASE_URL\n",
      );
      return 2;
    }
    const report = await rewrapWorkspaceKeys({
      uow: createUnitOfWork(db, (ex) => ({
        workspaceKeys: createWorkspaceKeyRepository(ex),
        auditIn: (workspaceId: string) => createAuditRepository(ex, { workspaceId }),
      })),
      cipher: createLocalSecretCipher(keks.keks.current, keks.keks.previous),
    });
    process.stdout.write(`Rewrapped ${String(report.rewrapped)} workspace key(s).\n`);
    if (report.failed.length > 0) {
      process.stderr.write(
        `secrets-rewrap: ${String(report.failed.length)} key(s) did not unwrap under any configured KEK: ${report.failed.join(', ')}\n`,
      );
      return 1;
    }
    if (report.remaining > 0) {
      process.stderr.write(
        `secrets-rewrap: ${String(report.remaining)} key(s) are still under an old KEK (another rewrap held them); run it again before retiring the previous KEK\n`,
      );
      return 1;
    }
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
    process.stderr.write(`secrets-rewrap: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
