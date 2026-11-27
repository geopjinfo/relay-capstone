export { createDb } from './datasource/kysely.js';
export {
  CONNECTION_TIMEOUT_MS,
  createPool,
  QUERY_TIMEOUT_MS,
  type DatabasePoolConfig,
} from './datasource/pool.js';
export {
  createUnitOfWork,
  type Outcome,
  type UnitOfWork,
  type UnitOfWorkHooks,
} from './datasource/unit-of-work.js';
export { RepositoryError, sqlState, type RepositoryErrorCode } from './errors.js';
export { migrate, MIGRATIONS_DIR, type MigrateOptions } from './migrate.js';
export type { Database } from './schema/tables.js';
