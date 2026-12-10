import { randomBytes } from 'node:crypto';
import { workspaceOf, type WorkspaceRef } from '../tenancy/request-tenant.js';
import {
  AI_DRIFT_EVENT_TYPE,
  AI_ENUM_DRIFT_EVENT_TYPE,
  type AiDriftWebhookPayload,
  type AiEnumDriftWebhookPayload,
} from '@relay/contract';
import type {
  AiDrift,
  AiDriftRepository,
  AiEnumDrift,
  AiEnumValueDays,
  DerivedDelivery,
  UnitOfWork,
  WebhookDeriveRepository,
} from '@relay/db';
import { BASELINE_DAYS, driftingNodes, rateOf, spreadingValues } from '../lib/ai-drift.js';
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

/**
 * An enum drift flag's delivery event id: `0-3` and the seq padded to 19 digits, the next kind
 * digit under `0-` after digests (`1`) and drift flags (`2`), D-1888. Twenty digits, so it can't
 * meet a test delivery's 19 or any shorter id sent before.
 */
export function enumDriftEventIdOf(seq: string): string {
  if (!/^\d{1,19}$/.test(seq)) throw new Error(`not an enum drift seq: ${seq}`);
  return `0-3${seq.padStart(19, '0')}`;
}

export function enumDriftPayload(
  d: AiEnumDrift,
  workspaceId: string,
  eventId: string,
  at: Date,
): AiEnumDriftWebhookPayload {
  return {
    type: AI_ENUM_DRIFT_EVENT_TYPE,
    timestamp: at.toISOString(),
    data: {
      workspace_id: workspaceId,
      event_id: eventId,
      drift_id: d.id,
      workflow_id: d.workflowId,
      node_id: d.nodeId,
      day: d.day,
      field: d.field,
      value: d.value,
      share: rateOf(d.count, d.total),
      baseline_share: rateOf(d.baselineCount, d.baselineTotal),
      count: d.count,
      total: d.total,
      baseline_count: d.baselineCount,
      baseline_total: d.baselineTotal,
    },
  };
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
  readonly workspaceId: WorkspaceRef;
  readonly everyMs: number;
  /** Whether flags go out as deliveries: only with RELAY_WEBHOOKS on. */
  readonly notify: boolean;
  readonly log: Logger;
  readonly now?: () => Date;
}

/** The flags one pass recorded: troubled-rate flags and enum spread flags. */
export interface AiDriftSweep {
  readonly drifts: readonly AiDrift[];
  readonly enumDrifts: readonly AiEnumDrift[];
}

export interface AiDriftSweeper {
  /** One pass over yesterday (UTC): the flags it recorded. */
  sweep(): Promise<AiDriftSweep>;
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
const NOTHING: AiDriftSweep = { drifts: [], enumDrifts: [] };

export function createAiDriftSweeper(opts: AiDriftSweeperOptions): AiDriftSweeper {
  /**
   * The enum answers of the judged day and the week before (D-1930), in their own transactions,
   * so a slow or failing enum count never holds up the rate rule: on failure the pass logs it and
   * judges rates alone, and that day gets no enum flags.
   */
  async function enumValues(
    day: string,
    unrolled: readonly string[],
  ): Promise<readonly AiEnumValueDays[]> {
    // Each day on its own: one that keeps failing is read live instead and doesn't stop the rest.
    for (const d of unrolled) {
      try {
        await opts.uow.transaction(async ({ aiDrift }) => {
          await aiDrift.rollUpEnums(d);
          return { ok: true, value: null };
        });
      } catch (err) {
        opts.log.warn({ err, day: d }, 'ai enum rollup failed');
      }
    }
    try {
      const read = await opts.uow.transaction(async ({ aiDrift }) => ({
        ok: true,
        value: await aiDrift.enumDays(day, BASELINE_DAYS),
      }));
      return read.value;
    } catch (err) {
      opts.log.warn({ err, day }, 'ai enum drift read failed');
      return [];
    }
  }

  async function sweep(): Promise<AiDriftSweep> {
    // Runs' created_at comes from the database clock, so the day ends by that clock too.
    const pending = await opts.uow.transaction(async ({ aiDrift }) => {
      const at = opts.now === undefined ? await aiDrift.clock() : opts.now();
      const day = judgedDay(new Date(at.getTime() - SETTLE_MS));
      return {
        ok: true,
        value: (await aiDrift.judged(day))
          ? null
          : {
              at,
              day,
              unrolled: await aiDrift.unrolledDays(day, BASELINE_DAYS),
              unrolledEnums: await aiDrift.unrolledEnumDays(day, BASELINE_DAYS),
            },
      };
    });
    if (pending.value === null) return NOTHING;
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
    const spreads = spreadingValues(await enumValues(day, pending.value.unrolledEnums));
    const res = await opts.uow.transaction(async ({ aiDrift, webhookDerive }) => {
      // The mark counts the rate flags the rule raised that pass, recorded now or before.
      if (!(await aiDrift.markJudged(day, flags.length))) return { ok: true, value: NOTHING };
      const recorded = await aiDrift.record(
        flags.map((f) => ({ ...f, day, id: `adr_${randomBytes(16).toString('hex')}` })),
      );
      const enumRecorded = await aiDrift.recordEnum(
        spreads.map((v) => ({
          id: `aed_${randomBytes(16).toString('hex')}`,
          workflowId: v.workflowId,
          nodeId: v.nodeId,
          day,
          field: v.field,
          value: v.value,
          count: v.count,
          total: v.total,
          baselineCount: v.baselineCount,
          baselineTotal: v.baselineTotal,
        })),
      );
      if (opts.notify && recorded.length + enumRecorded.length > 0) {
        const active = await webhookDerive.activeEndpoints(workspaceOf(opts.workspaceId));
        const endpoints = active.filter((ep) => ep.eventTypes.includes(AI_DRIFT_EVENT_TYPE));
        const enumEndpoints = active.filter((ep) =>
          ep.eventTypes.includes(AI_ENUM_DRIFT_EVENT_TYPE),
        );
        const enumDeliveries: DerivedDelivery[] = enumRecorded.flatMap((d) => {
          const eventId = enumDriftEventIdOf(d.seq);
          const payload = enumDriftPayload(d, workspaceOf(opts.workspaceId), eventId, at);
          return enumEndpoints
            .filter((ep) => ep.workflowId === null || ep.workflowId === d.workflowId)
            .map((ep) => ({
              id: deliveryIdOf(ep.id, eventId),
              endpointId: ep.id,
              eventId,
              eventType: AI_ENUM_DRIFT_EVENT_TYPE,
              payload,
            }));
        });
        const deliveries: DerivedDelivery[] = recorded.flatMap((d) => {
          const eventId = driftEventIdOf(d.seq);
          const payload = driftPayload(d, workspaceOf(opts.workspaceId), eventId, at);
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
        await webhookDerive.insert(workspaceOf(opts.workspaceId), [
          ...deliveries,
          ...enumDeliveries,
        ]);
      }
      return { ok: true, value: { drifts: recorded, enumDrifts: enumRecorded } };
    });
    for (const d of res.value.drifts) {
      opts.log.info(
        { drift_id: d.id, workflow_id: d.workflowId, node_id: d.nodeId, day: d.day },
        'ai step drift flagged',
      );
    }
    for (const d of res.value.enumDrifts) {
      opts.log.info(
        {
          drift_id: d.id,
          workflow_id: d.workflowId,
          node_id: d.nodeId,
          day: d.day,
          field: d.field,
        },
        'ai enum drift flagged',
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
