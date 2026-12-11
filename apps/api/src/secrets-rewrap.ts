import { parseArgs } from 'node:util';
import { createLocalKekSealer, createLocalSecretCipher } from '@relay/clients';
import {
  createAuditRepository,
  createDb,
  createPool,
  createUnitOfWork,
  createUserRepository,
  createWorkspaceKeyRepository,
} from '@relay/db';
import {
  secretsToolKeksFromProcess,
  toolSealsTotpFromProcess,
  userToolDatabaseUrlFromProcess,
} from './config.js';
import { createTotpVault } from './lib/totp-vault.js';
import { rewrapWorkspaceKeys } from './services/secret-rewrap-service.js';
import { resealTotpSecrets } from './services/totp-reseal-service.js';

// The operator's tool for the last step of a KEK rotation (REQ-223, RUNBOOK "Secrets KEK
// rotation"): with the new KEK in RELAY_SECRETS_KEK and the old one in RELAY_SECRETS_KEK_PREVIOUS,
//   node dist/secrets-rewrap.js [--org <org id>]
// rewraps every workspace key under the new KEK (each org with its own KEK under that one; with
// --org, only that org's keys), and seals every local user's TOTP secret under
// it (raw ones included, REQ-276). Run it with the owner's DATABASE_URL: the
// api's role sees one workspace. It prints counts only; no key ever reaches the output.

async function run(): Promise<number> {
  // --org <id> rotates one org: only its keys move, to its own KEK or the install's (REQ-763).
  const { values } = parseArgs({ options: { org: { type: 'string' } }, strict: true });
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
    if (
      values.org !== undefined &&
      !(await createWorkspaceKeyRepository(db).orgExists(values.org))
    ) {
      process.stderr.write(`secrets-rewrap: there is no org ${values.org}\n`);
      return 2;
    }
    const report = await rewrapWorkspaceKeys({
      uow: createUnitOfWork(db, (ex) => ({
        workspaceKeys: createWorkspaceKeyRepository(ex),
        auditIn: (workspaceId: string) => createAuditRepository(ex, { workspaceId }),
      })),
      cipher: createLocalSecretCipher(keks.keks.current, keks.keks.previous, keks.keks.orgs),
      orgsWithKek: [...(keks.keks.orgs?.keys() ?? [])],
      ...(values.org === undefined ? {} : { orgId: values.org }),
    });
    process.stdout.write(`Rewrapped ${String(report.rewrapped)} workspace key(s).\n`);
    const sealer = createLocalKekSealer(keks.keks.current, keks.keks.previous);
    // Without RELAY_SECRETS the api couldn't open a sealed secret, so none is sealed then.
    const totp =
      toolSealsTotpFromProcess() && values.org === undefined
        ? await resealTotpSecrets({
            uow: createUnitOfWork(db, (ex) => ({ users: createUserRepository(ex) })),
            vault: createTotpVault(sealer),
            currentKekId: sealer.currentKekId,
          })
        : null;
    process.stdout.write(
      totp === null
        ? values.org === undefined
          ? 'TOTP secrets left as they are: RELAY_SECRETS is not on.\n'
          : 'TOTP secrets left as they are: they are under the install KEK, not an org one.\n'
        : `Sealed ${String(totp.sealed)} raw and moved ${String(totp.resealed)} sealed TOTP secret(s) to the current KEK.\n`,
    );
    if (totp !== null && totp.failed.length > 0) {
      process.stderr.write(
        `secrets-rewrap: ${String(totp.failed.length)} TOTP secret(s) did not open under any configured KEK: ${totp.failed.map((f) => `${f.userId} (${f.kind})`).join(', ')}\n`,
      );
    }
    if (totp !== null && totp.remaining > 0) {
      process.stderr.write(
        `secrets-rewrap: ${String(totp.remaining)} TOTP secret(s) changed during the run; run it again\n`,
      );
    }
    if (report.failed.length > 0) {
      process.stderr.write(
        `secrets-rewrap: ${String(report.failed.length)} key(s) did not unwrap under any configured KEK: ${report.failed.join(', ')}\n`,
      );
    }
    if (report.remaining > 0) {
      process.stderr.write(
        `secrets-rewrap: ${String(report.remaining)} key(s) are still under an old KEK (another rewrap held them); run it again before retiring the previous KEK\n`,
      );
    }
    // Every problem is printed before the exit code says there was one.
    return [
      totp?.failed.length ?? 0,
      totp?.remaining ?? 0,
      report.failed.length,
      report.remaining,
    ].some((n) => n > 0)
      ? 1
      : 0;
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
