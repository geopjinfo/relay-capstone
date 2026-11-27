import type { Workflow, WorkflowSummary } from '@relay/contract';
import type { PublishWarning } from '@relay/engine';
import { redactDefinition } from '../lib/redact.js';
import type { WorkflowView } from '../services/workflow-service.js';

const iso = (d: Date): string => d.toISOString();

export function toWorkflowSummary(wf: WorkflowView): WorkflowSummary {
  return {
    id: wf.id,
    name: wf.name,
    description: wf.description,
    status: wf.status,
    trigger_type: wf.definition.trigger.type,
    created_at: iso(wf.createdAt),
    updated_at: iso(wf.updatedAt),
    published_at: wf.publishedAt === null ? null : iso(wf.publishedAt),
  };
}

export function toWorkflow(wf: WorkflowView, warnings?: readonly PublishWarning[]): Workflow {
  return {
    ...toWorkflowSummary(wf),
    definition: redactDefinition(wf.definition),
    ...(warnings === undefined ? {} : { warnings: warnings.map((w) => ({ ...w })) }),
  };
}
