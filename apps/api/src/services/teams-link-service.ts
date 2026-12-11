import { createHash } from 'node:crypto';
import { newToken } from '../lib/tokens.js';
import type {
  AuditRepository,
  TeamsAccount,
  TeamsLinkPreview,
  TeamsLinkRepository,
  UnitOfWork,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

/** How long a link Teams offers stays usable: long enough to open the console and sign in. */
export const TEAMS_LINK_TTL_SECONDS = 600;

/** The person a press came from, as Teams named them; the name is reduced to plain text. */
export interface TeamsPresser extends TeamsAccount {
  readonly userName: string;
}

export interface TeamsLinkView extends TeamsAccount {
  readonly linkedAt: Date;
}

export interface TeamsLinkOffer {
  /** Goes in the link and nowhere else: only its hash is stored. */
  readonly code: string;
  readonly expiresAt: Date;
}

/**
 * Links a Teams user to a Relay user (REQ-462 part three, D-1357), the way REQ-461 does for
 * Slack: Teams offers a one-time code to a person it can't place, and they spend it signed in,
 * after the console has shown whose Teams account it is and they have confirmed it.
 */
export interface TeamsLinkService {
  /** A fresh code for the account; any earlier unspent one stops working. */
  offer(presser: TeamsPresser): Promise<Result<TeamsLinkOffer>>;
  /** Whose Teams account a code would link, without spending it. */
  preview(code: string): Promise<Result<TeamsLinkPreview>>;
  /** Spends the code for the signed-in person, only if it is for the account they confirmed. */
  link(
    userId: string,
    code: string,
    expected: TeamsAccount,
    log: Logger,
    source: AuditSource,
  ): Promise<Result<TeamsLinkView>>;
  list(userId: string): Promise<Result<readonly TeamsLinkView[]>>;
  unlink(
    userId: string,
    account: TeamsAccount,
    log: Logger,
    source: AuditSource,
  ): Promise<Result<null>>;
}

export interface TeamsLinkRepositories {
  readonly teamsLinks: TeamsLinkRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export const hashTeamsLinkCode = (code: string): Buffer =>
  createHash('sha256').update(code, 'utf8').digest();

// Display text only: control and bidi characters go, so a name can't spoof the confirm page.
// Cut by code point, so a name never ends in half an emoji.
export const plainName = (v: string): string =>
  Array.from(
    v
      .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  )
    .slice(0, 200)
    .join('')
    .trim() || 'unknown';

const invalidCode = () =>
  fail(
    'teams_link_invalid',
    'This link is unknown, already used or expired; press a button in Teams for a new one',
  );

const summaryOf = (a: TeamsAccount) => ({ tenant_id: a.tenantId, aad_object_id: a.aadObjectId });

export function createTeamsLinkService(deps: {
  readonly uow: UnitOfWork<TeamsLinkRepositories>;
}): TeamsLinkService {
  const { uow } = deps;
  return {
    offer: (presser) =>
      uow.transaction(async (repos) => {
        const code = newToken();
        const expiresAt = await repos.teamsLinks.offerCode(
          hashTeamsLinkCode(code),
          {
            tenantId: presser.tenantId,
            aadObjectId: presser.aadObjectId,
            userName: plainName(presser.userName),
          },
          TEAMS_LINK_TTL_SECONDS,
        );
        return ok({ code, expiresAt });
      }),

    preview: (code) =>
      uow.transaction(async (repos) => {
        const found = await repos.teamsLinks.preview(hashTeamsLinkCode(code));
        return found === null ? invalidCode() : ok(found);
      }),

    link: (userId, code, expected, log, source) =>
      uow.transaction(async (repos): Promise<Result<TeamsLinkView>> => {
        const shown = await repos.teamsLinks.preview(hashTeamsLinkCode(code));
        if (shown === null) return invalidCode();
        if (shown.tenantId !== expected.tenantId || shown.aadObjectId !== expected.aadObjectId)
          return fail(
            'teams_link_invalid',
            'This link is for another Teams account than the one you confirmed; press a button in Teams for a new one',
          );
        const redeemed = await repos.teamsLinks.redeem(hashTeamsLinkCode(code), userId);
        if (redeemed === null) return invalidCode();
        const { account, previousUserId } = redeemed;
        const linked = (await repos.teamsLinks.linksOf(userId)).find(
          (l) => l.tenantId === account.tenantId && l.aadObjectId === account.aadObjectId,
        );
        if (linked === undefined) throw new Error('a redeemed Teams link was not found');
        if (previousUserId !== null) {
          // The account moved: its earlier owner lost the link, and the trail says so.
          await recordAudit(repos.audit, source, {
            area: 'auth',
            action: 'teams_unlinked',
            targetType: 'user',
            targetId: previousUserId,
            summary: { ...summaryOf(account), moved_to: userId },
          });
        }
        await recordAudit(repos.audit, source, {
          area: 'auth',
          action: 'teams_linked',
          targetType: 'user',
          targetId: userId,
          summary: summaryOf(account),
        });
        log.info({ user_id: userId, ...summaryOf(account) }, 'teams account linked');
        return ok(linked);
      }),

    list: (userId) => uow.transaction(async (repos) => ok(await repos.teamsLinks.linksOf(userId))),

    unlink: (userId, account, log, source) =>
      uow.transaction(async (repos): Promise<Result<null>> => {
        if (!(await repos.teamsLinks.unlink(userId, account))) {
          return fail('not_found', 'You have no link to that Teams account');
        }
        await recordAudit(repos.audit, source, {
          area: 'auth',
          action: 'teams_unlinked',
          targetType: 'user',
          targetId: userId,
          summary: summaryOf(account),
        });
        log.info({ user_id: userId, ...summaryOf(account) }, 'teams account unlinked');
        return ok(null);
      }),
  };
}
