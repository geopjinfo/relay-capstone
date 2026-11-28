// The compose `prism-migrate` step: `node dist/migrate-main.js`, then exit.
import { ConfigError, loadPrismConfig } from './config.js';
import { migratePrism } from './migrate.js';

const line = (record: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify({ service: 'prism-migrate', ...record })}\n`);
};

let config: ReturnType<typeof loadPrismConfig>;
try {
  config = loadPrismConfig();
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  process.stderr.write(`${err.message}\n`);
  process.exit(1);
}
try {
  const applied = await migratePrism({
    databaseUrl: config.databaseUrl,
    ...(config.demoKey === undefined ? {} : { demoKey: config.demoKey }),
    log: (msg) => {
      line({ msg });
    },
  });
  line({ msg: 'migrate done', applied, demo_key: config.demoKey !== undefined });
} catch (err) {
  line({ msg: 'migrate failed', err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
}
