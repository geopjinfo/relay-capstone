import { parseArgs } from 'node:util';
import {
  createApiKeyRepository,
  createAuditRepository,
  createDb,
  createPool,
  createUnitOfWork,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { keyToolNodeEnvFromProcess, userToolDatabaseUrlFromProcess } from './config.js';
import { apiKeyEnvFor } from './lib/api-key.js';
import { KEY_CREATE_USAGE, parseKeyCreateArgs } from './lib/key-create-args.js';
import { createApiKeyService } from './services/api-key-service.js';

// The operator's tool for an API key without the demo token (REQ-276, RUNBOOK "API keys"):
//   node dist/key-create.js --name deploy --scope workflows:read,runs:read,runs:write [--expires-in-days 90]
// Production turns the demo token off by default, so a deploy with no sign-in on needs a way to
// make its first key. Run it with the owner's DATABASE_URL, as user-create. The key is printed
// once, to stdout; the audit row names the system on the cli channel, never the key.

async function run(): Promise<number> {
  const { values } = parseArgs({
    options: {
      name: { type: 'string' },
      scope: { type: 'string', multiple: true },
      'expires-in-days': { type: 'string' },
    },
    strict: true,
  });
  const parsed = parseKeyCreateArgs(values);
  if (!parsed.ok) {
    process.stderr.write(`key-create: ${parsed.error}\n${KEY_CREATE_USAGE}\n`);
    return 2;
  }
  const pool = createPool(
    {
      connectionString: userToolDatabaseUrlFromProcess(),
      max: 1,
      applicationName: 'relay-key-create',
      statementTimeoutMs: 10_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  const db = createDb(pool);
  try {
    const service = createApiKeyService({
      uow: createUnitOfWork(db, (ex) => ({
        apiKeys: createApiKeyRepository(ex, DEFAULT_SCOPE),
        audit: createAuditRepository(ex, { workspaceId: DEFAULT_WORKSPACE_ID }),
      })),
      // The prefix the api will accept: rly_live_ under NODE_ENV=production, as the images run.
      env: apiKeyEnvFor(keyToolNodeEnvFromProcess()),
    });
    const { name, scopes, expiresInDays } = parsed.args;
    const made = await service.create(
      {
        name,
        scopes,
        expiresAt:
          expiresInDays === null ? null : new Date(Date.now() + expiresInDays * 86_400_000),
      },
      { actorType: 'system', actorId: null, channel: 'cli', requestId: null, traceId: null },
    );
    if (!made.ok) {
      process.stderr.write(`key-create: ${made.error.message}\n`);
      return 1;
    }
    process.stdout.write(
      [
        `Created ${made.value.record.id} (${scopes.join(', ')}).`,
        'Store this key now; it is not shown again:',
        `  ${made.value.key}`,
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
    process.stderr.write(`key-create: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
