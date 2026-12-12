import { z } from 'zod';
import {
  GatewayKey,
  type GatewayKeyInput,
  GatewayKeyList,
  MintedGatewayKey,
} from '@relay/contract';
import type { AuditOnceRepository, AuditRepository, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { GatewayAdmin, GatewayKeyRequest } from '../adapters/gateway-admin-client.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, INTERNAL_ERROR_MESSAGE, ok, type Result } from './result.js';

export interface GatewayKeyService {
  /** The workspace's gateway keys, active first, never the key (REQ-423). */
  list(workspaceId: string): Promise<Result<GatewayKeyList>>;
  /** Mints a key at the gateway and audits it; the answer is the only place the key appears. */
  mint(
    workspaceId: string,
    input: GatewayKeyInput,
    source: AuditSource,
  ): Promise<Result<MintedGatewayKey>>;
  /** Revokes a key from the next call on and audits it. */
  revoke(workspaceId: string, keyId: string, source: AuditSource): Promise<Result<GatewayKey>>;
}

const KeyIdOnly = z.looseObject({ id: GatewayKey.shape.id });

export function createGatewayKeyService(deps: {
  readonly gateway: Pick<GatewayAdmin, 'gatewayKey'>;
  /** Per workspace, so each audit row lands in the workspace whose key changed. */
  readonly uow: (workspaceId: string) => UnitOfWork<{
    readonly audit: AuditRepository;
    readonly auditOnce: AuditOnceRepository;
  }>;
  readonly logger: Logger;
}): GatewayKeyService {
  const log = deps.logger;

  /**
   * A mint or revoke whose answer is lost may still have landed at the gateway with no audit row
   * behind it, so that case gets its own line for an operator to reconcile against the list.
   */
  function unavailable<T>(request: GatewayKeyRequest, reason: string, body?: unknown): Result<T> {
    if (request.operation === 'list') {
      log.warn({ reason }, 'gateway key request unavailable');
    } else {
      // A mint whose answer failed its shape check may still name the key the gateway minted.
      const minted = request.operation === 'mint' ? KeyIdOnly.safeParse(body) : undefined;
      const keyId =
        request.operation === 'revoke' ? request.keyId : minted?.success ? minted.data.id : null;
      log.error(
        { reason, operation: request.operation, ...(keyId === null ? {} : { key_id: keyId }) },
        'gateway key change outcome unknown',
      );
    }
    return fail('internal_error', INTERNAL_ERROR_MESSAGE);
  }

  async function ask<T>(
    workspaceId: string,
    request: GatewayKeyRequest,
    shape: { safeParse(body: unknown): { success: true; data: T } | { success: false } },
  ): Promise<Result<T>> {
    const answer = await deps.gateway.gatewayKey(workspaceId, request);
    switch (answer.kind) {
      case 'ok': {
        // The gateway is a separate service; an answer we can't vouch for never reaches the caller.
        const parsed = shape.safeParse(answer.body);
        return parsed.success
          ? ok(parsed.data)
          : unavailable(request, 'unexpected_shape', answer.body);
      }
      case 'unknown_route':
        return fail('invalid_request', "A route isn't served by this workspace's connections");
      case 'refused':
        return fail('invalid_request', 'The gateway refused the key request');
      case 'key_limit':
        return fail('key_limit_reached', 'The workspace has reached its 20 active gateway keys');
      case 'not_found':
        return fail('not_found', 'Gateway key not found');
      case 'unavailable':
        return unavailable(request, answer.reason);
    }
  }

  /**
   * The change is already live at the gateway, which can't take it back, so a lost row is logged
   * for an operator and the caller gets a 500 rather than a success without its record.
   */
  async function audited<T>(
    workspaceId: string,
    source: AuditSource,
    action: 'ai_gateway_key_minted' | 'ai_gateway_key_revoked',
    keyId: string,
    summary: Readonly<Record<string, unknown>>,
    out: T,
  ): Promise<Result<T>> {
    try {
      await deps.uow(workspaceId).transaction(async ({ audit }) => {
        await recordAudit(audit, source, {
          area: 'platform',
          action,
          targetType: 'ai_gateway_key',
          targetId: keyId,
          summary,
        });
        return { ok: true as const };
      });
      return ok(out);
    } catch (err) {
      log.error({ err, audit_action: action, key_id: keyId }, 'gateway key change unaudited');
      return fail('internal_error', INTERNAL_ERROR_MESSAGE);
    }
  }

  /**
   * Writes a revoke's row unless the workspace already keeps one for the key, however old. A first
   * revoke and a retry of one that lost its row (a 500 "unaudited" or "outcome unknown") both come
   * here, under one database lock per key, so concurrent calls write the row once (REQ-423).
   */
  async function auditedRevoke(
    workspaceId: string,
    source: AuditSource,
    key: GatewayKey,
    retried: boolean,
  ): Promise<Result<GatewayKey>> {
    const target = {
      action: 'ai_gateway_key_revoked',
      targetType: 'ai_gateway_key',
      targetId: key.id,
    } as const;
    // Named in the log, so a failed lookup isn't reported as a lost write.
    const at: { step: 'lookup' | 'write' } = { step: 'lookup' };
    try {
      const { value: wrote } = await deps
        .uow(workspaceId)
        .transaction(async ({ audit, auditOnce }) => {
          if (await auditOnce.lockKept(target)) return { ok: true as const, value: false };
          at.step = 'write';
          await recordAudit(audit, source, {
            area: 'platform',
            ...target,
            // The gateway's own revoke time, kept as it said it; nothing here depends on its clock.
            summary: retried
              ? { label: key.label, revoked_at: key.revoked_at, recorded_on_retry: true }
              : { label: key.label },
          });
          return { ok: true as const, value: true };
        });
      if (!wrote) {
        log.warn({ key_id: key.id }, 'gateway key already revoked and audited, no new audit row');
      } else if (retried) {
        log.warn({ key_id: key.id }, 'gateway key revoke recorded on retry');
      }
      return ok(key);
    } catch (err) {
      log.error(
        { err, step: at.step, audit_action: target.action, key_id: key.id },
        at.step === 'lookup'
          ? 'gateway key revoke audit lookup failed'
          : 'gateway key change unaudited',
      );
      return fail('internal_error', INTERNAL_ERROR_MESSAGE);
    }
  }

  return {
    list(workspaceId) {
      return ask(workspaceId, { operation: 'list' }, GatewayKeyList);
    },
    async mint(workspaceId, input, source) {
      const res = await ask(workspaceId, { operation: 'mint', input }, MintedGatewayKey);
      if (!res.ok) return res;
      const k = res.value;
      return audited(
        workspaceId,
        source,
        'ai_gateway_key_minted',
        k.id,
        {
          label: k.label,
          routes: k.routes,
          rpm_limit: k.rpm_limit,
          monthly_budget_micros: k.monthly_budget_micros,
        },
        k,
      );
    },
    async revoke(workspaceId, keyId, source) {
      // The key's state before the call says whether this is a retry, which the row records; the
      // audit lookup alone decides whether a row is written, so a read that fails or misses the
      // key can't add a second one.
      const before = await ask(workspaceId, { operation: 'list' }, GatewayKeyList);
      const already =
        before.ok && before.value.keys.some((k) => k.id === keyId && k.revoked_at !== null);
      const res = await ask(workspaceId, { operation: 'revoke', keyId }, GatewayKey);
      if (!res.ok) return res;
      return auditedRevoke(workspaceId, source, res.value, already);
    },
  };
}
