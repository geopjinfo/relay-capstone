import { parseArgs } from 'node:util';
import { createLocalSecretCipher } from '@relay/clients';
import { SECRET_NAME_PATTERN, SECRET_VALUE_MAX } from '@relay/contract';
import {
  createAuditRepository,
  createDb,
  createPool,
  createSecretRepository,
  createUnitOfWork,
  DEFAULT_WORKSPACE_ID,
  orgOfWorkspace,
} from '@relay/db';
import {
  secretToolValueFromProcess,
  secretsToolKeksFromProcess,
  userToolDatabaseUrlFromProcess,
} from './config.js';
import { createSecretService } from './services/secret-service.js';

// The operator's tool for a secret without a signed-in admin (REQ-509 part three, D-1713):
//   RELAY_SECRET_VALUE=... node dist/secret-put.js --name GITHUB_TOKEN [--workspace ws_<id>] [--if-absent]
// The value comes from RELAY_SECRET_VALUE or the file RELAY_SECRET_VALUE_FILE names, never an
// argument, so it stays out of the process list. --if-absent keeps a secret that has an active
// version, so a deploy can run it on every start. It prints the name and version only, and the
// audit row names the system on the cli channel, as the secrets api would for a person.
// --workspace puts it in another workspace than the default, such as the trial's demo org's on a
// multi-mode stack (REQ-719); the tool refuses one that doesn't exist.

const USAGE =
  'usage: secret-put --name NAME [--workspace ws_<id>] [--if-absent]  (value in RELAY_SECRET_VALUE[_FILE])';
const WORKSPACE_ID = /^ws_[A-Za-z0-9_-]{1,60}$/;

function readArgs(): {
  readonly name: string;
  readonly workspaceId: string;
  readonly ifAbsent: boolean;
} | null {
  try {
    const { values } = parseArgs({
      options: {
        name: { type: 'string' },
        workspace: { type: 'string' },
        'if-absent': { type: 'boolean' },
      },
      strict: true,
    });
    const workspaceId = values.workspace ?? DEFAULT_WORKSPACE_ID;
    if (values.name === undefined || !SECRET_NAME_PATTERN.test(values.name)) return null;
    if (!WORKSPACE_ID.test(workspaceId)) return null;
    return { name: values.name, workspaceId, ifAbsent: values['if-absent'] === true };
  } catch {
    return null;
  }
}

async function run(): Promise<number> {
  const args = readArgs();
  if (args === null) {
    process.stderr.write(
      `secret-put: a valid --name (and --workspace, if given) is required\n${USAGE}\n`,
    );
    return 2;
  }
  const value = secretToolValueFromProcess();
  if (value === null) {
    process.stderr.write(`secret-put: RELAY_SECRET_VALUE is empty\n${USAGE}\n`);
    return 2;
  }
  // The api's own limit on PUT /secrets: a wrong file must not be sealed into every run.
  if (value.length > SECRET_VALUE_MAX) {
    process.stderr.write(
      `secret-put: the value is longer than ${String(SECRET_VALUE_MAX)} characters\n`,
    );
    return 2;
  }
  const keks = secretsToolKeksFromProcess();
  if (!keks.ok) {
    for (const i of keks.issues) process.stderr.write(`secret-put: ${i.path}: ${i.message}\n`);
    return 2;
  }
  const pool = createPool(
    {
      connectionString: userToolDatabaseUrlFromProcess(),
      max: 1,
      applicationName: 'relay-secret-put',
      statementTimeoutMs: 10_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  const db = createDb(pool);
  try {
    const scope = { workspaceId: args.workspaceId };
    if ((await orgOfWorkspace(db, scope.workspaceId)) === null) {
      process.stderr.write(`secret-put: workspace ${scope.workspaceId} does not exist\n`);
      return 1;
    }
    const service = createSecretService({
      uow: createUnitOfWork(db, (ex) => ({
        secrets: createSecretRepository(ex, scope),
        audit: createAuditRepository(ex, scope),
      })),
      cipher: createLocalSecretCipher(keks.keks.current, keks.keks.previous, keks.keks.orgs),
      workspaceId: scope.workspaceId,
    });
    if (args.ifAbsent) {
      const current = await service.get(args.name);
      if (current.ok && current.value.currentVersion !== null) {
        process.stdout.write(
          `Kept ${args.name}: version ${String(current.value.currentVersion)} is active.\n`,
        );
        return 0;
      }
    }
    const added = await service.put(args.name, value, {
      actorType: 'system',
      actorId: null,
      channel: 'cli',
      requestId: null,
      traceId: null,
    });
    if (!added.ok) {
      process.stderr.write(`secret-put: ${added.error.message}\n`);
      return 1;
    }
    process.stdout.write(`Stored ${args.name} version ${String(added.value.version)}.\n`);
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
    process.stderr.write(`secret-put: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
