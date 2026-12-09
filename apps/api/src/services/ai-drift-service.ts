import { randomBytes } from 'node:crypto';
import { AI_DRIFT_EVENT_TYPE, type AiDriftWebhookPayload } from '@relay/contract';
import type {
  AiDrift,
  AiDriftRepository,
  DerivedDelivery,
  UnitOfWork,
  WebhookDeriveRepository,
} from '@relay/db';
import { BASELINE_DAYS, driftingNodes, rateOf } from '../lib/ai-drift.js';
import { judgedDay } from '../lib/spend-anomaly.js';
import type { Logger } from '../observability/logger.js';
import { SETTLE_MS } from './spend-anomaly-service.js';
import { deliveryIdOf } from './webhook-deriver.js';

/**
 * A drift flag's delivery event id: digits, apart from runs (`>=3-`), notices (`1-`) and spend
 * flags (`2-`). Under `0-`, the kinds that count a seq take a 20-digit number, a kind digit then
 * the seq padded to 19: digests `1`, drift flags `2` (D-1888). Test deliveries use 19 digits, and
 * the shorter `0-<seq>` ids sent before D-1888 can't meet a 20-digit one.
 */
export function driftEventIdOf(seq: string): string {
  if (!/^\d{1,19}$/.test(seq)) throw new Error(`not a drift seq: ${seq}`);
  return `0-2${seq.padStart(19, '0')}`;
}

export function driftPayload(
  d: AiDrift,
  workspaceId: string,
  eventId: string,
  at: Date,
): AiDriftWebhookPayload {
  return {
    type: AI_DRIFT_EVENT_TYPE,
    timestamp: at.toISOString(),
    data: {
      workspace_id: workspaceId,
      event_id: eventId,
      drift_id: d.id,
      workflow_id: d.workflowId,
      node_id: d.nodeId,
      day: d.day,
      rate: rateOf(d.troubled, d.steps),
      baseline_rate: rateOf(d.baselineTroubled, d.baselineSteps),
      steps: d.steps,
      baseline_steps: d.baselineSteps,
    },
  };
}

export interface AiDriftSweeperOptions {
  readonly uow: UnitOfWork<{
    readonly aiDrift: AiDriftRepository;
    readonly webhookDerive: WebhookDeriveRepository;
  }>;
  readonly workspaceId: string;
  readonly everyMs: number;
  /** Whether flags go out as deliveries: only with RELAY_WEBHOOKS on. */
  readonly notify: boolean;
  readonly log: Logger;
  readonly now?: () => Date;
}

export interface AiDriftSweeper {
  /** One pass over yesterday (UTC): the flags it recorded. */
  sweep(): Promise<readonly AiDrift[]>;
  start(): void;
  /** Stops the timer and waits for a pass in flight. */
  stop(): Promise<void>;
}

/**
 * The daily drift job (REQ-376 part two, D-1812). Every `everyMs` it judges the last whole UTC
 * day once: it rolls up each day of the window not rolled yet (one day's runs per transaction),
 * sums each ai node's ended steps that day and the 7 days before, applies the rule,
 * and records the flags, their deliveries and the day's mark in one transaction. The mark's key
 * and the flags' unique key mean several apis sweeping at once record and send each flag once.
 */
export function createAiDriftSweeper(opts: AiDriftSweeperOptions): AiDriftSweeper {
  async function sweep(): Promise<readonly AiDrift[]> {
    // Runs' created_at comes from the database clock, so the day ends by that clock too.
    const pending = await opts.uow.transaction(async ({ aiDrift }) => {
      const at = opts.now === undefined ? await aiDrift.clock() : opts.now();
      const day = judgedDay(new Date(at.getTime() - SETTLE_MS));
      return {
        ok: true,
        value: (await aiDrift.judged(day))
          ? null
          : { at, day, unrolled: await aiDrift.unrolledDays(day, BASELINE_DAYS) },
      };
    });
    if (pending.value === null) return [];
    const { at, day } = pending.value;
    // One transaction per day, so a first sweep over a long history stays within the timeout;
    // after that, each pass rolls only the day it judges (D-1886).
    for (const d of pending.value.unrolled) {
      await opts.uow.transaction(async ({ aiDrift }) => {
        await aiDrift.rollUp(d);
        return { ok: true, value: null };
      });
    }
    const read = await opts.uow.transaction(async ({ aiDrift }) => ({
      ok: true,
      value: await aiDrift.nodeDays(day, BASELINE_DAYS),
    }));
    const flags = driftingNodes(read.value);
    const res = await opts.uow.transaction(async ({ aiDrift, webhookDerive }) => {
      // The mark counts the flags the rule raised that pass, recorded now or before.
      if (!(await aiDrift.markJudged(day, flags.length))) return { ok: true, value: [] };
      const recorded = await aiDrift.record(
        flags.map((f) => ({ ...f, day, id: `adr_${randomBytes(16).toString('hex')}` })),
      );
      if (opts.notify && recorded.length > 0) {
        const endpoints = (await webhookDerive.activeEndpoints(opts.workspaceId)).filter((ep) =>
          ep.eventTypes.includes(AI_DRIFT_EVENT_TYPE),
        );
        const deliveries: DerivedDelivery[] = recorded.flatMap((d) => {
          const eventId = driftEventIdOf(d.seq);
          const payload = driftPayload(d, opts.workspaceId, eventId, at);
          return endpoints
            .filter((ep) => ep.workflowId === null || ep.workflowId === d.workflowId)
            .map((ep) => ({
              id: deliveryIdOf(ep.id, eventId),
              endpointId: ep.id,
              eventId,
              eventType: AI_DRIFT_EVENT_TYPE,
              payload,
            }));
        });
        await webhookDerive.insert(opts.workspaceId, deliveries);
      }
      return { ok: true, value: recorded };
    });
    for (const d of res.value) {
      opts.log.info(
        { drift_id: d.id, workflow_id: d.workflowId, node_id: d.nodeId, day: d.day },
        'ai step drift flagged',
      );
    }
    return res.value;
  }

  let running = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<unknown> = Promise.resolve();

  function schedule(delay: number): void {
    if (!running) return;
    timer = setTimeout(() => {
      inFlight = sweep().then(
        () => {
          schedule(opts.everyMs);
        },
        (err: unknown) => {
          opts.log.warn({ err }, 'ai drift sweep failed');
          schedule(opts.everyMs);
        },
      );
    }, delay);
  }

  return {
    sweep,
    start() {
      if (running) return;
      running = true;
      // The first pass soon after start, so a restart near midnight doesn't skip a day.
      schedule(Math.min(opts.everyMs, 60_000));
    },
    async stop() {
      running = false;
      clearTimeout(timer);
      await inFlight;
    },
  };
}
