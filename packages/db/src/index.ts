export { createDb } from './datasource/kysely.js';
export {
  CONNECTION_TIMEOUT_MS,
  createPool,
  QUERY_TIMEOUT_MS,
  type DatabasePoolConfig,
  type PoolHooks,
} from './datasource/pool.js';
export {
  CommitFailedError,
  createUnitOfWork,
  type Outcome,
  type UnitOfWork,
  type UnitOfWorkHooks,
} from './datasource/unit-of-work.js';
export { RepositoryError, sqlState, type RepositoryErrorCode } from './errors.js';
export {
  createJobRepository,
  type ClaimOutcome,
  type JobRepository,
} from './repositories/job-repository.js';
export { createRepositories, type Repositories } from './repositories/repositories.js';
export { migrate, MIGRATIONS_DIR, type MigrateOptions } from './migrate.js';
export type { Database } from './schema/tables.js';
