import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { WorkflowDefinition } from '@relay/contract';
import { loadCatalog, validateDefinition } from '@relay/engine';
import { createInputChecker } from '../../../apps/api/src/lib/input-check.js';

// The form-webhook example (REQ-625): a website form posts to the hook, input_schema refuses a
// bad submission before a run exists, and a string condition routes on the now-guaranteed topic.
const read = (path: string): unknown =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const definition = WorkflowDefinition.parse(read('../../../examples/form-webhook/workflow.json'));
const catalog = loadCatalog(read('../../../pack/data/node_catalog.json'));
const schema = definition.usage?.input_schema ?? {};

const good = {
  name: 'Ana Lima',
  email: 'ana@example.com',
  topic: 'billing',
  message: 'I was charged twice for order ord_2001.',
};

function check(body: Record<string, unknown>) {
  return createInputChecker().check(definition.id, 1, schema, body);
}

describe('form webhook example (REQ-625)', () => {
  it('REQ-625: publishes under the usage flag with no errors, and needs no extension or AI', () => {
    const result = validateDefinition(definition, catalog, { workflowUsage: true });
    expect(result.ok ? [] : result.errors).toEqual([]);
    // Its only notices are the two limits the engine records but doesn't enforce yet (REQ-202).
    expect(result.warnings.filter((w) => w.code !== 'limit_not_enforced')).toEqual([]);
    expect(definition.trigger.type).toBe('webhook');
    expect(
      definition.nodes.map((n) => n.type).filter((t) => t === 'ai' || t === 'match_input'),
    ).toEqual([]);
    expect(definition.limits.max_ai_tokens).toBe(0);
  });

  it('REQ-625: without the usage flag the definition is refused, so its input check always applies', () => {
    const result = validateDefinition(definition, catalog);
    expect(result.ok ? [] : result.errors.map((e) => e.code)).toContain('invalid_usage');
  });

  it("REQ-625: every usage example passes the hook's input check", () => {
    const examples = definition.usage?.examples ?? [];
    expect(examples.length).toBeGreaterThan(0);
    for (const ex of examples) expect(check(ex.input), ex.name).toEqual([]);
    expect(check(good)).toEqual([]);
  });

  it('REQ-625: a bad submission is refused with the field it names, before any run', () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ ...good, email: 'not an address' }, 'trigger.body.email'],
      [{ ...good, topic: 'sales' }, 'trigger.body.topic'],
      [{ ...good, message: '' }, 'trigger.body.message'],
      [{ ...good, admin: true }, 'trigger.body.admin'],
    ];
    for (const [body, path] of cases) {
      const problems = check(body);
      expect(problems, JSON.stringify(body)).toHaveLength(1);
      expect(problems[0]).toMatchObject({ code: 'input_invalid', path });
    }
    const missing = Object.fromEntries(Object.entries(good).filter(([k]) => k !== 'message'));
    expect(check(missing)[0]).toMatchObject({ code: 'input_invalid' });
  });
});
