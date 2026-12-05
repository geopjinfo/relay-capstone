import { z } from 'zod';
import { ErrorBody, NoBody, SlackId } from '@relay/contract';
import type { RelayFastify, RouteRegistrar } from '../app.js';
import { toErrorResult } from '../controllers/http-result.js';
import { checkSlackSignature } from '../lib/slack-signature.js';
import type {
  SlackClick,
  SlackInteractionController,
  SlackReply,
} from '../controllers/slack-interaction-controller.js';
import { sendResult } from './send-result.js';

/** Where a reply goes back to Slack; only Slack's own host, so a forged URL can't aim it. */
export type SlackResponder = (responseUrl: string, reply: SlackReply) => Promise<void>;

/** Slack's interaction payloads carry the whole message; ours are small, so this is roomy. */
const BODY_LIMIT = 256 * 1024;
const RESPONSE_ORIGIN = 'https://hooks.slack.com';

/** The button's value, set by the worker when it posts the message (part three). */
export const SlackButtonValue = z.strictObject({
  r: z.string().regex(/^run_[A-Za-z0-9_-]{1,100}$/),
  n: z.string().min(1).max(200),
});

const Payload = z
  .object({
    type: z.string(),
    team: z
      .object({ id: SlackId, domain: z.string().max(200).optional() })
      .loose()
      .nullish(),
    user: z
      .object({
        id: SlackId,
        team_id: SlackId.optional(),
        username: z.string().max(200).optional(),
        name: z.string().max(200).optional(),
      })
      .loose(),
    response_url: z.string().max(2_000).optional(),
    actions: z
      .array(
        z
          .object({ action_id: z.string().max(255), value: z.string().max(2_000).optional() })
          .loose(),
      )
      .optional(),
    state: z
      .object({
        values: z.record(
          z.string(),
          z.record(z.string(), z.object({ value: z.string().nullish() }).loose()),
        ),
      })
      .loose()
      .optional(),
  })
  .loose();

const ACTIONS: Readonly<Record<string, SlackClick['action']>> = {
  relay_approve: 'approve',
  relay_reject: 'reject',
};

const refused = (code: 'webhook_signature_missing' | 'webhook_signature_invalid') =>
  toErrorResult({
    code,
    message:
      code === 'webhook_signature_missing'
        ? 'A Slack request needs X-Slack-Request-Timestamp and X-Slack-Signature'
        : 'The Slack signature does not match, or its timestamp is over 5 minutes off',
  });

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const header = (v: string | string[] | undefined) => (typeof v === 'string' ? v : undefined);

function reasonOf(state: z.infer<typeof Payload>['state']): string | undefined {
  for (const block of Object.values(state?.values ?? {})) {
    const typed = block['relay_reason']?.value?.trim();
    if (typed !== undefined && typed !== '') return typed;
  }
  return undefined;
}

function responseUrlOf(raw: string | undefined): string | null {
  if (raw === undefined || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  return url.origin === RESPONSE_ORIGIN && url.username === '' && url.password === ''
    ? url.toString()
    : null;
}

/**
 * Slack's interactivity request URL (REQ-461 part two). Public, like `/hooks`: Slack's signature
 * is the credential. Slack wants a 200 within 3 seconds and ignores its body, so the decision is
 * made, the 200 sent, and the reply goes back through the press's `response_url`.
 */
export function slackInteractionRoutes(deps: {
  readonly controller: SlackInteractionController;
  readonly signingSecret: string;
  readonly respond: SlackResponder;
  readonly now?: () => number;
}): RouteRegistrar {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1_000));
  return (app) => {
    // Its own plugin, so the form parser applies to this route only.
    void app.register((slack: RelayFastify, _opts, done) => {
      slack.addContentTypeParser(
        'application/x-www-form-urlencoded',
        { parseAs: 'string', bodyLimit: BODY_LIMIT },
        (_req, body, parsed) => {
          parsed(null, typeof body === 'string' ? body : body.toString('utf8'));
        },
      );
      // A request without Slack's headers is refused before its body is read or parsed.
      slack.addHook('onRequest', async (req, reply) => {
        if (
          header(req.headers['x-slack-request-timestamp']) === undefined ||
          header(req.headers['x-slack-signature']) === undefined
        ) {
          return sendResult(reply, refused('webhook_signature_missing'));
        }
        return undefined;
      });
      slack.post(
        '/integrations/slack/interactions',
        {
          bodyLimit: BODY_LIMIT,
          schema: {
            tags: ['slack'],
            description:
              "Slack's interactivity endpoint for Approve and Reject presses, signed with the " +
              "Slack app's signing secret. Answers 200 with no body; the reply goes to the " +
              "press's response_url.",
            response: {
              200: NoBody,
              400: ErrorBody,
              401: ErrorBody,
              403: ErrorBody,
              413: ErrorBody,
              415: ErrorBody,
            },
          },
        },
        async (req, reply) => {
          const raw = typeof req.body === 'string' ? req.body : '';
          const check = checkSlackSignature(
            deps.signingSecret,
            header(req.headers['x-slack-request-timestamp']),
            header(req.headers['x-slack-signature']),
            raw,
            now(),
          );
          if (check === 'missing') return sendResult(reply, refused('webhook_signature_missing'));
          if (check === 'invalid') return sendResult(reply, refused('webhook_signature_invalid'));
          const payload = Payload.safeParse(parseJson(new URLSearchParams(raw).get('payload')));
          if (!payload.success) {
            return sendResult(
              reply,
              toErrorResult({
                code: 'invalid_request',
                message: 'Not a Slack interaction payload',
              }),
            );
          }
          const p = payload.data;
          const action = p.actions?.[0];
          const kind = action === undefined ? undefined : ACTIONS[action.action_id];
          // Anything else Slack sends (typing in the box, other surfaces) needs no answer.
          if (p.type !== 'block_actions' || kind === undefined) {
            req.log.debug({ slack_type: p.type }, 'slack payload other than a press; dropped');
            return reply.code(200).send(null);
          }
          const target = SlackButtonValue.safeParse(parseJson(action?.value ?? null));
          const responseUrl = responseUrlOf(p.response_url);
          const teamId = p.team?.id ?? p.user.team_id;
          if (!target.success || responseUrl === null || teamId === undefined) {
            req.log.warn(
              { slack_action: action?.action_id },
              'slack press with an unusable payload',
            );
            return reply.code(200).send(null);
          }
          const result = await deps.controller.press(
            {
              teamId,
              teamDomain: p.team?.domain ?? 'unknown',
              userId: p.user.id,
              userName: p.user.username ?? p.user.name ?? 'unknown',
              action: kind,
              runId: target.data.r,
              nodeId: target.data.n,
              ...(() => {
                const reason = reasonOf(p.state);
                return reason === undefined ? {} : { reason };
              })(),
            },
            req.log,
          );
          // Sent after the 200 so Slack's 3-second wait never covers the outbound call. A lost
          // reply leaves the decision made; the next press says where it ended.
          void reply.code(200).send(null);
          deps.respond(responseUrl, result).catch((err: unknown) => {
            req.log.warn({ err }, 'slack reply failed');
          });
          return reply;
        },
      );
      done();
    });
  };
}
