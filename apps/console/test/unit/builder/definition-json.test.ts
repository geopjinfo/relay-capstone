import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@relay/contract';
import { canonicalJson, parseDefinitionJson } from '../../../src/builder/definition-json.js';

const DEF: WorkflowDefinition = {
  nodes: [{ next: null, params: { z: 1, a: { y: 2, b: 3 } }, type: 'delay', id: 'wait' }],
  limits: { max_steps: 10 },
  entry: 'wait',
  trigger: { secret: 'whsec_real', type: 'webhook' },
  name: 'Demo',
  id: 'wf_demo',
};

describe('definition JSON (REQ-324)', () => {
  it('REQ-324: canonical order is the contract’s, params sorted, the secret redacted', () => {
    const text = canonicalJson(DEF);
    expect(text).not.toContain('whsec_real');
    expect(JSON.parse(text)).toEqual({
      ...DEF,
      trigger: { type: 'webhook', secret: '[Redacted]' },
    });
    const top: unknown = JSON.parse(text);
    expect(Object.keys(top ?? {})).toEqual(['id', 'name', 'trigger', 'entry', 'limits', 'nodes']);
    expect(text).toContain(
      '"id": "wait",\n      "type": "delay",\n      "params": {\n        "a": {\n          "b": 3,\n          "y": 2',
    );
  });

  it('REQ-324: reading the text back keeps the real secret behind [Redacted]', () => {
    const back = parseDefinitionJson(canonicalJson(DEF), DEF);
    expect(back.ok && back.definition.trigger).toEqual({ type: 'webhook', secret: 'whsec_real' });
    // A new secret typed in is taken as typed.
    const typed = canonicalJson(DEF).replace('[Redacted]', 'whsec_new');
    expect(parseDefinitionJson(typed, DEF)).toMatchObject({
      ok: true,
      definition: { trigger: { secret: 'whsec_new' } },
    });
    // With no secret in the draft, the placeholder is dropped rather than saved as a value.
    const none = { ...DEF, trigger: { type: 'webhook' } };
    const parsed = parseDefinitionJson(canonicalJson(DEF), none);
    expect(parsed.ok && parsed.definition.trigger).toEqual({ type: 'webhook' });
  });

  it('REQ-324: what the canvas can’t draw is refused with a reason', () => {
    const bad = (patch: (d: Record<string, unknown>) => void): string => {
      const d: Record<string, unknown> = {
        ...DEF,
        trigger: { type: 'webhook', secret: '[Redacted]' },
      };
      patch(d);
      const r = parseDefinitionJson(JSON.stringify(d), DEF);
      return r.ok ? 'ok' : r.message;
    };
    expect(parseDefinitionJson('{', DEF).ok).toBe(false);
    expect(parseDefinitionJson('[]', DEF)).toEqual({
      ok: false,
      message: 'The definition must be a JSON object.',
    });
    expect(
      bad((d) => {
        d['entry'] = 3;
      }),
    ).toBe('"entry" must be a text value.');
    expect(
      bad((d) => {
        d['nodes'] = {};
      }),
    ).toBe('"nodes" must be a list.');
    expect(
      bad((d) => {
        d['nodes'] = [
          { id: 'a', type: 'delay' },
          { id: 'a', type: 'delay' },
        ];
      }),
    ).toBe('Two steps share the id "a".');
    expect(
      bad((d) => {
        d['nodes'] = [{ id: 'a', type: 'delay', nxt: 'b' }];
      }),
    ).toBe('Step "a" has an unknown key "nxt".');
    expect(
      bad((d) => {
        d['nodes'] = [{ id: 'a', type: 'delay', next: 4 }];
      }),
    ).toBe('Step "a" has a "next" that isn\'t a step id or null.');
    expect(
      bad((d) => {
        d['trigger'] = 'webhook';
      }),
    ).toBe('"trigger" must be an object with a "type".');
    // Anything else the api judges, as for any builder edit.
    expect(
      bad((d) => {
        d['entry'] = 'missing';
      }),
    ).toBe('ok');
  });

  it('REQ-324: credential headers show redacted and keep the draft’s value', () => {
    const withHeaders: WorkflowDefinition = {
      ...DEF,
      nodes: [
        {
          id: 'call',
          type: 'http_request',
          params: { headers: { Authorization: 'Bearer real', Accept: 'json' } },
          next: null,
        },
      ],
      entry: 'call',
    };
    const text = canonicalJson(withHeaders);
    expect(text).not.toContain('Bearer real');
    expect(text).toContain('"Authorization": "[Redacted]"');
    const back = parseDefinitionJson(text, withHeaders);
    expect(back.ok && back.definition.nodes[0]?.params).toEqual({
      headers: { Authorization: 'Bearer real', Accept: 'json' },
    });
    // A step that didn't have the header gets it empty, never the placeholder as a value.
    const renamed = parseDefinitionJson(
      text.replace('"id": "call"', '"id": "other"').replace('"entry": "call"', '"entry": "other"'),
      withHeaders,
    );
    expect(renamed.ok && renamed.definition.nodes[0]?.params).toEqual({
      headers: { Authorization: '', Accept: 'json' },
    });
  });

  it('REQ-324: the id stays the draft’s, and deep, big or unknown input is refused', () => {
    const text = canonicalJson(DEF);
    expect(parseDefinitionJson(text.replace('"wf_demo"', '"wf_other"'), DEF)).toEqual({
      ok: false,
      message: 'The id must stay "wf_demo". Copy steps, not whole workflows.',
    });
    let deep = '1';
    for (let i = 0; i < 100; i += 1) deep = `{"x":${deep}}`;
    expect(parseDefinitionJson(text.replace('"z": 1', `"z": ${deep}`), DEF)).toEqual({
      ok: false,
      message: 'The JSON nests more than 64 levels deep.',
    });
    expect(parseDefinitionJson(' '.repeat(1024 * 1024 + 1), DEF).ok).toBe(false);
    expect(parseDefinitionJson(text.replace('{', '{"__proto__": {"x": 1},'), DEF)).toEqual({
      ok: false,
      message: 'The definition has an unknown key "__proto__".',
    });
  });
});
