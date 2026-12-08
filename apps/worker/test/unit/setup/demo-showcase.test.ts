import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadCatalog, loadSeedWorkflows, validateDefinition } from '@relay/engine';
import { DEMO_SHOWCASE_SEEDS } from '../../../src/setup/demo-showcase.js';

const readJson = (path: string): unknown =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const catalog = loadCatalog(readJson('../../../../../pack/data/node_catalog.json'));
const [demo] = loadSeedWorkflows(DEMO_SHOWCASE_SEEDS);
const template = readJson('../../../../../templates/wf_refund_once/manifest.json');
type Node = Readonly<Record<string, unknown> & { id: string; type: string }>;
const templateNodes: readonly Node[] =
  typeof template === 'object' &&
  template !== null &&
  'definition' in template &&
  typeof template.definition === 'object' &&
  template.definition !== null &&
  'nodes' in template.definition &&
  Array.isArray(template.definition.nodes)
    ? Array.from<Node>(template.definition.nodes)
    : [];

describe('trial refund showcase (REQ-585, D-1609)', () => {
  it('REQ-585: the demo refund copy passes publish validation with no AI step and no webhook secret', () => {
    if (demo === undefined) throw new Error('no demo seed');
    const result = validateDefinition(demo, catalog);
    expect(result.ok).toBe(true);
    expect(demo.nodes.map((n) => n.type)).not.toContain('ai');
    expect(demo.limits.max_ai_tokens).toBe(0);
    expect(demo.trigger).toEqual({ type: 'manual' });
    expect(demo.name).toBe('Refund once (demo, rule-based check)');
  });

  it('REQ-585: it keeps the template steps after the policy check, so the story is the same refund', () => {
    if (demo === undefined) throw new Error('no demo seed');
    const after = templateNodes.filter((n) => n.id !== 'check_policy');
    expect(templateNodes.map((n) => n.id)).toContain('check_policy');
    expect(demo.nodes.map((n) => ({ id: n.id, type: n.type }))).toEqual(
      after.map((n) => ({ id: n.id, type: n.type })),
    );
    const edges = (n: Readonly<Record<string, unknown>>) => ({
      next: n['next'],
      on_true: n['on_true'],
      on_false: n['on_false'],
    });
    for (const t of after) {
      const d = demo.nodes.find((n) => n.id === t.id);
      expect(d && edges(d)).toEqual(edges(t));
      // Params that never read the AI check's answer are the template's, word for word.
      if (!JSON.stringify(t['params']).includes('check_policy')) {
        expect(d?.params).toEqual(t['params']);
      }
    }
  });

  it('REQ-585: the rule in place of the AI check is a 30-day window on the delivery age', () => {
    if (demo === undefined) throw new Error('no demo seed');
    expect(demo.entry).toBe('in_policy');
    const rule = demo.nodes.find((n) => n.id === 'in_policy');
    expect(rule?.params).toEqual({
      left: '{{trigger.body.days_since_delivery}}',
      op: 'less_than',
      right: '31',
    });
    // Every node that read the AI check's answer is rewritten not to.
    expect(JSON.stringify(demo)).not.toContain('check_policy');
  });
});
