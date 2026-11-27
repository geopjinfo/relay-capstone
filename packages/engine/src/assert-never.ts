import { DomainError } from './errors.js';

/** Ends an exhaustive switch; a new union variant is a compile error until it's handled. */
export function assertNever(value: never): never {
  throw new DomainError('unreachable', `unhandled variant: ${JSON.stringify(value)}`);
}
