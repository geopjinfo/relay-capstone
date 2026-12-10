import { AsyncLocalStorage } from 'node:async_hooks';
import type { RunKeyResolver } from '../services/run-key-resolver.js';

/**
 * The value of `relay.workspace_id` for a worker transaction that spans workspaces: the claim,
 * the queue gauges and the outbound webhook sender. The product never gives a workspace this id.
 */
export const ALL_WORKSPACES = '*';

/** A worker transaction ran with no workspace: a code path outside a lease and outside a sweep. */
export class UnscopedWorkerError extends Error {
  override readonly name = 'UnscopedWorkerError';
}

const scope = new AsyncLocalStorage<string>();

/** Runs fn, and every transaction it starts, as one workspace (REQ-714 part two). */
export function inWorkspace<T>(workspaceId: string, fn: () => T): T {
  if (workspaceId === ALL_WORKSPACES || workspaceId === '') {
    throw new UnscopedWorkerError(`not a workspace id: '${workspaceId}'`);
  }
  return scope.run(workspaceId, fn);
}

/** Runs fn as the worker's cross-workspace scope; only claims and sweeps may use it. */
export function acrossWorkspaces<T>(fn: () => T): T {
  return scope.run(ALL_WORKSPACES, fn);
}

/**
 * What the worker's units of work set as `relay.workspace_id`. Throws outside a scope, so a new
 * code path that forgets one fails its first transaction instead of acting in no workspace.
 */
export function workerScope(): string {
  const current = scope.getStore();
  if (current === undefined) {
    throw new UnscopedWorkerError(
      'no workspace scope: a worker transaction ran outside a lease or a cross-workspace sweep',
    );
  }
  return current;
}

/**
 * A per-workspace call made outside a lease (the eval runner opening a run key) runs in the
 * workspace it names, so the scoped units of work under it set that workspace.
 */
export function inNamedWorkspace<T>(
  fn: (workspaceId: string) => Promise<T>,
): (workspaceId: string) => Promise<T> {
  return (workspaceId) => inWorkspace(workspaceId, () => fn(workspaceId));
}

/** The eval runner's run keys: eval runs aren't leases, so each read takes its run's workspace. */
export function evalRunKeysOf(runKeys: RunKeyResolver): RunKeyResolver {
  return { open: inNamedWorkspace((ws) => runKeys.open(ws)) };
}
