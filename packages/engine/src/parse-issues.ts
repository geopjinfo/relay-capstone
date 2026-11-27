import type { z } from 'zod';

export interface ParseIssue {
  /** Dotted path into the input, '' for the root: `nodes.0.params`. */
  readonly path: string;
  readonly message: string;
}

export function toParseIssues(error: z.ZodError): readonly ParseIssue[] {
  return Object.freeze(
    error.issues.map((issue) =>
      Object.freeze({ path: issue.path.map(String).join('.'), message: issue.message }),
    ),
  );
}

export function describeIssues(issues: readonly ParseIssue[]): string {
  return issues.map((i) => (i.path === '' ? i.message : `${i.path}: ${i.message}`)).join('; ');
}
