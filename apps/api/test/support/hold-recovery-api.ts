import { createLogger } from '../../src/observability/logger.js';
import { readFileSync } from 'node:fs';
import { createDb, createPool } from '@relay/db';
import { loadCatalog } from '@relay/engine';
import { buildApi } from '../../src/app.js';
import { loadApiConfig } from '../../src/config.js';
import { catalogFilesFor } from '../../src/lib/catalog-files.js';
import { wireApi } from '../../src/wiring.js';

const config = loadApiConfig(process.env);
const source = process.env['RECOVERY_TEST_SOURCE'];
const holdAt = process.env['RECOVERY_TEST_PHASE'];
const token = process.env['RELAY_DEMO_TOKEN'];
if (source === undefined || holdAt === undefined || token === undefined)
  throw new Error('recovery drill needs a source and phase');
const logger = createLogger(config.log);
const pool = createPool(config.database, { onIdleClientError: () => undefined });
let linked = false;
const db = createDb(pool, {
  observe: async (query, execute) => {
    const result = await execute();
    let phase: string | undefined;
    if (query.operation === 'SELECT' && query.table === 'workflows') phase = 'before_child';
    if (query.operation === 'INSERT' && query.table === 'runs') phase = 'child';
    if (query.operation === 'INSERT' && query.table === 'run_recoveries') {
      phase = 'link';
      linked = true;
    }
    if (linked && query.operation === 'SELECT' && query.table === null) phase = 'prefix';
    if (query.operation === 'INSERT' && query.table === 'jobs') phase = 'job';
    if (query.operation === 'INSERT' && query.table === 'audit_events') phase = 'audit';
    if (query.operation === 'COMMIT') phase = 'commit';
    if (phase === holdAt) {
      logger.info({ phase }, 'recovery checkpoint held');
      // Hold the API before it can execute the next statement or send the response.
      await new Promise(() => {});
    }
    return result;
  },
});
const catalogJson: unknown = JSON.parse(readFileSync('pack/data/node_catalog.json', 'utf8'));
const app = buildApi(
  config,
  wireApi({
    db,
    catalog: loadCatalog(catalogJson),
    catalogFiles: catalogFilesFor(catalogJson, false),
    stepCeiling: config.stepCeiling,
    logger,
    state: { draining: false },
    flags: { profile: config.profile, flags: [...config.flags] },
  }),
);
await app.listen({ port: 0, host: '127.0.0.1' });
const result = await app.inject({
  method: 'POST',
  url: `/runs/${source}/recover`,
  payload: { confirm: true },
  headers: { authorization: `Bearer ${token}` },
});
logger.info({ status: result.statusCode }, 'unexpected recovery response');
await app.close();
await db.destroy();
