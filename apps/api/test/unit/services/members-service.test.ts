import { expect, it } from 'vitest';
import { memberChangeDenied } from '../../../src/services/members-service.js';

it('REQ-435: only owners can assign or change ownership', () => {
  expect(memberChangeDenied('admin', null, 'owner', 2)).toBe('forbidden');
  expect(memberChangeDenied('admin', 'owner', 'editor', 2)).toBe('forbidden');
  expect(memberChangeDenied('admin', 'owner', null, 2)).toBe('forbidden');
  expect(memberChangeDenied('owner', 'editor', 'owner', 1)).toBeNull();
  expect(memberChangeDenied('admin', 'viewer', 'editor', 1)).toBeNull();
});

it('REQ-435: even an owner cannot remove or demote the last owner', () => {
  expect(memberChangeDenied('owner', 'owner', null, 1)).toBe('revision_conflict');
  expect(memberChangeDenied('owner', 'owner', 'admin', 1)).toBe('revision_conflict');
  expect(memberChangeDenied('owner', 'owner', 'owner', 1)).toBeNull();
  expect(memberChangeDenied('owner', 'owner', null, 2)).toBeNull();
});
