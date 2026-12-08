import {
  POSTURE_EVENT_DAYS,
  POSTURE_EVENT_MAX,
  POSTURE_HIGHLIGHT_DAYS,
  POSTURE_WORKFLOW_MAX,
} from '@relay/contract';
import type {
  ApiKeyRepository,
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
import {
  adminFindings,
  definitionFindings,
  demoTokenFinding,
  keyFindings,
  secretFindings,
  sortFindings,
  type PostureFinding,
} from './security-posture.js';

export interface SecurityPostureRepositories {
  readonly workflows: Pick<WorkflowRepository, 'listServingPage'>;
  readonly apiKeys: Pick<ApiKeyRepository, 'list'>;
  readonly secrets: Pick<SecretRepository, 'list'>;
  readonly members: Pick<MembersRepository, 'withoutTotp'>;
  readonly auditRead: Pick<AuditReadRepository, 'latest'>;
}

export interface SecurityPostureView {
  readonly at: Date;
  readonly warnings: readonly PostureFinding[];
  readonly truncated: boolean;
  readonly securityEvents: readonly AuditEventRecord[];
  readonly auditHighlights: readonly AuditEventRecord[];
}

export interface SecurityPostureService {
  read(): Promise<Result<SecurityPostureView>>;
}

const PAGE = 200;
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
  /** RELAY_SECRETS is on. */
  readonly secrets: boolean;
  /** require_totp_for_admins is on: admins are made to enrol, so no MFA warning is raised. */
  readonly totpRequired: () => Promise<boolean>;
  readonly now?: () => Date;
}): SecurityPostureService {
  const now = deps.now ?? (() => new Date());
  return {
    async read() {
      const at = now();
      const totpRequired = await deps.totpRequired();
      return deps.uow.transaction(async ({ workflows, apiKeys, secrets, members, auditRead }) => {
        const found: PostureFinding[] = deps.demoTokenAccepted ? [demoTokenFinding()] : [];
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
            found.push(...definitionFindings(wf, deps.catalog));
          }
          if (truncated || page.next === null) break;
          after = page.next;
        }
        if (!totpRequired)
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
            areas: ['members', 'api_keys', 'secrets', 'webhooks', 'platform'],
            outcomes: [],
            orDenied: true,
          },
          POSTURE_EVENT_MAX,
        );
        return ok({
          at,
          warnings: sortFindings(found),
          truncated,
          securityEvents,
          auditHighlights,
        });
      });
    },
  };
}
