import type { PlannedStep } from '../planner/plan-next-step.js';
import type { OutboundRequest, SideEffectClient } from '../ports/side-effect-client.js';
import type { StepResult } from '../types.js';
import { nextOf, type ExecutionContext, type NodeExecutor } from './executor.js';
import { signBody } from '../secrets/connection-header.js';
import { atPointer, parseSuccessStatuses, withQuery } from './http-request-params.js';
import { sendFailure, sentRecord } from './http-call.js';

const METHODS = new Set<string>(['GET', 'POST', 'PUT', 'DELETE']);

function isMethod(value: unknown): value is OutboundRequest['method'] {
  return typeof value === 'string' && METHODS.has(value);
}

function stringHeaders(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  // Header values render through String() like any template value; nested objects aren't headers.
  // The key is the engine's alone (REQ-009), so a definition's Idempotency-Key, in any case, is dropped.
  return Object.fromEntries(
    Object.entries(value).flatMap(([k, v]) =>
      k.toLowerCase() !== 'idempotency-key' &&
      (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
        ? [[k, String(v)]]
        : [],
    ),
  );
}

// A templated URL can resolve to anything; only an absolute http(s) URL reaches the client.
function httpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const url = URL.parse(value);
  // The checked string itself is sent, so the request matches the URL the trace records.
  return url !== null && (url.protocol === 'http:' || url.protocol === 'https:')
    ? value
    : undefined;
}

/**
 * One HTTP call. A non-GET is a side effect and carries the step's key; a GET carries none.
 * Non-2xx fails the step through the client's error class (D-059), unless `success_statuses` lists
 * it (REQ-572), and the output is {status, body}.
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
      const url = httpUrl(step.input['url']);
      if (url === undefined) {
        return {
          kind: 'failed',
          class: 'permanent',
          error: { code: 'invalid_url', message: 'url is not an absolute http or https URL' },
        };
      }
      const headers = stringHeaders(step.input['headers']);
      const body = method !== 'GET' ? step.input['body'] : undefined;
      let payload: Pick<OutboundRequest, 'body' | 'rawBody'> = body === undefined ? {} : { body };
      const signing = ctx.signing;
      if (signing !== undefined) {
        // Sign the bytes that go out, and send exactly those: an empty body signs as "".
        const raw = body === undefined ? '' : JSON.stringify(body);
        const lower = signing.header.toLowerCase();
        for (const name of Object.keys(headers))
          if (name.toLowerCase() === lower) Reflect.deleteProperty(headers, name);
        headers[signing.header] = await signBody(
          raw,
          signing.key,
          signing.algorithm,
          signing.encoding,
        );
        payload = body === undefined ? {} : { rawBody: raw };
      }
      const timeoutMs = step.input['timeout_ms'];
      const maxResponseBytes = step.input['max_response_bytes'];
      const successText = step.input['success_statuses'];
      // A list publish never checked counts as absent, so the step keeps the v1 2xx rule.
      const successStatuses =
        typeof successText === 'string' ? parseSuccessStatuses(successText) : undefined;
      const request: OutboundRequest = {
        method,
        url: withQuery(url, step.input['query']),
        headers,
        ...payload,
        // Publish checked both; a snapshot it never saw can't crash the client with a bad one.
        ...(positiveInteger(timeoutMs) ? { timeoutMs } : {}),
        ...(positiveInteger(maxResponseBytes) ? { maxResponseBytes } : {}),
        ...(successStatuses === undefined ? {} : { successStatuses }),
        ...(step.idempotencyKey !== null ? { idempotencyKey: step.idempotencyKey } : {}),
      };
      try {
        const response = await deps.client.send(request, ctx.signal);
        const fields = mapFields(step.input['response'], response.body);
        return {
          kind: 'succeeded',
          output: {
            status: response.status,
            body: response.body,
            ...(fields === undefined ? {} : { fields }),
          },
          next: nextOf(step),
          attempts: [sentRecord(response)],
        };
      } catch (err) {
        return sendFailure(err);
      }
    },
  };
}

/** Each mapped field's value in the body, or null where its pointer finds nothing (REQ-465). */
function mapFields(response: unknown, body: unknown): Record<string, unknown> | undefined {
  if (typeof response !== 'object' || response === null || Array.isArray(response))
    return undefined;
  return Object.fromEntries(
    Object.entries(response).map(([field, pointer]) => [
      field,
      typeof pointer === 'string' ? (atPointer(body, pointer) ?? null) : null,
    ]),
  );
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
