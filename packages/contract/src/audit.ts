import { z } from 'zod';
import { JsonObject, QueryInt, Timestamp } from './common.js';
import { BoundTime } from './runs.js';

/** The values migration 0020 allows; a contract test keeps them equal to the table's checks. */
export const AUDIT_ACTOR_TYPES = ['user', 'api_key', 'demo_token', 'system'] as const;
export const AUDIT_CHANNELS = ['console', 'api', 'cli', 'scheduler', 'system'] as const;
export const AUDIT_AREAS = [
  'auth',
  'members',
  'api_keys',
  'workflows',
  'secrets',
  'webhooks',
  'schedules',
  'runs',
  'approvals',
  'data',
  'platform',
] as const;
export const AUDIT_OUTCOMES = ['success', 'failure', 'denied'] as const;

export const AUDIT_PAGE_MAX = 200;
export const AUDIT_PAGE_DEFAULT = 50;
/** The most rows one export answers; a wider range is refused with `range_too_large`. */
export const AUDIT_EXPORT_MAX = 50_000;
/** The most events one verify call rehashes; a wider range is refused with `range_too_large`. */
export const AUDIT_VERIFY_MAX = 100_000;

/** Filters shared by the list and the export (REQ-215b); each one set narrows, with AND. */
const AuditFilterShape = {
  from: BoundTime.optional().describe('Only events at or after this time'),
  to: BoundTime.optional().describe('Only events before this time'),
  actorType: z.enum(AUDIT_ACTOR_TYPES).optional().describe('Only events by this kind of actor'),
  actorId: z.string().min(1).max(128).optional().describe('Only events by this user or API key id'),
  area: z.enum(AUDIT_AREAS).optional().describe('Only events in this area'),
  action: z
    .string()
    .regex(/^[a-z][a-z_]{0,63}$/, 'must be an action name')
    .optional()
    .describe('Only events with this action, for example published'),
  targetType: z
    .string()
    .regex(/^[a-z][a-z_]{0,31}$/, 'must be a target type')
    .optional()
    .describe('Only events on this kind of target'),
  targetId: z.string().min(1).max(255).optional().describe('Only events on this target id'),
  channel: z.enum(AUDIT_CHANNELS).optional().describe('Only events through this channel'),
  outcome: z.enum(AUDIT_OUTCOMES).optional().describe('Only events with this outcome'),
};

/** `GET /audit-events` query (REQ-215b). */
export const AuditEventListQuery = z.strictObject({
  ...AuditFilterShape,
  limit: QueryInt.pipe(z.int().min(1).max(AUDIT_PAGE_MAX))
    .default(AUDIT_PAGE_DEFAULT)
    .describe(
      `Rows per page, 1 to ${String(AUDIT_PAGE_MAX)}; default ${String(AUDIT_PAGE_DEFAULT)}`,
    ),
  cursor: z
    .string()
    .min(1)
    .optional()
    .describe("The previous page's next_cursor, with the same filters; opaque"),
});
export type AuditEventListQuery = z.infer<typeof AuditEventListQuery>;

/** `GET /audit-events/export` query: the list's filters and a format; no paging. */
export const AuditExportQuery = z.strictObject({
  ...AuditFilterShape,
  format: z
    .enum(['jsonl', 'csv'])
    .default('jsonl')
    .describe('jsonl (one event per line) or csv; default jsonl'),
});
export type AuditExportQuery = z.infer<typeof AuditExportQuery>;

/** REQ-767: the org-wide filters narrow to one of the org's workspaces too. */
const OrgAuditFilterShape = {
  ...AuditFilterShape,
  workspaceId: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("Only events in this workspace of the org; another org's workspace matches nothing"),
};

/** `GET /org/audit-events` query (REQ-767): the org's events across its workspaces. */
export const OrgAuditEventListQuery = z.strictObject({
  ...OrgAuditFilterShape,
  limit: AuditEventListQuery.shape.limit,
  cursor: AuditEventListQuery.shape.cursor,
});
export type OrgAuditEventListQuery = z.infer<typeof OrgAuditEventListQuery>;

/** `GET /org/audit-events/export` query (REQ-767). */
export const OrgAuditExportQuery = z.strictObject({
  ...OrgAuditFilterShape,
  format: AuditExportQuery.shape.format,
});
export type OrgAuditExportQuery = z.infer<typeof OrgAuditExportQuery>;

/** `GET /audit-events/verify` query: the time range whose events are checked. */
export const AuditVerifyQuery = z.strictObject({
  from: BoundTime.optional().describe('Check events at or after this time'),
  to: BoundTime.optional().describe('Check events before this time'),
});
export type AuditVerifyQuery = z.infer<typeof AuditVerifyQuery>;

/** One audit event (REQ-215). The summary is redacted when written: no secret, key or body. */
export const AuditEvent = z.strictObject({
  id: z.string().describe('Increasing; opaque'),
  occurred_at: Timestamp.describe('UTC, with microseconds'),
  actor_type: z.enum(AUDIT_ACTOR_TYPES),
  actor_id: z.string().nullable().describe('The user or key id; null for the demo token or system'),
  channel: z.enum(AUDIT_CHANNELS),
  area: z.enum(AUDIT_AREAS),
  action: z.string(),
  target_type: z.string().nullable(),
  target_id: z.string().nullable(),
  outcome: z.enum(AUDIT_OUTCOMES),
  // Before and after, redacted when written.
  summary: JsonObject,
  request_id: z.string().nullable(),
  trace_id: z.string().nullable(),
  sealed: z.boolean().describe('True once the sealer has hashed it into the chain'),
});
export type AuditEvent = z.infer<typeof AuditEvent>;

/** One event of the org's audit (REQ-767): an audit event and the workspace it belongs to. */
export const OrgAuditEvent = AuditEvent.extend({
  workspace_id: z.string().describe('The workspace of the org the event belongs to'),
});
export type OrgAuditEvent = z.infer<typeof OrgAuditEvent>;

export const OrgAuditEventList = z.strictObject({
  events: z.array(OrgAuditEvent).describe('Newest first, across the org'),
  next_cursor: z.string().nullable().describe('Pass back as cursor; null on the last page'),
});
export type OrgAuditEventList = z.infer<typeof OrgAuditEventList>;

export const AuditEventList = z.strictObject({
  events: z.array(AuditEvent).describe('Newest first'),
  next_cursor: z.string().nullable().describe('Pass back as cursor; null on the last page'),
});
export type AuditEventList = z.infer<typeof AuditEventList>;

/** Why a verify failed, at the first seal that failed it. */
export const AUDIT_BREAKS = [
  'hash_mismatch',
  'count_mismatch',
  'rows_missing',
  'chain_gap',
  'unsealed_gap',
] as const;

/**
 * `GET /audit-events/verify` (REQ-215b): `verified` when every seal over the range's events
 * rehashes to its stored hash and links to the one before; `broken` names the first that doesn't;
 * `pending` when none of the range's events is sealed yet; `empty` when the range has none.
 */
export const AuditVerifyResult = z.strictObject({
  status: z.enum(['verified', 'broken', 'pending', 'empty']),
  from: Timestamp.nullable(),
  to: Timestamp.nullable(),
  events_checked: z
    .int()
    .nonnegative()
    .describe("Sealed events rehashed, the range's and their seals'"),
  events_unsealed: z.int().nonnegative().describe("The range's events not sealed yet"),
  seals_checked: z.int().nonnegative(),
  seals_retired: z
    .int()
    .nonnegative()
    .describe('Leading seals whose rows retention dropped: linked, not rehashed'),
  first_seq: z.int().positive().nullable(),
  last_seq: z.int().positive().nullable(),
  broken: z
    .strictObject({ seq: z.int().positive(), reason: z.enum(AUDIT_BREAKS) })
    .nullable()
    .describe('The first seal that failed, and why; null unless broken'),
});
export type AuditVerifyResult = z.infer<typeof AuditVerifyResult>;
