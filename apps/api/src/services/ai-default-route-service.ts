import { AiDefaultRoute, type AiDefaultRouteWrite } from '@relay/contract';
import type { AuditRepository, SettingsRepository, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { AiRouteService } from './ai-route-service.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

/** The workspace setting that holds the default route; not a runtime setting, so not listed there. */
export const DEFAULT_ROUTE_KEY = 'ai_default_route';

export interface DefaultRouteRepositories {
  readonly settings: Pick<SettingsRepository, 'get' | 'put'>;
  readonly audit: AuditRepository;
}

export interface AiDefaultRouteService {
  /** The workspace's default route and its write token (REQ-416 part four). */
  get(workspaceId: string): Promise<Result<AiDefaultRoute>>;
  /** Sets or clears it; a route must exist at the gateway and not be retired. */
  put(
    workspaceId: string,
    write: AiDefaultRouteWrite,
    source: AuditSource,
  ): Promise<Result<AiDefaultRoute>>;
}

const StoredValue = AiDefaultRoute.pick({ route: true });

function conflict() {
  return fail('revision_conflict', 'The default route changed. Read it again and retry.');
}

/**
 * The default route lives in `workspace_settings` like the setup wizard's state (D-1642). Only
 * the builder reads it, to start a new AI step on it, so changing it never changes a published
 * workflow or a run.
 */
export function createAiDefaultRouteService(deps: {
  readonly uow: (workspaceId: string) => UnitOfWork<DefaultRouteRepositories>;
  readonly routes: Pick<AiRouteService, 'list'>;
}): AiDefaultRouteService {
  async function stored(
    settings: DefaultRouteRepositories['settings'],
  ): Promise<{ readonly value: AiDefaultRoute; readonly readable: boolean }> {
    const row = await settings.get(DEFAULT_ROUTE_KEY);
    if (row === undefined) return { value: { route: null, version: 0 }, readable: true };
    const parsed = StoredValue.safeParse(row.value);
    // A row this version can't read counts as none, so the builder still opens.
    return {
      value: { route: parsed.success ? parsed.data.route : null, version: row.version },
      readable: parsed.success,
    };
  }
  const read = async (settings: DefaultRouteRepositories['settings']) =>
    (await stored(settings)).value;

  return {
    get: (workspaceId) =>
      deps.uow(workspaceId).transaction(async ({ settings }) => ok(await read(settings))),

    async put(workspaceId, write, source) {
      if (write.route !== null) {
        // Checked before the transaction: the gateway call never runs with one open.
        const listed = await deps.routes.list(workspaceId);
        if (!listed.ok) return listed;
        const live = listed.value.some((r) => r.alias === write.route && !r.retired);
        if (!live) {
          return fail('invalid_request', 'The default route must be a live route', [
            {
              code: 'invalid_request',
              path: 'body.route',
              message: `no live route named ${write.route} in this workspace`,
            },
          ]);
        }
      }
      return deps.uow(workspaceId).transaction(async ({ settings, audit }) => {
        const { value: current, readable } = await stored(settings);
        if (current.version !== write.version) return conflict();
        // An unreadable row is rewritten even by a clear, so clearing repairs it.
        if (readable && current.route === write.route) return ok(current);
        // Routes are a session-only surface, so there is always a signed-in admin here.
        if (source.actorId === null) {
          throw new Error('a default route change needs a signed-in user');
        }
        const saved = await settings.put(
          DEFAULT_ROUTE_KEY,
          write.version,
          { route: write.route },
          source.actorId,
        );
        if (saved === undefined) return conflict();
        await recordAudit(audit, source, {
          area: 'platform',
          action: 'ai_default_route_changed',
          targetType: 'ai_default_route',
          targetId: workspaceId,
          summary: { before: current.route, after: write.route },
        });
        return ok({ route: write.route, version: saved.after.version });
      });
    },
  };
}
