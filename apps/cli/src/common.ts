import { WorkflowDefinition } from '@relay/contract';
import type { RequestBody } from '@relay/sdk';

/** Exit codes, stable for scripts and CI (REQ-228, REQ-502). */
export const EXIT = { ok: 0, failed: 1, usage: 2, timeout: 3, changed: 4 } as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export class UsageError extends Error {}

/** `404 not_found: Workflow wf_x not found`, from the api's error body or the bare status. */
export function describeError(status: number, error: unknown): string {
  if (typeof error === 'object' && error !== null && 'error' in error) {
    const inner: unknown = error.error;
    if (typeof inner === 'object' && inner !== null && 'code' in inner && 'message' in inner) {
      return `${String(status)} ${String(inner.code)}: ${String(inner.message)}`;
    }
  }
  return `HTTP ${String(status)}`;
}

export function jsonObject(text: string, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new UsageError(`${what} is not valid JSON`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new UsageError(`${what} must be a JSON object`);
  }
  return Object.fromEntries(Object.entries(value));
}

export type DefinitionBody = RequestBody<'/workflows/validate', 'post'>;

/** The file as read is the body: the contract's schema only checks its shape first. */
export const isDefinition = (value: unknown): value is DefinitionBody =>
  WorkflowDefinition.safeParse(value).success;

/** Prints the contract's issues for a file that isn't a definition. */
export function printShapeIssues(definition: unknown, out: (line: string) => void): void {
  for (const issue of WorkflowDefinition.safeParse(definition).error?.issues ?? []) {
    out(`error invalid_request: ${issue.path.join('.') || '(root)'}: ${issue.message}`);
  }
  out('invalid');
}

/** An api refusal, already worded: the first line and then publish-style details. */
export class ApiFailure extends Error {
  constructor(readonly lines: readonly string[]) {
    super(lines[0] ?? 'api error');
  }
}

export function apiFailure(status: number, error: unknown): ApiFailure {
  const lines = [describeError(status, error)];
  if (typeof error === 'object' && error !== null && 'error' in error) {
    const inner: unknown = error.error;
    const details: unknown =
      typeof inner === 'object' && inner !== null && 'details' in inner ? inner.details : [];
    const list: readonly unknown[] = Array.isArray(details) ? details : [];
    for (const d of list) {
      if (typeof d === 'object' && d !== null && 'code' in d && 'message' in d) {
        lines.push(`  ${String(d.code)}: ${String(d.message)}`);
      }
    }
  }
  return new ApiFailure(lines);
}

interface Validation {
  readonly valid: boolean;
  readonly errors: readonly { readonly code: string; readonly message: string }[];
  readonly warnings: readonly { readonly code: string; readonly message: string }[];
  readonly lint: readonly {
    readonly code: string;
    readonly path: string;
    readonly message: string;
  }[];
}

/** `POST /workflows/validate`'s answer, one line each, then the verdict. */
export function printValidation(data: Validation, out: (line: string) => void): void {
  for (const e of data.errors) out(`error ${e.code}: ${e.message}`);
  for (const w of data.warnings) out(`warning ${w.code}: ${w.message}`);
  // Advice only (REQ-573): it never changes the verdict or the exit code.
  for (const l of data.lint) out(`lint ${l.code} ${l.path}: ${l.message}`);
  out(data.valid ? 'valid' : 'invalid');
}
