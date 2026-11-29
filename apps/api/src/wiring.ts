import type { Kysely } from 'kysely';
import {
  createApiKeyRepository,
  createRepositories,
  DEFAULT_SCOPE,
  createUnitOfWork,
  pingDatabase,
  toRunPageKey,
  type Database,
} from '@relay/db';
import { resolveProfile, type ApiKeyEnv, type FlagsResponse } from '@relay/contract';
import type { Catalog } from '@relay/engine';
import type { ApiDeps } from './app.js';
import { createApprovalController } from './controllers/approval-controller.js';
import { createCancelController } from './controllers/cancel-controller.js';
import { createCompileController } from './controllers/compile-controller.js';
import { createOpsController } from './controllers/ops-controller.js';
import { createRunController } from './controllers/run-controller.js';
import { createTriggerController } from './controllers/trigger-controller.js';
import { createWorkflowController } from './controllers/workflow-controller.js';
import type { Logger } from './observability/logger.js';
import type { ApiMetrics } from './observability/metrics.js';
import { approvalRoutes } from './routes/approval-routes.js';
import { cancelRoutes } from './routes/cancel-routes.js';
import { compileRoutes } from './routes/compile-routes.js';
import { opsFlagsRoutes, opsRoutes } from './routes/ops-routes.js';
import { runRoutes } from './routes/run-routes.js';
import { manualTriggerRoutes, webhookRoutes } from './routes/trigger-routes.js';
import { workflowRoutes } from './routes/workflow-routes.js';
import { createApiKeyAuth } from './services/api-key-auth-service.js';
import { createApprovalService } from './services/approval-service.js';
import { createCancelService } from './services/cancel-service.js';
import { createCompileService, type CompileFn } from './services/compile-service.js';
import { createRunService } from './services/run-service.js';
import { createReadinessService, type DrainState } from './services/readiness-service.js';
import { createTriggerService } from './services/trigger-service.js';
import { createWorkflowService } from './services/workflow-service.js';

// exactOptionalPropertyTypes: pass the key only when there's a value.
function metricsDep(metrics: Pick<ApiMetrics, 'runCancelled'> | undefined): {
  metrics?: Pick<ApiMetrics, 'runCancelled'>;
} {
  return metrics === undefined ? {} : { metrics };
}

/** /ready must answer well inside a probe's usual 1 to 5 s timeout. */
export const READY_PING_TIMEOUT_MS = 1_000;

export interface Wiring {
  readonly db: Kysely<Database>;
  readonly catalog: Catalog;
  readonly logger: Logger;
  readonly state: DrainState;
  /** Counts the runs reject and cancel end; absent in tests that don't read them. */
  readonly metrics?: Pick<ApiMetrics, 'runCancelled'>;
  /** The NL compiler, bound to its model; main.ts passes it only when NL_COMPILER_ENABLED is on. */
  readonly compile?: CompileFn;
  /** What `GET /ops/flags` reports; main.ts passes the config's, tests get the graded defaults. */
  readonly flags?: FlagsResponse;
  /** Which keys this api accepts, `live` or `test` (REQ-212); `test` when absent. */
  readonly apiKeyEnv?: ApiKeyEnv;
}

function gradedDefaults(): FlagsResponse {
  const res = resolveProfile({}, 'api');
  if (!res.ok) throw new Error('the empty env must resolve to the graded defaults');
  return { profile: res.profile, flags: [...res.flags] };
}

/**
 * Services, controllers and routes over one data source. main.ts and the in-process test
 * harness (D-018) both build the api through this, so tests run the production wiring.
 */
export function wireApi(w: Wiring): ApiDeps {
  // One workspace until REQ-213 resolves it per request (D1, D-282).
  const uow = createUnitOfWork(w.db, (ex) => createRepositories(ex, DEFAULT_SCOPE), {
    onRollbackError: (err) => {
      w.logger.warn({ err }, 'rollback failed');
    },
    onDeadlockRetry: (err) => {
      w.logger.warn({ err }, 'deadlock, retrying the transaction once');
    },
  });
  const readiness = createReadinessService({
    state: w.state,
    ping: () => pingDatabase(w.db),
    timeoutMs: READY_PING_TIMEOUT_MS,
  });
  const workflows = createWorkflowService({ uow, catalog: w.catalog });
  const triggers = createTriggerController(createTriggerService({ uow }));
  const ops = createOpsController(readiness, w.flags ?? gradedDefaults());
  // buildApi uses the key store only when RELAY_API_KEYS is on.
  const apiKeys = createApiKeyAuth({
    keys: createApiKeyRepository(w.db, DEFAULT_SCOPE),
    env: w.apiKeyEnv ?? 'test',
    servedWorkspaceId: DEFAULT_SCOPE.workspaceId,
    logger: w.logger,
  });
  return {
    logger: w.logger,
    apiKeys,
    publicRoutes: [opsRoutes(ops), webhookRoutes(triggers)],
    platformRoutes: [
      opsFlagsRoutes(ops),
      compileRoutes(
        createCompileController(
          w.compile === undefined
            ? undefined
            : createCompileService({ compile: w.compile, workflows }),
        ),
      ),
      workflowRoutes(createWorkflowController(workflows)),
      manualTriggerRoutes(triggers),
      approvalRoutes(
        createApprovalController(createApprovalService({ uow, ...metricsDep(w.metrics) })),
      ),
      cancelRoutes(createCancelController(createCancelService({ uow, ...metricsDep(w.metrics) }))),
      runRoutes(createRunController(createRunService({ uow, pageKey: toRunPageKey }))),
    ],
  };
}
