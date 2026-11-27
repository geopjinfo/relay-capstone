/** Ends an exhaustive switch; a new union variant is a compile error until it's handled. */
export function assertNever(value: never): never {
  // TODO: throw DomainError('unreachable') once errors.ts lands (CODING_STANDARDS §5).
  throw new Error(`unhandled variant: ${JSON.stringify(value)}`);
}
