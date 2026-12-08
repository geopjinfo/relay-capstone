import {
  AiSpendAnomalies,
  AiSpendAnomaliesQuery,
  AiSpendAnomalyAcknowledged,
  AiSpendAnomalyParams,
  ErrorBody,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { SpendAnomalyController } from '../controllers/spend-anomaly-controller.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const ERRORS = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  429: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
} as const;

/**
 * AI spend anomaly flags (REQ-598, D-1611). Production only, behind RELAY_SPEND_ANOMALIES.
 * Anyone who reads runs reads them; owners and admins acknowledge them, and each
 * acknowledgement is an audit event.
 */
export function spendAnomalyRoutes(controller: SpendAnomalyController): RouteRegistrar {
  return (app) => {
    app.get(
      '/ai/spend-anomalies',
      {
        schema: {
          tags: ['ai'],
          description:
            "The workspace's AI spend anomaly flags, open ones first, then the newest day: a workflow's or model's spend, or cost per run, on one UTC day far above its trailing 28-day median, with what drove it.",
          querystring: AiSpendAnomaliesQuery,
          response: { 200: AiSpendAnomalies, ...ERRORS },
        },
      },
      async (req, reply) => sendResult(reply, await controller.list(req.query.limit)),
    );
    app.post(
      '/ai/spend-anomalies/:id/acknowledge',
      {
        schema: {
          tags: ['ai'],
          description:
            'Acknowledges one flag. A flag already acknowledged is answered as it is, with `already: true`, and nothing changes. Owners and admins only; each acknowledgement is an audit event.',
          params: AiSpendAnomalyParams,
          response: { 200: AiSpendAnomalyAcknowledged, 404: ErrorBody, ...ERRORS },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.acknowledge(req.params.id, auditSourceFor(req))),
    );
  };
}
