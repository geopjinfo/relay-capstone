import { newWorkflowId } from './workflow-id.js';

/** A new org or workspace id: the prefix and a ULID, as workflow ids are (REQ-730). */
export function newTenantId(prefix: 'org' | 'ws'): string {
  return `${prefix}_${newWorkflowId().slice('wf_'.length)}`;
}
