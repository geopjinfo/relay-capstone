import { ClientClosedError, createClient } from '@redis/client';

export interface RedisConnectionOptions {
  readonly url: string;
  /** Shown by CLIENT LIST, so an operator can tell api replicas and roles apart. */
  readonly name: string;
  readonly connectTimeoutMs?: number;
  /** Called on every socket error and failed reconnect; the client keeps retrying. */
  readonly onError: (err: unknown) => void;
}

export const DEFAULT_CONNECT_TIMEOUT_MS = 2_000;

// Clients being shut down on purpose. destroy() during the reconnect backoff rejects the pending
// connect with the last ECONNREFUSED rather than ClientClosedError, so the error alone can't tell.
const closing = new WeakSet<object>();
const MAX_RECONNECT_DELAY_MS = 2_000;

/**
 * Opens a client that never queues commands while offline, so a caller fails over to Postgres at
 * once instead of waiting for a reconnect. The first connect keeps retrying in the background:
 * the api starts on its Postgres fallback when Redis is down and picks Redis up when it returns.
 */
export function openRedis(opts: RedisConnectionOptions): RedisConnection {
  const client = createConnection(opts);
  client.on('error', opts.onError);
  client.connect().catch((err: unknown) => {
    // A shutdown while Redis is down ends the pending connect; that isn't a connection problem.
    if (err instanceof ClientClosedError || closing.has(client)) return;
    opts.onError(err);
  });
  return client;
}

// Inferred: naming createClient's default generics by hand trips exactOptionalPropertyTypes.
function createConnection(opts: RedisConnectionOptions) {
  return createClient({
    url: opts.url,
    name: opts.name,
    disableOfflineQueue: true,
    socket: {
      connectTimeout: opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      reconnectStrategy: (retries: number) => Math.min(100 * 2 ** retries, MAX_RECONNECT_DELAY_MS),
    },
  });
}

export type RedisConnection = ReturnType<typeof createConnection>;

/** Closes without waiting on a server that may be gone. */
export function closeRedis(client: RedisConnection): void {
  closing.add(client);
  client.destroy();
}
