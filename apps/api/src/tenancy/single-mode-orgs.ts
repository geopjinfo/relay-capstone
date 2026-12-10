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

/** The org check's verdict once the database answers: a refusal, null to go on, or an error. */
export type OrgCheckOutcome = { readonly refusal: string | null } | { readonly err: unknown };

/** A Postgres error carries a SQLSTATE; a refused or dropped connection carries none. */
export function isConnectionError(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
  return typeof code !== 'string' || !/^[0-9A-Z]{5}$/.test(code) || code.startsWith('08');
}

/**
 * Re-runs the check until the database answers, then reports once. The api must start and answer
 * /health with no database (REQ-091), so an unreachable database defers the check rather than
 * stopping startup; the first answer still refuses a second org. Returns a stop function.
 */
export function deferOrgCheck(
  check: () => Promise<string | null>,
  onOutcome: (outcome: OrgCheckOutcome) => void,
  everyMs = 5_000,
): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const attempt = (): void => {
    check().then(
      (refusal) => {
        if (!stopped) onOutcome({ refusal });
      },
      (err: unknown) => {
        if (stopped) return;
        if (isConnectionError(err)) schedule();
        else onOutcome({ err });
      },
    );
  };
  const schedule = (): void => {
    timer = setTimeout(attempt, everyMs);
    timer.unref();
  };
  schedule();
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}
