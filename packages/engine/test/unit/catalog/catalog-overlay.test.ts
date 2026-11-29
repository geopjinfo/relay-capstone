import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { NODE_TYPES } from '../../../src/catalog/catalog.js';
import { EXTENSION_CATALOG_FILE } from '../../../src/catalog/extension-catalog.js';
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

  it('REQ-207: with the extension off, only the pack catalog loads, exactly as loadCatalog reads it', () => {
    const pack = readPackJson('node_catalog.json');
    const off = loadCatalogs(pack, { extension: false });
    expect(off.extension).toBeNull();
    expect(off.pack.nodeTypes).toEqual(loadCatalog(pack).nodeTypes);
    expect(off.pack.triggerTypes).toEqual(loadCatalog(pack).triggerTypes);
    for (const t of NODE_TYPES) expect(off.pack.node(t)).toEqual(loadCatalog(pack).node(t));
  });

  it('REQ-207: with the extension on, the pack catalog is unchanged and the extension sits beside it', () => {
    const pack = readPackJson('node_catalog.json');
    const on = loadCatalogs(pack, { extension: true });
    const off = loadCatalogs(pack, { extension: false });
    expect(on.pack.nodeTypes).toEqual(off.pack.nodeTypes);
    for (const t of NODE_TYPES) expect(on.pack.node(t)).toEqual(off.pack.node(t));
    // No extension node has an executor yet (REQ-284 adds the first), so the shipped overlay is empty.
    expect(EXTENSION_CATALOG_FILE).toEqual({ triggers: [], nodes: [] });
    expect(on.extension).not.toBeNull();
    expect(on.extension?.nodeTypes).toEqual([]);
    expect(on.extension?.triggerTypes).toEqual([]);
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
      /extension catalog: /,
    );
  });
});
