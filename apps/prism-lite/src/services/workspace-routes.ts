import { missedRequirement } from '../domain/data-controls.js';
import { diffRoute } from '../domain/route-diff.js';
import type {
  ProviderModelList,
  RouteChange,
  RouteHistory,
  RouteInput,
  RouteRetire,
  RouteVersion,
} from '../provider-connection-dependencies.js';
import type { AddOutcome, RouteRepository } from '../repositories/route-repository.js';

export type RouteRefusal =
  | {
      readonly kind: 'invalid_step';
      readonly index: number;
      readonly reason:
        'unknown_connection' | 'unknown_model' | 'no_structured_output' | 'data_controls';
    }
  | { readonly kind: 'cache_zero_retention' }
  | { readonly kind: 'conflict'; readonly latest: number }
  | { readonly kind: 'route_limit' }
  | { readonly kind: 'version_limit' }
  | { readonly kind: 'not_found' };

interface Deps {
  readonly repo: RouteRepository;
  /** The connection's catalog, as REQ-414 reads it from the operator's allowlist. */
  readonly models: (
    workspaceId: string,
    connectionId: string,
  ) => Promise<ProviderModelList | undefined>;
}

function changeOf(outcome: Extract<AddOutcome, { kind: 'ok' }>): RouteChange {
  const { route, previous } = outcome;
  return {
    route,
    previousVersion: previous?.version ?? null,
    changes: diffRoute(previous?.steps ?? [], route.steps),
  };
}

/** Workspace routes (REQ-415): named, versioned chains over the workspace's own connections. */
export function createWorkspaceRoutes({ repo, models }: Deps) {
  /**
   * Each step must name a connection of this workspace and one of its catalog models that
   * supports structured output (REQ-414); a connection's catalog is read once per save.
   */
  async function checkSteps(
    workspaceId: string,
    steps: RouteInput['steps'],
    requires: RouteInput['requires'],
  ): Promise<RouteRefusal | undefined> {
    const catalogs = new Map<string, ProviderModelList | undefined>();
    for (const [index, step] of steps.entries()) {
      if (!catalogs.has(step.connectionId)) {
        catalogs.set(step.connectionId, await models(workspaceId, step.connectionId));
      }
      const catalog = catalogs.get(step.connectionId);
      if (catalog === undefined)
        return { kind: 'invalid_step', index, reason: 'unknown_connection' };
      const model = catalog.models.find((m) => m.model === step.model);
      if (model === undefined) return { kind: 'invalid_step', index, reason: 'unknown_model' };
      if (!model.structuredOutput) {
        return { kind: 'invalid_step', index, reason: 'no_structured_output' };
      }
      // A catalog read without controls is an older shape; it offers nothing (REQ-420).
      const controls = catalog.dataControls ?? {
        region: null,
        zeroRetention: false,
        dataCollection: null,
      };
      if (missedRequirement(controls, requires) !== undefined) {
        return { kind: 'invalid_step', index, reason: 'data_controls' };
      }
    }
    return undefined;
  }

  return {
    list(workspaceId: string): Promise<RouteVersion[]> {
      return repo.list(workspaceId);
    },
    async history(workspaceId: string, alias: string): Promise<RouteHistory | undefined> {
      const versions = await repo.history(workspaceId, alias);
      return versions === undefined ? undefined : { alias, versions };
    },
    async save(
      workspaceId: string,
      alias: string,
      input: RouteInput,
    ): Promise<RouteChange | RouteRefusal> {
      // A route that must leave nothing behind can't keep its answers in prism.cache (REQ-422).
      if (input.cache === true && input.requires?.zeroRetention === true) {
        return { kind: 'cache_zero_retention' };
      }
      const refused = await checkSteps(workspaceId, input.steps, input.requires);
      if (refused !== undefined) return refused;
      const outcome = await repo.add(
        workspaceId,
        alias,
        input.steps,
        input.expectedVersion,
        input.requires,
        input.cache === true,
      );
      return outcome.kind === 'ok' ? changeOf(outcome) : outcome;
    },
    async retire(
      workspaceId: string,
      alias: string,
      input: RouteRetire,
    ): Promise<RouteChange | RouteRefusal> {
      const outcome = await repo.add(workspaceId, alias, [], input.expectedVersion);
      return outcome.kind === 'ok' ? changeOf(outcome) : outcome;
    },
  };
}

export type WorkspaceRoutes = ReturnType<typeof createWorkspaceRoutes>;
