import type { AuditRepository, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type {
  ConnectionAnswer,
  ConnectionRequest,
  GatewayAdmin,
} from '../adapters/gateway-admin-client.js';
import { ProviderKeyList, type ProviderKeyInput } from '../lib/gateway-schemas.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

type KeyList = ProviderKeyList;

export interface ProviderKeyService {
  /** A connection's keys with their state and last error, never the key (REQ-412). */
  keys(workspaceId: string, connectionId: string): Promise<Result<KeyList>>;
  /** Adds a key as the connection's current one and audits it. */
  rotate(
    workspaceId: string,
    connectionId: string,
    input: ProviderKeyInput,
    source: AuditSource,
  ): Promise<Result<KeyList>>;
  /** Revokes one key on the next call and audits it. */
  revoke(
    workspaceId: string,
    connectionId: string,
    keyId: string,
    source: AuditSource,
  ): Promise<Result<KeyList>>;
}

// The same words as any other internal error, so the reply doesn't say which service failed.
const UNAVAILABLE = 'Internal error';

export function createProviderKeyService(deps: {
  readonly gateway: Pick<GatewayAdmin, 'connection'>;
  readonly uow: UnitOfWork<{ readonly audit: AuditRepository }>;
  readonly logger: Logger;
}): ProviderKeyService {
  const log = deps.logger;

  /**
   * A rotate or revoke whose answer is lost may still have landed at the gateway, with no audit
   * row behind it, so that case gets its own line for an operator to reconcile against GET keys.
   */
  function unavailable(request: ConnectionRequest, reason: string): Result<KeyList> {
    if (request.operation === 'rotate' || request.operation === 'revoke') {
      log.error(
        { reason, operation: request.operation, connection_id: request.id },
        'ai connection key change outcome unknown',
      );
    } else {
      log.warn({ reason }, 'provider key request unavailable');
    }
    return fail('internal_error', UNAVAILABLE);
  }

  async function ask(workspaceId: string, request: ConnectionRequest): Promise<Result<KeyList>> {
    const answer: ConnectionAnswer = await deps.gateway.connection(workspaceId, request);
    switch (answer.kind) {
      case 'ok': {
        // The gateway is a separate service; an answer we can't vouch for never reaches the caller.
        const parsed = ProviderKeyList.safeParse(answer.body);
        if (parsed.success) return ok(parsed.data);
        return unavailable(request, 'unexpected_shape');
      }
      case 'not_found':
        return fail('not_found', 'Connection or key not found');
      case 'rotation_in_progress':
        return fail(
          'key_rotation_in_progress',
          'The connection already has two active keys; revoke one first',
        );
      case 'key_limit':
        return fail('key_limit_reached', 'The connection has reached its 50-key limit');
      case 'refused':
        return fail('invalid_request', 'The gateway refused the key request');
      case 'connection_limit':
      case 'unavailable':
        return unavailable(request, answer.kind);
    }
  }

  /**
   * The change is already live at the gateway, which can't take it back, so a lost row is logged
   * for an operator and the caller gets a 500 rather than a success without its record.
   */
  async function audited(
    source: AuditSource,
    action: 'ai_connection_key_rotated' | 'ai_connection_key_revoked',
    connectionId: string,
    summary: Readonly<Record<string, unknown>>,
    out: KeyList,
  ): Promise<Result<KeyList>> {
    try {
      await deps.uow.transaction(async ({ audit }) => {
        await recordAudit(audit, source, {
          area: 'platform',
          action,
          targetType: 'ai_connection',
          targetId: connectionId,
          summary,
        });
        return { ok: true as const };
      });
      return ok(out);
    } catch (err) {
      log.error(
        { err, audit_action: action, connection_id: connectionId, key_id: summary['key_id'] },
        'ai connection key change unaudited',
      );
      return fail('internal_error', UNAVAILABLE);
    }
  }

  return {
    keys(workspaceId, connectionId) {
      return ask(workspaceId, { operation: 'keys', id: connectionId });
    },
    async rotate(workspaceId, connectionId, input, source) {
      const res = await ask(workspaceId, { operation: 'rotate', id: connectionId, input });
      if (!res.ok) return res;
      const current = res.value.keys.find((k) => k.state === 'current');
      return audited(
        source,
        'ai_connection_key_rotated',
        connectionId,
        { key_id: current?.id ?? null, key_last_four: current?.keyLastFour ?? null },
        res.value,
      );
    },
    async revoke(workspaceId, connectionId, keyId, source) {
      const res = await ask(workspaceId, { operation: 'revoke', id: connectionId, keyId });
      if (!res.ok) return res;
      const revoked = res.value.keys.find((k) => k.id === keyId);
      return audited(
        source,
        'ai_connection_key_revoked',
        connectionId,
        { key_id: keyId, key_last_four: revoked?.keyLastFour ?? null },
        res.value,
      );
    },
  };
}
