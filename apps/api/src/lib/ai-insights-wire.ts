import type { AiInsights } from '@relay/contract';
import type { InsightSuggestion, Insights } from './ai-insights.js';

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

/** The insights as `GET /ai/insights` answers them, and as a weekly digest stores them (REQ-599). */
export function insightsWire(v: Insights): AiInsights {
  return {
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
  };
}
