import type { MeterReportRepository, PendingMeterReport, StripeUsageMeter } from '@relay/db';
import type { Logger } from '../observability/logger.js';

/** The Stripe call metering needs; the clients package's Stripe client fits it (port). */
export interface MeterGateway {
  sendMeterEvent(event: {
    readonly eventName: string;
    readonly customerId: string;
    readonly value: number;
    readonly timestamp: number;
    readonly identifier: string;
  }): Promise<void>;
}

export interface MeterReporter {
  /** Sends every pending closed counter once; how many Stripe took and how many failed. */
  pass(): Promise<{ readonly sent: number; readonly failed: number }>;
}

const DAY_MS = 86_400_000;
/** Stripe takes meter events up to 35 days old; stay inside that with room for a long outage. */
export const METER_LOOKBACK_DAYS = 30;
const BATCH = 100;
/** A pass stops here so one tick can't run unbounded; the next tick takes the rest. */
const MAX_PER_PASS = 1_000;

/**
 * Metered usage to Stripe (REQ-772, D-2078): each closed daily counter of a Stripe customer is
 * sent once as a meter event whose identifier is the (org, day, meter), so Stripe drops a repeat,
 * then recorded. Sends happen outside any transaction. A failed send is logged and retried on the
 * next pass; it doesn't stop the others.
 */
export function createMeterReporter(opts: {
  readonly reports: MeterReportRepository;
  readonly gateway: MeterGateway;
  /** Stripe meter event name per Relay meter; a meter left out isn't reported. */
  readonly events: Readonly<Partial<Record<StripeUsageMeter, string>>>;
  readonly log: Logger;
  readonly now?: () => Date;
}): MeterReporter {
  const now = opts.now ?? (() => new Date());
  // Typed to the Stripe meters, so a meter that isn't billed (ai_operator_spend_micros) can't be added.
  const meters = (
    ['runs', 'steps', 'ai_spend_micros'] as const satisfies readonly StripeUsageMeter[]
  ).filter((m) => opts.events[m] !== undefined);

  async function send(r: PendingMeterReport, eventName: string): Promise<boolean> {
    try {
      await opts.gateway.sendMeterEvent({
        eventName,
        customerId: r.customerId,
        value: r.value,
        // The day's last second, so Stripe books it in the period the day belongs to.
        timestamp: Date.parse(`${r.day}T23:59:59Z`) / 1000,
        identifier: `relay-${r.orgId}-${r.day}-${r.meter}`,
      });
    } catch (err) {
      opts.log.error(
        { err, org_id: r.orgId, day: r.day, meter: r.meter },
        'stripe meter event failed',
      );
      return false;
    }
    await opts.reports.reported(r);
    return true;
  }

  return {
    async pass() {
      if (meters.length === 0) return { sent: 0, failed: 0 };
      const since = new Date(now().getTime() - METER_LOOKBACK_DAYS * DAY_MS)
        .toISOString()
        .slice(0, 10);
      let sent = 0;
      let failed = 0;
      // Keyset paging: a counter that keeps failing is passed over, not re-read, so it can't
      // hold back the counters after it.
      let after: PendingMeterReport | undefined;
      while (sent + failed < MAX_PER_PASS) {
        const batch = await opts.reports.pending(since, meters, BATCH, after);
        if (batch.length === 0) break;
        for (const r of batch) {
          if (sent + failed >= MAX_PER_PASS) break;
          after = r;
          const eventName = opts.events[r.meter];
          if (eventName === undefined) continue;
          if (await send(r, eventName)) sent += 1;
          else failed += 1;
        }
      }
      if (sent + failed > 0) opts.log.info({ sent, failed }, 'stripe meter events sent');
      return { sent, failed };
    },
  };
}
