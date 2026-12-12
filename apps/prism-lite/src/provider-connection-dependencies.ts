// The gateway's one seam to Relay's packages. D-910 shares the credential envelope, guarded
// transport and wire schemas with Relay; D-2470 shares the redaction patterns.
/* eslint-disable @typescript-eslint/no-restricted-imports -- ADR-0006 requires the shared credential envelope; D-2470 the shared redaction patterns. */
export {
  createLocalSecretCipher,
  createSsrfGuardedAgent,
  DataControls,
  exchange,
  loadLocalKeks,
  ProviderAllowlist,
  ProviderConnection,
  ProviderConnectionEnabled,
  ProviderConnectionHealth,
  ProviderConnectionHealthList,
  ProviderConnectionInput,
  ProviderConnectionParams,
  ProviderConnectionSelector,
  ProviderConnectionTest,
  ProviderKey,
  ProviderKeyInput,
  ProviderKeyList,
  ProviderModel,
  ProviderModelList,
  ProviderKeyParams,
  ROUTE_MAX_STEPS,
  RouteAlias,
  RouteChange,
  RouteHistory,
  RouteInput,
  RouteList,
  RouteParams,
  RouteRequires,
  RouteRetire,
  RouteStep,
  RouteStepChange,
  ROUTE_TEST_ANSWER_CHARS,
  RouteTestResult,
  RouteCompleteRequest,
  RouteCompleteResult,
  ROUTE_COMPLETE_MAX_CHARS,
  RouteVersion,
} from '@relay/clients';
export type { SecretCipher } from '@relay/engine';
// D-2470: captured text is masked with the worker's own redaction patterns.
export { REDACTION_PATTERNS, scrubText } from '@relay/engine';
/* eslint-enable @typescript-eslint/no-restricted-imports */
