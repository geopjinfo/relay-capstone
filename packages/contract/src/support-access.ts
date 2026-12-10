import { z } from 'zod';
import { Timestamp } from './common.js';
import { RUN_TRIGGER_TYPES, RunStatusSchema, StepStatusSchema } from './runs.js';
import { WorkflowStatus } from './workflows.js';

// Support access (REQ-781): an org's owner or admin grants the platform operator time-boxed,
// read-only access; the operator's reads return metadata, never payloads (D-2194).

/** The longest grant, in hours: 7 days (D-2193). The table's check holds the same bound. */
export const SUPPORT_GRANT_MAX_HOURS = 168;

export const SupportGrantRequest = z.strictObject({
  hours: z.int().min(1).max(SUPPORT_GRANT_MAX_HOURS).describe('How long the grant lasts'),
});
export type SupportGrantRequest = z.infer<typeof SupportGrantRequest>;

export const SupportGrant = z.object({
  id: z.string(),
  granted_by: z.string().describe('The user id of the owner or admin who granted it'),
  created_at: Timestamp,
  expires_at: Timestamp,
});
export type SupportGrant = z.infer<typeof SupportGrant>;

export const SupportGrantList = z.object({
  grants: z.array(SupportGrant).describe('Active grants only, latest expiry first'),
});
export type SupportGrantList = z.infer<typeof SupportGrantList>;

export const SupportGrantParams = z.object({
  grantId: z.string().regex(/^sgr_[A-Za-z0-9-]{1,64}$/),
});

const Workspace = z.string().describe('The workspace the row was read in');

export const SupportWorkflow = z.object({
  workspace_id: Workspace,
  id: z.string(),
  name: z.string(),
  status: WorkflowStatus,
  published_version: z.int().nullable(),
  created_at: Timestamp,
  updated_at: Timestamp,
});

export const SupportWorkflowList = z.object({
  expires_at: Timestamp.describe('When the grant used for this read ends'),
  workflows: z.array(SupportWorkflow),
});
export type SupportWorkflowList = z.infer<typeof SupportWorkflowList>;

const Failure = z.object({ code: z.string(), message: z.string() }).nullable();

export const SupportRun = z.object({
  workspace_id: Workspace,
  id: z.string(),
  workflow_id: z.string(),
  workflow_name: z.string(),
  status: RunStatusSchema,
  trigger_type: z.enum(RUN_TRIGGER_TYPES),
  error: Failure,
  created_at: Timestamp,
  started_at: Timestamp.nullable(),
  finished_at: Timestamp.nullable(),
});
export type SupportRun = z.infer<typeof SupportRun>;

export const SupportRunList = z.object({
  expires_at: Timestamp,
  runs: z.array(SupportRun).describe('The newest 50 runs of each workspace'),
});
export type SupportRunList = z.infer<typeof SupportRunList>;

export const SupportStep = z.object({
  step_seq: z.int(),
  node_id: z.string(),
  node_type: z.string(),
  status: StepStatusSchema,
  attempt: z.int(),
  error: Failure,
  started_at: Timestamp,
  finished_at: Timestamp.nullable(),
});

export const SupportRunDetail = z.object({
  expires_at: Timestamp,
  run: SupportRun,
  steps: z.array(SupportStep),
});
export type SupportRunDetail = z.infer<typeof SupportRunDetail>;

export const SupportRunParams = z.object({
  orgId: z.string().regex(/^org_[A-Za-z0-9_-]{1,64}$/),
  workspaceId: z.string().regex(/^ws_[A-Za-z0-9_-]{1,64}$/),
  runId: z.string().regex(/^run_[A-Za-z0-9-]{1,64}$/),
});
