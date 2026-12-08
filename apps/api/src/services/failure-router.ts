import type { RunEvent, RunRepository } from '@relay/db';
import type { Logger } from '../observability/logger.js';
import type { ChangeFeedConsumer } from './change-feed-service.js';
import type { FailureTriggerRepositories, TriggerService } from './trigger-service.js';

/** The router's cursor name in run_event_cursors. */
export const FAILURE_CONSUMER = 'failures';

/** What one failed run came to (REQ-238). */
export type FailureRouteOutcome =
  /** Its handler run was queued. */
  | 'routed'
  /** Its handler run already existed when the event was replayed. */
  | 'duplicate'
  /** The handler is missing, a draft, not an `on_failure` workflow, or refused for good. */
  | 'refused';

/** One workspace's repositories, with the transaction's workspace set to it. */
export type FailureRouteRepositories = FailureTriggerRepositories & {
  readonly runs: Pick<RunRepository, 'loadFailureSource'>;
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
 * restarts and api replicas (the unique index on runs.failure_of backs that up). The failed
 * run's snapshot names the handler, so a later edit cannot reroute an old failure.
 * A handler run that fails is not routed again (D-512): it is a dead letter.
 */
export function createFailureRouter(deps: FailureRouterDeps): ChangeFeedConsumer<{
  readonly failureRoutes: (workspaceId: string) => Promise<FailureRouteRepositories>;
}> {
  return {
    name: FAILURE_CONSUMER,
    async handle(events, { failureRoutes }) {
      const failed = events.filter((e) => e.toStatus === 'failed');
      const reports: (() => void)[] = [];
      let scope: { id: string; repos: FailureRouteRepositories } | undefined;
      for (const e of failed) {
        if (scope?.id !== e.workspaceId) {
          scope = { id: e.workspaceId, repos: await failureRoutes(e.workspaceId) };
        }
        const report = await route(scope.repos, e);
        if (report !== undefined) reports.push(report);
      }
      return () => {
        for (const report of reports) report();
      };
    },
  };

  async function route(
    repos: FailureRouteRepositories,
    e: RunEvent,
  ): Promise<(() => void) | undefined> {
    const run = await repos.runs.loadFailureSource(e.runId);
    if (run === null) return;
    const source = { workflow_id: e.workflowId, run_id: e.runId };
    if (run.kind === 'malformed') {
      return () => {
        deps.log.warn(
          { ...source, code: 'malformed_failure_source', column: run.column },
          'failure handler refused',
        );
        deps.onRoute?.('refused');
      };
    }
    const { handlerId } = run;
    const fields = { ...source, handler_id: handlerId };
    const res = await deps.triggers.failureIn(
      repos,
      {
        runId: e.runId,
        workflowId: e.workflowId,
        handlerId,
        errorCode: run.errorCode ?? e.errorCode,
        nodeId: run.nodeId ?? e.currentNodeId,
        failedAt: run.finishedAt ?? e.createdAt,
        input: run.input,
        succeeded: run.succeeded,
      },
      deps.log,
    );
    if (!res.ok) {
      // A publish raced the insert: roll the batch back, and the next pass reads again.
      if (res.error.code === 'workflow_changed') {
        throw new Error(`workflow ${handlerId} changed while routing ${e.runId}`);
      }
      return () => {
        deps.log.warn(
          { ...fields, code: res.error.code, message: res.error.message },
          'failure handler refused',
        );
        deps.onRoute?.('refused');
      };
    }
    const outcome = res.value.replayed === true ? 'duplicate' : 'routed';
    return () => {
      deps.log.info({ ...fields, handler_run_id: res.value.runId, outcome }, 'failure routed');
      deps.onRoute?.(outcome);
    };
  }
}
