import { Pool } from 'pg';
import { pino } from 'pino';
import { expect, it, vi } from 'vitest';
import { createDb, createRepositories, DEFAULT_WORKSPACE_ID, type WorkflowRecord } from '@relay/db';
import { loadCatalog, loadCatalogs } from '@relay/engine';
import { auditSourceOf } from '../../../src/lib/audit-source.js';
import type { Actor } from '../../../src/lib/permissions.js';
import { createSecurityEvents } from '../../../src/observability/security-events.js';
import { createWorkflowService } from '../../../src/services/workflow-service.js';
import { catalogJson } from '../../support/api-harness.js';

it('REQ-238: a denied handler binding counts and warns without exposing the handler', async () => {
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
    const securityEvent = vi.fn();
    const log = pino({ level: 'silent' });
    const warn = vi.spyOn(log, 'warn');
    const service = createWorkflowService({
      uow: { transaction: (fn) => fn(repositories) },
      workspaceId: DEFAULT_WORKSPACE_ID,
      catalog: loadCatalog(catalogJson),
      pageKey: () => null,
      failureRouting: true,
      events: createSecurityEvents({ securityEvent }),
    });
    const actor: Actor = {
      kind: 'session',
      sessionId: 'ses_test',
      userId: 'usr_test',
      workspaceId: DEFAULT_WORKSPACE_ID,
      role: 'viewer',
      grants: new Map([['wf_source', 'editor']]),
      caps: new Map(),
    };

    const result = await service.publish(
      record.id,
      log,
      auditSourceOf(actor, null, null),
      actor,
      '192.0.2.1',
    );
    expect(result).toEqual({
      ok: false,
      error: { code: 'forbidden', message: 'The viewer role does not allow runs:trigger' },
    });
    expect(publish).not.toHaveBeenCalled();
    expect(securityEvent).toHaveBeenCalledExactlyOnceWith('session_forbidden');
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      {
        security_event: 'session_forbidden',
        client_ip: '192.0.2.1',
        reason: 'role:runs:trigger',
      },
      'security event',
    );
  } finally {
    await db.destroy();
  }
});

it('REQ-497: a code step the pre-publish check never saw is refused, not published unchecked', async () => {
  const db = createDb(new Pool());
  try {
    const now = new Date(0);
    const record: WorkflowRecord = {
      id: 'wf_code_race',
      name: 'Race',
      description: null,
      status: 'draft',
      definition: {
        id: 'wf_code_race',
        name: 'Race',
        trigger: { type: 'manual' },
        entry: 'calc',
        limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
        nodes: [
          {
            id: 'calc',
            type: 'code',
            params: {
              language: 'javascript',
              source: 'return {',
              input: {},
              output_schema: { type: 'object' },
            },
            next: null,
          },
        ],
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
    // The draft is created between the pre-publish read and publish's own.
    vi.spyOn(repositories.workflows, 'get').mockResolvedValueOnce(null).mockResolvedValue(record);
    const codeCheck = vi.fn(() => Promise.resolve(null));
    const catalogs = loadCatalogs(catalogJson, { extension: true });
    const service = createWorkflowService({
      uow: { transaction: (fn) => fn(repositories) },
      workspaceId: DEFAULT_WORKSPACE_ID,
      catalog: catalogs.pack,
      extension: catalogs.extension,
      codeCheck,
      pageKey: () => null,
    });
    const actor: Actor = {
      kind: 'session',
      sessionId: 'ses_test',
      userId: 'usr_test',
      workspaceId: DEFAULT_WORKSPACE_ID,
      role: 'admin',
      grants: new Map(),
      caps: new Map(),
    };
    const result = await service.publish(
      record.id,
      pino({ level: 'silent' }),
      auditSourceOf(actor, null, null),
      actor,
      '192.0.2.1',
    );
    expect(result.ok).toBe(false);
    expect(result.ok ? null : result.error.details?.[0]).toMatchObject({
      code: 'invalid_param_type',
      path: 'nodes.0.params.source',
      message: 'the draft changed while it was checked; publish again',
    });
    expect(codeCheck).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  } finally {
    await db.destroy();
  }
});

it('REQ-571: a new workflow gets the default redaction only when it has no block of its own', async () => {
  const db = createDb(new Pool());
  try {
    const repositories = createRepositories(db);
    vi.spyOn(repositories.workflows, 'get').mockResolvedValue(null);
    vi.spyOn(repositories.audit, 'append').mockResolvedValue();
    const created = vi.spyOn(repositories.workflows, 'create').mockImplementation((definition) =>
      Promise.resolve({
        kind: 'created',
        workflow: {
          id: definition.id,
          name: definition.name,
          description: null,
          status: 'draft',
          definition,
          createdAt: new Date(0),
          updatedAt: new Date(0),
          publishedAt: null,
          publishedVersion: null,
        },
      }),
    );
    const base = {
      id: 'wf_new',
      name: 'New',
      trigger: { type: 'manual' },
      entry: 'say',
      limits: { max_steps: 5 },
      nodes: [
        {
          id: 'say',
          type: 'notify',
          params: { channel: 'chat', to: '#x', message: 'hi' },
          next: null,
        },
      ],
    };
    const service = (defaultRedaction?: { patterns: string[] }) =>
      createWorkflowService({
        uow: { transaction: (fn) => fn(repositories) },
        workspaceId: DEFAULT_WORKSPACE_ID,
        catalog: loadCatalog(catalogJson),
        pageKey: () => null,
        ...(defaultRedaction === undefined ? {} : { defaultRedaction }),
      });
    const log = pino({ level: 'silent' });
    const source = auditSourceOf(undefined, null, null);
    const prod = service({ patterns: ['email', 'phone', 'card'] });
    await prod.create(base, log, source);
    await prod.create({ ...base, redaction: {} }, log, source);
    await service().create(base, log, source);
    expect(created.mock.calls.map(([d]) => d.redaction)).toEqual([
      { patterns: ['email', 'phone', 'card'] },
      {},
      undefined,
    ]);
  } finally {
    vi.restoreAllMocks();
  }
});

it('REQ-497: when the pre-publish read fails, code steps are refused as unchecked, not as broken code', async () => {
  const db = createDb(new Pool());
  try {
    const now = new Date(0);
    const record: WorkflowRecord = {
      id: 'wf_code_unread',
      name: 'Unread',
      description: null,
      status: 'draft',
      definition: {
        id: 'wf_code_unread',
        name: 'Unread',
        trigger: { type: 'manual' },
        entry: 'calc',
        limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
        nodes: [
          {
            id: 'calc',
            type: 'code',
            params: {
              language: 'javascript',
              source: 'return { ok: true };',
              input: {},
              output_schema: { type: 'object' },
            },
            next: null,
          },
        ],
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
    const codeCheck = vi.fn(() => Promise.resolve(null));
    const catalogs = loadCatalogs(catalogJson, { extension: true });
    let calls = 0;
    const service = createWorkflowService({
      uow: {
        transaction: (fn) => {
          calls += 1;
          // Only the pre-publish read fails; publish's own transaction runs.
          return calls === 1 ? Promise.reject(new Error('connection reset')) : fn(repositories);
        },
      },
      workspaceId: DEFAULT_WORKSPACE_ID,
      catalog: catalogs.pack,
      extension: catalogs.extension,
      codeCheck,
      pageKey: () => null,
    });
    const actor: Actor = {
      kind: 'session',
      sessionId: 'ses_test',
      userId: 'usr_test',
      workspaceId: DEFAULT_WORKSPACE_ID,
      role: 'admin',
      grants: new Map(),
      caps: new Map(),
    };
    const log = pino({ level: 'silent' });
    const warn = vi.spyOn(log, 'warn');
    const result = await service.publish(
      record.id,
      log,
      auditSourceOf(actor, null, null),
      actor,
      '192.0.2.1',
    );
    expect(result.ok ? null : result.error.details?.[0]).toMatchObject({
      code: 'invalid_param_type',
      path: 'nodes.0.params.source',
      message:
        'the code check could not read the workflow, so this source was not compiled; try again',
    });
    expect(warn).toHaveBeenCalledWith(
      expect.anything(),
      'publish checks could not read the workflow',
    );
    expect(codeCheck).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  } finally {
    await db.destroy();
  }
});

it('REQ-451: a handler binding to a workflow in a project that caps the editor is refused', async () => {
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
      role: 'editor',
      grants: new Map(),
      caps: new Map([['wf_handler', 'viewer']]),
    };
    const result = await service.publish(
      record.id,
      pino({ level: 'silent' }),
      auditSourceOf(actor, null, null),
      actor,
      '192.0.2.1',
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

it('REQ-470: publish checks MCP connections without the code check, and refuses when it could not read the draft', async () => {
  const db = createDb(new Pool());
  try {
    const now = new Date(0);
    const record: WorkflowRecord = {
      id: 'wf_mcp_publish',
      name: 'MCP',
      description: null,
      status: 'draft',
      definition: {
        id: 'wf_mcp_publish',
        name: 'MCP',
        trigger: { type: 'manual' },
        entry: 'agent',
        limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
        nodes: [
          {
            id: 'agent',
            type: 'agent',
            params: {
              prompt: 'Triage',
              output_schema: { type: 'object', properties: { done: { type: 'boolean' } } },
              tools: {
                search: {
                  description: 'Searches issues.',
                  input_schema: {
                    type: 'object',
                    properties: { query: { type: 'string' } },
                    additionalProperties: false,
                  },
                  mcp: { connection: 'TRACKER', tool: 'search_issues' },
                },
              },
            },
            next: null,
          },
        ],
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
    // The extension catalog without a code check, as an api whose catalog has no code step runs.
    const catalogs = loadCatalogs(catalogJson, { extension: true });
    const mcpConnections = vi.fn(() => Promise.resolve({ TRACKER: null }));
    const actor: Actor = {
      kind: 'session',
      sessionId: 'ses_test',
      userId: 'usr_test',
      workspaceId: DEFAULT_WORKSPACE_ID,
      role: 'admin',
      grants: new Map(),
      caps: new Map(),
    };
    const log = pino({ level: 'silent' });
    const publishWith = (failFirstRead: boolean) => {
      let calls = 0;
      const service = createWorkflowService({
        uow: {
          transaction: (fn) => {
            calls += 1;
            return failFirstRead && calls === 1
              ? Promise.reject(new Error('connection reset'))
              : fn(repositories);
          },
        },
        workspaceId: DEFAULT_WORKSPACE_ID,
        catalog: catalogs.pack,
        extension: catalogs.extension,
        agentNode: true,
        mcpConnections,
        pageKey: () => null,
      });
      return service.publish(record.id, log, auditSourceOf(actor, null, null), actor, '192.0.2.1');
    };
    const missing = await publishWith(false);
    expect(mcpConnections).toHaveBeenCalledExactlyOnceWith(['TRACKER']);
    expect(missing.ok ? null : missing.error.details?.[0]).toMatchObject({
      code: 'invalid_connection_ref',
      path: 'nodes.0.params.tools.search.mcp.connection',
      message: 'connection TRACKER is missing or disabled',
    });
    const unread = await publishWith(true);
    expect(unread.ok ? null : unread.error.details?.[0]).toMatchObject({
      code: 'invalid_connection_ref',
      message: 'publish could not read the workflow to check its MCP connections; try again',
    });
    expect(mcpConnections).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
  } finally {
    await db.destroy();
  }
});
