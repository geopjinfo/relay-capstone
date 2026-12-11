import { AI_HEALTH_DEFAULT_DAYS, AI_HEALTH_RUN_CAP, type AiHealthNode } from '@relay/contract';
import type {
  AiDriftRepository,
  AiHealthRepository,
  UnitOfWork,
  WorkflowRepository,
} from '@relay/db';
import { aiHealthNodes, aiNodeShapes } from '../lib/ai-health.js';
import { fail, ok, type Result } from './result.js';

export interface AiHealthRepositories {
  readonly workflows: Pick<WorkflowRepository, 'get' | 'getVersion'>;
  readonly aiHealth: AiHealthRepository;
  /** Present only with RELAY_AI_DRIFT on (REQ-376 part two). */
  readonly aiDrift?: Pick<AiDriftRepository, 'newestFor'>;
}

export interface AiHealthView {
  readonly workflowId: string;
  /** The version whose nodes and enums were read; null for the draft. */
  readonly version: number | null;
  readonly days: number;
  readonly since: Date;
  readonly runsRead: number;
  readonly capped: boolean;
  readonly nodes: readonly AiHealthNode[];
}

export interface AiHealthService {
  /** `days` left out: the default window. */
  health(workflowId: string, days?: number): Promise<Result<AiHealthView>>;
}

/**
 * A workflow's `ai` step health (REQ-376, D-1811): the serving version's nodes (the draft's when
 * none is published) against the ended `ai` steps of its newest runs in the window. Read-only.
 */
export function createAiHealthService(deps: {
  readonly uow: UnitOfWork<AiHealthRepositories>;
  readonly runCap?: number;
}): AiHealthService {
  const runCap = deps.runCap ?? AI_HEALTH_RUN_CAP;
  return {
    async health(workflowId, asked) {
      const days = asked ?? AI_HEALTH_DEFAULT_DAYS;
      return deps.uow.transaction(async ({ workflows, aiHealth, aiDrift }) => {
        const wf = await workflows.get(workflowId);
        if (wf === null) return fail('not_found', `Workflow ${workflowId} not found`);
        let definition = wf.definition;
        const version = wf.publishedVersion;
        if (version !== null) {
          const v = await workflows.getVersion(workflowId, version);
          if (v === null)
            return fail('not_found', `Workflow ${workflowId} has no version ${String(version)}`);
          definition = v.definition;
        }
        const shapes = aiNodeShapes(definition);
        const fields = [...new Set(shapes.flatMap((s) => s.enums.map((e) => e.field)))];
        const read = await aiHealth.read(workflowId, days, fields, runCap);
        // A flag's day counts when it falls in the window, by the same clock as the runs.
        const drifts =
          aiDrift === undefined
            ? []
            : await aiDrift.newestFor(workflowId, read.since.toISOString().slice(0, 10));
        return ok({
          workflowId,
          version,
          days,
          since: read.since,
          runsRead: read.runsRead,
          capped: read.capped,
          nodes: aiHealthNodes(shapes, read.steps, drifts),
        });
      });
    },
  };
}
