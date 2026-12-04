import type { ObjectStore } from '@relay/platform';

export function createMemoryObjectStore(): ObjectStore {
  const objects = new Map<string, Uint8Array>();
  return {
    put(key, bytes) {
      objects.set(key, new Uint8Array(bytes));
      return Promise.resolve();
    },
    get(key) {
      const bytes = objects.get(key);
      return Promise.resolve(bytes === undefined ? undefined : new Uint8Array(bytes));
    },
    delete(key) {
      objects.delete(key);
      return Promise.resolve();
    },
    list(prefix = '') {
      return Promise.resolve([...objects.keys()].filter((key) => key.startsWith(prefix)).sort());
    },
  };
}
