import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { PendingMeterReport } from '@relay/db';
import {
  createMeterReporter,
  METER_LOOKBACK_DAYS,
  type MeterGateway,
} from '../../../src/services/meter-report-service.js';

const log = pino({ level: 'silent' });
const row = (over: Partial<PendingMeterReport> = {}): PendingMeterReport => ({
  orgId: 'org_a',
  day: '2026-12-08',
  meter: 'runs',
  value: 12,
  customerId: 'cus_A',
  ...over,
});

function setup(
  pending: PendingMeterReport[],
  fail: (r: PendingMeterReport) => boolean = () => false,
) {
  const sent: Parameters<MeterGateway['sendMeterEvent']>[0][] = [];
  const recorded: PendingMeterReport[] = [];
  const asked: { since: string; meters: readonly string[] }[] = [];
  const reporter = createMeterReporter({
    reports: {
      pending: (since, meters, _limit, after) => {
        asked.push({ since, meters });
        const start = after === undefined ? 0 : pending.findIndex((p) => p === after) + 1;
        return Promise.resolve(
          pending
            .slice(start)
            .filter((p) => meters.includes(p.meter) && !recorded.some((r) => r === p))
            .slice(0, 2),
        );
      },
      reported: (r) => {
        recorded.push(r);
        return Promise.resolve(true);
      },
    },
    gateway: {
      sendMeterEvent: (event) => {
        const source = pending.find(
          (p) => `relay-${p.orgId}-${p.day}-${p.meter}` === event.identifier,
        );
        if (source !== undefined && fail(source)) return Promise.reject(new Error('stripe 500'));
        sent.push(event);
        return Promise.resolve();
      },
    },
    events: { runs: 'relay_runs', ai_spend_micros: 'relay_ai_spend' },
    log,
    now: () => new Date('2026-12-10T05:00:00Z'),
  });
  return { reporter, sent, recorded, asked };
}

describe('Stripe meter reporter (REQ-772)', () => {
  it('REQ-772: each counter is sent once with its (org, day, meter) identifier at the day end, then recorded', async () => {
    const a = row();
    const b = row({ meter: 'ai_spend_micros', value: 4_500 });
    const { reporter, sent, recorded, asked } = setup([a, b]);
    expect(await reporter.pass()).toEqual({ sent: 2, failed: 0 });
    expect(sent).toEqual([
      {
        eventName: 'relay_runs',
        customerId: 'cus_A',
        value: 12,
        timestamp: Date.parse('2026-12-08T23:59:59Z') / 1000,
        identifier: 'relay-org_a-2026-12-08-runs',
      },
      expect.objectContaining({ eventName: 'relay_ai_spend', value: 4_500 }),
    ]);
    expect(recorded).toEqual([a, b]);
    expect(METER_LOOKBACK_DAYS).toBe(30);
    expect(asked[0]).toEqual({ since: '2026-11-10', meters: ['runs', 'ai_spend_micros'] });
    expect(await reporter.pass()).toEqual({ sent: 0, failed: 0 });
  });

  it("REQ-772: a failed send is not recorded, doesn't stop the others, and is retried next pass", async () => {
    const bad = row({ orgId: 'org_b', customerId: 'cus_B' });
    const good = row();
    let failing = true;
    const { reporter, recorded } = setup([bad, good], (r) => failing && r === bad);
    expect(await reporter.pass()).toEqual({ sent: 1, failed: 1 });
    expect(recorded).toEqual([good]);
    failing = false;
    expect(await reporter.pass()).toEqual({ sent: 1, failed: 0 });
    expect(recorded).toEqual([good, bad]);
  });

  it('REQ-772: counters Stripe keeps refusing are passed over, not re-read, so the rest still go', async () => {
    const stuck = [row({ orgId: 'org_x1' }), row({ orgId: 'org_x2' }), row({ orgId: 'org_x3' })];
    const healthy = row({ orgId: 'org_z' });
    const { reporter, recorded } = setup([...stuck, healthy], (r) => stuck.includes(r));
    expect(await reporter.pass()).toEqual({ sent: 1, failed: 3 });
    expect(recorded).toEqual([healthy]);
  });

  it('REQ-772: with no meter mapped nothing is read or sent', async () => {
    const reporter = createMeterReporter({
      reports: {
        pending: () => Promise.reject(new Error('read')),
        reported: () => Promise.reject(new Error('write')),
      },
      gateway: { sendMeterEvent: () => Promise.reject(new Error('send')) },
      events: {},
      log,
    });
    expect(await reporter.pass()).toEqual({ sent: 0, failed: 0 });
  });
});
