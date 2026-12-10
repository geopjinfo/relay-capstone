import { DEFAULT_TENANT, runAsTenant } from './request-tenant.js';

/**
 * Runs an inbound call that carries no workspace (REQ-713 part two) as the workspace `find` names
 * from its arguments, passed as one tuple. When nothing matches it answers `onMissing` if given;
 * otherwise it runs as the default workspace, where the same id or token finds nothing either.
 */
export function inWorkspaceOf<A extends readonly unknown[], R>(
  find: (args: NoInfer<A>) => Promise<string | null>,
  fn: (...args: A) => Promise<R>,
  onMissing?: () => R,
): (...args: A) => Promise<R> {
  return async (...args) => {
    const workspaceId = await find(args);
    if (workspaceId === null && onMissing !== undefined) return onMissing();
    return runAsTenant(workspaceId === null ? DEFAULT_TENANT : { workspaceId }, () => fn(...args));
  };
}

/** The same for a call that names nothing to look up: it acts as the default workspace. */
export function inDefaultWorkspace<A extends readonly unknown[], R>(
  fn: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return (...args) => runAsTenant(DEFAULT_TENANT, () => fn(...args));
}
