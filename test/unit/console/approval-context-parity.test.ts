import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { loadCatalog, lintDefinition, parseDefinition } from '@relay/engine';
import { WorkflowDefinition } from '@relay/contract';
import {
  missingFor,
  type ApprovalCatalog,
} from '../../../apps/console/src/builder/approval-context.js';
import { readRef } from '../../../apps/console/src/builder/template-parts.js';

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

// The path a `{{...}}` names, trimmed the way both sides compare it.
function pathOf(raw: string): string {
  const ref = readRef(raw.slice(2, -2));
  return ref.kind === 'not_data' ? raw : ref.path;
}

function randomFlow(r: () => number): unknown {
  const size = 2 + Math.floor(r() * 7);
  // A few repeated ids, so "the first node with an id owns it" is exercised.
  const ids = Array.from({ length: size }, (_, i) => (r() < 0.1 && i > 0 ? 'n0' : `n${String(i)}`));
  // Now and then a link to a step that doesn't exist, which goes nowhere.
  const target = (): string | null => (r() < 0.2 ? null : r() < 0.08 ? 'ghost' : pick(r, ids));
  const text = (): string =>
    Array.from({ length: Math.floor(r() * 3) }, () => (r() < 0.6 ? pick(r, REFS) : 'note')).join(
      ' ',
    );
  // A param holds a string, or the same references nested in a list or an object.
  const value = (): unknown => {
    const one = r() < 0.2 ? 'ord_1' : pick(r, REFS);
    const roll = r();
    if (roll < 0.15) return [one, pick(r, REFS)];
    if (roll < 0.25) return { id: one, note: { ref: pick(r, REFS) } };
    return one;
  };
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
          params: { action: r() < 0.5 ? 'refund' : value(), order_id: value() },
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

// Lint reports each (param, path) once, against the first nearest approval, by index, that
// doesn't show it, and names that approval in its message.
const LINT_MESSAGE = /^"[^"]*" uses (\{\{.*?\}\}), but the approval "([^"]*)" never shows it/s;

describe('Approval context against publish lint (REQ-322)', () => {
  it('REQ-322: the console names the same approval lint does for every value it hides', () => {
    let compared = 0;
    let flagged = 0;
    for (let seed = 1; seed <= 1500; seed++) {
      const raw = randomFlow(rng(seed));
      const parsed = parseDefinition(raw);
      if (!parsed.ok) continue;
      const def = WorkflowDefinition.parse(JSON.parse(JSON.stringify(parsed.definition)));
      // path into the definition -> (value path -> approval id), as lint reports it
      const lint = new Map<string, Map<string, string>>();
      for (const f of lintDefinition(parsed.definition, { catalog: engineCatalog })) {
        if (f.code !== 'approval_context_missing') continue;
        const m = LINT_MESSAGE.exec(f.message);
        if (m?.[1] === undefined || m[2] === undefined) throw new Error(`unread: ${f.message}`);
        const at = lint.get(f.path) ?? new Map<string, string>();
        at.set(pathOf(m[1]), m[2]);
        lint.set(f.path, at);
      }
      def.nodes.forEach((node, index) => {
        if (node.type !== 'order_action') return;
        for (const param of ['action', 'order_id']) {
          const path = `nodes.${String(index)}.params.${param}`;
          // The first approval, by index, that hides each value: what lint would report.
          const ours = new Map<string, string>();
          for (const gate of missingFor(def, index, param, consoleCatalog))
            for (const r of gate.raws) if (!ours.has(pathOf(r))) ours.set(pathOf(r), gate.gateId);
          expect(ours, `seed ${String(seed)} ${path}`).toEqual(lint.get(path) ?? new Map());
          compared += 1;
          if (ours.size > 0) flagged += 1;
        }
      });
    }
    // Enough cases on both sides to mean something.
    expect(compared).toBeGreaterThan(1000);
    expect(flagged).toBeGreaterThan(100);
  });
});
