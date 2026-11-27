// pnpm db:seed: publishes the pack's seed workflows into DATABASE_URL, skipping ids that exist.
import { readFileSync } from 'node:fs';
import { createDb, createPool, createRepositories, createUnitOfWork, loadSeeds } from '@relay/db';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('db:seed: DATABASE_URL is not set');
  process.exit(2);
}
const read = (name) =>
  JSON.parse(readFileSync(new URL(`../pack/data/${name}`, import.meta.url), 'utf8'));
const pool = createPool(
  {
    connectionString: databaseUrl,
    max: 1,
    applicationName: 'relay-seed',
    statementTimeoutMs: 5000,
    idleInTransactionTimeoutMs: 15000,
  },
  { onIdleClientError: (err) => console.error('db:seed: idle client failed', err.message) },
);
try {
  const uow = createUnitOfWork(createDb(pool), createRepositories);
  const result = await loadSeeds(uow, {
    catalog: read('node_catalog.json'),
    seeds: read('seed_workflows.json'),
  });
  console.log(
    `inserted: ${result.inserted.join(', ') || 'none'}; already there: ${result.existing.join(', ') || 'none'}`,
  );
} finally {
  await pool.end();
}
