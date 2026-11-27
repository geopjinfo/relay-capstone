/** Holds the demo token for this tab only (REQ-038, SAD 5.5). */
// Arrow-typed members: React's useSyncExternalStore calls get and subscribe detached.
export interface TokenStore {
  get: () => string | null;
  set: (token: string) => void;
  clear: () => void;
  subscribe: (listener: () => void) => () => void;
}

const KEY = 'relay.token';

export function createTokenStore(storage: Storage): TokenStore {
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of listeners) listener();
  };
  return {
    get: () => storage.getItem(KEY),
    set: (token) => {
      storage.setItem(KEY, token);
      notify();
    },
    clear: () => {
      if (storage.getItem(KEY) === null) return;
      storage.removeItem(KEY);
      notify();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
