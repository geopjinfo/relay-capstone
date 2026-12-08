import { describe, expect, it } from 'vitest';
import type { BuilderPresenceRepository, Presence, WorkflowRecord } from '@relay/db';
import { createBuilderPresenceService } from '../../../src/services/builder-presence-service.js';
import { TEST_SOURCE } from '../../support/audit-fakes.js';

describe('builder presence labels (REQ-330)', () => {
  it('REQ-330: a label longer than the 320-character column is cut, never refused', async () => {
    const touched: Presence[] = [];
    const presence: BuilderPresenceRepository = {
      touch: (_id, who) => {
        touched.push(who);
        return Promise.resolve();
      },
      live: () => Promise.resolve([]),
      lock: () => Promise.resolve(null),
      claim: () => Promise.reject(new Error('not used')),
      leave: () => Promise.resolve(),
      acknowledge: () => Promise.resolve(false),
      release: () => Promise.resolve(),
    };
    // An identity provider may send any length; a surrogate pair counts as one character.
    const email = `${'😀'.repeat(400)}@example.test`;
    const workflow: WorkflowRecord = {
      id: 'wf_a',
      name: 'A',
      description: null,
      status: 'draft',
      definition: {
        id: 'wf_a',
        name: 'A',
        trigger: { type: 'manual' },
        entry: 'n',
        limits: { max_steps: 5 },
        nodes: [{ id: 'n', type: 'notify', params: {}, next: null }],
      },
      createdAt: new Date(0),
      updatedAt: new Date(0),
      publishedAt: null,
      publishedVersion: null,
    };
    const service = createBuilderPresenceService({
      uow: {
        transaction: (fn) =>
          fn({
            workflows: { get: () => Promise.resolve(workflow) },
            builderPresence: presence,
            users: {
              get: (id) => Promise.resolve({ id, email, displayName: null, disabledAt: null }),
            },
            apiKeys: { get: () => Promise.resolve(null) },
          }),
      },
    });
    const res = await service.heartbeat('wf_a', {
      ...TEST_SOURCE,
      actorType: 'user',
      actorId: 'u1',
    });
    expect(res.ok).toBe(true);
    const label = touched[0]?.label ?? '';
    // Code points, as Postgres counts them.
    expect(label.match(/[\s\S]/gu)).toHaveLength(320);
    expect(label.endsWith('…')).toBe(true);
    expect(label.startsWith('😀')).toBe(true);
  });
});
