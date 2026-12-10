const KEY = 'relay.addons.provider_key';

/**
 * The caller's own model key for the add-ons (REQ-653): sessionStorage only, so it lives as long
 * as this tab and never reaches another tab, localStorage, a cookie or the server's storage.
 */
export interface ProviderKeyStore {
  get(): string | null;
  set(key: string): void;
  clear(): void;
}

export function createProviderKeyStore(storage: Storage | null): ProviderKeyStore {
  // A browser that refuses storage still works for the page's life: the key stays in memory.
  let memory: string | null = null;
  const safe = <T>(fn: (s: Storage) => T, fallback: T): T => {
    if (storage === null) return fallback;
    try {
      return fn(storage);
    } catch {
      return fallback;
    }
  };
  return {
    get: () => safe((s) => s.getItem(KEY), memory),
    set: (key) => {
      memory = key;
      safe((s) => {
        s.setItem(KEY, key);
      }, undefined);
    },
    clear: () => {
      memory = null;
      safe((s) => {
        s.removeItem(KEY);
      }, undefined);
    },
  };
}

/** The tab's own store; null storage where sessionStorage is blocked. */
export function tabProviderKeyStore(): ProviderKeyStore {
  try {
    return createProviderKeyStore(window.sessionStorage);
  } catch {
    // Reading sessionStorage throws where the browser blocks storage.
    return createProviderKeyStore(null);
  }
}
