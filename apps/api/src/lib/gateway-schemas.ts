// The gateway's admin wire schemas are plain zod with no I/O, so routes and services validate
// with them here while the transport stays in adapters/gateway-admin-client.ts (D-1720).
export {
  ProviderConnection,
  ProviderConnectionEnabled,
  ProviderConnectionInput,
  ProviderConnectionList,
  ProviderConnectionParams,
  ProviderConnectionTest,
  ProviderKeyInput,
  ProviderKeyList,
  ProviderKeyParams,
  ProviderModelList,
  RouteChange,
  RouteCompleteRequest,
  RouteCompleteResult,
  RouteHistory,
  RouteInput,
  RouteList,
  RouteParams,
  RouteRetire,
  RouteStep,
  RouteTestResult,
} from '@relay/clients';
