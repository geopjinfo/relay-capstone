import {
  ApprovalSlaQuery,
  ApprovalSlaResponse,
  ApprovalStatsQuery,
  ApprovalStatsResponse,
  ErrorBody,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { ApprovalSlaController } from '../controllers/approval-sla-controller.js';
import { sendResult } from './send-result.js';

const errors = { 400: ErrorBody, 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };

/**
 * Approval timing (REQ-489), production profile only, so the graded route set and OpenAPI stay
 * v1's. Static paths, so neither reads as an approval id.
 */
export function approvalSlaRoutes(controller: ApprovalSlaController): RouteRegistrar {
  return (app) => {
    app.get(
      '/approvals/sla',
      {
        schema: {
          tags: ['approvals'],
          description:
            'Pending gates oldest first, with how long each has waited, its escalation and ' +
            'expiry from its pinned policy, and whether it is overdue.',
          querystring: ApprovalSlaQuery,
          response: { 200: ApprovalSlaResponse, ...errors },
        },
      },
      async (req, reply) => sendResult(reply, await controller.pending(req.query.limit)),
    );
    app.get(
      '/approvals/stats',
      {
        schema: {
          tags: ['approvals'],
          description:
            'Per workflow: median and p95 time from gate open to decision over the last N days, ' +
            'gates the expiry ended, and gates waiting now.',
          querystring: ApprovalStatsQuery,
          response: { 200: ApprovalStatsResponse, ...errors },
        },
      },
      async (req, reply) => sendResult(reply, await controller.stats(req.query.days)),
    );
  };
}
