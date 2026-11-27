export type DomainErrorCode =
  'unreachable' | 'catalog_invalid' | 'seed_invalid' | 'illegal_transition' | 'invalid_argument';

/** A broken invariant inside the engine. Step outcomes are returned as results, never thrown. */
export class DomainError extends Error {
  override readonly name = 'DomainError';

  constructor(
    readonly code: DomainErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
