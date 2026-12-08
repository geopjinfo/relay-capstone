import type { BuilderPresence, ErrorBody } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import {
  HEARTBEAT_SECONDS,
  type BuilderPresenceService,
  type PresenceView,
} from '../services/builder-presence-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

/** Builder presence and the soft edit lock (REQ-330). */
export interface BuilderPresenceController {
  heartbeat(id: string, source: AuditSource): Promise<HttpResult<BuilderPresence | ErrorBody>>;
  edit(
    id: string,
    source: AuditSource,
    takeOver: boolean,
  ): Promise<HttpResult<BuilderPresence | ErrorBody>>;
  leave(id: string, source: AuditSource): Promise<HttpResult<null | ErrorBody>>;
}

// Principals stay server-side: a client only needs labels and which one is itself.
const toPresence = (v: PresenceView): BuilderPresence => ({
  viewers: v.viewers.map((p) => ({ label: p.label, editing: p.editing, you: p.you })),
  lock:
    v.lock === null
      ? null
      : {
          label: v.lock.holderLabel,
          yours: v.lock.yours,
          expires_at: v.lock.expiresAt.toISOString(),
        },
  taken_from_you: v.takenFromYou,
  heartbeat_seconds: HEARTBEAT_SECONDS,
});

export function createBuilderPresenceController(
  service: BuilderPresenceService,
): BuilderPresenceController {
  return {
    async heartbeat(id, source) {
      const res = await service.heartbeat(id, source);
      return res.ok
        ? { status: SUCCESS_STATUS.builderPresence, body: toPresence(res.value) }
        : toErrorResult(res.error);
    },
    async edit(id, source, takeOver) {
      const res = await service.edit(id, source, takeOver);
      return res.ok
        ? { status: SUCCESS_STATUS.builderPresence, body: toPresence(res.value) }
        : toErrorResult(res.error);
    },
    async leave(id, source) {
      const res = await service.leave(id, source);
      return res.ok
        ? { status: SUCCESS_STATUS.leaveBuilder, body: null }
        : toErrorResult(res.error);
    },
  };
}
