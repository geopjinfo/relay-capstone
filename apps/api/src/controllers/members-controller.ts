import type { InviteWrite, WorkspaceRole } from '@relay/contract';
import type { AuditSource, AuthTrail } from '../lib/audit-source.js';
import type { Actor } from '../lib/permissions.js';
import { sessionTokenFrom } from '../lib/session-token.js';
import type { MembersService } from '../services/members-service.js';
import { planWarningHeader } from '../services/plan-gate.js';
import type { Result } from '../services/result.js';
import { toErrorResult } from './http-result.js';

function response<T>(result: Result<T>, status: number) {
  return result.ok ? { status, body: result.value } : toErrorResult(result.error);
}

export function createMembersController(service: MembersService, signInEnabled: boolean) {
  return {
    async list(actor: Actor | undefined) {
      return response(await service.list(actor), 200);
    },
    async change(
      actor: Actor | undefined,
      source: AuditSource,
      userId: string,
      role: WorkspaceRole,
    ) {
      return response(await service.change(actor, source, userId, role), 200);
    },
    async remove(actor: Actor | undefined, source: AuditSource, userId: string) {
      return response(await service.change(actor, source, userId, null), 204);
    },
    async issue(actor: Actor | undefined, source: AuditSource, body: InviteWrite) {
      return response(await service.issue(actor, source, body), 201);
    },
    async accept(attempt: { cookie: string | undefined; token: string; trail: AuthTrail }) {
      const cookie = sessionTokenFrom(attempt.cookie);
      if (!signInEnabled || cookie === null) {
        return toErrorResult({ code: 'unauthorized', message: 'Missing or invalid session' });
      }
      const res = await service.accept(cookie, attempt.token, attempt.trail);
      if (!res.ok) return toErrorResult(res.error);
      const { planWarning, ...member } = res.value;
      return {
        status: 201,
        body: member,
        ...(planWarning === undefined ? {} : { headers: planWarningHeader(planWarning) }),
      };
    },
  };
}
