import * as z from 'zod/mini';

/**
 * A workspace's run retention (REQ-267, production profile): days after a run finished that it
 * is kept, then purged with its steps and approvals. Null keeps every run, the default (D-123).
 */
export const RetentionSettings = z.strictObject({
  run_retention_days: z
    .nullable(z.int().check(z.minimum(1), z.maximum(3650)))
    .check(z.describe('Days a finished run is kept, 1 to 3650; null keeps every run')),
});

export type RetentionSettings = z.infer<typeof RetentionSettings>;

/**
 * `POST /runs/{runId}/erase` (REQ-267 part two, production profile): deletes one finished run
 * now, with its steps and approvals, whatever the retention. `confirm` must be true.
 */
export const EraseRunRequest = z.strictObject({
  confirm: z
    .literal(true)
    .check(z.describe('Must be true: the run and its data are gone for good')),
});
export type EraseRunRequest = z.infer<typeof EraseRunRequest>;

export const EraseRunResponse = z.strictObject({
  run_id: z.string(),
  erased: z.literal(true),
});
export type EraseRunResponse = z.infer<typeof EraseRunResponse>;

/**
 * `POST /data/erasure` (REQ-267 part two, production profile): erases the finished runs whose
 * stored data mentions `subject` (an email address, a customer id), matched case-insensitively
 * as a substring. One call erases up to one batch; repeat while `more` is true or `held` or
 * `live` is above zero. The subject itself is never stored or logged.
 */
export const SubjectErasureRequest = z.strictObject({
  subject: z.string().check(
    z.trim(),
    z.minLength(3),
    z.maxLength(320),
    // Matched against stored JSON text, where a quote, a backslash or a control character
    // would be escaped and never match.
    z.refine((v) => {
      for (let i = 0; i < v.length; i += 1) {
        const c = v.charCodeAt(i);
        if (c < 0x20 || c === 0x22 || c === 0x5c) return false;
      }
      return true;
    }, 'no quotes, backslashes or control characters'),
    z.describe('Text that identifies the person, such as an email address; at least 3 characters'),
  ),
  confirm: z.literal(true).check(z.describe('Must be true: the matching runs are gone for good')),
});
export type SubjectErasureRequest = z.infer<typeof SubjectErasureRequest>;

export const SubjectErasureResponse = z.strictObject({
  erased: z.int().check(z.minimum(0), z.describe('Finished runs deleted by this call')),
  held: z
    .int()
    .check(
      z.minimum(0),
      z.describe('Finished matching runs another transaction held; call again to erase them'),
    ),
  live: z
    .int()
    .check(
      z.minimum(0),
      z.describe('Matching runs not finished yet, so not erased; call again once they end'),
    ),
  more: z.boolean().check(z.describe('The batch was full, so more matching runs may remain')),
});
export type SubjectErasureResponse = z.infer<typeof SubjectErasureResponse>;
