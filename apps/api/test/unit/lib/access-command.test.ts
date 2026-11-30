import { describe, expect, it } from 'vitest';
import { parseAccessCommand } from '../../../src/lib/access-command.js';

describe('user-access arguments', () => {
  it('REQ-213: each of the four changes parses', () => {
    expect(parseAccessCommand({ role: 'editor' })).toEqual({ kind: 'role', role: 'editor' });
    expect(parseAccessCommand({ remove: true })).toEqual({ kind: 'remove' });
    expect(parseAccessCommand({ workflow: 'wf_a', grant: 'approver' })).toEqual({
      kind: 'grant',
      workflowId: 'wf_a',
      role: 'approver',
    });
    expect(parseAccessCommand({ workflow: 'wf_a', revoke: true })).toEqual({
      kind: 'revoke',
      workflowId: 'wf_a',
    });
  });

  it('REQ-213: none, two at once, an unknown role or a stray --workflow is refused', () => {
    expect(parseAccessCommand({})).toBeNull();
    expect(parseAccessCommand({ role: 'editor', remove: true })).toBeNull();
    expect(parseAccessCommand({ role: 'superuser' })).toBeNull();
    // A grant can't make anyone an owner or admin, or a viewer.
    expect(parseAccessCommand({ workflow: 'wf_a', grant: 'admin' })).toBeNull();
    expect(parseAccessCommand({ workflow: 'wf_a', grant: 'viewer' })).toBeNull();
    expect(parseAccessCommand({ grant: 'editor' })).toBeNull();
    expect(parseAccessCommand({ revoke: true })).toBeNull();
    expect(parseAccessCommand({ role: 'editor', workflow: 'wf_a' })).toBeNull();
  });
});
