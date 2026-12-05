import {
  AiCapture,
  AiCaptureChange,
  AiRequestContent,
  type AiCaptureUpdate,
} from '@relay/contract';
import type { AuditRepository, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { GatewayAdmin, GatewayAnswer } from '../lib/gateway-admin-client.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

export interface AiCaptureService {
  /** The gateway's capture setting (REQ-419). */
  get(): Promise<Result<AiCapture>>;
  /** Changes it and audits the change; the gateway's row before and after (REQ-424). */
  set(change: AiCaptureUpdate, source: AuditSource): Promise<Result<AiCaptureChange>>;
  /** One call's stored text, audited before it is returned (REQ-424). */
  content(requestId: string, source: AuditSource): Promise<Result<AiRequestContent>>;
}

// The same words as any other internal error, so the reply doesn't say which service failed.
const UNAVAILABLE = 'Internal error';

type Shape<T> = { safeParse(v: unknown): { success: true; data: T } | { success: false } };

export function createAiCaptureService(deps: {
  readonly gateway: GatewayAdmin;
  readonly uow: UnitOfWork<{ readonly audit: AuditRepository }>;
  readonly logger: Logger;
}): AiCaptureService {
  const log = deps.logger;

  /** The gateway's answer as `T`, or the failure the caller sees. */
  function read<T>(answer: GatewayAnswer, shape: Shape<T>, what: string): Result<T> {
    if (answer.kind === 'refused') return fail('invalid_request', answer.message);
    if (answer.kind === 'missing') return fail('not_found', `No stored content for ${what}`);
    if (answer.kind === 'unavailable') {
      log.warn({ reason: answer.reason }, 'ai gateway admin call failed');
      return fail('internal_error', UNAVAILABLE);
    }
    // The gateway is a separate service; an answer we can't vouch for never reaches the caller.
    const parsed = shape.safeParse(answer.body);
    if (!parsed.success) {
      log.warn({ reason: 'unexpected_shape' }, 'ai gateway admin call failed');
      return fail('internal_error', UNAVAILABLE);
    }
    return ok(parsed.data);
  }

  /** True once the row is written; false, logged, when the database refused it. */
  async function audited(source: AuditSource, action: Parameters<typeof recordAudit>[2]) {
    try {
      await deps.uow.transaction(async ({ audit }) => {
        await recordAudit(audit, source, action);
        return { ok: true as const };
      });
      return true;
    } catch (err) {
      log.error({ err, audit_action: action.action }, 'ai audit row not written');
      return false;
    }
  }

  return {
    async get() {
      return read(await deps.gateway.getCapture(), AiCapture, 'capture');
    },

    async set(change, source) {
      const res = read(await deps.gateway.setCapture(change), AiCaptureChange, 'capture');
      if (!res.ok) return res;
      const { before, after } = res.value;
      const written = await audited(source, {
        area: 'platform',
        action: 'ai_capture_changed',
        targetType: 'ai_capture',
        targetId: 'default',
        summary: {
          before: { enabled: before.enabled, retention_days: before.retention_days },
          after: { enabled: after.enabled, retention_days: after.retention_days },
        },
      });
      if (written) return res;
      // A change nobody can trace is worse than a failed one, so put the old value back.
      const undo = await deps.gateway.setCapture({
        enabled: before.enabled,
        retention_days: before.retention_days,
      });
      if (undo.kind === 'ok') {
        log.warn('ai capture change undone: its audit row could not be written');
      } else {
        log.error(
          { reason: undo.kind === 'unavailable' ? undo.reason : undo.kind },
          'ai capture change unaudited',
        );
      }
      return fail('internal_error', UNAVAILABLE);
    },

    async content(requestId, source) {
      const res = read(
        await deps.gateway.getContent(requestId),
        AiRequestContent,
        `request ${requestId}`,
      );
      if (!res.ok) return res;
      // No row, no text: a read of stored prompts is only ever served with its record.
      const written = await audited(source, {
        area: 'platform',
        action: 'ai_content_read',
        targetType: 'ai_request',
        targetId: requestId,
        summary: { messages: res.value.messages.length, answered: res.value.answer !== null },
      });
      return written ? res : fail('internal_error', UNAVAILABLE);
    },
  };
}
