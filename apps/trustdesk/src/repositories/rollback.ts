// TrustDesk takes no workspace packages, so this is a copy of prism-lite's; change both together.
/** The part of a pg client a rollback needs. */
export interface RollbackClient {
  query(text: string): Promise<unknown>;
}

/**
 * Rolls back after `err`, which the caller still throws. A failed rollback becomes `err`'s cause
 * when it has none, and is returned so the client can be released with it and dropped by pg.
 */
export async function rollbackAfter(
  client: RollbackClient,
  err: unknown,
): Promise<Error | undefined> {
  try {
    await client.query('ROLLBACK');
    return undefined;
  } catch (rollbackErr) {
    const broken = rollbackErr instanceof Error ? rollbackErr : new Error('rollback failed');
    if (err instanceof Error && err.cause === undefined) err.cause = broken;
    return broken;
  }
}
