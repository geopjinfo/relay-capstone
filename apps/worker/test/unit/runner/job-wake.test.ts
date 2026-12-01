import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { startJobWake, type WakeHooks } from '../../../src/runner/job-wake.js';

describe('job wake-up', () => {
  it('REQ-236: a notification wakes the loop; the gauge follows the session up and down', async () => {
    let hooks: WakeHooks | undefined;
    let stopped = false;
    const gauge: boolean[] = [];
    let wakes = 0;
    let counted = 0;
    const session = startJobWake(
      (h) => {
        hooks = h;
        return {
          stop: () => {
            stopped = true;
            return Promise.resolve();
          },
        };
      },
      {
        wake: () => {
          wakes += 1;
        },
        logger: pino({ level: 'silent' }),
        metrics: {
          wakeListening: (up) => gauge.push(up),
          wakeNotified: () => {
            counted += 1;
          },
        },
      },
    );
    hooks?.onUp();
    hooks?.onNotify();
    hooks?.onNotify();
    hooks?.onDown(new Error('gone'), 500);
    expect(gauge).toEqual([false, true, false]);
    expect([wakes, counted]).toEqual([2, 2]);
    await session.stop();
    expect(stopped).toBe(true);
  });
});
