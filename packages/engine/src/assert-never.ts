/** Ends an exhaustive switch; a new union variant is a compile error until it's handled. */
export function assertNever(value: never): never {
  // TODO(REQ-003): throw DomainError('unreachable') once errors.ts and its codes land (CODING_STANDARDS §5).
  throw new Error(`unhandled variant: ${JSON.stringify(value)}`);
}
