import type { IntegrationRepository, UnitOfWork } from '@relay/db';
import {
  OPERATION_METHODS,
  operationKey,
  type PinnedOperation,
  type PinnedOperationRef,
  type PublishOperation,
} from '@relay/engine';
import type { Logger } from 'pino';
import { ok } from './result.js';

/**
 * Reads the operations a definition pins, in one short transaction before publish's own
 * (REQ-494, D-1517). A failed read logs and returns nothing, so publish goes on unchecked and the
 * step still fails at run time; it never blocks publishing on the import tables.
 */
export function pinnedOperationReads(
  uow: UnitOfWork<{ integrations: Pick<IntegrationRepository, 'operationChecks'> }>,
  log: Logger,
): (pins: readonly PinnedOperationRef[]) => Promise<ReadonlyMap<string, PublishOperation | null>> {
  return async (pins) => {
    try {
      const res = await uow.transaction(async ({ integrations }) => {
        const found = new Map<string, PublishOperation | null>();
        for (const pin of pins) {
          found.set(
            operationKey(pin.integration, pin.version, pin.operation),
            await integrations.operationChecks(pin.integration, pin.operation, pin.version),
          );
        }
        return ok(found);
      });
      if (res.ok) return res.value;
      log.warn('publish could not read the pinned operations');
      return new Map();
    } catch (err) {
      log.warn({ err }, 'publish could not read the pinned operations');
      return new Map();
    }
  };
}

const METHODS: ReadonlySet<string> = new Set(OPERATION_METHODS);

/**
 * Reads the operations a simulated definition pins (G12, D-1881), so its call_operation steps
 * build the request a run would. A missing pin is left out, so its step fails as not imported, as
 * the worker's read would; a TRACE row comes back so the executor names it. A row whose checks
 * aren't an object is left out. A failed read logs and returns null, so the steps say the import
 * couldn't be read.
 */
export function simulationOperationReads(
  uow: UnitOfWork<{ integrations: Pick<IntegrationRepository, 'pinnedOperation'> }>,
  log: Logger,
): (pins: readonly PinnedOperationRef[]) => Promise<ReadonlyMap<string, PinnedOperation> | null> {
  return async (pins) => {
    try {
      const res = await uow.transaction(async ({ integrations }) => {
        const found = new Map<string, PinnedOperation>();
        for (const pin of pins) {
          const row = await integrations.pinnedOperation(
            pin.integration,
            pin.operation,
            pin.version,
          );
          const method = row?.method.toUpperCase();
          if (row === null || method === undefined || !isMethod(method)) continue;
          if (!isRecord(row.paramsCheck)) continue;
          found.set(operationKey(pin.integration, pin.version, pin.operation), {
            method,
            path: row.path,
            servers: row.servers,
            paramsCheck: row.paramsCheck,
            outputCheck: row.outputCheck,
          });
        }
        return ok(found);
      });
      if (res.ok) return res.value;
      log.warn('simulation could not read the pinned operations');
      return null;
    } catch (err) {
      log.warn({ err }, 'simulation could not read the pinned operations');
      return null;
    }
  };
}

function isMethod(value: string): value is PinnedOperation['method'] {
  return METHODS.has(value);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
