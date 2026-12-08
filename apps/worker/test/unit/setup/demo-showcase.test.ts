import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadCatalog, loadSeedWorkflows, validateDefinition } from '@relay/engine';
import { DEMO_SHOWCASE_SEEDS } from '../../../src/setup/demo-showcase.js';

const readJson = (path: string): unknown =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const catalog = loadCatalog(readJson('../../../../../pack/data/node_catalog.json'));
const [demo] = loadSeedWorkflows(DEMO_SHOWCASE_SEEDS);
const template = readJson('../../../../../templates/wf_refund_once/manifest.json');
const templateNodes: readonly { id: string; type: string }[] =
  typeof template === 'object' &&
  template !== null &&
  'definition' in template &&
  typeof template.definition === 'object' &&
  template.definition !== null &&
  'nodes' in template.definition &&
  Array.isArray(template.definition.nodes)
    ? Array.from<{ id: string; type: string }>(template.definition.nodes)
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
  });
});
