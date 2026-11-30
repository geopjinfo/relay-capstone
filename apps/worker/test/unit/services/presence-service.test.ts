import type { WorkerAnnouncement, WorkerPresenceRepository } from '@relay/db';
import { CLAIM_PROTOCOL } from '@relay/engine';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { createPresenceService } from '../../../src/services/presence-service.js';

const log = pino({ level: 'silent' });

function repo(fail = false) {
  const announced: WorkerAnnouncement[] = [];
  const left: string[] = [];
  const r: WorkerPresenceRepository = {
    announce: (w) => {
      announced.push(w);
      return fail ? Promise.reject(new Error('db down')) : Promise.resolve();
    },
    leave: (owner) => {
      left.push(owner);
      return Promise.resolve();
    },
    lacking: () => Promise.resolve([]),
  };
  return { r, announced, left };
}

describe('worker presence (REQ-223b)', () => {
  it('REQ-223b: announces its declared features at start and on each interval, and leaves on stop', async () => {
    vi.useFakeTimers();
    try {
      const { r, announced, left } = repo();
      const p = createPresenceService(
        r,
        { owner: 'w1', features: ['secret_refs'], intervalMs: 1_000 },
        log,
      );
      await p.start();
      expect(announced).toEqual([
        { owner: 'w1', workerVersion: CLAIM_PROTOCOL, features: ['secret_refs'] },
      ]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(announced).toHaveLength(3);
      await p.stop();
      expect(left).toEqual(['w1']);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(announced).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('REQ-223b: a failed announce does not stop the worker; the next interval tries again', async () => {
    vi.useFakeTimers();
    try {
      const { r, announced } = repo(true);
      const p = createPresenceService(r, { owner: 'w1', features: [], intervalMs: 1_000 }, log);
      await expect(p.start()).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(announced).toHaveLength(2);
      await p.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('REQ-223b: stop waits for an announce in flight, so the row it removes does not come back', async () => {
    const order: string[] = [];
    let release: () => void = () => undefined;
    const r: WorkerPresenceRepository = {
      announce: () =>
        new Promise<void>((resolve) => {
          release = () => {
            order.push('announce');
            resolve();
          };
        }),
      leave: () => {
        order.push('leave');
        return Promise.resolve();
      },
      lacking: () => Promise.resolve([]),
    };
    const p = createPresenceService(r, { owner: 'w1', features: [], intervalMs: 60_000 }, log);
    const started = p.start();
    const stopping = p.stop();
    await vi.waitFor(() => {
      expect(order).toEqual([]);
      release();
      expect(order).toEqual(['announce']);
    });
    await Promise.all([started, stopping]);
    expect(order).toEqual(['announce', 'leave']);
  });
});
