import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  API_KEY_SCOPES,
  GRANT_ROLES,
  WORKSPACE_ROLES,
  type GrantRole,
  type WorkspaceRole,
} from '@relay/contract';
import {
  ACTIONS,
  can,
  decide,
  grantCouldAllow,
  KEY_SCOPE,
  type Action,
  type Actor,
} from '../../../src/lib/permissions.js';

const WS = 'ws_default';
const session = (
  role: WorkspaceRole,
  grants: Record<string, GrantRole> = {},
  workspaceId = WS,
): Actor => ({
  kind: 'session',
  sessionId: 'ses_1',
  userId: 'usr_1',
  workspaceId,
  role,
  grants: new Map(Object.entries(grants)),
});

// The whole matrix, written out so a change to it is a visible diff here (REQ-213, D-291).
const ALLOWED: Record<WorkspaceRole, readonly Action[]> = {
  viewer: [
    'flags:read',
    'features:read',
    'hierarchy:read',
    'workflows:read',
    'runs:read',
    'approvals:read',
    'ai:read',
    'setup:read',
  ],
  approver: [
    'flags:read',
    'features:read',
    'hierarchy:read',
    'workflows:read',
    'runs:read',
    'approvals:read',
    'approvals:decide',
    'ai:read',
    'setup:read',
  ],
  editor: [
    'flags:read',
    'features:read',
    'hierarchy:read',
    'workflows:read',
    'workflows:write',
    'workflows:publish',
    'runs:read',
    'runs:trigger',
    'runs:cancel',
    'approvals:read',
    'approvals:decide',
    'ai:read',
    'setup:read',
  ],
  admin: ACTIONS.filter((action) => action !== 'setup:manage'),
  owner: [...ACTIONS],
};

describe('can(actor, action, resource)', () => {
  it('REQ-213: each workspace role allows exactly its listed actions', () => {
    for (const role of WORKSPACE_ROLES) {
      const got = ACTIONS.filter((a) => can(session(role), a, { workspaceId: WS }));
      expect(got, role).toEqual(ALLOWED[role]);
    }
  });

  it('REQ-213: each role holds every right of the roles below it', () => {
    for (let i = 0; i + 1 < WORKSPACE_ROLES.length; i += 1) {
      const higher = WORKSPACE_ROLES[i];
      const lower = WORKSPACE_ROLES[i + 1];
      if (higher === undefined || lower === undefined) throw new Error('unreachable');
      for (const a of ALLOWED[lower]) expect(ALLOWED[higher], `${higher} ⊇ ${lower}`).toContain(a);
    }
  });

  it('REQ-213: a grant raises a member on its own workflow only', () => {
    const viewer = session('viewer', { wf_a: 'editor', wf_b: 'approver' });
    const onA = { workspaceId: WS, workflowId: 'wf_a' };
    const onB = { workspaceId: WS, workflowId: 'wf_b' };
    const onC = { workspaceId: WS, workflowId: 'wf_c' };
    expect(can(viewer, 'runs:trigger', onA)).toBe(true);
    expect(can(viewer, 'workflows:publish', onA)).toBe(true);
    expect(can(viewer, 'approvals:decide', onA)).toBe(true);
    expect(can(viewer, 'runs:trigger', onB)).toBe(false);
    expect(can(viewer, 'approvals:decide', onB)).toBe(true);
    expect(can(viewer, 'approvals:decide', onC)).toBe(false);
    // Workspace-wide actions ignore grants: a grant can't create workflows or manage keys.
    expect(can(viewer, 'workflows:write', { workspaceId: WS })).toBe(false);
    expect(can(session('viewer', { wf_a: 'editor' }), 'keys:manage', onA)).toBe(false);
  });

  it('REQ-424: only owners and admins manage the AI gateway, never through a grant or any key', () => {
    for (const role of WORKSPACE_ROLES) {
      expect(can(session(role), 'ai:manage', { workspaceId: WS }), role).toBe(
        role === 'admin' || role === 'owner',
      );
    }
    expect(can(session('viewer', { wf_a: 'editor' }), 'ai:manage', { workspaceId: WS })).toBe(
      false,
    );
    const key: Actor = {
      kind: 'api_key',
      keyId: 'k',
      workspaceId: WS,
      scopes: [...API_KEY_SCOPES],
    };
    expect(decide(key, 'ai:manage', { workspaceId: WS })).toEqual({
      allowed: false,
      reason: 'no_key_route',
    });
    expect(KEY_SCOPE['ai:manage']).toBe('no_key');
  });

  it('REQ-213: a grant never lowers a role', () => {
    const editor = session('editor', { wf_a: 'approver' });
    expect(can(editor, 'runs:trigger', { workspaceId: WS, workflowId: 'wf_a' })).toBe(true);
  });

  it('REQ-213: a session or key in another workspace is refused whatever its rights', () => {
    expect(decide(session('owner', {}, 'ws_other'), 'runs:read', { workspaceId: WS })).toEqual({
      allowed: false,
      reason: 'other_workspace',
    });
    const key: Actor = { kind: 'api_key', keyId: 'k', workspaceId: 'ws_other', scopes: [] };
    expect(decide(key, 'flags:read', { workspaceId: WS })).toEqual({
      allowed: false,
      reason: 'other_workspace',
    });
  });

  it('REQ-212: a key is held to the scope its action needs, and never manages keys', () => {
    const key = (scopes: Extract<Actor, { kind: 'api_key' }>['scopes']): Actor => ({
      kind: 'api_key',
      keyId: 'k',
      workspaceId: WS,
      scopes,
    });
    expect(can(key([]), 'flags:read', { workspaceId: WS })).toBe(true);
    expect(decide(key([]), 'runs:cancel', { workspaceId: WS })).toEqual({
      allowed: false,
      reason: 'missing_scope',
      scope: 'runs:write',
    });
    expect(can(key(['runs:write']), 'runs:trigger', { workspaceId: WS })).toBe(true);
    expect(can(key(['workflows:write']), 'workflows:publish', { workspaceId: WS })).toBe(true);
    const all = key(['workflows:read', 'workflows:write', 'runs:read', 'runs:write']);
    expect(decide(all, 'keys:manage', { workspaceId: WS })).toEqual({
      allowed: false,
      reason: 'no_key_route',
    });
    expect(KEY_SCOPE['keys:manage']).toBe('no_key');
  });

  it('REQ-025: the demo token keeps its v1 reach', () => {
    for (const a of ACTIONS) {
      expect(can({ kind: 'demo_token' }, a, { workspaceId: 'ws_anything' })).toBe(true);
    }
  });

  it('REQ-213: a grant is worth looking up only when one could allow the action', () => {
    expect(grantCouldAllow(session('viewer'), 'runs:trigger')).toBe(false);
    expect(grantCouldAllow(session('viewer', { wf_a: 'approver' }), 'runs:trigger')).toBe(false);
    expect(grantCouldAllow(session('viewer', { wf_a: 'approver' }), 'approvals:decide')).toBe(true);
    expect(grantCouldAllow({ kind: 'demo_token' }, 'runs:trigger')).toBe(false);
  });

  it("REQ-213: the roles tables' CHECKs list the contract roles, in order", () => {
    const sql = readFileSync(
      new URL('../../../../../packages/db/migrations/0009_roles.sql', import.meta.url),
      'utf8',
    );
    const lists = [...sql.matchAll(/role IN \(([^)]+)\)/g)].map((m) =>
      (m[1] ?? '').match(/'[^']+'/g)?.map((s) => s.slice(1, -1)),
    );
    expect(lists).toEqual([[...WORKSPACE_ROLES], [...GRANT_ROLES]]);
  });
});
