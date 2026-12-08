import { describe, expect, it } from 'vitest';
import { can, type Action } from '../../../src/lib/permissions.js';
import { permissionFor, ROUTE_PERMISSIONS } from '../../../src/routes/route-scopes.js';

// REQ-424: owners and admins manage connections, keys, routes and budgets; editors pick routes;
// viewers see usage. One table over the AI routes, so a scope change shows up here.
const ROLES = ['viewer', 'approver', 'editor', 'admin', 'owner'] as const;
type Role = (typeof ROLES)[number];
const FROM: Record<'viewer' | 'admin', readonly Role[]> = {
  viewer: ROLES,
  admin: ['admin', 'owner'],
};

const TABLE: readonly (readonly [method: string, url: string, least: 'viewer' | 'admin'])[] = [
  // Usage: every member sees it.
  ['GET', '/ai/requests', 'viewer'],
  ['GET', '/stats/ai-spend', 'viewer'],
  ['GET', '/ai/budgets', 'viewer'],
  // Picking a route in the builder needs only the list.
  ['GET', '/ai/routes', 'viewer'],
  ['GET', '/ai/routes/:alias', 'viewer'],
  ['GET', '/ai/default-route', 'viewer'],
  // Management.
  ['GET', '/ai/connections', 'admin'],
  ['POST', '/ai/connections', 'admin'],
  ['PUT', '/ai/connections/:connectionId/enabled', 'admin'],
  ['POST', '/ai/connections/:connectionId/keys', 'admin'],
  ['POST', '/ai/connections/:connectionId/keys/:keyId/revoke', 'admin'],
  ['POST', '/ai/routes/:alias', 'admin'],
  ['POST', '/ai/routes/:alias/retire', 'admin'],
  ['PUT', '/ai/default-route', 'admin'],
  ['POST', '/ai/run-key', 'admin'],
  ['PUT', '/ai/budgets', 'admin'],
  ['DELETE', '/ai/budgets', 'admin'],
  ['GET', '/ai/capture', 'admin'],
  ['PUT', '/ai/capture', 'admin'],
  ['GET', '/ai/requests/:requestId/content', 'admin'],
  ['GET', '/ai/connections/:connectionId/models', 'admin'],
  ['POST', '/ai/connections/:connectionId/test', 'admin'],
  ['GET', '/ai/connections/:connectionId/keys', 'admin'],
  ['GET', '/ai/connections/health', 'admin'],
  ['POST', '/ai/routes/:alias/test', 'admin'],
  ['GET', '/ai/gateway-keys', 'admin'],
  ['POST', '/ai/gateway-keys', 'admin'],
  ['POST', '/ai/gateway-keys/:keyId/revoke', 'admin'],
];

// Routes outside REQ-424's list: eval suites and prompts follow workflow scopes (REQ-501, REQ-
// 525), and route gates, spend anomalies and insights have their own REQs. Listed so a new AI route fails.
const ELSEWHERE = new Set([
  'GET /ai/run-key',
  'GET /ai/route-gates',
  'PUT /ai/route-gates',
  'GET /ai/spend-anomalies',
  'GET /ai/insights',
  'GET /ai/insights/digests',
  'POST /ai/spend-anomalies/:id/acknowledge',
  'GET /ai/prompts',
  'GET /ai/prompts/:name',
  'POST /ai/prompts/:name',
  'GET /stats/ai-spend/breakdown',
  'GET /stats/ai-spend/forecast',
]);

const workspace = { workspaceId: 'ws_default' };
const session = (role: Role) => ({
  kind: 'session' as const,
  sessionId: 'session',
  userId: 'user',
  ...workspace,
  role,
  grants: new Map(),
  caps: new Map(),
});

describe('AI permissions (REQ-424)', () => {
  it.each(TABLE)('REQ-424: %s %s is for %s and up', (method, url, least) => {
    const permission = permissionFor(method, url);
    if (permission === null) throw new Error(`${method} ${url} has no permission`);
    const action: Action = permission.action;
    const allowed = ROLES.filter((role) => can(session(role), action, workspace));
    expect(allowed).toEqual(FROM[least]);
  });

  it('REQ-424: every AI route is in the table or named as covered elsewhere', () => {
    const listed = new Set(TABLE.map(([method, url]) => `${method} ${url}`));
    const ai = Object.keys(ROUTE_PERMISSIONS).filter(
      (route) => / \/ai\//.test(route) && !/ \/ai\/eval-(suites|runs)/.test(route),
    );
    expect(ai.filter((route) => !listed.has(route) && !ELSEWHERE.has(route))).toEqual([]);
  });

  it('REQ-424: an editor picks a route on a workflow it can write but cannot change one', () => {
    const editor = session('editor');
    const pick = permissionFor('GET', '/ai/routes');
    const change = permissionFor('POST', '/ai/routes/:alias');
    if (pick === null || change === null) throw new Error('unscoped route');
    expect(can(editor, pick.action, workspace)).toBe(true);
    expect(can(editor, 'workflows:write', workspace)).toBe(true);
    expect(can(editor, change.action, workspace)).toBe(false);
  });
});
