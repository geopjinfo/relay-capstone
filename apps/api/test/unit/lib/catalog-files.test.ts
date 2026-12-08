import { describe, expect, it } from 'vitest';
import { resolveProfile } from '@relay/contract';
import { EXTENSION_CATALOG_FILE } from '@relay/engine';
import { catalogFilesFor, omittedNodeTypes } from '../../../src/lib/catalog-files.js';

describe('catalogFilesFor', () => {
  it('REQ-222: serves the extension file only when the validator loaded it', () => {
    const pack = { triggers: [], nodes: [] };
    expect(catalogFilesFor(pack, false)).toEqual({ pack, extension: null });
    expect(catalogFilesFor(pack, true)).toEqual({ pack, extension: EXTENSION_CATALOG_FILE });
    expect(() => catalogFilesFor([], false)).toThrow('not a JSON object');
  });
});

describe('omittedNodeTypes', () => {
  const flagsOf = (env: Record<string, string>) => {
    const r = resolveProfile(
      { RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true', ...env },
      'api',
    );
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    return r.flags;
  };
  const nodeTypes = (files: ReturnType<typeof catalogFilesFor>): unknown[] => {
    const nodes = files.extension?.['nodes'];
    return Array.isArray(nodes)
      ? nodes.map((n: unknown) =>
          typeof n === 'object' && n !== null && 'type' in n ? n.type : null,
        )
      : [];
  };

  it('REQ-487: the api leaves slack_message out of its catalog while RELAY_CONNECTIONS is off', () => {
    const off = omittedNodeTypes(flagsOf({}));
    expect(off).toContain('slack_message');
    expect(off).toContain('sheets_append_row');
    expect(nodeTypes(catalogFilesFor({}, true, off))).not.toContain('sheets_append_row');
    expect(off).toContain('airtable_create_record');
    expect(nodeTypes(catalogFilesFor({}, true, off))).not.toContain('slack_message');
    const on = omittedNodeTypes(flagsOf({ RELAY_CONNECTIONS: 'true' }));
    expect(on).not.toContain('slack_message');
    expect(nodeTypes(catalogFilesFor({}, true, on))).toContain('slack_message');
  });

  it('REQ-285: the api lists call_workflow only with RELAY_SUBWORKFLOWS, which runs the child-run router', () => {
    const off = omittedNodeTypes(flagsOf({}));
    expect(off).toContain('call_workflow');
    expect(nodeTypes(catalogFilesFor({}, true, off))).not.toContain('call_workflow');
    const on = omittedNodeTypes(flagsOf({ RELAY_SUBWORKFLOWS: 'true' }));
    expect(on).not.toContain('call_workflow');
    expect(nodeTypes(catalogFilesFor({}, true, on))).toContain('call_workflow');
  });
});

describe('omittedNodeTypes for Airtable', () => {
  it('REQ-473: the api leaves airtable_create_record out of its catalog while RELAY_CONNECTIONS is off', () => {
    const flags = (env: Record<string, string>) => {
      const r = resolveProfile(
        { RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true', ...env },
        'api',
      );
      if (!r.ok) throw new Error(JSON.stringify(r.issues));
      return r.flags;
    };
    expect(omittedNodeTypes(flags({}))).toContain('airtable_create_record');
    expect(omittedNodeTypes(flags({ RELAY_CONNECTIONS: 'true' }))).not.toContain(
      'airtable_create_record',
    );
  });
});

describe('omittedNodeTypes for Notion', () => {
  it('REQ-473: the api leaves notion_create_page out of its catalog while RELAY_CONNECTIONS is off', () => {
    const flags = (env: Record<string, string>) => {
      const r = resolveProfile(
        { RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true', ...env },
        'api',
      );
      if (!r.ok) throw new Error(JSON.stringify(r.issues));
      return r.flags;
    };
    expect(omittedNodeTypes(flags({}))).toContain('notion_create_page');
    expect(omittedNodeTypes(flags({ RELAY_CONNECTIONS: 'true' }))).not.toContain(
      'notion_create_page',
    );
  });
});

describe('omittedNodeTypes for Airtable find and update', () => {
  it('REQ-473: the api leaves the Airtable find and update steps out while RELAY_CONNECTIONS is off', () => {
    const r = resolveProfile({ RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true' }, 'api');
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    expect(omittedNodeTypes(r.flags)).toEqual(
      expect.arrayContaining(['airtable_find_records', 'airtable_update_record']),
    );
  });
});

describe('omittedNodeTypes for Notion query and update', () => {
  it('REQ-473: the api leaves the Notion query and update steps out while RELAY_CONNECTIONS is off', () => {
    const r = resolveProfile({ RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true' }, 'api');
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    expect(omittedNodeTypes(r.flags)).toEqual(
      expect.arrayContaining(['notion_query_pages', 'notion_update_page']),
    );
  });
});

describe('omittedNodeTypes for Sheets find and update', () => {
  it('REQ-473: the api leaves the Sheets find and update steps out while RELAY_CONNECTIONS is off', () => {
    const r = resolveProfile({ RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true' }, 'api');
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    expect(omittedNodeTypes(r.flags)).toEqual(
      expect.arrayContaining(['sheets_find_rows', 'sheets_update_row']),
    );
  });
});

describe('omittedNodeTypes for retrieve', () => {
  it('REQ-475: the api leaves retrieve out unless RELAY_KNOWLEDGE_BASE is on', () => {
    const flagsOf = (env: Record<string, string>) => {
      const r = resolveProfile(
        { RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true', ...env },
        'api',
      );
      if (!r.ok) throw new Error(JSON.stringify(r.issues));
      return r.flags;
    };
    expect(omittedNodeTypes(flagsOf({}))).toContain('retrieve');
    expect(omittedNodeTypes(flagsOf({ RELAY_KNOWLEDGE_BASE: 'true' }))).not.toContain('retrieve');
  });
});
