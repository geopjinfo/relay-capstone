import type { UnitOfWorkOptions } from '@relay/db';
import type { Logger } from '../observability/logger.js';
import type { ApiMetrics } from '../observability/metrics.js';
import type { Wiring } from '../wiring.js';
import { currentWorkspaceId } from '../tenancy/request-tenant.js';

// Checkout and Portal sessions answer in well under a second; a hung call shouldn't hold a request.
export const STRIPE_TIMEOUT_MS = 10_000;

// exactOptionalPropertyTypes: pass the key only when there's a value.
export function metricsDep(metrics: Pick<ApiMetrics, 'runCancelled'> | undefined): {
  metrics?: Pick<ApiMetrics, 'runCancelled'>;
} {
  return metrics === undefined ? {} : { metrics };
}

/**
 * The request's workspace (REQ-710), ws_default in single mode (D1, D-282, D-291). Every api transaction also
 * sets relay.workspace_id, which the RLS policies hold the api's database role to (REQ-219,
 * D-287); the repositories filter by the same scope.
 */
export function apiHooks(
  logger: Logger,
  holdCap?: Wiring['holdCap'],
): UnitOfWorkOptions & { readonly workspaceId: () => string } {
  return {
    // Read per transaction: the request's own workspace, or ws_default in single mode (REQ-712).
    workspaceId: currentWorkspaceId,
    onRollbackError: (err: unknown) => {
      logger.warn({ err }, 'rollback failed');
    },
    onDeadlockRetry: (err: unknown) => {
      logger.warn({ err }, 'deadlock, retrying the transaction once');
    },
    ...(holdCap === undefined
      ? {}
      : {
          holdCapMs: holdCap.ms,
          holdCapCancelDb: holdCap.cancelDb,
          onHoldCapCancelError: (err: unknown) => {
            logger.warn({ err }, 'hold cap cancel failed; the transaction still rolls back');
          },
        }),
  };
}
