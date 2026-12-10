import type { SetupWrite } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Actor } from '../lib/permissions.js';
import type { Logger } from '../observability/logger.js';
import type { createSetupService } from '../services/setup-service.js';
import { toErrorResult } from './http-result.js';

const denied = toErrorResult({
  code: 'forbidden',
  message: 'Setup requires a workspace owner session',
});

export function createSetupController(service: ReturnType<typeof createSetupService>) {
  return {
    async get(actor: Actor | undefined) {
      // The name is shown to every member, so any session may read; keys never see setup.
      if (actor?.kind !== 'session') return denied;
      const result = await service.get(actor.role === 'owner');
      return result.ok ? { status: 200, body: result.value } : toErrorResult(result.error);
    },
    async put(write: SetupWrite, actor: Actor | undefined, source: AuditSource, log: Logger) {
      if (actor?.kind !== 'session' || actor.role !== 'owner') return denied;
      const result = await service.put(write, actor.userId, source, log);
      if (!result.ok) return toErrorResult(result.error);
      log.info(
        {
          workspace_id: actor.workspaceId,
          action: write.action,
          version: result.value.progress.version,
        },
        'workspace setup updated',
      );
      return { status: 200, body: result.value };
    },
  };
}
