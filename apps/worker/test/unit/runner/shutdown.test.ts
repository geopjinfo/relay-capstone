import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { onShutdownSignals, type SignalHost } from '../../../src/runner/shutdown.js';

const log = pino({ level: 'silent' });
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A stand-in for `process`: signals are sent by the test, exits are recorded. */
function fakeHost() {
  const handlers = new Map<string, (signal: NodeJS.Signals) => void>();
  const record = { exitCode: -1 };
  const exitedNow: number[] = [];
  const host: SignalHost = {
    onSignal: (signal, fn) => handlers.set(signal, fn),
    exitNow: (code) => exitedNow.push(code),
    setExitCode: (code) => {
      record.exitCode = code;
    },
  };
  const send = (signal: NodeJS.Signals) => handlers.get(signal)?.(signal);
  return { host, send, record, exitedNow };
}

describe('shutdown', () => {
  it('REQ-066: the first SIGTERM drains, then closes, then exits 0', async () => {
    const order: string[] = [];
    const { host, send, record } = fakeHost();
    onShutdownSignals(
      {
        stop: async () => {
          await tick(10);
          order.push('stop');
        },
        close: () => {
          order.push('close');
          return Promise.resolve();
        },
      },
      log,
      host,
    );
    send('SIGTERM');
    await tick(30);
    expect(order).toEqual(['stop', 'close']);
    expect(record.exitCode).toBe(0);
  });

  it('REQ-066: a second signal during the drain exits 1 at once', () => {
    const { host, send, exitedNow } = fakeHost();
    onShutdownSignals(
      { stop: () => new Promise(() => undefined), close: () => Promise.resolve() },
      log,
      host,
    );
    send('SIGTERM');
    send('SIGINT');
    expect(exitedNow).toEqual([1]);
  });

  it('REQ-066: a failed drain exits 1', async () => {
    const { host, send, record } = fakeHost();
    onShutdownSignals(
      { stop: () => Promise.reject(new Error('pool gone')), close: () => Promise.resolve() },
      log,
      host,
    );
    send('SIGTERM');
    await tick(10);
    expect(record.exitCode).toBe(1);
  });
});
