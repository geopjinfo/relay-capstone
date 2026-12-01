import { z } from 'zod';
import { Timestamp } from './common.js';
import { BoundTime, RUN_TRIGGER_TYPES, RunStatusSchema } from './runs.js';

/**
 * The runs a bulk action takes (REQ-232): the `GET /runs` filters (REQ-225), with the same names,
 * as a JSON object; `status` is an array here. At least one must be given, and they combine
 * with AND. Only runs the action applies to are taken: live runs to cancel, finished to re-run.
 */
export const BulkFilter = z.strictObject({
  workflowId: z.string().min(1).optional().describe('Only runs of this workflow'),
  status: z
    .array(RunStatusSchema)
    .min(1)
    .max(6)
    .optional()
    .describe('Only runs in one of these statuses'),
  trigger: z.enum(RUN_TRIGGER_TYPES).optional().describe('Only runs started this way'),
  errorCode: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,63}$/, 'must be an error code')
    .optional()
    .describe('Only runs that ended with this error.code'),
  createdFrom: BoundTime.optional().describe('Only runs created at or after this time'),
  createdTo: BoundTime.optional().describe('Only runs created before this time'),
  idPrefix: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, 'must be 1 to 64 letters, digits, _ or -')
    .optional()
    .describe('Only runs whose run_id starts with this'),
});

const ExpectedCount = z
  .int()
  .min(0)
  .optional()
  .describe('Refuse with 409 bulk_count_changed unless the filter matches exactly this many runs');

/**
 * `POST /bulk-actions/cancel` (REQ-232, production profile). `confirm` must be true; send the
 * count the preview showed as `expected_count` so a set that changed since is refused.
 */
export const BulkCancelRequest = z.strictObject({
  confirm: z.literal(true),
  filter: BulkFilter,
  expected_count: ExpectedCount,
});

/** `POST /bulk-actions/rerun`: each run re-run as in REQ-230, its own input, `version` for all. */
export const BulkRerunRequest = z.strictObject({
  confirm: z.literal(true),
  filter: BulkFilter,
  version: z.enum(['original', 'current']).default('original'),
  expected_count: ExpectedCount,
});

export const BULK_ACTION_STATUSES = ['queued', 'running', 'done', 'stopped'] as const;

/** A bulk action as it stands; `counts.pending` reaches 0 when it is done or stopped. */
export const BulkAction = z.strictObject({
  bulk_action_id: z.string(),
  action: z.enum(['cancel', 'rerun']),
  status: z.enum(BULK_ACTION_STATUSES),
  filter: BulkFilter,
  version: z.enum(['original', 'current']).nullable(),
  /** Runs the filter matched when it was asked for; that set never changes. */
  total: z.int().min(0),
  counts: z.strictObject({
    pending: z.int().min(0),
    done: z.int().min(0),
    skipped: z.int().min(0),
    failed: z.int().min(0),
  }),
  created_at: Timestamp,
  finished_at: Timestamp.nullable(),
});

/** 202: the action is queued (or done at once when nothing matched). */
export const BulkActionCreated = z.strictObject({
  bulk_action_id: z.string(),
  action: z.enum(['cancel', 'rerun']),
  status: z.enum(BULK_ACTION_STATUSES),
  total: z.int().min(0),
});

export const BulkActionParams = z.strictObject({ bulkActionId: z.string().min(1) });

export type BulkFilter = z.infer<typeof BulkFilter>;
export type BulkCancelRequest = z.infer<typeof BulkCancelRequest>;
export type BulkRerunRequest = z.infer<typeof BulkRerunRequest>;
export type BulkAction = z.infer<typeof BulkAction>;
export type BulkActionCreated = z.infer<typeof BulkActionCreated>;
export type BulkActionParams = z.infer<typeof BulkActionParams>;
