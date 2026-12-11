import { z } from 'zod';
import {
  GatewayKey,
  type GatewayKeyInput,
  GatewayKeyList,
  MintedGatewayKey,
} from '@relay/contract';
import type { AuditReadRepository, AuditRepository, UnitOfWork } from '@relay/db';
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
    readonly auditRead: Pick<AuditReadRepository, 'page'>;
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
   * A revoke whose first call lost its row (a 500 "unaudited" or "outcome unknown") is retried
   * against a key the gateway already revoked; the row is written then, unless one is already kept.
   */
  async function auditedRetry(
    workspaceId: string,
    source: AuditSource,
    key: GatewayKey,
    createdAt: string,
  ): Promise<Result<GatewayKey>> {
    const target = {
      area: 'platform',
      action: 'ai_gateway_key_revoked',
      targetType: 'ai_gateway_key',
      targetId: key.id,
    } as const;
    try {
      const { value: wrote } = await deps
        .uow(workspaceId)
        .transaction(async ({ audit, auditRead }) => {
          // A day before the gateway's creation time bounds the partitions read, with room for skew.
          const from = new Date(Date.parse(createdAt) - 86_400_000).toISOString();
          const kept = await auditRead.page(
            { from, action: target.action, targetType: target.targetType, targetId: key.id },
            1,
          );
          if (kept.events.length > 0) return { ok: true as const, value: false };
          await recordAudit(audit, source, {
            ...target,
            summary: { label: key.label, revoked_at: key.revoked_at, recorded_on_retry: true },
          });
          return { ok: true as const, value: true };
        });
      log.warn(
        { key_id: key.id },
        wrote
          ? 'gateway key revoke recorded on retry'
          : 'gateway key already revoked and audited, no new audit row',
      );
      return ok(key);
    } catch (err) {
      log.error(
        { err, audit_action: target.action, key_id: key.id },
        'gateway key change unaudited',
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
      // The gateway answers a repeat revoke with the first revoke time, and its clock isn't ours,
      // so the key's state before the call decides whether this one changed anything. A read that
      // fails or misses the key counts as a change: an extra row beats a missing one.
      const before = await ask(workspaceId, { operation: 'list' }, GatewayKeyList);
      const already = before.ok
        ? before.value.keys.find((k) => k.id === keyId && k.revoked_at !== null)
        : undefined;
      const res = await ask(workspaceId, { operation: 'revoke', keyId }, GatewayKey);
      if (!res.ok) return res;
      if (already !== undefined) {
        return auditedRetry(workspaceId, source, res.value, already.created_at);
      }
      return audited(
        workspaceId,
        source,
        'ai_gateway_key_revoked',
        keyId,
        { label: res.value.label },
        res.value,
      );
    },
  };
}
