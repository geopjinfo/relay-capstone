import type { PlannedStep } from '../planner/plan-next-step.js';
import type { OutboundRequest, SideEffectClient } from '../ports/side-effect-client.js';
import type { StepResult } from '../types.js';
import { nextOf, type ExecutionContext, type NodeExecutor } from './executor.js';
import { upstreamFailure } from './upstream-failure.js';

const METHODS = new Set<string>(['GET', 'POST', 'PUT', 'DELETE']);

function isMethod(value: unknown): value is OutboundRequest['method'] {
  return typeof value === 'string' && METHODS.has(value);
}

function stringHeaders(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  // Header values render through String() like any template value; nested objects aren't headers.
  return Object.fromEntries(
    Object.entries(value).flatMap(([k, v]) =>
      typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
        ? [[k, String(v)]]
        : [],
    ),
  );
}

/**
 * One HTTP call. A non-GET is a side effect and carries the step's key; a GET carries none.
 * Non-2xx fails the step through the client's error class (D-059), and the output is {status, body}.
 */
export function httpRequestExecutor(deps: { client: SideEffectClient }): NodeExecutor {
  return {
    type: 'http_request',
    async execute(step: PlannedStep, ctx: ExecutionContext): Promise<StepResult> {
      const method = step.input['method'];
      if (!isMethod(method)) {
        return {
          kind: 'failed',
          class: 'permanent',
          error: {
            code: 'upstream_invalid_response',
            message: `unsupported method ${String(method)}`,
          },
        };
      }
      const request: OutboundRequest = {
        method,
        url: String(step.input['url']),
        headers: stringHeaders(step.input['headers']),
        ...(method !== 'GET' && step.input['body'] !== undefined
          ? { body: step.input['body'] }
          : {}),
        ...(step.idempotencyKey !== null ? { idempotencyKey: step.idempotencyKey } : {}),
      };
      try {
        const response = await deps.client.send(request, ctx.signal);
        return {
          kind: 'succeeded',
          output: { status: response.status, body: response.body },
          next: nextOf(step),
        };
      } catch (err) {
        return upstreamFailure(err);
      }
    },
  };
}
