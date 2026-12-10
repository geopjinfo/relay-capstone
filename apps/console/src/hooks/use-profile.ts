import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useCallback, useSyncExternalStore } from 'react';
import { FlagsResponse } from '@relay/contract/feature-flags';
import type { RelayProfile } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { getFlags } from '../api/endpoints.js';
import { queryKeys } from './query-keys.js';

/**
 * The api's profile for the shell's environment badge (REQ-241), or null while unknown or on
 * any error. Asked once per session and never retried: the badge is a hint, and a failure here
 * must not reach a banner. Only a signed-in session mounts it, so token tabs keep v1's calls.
 */
export function useProfile(): RelayProfile | null {
  return useBootFlags()?.profile ?? null;
}

export function useBootFlags(): FlagsResponse | undefined {
  return useBootFlagsQuery().data;
}

/** The same read, for a page that must tell "not read yet" from "couldn't read". */
export function useBootFlagsQuery(): UseQueryResult<FlagsResponse> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.flags(),
    queryFn: async ({ signal }) => FlagsResponse.parse((await getFlags(client, signal)).body),
    retry: false,
    // A page that mounts after a failed read shows that failure with its own Try again, instead
    // of a second read nobody asked for: under load the shell's later readers raced the first
    // answer and doubled the call (D-1739).
    retryOnMount: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
}

/**
 * Multi-tenant installs (REQ-701) report `RELAY_TENANCY` on in production; only they serve
 * `/me/orgs`, so the switcher waits for it rather than asking every api. Read by name until the
 * flag is in the contract registry.
 */
export function multiTenancyEnabled(boot: FlagsResponse | undefined): boolean {
  const flag: string = 'RELAY_TENANCY';
  return (
    boot?.profile === 'production' && boot.flags.some(({ name, value }) => name === flag && value)
  );
}

/** Per-org SSO pages exist only when multi-tenancy and `RELAY_ORG_SSO` are on (REQ-736). */
export function orgSsoEnabled(boot: FlagsResponse | undefined): boolean {
  return (
    multiTenancyEnabled(boot) &&
    boot?.flags.some(({ name, value }) => name === 'RELAY_ORG_SSO' && value) === true
  );
}

/** The api serves the gateway's log only in production with `RELAY_AI_GATEWAY` on (REQ-419). */
export function aiGatewayEnabled(boot: FlagsResponse | undefined): boolean {
  return (
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_AI_GATEWAY' && value)
  );
}

/** Save as template needs the production profile and `RELAY_WORKSPACE_TEMPLATES` (REQ-345). */
export function workspaceTemplatesEnabled(boot: FlagsResponse | undefined): boolean {
  return (
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_WORKSPACE_TEMPLATES' && value)
  );
}

/** The api serves builder presence only in production with `RELAY_BUILDER_PRESENCE` on (REQ-330). */
export function builderPresenceEnabled(boot: FlagsResponse | undefined): boolean {
  return (
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_BUILDER_PRESENCE' && value)
  );
}

/** The api serves `/sandbox/simulate/live` only in production with `RELAY_SANDBOX_LIVE_AI` on (REQ-338). */
export function liveSimulationEnabled(boot: FlagsResponse | undefined): boolean {
  return (
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_SANDBOX_LIVE_AI' && value)
  );
}

/** The api serves AI spend only in production with `RELAY_COST_LEDGER` on (REQ-281). */
export function costLedgerEnabled(boot: FlagsResponse | undefined): boolean {
  return (
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_COST_LEDGER' && value)
  );
}

/** The api serves spend flags only in production with `RELAY_SPEND_ANOMALIES` on (REQ-598). */
export function spendAnomaliesEnabled(boot: FlagsResponse | undefined): boolean {
  return (
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_SPEND_ANOMALIES' && value)
  );
}

/** The api serves `/examples` only in production with `RELAY_EXAMPLES` on (REQ-346). */
export function examplesEnabled(boot: FlagsResponse | undefined): boolean {
  return (
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_EXAMPLES' && value)
  );
}

/** Spend insights need the ledger too; the api serves them only with both on (REQ-599). */
export function aiInsightsEnabled(boot: FlagsResponse | undefined): boolean {
  return (
    costLedgerEnabled(boot) &&
    boot?.flags.some(({ name, value }) => name === 'RELAY_AI_INSIGHTS' && value) === true
  );
}

/** The builder can describe a draft only in production with `NL_COMPILER_ENABLED` on (REQ-562). */
export function nlCompilerEnabled(boot: FlagsResponse | undefined): boolean {
  return (
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'NL_COMPILER_ENABLED' && value)
  );
}

/** A step credential can be a stored secret reference only with `RELAY_SECRETS` on (REQ-223). */
export function secretsEnabled(boot: FlagsResponse | undefined): boolean {
  return (
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_SECRETS' && value)
  );
}

/** Tenant keys and bindings exist only in production with `RELAY_SECRET_BINDINGS` on (REQ-384). */
export function secretBindingsEnabled(boot: FlagsResponse | undefined): boolean {
  return (
    secretsEnabled(boot) &&
    boot?.flags.some(({ name, value }) => name === 'RELAY_SECRET_BINDINGS' && value) === true
  );
}

/** The api serves review comments only in production with `RELAY_STEP_COMMENTS` on (REQ-331). */
export function stepCommentsEnabled(boot: FlagsResponse | undefined): boolean {
  return (
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_STEP_COMMENTS' && value)
  );
}

/** The worker and the limits sweeper enforce the timeout and AI token caps only with `RELAY_ENFORCE_LIMITS` on (REQ-234). */
export function limitsEnforced(boot: FlagsResponse | undefined): boolean {
  return boot?.flags.some(({ name, value }) => name === 'RELAY_ENFORCE_LIMITS' && value) === true;
}

/** The api serves templates only in production with `RELAY_TEMPLATES` on (REQ-341). */
export function templatesEnabled(boot: FlagsResponse | undefined): boolean {
  return (
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_TEMPLATES' && value)
  );
}

/** The api serves capture addresses only in production with `RELAY_SAMPLE_CAPTURE` on (REQ-336). */
export function sampleCaptureEnabled(boot: FlagsResponse | undefined): boolean {
  return (
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_SAMPLE_CAPTURE' && value)
  );
}

/** Whether the shell links the template gallery (REQ-342), read from the cache like the others. */
export function useTemplatesNav(signedIn: boolean): boolean {
  const boot = useCachedBootFlags();
  return signedIn && templatesEnabled(boot);
}

/** The api serves eval suites and runs only in production with `RELAY_EVAL_SUITES` on (REQ-283). */
export function evalSuitesEnabled(boot: FlagsResponse | undefined): boolean {
  return (
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_EVAL_SUITES' && value)
  );
}

/** Whether the shell links the evals page (REQ-283), read from the cache like the others. */
export function useAiEvalsNav(signedIn: boolean): boolean {
  const boot = useCachedBootFlags();
  return signedIn && evalSuitesEnabled(boot);
}

/** Whether the shell links the AI add-ons page (REQ-653): production with RELAY_BYOK on. */
export function useAiAddonsNav(signedIn: boolean): boolean {
  const boot = useCachedBootFlags();
  return (
    signedIn &&
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_BYOK' && value)
  );
}

/** Whether the shell links the AI usage page (REQ-418), read from the cache like the log's link. */
export function useAiUsageNav(signedIn: boolean): boolean {
  const boot = useCachedBootFlags();
  return signedIn && costLedgerEnabled(boot);
}

/**
 * Whether spend flags apply here, for a caller that must not read "not known yet" as "off"
 * (REQ-598): the overview's all-clear waits for the flags, and a failed flags read is no
 * all-clear either. Read from the cache like the nav, so a token tab asks nothing.
 */
export function useSpendAnomaliesGate(signedIn: boolean): 'off' | 'unknown' | 'failed' | 'on' {
  const boot = useCachedBootFlags();
  const status = useCachedBootFlagsStatus();
  if (!signedIn) return 'off';
  if (boot === undefined) return status === 'error' ? 'failed' : 'unknown';
  return spendAnomaliesEnabled(boot) ? 'on' : 'off';
}

/**
 * Whether the shell shows the AI request log's nav link. It reads the flags the signed-in
 * shell's badge already fetched, straight from the cache: no observer, so a token tab asks
 * nothing and a cleared cache stays empty. Kept here, in the first load, so the page's own code
 * stays in its lazy chunk.
 */
export function useAiRequestsNav(signedIn: boolean): boolean {
  const boot = useCachedBootFlags();
  return signedIn && aiGatewayEnabled(boot);
}

/**
 * Whether a failed run offers Recover (REQ-582): production with `RELAY_RECOVERY` on. Read from
 * the cache like the nav link above, so a token tab never asks for the flags.
 */
export function useRecoveryAction(signedIn: boolean): boolean {
  const boot = useCachedBootFlags();
  return (
    signedIn &&
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_RECOVERY' && value)
  );
}

/**
 * Whether run detail reads the approval receipt chain (REQ-383): production with
 * `RELAY_APPROVAL_RECEIPTS` on, from the cache like Recover above.
 */
export function useApprovalReceiptsOn(signedIn: boolean): boolean {
  const boot = useCachedBootFlags();
  return (
    signedIn &&
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_APPROVAL_RECEIPTS' && value)
  );
}

/**
 * Whether run detail asks why a queued run waits (REQ-382): production with
 * `RELAY_CONCURRENCY_KEYS` on, from the cache like Recover above.
 */
export function useWaitReasonOn(signedIn: boolean): boolean {
  const boot = useCachedBootFlags();
  return (
    signedIn &&
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_CONCURRENCY_KEYS' && value)
  );
}

function useCachedBootFlagsStatus(): string | undefined {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (onChange: () => void) => queryClient.getQueryCache().subscribe(onChange),
    [queryClient],
  );
  return useSyncExternalStore(
    subscribe,
    () => queryClient.getQueryState(queryKeys.flags())?.status,
  );
}

/** The boot flags the shell already read, without asking for them again. */
export function useCachedBootFlags(): FlagsResponse | undefined {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (onChange: () => void) => queryClient.getQueryCache().subscribe(onChange),
    [queryClient],
  );
  return useSyncExternalStore(subscribe, () =>
    queryClient.getQueryData<FlagsResponse>(queryKeys.flags()),
  );
}
