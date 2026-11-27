import { connect, createServer, type Server, type Socket } from 'node:net';

export interface ForwarderTarget {
  readonly host: string;
  readonly port: number;
}

export interface ForwarderOptions {
  /**
   * A pair with no traffic for this long is destroyed, which also bounds a hung connect.
   * Above every outbound call timeout, so it never cuts a live call.
   */
  readonly idleMs: number;
  /** One call per failed connection, with the side it failed on. */
  readonly onConnectionError: (err: Error, side: 'client' | 'upstream') => void;
}

/** The floor; main.ts raises it to twice HTTP_TIMEOUT_MS, so it never cuts a call still in its timeout. */
export const FORWARDER_IDLE_MS = 60_000;

function link(inbound: Socket, outbound: Socket, options: ForwarderOptions): void {
  let reported = false;
  const fail = (side: 'client' | 'upstream') => (err: Error) => {
    if (!reported) options.onConnectionError(err, side);
    reported = true;
    inbound.destroy();
    outbound.destroy();
  };
  inbound.on('error', fail('client'));
  outbound.on('error', fail('upstream'));
  // A client that is fully gone frees its upstream at once. The other way round, the pipe has
  // already ended the client side, and destroying it could drop reply bytes not yet flushed.
  inbound.on('close', () => outbound.destroy());
  for (const s of [inbound, outbound]) {
    s.setTimeout(options.idleMs, () => {
      inbound.destroy();
      outbound.destroy();
    });
  }
  inbound.pipe(outbound).pipe(inbound);
}

/**
 * Pipes 127.0.0.1:`listenPort` to `target`, so a seed URL on localhost reaches the mock world in
 * compose without rewriting it (D-016). Resolves once listening.
 */
export async function startLoopbackForwarder(
  listenPort: number,
  target: ForwarderTarget,
  options: ForwarderOptions,
): Promise<Server> {
  // Not half-open: an HTTP client never half-closes while it waits, so its FIN means it's gone.
  const server = createServer((inbound) => {
    const outbound = connect({ port: target.port, host: target.host });
    link(inbound, outbound, options);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}
