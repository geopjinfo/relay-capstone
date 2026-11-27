import { describe, expect, it } from 'vitest';
import { parseDefinition } from '../../../src/definition/definition.js';

// An own __proto__ key, as JSON.parse makes it; an object literal would set the prototype instead.
const ownProto: unknown = JSON.parse('{"__proto__": 1}');

const minimal = {
  id: 'wf_min',
  name: 'Minimal',
  trigger: { type: 'manual' },
  entry: 'say',
  limits: { max_steps: 5 },
  nodes: [
    { id: 'say', type: 'notify', params: { channel: 'chat', to: '#x', message: 'hi' }, next: null },
  ],
};

describe('parseDefinition', () => {
  it('REQ-001: accepts the seed shape and returns it unchanged', () => {
    const result = parseDefinition(minimal);
    expect(result).toEqual({ ok: true, definition: minimal });
  });

  it('keeps params as written, including values a later step treats as data', () => {
    const raw = {
      ...minimal,
      nodes: [
        {
          id: 'say',
          type: 'http_request',
          params: {
            method: 'POST',
            url: 'http://x/{{trigger.body.id}}',
            body: { nested: ownProto },
          },
          next: null,
        },
      ],
    };
    const result = parseDefinition(raw);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.definition.nodes[0]?.params).toEqual(raw.nodes[0]?.params);
  });

  it('leaves type, trigger and reference checks to publish validation', () => {
    const raw = {
      ...minimal,
      trigger: { type: 'carrier_pigeon' },
      entry: 'nowhere',
      nodes: [{ id: 'a', type: 'teleport', params: {}, next: 'b' }],
    };
    expect(parseDefinition(raw).ok).toBe(true);
  });

  it('REQ-071: lets an unknown type, an empty ref, missing params and no nodes reach validation', () => {
    const cases = [
      { ...minimal, nodes: [{ id: 'n1', type: 'teleport', next: null }] },
      { ...minimal, nodes: [{ id: 'n1', type: 'notify', next: null }] },
      { ...minimal, nodes: [{ id: 'n1', type: '', params: {}, next: '' }] },
      { ...minimal, trigger: { type: '' }, entry: '', nodes: [] },
    ];
    for (const raw of cases) expect(parseDefinition(raw)).toEqual({ ok: true, definition: raw });
  });

  it.each([
    ['not an object', 'x', ''],
    ['missing entry', { ...minimal, entry: undefined }, 'entry'],
    ['nodes not an array', { ...minimal, nodes: {} }, 'nodes'],
    ['non-integer max_steps', { ...minimal, limits: { max_steps: 1.5 } }, 'limits.max_steps'],
    ['zero max_steps', { ...minimal, limits: { max_steps: 0 } }, 'limits.max_steps'],
    [
      'params not an object',
      { ...minimal, nodes: [{ id: 'say', type: 'notify', params: [], next: null }] },
      'nodes.0.params',
    ],
    [
      'own __proto__ param',
      {
        ...minimal,
        nodes: [{ ...minimal.nodes[0], params: ownProto }],
      },
      'nodes.0.params',
    ],
  ])('reports an issue with its path: %s', (_label, raw, path) => {
    const result = parseDefinition(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.length).toBeGreaterThan(0);
      expect(result.issues.map((i) => i.path)).toContain(path);
    }
  });

  it.each([
    ['top-level', { ...minimal, owner: 'me' }, ''],
    ['node', { ...minimal, nodes: [{ ...minimal.nodes[0], retries: 3 }] }, 'nodes.0'],
    ['limits', { ...minimal, limits: { max_steps: 5, max_cost: 1 } }, 'limits'],
    ['trigger', { ...minimal, trigger: { type: 'manual', when: 'now' } }, 'trigger'],
  ])('REQ-071: rejects an unknown %s key with its path', (_label, raw, path) => {
    const result = parseDefinition(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.map((i) => i.path)).toContain(path);
  });
});
