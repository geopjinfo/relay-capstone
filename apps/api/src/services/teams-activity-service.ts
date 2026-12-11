import type { AuditRepository, TeamsConversationRepository, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { TeamsEvent } from '../lib/teams-activity.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';

export interface TeamsActivityRepositories {
  readonly teamsConversations: Pick<TeamsConversationRepository, 'installed' | 'removed'>;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export interface TeamsActivityDeps {
  readonly uow: UnitOfWork<TeamsActivityRepositories>;
}

export interface TeamsActivityService {
  receive(
    event: Exclude<TeamsEvent, { kind: 'press' }>,
    log: Logger,
    source: AuditSource,
  ): Promise<void>;
}

/**
 * Keeps the record of where the Teams bot is installed (REQ-462 part one). An install or removal
 * is audited, since it decides where approval cards can later go; a repeat removal writes
 * nothing. Activities part one doesn't act on are only logged.
 */
export function createTeamsActivityService(deps: TeamsActivityDeps): TeamsActivityService {
  const { uow } = deps;
  return {
    async receive(event, log, source) {
      switch (event.kind) {
        case 'ignored':
          log.debug({ activity_type: event.type }, 'teams activity ignored');
          return;
        case 'installed': {
          const { recorded } = await uow.transaction(async (r) => {
            // Teams sends an install as two activities and retries; only a new install is audited.
            const done = await r.teamsConversations.installed(event);
            if (done.outcome === 'repeat') {
              const before = done.previousServiceUrl;
              // teams_bot endpoints are taken only at the stored URL, and get the bot's token there.
              if (before === null || before === event.serviceUrl)
                return { ok: true, recorded: false };
              await recordAudit(r.audit, source, {
                area: 'webhooks',
                action: 'teams_bot_service_url_changed',
                targetType: 'teams_conversation',
                targetId: event.conversationId,
                summary: {
                  tenant_id: event.tenantId,
                  service_url: { before, after: event.serviceUrl },
                },
              });
              return { ok: true, recorded: true };
            }
            if (done.outcome !== 'new') return { ok: true, recorded: false };
            await recordAudit(r.audit, source, {
              area: 'webhooks',
              action: 'teams_bot_installed',
              targetType: 'teams_conversation',
              targetId: event.conversationId,
              summary: {
                tenant_id: event.tenantId,
                conversation_type: event.conversationType,
                service_url: event.serviceUrl,
              },
            });
            return { ok: true, recorded: true };
          });
          log.info(
            { conversation_type: event.conversationType, tenant_id: event.tenantId, recorded },
            'teams bot installed',
          );
          return;
        }
        case 'removed': {
          const { recorded } = await uow.transaction(async (r) => {
            if (!(await r.teamsConversations.removed(event.tenantId, event.conversationId)))
              return { ok: true, recorded: false };
            await recordAudit(r.audit, source, {
              area: 'webhooks',
              action: 'teams_bot_removed',
              targetType: 'teams_conversation',
              targetId: event.conversationId,
              summary: { tenant_id: event.tenantId },
            });
            return { ok: true, recorded: true };
          });
          log.info({ tenant_id: event.tenantId, recorded }, 'teams bot removed');
          return;
        }
      }
    },
  };
}
