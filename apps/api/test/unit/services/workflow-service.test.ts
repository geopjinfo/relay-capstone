import { Pool } from 'pg';
import { pino } from 'pino';
import { expect, it, vi } from 'vitest';
import { createDb, createRepositories, DEFAULT_WORKSPACE_ID, type WorkflowRecord } from '@relay/db';
import { loadCatalog } from '@relay/engine';
import { auditSourceOf } from '../../../src/lib/audit-source.js';
import type { Actor } from '../../../src/lib/permissions.js';
import { createWorkflowService } from '../../../src/services/workflow-service.js';
import { catalogJson } from '../../support/api-harness.js';

it('REQ-238: publishing requires trigger permission on the handler as well as the source editor grant', async () => {
  const db = createDb(new Pool());
  try {
    const now = new Date(0);
    const record: WorkflowRecord = {
      id: 'wf_source',
      name: 'Source',
      description: null,
      status: 'draft',
      definition: {
        id: 'wf_source',
        name: 'Source',
        trigger: { type: 'manual' },
        entry: 'say',
        limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
        nodes: [
          {
            id: 'say',
            type: 'notify',
            params: { channel: 'chat', to: '#x', message: 'hi' },
            next: null,
          },
        ],
        on_failure: { workflow_id: 'wf_handler' },
      },
      createdAt: now,
      updatedAt: now,
      publishedAt: null,
      publishedVersion: null,
    };
    const repositories = createRepositories(db);
    const publish = vi
      .spyOn(repositories.workflows, 'publish')
      .mockResolvedValue({ kind: 'changed' });
    vi.spyOn(repositories.workflows, 'get').mockResolvedValue(record);
    const service = createWorkflowService({
      uow: { transaction: (fn) => fn(repositories) },
      workspaceId: DEFAULT_WORKSPACE_ID,
      catalog: loadCatalog(catalogJson),
      pageKey: () => null,
      failureRouting: true,
    });
    const actor: Actor = {
      kind: 'session',
      sessionId: 'ses_test',
      userId: 'usr_test',
      workspaceId: DEFAULT_WORKSPACE_ID,
      role: 'viewer',
      grants: new Map([['wf_source', 'editor']]),
    };

    const result = await service.publish(
      record.id,
      pino({ level: 'silent' }),
      auditSourceOf(actor, null, null),
      actor,
    );
    expect(result).toEqual({
      ok: false,
      error: { code: 'forbidden', message: 'The viewer role does not allow runs:trigger' },
    });
    expect(publish).not.toHaveBeenCalled();
  } finally {
    await db.destroy();
  }
});
