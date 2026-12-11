import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DrainState } from '../../src/services/readiness-service.js';
import { createShutdown, type ShutdownDeps } from '../../src/shutdown.js';
import { createShutdownSignal } from '../../src/shutdown-signal.js';

afterEach(() => {
  vi.useRealTimers();
});

function setup(overrides: Partial<ShutdownDeps> = {}): {
  state: DrainState;
  events: string[];
  deps: ShutdownDeps;
} {
  const state: DrainState = { draining: false };
  const events: string[] = [];
  const deps: ShutdownDeps = {
    state,
    drainMs: 8_000,
    logger: pino({ level: 'silent' }),
    closeServer: () => {
      events.push(`close server, draining=${String(state.draining)}`);
      return Promise.resolve();
    },
    closeResources: [
      () => {
        events.push('close pool');
        return Promise.resolve();
      },
    ],
    cancelOutbound: () => undefined,
    exit: (code) => events.push(`exit ${String(code)}`),
    ...overrides,
  };
  return { state, events, deps };
}

describe('api shutdown', () => {
  it('REQ-073: sets draining before closing the server, then closes the pool and exits 0', async () => {
    const { events, deps } = setup();
    await createShutdown(deps)('SIGTERM');
    expect(events).toEqual(['close server, draining=true', 'close pool', 'exit 0']);
  });

  it('REQ-073: cancels outbound calls after the server drains and before the pool closes', async () => {
    const { events, deps } = setup({
      cancelOutbound: () => events.push('cancel outbound'),
    });
    await createShutdown(deps)('SIGTERM');
    expect(events).toEqual([
      'close server, draining=true',
      'cancel outbound',
      'close pool',
      'exit 0',
    ]);
  });

  it('REQ-073: a shutdown signal aborts only once its abort runs', () => {
    const { signal, abort } = createShutdownSignal();
    expect(signal.aborted).toBe(false);
    abort();
    expect(signal.aborted).toBe(true);
  });

  it('REQ-073: a drain that outlasts API_DRAIN_MS exits 1 without cancelling outbound calls', async () => {
    vi.useFakeTimers();
    const { events, deps } = setup({
      closeServer: () => new Promise<void>(() => undefined),
      cancelOutbound: () => events.push('cancel outbound'),
    });
    void createShutdown(deps)('SIGTERM');
    await vi.advanceTimersByTimeAsync(8_000);
    expect(events).toEqual(['exit 1']);
  });

  it('REQ-073: a second SIGTERM during the drain exits 1 at once', async () => {
    let release: () => void = () => undefined;
    const { events, deps } = setup({
      closeServer: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    });
    const shutdown = createShutdown(deps);
    const first = shutdown('SIGTERM');
    await shutdown('SIGTERM');
    expect(events).toEqual(['exit 1']);
    release();
    await first;
  });

  it('REQ-073: a drain that outlasts API_DRAIN_MS exits 1', async () => {
    vi.useFakeTimers();
    const { events, deps } = setup({ closeServer: () => new Promise<void>(() => undefined) });
    void createShutdown(deps)('SIGTERM');
    await vi.advanceTimersByTimeAsync(7_999);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual(['exit 1']);
  });

  it('REQ-073: a failing close exits 1', async () => {
    const { events, deps } = setup({ closeServer: () => Promise.reject(new Error('boom')) });
    await createShutdown(deps)('SIGTERM');
    expect(events).toEqual(['exit 1']);
  });

  it('REQ-073: a resource that fails to close still lets the later ones close, then exits 1', async () => {
    const { events, deps } = setup({
      closeResources: [
        () => Promise.reject(new Error('pool')),
        () => {
          events.push('flush traces');
          return Promise.resolve();
        },
      ],
    });
    await createShutdown(deps)('SIGTERM');
    expect(events).toEqual(['close server, draining=true', 'flush traces', 'exit 1']);
  });
});
