import { describe, expect, it, vi } from 'vitest';
import type { CatalogResponse } from '@relay/contract';
import {
  cacheContract,
  objectStoreContract,
} from '../../../../../test/harness/platform-contract.js';
import { createMemoryCache } from '../../../src/adapters/memory-cache.js';
import { createMemoryObjectStore } from '../../../src/adapters/memory-object-store.js';
import { createCatalogController } from '../../../src/controllers/catalog-controller.js';
import { permissionFor, type RoutePermission } from '../../../src/routes/route-scopes.js';
import {
  createSessionAuth,
  SESSION_TOUCH_DEBOUNCE_SECONDS,
  type SessionAuthDeps,
} from '../../../src/services/session-auth-service.js';

describe('in-memory cache contract', () => {
  cacheContract(() => {
    let time = 0;
    return {
      cache: createMemoryCache({ now: () => time }),
      advance: (ms) => {
        time += ms;
      },
    };
  });

  it('REQ-586a: writes reclaim unread expired entries before applying capacity', () => {
    let time = 0;
    const cache = createMemoryCache({ now: () => time, clearAtCapacity: 2 });
    cache.put('live', 'keep');
    cache.put('expired', 'discard', 10);

    time = 10;
    cache.put('new', 'added');

    expect(cache.get('live')).toBe('keep');
    expect(cache.get('new')).toBe('added');
    expect(cache.get('expired')).toBeUndefined();
  });

  it('REQ-586a: the default cache evicts its oldest entry at capacity', () => {
    const cache = createMemoryCache<number>();
    for (let key = 0; key < 10_000; key += 1) cache.put(String(key), key);

    cache.put('1', -1);
    expect(cache.get('0')).toBe(0);

    cache.put('overflow', 10_000);
    expect(cache.get('0')).toBeUndefined();
    expect(cache.get('1')).toBe(-1);
    expect(cache.get('overflow')).toBe(10_000);
  });
});

describe('in-memory object store contract', () => {
  objectStoreContract(createMemoryObjectStore);
});

it('REQ-586a: the catalog is built at startup, reused, and rebuilt after invalidation', () => {
  const cache = createMemoryCache<CatalogResponse>();
  const pack = { nodes: [], triggers: [] };
  const controller = createCatalogController({ pack, extension: null }, cache);
  const first = cache.get('catalog');
  expect(first).toMatchObject({ pack, extension: null });
  expect(controller.get().body).toBe(first);

  cache.invalidate('catalog');
  const rebuilt = controller.get().body;
  expect(rebuilt).toEqual(first);
  expect(rebuilt).not.toBe(first);
  expect(cache.get('catalog')).toBe(rebuilt);
});

it('REQ-586a: route metadata shares GET and HEAD entries and keeps unknown routes as misses', () => {
  const cache = createMemoryCache<RoutePermission>();
  const read = permissionFor('GET', '/runs', cache);
  expect(read).toEqual({ action: 'runs:read', target: 'workspace' });
  expect(cache.get('GET /runs')).toBe(read);
  expect(permissionFor('HEAD', '/runs', cache)).toBe(read);
  cache.invalidate('GET /runs');
  expect(permissionFor('HEAD', '/runs', cache)).toBe(read);
  expect(cache.get('GET /runs')).toBe(read);
  expect(permissionFor('POST', '/runs', cache)).toBeNull();
  expect(cache.get('POST /runs')).toBeUndefined();
  expect(permissionFor('HEAD', '/docs/static/style.css', cache)).toEqual({
    action: 'flags:read',
    target: 'workspace',
  });
  expect(cache.get('GET /docs/static/style.css')).toBeUndefined();
});

it('REQ-586a: session activity stays debounced while each verification checks Postgres', async () => {
  let now = 0;
  const at = new Date(0);
  const findActive = vi
    .fn<SessionAuthDeps['sessions']['findActive']>()
    .mockResolvedValueOnce({
      session: {
        id: 'a',
        userId: 'user',
        method: 'local',
        createdAt: at,
        lastSeenAt: at,
        expiresAt: at,
      },
      user: { id: 'user', email: 'user@example.test', displayName: null, disabledAt: null },
    })
    .mockResolvedValue(null);
  const touch = vi.fn<SessionAuthDeps['sessions']['touch']>().mockResolvedValue(true);
  const auth = createSessionAuth({
    sessions: { findActive, touch },
    lastTouch: createMemoryCache({ clearAtCapacity: 2 }),
    idleSeconds: 120,
    logger: { warn: vi.fn() },
    now: () => now,
  });
  const hash = Buffer.alloc(32);
  expect(await auth.find(hash)).toEqual({ sessionId: 'a', userId: 'user' });
  auth.touch('a');
  now = SESSION_TOUCH_DEBOUNCE_SECONDS * 1000 - 1;
  auth.touch('a');
  expect(await auth.find(hash)).toBeNull();
  expect(findActive.mock.calls).toEqual([
    [hash, 120],
    [hash, 120],
  ]);
  expect(touch.mock.calls).toEqual([['a', SESSION_TOUCH_DEBOUNCE_SECONDS]]);
  now += 1;
  auth.touch('a');
  auth.touch('b');
  auth.touch('c');
  auth.touch('a');
  expect(touch.mock.calls.map(([id]) => id)).toEqual(['a', 'a', 'b', 'c', 'a']);
});

it('REQ-436: each session verification passes current idle and absolute limits to Postgres', async () => {
  const findActive = vi.fn<SessionAuthDeps['sessions']['findActive']>().mockResolvedValue(null);
  const resolve = vi
    .fn()
    .mockResolvedValueOnce({ idleSeconds: 1_800, absoluteSeconds: 43_200 })
    .mockResolvedValueOnce({ idleSeconds: 300, absoluteSeconds: 3_600 });
  const auth = createSessionAuth({
    sessions: { findActive, touch: vi.fn() },
    lastTouch: createMemoryCache(),
    idleSeconds: 120,
    lifetimesFor: resolve,
    logger: { warn: vi.fn() },
  });
  const hash = Buffer.alloc(32);
  await auth.find(hash);
  await auth.find(hash);
  expect(findActive.mock.calls).toEqual([
    [hash, 1_800, 43_200],
    [hash, 300, 3_600],
  ]);
});

it('REQ-731: the last used workspace is written at most once a minute per user, whatever the tab', async () => {
  let time = 0;
  const store = vi
    .fn<(userId: string, workspaceId: string) => Promise<void>>()
    .mockRejectedValueOnce(new Error('db down'))
    .mockResolvedValue(undefined);
  const warn = vi.fn();
  const auth = createSessionAuth({
    sessions: { findActive: vi.fn().mockResolvedValue(null), touch: vi.fn() },
    lastTouch: createMemoryCache(),
    idleSeconds: 120,
    logger: { warn },
    rememberWorkspace: { store, last: createMemoryCache<string>({ now: () => time }) },
  });
  auth.rememberWorkspace?.('usr_a', 'ws_1');
  await vi.waitFor(() => {
    expect(warn).toHaveBeenCalledTimes(1);
  });
  // Two tabs on two workspaces inside the minute: nothing more is written, not even a retry.
  auth.rememberWorkspace?.('usr_a', 'ws_2');
  auth.rememberWorkspace?.('usr_a', 'ws_1');
  auth.rememberWorkspace?.('usr_b', 'ws_9');
  time = SESSION_TOUCH_DEBOUNCE_SECONDS * 1_000;
  auth.rememberWorkspace?.('usr_a', 'ws_2');
  expect(store.mock.calls).toEqual([
    ['usr_a', 'ws_1'],
    ['usr_b', 'ws_9'],
    ['usr_a', 'ws_2'],
  ]);
  expect(warn).toHaveBeenCalledTimes(1);
});
