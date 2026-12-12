import type { AuditRepository, UnitOfWork } from '@relay/db';
import { assertNever } from '@relay/engine';
import type {
  ConnectionChange,
  ProviderConnectionAudit,
} from '../lib/provider-connection-audit.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';

function rowFor(change: ConnectionChange): {
  readonly action: string;
  readonly targetId: string;
  readonly summary: Readonly<Record<string, unknown>>;
} {
  switch (change.operation) {
    case 'register': {
      const c = change.connection;
      // Never the key: its last four are what the console already shows.
      const summary = {
        provider: c.provider,
        base_url: c.baseUrl,
        models: c.models,
        enabled: c.enabled,
        key_last_four: c.keyLastFour,
      };
      return { action: 'ai_connection_added', targetId: c.id, summary };
    }
    case 'setEnabled':
      return {
        action: 'ai_connection_enabled_changed',
        targetId: change.connection.id,
        summary: { enabled: change.connection.enabled },
      };
    case 'test':
      return {
        action: 'ai_connection_tested',
        targetId: change.connectionId,
        summary: { ok: change.ok },
      };
    default:
      return assertNever(change);
  }
}

/** Audit rows for registering, testing and toggling a provider connection (REQ-424, D-1740, D-2944). */
export function createProviderConnectionAudit(deps: {
  readonly uow: UnitOfWork<{ readonly audit: AuditRepository }>;
  readonly logger: Logger;
}): ProviderConnectionAudit {
  return {
    async record(source, change) {
      const { action, targetId, summary } = rowFor(change);
      try {
        await deps.uow.transaction(async ({ audit }) => {
          await recordAudit(audit, source, {
            area: 'platform',
            action,
            targetType: 'ai_connection',
            targetId,
            summary,
          });
          return { ok: true as const };
        });
        return true;
      } catch (err) {
        // The change stands at the gateway, which can't take it back: an operator reconciles it.
        deps.logger.error(
          { err, audit_action: action, connection_id: targetId },
          'ai connection change unaudited',
        );
        return false;
      }
    },
    outcomeUnknown(operation, connectionId, reason) {
      if (operation === 'test') {
        // A test changes nothing at the gateway, so there is nothing to reconcile (D-2952).
        deps.logger.warn(
          { reason, connection_id: connectionId },
          'ai connection test outcome unknown',
        );
        return;
      }
      deps.logger.error(
        { reason, operation, connection_id: connectionId },
        'ai connection change outcome unknown',
      );
    },
  };
}
