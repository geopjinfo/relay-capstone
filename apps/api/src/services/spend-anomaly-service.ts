import { randomBytes } from 'node:crypto';
import { workspaceOf, type WorkspaceRef } from '../tenancy/request-tenant.js';
import { SPEND_ANOMALY_EVENT_TYPE, type SpendAnomalyWebhookPayload } from '@relay/contract';
import type {
  AuditRepository,
  DerivedDelivery,
  SpendAnomaly,
  SpendAnomalyRepository,
  UnitOfWork,
  WebhookDeriveRepository,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import {
  DEFAULT_FLOOR_MICROS,
  DEFAULT_THRESHOLD,
  detectAnomalies,
  judgedDay,
  type SubjectDays,
} from '../lib/spend-anomaly.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import { deliveryIdOf } from './webhook-deriver.js';

export type { SpendAnomaly } from '@relay/db';

/** The dearest subjects judged a day: a bound on the read, far past any real workspace's mix. */
const MAX_SUBJECTS = 200;
/**
 * A day is rolled up a minute after it ends: a ledger row is booked at its transaction's start
 * and seen at commit, and no checkpoint transaction stays open that long.
 */
export const SETTLE_MS = 60_000;

/** A flag's delivery event id: digits, apart from run events and approval notices (D-1611). */
export const anomalyEventIdOf = (seq: string): string => `2-${seq}`;

export function anomalyPayload(
  a: SpendAnomaly,
  eventId: string,
  at: Date,
): SpendAnomalyWebhookPayload {
  return {
    type: SPEND_ANOMALY_EVENT_TYPE,
    timestamp: at.toISOString(),
    data: {
      workspace_id: a.workspaceId,
      event_id: eventId,
      anomaly_id: a.id,
      subject_kind: a.kind,
      subject: a.subject,
      day: a.day,
      metric: a.metric,
      value_micros: a.valueMicros,
      median_micros: a.medianMicros,
      score: a.score,
      driver: narrowDriver(a.driver),
    },
  };
}

const DRIVERS = [
  'more_runs',
  'repair_calls',
  'more_tokens_per_call',
  'pricier_model',
  'price_change',
  'unclear',
] as const;
export type SpendAnomalyDriver = (typeof DRIVERS)[number];
const isDriver = (v: string): v is SpendAnomalyDriver => DRIVERS.some((d) => d === v);
/** The table's CHECK holds the same list, so anything else is schema drift worth failing on. */
export function narrowDriver(v: string): SpendAnomalyDriver {
  if (!isDriver(v)) throw new Error(`unknown spend anomaly driver: ${v}`);
  return v;
}

export interface SpendAnomalySweeperOptions {
  readonly uow: UnitOfWork<{
    readonly spendAnomalies: SpendAnomalyRepository;
    readonly webhookDerive: WebhookDeriveRepository;
  }>;
  readonly workspaceId: WorkspaceRef;
  readonly everyMs: number;
  /** Whether flags go out as deliveries: only with RELAY_WEBHOOKS on. */
  readonly notify: boolean;
  readonly log: Logger;
  readonly threshold?: number;
  readonly floorMicros?: bigint;
  readonly now?: () => Date;
}

export interface SpendAnomalySweeper {
  /** One pass over yesterday (UTC): the flags it recorded. */
  sweep(): Promise<readonly SpendAnomaly[]>;
  start(): void;
  /** Stops the timer and waits for a pass in flight. */
  stop(): Promise<void>;
}

/**
 * The daily anomaly job (REQ-598, D-1611). It runs every `everyMs` and judges the last whole UTC
 * day once. The first pass after midnight rolls each day of the window not yet rolled up from
 * that day's ledger rows alone (one day after the first time), then judges from the rollups and
 * marks the day judged; later passes see the mark and do nothing. The flags, their deliveries and
 * the mark commit together, and the unique keys mean several apis sweeping at once record and
 * send each flag once.
 */
export function createSpendAnomalySweeper(opts: SpendAnomalySweeperOptions): SpendAnomalySweeper {
  const floorMicros = opts.floorMicros ?? DEFAULT_FLOOR_MICROS;

  async function sweep(): Promise<readonly SpendAnomaly[]> {
    // The ledger's created_at comes from the database clock, so the day ends by that clock too.
    const pending = await opts.uow.transaction(async ({ spendAnomalies }) => {
      const at = opts.now === undefined ? await spendAnomalies.clock() : opts.now();
      const day = judgedDay(new Date(at.getTime() - SETTLE_MS));
      return {
        ok: true,
        value: (await spendAnomalies.judged(day))
          ? null
          : { at, day, unrolled: await spendAnomalies.unrolledDays(day) },
      };
    });
    if (pending.value === null) return [];
    const { at, day } = pending.value;
    // One transaction per day, so a first sweep over a long ledger stays within the timeout.
    for (const d of pending.value.unrolled) {
      await opts.uow.transaction(async ({ spendAnomalies }) => {
        await spendAnomalies.rollUp(d);
        return { ok: true, value: null };
      });
    }
    const read = await opts.uow.transaction(async ({ spendAnomalies }) => ({
      ok: true,
      value: await spendAnomalies.dailyMetrics({ day, floorMicros, maxSubjects: MAX_SUBJECTS }),
    }));
    const subjects: SubjectDays[] = read.value.map((s) => ({
      kind: s.kind,
      subject: s.subject,
      days: s.days.map((d) => ({ ...d, costMicros: BigInt(d.costMicros) })),
    }));
    const flags = detectAnomalies(subjects, {
      day,
      threshold: opts.threshold ?? DEFAULT_THRESHOLD,
      floorMicros,
    });
    const res = await opts.uow.transaction(async ({ spendAnomalies, webhookDerive }) => {
      // Marking first takes the day's row lock: a second sweep waits here, then finds the day
      // judged and records and sends nothing.
      if (!(await spendAnomalies.markJudged(day, flags.length))) return { ok: true, value: [] };
      const recorded = await spendAnomalies.record(
        flags.map((f) => ({ ...f, id: `san_${randomBytes(16).toString('hex')}` })),
      );
      if (opts.notify && recorded.length > 0) {
        const endpoints = (
          await webhookDerive.activeEndpoints(workspaceOf(opts.workspaceId))
        ).filter((ep) => ep.eventTypes.includes(SPEND_ANOMALY_EVENT_TYPE));
        const deliveries: DerivedDelivery[] = recorded.flatMap((a) => {
          const eventId = anomalyEventIdOf(a.seq);
          const payload = anomalyPayload(a, eventId, at);
          return endpoints
            .filter(
              (ep) =>
                ep.workflowId === null || (a.kind === 'workflow' && ep.workflowId === a.subject),
            )
            .map((ep) => ({
              id: deliveryIdOf(ep.id, eventId),
              endpointId: ep.id,
              eventId,
              eventType: SPEND_ANOMALY_EVENT_TYPE,
              payload,
            }));
        });
        await webhookDerive.insert(workspaceOf(opts.workspaceId), deliveries);
      }
      return { ok: true, value: recorded };
    });
    for (const a of res.value) {
      opts.log.info(
        {
          anomaly_id: a.id,
          subject_kind: a.kind,
          subject: a.subject,
          day: a.day,
          metric: a.metric,
        },
        'spend anomaly flagged',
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
          opts.log.warn({ err }, 'spend anomaly sweep failed');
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

export interface SpendAnomalyAck {
  readonly anomaly: SpendAnomaly;
  readonly already: boolean;
}

/** The flags as members see and acknowledge them (REQ-598). */
export interface SpendAnomalyService {
  list(limit?: number): Promise<Result<readonly SpendAnomaly[]>>;
  acknowledge(id: string, source: AuditSource): Promise<Result<SpendAnomalyAck>>;
}

export function createSpendAnomalyService(deps: {
  readonly uow: UnitOfWork<{
    readonly spendAnomalies: Pick<SpendAnomalyRepository, 'list' | 'acknowledge'>;
    readonly audit: Pick<AuditRepository, 'append'>;
  }>;
}): SpendAnomalyService {
  return {
    async list(limit = 50) {
      const res = await deps.uow.transaction(async ({ spendAnomalies }) => ({
        ok: true,
        value: await spendAnomalies.list(limit),
      }));
      return ok(res.value);
    },

    async acknowledge(id, source) {
      return deps.uow.transaction(
        async ({ spendAnomalies, audit }): Promise<Result<SpendAnomalyAck>> => {
          const by = source.actorId ?? source.actorType;
          const out = await spendAnomalies.acknowledge(id, by);
          if (out.kind === 'not_found') {
            return fail<SpendAnomalyAck>('not_found', `spend anomaly ${id} not found`);
          }
          if (out.kind === 'already') return ok({ anomaly: out.anomaly, already: true });
          await recordAudit(audit, source, {
            area: 'platform',
            action: 'ai_spend_anomaly_acknowledged',
            targetType: 'ai_spend_anomaly',
            targetId: id,
            summary: {
              subject_kind: out.anomaly.kind,
              subject: out.anomaly.subject,
              day: out.anomaly.day,
              metric: out.anomaly.metric,
            },
          });
          return ok({ anomaly: out.anomaly, already: false });
        },
      );
    },
  };
}
