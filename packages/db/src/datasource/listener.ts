import pg from 'pg';

/** The channel the `jobs_wake` trigger notifies when a job becomes claimable now (REQ-236). */
export const JOB_READY_CHANNEL = 'relay_job_ready';

export interface ListenerConfig {
  /**
   * A direct connection to Postgres. LISTEN holds a session, so this must never go through a
   * transaction-mode pooler such as PgBouncer, which would hand the session to someone else.
   */
  readonly connectionString: string;
  readonly applicationName: string;
  readonly connectionTimeoutMs?: number;
  /** How often the connection is pinged, so a link that died silently is noticed. */
  readonly checkMs?: number;
  /** Reconnect backoff: doubles from the first value up to the second, with jitter. */
  readonly minBackoffMs?: number;
  readonly maxBackoffMs?: number;
}

export interface ListenerHooks {
  /** A notification on the channel. Also called once after every (re)connect, for what was missed. */
  readonly onNotify: () => void;
  readonly onUp: () => void;
  readonly onDown: (err: unknown, retryInMs: number) => void;
}

export interface Listener {
  /** True while the session is connected and listening. */
  listening(): boolean;
  /** Stops reconnecting and closes the session. */
  stop(): Promise<void>;
}

const DEFAULTS = {
  connectionTimeoutMs: 2_000,
  checkMs: 30_000,
  minBackoffMs: 500,
  maxBackoffMs: 30_000,
};

/**
 * Holds one LISTEN session on its own connection, outside every pool, and keeps it: a dropped
 * connection reconnects with backoff. Nothing depends on it being up; callers poll anyway.
 */
export function startListener(
  config: ListenerConfig,
  channel: string,
  hooks: ListenerHooks,
  random: () => number = Math.random,
): Listener {
  const o = { ...DEFAULTS, ...config };
  let stopped = false;
  // Read through a call: stop() can flip it while connect() awaits.
  const isStopped = (): boolean => stopped;
  let attempt = 0;
  let retryTimer: NodeJS.Timeout | undefined;
  let current: { client: pg.Client; fail: (err: unknown) => void } | null = null;
  // The attempt in flight, so stop() can end its client and wait for it.
  let pending: { client: pg.Client | null; done: Promise<void> } | null = null;

  function retry(err: unknown): void {
    const ceiling = Math.min(o.maxBackoffMs, o.minBackoffMs * 2 ** attempt);
    // Equal jitter, so workers that lost the server together don't all come back at once.
    const delay = Math.round(ceiling / 2 + (random() * ceiling) / 2);
    attempt += 1;
    hooks.onDown(err, delay);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      begin();
    }, delay);
  }

  function begin(): void {
    const attemptOf: { client: pg.Client | null; done: Promise<void> } = {
      client: null,
      done: Promise.resolve(),
    };
    attemptOf.done = connect(attemptOf).finally(() => {
      if (pending === attemptOf) pending = null;
    });
    pending = attemptOf;
  }

  async function connect(attemptOf: { client: pg.Client | null }): Promise<void> {
    if (stopped) return;
    let client: pg.Client;
    try {
      // The constructor can throw too: it reads sslrootcert and friends from disk.
      client = new pg.Client({
        connectionString: o.connectionString,
        application_name: o.applicationName,
        connectionTimeoutMillis: o.connectionTimeoutMs,
        keepAlive: true,
        query_timeout: o.connectionTimeoutMs,
      });
    } catch (err) {
      if (!isStopped()) retry(err);
      return;
    }
    attemptOf.client = client;
    let failed = false;
    // Read through calls: both change while connect() awaits.
    const isFailed = (): boolean => failed;
    const fail = (err: unknown): void => {
      if (failed) return;
      failed = true;
      if (current?.client === client) current = null;
      client.end().catch(() => undefined);
      if (!stopped) retry(err);
    };
    client.on('error', fail);
    client.on('end', () => {
      fail(new Error('listener connection ended'));
    });
    client.on('notification', (msg) => {
      if (msg.channel === channel) hooks.onNotify();
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${client.escapeIdentifier(channel)}`);
    } catch (err) {
      fail(err);
      return;
    }
    if (isFailed()) return;
    if (isStopped()) {
      failed = true;
      await client.end().catch(() => undefined);
      return;
    }
    current = { client, fail };
    attempt = 0;
    hooks.onUp();
    // Anything committed while no session listened would otherwise wait for the next poll.
    hooks.onNotify();
  }

  const check = setInterval(() => {
    const c = current;
    if (c === null) return;
    c.client.query('SELECT 1').catch((err: unknown) => {
      c.fail(err);
    });
  }, o.checkMs);
  check.unref();
  begin();

  return {
    listening: () => current !== null,
    async stop() {
      stopped = true;
      clearInterval(check);
      clearTimeout(retryTimer);
      const c = current;
      current = null;
      if (c !== null) await c.client.end().catch(() => undefined);
      // An attempt still connecting: ask its client to end, and wait until the attempt has
      // given up, which the connection timeout bounds even when the server never answers.
      const p = pending;
      if (p !== null) {
        p.client?.end().catch(() => undefined);
        await p.done;
      }
    },
  };
}
