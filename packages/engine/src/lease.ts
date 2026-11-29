/** A worker's claim on one run. Every leased write fences on `leaseVersion` (D-003). */
export interface Lease {
  readonly runId: string;
  /** The fencing token: +1 on every claim. */
  readonly leaseVersion: number;
  readonly owner: string;
  readonly leaseMs: number;
  /** True when this claim took over an expired lease. */
  readonly reclaimed: boolean;
}

/** A leased write matched no row: another claim owns the run now, or the job was released. */
export class LeaseLostError extends Error {
  override readonly name = 'LeaseLostError';
  readonly code = 'lease_lost';
  constructor(
    readonly runId: string,
    readonly leaseVersion: number,
    options?: ErrorOptions,
  ) {
    super(`lease on ${runId} at version ${String(leaseVersion)} is no longer held`, options);
  }
}

/**
 * The database or the connection to it failed: lost, timed out, deadlocked, or a COMMIT whose
 * outcome is unknown. Raised only where the wrapped call does SQL and nothing else (the
 * unit-of-work boundary, and the api's key lookup), so an HTTP socket error can't pass for one. The worker lets the lease lapse instead of counting a poison run (SAD 9b, 9g).
 */
export class DatabaseFailureError extends Error {
  override readonly name: string = 'DatabaseFailureError';
  readonly code: string = 'database_failure';
}
