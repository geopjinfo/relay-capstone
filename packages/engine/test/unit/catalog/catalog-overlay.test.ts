import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  NODE_TYPES,
  PACK_TRIGGER_TYPES,
  type Catalog,
  type NodeSpec,
  type TriggerSpec,
} from '../../../src/catalog/catalog.js';
import { EXTENSION_CATALOG_FILE } from '../../../src/catalog/extension-catalog.js';
import { CALL_OPERATION_METHODS } from '../../../src/executors/call-operation.js';
import {
  loadCatalog,
  loadCatalogs,
  loadExtensionCatalog,
} from '../../../src/catalog/load-catalog.js';
import { DomainError } from '../../../src/errors.js';
import { readPackJson } from '../../support/pack-data.js';

// The pack's node_catalog.json as shipped. The overlay never edits it, so its hash never moves.
const PACK_CATALOG_SHA256 = 'f3207f09be62e0b5c99ad021933dd21b6065186bc583bdc010a23c555417f869';

const waitNode = {
  type: 'wait_event',
  side_effect: false,
  requires_approval: false,
  params: { event: { type: 'string', required: true, templatable: true } },
};
const types = { nodes: ['wait_event'], triggers: [] };

/** What a spec says, in the file's own terms, so the pack is checked against its file, not the loader. */
const nodeView = (n: NodeSpec) => ({
  side_effect: n.sideEffect,
  requires_approval: n.requiresApproval,
  params: Object.fromEntries([...n.params.values()].map((p) => [p.name, [p.type, p.required]])),
  branches: [...n.branches],
});
const triggerView = (t: TriggerSpec) => ({
  config: Object.fromEntries([...t.config.values()].map((p) => [p.name, [p.type, p.required]])),
});

function packSpecs(c: Catalog) {
  return {
    nodes: Object.fromEntries(c.nodeTypes.map((t) => [t, nodeView(c.node(t))])),
    triggers: Object.fromEntries(c.triggerTypes.map((t) => [t, triggerView(c.trigger(t))])),
  };
}

const fileParam = z.object({ type: z.string(), required: z.boolean() });
type FileParam = z.infer<typeof fileParam>;
const fileShape = z.object({
  nodes: z.array(
    z.object({
      type: z.string(),
      side_effect: z.boolean(),
      requires_approval: z.boolean(),
      params: z.record(z.string(), fileParam),
      branches: z.array(z.string()).optional(),
    }),
  ),
  triggers: z.array(z.object({ type: z.string(), config: z.record(z.string(), fileParam) })),
});
const params = (ps: Record<string, FileParam>) =>
  Object.fromEntries(Object.entries(ps).map(([k, p]) => [k, [p.type, p.required]]));

function fileSpecs(raw: unknown) {
  const f = fileShape.parse(raw);
  return {
    nodes: Object.fromEntries(
      f.nodes.map((n) => [
        n.type,
        {
          side_effect: n.side_effect,
          requires_approval: n.requires_approval,
          params: params(n.params),
          branches: n.branches ?? [],
        },
      ]),
    ),
    triggers: Object.fromEntries(f.triggers.map((t) => [t.type, { config: params(t.config) }])),
  };
}

function expectInvalid(fn: () => unknown, message: RegExp): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(DomainError);
  expect(caught).toMatchObject({ code: 'catalog_invalid' });
  expect(String(caught)).toMatch(message);
}

describe('catalog overlay', () => {
  it('REQ-207: the pack catalog file stays byte-identical', () => {
    const bytes = readFileSync(
      new URL('../../../../../pack/data/node_catalog.json', import.meta.url),
    );
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(PACK_CATALOG_SHA256);
  });

  it('REQ-207: with the extension off, only the pack catalog loads, every spec as the file states it', () => {
    const raw = readPackJson('node_catalog.json');
    const off = loadCatalogs(raw, { extension: false });
    expect(off.extension).toBeNull();
    expect(packSpecs(off.pack)).toEqual(fileSpecs(raw));
  });

  it('REQ-207: with the extension on, every pack node and trigger spec is the same as with it off', () => {
    const raw = readPackJson('node_catalog.json');
    const on = loadCatalogs(raw, {
      extension: true,
      extensionFile: { triggers: [], nodes: [waitNode] },
      extensionTypes: types,
    });
    expect(packSpecs(on.pack)).toEqual(fileSpecs(raw));
    for (const t of NODE_TYPES) expect(on.pack.node(t)).toEqual(loadCatalog(raw).node(t));
    for (const t of PACK_TRIGGER_TYPES)
      expect(on.pack.trigger(t)).toEqual(loadCatalog(raw).trigger(t));
    expect(on.pack.nodeTypes).not.toContain('wait_event');
    expect(on.extension?.nodeTypes).toEqual(['wait_event']);
  });

  it('REQ-207: the shipped extension catalog holds the code (REQ-497), match_input (REQ-623) wait_event (REQ-284) and send_email (REQ-626) nodes and loads', () => {
    expect(EXTENSION_CATALOG_FILE.triggers).toEqual([]);
    const on = loadCatalogs(readPackJson('node_catalog.json'), { extension: true });
    expect(on.extension?.nodeTypes).toEqual([
      'code',
      'match_input',
      'wait_event',
      'send_email',
      'agent',
      'call_operation',
      'slack_message',
      'sheets_append_row',
      'airtable_create_record',
      'notion_create_page',
      'airtable_find_records',
      'airtable_update_record',
      'notion_query_pages',
      'notion_update_page',
      'call_workflow',
      'sheets_find_rows',
      'sheets_update_row',
      'retrieve',
    ]);
    expect(on.extension?.triggerTypes).toEqual([]);
    // REQ-626: send_email is a side effect, so its steps carry an idempotency key.
    const email = on.extension?.node('send_email');
    expect(email?.sideEffect).toBe(true);
    expect(email?.requiresApproval).toBe(false);
    expect(email?.requiredParams).toEqual(['to', 'subject', 'text']);
    // REQ-463: html and attachments are templatable too.
    expect(email?.templatableParams).toEqual([
      'to',
      'subject',
      'text',
      'html',
      'attachments',
      'reply_to',
    ]);
    expect(on.pack.nodeTypes).not.toContain('send_email');
  });

  it('REQ-494: call_operation pins its integration, version, operation and method, and templates only the four value groups', () => {
    const on = loadCatalogs(readPackJson('node_catalog.json'), { extension: true });
    const call = on.extension?.node('call_operation');
    expect(call?.sideEffect).toBe(true);
    expect(call?.requiredParams).toEqual(['integration', 'version', 'operation', 'method']);
    expect(call?.templatableParams).toEqual(['path', 'query', 'header', 'body']);
    expect(call?.params.get('method')?.enum).toEqual([...CALL_OPERATION_METHODS]);
    expect(on.pack.nodeTypes).not.toContain('call_operation');
  });

  it('REQ-494: an app can load the extension catalog without call_operation, as if it were unknown', () => {
    const loaded = loadCatalogs(readPackJson('node_catalog.json'), {
      extension: true,
      omitNodeTypes: ['call_operation'],
    });
    expect(loaded.extension?.nodeTypes).toEqual([
      'code',
      'match_input',
      'wait_event',
      'send_email',
      'agent',
      'slack_message',
      'sheets_append_row',
      'airtable_create_record',
      'notion_create_page',
      'airtable_find_records',
      'airtable_update_record',
      'notion_query_pages',
      'notion_update_page',
      'call_workflow',
      'sheets_find_rows',
      'sheets_update_row',
      'retrieve',
    ]);
    expect(loaded.extension?.has('call_operation')).toBe(false);
  });

  it('REQ-207: with the extension off, a broken extension file is never read', () => {
    const off = loadCatalogs(readPackJson('node_catalog.json'), {
      extension: false,
      extensionFile: { nodes: 'not a list' },
    });
    expect(off.extension).toBeNull();
    expectInvalid(
      () =>
        loadCatalogs(readPackJson('node_catalog.json'), {
          extension: true,
          extensionFile: { nodes: 'not a list' },
        }),
      /extension catalog: triggers: /,
    );
  });

  it('REQ-207: an extension node with an executor loads as a typed lookup', () => {
    const ext = loadExtensionCatalog({ triggers: [], nodes: [waitNode] }, types);
    expect(ext.nodeTypes).toEqual(['wait_event']);
    expect(ext.node('wait_event')).toMatchObject({
      type: 'wait_event',
      sideEffect: false,
      requiresApproval: false,
      requiredParams: ['event'],
      templatableParams: ['event'],
      branches: [],
    });
    expect(ext.has('wait_event')).toBe(true);
    expect(ext.has('http_request')).toBe(false);
    expect(Object.isFrozen(ext)).toBe(true);
  });

  it('REQ-207: an extension trigger loads too, and a type the extension lacks is unreachable', () => {
    const ext = loadExtensionCatalog(
      {
        triggers: [{ type: 'email', config: { address: { type: 'string', required: true } } }],
        nodes: [],
      },
      { nodes: [], triggers: ['email'] },
    );
    expect(ext.triggerTypes).toEqual(['email']);
    expect(ext.trigger('email')).toMatchObject({ type: 'email', requiredConfig: ['address'] });
    expect(ext.has('email')).toBe(true);
    expect(() => ext.node('email')).toThrow(/catalog has no extension node type email/);
    expect(() => ext.trigger('wait_event')).toThrow(
      expect.objectContaining({ code: 'unreachable' }),
    );
  });

  it('REQ-207: an extension can never redefine a pack node or trigger type', () => {
    const http = { ...waitNode, type: 'http_request' };
    expectInvalid(
      () =>
        loadExtensionCatalog(
          { triggers: [], nodes: [http] },
          { nodes: ['http_request'], triggers: [] },
        ),
      /extension catalog: http_request is a pack node type/,
    );
    expectInvalid(
      () =>
        loadExtensionCatalog(
          { triggers: [{ type: 'webhook', config: {} }], nodes: [] },
          { nodes: [], triggers: ['webhook'] },
        ),
      /extension catalog: webhook is a pack trigger type/,
    );
    // Across kinds as well: an extension node can't take a pack trigger's name.
    expectInvalid(
      () =>
        loadExtensionCatalog(
          { triggers: [], nodes: [{ ...waitNode, type: 'webhook' }] },
          { nodes: ['webhook'], triggers: [] },
        ),
      /extension catalog: webhook is a pack trigger type/,
    );
  });

  it('REQ-207: an extension type with no executor, a duplicate, or a missing one stops startup', () => {
    expectInvalid(
      () => loadExtensionCatalog({ triggers: [], nodes: [waitNode] }, { nodes: [], triggers: [] }),
      /extension catalog: unknown node type wait_event/,
    );
    expectInvalid(
      () => loadExtensionCatalog({ triggers: [], nodes: [waitNode, waitNode] }, types),
      /extension catalog: duplicate node type wait_event/,
    );
    expectInvalid(
      () => loadExtensionCatalog({ triggers: [], nodes: [] }, types),
      /extension catalog: missing node type wait_event/,
    );
    expectInvalid(
      () => loadExtensionCatalog({ nodes: [{ type: 'wait_event' }] }, types),
      /extension catalog: triggers: Invalid input: expected array.*nodes\.0\.side_effect: /,
    );
  });
});
