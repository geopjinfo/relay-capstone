import { describe, expect, it } from 'vitest';
import { lintDefinition, parseDefinition } from '@relay/engine';
import { numericProblem } from '../../../apps/console/src/builder/condition-model.js';
import { readFileSync } from 'node:fs';
import { WorkflowDefinition } from '@relay/contract';

// Small deterministic PRNG, so a failure names a seed that reproduces it.
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1_664_525 + 1_013_904_223) >>> 0;
    return s / 2 ** 32;
  };
}

function seed(id: string): WorkflowDefinition {
  const raw: unknown = JSON.parse(
    readFileSync(new URL('../../../pack/data/seed_workflows.json', import.meta.url), 'utf8'),
  );
  const list: unknown = Array.isArray(raw) ? raw : Reflect.get(Object(raw), 'workflows');
  const found: unknown = Array.isArray(list)
    ? list.find((w) => Reflect.get(Object(w), 'id') === id)
    : undefined;
  const parsed = parseDefinition(Reflect.get(Object(found), 'definition') ?? found);
  if (!parsed.ok) throw new Error(`${id} does not parse`);
  // The console works on the contract's shape of the same definition.
  return WorkflowDefinition.parse(JSON.parse(JSON.stringify(parsed.definition)));
}

const triage = seed('wf_support_triage');
const ALPHABET = ['0', '1', '9', '.', '-', '+', 'e', 'E', 'x', ' ', '{', '}', 'a'];

/** The triage seed with the route condition comparing `value` on one side against 5. */
function routed(
  base: WorkflowDefinition,
  side: 'left' | 'right',
  value: string,
): WorkflowDefinition {
  const params =
    side === 'right'
      ? { left: '5', op: 'greater_than', right: value }
      : { left: value, op: 'less_than', right: '5' };
  return { ...base, nodes: base.nodes.map((n) => (n.id === 'route' ? { ...n, params } : n)) };
}

/** Whether publish lint says that side of the route condition can't be a number. */
function lintSays(def: WorkflowDefinition, side: 'left' | 'right'): boolean {
  const parsed = parseDefinition(def);
  if (!parsed.ok) throw new Error('triage with a new condition does not parse');
  return lintDefinition(parsed.definition).some(
    (f) => f.code === 'condition_not_numeric' && f.path.endsWith(`.params.${side}`),
  );
}

describe('Condition builder numeric warning against publish lint (REQ-320)', () => {
  it('REQ-320: literal sides and AI answer sides are warned about exactly when lint warns', () => {
    const r = rng(7);
    const sides = [
      '',
      '1e400',
      '0x1f',
      '.5',
      '5.',
      ' 12 ',
      '{{',
      '{{nodes.classify.output.category}}',
      '{{nodes.classify.output.summary}}',
      ' {{ nodes.classify.output.priority }} ',
      ...Array.from({ length: 600 }, () =>
        Array.from(
          { length: 1 + Math.floor(r() * 6) },
          () => ALPHABET[Math.floor(r() * ALPHABET.length)],
        ).join(''),
      ),
    ];
    let warned = 0;
    for (const side of sides) {
      const ours = aiWarn(triage, side);
      expect(ours, JSON.stringify(side)).toBe(lintSays(routed(triage, 'right', side), 'right'));
      if (ours) warned++;
    }
    expect(warned).toBeGreaterThan(100);
    expect(sides.length - warned).toBeGreaterThan(50);
  });

  it('REQ-320: an AI answer of any enum size or value type is judged as lint judges it, on both sides', () => {
    const words = Array.from({ length: 101 }, (_, i) => `w${String(i)}`);
    const enums: unknown[][] = [
      [],
      [null],
      [true, false],
      words,
      [...words, '7'],
      [3],
      ['x', 2.5],
      [' 4 '],
    ];
    for (const values of enums) {
      const withEnum: WorkflowDefinition = {
        ...triage,
        nodes: triage.nodes.map((n) =>
          n.id === 'classify'
            ? {
                ...n,
                params: {
                  ...n.params,
                  output_schema: {
                    type: 'object',
                    properties: { category: { enum: values } },
                    required: ['category'],
                    additionalProperties: false,
                  },
                },
              }
            : n,
        ),
      };
      for (const side of ['left', 'right'] as const) {
        for (const ref of [
          '{{nodes.classify.output.category}}',
          ' {{nodes.classify.output.category}} ',
        ]) {
          const def = routed(withEnum, side, ref);
          expect(
            aiWarn(def, ref),
            `${JSON.stringify(values).slice(0, 40)} ${side} ${JSON.stringify(ref)}`,
          ).toBe(lintSays(def, side));
        }
      }
    }
  });
});

/** The console reads AI choices through the catalog; with the AI entry it matches lint's rule. */
function aiWarn(def: WorkflowDefinition, side: string): boolean {
  return (
    numericProblem(
      def,
      [
        {
          type: 'ai',
          source: 'pack',
          description: null,
          side_effect: false,
          requires_approval: false,
          branches: [],
          params_schema: {},
          templatable: [],
          output_schema: null,
          output_schema_param: 'output_schema',
          ui: null,
        },
      ],
      side,
    ) !== null
  );
}
