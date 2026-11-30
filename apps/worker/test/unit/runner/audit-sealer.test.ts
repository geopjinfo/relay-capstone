import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { PARTITION_CHECK_MS, startAuditSealer } from '../../../src/runner/audit-sealer.js';

const log = pino({ level: 'silent' });
const until = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !cond(); i += 1) await new Promise((r) => setTimeout(r, 5));
};

describe('audit sealer', () => {
  it('REQ-215: seals at start and on every interval; partitions are checked once an hour', async () => {
    let clock = 0;
    let seals = 0;
    let checks = 0;
    const sealer = startAuditSealer(
      10,
      {
        seal: () => {
          seals += 1;
          clock += PARTITION_CHECK_MS / 2;
          return Promise.resolve({ ran: true, seals: 1, events: 2 });
        },
        ensurePartitions: () => {
          checks += 1;
          return Promise.resolve(0);
        },
        log,
      },
      () => clock,
    );
    await until(() => seals >= 4);
    await sealer.stop();
    // Half an hour passes per pass, so every second pass checks partitions.
    expect(checks).toBe(Math.ceil(seals / 2));
  });

  it('REQ-215: a failed pass is logged and the next one runs; stop waits and ends the timer', async () => {
    let calls = 0;
    const sealer = startAuditSealer(5, {
      seal: () => {
        calls += 1;
        return calls === 1
          ? Promise.reject(new Error('connection lost'))
          : Promise.resolve({ ran: false, seals: 0, events: 0 });
      },
      ensurePartitions: () => Promise.reject(new Error('lock timeout')),
      log,
    });
    await until(() => calls >= 3);
    await sealer.stop();
    await sealer.stop();
    const after = calls;
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toBe(after);
  });
});
