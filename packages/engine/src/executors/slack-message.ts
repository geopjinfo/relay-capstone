import type { PlannedStep } from '../planner/plan-next-step.js';
import type { SideEffectClient } from '../ports/side-effect-client.js';
import type { StepErrorCode, StepResult } from '../types.js';
import { nextOf, type ExecutionContext, type NodeExecutor } from './executor.js';
import { sendFailureOnce, sentRecord } from './http-call.js';

/** Where every slack_message goes; the connection in `auth` must allow this origin (REQ-487). */
export const SLACK_API_ORIGIN = 'https://slack.com';

/** Slack's own limit on a message's text. */
export const SLACK_TEXT_MAX = 40_000;

// Slack answers 200 with ok:false. These two say Slack did nothing (busy or throttled), so another
// attempt is safe. internal_error and fatal_error stay permanent: Slack says part of the call may
// have gone through, so a retry could post twice. Every other error would fail the same way again.
const SLACK_OUTAGES = new Set(['service_unavailable', 'ratelimited']);
// The credential itself is the problem: the admin fixes the connection, not the step.
const SLACK_AUTH_ERRORS = new Set([
  'not_authed',
  'invalid_auth',
  'account_inactive',
  'token_revoked',
  'token_expired',
  'no_permission',
  'missing_scope',
  'not_allowed_token_type',
  'ekm_access_denied',
  'team_access_not_granted',
  'two_factor_setup_required',
]);

type Failed = Extract<StepResult, { kind: 'failed' }>;

function refused(code: StepErrorCode, message: string): Failed {
  return { kind: 'failed', class: 'permanent', error: { code, message } };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The opened credential: the worker swaps the reference for its header value before running. */
function authorization(auth: unknown): string | null {
  if (!isRecord(auth)) return null;
  for (const [name, value] of Object.entries(auth))
    if (name.toLowerCase() === 'authorization' && typeof value === 'string' && value !== '')
      return value;
  return null;
}

// Templates render to text; a whole-value template can hand over a number or boolean instead,
// and an object or a list is refused by name rather than read as empty.
const text = (value: unknown): string | null =>
  typeof value === 'string'
    ? value
    : typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
      : value === undefined || value === null
        ? ''
        : null;

/**
 * Posts one message with chat.postMessage (REQ-487, D-1535). A side effect, so the step key goes
 * out as Idempotency-Key like every send; Slack ignores it, so a step that was dispatched and
 * then lost its lease posts again on reclaim. Showing that as a "May repeat" badge is a follow-up.
 */
export function slackMessageExecutor(deps: { client: SideEffectClient }): NodeExecutor {
  return {
    type: 'slack_message',
    async execute(step: PlannedStep, ctx: ExecutionContext): Promise<StepResult> {
      const credential = authorization(step.input['auth']);
      if (credential === null)
        return refused('connection_unusable', 'auth.authorization has no opened credential');
      const fields = {
        channel: text(step.input['channel']),
        text: text(step.input['text']),
        thread_ts: text(step.input['thread_ts']),
      };
      for (const [name, value] of Object.entries(fields))
        if (value === null) return refused('invalid_params', `${name} is not text`);
      const channel = (fields.channel ?? '').trim();
      if (channel === '') return refused('invalid_params', 'channel is empty');
      const message = fields.text ?? '';
      if (message.trim() === '') return refused('invalid_params', 'text is empty');
      if (message.length > SLACK_TEXT_MAX)
        return refused('invalid_params', `text is over ${String(SLACK_TEXT_MAX)} characters`);
      const thread = (fields.thread_ts ?? '').trim();
      try {
        const response = await deps.client.send(
          {
            method: 'POST',
            url: `${SLACK_API_ORIGIN}/api/chat.postMessage`,
            headers: { authorization: credential },
            body: { channel, text: message, ...(thread === '' ? {} : { thread_ts: thread }) },
            ...(step.idempotencyKey === null ? {} : { idempotencyKey: step.idempotencyKey }),
          },
          ctx.signal,
        );
        const body = response.body;
        if (!isRecord(body) || typeof body['ok'] !== 'boolean')
          return {
            ...refused('upstream_invalid_response', 'Slack answered without ok'),
            attempts: [sentRecord(response, 'upstream_invalid_response')],
          };
        if (!body['ok']) {
          const error = typeof body['error'] === 'string' ? body['error'] : 'unknown_error';
          const code: StepErrorCode = SLACK_AUTH_ERRORS.has(error)
            ? 'connection_unusable'
            : 'upstream_http';
          return {
            kind: 'failed',
            class: SLACK_OUTAGES.has(error) ? 'transient' : 'permanent',
            error: {
              code,
              message: `Slack refused the message: ${error}`,
              status: response.status,
              body,
            },
            attempts: [sentRecord(response, code)],
          };
        }
        const posted = isRecord(body['message']) ? body['message'] : {};
        const threadTs = posted['thread_ts'];
        // The catalog promises strings: a ts that later threads a reply must never render empty.
        if (typeof body['ts'] !== 'string' || body['ts'] === '')
          return {
            ...refused('upstream_invalid_response', 'Slack answered ok without the message ts'),
            attempts: [sentRecord(response, 'upstream_invalid_response')],
          };
        return {
          kind: 'succeeded',
          output: {
            channel: typeof body['channel'] === 'string' ? body['channel'] : channel,
            ts: body['ts'],
            ...(typeof threadTs === 'string' ? { thread_ts: threadTs } : {}),
          },
          next: nextOf(step),
          attempts: [sentRecord(response)],
        };
      } catch (err) {
        return sendFailureOnce(err);
      }
    },
  };
}
