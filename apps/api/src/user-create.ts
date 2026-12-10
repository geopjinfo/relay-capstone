import { parseArgs } from 'node:util';
import {
  createDb,
  createPool,
  createAuditRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
  orgOfWorkspace,
} from '@relay/db';
import { WORKSPACE_ROLES, type WorkspaceRole } from '@relay/contract';
import { createLocalKekSealer } from '@relay/clients';
import { userToolDatabaseUrlFromProcess, userToolKeksFromProcess } from './config.js';
import { createTotpVault } from './lib/totp-vault.js';
import { createArgon2Hasher } from './lib/password.js';
import { createUserAdminService } from './services/user-admin-service.js';

// The operator's tool for a local user (REQ-211, RUNBOOK "Local login"):
//   printf '%s\n' "$PASSWORD" | node dist/user-create.js --email ops@example.com [--name Ops] [--org-role owner] [--role owner]
// or, for a user who signs in only through the OIDC provider (no password, no TOTP):
//   node dist/user-create.js --sso-only --email ops@example.com
// Add --no-workspace to provision an SSO invitee without granting workspace access.
// The password comes on stdin, so it is never in argv or shell history. Run it with the
// owner's DATABASE_URL: the api's own role can't create users. The TOTP enrolment link is
// printed once, to stdout; nothing else prints a secret. `--role` is the user's role in the
// workspace (REQ-213), viewer unless given; `user-access` changes it later. `--org` and
// `--workspace` place the user in an org other than the default one, such as the trial's demo
// org on a multi-mode stack (REQ-719); they go together, and the tool refuses a workspace that
// doesn't exist or belongs to another org before it writes anything.

const USAGE =
  'usage: user-create --email <address> [--name <display name>] [--org org_<id> --workspace ws_<id>] [--org-role owner|admin|member] [--role owner|admin|editor|approver|viewer] [< password]\n' +
  '       user-create --sso-only --email <address> [--name <display name>] [--org org_<id> --workspace ws_<id>] [--org-role owner|admin|member] [--role owner|admin|editor|approver|viewer | --no-workspace]';
const ORG_ID = /^org_[A-Za-z0-9_-]{1,60}$/;
const WORKSPACE_ID = /^ws_[A-Za-z0-9_-]{1,60}$/;
const ORG_ROLES = ['owner', 'admin', 'member'] as const;
const isOrgRole = (v: string): v is (typeof ORG_ROLES)[number] => ORG_ROLES.some((r) => r === v);
const isWorkspaceRole = (v: string): v is WorkspaceRole => WORKSPACE_ROLES.some((r) => r === v);

async function readStdinLine(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    if (Buffer.concat(chunks).length > 4_096) break;
  }
  return Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0] ?? '';
}

async function run(): Promise<number> {
  const { values } = parseArgs({
    options: {
      email: { type: 'string' },
      name: { type: 'string' },
      'org-role': { type: 'string', default: 'member' },
      role: { type: 'string' },
      'sso-only': { type: 'boolean', default: false },
      'no-workspace': { type: 'boolean', default: false },
      org: { type: 'string' },
      workspace: { type: 'string' },
    },
    strict: true,
  });
  const role = values['org-role'];
  const workspaceRole = values.role ?? 'viewer';
  const ssoOnly = values['sso-only'];
  const noWorkspace = values['no-workspace'];
  const orgId = values.org ?? DEFAULT_ORG_ID;
  const workspaceId = values.workspace ?? DEFAULT_WORKSPACE_ID;
  if (
    values.email === undefined ||
    // Both or neither: a workspace of the default org with another org's membership is a typo.
    (values.org === undefined) !== (values.workspace === undefined) ||
    !ORG_ID.test(orgId) ||
    !WORKSPACE_ID.test(workspaceId) ||
    !isOrgRole(role) ||
    !isWorkspaceRole(workspaceRole) ||
    (noWorkspace && (!ssoOnly || values.role !== undefined))
  ) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  // With the secrets KEK in the env, as the api's, the TOTP secret is stored sealed (REQ-276).
  const keks = userToolKeksFromProcess();
  if (keks !== null && !keks.ok) {
    for (const i of keks.issues) process.stderr.write(`user-create: ${i.path}: ${i.message}\n`);
    return 2;
  }
  const password = ssoOnly ? '' : await readStdinLine();
  const pool = createPool(
    {
      connectionString: userToolDatabaseUrlFromProcess(),
      max: 1,
      applicationName: 'relay-user-create',
      statementTimeoutMs: 10_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  const db = createDb(pool);
  try {
    if (values.workspace !== undefined) {
      const holder = await orgOfWorkspace(db, workspaceId);
      if (holder === null) {
        process.stderr.write(`user-create: workspace ${workspaceId} does not exist\n`);
        return 1;
      }
      if (holder !== orgId) {
        process.stderr.write(
          `user-create: workspace ${workspaceId} belongs to ${holder}, not ${orgId}\n`,
        );
        return 1;
      }
    }
    const service = createUserAdminService({
      // Record operator provisioning in the workspace the user joins.
      uow: createUnitOfWork(db, (ex) => ({
        users: createUserRepository(ex),
        audit: createAuditRepository(ex, { workspaceId }),
      })),
      hasher: createArgon2Hasher(),
      totp: createTotpVault(
        keks === null ? null : createLocalKekSealer(keks.keks.current, keks.keks.previous),
      ),
    });
    const user = {
      email: values.email,
      displayName: values.name ?? null,
      orgId,
      orgRole: role,
      workspaceId,
      workspaceRole,
    };
    if (ssoOnly) {
      const made = await service.createSsoOnly({
        ...user,
        workspaceRole: noWorkspace ? null : workspaceRole,
      });
      if (!made.ok) {
        process.stderr.write(`user-create: ${made.error.message}\n`);
        return 1;
      }
      process.stdout.write(
        `Created ${made.value.userId}. They sign in through the OIDC provider with that email.\n`,
      );
      return 0;
    }
    const res = await service.create({ ...user, password });
    if (!res.ok) {
      process.stderr.write(`user-create: ${res.error.message}\n`);
      return 1;
    }
    process.stdout.write(
      [
        `Created ${res.value.userId}.`,
        'Add this to an authenticator app now; it is not shown again:',
        `  ${res.value.otpauthUri}`,
        `  secret: ${res.value.totpSecretBase32}`,
        '',
      ].join('\n'),
    );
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
    process.stderr.write(`user-create: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
