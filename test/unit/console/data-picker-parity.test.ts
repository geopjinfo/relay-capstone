import { describe, expect, it } from 'vitest';
import { lintDefinition, parseDefinition } from '@relay/engine';
import { availableSteps } from '../../../apps/console/src/builder/data-sources.js';

// Small deterministic PRNG, so a failure names a seed that reproduces it.
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1_664_525 + 1_013_904_223) >>> 0;
    return s / 2 ** 32;
  };
}

type Raw = Record<string, unknown>;

/** A random flow of conditions and notifies, cycles and dead ends allowed, publish-shaped. */
function randomFlow(seed: number): { raw: Raw; nodes: Raw[]; ids: string[] } {
  const r = rng(seed);
  const n = 2 + Math.floor(r() * 6);
  const ids = Array.from({ length: n }, (_, i) => `s${String(i)}`);
  const pick = (): string | null => (r() < 0.2 ? null : (ids[Math.floor(r() * n)] ?? null));
  const nodes = ids.map((id): Raw => {
    // Every step reads every step, itself included, so each pair gets a verdict from lint.
    const reads = ids.map((other) => `{{nodes.${other}.output.x}}`).join(' ');
    return r() < 0.4
      ? {
          id,
          type: 'condition',
          params: { left: reads, op: 'equals', right: 'y' },
          on_true: pick(),
          on_false: pick(),
        }
      : { id, type: 'notify', params: { channel: 'chat', to: '#x', message: reads }, next: pick() };
  });
  return {
    raw: {
      id: 'wf_parity',
      name: 'Parity',
      trigger: { type: 'manual' },
      entry: 's0',
      limits: { max_steps: 50 },
      nodes,
    },
    nodes,
    ids,
  };
}

function reachable(nodes: readonly Raw[]): Set<string> {
  const seen = new Set<string>();
  const queue = ['s0'];
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i];
    const node = nodes.find((n) => n['id'] === id);
    if (id === undefined || node === undefined || seen.has(id)) continue;
    seen.add(id);
    for (const key of ['next', 'on_true', 'on_false']) {
      const to = node[key];
      if (typeof to === 'string') queue.push(to);
    }
  }
  return seen;
}

describe('Data picker parity with publish lint (REQ-319)', () => {
  it('REQ-319: the picker offers a step, and says "some paths", exactly when publish lint agrees', () => {
    const seen = { always: 0, some_paths: 0, never: 0 };
    for (let seed = 1; seed <= 1_500; seed++) {
      const { raw, nodes, ids } = randomFlow(seed);
      const parsed = parseDefinition(raw);
      if (!parsed.ok) throw new Error(`seed ${String(seed)} does not parse`);
      const findings = lintDefinition(parsed.definition);
      for (const [index, target] of ids.entries()) {
        const at = `nodes.${String(index)}.params.`;
        const lintSays = (source: string, code: string): boolean =>
          findings.some(
            (f) =>
              f.code === code &&
              f.path.startsWith(at) &&
              f.message.startsWith(`{{nodes.${source}.output.x}}`),
          );
        // Lint says nothing about a step no run reaches; the picker offers it only the trigger.
        const reached = reachable(nodes).has(target);
        const picker = new Map(
          availableSteps(parsed.definition, target).map((s) => [s.id, s.availability]),
        );
        for (const source of ids) {
          const expected =
            !reached || lintSays(source, 'template_unresolvable')
              ? undefined
              : lintSays(source, 'template_some_paths')
                ? 'some_paths'
                : 'always';
          expect(picker.get(source), `seed ${String(seed)}: ${target} reads ${source}`).toBe(
            expected,
          );
          seen[expected ?? 'never']++;
        }
      }
    }
    // Every verdict turns up often enough for the comparison to mean something.
    expect(Math.min(seen.always, seen.some_paths, seen.never)).toBeGreaterThan(200);
  });
});
