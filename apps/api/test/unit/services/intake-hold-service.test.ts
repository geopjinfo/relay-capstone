import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { IntakeHold } from '@relay/db';
import {
  createIntakeHoldService,
  type IntakeHoldRepositories,
} from '../../../src/services/intake-hold-service.js';
import { fakeAudit, TEST_SOURCE } from '../../support/audit-fakes.js';

const log = pino({ level: 'silent' });

/** A fake with `held` waiting runs; `onBatch` runs before each release batch. */
function fake(held: number, onBatch: (n: number, state: { hold: IntakeHold | null }) => void) {
  const state: { hold: IntakeHold | null } = {
    hold: { heldAt: new Date(0), heldBy: 'usr_ops', reason: null },
  };
  let waiting = held;
  let batches = 0;
  const repos: IntakeHoldRepositories = {
    intakeHolds: {
      admission: () => Promise.resolve({ found: true, held: state.hold !== null, heldRuns: 0 }),
      lockWorkflow: () => Promise.resolve(true),
      get: () => Promise.resolve(state.hold),
      place: () => Promise.reject(new Error('not used')),
      remove: () => {
        const had = state.hold !== null;
        state.hold = null;
        return Promise.resolve(had);
      },
      holdReady: () => Promise.resolve(0),
      releaseBatch: (_id, limit) => {
        batches += 1;
        onBatch(batches, state);
        const n = Math.min(limit, waiting);
        waiting -= n;
        return Promise.resolve({ selected: n, released: n });
      },
      countHeld: () => Promise.resolve(waiting),
      anyExist: () => Promise.resolve(waiting > 0),
    },
    audit: fakeAudit(),
  };
  const svc = createIntakeHoldService({
    uow: { transaction: (fn) => fn(repos) },
    maxHeldRuns: 10,
    batch: 2,
  });
  return { svc, batches: () => batches, waiting: () => waiting };
}

describe('intake hold release loop (REQ-385)', () => {
  it('REQ-385: release goes on in batches until a batch selects nothing', async () => {
    const f = fake(5, () => undefined);
    const res = await f.svc.release('wf_a', TEST_SOURCE, log);
    expect(res).toEqual({ ok: true, value: 5 });
    // 2 + 2 + 1, then an empty selection ends it.
    expect(f.batches()).toBe(4);
    expect(f.waiting()).toBe(0);
  });

  it('REQ-385: a hold placed between batches stops the release; the rest stay held', async () => {
    const f = fake(5, (n, state) => {
      if (n === 2) state.hold = { heldAt: new Date(1), heldBy: 'usr_other', reason: 'again' };
    });
    const res = await f.svc.release('wf_a', TEST_SOURCE, log);
    // Placed while batch two ran: the loop sees it before batch three.
    expect(res).toEqual({ ok: true, value: 4 });
    expect(f.batches()).toBe(2);
    expect(f.waiting()).toBe(1);
  });

  it('REQ-385: no hold and no held run is 404', async () => {
    const f = fake(0, () => undefined);
    const first = await f.svc.release('wf_a', TEST_SOURCE, log);
    expect(first.ok).toBe(true);
    const again = await f.svc.release('wf_a', TEST_SOURCE, log);
    expect(again.ok ? null : again.error.code).toBe('not_found');
  });
});
