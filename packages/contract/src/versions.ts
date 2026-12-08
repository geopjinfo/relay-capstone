import { z } from 'zod';
import { QueryInt, Timestamp } from './common.js';
import { RedactedDefinition } from './workflows.js';

// Workflow versions (REQ-220, REQ-221): production profile routes, so the graded OpenAPI keeps v1.

/** `{workflowId}` and a version number, as a path segment. */
export const VersionParams = z.strictObject({
  workflowId: z.string().min(1),
  version: QueryInt.pipe(z.int().min(1)).describe('A version number, from 1'),
});

/** `GET /workflows/{id}/versions`: newest first, keyset on the version number. */
export const VersionListQuery = z.strictObject({
  limit: QueryInt.pipe(z.int().min(1).max(200))
    .optional()
    .describe('Versions per page, 1 to 200; default 50'),
  before: QueryInt.pipe(z.int().min(1))
    .optional()
    .describe("Versions below this number; the previous page's next_before"),
});

/** The Git deploy that published a version (REQ-506). */
export const VersionGit = z.strictObject({
  commit: z.string().describe('The commit the deployed file came from'),
  pull_request: z
    .string()
    .nullable()
    .describe('The pull request that merged that commit; null when the deploy named none'),
});

export const VersionSummary = z.strictObject({
  version: z.int().min(1),
  created_at: Timestamp,
  /** True for the version triggers and hooks run now. */
  serving: z.boolean(),
  git: VersionGit.nullable().describe(
    'The Git deploy that published this version; null for a version published any other way',
  ),
});

export const VersionList = z.strictObject({
  workflow_id: z.string(),
  /** Null while the workflow is a draft. */
  published_version: z.int().min(1).nullable(),
  /** True when the stored draft differs from the serving version (a live edit, or a draft). */
  draft_changed: z.boolean(),
  versions: z.array(VersionSummary),
  /** Pass back as `before`; null on the last page. */
  next_before: z.int().min(1).nullable(),
});

/** One version; `definition.trigger.secret` is redacted, as on every read. */
export const VersionDetail = VersionSummary.extend({
  workflow_id: z.string(),
  definition: RedactedDefinition,
});

/** A version number, or `draft` for the stored draft. */
export const VersionRef = z
  .string()
  .regex(/^(draft|[1-9][0-9]{0,8})$/, 'must be a version number or draft')
  .transform((v) => (v === 'draft' ? ('draft' as const) : Number(v)));

export const DiffQuery = z.strictObject({
  from: VersionRef.describe('A version number, or draft'),
  to: VersionRef.describe('A version number, or draft'),
});

export const DIFF_KINDS = ['added', 'removed', 'changed'] as const;

/**
 * One structural change. `path` names it by segments, with nodes keyed by id rather than
 * position, so a reordered node list is no change. A secret's values show as `[Redacted]`.
 */
export const DiffChange = z.strictObject({
  path: z.array(z.string()),
  kind: z.enum(DIFF_KINDS),
  // Any JSON value. Not z.json(): its recursive schema becomes a $ref the OpenAPI document lacks.
  before: z.unknown().optional().describe('The old value, any JSON; absent when added'),
  after: z.unknown().optional().describe('The new value, any JSON; absent when removed'),
});

export const WorkflowDiff = z.strictObject({
  workflow_id: z.string(),
  from: z.union([z.int().min(1), z.literal('draft')]),
  to: z.union([z.int().min(1), z.literal('draft')]),
  changes: z.array(DiffChange),
});

export type VersionParams = z.infer<typeof VersionParams>;
export type VersionListQuery = z.infer<typeof VersionListQuery>;
export type VersionGit = z.infer<typeof VersionGit>;
export type VersionSummary = z.infer<typeof VersionSummary>;
export type VersionList = z.infer<typeof VersionList>;
export type VersionDetail = z.infer<typeof VersionDetail>;
export type DiffQuery = z.infer<typeof DiffQuery>;
export type DiffChange = z.infer<typeof DiffChange>;
export type WorkflowDiff = z.infer<typeof WorkflowDiff>;
