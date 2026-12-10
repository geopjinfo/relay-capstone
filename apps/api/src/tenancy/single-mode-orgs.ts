import type { TenancyMode } from '@relay/contract';
import type { TenantLookupRepository } from '@relay/db';

/**
 * Startup check (REQ-783, D-2191): single mode serves org_default alone, so once a second org
 * exists its members, keys and runs would sit unreachable while org_default's users carried on.
 * The api refuses to start in single mode then. The reason, or null to go on.
 */
export async function singleModeOrgsRefusal(
  tenancy: TenancyMode,
  lookups: Pick<TenantLookupRepository, 'orgCount'>,
): Promise<string | null> {
  if (tenancy === 'multi') return null;
  const orgs = await lookups.orgCount();
  if (orgs <= 1) return null;
  return `RELAY_TENANCY is single but the database holds ${String(orgs)} orgs, and single mode serves org_default alone: start the api and workers with RELAY_TENANCY=multi (RUNBOOK "Switch a single install to multi mode")`;
}
