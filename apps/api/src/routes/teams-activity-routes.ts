import { ErrorBody, NoBody } from '@relay/contract';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RelayFastify, RouteRegistrar } from '../app.js';
import { toErrorResult } from '../controllers/http-result.js';
import type { TeamsActivityController } from '../controllers/teams-activity-controller.js';
import { TeamsActivityBody } from '../lib/teams-activity.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

/** What a Bot Framework token proves, once its signature, issuer, audience and expiry hold. */
export type TeamsTokenCheck =
  | { readonly ok: true; readonly serviceUrl: string }
  | { readonly ok: false; readonly reason: 'invalid' | 'unavailable' };

/** Checks the `Authorization` header's Bot Framework token (REQ-462 part one). */
export interface TeamsTokenVerifier {
  verify(token: string): Promise<TeamsTokenCheck>;
}

/** An Adaptive Card action's answer: the card Teams shows the presser in place of theirs. */
const TeamsInvokeAnswer = z.strictObject({
  statusCode: z.literal(200),
  type: z.literal('application/vnd.microsoft.card.adaptive'),
  value: z.record(z.string(), z.unknown()).describe('An Adaptive Card 1.4'),
});

/** Teams activities are small; an install carries the member list, which this still covers. */
const BODY_LIMIT = 256 * 1024;

const bearerOf = (v: string | string[] | undefined): string | null => {
  if (typeof v !== 'string') return null;
  const m = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(v);
  return m?.[1] ?? null;
};

const missing = () =>
  toErrorResult({
    code: 'webhook_signature_missing',
    message: 'A Teams activity needs a Bot Framework bearer token',
  });
const invalid = () =>
  toErrorResult({
    code: 'webhook_signature_invalid',
    message: 'The Bot Framework token is not valid for this bot',
  });

/**
 * The Teams bot's messaging endpoint (REQ-462 part one). Public, like `/hooks`: the Bot
 * Framework token is the credential, checked before the body is parsed. A request without one
 * is refused before its body is read.
 */
export function teamsActivityRoutes(deps: {
  readonly controller: TeamsActivityController;
  readonly verifier: TeamsTokenVerifier;
}): RouteRegistrar {
  // The token's serviceUrl claim, handed from the token check to the handler.
  const claimed = new WeakMap<FastifyRequest, string>();
  return (app) => {
    void app.register((teams: RelayFastify, _opts, done) => {
      teams.addHook('onRequest', async (req, reply) => {
        if (bearerOf(req.headers.authorization) === null) return sendResult(reply, missing());
        return undefined;
      });
      // Checked before parsing, so a forged token gets no body read, size-checked or shape-checked.
      teams.addHook('preParsing', async (req, reply) => {
        const token = bearerOf(req.headers.authorization);
        const check = token === null ? null : await deps.verifier.verify(token);
        if (check?.ok === false && check.reason === 'unavailable') {
          req.log.error('teams activity refused: the Bot Framework keys could not be loaded');
          return sendResult(
            reply,
            toErrorResult({
              code: 'teams_unavailable',
              message: 'The Bot Framework signing keys are not available; try again',
            }),
          );
        }
        if (check?.ok !== true) {
          req.log.warn('teams activity with a token that does not check out');
          return sendResult(reply, invalid());
        }
        claimed.set(req, check.serviceUrl);
        return undefined;
      });
      teams.post(
        '/integrations/teams/messages',
        {
          bodyLimit: BODY_LIMIT,
          schema: {
            tags: ['teams'],
            description:
              "The Teams bot's messaging endpoint, called by the Bot Connector with a Bot " +
              'Framework token. Records where the bot is installed and answers 200 with no body; ' +
              "a press on Relay's approval card is answered with the card to show in its place.",
            body: TeamsActivityBody,
            response: {
              200: z.union([NoBody, TeamsInvokeAnswer]),
              400: ErrorBody,
              401: ErrorBody,
              403: ErrorBody,
              413: ErrorBody,
              415: ErrorBody,
              503: ErrorBody,
            },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await deps.controller.receive(
              req.body,
              claimed.get(req) ?? '',
              req.log,
              auditSourceFor(req),
            ),
          ),
      );
      done();
    });
  };
}
