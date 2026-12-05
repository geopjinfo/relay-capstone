import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { loadCatalog, lintDefinition, parseDefinition } from '@relay/engine';
import { WorkflowDefinition } from '@relay/contract';
import {
  missingFor,
  type ApprovalCatalog,
} from '../../../apps/console/src/builder/approval-context.js';

// Small deterministic PRNG, so a failure names a seed that reproduces it.
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1_664_525 + 1_013_904_223) >>> 0;
    return s / 2 ** 32;
  };
}

const packCatalog: unknown = JSON.parse(
  readFileSync(new URL('../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
);
const engineCatalog = loadCatalog(packCatalog);

// The console's view of the same catalog, as `GET /catalog` derives it (REQ-311).
const consoleCatalog: ApprovalCatalog = engineCatalog.nodeTypes.map((type) => {
  const spec = engineCatalog.node(type);
  return {
    type,
    requires_approval: spec.requiresApproval,
    templatable: [...spec.templatableParams],
  };
});

const REFS = [
  '{{trigger.body.order_id}}',
  '{{ trigger.body.order_id }}',
  '{{trigger.body.amount}}',
  '{{nodes.n0.output.order_id}}',
  '{{nodes.n1.output.reference_id}}',
];

function pick<T>(r: () => number, list: readonly T[]): T {
  const item = list[Math.floor(r() * list.length)];
  if (item === undefined) throw new Error('empty list');
  return item;
}

function randomFlow(r: () => number): unknown {
  const size = 2 + Math.floor(r() * 7);
  const ids = Array.from({ length: size }, (_, i) => `n${String(i)}`);
  const target = (): string | null => (r() < 0.2 ? null : pick(r, ids));
  const text = (): string =>
    Array.from({ length: Math.floor(r() * 3) }, () => (r() < 0.6 ? pick(r, REFS) : 'note')).join(
      ' ',
    );
  const nodes = ids.map((id) => {
    const kind = pick(r, [
      'approval',
      'approval',
      'order_action',
      'order_action',
      'notify',
      'condition',
    ]);
    switch (kind) {
      case 'approval':
        return { id, type: 'approval', params: { message: text() || 'Approve?' }, next: target() };
      case 'order_action':
        return {
          id,
          type: 'order_action',
          params: { action: 'refund', order_id: r() < 0.2 ? 'ord_1' : pick(r, REFS) },
          next: target(),
        };
      case 'notify':
        return {
          id,
          type: 'notify',
          params: { channel: 'chat', to: '#x', message: text() || 'hi' },
          next: target(),
        };
      default:
        return {
          id,
          type: 'condition',
          params: { left: '{{trigger.body.amount}}', op: 'equals', right: '1' },
          on_true: target(),
          on_false: target(),
        };
    }
  });
  return {
    id: 'wf_parity',
    name: 'Parity',
    trigger: { type: 'manual' },
    entry: pick(r, ids),
    nodes,
    limits: { max_steps: 50 },
  };
}

describe('Approval context against publish lint (REQ-322)', () => {
  it('REQ-322: the console finds a missing value exactly where lint reports approval_context_missing', () => {
    let compared = 0;
    let flagged = 0;
    for (let seed = 1; seed <= 1500; seed++) {
      const raw = randomFlow(rng(seed));
      const parsed = parseDefinition(raw);
      if (!parsed.ok) continue;
      const def = WorkflowDefinition.parse(JSON.parse(JSON.stringify(parsed.definition)));
      const lint = new Set(
        lintDefinition(parsed.definition, { catalog: engineCatalog })
          .filter((f) => f.code === 'approval_context_missing')
          .map((f) => f.path),
      );
      def.nodes.forEach((node, index) => {
        if (node.type !== 'order_action') return;
        for (const param of ['action', 'order_id']) {
          const path = `nodes.${String(index)}.params.${param}`;
          const console = missingFor(def, index, param, consoleCatalog).length > 0;
          expect(console, `seed ${String(seed)} ${path}`).toBe(lint.has(path));
          compared += 1;
          if (console) flagged += 1;
        }
      });
    }
    // Enough cases on both sides to mean something.
    expect(compared).toBeGreaterThan(1000);
    expect(flagged).toBeGreaterThan(100);
  });
});
