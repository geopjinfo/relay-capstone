import { z } from 'zod';
import { DomainError } from '../errors.js';
import type { PlannedStep } from '../planner/plan-next-step.js';
import type { SideEffectClient } from '../ports/side-effect-client.js';
import type { StepResult } from '../types.js';
import { nextOf, type ExecutionContext, type NodeExecutor } from './executor.js';
import { sendFailure, sentRecord } from './http-call.js';

const outcomeSchema = z.object({ status: z.string(), reference_id: z.string() });

/**
 * refund or replacement on the mock world. The planner has already checked the gate (D-021), so a
 * step reaches here only with an approved approval before it. A templated order_id is already URL-encoded; a literal one is the author's (D-059).
 */
export function orderActionExecutor(deps: {
  client: SideEffectClient;
  mockWorldUrl: string;
}): NodeExecutor {
  const worldUrl = deps.mockWorldUrl.replace(/\/+$/, '');
  return {
    type: 'order_action',
    async execute(step: PlannedStep, ctx: ExecutionContext): Promise<StepResult> {
      if (step.idempotencyKey === null) {
        throw new DomainError(
          'unreachable',
          `order_action step ${String(step.stepSeq)} has no idempotency key`,
        );
      }
      const action = step.input['action'];
      // Publish checks the enum and action isn't templatable, so anything else is a bug; never default to a refund.
      if (action !== 'refund' && action !== 'replacement') {
        throw new DomainError(
          'unreachable',
          `order_action action ${String(action)} is not in the catalog`,
        );
      }
      const amount = step.input['amount_usd'];
      // Full refund when amount_usd is omitted (mock_world.py:234); replacement takes no body.
      const body = action === 'refund' && typeof amount === 'number' ? { amount_usd: amount } : {};
      const url = `${worldUrl}/orders/${String(step.input['order_id'])}/${action}`;
      let response;
      try {
        response = await deps.client.send(
          { method: 'POST', url, headers: {}, body, idempotencyKey: step.idempotencyKey },
          ctx.signal,
        );
      } catch (err) {
        return sendFailure(err);
      }
      const parsed = outcomeSchema.safeParse(response.body);
      if (!parsed.success) {
        return {
          kind: 'failed',
          class: 'permanent',
          error: {
            code: 'upstream_invalid_response',
            message: `${action} answered without status and reference_id`,
          },
          attempts: [sentRecord(response, 'upstream_invalid_response')],
        };
      }
      return {
        kind: 'succeeded',
        output: parsed.data,
        next: nextOf(step),
        attempts: [sentRecord(response)],
      };
    },
  };
}
