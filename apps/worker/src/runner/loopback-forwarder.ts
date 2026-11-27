import { connect, createServer, type Server } from 'node:net';

export interface ForwarderTarget {
  readonly host: string;
  readonly port: number;
}

/**
 * Pipes 127.0.0.1:`listenPort` to `target`, so a seed URL on localhost reaches the mock world in
 * compose without rewriting it (D-016). Resolves once listening.
 */
export async function startLoopbackForwarder(
  listenPort: number,
  target: ForwarderTarget,
): Promise<Server> {
  // Half-open on both sides, so a client that ends its request still gets the whole reply.
  const server = createServer({ allowHalfOpen: true }, (inbound) => {
    const outbound = connect({ port: target.port, host: target.host, allowHalfOpen: true });
    // A refused or reset upstream just closes the client's socket; the caller sees a failed call.
    inbound.on('error', () => outbound.destroy());
    outbound.on('error', () => inbound.destroy());
    inbound.pipe(outbound).pipe(inbound);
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
