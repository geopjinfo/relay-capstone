import type { AiInsights, ErrorBody } from '@relay/contract';
import type { InsightSuggestion } from '../lib/ai-insights.js';
import type { AiInsightService } from '../services/ai-insight-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface AiInsightController {
  insights(asOf?: string): Promise<HttpResult<AiInsights | ErrorBody>>;
}

// Each suggestion opens the page whose setting it names; nothing is changed from here.
const USAGE = '#/ai/usage';
const workflowLink = (id: string) => `#/workflows/${encodeURIComponent(id)}`;

function suggestion(s: InsightSuggestion): AiInsights['suggestions'][number] {
  switch (s.kind) {
    case 'cap_repair_calls':
      return {
        kind: s.kind,
        workflow_id: s.workflowId,
        saving_micros: s.savingMicros.toString(),
        link: workflowLink(s.workflowId),
      };
    case 'cheaper_model':
      return {
        kind: s.kind,
        workflow_id: s.workflowId,
        model: s.model,
        cheaper_model: s.cheaperModel,
        saving_micros: s.savingMicros.toString(),
        link: workflowLink(s.workflowId),
      };
    case 'budget_change':
      return {
        kind: s.kind,
        workflow_id: s.workflowId,
        status: s.status,
        hit_on: s.hitOn,
        link: USAGE,
      };
    case 'review_anomalies':
      return { kind: s.kind, count: s.count, link: USAGE };
  }
}

export function createAiInsightController(service: AiInsightService): AiInsightController {
  return {
    async insights(asOf) {
      const res = await service.insights(asOf);
      if (!res.ok) return toErrorResult(res.error);
      const v = res.value;
      return {
        status: SUCCESS_STATUS.getAiInsights,
        body: {
          from: v.from,
          to: v.to,
          week_micros: v.weekMicros.toString(),
          prior_week_micros: v.priorMicros.toString(),
          change_pct: v.changePct,
          workflows: v.workflows.map((w) => ({
            workflow_id: w.workflowId,
            week_micros: w.weekMicros,
            prior_week_micros: w.priorMicros,
            calls: w.calls,
            repair_micros: w.repairMicros,
            top_model: w.topModel,
          })),
          open_anomalies: v.openAnomalies,
          suggestions: v.suggestions.map(suggestion),
          summary: { text: v.summary, source: 'template' },
        },
      };
    },
  };
}
