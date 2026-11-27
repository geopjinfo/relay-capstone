import { describe, expect, it } from 'vitest';
import { loadSeedWorkflows } from '../../../src/definition/seed-workflows.js';
import { DomainError } from '../../../src/errors.js';
import { asArray, readPackJson } from '../../support/pack-data.js';

function seedFile(): { workflows: unknown[] } {
  const raw = readPackJson('seed_workflows.json');
  if (typeof raw !== 'object' || raw === null || !('workflows' in raw)) {
    throw new Error('unexpected seed file shape');
  }
  return { workflows: [...asArray(raw.workflows)] };
}

describe('loadSeedWorkflows', () => {
  it('REQ-001: loads the four seeds with their original ids, in file order', () => {
    const seeds = loadSeedWorkflows(readPackJson('seed_workflows.json'));
    expect(seeds.map((s) => s.id)).toEqual([
      'wf_support_triage',
      'wf_expense_approval',
      'wf_slow_fulfillment',
      'wf_runaway',
    ]);
  });

  it('REQ-001: each seed deep-equals its entry in the file', () => {
    const seeds = loadSeedWorkflows(readPackJson('seed_workflows.json'));
    expect(seeds).toEqual(seedFile().workflows);
  });

  it('rejects a seed file whose workflow breaks the definition shape, naming it', () => {
    const file = seedFile();
    file.workflows[1] = { id: 'wf_broken', name: 'x' };
    expect(() => loadSeedWorkflows(file)).toThrow(DomainError);
    expect(() => loadSeedWorkflows(file)).toThrow(/wf_broken/);
  });

  it('rejects two seeds with the same id', () => {
    const file = seedFile();
    file.workflows.push(file.workflows[0]);
    expect(() => loadSeedWorkflows(file)).toThrow(/duplicate seed id wf_support_triage/);
  });

  it('rejects input that is not a seed file', () => {
    expect(() => loadSeedWorkflows([])).toThrow(expect.objectContaining({ code: 'seed_invalid' }));
  });
});
