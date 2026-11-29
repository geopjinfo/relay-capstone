import type { ApiKeyScope } from '@relay/contract';

/** Any valid key may call the route; used only for read-only platform metadata. */
export const ANY_KEY = 'any_key' as const;
/** No key may call the route, whatever its scopes: only the demo token can (D-284). */
export const NO_KEY = 'no_key' as const;
export type RouteScope = ApiKeyScope | typeof ANY_KEY | typeof NO_KEY;

/**
 * The scope an API key needs for each platform route (REQ-212, D-283), keyed by
 * `<METHOD> <route template>`. A platform route missing here is refused to every key with 403,
 * and a test keeps this table equal to the routes the api registers, so a new route can't ship
 * open to keys by accident. The demo token is not scoped: it keeps its v1 reach.
 */
export const ROUTE_SCOPES: Readonly<Record<string, RouteScope>> = {
  'GET /ops/flags': ANY_KEY,
  'POST /workflows/compile': 'workflows:write',
  'GET /workflows': 'workflows:read',
  'GET /workflows/:workflowId': 'workflows:read',
  'POST /workflows': 'workflows:write',
  'PUT /workflows/:workflowId': 'workflows:write',
  'POST /workflows/:workflowId/publish': 'workflows:write',
  'POST /workflows/:workflowId/trigger': 'runs:write',
  'GET /runs': 'runs:read',
  'GET /runs/:runId': 'runs:read',
  'POST /runs/:runId/cancel': 'runs:write',
  'GET /approvals': 'approvals:read',
  'POST /approvals/:approvalId/approve': 'approvals:decide',
  'POST /approvals/:approvalId/reject': 'approvals:decide',
  // A key that could mint keys could mint itself every scope, so keys can't manage keys.
  'POST /api-keys': NO_KEY,
  'GET /api-keys': NO_KEY,
  'GET /api-keys/:keyId': NO_KEY,
  'POST /api-keys/:keyId/revoke': NO_KEY,
};

/** The scope for a request; HEAD is a GET without the body, so it needs the GET scope. */
export function scopeFor(method: string, url: string | undefined): RouteScope | null {
  if (url === undefined) return null;
  const verb = method === 'HEAD' ? 'GET' : method;
  return ROUTE_SCOPES[`${verb} ${url}`] ?? null;
}
