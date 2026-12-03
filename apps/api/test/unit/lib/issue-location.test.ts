import { describe, expect, it } from 'vitest';
import { locateIssue } from '../../../src/lib/issue-location.js';

const def = { nodes: [{ id: 'classify' }, { id: 'route' }] };

describe('locateIssue', () => {
  it('REQ-312: maps a publish or lint path to its node id and field', () => {
    expect(locateIssue(def, 'nodes.0.params.output_schema')).toEqual({
      node_id: 'classify',
      field: 'output_schema',
    });
    expect(locateIssue(def, 'nodes.1.params.body.nested')).toEqual({
      node_id: 'route',
      field: 'body',
    });
    expect(locateIssue(def, 'nodes.1.on_false')).toEqual({ node_id: 'route', field: 'on_false' });
    expect(locateIssue(def, 'nodes.1')).toEqual({ node_id: 'route', field: null });
    expect(locateIssue(def, 'nodes.9.params.x')).toEqual({ node_id: null, field: 'x' });
    expect(locateIssue(def, 'trigger.secret')).toEqual({ node_id: null, field: 'secret' });
    expect(locateIssue(def, 'limits.max_steps')).toEqual({ node_id: null, field: 'max_steps' });
    expect(locateIssue(def, 'entry')).toEqual({ node_id: null, field: 'entry' });
    expect(locateIssue(def, 'trigger')).toEqual({ node_id: null, field: null });
  });
});
