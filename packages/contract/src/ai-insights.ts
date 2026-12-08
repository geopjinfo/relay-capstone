import { z } from 'zod';
import { Timestamp } from './common.js';
import { SPEND_DIGEST_EVENT_TYPE } from './webhook-events.js';

// AI spend insights (REQ-599, D-1741): production profile route behind RELAY_AI_INSIGHTS.

const Micros = z.string().regex(/^\d{1,19}$/);
const Day = z.iso.date();

export const AiInsightsQuery = z.strictObject({
  as_of: Day.optional().describe(
    'Insights for the 7 whole UTC days before this day, which must not be after today; default today',
  ),
});
export type AiInsightsQuery = z.infer<typeof AiInsightsQuery>;

const Suggestion = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('cap_repair_calls'),
    workflow_id: z.string(),
    saving_micros: Micros.describe(
      "What the workflow's repair calls and later turns cost this week",
    ),
    link: z.string(),
  }),
  z.strictObject({
    kind: z.literal('cheaper_model'),
    workflow_id: z.string(),
    model: z.string().describe('The model that answered most of its calls this week'),
    cheaper_model: z.string().describe('A model the workspace already ran this week'),
    saving_micros: Micros.describe(
      "What the top model's calls were paid this week minus their tokens at the cheaper model's price",
    ),
    link: z.string(),
  }),
  z.strictObject({
    kind: z.literal('budget_change'),
    workflow_id: z.string().nullable().describe('Null for the workspace budget'),
    status: z.enum(['hit', 'will_hit']),
    hit_on: Day.nullable(),
    link: z.string(),
  }),
  z.strictObject({
    kind: z.literal('review_anomalies'),
    count: z.int().positive(),
    link: z.string(),
  }),
]);

export const AiInsights = z.strictObject({
  from: Day.describe('First UTC day of the week'),
  to: Day.describe('Last UTC day of the week, included'),
  week_micros: Micros,
  prior_week_micros: Micros,
  change_pct: z
    .int()
    .nullable()
    .describe('Whole percent against the week before; null when that week spent nothing'),
  workflows: z
    .array(
      z.strictObject({
        workflow_id: z.string(),
        week_micros: Micros,
        prior_week_micros: Micros,
        calls: z.int().nonnegative(),
        repair_micros: Micros,
        top_model: z.string().nullable(),
      }),
    )
    .describe('The dearest 5 workflows this week'),
  open_anomalies: z
    .int()
    .nonnegative()
    .nullable()
    .describe(
      'Unacknowledged spend flags (at most 200 counted); null without RELAY_SPEND_ANOMALIES',
    ),
  suggestions: z
    .array(Suggestion)
    .describe(
      'At most 5: budgets reached or about to be, open flags, then savings of at least $1, dearest first. Each links to the page whose setting it names; none is applied on its own.',
    ),
  summary: z.strictObject({
    text: z.string(),
    source: z
      .enum(['template', 'model'])
      .describe(
        "template: written from the facts above by a fixed template. model: a weekly digest's summary worded by the workspace's default route, kept only because every figure in it is one of the facts",
      ),
    route: z.string().optional().describe('The route that worded it, with source model'),
  }),
});
export type AiInsights = z.infer<typeof AiInsights>;

// Weekly digests (REQ-599 part two, D-1742).

export const AI_INSIGHT_DIGEST_ID_PATTERN = /^aid_[0-9a-f]{32}$/;

export const AiInsightDigest = z.strictObject({
  id: z.string().regex(AI_INSIGHT_DIGEST_ID_PATTERN),
  from: Day.describe("The week's Monday, UTC"),
  to: Day.describe("The week's Sunday, included"),
  created_at: Timestamp,
  insights: AiInsights.describe(
    'The insights for that week, as they were when the digest was made',
  ),
});
export type AiInsightDigest = z.infer<typeof AiInsightDigest>;

export const AiInsightDigestList = z.strictObject({
  digests: z.array(AiInsightDigest).describe('The newest 12 weeks first'),
});
export type AiInsightDigestList = z.infer<typeof AiInsightDigestList>;

/** The body a `standard` endpoint gets for a new weekly digest. */
export const SpendDigestWebhookPayload = z.strictObject({
  type: z.literal(SPEND_DIGEST_EVENT_TYPE),
  timestamp: Timestamp,
  data: z.strictObject({
    workspace_id: z.string(),
    event_id: z.string(),
    digest_id: z.string().regex(AI_INSIGHT_DIGEST_ID_PATTERN),
    from: Day,
    to: Day,
    week_micros: Micros,
    prior_week_micros: Micros,
    change_pct: z.int().nullable(),
    open_anomalies: z.int().nonnegative().nullable(),
    suggestions: AiInsights.shape.suggestions,
  }),
});
export type SpendDigestWebhookPayload = z.infer<typeof SpendDigestWebhookPayload>;
