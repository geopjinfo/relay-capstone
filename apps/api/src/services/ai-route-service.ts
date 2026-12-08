import type { ErrorDetail } from '@relay/contract';
import type { AuditRepository, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import {
  type GatewayAdmin,
  RouteChange,
  RouteHistory,
  type RouteInput,
  RouteList,
  type RouteRequest,
  type RouteRetire,
} from '../lib/gateway-admin-client.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

export interface AiRouteService {
  /** The latest version of each of the workspace's routes (REQ-415). */
  list(workspaceId: string): Promise<Result<RouteList>>;
  /** Every version of one route, newest first. */
  history(workspaceId: string, alias: string): Promise<Result<RouteHistory>>;
  /** Saves a new version and audits it with its step diff. */
  save(
    workspaceId: string,
    alias: string,
    input: RouteInput,
    source: AuditSource,
  ): Promise<Result<RouteChange>>;
  /** Adds a retired version and audits it. */
  retire(
    workspaceId: string,
    alias: string,
    input: RouteRetire,
    source: AuditSource,
  ): Promise<Result<RouteChange>>;
}

// The same words as any other internal error, so the reply doesn't say which service failed.
const UNAVAILABLE = 'Internal error';

const STEP_MESSAGES = {
  unknown_connection: 'names a connection this workspace does not have',
  unknown_model: "names a model outside the connection's catalog",
  no_structured_output: 'names a model without structured output',
  data_controls: "names a connection that doesn't meet the route's data requirements",
} as const;

export function createAiRouteService(deps: {
  readonly gateway: Pick<GatewayAdmin, 'route'>;
  /** Audit rows land in the route's own workspace. */
  readonly uow: (workspaceId: string) => UnitOfWork<{ readonly audit: AuditRepository }>;
  readonly logger: Logger;
}): AiRouteService {
  const log = deps.logger;

  function unavailable<T>(workspaceId: string, request: RouteRequest, reason: string): Result<T> {
    if (request.operation === 'save' || request.operation === 'retire') {
      // A lost answer may hide a version the gateway did store, with no audit row behind it.
      log.error(
        { reason, operation: request.operation, workspace_id: workspaceId, route: request.alias },
        'ai route change outcome unknown',
      );
    } else {
      log.warn(
        { reason, operation: request.operation, workspace_id: workspaceId },
        'ai route request unavailable',
      );
    }
    return fail('internal_error', UNAVAILABLE);
  }

  async function ask<T>(
    workspaceId: string,
    request: RouteRequest,
    schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
    aliasOf: (value: T) => string | undefined,
  ): Promise<Result<T>> {
    const answer = await deps.gateway.route(workspaceId, request);
    switch (answer.kind) {
      case 'ok': {
        // The gateway is a separate service; an answer we can't vouch for never reaches the
        // caller, and that includes one about a route other than the one asked for.
        const parsed = schema.safeParse(answer.body);
        if (!parsed.success) return unavailable(workspaceId, request, 'unexpected_shape');
        const asked = request.operation === 'list' ? undefined : request.alias;
        if (aliasOf(parsed.data) !== asked) {
          return unavailable(workspaceId, request, 'unexpected_route');
        }
        return ok(parsed.data);
      }
      case 'not_found':
        return fail('not_found', 'Route not found');
      case 'invalid_step': {
        const detail: ErrorDetail = {
          code: answer.reason,
          path: `steps.${String(answer.index)}`,
          message: `Step ${String(answer.index + 1)} ${STEP_MESSAGES[answer.reason]}`,
        };
        return fail('invalid_route_step', detail.message, [detail]);
      }
      case 'conflict':
        return fail(
          'route_version_conflict',
          `The route changed since that version; the latest is ${String(answer.latestVersion)}`,
          [
            {
              code: 'latest_version',
              path: 'expectedVersion',
              message: String(answer.latestVersion),
            },
          ],
        );
      case 'route_limit':
        return fail('route_limit_reached', 'The workspace has reached its 100-route limit');
      case 'version_limit':
        return fail(
          'route_version_limit_reached',
          'The route has reached its 1000-version limit; save it under a new name',
        );
      case 'refused':
        return fail('invalid_request', 'The gateway refused the route request');
      case 'unavailable':
        return unavailable(workspaceId, request, answer.reason);
    }
  }

  /**
   * The version is already stored at the gateway and can't be taken back, so a lost row is
   * logged for an operator and the caller gets a 500 rather than a success without its record.
   */
  async function audited(
    workspaceId: string,
    source: AuditSource,
    change: RouteChange,
  ): Promise<Result<RouteChange>> {
    const counts: Partial<Record<RouteChange['changes'][number]['kind'], number>> = {};
    for (const c of change.changes) counts[c.kind] = (counts[c.kind] ?? 0) + 1;
    const summary = {
      route: change.route.alias,
      version: change.route.version,
      previous_version: change.previousVersion,
      retired: change.route.retired,
      steps: change.route.steps.length,
      // Each version's row carries its own rule, so the one before shows what a save changed.
      requires: change.route.requires ?? null,
      changes: counts,
    };
    try {
      await deps.uow(workspaceId).transaction(async ({ audit }) => {
        await recordAudit(audit, source, {
          area: 'platform',
          action: 'ai_route_changed',
          targetType: 'ai_route',
          targetId: change.route.alias,
          summary,
        });
        return { ok: true as const };
      });
      return ok(change);
    } catch (err) {
      log.error(
        {
          err,
          workspace_id: workspaceId,
          route: change.route.alias,
          version: change.route.version,
        },
        'ai route change unaudited',
      );
      return fail('internal_error', UNAVAILABLE);
    }
  }

  return {
    list(workspaceId) {
      return ask(workspaceId, { operation: 'list' }, RouteList, () => undefined);
    },
    history(workspaceId, alias) {
      return ask(workspaceId, { operation: 'history', alias }, RouteHistory, (h) =>
        h.versions.every((v) => v.alias === h.alias) ? h.alias : undefined,
      );
    },
    async save(workspaceId, alias, input, source) {
      const res = await ask(
        workspaceId,
        { operation: 'save', alias, input },
        RouteChange,
        (c) => c.route.alias,
      );
      return res.ok ? audited(workspaceId, source, res.value) : res;
    },
    async retire(workspaceId, alias, input, source) {
      const res = await ask(
        workspaceId,
        { operation: 'retire', alias, input },
        RouteChange,
        (c) => c.route.alias,
      );
      return res.ok ? audited(workspaceId, source, res.value) : res;
    },
  };
}
