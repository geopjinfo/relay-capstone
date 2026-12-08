import type { ErrorBody, WorkflowRisk, WorkflowRiskQuery } from '@relay/contract';
import type { RiskView } from '../services/workflow-risk.js';
import type { WorkflowRiskService } from '../services/workflow-risk-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface WorkflowRiskController {
  risk(workflowId: string, query: WorkflowRiskQuery): Promise<HttpResult<WorkflowRisk | ErrorBody>>;
}

export function toWireRisk(workflowId: string, version: number | null, r: RiskView): WorkflowRisk {
  return {
    workflow_id: workflowId,
    version,
    level: r.level,
    score: r.score,
    reasons: r.reasons.map((x) => ({
      touch: x.touch,
      node_id: x.nodeId,
      points: x.points,
      guards: [...x.guards],
      text: x.text,
    })),
  };
}

export function createWorkflowRiskController(service: WorkflowRiskService): WorkflowRiskController {
  return {
    async risk(workflowId, query) {
      const res = await service.risk(workflowId, {
        ...(query.version === undefined ? {} : { version: query.version }),
        draft: query.draft ?? false,
      });
      if (!res.ok) return toErrorResult(res.error);
      const v = res.value;
      return { status: SUCCESS_STATUS.workflowRisk, body: toWireRisk(v.workflowId, v.version, v) };
    },
  };
}
