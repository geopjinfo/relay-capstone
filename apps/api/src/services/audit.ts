import type { AuditArea, AuditRepository } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';

/** What a service says about the action it just did; never a secret, token or definition. */
export interface AuditedAction {
  readonly area: AuditArea;
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly summary: Readonly<Record<string, unknown>>;
}

/**
 * Appends a successful action's audit row (REQ-215). Called last in the action's own
 * transaction, after its D-067 locks, so the action and its record commit or roll back together
 * and the insert adds no lock ahead of the jobs-then-runs order. A refused or failed request
 * rolls its transaction back, so it leaves no row here: those are security events (REQ-216).
 */
export async function recordAudit(
  audit: Pick<AuditRepository, 'append'>,
  source: AuditSource,
  action: AuditedAction,
): Promise<void> {
  await audit.append({ ...source, ...action, outcome: 'success' });
}
