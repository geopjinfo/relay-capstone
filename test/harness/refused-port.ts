import { connect } from 'node:net';

// Port 1 (tcpmux) sits below the ephemeral range, so no test's `listen(0)` can take it, and
// nothing in the test containers serves it. A port freed after `listen(0)` can be handed to
// another test's server a moment later, which turns "refused" into an HTTP answer (D-1901).
const REFUSED_PORT = 1;

/** A loopback address that refuses every connection, checked before it is used. */
export async function refusedAddress(): Promise<{ host: string; port: number; url: string }> {
  const host = '127.0.0.1';
  const code = await new Promise<string>((resolve) => {
    const socket = connect({ host, port: REFUSED_PORT });
    socket.once('connect', () => {
      socket.destroy();
      resolve('connected');
    });
    socket.once('error', (err: NodeJS.ErrnoException) => {
      resolve(err.code ?? err.message);
    });
  });
  if (code !== 'ECONNREFUSED') {
    throw new Error(`${host}:${String(REFUSED_PORT)} must refuse connections, but got ${code}`);
  }
  return { host, port: REFUSED_PORT, url: `http://${host}:${String(REFUSED_PORT)}` };
}
