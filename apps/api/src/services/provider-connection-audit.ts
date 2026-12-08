import type { AuditRepository, UnitOfWork } from '@relay/db';
import type { ProviderConnectionAudit } from '../lib/provider-connection-audit.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';

/** Audit rows for registering and toggling a provider connection (REQ-424, D-1740). */
export function createProviderConnectionAudit(deps: {
  readonly uow: UnitOfWork<{ readonly audit: AuditRepository }>;
  readonly logger: Logger;
}): ProviderConnectionAudit {
  return {
    async record(source, change) {
      const c = change.connection;
      const action =
        change.operation === 'register' ? 'ai_connection_added' : 'ai_connection_enabled_changed';
      // Never the key: its last four are what the console already shows.
      const summary =
        change.operation === 'register'
          ? {
              provider: c.provider,
              base_url: c.baseUrl,
              models: c.models,
              enabled: c.enabled,
              key_last_four: c.keyLastFour,
            }
          : { enabled: c.enabled };
      try {
        await deps.uow.transaction(async ({ audit }) => {
          await recordAudit(audit, source, {
            area: 'platform',
            action,
            targetType: 'ai_connection',
            targetId: c.id,
            summary,
          });
          return { ok: true as const };
        });
        return true;
      } catch (err) {
        // The change stands at the gateway, which can't take it back: an operator reconciles it.
        deps.logger.error(
          { err, audit_action: action, connection_id: c.id },
          'ai connection change unaudited',
        );
        return false;
      }
    },
    outcomeUnknown(operation, connectionId, reason) {
      deps.logger.error(
        { reason, operation, connection_id: connectionId },
        'ai connection change outcome unknown',
      );
    },
  };
}
