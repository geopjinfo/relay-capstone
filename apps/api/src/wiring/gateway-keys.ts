import {
  createAuditOnceRepository,
  createAuditRepository,
  createUnitOfWork,
  type UnitOfWorkOptions,
} from '@relay/db';
import type { RouteRegistrar } from '../app.js';
import type { Wiring } from '../wiring.js';
import type { GatewayAdmin } from '../adapters/gateway-admin-client.js';
import { createGatewayKeyService } from '../services/gateway-key-service.js';
import { createGatewayKeyController } from '../controllers/gateway-key-controller.js';
import { gatewayKeyRoutes } from '../routes/gateway-key-routes.js';

/** Keys for apps outside Relay (REQ-423), audited in the workspace whose key changed. */
export function gatewayKeyRoutesFor(
  w: Wiring,
  gateway: GatewayAdmin,
  hooks: UnitOfWorkOptions,
): RouteRegistrar {
  return gatewayKeyRoutes(
    createGatewayKeyController(
      createGatewayKeyService({
        gateway,
        uow: (workspaceId) =>
          createUnitOfWork(
            w.db,
            (ex) => ({
              audit: createAuditRepository(ex, { workspaceId }),
              auditOnce: createAuditOnceRepository(ex, { workspaceId }),
            }),
            { ...hooks, workspaceId },
          ),
        logger: w.logger,
      }),
    ),
  );
}
