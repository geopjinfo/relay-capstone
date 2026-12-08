import { AiInsightDigestList, AiInsights, AiInsightsQuery, ErrorBody } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { AiInsightController } from '../controllers/ai-insight-controller.js';
import { sendResult } from './send-result.js';

const ERRORS = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  429: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
} as const;

/** AI spend insights (REQ-599, D-1741, D-1742). Production only, behind RELAY_AI_INSIGHTS; read-only. */
export function aiInsightRoutes(controller: AiInsightController): RouteRegistrar {
  return (app) => {
    app.get(
      '/ai/insights',
      {
        schema: {
          tags: ['ai'],
          description:
            "The last week's AI spend against the week before, the dearest workflows, and up to 5 suggestions worked out from the ledger, budgets and open spend flags, each linking to the setting it names, with a plain summary. Nothing is changed.",
          querystring: AiInsightsQuery,
          response: { 200: AiInsights, ...ERRORS },
        },
      },
      async (req, reply) => sendResult(reply, await controller.insights(req.query.as_of)),
    );
    app.get(
      '/ai/insights/digests',
      {
        schema: {
          tags: ['ai'],
          description:
            'The weekly AI spend digests, newest week first, at most 12: each week, Monday to Sunday in UTC, with its insights as they were when the digest was made a minute after the week ended.',
          response: { 200: AiInsightDigestList, ...ERRORS },
        },
      },
      async (_req, reply) => sendResult(reply, await controller.digests()),
    );
  };
}
