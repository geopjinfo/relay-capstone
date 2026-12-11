import { randomUUID } from 'node:crypto';
import type { AcceptRiskRequest } from '@relay/contract';
import type { AuditRepository, SecurityAcceptanceRepository, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import { subjectOf } from '../lib/security-posture.js';
import {
  acceptanceView,
  type AcceptanceView,
  type SecurityPostureService,
} from './security-posture-service.js';
import type { SecurityAcceptance } from '@relay/db';

/** A row this service just wrote or revoked carries a code it accepted. */
function viewOrThrow(a: SecurityAcceptance): AcceptanceView {
  const v = acceptanceView(a);
  if (v === null) throw new Error(`acceptance ${a.id} has an unknown code ${a.code}`);
  return v;
}

export interface SecurityAcceptanceRepositories {
  readonly acceptances: SecurityAcceptanceRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export interface SecurityAcceptanceService {
  list(): Promise<Result<readonly AcceptanceView[]>>;
  /** `created` false when a live acceptance already covered the warning; nothing is written. */
  accept(
    req: AcceptRiskRequest,
    source: AuditSource,
  ): Promise<Result<{ readonly acceptance: AcceptanceView; readonly created: boolean }>>;
  revoke(id: string, source: AuditSource): Promise<Result<AcceptanceView>>;
}

const whoOf = (s: AuditSource): string => s.actorId ?? s.actorType;

/**
 * Accepted risks (REQ-602, D-1577). Only a warning the security page raises now can be accepted,
 * and the acceptance binds to its subject, so a changed target is a new warning. Accepting and
 * revoking are audited in the same transaction as the write.
 */
export function createSecurityAcceptanceService(deps: {
  readonly uow: UnitOfWork<SecurityAcceptanceRepositories>;
  readonly posture: SecurityPostureService;
  readonly now?: () => Date;
}): SecurityAcceptanceService {
  const now = deps.now ?? (() => new Date());
  return {
    // A stored code this version no longer raises is left out.
    list: () =>
      deps.uow.transaction(async ({ acceptances }) =>
        ok((await acceptances.list()).flatMap((a) => acceptanceView(a) ?? [])),
      ),

    async accept(req, source) {
      const at = now();
      if (req.review_at !== undefined && Date.parse(req.review_at) <= at.getTime())
        return fail('invalid_request', 'review_at must be in the future', [
          { code: 'invalid_request', path: 'body.review_at', message: 'must be in the future' },
        ]);
      const read = await deps.posture.read();
      if (!read.ok) return read;
      const subject = subjectOf({
        targetType: req.target_type,
        targetId: req.target_id,
        version: req.version,
        path: req.path,
      });
      const warning = read.value.warnings.find(
        (w) => w.code === req.code && subjectOf(w) === subject,
      );
      if (warning === undefined)
        return fail('not_found', 'the security page raises no such warning now');
      return deps.uow.transaction(async ({ acceptances, audit }) => {
        const out = await acceptances.accept({
          id: `acc_${randomUUID()}`,
          code: req.code,
          subject,
          reason: req.reason,
          reviewAt: req.review_at === undefined ? null : new Date(req.review_at),
          acceptedBy: whoOf(source),
          at,
        });
        if (out.kind === 'already_accepted')
          return ok({ acceptance: viewOrThrow(out.acceptance), created: false });
        // A lapsed acceptance ends here, so it gets its own revoke event.
        for (const old of out.replaced)
          await recordAudit(audit, source, {
            area: 'platform',
            action: 'security_risk_revoked',
            targetType: 'security_acceptance',
            targetId: old.id,
            summary: { code: old.code, subject: old.subject, lapsed: true },
          });
        await recordAudit(audit, source, {
          area: 'platform',
          action: 'security_risk_accepted',
          targetType: 'security_acceptance',
          targetId: out.acceptance.id,
          summary: {
            code: req.code,
            subject,
            reason: req.reason,
            review_at: req.review_at ?? null,
            replaced: out.replaced.map((r) => r.id),
          },
        });
        return ok({ acceptance: viewOrThrow(out.acceptance), created: true });
      });
    },

    revoke: (id, source) =>
      deps.uow.transaction(async ({ acceptances, audit }) => {
        const gone = await acceptances.revoke(id, whoOf(source));
        if (gone === null) return fail('not_found', `no live acceptance ${id}`);
        await recordAudit(audit, source, {
          area: 'platform',
          action: 'security_risk_revoked',
          targetType: 'security_acceptance',
          targetId: id,
          summary: { code: gone.code, subject: gone.subject },
        });
        return ok(viewOrThrow(gone));
      }),
  };
}
