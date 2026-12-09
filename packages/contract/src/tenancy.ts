import type { ResolvedFlag } from './feature-flags.js';
import type { RelayProfile } from './flags.js';

/** How many orgs one install serves (REQ-701, ADR-0012). Single is multi with one org. */
export const TENANCY_MODES = ['single', 'multi'] as const;
export type TenancyMode = (typeof TENANCY_MODES)[number];

export const TENANCY_ENV = 'RELAY_TENANCY';

export type TenancyResult =
  | { readonly ok: true; readonly mode: TenancyMode; readonly flag: ResolvedFlag | null }
  | { readonly ok: false; readonly issues: readonly { path: string; message: string }[] };

const DESCRIPTION =
  'Multi-tenant mode (RELAY_TENANCY=multi): many orgs on one install with tenant routing, sign-up and per-org limits; single, the default, serves one org (REQ-701)';

/**
 * Reads `RELAY_TENANCY` for a resolved profile. Graded refuses multi, so the pack contract never
 * meets it. The checks that need a process's own settings (demo token, SSRF guard, email
 * sender) stay with that process's config.
 */
export function resolveTenancy(
  env: Readonly<Record<string, string | undefined>>,
  profile: RelayProfile,
): TenancyResult {
  const raw = env[TENANCY_ENV];
  const fromEnv = raw !== undefined && raw !== '';
  const mode = fromEnv ? raw : 'single';
  if (mode !== 'single' && mode !== 'multi') {
    return { ok: false, issues: [{ path: TENANCY_ENV, message: 'must be single or multi' }] };
  }
  if (mode === 'multi' && profile !== 'production') {
    return {
      ok: false,
      issues: [{ path: TENANCY_ENV, message: 'multi needs RELAY_PROFILE=production' }],
    };
  }
  // The pinned graded /ops/flags list stays as v1 shipped it, so only production reports the mode.
  const flag: ResolvedFlag | null =
    profile === 'production'
      ? {
          name: TENANCY_ENV,
          value: mode === 'multi',
          source: fromEnv ? 'env' : 'default',
          graded: 'forced_off',
          description: DESCRIPTION,
        }
      : null;
  return { ok: true, mode, flag };
}
