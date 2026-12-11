import {
  AiCapture,
  AiCaptureChange,
  AiRequestContent,
  type AiCaptureUpdate,
} from '@relay/contract';
import type { AuditRepository, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { GatewayAdmin, GatewayAnswer } from '../adapters/gateway-admin-client.js';
import type { Logger } from '../observability/logger.js';
import { z } from 'zod';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

export interface AiCaptureService {
  /** A workspace's capture setting on the gateway (REQ-419, REQ-424 part five). */
  get(workspaceId: string): Promise<Result<AiCapture>>;
  /** Changes it and audits the change; the gateway's row before and after (REQ-424). */
  set(
    workspaceId: string,
    change: AiCaptureUpdate,
    source: AuditSource,
  ): Promise<Result<AiCaptureChange>>;
  /** One of the workspace's calls' stored text, audited before it is returned (REQ-424). */
  content(
    workspaceId: string,
    requestId: string,
    source: AuditSource,
  ): Promise<Result<AiRequestContent>>;
}

// The same words as any other internal error, so the reply doesn't say which service failed.
const UNAVAILABLE = 'Internal error';

type Shape<T> = { safeParse(v: unknown): { success: true; data: T } | { success: false } };

const RemovedCapture = z.strictObject({ removed: z.boolean() });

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

  /**
   * After a change whose answer was lost: if the gateway now holds what was asked, record it with
   * the `before` unknown, so a live change always has a row. The caller still gets a 500.
   */
  async function settleUnknown(
    workspaceId: string,
    change: AiCaptureUpdate,
    source: AuditSource,
  ): Promise<void> {
    const now = read(await deps.gateway.getCapture(workspaceId), AiCapture, 'capture');
    if (!now.ok) {
      log.error('ai capture change outcome unknown: the gateway could not be read back');
      return;
    }
    const applied =
      (change.enabled === undefined || change.enabled === now.value.enabled) &&
      (change.retention_days === undefined || change.retention_days === now.value.retention_days);
    if (!applied) return;
    const written = await audited(source, {
      area: 'platform',
      action: 'ai_capture_changed',
      targetType: 'ai_capture',
      targetId: workspaceId,
      summary: {
        before: null,
        after: { enabled: now.value.enabled, retention_days: now.value.retention_days },
        answer_lost: true,
      },
    });
    if (!written) log.error('ai capture change unaudited');
  }

  async function undoUnauditedFirstChange(workspaceId: string, updatedAt: string | null) {
    if (updatedAt === null) {
      log.error('ai capture change unaudited: the new row version was missing');
      return;
    }
    const undo = await deps.gateway.removeCapture(workspaceId, updatedAt);
    if (undo.kind === 'ok') {
      const removed = RemovedCapture.safeParse(undo.body);
      if (removed.success && removed.data.removed) {
        log.warn('ai capture change undone: its audit row could not be written');
        return;
      }
      log.error({ reason: 'not_removed' }, 'ai capture change unaudited');
      return;
    }
    log.error(
      { reason: undo.kind === 'unavailable' ? undo.reason : undo.kind },
      'ai capture change unaudited',
    );
  }

  return {
    async get(workspaceId) {
      return read(await deps.gateway.getCapture(workspaceId), AiCapture, 'capture');
    },

    async set(workspaceId, change, source) {
      const answer = await deps.gateway.setCapture(workspaceId, change);
      const res = read(answer, AiCaptureChange, 'capture');
      if (!res.ok) {
        // A refusal changed nothing. Anything else may have committed on the gateway with the
        // answer lost on the way back, so look before saying nothing happened.
        if (answer.kind !== 'refused') await settleUnknown(workspaceId, change, source);
        return res;
      }
      const { before, after } = res.value;
      const written = await audited(source, {
        area: 'platform',
        action: 'ai_capture_changed',
        targetType: 'ai_capture',
        targetId: workspaceId,
        summary: {
          before: { enabled: before.enabled, retention_days: before.retention_days },
          after: { enabled: after.enabled, retention_days: after.retention_days },
        },
      });
      if (written) return res;
      // A first change must remove the row, including bodies captured under it.
      if (before.updated_at === null) {
        await undoUnauditedFirstChange(workspaceId, after.updated_at);
        return fail('internal_error', UNAVAILABLE);
      }
      // A change nobody can trace is worse than a failed one, so put the old value back.
      const undo = await deps.gateway.setCapture(workspaceId, {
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

    async content(workspaceId, rawId, source) {
      // Ids are minted lowercase; record and ask for the one form.
      const requestId = rawId.toLowerCase();
      const res = read(
        await deps.gateway.getContent(workspaceId, requestId),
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
