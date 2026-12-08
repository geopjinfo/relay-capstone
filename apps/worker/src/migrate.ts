// The compose `migrate` service: `node dist/migrate.js`, then exit (REQ-067).
import {
  ConfigError,
  loadMigrateConfigFromProcess,
  loadShowcaseConfigFromProcess,
} from './config.js';
import { migrateAndSeed } from './setup/migrate-and-seed.js';

// Same depth from src/ and dist/, like the catalog path in main.ts.
const PACK_DATA = new URL('../../../pack/data/', import.meta.url);
const TEMPLATES = new URL('../../../templates/', import.meta.url);

const line = (record: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify({ service: 'relay-migrate', ...record })}\n`);
};

let databaseUrl: string;
let seed: boolean;
let showcase: boolean;
let demoGithubUrl: string | undefined;
try {
  ({ databaseUrl, seed, showcase } = loadMigrateConfigFromProcess());
  if (showcase) demoGithubUrl = loadShowcaseConfigFromProcess().githubUrl;
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  process.stderr.write(`${err.message}\n`);
  process.exit(1);
}
try {
  const result = await migrateAndSeed({
    databaseUrl,
    seed,
    showcase,
    templatesDir: TEMPLATES,
    ...(demoGithubUrl === undefined ? {} : { demoGithubUrl }),
    packDataDir: PACK_DATA,
    log: (msg) => {
      line({ msg });
    },
  });
  line({ msg: 'migrate done', ...result });
} catch (err) {
  // Exit 1 so compose never starts the api or worker on a half-migrated schema.
  line({ msg: 'migrate failed', err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
}
