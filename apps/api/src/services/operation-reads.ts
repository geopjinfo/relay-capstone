import type { IntegrationRepository, UnitOfWork } from '@relay/db';
import { operationKey, type PinnedOperationRef, type PublishOperation } from '@relay/engine';
import type { Logger } from 'pino';
import { ok } from './result.js';

/**
 * Reads the operations a definition pins, in one short transaction before publish's own
 * (REQ-494, D-1517). A failed read logs and returns nothing, so publish goes on unchecked and the
 * step still fails at run time; it never blocks publishing on the import tables.
 */
export function pinnedOperationReads(
  uow: UnitOfWork<{ integrations: Pick<IntegrationRepository, 'operation'> }>,
  log: Logger,
): (pins: readonly PinnedOperationRef[]) => Promise<ReadonlyMap<string, PublishOperation | null>> {
  return async (pins) => {
    try {
      const res = await uow.transaction(async ({ integrations }) => {
        const found = new Map<string, PublishOperation | null>();
        for (const pin of pins) {
          const op = await integrations.operation(pin.integration, pin.operation, pin.version);
          found.set(
            operationKey(pin.integration, pin.version, pin.operation),
            op === null ? null : { method: op.method, paramsCheck: op.paramsCheck },
          );
        }
        return ok(found);
      });
      return res.ok ? res.value : new Map();
    } catch (err) {
      log.warn({ err }, 'publish could not read the pinned operations');
      return new Map();
    }
  };
}
