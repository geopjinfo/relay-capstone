import { z } from 'zod';
import { DomainError } from '../errors.js';
import type { PlannedStep } from '../planner/plan-next-step.js';
import type { SideEffectClient } from '../ports/side-effect-client.js';
import type { StepResult } from '../types.js';
import { nextOf, type ExecutionContext, type NodeExecutor } from './executor.js';
import { sendFailure, sentRecord } from './http-call.js';

const deliveredSchema = z.object({ delivered: z.boolean(), notification_id: z.string() });

/**
 * Builds the wire body from the resolved params, never by forwarding them (SAD section 6 wire table):
 * chat puts `to` in `channel`, so a run can only reach the target the definition names (REQ-018).
 */
function request(
  step: PlannedStep,
  worldUrl: string,
  emailUrl: string,
): { url: string; body: Record<string, unknown> } {
  const to = String(step.input['to']);
  const message = String(step.input['message']);
  if (step.input['channel'] === 'email') {
    const subject = step.input['subject'];
    return {
      url: `${emailUrl}/email/send`,
      body: typeof subject === 'string' ? { to, subject, message } : { to, message },
    };
  }
  return { url: `${worldUrl}/chat/message`, body: { channel: to, message } };
}

export function notifyExecutor(deps: {
  client: SideEffectClient;
  mockWorldUrl: string;
  /** Where email notifications go; the mock world when unset (REQ-585, D-1605). */
  emailUrl?: string;
}): NodeExecutor {
  const worldUrl = deps.mockWorldUrl.replace(/\/+$/, '');
  const emailUrl = (deps.emailUrl ?? deps.mockWorldUrl).replace(/\/+$/, '');
  return {
    type: 'notify',
    async execute(step: PlannedStep, ctx: ExecutionContext): Promise<StepResult> {
      if (step.idempotencyKey === null) {
        throw new DomainError(
          'unreachable',
          `notify step ${String(step.stepSeq)} has no idempotency key`,
        );
      }
      const { url, body } = request(step, worldUrl, emailUrl);
      let response;
      try {
        response = await deps.client.send(
          { method: 'POST', url, headers: {}, body, idempotencyKey: step.idempotencyKey },
          ctx.signal,
        );
      } catch (err) {
        return sendFailure(err);
      }
      const parsed = deliveredSchema.safeParse(response.body);
      if (!parsed.success) {
        return {
          kind: 'failed',
          class: 'permanent',
          error: {
            code: 'upstream_invalid_response',
            message: `${url} answered without delivered and notification_id`,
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
