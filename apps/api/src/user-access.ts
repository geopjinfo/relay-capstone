import { parseArgs } from 'node:util';
import {
  createAccessRepository,
  createDb,
  createPool,
  createAuditRepository,
  createMembersRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_SCOPE,
} from '@relay/db';
import { userToolDatabaseUrlFromProcess } from './config.js';
import { parseAccessCommand } from './lib/access-command.js';
import { createAccessAdminService } from './services/access-admin-service.js';

// The operator's tool for roles and grants (REQ-213, RUNBOOK "Roles and grants"):
//   node dist/user-access.js --email ops@example.com --role editor          set the workspace role
//   node dist/user-access.js --email ops@example.com --remove               remove from the workspace
//   node dist/user-access.js --email ops@example.com --workflow wf_x --grant approver
//   node dist/user-access.js --email ops@example.com --workflow wf_x --revoke
// Run it with the owner's DATABASE_URL: the api's own role can only read roles. A change
// applies to the user's next request; sessions stay signed in.

const USAGE = [
  'usage: user-access --email <address> --role owner|admin|editor|approver|viewer',
  '       user-access --email <address> --remove',
  '       user-access --email <address> --workflow <id> --grant editor|approver',
  '       user-access --email <address> --workflow <id> --revoke',
].join('\n');

async function run(): Promise<number> {
  const { values } = parseArgs({
    options: {
      email: { type: 'string' },
      role: { type: 'string' },
      remove: { type: 'boolean' },
      workflow: { type: 'string' },
      grant: { type: 'string' },
      revoke: { type: 'boolean' },
    },
    strict: true,
  });
  const command = parseAccessCommand(values);
  if (values.email === undefined || command === null) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const email = values.email;
  const pool = createPool(
    {
      connectionString: userToolDatabaseUrlFromProcess(),
      max: 1,
      applicationName: 'relay-user-access',
      statementTimeoutMs: 10_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  const db = createDb(pool);
  // One workspace for every repository: a removal and its invitation revoke must match.
  const scope = DEFAULT_SCOPE;
  try {
    const service = createAccessAdminService({
      uow: createUnitOfWork(db, (ex) => ({
        users: createUserRepository(ex),
        access: createAccessRepository(ex, scope),
        members: createMembersRepository(ex, scope),
        audit: createAuditRepository(ex, scope),
      })),
    });
    const res =
      command.kind === 'role'
        ? await service.setRole(email, command.role)
        : command.kind === 'remove'
          ? await service.remove(email)
          : command.kind === 'grant'
            ? await service.grant(email, command.workflowId, command.role)
            : await service.revoke(email, command.workflowId);
    if (!res.ok) {
      process.stderr.write(`user-access: ${res.error.message}\n`);
      return 1;
    }
    const what =
      command.kind === 'role'
        ? `is now ${command.role} in the workspace`
        : command.kind === 'remove'
          ? 'is no longer a member of the workspace'
          : command.kind === 'grant'
            ? `is now ${command.role} on ${command.workflowId}`
            : `no longer has a grant on ${command.workflowId}`;
    process.stdout.write(`${res.value.userId} ${what}.\n`);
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
    process.stderr.write(`user-access: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
