import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { startLoopbackForwarder } from '../../../src/runner/loopback-forwarder.js';

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

const portOf = (s: Server): number => {
  const address = s.address();
  if (address === null || typeof address === 'string') throw new Error('not listening');
  return (address satisfies AddressInfo).port;
};

/** Sends `text`, half-closes, and resolves with everything the other side sent back. */
async function roundTrip(port: number, text: string): Promise<string> {
  const socket = connect(port, '127.0.0.1');
  const chunks: Buffer[] = [];
  socket.on('data', (c: Buffer) => chunks.push(c));
  socket.on('error', () => undefined);
  socket.end(text);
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
    const forwarder = await startLoopbackForwarder(0, {
      host: '127.0.0.1',
      port: portOf(upstream),
    });
    servers.push(forwarder);
    expect(await roundTrip(portOf(forwarder), 'GET /health')).toBe('echo:GET /health');
  });

  it('D-016: a refused target closes the client socket instead of crashing the worker', async () => {
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const deadPort = portOf(closed);
    closed.close();
    const forwarder = await startLoopbackForwarder(0, { host: '127.0.0.1', port: deadPort });
    servers.push(forwarder);
    expect(await roundTrip(portOf(forwarder), 'x')).toBe('');
    expect(forwarder.listening).toBe(true);
  });

  it('D-016: a port already in use fails the start', async () => {
    const taken = createServer();
    servers.push(taken);
    await new Promise<void>((r) => taken.listen(0, '127.0.0.1', r));
    await expect(
      startLoopbackForwarder(portOf(taken), { host: '127.0.0.1', port: 1 }),
    ).rejects.toMatchObject({
      code: 'EADDRINUSE',
    });
  });
});
