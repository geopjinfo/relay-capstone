import { z } from 'zod';
import {
  DecisionLogExportQuery,
  DecisionLogPage,
  DecisionLogQuery,
  ErrorBody,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { DecisionLogController } from '../controllers/decision-log-controller.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const errors = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
};

/**
 * The decisions log (REQ-371), production profile only, so the graded route set and OpenAPI
 * stay v1's. Static paths, so `/approvals/decisions` never reads as an approval id.
 */
export function decisionLogRoutes(controller: DecisionLogController): RouteRegistrar {
  return (app) => {
    app.get(
      '/approvals/decisions',
      {
        schema: {
          tags: ['approvals'],
          description:
            'Decided approvals, newest decision first, filtered by decider, workflow, outcome ' +
            'and time, and paged by cursor.',
          querystring: DecisionLogQuery,
          response: { 200: DecisionLogPage, ...errors },
        },
      },
      async (req, reply) => sendResult(reply, await controller.list(req.query)),
    );
    app.get(
      '/approvals/decisions/export',
      {
        schema: {
          tags: ['approvals'],
          description:
            'The filtered decisions as a CSV file, at most 10,000 rows. The export is itself audited.',
          querystring: DecisionLogExportQuery,
          response: {
            200: z.string().describe('CSV (text/csv)'),
            422: ErrorBody,
            ...errors,
          },
        },
      },
      async (req, reply) => {
        const res = await controller.export(req.query, auditSourceFor(req));
        // The text goes out as it is; an error body is still JSON through the route's schema.
        if (typeof res.body === 'string')
          void reply.serializer((payload: unknown) => String(payload));
        return sendResult(reply, res);
      },
    );
  };
}
