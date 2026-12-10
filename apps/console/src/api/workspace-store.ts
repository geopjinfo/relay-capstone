/**
 * The workspace this tab works in, sent as `X-Relay-Workspace` (REQ-710, REQ-731). Per tab, so
 * two tabs can sit in two workspaces; unset means the api's last used one.
 */
// Arrow-typed members: React's useSyncExternalStore calls get and subscribe detached.
export interface WorkspaceStore {
  get: () => string | null;
  set: (workspaceId: string) => void;
  /** Back to the api's last used workspace: on sign-out, or when the id is no longer usable. */
  clear: () => void;
  subscribe: (listener: () => void) => () => void;
}

const KEY = 'relay.workspace';

export function createWorkspaceStore(storage: Storage): WorkspaceStore {
  const listeners = new Set<() => void>();
  return {
    get: () => storage.getItem(KEY),
    set: (workspaceId) => {
      if (storage.getItem(KEY) === workspaceId) return;
      storage.setItem(KEY, workspaceId);
      for (const listener of listeners) listener();
    },
    clear: () => {
      if (storage.getItem(KEY) === null) return;
      storage.removeItem(KEY);
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
