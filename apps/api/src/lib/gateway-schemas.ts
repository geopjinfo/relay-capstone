// The gateway's admin wire schemas are plain zod with no I/O, so routes and services validate
// with them here while the transport stays in adapters/gateway-admin-client.ts (D-1720).
export {
  ProviderConnection,
  ProviderConnectionEnabled,
  ProviderConnectionHealthList,
  ProviderConnectionInput,
  ProviderConnectionList,
  ProviderConnectionParams,
  ProviderConnectionTest,
  ProviderKeyInput,
  ProviderKeyList,
  ProviderKeyParams,
  ProviderModelList,
  RouteChange,
  RouteHistory,
  RouteInput,
  RouteList,
  RouteParams,
  RouteRetire,
  RouteStep,
  RouteTestResult,
} from '@relay/clients';
