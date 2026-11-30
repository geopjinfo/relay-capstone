import pg from 'pg';

/** Every pool is built from config, never from driver defaults (CODING_STANDARDS §9). */
export interface DatabasePoolConfig {
  readonly connectionString: string;
  readonly max: number;
  /** `relay-api` or `relay-worker:<worker id>`, shown in pg_stat_activity. */
  readonly applicationName: string;
  readonly statementTimeoutMs: number;
  readonly idleInTransactionTimeoutMs: number;
  /** The api's pool only, so a long wait on a job row lock becomes 503 database_busy. */
  readonly lockTimeoutMs?: number;
  /** Defaults to QUERY_TIMEOUT_MS; tests shorten it. */
  readonly queryTimeoutMs?: number;
  /** Defaults to CONNECTION_TIMEOUT_MS; tests shorten it. */
  readonly connectionTimeoutMs?: number;
}

/** Client side, just above statement_timeout: a paused server can't fire its own (SAD 13.1.2). */
export const QUERY_TIMEOUT_MS = 6_000;
/** Bounds both connecting and waiting for a free pool connection. */
export const CONNECTION_TIMEOUT_MS = 2_000;

export interface PoolHooks {
  /** An idle client lost its connection (e.g. a server restart); pg drops it from the pool. */
  readonly onIdleClientError: (err: Error) => void;
}

export function createPool(config: DatabasePoolConfig, hooks: PoolHooks): pg.Pool {
  const pool = new pg.Pool({
    connectionString: config.connectionString,
    max: config.max,
    application_name: config.applicationName,
    statement_timeout: config.statementTimeoutMs,
    idle_in_transaction_session_timeout: config.idleInTransactionTimeoutMs,
    ...(config.lockTimeoutMs === undefined ? {} : { lock_timeout: config.lockTimeoutMs }),
    query_timeout: config.queryTimeoutMs ?? QUERY_TIMEOUT_MS,
    connectionTimeoutMillis: config.connectionTimeoutMs ?? CONNECTION_TIMEOUT_MS,
  });
  // Without a listener, an idle client's error is an unhandled 'error' event and kills the process.
  pool.on('error', hooks.onIdleClientError);
  // A checked-out client whose connection dies (a server restart, pg_terminate_backend, a
  // dropped link) fails its query, and then emits 'error' again once the socket closes. pg-pool
  // listens only while the client is idle, so that second event would crash the process. The
  // caller already has the error from its query; this only absorbs the echo (D-336).
  pool.on('connect', (client) => {
    client.on('error', () => undefined);
  });
  return pool;
}
