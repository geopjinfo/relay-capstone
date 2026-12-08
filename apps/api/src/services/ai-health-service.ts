import { AI_HEALTH_DEFAULT_DAYS, AI_HEALTH_RUN_CAP, type AiHealthNode } from '@relay/contract';
import type { AiHealthRepository, UnitOfWork, WorkflowRepository } from '@relay/db';
import { aiHealthNodes, aiNodeShapes } from './ai-health.js';
import { fail, ok, type Result } from './result.js';

export interface AiHealthRepositories {
  readonly workflows: Pick<WorkflowRepository, 'get' | 'getVersion'>;
  readonly aiHealth: AiHealthRepository;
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

const DAY_MS = 86_400_000;

/**
 * A workflow's `ai` step health (REQ-376, D-1811): the serving version's nodes (the draft's when
 * none is published) against the ended `ai` steps of its newest runs in the window. Read-only.
 */
export function createAiHealthService(deps: {
  readonly uow: UnitOfWork<AiHealthRepositories>;
  readonly now?: () => Date;
  readonly runCap?: number;
}): AiHealthService {
  const now = deps.now ?? (() => new Date());
  const runCap = deps.runCap ?? AI_HEALTH_RUN_CAP;
  return {
    async health(workflowId, asked) {
      const days = asked ?? AI_HEALTH_DEFAULT_DAYS;
      const since = new Date(now().getTime() - days * DAY_MS);
      return deps.uow.transaction(async ({ workflows, aiHealth }) => {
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
        const read = await aiHealth.read(workflowId, since, fields, runCap);
        return ok({
          workflowId,
          version,
          days,
          since,
          runsRead: read.runsRead,
          capped: read.capped,
          nodes: aiHealthNodes(shapes, read.steps),
        });
      });
    },
  };
}
