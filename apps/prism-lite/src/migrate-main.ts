// The compose `prism-migrate` step: `node dist/migrate-main.js`, then exit.
import { ConfigError, loadPrismConfig } from './config.js';
import { loadPackData, PackDataError, type PackData } from './domain/pack-data.js';
import { migrateAndSeed } from './migrate.js';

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
// The pack is checked before the database is touched, so a bad file changes nothing.
let pack: PackData | undefined;
if (config.packDir !== undefined) {
  try {
    pack = await loadPackData(config.packDir);
  } catch (err) {
    if (!(err instanceof PackDataError)) throw err;
    line({ msg: 'pack invalid', problems: err.problems });
    process.exit(1);
  }
}
try {
  const result = await migrateAndSeed({
    databaseUrl: config.databaseUrl,
    ...(config.profile === undefined ? {} : { profile: config.profile }),
    ...(config.demoKey === undefined ? {} : { demoKey: config.demoKey }),
    ...(config.byok === undefined
      ? {}
      : {
          byokKey: {
            key: config.byok.key,
            rpmLimit: config.byok.rpmLimit,
            monthlyBudgetMicros: config.byok.monthlyBudgetMicros,
          },
        }),
    ...(pack === undefined ? {} : { pack }),
    log: (msg) => {
      line({ msg });
    },
  });
  line({
    msg: 'migrate done',
    applied: result.applied,
    demo_key: config.demoKey !== undefined,
    byok_key: config.byok !== undefined,
    pack: result.pack ?? null,
  });
} catch (err) {
  line({ msg: 'migrate failed', err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
}
