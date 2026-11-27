export type RepositoryErrorCode = 'unexpected_row' | 'query_failed';

/** An unexpected database outcome, wrapped with the pg error as `cause`. */
export class RepositoryError extends Error {
  override readonly name = 'RepositoryError';
  constructor(
    readonly code: RepositoryErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** The SQLSTATE of a pg error, or undefined for anything else. */
export function sqlState(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  const { code } = err;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

// Class 08 connection, 40 rollback (deadlock after its one retry), 53 resources, 57 operator
// (57014 statement timeout, 57P01 admin shutdown): the database's trouble, not the caller's bug.
const TRANSIENT_CLASSES = new Set(['08', '40', '53', '57']);
// pg and pg-pool raise these as plain errors with no SQLSTATE.
const CLIENT_FAILURES = [
  'Connection terminated',
  'Query read timeout',
  'timeout exceeded when trying to connect',
  'Client has encountered a connection error',
];
const SOCKET_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH']);

/**
 * A failure of the database or the connection to it, anywhere in the `cause` chain: a failed
 * COMMIT, a lost connection, a timeout, a deadlock. The worker lets such a run's lease lapse
 * instead of treating it as a poison run (SAD 9b, 9g).
 */
export function isDatabaseFailure(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 8; depth += 1) {
    if (e.name === 'CommitFailedError') return true;
    const state = sqlState(e);
    if (state !== undefined && TRANSIENT_CLASSES.has(state.slice(0, 2))) return true;
    if (CLIENT_FAILURES.some((m) => e instanceof Error && e.message.startsWith(m))) return true;
    if ('code' in e && typeof e.code === 'string' && SOCKET_CODES.has(e.code)) return true;
    e = e.cause;
  }
  return false;
}
