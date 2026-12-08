import type {
  DataControls,
  ProviderAllowlist,
  RouteRequires,
} from '../provider-connection-dependencies.js';

type AllowlistEntry = ProviderAllowlist[number];

/**
 * A connection's data controls, from the operator's allowlist entry only (REQ-420). An entry the
 * operator has since removed offers nothing. OpenRouter's pin always denies data collection, and
 * its `zdr` flag is the only source of zero retention there.
 */
export function dataControlsOf(entry: AllowlistEntry | undefined): DataControls {
  if (entry === undefined) return { region: null, zeroRetention: false, dataCollection: null };
  return {
    region: entry.dataControls?.region ?? null,
    zeroRetention:
      entry.routing === undefined
        ? entry.dataControls?.zeroRetention === true
        : entry.routing.zdr === true,
    dataCollection: entry.routing === undefined ? null : 'deny',
  };
}

/** Which requirement a connection misses, or undefined when it meets them all. */
export function missedRequirement(
  controls: DataControls,
  requires: RouteRequires | undefined,
): 'region' | 'zero_retention' | undefined {
  if (requires?.region !== undefined && controls.region !== requires.region) return 'region';
  if (requires?.zeroRetention === true && !controls.zeroRetention) return 'zero_retention';
  return undefined;
}
