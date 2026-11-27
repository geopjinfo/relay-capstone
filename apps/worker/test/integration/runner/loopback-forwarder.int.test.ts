import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  startLoopbackForwarder,
  type ForwarderOptions,
} from '../../../src/runner/loopback-forwarder.js';

const errors: { side: string; code: unknown }[] = [];
const OPTIONS: ForwarderOptions = {
  idleMs: 5_000,
  onConnectionError: (err, side) => {
    errors.push({ side, code: 'code' in err ? err.code : undefined });
  },
};

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  errors.splice(0);
});

const portOf = (s: Server): number => {
  const address = s.address();
  if (address === null || typeof address === 'string') throw new Error('not listening');
  return (address satisfies AddressInfo).port;
};

/** Sends `text` like an HTTP client (no half-close) and resolves with the reply once closed. */
async function roundTrip(port: number, text: string): Promise<string> {
  const socket = connect(port, '127.0.0.1');
  const chunks: Buffer[] = [];
  socket.on('data', (c: Buffer) => chunks.push(c));
  socket.on('error', () => undefined);
  socket.write(text);
  await once(socket, 'close');
  return Buffer.concat(chunks).toString();
}

describe('loopback forwarder', () => {
  it('D-016: bytes sent to 127.0.0.1 reach the target and the reply comes back', async () => {
    const upstream = createServer((s) => {
      s.on('data', (c: Buffer) => s.end(`echo:${c.toString()}`));
    });
    servers.push(upstream);
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const forwarder = await startLoopbackForwarder(
      0,
      { host: '127.0.0.1', port: portOf(upstream) },
      OPTIONS,
    );
    servers.push(forwarder);
    expect(await roundTrip(portOf(forwarder), 'GET /health')).toBe('echo:GET /health');
  });

  it('D-016: a refused target closes the client socket instead of crashing the worker', async () => {
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const deadPort = portOf(closed);
    closed.close();
    const forwarder = await startLoopbackForwarder(
      0,
      { host: '127.0.0.1', port: deadPort },
      OPTIONS,
    );
    servers.push(forwarder);
    expect(await roundTrip(portOf(forwarder), 'x')).toBe('');
    expect(forwarder.listening).toBe(true);
    expect(errors).toEqual([{ side: 'upstream', code: 'ECONNREFUSED' }]);
  });

  it('D-016: a port already in use fails the start', async () => {
    const taken = createServer();
    servers.push(taken);
    await new Promise<void>((r) => taken.listen(0, '127.0.0.1', r));
    await expect(
      startLoopbackForwarder(portOf(taken), { host: '127.0.0.1', port: 1 }, OPTIONS),
    ).rejects.toMatchObject({
      code: 'EADDRINUSE',
    });
  });

  it('D-016: a client that leaves while the upstream is silent frees the upstream socket', async () => {
    const upstreamSockets: Socket[] = [];
    const silent = createServer((s) => {
      upstreamSockets.push(s);
    });
    servers.push(silent);
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
    const forwarder = await startLoopbackForwarder(
      0,
      { host: '127.0.0.1', port: portOf(silent) },
      OPTIONS,
    );
    servers.push(forwarder);
    const client = connect(portOf(forwarder), '127.0.0.1');
    await once(client, 'connect');
    await vi.waitFor(() => {
      expect(upstreamSockets).toHaveLength(1);
    });
    client.destroy();
    await once(upstreamSockets[0] ?? client, 'close');
  });

  it('D-016: an idle pair is torn down after idleMs, bounding a hung upstream', async () => {
    const silent = createServer(() => undefined);
    servers.push(silent);
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
    const forwarder = await startLoopbackForwarder(
      0,
      { host: '127.0.0.1', port: portOf(silent) },
      { ...OPTIONS, idleMs: 200 },
    );
    servers.push(forwarder);
    const started = Date.now();
    // The upstream never answers: only the idle timeout can end the pair.
    expect(await roundTrip(portOf(forwarder), 'GET / HTTP/1.1')).toBe('');
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
  });
});
