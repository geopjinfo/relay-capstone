import type { TokenStore } from './token-store.js';

const TOKEN_KEY = 'relay.demo.visitor';
const EXPIRES_KEY = 'relay.demo.visitor_expires';

/**
 * The hosted trial's visitor token (REQ-486), kept for this tab only and apart from the platform
 * token, so a visitor tab never sends one where the other belongs. An expired token reads as none
 * and is dropped right after, so the page falls back to its join screen instead of polling with no
 * token. `set` keeps the stored expiry; only `setVisitor` changes it.
 */
export interface VisitorStore extends TokenStore {
  setVisitor: (token: string, expiresAt: string) => void;
}

export function createVisitorStore(storage: Storage, now: () => number = Date.now): VisitorStore {
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of listeners) listener();
  };
  const clear = (): void => {
    if (storage.getItem(TOKEN_KEY) === null) return;
    storage.removeItem(TOKEN_KEY);
    storage.removeItem(EXPIRES_KEY);
    notify();
  };
  return {
    get: () => {
      const token = storage.getItem(TOKEN_KEY);
      if (token === null) return null;
      const expires = Date.parse(storage.getItem(EXPIRES_KEY) ?? '');
      if (Number.isFinite(expires) && expires > now()) return token;
      // Deferred: get() runs inside renders and subscribers, which must not set state mid-call.
      // Only this expired token goes; a newer one stored meanwhile stays.
      queueMicrotask(() => {
        if (storage.getItem(TOKEN_KEY) === token) clear();
      });
      return null;
    },
    set: (token) => {
      storage.setItem(TOKEN_KEY, token);
      notify();
    },
    setVisitor: (token, expiresAt) => {
      storage.setItem(EXPIRES_KEY, expiresAt);
      storage.setItem(TOKEN_KEY, token);
      notify();
    },
    clear,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
