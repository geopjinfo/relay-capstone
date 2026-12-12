import {
  createSsrfGuardedAgent,
  exchange,
  verifyApprovalLink,
  type ExchangeOptions,
} from '@relay/clients';
import {
  createApprovalRepository,
  createAuditRepository,
  createSlackLinkRepository,
  createTeamsConversationRepository,
  createTeamsLinkRepository,
  createTenantLookupRepository,
  createUnitOfWork,
  createUserRepository,
  type UnitOfWorkHooks,
} from '@relay/db';
import { teamsBotUrl, type WorkspaceRole } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { Wiring } from '../wiring.js';
import type { Logger } from '../observability/logger.js';
import type { AuthTrail } from '../lib/audit-source.js';
import type { AccessResolver } from '../lib/permissions.js';
import { createBotFrameworkVerifier } from '../lib/bot-framework-token.js';
import { shutdownSignal } from '../shutdown-signal.js';
import { currentScope, tenancyMode } from '../tenancy/request-tenant.js';
import { inDefaultWorkspace, inWorkspaceOf } from '../tenancy/inbound.js';
import type { ApprovalService } from '../services/approval-service.js';
import { createSlackLinkService } from '../services/slack-link-service.js';
import {
  createSlackInteractionService,
  type SlackClick,
} from '../services/slack-interaction-service.js';
import { createTeamsActivityService } from '../services/teams-activity-service.js';
import { createTeamsPressService, type TeamsPress } from '../services/teams-press-service.js';
import { createTeamsLinkService } from '../services/teams-link-service.js';
import { createTeamsConversationService } from '../services/teams-conversation-service.js';
import { createEmailApprovalLinkService } from '../services/email-approval-link-service.js';
import { createSlackInteractionController } from '../controllers/slack-interaction-controller.js';
import { createSlackLinkController } from '../controllers/slack-link-controller.js';
import { createTeamsLinkController } from '../controllers/teams-link-controller.js';
import { createTeamsConversationController } from '../controllers/teams-conversation-controller.js';
import { createTeamsActivityController } from '../controllers/teams-activity-controller.js';
import { createEmailApprovalLinkController } from '../controllers/email-approval-link-controller.js';
import { slackLinkRoutes } from '../routes/slack-link-routes.js';
import { slackInteractionRoutes, type SlackResponder } from '../routes/slack-interaction-routes.js';
import { teamsLinkRoutes } from '../routes/teams-link-routes.js';
import { teamsConversationRoutes } from '../routes/teams-conversation-routes.js';
import { teamsActivityRoutes } from '../routes/teams-activity-routes.js';
import { emailApprovalLinkRoutes } from '../routes/email-approval-link-routes.js';
import { CONNECTION_CHECK_MAX_BYTES } from './connections.js';

const SLACK_REPLY_TIMEOUT_MS = 5_000;

/**
 * Posts a reply to a Slack press's `response_url` through the SSRF guard (REQ-461). The route has
 * already held the URL to https://hooks.slack.com.
 */
export function createSlackResponder(dispatcher: ExchangeOptions['dispatcher']): SlackResponder {
  return async (url, reply) => {
    const json =
      reply.kind === 'private'
        ? { response_type: 'ephemeral', replace_original: false, text: reply.text }
        : { replace_original: true, text: reply.text };
    const res = await exchange(
      { method: 'POST', url, headers: {}, json },
      {
        timeoutMs: SLACK_REPLY_TIMEOUT_MS,
        // Slack's replies are short, so the connection check's cap fits them (REQ-461).
        maxResponseBytes: CONNECTION_CHECK_MAX_BYTES,
        signal: shutdownSignal,
        dispatcher,
      },
    );
    if (res.status >= 300) throw new Error(`Slack answered ${String(res.status)} to a reply`);
  };
}

/** Microsoft's key documents are a few KB; a cap keeps a bad answer from filling memory. */
const BOT_FRAMEWORK_KEYS_MAX_BYTES = 256 * 1024;
const BOT_FRAMEWORK_FETCH_TIMEOUT_MS = 5_000;

/** GETs Microsoft's Bot Framework key documents (REQ-462) through the shared, capped exchange. */
export function createBotFrameworkFetch(
  dispatcher: ExchangeOptions['dispatcher'],
): (url: string, signal: AbortSignal) => Promise<unknown> {
  return async (url, signal) => {
    const res = await exchange(
      { method: 'GET', url, headers: { accept: 'application/json' } },
      {
        timeoutMs: BOT_FRAMEWORK_FETCH_TIMEOUT_MS,
        maxResponseBytes: BOT_FRAMEWORK_KEYS_MAX_BYTES,
        signal,
        dispatcher,
      },
    );
    if (res.status !== 200 || res.tooLarge || res.unparsedJson || typeof res.body !== 'object') {
      throw new Error(`GET ${url} gave no usable JSON (status ${String(res.status)})`);
    }
    return res.body;
  };
}

/**
 * The Teams bot's messaging endpoint (REQ-462 part one), only with RELAY_TEAMS_APPROVALS on. Its
 * tokens are checked against Microsoft's published Bot Framework keys.
 */
export function teamsRoutesFor(
  w: Wiring,
  hooks: UnitOfWorkHooks,
  deps: {
    readonly on: boolean;
    readonly approvals: ApprovalService;
    readonly access: AccessResolver;
    readonly mustEnrolTotp?: (userId: string, role: WorkspaceRole) => Promise<boolean>;
  },
): { readonly platform: RouteRegistrar[]; readonly open: RouteRegistrar[] } {
  if (!deps.on) return { platform: [], open: [] };
  if (w.teams === undefined) {
    throw new Error('RELAY_TEAMS_APPROVALS is on but the api was wired without its Teams settings');
  }
  const service = createTeamsActivityService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({
        teamsConversations: createTeamsConversationRepository(ex, currentScope()),
        audit: createAuditRepository(ex, currentScope()),
      }),
      hooks,
    ),
  });
  const links = createTeamsLinkService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({
        teamsLinks: createTeamsLinkRepository(ex, currentScope()),
        audit: createAuditRepository(ex, currentScope()),
      }),
      hooks,
    ),
  });
  const presses = createTeamsPressService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({
        teamsLinks: createTeamsLinkRepository(ex, currentScope()),
        approvals: createApprovalRepository(ex, currentScope()),
      }),
      hooks,
    ),
    links,
    approvals: deps.approvals,
    access: deps.access,
    publicUrl: w.teams.publicUrl,
    ...(deps.mustEnrolTotp === undefined ? {} : { mustEnrolTotp: deps.mustEnrolTotp }),
  });
  const logger = w.logger;
  // Multi mode (REQ-713 part two): a press acts in its run's workspace. Installs and removals
  // name no workspace yet, so they act in the default one until bots are bound per workspace.
  const multi = tenancyMode() === 'multi';
  const lookup = createTenantLookupRepository(w.db);
  const open = [
    teamsActivityRoutes({
      controller: createTeamsActivityController(
        multi
          ? { receive: inDefaultWorkspace((e, log, source) => service.receive(e, log, source)) }
          : service,
        w.teams.tenantId,
        multi
          ? {
              press: inWorkspaceOf(
                ([p]) => lookup.workspaceOfRun(p.runId),
                (p: TeamsPress, log: Logger, trail: AuthTrail) => presses.press(p, log, trail),
              ),
            }
          : presses,
      ),
      verifier:
        w.teams.verifier ??
        createBotFrameworkVerifier({
          appId: w.teams.appId,
          fetchJson: createBotFrameworkFetch(createSsrfGuardedAgent({ allow: [] })),
          onReload: (outcome, err) => {
            if (outcome === 'failed') logger.error({ err }, 'bot framework keys reload failed');
          },
        }),
    }),
  ];
  const conversations = createTeamsConversationService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({ teamsConversations: createTeamsConversationRepository(ex, currentScope()) }),
      hooks,
    ),
  });
  return {
    platform: [
      teamsLinkRoutes(createTeamsLinkController(links)),
      teamsConversationRoutes(createTeamsConversationController(conversations, teamsBotUrl)),
    ],
    open,
  };
}

/** Approval email links (REQ-464), only with RELAY_EMAIL_APPROVALS on: session-only preview and confirm. */
export function emailApprovalRoutesFor(
  w: Wiring,
  hooks: UnitOfWorkHooks,
  deps: {
    readonly on: boolean;
    readonly approvals: ApprovalService;
    readonly access: AccessResolver;
  },
): RouteRegistrar[] {
  if (!deps.on) return [];
  if (w.emailApprovals === undefined) {
    throw new Error('RELAY_EMAIL_APPROVALS is on but the api was wired without its link secret');
  }
  const secret = w.emailApprovals.linkSecret;
  const service = createEmailApprovalLinkService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({
        approvals: createApprovalRepository(ex, currentScope()),
        users: createUserRepository(ex),
      }),
      hooks,
    ),
    approvals: deps.approvals,
    access: deps.access,
    verify: (token, nowSeconds) => verifyApprovalLink(secret, token, nowSeconds),
  });
  return [emailApprovalLinkRoutes(createEmailApprovalLinkController(service))];
}

/**
 * Slack approvals (REQ-461), only with RELAY_SLACK_APPROVALS on: a signed-in user's links, and
 * the public interactions endpoint Slack signs.
 */
export function slackRoutesFor(
  w: Wiring,
  hooks: UnitOfWorkHooks,
  deps: {
    readonly on: boolean;
    readonly approvals: ApprovalService;
    readonly access: AccessResolver;
    readonly mustEnrolTotp?: (userId: string, role: WorkspaceRole) => Promise<boolean>;
  },
): { readonly platform: RouteRegistrar[]; readonly open: RouteRegistrar[] } {
  if (!deps.on) return { platform: [], open: [] };
  if (w.slack === undefined) {
    throw new Error('RELAY_SLACK_APPROVALS is on but the api was wired without its Slack settings');
  }
  const links = createSlackLinkService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({
        slackLinks: createSlackLinkRepository(ex, currentScope()),
        audit: createAuditRepository(ex, currentScope()),
      }),
      hooks,
    ),
  });
  const service = createSlackInteractionService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({
        slackLinks: createSlackLinkRepository(ex, currentScope()),
        approvals: createApprovalRepository(ex, currentScope()),
      }),
      hooks,
    ),
    links,
    approvals: deps.approvals,
    access: deps.access,
    publicUrl: w.slack.publicUrl,
    ...(deps.mustEnrolTotp === undefined ? {} : { mustEnrolTotp: deps.mustEnrolTotp }),
  });
  const runLookup = createTenantLookupRepository(w.db);
  return {
    platform: [slackLinkRoutes(createSlackLinkController(links))],
    open: [
      slackInteractionRoutes({
        // Multi mode (REQ-713 part two): a press acts in its run's workspace.
        controller: createSlackInteractionController(
          tenancyMode() === 'multi'
            ? {
                press: inWorkspaceOf(
                  ([c]) => runLookup.workspaceOfRun(c.runId),
                  (c: SlackClick, log: Logger, trail: AuthTrail) => service.press(c, log, trail),
                ),
              }
            : service,
        ),
        signingSecret: w.slack.signingSecret,
        respond: w.slack.respond ?? createSlackResponder(createSsrfGuardedAgent({ allow: [] })),
      }),
    ],
  };
}
