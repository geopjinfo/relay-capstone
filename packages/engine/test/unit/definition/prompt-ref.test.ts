import { describe, expect, it } from 'vitest';
import {
  definitionPromptHashes,
  isPromptRef,
  resolvePromptRefs,
  type WorkflowDefinition,
} from '../../../src/index.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function def(nodes: WorkflowDefinition['nodes']): WorkflowDefinition {
  return {
    id: 'wf_prompts',
    name: 'Prompts',
    trigger: { type: 'manual' },
    entry: nodes[0]?.id ?? 'a',
    limits: { max_steps: 10 },
    nodes,
  };
}

const ai = (id: string, prompt: unknown) => ({
  id,
  type: 'ai',
  params: { prompt, output_schema: { type: 'object' } },
});

describe('prompt references (REQ-282)', () => {
  it('REQ-282: a reference is exactly one $prompt key holding a lowercase sha256', () => {
    expect(isPromptRef({ $prompt: HASH_A })).toBe(true);
    expect(isPromptRef({ $prompt: HASH_A.toUpperCase() })).toBe(false);
    expect(isPromptRef({ $prompt: 'abc' })).toBe(false);
    expect(isPromptRef({ $prompt: HASH_A, extra: 1 })).toBe(false);
    expect(isPromptRef('plain text')).toBe(false);
  });

  it('REQ-282: lists the hashes ai and agent prompts name, sorted and once each', () => {
    const d = def([
      ai('a', { $prompt: HASH_B }),
      { id: 'b', type: 'agent', params: { prompt: { $prompt: HASH_A } } },
      ai('c', { $prompt: HASH_B }),
      ai('d', 'inline'),
      // Only an ai or agent prompt resolves; elsewhere it stays data for the catalog to judge.
      { id: 'e', type: 'http_request', params: { body: { $prompt: HASH_A } } },
    ]);
    expect(definitionPromptHashes(d)).toEqual([HASH_A, HASH_B]);
  });

  it('REQ-282: freezes each referenced prompt as its text and leaves inline prompts alone', () => {
    const d = def([ai('a', { $prompt: HASH_A }), ai('b', 'inline {{trigger.body.x}}')]);
    const res = resolvePromptRefs(d, new Map([[HASH_A, 'Classify {{trigger.body.text}}']]));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.definition.nodes[0]?.params?.['prompt']).toBe('Classify {{trigger.body.text}}');
    expect(res.definition.nodes[1]?.params?.['prompt']).toBe('inline {{trigger.body.x}}');
    expect(res.definition.nodes[0]?.params?.['output_schema']).toEqual({ type: 'object' });
    // The draft it came from is not changed.
    expect(d.nodes[0]?.params?.['prompt']).toEqual({ $prompt: HASH_A });
  });

  it('REQ-282: a definition with no references comes back as the same object', () => {
    const d = def([ai('a', 'inline')]);
    const res = resolvePromptRefs(d, new Map());
    expect(res).toEqual({ ok: true, definition: d });
    if (res.ok) expect(res.definition).toBe(d);
  });

  it('REQ-282: refuses an unknown hash and a malformed reference, naming the path', () => {
    const d = def([ai('a', { $prompt: HASH_B }), ai('b', { $prompt: 'nope' })]);
    const res = resolvePromptRefs(d, new Map([[HASH_A, 'x']]));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.problems.map((p) => p.path)).toEqual([
      'nodes.0.params.prompt',
      'nodes.1.params.prompt',
    ]);
    expect(res.problems[0]?.message).toContain(HASH_B);
    expect(res.problems[1]?.message).toContain('$prompt');
  });
});
