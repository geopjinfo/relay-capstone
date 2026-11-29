import { parseArgs } from 'node:util';
import {
  createDb,
  createPool,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
} from '@relay/db';
import { userToolDatabaseUrlFromProcess } from './config.js';
import { createArgon2Hasher } from './lib/password.js';
import { createUserAdminService } from './services/user-admin-service.js';

// The operator's tool for a local user (REQ-211, RUNBOOK "Local login"):
//   printf '%s\n' "$PASSWORD" | node dist/user-create.js --email ops@example.com [--name Ops] [--org-role owner]
// The password comes on stdin, so it is never in argv or shell history. Run it with the
// owner's DATABASE_URL: the api's own role can't create users. The TOTP enrolment link is
// printed once, to stdout; nothing else prints a secret.

const USAGE =
  'usage: user-create --email <address> [--name <display name>] [--org-role owner|admin|member] < password';
const ORG_ROLES = ['owner', 'admin', 'member'] as const;
const isOrgRole = (v: string): v is (typeof ORG_ROLES)[number] => ORG_ROLES.some((r) => r === v);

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
    },
    strict: true,
  });
  const role = values['org-role'];
  if (values.email === undefined || !isOrgRole(role)) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const password = await readStdinLine();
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
    const service = createUserAdminService({
      uow: createUnitOfWork(db, (ex) => ({ users: createUserRepository(ex) })),
      hasher: createArgon2Hasher(),
    });
    const res = await service.create({
      email: values.email,
      displayName: values.name ?? null,
      password,
      orgId: DEFAULT_ORG_ID,
      orgRole: role,
    });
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
