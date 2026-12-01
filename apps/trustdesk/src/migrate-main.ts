// The compose `trustdesk-migrate` step: `node dist/migrate-main.js`, then exit.
import { ConfigError, loadTrustdeskConfig } from './config.js';
import { DatasetError } from './domain/dataset.js';
import { migrateTrustdesk } from './migrate.js';

const line = (record: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify({ service: 'trustdesk-migrate', ...record })}\n`);
};

let config: ReturnType<typeof loadTrustdeskConfig>;
try {
  config = loadTrustdeskConfig();
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  process.stderr.write(`${err.message}\n`);
  process.exit(1);
}
try {
  const result = await migrateTrustdesk({
    databaseUrl: config.databaseUrl,
    ...(config.dataDir === undefined ? {} : { dataDir: config.dataDir }),
    log: (msg) => {
      line({ msg });
    },
  });
  line({ msg: 'migrate done', applied: result.applied, seeded: result.seeded });
} catch (err) {
  line({
    msg: 'migrate failed',
    err: err instanceof Error ? err.message : String(err),
    ...(err instanceof DatasetError ? { issues: err.issues } : {}),
  });
  process.exit(1);
}
