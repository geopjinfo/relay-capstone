import { z } from 'zod';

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
    source: z.enum(['template']).describe('Written from the facts above by a fixed template'),
  }),
});
export type AiInsights = z.infer<typeof AiInsights>;
