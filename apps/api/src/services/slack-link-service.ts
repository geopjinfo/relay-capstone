import { createHash, randomBytes } from 'node:crypto';
import type { AuditRepository, SlackAccount, SlackLinkRepository, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

/** How long a link Slack offers stays usable: long enough to open the console and sign in. */
export const SLACK_LINK_TTL_MS = 10 * 60_000;

export interface SlackLinkView extends SlackAccount {
  readonly linkedAt: Date;
}

export interface SlackLinkOffer {
  /** Goes in the link and nowhere else: only its hash is stored. */
  readonly code: string;
  readonly expiresAt: Date;
}

/**
 * Links a Slack user to a Relay user (REQ-461, D-1330). Slack offers a one-time code to a user
 * it can't place; that person signs in to the console and spends it, so the link always joins a
 * Slack account to someone who proved they hold the Relay account.
 */
export interface SlackLinkService {
  /** A fresh code for the account; any earlier unspent one stops working. */
  offer(account: SlackAccount): Promise<Result<SlackLinkOffer>>;
  link(
    userId: string,
    code: string,
    log: Logger,
    source: AuditSource,
  ): Promise<Result<SlackLinkView>>;
  list(userId: string): Promise<Result<readonly SlackLinkView[]>>;
  unlink(
    userId: string,
    account: SlackAccount,
    log: Logger,
    source: AuditSource,
  ): Promise<Result<null>>;
}

export interface SlackLinkRepositories {
  readonly slackLinks: SlackLinkRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export interface SlackLinkServiceDeps {
  readonly uow: UnitOfWork<SlackLinkRepositories>;
  readonly now?: () => Date;
}

export const hashSlackLinkCode = (code: string): Buffer =>
  createHash('sha256').update(code, 'utf8').digest();

export function createSlackLinkService(deps: SlackLinkServiceDeps): SlackLinkService {
  const { uow } = deps;
  const now = deps.now ?? (() => new Date());
  return {
    offer: (account) =>
      uow.transaction(async (repos) => {
        const code = randomBytes(32).toString('base64url');
        const expiresAt = new Date(now().getTime() + SLACK_LINK_TTL_MS);
        await repos.slackLinks.offerCode(hashSlackLinkCode(code), account, expiresAt);
        return ok({ code, expiresAt });
      }),

    link: (userId, code, log, source) =>
      uow.transaction(async (repos): Promise<Result<SlackLinkView>> => {
        const account = await repos.slackLinks.redeem(hashSlackLinkCode(code), userId);
        if (account === null) {
          return fail(
            'slack_link_invalid',
            'This link is unknown, already used or expired; press a button in Slack for a new one',
          );
        }
        const links = await repos.slackLinks.linksOf(userId);
        const linked = links.find(
          (l) => l.teamId === account.teamId && l.userId === account.userId,
        );
        if (linked === undefined) throw new Error('a redeemed Slack link was not found');
        await recordAudit(repos.audit, source, {
          area: 'auth',
          action: 'slack_linked',
          targetType: 'user',
          targetId: userId,
          summary: { slack_team_id: account.teamId, slack_user_id: account.userId },
        });
        log.info(
          { user_id: userId, slack_team_id: account.teamId, slack_user_id: account.userId },
          'slack account linked',
        );
        return ok(linked);
      }),

    list: (userId) => uow.transaction(async (repos) => ok(await repos.slackLinks.linksOf(userId))),

    unlink: (userId, account, log, source) =>
      uow.transaction(async (repos): Promise<Result<null>> => {
        if (!(await repos.slackLinks.unlink(userId, account))) {
          return fail('not_found', 'You have no link to that Slack account');
        }
        await recordAudit(repos.audit, source, {
          area: 'auth',
          action: 'slack_unlinked',
          targetType: 'user',
          targetId: userId,
          summary: { slack_team_id: account.teamId, slack_user_id: account.userId },
        });
        log.info(
          { user_id: userId, slack_team_id: account.teamId, slack_user_id: account.userId },
          'slack account unlinked',
        );
        return ok(null);
      }),
  };
}
