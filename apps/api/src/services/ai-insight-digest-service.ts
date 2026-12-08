import { randomBytes } from 'node:crypto';
import {
  AiInsights,
  SPEND_DIGEST_EVENT_TYPE,
  type SpendDigestWebhookPayload,
} from '@relay/contract';
import type {
  AiInsightDigest,
  AiInsightDigestRepository,
  DerivedDelivery,
  UnitOfWork,
  WebhookDeriveRepository,
} from '@relay/db';
import { insightsWire } from '../lib/ai-insights-wire.js';
import type { InsightWorder } from '../lib/insight-wording.js';
import type { Logger } from '../observability/logger.js';
import type { AiInsightService } from './ai-insight-service.js';
import { ok, type Result } from './result.js';
import { deliveryIdOf } from './webhook-deriver.js';
import { SETTLE_MS } from './spend-anomaly-service.js';

const DAY_MS = 86_400_000;
/** Digests one list answers: about a quarter of weekly digests (the repository's cap). */
const DIGEST_LIST_LIMIT = 12;

/**
 * A digest's delivery event id: digits, apart from run events (`>=3-`), notices (`1-`) and spend
 * flags (`2-`) (D-1742). Drift flags use `0-<seq>` and test deliveries `0-` with 19 digits, so a
 * digest takes `0-1` and its seq padded to 19 digits: 20 digits, which neither ever reaches
 * (D-1888). Before, a digest and a drift flag with the same seq made the same id, and an endpoint
 * subscribed to both kept only the first.
 */
export function digestEventIdOf(seq: string): string {
  if (!/^\d{1,19}$/.test(seq)) throw new Error(`not a digest seq: ${seq}`);
  return `0-1${seq.padStart(19, '0')}`;
}

/** The Monday that ends the last whole UTC week at `at`, as `YYYY-MM-DD`. */
export function digestMonday(at: Date): string {
  const midnight = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
  // getUTCDay: Sunday 0, Monday 1. Step back to the latest Monday at or before the day.
  const back = (new Date(midnight).getUTCDay() + 6) % 7;
  return new Date(midnight - back * DAY_MS).toISOString().slice(0, 10);
}

export interface StoredDigest {
  readonly id: string;
  readonly weekFrom: string;
  readonly weekTo: string;
  readonly createdAt: Date;
  readonly insights: AiInsights;
}

export function digestPayload(
  d: AiInsightDigest,
  insights: AiInsights,
  at: Date,
): SpendDigestWebhookPayload {
  return {
    type: SPEND_DIGEST_EVENT_TYPE,
    timestamp: at.toISOString(),
    data: {
      workspace_id: d.workspaceId,
      event_id: digestEventIdOf(d.seq),
      digest_id: d.id,
      from: insights.from,
      to: insights.to,
      week_micros: insights.week_micros,
      prior_week_micros: insights.prior_week_micros,
      change_pct: insights.change_pct,
      open_anomalies: insights.open_anomalies,
      suggestions: insights.suggestions,
    },
  };
}

/** A stored digest read back through the insights schema: drift is a 500, never a guess. */
function stored(d: AiInsightDigest): StoredDigest {
  const parsed = AiInsights.safeParse(d.insights);
  if (!parsed.success)
    throw new Error(`stored insight digest ${d.id} does not fit the insights shape`);
  return {
    id: d.id,
    weekFrom: d.weekFrom,
    weekTo: d.weekTo,
    createdAt: d.createdAt,
    insights: parsed.data,
  };
}

/** The stored weekly digests (REQ-599 part two). */
export interface AiInsightDigestService {
  list(): Promise<Result<readonly StoredDigest[]>>;
}

export function createAiInsightDigestService(deps: {
  readonly uow: UnitOfWork<{ readonly aiInsightDigests: AiInsightDigestRepository }>;
}): AiInsightDigestService {
  return {
    async list() {
      const res = await deps.uow.transaction(async ({ aiInsightDigests }) =>
        ok(await aiInsightDigests.list(DIGEST_LIST_LIMIT)),
      );
      if (!res.ok) return res;
      return ok(res.value.map(stored));
    },
  };
}

export interface InsightDigestSweeperOptions {
  readonly uow: UnitOfWork<{
    readonly aiInsightDigests: AiInsightDigestRepository;
    readonly webhookDerive: WebhookDeriveRepository;
  }>;
  readonly insights: AiInsightService;
  /** RELAY_AI_INSIGHTS_WORDING: the summary is worded through the default route (part three). */
  readonly worder?: InsightWorder;
  readonly workspaceId: string;
  readonly everyMs: number;
  /** Whether a digest goes out as deliveries: only with RELAY_WEBHOOKS on. */
  readonly notify: boolean;
  readonly log: Logger;
  readonly now?: () => Date;
}

export interface InsightDigestSweeper {
  /** One check of the last whole week: the digest it stored, or null when there was one. */
  sweep(): Promise<StoredDigest | null>;
  start(): void;
  /** Stops the timer and waits for a check in flight. */
  stop(): Promise<void>;
}

/**
 * The weekly digest job (REQ-599 part two, D-1742). Every `everyMs` it looks at the last whole
 * UTC week, Monday to Sunday, from a minute after it ended, and stores that week's insights once.
 * Only the api whose insert landed sends it, in the same transaction, so several apis checking at
 * once store and send each week once. Only the last week is made: a week the api was down for
 * stays without a digest.
 */
export function createInsightDigestSweeper(
  opts: InsightDigestSweeperOptions,
): InsightDigestSweeper {
  const now = opts.now ?? (() => new Date());

  async function sweep(): Promise<StoredDigest | null> {
    const at = now();
    const monday = digestMonday(at);
    // In the week's settle minute, wait for the next check: looking at the week before instead
    // would make a week the api was down for late.
    if (at.getTime() < Date.parse(`${monday}T00:00:00Z`) + SETTLE_MS) return null;
    const weekFrom = new Date(Date.parse(`${monday}T00:00:00Z`) - 7 * DAY_MS)
      .toISOString()
      .slice(0, 10);
    const done = await opts.uow.transaction(async ({ aiInsightDigests }) => ({
      ok: true as const,
      value: await aiInsightDigests.has(weekFrom),
    }));
    if (done.value) return null;
    const computed = await opts.insights.insights(monday);
    if (!computed.ok) throw new Error(`insights for ${weekFrom}: ${computed.error.message}`);
    const facts = insightsWire(computed.value);
    // The call happens before any transaction opens; a refused or failed one keeps the template.
    const worded =
      opts.worder === undefined
        ? null
        : await Promise.resolve()
            .then(() => opts.worder?.word(facts))
            .catch((err: unknown) => {
              opts.log.warn(
                {
                  workspace_id: opts.workspaceId,
                  error: err instanceof Error ? err.name : 'unknown',
                },
                'ai insight digest wording failed, template kept',
              );
              return null;
            });
    const insights =
      worded?.kind === 'worded'
        ? {
            ...facts,
            summary: { text: worded.text, source: 'model' as const, route: worded.route },
          }
        : facts;
    const res = await opts.uow.transaction(async ({ aiInsightDigests, webhookDerive }) => {
      const digest = await aiInsightDigests.store({
        id: `aid_${randomBytes(16).toString('hex')}`,
        weekFrom,
        insights,
      });
      if (digest === null) return { ok: true as const, value: null };
      if (opts.notify) {
        const eventId = digestEventIdOf(digest.seq);
        const payload = digestPayload(digest, insights, at);
        // A workflow's endpoint gets that workflow's events; the digest is the workspace's.
        const deliveries: DerivedDelivery[] = (
          await webhookDerive.activeEndpoints(opts.workspaceId)
        )
          .filter((ep) => ep.workflowId === null && ep.eventTypes.includes(SPEND_DIGEST_EVENT_TYPE))
          .map((ep) => ({
            id: deliveryIdOf(ep.id, eventId),
            endpointId: ep.id,
            eventId,
            eventType: SPEND_DIGEST_EVENT_TYPE,
            payload,
          }));
        await webhookDerive.insert(opts.workspaceId, deliveries);
      }
      return { ok: true as const, value: digest };
    });
    if (res.value === null) return null;
    opts.log.info(
      { digest_id: res.value.id, week_from: res.value.weekFrom },
      'ai insight digest stored',
    );
    return stored(res.value);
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
          opts.log.warn({ err }, 'ai insight digest check failed');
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
      // The first check soon after start, so a restart early on a Monday doesn't wait an hour.
      schedule(Math.min(opts.everyMs, 60_000));
    },
    async stop() {
      running = false;
      clearTimeout(timer);
      await inFlight;
    },
  };
}
