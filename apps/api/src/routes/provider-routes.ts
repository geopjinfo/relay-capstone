import { ErrorBody, InviteToken, NoBody, SignInProvider } from '@relay/contract';
import { z } from 'zod';
import type { RelayFastify, RouteRegistrar } from '../app.js';
import type { ProviderController } from '../controllers/provider-controller.js';
import { PROVIDER_INTENTS } from '../lib/sign-in-providers.js';
import { authTrailFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const always = { 400: ErrorBody, 404: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const ProviderParams = z.strictObject({ provider: SignInProvider });
const StartQuery = z.strictObject({
  intent: z.enum(PROVIDER_INTENTS).default('signin'),
  invite: InviteToken.optional(),
  // The terms version the sign-up page showed (REQ-727); a new account needs the current one.
  terms: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/)
    .optional(),
});
// The provider's callback query: code, state, scope and the like, all short.
const MAX_CALLBACK_QUERY = 4_096;

/**
 * Sign in with Google or GitHub, or link one from the account page (REQ-722, D-2134):
 * production, multi mode, a provider with its client id and secret set; otherwise they answer
 * 404, so the production document always lists them. GETs a browser follows,
 * so, as with the install's SSO, the CSRF defence is the flow cookie's state (D-289). A provider
 * that isn't configured answers 404.
 */
export function providerRoutes(
  controller: ProviderController | null,
  configured: readonly SignInProvider[],
): RouteRegistrar {
  return (app: RelayFastify) => {
    const notConfigured = {
      status: 404,
      body: {
        error: { code: 'not_found' as const, message: 'This sign-in provider is not set up' },
      },
    };
    app.get(
      '/auth/:provider/start',
      {
        schema: {
          tags: ['auth'],
          params: ProviderParams,
          querystring: StartQuery,
          response: { 302: NoBody, ...always },
        },
      },
      async (req, reply) => {
        if (controller === null || !configured.includes(req.params.provider)) {
          return sendResult(reply, notConfigured);
        }
        return sendResult(
          reply,
          await controller.start(
            req.params.provider,
            req.query.intent,
            req.query.invite ?? null,
            req.headers.cookie,
            req.log,
            req.query.terms ?? null,
          ),
        );
      },
    );
    app.get(
      '/auth/:provider/callback',
      { schema: { tags: ['auth'], params: ProviderParams, response: { 302: NoBody, ...always } } },
      async (req, reply) => {
        if (controller === null || !configured.includes(req.params.provider)) {
          return sendResult(reply, notConfigured);
        }
        const q = req.url.indexOf('?');
        const query = q === -1 ? '' : req.url.slice(q + 1);
        return sendResult(
          reply,
          await controller.callback(
            req.params.provider,
            query.length > MAX_CALLBACK_QUERY ? '' : query,
            req.headers.cookie,
            req.headers['user-agent'] ?? null,
            req.log,
            authTrailFor(req),
            req.ip,
          ),
        );
      },
    );
  };
}
