import { z } from 'zod';

/**
 * What `relay preview --report` writes and `relay preview-comment` reads. The comment job runs with
 * a write token but never checks out the pull request, and the file comes from a job the pull
 * request controls, so it is data checked against these bounds and rendered here, never Markdown
 * passed through.
 */
// The report holds only what one comment shows (at most 60,000 characters), so these bounds
// sit above anything an honest preview writes.
const Text = z.string().max(60_000);
const Lines = z.array(Text).max(60_000);
const Count = z.int().min(0).max(1_000_000);

const CaseResult = z.strictObject({
  name: Text,
  status: z.enum(['passed', 'failed', 'invalid']),
  lines: Lines,
});

const FileReport = z.strictObject({
  path: Text,
  change: z.enum(['added', 'changed', 'deleted', 'tests']),
  id: Text.nullable(),
  verdict: z.enum(['valid', 'invalid', 'deleted']),
  problems: Lines,
  diff: Lines,
  narration: z.strictObject({
    before: Text.nullable(),
    after: Text.nullable(),
  }),
  cases: z.array(CaseResult).max(100),
  notRun: z.array(Text).max(60_000).optional(),
});

export const PreviewReport = z.strictObject({
  version: z.literal(1),
  base: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/),
  totals: z.strictObject({
    workflows: Count,
    valid: Count,
    invalid: Count,
    deleted: Count,
    cases: Count,
    passed: Count,
  }),
  reports: z.array(FileReport).max(60_000),
  left: z.array(Text).max(10),
  leftCount: Count,
});
export type PreviewReport = z.infer<typeof PreviewReport>;
