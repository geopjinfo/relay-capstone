import { createHash } from 'node:crypto';
import { newToken } from '../lib/tokens.js';
import type {
  AuditRepository,
  SlackAccount,
  SlackLinkPreview,
  SlackLinkRepository,
  UnitOfWork,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

/** How long a link Slack offers stays usable: long enough to open the console and sign in. */
export const SLACK_LINK_TTL_SECONDS = 600;

/** The Slack names a click carries, as Slack sent them; reduced to plain text before storing. */
export interface SlackClicker extends SlackAccount {
  readonly userName: string;
  readonly teamDomain: string;
}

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
  offer(clicker: SlackClicker): Promise<Result<SlackLinkOffer>>;
  /**
   * Whose Slack account a code would link, without spending it, so the console can ask the
   * person to confirm it is theirs: a link someone else sent them would join that person's Slack
   * account to their Relay account.
   */
  preview(code: string): Promise<Result<SlackLinkPreview>>;
  /**
   * Spends the code for the signed-in person. With `expected`, the account the console showed,
   * a code for any other account is refused and stays unspent.
   */
  link(
    userId: string,
    code: string,
    expected: SlackAccount | null,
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
}

export const hashSlackLinkCode = (code: string): Buffer =>
  createHash('sha256').update(code, 'utf8').digest();

// Display text only: anything outside the table's character set becomes `_` or `-`, so a name
// from Slack can't carry markup into the console or fail the insert.
const plainName = (v: string) => v.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'unknown';
const plainDomain = (v: string) =>
  v
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .slice(0, 80) || 'unknown';

const invalidCode = () =>
  fail(
    'slack_link_invalid',
    'This link is unknown, already used or expired; press a button in Slack for a new one',
  );

export function createSlackLinkService(deps: SlackLinkServiceDeps): SlackLinkService {
  const { uow } = deps;
  return {
    offer: (clicker) =>
      uow.transaction(async (repos) => {
        const code = newToken();
        const expiresAt = await repos.slackLinks.offerCode(
          hashSlackLinkCode(code),
          {
            teamId: clicker.teamId,
            userId: clicker.userId,
            userName: plainName(clicker.userName),
            teamDomain: plainDomain(clicker.teamDomain),
          },
          SLACK_LINK_TTL_SECONDS,
        );
        return ok({ code, expiresAt });
      }),

    preview: (code) =>
      uow.transaction(async (repos) => {
        const found = await repos.slackLinks.preview(hashSlackLinkCode(code));
        return found === null ? invalidCode() : ok(found);
      }),

    link: (userId, code, expected, log, source) =>
      uow.transaction(async (repos): Promise<Result<SlackLinkView>> => {
        if (expected !== null) {
          const shown = await repos.slackLinks.preview(hashSlackLinkCode(code));
          if (shown === null) return invalidCode();
          if (shown.teamId !== expected.teamId || shown.userId !== expected.userId)
            return fail(
              'slack_link_invalid',
              'This link is for another Slack account than the one you confirmed; press a button in Slack for a new one',
            );
        }
        const redeemed = await repos.slackLinks.redeem(hashSlackLinkCode(code), userId);
        if (redeemed === null) return invalidCode();
        const { account, previousUserId } = redeemed;
        const links = await repos.slackLinks.linksOf(userId);
        const linked = links.find(
          (l) => l.teamId === account.teamId && l.userId === account.userId,
        );
        if (linked === undefined) throw new Error('a redeemed Slack link was not found');
        if (previousUserId !== null) {
          // The account moved: its earlier owner lost the link, and the trail says so.
          await recordAudit(repos.audit, source, {
            area: 'auth',
            action: 'slack_unlinked',
            targetType: 'user',
            targetId: previousUserId,
            summary: {
              slack_team_id: account.teamId,
              slack_user_id: account.userId,
              moved_to: userId,
            },
          });
        }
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
