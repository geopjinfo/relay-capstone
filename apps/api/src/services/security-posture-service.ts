import {
  POSTURE_EVENT_DAYS,
  POSTURE_EVENT_MAX,
  POSTURE_HIGHLIGHT_DAYS,
  POSTURE_WORKFLOW_MAX,
} from '@relay/contract';
import type { IdempotencySupport, PostureWarningCode, RiskLevel } from '@relay/contract';
import type {
  AiBudgetRepository,
  ApiKeyRepository,
  SecurityAcceptance,
  SecurityAcceptanceRepository,
  AuditEventRecord,
  AuditReadRepository,
  MembersRepository,
  PageKey,
  SecretRepository,
  UnitOfWork,
  WorkflowRepository,
} from '@relay/db';
import type { Catalog } from '@relay/engine';
import { ok, type Result } from './result.js';
import { budgetedFor } from './workflow-risk-service.js';
import { riskOf } from '../lib/workflow-risk.js';
import {
  adminFindings,
  definitionFindings,
  demoTokenFinding,
  keyFindings,
  secretFindings,
  sortFindings,
  isPostureCode,
  subjectOf,
  type PostureFinding,
} from '../lib/security-posture.js';

export interface SecurityPostureRepositories {
  readonly workflows: Pick<WorkflowRepository, 'listServingPage'>;
  readonly apiKeys: Pick<ApiKeyRepository, 'list'>;
  readonly secrets: Pick<SecretRepository, 'list'>;
  readonly members: Pick<MembersRepository, 'withoutTotp'>;
  readonly auditRead: Pick<AuditReadRepository, 'latest'>;
  readonly acceptances: Pick<SecurityAcceptanceRepository, 'list'>;
  /** Present only with RELAY_AI_BUDGETS on. */
  readonly budgets?: Pick<AiBudgetRepository, 'list'>;
}

export interface PostureRisk {
  readonly workflowId: string;
  readonly version: number;
  readonly level: RiskLevel;
  readonly score: number;
}

/** What controllers see of an acceptance: a code this version raises. */
export type AcceptanceView = Omit<SecurityAcceptance, 'code'> & {
  readonly code: PostureWarningCode;
};

/** Null for a stored code this version no longer raises. */
export function acceptanceView(a: SecurityAcceptance): AcceptanceView | null {
  const { code } = a;
  return isPostureCode(code) ? { ...a, code } : null;
}

export interface AcceptedFinding extends PostureFinding {
  /** A live acceptance whose review date is still ahead; null raises the warning. */
  readonly acceptance: AcceptanceView | null;
}

export interface SecurityPostureView {
  readonly at: Date;
  readonly warnings: readonly AcceptedFinding[];
  readonly risks: readonly PostureRisk[];
  readonly truncated: boolean;
  readonly securityEvents: readonly AuditEventRecord[];
  readonly auditHighlights: readonly AuditEventRecord[];
}

export interface SecurityPostureService {
  read(): Promise<Result<SecurityPostureView>>;
}

const PAGE = 200;
const LEVEL_RANK: Readonly<Record<RiskLevel, number>> = { high: 0, medium: 1, low: 2 };
const DAY_MS = 86_400_000;

/**
 * The security page's read (REQ-600, D-1575): warnings from data Relay already holds, refused
 * sign-ins and audit highlights. One read-only transaction under the api's workspace; nothing on
 * a run path is touched.
 */
export function createSecurityPostureService(deps: {
  readonly uow: UnitOfWork<SecurityPostureRepositories>;
  readonly catalog: Catalog;
  /** RELAY_DEMO_TOKEN is set and RELAY_DEMO_TOKEN_DISABLED is off. */
  readonly demoTokenAccepted: boolean;
  /** RELAY_API_KEYS is on, so key rows are worth reading. */
  readonly apiKeys: boolean;
  /** RELAY_SECRETS is on: secrets are read, and webhook signing is possible. */
  readonly secrets: boolean;
  /** RELAY_AI_INPUT_GUARD is on, so publish accepts `guards.ai_input`. */
  readonly aiInputGuard: boolean;
  /**
   * SSO sign-in is on with RELAY_OIDC_MFA=idp: an admin with no local login then signs in with
   * no second factor Relay checks. With `amr` Relay refuses a token showing none, and with SSO
   * off such a user can't sign in at all.
   */
  readonly ssoMfaUnchecked: boolean;
  /** require_totp_for_admins is on: admins are made to enrol, so no MFA warning is raised. */
  readonly totpRequired: () => Promise<boolean>;
  /** Connection idempotency declarations for the risk score, when connections are on. */
  readonly declarations?: () => Promise<ReadonlyMap<string, IdempotencySupport>>;
  readonly now?: () => Date;
}): SecurityPostureService {
  const now = deps.now ?? (() => new Date());
  return {
    async read() {
      const at = now();
      const mfaUnchecked = deps.ssoMfaUnchecked && !(await deps.totpRequired());
      const allows = { aiInputGuard: deps.aiInputGuard, signing: deps.secrets };
      const declared = (await deps.declarations?.()) ?? new Map<string, IdempotencySupport>();
      return deps.uow.transaction(async (repos) => {
        const { workflows, apiKeys, secrets, members, auditRead } = repos;
        const found: PostureFinding[] = deps.demoTokenAccepted ? [demoTokenFinding()] : [];
        const risks: PostureRisk[] = [];
        const budgetList = repos.budgets === undefined ? [] : await repos.budgets.list();
        let after: PageKey | undefined;
        let read = 0;
        let truncated = false;
        for (;;) {
          const page = await workflows.listServingPage({
            limit: PAGE,
            ...(after === undefined ? {} : { after }),
          });
          for (const wf of page.workflows) {
            if (read === POSTURE_WORKFLOW_MAX) {
              truncated = true;
              break;
            }
            read += 1;
            found.push(...definitionFindings(wf, deps.catalog, allows));
            const r = riskOf(wf.definition, {
              declared,
              budgeted: budgetedFor(budgetList, wf.id),
            });
            risks.push({ workflowId: wf.id, version: wf.version, level: r.level, score: r.score });
          }
          if (truncated || page.next === null) break;
          after = page.next;
        }
        if (mfaUnchecked)
          found.push(...adminFindings(await members.withoutTotp(['owner', 'admin'])));
        if (deps.apiKeys) found.push(...keyFindings(await apiKeys.list(), at));
        if (deps.secrets) found.push(...secretFindings(await secrets.list(), at));

        const since = (days: number) => new Date(at.getTime() - days * DAY_MS).toISOString();
        const securityEvents = await auditRead.latest(
          {
            from: since(POSTURE_EVENT_DAYS),
            areas: ['auth'],
            outcomes: ['failure', 'denied'],
            orDenied: false,
          },
          POSTURE_EVENT_MAX,
        );
        const auditHighlights = await auditRead.latest(
          {
            from: since(POSTURE_HIGHLIGHT_DAYS),
            // `data` holds setting changes (sign-in policy among them), exports and erasures.
            areas: ['members', 'api_keys', 'secrets', 'webhooks', 'platform', 'data'],
            outcomes: [],
            orDenied: true,
          },
          POSTURE_EVENT_MAX,
        );
        const accepted = new Map(
          (await repos.acceptances.list()).map((a) => [`${a.code}\n${a.subject}`, a]),
        );
        const current = (f: PostureFinding): AcceptanceView | null => {
          const a = accepted.get(`${f.code}\n${subjectOf(f)}`);
          // A passed review date raises the warning again until someone accepts it anew.
          return a === undefined || (a.reviewAt !== null && a.reviewAt <= at)
            ? null
            : acceptanceView(a);
        };
        return ok({
          at,
          warnings: sortFindings(found).map((f) => ({ ...f, acceptance: current(f) })),
          risks: risks.sort(
            (a, b) =>
              LEVEL_RANK[a.level] - LEVEL_RANK[b.level] ||
              b.score - a.score ||
              (a.workflowId < b.workflowId ? -1 : a.workflowId > b.workflowId ? 1 : 0),
          ),
          truncated,
          securityEvents,
          auditHighlights,
        });
      });
    },
  };
}
