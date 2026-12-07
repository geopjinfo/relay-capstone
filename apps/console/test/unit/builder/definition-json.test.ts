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
});
