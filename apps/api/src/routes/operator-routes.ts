import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  CSRF_HEADER,
  ErrorBody,
  OperatorLimitsRequest,
  OperatorOrgDetail,
  OperatorOrgList,
  OperatorOrgListQuery,
  OperatorOrgParams,
  OperatorSuspendRequest,
  SupportGrantHistoryPage,
  SupportGrantHistoryQuery,
  SupportRunDetail,
  SupportRunList,
  SupportRunParams,
  SupportWorkflowList,
} from '@relay/contract';
import type { RelayFastify, RouteRegistrar } from '../app.js';
import type { OperatorActor, OperatorController } from '../controllers/operator-controller.js';
import type { SupportAccessController } from '../controllers/support-access-controller.js';
import { ERROR_STATUS } from '../controllers/error-map.js';
import { errorBody } from '../controllers/http-result.js';
import {
  hashSessionToken,
  sessionTokenFrom,
  TOTP_ENROLMENT_MESSAGE,
  type SessionVerifier,
} from '../lib/session-token.js';
import type { SecurityEventSink } from '../observability/security-events.js';
import { DEFAULT_TENANT, runAsTenant } from '../tenancy/request-tenant.js';
import { csrfHeaderOk } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

const ERRORS = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  404: ErrorBody,
  413: ErrorBody,
  415: ErrorBody,
  429: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
} as const;
const tags = ['operator'];

export interface OperatorRouteOptions {
  /** RELAY_OPERATOR_USER_IDS; the routes are registered only when it names someone. */
  readonly operatorUserIds: readonly string[];
  readonly sessions: SessionVerifier;
  readonly events?: SecurityEventSink | null;
  /** Reads under an org's support-access grant (REQ-781). */
  readonly support?: SupportAccessController;
}

const operators = new WeakMap<FastifyRequest, string>();

/**
 * Only a signed-in session whose user env lists as an operator gets past (D-2180). Anyone else
 * signed in, and any bearer credential, hears 404, so the surface says nothing to a tenant.
 */
function operatorAuth(opts: OperatorRouteOptions) {
  const allowed = new Set(opts.operatorUserIds);
  // The app's own not-found answer, word for word, so a tenant can't tell the routes exist.
  const notFound = (req: FastifyRequest, reply: FastifyReply) =>
    reply.code(ERROR_STATUS.not_found).send(
      errorBody({
        code: 'not_found',
        message: `No route for ${req.method} ${req.url.split('?')[0] ?? ''}`,
      }),
    );
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (req.headers.authorization !== undefined) return notFound(req, reply);
    const token = sessionTokenFrom(req.headers.cookie);
    if (token === null) {
      await reply
        .code(ERROR_STATUS.unauthorized)
        .header('www-authenticate', 'Bearer')
        .send(errorBody({ code: 'unauthorized', message: 'Missing or invalid bearer token' }));
      return;
    }
    // The session's lifetimes are read as login reads them: in the install's default workspace.
    const found = await runAsTenant(DEFAULT_TENANT, () =>
      opts.sessions.find(hashSessionToken(token)),
    );
    if (found === null || !allowed.has(found.userId)) {
      opts.events?.record(req, 'session_forbidden', {
        reason: found === null ? 'no_active_session' : 'not_operator',
      });
      return notFound(req, reply);
    }
    req.log = req.log.child({ operator_id: found.userId, session_id: found.sessionId });
    reply.log = reply.log.child({ operator_id: found.userId, session_id: found.sessionId });
    if (!csrfHeaderOk(req)) {
      await reply.code(ERROR_STATUS.forbidden).send(
        errorBody({
          code: 'forbidden',
          message: `A signed-in change needs the ${CSRF_HEADER}: 1 header`,
        }),
      );
      return;
    }
    // An operator outranks any org's owner, so the owners' TOTP rule applies to it (D-2180).
    const mustEnrol = await runAsTenant(
      DEFAULT_TENANT,
      async () => (await opts.sessions.requiresTotpEnrolment?.(found.userId, 'owner')) ?? false,
    );
    if (mustEnrol) {
      opts.events?.record(req, 'session_forbidden', { reason: 'totp_enrolment_required' });
      await reply
        .code(ERROR_STATUS.forbidden)
        .send(errorBody({ code: 'forbidden', message: TOTP_ENROLMENT_MESSAGE }));
      return;
    }
    void reply.header('cache-control', 'private, no-store');
    opts.sessions.touch(found.sessionId);
    operators.set(req, found.userId);
  };
}

function actorOf(req: FastifyRequest): OperatorActor {
  const userId = operators.get(req);
  if (userId === undefined) throw new Error('operator route reached without the operator hook');
  return { userId, channel: 'console', requestId: req.id };
}

/**
 * The platform operator's org admin (REQ-780, D-2180), multi mode only: every org's metadata,
 * plan, usage and state, a per-org limits override, and suspension. No route here reads a
 * workflow, run, step or secret (D-V3-15).
 */
export function operatorRoutes(
  controller: OperatorController,
  opts: OperatorRouteOptions,
): RouteRegistrar {
  return (app) => {
    void app.register((scope: RelayFastify, _o, done) => {
      scope.addHook('onRequest', operatorAuth(opts));
      scope.get(
        '/operator/orgs',
        {
          schema: {
            tags,
            description: 'Every organization with its plan, usage this month and state.',
            querystring: OperatorOrgListQuery,
            response: { 200: OperatorOrgList, ...ERRORS },
          },
        },
        async (req, reply) => sendResult(reply, await controller.list(req.query)),
      );
      scope.get(
        '/operator/orgs/:orgId',
        {
          schema: {
            tags,
            description:
              'One organization: plan, limits, usage this month, state and its active support grant.',
            params: OperatorOrgParams,
            response: { 200: OperatorOrgDetail, ...ERRORS },
          },
        },
        async (req, reply) => sendResult(reply, await controller.get(req.params.orgId)),
      );
      // Grant metadata only, never tenant data, so it needs no active grant and writes no audit row.
      scope.get(
        '/operator/orgs/:orgId/support/grants',
        {
          schema: {
            tags,
            description:
              "The organization's support-access grants, newest first: who granted each, when, " +
              'until when, whether it was revoked, and its state now. Paged by cursor.',
            params: OperatorOrgParams,
            querystring: SupportGrantHistoryQuery,
            response: { 200: SupportGrantHistoryPage, ...ERRORS },
          },
        },
        async (req, reply) =>
          sendResult(reply, await controller.grantHistory(req.params.orgId, req.query)),
      );
      scope.put(
        '/operator/orgs/:orgId/limits',
        {
          schema: {
            tags,
            description:
              "Replaces the organization's limits override; each key set wins over the plan, " +
              'null meaning no limit. A null override clears it.',
            params: OperatorOrgParams,
            body: OperatorLimitsRequest,
            response: { 200: OperatorOrgDetail, ...ERRORS },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.setLimits(req.params.orgId, req.body, actorOf(req), req.log),
          ),
      );
      scope.post(
        '/operator/orgs/:orgId/suspend',
        {
          schema: {
            tags,
            description:
              "Suspends the organization: its triggers, webhooks and schedules are refused until it's unsuspended.",
            params: OperatorOrgParams,
            body: OperatorSuspendRequest,
            response: { 200: OperatorOrgDetail, ...ERRORS },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.setSuspended(req.params.orgId, req.body.reason, actorOf(req), req.log),
          ),
      );
      scope.post(
        '/operator/orgs/:orgId/unsuspend',
        {
          schema: {
            tags,
            description: 'Lifts a suspension so the organization can start runs again.',
            params: OperatorOrgParams,
            response: { 200: OperatorOrgDetail, ...ERRORS },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.setSuspended(req.params.orgId, null, actorOf(req), req.log),
          ),
      );
      const support = opts.support;
      if (support !== undefined) supportReads(scope, support);
      done();
    });
  };
}

/**
 * Tenant reads under the org's active support-access grant (REQ-781, D-2194): read-only, each
 * workspace read as itself and audited there. No grant, or a grant that doesn't cover the org,
 * workspace or run, is 404 like every other operator refusal.
 */
function supportReads(scope: RelayFastify, support: SupportAccessController): void {
  scope.get(
    '/operator/orgs/:orgId/support/workflows',
    {
      schema: {
        tags,
        description: "The org's workflows, while the org grants support access.",
        params: OperatorOrgParams,
        response: { 200: SupportWorkflowList, ...ERRORS },
      },
    },
    async (req, reply) =>
      sendResult(reply, await support.workflows(req.params.orgId, actorOf(req), req.log)),
  );
  scope.get(
    '/operator/orgs/:orgId/support/runs',
    {
      schema: {
        tags,
        description: "The newest runs of each of the org's workspaces, while it grants access.",
        params: OperatorOrgParams,
        response: { 200: SupportRunList, ...ERRORS },
      },
    },
    async (req, reply) =>
      sendResult(reply, await support.runs(req.params.orgId, actorOf(req), req.log)),
  );
  scope.get(
    '/operator/orgs/:orgId/support/workspaces/:workspaceId/runs/:runId',
    {
      schema: {
        tags,
        description:
          'One run with its steps, without inputs or outputs, while the org grants access.',
        params: SupportRunParams,
        response: { 200: SupportRunDetail, ...ERRORS },
      },
    },
    async (req, reply) => sendResult(reply, await support.run(req.params, actorOf(req), req.log)),
  );
}
