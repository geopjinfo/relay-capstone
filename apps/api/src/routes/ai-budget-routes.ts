import {
  AiBudgetChange,
  AiBudgetKeyQuery,
  AiBudgets,
  AiBudgetUpdate,
  ErrorBody,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { AiBudgetController } from '../controllers/ai-budget-controller.js';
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
 * A workspace's AI budgets in micro-dollars (REQ-417, D-1352). Production only, behind
 * RELAY_AI_BUDGETS. Anyone who reads runs reads them; owners and admins change them, and each
 * change is an audit event.
 */
export function aiBudgetRoutes(controller: AiBudgetController): RouteRegistrar {
  return (app) => {
    app.get(
      '/ai/budgets',
      {
        schema: {
          tags: ['ai'],
          description:
            "The workspace's AI budgets, with this month's spend for the workspace and each workflow budget.",
          response: { 200: AiBudgets, ...ERRORS },
        },
      },
      async (_req, reply) => sendResult(reply, await controller.list()),
    );
    app.put(
      '/ai/budgets',
      {
        schema: {
          tags: ['ai'],
          description:
            'Sets one budget. Workspace ⊇ workflow ⊇ run: a budget larger than one it spends inside is 422 budget_not_nested. Owners and admins only; each change is an audit event.',
          body: AiBudgetUpdate,
          response: {
            200: AiBudgetChange,
            404: ErrorBody,
            413: ErrorBody,
            415: ErrorBody,
            422: ErrorBody,
            ...ERRORS,
          },
        },
      },
      async (req, reply) => sendResult(reply, await controller.put(req.body, auditSourceFor(req))),
    );
    app.delete(
      '/ai/budgets',
      {
        schema: {
          tags: ['ai'],
          description:
            'Removes one budget; spend inside it is then held only by the budgets above it. Owners and admins only; each removal is an audit event.',
          querystring: AiBudgetKeyQuery,
          response: { 200: AiBudgetChange, 404: ErrorBody, ...ERRORS },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.remove(req.query, auditSourceFor(req))),
    );
  };
}
