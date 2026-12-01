import { FAILURE_TRIGGER } from '@relay/engine';
import type { RunEvent, RunRepository, WorkflowRepository } from '@relay/db';
import type { Logger } from '../observability/logger.js';
import type { ChangeFeedConsumer } from './change-feed-service.js';
import type { TriggerRepositories, TriggerService } from './trigger-service.js';

/** The router's cursor name in run_event_cursors. */
export const FAILURE_CONSUMER = 'failures';

/** What one failed run came to (REQ-238). */
export type FailureRouteOutcome =
  /** Its handler run was queued. */
  | 'routed'
  /** Its handler run already existed: the router saw this event before and rolled back after. */
  | 'duplicate'
  /** The handler is missing, a draft, not an `on_failure` workflow, or refused for good. */
  | 'refused';

/** One workspace's repositories, with the transaction's workspace set to it. */
export type FailureRouteRepositories = TriggerRepositories & {
  readonly runs: Pick<RunRepository, 'createQueued' | 'load'>;
  readonly workflows: Pick<WorkflowRepository, 'getTriggerTarget' | 'getVersion'>;
};

export interface FailureRouterDeps {
  readonly triggers: Pick<TriggerService, 'failureIn'>;
  readonly log: Logger;
  /** Counts each outcome; absent in tests that don't read it. */
  readonly onRoute?: (outcome: FailureRouteOutcome) => void;
}

/**
 * REQ-238, D-511: starts the `on_failure` workflow of each failed run, in the change feed
 * relay's cursor transaction, so a handler run is started exactly once per failed run across
 * restarts and api replicas (the unique index on runs.failure_of backs that up). The handler is
 * the one the failed run's own version names, so a later edit never reroutes an old failure.
 * A handler run that fails is not routed again (D-512): it is a dead letter.
 */
export function createFailureRouter(deps: FailureRouterDeps): ChangeFeedConsumer<{
  readonly failureRoutes: (workspaceId: string) => Promise<FailureRouteRepositories>;
}> {
  return {
    name: FAILURE_CONSUMER,
    async handle(events, { failureRoutes }) {
      const failed = events.filter((e) => e.toStatus === 'failed');
      let scope: { id: string; repos: FailureRouteRepositories } | undefined;
      for (const e of failed) {
        if (scope?.id !== e.workspaceId) {
          scope = { id: e.workspaceId, repos: await failureRoutes(e.workspaceId) };
        }
        await route(scope.repos, e);
      }
    },
  };

  async function route(repos: FailureRouteRepositories, e: RunEvent): Promise<void> {
    if (repos.runs.load === undefined) throw new Error('run loads are not wired');
    // Held against a purge until commit, so failure_of can't point at a deleted run (D-328). A
    // purged run has nothing left to hand over.
    const run = await repos.runs.load(e.runId, { keyShare: true });
    if (run === null || run.triggerType === FAILURE_TRIGGER) return;
    const version = run.workflowVersion ?? null;
    if (version === null) return;
    const def = await repos.workflows.getVersion(run.workflowId, version);
    const handlerId = def?.definition.on_failure?.workflow_id;
    if (handlerId === undefined) return;
    const fields = { workflow_id: run.workflowId, run_id: run.id, handler_id: handlerId };
    const res = await deps.triggers.failureIn(
      repos,
      {
        runId: run.id,
        workflowId: run.workflowId,
        handlerId,
        errorCode: run.error?.code ?? e.errorCode,
        nodeId: run.error?.node_id ?? e.currentNodeId,
        failedAt: run.finishedAt ?? e.createdAt,
      },
      deps.log,
    );
    if (!res.ok) {
      // A publish raced the insert: roll the batch back, and the next pass reads again.
      if (res.error.code === 'workflow_changed') {
        throw new Error(`workflow ${handlerId} changed while routing ${run.id}`);
      }
      deps.log.warn(
        { ...fields, code: res.error.code, message: res.error.message },
        'failure handler refused',
      );
      deps.onRoute?.('refused');
      return;
    }
    const outcome = res.value.replayed === true ? 'duplicate' : 'routed';
    deps.log.info({ ...fields, handler_run_id: res.value.runId, outcome }, 'failure routed');
    deps.onRoute?.(outcome);
  }
}
